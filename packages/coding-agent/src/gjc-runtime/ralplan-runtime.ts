import { createHash, randomUUID } from "node:crypto";
import type { BigIntStats, Dirent } from "node:fs";
import * as fssync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { projectSafeSpawnEnv } from "@gajae-code/utils/shell-config";
import { isSettingsInitialized, Settings } from "../config/settings";
import { sanitizeImportedString } from "../session-import/redact";
import {
	projectionRecordDigest,
	type SyncSkillActiveStateOptions,
	syncSkillActiveState,
} from "../skill-state/active-state";
import { buildRalplanHudSummary } from "../skill-state/workflow-hud";
import { WORKFLOW_STATE_VERSION } from "../skill-state/workflow-state-contract";
import { repo } from "../utils/git";
import { renderCliWriteReceipt } from "./cli-write-receipt";
import {
	formatRalplanStagePresence,
	parseRalplanIndexLine,
	type RalplanIndexRow,
	summarizeRalplanIndex,
} from "./ledger-event-renderer";
import {
	parseRalplanExecutionBoundary,
	parseRalplanExecutionBoundaryArgs,
	RALPLAN_HANDOFF_BOUNDARY_FIELD,
	type RalplanExecutionBoundary,
} from "./ralplan-execution-boundary";
import {
	type IndexedReviewArtifact,
	parseReviewConflictDocument,
	reviewArtifactIndexKey,
	serializeReviewConflictDocument,
} from "./ralplan-review-conflicts";
import {
	assertCwdMatchesRepositoryBinding,
	assertPathUnderRepositoryBinding,
	captureRepositoryBinding,
	parseRepositoryBinding,
	publicRepositoryBinding,
	type RepositoryBinding,
	RepositoryBindingError,
} from "./repository-binding";
import { GJC_RALPLAN_ARTIFACT_ENV, isRestrictedRoleAgentBash } from "./restricted-role-agent-bash";
import { activeEntryPath, gjcRoot, modeStatePath, sessionIdFromDirName, sessionPlansDir } from "./session-layout";
import { resolveGjcSessionForWrite, writeSessionActivityMarker } from "./session-resolution";
import { migrateWorkflowState } from "./state-migrations";
import { ralplanClearSourceDigest, reserveRalplanRunDirectory, runNativeStateCommand } from "./state-runtime";
import {
	type AppendJsonlIdempotentOptions,
	type AppendJsonlIdempotentResult,
	appendJsonl,
	isSamePathIdentity,
	physicalPathIdentity,
	readExistingStateForMutation,
	withWorkflowStateLock,
	workflowEnvelopeChecksumStatus,
	writeArtifact,
	writeTextAtomic,
	writeWorkflowEnvelopeAtomic,
} from "./state-writer";
import { assertSafePathComponent, CommandError, flagValue, hasFlag } from "./workflow-cli-common";
import { getSkillManifest } from "./workflow-manifest";
import {
	resolveWorkflowSetting,
	WorkflowSettingError,
	type WorkflowSettingKey,
	type WorkflowSettingParseResult,
} from "./workflow-settings";
/**
 * Native implementation of `gjc ralplan`.
 *
 * Two invocation shapes are handled natively:
 *
 * 1. **Consensus handoff**: `gjc ralplan [--interactive] [--deliberate] [--architect <kind>]
 *    [--critic <kind>] [--session-id <id>] "<task>"` validates the documented flag surface,
 *    seeds `.gjc/state/ralplan-state.json`, and updates the shared HUD rail via
 *    `syncSkillActiveState`. The CLI never *runs* the Planner / Architect / Critic loop itself —
 *    that lives in the bundled `/skill:ralplan` skill — but it accepts every documented flag so
 *    scripted users see a useful response and the active run is visible to the TUI.
 *
 * 2. **Artifact write**: `gjc ralplan --write --stage <type> --stage_n <N>
 *    (--artifact <path-or-string> | --artifact-env GJC_RALPLAN_ARTIFACT)
 *    [--run-id <id>] [--session-id <id>] [--lane-verdict <token>] [--json]` persists Planner / Architect
 *    / Critic / intent / disposition / revision / post-interview / ADR / final artifacts under
 *    `.gjc/plans/ralplan/<run-id>/`, maintains an `index.jsonl` audit log, copies `final`
 *    stages to `pending-approval.md`, and advances the HUD chip to reflect the latest
 *    persisted stage. Disposition stage artifacts are fail-closed JSON documents that
 *    record typed review conflicts with authoritative same-pass source receipts (#2902).
 */

export interface RalplanCommandResult {
	status: number;
	stdout?: string;
	stderr?: string;
}

const KNOWN_STAGES = [
	"planner",
	"intent",
	"architect",
	"critic",
	"disposition",
	"revision",
	"post-interview",
	"adr",
	"final",
] as const;
type RalplanStage = (typeof KNOWN_STAGES)[number];
/** Default consensus iterations (planner + revision openers) per run. Matches SKILL.md re-review cap. */
export const RALPLAN_DEFAULT_MAX_ITERATIONS = 5;
/** Inclusive upper bound for `gjc.ralplan.maxIterations` settings overrides. */
export const RALPLAN_MAX_ITERATIONS_LIMIT = 20;
/** Operator-visible stuck signal for headless/CI orchestration (#3165). */
export const PLANNING_STUCK_MARKER = "PLANNING-STUCK";
/** Default architect/critic review passes per consensus iteration. */
export const RALPLAN_DEFAULT_MAX_REVIEW_PASSES_PER_LANE = 1;
/** Inclusive upper bound for `gjc.ralplan.maxReviewPassesPerLane` settings overrides. */
export const RALPLAN_MAX_REVIEW_PASSES_PER_LANE_LIMIT = 10;
export type RalplanAutoHandoffTarget = "off" | "ultragoal" | "autoresearch";

export interface RalplanAutoHandoffResolution {
	configuredTarget: RalplanAutoHandoffTarget;
	effectiveTarget: RalplanAutoHandoffTarget;
	degradationReason: string | null;
	source: string;
	executionBoundary?: RalplanExecutionBoundary;
}

const RALPLAN_AUTO_HANDOFF_TARGETS = new Set<RalplanAutoHandoffTarget>(["off", "ultragoal", "autoresearch"]);

const RALPLAN_ITERATION_OPENER_STAGES = new Set<RalplanStage>(["planner", "revision"]);

/** Collapse duplicate ledger rows for the same deterministic stage artifact before review-lane budget accounting. */
function deduplicateRalplanIndexRowsByStageIdentity(rows: readonly RalplanIndexRow[]): RalplanIndexRow[] {
	const seen = new Set<string>();
	return rows.filter(row => {
		if (typeof row.stageN !== "number") return true;
		const identity = `${row.stage}\u0000${row.stageN}`;
		if (seen.has(identity)) return false;
		seen.add(identity);
		return true;
	});
}

export type RalplanIterationCapDecision =
	| {
			allowed: true;
			currentIterations: number;
			projectedIterations: number;
			maxIterations: number;
	  }
	| {
			allowed: false;
			currentIterations: number;
			projectedIterations: number;
			maxIterations: number;
			reason: string;
	  };

/**
 * Pure consensus-iteration budget gate (#3165).
 *
 * A `planner` or `revision` write opens a new iteration (same definition as
 * `summarizeRalplanIndex`). Other stages never open iterations and are always
 * allowed by this gate — including `final` after the cap is already reached.
 *
 * `iterationFloor` raises the observed opener count when on-disk evidence or a
 * recovered ledger is higher than the parsed index (fail-closed vs wipe/truncate).
 */
export function evaluateRalplanIterationCap(input: {
	rows: readonly RalplanIndexRow[];
	stage: string;
	maxIterations?: number;
	/** Minimum opener count (e.g. on-disk stage-*-{planner,revision}.md). */
	iterationFloor?: number;
}): RalplanIterationCapDecision {
	const maxIterations =
		typeof input.maxIterations === "number" &&
		Number.isInteger(input.maxIterations) &&
		input.maxIterations >= 1 &&
		input.maxIterations <= RALPLAN_MAX_ITERATIONS_LIMIT
			? input.maxIterations
			: RALPLAN_DEFAULT_MAX_ITERATIONS;
	const fromIndex = summarizeRalplanIndex(input.rows).iteration;
	const floor =
		typeof input.iterationFloor === "number" && Number.isInteger(input.iterationFloor) && input.iterationFloor > 0
			? input.iterationFloor
			: 0;
	const currentIterations = Math.max(fromIndex, floor);
	if (!RALPLAN_ITERATION_OPENER_STAGES.has(input.stage as RalplanStage)) {
		return {
			allowed: true,
			currentIterations,
			projectedIterations: currentIterations,
			maxIterations,
		};
	}
	const projectedIterations = currentIterations + 1;
	if (projectedIterations > maxIterations) {
		const ledgerNote = floor > fromIndex ? ` (ledger under-count: index=${fromIndex}, on-disk openers=${floor})` : "";
		return {
			allowed: false,
			currentIterations,
			projectedIterations,
			maxIterations,
			reason:
				`ralplan consensus iteration cap exceeded: opening ${input.stage} would start ` +
				`iteration ${projectedIterations} (max ${maxIterations})${ledgerNote}`,
		};
	}
	return {
		allowed: true,
		currentIterations,
		projectedIterations,
		maxIterations,
	};
}

export type RalplanReviewLane = "architect" | "critic";

export type RalplanReviewLaneBudgetDecision =
	| {
			allowed: true;
			lane?: RalplanReviewLane;
			currentPasses: number;
			projectedPasses: number;
			maxReviewPassesPerLane: number;
			finalSlot: boolean;
			ledgerNote?: string;
	  }
	| {
			allowed: false;
			lane: RalplanReviewLane;
			currentPasses: number;
			projectedPasses: number;
			maxReviewPassesPerLane: number;
			finalSlot: false;
			ledgerNote?: string;
			reason: string;
	  };

/**
 * Pure per-lane review-pass budget gate. Architect and critic passes are limited
 * within the current consensus iteration; all other stages remain unconditionally
 * available as escalation paths.
 */
export function evaluateRalplanReviewLaneBudget(input: {
	rows: readonly RalplanIndexRow[];
	stage: string;
	maxReviewPassesPerLane?: unknown;
	onDiskLaneCounts?: { architect: number; critic: number };
}): RalplanReviewLaneBudgetDecision {
	const maxReviewPassesPerLane =
		typeof input.maxReviewPassesPerLane === "number" &&
		Number.isInteger(input.maxReviewPassesPerLane) &&
		input.maxReviewPassesPerLane >= 1 &&
		input.maxReviewPassesPerLane <= RALPLAN_MAX_REVIEW_PASSES_PER_LANE_LIMIT
			? input.maxReviewPassesPerLane
			: RALPLAN_DEFAULT_MAX_REVIEW_PASSES_PER_LANE;
	if (input.stage !== "architect" && input.stage !== "critic") {
		return {
			allowed: true,
			currentPasses: 0,
			projectedPasses: 0,
			maxReviewPassesPerLane,
			finalSlot: false,
		};
	}

	const lane = input.stage as RalplanReviewLane;
	const rows = deduplicateRalplanIndexRowsByStageIdentity(input.rows);
	const summary = summarizeRalplanIndex(rows);
	const indexCurrent = summary.currentStages.filter(stage => stage === lane).length;
	const parsedTotal = rows.filter(row => row.stage === lane).length;
	const onDiskRaw = input.onDiskLaneCounts?.[lane];
	const onDiskTotal = typeof onDiskRaw === "number" && Number.isInteger(onDiskRaw) && onDiskRaw > 0 ? onDiskRaw : 0;
	const diskExcess = Math.max(0, onDiskTotal - parsedTotal);
	const currentPasses = indexCurrent + diskExcess;
	const projectedPasses = currentPasses + 1;
	const ledgerNote =
		diskExcess > 0
			? ` (ledger under-count: parsed ${lane} rows=${parsedTotal}, on-disk ${lane} artifacts=${onDiskTotal})`
			: undefined;
	const finalSlot = projectedPasses === maxReviewPassesPerLane;
	if (projectedPasses > maxReviewPassesPerLane) {
		return {
			allowed: false,
			lane,
			currentPasses,
			projectedPasses,
			maxReviewPassesPerLane,
			finalSlot: false,
			ledgerNote,
			reason:
				`ralplan review lane budget exceeded: ${lane} pass ${projectedPasses} of max ${maxReviewPassesPerLane} ` +
				`in consensus iteration ${Math.max(1, summary.iteration)}${ledgerNote ?? ""}`,
		};
	}
	return {
		allowed: true,
		lane,
		currentPasses,
		projectedPasses,
		maxReviewPassesPerLane,
		finalSlot,
		ledgerNote,
	};
}

function getErrorCode(error: unknown): string | undefined {
	if (!error || typeof error !== "object" || !("code" in error)) return undefined;
	const code = (error as { code?: unknown }).code;
	return typeof code === "string" ? code : undefined;
}

/** Filename pattern for persisted planner/revision stage artifacts. */
const OPENER_ARTIFACT_RE = /^stage-\d{2,}-(planner|revision)\.md$/;
const LANE_ARTIFACT_RE = /^stage-\d{2,}-(architect|critic)\.md$/;

/**
 * Count on-disk planner/revision stage artifacts for a run. Used as a floor when
 * `index.jsonl` is missing, empty, truncated, or otherwise under-counts openers.
 */
export async function countRalplanOnDiskOpeners(cwd: string, sessionId: string, runId: string): Promise<number> {
	const runDir = path.join(sessionPlansDir(cwd, sessionId), "ralplan", runId);
	try {
		const entries = await fs.readdir(runDir);
		let count = 0;
		for (const name of entries) {
			if (OPENER_ARTIFACT_RE.test(name)) count += 1;
		}
		return count;
	} catch {
		return 0;
	}
}

/**
 * Count on-disk Architect/Critic stage artifacts for a run. This is the
 * fail-closed floor for a missing, truncated, or malformed `index.jsonl`.
 */
export async function countRalplanOnDiskLaneArtifacts(
	cwd: string,
	sessionId: string,
	runId: string,
): Promise<{ architect: number; critic: number }> {
	const runDir = path.join(sessionPlansDir(cwd, sessionId), "ralplan", runId);
	try {
		const entries = await fs.readdir(runDir);
		const counts = { architect: 0, critic: 0 };
		for (const name of entries) {
			const match = LANE_ARTIFACT_RE.exec(name);
			if (match) counts[match[1] as RalplanReviewLane] += 1;
		}
		return counts;
	} catch (error) {
		if (getErrorCode(error) === "ENOENT") return { architect: 0, critic: 0 };
		throw error;
	}
}

/**
 * Load index rows for cap enforcement. Unlike HUD reads, returns structural
 * signals so callers can fail closed when the ledger is empty/malformed while
 * opener artifacts already exist on disk.
 */
async function readRalplanIndexBounded(indexPath: string): Promise<string | undefined> {
	let lexical: fssync.BigIntStats;
	try {
		lexical = await fs.lstat(indexPath, { bigint: true });
	} catch (error) {
		if (getErrorCode(error) === "ENOENT") return undefined;
		throw error;
	}
	if (lexical.isSymbolicLink() || !lexical.isFile() || lexical.size > BigInt(RALPLAN_MAX_INDEX_RECOVERY_BYTES))
		throw new RalplanCommandError(2, "ralplan index exceeds its bounded recovery limit");
	const flags = fssync.constants.O_RDONLY | (process.platform === "win32" ? 0 : (fssync.constants.O_NOFOLLOW ?? 0));
	let handle: fs.FileHandle | undefined;
	try {
		handle = await fs.open(indexPath, flags);
		const opened = await handle.stat({ bigint: true });
		const same = (left: fssync.BigIntStats, right: fssync.BigIntStats) =>
			left.dev === right.dev &&
			left.ino === right.ino &&
			left.mode === right.mode &&
			left.size === right.size &&
			left.mtimeNs === right.mtimeNs &&
			left.ctimeNs === right.ctimeNs &&
			left.nlink === right.nlink;
		if (!opened.isFile() || !same(lexical, opened))
			throw new RalplanCommandError(2, "ralplan index identity changed");
		const buffer = Buffer.alloc(Number(opened.size));
		let offset = 0;
		while (offset < buffer.length) {
			const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
			if (bytesRead === 0) throw new RalplanCommandError(2, "ralplan index changed during bounded read");
			offset += bytesRead;
		}
		const afterDescriptor = await handle.stat({ bigint: true });
		const afterPath = await fs.lstat(indexPath, { bigint: true });
		if (
			afterPath.isSymbolicLink() ||
			!afterPath.isFile() ||
			!same(opened, afterDescriptor) ||
			!same(opened, afterPath)
		)
			throw new RalplanCommandError(2, "ralplan index changed during bounded read");
		return buffer.toString("utf8");
	} finally {
		await handle?.close();
	}
}

export async function loadRalplanIndexForCap(
	cwd: string,
	sessionId: string,
	runId: string,
): Promise<{
	rows: RalplanIndexRow[];
	indexPresent: boolean;
	parseableLines: number;
	rawLineCount: number;
	rawText?: string;
}> {
	const indexPath = path.join(sessionPlansDir(cwd, sessionId), "ralplan", runId, "index.jsonl");
	try {
		const text = await readRalplanIndexBounded(indexPath);
		if (text === undefined) return { rows: [], indexPresent: false, parseableLines: 0, rawLineCount: 0 };
		const lines = text.split(/\r?\n/).filter(line => line.trim().length > 0);
		const rows: RalplanIndexRow[] = [];
		for (const line of lines) {
			const row = parseRalplanIndexLine(line);
			if (row) rows.push(row);
		}
		return {
			rows,
			indexPresent: true,
			parseableLines: rows.length,
			rawLineCount: lines.length,
			rawText: text,
		};
	} catch (error) {
		const code =
			error && typeof error === "object" && "code" in error ? (error as { code?: string }).code : undefined;
		if (code === "ENOENT") {
			return { rows: [], indexPresent: false, parseableLines: 0, rawLineCount: 0 };
		}
		// Unreadable index: treat as present-but-untrusted empty parse.
		return { rows: [], indexPresent: true, parseableLines: 0, rawLineCount: 0 };
	}
}

function parseBoundedPositiveInteger(value: unknown, limit: number): number | null {
	return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 1 && value <= limit
		? value
		: null;
}

function parseMaxIterationsValue(value: unknown): number | null {
	return parseBoundedPositiveInteger(value, RALPLAN_MAX_ITERATIONS_LIMIT);
}

/** Adapt a nullable parser to the shared resolver's parse-result shape. */
function workflowSettingParse<T>(
	parse: (value: unknown) => T | null,
	reason: string,
): (value: unknown) => WorkflowSettingParseResult<T> {
	return value => {
		const parsed = parse(value);
		return parsed === null ? { kind: "invalid", reason } : { kind: "valid", value: parsed };
	};
}

/**
 * Resolve a strict ralplan setting through the shared five-layer resolver.
 * Malformed/invalid explicit sources in any layer/format fail closed (exit 2)
 * and never fall through to a lower layer or the built-in default.
 */
