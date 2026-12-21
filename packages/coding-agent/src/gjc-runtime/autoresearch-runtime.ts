/**
 * Native implementation of `gjc autoresearch` — the session-scoped mission
 * runtime for the autoresearch workflow skill.
 *
 * Everything the runtime persists lives under
 * `<cwd>/.gjc/_session-{gjcSessionId}/autoresearch/` (`sessionAutoresearchDir`):
 * the mission artifact (`mission.json`) and the append-only ledger
 * (`ledger.jsonl`). The legacy global autoresearch store is intentionally
 * dead: no code path in this module writes there, and every mutation routes
 * through the sanctioned `.gjc/**` state-writer primitives, which structurally
 * refuse targets outside the project `.gjc/` tree.
 *
 * Intake contract (AC-14..AC-16): two entrypoints write the one mission
 * artifact. Spec intake (`intake --spec <path>`, or the bare `--spec` flag)
 * consumes a persisted deep-interview spec without runtime questions; the skill
 * owns pre-write ambiguity checks. Cold intake (positional goal or bare
 * invocation) signals that question/success-criterion/scope and
 * constraints/deliverables clarification must run before research begins and
 * writes nothing. The mission mode is one of
 * `web` / `mixed` / `data` and is always supplied explicitly — the write
 * boundary REJECTS a missing or invalid mode and never infers one from the
 * presence of a data file.
 *
 * The ledger is append-only and carries the six event kinds: `mission_created`,
 * `mode_set`, `run_logged`, `verdict_issued`, `critic_recorded`,
 * `mission_cleared`. A mission completes only on a structured best-effort
 * verdict (status, evidence, caveats, evaluator); an optional critic pass
 * records a `critic_receipt` whose evaluator identity is distinct from the
 * mission agent.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type AutoresearchDashboardInput, renderExpandedDashboard } from "../autoresearch/dashboard";
import { loadAutoresearchDataContext, type RlmDataContext } from "../autoresearch/data-context";
import { type EnsureAutoresearchBranchResult, ensureAutoresearchBranch } from "../autoresearch/git";
import { type ParsedHarnessOutput, parseHarnessOutput } from "../autoresearch/harness";
import { renderAutoresearchIteratePrompt, renderAutoresearchSetupPrompt } from "../autoresearch/prompts";
import {
	hasAutoresearchMissionArtifacts,
	recoverInterruptedAutoresearchRetirement,
	retireAutoresearchMissionArtifacts,
} from "../autoresearch/retirement";
import {
	AutoresearchRunsStore,
	buildAutoresearchExperimentState,
	createAutoresearchExperimentConfig,
	type MetricDirection,
} from "../autoresearch/runs";
import { syncSkillActiveState } from "../skill-state/active-state";
import { buildAutoresearchHudSummary } from "../skill-state/workflow-hud";
import { renderCliWriteReceipt } from "./cli-write-receipt";
import {
	parseRalplanExecutionBoundary,
	parseRalplanExecutionBoundaryArgs,
	type RalplanExecutionBoundary,
} from "./ralplan-execution-boundary";
import { sessionAutoresearchDir } from "./session-layout";
import {
	resolveGjcSessionForRead,
	resolveGjcSessionForWrite,
	SessionResolutionError,
	writeSessionActivityMarker,
} from "./session-resolution";
import {
	appendJsonl,
	persistedStateRevision,
	readExistingStateForMutation,
	withWorkflowStateLock,
	writeGuardedJsonAtomic,
} from "./state-writer";
import { assertSafePathComponent, CommandError, flagValue, hasFlag } from "./workflow-cli-common";

export type AutoresearchMode = "web" | "mixed" | "data";
export type AutoresearchIntakeKind = "handoff" | "cold";

export const AUTORESEARCH_MODES = new Set<AutoresearchMode>(["web", "mixed", "data"]);

export const AUTORESEARCH_LEDGER_EVENT_KINDS = [
	"mission_created",
	"mode_set",
	"run_logged",
	"verdict_issued",
	"critic_recorded",
	"mission_cleared",
] as const;
export type AutoresearchLedgerEventKind = (typeof AUTORESEARCH_LEDGER_EVENT_KINDS)[number];

export type AutoresearchHandoffChoiceTarget = "ralplan" | "deep-interview" | "stop" | "custom";

export interface AutoresearchHandoffChoice {
	target: AutoresearchHandoffChoiceTarget;
	executionBoundary?: RalplanExecutionBoundary;
	selectedOption?: string;
	recordedAt: string;
}

export interface AutoresearchHandoffState {
	missionExists: boolean;
	missionId?: string;
	conclusive: boolean;
	/** A verdict was issued for this mission generation, conclusive or inconclusive. */
	verdictIssued: boolean;
	/** Latest conclusive receipt is an unidentified legacy event whose ownership cannot be proven. */
	ambiguousLegacyConclusive?: boolean;
	selection?: AutoresearchHandoffChoice;
}

/** The one mission artifact both intake entrypoints write. */
export interface AutoresearchMission {
	objective: string;
	mode: AutoresearchMode;
	deliverables: string[];
	constraints: string[];
	assumptions: string[];
	slug: string;
	intake: AutoresearchIntakeKind;
	/** Immutable mission-generation identity that receipts must match. */
	missionId?: string;
	/** Trusted post-verdict handoff choice recorded by the Ask tool from explicit option metadata. */
	handoffChoice?: AutoresearchHandoffChoice;
	createdAt: string;
	updatedAt: string;
	/** Absolute path of the deep-interview spec consumed by spec intake. */
	specPath?: string;
	handedOffAt?: string;
	/**
	 * Primary metric contract for the mission's harness.
	 *
	 * Optional: a mission that declares none keeps the historical default
	 * (`metric`, lower-is-better). When declared it MUST reach the experiment
	 * config -- otherwise a mission whose research contract is
	 * higher-is-better silently optimizes the wrong direction.
	 */
	primaryMetric?: string;
	metricUnit?: string;
	metricDirection?: MetricDirection;
}

export interface AutoresearchPaths {
	dir: string;
	missionPath: string;
	ledgerPath: string;
	/** Quarantine root for retired missions: `<dir>/retired/<slug>.<timestamp>/`. */
	retiredRoot: string;
}

/** Append-only session ledger row. */
export interface AutoresearchLedgerEvent {
	eventId: string;
	event: AutoresearchLedgerEventKind;
	timestamp: string;
	[field: string]: unknown;
}

/** Optional per-mission critic pass receipt; evaluator is distinct from the mission agent. */
export interface AutoresearchCriticReceipt {
	criticId: string;
	status: Record<string, unknown>;
	evidence: string[];
	caveats: string[];
	evaluator: string;
	recordedAt: string;
	missionId?: string;
}

/** Structured mission verdict: status is open data, not a pinned enum — terminality is deliberately deferred. */
export interface AutoresearchVerdictReceipt {
	receiptId: string;
	status: Record<string, unknown>;
	evidence: string[];
	caveats: string[];
	evaluator: string;
	issuedAt: string;
	missionId?: string;
	criticReceipt?: AutoresearchCriticReceipt;
}

export interface AutoresearchCommandResult {
	status: number;
	stdout?: string;
	stderr?: string;
	intake?: AutoresearchIntakeKind;
	missionCreated?: boolean;
}

export interface AutoresearchReadReceipt {
	ok: true;
	exists: boolean;
	mission?: AutoresearchMission;
	ledger: AutoresearchLedgerEvent[];
	paths: AutoresearchPaths;
	/**
	 * GJC session id the mission state was read from. Callers deriving
	 * session-scoped identity (notably the kernel owner id) MUST use this
	 * instead of re-resolving, so every path agrees on one scope.
	 */
	sessionId: string;
}

export interface AutoresearchWriteReceipt {
	ok: true;
	mission: AutoresearchMission;
	missionPath: string;
	intake: AutoresearchIntakeKind;
	ledgerEvent?: AutoresearchLedgerEvent;
}

export interface AutoresearchClearReceipt {
	ok: true;
	cleared: boolean;
	missionPath: string;
	ledgerEvent?: AutoresearchLedgerEvent;
	/** Where the retired mission's artifacts were quarantined, when one existed. */
	retiredTo?: string;
}

export interface AutoresearchIntakeReceipt extends AutoresearchWriteReceipt {
	specPath: string;
}

class AutoresearchCommandError extends CommandError {
	constructor(exitStatus: number, message: string) {
		super(exitStatus, message);
		this.name = "AutoresearchCommandError";
	}
}

/** AC-16 write-boundary gate: mode must be explicitly supplied and valid. */
function assertAutoresearchMode(value: unknown, source: string): asserts value is AutoresearchMode {
	if (typeof value !== "string" || !AUTORESEARCH_MODES.has(value as AutoresearchMode)) {
		throw new AutoresearchCommandError(
			2,
			`autoresearch mission mode must be one of web, mixed, or data (${source}); received ${JSON.stringify(value)}. ` +
				"Mode is never inferred from the presence of a data file — declare it explicitly at intake.",
		);
	}
}

function assertStructuredStatus(status: unknown, source: string): asserts status is Record<string, unknown> {
	if (!status || typeof status !== "object" || Array.isArray(status)) {
		throw new AutoresearchCommandError(
			2,
			`autoresearch ${source} must be a structured object; received ${JSON.stringify(status)}`,
		);
	}
}

function requireStringArray(value: unknown, fieldName: string): string[] {
	if (!Array.isArray(value) || !value.every(item => typeof item === "string")) {
		throw new AutoresearchCommandError(2, `autoresearch ${fieldName} must be a string array`);
	}
	return dedupeStrings(value);
}

function dedupeStrings(values: readonly string[]): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const value of values) {
		const trimmed = value.trim();
		if (trimmed.length === 0 || seen.has(trimmed)) continue;
		seen.add(trimmed);
		out.push(trimmed);
	}
	return out;
}

function isEnoent(error: unknown): boolean {
	return (
		typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT"
	);
}

export function getAutoresearchPaths(cwd: string, sessionId?: string | null): AutoresearchPaths {
	const resolvedSessionId =
		sessionId?.trim() || resolveGjcSessionForWrite(cwd, { envSessionId: process.env.GJC_SESSION_ID }).gjcSessionId;
	const dir = sessionAutoresearchDir(cwd, resolvedSessionId);
	return {
		dir,
		missionPath: path.join(dir, "mission.json"),
		ledgerPath: path.join(dir, "ledger.jsonl"),
		retiredRoot: path.join(dir, "retired"),
	};
}

function parseAutoresearchHandoffChoice(value: unknown): AutoresearchHandoffChoice | undefined {
	if (value === undefined) return undefined;
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new AutoresearchCommandError(2, "mission.json handoffChoice must be an object");
	}
	const record = value as Record<string, unknown>;
	const target = record.target;
	if (target !== "ralplan" && target !== "deep-interview" && target !== "stop" && target !== "custom") {
		throw new AutoresearchCommandError(2, "mission.json handoffChoice has an invalid target");
	}
	const recordedAt = typeof record.recordedAt === "string" ? record.recordedAt.trim() : "";
	if (!recordedAt) throw new AutoresearchCommandError(2, "mission.json handoffChoice is missing recordedAt");
	const rawBoundary = record.executionBoundary;
	const executionBoundary = rawBoundary === undefined ? undefined : parseRalplanExecutionBoundary(rawBoundary);
	if (rawBoundary !== undefined && executionBoundary === undefined) {
		throw new AutoresearchCommandError(2, "mission.json handoffChoice has an invalid executionBoundary");
	}
	if (target === "ralplan" && executionBoundary === undefined) {
		throw new AutoresearchCommandError(2, "mission.json handoffChoice for ralplan is missing executionBoundary");
	}
	if (target !== "ralplan" && executionBoundary !== undefined) {
		throw new AutoresearchCommandError(2, "mission.json handoffChoice executionBoundary only applies to ralplan");
	}
	return {
		target,
		...(executionBoundary ? { executionBoundary } : {}),
		...(typeof record.selectedOption === "string" && record.selectedOption.trim() !== ""
			? { selectedOption: record.selectedOption }
			: {}),
		recordedAt,
	};
}