async function resolveStrictRalplanSetting<T>(
	cwd: string,
	key: WorkflowSettingKey,
	parse: (value: unknown) => WorkflowSettingParseResult<T>,
	defaultValue: T,
	agentDir?: string,
	skipProjectSettings = false,
): Promise<{ value: T; source: string }> {
	try {
		const resolution = await resolveWorkflowSetting(cwd, key, {
			defaultValue,
			parse,
			invalidPolicy: "throw",
			// The session's effective agent profile: an SDK session created with
			// `createAgentSession({ agentDir })` resolves against that directory
			// instead of the process-global default.
			agentDir: agentDir ?? (isSettingsInitialized() ? Settings.instance.getAgentDir() : undefined),
			skipProjectSettings,
		});
		return { value: resolution.value, source: resolution.source };
	} catch (error) {
		if (error instanceof WorkflowSettingError) {
			throw new RalplanCommandError(2, `invalid ralplan settings at ${error.path}: ${error.reason}`);
		}
		throw error;
	}
}

/**
 * Resolve the ralplan consensus iteration cap through the shared resolver.
 * Project `.gjc/config.yml` and `.gjc/settings.json` beat user layers.
 */
export async function resolveRalplanMaxIterations(
	cwd: string,
	agentDir?: string,
	skipProjectSettings = false,
): Promise<{ maxIterations: number; source: string }> {
	const { value, source } = await resolveStrictRalplanSetting(
		cwd,
		"gjc.ralplan.maxIterations",
		workflowSettingParse(
			parseMaxIterationsValue,
			`expected gjc.ralplan.maxIterations to be an integer between 1 and ${RALPLAN_MAX_ITERATIONS_LIMIT}`,
		),
		RALPLAN_DEFAULT_MAX_ITERATIONS,
		agentDir,
		skipProjectSettings,
	);
	return { maxIterations: value, source };
}

function parseRalplanAutoHandoffTarget(value: unknown): RalplanAutoHandoffTarget | undefined {
	return typeof value === "string" && RALPLAN_AUTO_HANDOFF_TARGETS.has(value as RalplanAutoHandoffTarget)
		? (value as RalplanAutoHandoffTarget)
		: undefined;
}

type RalplanAutoHandoffOptions = {
	planningStuck?: boolean;
	/** Run-bound restriction overrides configured automatic admission. */
	executionBoundary?: RalplanExecutionBoundary;
	/** The session's effective agent directory (see resolveWorkflowSetting). */
	agentDir?: string;
	/** Skip project-scope settings discovery (see resolveWorkflowSetting). */
	skipProjectSettings?: boolean;
};

function parsePresentRalplanAutoHandoff(value: unknown): WorkflowSettingParseResult<RalplanAutoHandoffTarget> {
	const target = parseRalplanAutoHandoffTarget(value);
	return target === undefined
		? { kind: "invalid", reason: "expected gjc.ralplan.autoHandoff to be one of off, ultragoal, autoresearch" }
		: { kind: "valid", value: target };
}

export async function resolveRalplanAutoHandoff(
	cwd: string,
	options: RalplanAutoHandoffOptions = {},
): Promise<RalplanAutoHandoffResolution> {
	const { value, source } = await resolveStrictRalplanSetting(
		cwd,
		"gjc.ralplan.autoHandoff",
		parsePresentRalplanAutoHandoff,
		"off",
		options.agentDir,
		options.skipProjectSettings,
	);
	return resolveRalplanAutoHandoffTarget(value, source, options);
}

function resolveRalplanAutoHandoffTarget(
	configuredTarget: RalplanAutoHandoffTarget,
	source: string,
	options: RalplanAutoHandoffOptions,
): RalplanAutoHandoffResolution {
	if (options.planningStuck) {
		return {
			configuredTarget,
			effectiveTarget: "off",
			degradationReason: "planning_stuck",
			source,
			...(options.executionBoundary ? { executionBoundary: options.executionBoundary } : {}),
		};
	}
	if (options.executionBoundary) {
		return {
			configuredTarget,
			effectiveTarget: "off",
			degradationReason: "execution_boundary",
			source,
			executionBoundary: options.executionBoundary,
		};
	}
	return { configuredTarget, effectiveTarget: configuredTarget, degradationReason: null, source };
}

function parseMaxReviewPassesPerLaneValue(value: unknown): number | null {
	return parseBoundedPositiveInteger(value, RALPLAN_MAX_REVIEW_PASSES_PER_LANE_LIMIT);
}

/** Resolve the per-lane review-pass budget through the shared resolver. */
export async function resolveRalplanMaxReviewPassesPerLane(
	cwd: string,
	agentDir?: string,
	skipProjectSettings = false,
): Promise<{ maxReviewPassesPerLane: number; source: string }> {
	const { value, source } = await resolveStrictRalplanSetting(
		cwd,
		"gjc.ralplan.maxReviewPassesPerLane",
		workflowSettingParse(
			parseMaxReviewPassesPerLaneValue,
			`expected gjc.ralplan.maxReviewPassesPerLane to be an integer between 1 and ${RALPLAN_MAX_REVIEW_PASSES_PER_LANE_LIMIT}`,
		),
		RALPLAN_DEFAULT_MAX_REVIEW_PASSES_PER_LANE,
		agentDir,
		skipProjectSettings,
	);
	return { maxReviewPassesPerLane: value, source };
}

function buildPlanningStuckResult(input: {
	json: boolean;
	stage: RalplanStage;
	stageN: number;
	runId: string;
	decision: Extract<RalplanIterationCapDecision, { allowed: false }>;
	source: string;
}): RalplanCommandResult {
	const detail =
		`${PLANNING_STUCK_MARKER}: ${input.decision.reason} ` +
		`(run_id=${input.runId}, stage=${input.stage}, stage_n=${input.stageN}, source=${input.source}). ` +
		`Stop opening planner/revision passes; escalate the best existing plan via final/pending-approval without auto-implementation.`;
	if (input.json) {
		return {
			status: 3,
			stdout: `${JSON.stringify(
				{
					ok: false,
					planning_stuck: true,
					marker: PLANNING_STUCK_MARKER,
					run_id: input.runId,
					stage: input.stage,
					stage_n: input.stageN,
					iteration: input.decision.currentIterations,
					projected_iteration: input.decision.projectedIterations,
					max_iterations: input.decision.maxIterations,
					max_iterations_source: input.source,
					reason: input.decision.reason,
				},
				null,
				2,
			)}\n`,
			stderr: `${detail}\n`,
		};
	}
	return {
		status: 3,
		stdout: `${PLANNING_STUCK_MARKER}\n`,
		stderr: `${detail}\n`,
	};
}

function buildLaneBudgetStuckResult(input: {
	json: boolean;
	stage: RalplanStage;
	stageN: number;
	runId: string;
	decision: Extract<RalplanReviewLaneBudgetDecision, { allowed: false }>;
	source: string;
}): RalplanCommandResult {
	const detail =
		`${PLANNING_STUCK_MARKER}: ${input.decision.reason} ` +
		`(run_id=${input.runId}, stage=${input.stage}, stage_n=${input.stageN}, source=${input.source}). ` +
		`Stop re-invoking the ${input.decision.lane} review lane in this consensus iteration; ` +
		"route a rule-2-justified blocker through a Planner revision opener (fresh lane budget) while opener budget remains, " +
		"or escalate the best existing plan via post-interview/adr/final without auto-implementation.";
	if (input.json) {
		return {
			status: 3,
			stdout: `${JSON.stringify(
				{
					ok: false,
					planning_stuck: true,
					marker: PLANNING_STUCK_MARKER,
					run_id: input.runId,
					stage: input.stage,
					stage_n: input.stageN,
					lane: input.decision.lane,
					passes: input.decision.currentPasses,
					projected_passes: input.decision.projectedPasses,
					max_review_passes_per_lane: input.decision.maxReviewPassesPerLane,
					max_review_passes_source: input.source,
					reason: input.decision.reason,
				},
				null,
				2,
			)}\n`,
			stderr: `${detail}\n`,
		};
	}
	return {
		status: 3,
		stdout: `${PLANNING_STUCK_MARKER}\n`,
		stderr: `${detail}\n`,
	};
}

const KNOWN_ARCHITECT_KINDS = new Set(["openai-code"]);
const KNOWN_CRITIC_KINDS = new Set(["openai-code"]);

const SUBAGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

const KNOWN_FALLBACK_REASONS = new Set([
	"context_unavailable",
	"not_found",
	"no_runner",
	"resume_failed",
	"process_restart",
	"missing_record",
]);

class RalplanCommandError extends CommandError {
	constructor(exitStatus: number, message: string) {
		super(exitStatus, message);
		this.name = "RalplanCommandError";
	}
}

const VALUE_FLAGS = new Set([
	"--stage",
	"--stage_n",
	"--artifact",
	"--artifact-env",
	"--run-id",
	"--session-id",
	"--architect",
	"--critic",
	"--planner-id",
	"--planner-resumable",
	"--architect-id",
	"--architect-resumable",
	"--critic-id",
	"--critic-resumable",
	"--fallback-reason",
	"--fallback-attempted-id",
	"--fallback-stage-n",
	"--fallback-receipt-path",
	"--lane-verdict",
	"--worktree-root",
	"--execution-boundary",
]);

export function isRalplanArtifactWriteInvocation(args: readonly string[]): boolean {
	return hasFlag(args, "--write");
}

function isRalplanDoctorInvocation(args: readonly string[]): boolean {
	return args[0] === "doctor";
}

function assertKnownStage(stage: string): asserts stage is RalplanStage {
	if (!(KNOWN_STAGES as readonly string[]).includes(stage)) {
		throw new RalplanCommandError(2, `unknown --stage: ${stage}. Expected one of: ${KNOWN_STAGES.join(", ")}.`);
	}
}

function parseStageN(raw: string | undefined): number {
	if (!raw) throw new RalplanCommandError(2, "--stage_n is required");
	if (!/^[1-9][0-9]{0,2}$/.test(raw)) {
		throw new RalplanCommandError(2, `invalid --stage_n: ${raw}. Expected integer 1..999.`);
	}
	const value = Number.parseInt(raw, 10);
	if (value < 1 || value > 999) {
		throw new RalplanCommandError(2, `invalid --stage_n: ${raw}. Expected integer 1..999.`);
	}
	return value;
}

function pad2(value: number): string {
	return value.toString().padStart(2, "0");
}

/* --------------------------- target worktree root --------------------------- */

/**
 * Explicit target-worktree routing (#4693). `--worktree-root <path>` selects the
 * canonical git worktree that owns every ralplan persistence root (run state,
 * stage artifacts, index ledger, HUD state, stuck markers, and review-budget
 * accounting) regardless of the writer process's ambient cwd. Without the flag,
 * behavior stays cwd-based. The invoking cwd is retained only for resolving a
 * relative `--artifact` input file.
 */
interface RalplanTargetRoot {
	/** Canonical persistence root: the invocation cwd, or the --worktree-root target. */
	root: string;
	/** True when the caller explicitly selected the target via --worktree-root. */
	explicit: boolean;
}

export async function resolveRalplanTargetRoot(
	args: readonly string[],
	invocationCwd: string,
): Promise<RalplanTargetRoot> {
	const occurrences: number[] = [];
	for (let index = 0; index < args.length; index += 1) {
		if (args[index] === "--worktree-root") occurrences.push(index);
	}
	// Workflow state is persisted under the physical root so it matches every
	// verifier regardless of which alias spelled the invocation cwd (#7562).
	if (occurrences.length === 0) return { root: await physicalPathIdentity(invocationCwd), explicit: false };
	if (occurrences.length > 1) {
		throw new RalplanCommandError(2, "ralplan --worktree-root may be supplied at most once");
	}
	const flagIndex = occurrences[0]!;
	const raw = args[flagIndex + 1];
	if (raw === undefined || raw.startsWith("-")) {
		throw new RalplanCommandError(2, "--worktree-root requires a non-empty path");
	}
	const trimmed = raw.trim();
	if (!trimmed) throw new RalplanCommandError(2, "--worktree-root requires a non-empty path");
	const resolved = path.isAbsolute(trimmed) ? trimmed : path.resolve(invocationCwd, trimmed);
	// Canonicalize (and prove existence) before any state or artifact write.
	let canonical: string;
	try {
		canonical = await fs.realpath(resolved);
	} catch {
		throw new RalplanCommandError(2, `ralplan --worktree-root does not exist: ${resolved}`);
	}
	const stat = await fs.stat(canonical);
	if (!stat.isDirectory()) {
		throw new RalplanCommandError(2, `ralplan --worktree-root is not a directory: ${canonical}`);
	}
	const repository = await repo.resolve(canonical);
	if (!repository) {
		throw new RalplanCommandError(2, `ralplan --worktree-root is not inside a git repository: ${canonical}`);
	}
	// Do not pass the caret-containing `HEAD^{commit}` revision here. On Windows,
	// Bun may dispatch git through a `.cmd` shim, where `^` is interpreted by the
	// command shell before git receives the argument. HEAD is sufficient after
	// resolving a repository root: an unborn or non-commit HEAD still fails the
	// same validation, while the argv remains shell-safe on every platform.
	const verified = Bun.spawn(["git", "-C", canonical, "rev-parse", "--verify", "HEAD"], {
		env: projectSafeSpawnEnv(),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [verifiedStatus, verifiedOutput] = await Promise.all([verified.exited, new Response(verified.stdout).text()]);
	const headObject = verifiedOutput.trim();
	if (verifiedStatus !== 0 || !/^[0-9a-f]{40,64}$/u.test(headObject)) {
		throw new RalplanCommandError(2, `ralplan --worktree-root is not a valid git worktree: ${canonical}`);
	}
	const objectType = Bun.spawn(["git", "-C", canonical, "cat-file", "-t", headObject], {
		env: projectSafeSpawnEnv(),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [objectTypeStatus, objectTypeOutput] = await Promise.all([
		objectType.exited,
		new Response(objectType.stdout).text(),
	]);
	if (objectTypeStatus !== 0 || objectTypeOutput.trim() !== "commit") {
		throw new RalplanCommandError(2, `ralplan --worktree-root is not a commit worktree: ${canonical}`);
	}
	let worktreeRoot: string;
	try {
		worktreeRoot = await fs.realpath(repository.repoRoot);
	} catch {
		worktreeRoot = path.resolve(repository.repoRoot);
	}
	if (worktreeRoot !== canonical) {
		throw new RalplanCommandError(
			2,
			`ralplan --worktree-root must be the git worktree root (${worktreeRoot}), not a subdirectory: ${canonical}`,
		);
	}
	return { root: canonical, explicit: true };
}

export async function assertExplicitTargetGjcNotSymlinked(root: string): Promise<void> {
	const gjcRoot = path.join(root, ".gjc");
	let st: fssync.Stats;
	try {
		st = await fs.lstat(gjcRoot);
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		if (err.code === "ENOENT") return;
		throw new RalplanCommandError(2, `failed to inspect ${gjcRoot}: ${err.message}`);
	}
	if (st.isSymbolicLink()) {
		throw new RalplanCommandError(2, `ralplan --worktree-root refuses a symlinked .gjc root: ${gjcRoot}`);
	}
	const realGjc = await fs.realpath(gjcRoot);
	const realRoot = await fs.realpath(root);
	const relative = path.relative(realRoot, realGjc);
	if (relative.startsWith("..") || path.isAbsolute(relative)) {
		throw new RalplanCommandError(2, `ralplan --worktree-root .gjc escapes the target worktree: ${gjcRoot}`);
	}
}

function sameArtifactFileObject(left: BigIntStats, right: BigIntStats): boolean {
	return left.isFile() && right.isFile() && left.dev === right.dev && left.ino === right.ino;
}

function sameArtifactFileIncarnation(left: BigIntStats, right: BigIntStats): boolean {
	return (
		sameArtifactFileObject(left, right) &&
		left.nlink === right.nlink &&
		left.size === right.size &&
		left.mtimeNs === right.mtimeNs
	);
}

function assertArtifactWithinRoot(realRoot: string, resolved: string, candidate: string): void {
	const relative = path.relative(realRoot, resolved);
	if (relative.startsWith("..") || path.isAbsolute(relative)) {
		throw new RalplanCommandError(2, `ralplan --artifact path escapes the invoking cwd: ${candidate}`);
	}
}

/**
 * Portable confined read for platforms without a usable `/proc/self/fd`
 * (Windows, macOS) and Windows, which also lacks `O_NOFOLLOW`. Resolve the
 * candidate first, verify confinement, then prove the opened regular file is the
 * same unmodified incarnation before reading any bytes; recheck the resolved
 * path after opening so a swapped directory link cannot redirect the read
 * outside the invoking cwd.
 */
async function readConfinedArtifactFilePortable(candidate: string, realRoot: string): Promise<string> {
	let candidateStat: BigIntStats;
	try {
		candidateStat = await fs.lstat(candidate, { bigint: true });
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		throw new RalplanCommandError(2, `failed to read --artifact ${candidate}: ${err.message}`);
	}
	if (candidateStat.isSymbolicLink()) {
		throw new RalplanCommandError(2, `failed to read --artifact ${candidate}: symbolic links are not allowed`);
	}
	if (!candidateStat.isFile()) {
		throw new RalplanCommandError(2, `ralplan --artifact is not a regular file: ${candidate}`);
	}
	let resolved: string;
	try {
		resolved = await fs.realpath(candidate);
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		throw new RalplanCommandError(2, `failed to read --artifact ${candidate}: ${err.message}`);
	}
	assertArtifactWithinRoot(realRoot, resolved, candidate);
	let before: BigIntStats;
	try {
		before = await fs.lstat(resolved, { bigint: true });
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		throw new RalplanCommandError(2, `failed to read --artifact ${candidate}: ${err.message}`);
	}
	if (before.isSymbolicLink() || !before.isFile()) {
		throw new RalplanCommandError(2, `ralplan --artifact is not a regular file: ${candidate}`);
	}
	const openFlags =
		process.platform === "win32"
			? fssync.constants.O_RDONLY
			: fssync.constants.O_RDONLY | fssync.constants.O_NOFOLLOW;
	let handle: fs.FileHandle;
	try {
		handle = await fs.open(resolved, openFlags);
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		throw new RalplanCommandError(2, `failed to read --artifact ${candidate}: ${err.message}`);
	}
	try {
		const opened = await handle.stat({ bigint: true });
		if (!sameArtifactFileObject(before, opened)) {
			throw new RalplanCommandError(2, `ralplan --artifact identity could not be established: ${candidate}`);
		}
		const afterOpen = await fs.lstat(resolved, { bigint: true }).catch(() => undefined);
		const refreshed = await fs.realpath(candidate).catch(() => undefined);
		if (
			!afterOpen ||
			afterOpen.isSymbolicLink() ||
			!sameArtifactFileObject(before, afterOpen) ||
			refreshed !== resolved
		) {
			throw new RalplanCommandError(2, `ralplan --artifact identity could not be established: ${candidate}`);
		}
		assertArtifactWithinRoot(realRoot, refreshed, candidate);
		const contents = await handle.readFile("utf-8");
		const settled = await handle.stat({ bigint: true });
		const afterRead = await fs.lstat(resolved, { bigint: true }).catch(() => undefined);
		if (
			!sameArtifactFileIncarnation(opened, settled) ||
			!afterRead ||
			afterRead.isSymbolicLink() ||
			!sameArtifactFileObject(opened, afterRead)
		) {
			throw new RalplanCommandError(2, `ralplan --artifact identity could not be established: ${candidate}`);
		}
		return contents;
	} finally {
		await handle.close();
	}
}

async function procFdAvailable(): Promise<boolean> {
	if (process.platform !== "linux") return false;
	try {
		await fs.access("/proc/self/fd");
		return true;
	} catch {
		return false;
	}
}

async function readConfinedArtifactFile(candidate: string, confineRoot: string): Promise<string> {
	let realRoot: string;
	try {
		realRoot = await fs.realpath(confineRoot);
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		throw new RalplanCommandError(2, `failed to read --artifact ${candidate}: ${err.message}`);
	}
	if (!(await procFdAvailable())) return await readConfinedArtifactFilePortable(candidate, realRoot);
	let handle: fs.FileHandle;
	try {
		handle = await fs.open(candidate, fssync.constants.O_RDONLY | fssync.constants.O_NOFOLLOW);
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		throw new RalplanCommandError(2, `failed to read --artifact ${candidate}: ${err.message}`);
	}
	try {
		const opened = await handle.stat();
		if (!opened.isFile()) {
			throw new RalplanCommandError(2, `ralplan --artifact is not a regular file: ${candidate}`);
		}
		const fdPath = `/proc/self/fd/${handle.fd}`;
		let openedIdentity: string;
		try {
			openedIdentity = await fs.realpath(fdPath);
		} catch {
			throw new RalplanCommandError(2, `ralplan --artifact identity could not be established: ${candidate}`);
		}
		assertArtifactWithinRoot(realRoot, openedIdentity, candidate);
		return await handle.readFile("utf-8");
	} finally {
		await handle.close();
	}
}
async function resolveArtifactContent(
	rawArtifact: string,
	cwd: string,
	options: { confineRoot?: string } = {},
): Promise<string> {
	if (isRestrictedRoleAgentBash()) return rawArtifact;
	const candidate = path.isAbsolute(rawArtifact) ? rawArtifact : path.resolve(cwd, rawArtifact);
	try {
		const stat = await fs.stat(candidate);
		if (stat.isFile()) {
			if (options.confineRoot) return await readConfinedArtifactFile(candidate, options.confineRoot);
			return await fs.readFile(candidate, "utf-8");
		}
	} catch (error) {
		if (error instanceof RalplanCommandError) throw error;
		const err = error as NodeJS.ErrnoException;
		if (err.code !== "ENOENT" && err.code !== "ENOTDIR") {
			throw new RalplanCommandError(2, `failed to read --artifact ${candidate}: ${err.message}`);
		}
	}
	return rawArtifact;
}

/* ------------------------------ artifact write ------------------------------ */

interface ResolvedArtifactArgs {
	stage: RalplanStage;
	stageN: number;
	runId: string;
	selection: ArtifactRunSelection;
	artifact: string;
	sessionId: string;
	json: boolean;
}

function ralplanStatePath(cwd: string, sessionId: string): string {
	return modeStatePath(cwd, sessionId, "ralplan");
}

async function readArtifactRunState(cwd: string, sessionId: string): Promise<Record<string, unknown>> {
	const statePath = ralplanStatePath(cwd, sessionId);
	const existingRead = await readExistingStateForMutation(statePath);
	if (existingRead.kind === "absent") return {};
	if (existingRead.kind === "corrupt") {
		throw new RalplanCommandError(
			2,
			`existing ralplan state is corrupt or tampered (${existingRead.error}); refusing to overwrite ${statePath}`,
		);
	}
	return existingRead.value;
}

function artifactStateRunId(state: Record<string, unknown>): string | undefined {
	return typeof state.run_id === "string" ? state.run_id.trim() || undefined : undefined;
}

interface ArtifactRunSelection {
	runId?: string;
	generation?: string;
	active: unknown;
	phase: unknown;
	clearFrom?: string;
}

function artifactRunSelection(state: Record<string, unknown>): ArtifactRunSelection {
	return {
		runId: artifactStateRunId(state),
		generation: typeof state.ralplan_generation === "string" ? state.ralplan_generation : undefined,
		active: state.active,
		phase: state.current_phase,
		clearFrom: ralplanClearSourceDigest(state),
	};
}

function matchesArtifactRunSelection(state: Record<string, unknown>, captured: ArtifactRunSelection): boolean {
	const current = artifactRunSelection(state);
	return (
		current.runId === captured.runId &&
		current.generation === captured.generation &&
		current.active === captured.active &&
		current.phase === captured.phase &&
		current.clearFrom === captured.clearFrom
	);
}

// Architect and Critic select the same run before either publishes. Only the
// complementary lane's immediate transition may advance that selection.
function publishedParallelReview(state: Record<string, unknown>, resolved: ResolvedArtifactArgs): boolean {
	// The intent check or a revision can be the last persisted stage before fan-out.
	// Bind to the selected generation, not the name of that preceding stage.
	if (resolved.stageN !== 1) return false;
	const peer = resolved.stage === "architect" ? "critic" : resolved.stage === "critic" ? "architect" : undefined;
	const { selection } = resolved;
	const proof = state.stage_projection_from as Record<string, unknown> | undefined;
	return (
		peer !== undefined &&
		selection.active === true &&
		state.active === true &&
		selection.runId === resolved.runId &&
		state.run_id === resolved.runId &&
		state.session_id === resolved.sessionId &&
		typeof selection.generation === "string" &&
		proof?.previous_generation === selection.generation &&
		proof.generation === state.ralplan_generation &&
		proof.stage === peer &&
		state.current_phase === peer &&
		proof.stage_n === resolved.stageN &&
		workflowEnvelopeChecksumStatus(state) === "match"
	);
}

/** Recheck selection under the mode lock, just before any nonduplicate mutation. */
async function assertWritableArtifactRun(
	cwd: string,
	resolved: ResolvedArtifactArgs,
	state: Record<string, unknown>,
): Promise<void> {
	if (!matchesArtifactRunSelection(state, resolved.selection) && !publishedParallelReview(state, resolved)) {
		throw new RalplanCommandError(2, "Ralplan run changed before artifact publication; retry with the current run");
	}
	const current = artifactStateRunId(state);
	if (current === resolved.runId) {
		if (ralplanClearSourceDigest(state) !== undefined) {
			throw new RalplanCommandError(2, "cannot write a new artifact for a retired Ralplan run in a locked phase");
		}
		return;
	}
	const runDir = path.join(sessionPlansDir(cwd, resolved.sessionId), "ralplan", resolved.runId);
	try {
		const stat = await fs.lstat(runDir);
		// Only legacy state-loss recovery can continue with existing artifacts.
		// A generation-bearing unbound mode is a distinct activation. An empty
		// directory is a seed reservation, not legacy artifact authority.
		if (
			current === undefined &&
			resolved.selection.generation === undefined &&
			resolved.selection.clearFrom === undefined &&
			stat.isDirectory()
		) {
			if ((await fs.readdir(runDir)).length > 0) return;
		}
	} catch (error) {
		if (getErrorCode(error) === "ENOENT") return;
		throw error;
	}
	throw new RalplanCommandError(2, `cannot reselect historical Ralplan run ${resolved.runId}; use a fresh run ID`);
}

function canRepairArtifactRetry(state: Record<string, unknown>, resolved: ResolvedArtifactArgs): boolean {
	const current = artifactStateRunId(state);
	return (
		matchesArtifactRunSelection(state, resolved.selection) &&
		ralplanClearSourceDigest(state) === undefined &&
		(Object.keys(state).length === 0 ||
			(current === resolved.runId &&
				(resolved.stage !== "final" || (state.active === true && state.current_phase === "final"))))
	);
}

export async function readRalplanExecutionBoundary(
	cwd: string,
	sessionId: string,
	runId: string,
): Promise<RalplanExecutionBoundary | undefined> {
	const stateRead = await readExistingStateForMutation(ralplanStatePath(cwd, sessionId));
	if (stateRead.kind === "corrupt") {
		throw new RalplanCommandError(
			2,
			`existing ralplan state is corrupt or tampered (${stateRead.error}); refusing to resolve its execution boundary`,
		);
	}
	if (stateRead.kind === "absent") return undefined;
	const rawBoundary = stateRead.value.execution_boundary;
	const boundary = rawBoundary === undefined ? undefined : parseRalplanExecutionBoundary(rawBoundary);
	if (rawBoundary !== undefined && !boundary) {
		throw new RalplanCommandError(2, "ralplan run state has an invalid execution boundary");
	}
	const rawHandoffBoundary = stateRead.value[RALPLAN_HANDOFF_BOUNDARY_FIELD];
	if (rawHandoffBoundary !== undefined) {
		const handoffBoundary = parseRalplanExecutionBoundary(rawHandoffBoundary);
		if (!handoffBoundary) {
			throw new RalplanCommandError(2, "ralplan run state has an invalid handoff execution boundary");
		}
		if (boundary === undefined) {
			throw new RalplanCommandError(2, "ralplan run handed off from autoresearch is missing its execution boundary");
		}
		if (boundary !== handoffBoundary) {
			throw new RalplanCommandError(2, "ralplan execution boundary does not match its bound autoresearch handoff");
		}
	}
	if (boundary === undefined) return undefined;
	if (stateRead.value.run_id !== runId) {
		throw new RalplanCommandError(
			2,
			`ralplan execution boundary is bound to run ${String(stateRead.value.run_id)} and cannot be reused by ${runId}`,
		);
	}
	return boundary;
}

/**
 * Read the authoritative repository binding from ralplan run state and fail closed
 * when the active cwd no longer matches (handoff / QA / stage write) (#2901).
 */
async function enforceRalplanRepositoryBinding(
	cwd: string,
	sessionId: string,
	options: { exactWorktreeRoot?: boolean } = {},
): Promise<RepositoryBinding> {
	const statePath = ralplanStatePath(cwd, sessionId);
	const existingRead = await readExistingStateForMutation(statePath);
	if (existingRead.kind === "corrupt") {
		throw new RalplanCommandError(
			2,
			`existing ralplan state is corrupt or tampered (${existingRead.error}); refusing to proceed at ${statePath}`,
		);
	}
	if (existingRead.kind === "absent") {
		if (options.exactWorktreeRoot) {
			// Explicit-target mode declares the run lives exactly at the selected
			// worktree. A missing seed there means the target does not own this run
			// (e.g. a linked worktree that merely shares commonDir): fail before any
			// filesystem mutation instead of stamping fragmented authority (#4693).
			throw new RalplanCommandError(
				2,
				`ralplan --worktree-root ${cwd} holds no seeded ralplan run state for session ${sessionId}; seed the run at the target worktree first, or pass the seeded run's repository_binding.worktreeRoot`,
			);
		}
		// No prior seed — capture live authority so subsequent handoffs still have a stamp.
		return publicRepositoryBinding(await captureRepositoryBinding(cwd, { displayPath: cwd }));
	}
	const raw = existingRead.value.repository_binding ?? existingRead.value.repositoryBinding;
	if (raw === undefined) {
		if (options.exactWorktreeRoot) {
			throw new RalplanCommandError(
				2,
				`ralplan run state at ${statePath} predates repository binding; re-seed the run at the target worktree`,
			);
		}
		// Legacy seeds without a field: stamp current cwd and require future writes match it.
		return publicRepositoryBinding(await captureRepositoryBinding(cwd, { displayPath: cwd }));
	}
	try {
		const binding = parseRepositoryBinding(raw);
		if (options.exactWorktreeRoot) {
			// #4693: explicit-target mode requires exact canonical worktreeRoot
			// equality with the seeded run binding; a linked worktree that only
			// shares commonDir is a different artifact root and is rejected.
			const active = await captureRepositoryBinding(cwd);
			if (path.resolve(active.worktreeRoot) !== path.resolve(binding.worktreeRoot)) {
				throw new RepositoryBindingError(
					"identity_mismatch",
					`ralplan explicit target worktree must exactly equal the run's bound worktreeRoot (linked worktrees sharing one commonDir are not accepted in --worktree-root mode). target=${active.worktreeRoot} bound=${binding.worktreeRoot}`,
				);
			}
			return publicRepositoryBinding(binding);
		}
		await assertCwdMatchesRepositoryBinding(cwd, binding);
		return publicRepositoryBinding(binding);
	} catch (error) {
		if (error instanceof RepositoryBindingError) {
			throw new RalplanCommandError(2, `ralplan repository binding rejected: ${error.message}`);
		}
		throw new RalplanCommandError(
			2,
			`ralplan repository binding rejected: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/**
 * Run-state phases that an artifact write must never reopen. Once ralplan has
 * reached a terminal/handed-off phase, a stray `--write` must not regress
 * `current_phase` back to a stage — that would silently re-arm a chain guard or
 * undo Stop semantics. Every other phase advances to track the stage just
 * persisted so run-state stays coherent with the active ralplan stage.
 */

/** Phase that keeps run-state coherent with the stage just written, preserving locked phases. */
function advanceCurrentPhase(existingPhase: unknown, stage: RalplanStage): string {
	const current = typeof existingPhase === "string" ? existingPhase.trim() : "";
	if (current && getSkillManifest("ralplan").phaseLock.includes(current)) return current;
	return stage;
}

async function bindStagePredecessor(
	cwd: string,
	resolved: ResolvedArtifactArgs,
	existing: Record<string, unknown>,
	generation: string,
	sha256: string,
): Promise<void> {
	delete existing.stage_projection_from;
	const { sessionId, runId, stage, stageN } = resolved;
	if (
		existing.active !== true ||
		(existing.run_id !== undefined && existing.run_id !== runId) ||
		typeof existing.ralplan_generation !== "string"
	)
		return;
	const predecessor = await readExistingStateForMutation(activeEntryPath(cwd, sessionId, "ralplan"));
	if (
		predecessor.kind !== "valid" ||
		predecessor.value.active !== true ||
		predecessor.value.skill !== "ralplan" ||
		predecessor.value.session_id !== sessionId ||
		predecessor.value.ralplan_generation !== existing.ralplan_generation
	)
		return;
	existing.stage_projection_from = {
		generation,
		previous_generation: existing.ralplan_generation,
		stage,
		stage_n: stageN,
		artifact_sha256: sha256,
		entry_sha256: projectionRecordDigest(predecessor.value),
	};
}

async function persistActiveRunId(
	cwd: string,
	resolved: ResolvedArtifactArgs,
	sha256: string,
): Promise<string | undefined> {
	const { sessionId, runId, stage } = resolved;
	const statePath = ralplanStatePath(cwd, sessionId);
	let existing = await readArtifactRunState(cwd, sessionId);
	await assertWritableArtifactRun(cwd, resolved, existing);
	await reserveRalplanRunDirectory(cwd, sessionId, runId, true);

	// A new run_id is a fresh run, not a stray write on the prior run: never inherit a
	// previous run's terminal/locked phase (which would start the new run already
	// "complete"/"handoff" and disarm the Stop hook). PHASE_LOCK only guards same-run writes.
	const isNewRun = existing.run_id !== runId;
	if (isNewRun && existing.execution_boundary !== undefined) {
		throw new RalplanCommandError(
			2,
			`ralplan execution boundary is bound to run ${String(existing.run_id)} and cannot be changed by a stage writer`,
		);
	}
	const nextPhase = isNewRun ? stage : advanceCurrentPhase(existing.current_phase, stage);
	if (isNewRun) {
		// State writes shallow-merge, so clear both HUD verdict sources at the run boundary.
		delete existing.verdict;
		delete existing[RALPLAN_HANDOFF_BOUNDARY_FIELD];
		for (const key of Object.keys(existing)) {
			if (key.startsWith("last_review_verdict")) delete existing[key];
		}
		delete existing.planning_stuck;
		delete existing.auto_handoff;
		// Initial run establishment retains the incoming handoff; only a replacement run severs it.
		if (existing.run_id !== undefined) {
			delete existing.handoff_from;
			delete existing.handoff_at;
			delete existing.upstream_handoff_at;
		}
		delete existing.final_admission_phase_transition;
		delete existing.ralplan_clear_from_sha256;
	}
	if (
		existing.run_id === runId &&
		existing.version === WORKFLOW_STATE_VERSION &&
		existing.current_phase === nextPhase
	) {
		const receipt = existing.receipt as { owner?: unknown } | undefined;
		// Claim a provisional hook seed before publishing its first artifact. Normal
		// same-phase native writes only restamp the projection, not the mode.
		if (
			existing.active === true &&
			existing.session_id === sessionId &&
			typeof existing.ralplan_generation === "string" &&
			receipt?.owner !== "gjc-hook"
		)
			return existing.ralplan_generation;
		if (existing.active !== true && getSkillManifest("ralplan").phaseLock.includes(nextPhase)) return undefined;
	}
	const generation = randomUUID();
	await bindStagePredecessor(cwd, resolved, existing, generation, sha256);
	existing.run_id = runId;
	existing.session_id = sessionId;
	if (typeof existing.skill !== "string") existing.skill = "ralplan";
	// A successful persist means ralplan is actively writing this run's artifacts, so always
	// re-assert active. Fallback-only init left active:false after a clear (#644, sibling of #638).
	existing.active = true;
	existing.current_phase = nextPhase;
	existing = migrateWorkflowState(existing, "ralplan").state;
	existing.updated_at = new Date().toISOString();
	existing.ralplan_generation = generation;
	await writeWorkflowEnvelopeAtomic(statePath, existing, {
		cwd,
		lockHeld: true,
		receipt: { cwd, skill: "ralplan", owner: "gjc-runtime", command: "gjc ralplan persist-run-id", sessionId },
		audit: { category: "state", verb: "write", owner: "gjc-runtime", skill: "ralplan", sessionId },
	});
	return generation;
}

/* ---------------------- persisted role-agent run-state --------------------- */

type PersistedRole = "planner" | RalplanReviewLane;

interface PersistedRoleStateUpdate {
	role: PersistedRole;
	subagentId?: string;
	resumable?: boolean;
	fallbackReason?: string;
	fallbackAttemptedId?: string;
	fallbackStageN?: number;
	fallbackReceiptPath?: string;
}

interface LaneVerdictUpdate {
	lane: RalplanReviewLane;
	verdict: string;
	stageN: number;
}

const PERSISTED_ROLES = ["planner", "architect", "critic"] as const;

const PERSISTED_ROLE_FLAGS: Record<PersistedRole, { id: string; resumable: string }> = {
	planner: { id: "--planner-id", resumable: "--planner-resumable" },
	architect: { id: "--architect-id", resumable: "--architect-resumable" },
	critic: { id: "--critic-id", resumable: "--critic-resumable" },
};

const LANE_VERDICTS: Record<RalplanReviewLane, ReadonlySet<string>> = {
	architect: new Set(["CLEAR", "WATCH", "BLOCK"]),
	critic: new Set(["OKAY", "ITERATE", "REJECT"]),
};

function parseBooleanFlag(raw: string, flag: string): boolean {
	if (raw === "true") return true;
	if (raw === "false") return false;
	throw new RalplanCommandError(2, `invalid ${flag}: ${raw}. Expected "true" or "false".`);
}

function assertSubagentId(value: string, label: string): void {
	if (!SUBAGENT_ID_RE.test(value)) {
		throw new RalplanCommandError(2, `invalid ${label}: ${value}`);
	}
}

function roleStateFlagValue(args: readonly string[], flag: string): string | undefined {
	const value = flagValue(args, flag);
	if (value === undefined && hasFlag(args, flag)) {
		throw new RalplanCommandError(2, `missing value for ${flag}.`);
	}
	return value;
}

function persistedRoleForStage(stage: RalplanStage): PersistedRole | undefined {
	if (stage === "planner" || stage === "revision") return "planner";
	if (stage === "architect" || stage === "critic") return stage;
	return undefined;
}

function suppliedPersistedRoleFlag(args: readonly string[], role: PersistedRole): string | undefined {
	const flags = PERSISTED_ROLE_FLAGS[role];
	if (hasFlag(args, flags.id)) return flags.id;
	if (hasFlag(args, flags.resumable)) return flags.resumable;
	return undefined;
}

/**
 * Parse the optional same-session persisted role-agent metadata that may ride
 * alongside a `--write`. Planner metadata rides planner/revision stages;
 * Architect and Critic metadata ride only their matching review lane. This is
 * an audit/routing hint, not a durable subagent registry.
 */
function parsePersistedRoleStateArgs(
	args: readonly string[],
	stage: RalplanStage,
): PersistedRoleStateUpdate | undefined {
	const role = persistedRoleForStage(stage);
	for (const candidate of PERSISTED_ROLES) {
		const suppliedFlag = suppliedPersistedRoleFlag(args, candidate);
		if (suppliedFlag && candidate !== role) {
			const expectedStages = candidate === "planner" ? "planner or revision" : candidate;
			throw new RalplanCommandError(
				2,
				`${suppliedFlag} is only valid with --stage ${expectedStages} (received ${stage}).`,
			);
		}
	}

	const fallbackFlagsPresent = [
		"--fallback-reason",
		"--fallback-attempted-id",
		"--fallback-stage-n",
		"--fallback-receipt-path",
	].some(flag => hasFlag(args, flag));
	if (!role) {
		if (fallbackFlagsPresent) {
			throw new RalplanCommandError(
				2,
				`--fallback-reason is only valid with --stage planner, revision, architect, or critic (received ${stage}).`,
			);
		}
		return undefined;
	}

	const flags = PERSISTED_ROLE_FLAGS[role];
	const subagentId = roleStateFlagValue(args, flags.id);
	const resumableRaw = roleStateFlagValue(args, flags.resumable);
	const fallbackReason = roleStateFlagValue(args, "--fallback-reason");
	const fallbackAttemptedId = roleStateFlagValue(args, "--fallback-attempted-id");
	const fallbackStageNRaw = roleStateFlagValue(args, "--fallback-stage-n");
	const fallbackReceiptPath = roleStateFlagValue(args, "--fallback-receipt-path");

	const anyPresent = [
		subagentId,
		resumableRaw,
		fallbackReason,
		fallbackAttemptedId,
		fallbackStageNRaw,
		fallbackReceiptPath,
	].some(value => value !== undefined);
	if (!anyPresent) return undefined;

	const update: PersistedRoleStateUpdate = { role };
	if (subagentId !== undefined) {
		assertSubagentId(subagentId, flags.id);
		update.subagentId = subagentId;
	}
	if (resumableRaw !== undefined) {
		update.resumable = parseBooleanFlag(resumableRaw, flags.resumable);
	}

	const anyFallback = [fallbackReason, fallbackAttemptedId, fallbackStageNRaw, fallbackReceiptPath].some(
		value => value !== undefined,
	);
	if (anyFallback) {
		if (!fallbackReason) {
			throw new RalplanCommandError(2, `--fallback-reason is required when recording ${role} fallback metadata.`);
		}
		if (!KNOWN_FALLBACK_REASONS.has(fallbackReason)) {
			throw new RalplanCommandError(
				2,
				`invalid --fallback-reason: ${fallbackReason}. Expected one of: ${[...KNOWN_FALLBACK_REASONS].join(", ")}.`,
			);
		}
		update.fallbackReason = fallbackReason;
		if (fallbackAttemptedId === undefined) {
			throw new RalplanCommandError(
				2,
				`--fallback-attempted-id is required when recording ${role} fallback metadata.`,
			);
		}
		assertSubagentId(fallbackAttemptedId, "--fallback-attempted-id");
		update.fallbackAttemptedId = fallbackAttemptedId;
		if (fallbackStageNRaw === undefined) {
			throw new RalplanCommandError(2, `--fallback-stage-n is required when recording ${role} fallback metadata.`);
		}
		update.fallbackStageN = parseStageN(fallbackStageNRaw);
		if (fallbackReceiptPath !== undefined) {
			if (fallbackReceiptPath.trim() === "") {
				throw new RalplanCommandError(2, "--fallback-receipt-path must not be empty.");
			}
			update.fallbackReceiptPath = fallbackReceiptPath;
		}
	}

	return update;
}

/** Extract the explicit lane verdict heading bound by a review artifact. */
function extractArtifactLaneVerdict(content: string, lane: RalplanReviewLane): string | undefined {
	const heading = lane === "critic" ? "Verdict" : "Architectural Status";
	const sections = [...content.matchAll(/^## ([^\r\n]+)\r?\n\s*([^\r\n]+)/gm)].filter(
		match => match[1].trim() === heading,
	);
	if (sections.length !== 1) return undefined;
	const token = sections[0]?.[2].trim().match(/^(?:\*\*([A-Z]+)\*\*|`([A-Z]+)`|([A-Z]+))\.?$/);
	const value = token?.[1] ?? token?.[2] ?? token?.[3];
	return value && LANE_VERDICTS[lane].has(value) ? value : undefined;
}

function assertArtifactMatchesLaneVerdict(update: LaneVerdictUpdate, content: string): void {
	if (extractArtifactLaneVerdict(content, update.lane) !== update.verdict) {
		throw new RalplanCommandError(2, "cannot persist ralplan review without a matching artifact-bound lane verdict");
	}
}

/** Parse the self-reported review verdict carried by a lane artifact write. */
function parseLaneVerdictArgs(
	args: readonly string[],
	stage: RalplanStage,
	stageN: number,
): LaneVerdictUpdate | undefined {
	const rawVerdict = roleStateFlagValue(args, "--lane-verdict");
	if (rawVerdict === undefined) return undefined;
	if (stage !== "architect" && stage !== "critic") {
		throw new RalplanCommandError(
			2,
			`--lane-verdict is only valid with --stage architect or critic (received ${stage}).`,
		);
	}
	const verdict = rawVerdict.trim().toUpperCase();
	if (!LANE_VERDICTS[stage].has(verdict)) {
		throw new RalplanCommandError(
			2,
			`invalid --lane-verdict for ${stage}: ${rawVerdict}. Expected one of: ${[...LANE_VERDICTS[stage]].join(", ")}.`,
		);
	}
	return { lane: stage, verdict, stageN };
}

/**
 * Snake-case projection of persisted role metadata for state JSON + receipts.
 * Omitted fields stay absent — an unknown resumability value is never encoded
 * as literal null.
 */
function persistedRoleStatePayload(update: PersistedRoleStateUpdate): Record<string, unknown> {
	const payload: Record<string, unknown> = {};
	const prefix = update.role;
	if (update.subagentId !== undefined) {
		payload[prefix === "planner" ? "planner_subagent_id" : `${prefix}_id`] = update.subagentId;
	}
	if (update.resumable !== undefined) payload[`${prefix}_resumable`] = update.resumable;
	if (update.fallbackReason !== undefined) payload[`${prefix}_fallback_reason`] = update.fallbackReason;
	if (update.fallbackAttemptedId !== undefined)
		payload[`${prefix}_fallback_attempted_id`] = update.fallbackAttemptedId;
	if (update.fallbackStageN !== undefined) payload[`${prefix}_fallback_stage_n`] = update.fallbackStageN;
	if (update.fallbackReceiptPath !== undefined) {
		payload[`${prefix}_fallback_receipt_path`] = update.fallbackReceiptPath;
	}
	return payload;
}

/**
 * Merge persisted role-agent metadata into the ralplan run-state JSON, optionally only for its active run.
 * This is a same-session audit/routing hint only; it does not create a durable
 * cross-process subagent registry, ledger entry, or additional state file.
 */
async function applyPersistedRoleStateUpdate(
	cwd: string,
	sessionId: string,
	update: PersistedRoleStateUpdate,
	expectedActiveRunId?: string,
): Promise<boolean> {
	const statePath = ralplanStatePath(cwd, sessionId);
	const existingRead = await readExistingStateForMutation(statePath);
	if (existingRead.kind === "corrupt") {
		throw new RalplanCommandError(
			2,
			`existing ralplan state is corrupt or tampered (${existingRead.error}); refusing to overwrite ${statePath}`,
		);
	}
	let existing: Record<string, unknown> = existingRead.kind === "valid" ? existingRead.value : {};
	if (ralplanClearSourceDigest(existing) !== undefined) return false;
	if (expectedActiveRunId !== undefined && existing.run_id !== expectedActiveRunId) return false;
	Object.assign(existing, persistedRoleStatePayload(update));
	if (typeof existing.skill !== "string") existing.skill = "ralplan";
	if (typeof existing.active !== "boolean") existing.active = true;
	if (typeof existing.current_phase !== "string") existing.current_phase = "planner";
	existing = migrateWorkflowState(existing, "ralplan").state;
	existing.updated_at = new Date().toISOString();
	await writeWorkflowEnvelopeAtomic(statePath, existing, {
		cwd,
		lockHeld: true,
		receipt: {
			cwd,
			skill: "ralplan",
			owner: "gjc-runtime",
			command: `gjc ralplan ${update.role}-state`,
			sessionId,
		},
		audit: { category: "state", verb: "write", owner: "gjc-runtime", skill: "ralplan", sessionId },
	});
	return true;
}

/** Merge a lane's self-reported verdict into the same-session ralplan run state, optionally only for its active run. */
async function applyLaneVerdictUpdate(
	cwd: string,
	sessionId: string,
	update: LaneVerdictUpdate,
	expectedActiveRunId?: string,
	replayContent?: string,
): Promise<boolean> {
	const statePath = ralplanStatePath(cwd, sessionId);
	const existingRead = await readExistingStateForMutation(statePath);
	if (existingRead.kind === "corrupt") {
		throw new RalplanCommandError(
			2,
			`existing ralplan state is corrupt or tampered (${existingRead.error}); refusing to overwrite ${statePath}`,
		);
	}
	let existing: Record<string, unknown> = existingRead.kind === "valid" ? existingRead.value : {};
	if (ralplanClearSourceDigest(existing) !== undefined) return false;
	if (expectedActiveRunId !== undefined && existing.run_id !== expectedActiveRunId) return false;
	if (
		existing.last_review_verdict_lane === update.lane &&
		existing.last_review_verdict_stage_n === update.stageN &&
		typeof existing.last_review_verdict === "string" &&
		existing.last_review_verdict !== update.verdict
	) {
		throw new RalplanCommandError(2, "refusing conflicting lane verdict for an existing ralplan artifact");
	}
	if (replayContent !== undefined) {
		// Same-pass sibling receipts remain replayable without replacing their
		// routing projection. Re-read under the state lock rather
		// than trusting the earlier deduplication snapshot.
		if (typeof existing.run_id !== "string") return false;
		const index = await loadRalplanIndexForCap(cwd, sessionId, existing.run_id);
		const latest = index.rows.at(-1);
		// A consensus pass is opened by planner/revision append order; stage_n
		// values may differ across lanes in the same pass (Planner-1,
		// Architect-2, Critic-3), so membership cannot be stage_n equality.
		let openerIndex = -1;
		for (let i = index.rows.length - 1; i >= 0; i--) {
			const row = index.rows[i];
			if (row?.stage === "planner" || row?.stage === "revision") {
				openerIndex = i;
				break;
			}
		}
		const replayRowIndex = index.rows.findLastIndex(row => row.stage === update.lane && row.stageN === update.stageN);
		if (replayRowIndex < 0) return false;
		if (openerIndex >= 0) {
			if (replayRowIndex <= openerIndex) return false;
			const openerStageN = index.rows[openerIndex]?.stageN;
			if (typeof openerStageN === "number" && update.stageN < openerStageN) return false;
		} else if (
			(latest?.stage !== "architect" && latest?.stage !== "critic") ||
			latest?.stageN !== update.stageN ||
			index.rows.some(row => (row.stageN ?? 0) > update.stageN)
		) {
			return false;
		}
		// State is authoritative for a completed same-stage write, including
		// older artifacts that did not carry a machine-readable verdict.
		if (
			existing.last_review_verdict_lane === update.lane &&
			existing.last_review_verdict_stage_n === update.stageN &&
			typeof existing.last_review_verdict === "string"
		) {
			if (existing.last_review_verdict !== update.verdict) {
				throw new RalplanCommandError(2, "refusing conflicting lane verdict for an existing ralplan artifact");
			}
			return true;
		}
		// A flag alone is not evidence of the original verdict after a crash.
		// Require one explicit verdict section in the hash-matched artifact.
		const artifactVerdict = extractArtifactLaneVerdict(replayContent, update.lane);
		if (artifactVerdict !== update.verdict) {
			throw new RalplanCommandError(
				2,
				"cannot repair ralplan review without a matching artifact-bound lane verdict",
			);
		}
		if (latest?.stage !== update.lane) return true;
		// Never replace a newer routing projection already persisted for this
		// pass by a sibling lane; still return the artifact-bound verdict for
		// the replayed lane. A newer same-lane replay may repair the projection.
		const persistedLane = existing.last_review_verdict_lane;
		const persistedStageN = existing.last_review_verdict_stage_n;
		const hasPersistedVerdict =
			typeof existing.last_review_verdict === "string" &&
			(persistedLane === "architect" || persistedLane === "critic") &&
			typeof persistedStageN === "number";
		if (hasPersistedVerdict) {
			const persistedRowIndex = index.rows.findLastIndex(
				row => row.stage === persistedLane && row.stageN === persistedStageN,
			);
			const persistedInCurrentPass = openerIndex >= 0 ? persistedRowIndex > openerIndex : persistedRowIndex >= 0;
			if (persistedInCurrentPass) {
				if (persistedLane === update.lane) {
					if (persistedStageN > update.stageN) return false;
					if (persistedStageN === update.stageN) return true;
				} else if (persistedStageN >= update.stageN) {
					return true;
				}
			}
		}
	}
	Object.assign(existing, {
		last_review_verdict: update.verdict,
		last_review_verdict_lane: update.lane,
		last_review_verdict_stage_n: update.stageN,
	});
	if (typeof existing.skill !== "string") existing.skill = "ralplan";
	if (typeof existing.active !== "boolean") existing.active = true;
	if (typeof existing.current_phase !== "string") existing.current_phase = "planner";
	existing = migrateWorkflowState(existing, "ralplan").state;
	existing.updated_at = new Date().toISOString();
	await writeWorkflowEnvelopeAtomic(statePath, existing, {
		cwd,
		lockHeld: true,
		receipt: { cwd, skill: "ralplan", owner: "gjc-runtime", command: "gjc ralplan lane-verdict", sessionId },
		audit: { category: "state", verb: "write", owner: "gjc-runtime", skill: "ralplan", sessionId },
	});
	return true;
}
function ralplanPlanningStuckIndexKey(entry: unknown): string | undefined {
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
	const record = entry as Record<string, unknown>;
	return record.planning_stuck === true ? "planning_stuck" : undefined;
}

async function recordRalplanPlanningStuck(cwd: string, resolved: ResolvedArtifactArgs, reason: string): Promise<void> {
	const { sessionId, runId } = resolved;
	const runDir = path.join(sessionPlansDir(cwd, sessionId), "ralplan", runId);
	const statePath = ralplanStatePath(cwd, sessionId);
	let existing = await readArtifactRunState(cwd, sessionId);
	await assertWritableArtifactRun(cwd, resolved, existing);
	await appendRalplanIndexIdempotent(
		path.join(runDir, "index.jsonl"),
		{
			event: "planning_stuck",
			planning_stuck: true,
			marker: PLANNING_STUCK_MARKER,
			reason,
			created_at: new Date().toISOString(),
		},
		{
			cwd,
			audit: { category: "ledger", verb: "append", owner: "gjc-runtime", skill: "ralplan", sessionId },
			key: ralplanPlanningStuckIndexKey,
		},
	);
	if (existing.run_id !== runId) return;
	existing.planning_stuck = { marker: PLANNING_STUCK_MARKER, reason };
	existing = migrateWorkflowState(existing, "ralplan").state;
	existing.updated_at = new Date().toISOString();
	await writeWorkflowEnvelopeAtomic(statePath, existing, {
		cwd,
		lockHeld: true,
		receipt: { cwd, skill: "ralplan", owner: "gjc-runtime", command: "gjc ralplan planning-stuck", sessionId },
		audit: { category: "state", verb: "write", owner: "gjc-runtime", skill: "ralplan", sessionId },
	});
}

async function readRalplanFinalAdmission(
	cwd: string,
	sessionId: string,
	runId: string,
): Promise<RalplanAutoHandoffResolution | undefined> {
	const index = await loadRalplanIndexForCap(cwd, sessionId, runId);
	if (index.rawText === undefined) return undefined;
	let finalAdmission: RalplanAutoHandoffResolution | undefined;
	for (const line of index.rawText.split(/\r?\n/)) {
		try {
			const row = JSON.parse(line) as Record<string, unknown>;
			if (row.stage === "final" && typeof row.path === "string" && typeof row.sha256 === "string") {
				finalAdmission = parseRalplanFinalAdmission(row.auto_handoff) ?? unavailableRalplanFinalAdmission();
			}
		} catch {
			// The artifact dedupe guard handles malformed ledger records separately.
		}
	}
	return finalAdmission;
}

async function readRalplanPlanningStuck(cwd: string, sessionId: string, runId: string): Promise<boolean> {
	const index = await loadRalplanIndexForCap(cwd, sessionId, runId);
	if (index.rawText === undefined) return index.indexPresent;
	if (index.indexPresent && index.rawLineCount > 0 && index.parseableLines === 0) return true;
	for (const line of index.rawText.split(/\r?\n/)) {
		if (!line.trim()) continue;
		try {
			const row = JSON.parse(line) as Record<string, unknown>;
			if (row.planning_stuck === true) return true;
		} catch {
			return true;
		}
	}
	return false;
}

async function persistRalplanFinalAdmission(
	cwd: string,
	sessionId: string,
	runId: string,
	admission: RalplanAutoHandoffResolution,
	publication: { id: string; sha256: string },
): Promise<void> {
	const statePath = ralplanStatePath(cwd, sessionId);
	const existingRead = await readExistingStateForMutation(statePath);
	if (existingRead.kind === "corrupt") {
		throw new RalplanCommandError(
			2,
			`existing ralplan state is corrupt or tampered (${existingRead.error}); refusing to record final admission`,
		);
	}
	let existing: Record<string, unknown> = existingRead.kind === "valid" ? existingRead.value : {};
	if (existing.run_id !== runId) return;
	const phase = typeof existing.current_phase === "string" ? existing.current_phase.trim() : "";
	if (getSkillManifest("ralplan").phaseLock.includes(phase) && (phase !== "final" || existing.active === false))
		return;
	const pending =
		existing.final_publication_pending &&
		typeof existing.final_publication_pending === "object" &&
		!Array.isArray(existing.final_publication_pending)
			? (existing.final_publication_pending as Record<string, unknown>)
			: undefined;
	if (
		pending?.publication_id !== publication.id ||
		pending.final_sha256 !== publication.sha256 ||
		pending.run_id !== runId
	)
		throw new RalplanCommandError(2, "final publication was superseded by a concurrent writer");
	const index = await loadRalplanIndexForCap(cwd, sessionId, runId);
	let lastFinalSha: string | undefined;
	for (const line of index.rawText?.split(/\r?\n/) ?? []) {
		if (!line.trim()) continue;
		try {
			const row = JSON.parse(line) as Record<string, unknown>;
			if (row.stage === "final" && typeof row.sha256 === "string") lastFinalSha = row.sha256;
		} catch {
			throw new RalplanCommandError(2, "final publication index is malformed");
		}
	}
	if (lastFinalSha !== publication.sha256)
		throw new RalplanCommandError(2, "final publication index does not match the active writer");
	existing.auto_handoff = admission;
	delete existing.final_publication_pending;
	existing = migrateWorkflowState(existing, "ralplan").state;
	existing.updated_at = new Date().toISOString();
	await writeWorkflowEnvelopeAtomic(statePath, existing, {
		cwd,
		lockHeld: true,
		receipt: { cwd, skill: "ralplan", owner: "gjc-runtime", command: "gjc ralplan final-admission", sessionId },
		audit: { category: "state", verb: "write", owner: "gjc-runtime", skill: "ralplan", sessionId },
	});
}

async function markRalplanFinalPublicationPending(
	cwd: string,
	resolved: ResolvedArtifactArgs,
	publication: { id: string; sha256: string },
	recoveryAdmission?: RalplanAutoHandoffResolution,
): Promise<boolean | "already-admitted"> {
	const { sessionId, runId } = resolved;
	const statePath = ralplanStatePath(cwd, sessionId);
	const existingRead = await readExistingStateForMutation(statePath);
	if (existingRead.kind === "corrupt")
		throw new RalplanCommandError(2, `existing ralplan state is corrupt or tampered (${existingRead.error})`);
	let existing: Record<string, unknown> = existingRead.kind === "valid" ? existingRead.value : {};
	const phase = typeof existing.current_phase === "string" ? existing.current_phase.trim() : "";
	// Active final is publication/approval, not a terminal lifecycle despite its stage phase lock.
	const phaseLocked =
		getSkillManifest("ralplan").phaseLock.includes(phase) && (phase !== "final" || existing.active === false);
	if (recoveryAdmission) {
		// An authenticated ledger can restore admission for the current final, not
		// reopen a later activation of the same run or replace a retirement record.
		if (!canRepairArtifactRetry(existing, resolved)) return false;
		if (phaseLocked || (existingRead.kind === "valid" && existing.run_id !== runId)) return false;
		const pending = existing.final_publication_pending as Record<string, unknown> | undefined;
		if (
			pending !== undefined &&
			(!pending ||
				typeof pending !== "object" ||
				Array.isArray(pending) ||
				pending.run_id !== runId ||
				pending.final_sha256 !== publication.sha256 ||
				(pending.stage_n !== undefined && pending.stage_n !== resolved.stageN))
		)
			return false;
		const index = await loadRalplanIndexForCap(cwd, sessionId, runId);
		let lastFinal: Record<string, unknown> | undefined;
		for (const line of index.rawText?.split(/\r?\n/) ?? []) {
			if (!line.trim()) continue;
			const row = JSON.parse(line) as Record<string, unknown>;
			if (row.stage === "final") lastFinal = row;
		}
		if (lastFinal?.sha256 !== publication.sha256 || lastFinal.stage_n !== resolved.stageN) return false;
		const receipt = existing.receipt as
			| { owner?: unknown; command?: unknown; content_sha256?: { covered_path?: unknown } }
			| undefined;
		if (
			pending === undefined &&
			receipt?.owner === "gjc-runtime" &&
			receipt.command === "gjc ralplan final-admission" &&
			JSON.stringify(parseRalplanFinalAdmission(existing.auto_handoff)) === JSON.stringify(recoveryAdmission) &&
			workflowEnvelopeChecksumStatus(existing) === "match" &&
			(await isSamePathIdentity(receipt.content_sha256?.covered_path, statePath))
		) {
			return "already-admitted";
		}
	} else {
		await assertWritableArtifactRun(cwd, resolved, existing);
		if (existing.run_id === runId && phaseLocked) {
			throw new RalplanCommandError(2, "cannot publish a new final after the Ralplan run reached a locked phase");
		}
		await reserveRalplanRunDirectory(cwd, sessionId, runId, true);
		await bindStagePredecessor(cwd, resolved, existing, publication.id, publication.sha256);
	}
	if (existing.run_id !== runId) {
		delete existing.planning_stuck;
		delete existing.auto_handoff;
		delete existing[RALPLAN_HANDOFF_BOUNDARY_FIELD];
		// A first final may establish the run directly after a planning handoff.
		if (existing.run_id !== undefined) {
			delete existing.handoff_from;
			delete existing.handoff_at;
			delete existing.upstream_handoff_at;
		}
		delete existing.final_admission_phase_transition;
		delete existing.ralplan_clear_from_sha256;
	}
	existing.skill = "ralplan";
	existing.version = WORKFLOW_STATE_VERSION;
	existing.session_id = sessionId;
	existing.run_id = runId;
	existing.active = true;
	existing.current_phase = "final";
	if (!recoveryAdmission || typeof existing.ralplan_generation !== "string") {
		existing.ralplan_generation = publication.id;
	}
	const startedAt = new Date().toISOString();
	existing.updated_at = startedAt;
	existing.final_publication_pending = {
		run_id: runId,
		stage_n: resolved.stageN,
		publication_id: publication.id,
		final_sha256: publication.sha256,
		started_at: startedAt,
	};
	existing = migrateWorkflowState(existing, "ralplan").state;
	await writeWorkflowEnvelopeAtomic(statePath, existing, {
		cwd,
		lockHeld: true,
		receipt: { cwd, skill: "ralplan", owner: "gjc-runtime", command: "gjc ralplan final-pending", sessionId },
		audit: { category: "state", verb: "write", owner: "gjc-runtime", skill: "ralplan", sessionId },
	});
	return true;
}

async function findExistingRalplanRunOwners(cwd: string, runId: string): Promise<string[]> {
	let entries: Dirent<string>[];
	try {
		entries = await fs.readdir(gjcRoot(cwd), { withFileTypes: true });
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		if (err.code === "ENOENT" || err.code === "ENOTDIR") return [];
		throw error;
	}

	const owners = await Promise.all(
		entries.map(async entry => {
			if (!entry.isDirectory()) return undefined;
			const sessionId = sessionIdFromDirName(entry.name);
			if (!sessionId) return undefined;

			const stateRead = await readExistingStateForMutation(ralplanStatePath(cwd, sessionId));
			const stateOwnsRun =
				stateRead.kind === "valid" &&
				typeof stateRead.value.run_id === "string" &&
				stateRead.value.run_id.trim() === runId;
			if (stateOwnsRun) return sessionId;

			try {
				const stat = await fs.stat(path.join(sessionPlansDir(cwd, sessionId), "ralplan", runId));
				return stat.isDirectory() ? sessionId : undefined;
			} catch (error) {
				const err = error as NodeJS.ErrnoException;
				if (err.code === "ENOENT" || err.code === "ENOTDIR") return undefined;
				throw error;
			}
		}),
	);
	return owners.filter((owner): owner is string => owner !== undefined).sort();
}

async function resolveArtifactSessionId(args: readonly string[], cwd: string, explicitRunId: string | undefined) {
	const flagSessionId = flagValue(args, "--session-id");
	const currentSession = resolveGjcSessionForWrite(cwd, {
		flagValue: flagSessionId,
		envSessionId: process.env.GJC_SESSION_ID,
	});
	if (!explicitRunId) return currentSession.gjcSessionId;

	const owners = await findExistingRalplanRunOwners(cwd, explicitRunId);
	if (owners.length === 0) return currentSession.gjcSessionId;
	if (owners.length > 1) {
		throw new RalplanCommandError(
			2,
			`ralplan run ${explicitRunId} has multiple owner sessions (${owners.join(", ")}); repair the fragmented run before writing`,
		);
	}

	const ownerSessionId = owners[0]!;
	if (flagSessionId !== undefined && currentSession.gjcSessionId !== ownerSessionId) {
		throw new RalplanCommandError(
			2,
			`ralplan run ${explicitRunId} is owned by session ${ownerSessionId}, not ${currentSession.gjcSessionId}`,
		);
	}
	return ownerSessionId;
}

async function resolveArtifactArgs(
	args: readonly string[],
	cwd: string,
	artifactBaseCwd: string = cwd,
	options: { confineArtifactRoot?: string; beforeStateLock?: (sessionId: string) => Promise<void> } = {},
): Promise<ResolvedArtifactArgs> {
	const stage = flagValue(args, "--stage");
	if (!stage) throw new RalplanCommandError(2, "--stage is required for ralplan --write");
	assertKnownStage(stage);

	const stageN = parseStageN(flagValue(args, "--stage_n"));

	const rawArtifact = flagValue(args, "--artifact");
	const artifactEnvName = flagValue(args, "--artifact-env");
	const artifactSources = [rawArtifact, artifactEnvName].filter(value => value !== undefined);
	if (artifactSources.length === 0 || artifactSources.some(value => value === "")) {
		throw new RalplanCommandError(2, "--artifact or --artifact-env is required for ralplan --write");
	}
	if (artifactSources.length > 1) {
		throw new RalplanCommandError(2, "--artifact and --artifact-env are mutually exclusive");
	}
	if (artifactEnvName !== undefined && artifactEnvName !== GJC_RALPLAN_ARTIFACT_ENV) {
		throw new RalplanCommandError(2, `--artifact-env must be ${GJC_RALPLAN_ARTIFACT_ENV}`);
	}

	const explicitRunId = flagValue(args, "--run-id")?.trim() || process.env.GJC_RALPLAN_RUN_ID?.trim() || undefined;
	if (explicitRunId) assertSafePathComponent(explicitRunId, "run-id");

	const sessionId = await resolveArtifactSessionId(args, cwd, explicitRunId);
	assertSafePathComponent(sessionId, "session-id");
	if (options.beforeStateLock) await options.beforeStateLock(sessionId);
	const { selection, runId } = await withWorkflowStateLock(
		ralplanStatePath(cwd, sessionId),
		async () => {
			const selection = artifactRunSelection(await readArtifactRunState(cwd, sessionId));
			if (!explicitRunId && selection.clearFrom !== undefined) {
				throw new RalplanCommandError(
					2,
					"cannot write an implicit artifact for a retired Ralplan run; start a new task",
				);
			}
			let runId = explicitRunId || selection.runId || sessionId;
			if (!explicitRunId && !selection.runId && selection.generation !== undefined) {
				// Keep the default name for a fresh workspace, but never use it
				// to adopt artifacts belonging to an earlier generation.
				try {
					await fs.lstat(path.join(sessionPlansDir(cwd, sessionId), "ralplan", runId));
					runId = randomUUID();
				} catch (error) {
					if (getErrorCode(error) !== "ENOENT") throw error;
				}
			}
			return { selection, runId };
		},
		{ cwd },
	);
	assertSafePathComponent(runId, "run-id");

	const artifact =
		artifactEnvName !== undefined
			? (process.env[GJC_RALPLAN_ARTIFACT_ENV] ?? "")
			: await resolveArtifactContent(rawArtifact!, artifactBaseCwd, {
					confineRoot: options.confineArtifactRoot,
				});
	if (artifact === "") {
		throw new RalplanCommandError(2, "artifact content is empty");
	}
	return {
		stage: stage as RalplanStage,
		stageN,
		runId,
		selection,
		artifact,
		sessionId,
		json: hasFlag(args, "--json"),
	};
}

interface PersistedArtifact {
	runId: string;
	path: string;
	stage: RalplanStage;
	stageN: number;
	sha256: string;
	createdAt: string;
	pendingApprovalPath?: string;
}

/** Keep the writer-side ralplan ledger within the bound enforced by state-runtime. */
const RALPLAN_MAX_INDEX_BYTES = 1024 * 1024;
const RALPLAN_MAX_INDEX_RECOVERY_BYTES = 8 * 1024 * 1024;

/**
 * Content-addressed identity for an `index.jsonl` row: a repeated `--write` of the
 * same `(stage, stage_n)` at identical content (same sha256) is the #638 duplicate
 * the append must collapse. Rows missing these fields opt out of dedup.
 */
function ralplanIndexKey(entry: unknown): string | undefined {
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
	const record = entry as Record<string, unknown>;
	const { stage, stage_n, sha256 } = record;
	if (typeof stage !== "string" || typeof stage_n !== "number" || typeof sha256 !== "string") return undefined;
	return `${stage}\u0000${stage_n}\u0000${sha256}`;
}

function serializeRalplanIndexEntries(entries: readonly unknown[]): string {
	return entries.map(entry => `${JSON.stringify(entry)}\n`).join("");
}

/**
 * Compact the append-only ralplan ledger without dropping the current final receipt.
 * The newest row and newest planning-stuck marker are also retained so a write can
 * never report success while silently losing the receipt it just persisted.
 */
function compactRalplanIndexEntries(entries: readonly unknown[]): unknown[] {
	let latestFinal = -1;
	let latestPlanningStuck = -1;
	for (const [index, entry] of entries.entries()) {
		if (entry && typeof entry === "object" && !Array.isArray(entry)) {
			const record = entry as Record<string, unknown>;
			if (record.stage === "final") latestFinal = index;
			if (record.planning_stuck === true) latestPlanningStuck = index;
		}
	}
	const retained = entries.map((entry, index) => ({
		entry,
		bytes: Buffer.byteLength(`${JSON.stringify(entry)}\n`, "utf8"),
		protected: index === entries.length - 1 || index === latestFinal || index === latestPlanningStuck,
	}));
	let totalBytes = retained.reduce((total, item) => total + item.bytes, 0);
	while (totalBytes > RALPLAN_MAX_INDEX_BYTES) {
		const removable = retained.findIndex(item => !item.protected);
		if (removable < 0) {
			throw new RalplanCommandError(2, "ralplan index live receipt set exceeds the 1 MiB bound");
		}
		totalBytes -= retained[removable]!.bytes;
		retained.splice(removable, 1);
	}
	return retained.map(item => item.entry);
}

/** Append a ralplan index row under the ledger lock, compacting before the write. */
async function appendRalplanIndexIdempotent(
	targetPath: string,
	entry: unknown,
	options: AppendJsonlIdempotentOptions,
): Promise<AppendJsonlIdempotentResult> {
	const { key, equals, ...writeOptions } = options;
	const resolvedTargetPath = path.resolve(options.cwd ?? process.cwd(), targetPath);
	return await withWorkflowStateLock(
		targetPath,
		async () => {
			const raw = (await readRalplanIndexBounded(resolvedTargetPath)) ?? "";
			const existing: unknown[] = [];
			let malformed = false;
			for (const line of raw.split(/\r?\n/)) {
				const trimmed = line.trim();
				if (!trimmed) continue;
				try {
					existing.push(JSON.parse(trimmed));
				} catch {
					malformed = true;
				}
			}
			const candidateKey = key ? key(entry) : undefined;
			const duplicate = equals
				? existing.find(item => equals(entry, item))
				: candidateKey === undefined
					? undefined
					: existing.find(item => key?.(item) === candidateKey);
			const candidateLine = `${JSON.stringify(entry)}\n`;
			if (Buffer.byteLength(raw, "utf8") + Buffer.byteLength(candidateLine, "utf8") <= RALPLAN_MAX_INDEX_BYTES) {
				if (duplicate !== undefined) return { path: resolvedTargetPath, appended: false, duplicate };
				await appendJsonl(targetPath, entry, writeOptions);
				return { path: resolvedTargetPath, appended: true };
			}
			if (malformed) throw new RalplanCommandError(2, "oversized ralplan index contains malformed JSON");
			const next = duplicate === undefined ? [...existing, entry] : existing;
			const compacted = compactRalplanIndexEntries(next);
			const serialized = serializeRalplanIndexEntries(compacted);
			const existingSerialized = serializeRalplanIndexEntries(existing);
			if (serialized !== existingSerialized) {
				await writeTextAtomic(targetPath, serialized, writeOptions);
			}
			return duplicate === undefined
				? { path: resolvedTargetPath, appended: true }
				: { path: resolvedTargetPath, appended: false, duplicate };
		},
		options,
	);
}

/** The Planner/revision artifact a review receipt was actually written against. */
interface RalplanReviewPlannerBinding {
	stage: "planner" | "revision";
	stage_n: number;
	path: string;
	sha256: string;
}

function isReviewLaneStage(stage: RalplanStage): stage is "architect" | "critic" {
	return stage === "architect" || stage === "critic";
}

function parseReviewPlannerBinding(value: unknown): RalplanReviewPlannerBinding | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	if (record.stage !== "planner" && record.stage !== "revision") return undefined;
	const stageN = record.stage_n;
	if (typeof stageN !== "number" || !Number.isInteger(stageN) || stageN < 1 || stageN > 999) return undefined;
	if (typeof record.path !== "string" || record.path.trim().length === 0) return undefined;
	if (typeof record.sha256 !== "string" || record.sha256.trim().length === 0) return undefined;
	const rawSha = record.sha256.startsWith("sha256:") ? record.sha256.slice(7) : record.sha256;
	if (!/^[0-9a-f]{64}$/i.test(rawSha)) return undefined;
	return { stage: record.stage, stage_n: stageN, path: record.path, sha256: rawSha.toLowerCase() };
}

/** Latest persisted Planner/revision receipt before a new review write. */
function latestPlannerBindingFromIndex(indexText: string | undefined): RalplanReviewPlannerBinding | undefined {
	if (indexText === undefined) return undefined;
	let latest: RalplanReviewPlannerBinding | undefined;
	for (const line of indexText.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let row: unknown;
		try {
			row = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (!row || typeof row !== "object" || Array.isArray(row)) continue;
		const record = row as Record<string, unknown>;
		if (record.stage !== "planner" && record.stage !== "revision") continue;
		const binding = parseReviewPlannerBinding({
			stage: record.stage,
			stage_n: record.stage_n,
			path: record.path,
			sha256: record.sha256,
		});
		if (binding) latest = binding;
	}
	return latest;
}

function reviewPlannerBindingSidecarPath(runDir: string, stage: RalplanStage, stageN: number): string {
	return path.join(runDir, `stage-${pad2(stageN)}-${stage}.planner.json`);
}

async function readReviewPlannerBindingSidecar(filePath: string): Promise<RalplanReviewPlannerBinding | undefined> {
	try {
		return parseReviewPlannerBinding(JSON.parse(await fs.readFile(filePath, "utf8")));
	} catch {
		return undefined;
	}
}

function sameReviewPlannerBinding(left: RalplanReviewPlannerBinding, right: RalplanReviewPlannerBinding): boolean {
	return (
		left.stage === right.stage &&
		left.stage_n === right.stage_n &&
		left.path === right.path &&
		left.sha256 === right.sha256
	);
}

function indexHasReviewPlannerBinding(indexText: string | undefined, binding: RalplanReviewPlannerBinding): boolean {
	if (indexText === undefined) return false;
	for (const line of indexText.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let row: unknown;
		try {
			row = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (!row || typeof row !== "object" || Array.isArray(row)) continue;
		const record = row as Record<string, unknown>;
		if (record.stage !== binding.stage || record.stage_n !== binding.stage_n) continue;
		const rowBinding = parseReviewPlannerBinding({
			stage: record.stage,
			stage_n: record.stage_n,
			path: record.path,
			sha256: record.sha256,
		});
		if (rowBinding && sameReviewPlannerBinding(rowBinding, binding)) return true;
	}
	return false;
}

async function plannerArtifactMatchesBinding(runDir: string, binding: RalplanReviewPlannerBinding): Promise<boolean> {
	const candidate = path.isAbsolute(binding.path) ? binding.path : path.resolve(runDir, binding.path);
	try {
		const [runReal, artifactReal] = await Promise.all([fs.realpath(runDir), fs.realpath(candidate)]);
		const relative = path.relative(runReal, artifactReal);
		if (relative.startsWith("..") || path.isAbsolute(relative)) return false;
		const stat = await fs.stat(artifactReal);
		if (!stat.isFile()) return false;
		const digest = createHash("sha256")
			.update(await fs.readFile(artifactReal))
			.digest("hex");
		return digest === binding.sha256;
	} catch {
		return false;
	}
}

/** Derive the latest Planner binding only when the indexed artifact still matches it. */
async function validatedReviewPlannerBinding(
	cwd: string,
	sessionId: string,
	runId: string,
	indexText: string | undefined,
): Promise<RalplanReviewPlannerBinding | undefined> {
	const binding = latestPlannerBindingFromIndex(indexText);
	if (!binding || !indexHasReviewPlannerBinding(indexText, binding)) return undefined;
	const runDir = path.join(sessionPlansDir(cwd, sessionId), "ralplan", runId);
	if (!(await plannerArtifactMatchesBinding(runDir, binding))) return undefined;
	return binding;
}

/** Prefer a verified sidecar binding, falling back to the validated indexed Planner artifact. */
async function resolveRepairReviewPlannerBinding(
	cwd: string,
	sessionId: string,
	runId: string,
	stage: RalplanStage,
	stageN: number,
	indexText: string | undefined,
	fallback: RalplanReviewPlannerBinding | undefined,
): Promise<RalplanReviewPlannerBinding | undefined> {
	const runDir = path.join(sessionPlansDir(cwd, sessionId), "ralplan", runId);
	const sidecar = await readReviewPlannerBindingSidecar(reviewPlannerBindingSidecarPath(runDir, stage, stageN));
	if (
		sidecar &&
		indexHasReviewPlannerBinding(indexText, sidecar) &&
		(await plannerArtifactMatchesBinding(runDir, sidecar))
	) {
		return sidecar;
	}
	return fallback;
}

/** Fill an indexed legacy review row's Planner binding without rewriting its existing receipt. */
async function persistIndexedReviewPlannerBinding(
	cwd: string,
	resolved: Pick<ResolvedArtifactArgs, "sessionId" | "runId" | "stage" | "stageN">,
	existing: ExistingStageArtifact,
	binding: RalplanReviewPlannerBinding,
): Promise<void> {
	const runDir = path.join(sessionPlansDir(cwd, resolved.sessionId), "ralplan", resolved.runId);
	await writeArtifact(
		reviewPlannerBindingSidecarPath(runDir, resolved.stage, resolved.stageN),
		`${JSON.stringify(binding)}\n`,
		{
			cwd,
			audit: {
				category: "artifact",
				verb: "write",
				owner: "gjc-runtime",
				skill: "ralplan",
				sessionId: resolved.sessionId,
			},
		},
	);
	await appendRalplanIndexIdempotent(
		path.join(runDir, "index.jsonl"),
		{
			stage: resolved.stage,
			stage_n: resolved.stageN,
			path: existing.path,
			created_at: existing.createdAt,
			sha256: existing.sha256,
			planner_receipt: binding,
		},
		{
			cwd,
			audit: {
				category: "ledger",
				verb: "append",
				owner: "gjc-runtime",
				skill: "ralplan",
				sessionId: resolved.sessionId,
			},
			equals: (candidate, existingRow) => {
				if (
					!candidate ||
					typeof candidate !== "object" ||
					Array.isArray(candidate) ||
					!existingRow ||
					typeof existingRow !== "object" ||
					Array.isArray(existingRow)
				)
					return false;
				const candidateRecord = candidate as Record<string, unknown>;
				const existingRecord = existingRow as Record<string, unknown>;
				if (
					candidateRecord.stage !== existingRecord.stage ||
					candidateRecord.stage_n !== existingRecord.stage_n ||
					candidateRecord.path !== existingRecord.path ||
					candidateRecord.sha256 !== existingRecord.sha256
				)
					return false;
				const candidateBinding = parseReviewPlannerBinding(candidateRecord.planner_receipt);
				const existingBinding = parseReviewPlannerBinding(existingRecord.planner_receipt);
				return (
					candidateBinding !== undefined &&
					existingBinding !== undefined &&
					sameReviewPlannerBinding(candidateBinding, existingBinding)
				);
			},
		},
	);
}

async function persistArtifact(
	resolved: ResolvedArtifactArgs,
	cwd: string,
	content: string,
	sha256: string,
	finalAdmission?: RalplanAutoHandoffResolution,
	plannerBinding?: RalplanReviewPlannerBinding,
): Promise<PersistedArtifact> {
	const runDir = path.join(sessionPlansDir(cwd, resolved.sessionId), "ralplan", resolved.runId);

	const fileName = `stage-${pad2(resolved.stageN)}-${resolved.stage}.md`;
	const filePath = path.join(runDir, fileName);
	if (plannerBinding) {
		await writeArtifact(
			reviewPlannerBindingSidecarPath(runDir, resolved.stage, resolved.stageN),
			`${JSON.stringify(plannerBinding)}\n`,
			{
				cwd,
				audit: {
					category: "artifact",
					verb: "write",
					owner: "gjc-runtime",
					skill: "ralplan",
					sessionId: resolved.sessionId,
				},
			},
		);
	}
	await writeArtifact(filePath, content, {
		cwd,
		audit: {
			category: "artifact",
			verb: "write",
			owner: "gjc-runtime",
			skill: "ralplan",
			sessionId: resolved.sessionId,
		},
	});

	const createdAt = new Date().toISOString();
	const indexEntry = {
		stage: resolved.stage,
		stage_n: resolved.stageN,
		path: filePath,
		created_at: createdAt,
		sha256,
		...(plannerBinding ? { planner_receipt: plannerBinding } : {}),
		...(finalAdmission ? { auto_handoff: finalAdmission } : {}),
	};
	await appendRalplanIndexIdempotent(path.join(runDir, "index.jsonl"), indexEntry, {
		cwd,
		audit: {
			category: "ledger",
			verb: "append",
			owner: "gjc-runtime",
			skill: "ralplan",
			sessionId: resolved.sessionId,
		},
		key: ralplanIndexKey,
	});

	let pendingApprovalPath: string | undefined;
	if (resolved.stage === "final") {
		pendingApprovalPath = path.join(runDir, "pending-approval.md");
		await writeArtifact(pendingApprovalPath, content, {
			cwd,
			audit: {
				category: "artifact",
				verb: "write",
				owner: "gjc-runtime",
				skill: "ralplan",
				sessionId: resolved.sessionId,
			},
		});
	}

	return {
		runId: resolved.runId,
		path: filePath,
		stage: resolved.stage,
		stageN: resolved.stageN,
		sha256,
		createdAt,
		pendingApprovalPath,
	};
}

/** The persisted `(stage, stage_n)` artifact recorded in a run's `index.jsonl`. */
interface ExistingStageArtifact {
	path: string;
	sha256: string;
	createdAt: string;
	autoHandoff?: RalplanAutoHandoffResolution;
	plannerReceipt?: RalplanReviewPlannerBinding;
}

function parseRalplanFinalAdmission(value: unknown): RalplanAutoHandoffResolution | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const admission = value as Record<string, unknown>;
	const executionBoundary =
		admission.executionBoundary === undefined
			? undefined
			: parseRalplanExecutionBoundary(admission.executionBoundary);
	if (
		!RALPLAN_AUTO_HANDOFF_TARGETS.has(admission.configuredTarget as RalplanAutoHandoffTarget) ||
		!RALPLAN_AUTO_HANDOFF_TARGETS.has(admission.effectiveTarget as RalplanAutoHandoffTarget) ||
		(typeof admission.degradationReason !== "string" && admission.degradationReason !== null) ||
		typeof admission.source !== "string" ||
		(admission.executionBoundary !== undefined && executionBoundary === undefined)
	) {
		return undefined;
	}
	return {
		configuredTarget: admission.configuredTarget as RalplanAutoHandoffTarget,
		effectiveTarget: admission.effectiveTarget as RalplanAutoHandoffTarget,
		degradationReason: typeof admission.degradationReason === "string" ? admission.degradationReason : null,
		source: admission.source,
		...(executionBoundary ? { executionBoundary } : {}),
	};
}

function unavailableRalplanFinalAdmission(executionBoundary?: RalplanExecutionBoundary): RalplanAutoHandoffResolution {
	return {
		configuredTarget: "off",
		effectiveTarget: "off",
		degradationReason: "admission_unavailable",
		source: "ledger",
		...(executionBoundary ? { executionBoundary } : {}),
	};
}

/**
 * Find the most recent complete `index.jsonl` row for a `(stage, stage_n)` pair
 * in the single ledger snapshot used by the dedupe guard and both budget gates.
 * A parseable row missing `path` or `sha256` is intentionally treated as missing
 * so the deterministic on-disk probe can repair the crash gap.
 */
function findExistingStageArtifact(
	indexText: string | undefined,
	stage: RalplanStage,
	stageN: number,
): ExistingStageArtifact | undefined {
	if (indexText === undefined) return undefined;
	let match: ExistingStageArtifact | undefined;
	for (const line of indexText.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let row: unknown;
		try {
			row = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (!row || typeof row !== "object" || Array.isArray(row)) continue;
		const record = row as Record<string, unknown>;
		if (record.stage !== stage || record.stage_n !== stageN) continue;
		if (typeof record.path !== "string" || typeof record.sha256 !== "string") continue;
		match = {
			path: record.path,
			sha256: record.sha256,
			createdAt: typeof record.created_at === "string" ? record.created_at : "",
			...(stage === "final" ? { autoHandoff: parseRalplanFinalAdmission(record.auto_handoff) } : {}),
			...(isReviewLaneStage(stage) ? { plannerReceipt: parseReviewPlannerBinding(record.planner_receipt) } : {}),
		};
	}
	return match;
}

interface OnDiskStageArtifact {
	path: string;
	sha256: string;
}

/** Probe the deterministic artifact path left by a crash before ledger append. */
async function findOnDiskStageArtifact(
	cwd: string,
	resolved: Pick<ResolvedArtifactArgs, "sessionId" | "runId" | "stage" | "stageN">,
): Promise<OnDiskStageArtifact | undefined> {
	const filePath = path.join(
		sessionPlansDir(cwd, resolved.sessionId),
		"ralplan",
		resolved.runId,
		`stage-${pad2(resolved.stageN)}-${resolved.stage}.md`,
	);
	try {
		const content = await fs.readFile(filePath, "utf8");
		return { path: filePath, sha256: createHash("sha256").update(content).digest("hex") };
	} catch (error) {
		const code = getErrorCode(error);
		if (code === "ENOENT" || code === "ENOTDIR") return undefined;
		throw error;
	}
}

async function readVerifiedFinalArtifact(
	stageN: number,
	stageArtifact: Pick<OnDiskStageArtifact, "path" | "sha256">,
): Promise<Buffer> {
	const stageContent = await fs.readFile(stageArtifact.path);
	const stageSha256 = createHash("sha256").update(stageContent).digest("hex");
	if (stageSha256 !== stageArtifact.sha256) {
		throw new RalplanCommandError(
			2,
			`refusing to deduplicate ralplan final stage ${stageN}: stage artifact sha256 mismatch at ${stageArtifact.path} (ledger sha256=${stageArtifact.sha256}, artifact sha256=${stageSha256}).`,
		);
	}
	return stageContent;
}

/** Ensure a deduplicated final stage still has its byte-identical pending-approval copy. */
async function ensureFinalPendingApproval(
	cwd: string,
	resolved: Pick<ResolvedArtifactArgs, "sessionId" | "runId" | "stageN">,
	stageArtifact: Pick<OnDiskStageArtifact, "path" | "sha256">,
): Promise<string> {
	const pendingApprovalPath = path.join(
		sessionPlansDir(cwd, resolved.sessionId),
		"ralplan",
		resolved.runId,
		"pending-approval.md",
	);
	const stageContent = await readVerifiedFinalArtifact(resolved.stageN, stageArtifact);
	const stageSha256 = stageArtifact.sha256;

	let pendingContent: Buffer;
	try {
		pendingContent = await fs.readFile(pendingApprovalPath);
	} catch (error) {
		if (getErrorCode(error) !== "ENOENT") throw error;
		await writeArtifact(pendingApprovalPath, stageContent.toString("utf8"), {
			cwd,
			audit: {
				category: "artifact",
				verb: "write",
				owner: "gjc-runtime",
				skill: "ralplan",
				sessionId: resolved.sessionId,
			},
		});
		return pendingApprovalPath;
	}

	const pendingSha256 = createHash("sha256").update(pendingContent).digest("hex");
	if (!pendingContent.equals(stageContent) || pendingSha256 !== stageSha256) {
		throw new RalplanCommandError(
			2,
			`refusing to deduplicate ralplan final stage ${resolved.stageN}: pending approval content mismatch at ${pendingApprovalPath} (stage sha256=${stageSha256}, pending sha256=${pendingSha256}).`,
		);
	}
	return pendingApprovalPath;
}

/** Append the missing row for a deterministic artifact that survived a crash gap. */
async function repairMissingStageArtifactLedger(
	cwd: string,
	resolved: Pick<ResolvedArtifactArgs, "sessionId" | "runId" | "stage" | "stageN">,
	onDisk: OnDiskStageArtifact,
	finalAdmission?: RalplanAutoHandoffResolution,
	plannerBinding?: RalplanReviewPlannerBinding,
): Promise<ExistingStageArtifact> {
	const createdAt = new Date().toISOString();
	const indexEntry = {
		stage: resolved.stage,
		stage_n: resolved.stageN,
		path: onDisk.path,
		created_at: createdAt,
		sha256: onDisk.sha256,
		...(plannerBinding ? { planner_receipt: plannerBinding } : {}),
		...(finalAdmission ? { auto_handoff: finalAdmission } : {}),
	};
	const result = await appendRalplanIndexIdempotent(
		path.join(sessionPlansDir(cwd, resolved.sessionId), "ralplan", resolved.runId, "index.jsonl"),
		indexEntry,
		{
			cwd,
			audit: {
				category: "ledger",
				verb: "append",
				owner: "gjc-runtime",
				skill: "ralplan",
				sessionId: resolved.sessionId,
			},
			key: ralplanIndexKey,
		},
	);
	const duplicate = result.duplicate;
	if (duplicate && typeof duplicate === "object" && !Array.isArray(duplicate)) {
		const record = duplicate as Record<string, unknown>;
		if (typeof record.path === "string" && typeof record.sha256 === "string") {
			return {
				path: record.path,
				sha256: record.sha256,
				createdAt: typeof record.created_at === "string" ? record.created_at : createdAt,
				...(resolved.stage === "final"
					? {
							autoHandoff:
								parseRalplanFinalAdmission(record.auto_handoff) ??
								finalAdmission ??
								unavailableRalplanFinalAdmission(),
						}
					: {}),
			};
		}
	}
	return {
		path: onDisk.path,
		sha256: onDisk.sha256,
		createdAt,
		...(resolved.stage === "final" ? { autoHandoff: finalAdmission ?? unavailableRalplanFinalAdmission() } : {}),
	};
}

/**
 * Read and parse the run's `index.jsonl` rows. Best-effort: returns [] when the
 * file is absent or unreadable so HUD sync never fails on a missing index.
 */
async function readRalplanIndexRows(cwd: string, sessionId: string, runId: string): Promise<RalplanIndexRow[]> {
	try {
		const indexPath = path.join(sessionPlansDir(cwd, sessionId), "ralplan", runId, "index.jsonl");
		const text = await fs.readFile(indexPath, "utf8");
		const rows: RalplanIndexRow[] = [];
		for (const line of text.split(/\r?\n/)) {
			const row = parseRalplanIndexLine(line);
			if (row) rows.push(row);
		}
		return rows;
	} catch {
		return [];
	}
}

/** Read the lane verdict from ralplan run state without making HUD sync fail on state read errors. */
async function readRalplanLastReviewVerdict(cwd: string, sessionId: string): Promise<string | undefined> {
	try {
		const existingRead = await readExistingStateForMutation(ralplanStatePath(cwd, sessionId));
		return existingRead.kind === "valid" && typeof existingRead.value.last_review_verdict === "string"
			? existingRead.value.last_review_verdict
			: undefined;
	} catch {
		return undefined;
	}
}

async function syncRalplanHud(options: {
	cwd: string;
	sessionId: string;
	generation?: string;
	modeLockHeld?: true;
	repairProjection?: SyncSkillActiveStateOptions["repairProjection"];
	stage: string;
	pendingApproval: boolean;
	iteration?: number;
	runId?: string;
	reviewPassBudget?: number;
	latestSummary?: string;
}): Promise<void> {
	if (!options.generation) return;
	try {
		// Builds may run outside the mode-state lock. The publisher checks the generation
		// supplied by the writer under that lock, not whichever run happens to be active now.
		await syncSkillActiveState({
			cwd: options.cwd,
			skill: "ralplan",
			active: true,
			phase: options.stage,
			sessionId: options.sessionId,
			source: "gjc-ralplan-native",
			hud: await buildRalplanHud(options),
			ralplanGeneration: options.generation,
			ralplanModeLockHeld: options.modeLockHeld,
			repairProjection: options.repairProjection,
		});
	} catch {
		// HUD sync is best-effort and must not change command semantics.
	}
}

async function repairRalplanFinalReplay(
	cwd: string,
	resolved: ResolvedArtifactArgs,
	mode: Record<string, unknown>,
	sha256: string,
	admission: RalplanAutoHandoffResolution,
): Promise<void> {
	const publication = { id: randomUUID(), sha256 };
	const { sessionId, runId } = resolved;
	const marked = await markRalplanFinalPublicationPending(cwd, resolved, publication, admission);
	if (!marked) return;
	if (marked === true) await persistRalplanFinalAdmission(cwd, sessionId, runId, admission, publication);
	await repairStageProjection(cwd, resolved, mode, sha256);
}

async function repairStageProjection(
	cwd: string,
	resolved: ResolvedArtifactArgs,
	mode: Record<string, unknown>,
	sha256: string,
): Promise<void> {
	const { sessionId, stageN, runId, stage } = resolved;
	// Validate the mode as read before recovery rewrites its admission receipt.
	const generation = mode.ralplan_generation;
	const proof = mode.stage_projection_from as Record<string, unknown> | undefined;
	if (
		mode.active !== true ||
		mode.run_id !== runId ||
		mode.current_phase !== stage ||
		mode.session_id !== sessionId ||
		typeof generation !== "string" ||
		proof?.generation !== generation ||
		proof.stage !== stage ||
		proof.stage_n !== stageN ||
		proof.artifact_sha256 !== sha256 ||
		typeof proof.entry_sha256 !== "string" ||
		workflowEnvelopeChecksumStatus(mode) !== "match"
	) {
		return;
	}

	await syncRalplanHud({
		cwd,
		sessionId,
		generation,
		modeLockHeld: true,
		stage,
		runId,
		pendingApproval: stage === "final",
		iteration: stageN,
		latestSummary: `persisted ${stage} stage ${stageN}`,
		repairProjection: {
			// Absence could mean that a successor already removed the entry.
			allowMissing: false,
			predecessorSha256: proof.entry_sha256,
		},
	});
}

async function buildRalplanHud(options: {
	cwd: string;
	stage: string;
	pendingApproval: boolean;
	iteration?: number;
	latestSummary?: string;
	runId?: string;
	sessionId?: string;
	reviewPassBudget?: number;
}) {
	let iterationFromIndex: number | undefined;
	let stages: string | undefined;
	let architectPasses: number | undefined;
	let criticPasses: number | undefined;
	let verdict: string | undefined;
	let autoHandoff: RalplanAutoHandoffResolution | undefined;
	let planningStuck = false;
	if (options.runId && options.sessionId) {
		const [rows, lastReviewVerdict, persistedAutoHandoff, persistedPlanningStuck] = await Promise.all([
			readRalplanIndexRows(options.cwd, options.sessionId, options.runId),
			readRalplanLastReviewVerdict(options.cwd, options.sessionId),
			readRalplanFinalAdmission(options.cwd, options.sessionId, options.runId),
			readRalplanPlanningStuck(options.cwd, options.sessionId, options.runId),
		]);
		verdict = lastReviewVerdict;
		autoHandoff = persistedAutoHandoff;
		planningStuck = persistedPlanningStuck;
		if (rows.length > 0) {
			const summary = summarizeRalplanIndex(rows);
			iterationFromIndex = summary.iteration;
			stages = formatRalplanStagePresence(summary.currentStages);
			architectPasses = summary.currentStages.filter(stage => stage === "architect").length;
			criticPasses = summary.currentStages.filter(stage => stage === "critic").length;
		}
	}
	return buildRalplanHudSummary({
		stage: options.stage,
		iteration: options.iteration,
		iterationFromIndex,
		stages,
		architectPasses,
		criticPasses,
		reviewPassBudget: options.reviewPassBudget,
		verdict,
		autoHandoff,
		planningStuck,
		pendingApproval: options.pendingApproval,
		latestSummary: options.latestSummary,
		updatedAt: new Date().toISOString(),
	});
}

/**
 * Disposition-stage artifacts are machine-checkable JSON. Validate, enforce
 * authoritative same-pass provenance against the run index, and re-serialize to
 * canonical form so join gates and re-review share one shape (#2902 / #3013).
 */
function normalizeDispositionArtifact(raw: string, expectedStageN: number, indexText: string | undefined): string {
	try {
		const indexedArtifacts = buildIndexedReviewArtifacts(indexText);
		const doc = parseReviewConflictDocument(raw, {
			expectedStageN,
			indexedArtifacts,
		});
		return serializeReviewConflictDocument(doc);
	} catch (error) {
		throw new RalplanCommandError(
			2,
			`invalid ralplan disposition artifact: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/** Parse complete path/sha256 rows from a run `index.jsonl` snapshot for provenance. */
function buildIndexedReviewArtifacts(indexText: string | undefined): Map<string, IndexedReviewArtifact> {
	const map = new Map<string, IndexedReviewArtifact>();
	if (indexText === undefined) return map;
	for (const line of indexText.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let row: unknown;
		try {
			row = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (!row || typeof row !== "object" || Array.isArray(row)) continue;
		const record = row as Record<string, unknown>;
		if (typeof record.stage !== "string") continue;
		if (typeof record.stage_n !== "number" || !Number.isInteger(record.stage_n)) continue;
		if (typeof record.path !== "string" || typeof record.sha256 !== "string") continue;
		// Last complete row for an identity wins (matches findExistingStageArtifact).
		map.set(reviewArtifactIndexKey(record.stage, record.stage_n), {
			path: record.path,
			sha256: record.sha256,
		});
	}
	return map;
}

function scrubImported(value: string): string {
	return sanitizeImportedString(value);
}

/** Scrub, then trim the same way the disposition parser does. An empty result is not an id. */
function canonicalDispositionId(value: string): string {
	const canonical = scrubImported(value).trim();
	if (canonical === "") {
		throw new RalplanCommandError(
			2,
			"refusing to persist ralplan disposition: credential scrub removed an identifier",
		);
	}
	return canonical;
}

/**
 * Scrub a validated disposition, then rebuild conflict ids from the scrubbed
 * finding and target ids. Only `sourceReceipt.path` and `sourceReceipt.sha256`
 * stay literal. A result that no longer parses is refused instead of stored.
 */
function scrubDispositionDocument(normalized: string): string {
	const doc = parseReviewConflictDocument(normalized);
	const findingIds = new Map(
		doc.findings.map(finding => [finding.findingId, canonicalDispositionId(finding.findingId)]),
	);
	const targetIds = new Map<string, string>();
	const originalsByScrubbedTarget = new Map<string, string>();
	for (const finding of doc.findings) {
		const canonical = canonicalDispositionId(finding.targetId);
		const prior = originalsByScrubbedTarget.get(canonical);
		if (prior !== undefined && prior !== finding.targetId) {
			throw new RalplanCommandError(
				2,
				"refusing to persist ralplan disposition: distinct target ids collapse after credential scrub",
			);
		}
		originalsByScrubbedTarget.set(canonical, finding.targetId);
		targetIds.set(finding.targetId, canonical);
	}
	const priorConflicts = doc.conflicts.map(conflict => ({
		conflictId: conflict.conflictId,
		targetId: conflict.targetId,
		findingIds: [...conflict.findingIds] as [string, string],
	}));
	for (const finding of doc.findings) {
		finding.findingId = findingIds.get(finding.findingId) ?? finding.findingId;
		finding.targetId = targetIds.get(finding.targetId) ?? finding.targetId;
		finding.evidence = scrubImported(finding.evidence);
		if (finding.proposedOwner !== undefined) finding.proposedOwner = scrubImported(finding.proposedOwner);
	}
	for (const disposition of doc.dispositions) {
		const prior = priorConflicts.find(conflict => conflict.conflictId === disposition.conflictId);
		if (!prior) {
			throw new RalplanCommandError(2, "refusing to persist ralplan disposition: conflict id did not survive scrub");
		}
		const targetId = targetIds.get(prior.targetId) ?? canonicalDispositionId(prior.targetId);
		const mapped = prior.findingIds.map(id => findingIds.get(id) ?? canonicalDispositionId(id));
		const [left, right] = mapped[0]! <= mapped[1]! ? [mapped[0]!, mapped[1]!] : [mapped[1]!, mapped[0]!];
		disposition.conflictId = `conflict:${targetId}:${left}:${right}`;
		disposition.rationale = scrubImported(disposition.rationale);
		disposition.decisionOwner = scrubImported(disposition.decisionOwner);
		disposition.affectedSections = disposition.affectedSections.map(section => scrubImported(section));
		if (disposition.dispositionedAt !== undefined)
			disposition.dispositionedAt = scrubImported(disposition.dispositionedAt);
	}
	const raw = JSON.parse(serializeReviewConflictDocument(doc)) as Record<string, unknown>;
	delete raw.conflicts;
	let rewritten: ReturnType<typeof parseReviewConflictDocument>;
	try {
		rewritten = parseReviewConflictDocument(`${JSON.stringify(raw, null, 2)}\n`);
	} catch (error) {
		throw new RalplanCommandError(
			2,
			`refusing to persist ralplan disposition: credential scrub broke the document (${error instanceof Error ? error.message : String(error)})`,
		);
	}
	return serializeReviewConflictDocument(rewritten);
}

/**
 * Credential scrub for a ralplan stage body. The result is what
 * `gjc ralplan --write` hashes and stores.
 */
export function scrubRalplanPersistedBody(stage: string, content: string): string {
	const normalized = content.endsWith("\n") ? content : `${content}\n`;
	if (stage === "disposition") return scrubDispositionDocument(normalized);
	const scrubbed = sanitizeImportedString(normalized);
	return scrubbed.endsWith("\n") ? scrubbed : `${scrubbed}\n`;
}

async function handleArtifactWrite(
	args: readonly string[],
	cwd: string,
	agentDir?: string,
	skipProjectSettings = false,
): Promise<RalplanCommandResult> {
	// #4693: explicit --worktree-root binds every persistence root to the selected
	// canonical worktree; the invocation cwd survives only for --artifact input
	// file resolution. Validation happens here, before any state/artifact write.
	const target = await resolveRalplanTargetRoot(args, cwd);
	const persistCwd = target.root;
	if (target.explicit) await assertExplicitTargetGjcNotSymlinked(persistCwd);
	const resolved = await resolveArtifactArgs(args, persistCwd, cwd, {
		confineArtifactRoot: target.explicit ? cwd : undefined,
		beforeStateLock: async sessionId => {
			if (target.explicit) {
				await enforceRalplanRepositoryBinding(persistCwd, sessionId, { exactWorktreeRoot: true });
			}
		},
	});
	// The state lock creates its parent `.gjc` tree, so explicit-target ownership
	// must fail closed before the lock is acquired; otherwise a linked worktree
	// receives an empty fragmented `.gjc` even though the write is rejected.
	// The in-lock enforcement below still re-checks binding authority.
	if (target.explicit) {
		await enforceRalplanRepositoryBinding(persistCwd, resolved.sessionId, { exactWorktreeRoot: true });
	}
	return withWorkflowStateLock(
		ralplanStatePath(persistCwd, resolved.sessionId),
		() => writeResolvedArtifact(args, cwd, target, resolved, agentDir, skipProjectSettings),
		{ cwd: persistCwd },
	);
}

/** Keep mode ownership through stage, index, pending approval, and projection publication. */
async function writeResolvedArtifact(
	args: readonly string[],
	cwd: string,
	target: RalplanTargetRoot,
	resolved: ResolvedArtifactArgs,
	agentDir?: string,
	skipProjectSettings = false,
): Promise<RalplanCommandResult> {
	const persistCwd = target.root;
	const mode = await readArtifactRunState(persistCwd, resolved.sessionId);
	const persistedRoleState = parsePersistedRoleStateArgs(args, resolved.stage);
	const laneVerdict = parseLaneVerdictArgs(args, resolved.stage, resolved.stageN);
	// Fail closed before stage persistence / path writes when cwd drifted to a sibling repo.
	const repositoryBinding = await enforceRalplanRepositoryBinding(persistCwd, resolved.sessionId, {
		exactWorktreeRoot: target.explicit,
	});
	// Artifact file paths (when --artifact points at a file) must stay under the bound
	// worktree in cwd-based mode. Explicit-target mode confines the file to the
	// invoking cwd (including realpath/symlink escape) before the content is read.
	const rawArtifact = flagValue(args, "--artifact");
	if (rawArtifact && !isRestrictedRoleAgentBash()) {
		const candidate = path.isAbsolute(rawArtifact) ? rawArtifact : path.resolve(cwd, rawArtifact);
		try {
			const stat = await fs.stat(candidate);
			if (stat.isFile() && !target.explicit) {
				assertPathUnderRepositoryBinding(repositoryBinding, candidate);
			}
		} catch (error) {
			if (error instanceof RepositoryBindingError) {
				throw new RalplanCommandError(2, `ralplan repository binding rejected: ${error.message}`);
			}
			// Non-file / missing path is inline content; resolveArtifactContent already handled it.
		}
	}

	// Read the ledger once before persistence. The dedupe guard, both gates, and
	// disposition provenance consume this same snapshot so no additional ledger
	// read can slip between gate evaluation and persistence.
	const indexLoad = await loadRalplanIndexForCap(persistCwd, resolved.sessionId, resolved.runId);
	const reviewPlannerBinding = isReviewLaneStage(resolved.stage)
		? await validatedReviewPlannerBinding(persistCwd, resolved.sessionId, resolved.runId, indexLoad.rawText)
		: undefined;

	// Disposition stage: fail-closed parse/normalize with authoritative receipts (#2902).
	const normalizedArtifact =
		resolved.stage === "disposition"
			? normalizeDispositionArtifact(resolved.artifact, resolved.stageN, indexLoad.rawText)
			: resolved.artifact;
	// Scrub before the content hash. The ledger, dedupe, and pending-approval copy
	// all trust this digest, so it has to name the bytes that actually land on disk.
	const content = scrubRalplanPersistedBody(resolved.stage, normalizedArtifact);
	const sha256 = createHash("sha256").update(content).digest("hex");

	// Duplicate-write guard: a second `--write` for the same (stage, stage_n) must not
	// silently clobber the artifact or append a duplicate ledger row. Classify before any
	// state mutation so a conflict never regresses run-state phase.
	let existingArtifact = findExistingStageArtifact(indexLoad.rawText, resolved.stage, resolved.stageN);
	if (existingArtifact) {
		if (existingArtifact.sha256 !== sha256) {
			throw new RalplanCommandError(
				2,
				`refusing to overwrite ralplan ${resolved.stage} stage ${resolved.stageN} at ${existingArtifact.path}: an artifact with different content already exists (existing sha256=${existingArtifact.sha256}, new sha256=${sha256}). Use a new --stage_n to record another pass.`,
			);
		}
		if (resolved.stage === "final") {
			if (!canRepairArtifactRetry(mode, resolved)) {
				await readVerifiedFinalArtifact(resolved.stageN, existingArtifact);
				return buildDeduplicatedResult(resolved, existingArtifact, sha256, persistCwd, repositoryBinding);
			}
			await ensureFinalPendingApproval(persistCwd, resolved, existingArtifact);
			await appendRalplanIndexIdempotent(
				path.join(sessionPlansDir(persistCwd, resolved.sessionId), "ralplan", resolved.runId, "index.jsonl"),
				{
					stage: "final",
					stage_n: resolved.stageN,
					path: existingArtifact.path,
					created_at: existingArtifact.createdAt,
					sha256: existingArtifact.sha256,
					...(existingArtifact.autoHandoff ? { auto_handoff: existingArtifact.autoHandoff } : {}),
				},
				{
					cwd: persistCwd,
					key: ralplanIndexKey,
					audit: {
						category: "ledger",
						verb: "append",
						owner: "gjc-runtime",
						skill: "ralplan",
						sessionId: resolved.sessionId,
					},
				},
			);
			// The artifact and its authenticated ledger receipt are durable before the
			// current-session admission projection. Repair that projection after a
			// crash in the gap, before returning the deduplicated receipt.
			if (existingArtifact.autoHandoff) {
				const planningStuck = await readRalplanPlanningStuck(persistCwd, resolved.sessionId, resolved.runId);
				await repairRalplanFinalReplay(
					persistCwd,
					resolved,
					mode,
					sha256,
					applyRalplanPlanningStuckOverride(existingArtifact.autoHandoff, planningStuck),
				);
			}
		} else if (canRepairArtifactRetry(mode, resolved)) {
			if (
				isReviewLaneStage(resolved.stage) &&
				reviewPlannerBinding &&
				resolved.stageN >= reviewPlannerBinding.stage_n &&
				!existingArtifact.plannerReceipt
			) {
				await persistIndexedReviewPlannerBinding(persistCwd, resolved, existingArtifact, reviewPlannerBinding);
				existingArtifact = { ...existingArtifact, plannerReceipt: reviewPlannerBinding };
			}
			await repairStageProjection(persistCwd, resolved, mode, sha256);
		}
		const appliedLaneVerdict =
			laneVerdict &&
			(await applyLaneVerdictUpdate(persistCwd, resolved.sessionId, laneVerdict, resolved.runId, content))
				? laneVerdict
				: undefined;
		return await buildDeduplicatedResult(
			resolved,
			existingArtifact,
			sha256,
			persistCwd,
			repositoryBinding,
			appliedLaneVerdict,
		);
	}

	// `persistArtifact` writes the artifact before its ledger row. If a process crashed
	// in that gap, an identical retry repairs the row and remains a normal deduplicated
	// receipt; a differing retry retains the ordinary no-overwrite refusal.
	const onDiskArtifact = await findOnDiskStageArtifact(persistCwd, resolved);
	if (onDiskArtifact) {
		if (onDiskArtifact.sha256 !== sha256) {
			throw new RalplanCommandError(
				2,
				`refusing to overwrite ralplan ${resolved.stage} stage ${resolved.stageN} at ${onDiskArtifact.path}: an artifact with different content already exists (existing sha256=${onDiskArtifact.sha256}, new sha256=${sha256}). Use a new --stage_n to record another pass.`,
			);
		}
		if (!canRepairArtifactRetry(mode, resolved)) {
			const createdAt = (await fs.stat(onDiskArtifact.path)).mtime.toISOString();
			return buildDeduplicatedResult(
				resolved,
				{ ...onDiskArtifact, createdAt },
				sha256,
				persistCwd,
				repositoryBinding,
			);
		}
		let recoveryFinalAdmission: RalplanAutoHandoffResolution | undefined;
		if (resolved.stage === "final") {
			await ensureFinalPendingApproval(persistCwd, resolved, onDiskArtifact);
			// Preserve the authenticated run boundary while keeping automatic
			// handoff disabled so recovered approval-required finals stay verifiable.
			recoveryFinalAdmission = unavailableRalplanFinalAdmission(
				await readRalplanExecutionBoundary(persistCwd, resolved.sessionId, resolved.runId),
			);
		}
		if (laneVerdict) assertArtifactMatchesLaneVerdict(laneVerdict, content);
		const repairedArtifact = await repairMissingStageArtifactLedger(
			persistCwd,
			resolved,
			onDiskArtifact,
			recoveryFinalAdmission,
			isReviewLaneStage(resolved.stage)
				? await resolveRepairReviewPlannerBinding(
						persistCwd,
						resolved.sessionId,
						resolved.runId,
						resolved.stage,
						resolved.stageN,
						indexLoad.rawText,
						reviewPlannerBinding && resolved.stageN >= reviewPlannerBinding.stage_n
							? reviewPlannerBinding
							: undefined,
					)
				: undefined,
		);
		if (resolved.stage === "final") {
			await repairRalplanFinalReplay(persistCwd, resolved, mode, sha256, recoveryFinalAdmission!);
		} else {
			await repairStageProjection(persistCwd, resolved, mode, sha256);
		}
		let appliedPersistedRoleState: PersistedRoleStateUpdate | undefined;
		if (
			persistedRoleState &&
			(await applyPersistedRoleStateUpdate(persistCwd, resolved.sessionId, persistedRoleState, resolved.runId))
		) {
			appliedPersistedRoleState = persistedRoleState;
		}
		let appliedLaneVerdict: LaneVerdictUpdate | undefined;
		if (
			laneVerdict &&
			(await applyLaneVerdictUpdate(persistCwd, resolved.sessionId, laneVerdict, resolved.runId, content))
		) {
			appliedLaneVerdict = laneVerdict;
		}
		return await buildDeduplicatedResult(
			resolved,
			repairedArtifact,
			sha256,
			persistCwd,
			repositoryBinding,
			appliedLaneVerdict,
			appliedPersistedRoleState,
		);
	}

	// Consensus iteration budget (#3165): refuse new planner/revision openers past the cap.
	// Dedupe returns above so identical re-writes never stuck-signal. Non-openers (architect,
	// critic, final, …) remain allowed so operators can escalate without auto-implementation.
	if (laneVerdict) assertArtifactMatchesLaneVerdict(laneVerdict, content);
	// On-disk opener artifacts floor the count so a wiped/truncated/malformed index.jsonl cannot
	// under-count and fail open after prior planner/revision writes.
	//
	// The mode lock keeps retirement from splitting gate evaluation and publication.
	const [onDiskOpeners, onDiskLaneArtifacts, iterationLimit, laneLimit] = await Promise.all([
		countRalplanOnDiskOpeners(persistCwd, resolved.sessionId, resolved.runId),
		countRalplanOnDiskLaneArtifacts(persistCwd, resolved.sessionId, resolved.runId),
		resolveRalplanMaxIterations(persistCwd, agentDir, skipProjectSettings),
		resolveRalplanMaxReviewPassesPerLane(persistCwd, agentDir, skipProjectSettings),
	]);
	const capDecision = evaluateRalplanIterationCap({
		rows: indexLoad.rows,
		stage: resolved.stage,
		maxIterations: iterationLimit.maxIterations,
		iterationFloor: onDiskOpeners,
	});
	if (!capDecision.allowed) {
		await recordRalplanPlanningStuck(persistCwd, resolved, capDecision.reason);
		return buildPlanningStuckResult({
			json: resolved.json,
			stage: resolved.stage,
			stageN: resolved.stageN,
			runId: resolved.runId,
			decision: capDecision,
			source: iterationLimit.source,
		});
	}
	const laneBudgetDecision = evaluateRalplanReviewLaneBudget({
		rows: indexLoad.rows,
		stage: resolved.stage,
		maxReviewPassesPerLane: laneLimit.maxReviewPassesPerLane,
		onDiskLaneCounts: onDiskLaneArtifacts,
	});
	if (!laneBudgetDecision.allowed) {
		await recordRalplanPlanningStuck(persistCwd, resolved, laneBudgetDecision.reason);
		return buildLaneBudgetStuckResult({
			json: resolved.json,
			stage: resolved.stage,
			stageN: resolved.stageN,
			runId: resolved.runId,
			decision: laneBudgetDecision,
			source: laneLimit.source,
		});
	}

	let autoHandoff: RalplanAutoHandoffResolution | undefined;
	let finalPublication: { id: string; sha256: string } | undefined;
	if (resolved.stage === "final") {
		// Resolve and validate the configured admission before any final artifact or
		// state write. The ledger row below is the durable receipt for deduplicated
		// retries; state is only a current-session projection.
		autoHandoff = await resolveRalplanAutoHandoff(persistCwd, {
			agentDir,
			skipProjectSettings,
			planningStuck: await readRalplanPlanningStuck(persistCwd, resolved.sessionId, resolved.runId),
			executionBoundary: await readRalplanExecutionBoundary(persistCwd, resolved.sessionId, resolved.runId),
		});
		finalPublication = { id: randomUUID(), sha256 };
		await markRalplanFinalPublicationPending(persistCwd, resolved, finalPublication);
	}
	// Keep run-state `current_phase` coherent with the stage being persisted.
	const generation = finalPublication?.id ?? (await persistActiveRunId(persistCwd, resolved, sha256));
	const persisted = await persistArtifact(resolved, persistCwd, content, sha256, autoHandoff, reviewPlannerBinding);
	if (persistedRoleState) {
		await applyPersistedRoleStateUpdate(persistCwd, resolved.sessionId, persistedRoleState, resolved.runId);
	}
	if (laneVerdict) {
		await applyLaneVerdictUpdate(persistCwd, resolved.sessionId, laneVerdict, resolved.runId);
	}
	if (autoHandoff) {
		await persistRalplanFinalAdmission(
			persistCwd,
			resolved.sessionId,
			resolved.runId,
			autoHandoff,
			finalPublication!,
		);
	}
	await writeSessionActivityMarker(persistCwd, resolved.sessionId, {
		writer: "ralplan-runtime",
		path: persisted.path,
	});
	await syncRalplanHud({
		cwd: persistCwd,
		sessionId: resolved.sessionId,
		generation,
		modeLockHeld: true,
		stage: persisted.stage,
		runId: persisted.runId,
		pendingApproval: persisted.stage === "final",
		iteration: persisted.stageN,
		reviewPassBudget: laneLimit.maxReviewPassesPerLane,
		latestSummary: `persisted ${persisted.stage} stage ${persisted.stageN}`,
	});
	const reviewBudgetWarning =
		laneBudgetDecision.lane && laneBudgetDecision.finalSlot && laneBudgetDecision.maxReviewPassesPerLane > 1
			? {
					lane: laneBudgetDecision.lane,
					passes: laneBudgetDecision.projectedPasses,
					max: laneBudgetDecision.maxReviewPassesPerLane,
				}
			: undefined;

	const payload: Record<string, unknown> = {
		session_id: resolved.sessionId,
		run_id: persisted.runId,
		path: persisted.path,
		stage: persisted.stage,
		stage_n: persisted.stageN,
		sha256: persisted.sha256,
		repository_binding: repositoryBinding,
		created_at: persisted.createdAt,
	};
	if (persisted.pendingApprovalPath) payload.pending_approval_path = persisted.pendingApprovalPath;
	if (persistedRoleState) payload[`${persistedRoleState.role}_state`] = persistedRoleStatePayload(persistedRoleState);
	if (reviewBudgetWarning) payload.review_budget_warning = reviewBudgetWarning;
	if (laneVerdict) payload.lane_verdict = { lane: laneVerdict.lane, verdict: laneVerdict.verdict };
	if (autoHandoff) payload.auto_handoff = autoHandoff;

	const stdout = resolved.json
		? `${JSON.stringify(payload, null, 2)}\n`
		: `${reviewBudgetWarning ? `Warning: ralplan ${reviewBudgetWarning.lane} review budget final slot used (${reviewBudgetWarning.passes}/${reviewBudgetWarning.max}).\n` : ""}Persisted ralplan ${persisted.stage} stage ${persisted.stageN} at ${persisted.path}.\n`;
	return { status: 0, stdout };
}

/**
 * Deterministic receipt for an identical repeated `--write`. Ledger-backed duplicates
 * do not rewrite artifacts, append rows, or churn run state; a crash-gap repair may
 * complete riding persisted role/lane metadata before returning this receipt.
 */
function applyRalplanPlanningStuckOverride(
	admission: RalplanAutoHandoffResolution,
	planningStuck: boolean,
): RalplanAutoHandoffResolution {
	return planningStuck ? { ...admission, effectiveTarget: "off", degradationReason: "planning_stuck" } : admission;
}

async function buildDeduplicatedResult(
	resolved: ResolvedArtifactArgs,
	existing: ExistingStageArtifact,
	sha256: string,
	cwd: string,
	repositoryBinding: RepositoryBinding,
	laneVerdict?: LaneVerdictUpdate,
	persistedRoleState?: PersistedRoleStateUpdate,
): Promise<RalplanCommandResult> {
	const payload: Record<string, unknown> = {
		session_id: resolved.sessionId,
		run_id: resolved.runId,
		path: existing.path,
		stage: resolved.stage,
		stage_n: resolved.stageN,
		sha256,
		repository_binding: repositoryBinding,
		created_at: existing.createdAt,
		deduplicated: true,
	};
	if (laneVerdict) payload.lane_verdict = { lane: laneVerdict.lane, verdict: laneVerdict.verdict };
	if (persistedRoleState) {
		payload[`${persistedRoleState.role}_state`] = persistedRoleStatePayload(persistedRoleState);
	}
	if (resolved.stage === "final") {
		payload.pending_approval_path = path.join(
			sessionPlansDir(cwd, resolved.sessionId),
			"ralplan",
			resolved.runId,
			"pending-approval.md",
		);
		const planningStuck = await readRalplanPlanningStuck(cwd, resolved.sessionId, resolved.runId);
		payload.auto_handoff = applyRalplanPlanningStuckOverride(
			existing.autoHandoff ?? unavailableRalplanFinalAdmission(),
			planningStuck,
		);
	}
	const stdout = resolved.json
		? `${JSON.stringify(payload, null, 2)}\n`
		: `ralplan ${resolved.stage} stage ${resolved.stageN} already persisted at ${existing.path} (identical content; no changes written).\n`;
	return { status: 0, stdout };
}

/* -------------------------------- handoff -------------------------------- */

interface ConsensusHandoffArgs {
	interactive: boolean;
	deliberate: boolean;
	executionBoundary?: RalplanExecutionBoundary;
	architectKind?: string;
	criticKind?: string;
	sessionId: string;
	task: string;
	json: boolean;
}

function extractPositionalTask(args: readonly string[]): string {
	const parts: string[] = [];
	let skipNext = false;
	for (const arg of args) {
		if (skipNext) {
			skipNext = false;
			continue;
		}
		if (VALUE_FLAGS.has(arg)) {
			skipNext = true;
			continue;
		}
		if (arg === "--interactive" || arg === "--deliberate" || arg === "--write" || arg === "--json") continue;
		if (arg.startsWith("-")) {
			throw new RalplanCommandError(2, `unknown flag for gjc ralplan: ${arg}`);
		}
		parts.push(arg);
	}
	return parts.join(" ").trim();
}

function resolveConsensusArgs(args: readonly string[], cwd: string): ConsensusHandoffArgs {
	if (hasFlag(args, "--lane-verdict")) {
		throw new RalplanCommandError(2, "--lane-verdict is only supported with gjc ralplan --write.");
	}
	const executionBoundaryFlag = parseRalplanExecutionBoundaryArgs(args);
	if (executionBoundaryFlag.present && "error" in executionBoundaryFlag) {
		throw new RalplanCommandError(2, executionBoundaryFlag.error);
	}
	const executionBoundary = executionBoundaryFlag.present ? executionBoundaryFlag.value : undefined;
	const architectKind = flagValue(args, "--architect")?.trim() || undefined;
	if (architectKind && !KNOWN_ARCHITECT_KINDS.has(architectKind)) {
		throw new RalplanCommandError(
			2,
			`unknown --architect kind: ${architectKind}. Expected one of: ${[...KNOWN_ARCHITECT_KINDS].join(", ")}.`,
		);
	}
	const criticKind = flagValue(args, "--critic")?.trim() || undefined;
	if (criticKind && !KNOWN_CRITIC_KINDS.has(criticKind)) {
		throw new RalplanCommandError(
			2,
			`unknown --critic kind: ${criticKind}. Expected one of: ${[...KNOWN_CRITIC_KINDS].join(", ")}.`,
		);
	}
	const session = resolveGjcSessionForWrite(cwd, {
		flagValue: flagValue(args, "--session-id"),
		envSessionId: process.env.GJC_SESSION_ID,
	});
	const sessionId = session.gjcSessionId;
	assertSafePathComponent(sessionId, "session-id");
	const task = extractPositionalTask(args);
	return {
		interactive: hasFlag(args, "--interactive"),
		deliberate: hasFlag(args, "--deliberate"),
		...(executionBoundary ? { executionBoundary } : {}),
		architectKind,
		criticKind,
		sessionId,
		task,
		json: hasFlag(args, "--json"),
	};
}

async function seedRalplanState(
	cwd: string,
	resolved: ConsensusHandoffArgs,
	explicitTarget = false,
): Promise<{
	statePath: string;
	runId: string;
	generation: string;
	repositoryBinding: RepositoryBinding;
	executionBoundary?: RalplanExecutionBoundary;
}> {
	const statePath = ralplanStatePath(cwd, resolved.sessionId);
	return withWorkflowStateLock(
		statePath,
		async () => {
			const existingStateRead = await readExistingStateForMutation(statePath);
			if (existingStateRead.kind === "corrupt")
				throw new RalplanCommandError(
					2,
					`existing ralplan state is corrupt or tampered (${existingStateRead.error}); refusing to overwrite ${statePath}`,
				);
			const existingStateIsActive = existingStateRead.kind === "valid" && existingStateRead.value.active === true;
			const existingRunId =
				existingStateRead.kind === "valid" && typeof existingStateRead.value.run_id === "string"
					? existingStateRead.value.run_id.trim() || undefined
					: undefined;
			const rawExistingBoundary = existingStateIsActive ? existingStateRead.value.execution_boundary : undefined;
			const existingBoundary =
				rawExistingBoundary === undefined ? undefined : parseRalplanExecutionBoundary(rawExistingBoundary);
			if (rawExistingBoundary !== undefined && !existingBoundary) {
				throw new RalplanCommandError(2, "existing ralplan state has an invalid execution boundary");
			}
			const rawHandoffBoundary = existingStateIsActive
				? existingStateRead.value[RALPLAN_HANDOFF_BOUNDARY_FIELD]
				: undefined;
			const handoffBoundary =
				rawHandoffBoundary === undefined ? undefined : parseRalplanExecutionBoundary(rawHandoffBoundary);
			if (rawHandoffBoundary !== undefined && !handoffBoundary) {
				throw new RalplanCommandError(2, "existing ralplan state has an invalid handoff execution boundary");
			}
			if (handoffBoundary !== undefined) {
				if (existingBoundary === undefined || existingBoundary !== handoffBoundary) {
					throw new RalplanCommandError(
						2,
						"ralplan execution boundary is missing or conflicts with its bound autoresearch handoff",
					);
				}
				if (resolved.executionBoundary !== undefined && resolved.executionBoundary !== handoffBoundary) {
					throw new RalplanCommandError(
						2,
						`ralplan execution boundary "${resolved.executionBoundary}" conflicts with its bound autoresearch handoff "${handoffBoundary}"`,
					);
				}
			}
			if (existingBoundary === "plan-only" && resolved.executionBoundary === "approval-required") {
				throw new RalplanCommandError(2, "ralplan plan-only execution boundary cannot be relaxed");
			}
			const executionBoundary =
				existingBoundary === "plan-only" || resolved.executionBoundary === "plan-only"
					? "plan-only"
					: (existingBoundary ?? resolved.executionBoundary);
			const generation = randomUUID();
			let runId = existingRunId ?? resolved.sessionId;
			if (existingStateRead.kind === "valid" && existingStateRead.value.active === false) {
				// An inactive envelope still names its historical artifacts. Do not resume that run.
				runId = generation;
			} else if (!existingRunId) {
				// No authoritative run identity: only use the default name if nothing has claimed it before.
				const runDir = path.join(sessionPlansDir(cwd, resolved.sessionId), "ralplan", resolved.sessionId);
				try {
					await fs.lstat(runDir);
					runId = generation;
				} catch (error) {
					if (getErrorCode(error) !== "ENOENT") throw error;
				}
			}
			assertSafePathComponent(runId, "run-id");
			const now = new Date().toISOString();
			const repositoryBinding = existingRunId
				? await enforceRalplanRepositoryBinding(cwd, resolved.sessionId, { exactWorktreeRoot: explicitTarget })
				: publicRepositoryBinding(await captureRepositoryBinding(cwd, { displayPath: cwd }));
			const payload: Record<string, unknown> = {
				active: true,
				current_phase: "planner",
				skill: "ralplan",
				version: WORKFLOW_STATE_VERSION,
				mode: resolved.deliberate ? "deliberate" : "short",
				interactive: resolved.interactive,
				task: resolved.task,
				run_id: runId,
				ralplan_generation: generation,
				updated_at: now,
				repository_binding: repositoryBinding,
			};
			if (executionBoundary) payload.execution_boundary = executionBoundary;
			if (handoffBoundary) payload[RALPLAN_HANDOFF_BOUNDARY_FIELD] = handoffBoundary;
			if (existingStateRead.kind === "valid" && existingStateRead.value.active === true) {
				for (const field of ["handoff_from", "handoff_at"] as const) {
					if (typeof existingStateRead.value[field] === "string") payload[field] = existingStateRead.value[field];
				}
			}
			if (resolved.architectKind) payload.architect_kind = resolved.architectKind;
			if (resolved.criticKind) payload.critic_kind = resolved.criticKind;
			if (resolved.sessionId) payload.session_id = resolved.sessionId;
			await reserveRalplanRunDirectory(cwd, resolved.sessionId, runId, runId === existingRunId);
			await writeWorkflowEnvelopeAtomic(statePath, payload, {
				cwd,
				lockHeld: true,
				receipt: {
					cwd,
					skill: "ralplan",
					owner: "gjc-runtime",
					command: "gjc ralplan seed",
					sessionId: resolved.sessionId,
				},
				audit: {
					category: "state",
					verb: "write",
					owner: "gjc-runtime",
					skill: "ralplan",
					sessionId: resolved.sessionId,
				},
			});
			await writeSessionActivityMarker(cwd, resolved.sessionId, { writer: "ralplan-runtime", path: statePath });
			return {
				statePath,
				runId,
				generation,
				repositoryBinding,
				...(executionBoundary ? { executionBoundary } : {}),
			};
		},
		{ cwd },
	);
}

async function handleConsensusHandoff(args: readonly string[], cwd: string): Promise<RalplanCommandResult> {
	// #4693: explicit --worktree-root seeds and binds the run at the selected
	// canonical worktree instead of the ambient invocation cwd.
	const target = await resolveRalplanTargetRoot(args, cwd);
	if (target.explicit) await assertExplicitTargetGjcNotSymlinked(target.root);
	const resolved = resolveConsensusArgs(args, target.root);
	if (!resolved.task) {
		throw new RalplanCommandError(2, 'gjc ralplan requires a task description, e.g. `gjc ralplan "<task>"`.');
	}
	const { statePath, runId, generation, repositoryBinding, executionBoundary } = await seedRalplanState(
		target.root,
		resolved,
		target.explicit,
	);
	const mode = resolved.deliberate ? "deliberate" : "short";
	await syncRalplanHud({
		cwd: target.root,
		sessionId: resolved.sessionId,
		generation,
		stage: "planner",
		runId,
		pendingApproval: false,
		iteration: 1,
		latestSummary: `${mode} run · ${resolved.interactive ? "interactive" : "automated"}`,
	});

	const summary = {
		session_id: resolved.sessionId,
		skill: "ralplan",
		mode,
		state_path: statePath,
		run_id: runId,
		handoff: "/skill:ralplan",
		repository_binding: repositoryBinding,
		...(executionBoundary ? { execution_boundary: executionBoundary } : {}),
	};
	const stdout = resolved.json
		? renderCliWriteReceipt({ ok: true, ...summary })
		: [
				`ralplan seed run_id=${runId}`,
				`state_path=${statePath}`,
				`mode=${mode} interactive=${resolved.interactive} architect=${resolved.architectKind ?? "default"} critic=${resolved.criticKind ?? "default"}`,
				"handoff=/skill:ralplan",
				"",
			].join("\n");
	return { status: 0, stdout };
}

async function handleDoctor(args: readonly string[], cwd: string): Promise<RalplanCommandResult> {
	return await runNativeStateCommand(["doctor", "--skill", "ralplan", ...args.slice(1)], cwd);
}

/* -------------------------------- entry --------------------------------- */

export async function runNativeRalplanCommand(
	args: string[],
	cwd = process.cwd(),
	options: { agentDir?: string; skipProjectSettings?: boolean } = {},
): Promise<RalplanCommandResult> {
	try {
		if (isRalplanDoctorInvocation(args)) return await handleDoctor(args, cwd);
		if (isRalplanArtifactWriteInvocation(args)) {
			if (hasFlag(args, "--execution-boundary")) {
				throw new RalplanCommandError(2, "--execution-boundary is only supported when seeding a Ralplan run.");
			}
			return await handleArtifactWrite(args, cwd, options.agentDir, options.skipProjectSettings === true);
		}
		return await handleConsensusHandoff(args, cwd);
	} catch (error) {
		if (error instanceof CommandError) return { status: error.exitStatus, stderr: `${error.message}\n` };
		return { status: 1, stderr: `${error instanceof Error ? error.message : String(error)}\n` };
	}
}