function normalizeAutoresearchMission(value: unknown): AutoresearchMission {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new AutoresearchCommandError(2, "autoresearch mission.json must contain a JSON object");
	}
	const record = value as Record<string, unknown>;
	const objective = typeof record.objective === "string" ? record.objective.trim() : "";
	const slug = typeof record.slug === "string" ? record.slug.trim() : "";
	if (!objective) throw new AutoresearchCommandError(2, "autoresearch mission.json is missing objective");
	if (!slug) throw new AutoresearchCommandError(2, "autoresearch mission.json is missing slug");
	assertAutoresearchMode(record.mode, "mission.json");
	const createdAt = typeof record.createdAt === "string" ? record.createdAt : "";
	const updatedAt = typeof record.updatedAt === "string" ? record.updatedAt : createdAt;
	const intake: AutoresearchIntakeKind = record.intake === "handoff" ? "handoff" : "cold";
	const handoffChoice = parseAutoresearchHandoffChoice(record.handoffChoice);
	return {
		objective,
		mode: record.mode,
		deliverables: requireStringArray(record.deliverables ?? [], "mission.json deliverables"),
		constraints: requireStringArray(record.constraints ?? [], "mission.json constraints"),
		assumptions: requireStringArray(record.assumptions ?? [], "mission.json assumptions"),
		slug,
		intake,
		...(typeof record.missionId === "string" && record.missionId.trim() !== ""
			? { missionId: record.missionId.trim() }
			: {}),
		...(handoffChoice ? { handoffChoice } : {}),
		createdAt,
		updatedAt,
		...(typeof record.specPath === "string" && record.specPath.trim() !== "" ? { specPath: record.specPath } : {}),
		...(typeof record.handedOffAt === "string" && record.handedOffAt.trim() !== ""
			? { handedOffAt: record.handedOffAt }
			: {}),
		// Preserve the declared metric contract across read/write round-trips;
		// dropping it here would silently reinstate the default direction.
		...(typeof record.primaryMetric === "string" && record.primaryMetric.trim() !== ""
			? { primaryMetric: record.primaryMetric.trim() }
			: {}),
		...(typeof record.metricUnit === "string" && record.metricUnit.trim() !== ""
			? { metricUnit: record.metricUnit.trim() }
			: {}),
		...(record.metricDirection === "higher" || record.metricDirection === "lower"
			? { metricDirection: record.metricDirection }
			: {}),
	};
}

export async function readAutoresearchMission(
	cwd: string,
	sessionId?: string | null,
): Promise<AutoresearchMission | null> {
	const resolvedSessionId =
		sessionId?.trim() ||
		(await resolveGjcSessionForRead(cwd, { envSessionId: process.env.GJC_SESSION_ID })).gjcSessionId;
	try {
		return normalizeAutoresearchMission(
			await Bun.file(getAutoresearchPaths(cwd, resolvedSessionId).missionPath).json(),
		);
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
}

export async function readAutoresearchLedger(
	cwd: string,
	sessionId?: string | null,
): Promise<AutoresearchLedgerEvent[]> {
	const resolvedSessionId =
		sessionId?.trim() ||
		(await resolveGjcSessionForRead(cwd, { envSessionId: process.env.GJC_SESSION_ID })).gjcSessionId;
	try {
		const raw = await Bun.file(getAutoresearchPaths(cwd, resolvedSessionId).ledgerPath).text();
		return raw
			.split(/\r?\n/)
			.map(line => line.trim())
			.filter(line => line.length > 0)
			.map(line => JSON.parse(line) as AutoresearchLedgerEvent);
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
}

async function appendAutoresearchLedger(
	cwd: string,
	payload: { event: AutoresearchLedgerEventKind } & Record<string, unknown>,
	sessionId?: string | null,
): Promise<AutoresearchLedgerEvent> {
	const resolvedSessionId =
		sessionId?.trim() || resolveGjcSessionForWrite(cwd, { envSessionId: process.env.GJC_SESSION_ID }).gjcSessionId;
	const paths = getAutoresearchPaths(cwd, resolvedSessionId);
	const entry: AutoresearchLedgerEvent = {
		eventId: crypto.randomUUID(),
		...payload,
		timestamp: new Date().toISOString(),
	};
	await appendJsonl(paths.ledgerPath, entry, {
		cwd,
		audit: {
			category: "ledger",
			verb: "append",
			owner: "gjc-runtime",
			skill: "autoresearch",
			sessionId: resolvedSessionId,
		},
	});
	await writeSessionActivityMarker(cwd, resolvedSessionId, { writer: "autoresearch-runtime", path: paths.ledgerPath });
	return entry;
}

async function persistAutoresearchMission(input: {
	cwd: string;
	sessionId: string;
	mission: AutoresearchMission;
	lockHeld?: boolean;
}): Promise<AutoresearchMission> {
	const paths = getAutoresearchPaths(input.cwd, input.sessionId);
	const existingRead = await readExistingStateForMutation(paths.missionPath);
	if (existingRead.kind === "corrupt") {
		throw new AutoresearchCommandError(
			2,
			`existing autoresearch mission is corrupt or tampered (${existingRead.error}); refusing to overwrite ${paths.missionPath}`,
		);
	}
	await writeGuardedJsonAtomic(paths.missionPath, input.mission, {
		cwd: input.cwd,
		lockHeld: input.lockHeld,
		policy: "source",
		expectedRevision: existingRead.kind === "valid" ? persistedStateRevision(existingRead.value) : undefined,
		audit: {
			category: "state",
			verb: "write",
			owner: "gjc-runtime",
			skill: "autoresearch",
			sessionId: input.sessionId,
		},
	});
	await writeSessionActivityMarker(input.cwd, input.sessionId, {
		writer: "autoresearch-runtime",
		path: paths.missionPath,
	});
	return input.mission;
}

/** Record an explicit verdict-handoff selection in trusted mission state. */
export async function recordAutoresearchHandoffChoice(input: {
	cwd: string;
	sessionId?: string | null;
	expectedMissionId: string;
	target: AutoresearchHandoffChoiceTarget;
	executionBoundary?: RalplanExecutionBoundary;
	selectedOption?: string;
}): Promise<AutoresearchMission> {
	const expectedMissionId = input.expectedMissionId.trim();
	if (!expectedMissionId) {
		throw new AutoresearchCommandError(1, "autoresearch handoff choice requires the active mission generation");
	}
	const resolvedSessionId =
		input.sessionId?.trim() ||
		resolveGjcSessionForWrite(input.cwd, { envSessionId: process.env.GJC_SESSION_ID }).gjcSessionId;
	const paths = getAutoresearchPaths(input.cwd, resolvedSessionId);
	return withWorkflowStateLock(
		paths.missionPath,
		async () => {
			await recoverInterruptedAutoresearchRetirement(paths, { cwd: input.cwd });
			const existing = await readAutoresearchMission(input.cwd, resolvedSessionId);
			if (!existing) {
				throw new AutoresearchCommandError(1, "autoresearch handoff choice requires an active mission");
			}
			if (existing.missionId !== expectedMissionId) {
				throw new AutoresearchCommandError(
					1,
					"autoresearch handoff choice mission generation changed; refusing to record an answer for a different mission",
				);
			}
			const now = new Date().toISOString();
			// Preserve updatedAt: legacy verdict freshness compares against the last
			// mission-content write, so recording the post-verdict choice must not
			// make an already-fresh legacy verdict look stale at handoff.
			const updated: AutoresearchMission = {
				...existing,
				handoffChoice: {
					target: input.target,
					...(input.executionBoundary ? { executionBoundary: input.executionBoundary } : {}),
					...(input.selectedOption ? { selectedOption: input.selectedOption } : {}),
					recordedAt: now,
				},
			};
			return persistAutoresearchMission({
				cwd: input.cwd,
				sessionId: resolvedSessionId,
				mission: updated,
				lockHeld: true,
			});
		},
		{ cwd: input.cwd },
	);
}

/** Bind an explicit request handoff preference in trusted mission state without an Ask response. */
export async function recordExplicitAutoresearchHandoffChoice(input: {
	cwd: string;
	sessionId?: string | null;
	handoffChoice?: AutoresearchHandoffChoiceSelection;
	expectedMissionId?: string;
}): Promise<AutoresearchMission> {
	const selection = normalizeAutoresearchHandoffChoiceSelection(input.handoffChoice, "handoff-choice");
	if (!selection) throw new AutoresearchCommandError(2, "handoff-choice requires --handoff-target");
	const state = await prepareAutoresearchHandoffState(input.cwd, input.sessionId);
	if (!state.missionExists || !state.missionId) {
		throw new AutoresearchCommandError(1, "autoresearch handoff choice requires an active mission");
	}
	if (input.expectedMissionId !== undefined && state.missionId !== input.expectedMissionId) {
		throw new AutoresearchCommandError(
			1,
			"autoresearch handoff choice mission generation changed; refusing to record a different mission",
		);
	}
	return recordAutoresearchHandoffChoice({
		cwd: input.cwd,
		sessionId: input.sessionId,
		expectedMissionId: state.missionId,
		target: selection.target,
		...(selection.executionBoundary ? { executionBoundary: selection.executionBoundary } : {}),
		...(selection.selectedOption ? { selectedOption: selection.selectedOption } : {}),
	});
}

/** Read the trusted verdict-handoff selection plus conclusion status for native handoff enforcement. */
export async function readAutoresearchHandoffState(
	cwd: string,
	sessionId?: string | null,
): Promise<AutoresearchHandoffState> {
	const resolvedSessionId =
		sessionId?.trim() ||
		(await resolveGjcSessionForRead(cwd, { envSessionId: process.env.GJC_SESSION_ID })).gjcSessionId;
	const mission = await readAutoresearchMission(cwd, resolvedSessionId);
	if (!mission) return { missionExists: false, conclusive: false, verdictIssued: false };
	const ledger = await readAutoresearchLedger(cwd, resolvedSessionId);
	const latestVerdict = [...ledger]
		.reverse()
		.find(
			event =>
				event.event === "verdict_issued" && event.verdictReceipt && belongsToAutoresearchMission(event, mission),
		);
	const latestLegacyVerdict = latestVerdict ?? latestLegacyConclusiveVerdictForMission(ledger, mission);
	const latestLedgerVerdict = findLatestAutoresearchVerdictEventInLedger(ledger);
	const ambiguousLegacyConclusive =
		!latestVerdict &&
		latestLedgerVerdict !== undefined &&
		verdictEventDisposition(latestLedgerVerdict) === "conclusive" &&
		isUnidentifiedLegacyConclusiveVerdict(latestLedgerVerdict);
	return {
		missionExists: true,
		...(mission.missionId ? { missionId: mission.missionId } : {}),
		conclusive: verdictEventDisposition(latestLegacyVerdict) === "conclusive",
		verdictIssued: latestLegacyVerdict !== undefined,
		...(ambiguousLegacyConclusive ? { ambiguousLegacyConclusive: true } : {}),
		...(mission.handoffChoice ? { selection: mission.handoffChoice } : {}),
	};
}

/**
 * Establish a mission generation before an Ask handoff question so the answer
 * can be persisted under the same provenance guard used by other writers.
 */
export async function prepareAutoresearchHandoffState(
	cwd: string,
	sessionId?: string | null,
): Promise<AutoresearchHandoffState> {
	const resolvedSessionId =
		sessionId?.trim() || resolveGjcSessionForWrite(cwd, { envSessionId: process.env.GJC_SESSION_ID }).gjcSessionId;
	const paths = getAutoresearchPaths(cwd, resolvedSessionId);
	await withWorkflowStateLock(
		paths.missionPath,
		async () => {
			await recoverInterruptedAutoresearchRetirement(paths, { cwd });
			const mission = await readAutoresearchMission(cwd, resolvedSessionId);
			await ensureAutoresearchMissionGenerationUnderLock({
				cwd,
				sessionId: resolvedSessionId,
				mission,
			});
		},
		{ cwd },
	);
	return readAutoresearchHandoffState(cwd, resolvedSessionId);
}

/* ------------------------------ verbs ------------------------------ */

/** read verb: current mission + append-only ledger snapshot. */
export async function autoresearchRead(cwd: string, sessionId?: string | null): Promise<AutoresearchReadReceipt> {
	const resolvedSessionId =
		sessionId?.trim() ||
		(await resolveGjcSessionForRead(cwd, { envSessionId: process.env.GJC_SESSION_ID })).gjcSessionId;
	const paths = getAutoresearchPaths(cwd, resolvedSessionId);
	const dirExists = await fs.stat(paths.dir).then(
		stat => stat.isDirectory(),
		() => false,
	);
	if (dirExists) {
		await withWorkflowStateLock(
			paths.missionPath,
			async () => {
				await recoverInterruptedAutoresearchRetirement(paths, { cwd });
			},
			{ cwd },
		);
	}
	const mission = await readAutoresearchMission(cwd, resolvedSessionId);
	const ledger = await readAutoresearchLedger(cwd, resolvedSessionId);
	return {
		ok: true,
		exists: mission !== null,
		...(mission ? { mission } : {}),
		ledger,
		paths,
		sessionId: resolvedSessionId,
	};
}

/**
 * Validate and normalize the optional primary-metric contract.
 *
 * Direction is validated at the write boundary exactly like mode: an
 * unrecognized value is rejected rather than coerced, so a typo can never
 * silently flip the mission to the default direction.
 */
function normalizeMetricContract(
	input: { primaryMetric?: string; metricUnit?: string; metricDirection?: string },
	context: string,
): Pick<AutoresearchMission, "primaryMetric" | "metricUnit" | "metricDirection"> {
	const result: Pick<AutoresearchMission, "primaryMetric" | "metricUnit" | "metricDirection"> = {};
	const primaryMetric = input.primaryMetric?.trim();
	if (primaryMetric) result.primaryMetric = primaryMetric;
	const metricUnit = input.metricUnit?.trim();
	if (metricUnit) result.metricUnit = metricUnit;
	const direction = input.metricDirection?.trim().toLowerCase();
	if (direction !== undefined && direction !== "") {
		if (direction !== "higher" && direction !== "lower") {
			throw new AutoresearchCommandError(
				2,
				`${context} metric direction must be "higher" or "lower"; received ${JSON.stringify(input.metricDirection)}. It is never inferred.`,
			);
		}
		result.metricDirection = direction;
	}
	return result;
}

export interface AutoresearchHandoffChoiceSelection {
	target: Exclude<AutoresearchHandoffChoiceTarget, "custom">;
	executionBoundary?: RalplanExecutionBoundary;
	selectedOption?: string;
}

function normalizeAutoresearchHandoffChoiceSelection(
	selection: AutoresearchHandoffChoiceSelection | undefined,
	context: string,
): Omit<AutoresearchHandoffChoice, "recordedAt"> | undefined {
	if (!selection) return undefined;
	const target = selection.target;
	if (target !== "ralplan" && target !== "deep-interview" && target !== "stop") {
		throw new AutoresearchCommandError(2, `${context}: handoff target must be ralplan, deep-interview, or stop`);
	}
	const rawBoundary = selection.executionBoundary;
	const executionBoundary = rawBoundary === undefined ? undefined : parseRalplanExecutionBoundary(rawBoundary);
	if (rawBoundary !== undefined && executionBoundary === undefined) {
		throw new AutoresearchCommandError(2, `${context}: --execution-boundary must be plan-only or approval-required`);
	}
	if (target === "ralplan" && executionBoundary === undefined) {
		throw new AutoresearchCommandError(2, `${context}: a ralplan handoff requires --execution-boundary`);
	}
	if (target !== "ralplan" && executionBoundary !== undefined) {
		throw new AutoresearchCommandError(2, `${context}: --execution-boundary only applies to a ralplan handoff`);
	}
	const selectedOption = selection.selectedOption?.trim();
	return {
		target,
		...(executionBoundary ? { executionBoundary } : {}),
		...(selectedOption ? { selectedOption } : {}),
	};
}

/** write verb: persist the mission after cold-intake clarification. Mode is required. */
export async function autoresearchWrite(input: {
	cwd: string;
	objective: string;
	mode: AutoresearchMode;
	deliverables?: string[];
	constraints?: string[];
	assumptions?: string[];
	slug: string;
	sessionId?: string | null;
	primaryMetric?: string;
	metricUnit?: string;
	metricDirection?: string;
	handoffChoice?: AutoresearchHandoffChoiceSelection;
}): Promise<AutoresearchWriteReceipt> {
	const objective = input.objective.trim();
	if (!objective) throw new AutoresearchCommandError(2, "autoresearch mission objective is required");
	const slug = input.slug.trim();
	if (!slug) throw new AutoresearchCommandError(2, "autoresearch mission slug is required");
	assertSafePathComponent(slug, "slug");
	// AC-16: hard fail at the write boundary; mode is never inferred.
	assertAutoresearchMode(input.mode, "write intake");
	const metric = normalizeMetricContract(input, "write intake");
	const handoffChoice = normalizeAutoresearchHandoffChoiceSelection(input.handoffChoice, "write intake");
	const resolvedSessionId =
		input.sessionId?.trim() ||
		resolveGjcSessionForWrite(input.cwd, { envSessionId: process.env.GJC_SESSION_ID }).gjcSessionId;
	const paths = getAutoresearchPaths(input.cwd, resolvedSessionId);
	return withWorkflowStateLock(
		paths.missionPath,
		async () => {
			await recoverInterruptedAutoresearchRetirement(paths, { cwd: input.cwd });
			const existing = await readAutoresearchMission(input.cwd, resolvedSessionId);
			await retireLegacyOrphanedArtifactsUnderLock(input.cwd, resolvedSessionId, paths, existing);
			if (existing) {
				assertSuccessorIntakeAllowed(existing, await readAutoresearchLedger(input.cwd, resolvedSessionId), slug);
			}
			const now = new Date().toISOString();
			const sameMission = existing?.slug === slug;
			const selectedHandoffChoice = handoffChoice
				? { ...handoffChoice, recordedAt: now }
				: sameMission
					? existing?.handoffChoice
					: undefined;
			const mission: AutoresearchMission = {
				objective,
				mode: input.mode,
				deliverables: dedupeStrings(input.deliverables ?? []),
				constraints: dedupeStrings(input.constraints ?? []),
				assumptions: dedupeStrings(input.assumptions ?? []),
				slug,
				intake: "cold",
				missionId: sameMission ? (existing.missionId ?? crypto.randomUUID()) : crypto.randomUUID(),
				...(selectedHandoffChoice ? { handoffChoice: selectedHandoffChoice } : {}),
				createdAt: sameMission ? existing.createdAt : now,
				updatedAt: now,
				...metric,
			};
			await persistAutoresearchMission({
				cwd: input.cwd,
				sessionId: resolvedSessionId,
				mission,
				lockHeld: true,
			});
			let ledgerEvent: AutoresearchLedgerEvent | undefined;
			if (existing === null) {
				ledgerEvent = await appendAutoresearchLedger(
					input.cwd,
					{ event: "mission_created", slug, mode: mission.mode, objective },
					resolvedSessionId,
				);
			} else if (existing.mode !== mission.mode) {
				ledgerEvent = await appendAutoresearchLedger(
					input.cwd,
					{ event: "mode_set", slug, mode: mission.mode, previousMode: existing.mode },
					resolvedSessionId,
				);
			}
			return { ok: true, mission, missionPath: paths.missionPath, intake: "cold", ledgerEvent };
		},
		{ cwd: input.cwd },
	);
}

/**
 * A prior interrupted clear/retirement can leave artifacts without a mission.
 * Retire them before a successor intake opens the same working set.
 */
async function retireLegacyOrphanedArtifactsUnderLock(
	cwd: string,
	sessionId: string,
	paths: AutoresearchPaths,
	existing: AutoresearchMission | null,
): Promise<void> {
	if (existing !== null) return;
	if (!(await hasAutoresearchMissionArtifacts(paths))) return;
	await retireAutoresearchMissionArtifacts(paths, "recovered", {
		cwd,
		beforeMove: async ({ transactionId }) => {
			await appendAutoresearchLedger(cwd, { event: "mission_cleared", slug: "recovered", transactionId }, sessionId);
		},
	});
}

/**
 * clear verb: retire the entire mission working set and record the mission clear.
 *
 * Artifacts are QUARANTINED to `<dir>/retired/<slug>.<timestamp>/`, never
 * deleted, so a completed mission's evidence stays auditable while the
 * successor mission starts from genuinely empty state. The `mission_cleared` row
 * is appended to the OUTGOING ledger before it is moved, so the retired ledger
 * is a complete record that ends with its own clear and the successor's ledger
 * starts empty rather than the clear silently vanishing from the audit trail.
 */
async function clearAutoresearchMissionUnderLock(input: {
	cwd: string;
	resolvedSessionId: string;
	paths: AutoresearchPaths;
	expectedMission?: AutoresearchMission;
	recoveredRetirement?: { recovered: boolean; retiredTo?: string };
}): Promise<AutoresearchClearReceipt> {
	const existing = await readAutoresearchMission(input.cwd, input.resolvedSessionId);

	// If expectedMission is provided, verify the mission hasn't changed since validation.
	// Abort the clear if the mission was rewritten by a concurrent operation.
	if (input.expectedMission !== undefined) {
		if (!existing || !isDeepStrictEqual(existing, input.expectedMission)) {
			throw new AutoresearchCommandError(
				1,
				"autoresearch mission was modified during handoff; clear aborted to prevent retiring a successor mission",
			);
		}
	}

	let retiredTo: string | undefined;
	let deleted = false;
	let ledgerEvent: AutoresearchLedgerEvent | undefined;

	if (existing) {
		// Make the retirement intent durable first, then close out the outgoing ledger
		// before moving artifacts so the retired copy ends with its own clear row.
		retiredTo = await retireAutoresearchMissionArtifacts(input.paths, existing.slug, {
			cwd: input.cwd,
			beforeMove: async ({ transactionId }) => {
				ledgerEvent = await appendAutoresearchLedger(
					input.cwd,
					{
						event: "mission_cleared",
						slug: existing.slug,
						transactionId,
						...(existing.missionId ? { missionId: existing.missionId } : {}),
					},
					input.resolvedSessionId,
				);
			},
			...(existing.missionId ? { missionId: existing.missionId } : {}),
		});
		deleted = true;
	} else if (await hasAutoresearchMissionArtifacts(input.paths)) {
		// If mission.json is missing but other artifacts remain, it means a prior clear
		// was interrupted mid-move. Retry moving any remaining artifacts to recovery.
		retiredTo = await retireAutoresearchMissionArtifacts(input.paths, "recovered", {
			cwd: input.cwd,
			beforeMove: async ({ transactionId }) => {
				ledgerEvent = await appendAutoresearchLedger(
					input.cwd,
					{ event: "mission_cleared", slug: "recovered", transactionId },
					input.resolvedSessionId,
				);
			},
		});
		deleted = true;
	} else if (input.recoveredRetirement?.recovered && input.recoveredRetirement.retiredTo) {
		retiredTo = input.recoveredRetirement.retiredTo;
		deleted = true;
	}
	await reconcileAutoresearchState(input.cwd, existing, input.resolvedSessionId, {
		active: false,
		phase: "complete",
		lockHeld: true,
	});
	return {
		ok: true,
		cleared: deleted,
		missionPath: input.paths.missionPath,
		...(ledgerEvent ? { ledgerEvent } : {}),
		...(retiredTo ? { retiredTo } : {}),
	};
}

export async function autoresearchClear(
	cwd: string,
	sessionId?: string | null,
	expectedMission?: AutoresearchMission,
): Promise<AutoresearchClearReceipt> {
	const resolvedSessionId =
		sessionId?.trim() || resolveGjcSessionForWrite(cwd, { envSessionId: process.env.GJC_SESSION_ID }).gjcSessionId;
	const paths = getAutoresearchPaths(cwd, resolvedSessionId);
	return withWorkflowStateLock(
		paths.missionPath,
		async () => {
			const recovery = await recoverInterruptedAutoresearchRetirement(paths, {
				cwd,
				allowAmbiguousLegacyClear: true,
			});
			return clearAutoresearchMissionUnderLock({
				cwd,
				resolvedSessionId,
				paths,
				expectedMission,
				recoveredRetirement: recovery,
			});
		},
		{ cwd },
	);
}

/**
 * Ensure a head-identity exists for a resumed legacy mission before emitting a
 * new receipt so the retirement matcher can associate the new event without
 * adopting historical untagged rows. Callers must hold the mission lock.
 */
async function ensureAutoresearchMissionGenerationUnderLock(input: {
	cwd: string;
	sessionId: string;
	mission: AutoresearchMission | null;
	slug?: string;
}): Promise<AutoresearchMission | null> {
	const { mission } = input;
	if (!mission) return null;
	const slug = input.slug?.trim() || mission.slug;
	if (slug !== mission.slug) return mission;
	if (typeof mission.missionId === "string" && mission.missionId.trim() !== "") return mission;
	const upgraded: AutoresearchMission = {
		...mission,
		missionId: crypto.randomUUID(),
	};
	await persistAutoresearchMission({
		cwd: input.cwd,
		sessionId: input.sessionId,
		mission: upgraded,
		lockHeld: true,
	});
	return upgraded;
}

function hasAutoresearchMissionIdentity(value: unknown): value is string {
	return typeof value === "string" && value.trim() !== "";
}

function belongsToAutoresearchMission(event: AutoresearchLedgerEvent, mission: AutoresearchMission): boolean {
	// Legacy missions/verdicts cannot establish a generation identity. Fail closed.
	if (!hasAutoresearchMissionIdentity(mission.missionId)) return false;
	if (!hasAutoresearchMissionIdentity(event.missionId) || event.missionId !== mission.missionId) return false;
	const receipt = (event.verdictReceipt ?? event.criticReceipt) as { missionId?: unknown } | undefined;
	if (!hasAutoresearchMissionIdentity(receipt?.missionId) || receipt.missionId !== mission.missionId) return false;
	if (typeof event.slug !== "string") return false;
	if (event.slug !== mission.slug) return false;
	const eventTime = Date.parse(event.timestamp);
	const missionCreatedAt = Date.parse(mission.createdAt);
	return Number.isFinite(eventTime) && Number.isFinite(missionCreatedAt) && eventTime >= missionCreatedAt;
}

function findLatestAutoresearchVerdictEvent(
	ledger: AutoresearchLedgerEvent[],
	mission: AutoresearchMission,
): AutoresearchLedgerEvent | undefined {
	for (let index = ledger.length - 1; index >= 0; index -= 1) {
		const event = ledger[index]!;
		if (event.event === "verdict_issued" && event.verdictReceipt && event.slug === mission.slug) return event;
	}
	return undefined;
}

function findLatestAutoresearchVerdictEventInLedger(
	ledger: AutoresearchLedgerEvent[],
): AutoresearchLedgerEvent | undefined {
	for (let index = ledger.length - 1; index >= 0; index -= 1) {
		const event = ledger[index]!;
		if (event.event === "verdict_issued" && event.verdictReceipt) return event;
	}
	return undefined;
}

function verdictEventDisposition(event: AutoresearchLedgerEvent | undefined): unknown {
	const receipt = event?.verdictReceipt as AutoresearchVerdictReceipt | undefined;
	const status = receipt?.status;
	return status && typeof status === "object" && !Array.isArray(status)
		? (status as Record<string, unknown>).disposition
		: undefined;
}

function latestLegacyConclusiveVerdictForMission(
	ledger: AutoresearchLedgerEvent[],
	mission: AutoresearchMission,
): AutoresearchLedgerEvent | undefined {
	const latest = findLatestAutoresearchVerdictEventInLedger(ledger);
	if (!latest || verdictEventDisposition(latest) !== "conclusive") return undefined;
	if (!isUnidentifiedLegacyConclusiveVerdict(latest)) return undefined;
	// An untagged legacy verdict proves the current generation only when it was
	// issued after the mission's last content write; base-era rewrites retained
	// createdAt across slug reuse, so an older verdict predating the latest
	// mission write is ambiguous and requires a fresh verdict or clear. A
	// slugless verdict from the same fresh base-era mission remains ambiguous,
	// but handoff must see it as conclusive and require a bound user choice
	// rather than treating the mission as having no verdict at all.
	if (latest.slug !== undefined && latest.slug !== mission.slug) return undefined;
	const eventTime = Date.parse(latest.timestamp);
	const missionUpdatedAt = Date.parse(mission.updatedAt);
	if (!Number.isFinite(eventTime) || !Number.isFinite(missionUpdatedAt) || eventTime < missionUpdatedAt)
		return undefined;
	return latest;
}

/**
 * A base-era conclusive verdict may omit the slug or generation identity needed
 * to prove ownership. Fail-closed provenance still refuses to adopt it, but
 * cleanup must surface the ambiguity instead of silently leaving the working
 * set behind for a successor mission.
 */
function isUnidentifiedLegacyConclusiveVerdict(event: AutoresearchLedgerEvent): boolean {
	if (verdictEventDisposition(event) !== "conclusive") return false;
	const receipt = event.verdictReceipt as { missionId?: unknown } | undefined;
	return (
		!hasAutoresearchMissionIdentity(event.slug) ||
		!hasAutoresearchMissionIdentity(event.missionId) ||
		!hasAutoresearchMissionIdentity(receipt?.missionId)
	);
}

const LEGACY_AUTORESEARCH_CLEANUP_REQUIRED_REASON =
	"conclusive legacy verdict cannot be identity-matched; handoff cleanup is incomplete";

function legacyAutoresearchCleanupRequiredError(mission: AutoresearchMission): AutoresearchCommandError {
	return new AutoresearchCommandError(
		1,
		`autoresearch mission "${mission.slug}" has a ${LEGACY_AUTORESEARCH_CLEANUP_REQUIRED_REASON}. ` +
			"Run `gjc autoresearch clear` before starting another autoresearch mission.",
	);
}

function conclusiveAutoresearchMissionError(mission: AutoresearchMission): AutoresearchCommandError {
	return new AutoresearchCommandError(
		1,
		`autoresearch mission "${mission.slug}" has a conclusive verdict. ` +
			"Run `gjc autoresearch clear` before starting another autoresearch mission.",
	);
}

function assertSuccessorIntakeAllowed(
	mission: AutoresearchMission | null,
	ledger: AutoresearchLedgerEvent[],
	incomingSlug: string,
): void {
	if (!mission) return;
	const latestLedgerVerdict = findLatestAutoresearchVerdictEventInLedger(ledger);
	if (!latestLedgerVerdict || verdictEventDisposition(latestLedgerVerdict) !== "conclusive") return;
	if (isUnidentifiedLegacyConclusiveVerdict(latestLedgerVerdict)) {
		throw legacyAutoresearchCleanupRequiredError(mission);
	}
	if (incomingSlug !== mission.slug) return;
	const latestMissionVerdict = findLatestAutoresearchVerdictEvent(ledger, mission);
	if (
		latestMissionVerdict &&
		verdictEventDisposition(latestMissionVerdict) === "conclusive" &&
		belongsToAutoresearchMission(latestMissionVerdict, mission)
	) {
		throw conclusiveAutoresearchMissionError(mission);
	}
}

/** Retire a conclusive mission's full working set after its canonical skill handoff was dispatched. */
export async function autoresearchRetireConclusiveMissionAfterHandoff(
	cwd: string,
	sessionId?: string | null,
	expectedMissionId?: string,
): Promise<AutoresearchClearReceipt | undefined> {
	const resolvedSessionId =
		sessionId?.trim() ||
		(await resolveGjcSessionForRead(cwd, { envSessionId: process.env.GJC_SESSION_ID })).gjcSessionId;
	const paths = getAutoresearchPaths(cwd, resolvedSessionId);
	return withWorkflowStateLock(
		paths.missionPath,
		async () => {
			const recovery = await recoverInterruptedAutoresearchRetirement(paths, { cwd });
			if (recovery.recovered) return undefined;
			const mission = await readAutoresearchMission(cwd, resolvedSessionId);
			if (!mission) return undefined;
			if (expectedMissionId !== undefined && mission.missionId !== expectedMissionId) return undefined;
			const ledger = await readAutoresearchLedger(cwd, resolvedSessionId);
			const latestLedgerVerdict = findLatestAutoresearchVerdictEventInLedger(ledger);
			if (
				latestLedgerVerdict &&
				verdictEventDisposition(latestLedgerVerdict) === "conclusive" &&
				isUnidentifiedLegacyConclusiveVerdict(latestLedgerVerdict)
			) {
				throw legacyAutoresearchCleanupRequiredError(mission);
			}
			const latestVerdict = findLatestAutoresearchVerdictEvent(ledger, mission);
			if (!latestVerdict || verdictEventDisposition(latestVerdict) !== "conclusive") return undefined;
			if (!belongsToAutoresearchMission(latestVerdict, mission)) return undefined;
			const retirement = await clearAutoresearchMissionUnderLock({
				cwd,
				resolvedSessionId,
				paths,
				expectedMission: mission,
			});
			if (!retirement.cleared) {
				throw new AutoresearchCommandError(1, "conclusive autoresearch mission was not retired after handoff");
			}
			return retirement;
		},
		{ cwd },
	);
}

/* ---------------------------- spec intake ---------------------------- */

const AUTORESEARCH_MODE_DECLARATION_RE = /^(?:[-*]\s+)?autoresearch-mode\s*:\s*(web|mixed|data)\s*$/i;
const AUTORESEARCH_METRIC_DECLARATION_RE = /^(?:[-*]\s+)?autoresearch-metric\s*:\s*(.+?)\s*$/i;
const AUTORESEARCH_METRIC_UNIT_DECLARATION_RE = /^(?:[-*]\s+)?autoresearch-metric-unit\s*:\s*(.+?)\s*$/i;
const AUTORESEARCH_METRIC_DIRECTION_DECLARATION_RE = /^(?:[-*]\s+)?autoresearch-metric-direction\s*:\s*(.+?)\s*$/i;
const HEADING_RE = /^#{1,6}\s+(.+)$/;
const BULLET_RE = /^[-*]\s+(.+)$/;
const ACCEPTANCE_CRITERIA_DELIVERABLE_RE = /^[-*]\s+\[[ xX]\]\s+(.+)$/;
const INTERVIEW_ID_RE = /^[-*]\s*Interview ID:\s*(.+)$/i;

interface ParsedAutoresearchSpec {
	objective: string;
	mode: AutoresearchMode;
	deliverables: string[];
	constraints: string[];
	assumptions: string[];
	slug: string;
	primaryMetric?: string;
	metricUnit?: string;
	metricDirection?: MetricDirection;
}

function sectionBullets(lines: string[], sectionNames: readonly string[]): string[] {
	const wanted = new Set(sectionNames.map(name => name.toLowerCase()));
	let current: string | null = null;
	const bullets: string[] = [];
	for (const line of lines) {
		const trimmed = line.trim();
		const heading = HEADING_RE.exec(trimmed);
		if (heading) {
			current = heading[1]!.trim().toLowerCase();
			continue;
		}
		if (current === null || !wanted.has(current)) continue;
		const bullet = BULLET_RE.exec(trimmed);
		if (!bullet) continue;
		const text = bullet[1]!.trim();
		if (text) bullets.push(text);
	}
	return dedupeStrings(bullets);
}

function sanitizeSpecSlug(value: string): string {
	const normalized = value
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (normalized === "") {
		throw new AutoresearchCommandError(2, "autoresearch spec intake could not derive a mission slug from the spec");
	}
	return normalized;
}

/**
 * Parse a persisted deep-interview spec into the mission fields. The spec MUST
 * declare its mission mode explicitly with a line like `autoresearch-mode: web`
 * (one of web, mixed, data); a missing or invalid declaration is a hard fail —
 * mode is never inferred from spec structure or incidental files.
 */
function parseAutoresearchSpec(specText: string, specPath: string): ParsedAutoresearchSpec {
	const lines = specText.split(/\r?\n/);
	let mode: AutoresearchMode | undefined;
	for (const line of lines) {
		const match = AUTORESEARCH_MODE_DECLARATION_RE.exec(line.trim());
		if (match) {
			mode = match[1]!.toLowerCase() as AutoresearchMode;
			break;
		}
	}
	if (!mode) {
		throw new AutoresearchCommandError(
			2,
			`autoresearch spec intake requires the spec to declare its mission mode explicitly with a line like "autoresearch-mode: web" (one of web, mixed, data) at ${specPath}. ` +
				"Mode is never inferred from the presence of a data file.",
		);
	}
	// Optional metric contract. Same declaration style as the mode line; the
	// direction is validated rather than coerced.
	const firstMatch = (re: RegExp): string | undefined => {
		for (const line of lines) {
			const found = re.exec(line.trim());
			if (found) return found[1];
		}
		return undefined;
	};
	const metric = normalizeMetricContract(
		{
			primaryMetric: firstMatch(AUTORESEARCH_METRIC_DECLARATION_RE),
			metricUnit: firstMatch(AUTORESEARCH_METRIC_UNIT_DECLARATION_RE),
			metricDirection: firstMatch(AUTORESEARCH_METRIC_DIRECTION_DECLARATION_RE),
		},
		`autoresearch spec intake at ${specPath}`,
	);

	const h1 = lines.find(line => /^#\s+\S/.test(line.trim()));
	const objective =
		(h1 ?? lines.find(line => line.trim() !== ""))?.trim().replace(/^#\s+/, "") ?? path.basename(specPath);
	const deliverables = sectionBullets(lines, ["deliverables"]);
	const acceptanceCriteria = sectionBullets(lines, ["acceptance criteria"]);
	const finalDeliverables =
		deliverables.length > 0
			? deliverables
			: acceptanceCriteria.map(text => ACCEPTANCE_CRITERIA_DELIVERABLE_RE.exec(text)?.[1]?.trim() ?? text);
	const constraints = sectionBullets(lines, ["constraints"]);
	const assumptions = sectionBullets(lines, ["assumptions"]);
	const interviewIdLine = lines.find(line => INTERVIEW_ID_RE.test(line.trim()));
	const interviewId = interviewIdLine ? INTERVIEW_ID_RE.exec(interviewIdLine.trim())?.[1]?.trim() : undefined;
	const slug = sanitizeSpecSlug(interviewId ?? path.basename(specPath, path.extname(specPath)));
	return {
		objective,
		mode,
		deliverables: finalDeliverables,
		constraints,
		assumptions,
		slug,
		...metric,
	};
}

/** Spec intake (`intake --spec <path>` or bare `--spec`): read the spec and write the mission without runtime questions. The persisted intake kind stays "handoff" (seeded by a deep-interview handoff). */
export async function autoresearchIntake(input: {
	cwd: string;
	specPath: string;
	assumptions?: string[];
	sessionId?: string | null;
	handoffChoice?: AutoresearchHandoffChoiceSelection;
}): Promise<AutoresearchIntakeReceipt> {
	const handoffChoice = normalizeAutoresearchHandoffChoiceSelection(input.handoffChoice, "intake");
	const resolvedSpecPath = path.resolve(input.cwd, input.specPath);
	let specText: string;
	try {
		specText = await fs.readFile(resolvedSpecPath, "utf-8");
	} catch (error) {
		throw new AutoresearchCommandError(
			2,
			`autoresearch spec intake could not read spec at ${resolvedSpecPath}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const parsed = parseAutoresearchSpec(specText, resolvedSpecPath);
	const resolvedSessionId =
		input.sessionId?.trim() ||
		resolveGjcSessionForWrite(input.cwd, { envSessionId: process.env.GJC_SESSION_ID }).gjcSessionId;
	const paths = getAutoresearchPaths(input.cwd, resolvedSessionId);
	return withWorkflowStateLock(
		paths.missionPath,
		async () => {
			await recoverInterruptedAutoresearchRetirement(paths, { cwd: input.cwd });
			const existing = await readAutoresearchMission(input.cwd, resolvedSessionId);
			await retireLegacyOrphanedArtifactsUnderLock(input.cwd, resolvedSessionId, paths, existing);
			if (existing) {
				assertSuccessorIntakeAllowed(
					existing,
					await readAutoresearchLedger(input.cwd, resolvedSessionId),
					parsed.slug,
				);
			}
			const now = new Date().toISOString();
			const sameMission = existing?.slug === parsed.slug;
			const selectedHandoffChoice = handoffChoice
				? { ...handoffChoice, recordedAt: now }
				: sameMission
					? existing?.handoffChoice
					: undefined;
			const mission: AutoresearchMission = {
				objective: parsed.objective,
				mode: parsed.mode,
				deliverables: parsed.deliverables,
				constraints: parsed.constraints,
				assumptions: dedupeStrings([...parsed.assumptions, ...(input.assumptions ?? [])]),
				slug: parsed.slug,
				intake: "handoff",
				...(selectedHandoffChoice ? { handoffChoice: selectedHandoffChoice } : {}),
				missionId: sameMission ? (existing.missionId ?? crypto.randomUUID()) : crypto.randomUUID(),
				createdAt: sameMission ? existing.createdAt : now,
				updatedAt: now,
				specPath: resolvedSpecPath,
				handedOffAt: now,
				...(parsed.primaryMetric === undefined ? {} : { primaryMetric: parsed.primaryMetric }),
				...(parsed.metricUnit === undefined ? {} : { metricUnit: parsed.metricUnit }),
				...(parsed.metricDirection === undefined ? {} : { metricDirection: parsed.metricDirection }),
			};
			await persistAutoresearchMission({
				cwd: input.cwd,
				sessionId: resolvedSessionId,
				mission,
				lockHeld: true,
			});
			let ledgerEvent: AutoresearchLedgerEvent | undefined;
			if (existing === null) {
				ledgerEvent = await appendAutoresearchLedger(
					input.cwd,
					{
						event: "mission_created",
						slug: mission.slug,
						mode: mission.mode,
						objective: mission.objective,
						specPath: resolvedSpecPath,
					},
					resolvedSessionId,
				);
			} else if (existing.mode !== mission.mode) {
				ledgerEvent = await appendAutoresearchLedger(
					input.cwd,
					{ event: "mode_set", slug: mission.slug, mode: mission.mode, previousMode: existing.mode },
					resolvedSessionId,
				);
			}
			return {
				ok: true,
				mission,
				missionPath: paths.missionPath,
				intake: "handoff",
				specPath: resolvedSpecPath,
				ledgerEvent,
			};
		},
		{ cwd: input.cwd },
	);
}

/* ------------------------------ run/verdict ------------------------------ */

/** Record one experiment run in the ledger. */
export async function autoresearchLogRun(input: {
	cwd: string;
	runId: string;
	status: string;
	description: string;
	metric?: number;
	slug?: string;
	sessionId?: string | null;
}): Promise<AutoresearchLedgerEvent> {
	const runId = input.runId.trim();
	if (!runId) throw new AutoresearchCommandError(2, "autoresearch run_id is required");
	const status = input.status.trim();
	if (!status) throw new AutoresearchCommandError(2, "autoresearch run status is required");
	const description = input.description.trim();
	if (!description) throw new AutoresearchCommandError(2, "autoresearch run description is required");
	if (status !== "keep" && status !== "discard" && status !== "crash" && status !== "checks_failed") {
		throw new AutoresearchCommandError(2, "autoresearch run status must be keep, discard, crash, or checks_failed");
	}
	const sessionId =
		input.sessionId?.trim() ||
		resolveGjcSessionForWrite(input.cwd, { envSessionId: process.env.GJC_SESSION_ID }).gjcSessionId;
	const store = await autoresearchRunsStore(input.cwd, sessionId);
	if (!store.config) throw new AutoresearchCommandError(2, "autoresearch run logging requires an active mission");
	// Reuse the caller-supplied pending run identity when it exists so runs.jsonl and
	// the ledger reference the same run; otherwise synthesize one record.
	const existing = store.listRuns().find(run => run.runId === runId);
	let targetRunId: string;
	if (existing && existing.status === null && existing.abandonedAt === null) {
		targetRunId = existing.runId;
	} else {
		const started = await store.startRun({ command: "research observation" });
		targetRunId = started.runId;
	}
	await store.completeRun(targetRunId, {
		exitCode: status === "crash" || status === "checks_failed" ? 1 : 0,
		timedOut: false,
	});
	await store.logRun(targetRunId, {
		status,
		description,
		...(input.metric === undefined ? {} : { metric: input.metric }),
	});
	const ledgerEvent = await appendAutoresearchLedger(
		input.cwd,
		{
			event: "run_logged",
			run_id: targetRunId,
			status,
			description,
			...(input.slug?.trim() ? { slug: input.slug.trim() } : {}),
			...(typeof input.metric === "number" && Number.isFinite(input.metric) ? { metric: input.metric } : {}),
		},
		sessionId,
	);
	const mission = await readAutoresearchMission(input.cwd, sessionId);
	if (mission) await reconcileAutoresearchState(input.cwd, mission, sessionId, { phase: "research" });
	return ledgerEvent;
}

/** Record the optional per-mission critic pass; its evaluator is distinct from the mission agent. */
export async function autoresearchRecordCritic(input: {
	cwd: string;
	status: Record<string, unknown>;
	evidence: string[];
	caveats: string[];
	evaluator: string;
	slug?: string;
	sessionId?: string | null;
}): Promise<AutoresearchCriticReceipt> {
	assertStructuredStatus(input.status, "critic status");
	const evidence = requireStringArray(input.evidence, "critic evidence");
	const caveats = requireStringArray(input.caveats, "critic caveats");
	const evaluator = input.evaluator.trim();
	if (!evaluator) throw new AutoresearchCommandError(2, "autoresearch critic evaluator is required");
	const sessionId =
		input.sessionId?.trim() ||
		resolveGjcSessionForWrite(input.cwd, { envSessionId: process.env.GJC_SESSION_ID }).gjcSessionId;
	const paths = getAutoresearchPaths(input.cwd, sessionId);
	return withWorkflowStateLock(
		paths.missionPath,
		async () => {
			await recoverInterruptedAutoresearchRetirement(paths, { cwd: input.cwd });
			const mission = await ensureAutoresearchMissionGenerationUnderLock({
				cwd: input.cwd,
				sessionId,
				mission: await readAutoresearchMission(input.cwd, sessionId),
				slug: input.slug,
			});
			const slug = input.slug?.trim() || mission?.slug;
			const missionId = mission && slug === mission.slug ? mission.missionId : undefined;
			const receipt: AutoresearchCriticReceipt = {
				criticId: crypto.randomUUID(),
				status: input.status,
				evidence,
				caveats,
				evaluator,
				recordedAt: new Date().toISOString(),
				...(missionId ? { missionId } : {}),
			};
			await appendAutoresearchLedger(
				input.cwd,
				{
					event: "critic_recorded",
					...(slug ? { slug } : {}),
					...(missionId ? { missionId } : {}),
					criticReceipt: receipt,
				},
				sessionId,
			);
			return receipt;
		},
		{ cwd: input.cwd },
	);
}

/** Issue the mission verdict; an optional critic receipt rides along with its own evaluator identity. */
export async function autoresearchIssueVerdict(input: {
	cwd: string;
	status: Record<string, unknown>;
	evidence: string[];
	caveats: string[];
	evaluator: string;
	criticReceipt?: AutoresearchCriticReceipt;
	slug?: string;
	sessionId?: string | null;
}): Promise<AutoresearchVerdictReceipt> {
	assertStructuredStatus(input.status, "verdict status");
	const evidence = requireStringArray(input.evidence, "verdict evidence");
	const caveats = requireStringArray(input.caveats, "verdict caveats");
	const evaluator = input.evaluator.trim();
	if (!evaluator) throw new AutoresearchCommandError(2, "autoresearch verdict evaluator is required");
	const sessionId =
		input.sessionId?.trim() ||
		resolveGjcSessionForWrite(input.cwd, { envSessionId: process.env.GJC_SESSION_ID }).gjcSessionId;
	const paths = getAutoresearchPaths(input.cwd, sessionId);
	return withWorkflowStateLock(
		paths.missionPath,
		async () => {
			await recoverInterruptedAutoresearchRetirement(paths, { cwd: input.cwd });
			const mission = await ensureAutoresearchMissionGenerationUnderLock({
				cwd: input.cwd,
				sessionId,
				mission: await readAutoresearchMission(input.cwd, sessionId),
				slug: input.slug,
			});
			const ledger = await readAutoresearchLedger(input.cwd, sessionId);
			const latestCriticEvent = mission
				? [...ledger]
						.reverse()
						.find(
							event =>
								event.event === "critic_recorded" &&
								event.criticReceipt &&
								belongsToAutoresearchMission(event, mission),
						)
				: undefined;
			const latestCritic = latestCriticEvent?.criticReceipt as AutoresearchCriticReceipt | undefined;
			const slug = input.slug?.trim() || mission?.slug;
			const missionId = mission && slug === mission.slug ? mission.missionId : undefined;
			const receipt: AutoresearchVerdictReceipt = {
				receiptId: crypto.randomUUID(),
				status: input.status,
				evidence,
				caveats,
				evaluator,
				issuedAt: new Date().toISOString(),
				...(missionId ? { missionId } : {}),
				...((input.criticReceipt ?? latestCritic) ? { criticReceipt: input.criticReceipt ?? latestCritic } : {}),
			};
			await appendAutoresearchLedger(
				input.cwd,
				{
					event: "verdict_issued",
					...(slug ? { slug } : {}),
					...(missionId ? { missionId } : {}),
					verdictReceipt: receipt,
				},
				sessionId,
			);
			if (mission) {
				await reconcileAutoresearchState(input.cwd, mission, sessionId, {
					phase: "verdict",
					lockHeld: true,
				});
			}
			return receipt;
		},
		{ cwd: input.cwd },
	);
}

/* ------------------------------ CLI dispatch ------------------------------ */

/**
 * A help request is `--help`/`-h` anywhere in the argv, or a leading `help`
 * verb. Exported so the CLI command class routes help back through this
 * runtime instead of a generic command-level fallback.
 */
export function isAutoresearchHelpInvocation(args: readonly string[]): boolean {
	return args.includes("--help") || args.includes("-h") || args[0] === "help";
}

function renderAutoresearchHelp(): string {
	return [
		"Run native GJC Autoresearch workflow commands",
		"",
		"USAGE",
		"  $ gjc autoresearch [--spec <path>] [--json] [goal...]",
		"  $ gjc autoresearch intake --spec <path> [--assumption <text>] [--handoff-target <target>] [--execution-boundary <boundary>] [--json]",
		"  $ gjc autoresearch read [--json]",
		"  $ gjc autoresearch clear [--json]",
		"  $ gjc autoresearch handoff-choice --handoff-target <ralplan|deep-interview|stop> [--execution-boundary <plan-only|approval-required>] [--json]",
		"  $ gjc autoresearch write --goal <goal> --mode <web|mixed|data> --slug <slug> [--deliverable <text>] [--constraint <text>] [--assumption <text>] [--handoff-target <target>] [--execution-boundary <boundary>] [--json]",
		"  $ gjc autoresearch log-run --run-id <id> --status <status> --description <text> [--metric <number>] [--json]",
		"  $ gjc autoresearch verdict --status-json <object> --evidence <text> --evaluator <id> [--caveat <text>] [--json]",
		"  $ gjc autoresearch critic --status-json <object> --evidence <text> --evaluator <id> [--caveat <text>] [--json]",
		"",
		"INTAKE",
		"  intake --spec    Spec intake: read a persisted deep-interview spec and start research",
		"                   without clarification when complete. The spec must declare its mission",
		"                   mode explicitly (a line like `autoresearch-mode: web`).",
		"                   Repeat --assumption to record intake assumptions in mission.json.",
		"  positional goal  Cold intake: signals that question/success-criterion/scope, constraints,",
		"                   and deliverables clarification must run before research begins.",
		"  bare invocation  Cold intake (no goal text).",
		"  write            Persist a clarified cold-intake mission. Mode and slug are required.",
		"                   Repeat --assumption to record stated assumptions in mission.json.",
		"  read             Read the current mission and append-only ledger.",
		"  clear            Clear the mission artifact and retire its working set.",
		"  log-run          Append one research run receipt to the mission ledger.",
		"  verdict          Append the structured mission verdict receipt.",
		"  critic           Append an optional structured critic receipt.",
		"  handoff-choice   Bind an explicit request handoff preference in mission state",
		"                   without an Ask answer. ralplan requires --execution-boundary.",
		"      --json       Output a machine-readable receipt.",
		"",
		"STATE",
		"  Mission/ledger/verdict state persists under .gjc/_session-{sessionid}/autoresearch/.",
		"  The global autoresearch store is not written.",
		"",
		"EXAMPLES",
		"  $ gjc autoresearch --spec .gjc/_session-abc/specs/deep-interview-my-mission.md --json",
		'  $ gjc autoresearch "Optimize the tokenizer throughput"',
		"  $ gjc autoresearch",
		"",
	].join("\n");
}

function repeatedFlagValues(args: readonly string[], flag: string): string[] {
	const values: string[] = [];
	for (let index = 0; index < args.length; index += 1) {
		if (args[index] !== flag) continue;
		const value = args[index + 1];
		if (!value || value.startsWith("--")) throw new AutoresearchCommandError(2, `${flag} requires a non-empty value`);
		values.push(value);
		index += 1;
	}
	return values;
}

function assertOnlyAutoresearchFlags(args: readonly string[], allowed: readonly string[]): void {
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index]!;
		if (!arg.startsWith("--")) continue;
		if (!allowed.includes(arg)) throw new AutoresearchCommandError(2, `unknown flag for gjc autoresearch: ${arg}`);
		if (arg !== "--json") index += 1;
	}
}

function parseAutoresearchHandoffChoiceFlags(
	args: readonly string[],
	context: string,
): AutoresearchHandoffChoiceSelection | undefined {
	const targets = repeatedFlagValues(args, "--handoff-target");
	if (targets.length > 1) {
		throw new AutoresearchCommandError(2, `${context}: --handoff-target may be specified only once`);
	}
	const selectedOptions = repeatedFlagValues(args, "--handoff-option");
	if (selectedOptions.length > 1) {
		throw new AutoresearchCommandError(2, `${context}: --handoff-option may be specified only once`);
	}
	const boundary = parseRalplanExecutionBoundaryArgs(args);
	const target = targets[0]?.trim();
	if (target === undefined) {
		if (boundary.present || selectedOptions.length > 0) {
			throw new AutoresearchCommandError(
				2,
				`${context}: --execution-boundary and --handoff-option require --handoff-target`,
			);
		}
		return undefined;
	}
	if (boundary.present && "error" in boundary) {
		throw new AutoresearchCommandError(2, `${context}: ${boundary.error}`);
	}
	return {
		target: target as AutoresearchHandoffChoiceSelection["target"],
		...(boundary.present ? { executionBoundary: boundary.value } : {}),
		...(selectedOptions[0] ? { selectedOption: selectedOptions[0] } : {}),
	};
}

function requiredFlagValue(args: readonly string[], flag: string): string {
	const value = flagValue(args, flag)?.trim();
	if (!value) throw new AutoresearchCommandError(2, `${flag} requires a non-empty value`);
	return value;
}

function jsonObjectFlag(args: readonly string[], flag: string): Record<string, unknown> {
	const raw = requiredFlagValue(args, flag);
	try {
		const value = JSON.parse(raw) as unknown;
		assertStructuredStatus(value, flag);
		return value;
	} catch (error) {
		if (error instanceof AutoresearchCommandError) throw error;
		throw new AutoresearchCommandError(2, `${flag} must be a JSON object`);
	}
}

function extractPositionalGoal(args: readonly string[]): string {
	const parts: string[] = [];
	let skipNext = false;
	for (const arg of args) {
		if (skipNext) {
			skipNext = false;
			continue;
		}
		if (arg === "--spec") {
			skipNext = true;
			continue;
		}
		if (arg === "--json") continue;
		if (arg.startsWith("-")) {
			throw new AutoresearchCommandError(2, `unknown flag for gjc autoresearch: ${arg}`);
		}
		parts.push(arg);
	}
	return parts.join(" ").trim();
}

function renderSpecIntakeText(receipt: AutoresearchIntakeReceipt): string {
	return [
		`autoresearch intake=handoff slug=${receipt.mission.slug}`,
		`mode=${receipt.mission.mode}`,
		`objective=${receipt.mission.objective}`,
		`spec_path=${receipt.specPath}`,
		`mission_path=${receipt.missionPath}`,
		"research may begin; zero clarification questions.",
		"",
	].join("\n");
}

function renderColdIntakeText(goal: string): string {
	return [
		"autoresearch intake=cold clarification_required=true",
		...(goal ? [`goal=${goal}`] : []),
		"next=clarify research question, success criterion, scope, constraints, and deliverables before research begins",
		"",
	].join("\n");
}

/**
 * Reconcile the session-scoped active-state/HUD row after a mission write
 * (skill "autoresearch" is a plain active-state skill until the canonical slot
 * swap; the entry and snapshot are the generic per-skill machinery).
 * Best-effort: a HUD sync failure never changes command semantics.
 */
async function reconcileAutoresearchState(
	cwd: string,
	mission: AutoresearchMission | null,
	sessionId?: string,
	options: {
		active?: boolean;
		phase?: "intake" | "research" | "verdict" | "complete";
		lockHeld?: boolean;
	} = {},
): Promise<void> {
	const resolvedSessionId =
		sessionId?.trim() || resolveGjcSessionForWrite(cwd, { envSessionId: process.env.GJC_SESSION_ID }).gjcSessionId;
	try {
		const paths = getAutoresearchPaths(cwd, resolvedSessionId);
		const run = async () => {
			await recoverInterruptedAutoresearchRetirement(paths, { cwd });
			const currentMission = await readAutoresearchMission(cwd, resolvedSessionId);
			await retireLegacyOrphanedArtifactsUnderLock(cwd, resolvedSessionId, paths, currentMission);
			const ledger = await readAutoresearchLedger(cwd, resolvedSessionId);
			const store = await AutoresearchRunsStore.open(cwd, resolvedSessionId, { lockHeld: true });
			const latestVerdict = [...ledger]
				.reverse()
				.find(event => event.event === "verdict_issued" && event.verdictReceipt);
			const verdictReceipt = latestVerdict?.verdictReceipt as AutoresearchVerdictReceipt | undefined;
			const verdictStatus = verdictReceipt?.status;
			const verdict = verdictStatus
				? typeof verdictStatus.verdict === "string"
					? verdictStatus.verdict
					: typeof verdictStatus.status === "string"
						? verdictStatus.status
						: undefined
				: undefined;
			const hud = mission
				? buildAutoresearchHudSummary({
						phase: options.phase ?? "research",
						mode: mission.mode,
						intake: mission.intake,
						slug: mission.slug,
						specPath: mission.specPath,
						verdict,
						experimentStatuses: store.listLoggedRuns().flatMap(run => (run.status ? [run.status] : [])),
						updatedAt: new Date().toISOString(),
					})
				: undefined;
			await syncSkillActiveState({
				cwd,
				skill: "autoresearch",
				active: options.active ?? true,
				phase: options.phase ?? "research",
				sessionId: resolvedSessionId,
				source: "gjc-autoresearch-native",
				hud: hud ?? {
					version: 1,
					summary: "autoresearch mission cleared",
					chips: [],
					updated_at: new Date().toISOString(),
				},
			});
		};
		if (options.lockHeld) await run();
		else await withWorkflowStateLock(paths.missionPath, run, { cwd });
	} catch {
		// HUD sync is best-effort and must not change command semantics.
	}
}

export async function runNativeAutoresearchCommand(
	args: string[],
	cwd = process.cwd(),
): Promise<AutoresearchCommandResult> {
	try {
		if (isAutoresearchHelpInvocation(args)) {
			return { status: 0, stdout: renderAutoresearchHelp() };
		}
		const verb = args[0];
		if (verb === "read") {
			assertOnlyAutoresearchFlags(args.slice(1), ["--json"]);
			const receipt = await autoresearchRead(cwd);
			return {
				status: 0,
				stdout: hasFlag(args, "--json")
					? renderCliWriteReceipt({
							ok: receipt.ok,
							exists: receipt.exists,
							...(receipt.mission ? { mission: receipt.mission } : {}),
							ledger: receipt.ledger,
							paths: receipt.paths,
						})
					: `autoresearch exists=${receipt.exists}\nmission_path=${receipt.paths.missionPath}\nledger_path=${receipt.paths.ledgerPath}\n`,
			};
		}
		if (verb === "clear") {
			assertOnlyAutoresearchFlags(args.slice(1), ["--json"]);
			const receipt = await autoresearchClear(cwd);
			return {
				status: 0,
				stdout: hasFlag(args, "--json")
					? renderCliWriteReceipt({
							ok: true,
							cleared: receipt.cleared,
							mission_path: receipt.missionPath,
							...(receipt.retiredTo ? { retired_to: receipt.retiredTo } : {}),
							...(receipt.ledgerEvent ? { ledger_event: receipt.ledgerEvent.event } : {}),
						})
					: `autoresearch cleared=${receipt.cleared}\nmission_path=${receipt.missionPath}\n${
							receipt.retiredTo ? `retired_to=${receipt.retiredTo}\n` : ""
						}`,
			};
		}
		if (verb === "write") {
			assertOnlyAutoresearchFlags(args.slice(1), [
				"--goal",
				"--mode",
				"--slug",
				"--deliverable",
				"--constraint",
				"--assumption",
				"--primary-metric",
				"--metric-unit",
				"--metric-direction",
				"--handoff-target",
				"--handoff-option",
				"--execution-boundary",
				"--json",
			]);
			const handoffChoice = parseAutoresearchHandoffChoiceFlags(args, "write");
			const objective = flagValue(args, "--goal");
			const mode = flagValue(args, "--mode");
			const slug = flagValue(args, "--slug");
			if (objective === undefined || mode === undefined || slug === undefined) {
				throw new AutoresearchCommandError(2, "write requires --goal, --mode, and --slug");
			}
			const receipt = await autoresearchWrite({
				cwd,
				objective,
				mode: mode as AutoresearchMode,
				slug,
				deliverables: repeatedFlagValues(args, "--deliverable"),
				constraints: repeatedFlagValues(args, "--constraint"),
				assumptions: repeatedFlagValues(args, "--assumption"),
				primaryMetric: flagValue(args, "--primary-metric"),
				metricUnit: flagValue(args, "--metric-unit"),
				metricDirection: flagValue(args, "--metric-direction"),
				...(handoffChoice ? { handoffChoice } : {}),
			});
			await reconcileAutoresearchState(cwd, receipt.mission);
			return {
				status: 0,
				intake: "cold",
				missionCreated: true,
				stdout: hasFlag(args, "--json")
					? renderCliWriteReceipt({
							ok: true,
							intake: receipt.intake,
							mission: receipt.mission,
							mission_path: receipt.missionPath,
							ledger_event: receipt.ledgerEvent?.event,
						})
					: `autoresearch intake=cold slug=${receipt.mission.slug}\nmode=${receipt.mission.mode}\nmission_path=${receipt.missionPath}\n`,
			};
		}
		if (verb === "log-run") {
			assertOnlyAutoresearchFlags(args.slice(1), [
				"--run-id",
				"--status",
				"--description",
				"--metric",
				"--slug",
				"--json",
			]);
			const metricRaw = flagValue(args, "--metric");
			const metric = metricRaw === undefined ? undefined : Number(metricRaw);
			if (metricRaw !== undefined && !Number.isFinite(metric)) {
				throw new AutoresearchCommandError(2, "--metric must be a finite number");
			}
			const event = await autoresearchLogRun({
				cwd,
				runId: requiredFlagValue(args, "--run-id"),
				status: requiredFlagValue(args, "--status"),
				description: requiredFlagValue(args, "--description"),
				metric,
				slug: flagValue(args, "--slug"),
			});
			return { status: 0, stdout: renderCliWriteReceipt({ ok: true, ledger_event: event }) };
		}
		if (verb === "critic" || verb === "verdict") {
			assertOnlyAutoresearchFlags(args.slice(1), [
				"--status-json",
				"--evidence",
				"--caveat",
				"--evaluator",
				"--slug",
				"--json",
			]);
			const input = {
				cwd,
				status: jsonObjectFlag(args, "--status-json"),
				evidence: repeatedFlagValues(args, "--evidence"),
				caveats: repeatedFlagValues(args, "--caveat"),
				evaluator: requiredFlagValue(args, "--evaluator"),
				slug: flagValue(args, "--slug"),
			};
			const receipt =
				verb === "critic" ? await autoresearchRecordCritic(input) : await autoresearchIssueVerdict(input);
			return { status: 0, stdout: renderCliWriteReceipt({ ok: true, receipt }) };
		}
		if (verb === "report") {
			throw new AutoresearchCommandError(
				2,
				'unknown verb "report" — the report verb was removed; missions end at verdict and the ledger is the record',
			);
		}
		if (verb === "handoff-choice") {
			assertOnlyAutoresearchFlags(args.slice(1), [
				"--handoff-target",
				"--handoff-option",
				"--execution-boundary",
				"--mission-id",
				"--json",
			]);
			const handoffChoice = parseAutoresearchHandoffChoiceFlags(args, "handoff-choice");
			if (!handoffChoice) throw new AutoresearchCommandError(2, "handoff-choice requires --handoff-target");
			const mission = await recordExplicitAutoresearchHandoffChoice({
				cwd,
				handoffChoice,
				expectedMissionId: flagValue(args, "--mission-id")?.trim() || undefined,
			});
			await reconcileAutoresearchState(cwd, mission);
			return {
				status: 0,
				stdout: hasFlag(args, "--json")
					? renderCliWriteReceipt({
							ok: true,
							mission,
							mission_path: getAutoresearchPaths(cwd).missionPath,
						})
					: `autoresearch handoff_target=${mission.handoffChoice?.target ?? ""}\n`,
			};
		}
		if (verb === "handoff") {
			throw new AutoresearchCommandError(
				2,
				'unknown verb "handoff" — for spec intake use `gjc autoresearch intake --spec <path>`; for workflow handoff invoke the next skill directly (/skill:<callee>) or run `gjc state autoresearch handoff --to <callee>`',
			);
		}
		if (verb === "intake") {
			assertOnlyAutoresearchFlags(args.slice(1), [
				"--spec",
				"--assumption",
				"--handoff-target",
				"--handoff-option",
				"--execution-boundary",
				"--json",
			]);
			const handoffChoice = parseAutoresearchHandoffChoiceFlags(args, "intake");
			const intakeSpecPath = requiredFlagValue(args, "--spec").trim();
			if (intakeSpecPath === "") {
				return { status: 2, stderr: "--spec requires a non-empty path\n" };
			}
			const json = hasFlag(args, "--json");
			const receipt = await autoresearchIntake({
				cwd,
				specPath: intakeSpecPath,
				assumptions: repeatedFlagValues(args, "--assumption"),
				...(handoffChoice ? { handoffChoice } : {}),
			});
			await reconcileAutoresearchState(cwd, receipt.mission);
			return {
				status: 0,
				intake: "handoff",
				missionCreated: true,
				stdout: json
					? renderCliWriteReceipt({
							ok: true,
							intake: "handoff",
							mission: receipt.mission,
							mission_path: receipt.missionPath,
							spec_path: receipt.specPath,
							ledger_event: receipt.ledgerEvent?.event,
						})
					: renderSpecIntakeText(receipt),
			};
		}
		const specPath = flagValue(args, "--spec");
		if (specPath !== undefined) {
			if (specPath.trim() === "") {
				return { status: 2, stderr: "--spec requires a non-empty path\n" };
			}
			assertOnlyAutoresearchFlags(args, [
				"--spec",
				"--assumption",
				"--handoff-target",
				"--handoff-option",
				"--execution-boundary",
				"--json",
			]);
			const handoffChoice = parseAutoresearchHandoffChoiceFlags(args, "intake");
			const json = hasFlag(args, "--json");
			const receipt = await autoresearchIntake({
				cwd,
				specPath: specPath.trim(),
				assumptions: repeatedFlagValues(args, "--assumption"),
				...(handoffChoice ? { handoffChoice } : {}),
			});
			await reconcileAutoresearchState(cwd, receipt.mission);
			return {
				status: 0,
				intake: "handoff",
				missionCreated: true,
				stdout: json
					? renderCliWriteReceipt({
							ok: true,
							intake: "handoff",
							mission: receipt.mission,
							mission_path: receipt.missionPath,
							spec_path: receipt.specPath,
							ledger_event: receipt.ledgerEvent?.event,
						})
					: renderSpecIntakeText(receipt),
			};
		}
		const goal = extractPositionalGoal(args);
		const json = hasFlag(args, "--json");
		const payload: Record<string, unknown> = {
			ok: true,
			intake: "cold",
			clarification_required: true,
			...(goal ? { goal } : {}),
			next: "clarify research question, success criterion, scope, constraints, and deliverables before research begins",
		};
		return {
			status: 0,
			intake: "cold",
			stdout: json ? renderCliWriteReceipt(payload) : renderColdIntakeText(goal),
		};
	} catch (error) {
		if (error instanceof CommandError) return { status: error.exitStatus, stderr: `${error.message}\n` };
		if (error instanceof SessionResolutionError) return { status: 1, stderr: `${error.message}\n` };
		return { status: 1, stderr: `${error instanceof Error ? error.message : String(error)}\n` };
	}
}

/* ------------------------------ capability surface ------------------------------ */

/**
 * Rebuilt autoresearch capability surface. Each capability is reachable from
 * the runtime through a thin, mission-state-aware wrapper. All are read-only
 * with respect to the ledger — none append events; the verbs above remain the
 * only writers.
 */

/** 1. Branch isolation: ensure the worktree is on an `autoresearch/*` branch. */
export function autoresearchBranchIsolation(cwd: string, goal: string): Promise<EnsureAutoresearchBranchResult> {
	return ensureAutoresearchBranch(cwd, goal);
}

/** 2. Harness contract: parse `METRIC`/`ASI` lines out of captured harness output. */
export function autoresearchHarnessOutput(output: string, primaryMetricName?: string): ParsedHarnessOutput {
	return parseHarnessOutput(output, primaryMetricName);
}

/**
 * 3. Durable run storage: open the session-scoped JSONL run store, seeding an
 * in-memory experiment config from the mission when none is persisted yet.
 */
export async function autoresearchRunsStore(cwd: string, sessionId?: string | null): Promise<AutoresearchRunsStore> {
	const store = await AutoresearchRunsStore.open(cwd, sessionId);
	if (store.config === null) {
		const mission = await readAutoresearchMission(cwd, sessionId);
		if (mission) {
			store.setInMemoryConfig(
				createAutoresearchExperimentConfig({
					name: mission.slug,
					goal: mission.objective,
					// A declared metric contract must win over the default, or a
					// higher-is-better mission optimizes backwards.
					primaryMetric: mission.primaryMetric ?? "metric",
					...(mission.metricUnit === undefined ? {} : { metricUnit: mission.metricUnit }),
					...(mission.metricDirection === undefined ? {} : { direction: mission.metricDirection }),
					branch: null,
				}),
			);
		}
	}
	return store;
}

/** 4. TUI dashboard: render the run table (collapsed + expanded) from persisted state. */
export async function autoresearchDashboardText(cwd: string, sessionId?: string | null, width = 120): Promise<string> {
	const store = await autoresearchRunsStore(cwd, sessionId);
	const mission = await readAutoresearchMission(cwd, sessionId);
	if (!store.config) return "autoresearch: no experiment config yet";
	const state = buildAutoresearchExperimentState(store.config, store.listLoggedRuns());
	const pendingRun = store.getPendingRun();
	const input: AutoresearchDashboardInput = {
		state,
		runtime: {
			modeOn: mission !== null,
			running: null,
			pendingRun: pendingRun
				? {
						runNumber: pendingRun.runNumber,
						passed: pendingRun.exitCode === 0 && !pendingRun.timedOut,
						parsedPrimary: pendingRun.metric,
					}
				: null,
		},
	};
	return renderExpandedDashboard(input, width);
}

export async function autoresearchDataContext(
	cwd: string,
	dataFlag?: string,
	sessionId?: string | null,
): Promise<RlmDataContext | null> {
	const mission = await readAutoresearchMission(cwd, sessionId);
	if (!mission) return null;
	return loadAutoresearchDataContext({
		cwd,
		mode: mission.mode,
		dataFlag,
	});
}

/** 8. Two-phase prompts: Phase 1 (harness setup) rendered from mission/branch state. */
export async function autoresearchSetupPrompt(
	baseSystemPrompt: string,
	cwd: string,
	goal?: string,
	sessionId?: string | null,
): Promise<string> {
	const mission = await readAutoresearchMission(cwd, sessionId);
	const branch = await ensureAutoresearchBranch(cwd, goal ?? mission?.objective ?? "").then(result =>
		result.ok ? result.branchName : null,
	);
	return renderAutoresearchSetupPrompt({
		baseSystemPrompt,
		goal: goal ?? mission?.objective ?? "",
		workingDir: cwd,
		branch,
		baselineWarning: null,
	});
}

/** 8. Two-phase prompts: Phase 2 (iterate) rendered from the persisted experiment state. */
export async function autoresearchIteratePrompt(
	baseSystemPrompt: string,
	cwd: string,
	sessionId?: string | null,
): Promise<string> {
	const store = await autoresearchRunsStore(cwd, sessionId);
	const mission = await readAutoresearchMission(cwd, sessionId);
	if (!store.config) {
		return renderAutoresearchIteratePrompt({
			baseSystemPrompt,
			goal: mission?.objective ?? "",
			workingDir: cwd,
			branch: null,
			baselineCommit: null,
			metricName: "metric",
			metricUnit: "",
			notes: "",
			currentSegment: 1,
			currentSegmentRunCount: 0,
			baselineMetric: null,
			bestMetric: null,
			bestRunNumber: null,
			recentRuns: [],
			unjustifiedRuns: [],
			pendingRun: null,
		});
	}
	const state = buildAutoresearchExperimentState(store.config, store.listLoggedRuns());
	const current = state.results.filter(result => result.segment === state.currentSegment);
	const recentRuns = current.slice(-3).map(result => {
		const asiSummary = summarizePromptAsi(result.asi);
		return {
			run_number: result.runNumber,
			status: result.status,
			metric_display: formatPromptMetricValue(result.metric, state.metricUnit),
			description: result.description,
			has_asi_summary: Boolean(asiSummary),
			asi_summary: asiSummary ?? "",
			has_deviations: result.scopeDeviations.length > 0,
			deviations: result.scopeDeviations.join(", "),
			justified: Boolean(result.justification),
			flagged: result.flagged,
			flagged_reason: result.flaggedReason ?? "",
		};
	});
	const unjustifiedRuns = current
		.filter(
			result =>
				result.status === "keep" && !result.flagged && result.scopeDeviations.length > 0 && !result.justification,
		)
		.slice(-3)
		.map(result => ({ run_number: result.runNumber, paths: result.scopeDeviations.join(", ") }));
	const pendingRun = store.getPendingRun();
	const bestRun = findPromptBestRun(state);
	return renderAutoresearchIteratePrompt({
		baseSystemPrompt,
		goal: store.config.goal ?? mission?.objective ?? "",
		workingDir: cwd,
		branch: store.config.branch,
		baselineCommit: store.config.baselineCommit,
		metricName: state.metricName,
		metricUnit: state.metricUnit,
		notes: state.notes,
		currentSegment: state.currentSegment + 1,
		currentSegmentRunCount: current.length,
		baselineMetric: state.bestMetric,
		bestMetric: bestRun?.metric ?? state.bestMetric,
		bestRunNumber: bestRun?.runNumber ?? null,
		recentRuns,
		unjustifiedRuns,
		pendingRun: pendingRun
			? {
					runNumber: pendingRun.runNumber,
					command: pendingRun.command,
					parsedPrimary: pendingRun.metric,
					passed: pendingRun.exitCode === 0 && !pendingRun.timedOut,
				}
			: null,
	});
}

function summarizePromptAsi(asi: unknown): string | null {
	if (!asi || typeof asi !== "object") return null;
	const record = asi as Record<string, unknown>;
	const hypothesis = typeof record.hypothesis === "string" ? record.hypothesis.trim() : "";
	const rollback = typeof record.rollback_reason === "string" ? record.rollback_reason.trim() : "";
	const next = typeof record.next_action_hint === "string" ? record.next_action_hint.trim() : "";
	const summary = [hypothesis, rollback, next].filter(part => part.length > 0).join(" | ");
	return summary.length > 0 ? summary.slice(0, 220) : null;
}

function formatPromptMetricValue(value: number | null, unit: string): string {
	if (value === null) return `n/a${unit ? ` ${unit}` : ""}`;
	if (Number.isInteger(value)) return `${value}${unit}`;
	return `${value.toFixed(2)}${unit}`;
}

function findPromptBestRun(state: {
	results: Array<{ segment: number; status: string; metric: number | null; flagged: boolean; runNumber: number }>;
	currentSegment: number;
	bestDirection: "lower" | "higher";
}): { metric: number; runNumber: number } | null {
	let best: { metric: number; runNumber: number } | null = null;
	for (const result of state.results) {
		if (result.segment !== state.currentSegment || result.status !== "keep" || result.flagged) continue;
		if (result.metric === null) continue;
		if (!best || (state.bestDirection === "lower" ? result.metric < best.metric : result.metric > best.metric)) {
			best = { metric: result.metric, runNumber: result.runNumber };
		}
	}
	return best;
}
