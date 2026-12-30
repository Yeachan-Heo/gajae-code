import { createHash, randomUUID } from "node:crypto";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
// Subpath import keeps this module native-free for the gjc-state-gates shards:
// the package barrel pulls procmgr/ptree → @gajae-code/natives.
import * as logger from "@gajae-code/utils/logger";
import { sanitizeDisplayLine } from "@gajae-code/utils/sanitize-text";
import type { WorkflowHudSummary } from "../skill-state/active-state";
import {
	applyHandoffToActiveState,
	CANONICAL_GJC_WORKFLOW_SKILLS,
	type CanonicalGjcWorkflowSkill,
	listActiveSkills,
	projectionRecordDigest,
	readVisibleSkillActiveState,
	readVisibleSkillActiveStateWithStatus,
	type SkillActiveEntry,
	syncSkillActiveState,
} from "../skill-state/active-state";
import { initialPhaseForSkill } from "../skill-state/initial-phase";
import {
	buildAutoresearchHudSummary,
	buildRalplanHudSummary,
	buildUltragoalHudSummary,
	deriveDeepInterviewHud,
} from "../skill-state/workflow-hud";

import {
	type AuditEntry,
	buildWorkflowStateReceipt,
	canonicalWorkflowSkill,
	describeWorkflowStateContract,
	WORKFLOW_STATE_VERSION,
	type WorkflowStateMutationOwner,
	type WorkflowStateReceipt,
} from "../skill-state/workflow-state-contract";
import { getAutoresearchPaths, readAutoresearchHandoffState } from "./autoresearch-runtime";
import { renderCliWriteReceipt } from "./cli-write-receipt";
import { applyAmbiguityFloorToEnvelope } from "./deep-interview-ambiguity";
import { crystalMarkdown, crystalSnapshotDigest, type DeepInterviewCrystal } from "./deep-interview-crystallize";
import {
	answerHash,
	assertDeepInterviewEnvelopeInputLimits,
	assertDeepInterviewInputWithinLimit,
	assertDeepInterviewIntentManifest,
	assertDeepInterviewIntentReview,
	assertDeepInterviewStructuredResponseWithinLimit,
	type DeepInterviewIntentManifest,
	MAX_DEEP_INTERVIEW_STRUCTURED_RESPONSE_LENGTH,
	matchesDeepInterviewIdentity,
	mergeDeepInterviewEnvelope,
	normalizeDeepInterviewEnvelope,
} from "./deep-interview-state";
import {
	parseRalplanExecutionBoundary,
	parseRalplanExecutionBoundaryArgs,
	RALPLAN_HANDOFF_BOUNDARY_FIELD,
	type RalplanExecutionBoundary,
} from "./ralplan-execution-boundary";
import { captureRepositoryBinding, publicRepositoryBinding } from "./repository-binding";
import {
	activeEntryPath,
	activeSnapshotPath,
	auditPath,
	encodeSessionSegment,
	modeStatePath,
	sessionPlansDir,
	sessionSpecsDir,
	sessionStateDir,
} from "./session-layout";
import {
	resolveGjcSessionForRead,
	resolveGjcSessionForWrite,
	SessionResolutionError,
	writeSessionActivityMarker,
} from "./session-resolution";
import { classifyStateArgv, firstStateFlagValue, type StateAction, type StateArgvClassification } from "./state-argv";
import { renderStateGraph, type StateGraphFormat } from "./state-graph";
import { assertNotFutureWorkflowState, migrateAndPersistLegacyState, migrateWorkflowState } from "./state-migrations";
import {
	buildStateStatusSummary,
	compactProjectStateJson,
	projectStateFields,
	renderContractMarkdown,
	renderHistoryMarkdown,
	renderStateMarkdown,
	renderStateStatusLine,
	STATE_FIELD_ALLOWLIST,
	type StateProjectionField,
} from "./state-renderer";
import { validateWorkflowStateEnvelope } from "./state-validation";
import {
	appendAuditEntry,
	beginWorkflowTransactionJournal,
	completeWorkflowTransactionJournal,
	detectWorkflowEnvelopeIntegrityMismatch,
	type GenericHardPruneTarget,
	hardPrune,
	isPathIdentityWithin,
	isSamePathIdentity,
	physicalPathIdentity,
	readActiveEntriesStrict,
	readExistingStateForMutation,
	readWorkflowTransactionJournal,
	reserveWorkflowRunDirectory,
	type StateWriterAuditContext,
	type StateWriterOptions,
	softDelete,
	updateWorkflowTransactionJournal,
	type WorkflowEnvelopeIntegrityMismatch,
	type WorkflowTransactionJournal,
	withWorkflowStateLock,
	workflowEnvelopeChecksumStatus,
	writeArtifact,
	writeGuardedWorkflowEnvelopeAtomic,
} from "./state-writer";
import { isUltragoalRunHeld, ultragoalStopFenceLockPath } from "./ultragoal-cancellation";
import { bindUltragoalPlanningToCompletedPlan, readUltragoalPlanSnapshot } from "./ultragoal-runtime";
import {
	anchorInputFileArgs,
	assertSafePathComponent,
	CommandError,
	flagValue,
	hasFlag,
	isPlainObject,
} from "./workflow-cli-common";
import { getSkillManifest, isKnownWorkflowState, isValidTransition } from "./workflow-manifest";

/**
 * Native implementation of the `gjc state read|write|clear` command surface.
 *
 * Simple file-receipt operations against session-scoped state under
 * `.gjc/_session-{id}/state/`. This is the sanctioned CLI mediator for
 * mutation-guarded GJC state — agents call it instead of editing those files directly.
 */

export interface StateCommandResult {
	status: number;
	stdout?: string;
	stderr?: string;
}

const SKILL_ACTIVE_STATE_FILE = "skill-active-state.json";
const KNOWN_MODES: readonly string[] = CANONICAL_GJC_WORKFLOW_SKILLS;

/**
 * Exit status of `gjc state clear` when a supplied precondition does not match;
 * nothing was changed.
 */
export const STATE_CLEAR_PRECONDITION_FAILED_STATUS = 3;

class StateCommandError extends CommandError {
	constructor(exitStatus: number, message: string) {
		super(exitStatus, message);
		this.name = "StateCommandError";
	}
}

const GRAPH_FORMATS = new Set(["ascii", "mermaid", "dot"]);
function assertStateFlags(classification: StateArgvClassification): void {
	const [unknownFlag] = classification.unknownFlags;
	if (unknownFlag) throw new StateCommandError(2, `unknown gjc state flag: ${unknownFlag}`);
	for (const name of CLEAR_PRECONDITION_FLAGS) {
		const [flag, duplicate] = classification.flags.filter(flag => flag.name === name);
		if (!flag) continue;
		if (classification.effectiveAction !== "clear")
			throw new StateCommandError(2, `${name} applies only to gjc state clear`);
		if (duplicate) throw new StateCommandError(2, `${name} may only be specified once`);
		const value = flag.value?.trim();
		if (flag.malformed || !value || value.startsWith("-"))
			throw new StateCommandError(2, `${name} requires a separate, non-empty value`);
	}
}

function isKnownMode(mode: string): mode is CanonicalGjcWorkflowSkill {
	return KNOWN_MODES.includes(mode);
}

function assertKnownMode(mode: string): asserts mode is CanonicalGjcWorkflowSkill {
	if (!isKnownMode(mode)) {
		throw new StateCommandError(2, `unknown --mode: ${mode}. Expected one of: ${KNOWN_MODES.join(", ")}.`);
	}
}

function assertScopedWorkflowEnvelope(
	value: unknown,
	skill: CanonicalGjcWorkflowSkill,
	sessionId: string,
	surface: string,
): void {
	if (!isPlainObject(value)) return;
	if (skill === "deep-interview" && !matchesDeepInterviewIdentity(value, sessionId))
		throw new StateCommandError(2, `${surface}: deep-interview state identity mismatch`);
	assertSupportedWorkflowVersion(value, skill, surface);
}

function sessionIdsMayAliasByCase(a: string, b: string): boolean {
	// Session directories are ASCII percent-encoded, so only case differences in
	// the encoded segment can address the same directory on a case-insensitive
	// filesystem. Raw Unicode normalization or case folding would falsely reject
	// distinct paths such as NFC/NFD spellings or `ß` versus `SS`.
	return encodeSessionSegment(a).toLowerCase() === encodeSessionSegment(b).toLowerCase();
}

function assertSupportedWorkflowVersion(
	value: Record<string, unknown>,
	skill: CanonicalGjcWorkflowSkill,
	surface: string,
): void {
	try {
		assertNotFutureWorkflowState(value, skill, surface);
	} catch (error) {
		throw new StateCommandError(2, error instanceof Error ? error.message : String(error));
	}
}

function assertDeepInterviewExecutionApprovalUnchanged(
	existingEnvelope: Record<string, unknown>,
	mergedEnvelope: Record<string, unknown>,
	surface: string,
): void {
	const existingInner = isPlainObject(existingEnvelope.state) ? existingEnvelope.state : {};
	const mergedInner = isPlainObject(mergedEnvelope.state) ? mergedEnvelope.state : {};
	if (mergedInner.execution_approval !== existingInner.execution_approval)
		throw new StateCommandError(2, `crystallized execution approval is immutable through ${surface}`);
	if (
		JSON.stringify(mergedInner.execution_approval_receipt) !==
		JSON.stringify(existingInner.execution_approval_receipt)
	)
		throw new StateCommandError(2, `crystallized execution approval provenance is immutable through ${surface}`);
}

function assertApprovedDeepInterviewLifecycleUnchanged(
	existingEnvelope: Record<string, unknown>,
	mergedEnvelope: Record<string, unknown>,
	surface: string,
): void {
	const existingInner = isPlainObject(existingEnvelope.state) ? existingEnvelope.state : {};
	if (existingInner.execution_approval !== "approved") return;
	if (
		mergedEnvelope.active !== existingEnvelope.active ||
		mergedEnvelope.current_phase !== existingEnvelope.current_phase
	)
		throw new StateCommandError(2, `approved Crystal lifecycle is immutable through ${surface}`);
}

/**
 * Runtime-owned deep-interview evidence is monotonic once a Crystal exists.
 * Keep this guard shared by the generic CLI write and the runtime reconciliation
 * writer; having two subtly different fences is an authorization bypass.
 */
function assertDeepInterviewEvidenceUnchanged(
	existingEnvelope: Record<string, unknown>,
	mergedEnvelope: Record<string, unknown>,
	surface: string,
): void {
	const existingInner = isPlainObject(existingEnvelope.state) ? existingEnvelope.state : {};
	const mergedInner = isPlainObject(mergedEnvelope.state) ? mergedEnvelope.state : {};

	assertDeepInterviewExecutionApprovalUnchanged(existingEnvelope, mergedEnvelope, surface);

	if (existingEnvelope.active === false && mergedEnvelope.active !== false)
		throw new StateCommandError(
			2,
			surface === "generic state write"
				? "generic state write cannot reactivate inactive deep-interview state"
				: `inactive deep-interview state cannot be reactivated through ${surface}`,
		);
	if (existingInner.crystal === undefined && mergedInner.crystal !== undefined)
		throw new StateCommandError(
			2,
			surface === "generic state write"
				? "generic state write cannot introduce canonical Crystal state"
				: `canonical Crystal is immutable through ${surface}`,
		);
	if (existingInner.intent_contract === undefined && mergedInner.intent_contract !== undefined)
		throw new StateCommandError(
			2,
			surface === "generic state write"
				? "generic state write cannot introduce a Round 0 intent contract"
				: `canonical Round 0 intent contract is immutable through ${surface}`,
		);
	if (
		existingInner.intent_contract !== undefined &&
		JSON.stringify(existingInner.intent_contract) !== JSON.stringify(mergedInner.intent_contract)
	)
		throw new StateCommandError(2, `canonical Round 0 intent contract is immutable through ${surface}`);

	if (
		existingInner.execution_approval === "approved" &&
		JSON.stringify(existingInner.intent_review) !== JSON.stringify(mergedInner.intent_review)
	)
		throw new StateCommandError(2, `approved intent review is immutable through ${surface}`);

	if (existingInner.crystal !== undefined) {
		if (JSON.stringify(existingInner.crystal) !== JSON.stringify(mergedInner.crystal))
			throw new StateCommandError(
				2,
				surface === "generic state write"
					? "canonical crystallized state cannot be replaced or deleted through generic state write"
					: `canonical crystallized state cannot be replaced or deleted through ${surface}`,
			);
		for (const field of ["spec_path", "spec_sha256", "spec_slug", "spec_stage"] as const)
			if (mergedEnvelope[field] !== existingEnvelope[field])
				throw new StateCommandError(2, `crystallized ${field} is immutable through ${surface}`);
		if (isPlainObject(existingInner.crystal) && existingInner.crystal.lifecycle === "ready") {
			for (const field of ["rounds", "established_facts", "intent_review", "current_ambiguity"] as const)
				if (JSON.stringify(mergedInner[field]) !== JSON.stringify(existingInner[field]))
					throw new StateCommandError(2, `ready Crystal evidence is immutable through ${surface}`);
		}
	}
}

function assertHandoffLineageUnchanged(
	existingEnvelope: Record<string, unknown>,
	mergedEnvelope: Record<string, unknown>,
	surface: string,
): void {
	for (const field of ["handoff_from", "handoff_to", "handoff_at", "upstream_handoff_at"] as const) {
		const existing = typeof existingEnvelope[field] === "string" ? existingEnvelope[field].trim() : "";
		const merged = typeof mergedEnvelope[field] === "string" ? mergedEnvelope[field].trim() : "";
		if (!existing && merged && surface === "generic state write")
			throw new StateCommandError(2, `handoff lineage cannot be introduced through ${surface}`);
		if (existing && mergedEnvelope[field] !== existing)
			throw new StateCommandError(2, `handoff lineage is immutable through ${surface}`);
	}
}

function persistedWorkflowReceipt(
	value: unknown,
	expectedSkill: CanonicalGjcWorkflowSkill,
): WorkflowStateReceipt | undefined {
	if (!isPlainObject(value)) return undefined;
	if (
		value.version !== 1 ||
		value.skill !== expectedSkill ||
		(value.owner !== "gjc-state-cli" && value.owner !== "gjc-runtime" && value.owner !== "gjc-hook")
	)
		return undefined;
	const requiredStrings = [
		"command",
		"state_path",
		"storage_path",
		"mutated_at",
		"fresh_until",
		"mutation_id",
	] as const;
	if (requiredStrings.some(field => typeof value[field] !== "string")) return undefined;
	if (value.status !== "fresh" && value.status !== "stale") return undefined;
	const receipt: WorkflowStateReceipt = {
		version: 1,
		skill: expectedSkill,
		owner: value.owner as WorkflowStateReceipt["owner"],
		command: value.command as string,
		state_path: value.state_path as string,
		storage_path: value.storage_path as string,
		mutated_at: value.mutated_at as string,
		fresh_until: value.fresh_until as string,
		status: value.status as WorkflowStateReceipt["status"],
		mutation_id: value.mutation_id as string,
	};
	if (typeof value.verb === "string") receipt.verb = value.verb;
	if (typeof value.from_phase === "string") receipt.from_phase = value.from_phase;
	if (typeof value.to_phase === "string") receipt.to_phase = value.to_phase;
	if (typeof value.forced === "boolean") receipt.forced = value.forced;
	if (isPlainObject(value.content_sha256))
		receipt.content_sha256 = value.content_sha256 as unknown as WorkflowStateReceipt["content_sha256"];
	return receipt;
}

async function handoffReceiptMatches(
	value: unknown,
	skill: CanonicalGjcWorkflowSkill,
	statePath: string,
	activePath: string,
	mutationId: string,
	handoffAt: string,
): Promise<boolean> {
	const receipt = persistedWorkflowReceipt(value, skill);
	if (!receipt || receipt.mutation_id !== mutationId || receipt.mutated_at !== handoffAt) return false;
	const checksum = isPlainObject(receipt.content_sha256) ? receipt.content_sha256 : undefined;
	return (
		checksum?.algorithm === "sha256" &&
		typeof checksum.value === "string" &&
		checksum.value.length === 64 &&
		// Pre-#7562 receipts spell the writer's cwd alias; compare path identity.
		(await isSamePathIdentity(receipt.storage_path, statePath)) &&
		(await isSamePathIdentity(receipt.state_path, activePath)) &&
		(await isSamePathIdentity(checksum.covered_path, statePath))
	);
}

async function readInputJson(value: string | undefined, cwd: string): Promise<Record<string, unknown> | undefined> {
	if (value === undefined) return undefined;
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	let raw: string;
	if (trimmed.startsWith("@")) {
		const filePath = path.resolve(cwd, trimmed.slice(1));
		try {
			raw = await fs.readFile(filePath, "utf-8");
		} catch (error) {
			throw new StateCommandError(2, `failed to read --input file ${filePath}: ${(error as Error).message}`);
		}
	} else {
		raw = trimmed;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		throw new StateCommandError(2, `--input is not valid JSON: ${(error as Error).message}`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new StateCommandError(2, "--input must be a JSON object");
	}
	return parsed as Record<string, unknown>;
}

interface ResolvedSelectors {
	mode: CanonicalGjcWorkflowSkill | undefined;
	gjcSessionId: string;
	threadId: string | undefined;
	turnId: string | undefined;
	payload: Record<string, unknown> | undefined;
}

interface ResolvedHandoffSelectors {
	selectors: ResolvedSelectors;
	caller: CanonicalGjcWorkflowSkill;
	callee: string;
	calleeIsWorkflow: boolean;
	callerPath: string;
	calleePath?: string;
}

// `clear` resolves like a read (explicit -> payload -> env -> latest-activity marker)
// per the spec: read/status/clear may fall back to the most-recent session. Commands
// that create or mutate new state roots still require an explicit/env session id.
const WRITE_SESSION_ACTIONS = new Set<StateAction>(["write", "approve-execution", "handoff", "prune", "migrate"]);

async function resolveSelectors(args: readonly string[], cwd: string, action: StateAction): Promise<ResolvedSelectors> {
	const classification = classifyStateArgv(args);
	const payload = await readInputJson(firstStateFlagValue(classification, "--input"), cwd);

	const [modeCandidate, positionalCandidate] = classification.runtimeSelectorCandidates;
	const candidates: Array<string | undefined> = [
		modeCandidate?.value,
		positionalCandidate?.value,
		typeof payload?.mode === "string" ? (payload.mode as string).trim() || undefined : undefined,
		typeof payload?.skill === "string" ? (payload.skill as string).trim() || undefined : undefined,
	];
	let mode: string | undefined;
	for (const candidate of candidates) {
		if (candidate) {
			mode = candidate;
			break;
		}
	}
	if (mode) assertKnownMode(mode);

	const sessionSources = {
		flagValue: flagValue(args, "--session-id"),
		payloadSessionId: payload?.session_id,
		envSessionId: process.env.GJC_SESSION_ID,
	};
	const session = WRITE_SESSION_ACTIONS.has(action)
		? resolveGjcSessionForWrite(cwd, sessionSources)
		: await resolveGjcSessionForRead(cwd, sessionSources);

	const threadId = flagValue(args, "--thread-id")?.trim() || undefined;
	if (threadId) assertSafePathComponent(threadId, "thread-id");
	const turnId = flagValue(args, "--turn-id")?.trim() || undefined;
	if (turnId) assertSafePathComponent(turnId, "turn-id");

	return {
		mode: mode as CanonicalGjcWorkflowSkill | undefined,
		gjcSessionId: session.gjcSessionId,
		threadId,
		turnId,
		payload,
	};
}

async function resolveHandoffSelectors(args: readonly string[], cwd: string): Promise<ResolvedHandoffSelectors> {
	const selectors = await resolveSelectors(args, cwd, "handoff");
	const caller = selectors.mode ?? (await inferModeFromActiveState(cwd, selectors.gjcSessionId));
	if (!caller) {
		throw new StateCommandError(
			2,
			"gjc state handoff requires --mode <caller>, positional <caller>, input.skill, or an active workflow in the current session active state",
		);
	}
	const calleeRaw = flagValue(args, "--to")?.trim();
	if (!calleeRaw) throw new StateCommandError(2, "gjc state handoff requires --to <callee>");
	assertSafePathComponent(calleeRaw, "to");
	const callee = calleeRaw;
	if (callee === caller)
		throw new StateCommandError(2, `gjc state handoff: --to must differ from caller (both are "${caller}")`);
	const calleeIsWorkflow = isKnownMode(callee);
	return {
		selectors,
		caller,
		callee,
		calleeIsWorkflow,
		callerPath: modeStateFile(cwd, caller, selectors.gjcSessionId),
		...(calleeIsWorkflow ? { calleePath: modeStateFile(cwd, callee, selectors.gjcSessionId) } : {}),
	};
}

async function inferModeFromActiveState(
	cwd: string,
	sessionId: string,
): Promise<CanonicalGjcWorkflowSkill | undefined> {
	const state = await readVisibleSkillActiveState(cwd, sessionId);
	const entries = listActiveSkills(state);
	const candidate = entries[0]?.skill ?? state?.skill;
	if (!candidate) return undefined;
	const canonical = canonicalWorkflowSkill(candidate);
	return canonical ?? undefined;
}

function stateDirFor(cwd: string, sessionId: string): string {
	return sessionStateDir(cwd, sessionId);
}

function modeStateFile(cwd: string, mode: string, sessionId: string): string {
	return modeStatePath(cwd, sessionId, mode);
}

/** `modeStateDigest` of a mode state file that does not exist. */
export const ABSENT_MODE_STATE_DIGEST = "absent";

/**
 * SHA-256 of a mode state file's bytes, including workflow runtime writes
 * that do not stamp a state revision.
 */
export async function modeStateDigest(filePath: string): Promise<string> {
	try {
		return createHash("sha256")
			.update(await fs.readFile(filePath))
			.digest("hex");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return ABSENT_MODE_STATE_DIGEST;
		throw error;
	}
}

/** Clear guards: bind to the mode digest, optionally also to the live activation. */
const CLEAR_PRECONDITION_FLAGS = ["--expect-activated-at", "--expect-state-sha256"] as const;

function activeStateFile(cwd: string, sessionId: string): string {
	return activeSnapshotPath(cwd, sessionId);
}

function stateRelativePath(cwd: string, filePath: string): string {
	return path.relative(cwd, filePath).split(path.sep).join(path.posix.sep);
}

async function touchStateActivityMarker(cwd: string, sessionId: string, filePath: string): Promise<void> {
	await writeSessionActivityMarker(cwd, sessionId, {
		writer: "state-runtime",
		path: stateRelativePath(cwd, filePath),
	});
}

async function readActivePhaseForSkill(
	cwd: string,
	sessionId: string,
	mode: CanonicalGjcWorkflowSkill,
): Promise<string | undefined> {
	const state = await readVisibleSkillActiveState(cwd, sessionId);
	const entries = listActiveSkills(state);
	const entry = entries.find(item => item.skill === mode) ?? (state?.skill === mode ? state : undefined);
	return isPlainObject(entry) && typeof entry.phase === "string" ? entry.phase.trim() || undefined : undefined;
}

async function describeStaleClearState(
	cwd: string,
	sessionId: string,
	mode: CanonicalGjcWorkflowSkill,
	existing: Record<string, unknown>,
): Promise<string | undefined> {
	const phase = typeof existing.current_phase === "string" ? existing.current_phase.trim() : undefined;
	if (phase && getSkillManifest(mode).stopReleasingPhases.includes(phase) && phase !== "inactive") {
		return `mode-state is already terminal (${phase})`;
	}
	const activePhase = await readActivePhaseForSkill(cwd, sessionId, mode);
	if (activePhase && phase && activePhase !== phase) {
		return `active-state phase ${activePhase} differs from mode-state phase ${phase}`;
	}
	return undefined;
}

/**
 * Route a workflow-state warning through the TUI-safe centralized file logger
 * (console transport off by default) so interactive sessions never paint raw
 * bytes into the alternate-screen stream (#3002). CLI command handlers may also
 * collect the warning via an `onWarning` sink to surface it on the structured
 * {@link StateCommandResult.stderr} channel, so `gjc state` automation still
 * distinguishes corrupt state from absent state.
 */
function emitStateWarning(warning: string, context?: Record<string, unknown>): void {
	logger.warn(warning, context);
}

type StateWarningSink = (warning: string) => void;

async function readJsonFile(filePath: string, onWarning?: StateWarningSink): Promise<Record<string, unknown> | null> {
	try {
		const raw = await fs.readFile(filePath, "utf-8");
		const parsed = JSON.parse(raw);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
		return null;
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		if (err.code === "ENOENT") return null;
		const warning = `WARNING: failed to read ${filePath}; ignoring corrupt state: ${err.message}`;
		emitStateWarning(warning, { filePath, error: err.message });
		onWarning?.(warning);
		return null;
	}
}

async function readJsonValue(filePath: string, onWarning?: StateWarningSink): Promise<unknown | null> {
	try {
		return JSON.parse(await fs.readFile(filePath, "utf-8"));
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		if (err.code === "ENOENT") return null;
		const warning = `WARNING: failed to read ${filePath}; ignoring corrupt state: ${err.message}`;
		emitStateWarning(warning, { filePath, error: err.message });
		onWarning?.(warning);
		return null;
	}
}

type DoctorProblemType = "orphan_journal" | "checksum_mismatch" | "schema_violation" | "stale_active_state";

interface DoctorProblem {
	type: DoctorProblemType;
	skill?: CanonicalGjcWorkflowSkill;
	path: string;
	message: string;
	fixCommand: string;
}

interface DoctorSummary {
	ok: boolean;
	root: string;
	summary: {
		skills_scanned: number;
		files_scanned: number;
		journals_scanned: number;
		findings_total: number;
		by_kind: Record<DoctorProblemType, number>;
	};
	problems: DoctorProblem[];
}

async function readRawJson(filePath: string): Promise<{ exists: boolean; value?: unknown; error?: string }> {
	try {
		return { exists: true, value: JSON.parse(await fs.readFile(filePath, "utf-8")) };
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		if (err.code === "ENOENT") return { exists: false };
		return { exists: true, error: err.message };
	}
}

async function listJsonFiles(dir: string): Promise<string[]> {
	let entries: string[];
	try {
		entries = await fs.readdir(dir);
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		if (err.code === "ENOENT") return [];
		throw error;
	}
	return entries
		.filter(entry => entry.endsWith(".json"))
		.sort()
		.map(entry => path.join(dir, entry));
}

function doctorProblem(
	type: DoctorProblemType,
	pathValue: string,
	message: string,
	fixCommand: string,
	skill?: CanonicalGjcWorkflowSkill,
): DoctorProblem {
	return skill
		? { type, skill, path: pathValue, message, fixCommand }
		: { type, path: pathValue, message, fixCommand };
}

function activeEntryDir(cwd: string, sessionId: string): string {
	return path.join(stateDirFor(cwd, sessionId), "active");
}

function skillFromActiveValue(value: unknown): string | undefined {
	return isPlainObject(value) && typeof value.skill === "string" ? value.skill : undefined;
}

function activeFlag(value: unknown): boolean {
	return isPlainObject(value) && value.active !== false;
}

function phaseFromActiveValue(value: unknown): string | undefined {
	if (!isPlainObject(value) || typeof value.phase !== "string") return undefined;
	const phase = value.phase.trim();
	return phase || undefined;
}

function modeStatePhase(value: unknown): string | undefined {
	if (!isPlainObject(value) || typeof value.current_phase !== "string") return undefined;
	const phase = value.current_phase.trim();
	if (!phase) return undefined;
	if (value.active === false && !getSkillManifest("ralplan").canonicalOverrides.includes(phase)) return undefined;
	return phase;
}

function pushPhaseDriftProblem(options: {
	problems: DoctorProblem[];
	pathValue: string;
	skill: CanonicalGjcWorkflowSkill;
	entryKind: "active entry" | "active snapshot";
	entrySkill: string;
	entryPhase: string | undefined;
	statePhase: string | undefined;
}): void {
	if (!options.entryPhase || !options.statePhase || options.entryPhase === options.statePhase) return;
	options.problems.push(
		doctorProblem(
			"stale_active_state",
			options.pathValue,
			`${options.entryKind} for ${options.entrySkill} phase ${options.entryPhase} differs from canonical mode-state phase ${options.statePhase}`,
			`gjc state ${options.skill} clear`,
			options.skill,
		),
	);
}

async function collectDoctorSummary(
	cwd: string,
	skill: CanonicalGjcWorkflowSkill | undefined,
	sessionId: string,
): Promise<DoctorSummary> {
	const root = sessionStateDir(cwd, sessionId);
	const skills = skill ? [skill] : [...CANONICAL_GJC_WORKFLOW_SKILLS];
	const problems: DoctorProblem[] = [];
	let filesScanned = 0;
	let journalsScanned = 0;
	const invalidModeStates = new Set<string>();

	for (const currentSkill of skills) {
		const filePath = modeStateFile(cwd, currentSkill, sessionId);
		const raw = await readRawJson(filePath);
		if (!raw.exists) continue;
		filesScanned += 1;
		if (raw.error) {
			problems.push(
				doctorProblem(
					"schema_violation",
					filePath,
					`mode-state JSON is unreadable: ${raw.error}`,
					`gjc state ${currentSkill} migrate`,
					currentSkill,
				),
			);
			invalidModeStates.add(currentSkill);
			continue;
		}
		const validation = validateWorkflowStateEnvelope(currentSkill, raw.value);
		if (!validation.valid) {
			problems.push(
				doctorProblem(
					"schema_violation",
					filePath,
					validation.error ?? `invalid ${currentSkill} state envelope`,
					`gjc state ${currentSkill} migrate`,
					currentSkill,
				),
			);
			invalidModeStates.add(currentSkill);
		}
		const mismatch = await detectWorkflowEnvelopeIntegrityMismatch(filePath);
		if (mismatch) {
			problems.push(
				doctorProblem(
					"checksum_mismatch",
					filePath,
					`expected sha256 ${mismatch.expected} but found ${mismatch.actual}`,
					`gjc state ${currentSkill} migrate`,
					currentSkill,
				),
			);
			invalidModeStates.add(currentSkill);
		}
	}

	const journalFiles = await listJsonFiles(path.join(root, "transactions"));
	for (const journalPath of journalFiles) {
		journalsScanned += 1;
		const raw = await readRawJson(journalPath);
		const value = raw.value;
		const status = isPlainObject(value) && typeof value.status === "string" ? value.status : undefined;
		const paths =
			isPlainObject(value) && Array.isArray(value.paths) ? value.paths.filter(p => typeof p === "string") : [];
		let hasLiveMutation = false;
		if (status === "pending") {
			for (const filePath of paths) {
				if (await isPathIdentityWithin(filePath, root)) {
					hasLiveMutation = true;
					break;
				}
			}
		}
		if (!hasLiveMutation) {
			problems.push(
				doctorProblem(
					"orphan_journal",
					journalPath,
					"transaction journal has no matching live mutation",
					"gjc state prune --hard",
				),
			);
		}
	}

	const inspectActiveScope = async (scopeSessionId: string): Promise<void> => {
		const snapshotPath = activeStateFile(cwd, scopeSessionId);
		const snapshot = await readRawJson(snapshotPath);
		if (snapshot.exists) filesScanned += 1;
		const entryFiles = await listJsonFiles(activeEntryDir(cwd, scopeSessionId));
		const entrySkills = new Set<string>();
		for (const entryPath of entryFiles) {
			filesScanned += 1;
			const entry = await readRawJson(entryPath);
			const entrySkill = skillFromActiveValue(entry.value) ?? path.basename(entryPath, ".json");
			entrySkills.add(entrySkill);
			const canonical = canonicalWorkflowSkill(entrySkill);
			if (canonical && !skills.includes(canonical)) continue;
			const statePath = canonical
				? modeStateFile(cwd, canonical, scopeSessionId)
				: path.join(root, `${entrySkill}-state.json`);
			const state = await readRawJson(statePath);
			if (activeFlag(entry.value) && (!state.exists || !activeFlag(state.value))) {
				problems.push(
					doctorProblem(
						"stale_active_state",
						entryPath,
						`active entry for ${entrySkill} does not match a live active mode-state`,
						canonical ? `gjc state ${canonical} clear` : "gjc state prune --hard",
						canonical ?? undefined,
					),
				);
			}
			if (canonical && activeFlag(entry.value) && !invalidModeStates.has(canonical)) {
				pushPhaseDriftProblem({
					problems,
					pathValue: entryPath,
					skill: canonical,
					entryKind: "active entry",
					entrySkill,
					entryPhase: phaseFromActiveValue(entry.value),
					statePhase: modeStatePhase(state.value),
				});
			}
		}
		if (isPlainObject(snapshot.value)) {
			const activeSkills: unknown[] = Array.isArray(snapshot.value.active_skills)
				? snapshot.value.active_skills
				: [];
			for (const entry of activeSkills) {
				const entrySkill = skillFromActiveValue(entry);
				if (!entrySkill) continue;
				const canonical = canonicalWorkflowSkill(entrySkill);
				if (canonical && !skills.includes(canonical)) continue;
				if (activeFlag(entry) && !entrySkills.has(entrySkill)) {
					problems.push(
						doctorProblem(
							"stale_active_state",
							snapshotPath,
							`active snapshot lists ${entrySkill} but no raw per-skill active entry exists`,
							canonical ? `gjc state ${canonical} clear` : "gjc state prune --hard",
							canonical ?? undefined,
						),
					);
				}
				if (canonical && activeFlag(entry) && !invalidModeStates.has(canonical)) {
					const state = await readRawJson(modeStateFile(cwd, canonical, scopeSessionId));
					pushPhaseDriftProblem({
						problems,
						pathValue: snapshotPath,
						skill: canonical,
						entryKind: "active snapshot",
						entrySkill,
						entryPhase: phaseFromActiveValue(entry),
						statePhase: modeStatePhase(state.value),
					});
				}
			}
		}
	};

	await inspectActiveScope(sessionId);

	problems.sort(
		(a, b) =>
			a.type.localeCompare(b.type) || (a.skill ?? "").localeCompare(b.skill ?? "") || a.path.localeCompare(b.path),
	);
	const byKind: Record<DoctorProblemType, number> = {
		orphan_journal: 0,
		checksum_mismatch: 0,
		schema_violation: 0,
		stale_active_state: 0,
	};
	for (const problem of problems) byKind[problem.type] += 1;
	return {
		ok: problems.length === 0,
		root,
		summary: {
			skills_scanned: skills.length,
			files_scanned: filesScanned,
			journals_scanned: journalsScanned,
			findings_total: problems.length,
			by_kind: byKind,
		},
		problems,
	};
}

function renderDoctorText(summary: DoctorSummary): string {
	const lines = [
		`ok: ${summary.ok}`,
		`root: ${summary.root}`,
		`skills_scanned: ${summary.summary.skills_scanned}`,
		`files_scanned: ${summary.summary.files_scanned}`,
		`journals_scanned: ${summary.summary.journals_scanned}`,
		`findings_total: ${summary.summary.findings_total}`,
		`counts: ${Object.entries(summary.summary.by_kind)
			.map(([kind, count]) => `${kind}=${count}`)
			.join(", ")}`,
	];
	for (const problem of summary.problems) {
		lines.push(
			`finding: kind=${problem.type} skill=${problem.skill ?? "-"} path=${problem.path} message=${problem.message} fix=${problem.fixCommand}`,
		);
	}
	return `${lines.join("\n")}\n`;
}

async function handleDoctor(
	args: readonly string[],
	cwd: string,
	positionalSkill: string | undefined,
): Promise<StateCommandResult> {
	const rawSkill = flagValue(args, "--skill")?.trim() || flagValue(args, "--mode")?.trim() || positionalSkill?.trim();
	if (rawSkill) assertKnownMode(rawSkill);
	const payload = await readInputJson(flagValue(args, "--input"), cwd);
	const session = await resolveGjcSessionForRead(cwd, {
		flagValue: flagValue(args, "--session-id"),
		payloadSessionId: payload?.session_id,
		envSessionId: process.env.GJC_SESSION_ID,
	});
	const summary = await collectDoctorSummary(
		cwd,
		rawSkill as CanonicalGjcWorkflowSkill | undefined,
		session.gjcSessionId,
	);
	return {
		status: summary.ok ? 0 : 1,
		stdout: hasFlag(args, "--json") ? `${JSON.stringify(summary, null, 2)}\n` : renderDoctorText(summary),
	};
}

async function warnAndAuditOutOfBandIfNeeded(
	cwd: string,
	sessionId: string,
	filePath: string,
	skill: CanonicalGjcWorkflowSkill,
	options?: { mutationId?: string; forced?: boolean },
): Promise<string | undefined> {
	let mismatch: WorkflowEnvelopeIntegrityMismatch | undefined;
	try {
		mismatch = await detectWorkflowEnvelopeIntegrityMismatch(filePath);
	} catch {
		// Unparseable/corrupt state has no recoverable checksum to compare; the strict
		// mutation reader already gates unforced overwrites, so fail-open here.
		return undefined;
	}
	if (!mismatch) return undefined;
	const message = `WARNING: workflow mode-state out-of-band edit detected for ${skill}: ${filePath} expected sha256 ${mismatch.expected} but found ${mismatch.actual}`;
	await appendAuditEntry(cwd, sessionId, {
		ts: new Date().toISOString(),
		skill,
		category: "state",
		verb: "out_of_band_detected",
		owner: "gjc-state-cli",
		mutation_id: options?.mutationId ?? `${skill}:out-of-band:${new Date().toISOString()}`,
		forced: options?.forced ?? false,
		paths: [filePath],
		expected_sha256: mismatch.expected,
		actual_sha256: mismatch.actual,
	} as AuditEntry);
	return message;
}

async function assertHandoffRecoveryEnvelopeIntegrity(
	cwd: string,
	sessionId: string,
	filePath: string,
	skill: CanonicalGjcWorkflowSkill,
	state: Record<string, unknown>,
	label: "caller" | "callee",
): Promise<void> {
	const receipt = persistedWorkflowReceipt(state.receipt, skill);
	const checksum = receipt?.content_sha256;
	if (
		checksum?.algorithm !== "sha256" ||
		typeof checksum.value !== "string" ||
		!/^[0-9a-f]{64}$/.test(checksum.value) ||
		!(await isSamePathIdentity(checksum.covered_path, filePath)) ||
		typeof checksum.computed_at !== "string" ||
		!checksum.computed_at.trim()
	)
		throw new StateCommandError(2, `handoff recovery requires checksummed canonical ${label} state`);
	const integrityWarning = await warnAndAuditOutOfBandIfNeeded(cwd, sessionId, filePath, skill);
	if (integrityWarning)
		throw new StateCommandError(2, `${integrityWarning}; handoff recovery refuses tampered ${label} state`);
}

function existingStateRevision(value: unknown): number | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const revision = (value as Record<string, unknown>).state_revision;
	return typeof revision === "number" && Number.isFinite(revision) ? revision : 0;
}

async function writeJsonAtomic(
	cwd: string,
	filePath: string,
	value: unknown,
	verb: "write" | "clear" | "handoff" | "reconcile" = "write",
	options?: {
		sessionId: string;
		skill?: CanonicalGjcWorkflowSkill;
		mutationId?: string;
		force?: boolean;
		fromPhase?: string;
		toPhase?: string;
		owner?: WorkflowStateMutationOwner;
		lockHeld?: boolean;
	},
): Promise<{ warning?: string; stamped: Record<string, unknown>; revision: number }> {
	const warning = options?.skill
		? await warnAndAuditOutOfBandIfNeeded(cwd, options.sessionId, filePath, options.skill, {
				mutationId: options.mutationId,
				forced: options.force ?? false,
			})
		: undefined;
	if (warning && !options?.force) {
		throw new StateCommandError(2, `${warning}; use --force to overwrite tampered mode-state`);
	}
	// Authoritative CLI/runtime write. Stamp the next state_revision under the
	// writer lock; do not enforce an optimistic `expectedRevision` here (tamper
	// detection is handled by warnAndAuditOutOfBandIfNeeded above, and a forced
	// write must succeed over corrupt/missing prior state).
	const writeResult = await writeGuardedWorkflowEnvelopeAtomic(filePath, value, {
		cwd,
		policy: "source",
		audit: {
			sessionId: options?.sessionId ?? "",
			category: "state",
			verb,
			owner: options?.owner ?? "gjc-state-cli",
			skill: options?.skill,
			mutationId: options?.mutationId,
			fromPhase: options?.fromPhase,
			toPhase: options?.toPhase,
			forced: options?.force ?? false,
		},
		lockHeld: options?.lockHeld ?? false,
	});
	// `writeResult.stamped` and `.revision` are computed inside the writer lock, so they are
	// the envelope/revision this write actually owns. Never post-lock re-read here: a concurrent
	// writer could advance the file before that read and make this payload publish another
	// writer's newer revision into the derived active-state cache.
	if (!writeResult.written || !isPlainObject(writeResult.stamped)) {
		throw new Error(`state writer did not return a stamped workflow envelope for ${filePath}`);
	}
	return { warning, stamped: writeResult.stamped, revision: writeResult.revision };
}

function parseFieldsFlag(args: readonly string[]): StateProjectionField[] | undefined {
	const raw = flagValue(args, "--fields");
	if (raw === undefined) return undefined;
	const allowed = new Set<string>(STATE_FIELD_ALLOWLIST);
	const fields = raw
		.split(",")
		.map(field => field.trim())
		.filter(Boolean);
	const unknown = fields.filter(field => !allowed.has(field));
	if (unknown.length) {
		throw new StateCommandError(
			2,
			`unknown --fields value(s): ${unknown.join(", ")}. Allowed fields: ${STATE_FIELD_ALLOWLIST.join(", ")}`,
		);
	}
	return fields as StateProjectionField[];
}

function parseLimitFlag(args: readonly string[], defaultLimit = 50): number {
	const raw = flagValue(args, "--limit");
	if (raw === undefined) return defaultLimit;
	const parsed = Number(raw);
	if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 500) {
		throw new StateCommandError(2, "gjc state --limit requires an integer from 1 to 500");
	}
	return parsed;
}

function parseSinceFlag(args: readonly string[]): string | undefined {
	const raw = flagValue(args, "--since")?.trim();
	if (!raw) return undefined;
	const duration = raw.match(/^(\d+)(m|h|d)$/);
	if (duration) {
		const amount = Number(duration[1]);
		const unit = duration[2];
		const multiplier = unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
		return new Date(Date.now() - amount * multiplier).toISOString();
	}
	if (Number.isNaN(Date.parse(raw)))
		throw new StateCommandError(2, "gjc state --since requires an ISO timestamp or duration like 30m, 6h, 7d");
	return new Date(raw).toISOString();
}

async function readAuditWindow(
	cwd: string,
	args: readonly string[],
	sessionId: string,
): Promise<{ entries: unknown[]; limit: number; since?: string; truncated: boolean }> {
	const limit = parseLimitFlag(args);
	const since = parseSinceFlag(args);
	const auditFile = auditPath(cwd, sessionId);
	let raw = "";
	try {
		raw = await fs.readFile(auditFile, "utf-8");
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		if (err.code !== "ENOENT") throw error;
	}
	const selected: unknown[] = [];
	let matched = 0;
	const lines = raw.split(/\r?\n/).filter(line => line.trim().length > 0);
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		const line = lines[index];
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (since && isPlainObject(entry) && typeof entry.ts === "string" && Date.parse(entry.ts) < Date.parse(since))
			break;
		matched += 1;
		if (selected.length < limit) selected.push(entry);
	}
	return { entries: selected.reverse(), limit, ...(since ? { since } : {}), truncated: matched > limit };
}

/**
 * Shallow-merge `source` into `target`, with the convention that a `source` key whose value is
 * `null` deletes that key from `target`. Nested objects are replaced wholesale (not deep-merged)
 * so callers retain explicit control over substructure semantics; pre-existing skills that want
 * to merge nested fields can supply the full sub-object themselves.
 */
function mergeWithNullDelete(
	target: Record<string, unknown>,
	source: Record<string, unknown>,
): Record<string, unknown> {
	const result: Record<string, unknown> = { ...target };
	for (const [key, value] of Object.entries(source)) {
		if (value === null) {
			delete result[key];
		} else {
			result[key] = value;
		}
	}
	return result;
}

function nowIso(): string {
	return new Date().toISOString();
}

function buildHudForMode(
	mode: CanonicalGjcWorkflowSkill,
	payload: Record<string, unknown>,
): WorkflowHudSummary | undefined {
	const updatedAt = new Date().toISOString();
	const phase = typeof payload.current_phase === "string" ? payload.current_phase : undefined;
	switch (mode) {
		case "deep-interview":
			return deriveDeepInterviewHud(payload, { updatedAt });
		case "ralplan": {
			const stage =
				typeof payload.current_phase === "string"
					? (payload.current_phase as string)
					: typeof payload.mode === "string"
						? (payload.mode as string)
						: undefined;
			const rawVerdict = payload.last_review_verdict ?? payload.verdict;
			const verdict = typeof rawVerdict === "string" ? rawVerdict : undefined;
			const iteration = typeof payload.iteration === "number" ? (payload.iteration as number) : undefined;
			const pendingApproval = payload.pending_approval === true || stage === "final";
			return buildRalplanHudSummary({
				stage,
				verdict,
				iteration,
				pendingApproval,
				updatedAt,
			});
		}
		case "ultragoal": {
			const goals = Array.isArray(payload.goals)
				? (payload.goals as Array<{ id?: string; title?: string; status?: string }>).filter(
						g => g && typeof g.id === "string" && typeof g.title === "string" && typeof g.status === "string",
					)
				: [];
			const counts: Record<string, number> = {};
			for (const goal of goals) {
				const status = goal.status as string;
				counts[status] = (counts[status] ?? 0) + 1;
			}
			const currentGoalRaw = goals.find(g => g.status === "active") ?? goals.find(g => g.status === "pending");
			const rawLedger = payload.latestLedgerEvent;
			const latestLedgerEvent =
				rawLedger && typeof rawLedger === "object" && !Array.isArray(rawLedger)
					? {
							event:
								typeof (rawLedger as Record<string, unknown>).event === "string"
									? ((rawLedger as Record<string, unknown>).event as string)
									: undefined,
							goalId:
								typeof (rawLedger as Record<string, unknown>).goalId === "string"
									? ((rawLedger as Record<string, unknown>).goalId as string)
									: undefined,
							timestamp:
								typeof (rawLedger as Record<string, unknown>).timestamp === "string"
									? ((rawLedger as Record<string, unknown>).timestamp as string)
									: undefined,
							kind:
								typeof (rawLedger as Record<string, unknown>).kind === "string"
									? ((rawLedger as Record<string, unknown>).kind as string)
									: undefined,
							evidence:
								typeof (rawLedger as Record<string, unknown>).evidence === "string"
									? ((rawLedger as Record<string, unknown>).evidence as string)
									: undefined,
						}
					: undefined;
			const status = typeof payload.status === "string" ? (payload.status as string) : (phase ?? "pending");
			return buildUltragoalHudSummary({
				status,
				currentGoal: currentGoalRaw
					? {
							id: currentGoalRaw.id as string,
							title: currentGoalRaw.title as string,
							status: currentGoalRaw.status as string,
						}
					: undefined,
				counts,
				goals: goals.map(g => ({ id: g.id as string, title: g.title as string, status: g.status as string })),
				latestLedgerEvent,
				updatedAt,
			});
		}
		case "autoresearch": {
			const missionPhase = typeof payload.current_phase === "string" ? payload.current_phase : (phase ?? "intake");
			const mode = typeof payload.mode === "string" ? payload.mode : undefined;
			const intake = typeof payload.intake === "string" ? payload.intake : undefined;
			const slug = typeof payload.slug === "string" ? payload.slug : undefined;
			const specPath =
				typeof payload.spec_path === "string"
					? payload.spec_path
					: typeof payload.specPath === "string"
						? payload.specPath
						: undefined;

			const verdict =
				payload.verdict && typeof payload.verdict === "object" && !Array.isArray(payload.verdict)
					? (payload.verdict as Record<string, unknown>)
					: undefined;
			const verdictValue = verdict
				? typeof verdict.status === "string"
					? verdict.status
					: verdict.status && typeof verdict.status === "object"
						? JSON.stringify(verdict.status).slice(0, 40)
						: undefined
				: undefined;
			const rawExperiments = Array.isArray(payload.experiments) ? payload.experiments : [];
			const experimentStatuses = rawExperiments
				.map(item =>
					item && typeof item === "object" && typeof (item as Record<string, unknown>).status === "string"
						? ((item as Record<string, unknown>).status as string)
						: undefined,
				)
				.filter((status): status is string => Boolean(status));
			return buildAutoresearchHudSummary({
				phase: missionPhase,
				mode,
				intake,
				slug,
				verdict: verdictValue,
				specPath,
				experimentCount: experimentStatuses.length,
				experimentStatuses,
				updatedAt,
			});
		}
		default:
			return undefined;
	}
}

async function syncWorkflowSkillState(options: {
	cwd: string;
	mode: CanonicalGjcWorkflowSkill;
	sessionId: string;
	threadId?: string;
	turnId?: string;
	active: boolean;
	phase: string | undefined;
	payload: Record<string, unknown>;
	receipt?: WorkflowStateReceipt;
	resetSourceRevision?: boolean;
	requireRetirement?: boolean;
	strict?: boolean;
}): Promise<void> {
	try {
		await syncSkillActiveState({
			cwd: options.cwd,
			skill: options.mode,
			active: options.active,
			phase: options.phase,
			sessionId: options.sessionId,
			threadId: options.threadId,
			turnId: options.turnId,
			source: "gjc-state-cli",
			hud: buildHudForMode(options.mode, options.payload),
			...(options.receipt ? { receipt: options.receipt } : {}),
			// Both callers hold the Ultragoal mode lock. Its entry has an independent counter.
			...(options.mode !== "ultragoal" ? { sourceRevision: existingStateRevision(options.payload) } : {}),
			...(options.mode === "ralplan" && typeof options.payload.ralplan_generation === "string"
				? { ralplanGeneration: options.payload.ralplan_generation, ralplanModeLockHeld: true }
				: {}),
			...(options.resetSourceRevision ? { resetSourceRevision: true } : {}),
			...(options.requireRetirement ? { requireRetirement: true } : {}),
		});
	} catch (error) {
		if (options.strict) throw error;
		// HUD sync is best-effort and must not change command semantics.
	}
}

/**
 * Serialize a hold-aware Ultragoal state write with stop-marker publication.
 * The hold decision and the mode-state publication both happen while holding
 * the shared per-session stop-fence lock, so a write admitted before a
 * force-stop either commits before the fence becomes visible or refuses.
 */
async function withHoldAwareStateWriteLock<T>(
	filePath: string,
	write: () => Promise<T>,
	options: StateWriterOptions,
	sessionId?: string,
): Promise<T> {
	return await withWorkflowStateLock(
		filePath,
		async () => {
			if (sessionId === undefined) return await write();
			const cwd = options.cwd ?? process.cwd();
			return await withWorkflowStateLock(
				ultragoalStopFenceLockPath(cwd, sessionId),
				async () => {
					if (await isUltragoalRunHeld(cwd, sessionId)) {
						throw new StateCommandError(
							2,
							"Ultragoal is on hold; refusing state mutation. Start a new run in a new session.",
						);
					}
					return await write();
				},
				options,
			);
		},
		options,
	);
}

/**
 * Reconcile a workflow skill's mode-state + active-state/HUD from a caller-derived
 * payload. Unlike `gjc state write`, this is a derived repair: callers reconcile from
 * an authoritative source (e.g. the ultragoal plan/ledger), where intermediate
 * aggregate phases like ultragoal `active -> pending` are legitimate, so it bypasses
 * ONLY verb transition-edge validation while preserving schema validation,
 * unknown-phase rejection, version/checksum stamping, and audit/out-of-band tamper
 * detection. Receipts carry `owner: "gjc-runtime"` and `verb: "reconcile"` so the
 * provenance is distinguishable from a user-initiated write.
 */
export async function reconcileWorkflowSkillState(options: {
	cwd: string;
	mode: CanonicalGjcWorkflowSkill;
	sessionId?: string;
	threadId?: string;
	turnId?: string;
	active: boolean;
	phase: string;
	payload: Record<string, unknown>;
	sourceRevision?: number;
	/** Exact plan bytes observed by native Ultragoal reconciliation while holding plan ownership. */
	ultragoalPlanSha256?: string;
	/** Mode-only inactive repair must confirm the plan is still absent under the mode lock. */
	verifyUltragoalPlanAbsent?: () => Promise<boolean>;
}): Promise<{ stateFile: string }> {
	options = { ...options, cwd: await physicalPathIdentity(options.cwd) };
	const { gjcSessionId: sessionId } = resolveGjcSessionForWrite(options.cwd, {
		payloadSessionId: options.sessionId,
		envSessionId: process.env.GJC_SESSION_ID,
	});
	return withWorkflowStateLock(
		path.relative(options.cwd, modeStateFile(options.cwd, options.mode, sessionId)),
		async () => {
			if (options.mode !== "ultragoal") return reconcileWorkflowSkillStateUnlocked(options, sessionId);
			// Serialize the final hold decision and state publication with stop-fence
			// publication, not only the mode-state lock.
			return await withWorkflowStateLock(
				ultragoalStopFenceLockPath(options.cwd, sessionId),
				() => reconcileWorkflowSkillStateUnlocked(options, sessionId),
				{ cwd: options.cwd },
			);
		},
		{ cwd: options.cwd },
	);
}

export const ULTRAGOAL_PLAN_RECONCILE_COMMAND = "gjc ultragoal plan (reconcile)";

export function ultragoalProjectionDigest(entry: SkillActiveEntry): string {
	return createHash("sha256")
		.update(JSON.stringify([entry.activated_at, entry.receipt?.mutation_id]))
		.digest("hex");
}

export function isUltragoalPlanningAfterPlan(
	state: Record<string, unknown>,
	sessionId: string,
	completedPlanSha256: string,
): boolean {
	if (
		state.skill !== "ultragoal" ||
		state.session_id !== sessionId ||
		state.active !== true ||
		state.current_phase !== "goal-planning" ||
		state.ultragoal_planning_after_plan_sha256 !== completedPlanSha256 ||
		workflowEnvelopeChecksumStatus(state) !== "match"
	) {
		return false;
	}
	const receipt = persistedWorkflowReceipt(state.receipt, "ultragoal");
	if (!receipt) return false;
	if (receipt.owner === "gjc-hook") {
		return (
			(receipt.command === "gjc-skill-invocation" || receipt.command === "gjc-skill-state-hook") &&
			receipt.mutation_id.startsWith("ultragoal:activate:")
		);
	}
	if (receipt.owner === "gjc-runtime") {
		return (
			receipt.command === "gjc ultragoal (reconcile)" &&
			receipt.mutation_id === `ultragoal:reconcile:${receipt.mutated_at}`
		);
	}
	if (receipt.owner !== "gjc-state-cli") return false;
	if (receipt.command === "gjc state ultragoal write") {
		return receipt.mutation_id === `ultragoal:${receipt.mutated_at}`;
	}
	const caller = state.handoff_from;
	return (
		typeof caller === "string" &&
		state.handoff_at === receipt.mutated_at &&
		receipt.command === `gjc state ${caller} handoff --to ultragoal` &&
		receipt.mutation_id === `${caller}:handoff:ultragoal:${receipt.mutated_at}`
	);
}

async function bindUltragoalModePlanning(
	cwd: string,
	sessionId: string,
	state: Record<string, unknown>,
	planBacked = false,
): Promise<boolean> {
	const planning = !planBacked && state.active === true && state.current_phase === "goal-planning";
	if (planning) {
		// Read the atomic file image under the mode lock, without taking the
		// plan lock. A read failure must not publish an unbound planning mode.
		bindUltragoalPlanningToCompletedPlan(state, await readUltragoalPlanSnapshot(cwd, sessionId));
	} else {
		delete state.ultragoal_planning_after_plan_sha256;
	}
	return planning;
}

function isLegacyUltragoalReconcile(receipt: WorkflowStateReceipt): boolean {
	return (
		receipt.owner === "gjc-runtime" &&
		receipt.command === "gjc ultragoal (reconcile)" &&
		receipt.verb === "reconcile" &&
		receipt.mutation_id === `ultragoal:reconcile:${receipt.mutated_at}`
	);
}

/** Legacy entries used the plan/ledger counter, not the mode revision. Match the
 * older writer receipt instead, then recheck the full entry digest under lock. */
async function legacyUltragoalPredecessor(
	cwd: string,
	sessionId: string,
	mode: Record<string, unknown>,
	receipt: WorkflowStateReceipt,
): Promise<string | undefined> {
	const revision = existingStateRevision(mode);
	if (
		!revision ||
		!Number.isSafeInteger(revision) ||
		revision < 2 ||
		mode.session_id !== sessionId ||
		!isLegacyUltragoalReconcile(receipt) ||
		receipt.to_phase !== mode.current_phase ||
		receipt.storage_path !== modeStateFile(cwd, "ultragoal", sessionId)
	)
		return;
	const current = await readExistingStateForMutation(activeEntryPath(cwd, sessionId, "ultragoal"));
	if (current.kind !== "valid") return;
	const entry = current.value;
	const previous = persistedWorkflowReceipt(entry.receipt, "ultragoal");
	const source = entry.source_state_revision;
	const stamp = existingStateRevision(entry);
	if (
		entry.skill !== "ultragoal" ||
		entry.session_id !== sessionId ||
		entry.active !== true ||
		!previous ||
		!isLegacyUltragoalReconcile(previous) ||
		previous.mutation_id === receipt.mutation_id ||
		previous.storage_path !== receipt.storage_path ||
		previous.to_phase !== entry.phase ||
		typeof source !== "number" ||
		!Number.isSafeInteger(source) ||
		!stamp ||
		!Number.isSafeInteger(stamp) ||
		stamp < 1 ||
		stamp > source ||
		typeof entry.updated_at !== "string" ||
		entry.activated_at !== entry.updated_at ||
		!(
			Date.parse(previous.mutated_at) <= Date.parse(entry.updated_at) &&
			Date.parse(entry.updated_at) <= Date.parse(receipt.mutated_at)
		)
	)
		return;
	return projectionRecordDigest(entry);
}

async function reconcileWorkflowSkillStateUnlocked(
	options: Parameters<typeof reconcileWorkflowSkillState>[0],
	sessionId: string,
): Promise<{ stateFile: string }> {
	const { cwd, mode, threadId, turnId, active, payload } = options;
	if (mode === "ultragoal" && active && (await isUltragoalRunHeld(cwd, sessionId))) {
		throw new StateCommandError(2, "Ultragoal is on hold; refusing reactivation. Start a new run in a new session.");
	}
	const filePath = modeStateFile(cwd, mode, sessionId);
	if (options.verifyUltragoalPlanAbsent) {
		if (mode !== "ultragoal" || active || options.ultragoalPlanSha256) {
			throw new StateCommandError(2, "absent-plan reconciliation requires inactive Ultragoal mode");
		}
		if (!(await options.verifyUltragoalPlanAbsent())) return { stateFile: filePath };
	}
	if (mode === "deep-interview") assertDeepInterviewStructuredResponseWithinLimit(payload);
	const existingRead = await readExistingStateForMutation(filePath);
	if (existingRead.kind === "valid")
		assertScopedWorkflowEnvelope(existingRead.value, mode, sessionId, `runtime reconciliation of ${mode}`);
	assertScopedWorkflowEnvelope(payload, mode, sessionId, `runtime reconciliation of ${mode}`);
	const existingPayload = existingRead.kind === "valid" ? migrateWorkflowState(existingRead.value, mode).state : {};
	const ralplanClearFrom = mode === "ralplan" ? ralplanClearSourceDigest(existingPayload) : undefined;
	const freshRalplan = ralplanClearFrom !== undefined && active;
	const planSha256 = mode === "ultragoal" ? options.ultragoalPlanSha256 : undefined;
	if (planSha256 && !active && options.phase === "complete") {
		const retirement = existingPayload.ultragoal_retirement_from;
		if (
			(existingRead.kind === "valid" && isUltragoalPlanningAfterPlan(existingRead.value, sessionId, planSha256)) ||
			(existingPayload.active === false && isPlainObject(retirement) && retirement.plan_sha256 === planSha256)
		) {
			// A completed plan can stay on disk through the next activation. Only
			// its receipt-bound clear may finish an interrupted retirement. Check
			// under the mode lock even if status prepared its payload before either.
			return { stateFile: filePath };
		}
	}
	const command = planSha256 ? ULTRAGOAL_PLAN_RECONCILE_COMMAND : `gjc ${mode} (reconcile)`;
	const nowIsoStr = nowIso();
	const mutationId = planSha256 ? `ultragoal:reconcile:${randomUUID()}` : `${mode}:reconcile:${nowIsoStr}`;

	const requestedPhase = options.phase.trim();
	const manifestStates = new Set(getSkillManifest(mode).states.map(state => state.id));
	const keepRetiredRalplan = ralplanClearFrom !== undefined && !active;
	if (!manifestStates.has(requestedPhase) && !(keepRetiredRalplan && requestedPhase === "complete")) {
		throw new StateCommandError(2, `unknown ${mode} phase "${requestedPhase}" for reconciliation`);
	}
	const trimmedPhase = keepRetiredRalplan ? "complete" : requestedPhase;

	const fromPhase =
		typeof existingPayload.current_phase === "string" ? existingPayload.current_phase.trim() : undefined;
	const receipt = buildWorkflowStateReceipt({
		cwd,
		skill: mode,
		owner: "gjc-runtime",
		command,
		sessionId,
		nowIso: nowIsoStr,
		mutationId,
	});
	receipt.verb = "reconcile";
	receipt.forced = true;
	receipt.from_phase = fromPhase;
	receipt.to_phase = trimmedPhase;

	let merged: Record<string, unknown>;
	if (freshRalplan) {
		merged = mergeWithNullDelete({}, payload);
	} else if (ralplanClearFrom !== undefined) {
		merged = buildRalplanRetirementState(existingPayload, sessionId, ralplanClearFrom);
	} else if (mode === "deep-interview") {
		// A self-reported score can never undercut persisted contradiction evidence.
		merged = applyAmbiguityFloorToEnvelope(mergeDeepInterviewEnvelope(existingPayload, payload)).envelope;
	} else {
		merged = mergeWithNullDelete(existingPayload, payload);
	}
	assertScopedWorkflowEnvelope(merged, mode, sessionId, `runtime reconciliation of ${mode}`);
	if (freshRalplan) assertHandoffLineageUnchanged({}, merged, "runtime reconciliation");
	else if (!keepRetiredRalplan) assertHandoffLineageUnchanged(existingPayload, merged, "runtime reconciliation");
	if (mode === "ralplan" && !freshRalplan)
		assertRalplanRunIdUnchanged(existingPayload, merged, "runtime reconciliation");
	if (mode === "deep-interview") {
		assertDeepInterviewEnvelopeInputLimits(merged);
		assertDeepInterviewEvidenceUnchanged(existingPayload, merged, "runtime reconciliation");
	}
	merged.skill = mode;
	merged.current_phase = trimmedPhase;
	merged.active = active;
	const ultragoalPlanning =
		mode === "ultragoal" && (await bindUltragoalModePlanning(cwd, sessionId, merged, Boolean(planSha256)));
	if (mode === "deep-interview")
		assertApprovedDeepInterviewLifecycleUnchanged(existingPayload, merged, "runtime reconciliation");
	merged.version = WORKFLOW_STATE_VERSION;
	if (sessionId && typeof merged.session_id !== "string") merged.session_id = sessionId;
	const ralplanGeneration = mode === "ralplan" && !keepRetiredRalplan ? randomUUID() : undefined;
	if (ralplanGeneration) {
		if (freshRalplan) await seedRalplanAfterRetirement(cwd, existingPayload, merged, ralplanGeneration);
		merged.ralplan_generation = ralplanGeneration;
		delete merged.ralplan_clear_from_sha256;
	}

	const verifiedPredecessor =
		planSha256 && existingRead.kind === "valid" && workflowEnvelopeChecksumStatus(existingRead.value) === "match";
	const priorReceipt =
		verifiedPredecessor && isDeepStrictEqual(merged, existingRead.value)
			? persistedWorkflowReceipt(existingRead.value.receipt, mode)
			: undefined;
	let sourceRevision = options.sourceRevision ?? existingStateRevision(merged);
	if (!priorReceipt) {
		// Only a plan-backed reconcile can attest to its immediate predecessor. An ordinary
		// write (even one that keeps these fields) cannot carry this proof into a later refresh.
		if (planSha256 && active && (existingRead.kind === "absent" || verifiedPredecessor)) {
			const read = await readVisibleSkillActiveStateWithStatus(cwd, sessionId).catch(() => undefined);
			const entry = listActiveSkills(read?.state).find(item => item.skill === "ultragoal");
			if (read && (entry || read.status === "read" || read.status === "discarded" || read.status === "absent")) {
				const canonical = await readExistingStateForMutation(activeEntryPath(cwd, sessionId, mode));
				merged.ultragoal_plan_reconcile_from = {
					plan_sha256: planSha256,
					state_sha256: await modeStateDigest(filePath),
					projection_sha256: entry ? ultragoalProjectionDigest(entry) : null,
					entry_sha256:
						canonical.kind === "valid" &&
						canonical.value.skill === mode &&
						canonical.value.session_id === sessionId
							? projectionRecordDigest(canonical.value)
							: null,
				};
			} else {
				delete merged.ultragoal_plan_reconcile_from;
			}
		} else if (mode === "ultragoal") {
			delete merged.ultragoal_plan_reconcile_from;
		}
		merged.updated_at = nowIsoStr;
		merged.receipt = receipt;
		const validation = validateWorkflowStateEnvelope(mode, merged);
		if (!validation.valid) throw new StateCommandError(2, validation.error ?? `invalid ${mode} state envelope`);
		if (ralplanGeneration) await reserveRalplanModeRun(cwd, sessionId, existingPayload, merged);
		if (existingRead.kind === "corrupt") await fs.rm(filePath, { force: true });
		const writeResult = await writeGuardedWorkflowEnvelopeAtomic(filePath, merged, {
			cwd,
			policy: "source",
			lockHeld: true,
			receipt: {
				cwd,
				skill: mode,
				owner: "gjc-runtime",
				command,
				sessionId,
				nowIso: nowIsoStr,
				mutationId,
				verb: "reconcile",
				forced: true,
				fromPhase,
				toPhase: trimmedPhase,
			},
			audit: {
				category: "state",
				verb: "reconcile",
				owner: "gjc-runtime",
				sessionId,
				skill: mode,
				mutationId,
				forced: true,
				fromPhase,
				toPhase: trimmedPhase,
			},
		});
		sourceRevision = options.sourceRevision ?? writeResult.revision;
	}

	// Reconciliation drives the active-state/HUD update directly (not via the
	// best-effort syncWorkflowSkillState wrapper) so a failed HUD/active-state write
	// is surfaced to the caller and recorded as a reconcile failure, rather than
	// silently leaving a stale chip behind a freshly reconciled mode-state.
	const predecessor = merged.ultragoal_plan_reconcile_from;
	let previousEntry: string | undefined;
	if (priorReceipt && active && planSha256) {
		if (priorReceipt.command === ULTRAGOAL_PLAN_RECONCILE_COMMAND) {
			if (
				isPlainObject(predecessor) &&
				predecessor.plan_sha256 === planSha256 &&
				typeof predecessor.entry_sha256 === "string"
			)
				previousEntry = predecessor.entry_sha256;
		} else if (predecessor === undefined) {
			previousEntry = await legacyUltragoalPredecessor(cwd, sessionId, merged, priorReceipt);
		}
	}
	const projection = await syncSkillActiveState({
		cwd,
		skill: mode,
		active,
		phase: trimmedPhase,
		sessionId,
		threadId,
		turnId,
		source: "gjc-runtime-reconcile",
		hud: buildHudForMode(mode, merged),
		receipt: priorReceipt ?? receipt,
		...(priorReceipt && active
			? {
					repairProjection: {
						allowMissing: true,
						predecessorSha256: previousEntry,
					},
				}
			: {}),
		...(planSha256
			? {
					nowIso: (priorReceipt ?? receipt).mutated_at,
					handoff_from: typeof merged.handoff_from === "string" ? merged.handoff_from : undefined,
					handoff_at: typeof merged.handoff_at === "string" ? merged.handoff_at : undefined,
				}
			: {}),
		// Plan and ledger revisions do not order hook or handoff entries. These Ultragoal
		// reconciles own the mode lock, so let the entry writer advance its own counter.
		...(planSha256 || ultragoalPlanning ? {} : { sourceRevision }),
		...(ralplanGeneration ? { ralplanGeneration, ralplanModeLockHeld: true } : {}),
	});
	if (planSha256 && active && !priorReceipt && !projection?.written) {
		throw new Error("the active Ultragoal plan projection was not published");
	}
	await touchStateActivityMarker(cwd, sessionId, filePath);
	return { stateFile: filePath };
}
export async function readWorkflowStateJson(
	cwd: string,
	skill: CanonicalGjcWorkflowSkill,
	sessionId?: string,
	onWarning?: StateWarningSink,
): Promise<Record<string, unknown>> {
	cwd = await physicalPathIdentity(cwd);
	const session = await resolveGjcSessionForRead(cwd, {
		payloadSessionId: sessionId,
		envSessionId: process.env.GJC_SESSION_ID,
	});
	return (await readJsonFile(modeStateFile(cwd, skill, session.gjcSessionId), onWarning)) ?? {};
}

async function handleRead(args: readonly string[], cwd: string): Promise<StateCommandResult> {
	const selectors = await resolveSelectors(args, cwd, "read");
	const mode = selectors.mode ?? (await inferModeFromActiveState(cwd, selectors.gjcSessionId));
	const fields = parseFieldsFlag(args);
	// Corrupt-state warnings are TUI-safe file-logged inside the readers; the CLI
	// path also surfaces them on the command result so `gjc state read`
	// automation can tell corrupt state from absent state (#3002).
	const warnings: string[] = [];
	const warningStderr = (): Pick<StateCommandResult, "stderr"> =>
		warnings.length ? { stderr: warnings.map(warning => `${warning}\n`).join("") } : {};
	if (mode) {
		const filePath = modeStateFile(cwd, mode, selectors.gjcSessionId);
		const existing = await readWorkflowStateJson(cwd, mode, selectors.gjcSessionId, warning =>
			warnings.push(warning),
		);
		const envelope = { skill: mode, state: existing, storage_path: filePath };
		const manifest = getSkillManifest(mode);
		if (fields) {
			const projected = projectStateFields(mode, envelope, manifest, fields);
			return {
				status: 0,
				stdout: hasFlag(args, "--json")
					? `${JSON.stringify(projected, null, 2)}\n`
					: renderStateMarkdown(mode, projected, manifest),
				...warningStderr(),
			};
		}
		if (hasFlag(args, "--compact")) {
			const compact = compactProjectStateJson(mode, envelope, manifest);
			return {
				status: 0,
				stdout: hasFlag(args, "--json")
					? `${JSON.stringify(compact, null, 2)}\n`
					: renderStateMarkdown(mode, envelope, manifest),
				...warningStderr(),
			};
		}
		return {
			status: 0,
			stdout: hasFlag(args, "--json")
				? `${JSON.stringify(envelope, null, 2)}\n`
				: renderStateMarkdown(mode, envelope, manifest),
			...warningStderr(),
		};
	}
	const filePath = activeStateFile(cwd, selectors.gjcSessionId);
	const existingRaw = await readJsonValue(filePath, warning => warnings.push(warning));
	const existing = isPlainObject(existingRaw) ? existingRaw : null;
	return { status: 0, stdout: `${JSON.stringify(existing ?? {}, null, 2)}\n`, ...warningStderr() };
}

async function handleStatus(args: readonly string[], cwd: string): Promise<StateCommandResult> {
	const selectors = await resolveSelectors(args, cwd, "read");
	const mode = selectors.mode ?? (await inferModeFromActiveState(cwd, selectors.gjcSessionId));
	if (!mode) {
		throw new StateCommandError(
			2,
			"gjc state status requires --mode <skill>, positional <skill>, input.skill, or an active workflow in the current session active state",
		);
	}
	const filePath = modeStateFile(cwd, mode, selectors.gjcSessionId);
	const warnings: string[] = [];
	const existing = await readWorkflowStateJson(cwd, mode, selectors.gjcSessionId, warning => warnings.push(warning));
	const summary = buildStateStatusSummary(
		mode,
		{ skill: mode, state: existing, storage_path: filePath },
		getSkillManifest(mode),
		filePath,
	);
	return {
		status: 0,
		stdout: hasFlag(args, "--json") ? `${JSON.stringify(summary, null, 2)}\n` : renderStateStatusLine(summary),
		...(warnings.length ? { stderr: warnings.map(warning => `${warning}\n`).join("") } : {}),
	};
}

async function handleWrite(args: readonly string[], cwd: string): Promise<StateCommandResult> {
	const selectors = await resolveSelectors(args, cwd, "write");
	const { gjcSessionId: sessionId, threadId, turnId, payload } = selectors;
	if (!payload) throw new StateCommandError(2, "gjc state write requires --input '<json>'");
	const mode = selectors.mode ?? (await inferModeFromActiveState(cwd, sessionId));
	if (mode === "ultragoal" && (await isUltragoalRunHeld(cwd, sessionId))) {
		throw new StateCommandError(
			2,
			"Ultragoal is on hold; refusing state mutation. Start a new run in a new session.",
		);
	}
	if (!mode)
		throw new StateCommandError(
			2,
			"gjc state write requires --mode <skill>, positional <skill>, input.skill, or an active workflow in the current session active state",
		);

	if (mode === "deep-interview") {
		try {
			assertDeepInterviewStructuredResponseWithinLimit(payload);
		} catch (error) {
			throw new StateCommandError(2, error instanceof Error ? error.message : String(error));
		}
	}
	const filePath = modeStateFile(cwd, mode, sessionId);
	const forced = hasFlag(args, "--force");
	return await withHoldAwareStateWriteLock(
		filePath,
		async () => {
			const existingRead = await readExistingStateForMutation(filePath);
			if (existingRead.kind === "corrupt" && !forced) {
				throw new StateCommandError(
					2,
					`existing state for ${mode} is corrupt or tampered (${existingRead.error}); use --force to overwrite`,
				);
			}
			if (existingRead.kind === "valid")
				assertScopedWorkflowEnvelope(existingRead.value, mode, sessionId, `generic state write for ${mode}`);
			assertScopedWorkflowEnvelope(payload, mode, sessionId, `generic state write for ${mode}`);
			const existingPayload =
				existingRead.kind === "valid" ? migrateWorkflowState(existingRead.value, mode).state : {};
			const ralplanClearFrom = mode === "ralplan" ? ralplanClearSourceDigest(existingPayload) : undefined;
			const nowIsoStr = nowIso();
			const mutationId = `${mode}:${nowIsoStr}`;
			const receipt = buildWorkflowStateReceipt({
				cwd,
				skill: mode,
				owner: "gjc-state-cli",
				command: `gjc state ${mode} write`,
				sessionId,
				nowIso: nowIsoStr,
				mutationId,
			});
			const innerState = (payload.state as Record<string, unknown> | undefined) ?? {};
			const incomingPhase =
				typeof payload.current_phase === "string" && payload.current_phase.trim()
					? payload.current_phase.trim()
					: typeof payload.phase === "string" && payload.phase.trim()
						? payload.phase.trim()
						: typeof innerState.current_phase === "string" && (innerState.current_phase as string).trim()
							? (innerState.current_phase as string).trim()
							: undefined;
			let merged: Record<string, unknown>;
			if (mode === "deep-interview") {
				// Deep-interview keeps interview data nested under `state` and merges rounds
				// losslessly by durable key; never flatten or delete `state` (that drops recorder history).
				// The deterministic ambiguity floor is applied after the merge so a reported
				// score written through the CLI can never undercut persisted contradiction evidence.
				merged = applyAmbiguityFloorToEnvelope(
					mergeDeepInterviewEnvelope(existingPayload, payload, { replace: hasFlag(args, "--replace") }),
				).envelope;
				try {
					assertDeepInterviewEnvelopeInputLimits(merged);
				} catch (error) {
					throw new StateCommandError(2, error instanceof Error ? error.message : String(error));
				}
			} else if (hasFlag(args, "--replace")) {
				merged = { ...payload };
			} else {
				const base = ralplanClearFrom === undefined ? existingPayload : { active: false };
				merged = mergeWithNullDelete(base, payload);
				// Flatten payload.state.* into the top-level envelope so downstream consumers
				// see a single canonical structure with the receipt at top level.
				if (payload.state && typeof payload.state === "object" && !Array.isArray(payload.state)) {
					merged = mergeWithNullDelete(merged, payload.state as Record<string, unknown>);
					delete merged.state;
				}
			}
			assertScopedWorkflowEnvelope(merged, mode, sessionId, `generic state write for ${mode}`);
			const preDefaultValidation = validateWorkflowStateEnvelope(mode, merged);
			if (!preDefaultValidation.valid) {
				throw new StateCommandError(2, preDefaultValidation.error ?? `invalid ${mode} state envelope`);
			}
			const freshRalplan = ralplanClearFrom !== undefined && merged.active !== false;
			if (freshRalplan) {
				assertHandoffLineageUnchanged({}, merged, "generic state write");
			} else if (ralplanClearFrom !== undefined) {
				merged = buildRalplanRetirementState(existingPayload, sessionId, ralplanClearFrom);
			} else {
				assertHandoffLineageUnchanged(existingPayload, merged, "generic state write");
			}
			if (mode === "ralplan" && !freshRalplan)
				assertRalplanRunIdUnchanged(existingPayload, merged, "generic state write");
			if (
				mode === "ralplan" &&
				ralplanClearFrom === undefined &&
				(merged.execution_boundary !== existingPayload.execution_boundary ||
					merged[RALPLAN_HANDOFF_BOUNDARY_FIELD] !== existingPayload[RALPLAN_HANDOFF_BOUNDARY_FIELD])
			) {
				throw new StateCommandError(2, "Ralplan execution boundary cannot change through generic state write");
			}
			if (mode === "deep-interview") {
				assertDeepInterviewEvidenceUnchanged(existingPayload, merged, "generic state write");
			}
			merged.skill = mode;
			if (incomingPhase && (ralplanClearFrom === undefined || freshRalplan)) {
				merged.current_phase = incomingPhase;
			} else if (typeof merged.current_phase !== "string" || !merged.current_phase.trim()) {
				const retainedPhase =
					typeof existingPayload.current_phase === "string" ? existingPayload.current_phase.trim() : "";
				merged.current_phase = (!freshRalplan && retainedPhase) || initialPhaseForSkill(mode);
			} else {
				merged.current_phase = merged.current_phase.trim();
			}
			if (mode === "deep-interview") {
				const mergedInner = isPlainObject(merged.state) ? merged.state : {};
				if (isPlainObject(mergedInner.crystal) && mergedInner.crystal.lifecycle !== "ready")
					merged.current_phase = "interviewing";
				assertApprovedDeepInterviewLifecycleUnchanged(existingPayload, merged, "generic state write");
			}
			merged.version = WORKFLOW_STATE_VERSION;
			const existingAdmissionMarker =
				ralplanClearFrom === undefined && isPlainObject(existingPayload.final_admission_phase_transition)
					? existingPayload.final_admission_phase_transition
					: undefined;
			delete merged.final_admission_phase_transition;
			if (
				existingAdmissionMarker &&
				merged.run_id === existingAdmissionMarker.run_id &&
				createHash("sha256")
					.update(JSON.stringify(merged.auto_handoff ?? null))
					.digest("hex") === existingAdmissionMarker.auto_handoff_sha256
			)
				merged.final_admission_phase_transition = existingAdmissionMarker;
			if (typeof merged.active !== "boolean") merged.active = true;
			merged.updated_at = nowIsoStr;
			merged.receipt = receipt;
			if (sessionId && typeof merged.session_id !== "string") merged.session_id = sessionId;
			if (mode === "ralplan" && (ralplanClearFrom === undefined || freshRalplan)) {
				const generation = randomUUID();
				if (freshRalplan) await seedRalplanAfterRetirement(cwd, existingPayload, merged, generation);
				merged.ralplan_generation = generation;
				delete merged.ralplan_clear_from_sha256;
			}

			const fromPhase =
				typeof existingPayload.current_phase === "string" ? existingPayload.current_phase.trim() : undefined;
			const toPhase = merged.current_phase as string;
			const manifestStates = new Set(getSkillManifest(mode).states.map(state => state.id));
			if (!manifestStates.has(toPhase) && !forced && (ralplanClearFrom === undefined || freshRalplan)) {
				throw new StateCommandError(2, `unknown ${mode} phase "${toPhase}"; use --force to bypass`);
			}
			if (fromPhase && toPhase && isKnownWorkflowState(mode, fromPhase) && isKnownWorkflowState(mode, toPhase)) {
				let sanctionedRalplanHandoff = false;
				if (mode === "ralplan" && fromPhase === "final" && toPhase === "handoff" && sessionId) {
					try {
						await assertDeepInterviewExecutionLineage(cwd, sessionId, "ralplan", existingPayload);
						sanctionedRalplanHandoff = true;
					} catch {}
				}
				if (!isValidTransition(mode, fromPhase, toPhase) && !sanctionedRalplanHandoff && !forced) {
					throw new StateCommandError(
						2,
						`invalid ${mode} phase transition from ${fromPhase} to ${toPhase}; use --force to bypass`,
					);
				}
				if (sanctionedRalplanHandoff) {
					const evidence = await verifiedRalplanFinalEvidence(cwd, sessionId, existingPayload);
					if (!evidence)
						throw new StateCommandError(2, "Ralplan handoff phase requires verified final plan evidence");
					if (
						merged.run_id !== evidence.runId ||
						createHash("sha256")
							.update(JSON.stringify(merged.auto_handoff ?? null))
							.digest("hex") !==
							createHash("sha256")
								.update(JSON.stringify(existingPayload.auto_handoff ?? null))
								.digest("hex")
					)
						throw new StateCommandError(2, "Ralplan handoff phase cannot change final admission identity");
					merged.final_admission_phase_transition = {
						run_id: evidence.runId,
						final_path: evidence.finalPath,
						final_sha256: evidence.finalSha256,
						auto_handoff_sha256: createHash("sha256")
							.update(JSON.stringify(existingPayload.auto_handoff ?? null))
							.digest("hex"),
					};
				}
			}

			const validation = validateWorkflowStateEnvelope(mode, merged);
			if (!validation.valid) throw new StateCommandError(2, validation.error ?? `invalid ${mode} state envelope`);
			if (mode === "ralplan" && (ralplanClearFrom === undefined || freshRalplan)) {
				await reserveRalplanModeRun(cwd, sessionId, existingPayload, merged);
			}
			if (mode === "ultragoal") await bindUltragoalModePlanning(cwd, sessionId, merged);

			const {
				warning: outOfBandWarning,
				stamped,
				revision: stampedRevision,
			} = await writeJsonAtomic(cwd, filePath, merged, "write", {
				sessionId,
				skill: mode,
				mutationId,
				force: forced,
				fromPhase,
				toPhase,
				lockHeld: true,
			});
			const stampedReceipt = isPlainObject(stamped.receipt) ? stamped.receipt : {};

			const phase = typeof merged.current_phase === "string" ? merged.current_phase : undefined;
			const active = merged.active !== false;
			// Reflect the lock-owned mode-state revision onto the in-memory payload so the active-state/HUD
			// sync derives a `sourceRevision` from the revision this write actually owns (computed inside the
			// writer lock), not the stale pre-write value or a post-lock re-read a concurrent writer could
			// have advanced; otherwise the active-state writer stale-skips the update and the mirror keeps the
			// prior phase (e.g. staying "interviewing" after a "handoff" write).
			merged.state_revision = stampedRevision;
			await syncWorkflowSkillState({
				cwd,
				mode,
				sessionId,
				threadId,
				turnId,
				active,
				phase,
				payload: merged,
				receipt,
			});
			await touchStateActivityMarker(cwd, sessionId, filePath);

			return {
				status: 0,
				stdout: renderCliWriteReceipt({
					ok: true,
					skill: mode,
					state_path: receipt.state_path,
					current_phase: phase,
					active,
					mutation_id: typeof stampedReceipt.mutation_id === "string" ? stampedReceipt.mutation_id : mutationId,
					status: typeof stampedReceipt.status === "string" ? stampedReceipt.status : undefined,
					content_sha256: stampedReceipt.content_sha256,
				}),
				...(outOfBandWarning ? { stderr: `${outOfBandWarning}\n` } : {}),
			};
		},
		{ cwd },
		mode === "ultragoal" ? sessionId : undefined,
	);
}

/** Original mode digest recorded by a verified Ralplan clear, even if projection retirement was interrupted. */
export function ralplanClearSourceDigest(state: Record<string, unknown>): string | undefined {
	const digest = state.ralplan_clear_from_sha256;
	return state.active === false &&
		state.current_phase === "complete" &&
		state.skill === "ralplan" &&
		(isSha256(digest) || digest === ABSENT_MODE_STATE_DIGEST) &&
		workflowEnvelopeChecksumStatus(state) === "match"
		? digest
		: undefined;
}

/** A pre-marker CLI clear kept the run payload but stamped an inactive, complete envelope. */
async function hasLegacyRalplanClearReceipt(
	state: Record<string, unknown>,
	statePath: string,
	activePath: string,
	sessionId: string,
): Promise<boolean> {
	if (
		state.active !== false ||
		state.current_phase !== "complete" ||
		state.skill !== "ralplan" ||
		(state.session_id !== undefined && state.session_id !== sessionId) ||
		state.ralplan_clear_from_sha256 !== undefined
	) {
		return false;
	}
	const receipt = persistedWorkflowReceipt(state.receipt, "ralplan");
	const checksum = receipt?.content_sha256;
	return (
		receipt?.owner === "gjc-state-cli" &&
		receipt.command === "gjc state ralplan clear" &&
		receipt.mutated_at === state.updated_at &&
		Number.isFinite(Date.parse(receipt.mutated_at)) &&
		receipt.mutation_id === `ralplan:clear:${receipt.mutated_at}` &&
		checksum?.algorithm === "sha256" &&
		typeof checksum.computed_at === "string" &&
		Number.isFinite(Date.parse(checksum.computed_at)) &&
		workflowEnvelopeChecksumStatus(state) === "match" &&
		(await isSamePathIdentity(receipt.storage_path, statePath)) &&
		(await isSamePathIdentity(receipt.state_path, activePath)) &&
		(await isSamePathIdentity(checksum.covered_path, statePath))
	);
}

async function seedRalplanAfterRetirement(
	cwd: string,
	retired: Record<string, unknown>,
	replacement: Record<string, unknown>,
	runId: string,
): Promise<void> {
	if (
		typeof retired.run_id === "string" &&
		typeof replacement.run_id === "string" &&
		replacement.run_id.trim() === retired.run_id.trim()
	) {
		throw new StateCommandError(2, "cannot reuse a retired Ralplan run ID");
	}
	// Allocate a new identity rather than selecting any pre-existing artifact directory.
	replacement.run_id = runId;
	replacement.repository_binding = publicRepositoryBinding(await captureRepositoryBinding(cwd, { displayPath: cwd }));
}

/** Claim the artifact directory before making its run ID visible in mode state. Hold the mode lock. */
export async function reserveRalplanRunDirectory(
	cwd: string,
	sessionId: string,
	runId: string,
	allowExisting: boolean,
): Promise<void> {
	assertSafePathComponent(runId, "ralplan run-id");
	const runDir = path.join(sessionPlansDir(cwd, sessionId), "ralplan", runId);
	if (!(await reserveWorkflowRunDirectory(runDir, allowExisting))) {
		throw new StateCommandError(2, `cannot reselect historical Ralplan run ${runId}; use a fresh run ID`);
	}
}

async function reserveRalplanModeRun(
	cwd: string,
	sessionId: string,
	previous: Record<string, unknown>,
	next: Record<string, unknown>,
): Promise<void> {
	const runId = next.run_id;
	if (typeof runId !== "string" || !runId.trim()) return;
	await reserveRalplanRunDirectory(cwd, sessionId, runId, runId === previous.run_id);
}

function assertRalplanRunIdUnchanged(
	existing: Record<string, unknown>,
	updated: Record<string, unknown>,
	surface: string,
): void {
	const runId = existing.run_id;
	if (typeof runId === "string" && runId.trim() !== "" && updated.run_id !== runId) {
		throw new StateCommandError(2, `Ralplan run identity cannot change through ${surface}`);
	}
}

function buildRalplanRetirementState(
	existing: Record<string, unknown>,
	sessionId: string,
	clearFrom: string,
): Record<string, unknown> {
	// Retain only the authority needed to retire a matching projection and recognize historical artifact retries.
	return {
		skill: "ralplan",
		version: WORKFLOW_STATE_VERSION,
		session_id: sessionId,
		active: false,
		current_phase: "complete",
		run_id: existing.run_id,
		ralplan_generation: existing.ralplan_generation,
		repository_binding: existing.repository_binding ?? existing.repositoryBinding,
		ralplan_clear_from_sha256: clearFrom,
	};
}

function discardUltragoalPlanProjection(state: Record<string, unknown>): void {
	for (const key of [
		"status",
		"goals",
		"counts",
		"active_goal_id",
		"ledger_path",
		"brief_path",
		"goals_path",
		"gjc_objective",
		"nudge_budget",
		"nudge_count",
		"nudge_remaining",
		"nudge_goal_id",
		"nudge_target_kind",
		"latestLedgerEvent",
		"ultragoal_plan_reconcile_from",
	]) {
		delete state[key];
	}
}

async function handleClear(
	args: readonly string[],
	cwd: string,
	ultragoal?: {
		capturedStateSha256: string;
		capturedProjectionSha256: string | null;
		projectionSha256: string | null;
		retire?: {
			planSha256: string;
			publish: (projection: SkillActiveEntry | null) => Promise<boolean | "projection-changed">;
		};
	},
): Promise<StateCommandResult> {
	const expectedActivatedAt = hasFlag(args, "--expect-activated-at")
		? flagValue(args, "--expect-activated-at")?.trim()
		: undefined;
	if (hasFlag(args, "--expect-activated-at") && !expectedActivatedAt)
		throw new StateCommandError(2, "--expect-activated-at requires the activation timestamp of the run to clear");
	const expectedStateSha256 = hasFlag(args, "--expect-state-sha256")
		? flagValue(args, "--expect-state-sha256")?.trim()
		: undefined;
	if (hasFlag(args, "--expect-state-sha256") && !expectedStateSha256)
		throw new StateCommandError(
			2,
			`--expect-state-sha256 requires the SHA-256 of the mode state to clear, or ${ABSENT_MODE_STATE_DIGEST}`,
		);
	// Different runs can publish the same activation timestamp.
	if (expectedActivatedAt && !expectedStateSha256)
		throw new StateCommandError(2, "--expect-activated-at requires --expect-state-sha256");

	const retireUltragoal = ultragoal?.retire;
	const selectors = await resolveSelectors(args, cwd, "clear");
	const { gjcSessionId: sessionId, threadId, turnId } = selectors;
	const mode = selectors.mode ?? (await inferModeFromActiveState(cwd, sessionId));
	if (!mode)
		throw new StateCommandError(
			2,
			"gjc state clear requires --mode <skill>, positional <skill>, input.skill, or an active workflow in the current session active state",
		);

	const filePath = modeStateFile(cwd, mode, sessionId);
	const forced = hasFlag(args, "--force");
	const absentProjection = ultragoal?.projectionSha256 === null;
	if (
		ultragoal &&
		(mode !== "ultragoal" ||
			!expectedStateSha256 ||
			(absentProjection ? !!expectedActivatedAt || !retireUltragoal : !expectedActivatedAt))
	) {
		throw new StateCommandError(2, "retiring an Ultragoal run requires both clear preconditions");
	}
	return await withWorkflowStateLock(
		filePath,
		async () => {
			const existingRead = await readExistingStateForMutation(filePath);
			if (existingRead.kind === "corrupt" && !forced) {
				throw new StateCommandError(
					2,
					`existing state for ${mode} is corrupt or tampered (${existingRead.error}); use --force to overwrite`,
				);
			}
			let existing = existingRead.kind === "valid" ? existingRead.value : {};
			if (forced && mode === "deep-interview" && !matchesDeepInterviewIdentity(existing, sessionId)) {
				// A case-only difference can address the same session directory on case-insensitive filesystems.
				const storedSessionId = typeof existing.session_id === "string" ? existing.session_id : undefined;
				if (storedSessionId !== undefined && sessionIdsMayAliasByCase(storedSessionId, sessionId))
					throw new StateCommandError(2, `clear ${mode}: deep-interview state identity mismatch`);
				// Clear writes an inactive envelope. Never carry foreign interview data into it.
				assertSupportedWorkflowVersion(existing, mode, `clear ${mode}`);
				existing = { session_id: sessionId };
			} else {
				assertScopedWorkflowEnvelope(existing, mode, sessionId, `clear ${mode}`);
			}
			// An explicit, unguarded recovery can replace an unreadable mode. Never
			// invent a source digest or relax a supplied precondition for --force.
			const forceRecovery = mode === "ralplan" && forced && !expectedActivatedAt && !expectedStateSha256;
			const actual =
				expectedStateSha256 || (mode === "ralplan" && !(forceRecovery && existingRead.kind === "corrupt"))
					? await modeStateDigest(filePath)
					: undefined;
			// A crashed clear may have committed the mode write without retiring its projection.
			// Resume only the exact digest that clear recorded, never an arbitrary inactive state.
			const ralplanClearFrom = mode === "ralplan" ? ralplanClearSourceDigest(existing) : undefined;
			if (
				expectedStateSha256 &&
				actual !== expectedStateSha256 &&
				(!expectedActivatedAt || ralplanClearFrom !== expectedStateSha256)
			) {
				throw new StateCommandError(
					STATE_CLEAR_PRECONDITION_FAILED_STATUS,
					`the ${mode} mode state changed since it was read (sha256 ${actual}, expected ${expectedStateSha256}); left unchanged`,
				);
			}
			let live: SkillActiveEntry | undefined;
			if (absentProjection) {
				const read = await readVisibleSkillActiveStateWithStatus(cwd, sessionId);
				if (
					(await readExistingStateForMutation(activeEntryPath(cwd, sessionId, mode))).kind !== "absent" ||
					existingRead.kind !== "valid" ||
					existing.active !== true ||
					workflowEnvelopeChecksumStatus(existing) !== "match" ||
					read.status === "failed" ||
					read.status === "recovered" ||
					(read.status === "unresolved" && (!read.unresolvedSkills || read.unresolvedSkills.includes(mode))) ||
					listActiveSkills(read.state).some(entry => entry.skill === mode)
				) {
					throw new StateCommandError(
						STATE_CLEAR_PRECONDITION_FAILED_STATUS,
						"Cannot confirm an unprojected Ultragoal mode; left unchanged",
					);
				}
			}
			if (expectedActivatedAt) {
				const read = await readVisibleSkillActiveStateWithStatus(cwd, sessionId);
				if (read.status === "failed") {
					throw new StateCommandError(
						STATE_CLEAR_PRECONDITION_FAILED_STATUS,
						`the workflow state is unreadable, so the live ${mode} run cannot be confirmed; left unchanged`,
					);
				}
				live = listActiveSkills(read.state).find(entry => entry.skill === mode);
				if (live?.activated_at !== expectedActivatedAt) {
					throw new StateCommandError(
						STATE_CLEAR_PRECONDITION_FAILED_STATUS,
						live
							? `the live ${mode} run was activated at ${live.activated_at || "an unknown time"}, not ${expectedActivatedAt}; left unchanged`
							: `no live ${mode} run; nothing was cleared`,
					);
				}
				// The display reader can merge noncanonical rows. Check the actual deletion target too.
				const canonical = await readExistingStateForMutation(activeEntryPath(cwd, sessionId, mode));
				if (
					canonical.kind !== "valid" ||
					canonical.value.skill !== mode ||
					canonical.value.session_id !== sessionId ||
					canonical.value.active !== true ||
					canonical.value.activated_at !== expectedActivatedAt ||
					canonical.value.ralplan_generation !== live.ralplan_generation ||
					(isPlainObject(canonical.value.receipt) ? canonical.value.receipt.mutation_id : undefined) !==
						live.receipt?.mutation_id
				) {
					throw new StateCommandError(
						STATE_CLEAR_PRECONDITION_FAILED_STATUS,
						`the canonical ${mode} projection changed; left unchanged`,
					);
				}
				if (ultragoal && ultragoal.projectionSha256 !== ultragoalProjectionDigest(live)) {
					throw new StateCommandError(
						STATE_CLEAR_PRECONDITION_FAILED_STATUS,
						"the live ultragoal projection changed since it was read; left unchanged",
					);
				}
				if (mode === "ralplan") {
					const checksummedMode = workflowEnvelopeChecksumStatus(existing) === "match";
					const legacyGeneration =
						existing.ralplan_generation === undefined && live.ralplan_generation === undefined;
					const generationMatches =
						typeof existing.ralplan_generation === "string" &&
						typeof live.ralplan_generation === "string" &&
						existing.ralplan_generation === live.ralplan_generation;
					const legacyModeStateProvesRun =
						checksummedMode &&
						existing.skill === "ralplan" &&
						existing.session_id === sessionId &&
						(ralplanClearFrom !== undefined || existing.active === true);
					if (
						(ralplanClearFrom === undefined && !checksummedMode) ||
						(legacyGeneration ? !legacyModeStateProvesRun : !generationMatches)
					) {
						throw new StateCommandError(
							STATE_CLEAR_PRECONDITION_FAILED_STATUS,
							"the live ralplan projection does not match the mode state generation; left unchanged",
						);
					}
				}
			}
			const staleReason = await describeStaleClearState(cwd, sessionId, mode, existing);
			// A bound clear already identifies the run, so a terminal phase alone does not
			// refuse it (for example, Ultragoal can remain live after a failed goal).
			const bound = (expectedActivatedAt !== undefined || absentProjection) && expectedStateSha256 !== undefined;
			if (staleReason && !forced && !bound) {
				throw new StateCommandError(
					2,
					`existing state for ${mode} is stale (${staleReason}); use --force to clear`,
				);
			}
			// Retire authoritative workflow state only after both clear preconditions pass.
			const planRetired = await retireUltragoal?.publish(live ?? null);
			if (planRetired === "projection-changed") {
				throw new StateCommandError(
					STATE_CLEAR_PRECONDITION_FAILED_STATUS,
					"the live ultragoal projection does not match the retired plan; left unchanged",
				);
			}
			const clearedAt = nowIso();
			const clearSource = ralplanClearFrom ?? actual;
			const clearedBase =
				mode === "ralplan" && clearSource !== undefined
					? buildRalplanRetirementState(existing, sessionId, clearSource)
					: existing;
			const cleared: Record<string, unknown> = {
				skill: mode,
				...clearedBase,
				active: false,
				current_phase: "complete",
				updated_at: clearedAt,
				version: WORKFLOW_STATE_VERSION,
			};
			if (mode === "ralplan") {
				delete cleared.execution_boundary;
				delete cleared[RALPLAN_HANDOFF_BOUNDARY_FIELD];
			}
			cleared.skill = mode;
			if (planRetired) discardUltragoalPlanProjection(cleared);
			if (mode === "ultragoal") {
				if (!ultragoal && bound && live) {
					// A bound manual clear may finish before an audit restart reaches
					// the same run. Record exactly which mode and entry it cleared.
					cleared.ultragoal_clear_from = {
						state_sha256: actual,
						projection_sha256: ultragoalProjectionDigest(live),
					};
				} else {
					delete cleared.ultragoal_clear_from;
				}
			}
			if (ultragoal) {
				// If publication stops before removing the entry, recovery still needs
				// both the captured source and the actual projection this clear matched.
				cleared.session_id = sessionId;
				cleared.ultragoal_retirement_from = {
					...(retireUltragoal ? { plan_sha256: retireUltragoal.planSha256 } : {}),
					state_sha256: ultragoal.capturedStateSha256,
					captured_projection_sha256: ultragoal.capturedProjectionSha256,
					projection_sha256: ultragoal.projectionSha256,
				};
			} else if (mode === "ultragoal") {
				delete cleared.ultragoal_retirement_from;
			}
			const mutationId = `${mode}:clear:${clearedAt}`;
			const receipt = buildWorkflowStateReceipt({
				cwd,
				skill: mode,
				owner: "gjc-state-cli",
				command: ultragoal ? "gjc state ultragoal clear (retire)" : `gjc state ${mode} clear`,
				sessionId,
				nowIso: clearedAt,
				mutationId,
			});
			cleared.receipt = receipt;
			let reservationWarning: string | undefined;
			if (mode === "ralplan") {
				try {
					await reserveRalplanModeRun(cwd, sessionId, existing, cleared);
				} catch (error) {
					if (!forceRecovery) throw error;
					reservationWarning =
						"Forced Ralplan recovery could not reserve the old run directory. Do not reuse its run ID.";
				}
			}
			const {
				warning: outOfBandWarning,
				stamped,
				revision: stampedRevision,
			} = await writeJsonAtomic(cwd, filePath, cleared, "clear", {
				sessionId,
				skill: mode,
				mutationId,
				force: forced,
				fromPhase: typeof existing.current_phase === "string" ? existing.current_phase : undefined,
				toPhase: "complete",
				lockHeld: true,
			});
			const stampedReceipt = isPlainObject(stamped.receipt) ? stamped.receipt : {};
			// Carry the lock-owned revision onto the payload this clear wrote. Clear owns
			// retirement, so removal does not compare this mode counter with the entry's
			// independently advanced projection counter; confirm the entry really retired.
			cleared.state_revision = stampedRevision;

			// An Ultragoal retirement that proved the projection absent must not remove a later entry.
			if (!absentProjection) {
				try {
					await syncWorkflowSkillState({
						cwd,
						mode,
						sessionId,
						threadId,
						turnId,
						active: false,
						phase: "complete",
						payload: cleared,
						// The mode state was just retired under its lock; the entry goes with it
						// whatever its independently advanced projection revision.
						resetSourceRevision: true,
						requireRetirement: true,
						strict: true,
					});
					const remainingEntries = await readActiveEntriesStrict(cwd, sessionId);
					if (remainingEntries.some(entry => entry.skill === mode && entry.active !== false)) {
						throw new Error(`active workflow entry for ${mode} remains after clear`);
					}
				} catch (error) {
					if (error instanceof StateCommandError) throw error;
					const message = sanitizeDisplayLine(error instanceof Error ? error.message : String(error));
					throw new StateCommandError(
						1,
						`cleared ${mode} state but failed to retire the active workflow entry: ${message}`,
					);
				}
			}
			await touchStateActivityMarker(cwd, sessionId, filePath);
			const warning = [outOfBandWarning, reservationWarning].filter(Boolean).join("\n");
			return {
				status: 0,
				stdout: renderCliWriteReceipt({
					ok: true,
					skill: mode,
					state_path: receipt.state_path,
					active: false,
					current_phase: typeof cleared.current_phase === "string" ? cleared.current_phase : undefined,
					mutation_id: typeof stampedReceipt.mutation_id === "string" ? stampedReceipt.mutation_id : mutationId,
					status: typeof stampedReceipt.status === "string" ? stampedReceipt.status : undefined,
					content_sha256: stampedReceipt.content_sha256,
				}),
				...(warning ? { stderr: `${warning}\n` } : {}),
			};
		},
		{ cwd },
	);
}

const DEEP_INTERVIEW_INTENT_ID_RE = /(?:artifact|surface|integration|constraint):[a-z0-9][a-z0-9._/-]{0,127}/g;

function requireReadyCanonicalCrystal(value: unknown): Record<string, unknown> {
	if (!isPlainObject(value) || value.lifecycle !== "ready")
		throw new StateCommandError(2, "approve-execution requires a ready canonical Crystal");
	if (value.schema_version !== 1 || !Number.isSafeInteger(value.spec_version) || (value.spec_version as number) < 1)
		throw new StateCommandError(2, "approve-execution requires a versioned canonical Crystal");
	if (!isPlainObject(value.source) || !Array.isArray(value.source.messages))
		throw new StateCommandError(2, "approve-execution requires canonical Crystal source evidence");
	const source = value.source;
	if (
		!Number.isSafeInteger(source.revision) ||
		!Number.isSafeInteger(source.start) ||
		!Number.isSafeInteger(source.end) ||
		typeof source.digest !== "string" ||
		!/^[a-f0-9]{64}$/.test(source.digest)
	)
		throw new StateCommandError(2, "approve-execution requires canonical Crystal source evidence");
	try {
		if (
			crystalSnapshotDigest({
				revision: source.revision as number,
				start: source.start as number,
				end: source.end as number,
				messages: source.messages as Array<{
					index: number;
					role: "user" | "assistant" | "system" | "tool" | "toolResult" | "developer";
					content: string;
				}>,
			}) !== source.digest
		)
			throw new StateCommandError(2, "approve-execution requires authentic Crystal source evidence");
	} catch (error) {
		if (error instanceof StateCommandError) throw error;
		throw new StateCommandError(2, "approve-execution requires authentic Crystal source evidence");
	}
	if (!Array.isArray(value.items) || value.items.length === 0 || !isPlainObject(value.delta))
		throw new StateCommandError(2, "approve-execution requires complete canonical Crystal evidence");
	const safeId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id);
	if (
		value.items.some(item => !isPlainObject(item) || !safeId(item.id)) ||
		["removed_ids", "pending_removals"].some(
			field => value[field] !== undefined && (!Array.isArray(value[field]) || value[field].some(id => !safeId(id))),
		) ||
		(value.removed_item_anchors !== undefined &&
			(!Array.isArray(value.removed_item_anchors) ||
				value.removed_item_anchors.some(anchor => !isPlainObject(anchor) || !safeId(anchor.item))))
	)
		throw new StateCommandError(2, "approve-execution requires safe canonical Crystal identifiers");
	if (value.execution_approval !== "not-approved")
		throw new StateCommandError(2, "canonical Crystal must remain execution_approval: not-approved");
	return value;
}

/**
 * A user-origin execution choice is deliberately kept outside the workflow
 * envelope.  The envelope is agent/runtime state and therefore cannot itself
 * be evidence that a human selected the execution path.  This record is the
 * short-lived bridge from the structured ask surface to the explicit
 * `approve-execution` command.
 */
export const DEEP_INTERVIEW_EXECUTION_APPROVAL_RECORD_FILE = "deep-interview-execution-approval.json";
export const DEEP_INTERVIEW_EXECUTION_APPROVAL_MAX_AGE_MS = 15 * 60 * 1000;
const EXECUTION_APPROVAL_TRANSCRIPT_MAX_BYTES = 128 * 1024 * 1024;
const DEEP_INTERVIEW_EXECUTION_APPROVAL_RECORD_MAX_BYTES = 16 * 1024;
const DEEP_INTERVIEW_EXECUTION_APPROVAL_ID_MAX_LENGTH = 256;

// The boundary binds approval to transcript content (prefix length/sha256, leaf, Ask call), not to
// the file's inode: SessionManager persists full rewrites by atomic rename, which replaces the inode.
export interface ExecutionApprovalTranscriptBoundary {
	byte_length: number;
	leaf_id: string | null;
	approval_tool_call_id: string;
}

function isExecutionApprovalTranscriptBoundary(value: unknown): value is ExecutionApprovalTranscriptBoundary {
	return (
		isPlainObject(value) &&
		Number.isSafeInteger(value.byte_length) &&
		(value.byte_length as number) > 0 &&
		(value.leaf_id === null || isExecutionApprovalId(value.leaf_id)) &&
		isExecutionApprovalId(value.approval_tool_call_id)
	);
}

function approvalTranscriptRecords(text: string): Record<string, unknown>[] {
	try {
		const records: unknown[] = Bun.JSONL.parse(text);
		if (records.some(record => !isPlainObject(record))) throw new Error("invalid record");
		return records as Record<string, unknown>[];
	} catch {
		throw new StateCommandError(2, "execution approval transcript is malformed");
	}
}

/** `cwd` must already be canonical; the recorded session cwd may spell an alias of it (#7562). */
async function approvalTranscriptPrefix(
	cwd: string,
	sessionId: string,
	text: string,
): Promise<{
	leaf: string | null;
	ids: Set<string>;
	askToolCallCounts: Map<string, number>;
	leafAskToolCallIds: Set<string>;
}> {
	const [header, ...records] = approvalTranscriptRecords(text);
	if (
		header?.type !== "session" ||
		header.id !== sessionId ||
		typeof header.cwd !== "string" ||
		(await physicalPathIdentity(header.cwd)) !== cwd
	)
		throw new StateCommandError(2, "execution approval transcript identity mismatch");
	const ids = new Set<string>();
	const askToolCallCounts = new Map<string, number>();
	let leafAskToolCallIds = new Set<string>();
	let leaf: string | null = null;
	for (const record of records) {
		if (record.type === "header_patch") {
			const patch = record.patch;
			if (!isPlainObject(patch) || ["id", "cwd", "version"].some(key => key in patch))
				throw new StateCommandError(2, "execution approval transcript identity patch is invalid");
			continue;
		}
		if (record.type === "entry_patch") {
			const patch = record.patch;
			if (
				!isPlainObject(patch) ||
				typeof record.entryId !== "string" ||
				!ids.has(record.entryId) ||
				["id", "parentId", "type"].some(key => key in patch)
			)
				throw new StateCommandError(2, "execution approval transcript branch patch is invalid");
			continue;
		}
		if (
			!isExecutionApprovalId(record.id) ||
			ids.has(record.id) ||
			(record.parentId !== null && (typeof record.parentId !== "string" || !ids.has(record.parentId)))
		)
			throw new StateCommandError(2, "execution approval transcript branch is invalid");
		const recordAskToolCallIds = new Set<string>();
		if (
			record.type === "message" &&
			isPlainObject(record.message) &&
			record.message.role === "toolResult" &&
			record.message.toolName === "ask" &&
			typeof record.message.toolCallId === "string"
		) {
			askToolCallCounts.set(record.message.toolCallId, (askToolCallCounts.get(record.message.toolCallId) ?? 0) + 1);
		}
		if (record.type === "message" && isPlainObject(record.message) && record.message.role === "assistant") {
			const content = record.message.content;
			if (Array.isArray(content)) {
				for (const block of content) {
					if (
						isPlainObject(block) &&
						block.type === "toolCall" &&
						block.name === "ask" &&
						typeof block.id === "string"
					) {
						recordAskToolCallIds.add(block.id);
						askToolCallCounts.set(block.id, (askToolCallCounts.get(block.id) ?? 0) + 1);
					}
				}
			}
		}
		leafAskToolCallIds = recordAskToolCallIds;
		ids.add(record.id);
		leaf = record.id;
	}
	return { leaf, ids, askToolCallCounts, leafAskToolCallIds };
}

export async function captureExecutionApprovalTranscriptBoundary(
	cwd: string,
	sessionId: string,
	transcriptPath: string,
	transcriptSha256: string,
	approvalToolCallId: string,
): Promise<ExecutionApprovalTranscriptBoundary> {
	cwd = await physicalPathIdentity(cwd);
	if (!isExecutionApprovalId(approvalToolCallId))
		throw new StateCommandError(2, "execution approval transcript tool-call identity is invalid");
	const before = await fs.lstat(transcriptPath, { bigint: true });
	const text = await readBoundedIdentityText(
		transcriptPath,
		EXECUTION_APPROVAL_TRANSCRIPT_MAX_BYTES,
		"execution approval transcript",
	);
	const after = await fs.lstat(transcriptPath, { bigint: true });
	if ((await fs.realpath(transcriptPath)) !== path.resolve(transcriptPath))
		throw new StateCommandError(2, "execution approval transcript path is not canonical");
	if (
		!sameBoundedFileIdentity(before, after) ||
		text === undefined ||
		!text.endsWith("\n") ||
		createHash("sha256").update(text).digest("hex") !== transcriptSha256
	)
		throw new StateCommandError(2, "execution approval transcript changed before recording consent");
	const prefix = await approvalTranscriptPrefix(cwd, sessionId, text);
	if (prefix.askToolCallCounts.get(approvalToolCallId) !== 1 || !prefix.leafAskToolCallIds.has(approvalToolCallId))
		throw new StateCommandError(2, "execution approval transcript boundary lacks the current Ask call");
	return {
		byte_length: Buffer.byteLength(text),
		leaf_id: prefix.leaf,
		approval_tool_call_id: approvalToolCallId,
	};
}

export async function assertExecutionApprovalTranscriptBoundary(
	cwd: string,
	sessionId: string,
	transcriptPath: string,
	transcriptSha256: string,
	boundary: unknown,
): Promise<void> {
	cwd = await physicalPathIdentity(cwd);
	if (!isExecutionApprovalTranscriptBoundary(boundary))
		throw new StateCommandError(2, "execution approval transcript boundary is invalid");
	const before = await fs.lstat(transcriptPath, { bigint: true });
	const text = await readBoundedIdentityText(
		transcriptPath,
		EXECUTION_APPROVAL_TRANSCRIPT_MAX_BYTES,
		"execution approval transcript",
	);
	const after = await fs.lstat(transcriptPath, { bigint: true });
	if ((await fs.realpath(transcriptPath)) !== path.resolve(transcriptPath))
		throw new StateCommandError(2, "execution approval transcript path is not canonical");
	if (!sameBoundedFileIdentity(before, after) || text === undefined)
		throw new StateCommandError(2, "execution approval transcript changed while it was read");
	const bytes = Buffer.from(text);
	const prefix = bytes.subarray(0, boundary.byte_length);
	if (prefix.length !== boundary.byte_length || createHash("sha256").update(prefix).digest("hex") !== transcriptSha256)
		throw new StateCommandError(2, "execution approval transcript prefix changed after user approval");
	const branch = await approvalTranscriptPrefix(cwd, sessionId, prefix.toString("utf8"));
	if (branch.leaf !== boundary.leaf_id)
		throw new StateCommandError(2, "execution approval transcript branch identity changed");
	if (
		branch.askToolCallCounts.get(boundary.approval_tool_call_id) !== 1 ||
		!branch.leafAskToolCallIds.has(boundary.approval_tool_call_id)
	)
		throw new StateCommandError(2, "execution approval Ask tool-call identity was reused from the captured prefix");
	const suffix = bytes.subarray(boundary.byte_length).toString("utf8");
	if (suffix && !suffix.endsWith("\n"))
		throw new StateCommandError(2, "execution approval transcript continuation is incomplete");
	let approvalAskResultSeen = false;
	for (const record of approvalTranscriptRecords(suffix)) {
		const message = record.message;
		const isUserBearingAskCall =
			record.type === "message" &&
			isPlainObject(message) &&
			message.role === "assistant" &&
			Array.isArray(message.content) &&
			message.content.some(block => isPlainObject(block) && block.type === "toolCall" && block.name === "ask");
		if (isUserBearingAskCall)
			throw new StateCommandError(2, "execution approval transcript continuation contains a new Ask call");
		const isUserBearingAskResult =
			record.type === "message" &&
			isPlainObject(message) &&
			message.role === "toolResult" &&
			message.toolName === "ask";
		const isRecordedApprovalAskResult =
			isUserBearingAskResult &&
			!approvalAskResultSeen &&
			message.toolCallId === boundary.approval_tool_call_id &&
			branch.leafAskToolCallIds.has(boundary.approval_tool_call_id);
		if (
			isUserBearingAskResult &&
			message.toolCallId === boundary.approval_tool_call_id &&
			!branch.leafAskToolCallIds.has(boundary.approval_tool_call_id)
		)
			throw new StateCommandError(
				2,
				"execution approval Ask tool-call identity was reused from the captured prefix",
			);
		if (
			record.type !== "message" ||
			!isExecutionApprovalId(record.id) ||
			branch.ids.has(record.id) ||
			record.parentId !== branch.leaf ||
			!isPlainObject(record.message) ||
			!["assistant", "toolResult"].includes(String(record.message.role)) ||
			(isUserBearingAskResult && !isRecordedApprovalAskResult)
		)
			throw new StateCommandError(
				2,
				isUserBearingAskResult
					? "execution approval transcript continuation contains a user-bearing Ask result"
					: "execution approval transcript continuation changed user evidence or branch",
			);
		if (isRecordedApprovalAskResult) approvalAskResultSeen = true;
		branch.ids.add(record.id);
		branch.leaf = record.id;
	}
	if (!approvalAskResultSeen)
		throw new StateCommandError(2, "execution approval transcript continuation lacks the recorded Ask result");
}

export type ExecutionApprovalStage = "deep-interview" | "ralplan";

/** Select lineage before validation; malformed Crystal evidence must never fall back. */
export async function executionApprovalLineage(
	cwd: string,
	sessionId: string,
	stage: ExecutionApprovalStage,
): Promise<"crystal" | "ordinary"> {
	cwd = await physicalPathIdentity(cwd);
	const current = await readExistingStateForMutation(modeStateFile(cwd, stage, sessionId));
	if (current.kind !== "valid") throw new StateCommandError(2, "execution approval requires valid workflow state");
	assertScopedWorkflowEnvelope(current.value, stage, sessionId, "execution approval");
	if (await warnAndAuditOutOfBandIfNeeded(cwd, sessionId, modeStateFile(cwd, stage, sessionId), stage))
		throw new StateCommandError(2, "execution approval refuses tampered workflow state");
	let interview = current.value;
	if (stage === "ralplan") {
		const upstream = current.value.handoff_from;
		if (upstream && upstream !== "deep-interview" && upstream !== "ultragoal")
			throw new StateCommandError(2, "execution approval has unsupported upstream lineage");
		// Backward handoff from ultragoal: validate ultragoal state and return ordinary lineage
		if (upstream === "ultragoal") {
			const ultragoalPath = modeStateFile(cwd, "ultragoal", sessionId);
			const ultragoalRead = await readExistingStateForMutation(ultragoalPath);
			if (ultragoalRead.kind !== "valid")
				throw new StateCommandError(2, "execution approval cannot authenticate Ultragoal approval lineage");
			assertScopedWorkflowEnvelope(ultragoalRead.value, "ultragoal", sessionId, "execution approval upstream");
			if (await warnAndAuditOutOfBandIfNeeded(cwd, sessionId, ultragoalPath, "ultragoal"))
				throw new StateCommandError(2, "execution approval refuses tampered upstream state");
			// For Ultragoal return validation, authenticate against the DIRECT ultragoal handoff_at,
			// not a stale ancestor upstream_handoff_at preserved from earlier in the lineage chain
			// (e.g., from DI->RP->UG->RP flow, use UG->RP handoff_at, not DI->RP upstream_handoff_at)
			const expectedHandoffAt = current.value.handoff_at;

			const matchesReturn =
				ultragoalRead.value.active === false &&
				ultragoalRead.value.current_phase === "handoff" &&
				ultragoalRead.value.handoff_to === stage &&
				ultragoalRead.value.handoff_at === expectedHandoffAt;
			if (
				typeof expectedHandoffAt !== "string" ||
				!expectedHandoffAt.trim() ||
				(!matchesReturn && !(await isPendingRalplanReentry(cwd, sessionId, current.value, ultragoalRead.value)))
			)
				throw new StateCommandError(2, "execution approval cannot authenticate Ultragoal approval lineage");
			return "ordinary";
		}
		if (!(await hasCurrentDeepInterviewHandoff(cwd, sessionId, "ralplan", current.value))) return "ordinary";
		const read = await readExistingStateForMutation(modeStateFile(cwd, "deep-interview", sessionId));
		if (read.kind !== "valid") throw new StateCommandError(2, "execution approval upstream state is unavailable");
		assertScopedWorkflowEnvelope(read.value, "deep-interview", sessionId, "execution approval upstream");
		if (
			await warnAndAuditOutOfBandIfNeeded(
				cwd,
				sessionId,
				modeStateFile(cwd, "deep-interview", sessionId),
				"deep-interview",
			)
		)
			throw new StateCommandError(2, "execution approval refuses tampered upstream state");
		if (
			read.value.active !== false ||
			read.value.current_phase !== "handoff" ||
			read.value.handoff_to !== stage ||
			read.value.handoff_at !== (current.value.upstream_handoff_at ?? current.value.handoff_at)
		)
			throw new StateCommandError(2, "execution approval cannot authenticate Deep Interview approval lineage");
		interview = read.value;
	}
	const inner = isPlainObject(interview.state) ? interview.state : {};
	const receipt = isPlainObject(interview.receipt) ? interview.receipt : {};
	return inner.crystal !== undefined || receipt.command === "gjc deep-interview crystallize" ? "crystal" : "ordinary";
}

export type ExecutionApprovalAnswerProvenance = "interactive-ui" | "sdk-human-approval";

function isExecutionApprovalAnswerProvenance(value: unknown): value is ExecutionApprovalAnswerProvenance {
	return value === "interactive-ui" || value === "sdk-human-approval";
}

interface NonCrystalExecutionApprovalRecord {
	schema_version: 1;
	status: "pending" | "consumed" | "revoked";
	session_id: string;
	stage: ExecutionApprovalStage;
	target: "ultragoal";
	state_path: string;
	state_revision: number;
	artifact_path: string;
	artifact_sha256: string;
	run_id: string | null;
	question_id: string;
	gate_id: string;
	answer_hash: string;
	transcript_path: string;
	transcript_sha256: string;
	transcript_boundary: ExecutionApprovalTranscriptBoundary;
	answer_provenance?: ExecutionApprovalAnswerProvenance;
	created_at: string;
	expires_at: string;
}

export interface ExecutionApprovalPresentation {
	state_path: string;
	state_revision: number;
	artifact_path: string;
	artifact_sha256: string;
	run_id: string | null;
}

export function nonCrystalExecutionApprovalRecordPath(
	cwd: string,
	sessionId: string,
	stage: ExecutionApprovalStage,
): string {
	return path.join(sessionStateDir(cwd, sessionId), `${stage}-ordinary-execution-approval.json`);
}

async function nonCrystalApprovalPublication(
	cwd: string,
	sessionId: string,
	stage: ExecutionApprovalStage,
	retryMutationId?: string,
) {
	if ((await executionApprovalLineage(cwd, sessionId, stage)) !== "ordinary")
		throw new StateCommandError(2, "ordinary execution approval cannot authorize Crystal lineage");
	const statePath = modeStateFile(cwd, stage, sessionId);
	const read = await readExistingStateForMutation(statePath);
	if (read.kind !== "valid") throw new StateCommandError(2, "execution approval state is unavailable");
	const state = read.value;
	assertScopedWorkflowEnvelope(state, stage, sessionId, "execution approval publication");
	const recoveringHandoff =
		stage === "ralplan" &&
		retryMutationId !== undefined &&
		state.active === false &&
		state.current_phase === "handoff" &&
		state.handoff_to === "ultragoal" &&
		persistedWorkflowReceipt(state.receipt, stage)?.mutation_id === retryMutationId;
	if (!recoveringHandoff && (state.active !== true || !["final", "handoff"].includes(String(state.current_phase))))
		throw new StateCommandError(2, "execution approval requires an active final publication");
	if (stage === "ralplan") {
		const final = await verifiedRalplanFinalEvidence(cwd, sessionId, state);
		if (!final) throw new StateCommandError(2, "execution approval requires verified Ralplan final evidence");
		return {
			state_path: final.statePath,
			state_revision: final.stateRevision,
			artifact_path: final.finalPath,
			artifact_sha256: final.finalSha256,
			run_id: final.runId,
		};
	}
	await assertDeepInterviewHandoffReady(state, { cwd, sessionId, statePath });
	const receipt = persistedWorkflowReceipt(state.receipt, "deep-interview");
	if (
		state.spec_stage !== "final" ||
		typeof state.spec_path !== "string" ||
		!isSha256(state.spec_sha256) ||
		receipt?.owner !== "gjc-runtime" ||
		receipt.command !== "gjc deep-interview persist-spec-state" ||
		!(await isSamePathIdentity(receipt.content_sha256?.covered_path, statePath))
	)
		throw new StateCommandError(2, "execution approval requires a canonically published final spec");
	if (
		!(await isPathIdentityWithin(state.spec_path, sessionSpecsDir(cwd, sessionId))) ||
		(await hashIdentityFile(state.spec_path, "ordinary final spec")) !== state.spec_sha256
	)
		throw new StateCommandError(2, "execution approval final spec identity mismatch");
	const revision = existingStateRevision(state);
	if (!Number.isSafeInteger(revision) || typeof revision !== "number" || revision < 0)
		throw new StateCommandError(2, "execution approval state revision is invalid");
	return {
		state_path: path.resolve(statePath),
		state_revision: revision,
		artifact_path: path.resolve(state.spec_path),
		artifact_sha256: state.spec_sha256,
		run_id: null,
	};
}

/** Capture the exact publication shown by an execution approval gate. */
export async function captureExecutionApprovalPresentation(
	cwd: string,
	sessionId: string,
	stage: ExecutionApprovalStage,
): Promise<ExecutionApprovalPresentation> {
	cwd = await physicalPathIdentity(cwd);
	if ((await executionApprovalLineage(cwd, sessionId, stage)) === "ordinary")
		return nonCrystalApprovalPublication(cwd, sessionId, stage);
	const statePath = modeStateFile(cwd, "deep-interview", sessionId);
	const read = await readExistingStateForMutation(statePath);
	if (read.kind !== "valid") throw new StateCommandError(2, "execution approval state is unavailable");
	const envelope = read.value;
	assertScopedWorkflowEnvelope(envelope, "deep-interview", sessionId, "execution approval publication");
	if (stage === "ralplan") {
		const ralplanRead = await readExistingStateForMutation(modeStateFile(cwd, "ralplan", sessionId));
		if (ralplanRead.kind !== "valid")
			throw new StateCommandError(2, "Ralplan execution approval requires valid final state");
		const final = await verifiedRalplanFinalEvidence(cwd, sessionId, ralplanRead.value);
		if (!final) throw new StateCommandError(2, "execution approval requires verified Ralplan final evidence");
		return {
			state_path: path.resolve(statePath),
			state_revision: existingStateRevision(envelope)!,
			artifact_path: final.finalPath,
			artifact_sha256: final.finalSha256,
			run_id: final.runId,
		};
	}
	if (typeof envelope.spec_path !== "string" || !isSha256(envelope.spec_sha256))
		throw new StateCommandError(2, "execution approval requires a canonically published final spec");
	const revision = existingStateRevision(envelope);
	if (revision === undefined) throw new StateCommandError(2, "execution approval state revision is invalid");
	return {
		state_path: path.resolve(statePath),
		state_revision: revision,
		artifact_path: path.resolve(envelope.spec_path),
		artifact_sha256: envelope.spec_sha256,
		run_id: null,
	};
}

async function writeNonCrystalApproval(cwd: string, record: NonCrystalExecutionApprovalRecord): Promise<void> {
	const recordPath = nonCrystalExecutionApprovalRecordPath(cwd, record.session_id, record.stage);
	const content = `${JSON.stringify(record)}\n`;
	const digest = createHash("sha256").update(content).digest("hex");
	await writeArtifact(recordPath, content, {
		cwd,
		audit: {
			category: "artifact",
			verb: "write",
			owner: "gjc-runtime",
			skill: record.stage,
			sessionId: record.session_id,
		},
	});
	const auditEntry = {
		ts: nowIso(),
		category: "state",
		verb: "approve-execution",
		owner: "gjc-runtime",
		skill: record.stage,
		mutation_id: `${record.stage}:ordinary-execution-approval:${record.status}:${digest}`,
		forced: false,
		paths: [recordPath],
		ordinary_approval_status: record.status,
		question_id: record.question_id,
		gate_id: record.gate_id,
		artifact_sha256: record.artifact_sha256,
		run_id: record.run_id,
		ordinary_approval_sha256: digest,
	} satisfies AuditEntry & Record<string, unknown>;
	await appendAuditEntry(cwd, record.session_id, auditEntry);
}

async function nonCrystalApprovalAuditRows(
	cwd: string,
	sessionId: string,
	stage: ExecutionApprovalStage,
): Promise<Record<string, unknown>[]> {
	const recordPath = nonCrystalExecutionApprovalRecordPath(cwd, sessionId, stage);
	const audit = await readBoundedIdentityText(auditPath(cwd, sessionId), 16 * 1024 * 1024, "execution approval audit");
	const rows = (audit ?? "")
		.split(/\r?\n/)
		.filter(Boolean)
		.map(line => {
			const row: unknown = JSON.parse(line);
			if (!isPlainObject(row)) throw new StateCommandError(2, "execution approval audit is invalid");
			return row;
		});
	const validRows: Record<string, unknown>[] = [];
	for (const row of rows) {
		if (
			row.owner === "gjc-runtime" &&
			row.verb === "approve-execution" &&
			row.skill === stage &&
			Array.isArray(row.paths) &&
			row.ordinary_approval_sha256
		) {
			// Compare paths by verified physical identity, not exact string match.
			// This handles approvals persisted under symlink-alias workflow roots (#7562).
			for (const recordedPath of row.paths) {
				if (await isSamePathIdentity(recordedPath, recordPath)) {
					validRows.push(row);
					break;
				}
			}
		}
	}
	return validRows;
}

async function readNonCrystalApproval(
	cwd: string,
	sessionId: string,
	stage: ExecutionApprovalStage,
): Promise<NonCrystalExecutionApprovalRecord | undefined> {
	const recordPath = nonCrystalExecutionApprovalRecordPath(cwd, sessionId, stage);
	const content = await readBoundedIdentityText(
		recordPath,
		DEEP_INTERVIEW_EXECUTION_APPROVAL_RECORD_MAX_BYTES,
		"ordinary execution approval",
	);
	if (content === undefined) return undefined;
	const value: unknown = JSON.parse(content);
	if (
		!isPlainObject(value) ||
		value.schema_version !== 1 ||
		value.session_id !== sessionId ||
		value.stage !== stage ||
		value.target !== "ultragoal" ||
		!["pending", "consumed", "revoked"].includes(String(value.status)) ||
		!isExecutionApprovalId(value.question_id) ||
		!isExecutionApprovalId(value.gate_id) ||
		!isSha256(value.answer_hash) ||
		typeof value.transcript_path !== "string" ||
		!path.isAbsolute(value.transcript_path) ||
		!isSha256(value.transcript_sha256) ||
		!isExecutionApprovalTranscriptBoundary(value.transcript_boundary) ||
		(value.answer_provenance !== undefined && !isExecutionApprovalAnswerProvenance(value.answer_provenance)) ||
		typeof value.expires_at !== "string" ||
		!Number.isFinite(Date.parse(value.expires_at))
	)
		throw new StateCommandError(2, "ordinary execution approval record is invalid");
	const digest = createHash("sha256").update(content).digest("hex");
	const latest = (await nonCrystalApprovalAuditRows(cwd, sessionId, stage)).at(-1);
	if (latest?.ordinary_approval_sha256 !== digest)
		throw new StateCommandError(2, "ordinary execution approval lacks sanctioned audit provenance");
	return value as unknown as NonCrystalExecutionApprovalRecord;
}

export async function recordNonCrystalExecutionApproval(options: {
	cwd: string;
	sessionId: string;
	approvalStage: ExecutionApprovalStage;
	questionId: string;
	gateId: string;
	target: "ultragoal";
	selectedOptions: string[];
	transcriptPath: string;
	transcriptSha256: string;
	toolCallId: string;
	answerProvenance: ExecutionApprovalAnswerProvenance;
	presentation: ExecutionApprovalPresentation;
}): Promise<void> {
	const { sessionId, approvalStage: stage } = options;
	const cwd = await physicalPathIdentity(options.cwd);
	if (
		!isExecutionApprovalId(options.questionId) ||
		!isExecutionApprovalId(options.gateId) ||
		!isExecutionApprovalId(options.toolCallId) ||
		!isExecutionApprovalAnswerProvenance(options.answerProvenance) ||
		!options.presentation ||
		options.target !== "ultragoal" ||
		options.selectedOptions.length !== 1
	)
		throw new StateCommandError(2, "ordinary execution approval descriptor is invalid");
	await withWorkflowStateLock(
		modeStateFile(cwd, stage, sessionId),
		async () => {
			const publication = await nonCrystalApprovalPublication(cwd, sessionId, stage);
			if (options.presentation && JSON.stringify(options.presentation) !== JSON.stringify(publication))
				throw new StateCommandError(2, "ordinary execution approval publication changed while awaiting consent");
			await withWorkflowStateLock(
				nonCrystalExecutionApprovalRecordPath(cwd, sessionId, stage),
				async () => {
					await readNonCrystalApproval(cwd, sessionId, stage);
					const history = await nonCrystalApprovalAuditRows(cwd, sessionId, stage);
					if (
						history.some(
							row =>
								row.gate_id === options.gateId ||
								(row.ordinary_approval_status === "consumed" &&
									row.artifact_sha256 === publication.artifact_sha256 &&
									row.run_id === publication.run_id),
						)
					)
						throw new StateCommandError(2, "ordinary execution approval consent replay refused");
					await writeNonCrystalApproval(cwd, {
						schema_version: 1,
						status: "pending",
						session_id: sessionId,
						stage,
						target: "ultragoal",
						...publication,
						question_id: options.questionId,
						gate_id: options.gateId,
						answer_hash: answerHash(options.selectedOptions, undefined),
						transcript_path: options.transcriptPath,
						transcript_sha256: options.transcriptSha256,
						transcript_boundary: await captureExecutionApprovalTranscriptBoundary(
							cwd,
							sessionId,
							options.transcriptPath,
							options.transcriptSha256,
							options.toolCallId,
						),
						answer_provenance: options.answerProvenance,
						created_at: nowIso(),
						expires_at: new Date(Date.now() + DEEP_INTERVIEW_EXECUTION_APPROVAL_MAX_AGE_MS).toISOString(),
					});
				},
				{ cwd },
			);
		},
		{ cwd },
	);
}

async function assertNonCrystalApprovalCurrent(
	cwd: string,
	sessionId: string,
	stage: ExecutionApprovalStage,
	status: "pending" | "consumed",
	retryMutationId?: string,
) {
	const record = await readNonCrystalApproval(cwd, sessionId, stage);
	if (!record || record.status !== status || (status === "pending" && Date.parse(record.expires_at) <= Date.now()))
		throw new StateCommandError(2, "ordinary execution approval is missing, expired or consumed");
	if (!isExecutionApprovalAnswerProvenance(record.answer_provenance))
		throw new StateCommandError(2, "ordinary execution approval answer provenance is invalid");
	const publication = await nonCrystalApprovalPublication(
		cwd,
		sessionId,
		stage,
		status === "consumed" ? retryMutationId : undefined,
	);
	// Alias-era records persisted absolute state and artifact paths under the
	// invocation's symlink spelling. Authenticate both by physical identity.
	if (
		!(await isSamePathIdentity(record.state_path, publication.state_path)) ||
		!(await isSamePathIdentity(record.artifact_path, publication.artifact_path))
	)
		throw new StateCommandError(2, "ordinary execution approval publication is stale");
	// Compare non-path publication fields by exact equality.
	for (const key of ["artifact_sha256", "run_id"] as const)
		if (record[key] !== publication[key])
			throw new StateCommandError(2, "ordinary execution approval publication is stale");
	if (retryMutationId !== undefined || record.state_revision !== publication.state_revision) {
		const current = await readExistingStateForMutation(publication.state_path);
		const sanctionedPhaseTransition =
			stage === "ralplan" &&
			current.kind === "valid" &&
			current.value.current_phase === "handoff" &&
			isPlainObject(current.value.final_admission_phase_transition) &&
			publication.state_revision === record.state_revision + 1;
		if (!sanctionedPhaseTransition)
			throw new StateCommandError(2, "ordinary execution approval publication is stale");
	}
	await assertExecutionApprovalTranscriptBoundary(
		cwd,
		sessionId,
		record.transcript_path,
		record.transcript_sha256,
		record.transcript_boundary,
	);
	return record;
}

/** Caller holds the workflow state lock. Consumption never rewrites final publication evidence. */
async function consumeNonCrystalApprovalUnlocked(
	cwd: string,
	sessionId: string,
	stage: ExecutionApprovalStage,
): Promise<StateCommandResult> {
	return withWorkflowStateLock(
		nonCrystalExecutionApprovalRecordPath(cwd, sessionId, stage),
		async () => {
			const record = await assertNonCrystalApprovalCurrent(cwd, sessionId, stage, "pending");
			await writeNonCrystalApproval(cwd, { ...record, status: "consumed" });
			return { status: 0, stdout: `${JSON.stringify({ skill: stage, execution_approval: "approved" })}\n` };
		},
		{ cwd },
	);
}

export async function revokeNonCrystalExecutionApproval(
	cwd: string,
	sessionId: string,
	stage: ExecutionApprovalStage,
): Promise<void> {
	cwd = await physicalPathIdentity(cwd);
	await withWorkflowStateLock(
		nonCrystalExecutionApprovalRecordPath(cwd, sessionId, stage),
		async () => {
			const record = await readNonCrystalApproval(cwd, sessionId, stage);
			if (record?.status === "pending") await writeNonCrystalApproval(cwd, { ...record, status: "revoked" });
		},
		{ cwd },
	);
}
export interface DeepInterviewExecutionApprovalRecord {
	schema_version: 1;
	status: "pending" | "consumed";
	session_id: string;
	target: "ultragoal";
	state_path: string;
	state_revision: number;
	spec_path: string;
	spec_sha256: string;
	crystal_spec_version: number;
	crystal_source_digest: string;
	crystal_digest: string;
	question_id: string;
	gate_id: string;
	answer_hash: string;
	transcript_path: string;
	transcript_sha256: string;
	transcript_boundary: ExecutionApprovalTranscriptBoundary;
	answer_provenance?: ExecutionApprovalAnswerProvenance;
	approval_stage?: "deep-interview" | "ralplan";
	ralplan_state_path?: string;
	ralplan_state_revision?: number;
	ralplan_run_id?: string;
	ralplan_final_path?: string;
	ralplan_final_sha256?: string;
	created_at: string;
	expires_at: string;
	consumed_at?: string;
	consumed_mutation_id?: string;
}

export function deepInterviewExecutionApprovalRecordPath(cwd: string, sessionId: string): string {
	return path.join(sessionStateDir(cwd, sessionId), DEEP_INTERVIEW_EXECUTION_APPROVAL_RECORD_FILE);
}

function isExecutionApprovalId(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.trim().length > 0 &&
		value.length <= DEEP_INTERVIEW_EXECUTION_APPROVAL_ID_MAX_LENGTH
	);
}

function isSha256(value: unknown): value is string {
	return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function assertExecutionApprovalRecordShape(value: unknown): asserts value is DeepInterviewExecutionApprovalRecord {
	if (!isPlainObject(value)) throw new StateCommandError(2, "deep-interview execution approval record is invalid");
	const allowed = new Set([
		"schema_version",
		"status",
		"session_id",
		"target",
		"state_path",
		"state_revision",
		"spec_path",
		"spec_sha256",
		"crystal_spec_version",
		"crystal_source_digest",
		"crystal_digest",
		"question_id",
		"gate_id",
		"answer_hash",
		"transcript_path",
		"transcript_sha256",
		"transcript_boundary",
		"answer_provenance",
		"approval_stage",
		"ralplan_state_path",
		"ralplan_state_revision",
		"ralplan_run_id",
		"ralplan_final_path",
		"ralplan_final_sha256",
		"created_at",
		"expires_at",
		"consumed_at",
		"consumed_mutation_id",
	]);
	if (Object.keys(value).some(key => !allowed.has(key)))
		throw new StateCommandError(2, "deep-interview execution approval record is invalid");
	if (
		value.schema_version !== 1 ||
		(value.status !== "pending" && value.status !== "consumed") ||
		!isExecutionApprovalId(value.session_id) ||
		value.target !== "ultragoal" ||
		typeof value.state_path !== "string" ||
		!path.isAbsolute(value.state_path) ||
		!Number.isSafeInteger(value.state_revision) ||
		(value.state_revision as number) < 0 ||
		typeof value.spec_path !== "string" ||
		!path.isAbsolute(value.spec_path) ||
		!isSha256(value.spec_sha256) ||
		!Number.isSafeInteger(value.crystal_spec_version) ||
		(value.crystal_spec_version as number) < 1 ||
		!isSha256(value.crystal_source_digest) ||
		!isSha256(value.crystal_digest) ||
		!isExecutionApprovalId(value.question_id) ||
		!isExecutionApprovalId(value.gate_id) ||
		!isSha256(value.answer_hash) ||
		typeof value.transcript_path !== "string" ||
		!path.isAbsolute(value.transcript_path) ||
		!isSha256(value.transcript_sha256) ||
		!isExecutionApprovalTranscriptBoundary(value.transcript_boundary) ||
		(value.answer_provenance !== undefined && !isExecutionApprovalAnswerProvenance(value.answer_provenance)) ||
		typeof value.created_at !== "string" ||
		typeof value.expires_at !== "string"
	)
		throw new StateCommandError(2, "deep-interview execution approval record is invalid");
	const createdAt = Date.parse(value.created_at);
	const expiresAt = Date.parse(value.expires_at);
	if (
		!Number.isFinite(createdAt) ||
		!Number.isFinite(expiresAt) ||
		expiresAt <= createdAt ||
		expiresAt - createdAt > DEEP_INTERVIEW_EXECUTION_APPROVAL_MAX_AGE_MS
	)
		throw new StateCommandError(2, "deep-interview execution approval record timestamp is invalid");
	if (value.status === "pending") {
		if (value.consumed_at !== undefined || value.consumed_mutation_id !== undefined)
			throw new StateCommandError(2, "deep-interview execution approval record is invalid");
	} else if (
		typeof value.consumed_at !== "string" ||
		!Number.isFinite(Date.parse(value.consumed_at)) ||
		!isExecutionApprovalId(value.consumed_mutation_id)
	) {
		throw new StateCommandError(2, "deep-interview execution approval record is invalid");
	}
	if (
		value.approval_stage !== undefined &&
		value.approval_stage !== "deep-interview" &&
		value.approval_stage !== "ralplan"
	)
		throw new StateCommandError(2, "deep-interview execution approval record is invalid");
	if (
		value.approval_stage === "ralplan" &&
		(typeof value.ralplan_state_path !== "string" ||
			!path.isAbsolute(value.ralplan_state_path) ||
			!Number.isSafeInteger(value.ralplan_state_revision) ||
			(value.ralplan_state_revision as number) < 0 ||
			!isExecutionApprovalId(value.ralplan_run_id) ||
			typeof value.ralplan_final_path !== "string" ||
			!path.isAbsolute(value.ralplan_final_path) ||
			!isSha256(value.ralplan_final_sha256))
	)
		throw new StateCommandError(2, "deep-interview execution approval record is invalid");
	if (
		value.approval_stage !== "ralplan" &&
		[
			value.ralplan_state_path,
			value.ralplan_state_revision,
			value.ralplan_run_id,
			value.ralplan_final_path,
			value.ralplan_final_sha256,
		].some(field => field !== undefined)
	)
		throw new StateCommandError(2, "deep-interview execution approval record is invalid");
}

async function readDeepInterviewExecutionApprovalRecord(
	filePath: string,
): Promise<DeepInterviewExecutionApprovalRecord | undefined> {
	const raw = await readBoundedIdentityText(
		filePath,
		DEEP_INTERVIEW_EXECUTION_APPROVAL_RECORD_MAX_BYTES,
		"deep-interview execution approval record",
	);
	if (raw === undefined) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new StateCommandError(2, "deep-interview execution approval record is invalid");
	}
	assertExecutionApprovalRecordShape(parsed);
	return parsed;
}

async function assertExecutionApprovalSpecIdentity(record: DeepInterviewExecutionApprovalRecord): Promise<void> {
	const content = await readBoundedIdentityText(
		record.spec_path,
		MAX_DEEP_INTERVIEW_STRUCTURED_RESPONSE_LENGTH,
		"deep-interview execution approval spec",
	);
	if (content === undefined || createHash("sha256").update(content).digest("hex") !== record.spec_sha256)
		throw new StateCommandError(2, "deep-interview execution approval spec identity mismatch");
}

async function writeDeepInterviewExecutionApprovalRecord(
	cwd: string,
	sessionId: string,
	record: DeepInterviewExecutionApprovalRecord,
): Promise<void> {
	const recordPath = deepInterviewExecutionApprovalRecordPath(cwd, sessionId);
	await writeArtifact(recordPath, `${JSON.stringify(record)}\n`, {
		cwd,
		audit: {
			category: "artifact",
			verb: "write",
			owner: "gjc-runtime",
			skill: "deep-interview",
			sessionId,
		},
	});
}

function crystalCanonicalDigest(crystal: Record<string, unknown>): string {
	return createHash("sha256")
		.update(crystalMarkdown(crystal as unknown as DeepInterviewCrystal))
		.digest("hex");
}

async function assertExecutionApprovalRecordMatchesCurrentState(
	record: DeepInterviewExecutionApprovalRecord,
	options: {
		sessionId: string;
		statePath: string;
		envelope: Record<string, unknown>;
		crystal: Record<string, unknown>;
		recordRevision?: number;
		allowConsumed?: boolean;
	},
): Promise<void> {
	const now = Date.now();
	const createdAt = Date.parse(record.created_at);
	const expiresAt = Date.parse(record.expires_at);
	if (
		(record.status === "consumed" && !options.allowConsumed) ||
		!Number.isFinite(createdAt) ||
		!Number.isFinite(expiresAt) ||
		(!options.allowConsumed && (createdAt > now + 30_000 || expiresAt <= now))
	)
		throw new StateCommandError(2, "deep-interview execution approval record is stale or consumed");
	if (record.status === "consumed") {
		const consumedAt = Date.parse(record.consumed_at ?? "");
		if (!Number.isFinite(consumedAt) || consumedAt < createdAt || consumedAt > now + 30_000)
			throw new StateCommandError(2, "deep-interview execution approval record provenance is invalid");
	}
	const expectedSpecSha = typeof options.envelope.spec_sha256 === "string" ? options.envelope.spec_sha256 : "";
	const revision = options.recordRevision ?? existingStateRevision(options.envelope);
	if (
		record.session_id !== options.sessionId ||
		!(await isSamePathIdentity(record.state_path, options.statePath)) ||
		record.state_revision !== revision ||
		!(await isSamePathIdentity(record.spec_path, options.envelope.spec_path)) ||
		record.spec_sha256 !== expectedSpecSha ||
		record.crystal_spec_version !== options.crystal.spec_version ||
		record.crystal_source_digest !== (options.crystal.source as Record<string, unknown>).digest ||
		record.crystal_digest !== crystalCanonicalDigest(options.crystal)
	)
		throw new StateCommandError(2, "deep-interview execution approval record does not match current Crystal");
}

export async function recordDeepInterviewExecutionApproval(options: {
	cwd: string;
	sessionId: string;
	questionId: string;
	gateId?: string;
	target: string;
	selectedOptions: readonly string[];
	customInput?: string;
	transcriptPath: string;
	transcriptSha256: string;
	toolCallId: string;
	answerProvenance: ExecutionApprovalAnswerProvenance;
	approvalStage?: "deep-interview" | "ralplan";
	presentation: ExecutionApprovalPresentation;
}): Promise<{ path: string; record: DeepInterviewExecutionApprovalRecord }> {
	options = { ...options, cwd: await physicalPathIdentity(options.cwd) };
	if (options.target !== "ultragoal")
		throw new StateCommandError(2, "deep-interview execution approval target must be ultragoal");
	if (
		!isExecutionApprovalId(options.sessionId) ||
		!isExecutionApprovalId(options.questionId) ||
		!isExecutionApprovalId(options.toolCallId) ||
		!isExecutionApprovalAnswerProvenance(options.answerProvenance) ||
		!options.presentation
	)
		throw new StateCommandError(2, "deep-interview execution approval descriptor is invalid");
	if (
		!Array.isArray(options.selectedOptions) ||
		options.selectedOptions.length !== 1 ||
		options.customInput !== undefined
	)
		throw new StateCommandError(2, "deep-interview execution approval answer is invalid");
	const statePath = modeStateFile(options.cwd, "deep-interview", options.sessionId);
	const recordPath = deepInterviewExecutionApprovalRecordPath(options.cwd, options.sessionId);
	return withWorkflowStateLock(
		statePath,
		async () => {
			const current = await readExistingStateForMutation(statePath);
			if (current.kind !== "valid")
				throw new StateCommandError(2, "deep-interview execution approval requires valid current state");
			assertScopedWorkflowEnvelope(current.value, "deep-interview", options.sessionId, "execution approval");
			const envelope = normalizeDeepInterviewEnvelope(current.value) as Record<string, unknown>;
			const ralplanApproval =
				options.approvalStage === "ralplan" &&
				envelope.active === false &&
				envelope.handoff_to === "ralplan" &&
				typeof envelope.handoff_at === "string" &&
				(await hasAuditedDeepInterviewHandoff(options.cwd, options.sessionId, "ralplan", {
					handoffAt: envelope.handoff_at,
				}));
			let ralplanFinal: VerifiedRalplanFinalEvidence | undefined;
			if (ralplanApproval) {
				const ralplanPath = modeStateFile(options.cwd, "ralplan", options.sessionId);
				const ralplanRead = await readExistingStateForMutation(ralplanPath);
				if (ralplanRead.kind !== "valid")
					throw new StateCommandError(2, "Ralplan execution approval requires valid final state");
				const ralplanState = migrateWorkflowState(ralplanRead.value, "ralplan").state;
				if (ralplanState.active !== true || ralplanState.current_phase !== "final")
					throw new StateCommandError(2, "Ralplan execution approval requires current final plan");
				ralplanFinal = await verifiedRalplanFinalEvidence(options.cwd, options.sessionId, ralplanState);
				if (!ralplanFinal)
					throw new StateCommandError(2, "Ralplan execution approval requires verified final plan evidence");
			}
			if (
				envelope.version !== WORKFLOW_STATE_VERSION ||
				(envelope.active !== true && !ralplanApproval) ||
				envelope.current_phase !== "handoff"
			)
				throw new StateCommandError(2, "deep-interview execution approval requires active handoff state");
			const inner = isPlainObject(envelope.state) ? envelope.state : {};
			const crystal = requireReadyCanonicalCrystal(inner.crystal);
			if (inner.execution_approval === "approved")
				throw new StateCommandError(2, "deep-interview execution approval is already consumed");
			const publicationReceipt = isPlainObject(envelope.receipt) ? envelope.receipt : undefined;
			const publicationChecksum = isPlainObject(publicationReceipt?.content_sha256)
				? publicationReceipt.content_sha256
				: undefined;
			if (
				(ralplanApproval
					? publicationReceipt?.owner !== "gjc-state-cli" ||
						publicationReceipt.command !== "gjc state deep-interview handoff --to ralplan"
					: publicationReceipt?.owner !== "gjc-runtime" ||
						publicationReceipt.command !== "gjc deep-interview crystallize") ||
				publicationChecksum?.algorithm !== "sha256" ||
				!isSha256(publicationChecksum.value) ||
				!(await isSamePathIdentity(publicationChecksum.covered_path, statePath))
			)
				throw new StateCommandError(2, "deep-interview execution approval requires a published Crystal");
			const integrityWarning = await warnAndAuditOutOfBandIfNeeded(
				options.cwd,
				options.sessionId,
				statePath,
				"deep-interview",
			);
			if (integrityWarning)
				throw new StateCommandError(2, `${integrityWarning}; execution approval refuses tampered mode-state`);
			await assertDeepInterviewHandoffReady(envelope, {
				cwd: options.cwd,
				sessionId: options.sessionId,
				statePath,
			});
			const specPath = typeof envelope.spec_path === "string" ? path.resolve(envelope.spec_path) : "";
			const specContent = await readBoundedIdentityText(
				specPath,
				MAX_DEEP_INTERVIEW_STRUCTURED_RESPONSE_LENGTH,
				"canonical Crystal spec",
			);
			if (specContent === undefined || specContent !== crystalMarkdown(crystal as unknown as DeepInterviewCrystal))
				throw new StateCommandError(
					2,
					"deep-interview execution approval requires canonical Crystal spec identity",
				);
			const currentRevision = existingStateRevision(envelope);
			if (typeof currentRevision !== "number" || !Number.isSafeInteger(currentRevision) || currentRevision < 0)
				throw new StateCommandError(2, "deep-interview execution approval requires a valid state revision");
			const currentPresentation: ExecutionApprovalPresentation = ralplanFinal
				? {
						state_path: path.resolve(statePath),
						state_revision: currentRevision,
						artifact_path: ralplanFinal.finalPath,
						artifact_sha256: ralplanFinal.finalSha256,
						run_id: ralplanFinal.runId,
					}
				: {
						state_path: path.resolve(statePath),
						state_revision: currentRevision,
						artifact_path: specPath,
						artifact_sha256: envelope.spec_sha256 as string,
						run_id: null,
					};
			if (options.presentation && JSON.stringify(options.presentation) !== JSON.stringify(currentPresentation))
				throw new StateCommandError(
					2,
					"deep-interview execution approval publication changed while awaiting consent",
				);
			const gateId = options.gateId ?? options.questionId;
			if (!isExecutionApprovalId(gateId))
				throw new StateCommandError(2, "deep-interview execution approval descriptor is invalid");
			const now = nowIso();
			const record: DeepInterviewExecutionApprovalRecord = {
				schema_version: 1,
				status: "pending",
				session_id: options.sessionId,
				target: "ultragoal",
				state_path: path.resolve(statePath),
				state_revision: currentRevision,
				spec_path: specPath,
				spec_sha256: createHash("sha256").update(specContent).digest("hex"),
				crystal_spec_version: crystal.spec_version as number,
				crystal_source_digest: (crystal.source as Record<string, unknown>).digest as string,
				crystal_digest: crystalCanonicalDigest(crystal),
				question_id: options.questionId,
				gate_id: gateId,
				answer_hash: answerHash([...options.selectedOptions], options.customInput),
				transcript_path: path.resolve(options.transcriptPath),
				transcript_sha256: options.transcriptSha256,
				transcript_boundary: await captureExecutionApprovalTranscriptBoundary(
					options.cwd,
					options.sessionId,
					options.transcriptPath,
					options.transcriptSha256,
					options.toolCallId,
				),
				answer_provenance: options.answerProvenance,
				approval_stage: options.approvalStage ?? "deep-interview",
				...(ralplanFinal
					? {
							ralplan_state_path: ralplanFinal.statePath,
							ralplan_state_revision: ralplanFinal.stateRevision,
							ralplan_run_id: ralplanFinal.runId,
							ralplan_final_path: ralplanFinal.finalPath,
							ralplan_final_sha256: ralplanFinal.finalSha256,
						}
					: {}),
				created_at: now,
				expires_at: new Date(Date.parse(now) + DEEP_INTERVIEW_EXECUTION_APPROVAL_MAX_AGE_MS).toISOString(),
			};
			return withWorkflowStateLock(
				recordPath,
				async () => {
					const existing = await readDeepInterviewExecutionApprovalRecord(recordPath);
					const existingTrusted = isExecutionApprovalAnswerProvenance(existing?.answer_provenance);
					if (existing?.status === "consumed") {
						if (record.gate_id === existing.gate_id)
							throw new StateCommandError(2, "deep-interview execution approval record is already consumed");
						const newPublication =
							inner.execution_approval === "not-approved" &&
							inner.execution_approval_receipt === undefined &&
							(ralplanApproval || publicationReceipt?.command === "gjc deep-interview crystallize") &&
							record.crystal_spec_version > existing.crystal_spec_version &&
							record.crystal_source_digest !== existing.crystal_source_digest &&
							record.spec_sha256 !== existing.spec_sha256 &&
							isPlainObject(crystal.delta) &&
							crystal.delta.approval_invalidated === true;
						if (!newPublication && !existing.consumed_mutation_id?.startsWith("deep-interview:approval-revoked:"))
							throw new StateCommandError(2, "deep-interview execution approval record is already consumed");
						if (newPublication) {
							await writeArtifact(
								`${recordPath}.${existing.crystal_spec_version}.${existing.spec_sha256}.consumed`,
								`${JSON.stringify(existing)}\n`,
								{
									cwd: options.cwd,
									audit: {
										category: "artifact",
										verb: "write",
										owner: "gjc-runtime",
										skill: "deep-interview",
										sessionId: options.sessionId,
									},
								},
							);
						}
					}
					if (existing?.status === "pending" && existingTrusted) {
						await assertExecutionApprovalSpecIdentity(existing);
						try {
							await assertExecutionApprovalRecordMatchesCurrentState(existing, {
								sessionId: options.sessionId,
								statePath,
								envelope,
								crystal,
								allowConsumed: false,
							});
							if (
								existing.question_id === record.question_id &&
								existing.gate_id === record.gate_id &&
								existing.answer_hash === record.answer_hash &&
								existing.target === record.target
							)
								return { path: recordPath, record: existing };
						} catch (error) {
							if (
								!(error instanceof StateCommandError) ||
								![
									"deep-interview execution approval record is stale or consumed",
									"deep-interview execution approval record does not match current Crystal",
								].includes(error.message)
							)
								throw error;
						}
						if (record.gate_id === existing.gate_id)
							throw new StateCommandError(2, "deep-interview execution approval consent replay refused");
					}
					await writeDeepInterviewExecutionApprovalRecord(options.cwd, options.sessionId, record);
					return { path: recordPath, record };
				},
				{ cwd: options.cwd },
			);
		},
		{ cwd: options.cwd },
	);
}

export async function revokeDeepInterviewExecutionApproval(cwd: string, sessionId: string): Promise<void> {
	cwd = await physicalPathIdentity(cwd);
	const recordPath = deepInterviewExecutionApprovalRecordPath(cwd, sessionId);
	await withWorkflowStateLock(
		recordPath,
		async () => {
			const existing = await readDeepInterviewExecutionApprovalRecord(recordPath);
			if (existing?.status !== "pending") return;
			const revokedAt = nowIso();
			await writeDeepInterviewExecutionApprovalRecord(cwd, sessionId, {
				...existing,
				status: "consumed",
				consumed_at: revokedAt,
				consumed_mutation_id: `deep-interview:approval-revoked:${revokedAt}`,
			});
		},
		{ cwd },
	);
}

function sameBoundedFileIdentity(left: nodeFs.BigIntStats, right: nodeFs.BigIntStats): boolean {
	return (
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.mode === right.mode &&
		left.size === right.size &&
		left.mtimeNs === right.mtimeNs &&
		left.ctimeNs === right.ctimeNs &&
		left.nlink === right.nlink
	);
}

async function readBoundedIdentityText(
	filePath: string,
	maxBytes: number,
	label: string,
	options: { tail?: boolean; offset?: number } = {},
): Promise<string | undefined> {
	let initialStat: nodeFs.BigIntStats;
	try {
		initialStat = await fs.lstat(filePath, { bigint: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new StateCommandError(2, `failed to read ${label}: ${(error as Error).message}`);
	}
	if (initialStat.isSymbolicLink() || !initialStat.isFile()) throw new StateCommandError(2, `${label} is invalid`);
	const openFlags =
		nodeFs.constants.O_RDONLY | (process.platform === "win32" ? 0 : (nodeFs.constants.O_NOFOLLOW ?? 0));
	let handle: fs.FileHandle | undefined;
	try {
		handle = await fs.open(filePath, openFlags);
		const openedStat = await handle.stat({ bigint: true });
		const beforeReadStat = await fs.lstat(filePath, { bigint: true });
		if (
			openedStat.isSymbolicLink() ||
			!openedStat.isFile() ||
			beforeReadStat.isSymbolicLink() ||
			!sameBoundedFileIdentity(initialStat, openedStat) ||
			!sameBoundedFileIdentity(initialStat, beforeReadStat)
		)
			throw new StateCommandError(2, `${label} is invalid`);
		const requestedOffset = options.offset === undefined ? undefined : BigInt(options.offset);
		if (requestedOffset !== undefined && (requestedOffset < 0n || requestedOffset > openedStat.size))
			throw new StateCommandError(2, `${label} offset is invalid`);
		const start =
			requestedOffset ??
			(options.tail ? (openedStat.size > BigInt(maxBytes) ? openedStat.size - BigInt(maxBytes) : 0n) : 0n);
		const available = openedStat.size - start;
		const readSize =
			requestedOffset === undefined ? available : available > BigInt(maxBytes) ? BigInt(maxBytes) : available;
		if (!options.tail && requestedOffset === undefined && readSize > BigInt(maxBytes))
			throw new StateCommandError(2, `${label} is invalid`);
		const buffer = Buffer.alloc(Number(readSize));
		let offset = 0;
		while (offset < buffer.length) {
			const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, Number(start) + offset);
			if (bytesRead === 0) throw new StateCommandError(2, `${label} is invalid`);
			offset += bytesRead;
		}
		const afterReadStat = await handle.stat({ bigint: true });
		const afterPathStat = await fs.lstat(filePath, { bigint: true });
		if (
			afterPathStat.isSymbolicLink() ||
			!afterPathStat.isFile() ||
			!sameBoundedFileIdentity(initialStat, afterReadStat) ||
			!sameBoundedFileIdentity(initialStat, afterPathStat)
		)
			throw new StateCommandError(2, `${label} is invalid`);
		let text = buffer.subarray(0, offset).toString("utf-8");
		if (options.tail && start > 0n) {
			const firstNewline = text.indexOf("\n");
			text = firstNewline >= 0 ? text.slice(firstNewline + 1) : "";
		}
		return text;
	} catch (error) {
		if (error instanceof StateCommandError) throw error;
		throw new StateCommandError(2, `failed to read ${label}: ${(error as Error).message}`);
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

async function hashIdentityFile(filePath: string, label: string): Promise<string | undefined> {
	let initialStat: nodeFs.BigIntStats;
	try {
		initialStat = await fs.lstat(filePath, { bigint: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new StateCommandError(2, `failed to hash ${label}: ${(error as Error).message}`);
	}
	if (initialStat.isSymbolicLink() || !initialStat.isFile() || initialStat.size > BigInt(Number.MAX_SAFE_INTEGER))
		return undefined;
	const openFlags =
		nodeFs.constants.O_RDONLY | (process.platform === "win32" ? 0 : (nodeFs.constants.O_NOFOLLOW ?? 0));
	let handle: fs.FileHandle | undefined;
	try {
		handle = await fs.open(filePath, openFlags);
		const openedStat = await handle.stat({ bigint: true });
		const beforeReadStat = await fs.lstat(filePath, { bigint: true });
		if (
			openedStat.isSymbolicLink() ||
			!openedStat.isFile() ||
			beforeReadStat.isSymbolicLink() ||
			!sameBoundedFileIdentity(initialStat, openedStat) ||
			!sameBoundedFileIdentity(initialStat, beforeReadStat)
		)
			return undefined;
		const hasher = createHash("sha256");
		const buffer = Buffer.alloc(64 * 1024);
		let position = 0;
		const size = Number(openedStat.size);
		while (position < size) {
			const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - position), position);
			if (bytesRead === 0) return undefined;
			hasher.update(buffer.subarray(0, bytesRead));
			position += bytesRead;
		}
		const afterReadStat = await handle.stat({ bigint: true });
		const afterPathStat = await fs.lstat(filePath, { bigint: true });
		if (
			afterPathStat.isSymbolicLink() ||
			!afterPathStat.isFile() ||
			!sameBoundedFileIdentity(initialStat, afterReadStat) ||
			!sameBoundedFileIdentity(initialStat, afterPathStat)
		)
			return undefined;
		return hasher.digest("hex");
	} catch {
		return undefined;
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

async function assertSanctionedExecutionApprovalAudit(
	cwd: string,
	sessionId: string,
	statePath: string,
	approval: Record<string, unknown>,
	envelope?: Record<string, unknown>,
): Promise<void> {
	if (!cwd || !sessionId || !statePath)
		throw new StateCommandError(2, "deep-interview execution approval lacks sanctioned transition provenance");
	const mutationId = typeof approval.mutation_id === "string" ? approval.mutation_id : undefined;
	const approvedAt = typeof approval.approved_at === "string" ? approval.approved_at : undefined;
	const resolvedStatePath = path.resolve(statePath);
	const resolvedActivePath = path.resolve(activeStateFile(cwd, sessionId));
	const approvalRevision = approval.state_revision;
	if (
		!mutationId ||
		!approvedAt ||
		!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(approvedAt) ||
		!Number.isSafeInteger(approvalRevision) ||
		(approvalRevision as number) < 1 ||
		!(await isSamePathIdentity(approval.state_path, resolvedStatePath)) ||
		mutationId !== `deep-interview:approve-execution:${approvedAt}`
	)
		throw new StateCommandError(2, "deep-interview execution approval lacks sanctioned transition provenance");

	// The approval index is written only after the append-only ledger entry.
	// A pending journal means that append did not finish, so the index must
	// not authorize execution handoff.
	let approvalJournal: WorkflowTransactionJournal | undefined;
	try {
		approvalJournal = await readWorkflowTransactionJournal(cwd, sessionId, mutationId);
	} catch (error) {
		throw new StateCommandError(
			2,
			`failed to read execution approval journal: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (approvalJournal?.status === "pending")
		throw new StateCommandError(2, "deep-interview execution approval journal is incomplete");

	const indexedApprovalPath = path.join(sessionStateDir(cwd, sessionId), "deep-interview-approval-audit.json");
	let indexedRaw = "";
	try {
		const sameFileIdentity = (left: nodeFs.BigIntStats, right: nodeFs.BigIntStats): boolean =>
			left.dev === right.dev &&
			left.ino === right.ino &&
			left.mode === right.mode &&
			left.size === right.size &&
			left.mtimeNs === right.mtimeNs &&
			left.ctimeNs === right.ctimeNs &&
			left.nlink === right.nlink;
		const initialStat = await fs.lstat(indexedApprovalPath, { bigint: true });
		if (initialStat.isSymbolicLink() || !initialStat.isFile())
			throw new StateCommandError(2, "deep-interview execution approval index is invalid");
		const openFlags =
			nodeFs.constants.O_RDONLY | (process.platform === "win32" ? 0 : (nodeFs.constants.O_NOFOLLOW ?? 0));
		const handle = await fs.open(indexedApprovalPath, openFlags);
		try {
			const indexedStat = await handle.stat({ bigint: true });
			const beforeReadStat = await fs.lstat(indexedApprovalPath, { bigint: true });
			if (
				indexedStat.isSymbolicLink() ||
				!indexedStat.isFile() ||
				beforeReadStat.isSymbolicLink() ||
				!sameFileIdentity(initialStat, indexedStat) ||
				!sameFileIdentity(initialStat, beforeReadStat) ||
				indexedStat.size > 64n * 1024n
			)
				throw new StateCommandError(2, "deep-interview execution approval index is invalid");
			const buffer = Buffer.alloc(Number(indexedStat.size));
			let offset = 0;
			while (offset < buffer.length) {
				const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
				if (bytesRead === 0) throw new StateCommandError(2, "deep-interview execution approval index is invalid");
				offset += bytesRead;
			}
			const afterReadStat = await handle.stat({ bigint: true });
			const afterPathStat = await fs.lstat(indexedApprovalPath, { bigint: true });
			if (
				afterPathStat.isSymbolicLink() ||
				!afterPathStat.isFile() ||
				!sameFileIdentity(initialStat, afterReadStat) ||
				!sameFileIdentity(initialStat, afterPathStat)
			)
				throw new StateCommandError(2, "deep-interview execution approval index is invalid");
			indexedRaw = buffer.subarray(0, offset).toString("utf-8");
		} finally {
			await handle.close();
		}
		const indexedRecord: unknown = JSON.parse(indexedRaw);
		if (!isPlainObject(indexedRecord))
			throw new StateCommandError(2, "deep-interview execution approval index is invalid");
		indexedRaw = `${JSON.stringify(indexedRecord)}\n`;
	} catch (error) {
		if (error instanceof StateCommandError) throw error;
		const err = error as NodeJS.ErrnoException;
		if (err.code !== "ENOENT")
			throw new StateCommandError(2, `failed to read execution approval index: ${err.message}`);
	}
	let auditRaw = "";
	try {
		const filePath = auditPath(cwd, sessionId);
		const stat = await fs.stat(filePath);
		const maxBytes = 1024 * 1024;
		const start = Math.max(0, stat.size - maxBytes);
		const handle = await fs.open(filePath, "r");
		try {
			const buffer = Buffer.alloc(stat.size - start);
			let offset = 0;
			while (offset < buffer.length) {
				const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, start + offset);
				if (bytesRead === 0) throw new Error("execution approval audit ended before the bounded tail was read");
				offset += bytesRead;
			}
			auditRaw = buffer.subarray(0, offset).toString("utf-8");
			if (start > 0) {
				const firstNewline = auditRaw.indexOf("\n");
				auditRaw = firstNewline >= 0 ? auditRaw.slice(firstNewline + 1) : "";
			}
		} finally {
			await handle.close();
		}
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		if (err.code === "ENOENT" && !indexedRaw)
			throw new StateCommandError(2, "deep-interview execution approval lacks sanctioned approval audit record");
		if (err.code !== "ENOENT")
			throw new StateCommandError(2, `failed to read execution approval audit: ${err.message}`);
	}
	const raw = `${indexedRaw}${auditRaw}`;

	let found = false;
	for (const line of raw.split(/\r?\n/)) {
		if (!line.trim()) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isPlainObject(parsed)) continue;
		const paths = Array.isArray(parsed.paths)
			? parsed.paths.filter((value): value is string => typeof value === "string")
			: [];
		const auditReceipt = isPlainObject(parsed.receipt) ? parsed.receipt : undefined;
		const auditChecksum = isPlainObject(auditReceipt?.content_sha256) ? auditReceipt.content_sha256 : undefined;
		const receiptIdentityMatches =
			Boolean(auditReceipt) &&
			auditReceipt?.version === 1 &&
			auditReceipt?.skill === "deep-interview" &&
			auditReceipt?.owner === "gjc-state-cli" &&
			auditReceipt?.command === "gjc state deep-interview approve-execution" &&
			auditReceipt?.verb === "approve-execution" &&
			auditReceipt?.from_phase === "handoff" &&
			auditReceipt?.to_phase === "handoff" &&
			auditReceipt?.forced === false &&
			auditReceipt?.mutation_id === mutationId &&
			auditReceipt?.mutated_at === approvedAt &&
			auditChecksum?.algorithm === "sha256" &&
			typeof auditChecksum.value === "string" &&
			auditChecksum.value.length === 64;
		const exactBinding =
			parsed.ts === approvedAt &&
			parsed.approved_at === approvedAt &&
			parsed.from_phase === "handoff" &&
			parsed.to_phase === "handoff" &&
			parsed.state_revision === approvalRevision &&
			parsed.receipt_state_revision === approvalRevision &&
			receiptIdentityMatches;
		if (
			parsed.skill !== "deep-interview" ||
			parsed.category !== "state" ||
			parsed.verb !== "approve-execution" ||
			parsed.owner !== "gjc-state-cli" ||
			parsed.mutation_id !== mutationId ||
			parsed.forced !== false ||
			paths.length !== 1 ||
			!exactBinding
		)
			continue;
		// Pre-#7562 records spell the writer's cwd alias; compare path identity.
		if (
			await allSamePathIdentities([
				[paths[0], resolvedStatePath],
				[parsed.state_path, resolvedStatePath],
				[auditReceipt?.storage_path, resolvedStatePath],
				[auditReceipt?.state_path, resolvedActivePath],
				[auditChecksum?.covered_path, resolvedStatePath],
			])
		) {
			found = true;
			break;
		}
	}
	if (!found)
		throw new StateCommandError(2, "deep-interview execution approval lacks sanctioned approval audit record");

	// Before the execution handoff itself, the top-level receipt still carries
	// the approval mutation.  Bind the audit to that exact stamped receipt so a
	// restamp can never turn a forged approval into an authenticated one.  A
	// completed handoff retry has a new top-level handoff receipt and instead
	// relies on the durable fields above plus the retry identity checks.
	const currentReceipt = envelope && isPlainObject(envelope.receipt) ? envelope.receipt : undefined;
	if (currentReceipt?.mutation_id === mutationId) {
		const auditLine = raw
			.split(/\r?\n/)
			.map(line => {
				try {
					const parsed: unknown = line.trim() ? JSON.parse(line) : undefined;
					return isPlainObject(parsed) && parsed.mutation_id === mutationId && isPlainObject(parsed.receipt)
						? parsed
						: undefined;
				} catch {
					return undefined;
				}
			})
			.find((entry): entry is Record<string, unknown> => Boolean(entry));
		const auditedReceipt = auditLine && isPlainObject(auditLine.receipt) ? auditLine.receipt : undefined;
		if (!auditedReceipt || JSON.stringify(auditedReceipt) !== JSON.stringify(currentReceipt))
			throw new StateCommandError(2, "deep-interview execution approval receipt binding mismatch");
	}
}

/** Historical audit entries do not attach lineage to a replacement workflow run. */
async function hasCurrentDeepInterviewHandoff(
	cwd: string,
	sessionId: string,
	callee: CanonicalGjcWorkflowSkill,
	state: Record<string, unknown>,
): Promise<boolean> {
	const handoffAt = state.upstream_handoff_at ?? state.handoff_at;
	if (
		state.handoff_from === undefined &&
		state.upstream_handoff_at === undefined &&
		(handoffAt === undefined || state.handoff_to !== undefined)
	)
		return false;
	if (typeof handoffAt !== "string" || !handoffAt.trim())
		throw new StateCommandError(2, "execution handoff cannot authenticate Deep Interview approval lineage");
	if (!(await hasAuditedDeepInterviewHandoff(cwd, sessionId, callee, { handoffAt })))
		throw await deepInterviewHandoffAuditError(cwd, sessionId, callee, handoffAt);
	return true;
}

async function readDeepInterviewHandoffAuditText(
	cwd: string,
	sessionId: string,
	callee: CanonicalGjcWorkflowSkill,
	indexOnly: boolean,
): Promise<string> {
	const indexedRaw = await readBoundedIdentityText(
		path.join(sessionStateDir(cwd, sessionId), `deep-interview-handoff-${callee}-audit.json`),
		64 * 1024,
		"deep-interview handoff index",
	);
	const auditRaw = indexOnly
		? undefined
		: await readBoundedIdentityText(auditPath(cwd, sessionId), 1024 * 1024, "deep-interview handoff audit", {
				tail: true,
			});
	return `${indexedRaw ?? ""}${auditRaw ?? ""}`;
}

/**
 * Name the first lineage mismatch for a refused Deep Interview handoff audit.
 * Diagnostic only: authentication is decided by {@link hasAuditedDeepInterviewHandoff}.
 */
async function deepInterviewHandoffAuditError(
	cwd: string,
	sessionId: string,
	callee: CanonicalGjcWorkflowSkill,
	handoffAt: string,
): Promise<StateCommandError> {
	const base = "execution handoff cannot authenticate Deep Interview approval lineage";
	const mutationId = `deep-interview:handoff:${callee}:${handoffAt}`;
	const raw = await readDeepInterviewHandoffAuditText(cwd, sessionId, callee, false);
	const record = raw
		.split(/\r?\n/)
		.map(line => {
			try {
				const parsed: unknown = line.trim() ? JSON.parse(line) : undefined;
				return isPlainObject(parsed) && parsed.verb === "handoff" && parsed.mutation_id === mutationId
					? parsed
					: undefined;
			} catch {
				return undefined;
			}
		})
		.find((entry): entry is Record<string, unknown> => Boolean(entry));
	if (!record) return new StateCommandError(2, `${base}: no handoff audit record for ${mutationId}`);
	const expected = path.resolve(modeStateFile(cwd, "deep-interview", sessionId));
	const recorded = typeof record.caller_path === "string" ? path.resolve(record.caller_path) : undefined;
	if (!(await isSamePathIdentity(recorded, expected)))
		return new StateCommandError(
			2,
			`${base}: handoff audit caller path ${recorded ?? "<missing>"} does not match workflow root path ${expected}`,
		);
	return new StateCommandError(
		2,
		`${base}: handoff audit record ${mutationId} does not match its sanctioned receipts`,
	);
}

async function hasAuditedDeepInterviewHandoff(
	cwd: string,
	sessionId: string,
	callee: CanonicalGjcWorkflowSkill,
	options: { handoffAt?: string; indexOnly?: boolean } = {},
): Promise<boolean> {
	const raw = await readDeepInterviewHandoffAuditText(cwd, sessionId, callee, options.indexOnly === true);
	if (!raw) return false;
	const sourcePath = path.resolve(modeStateFile(cwd, "deep-interview", sessionId));
	const calleePath = path.resolve(modeStateFile(cwd, callee, sessionId));
	const activePath = path.resolve(activeStateFile(cwd, sessionId));
	const expectedAt = options.handoffAt;
	const expectedMutation = expectedAt ? `deep-interview:handoff:${callee}:${expectedAt}` : undefined;
	for (const line of raw.split(/\r?\n/)) {
		if (!line.trim()) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isPlainObject(parsed) || !Array.isArray(parsed.paths)) continue;
		const mutationId = parsed.mutation_id;
		const paths = parsed.paths
			.filter((value): value is string => typeof value === "string")
			.map(value => path.resolve(value));
		const callerReceipt = persistedWorkflowReceipt(parsed.caller_receipt, "deep-interview");
		const calleeReceipt = persistedWorkflowReceipt(parsed.callee_receipt, callee);
		const callerChecksum = callerReceipt?.content_sha256;
		const calleeChecksum = calleeReceipt?.content_sha256;
		const callerRevision = parsed.caller_state_revision;
		const calleeRevision = parsed.callee_state_revision;
		const identityMatches =
			parsed.skill === "deep-interview" &&
			parsed.category === "state" &&
			parsed.verb === "handoff" &&
			parsed.owner === "gjc-state-cli" &&
			parsed.forced === false &&
			typeof mutationId === "string" &&
			(!expectedMutation
				? mutationId.startsWith(`deep-interview:handoff:${callee}:`)
				: mutationId === expectedMutation) &&
			typeof parsed.ts === "string" &&
			(!expectedAt
				? parsed.ts === mutationId.slice(`deep-interview:handoff:${callee}:`.length)
				: parsed.ts === expectedAt) &&
			parsed.handoff_at === parsed.ts &&
			parsed.to_phase === "handoff" &&
			paths.length === 3 &&
			Number.isSafeInteger(callerRevision) &&
			(callerRevision as number) > 0 &&
			Number.isSafeInteger(calleeRevision) &&
			(calleeRevision as number) > 0 &&
			Boolean(callerReceipt) &&
			Boolean(calleeReceipt) &&
			callerReceipt?.mutation_id === mutationId &&
			calleeReceipt?.mutation_id === mutationId &&
			callerReceipt?.mutated_at === parsed.ts &&
			calleeReceipt?.mutated_at === parsed.ts &&
			callerChecksum?.algorithm === "sha256" &&
			typeof callerChecksum.value === "string" &&
			callerChecksum.value.length === 64 &&
			calleeChecksum?.algorithm === "sha256" &&
			typeof calleeChecksum.value === "string" &&
			calleeChecksum.value.length === 64;
		if (!identityMatches) continue;
		// Records written before workflow roots were canonicalized spell the cwd
		// alias they ran under; authenticate each recorded path by physical identity
		// so alias- and physical-spelled records of one file both verify (#7562).
		const recordedPaths: Array<[unknown, string]> = [
			[parsed.caller_path, sourcePath],
			[parsed.callee_path, calleePath],
			[parsed.active_state_path, activePath],
			[callerReceipt?.storage_path, sourcePath],
			[calleeReceipt?.storage_path, calleePath],
			[callerReceipt?.state_path, activePath],
			[calleeReceipt?.state_path, activePath],
			[callerChecksum?.covered_path, sourcePath],
			[calleeChecksum?.covered_path, calleePath],
		];
		if (!(await allSamePathIdentities(recordedPaths))) continue;
		const recordedIdentities = await Promise.all(paths.map(value => physicalPathIdentity(value)));
		if (new Set(recordedIdentities).size !== 3) continue;
		const expectedIdentities = await Promise.all(
			[sourcePath, calleePath, activePath].map(value => physicalPathIdentity(value)),
		);
		if (expectedIdentities.every(value => recordedIdentities.includes(value))) return true;
	}
	return false;
}

async function allSamePathIdentities(pairs: ReadonlyArray<readonly [unknown, string]>): Promise<boolean> {
	for (const [recorded, expected] of pairs) {
		if (!(await isSamePathIdentity(recorded, expected))) return false;
	}
	return true;
}

async function assertDeepInterviewHandoffReady(
	state: Record<string, unknown>,
	options: { cwd?: string; sessionId?: string; statePath?: string; requireExecutionApproval?: boolean } = {},
): Promise<void> {
	const specPath = typeof state.spec_path === "string" ? state.spec_path : undefined;
	const expectedSha = typeof state.spec_sha256 === "string" ? state.spec_sha256 : undefined;
	const rawInnerStatePresent = isPlainObject(state.state);
	let content: string | undefined;
	if (specPath) {
		try {
			content = await readBoundedIdentityText(
				specPath,
				MAX_DEEP_INTERVIEW_STRUCTURED_RESPONSE_LENGTH * 4 + 1,
				"persisted deep-interview spec",
			);
			if (content === undefined) throw new Error("persisted spec is unavailable");
		} catch (error) {
			throw new StateCommandError(
				2,
				`deep-interview handoff cannot read persisted spec: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const boundedContent = content.endsWith("\n") ? content.slice(0, -1) : content;
		assertDeepInterviewInputWithinLimit(
			boundedContent,
			MAX_DEEP_INTERVIEW_STRUCTURED_RESPONSE_LENGTH,
			"persisted deep-interview spec",
		);
	}
	const envelope = normalizeDeepInterviewEnvelope(state);
	const inner = envelope.state;
	if (!rawInnerStatePresent && options.requireExecutionApproval)
		throw new StateCommandError(2, "deep-interview execution handoff requires normalized inner state");
	if (!inner) return;
	const assertLockedIntentContract = (): void => {
		if (inner.intent_contract === undefined) {
			if (inner.intent_contract_required === true)
				throw new StateCommandError(2, "deep-interview handoff requires a locked Round 0 intent contract");
			return;
		}
		assertDeepInterviewIntentManifest(inner.intent_contract);
		if (!specPath || !expectedSha || content === undefined)
			throw new StateCommandError(2, "deep-interview handoff requires a persisted intent-validated spec");
		if (createHash("sha256").update(content).digest("hex") !== expectedSha)
			throw new StateCommandError(2, "deep-interview handoff spec hash mismatch");
		const observedIds = [...new Set(content.match(DEEP_INTERVIEW_INTENT_ID_RE) ?? [])].sort();
		const rounds = Array.isArray(inner.rounds)
			? inner.rounds
					.filter(
						(round): round is Record<string, unknown> =>
							Boolean(round) && typeof round === "object" && !Array.isArray(round),
					)
					.map(round => ({ round: round.round, answer_hash: round.answer_hash }))
			: [];
		try {
			assertDeepInterviewIntentReview(
				inner.intent_review,
				inner.intent_contract as DeepInterviewIntentManifest,
				observedIds,
				rounds,
			);
		} catch (error) {
			throw new StateCommandError(
				2,
				`deep-interview handoff intent validation failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	};
	if (inner.crystal !== undefined) {
		const crystal = requireReadyCanonicalCrystal(inner.crystal);
		if (!specPath || !expectedSha || content === undefined)
			throw new StateCommandError(2, "deep-interview crystallized handoff requires a persisted spec");
		// Pre-#7562 Crystals spell the writer's cwd alias; compare physical containment.
		if (
			options.cwd &&
			options.sessionId &&
			!(await isPathIdentityWithin(specPath, sessionSpecsDir(options.cwd, options.sessionId)))
		)
			throw new StateCommandError(2, "deep-interview crystallized handoff requires a session-scoped spec");
		if (createHash("sha256").update(content).digest("hex") !== expectedSha)
			throw new StateCommandError(2, "deep-interview crystallized handoff spec hash mismatch");
		let canonicalContent: string;
		try {
			canonicalContent = crystalMarkdown(crystal as unknown as DeepInterviewCrystal);
		} catch {
			throw new StateCommandError(2, "deep-interview crystallized handoff requires complete canonical evidence");
		}
		if (canonicalContent !== content)
			throw new StateCommandError(
				2,
				"deep-interview crystallized handoff spec is not the canonical Crystal rendering",
			);
		assertLockedIntentContract();
		if (inner.execution_approval !== "approved" && options.requireExecutionApproval)
			throw new StateCommandError(2, "deep-interview crystallization never grants execution approval");
		if (options.requireExecutionApproval) {
			const approval = isPlainObject(inner.execution_approval_receipt)
				? inner.execution_approval_receipt
				: undefined;
			if (
				approval?.schema_version !== 1 ||
				approval.method !== "explicit-state-action" ||
				typeof approval.approved_at !== "string" ||
				typeof approval.mutation_id !== "string" ||
				approval.spec_sha256 !== expectedSha ||
				approval.crystal_spec_version !== crystal.spec_version ||
				approval.crystal_source_digest !== (crystal.source as Record<string, unknown>).digest ||
				typeof approval.transcript_path !== "string" ||
				!path.isAbsolute(approval.transcript_path) ||
				!isSha256(approval.transcript_sha256) ||
				!isExecutionApprovalAnswerProvenance(approval.answer_provenance)
			)
				throw new StateCommandError(2, "deep-interview execution approval lacks explicit provenance");
			await assertExecutionApprovalTranscriptBoundary(
				options.cwd ?? "",
				options.sessionId ?? "",
				approval.transcript_path,
				approval.transcript_sha256,
				approval.transcript_boundary,
			);
			await assertSanctionedExecutionApprovalAudit(
				options.cwd ?? "",
				options.sessionId ?? "",
				options.statePath ?? "",
				approval,
				envelope,
			);
		}
		return;
	}
	if (options.requireExecutionApproval)
		await assertNonCrystalApprovalCurrent(options.cwd ?? "", options.sessionId ?? "", "deep-interview", "consumed");
	assertLockedIntentContract();
}

interface VerifiedRalplanFinalEvidence {
	runId: string;
	statePath: string;
	stateRevision: number;
	finalPath: string;
	finalSha256: string;
}

async function hasDurableRalplanPlanningStuck(
	cwd: string,
	sessionId: string,
	state: Record<string, unknown>,
): Promise<boolean> {
	if (isPlainObject(state.planning_stuck)) return true;
	const admission = isPlainObject(state.auto_handoff) ? state.auto_handoff : undefined;
	if (admission?.degradationReason === "planning_stuck") return true;
	const runId = typeof state.run_id === "string" ? state.run_id.trim() : "";
	if (!runId) return false;
	try {
		assertSafePathComponent(runId, "ralplan run-id");
		const indexPath = path.join(sessionPlansDir(cwd, sessionId), "ralplan", runId, "index.jsonl");
		const text = await readBoundedIdentityText(indexPath, 1024 * 1024, "ralplan final index");
		if (text === undefined) return false;
		return text.split(/\r?\n/).some(line => {
			if (!line.trim()) return false;
			try {
				const row = JSON.parse(line) as unknown;
				return isPlainObject(row) && (row.planning_stuck === true || row.event === "planning_stuck");
			} catch {
				return true;
			}
		});
	} catch {
		return true;
	}
}

async function verifiedRalplanFinalEvidence(
	cwd: string,
	sessionId: string,
	state: Record<string, unknown>,
): Promise<VerifiedRalplanFinalEvidence | undefined> {
	if (isPlainObject(state.final_publication_pending)) return undefined;
	const runId = typeof state.run_id === "string" ? state.run_id.trim() : "";
	if (!runId) return undefined;
	try {
		assertSafePathComponent(runId, "ralplan run-id");
	} catch {
		return undefined;
	}
	const admission = isPlainObject(state.auto_handoff) ? state.auto_handoff : undefined;
	if (!admission) return undefined;
	const rawExecutionBoundary = state.execution_boundary;
	const executionBoundary =
		rawExecutionBoundary === undefined ? undefined : parseRalplanExecutionBoundary(rawExecutionBoundary);
	if (rawExecutionBoundary !== undefined && executionBoundary === undefined) return undefined;
	if (
		typeof admission.effectiveTarget !== "string" ||
		admission.degradationReason === "planning_stuck" ||
		typeof admission.source !== "string" ||
		!admission.source.trim() ||
		admission.executionBoundary !== executionBoundary
	)
		return undefined;
	const ralplanPath = modeStateFile(cwd, "ralplan", sessionId);
	const receipt = persistedWorkflowReceipt(state.receipt, "ralplan");
	const checksum = receipt?.content_sha256;
	const phaseMarker = isPlainObject(state.final_admission_phase_transition)
		? state.final_admission_phase_transition
		: undefined;
	const phaseTransitionReceipt =
		Boolean(phaseMarker) &&
		state.current_phase === "handoff" &&
		receipt?.owner === "gjc-state-cli" &&
		(receipt.command === "gjc state ralplan write" || receipt.command === "gjc state ralplan handoff --to ultragoal");
	if (
		(!phaseTransitionReceipt &&
			(receipt?.owner !== "gjc-runtime" || receipt.command !== "gjc ralplan final-admission")) ||
		checksum?.algorithm !== "sha256" ||
		typeof checksum.value !== "string" ||
		!/^[0-9a-f]{64}$/.test(checksum.value) ||
		!(await isSamePathIdentity(checksum.covered_path, ralplanPath)) ||
		typeof checksum.computed_at !== "string" ||
		!checksum.computed_at.trim()
	)
		return undefined;
	const integrityWarning = await warnAndAuditOutOfBandIfNeeded(cwd, sessionId, ralplanPath, "ralplan");
	if (integrityWarning) return undefined;

	const runDir = path.join(sessionPlansDir(cwd, sessionId), "ralplan", runId);
	const indexPath = path.join(runDir, "index.jsonl");
	let indexText: string;
	try {
		const bounded = await readBoundedIdentityText(indexPath, 1024 * 1024, "ralplan final index");
		if (bounded === undefined) return undefined;
		indexText = bounded;
	} catch {
		return undefined;
	}
	let finalRow: Record<string, unknown> | undefined;
	let planningStuck = false;
	for (const line of indexText.split(/\r?\n/)) {
		if (!line.trim()) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return undefined;
		}
		if (!isPlainObject(parsed)) return undefined;
		if (parsed.stage === "final") finalRow = parsed;
		if (parsed.planning_stuck === true || parsed.event === "planning_stuck") planningStuck = true;
	}
	if (planningStuck || isPlainObject(state.planning_stuck)) return undefined;
	const indexedAdmission = isPlainObject(finalRow?.auto_handoff) ? finalRow.auto_handoff : undefined;
	if (
		!finalRow ||
		!indexedAdmission ||
		indexedAdmission.configuredTarget !== admission.configuredTarget ||
		indexedAdmission.effectiveTarget !== admission.effectiveTarget ||
		indexedAdmission.degradationReason !== admission.degradationReason ||
		indexedAdmission.source !== admission.source ||
		indexedAdmission.executionBoundary !== admission.executionBoundary ||
		typeof finalRow.path !== "string" ||
		typeof finalRow.sha256 !== "string" ||
		!/^[0-9a-f]{64}$/.test(finalRow.sha256)
	)
		return undefined;
	const artifactPath = path.resolve(finalRow.path);
	if (!(await isPathIdentityWithin(artifactPath, runDir))) return undefined;
	if ((await hashIdentityFile(artifactPath, "ralplan final artifact")) !== finalRow.sha256) return undefined;
	if (
		phaseMarker &&
		(phaseMarker.run_id !== runId ||
			!(await isSamePathIdentity(phaseMarker.final_path, artifactPath)) ||
			phaseMarker.final_sha256 !== finalRow.sha256 ||
			phaseMarker.auto_handoff_sha256 !== createHash("sha256").update(JSON.stringify(admission)).digest("hex"))
	)
		return undefined;
	const stateRevision = existingStateRevision(state);
	if (typeof stateRevision !== "number" || !Number.isSafeInteger(stateRevision) || stateRevision < 0) return undefined;
	return {
		runId,
		statePath: path.resolve(ralplanPath),
		stateRevision,
		finalPath: artifactPath,
		finalSha256: finalRow.sha256,
	};
}

async function hasSanctionedRalplanFinalAdmission(
	cwd: string,
	sessionId: string,
	state: Record<string, unknown>,
): Promise<boolean> {
	const admission = isPlainObject(state.auto_handoff) ? state.auto_handoff : undefined;
	return (
		admission?.effectiveTarget === "ultragoal" &&
		admission.degradationReason === null &&
		admission.executionBoundary === undefined &&
		(await verifiedRalplanFinalEvidence(cwd, sessionId, state)) !== undefined
	);
}

/** Whether a verified automatic Ultragoal admission already authorizes handoff. */
export async function hasSanctionedRalplanFinalAdmissionForHandoff(cwd: string, sessionId: string): Promise<boolean> {
	cwd = await physicalPathIdentity(cwd);
	const read = await readExistingStateForMutation(modeStateFile(cwd, "ralplan", sessionId));
	return read.kind === "valid" && (await hasSanctionedRalplanFinalAdmission(cwd, sessionId, read.value));
}

async function assertRalplanApprovalRecordCurrent(
	cwd: string,
	sessionId: string,
	record: DeepInterviewExecutionApprovalRecord,
	state?: Record<string, unknown>,
): Promise<void> {
	if (record.approval_stage !== "ralplan") return;
	let ralplanState = state;
	if (!ralplanState) {
		const read = await readExistingStateForMutation(modeStateFile(cwd, "ralplan", sessionId));
		if (read.kind !== "valid")
			throw new StateCommandError(2, "Ralplan execution approval final state is unavailable");
		ralplanState = migrateWorkflowState(read.value, "ralplan").state;
	}
	if (ralplanState.execution_boundary === "plan-only") {
		throw new StateCommandError(2, "Ralplan plan-only execution boundary forbids execution approval");
	}
	const evidence = await verifiedRalplanFinalEvidence(cwd, sessionId, ralplanState);
	if (!evidence) throw new StateCommandError(2, "Ralplan execution approval final evidence is unavailable");
	if (
		!(await isSamePathIdentity(record.ralplan_state_path, evidence.statePath)) ||
		record.ralplan_run_id !== evidence.runId ||
		!(await isSamePathIdentity(record.ralplan_final_path, evidence.finalPath)) ||
		record.ralplan_final_sha256 !== evidence.finalSha256 ||
		(record.ralplan_state_revision !== evidence.stateRevision && ralplanState.current_phase !== "handoff")
	)
		throw new StateCommandError(2, "Ralplan execution approval does not match current final plan");
}

async function assertDeepInterviewExecutionLineage(
	cwd: string,
	sessionId: string,
	caller: CanonicalGjcWorkflowSkill,
	existingCaller: Record<string, unknown>,
): Promise<void> {
	let upstreamRaw = typeof existingCaller.handoff_from === "string" ? existingCaller.handoff_from.trim() : "";
	if (!upstreamRaw) {
		if (!(await hasCurrentDeepInterviewHandoff(cwd, sessionId, caller, existingCaller))) return;
		upstreamRaw = "deep-interview";
	} else if (
		upstreamRaw === "deep-interview" &&
		!(await hasCurrentDeepInterviewHandoff(cwd, sessionId, caller, existingCaller))
	) {
		throw new StateCommandError(2, "execution handoff cannot authenticate Deep Interview approval lineage");
	}

	const seen = new Set<CanonicalGjcWorkflowSkill>();
	let currentSkill = caller;
	let currentState =
		typeof existingCaller.handoff_from === "string" && existingCaller.handoff_from.trim() !== ""
			? existingCaller
			: { ...existingCaller, handoff_from: upstreamRaw };
	while (true) {
		if (seen.has(currentSkill))
			throw new StateCommandError(2, "execution handoff cannot authenticate Deep Interview approval lineage");
		seen.add(currentSkill);
		let upstreamValue = typeof currentState.handoff_from === "string" ? currentState.handoff_from.trim() : undefined;
		if (!upstreamValue && (await hasCurrentDeepInterviewHandoff(cwd, sessionId, currentSkill, currentState)))
			upstreamValue = "deep-interview";
		if (!upstreamValue) return;
		const upstream = canonicalWorkflowSkill(upstreamValue);
		if (!upstream)
			throw new StateCommandError(2, "execution handoff cannot authenticate Deep Interview approval lineage");
		const upstreamPath = modeStateFile(cwd, upstream, sessionId);
		const upstreamRead = await readExistingStateForMutation(upstreamPath);
		if (upstreamRead.kind !== "valid")
			throw new StateCommandError(2, "execution handoff cannot authenticate Deep Interview approval lineage");
		assertScopedWorkflowEnvelope(upstreamRead.value, upstream, sessionId, `execution handoff upstream ${upstream}`);
		const upstreamState = migrateWorkflowState(upstreamRead.value, upstream).state;
		if (upstreamState.version !== WORKFLOW_STATE_VERSION)
			throw new StateCommandError(2, "execution handoff requires current upstream workflow state version");
		if (caller === "ralplan" && currentSkill === caller && upstream === "ultragoal") {
			if (await isPendingRalplanReentry(cwd, sessionId, existingCaller, upstreamRead.value)) return;
			// A completed return can retain the earlier RP→UG edge. Only the authenticated
			// direct return belongs to the active plan; do not follow its historical reverse edge.
			if (upstreamState.handoff_from === caller) {
				const at = existingCaller.handoff_at;
				if (
					existingCaller.active !== true ||
					existingCaller.handoff_from !== upstream ||
					typeof at !== "string" ||
					!at.trim() ||
					upstreamState.active !== false ||
					upstreamState.current_phase !== "handoff" ||
					upstreamState.handoff_to !== caller ||
					upstreamState.handoff_at !== at ||
					!(await handoffReceiptMatches(
						upstreamState.receipt,
						upstream,
						upstreamPath,
						activeStateFile(cwd, sessionId),
						`${upstream}:handoff:${caller}:${at}`,
						at,
					)) ||
					(await warnAndAuditOutOfBandIfNeeded(cwd, sessionId, upstreamPath, upstream))
				)
					throw new StateCommandError(2, "execution handoff cannot authenticate Ultragoal return lineage");
				return;
			}
		}
		if (upstream === "ralplan" && !(await verifiedRalplanFinalEvidence(cwd, sessionId, upstreamState)))
			throw new StateCommandError(2, "execution handoff cannot traverse a stuck or unverifiable Ralplan final");
		if (upstream === "deep-interview") {
			const currentLineageHandoffAt =
				typeof currentState.upstream_handoff_at === "string"
					? currentState.upstream_handoff_at
					: currentState.handoff_at;
			if (
				upstreamState.active !== false ||
				upstreamState.current_phase !== "handoff" ||
				upstreamState.handoff_to !== currentSkill ||
				typeof upstreamState.handoff_at !== "string" ||
				typeof currentLineageHandoffAt !== "string" ||
				upstreamState.handoff_at !== currentLineageHandoffAt
			)
				throw new StateCommandError(2, "execution handoff cannot authenticate Deep Interview approval lineage");
			const lineageHandoffAt = upstreamState.handoff_at as string;
			if (
				!(await hasAuditedDeepInterviewHandoff(cwd, sessionId, currentSkill, {
					handoffAt: lineageHandoffAt,
				}))
			)
				throw await deepInterviewHandoffAuditError(cwd, sessionId, currentSkill, lineageHandoffAt);
			const receipt = isPlainObject(upstreamState.receipt) ? upstreamState.receipt : undefined;
			const checksum = isPlainObject(receipt?.content_sha256) ? receipt.content_sha256 : undefined;
			if (
				checksum?.algorithm !== "sha256" ||
				typeof checksum.value !== "string" ||
				checksum.value.length !== 64 ||
				!(await isSamePathIdentity(checksum.covered_path, upstreamPath))
			)
				throw new StateCommandError(2, "execution handoff requires checksummed canonical state");
			const integrityWarning = await warnAndAuditOutOfBandIfNeeded(cwd, sessionId, upstreamPath, "deep-interview");
			if (integrityWarning)
				throw new StateCommandError(2, `${integrityWarning}; execution handoff refuses tampered mode-state`);
			const ralplanAdmission =
				currentSkill === "ralplan" && (await hasSanctionedRalplanFinalAdmission(cwd, sessionId, currentState));
			const ordinaryRalplanApproval =
				currentSkill === "ralplan" &&
				isPlainObject(upstreamState.state) &&
				upstreamState.state.crystal === undefined;
			if (ordinaryRalplanApproval && !ralplanAdmission)
				await assertNonCrystalApprovalCurrent(cwd, sessionId, "ralplan", "consumed");
			try {
				await assertDeepInterviewHandoffReady(upstreamState, {
					cwd,
					sessionId,
					statePath: upstreamPath,
					requireExecutionApproval: !ralplanAdmission && !ordinaryRalplanApproval,
				});
			} catch (error) {
				throw new StateCommandError(
					2,
					`execution handoff cannot authenticate Deep Interview approval lineage: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			const upstreamInner = isPlainObject(upstreamState.state) ? upstreamState.state : {};
			const upstreamApproval = isPlainObject(upstreamInner.execution_approval_receipt)
				? upstreamInner.execution_approval_receipt
				: undefined;
			if (upstreamApproval?.approval_stage === "ralplan") {
				const record = await readDeepInterviewExecutionApprovalRecord(
					deepInterviewExecutionApprovalRecordPath(cwd, sessionId),
				);
				if (record?.status !== "consumed")
					throw new StateCommandError(2, "execution handoff requires consumed Ralplan approval evidence");
				if (
					record.approval_stage !== "ralplan" ||
					upstreamApproval.approval_stage !== record.approval_stage ||
					!(await isSamePathIdentity(upstreamApproval.ralplan_state_path, record.ralplan_state_path)) ||
					upstreamApproval.ralplan_state_revision !== record.ralplan_state_revision ||
					upstreamApproval.ralplan_run_id !== record.ralplan_run_id ||
					!(await isSamePathIdentity(upstreamApproval.ralplan_final_path, record.ralplan_final_path)) ||
					upstreamApproval.ralplan_final_sha256 !== record.ralplan_final_sha256 ||
					upstreamApproval.question_id !== record.question_id ||
					upstreamApproval.gate_id !== record.gate_id ||
					upstreamApproval.answer_hash !== record.answer_hash ||
					!(await isSamePathIdentity(upstreamApproval.transcript_path, record.transcript_path)) ||
					upstreamApproval.transcript_sha256 !== record.transcript_sha256 ||
					JSON.stringify(upstreamApproval.transcript_boundary) !== JSON.stringify(record.transcript_boundary)
				)
					throw new StateCommandError(2, "execution handoff Ralplan approval receipt identity mismatch");
				await assertRalplanApprovalRecordCurrent(cwd, sessionId, record, currentState);
			}
			return;
		}
		currentSkill = upstream;
		currentState = upstreamState;
	}
}

/** Optional recorded path fields: both absent, or one location by {@link isSamePathIdentity}. */
async function samePathIdentityOrBothAbsent(left: unknown, right: unknown): Promise<boolean> {
	if (left === undefined && right === undefined) return true;
	return isSamePathIdentity(left, right);
}

/** Recorded handoff journal destinations, compared by path identity (alias-era journals, #7562). */
async function handoffJournalPathsMatch(
	journal: Record<string, unknown>,
	callerPath: string,
	calleePath: string,
	activePath: string,
): Promise<boolean> {
	if (journal.caller !== path.basename(callerPath, "-state.json")) return false;
	if (journal.callee !== path.basename(calleePath, "-state.json")) return false;
	if (!Array.isArray(journal.paths) || journal.paths.length !== 3) return false;
	if (journal.paths.some(value => typeof value !== "string")) return false;
	const recorded = await Promise.all((journal.paths as string[]).map(value => physicalPathIdentity(value)));
	const expected = await Promise.all([callerPath, calleePath, activePath].map(value => physicalPathIdentity(value)));
	return new Set(recorded).size === 3 && expected.every(value => recorded.includes(value));
}

/**
 * Normalize UG→RP backward handoff lineage by clearing the reverse edge.
 * When Ultragoal returns to Ralplan, we must clear the previous handoff_from and
 * upstream_handoff_at edges to prevent cycle detection errors on re-entry.
 * This normalization applies at all three completion paths: exactRecovery,
 * pending-callee recovery, and normal handoff.
 */
function normalizeUltragoalRalplanReturnLineage(state: Record<string, unknown>): Record<string, unknown> {
	const normalized = { ...state };
	delete normalized.handoff_from;
	delete normalized.upstream_handoff_at;
	return normalized;
}

// Ralplan still carries the return timestamp. Only the new Ultragoal receipt
// identifies the interrupted forward transition, exactly as in recovery.
async function isPendingRalplanReentry(
	cwd: string,
	sessionId: string,
	ralplan: Record<string, unknown>,
	ultragoal: Record<string, unknown>,
): Promise<boolean> {
	if (ralplan.active !== true || ralplan.handoff_from !== "ultragoal" || ultragoal.active !== true) return false;
	const calleePath = modeStateFile(cwd, "ultragoal", sessionId);
	const activePath = activeStateFile(cwd, sessionId);
	const pending = await findPendingHandoffRecovery({
		cwd,
		sessionId,
		caller: "ralplan",
		callee: "ultragoal",
		callerPath: modeStateFile(cwd, "ralplan", sessionId),
		calleePath,
		activePath,
		calleeState: ultragoal,
	});
	if (!pending) return false;
	return handoffReceiptMatches(
		ultragoal.receipt,
		"ultragoal",
		calleePath,
		activePath,
		pending.mutationId,
		pending.handoffAt,
	);
}

async function findPendingHandoffRecovery(options: {
	cwd: string;
	sessionId: string;
	caller: CanonicalGjcWorkflowSkill;
	callee: CanonicalGjcWorkflowSkill;
	callerPath: string;
	calleePath: string;
	activePath: string;
	calleeState: Record<string, unknown>;
}): Promise<{ journal: Record<string, unknown>; mutationId: string; handoffAt: string } | undefined> {
	const transactionsDir = path.join(stateDirFor(options.cwd, options.sessionId), "transactions");
	let names: string[];
	try {
		names = await fs.readdir(transactionsDir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	for (const name of names.filter(entry => entry.endsWith(".json")).sort()) {
		const journalPath = path.join(transactionsDir, name);
		let parsed: unknown;
		try {
			parsed = JSON.parse(await Bun.file(journalPath).text());
		} catch (error) {
			throw new StateCommandError(
				2,
				`handoff recovery journal is unreadable: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (!isPlainObject(parsed) || parsed.status !== "pending") continue;
		if (parsed.caller !== options.caller || parsed.callee !== options.callee) continue;
		if (!(await handoffJournalPathsMatch(parsed, options.callerPath, options.calleePath, options.activePath)))
			throw new StateCommandError(2, "handoff recovery journal identity mismatch");
		const steps = Array.isArray(parsed.steps)
			? parsed.steps.filter((step): step is string => typeof step === "string")
			: [];
		if (!steps.includes("callee-mode-state")) continue;
		const mutationId = typeof parsed.mutation_id === "string" ? parsed.mutation_id : "";
		const handoffAt =
			typeof options.calleeState.handoff_at === "string"
				? options.calleeState.handoff_at
				: isPlainObject(options.calleeState.receipt) && typeof options.calleeState.receipt.mutated_at === "string"
					? options.calleeState.receipt.mutated_at
					: "";
		const calleeReceipt = persistedWorkflowReceipt(options.calleeState.receipt, options.callee);
		if (
			!handoffAt ||
			!mutationId ||
			mutationId !== `${options.caller}:handoff:${options.callee}:${handoffAt}` ||
			options.calleeState.handoff_from !== options.caller ||
			options.calleeState.handoff_at !== handoffAt ||
			!calleeReceipt ||
			calleeReceipt.mutation_id !== mutationId ||
			calleeReceipt.mutated_at !== handoffAt
		)
			throw new StateCommandError(2, "handoff recovery journal/callee receipt identity mismatch");
		return { journal: parsed, mutationId, handoffAt };
	}
	return undefined;
}

async function syncHandoffRetryProjection(options: {
	cwd: string;
	sessionId: string;
	caller: CanonicalGjcWorkflowSkill;
	callee: CanonicalGjcWorkflowSkill;
	callerPath: string;
	calleePath: string;
	callerState: Record<string, unknown>;
	calleeState: Record<string, unknown>;
	threadId?: string;
	turnId?: string;
	handoffAt: string;
}): Promise<void> {
	const callerReceipt = persistedWorkflowReceipt(options.callerState.receipt, options.caller);
	const calleeReceipt = persistedWorkflowReceipt(options.calleeState.receipt, options.callee);
	const calleePhase =
		typeof options.calleeState.current_phase === "string"
			? options.calleeState.current_phase
			: initialPhaseForSkill(options.callee);
	await applyHandoffToActiveState({
		cwd: options.cwd,
		nowIso: options.handoffAt,
		strict: true,
		caller: {
			cwd: options.cwd,
			skill: options.caller,
			active: false,
			phase: "handoff",
			sessionId: options.sessionId,
			threadId: options.threadId,
			turnId: options.turnId,
			source: "gjc-state-cli",
			hud: buildHudForMode(options.caller, options.callerState),
			handoff_to: options.callee,
			handoff_at: options.handoffAt,
			...(callerReceipt ? { receipt: callerReceipt } : {}),
		},
		callee: {
			cwd: options.cwd,
			skill: options.callee,
			active: options.calleeState.active !== false,
			phase: calleePhase,
			sessionId: options.sessionId,
			threadId: options.threadId,
			turnId: options.turnId,
			source: "gjc-state-cli",
			hud: buildHudForMode(options.callee, options.calleeState),
			...(typeof options.calleeState.handoff_from === "string"
				? { handoff_from: options.calleeState.handoff_from }
				: { handoff_from: options.caller }),
			...(typeof options.calleeState.handoff_at === "string"
				? { handoff_at: options.calleeState.handoff_at }
				: { handoff_at: options.handoffAt }),
			...(calleeReceipt ? { receipt: calleeReceipt } : {}),
			...(options.callee === "ralplan" && typeof options.calleeState.ralplan_generation === "string"
				? { ralplanGeneration: options.calleeState.ralplan_generation }
				: {}),
		},
	});
}

interface HandoffAuditOptions {
	cwd: string;
	sessionId: string;
	caller: CanonicalGjcWorkflowSkill;
	callee: CanonicalGjcWorkflowSkill;
	callerPath: string;
	calleePath: string;
	activePath: string;
	mutationId: string;
	handoffAt: string;
	fromPhase?: string;
	callerState: Record<string, unknown>;
	calleeState: Record<string, unknown>;
	forced: boolean;
}

function buildHandoffAuditEntry(options: HandoffAuditOptions): AuditEntry & Record<string, unknown> {
	const callerReceipt = isPlainObject(options.callerState.receipt) ? options.callerState.receipt : undefined;
	const calleeReceipt = isPlainObject(options.calleeState.receipt) ? options.calleeState.receipt : undefined;
	const callerRevision = options.callerState.state_revision;
	const calleeRevision = options.calleeState.state_revision;
	if (
		!callerReceipt ||
		!calleeReceipt ||
		!Number.isSafeInteger(callerRevision) ||
		!Number.isSafeInteger(calleeRevision) ||
		callerReceipt.mutation_id !== options.mutationId ||
		calleeReceipt.mutation_id !== options.mutationId ||
		callerReceipt.mutated_at !== options.handoffAt ||
		calleeReceipt.mutated_at !== options.handoffAt
	)
		throw new StateCommandError(1, "handoff writer did not return matching caller/callee receipts");
	return {
		ts: options.handoffAt,
		skill: options.caller,
		category: "state",
		verb: "handoff",
		owner: "gjc-state-cli",
		mutation_id: options.mutationId,
		from_phase: options.fromPhase,
		to_phase: "handoff",
		forced: options.forced,
		paths: [options.callerPath, options.calleePath, options.activePath],
		handoff_at: options.handoffAt,
		caller_path: path.resolve(options.callerPath),
		callee_path: path.resolve(options.calleePath),
		active_state_path: path.resolve(options.activePath),
		caller_state_revision: callerRevision,
		callee_state_revision: calleeRevision,
		caller_receipt: callerReceipt,
		callee_receipt: calleeReceipt,
	} as AuditEntry & Record<string, unknown>;
}

async function writeHandoffAuditIndex(
	options: HandoffAuditOptions,
	entry: AuditEntry & Record<string, unknown>,
): Promise<void> {
	if (options.caller !== "deep-interview") return;
	await writeArtifact(
		path.join(sessionStateDir(options.cwd, options.sessionId), `deep-interview-handoff-${options.callee}-audit.json`),
		`${JSON.stringify(entry)}\n`,
		{
			cwd: options.cwd,
			audit: {
				category: "artifact",
				verb: "write",
				owner: "gjc-state-cli",
				skill: "deep-interview",
				sessionId: options.sessionId,
				mutationId: options.mutationId,
			},
		},
	);
}

async function appendHandoffAudit(
	options: HandoffAuditOptions,
	hooks: { afterAudit?: () => Promise<unknown>; afterIndex?: () => Promise<unknown> } = {},
): Promise<void> {
	const entry = buildHandoffAuditEntry(options);
	await writeHandoffAuditIndex(options, entry);
	await hooks.afterIndex?.();
	await appendAuditEntry(options.cwd, options.sessionId, entry);
	await hooks.afterAudit?.();
}

/**
 * `handoff` exists in two distinct roles:
 *   - As a verb: this CLI action, which atomically transitions caller→callee.
 *     Writes the callee mode-state first, the caller mode-state second, then
 *     syncs both `skill-active-state.json` files. Every intermediate crashed
 *     state remains HUD-coherent: the active-state file either reflects the
 *     old skill entirely or the new skill entirely, never both as active.
 *   - As a phase: `current_phase: "handoff"` is set by this verb when demoting
 *     the caller. Agents writing `current_phase: "handoff"` manually via
 *     `gjc state <skill> write` are declaring "I am ready to be handed off";
 *     the next agent-initiated `skill` tool call will then satisfy the phase
 *     guard and may chain.
 *
 * `handoff` is in the terminal-phase set used by `isTerminalModeState` and by
 * the skill tool's chain guard. A manual `current_phase: "handoff"` write does
 * NOT mark `active: false` — only this verb does that — so a skill that wrote
 * the phase remains in `skill-active-state.json` until a chain call (or
 * explicit `clear`) demotes it.
 */
async function handleHandoffUnlocked(
	args: readonly string[],
	cwd: string,
	resolved: ResolvedHandoffSelectors,
	options: { callerLockHeld?: boolean; calleeLockHeld?: boolean } = {},
): Promise<StateCommandResult> {
	const { selectors, caller, callee, calleeIsWorkflow, callerPath, calleePath } = resolved;
	const { gjcSessionId: sessionId, threadId, turnId } = selectors;
	if (callee === "ultragoal" && (await isUltragoalRunHeld(cwd, sessionId))) {
		throw new StateCommandError(2, "Ultragoal is on hold; refusing handoff. Start a new run in a new session.");
	}
	const forced = hasFlag(args, "--force");
	const executionBoundaryFlag = parseRalplanExecutionBoundaryArgs(args);
	let cliExecutionBoundary: RalplanExecutionBoundary | undefined;
	if (executionBoundaryFlag.present) {
		if ("error" in executionBoundaryFlag) throw new StateCommandError(2, executionBoundaryFlag.error);
		cliExecutionBoundary = executionBoundaryFlag.value;
	}
	if (cliExecutionBoundary && !(caller === "autoresearch" && callee === "ralplan")) {
		throw new StateCommandError(2, "--execution-boundary is only supported on autoresearch handoff to ralplan");
	}
	const expectedAutoresearchMissionId = flagValue(args, "--mission-id")?.trim() || undefined;
	if (args.includes("--mission-id") && !expectedAutoresearchMissionId)
		throw new StateCommandError(2, "--mission-id requires a non-empty mission id");
	if (expectedAutoresearchMissionId && caller !== "autoresearch")
		throw new StateCommandError(2, "--mission-id is only supported on autoresearch handoff");
	const callerRead = await readExistingStateForMutation(callerPath);
	if (callerRead.kind === "corrupt" && !forced) {
		throw new StateCommandError(
			2,
			`existing state for ${caller} is corrupt or tampered (${callerRead.error}); use --force to overwrite`,
		);
	}
	if (callerRead.kind === "absent") {
		throw new StateCommandError(
			2,
			`gjc state ${caller} handoff: caller is not active (no mode-state file at ${callerPath})`,
		);
	}
	const existingCaller = callerRead.kind === "valid" ? callerRead.value : {};
	if (callerRead.kind === "valid")
		assertScopedWorkflowEnvelope(existingCaller, caller, sessionId, `handoff from ${caller}`);
	if (
		!forced &&
		existingCaller.active !== true &&
		!(existingCaller.current_phase === "handoff" && existingCaller.handoff_to === callee)
	)
		throw new StateCommandError(2, `gjc state ${caller} handoff: caller is not active`);
	let ralplanHandoffBoundary: RalplanExecutionBoundary | undefined;
	if (caller === "autoresearch") {
		const handoffState = await readAutoresearchHandoffState(cwd, sessionId);
		if (expectedAutoresearchMissionId) {
			if (!handoffState.missionExists || handoffState.missionId !== expectedAutoresearchMissionId) {
				throw new StateCommandError(
					2,
					"autoresearch mission generation changed; refusing handoff for a different mission",
				);
			}
		}
		if (handoffState.ambiguousLegacyConclusive && !handoffState.conclusive) {
			throw new StateCommandError(
				2,
				"ambiguous legacy conclusive autoresearch verdict cannot be identity-matched; issue a fresh verdict or run `gjc autoresearch clear` before handoff",
			);
		}
		const selection = handoffState.selection;
		if (selection && !handoffState.missionId) {
			throw new StateCommandError(2, "autoresearch handoff choice is not bound to the active mission generation");
		}
		if (selection) {
			if (selection.target !== callee) {
				throw new StateCommandError(
					2,
					`autoresearch handoff selection targets "${selection.target}" and conflicts with --to ${callee}`,
				);
			}
			if (callee === "ralplan") {
				const selectedBoundary = parseRalplanExecutionBoundary(selection.executionBoundary);
				if (!selectedBoundary) {
					throw new StateCommandError(
						2,
						"autoresearch handoff selection is missing its Ralplan execution boundary",
					);
				}
				if (cliExecutionBoundary && cliExecutionBoundary !== selectedBoundary) {
					throw new StateCommandError(
						2,
						`Ralplan execution boundary "${cliExecutionBoundary}" conflicts with the selected "${selectedBoundary}" boundary`,
					);
				}
				ralplanHandoffBoundary = selectedBoundary;
			}
		} else if (handoffState.verdictIssued) {
			if (callee === "ralplan") {
				throw new StateCommandError(
					2,
					"autoresearch handoff to ralplan requires a selected Ralplan execution boundary; answer the verdict handoff choice first",
				);
			}
			throw new StateCommandError(
				2,
				`post-verdict autoresearch handoff to ${callee} requires a recorded post-verdict handoff choice`,
			);
		} else if (callee === "ralplan" && cliExecutionBoundary) {
			ralplanHandoffBoundary = cliExecutionBoundary;
		}
	}
	const exactRecovery = existingCaller.active === false && existingCaller.handoff_to === callee;
	if (caller === "deep-interview" && callee === "ultragoal") {
		if ((!exactRecovery && existingCaller.active !== true) || existingCaller.current_phase !== "handoff")
			throw new StateCommandError(2, "deep-interview execution handoff requires active handoff phase");
		if (existingCaller.version !== WORKFLOW_STATE_VERSION)
			throw new StateCommandError(
				2,
				"deep-interview execution handoff requires current deep-interview state version",
			);
		const receipt = isPlainObject(existingCaller.receipt) ? existingCaller.receipt : undefined;
		const checksum = isPlainObject(receipt?.content_sha256) ? receipt.content_sha256 : undefined;
		if (
			checksum?.algorithm !== "sha256" ||
			typeof checksum?.value !== "string" ||
			checksum.value.length !== 64 ||
			!(await isSamePathIdentity(checksum.covered_path, callerPath))
		)
			throw new StateCommandError(2, "deep-interview execution handoff requires checksummed canonical state");
		const integrityWarning = await warnAndAuditOutOfBandIfNeeded(cwd, sessionId, callerPath, "deep-interview");
		if (integrityWarning)
			throw new StateCommandError(2, `${integrityWarning}; execution handoff refuses tampered mode-state`);
	}
	if (caller === "ralplan" && (await hasDurableRalplanPlanningStuck(cwd, sessionId, existingCaller)))
		throw new StateCommandError(2, "planning-stuck Ralplan is terminal and cannot hand off");
	if (caller === "ralplan" && existingCaller.execution_boundary !== undefined) {
		const executionBoundary = parseRalplanExecutionBoundary(existingCaller.execution_boundary);
		if (!executionBoundary) throw new StateCommandError(2, "Ralplan execution boundary is invalid");
		if (executionBoundary === "plan-only") {
			throw new StateCommandError(2, "Ralplan plan-only execution boundary forbids all workflow handoffs");
		}
	}
	let ralplanExecutionFinal: VerifiedRalplanFinalEvidence | undefined;
	let requiresOrdinaryApproval = false;
	if (caller === "ralplan" && callee === "ultragoal") {
		ralplanExecutionFinal = await verifiedRalplanFinalEvidence(cwd, sessionId, existingCaller);
		if (!ralplanExecutionFinal)
			throw new StateCommandError(2, "Ralplan execution handoff requires non-stuck verified final plan evidence");
		requiresOrdinaryApproval =
			(await executionApprovalLineage(cwd, sessionId, "ralplan")) === "ordinary" &&
			!(await hasSanctionedRalplanFinalAdmission(cwd, sessionId, existingCaller));
		if (requiresOrdinaryApproval && !exactRecovery)
			await assertNonCrystalApprovalCurrent(cwd, sessionId, "ralplan", "consumed");
	}
	if (callee === "ultragoal" && caller !== "deep-interview")
		await assertDeepInterviewExecutionLineage(cwd, sessionId, caller, existingCaller);

	let handoffAt = nowIso();
	let mutationId = `${caller}:handoff:${callee}:${handoffAt}`;
	let callerReceipt = buildWorkflowStateReceipt({
		cwd,
		skill: caller,
		owner: "gjc-state-cli",
		command: `gjc state ${caller} handoff --to ${callee}`,
		sessionId,
		nowIso: handoffAt,
		mutationId,
	});
	callerReceipt.forced = forced;
	const normalizedCaller =
		caller === "deep-interview"
			? (normalizeDeepInterviewEnvelope(migrateWorkflowState(existingCaller, caller).state) as Record<
					string,
					unknown
				>)
			: migrateWorkflowState(existingCaller, caller).state;
	if (caller === "deep-interview" && callee === "ultragoal" && !isPlainObject(existingCaller.state))
		throw new StateCommandError(2, "deep-interview execution handoff requires normalized inner state");
	if (caller === "deep-interview" && !calleeIsWorkflow)
		throw new StateCommandError(2, "deep-interview handoff requires a canonical GJC workflow skill");
	if (caller === "deep-interview")
		await assertDeepInterviewHandoffReady(normalizedCaller, {
			cwd,
			sessionId,
			statePath: callerPath,
			requireExecutionApproval: callee === "ultragoal",
		});

	// Runtime callees have no native mode-state to clear later, so do not
	// persist them as active-state entries; the prompt observer tracks them
	// in memory the same way direct `/skill:<runtime>` invocation does.
	if (!calleeIsWorkflow) {
		const mergedCallerState: Record<string, unknown> = {
			...normalizedCaller,
			skill: caller,
			version: WORKFLOW_STATE_VERSION,
			active: false,
			current_phase: "handoff",
			handoff_to: callee,
			handoff_at: handoffAt,
			updated_at: handoffAt,
			receipt: callerReceipt,
		};
		await beginWorkflowTransactionJournal({
			cwd,
			sessionId,
			mutationId,
			caller,
			paths: [callerPath, activeStateFile(cwd, sessionId)],
		});
		const callerWrite = await writeJsonAtomic(cwd, callerPath, mergedCallerState, "handoff", {
			sessionId,
			skill: caller,
			mutationId,
			force: forced,
			fromPhase: typeof existingCaller.current_phase === "string" ? existingCaller.current_phase : undefined,
			toPhase: "handoff",
			lockHeld: options.callerLockHeld,
		});
		await updateWorkflowTransactionJournal(cwd, sessionId, mutationId, { steps: ["caller-mode-state"] });
		if (callerWrite.warning) emitStateWarning(callerWrite.warning);
		const stampedCallerReceipt = isPlainObject(callerWrite.stamped.receipt) ? callerWrite.stamped.receipt : {};
		await syncSkillActiveState({
			cwd,
			skill: caller,
			active: false,
			phase: "handoff",
			sessionId,
			threadId,
			turnId,
			source: "gjc-state-cli",
			hud: buildHudForMode(caller, mergedCallerState),
			handoff_to: callee,
			handoff_at: handoffAt,
			receipt: callerReceipt,
		});
		await updateWorkflowTransactionJournal(cwd, sessionId, mutationId, {
			steps: ["caller-mode-state", "active-state"],
		});
		await completeWorkflowTransactionJournal(cwd, sessionId, mutationId);
		await touchStateActivityMarker(cwd, sessionId, callerPath);
		return {
			status: 0,
			stdout: renderCliWriteReceipt({
				ok: true,
				from: caller,
				to: callee,
				handoff_at: handoffAt,
				phases: {
					from: mergedCallerState.current_phase,
				},
				receipts: {
					from: {
						mutation_id: stampedCallerReceipt.mutation_id,
						status: stampedCallerReceipt.status,
						content_sha256: stampedCallerReceipt.content_sha256,
					},
				},
				paths: {
					from: callerPath,
					active_state: activeStateFile(cwd, sessionId),
				},
			}),
			...(callerWrite.warning ? { stderr: `${callerWrite.warning}\n` } : {}),
		};
	}

	if (!calleePath) {
		throw new StateCommandError(2, `gjc state handoff failed to resolve workflow callee path for ${callee}`);
	}
	const workflowCallee = canonicalWorkflowSkill(callee);
	if (!workflowCallee)
		throw new StateCommandError(2, `gjc state handoff failed to resolve workflow callee path for ${callee}`);
	if (!options.calleeLockHeld) {
		return withWorkflowStateLock(
			calleePath,
			() => handleHandoffUnlocked(args, cwd, resolved, { ...options, calleeLockHeld: true }),
			{ cwd },
		);
	}
	const calleeRead = await readExistingStateForMutation(calleePath);
	if (calleeRead.kind === "valid")
		assertScopedWorkflowEnvelope(calleeRead.value, workflowCallee, sessionId, `handoff to ${workflowCallee}`);
	const callerReceiptForRetry = isPlainObject(existingCaller.receipt) ? existingCaller.receipt : undefined;
	const retryMutationId =
		callerReceiptForRetry && typeof callerReceiptForRetry.mutation_id === "string"
			? callerReceiptForRetry.mutation_id
			: undefined;
	let retryJournal: WorkflowTransactionJournal | undefined;
	if (exactRecovery && retryMutationId) {
		try {
			retryJournal = await readWorkflowTransactionJournal(cwd, sessionId, retryMutationId);
		} catch (error) {
			throw new StateCommandError(
				2,
				`handoff recovery journal is unreadable: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	if (calleeRead.kind === "corrupt" && !forced) {
		throw new StateCommandError(
			2,
			`existing state for ${callee} is corrupt or tampered (${calleeRead.error}); use --force to overwrite`,
		);
	}
	if (callee === "ultragoal" && calleeRead.kind === "valid") {
		const calleeVersion = calleeRead.value.version;
		if (
			calleeVersion !== undefined &&
			(!Number.isSafeInteger(calleeVersion) ||
				(calleeVersion as number) < 1 ||
				(calleeVersion as number) > WORKFLOW_STATE_VERSION)
		)
			throw new StateCommandError(2, "execution handoff requires current ultragoal state version");
	}
	const activePath = activeStateFile(cwd, sessionId);
	let pendingCalleeRecovery: { journal: Record<string, unknown>; mutationId: string; handoffAt: string } | undefined;
	let pendingRecoveryForced = forced;
	if (!exactRecovery && existingCaller.active === true && calleeRead.kind === "valid") {
		pendingCalleeRecovery = await findPendingHandoffRecovery({
			cwd,
			sessionId,
			caller,
			callee: workflowCallee,
			callerPath,
			calleePath,
			activePath,
			calleeState: calleeRead.value,
		});
		if (pendingCalleeRecovery) {
			handoffAt = pendingCalleeRecovery.handoffAt;
			mutationId = pendingCalleeRecovery.mutationId;
			callerReceipt = buildWorkflowStateReceipt({
				cwd,
				skill: caller,
				owner: "gjc-state-cli",
				command: `gjc state ${caller} handoff --to ${callee}`,
				sessionId,
				nowIso: handoffAt,
				mutationId,
			});
			const recoveredCalleeReceipt = persistedWorkflowReceipt(calleeRead.value.receipt, workflowCallee);
			pendingRecoveryForced = recoveredCalleeReceipt?.forced === true;
			callerReceipt.forced = pendingRecoveryForced;
		}
	}
	if (exactRecovery) {
		if (calleeRead.kind !== "valid")
			throw new StateCommandError(2, "completed handoff retry cannot recover a missing callee state");
		await assertHandoffRecoveryEnvelopeIntegrity(cwd, sessionId, callerPath, caller, existingCaller, "caller");
		await assertHandoffRecoveryEnvelopeIntegrity(
			cwd,
			sessionId,
			calleePath,
			workflowCallee,
			calleeRead.value,
			"callee",
		);
		const retryAt = typeof existingCaller.handoff_at === "string" ? existingCaller.handoff_at.trim() : undefined;
		if (!retryAt || !retryMutationId || retryMutationId !== `${caller}:handoff:${callee}:${retryAt}`)
			throw new StateCommandError(2, "handoff retry lacks durable transition identity");
		if (
			!(await handoffReceiptMatches(
				callerReceiptForRetry,
				caller,
				callerPath,
				activePath,
				retryMutationId,
				retryAt,
			)) ||
			calleeRead.value.handoff_from !== caller ||
			calleeRead.value.handoff_at !== retryAt ||
			calleeRead.value.active === false
		)
			throw new StateCommandError(2, "handoff retry cannot authenticate the persisted caller/callee state");
		if (retryJournal) {
			if (retryJournal.status !== "pending" && retryJournal.status !== "committed")
				throw new StateCommandError(2, "handoff recovery journal has unsupported status");
			if (
				retryJournal.mutation_id !== retryMutationId ||
				!(await handoffJournalPathsMatch(
					retryJournal as unknown as Record<string, unknown>,
					callerPath,
					calleePath,
					activePath,
				))
			)
				throw new StateCommandError(2, "handoff recovery journal identity mismatch");
		}
		const retryCalleeState = calleeRead.value;
		// Only the matching persisted pair may validate consumed consent against an inactive final.
		if (requiresOrdinaryApproval) {
			if (
				retryCalleeState.active !== true ||
				!(await handoffReceiptMatches(
					retryCalleeState.receipt,
					workflowCallee,
					calleePath,
					activePath,
					retryMutationId,
					retryAt,
				))
			)
				throw new StateCommandError(2, "handoff retry cannot authenticate the persisted callee receipt");
			await assertNonCrystalApprovalCurrent(cwd, sessionId, "ralplan", "consumed", retryMutationId);
		}
		// Apply return cleanup for backward handoff (UG->RP) to clear reverse edge,
		// matching the main path logic to prevent cycle detection errors on re-entry.
		const needsReturnCleanup =
			caller === "ultragoal" &&
			workflowCallee === "ralplan" &&
			(Object.hasOwn(existingCaller, "handoff_from") || Object.hasOwn(existingCaller, "upstream_handoff_at"));
		const normalizedExistingCaller = needsReturnCleanup
			? normalizeUltragoalRalplanReturnLineage(existingCaller)
			: existingCaller;
		await syncHandoffRetryProjection({
			cwd,
			sessionId,
			caller,
			callee: workflowCallee,
			callerPath,
			calleePath,
			callerState: normalizedExistingCaller,
			calleeState: retryCalleeState,
			threadId,
			turnId,
			handoffAt: retryAt,
		});
		// A canonical write advances the revision and appends an audit entry even on an exact retry.
		if (needsReturnCleanup) {
			const callerReceiptForWrite = isPlainObject(normalizedExistingCaller.receipt)
				? normalizedExistingCaller.receipt
				: undefined;
			const mergedNormalizedCaller: Record<string, unknown> = {
				...normalizedExistingCaller,
				skill: caller,
				version: WORKFLOW_STATE_VERSION,
				active: normalizedExistingCaller.active,
				current_phase: normalizedExistingCaller.current_phase,
				handoff_to: normalizedExistingCaller.handoff_to,
				handoff_at: retryAt,
				updated_at: retryAt,
				...(callerReceiptForWrite ? { receipt: callerReceiptForWrite } : {}),
			};
			await writeJsonAtomic(cwd, callerPath, mergedNormalizedCaller, "handoff", {
				sessionId,
				skill: caller,
				mutationId: retryMutationId,
				force: callerReceiptForRetry?.forced === true,
				fromPhase: typeof existingCaller.current_phase === "string" ? existingCaller.current_phase : undefined,
				toPhase:
					typeof normalizedExistingCaller.current_phase === "string"
						? normalizedExistingCaller.current_phase
						: undefined,
				lockHeld: options.callerLockHeld,
			});
			if (retryJournal && retryJournal.status === "pending") {
				const journalSteps = new Set(
					(retryJournal.steps ?? []).filter((step): step is string => typeof step === "string"),
				);
				if (!journalSteps.has("caller-mode-state")) {
					journalSteps.add("caller-mode-state");
					await updateWorkflowTransactionJournal(cwd, sessionId, retryMutationId, { steps: [...journalSteps] });
				}
			}
		}
		if (retryJournal?.status === "pending") {
			const steps = new Set((retryJournal.steps ?? []).filter((step): step is string => typeof step === "string"));
			steps.add("callee-mode-state");
			steps.add("caller-mode-state");
			steps.add("active-state");
			await updateWorkflowTransactionJournal(cwd, sessionId, retryMutationId, { steps: [...steps] });
			if (caller === "deep-interview") {
				const auditOptions: HandoffAuditOptions = {
					cwd,
					sessionId,
					caller,
					callee: workflowCallee,
					callerPath,
					calleePath,
					activePath,
					mutationId: retryMutationId,
					handoffAt: retryAt,
					fromPhase: undefined,
					callerState: existingCaller,
					calleeState: retryCalleeState,
					forced: callerReceiptForRetry?.forced === true,
				};
				const indexPresent = await hasAuditedDeepInterviewHandoff(cwd, sessionId, workflowCallee, {
					handoffAt: retryAt,
					indexOnly: true,
				});
				const persistSteps = () =>
					updateWorkflowTransactionJournal(cwd, sessionId, retryMutationId, { steps: [...steps] });
				if (!indexPresent) {
					const entry = buildHandoffAuditEntry(auditOptions);
					await writeHandoffAuditIndex(auditOptions, entry);
					steps.add("handoff-index");
					await persistSteps();
					if (!steps.has("handoff-audit")) {
						await appendAuditEntry(cwd, sessionId, entry);
						steps.add("handoff-audit");
						await persistSteps();
					}
				} else if (!steps.has("handoff-index")) {
					steps.add("handoff-index");
					await persistSteps();
				}
			}
			await completeWorkflowTransactionJournal(cwd, sessionId, retryMutationId);
		}
		await touchStateActivityMarker(cwd, sessionId, callerPath);
		return {
			status: 0,
			stdout: renderCliWriteReceipt({
				ok: true,
				from: caller,
				to: callee,
				handoff_at: retryAt,
				phases: {
					from: "handoff",
					to:
						typeof retryCalleeState.current_phase === "string"
							? retryCalleeState.current_phase
							: initialPhaseForSkill(workflowCallee),
				},
				paths: { from: callerPath, to: calleePath, active_state: activePath },
			}),
		};
	}
	if (pendingCalleeRecovery) {
		if (calleeRead.kind !== "valid")
			throw new StateCommandError(2, "handoff recovery cannot proceed without persisted callee state");
		await assertHandoffRecoveryEnvelopeIntegrity(cwd, sessionId, callerPath, caller, existingCaller, "caller");
		await assertHandoffRecoveryEnvelopeIntegrity(
			cwd,
			sessionId,
			calleePath,
			workflowCallee,
			calleeRead.value,
			"callee",
		);
		const recoveryCalleeState = calleeRead.value;
		const recoveryCallerState: Record<string, unknown> = {
			...normalizedCaller,
			skill: caller,
			version: WORKFLOW_STATE_VERSION,
			active: false,
			current_phase: "handoff",
			handoff_to: callee,
			...(typeof normalizedCaller.handoff_from === "string" && typeof normalizedCaller.handoff_at === "string"
				? { upstream_handoff_at: normalizedCaller.upstream_handoff_at ?? normalizedCaller.handoff_at }
				: {}),
			...(ralplanExecutionFinal
				? {
						final_admission_phase_transition: {
							run_id: ralplanExecutionFinal.runId,
							final_path: ralplanExecutionFinal.finalPath,
							final_sha256: ralplanExecutionFinal.finalSha256,
							auto_handoff_sha256: createHash("sha256")
								.update(JSON.stringify(normalizedCaller.auto_handoff ?? null))
								.digest("hex"),
						},
					}
				: {}),
			handoff_at: handoffAt,
			updated_at: handoffAt,
			receipt: callerReceipt,
		};
		// Match the normal handoff's reverse-edge cleanup in both directions.
		if (
			(caller === "ultragoal" && workflowCallee === "ralplan") ||
			(caller === "ralplan" && workflowCallee === "ultragoal" && recoveryCallerState.handoff_from === "ultragoal")
		) {
			delete recoveryCallerState.handoff_from;
			delete recoveryCallerState.upstream_handoff_at;
		}
		const callerWrite = await writeJsonAtomic(cwd, callerPath, recoveryCallerState, "handoff", {
			sessionId,
			skill: caller,
			mutationId,
			force: pendingRecoveryForced,
			fromPhase: typeof existingCaller.current_phase === "string" ? existingCaller.current_phase : undefined,
			toPhase: "handoff",
			lockHeld: options.callerLockHeld,
		});
		await updateWorkflowTransactionJournal(cwd, sessionId, mutationId, {
			steps: ["callee-mode-state", "caller-mode-state"],
		});
		await syncHandoffRetryProjection({
			cwd,
			sessionId,
			caller,
			callee: workflowCallee,
			callerPath,
			calleePath,
			callerState: callerWrite.stamped,
			calleeState: recoveryCalleeState,
			threadId,
			turnId,
			handoffAt,
		});
		await updateWorkflowTransactionJournal(cwd, sessionId, mutationId, {
			steps: ["callee-mode-state", "caller-mode-state", "active-state"],
		});
		const recoveryAuditOptions: HandoffAuditOptions = {
			cwd,
			sessionId,
			caller,
			callee: workflowCallee,
			callerPath,
			calleePath,
			activePath,
			mutationId,
			handoffAt,
			fromPhase: typeof existingCaller.current_phase === "string" ? existingCaller.current_phase : undefined,
			callerState: callerWrite.stamped,
			calleeState: recoveryCalleeState,
			forced: pendingRecoveryForced,
		};
		await appendHandoffAudit(recoveryAuditOptions, {
			afterIndex: () =>
				updateWorkflowTransactionJournal(cwd, sessionId, mutationId, {
					steps: ["callee-mode-state", "caller-mode-state", "active-state", "handoff-index"],
				}),
			afterAudit: () =>
				updateWorkflowTransactionJournal(cwd, sessionId, mutationId, {
					steps: ["callee-mode-state", "caller-mode-state", "active-state", "handoff-index", "handoff-audit"],
				}),
		});
		await completeWorkflowTransactionJournal(cwd, sessionId, mutationId);
		await touchStateActivityMarker(cwd, sessionId, callerPath);
		return {
			status: 0,
			stdout: renderCliWriteReceipt({
				ok: true,
				from: caller,
				to: callee,
				handoff_at: handoffAt,
				phases: {
					from: "handoff",
					to:
						typeof recoveryCalleeState.current_phase === "string"
							? recoveryCalleeState.current_phase
							: initialPhaseForSkill(workflowCallee),
				},
				paths: { from: callerPath, to: calleePath, active_state: activePath },
			}),
		};
	}
	const existingCallee = calleeRead.kind === "valid" ? calleeRead.value : {};
	const calleeReceipt = buildWorkflowStateReceipt({
		cwd,
		skill: workflowCallee,
		owner: "gjc-state-cli",
		command: `gjc state ${caller} handoff --to ${callee}`,
		sessionId,
		nowIso: handoffAt,
		mutationId,
	});
	calleeReceipt.forced = forced;

	const calleeInitial = initialPhaseForSkill(workflowCallee);
	const retiredRalplan =
		workflowCallee === "ralplan" &&
		(ralplanClearSourceDigest(existingCallee) !== undefined ||
			(await hasLegacyRalplanClearReceipt(existingCallee, calleePath, activePath, sessionId)));
	if (
		workflowCallee === "ralplan" &&
		!retiredRalplan &&
		existingCallee.active === false &&
		existingCallee.current_phase === "complete" &&
		existingCallee.run_id !== undefined
	) {
		throw new StateCommandError(2, "handoff cannot reuse an inactive complete Ralplan run without a verified clear");
	}
	const normalizedCallee =
		workflowCallee === "deep-interview"
			? (normalizeDeepInterviewEnvelope(migrateWorkflowState(existingCallee, workflowCallee).state) as Record<
					string,
					unknown
				>)
			: migrateWorkflowState(existingCallee, workflowCallee).state;
	// When a workflow that was previously a caller (had handoff_from) is handed off to again,
	// clear the old reverse edge so cycle detection works for re-entry. This handles both
	// backward handoff and same-run re-entry scenarios (e.g., RP->UG->RP->UG).
	const mergedCalleeState: Record<string, unknown> = {
		// A verified clear ended that Ralplan run. Do not carry its state into a fresh handoff.
		...(retiredRalplan ? {} : normalizedCallee),
		skill: workflowCallee,
		version: WORKFLOW_STATE_VERSION,
		active: true,
		current_phase: calleeInitial,
		handoff_from: caller,
		handoff_at: handoffAt,
		updated_at: handoffAt,
		receipt: calleeReceipt,
	};
	const ralplanGeneration = workflowCallee === "ralplan" ? randomUUID() : undefined;
	if (workflowCallee === "ralplan" && ralplanHandoffBoundary) {
		if (!retiredRalplan && existingCallee.execution_boundary !== undefined) {
			const existingBoundary = parseRalplanExecutionBoundary(existingCallee.execution_boundary);
			if (!existingBoundary) throw new StateCommandError(2, "existing Ralplan execution boundary is invalid");
			if (existingBoundary !== ralplanHandoffBoundary) {
				throw new StateCommandError(
					2,
					`Ralplan execution boundary "${existingBoundary}" conflicts with the selected "${ralplanHandoffBoundary}" boundary`,
				);
			}
		}
		mergedCalleeState.execution_boundary = ralplanHandoffBoundary;
		mergedCalleeState[RALPLAN_HANDOFF_BOUNDARY_FIELD] = ralplanHandoffBoundary;
	}
	if (ralplanGeneration) {
		mergedCalleeState.ralplan_generation = ralplanGeneration;
		delete mergedCalleeState.ralplan_clear_from_sha256;
		if (retiredRalplan) {
			await seedRalplanAfterRetirement(cwd, existingCallee, mergedCalleeState, ralplanGeneration);
			await reserveRalplanRunDirectory(cwd, sessionId, ralplanGeneration, false);
		} else {
			await reserveRalplanModeRun(cwd, sessionId, existingCallee, mergedCalleeState);
		}
	}
	if (workflowCallee === "ultragoal") {
		// Retirement takes the plan lock before this mode lock. Read the atomic
		// marker without taking the plan lock: the mode clear may not have landed yet.
		const plan = await readUltragoalPlanSnapshot(cwd, sessionId);
		bindUltragoalPlanningToCompletedPlan(mergedCalleeState, plan);
		const retiredClear = existingCallee.ultragoal_retirement_from !== undefined;
		const archivedPlan = plan?.plan.supersededPlanSha256;
		if (retiredClear || archivedPlan) {
			// A new handoff does not adopt the archive or its interrupted-clear authority.
			discardUltragoalPlanProjection(mergedCalleeState);
			delete mergedCalleeState.ultragoal_retirement_from;
		}
	}
	// Explicitly clear handoff_from and upstream_handoff_at from previous caller state
	// to prevent cycle detection errors on same-run re-entry
	delete mergedCalleeState.upstream_handoff_at;
	if (sessionId && typeof mergedCalleeState.session_id !== "string") {
		mergedCalleeState.session_id = sessionId;
	}
	const mergedCallerState: Record<string, unknown> = {
		...normalizedCaller,
		skill: caller,
		version: WORKFLOW_STATE_VERSION,
		active: false,
		current_phase: "handoff",
		handoff_to: callee,
		...(typeof normalizedCaller.handoff_from === "string" && typeof normalizedCaller.handoff_at === "string"
			? { upstream_handoff_at: normalizedCaller.upstream_handoff_at ?? normalizedCaller.handoff_at }
			: {}),
		...(ralplanExecutionFinal
			? {
					final_admission_phase_transition: {
						run_id: ralplanExecutionFinal.runId,
						final_path: ralplanExecutionFinal.finalPath,
						final_sha256: ralplanExecutionFinal.finalSha256,
						auto_handoff_sha256: createHash("sha256")
							.update(JSON.stringify(normalizedCaller.auto_handoff ?? null))
							.digest("hex"),
					},
				}
			: {}),
		handoff_at: handoffAt,
		updated_at: handoffAt,
		receipt: callerReceipt,
	};
	// Clear reverse edge for backward handoff (ultragoal->ralplan) to prevent cycle detection.
	// For forward handoffs (e.g., DI->RP->UG), preserve lineage UNLESS the caller previously
	// returned from a handoff (has stale handoff_from). Same-run re-entry after return
	// (e.g., RP->UG->RP->UG) must clear the stale return edge to avoid cycle validation errors.
	if (caller === "ultragoal" && workflowCallee === "ralplan") {
		delete mergedCallerState.handoff_from;
		delete mergedCallerState.upstream_handoff_at;
	} else if (
		caller === "ralplan" &&
		workflowCallee === "ultragoal" &&
		mergedCallerState.handoff_from === "ultragoal"
	) {
		// When RP handoffs to UG after returning from UG, clear the stale return edge.
		// This prevents cycle detection during same-run re-entry scenarios.
		// Only clear if the reverse edge is specifically from ultragoal (not from DI or other sources).
		delete mergedCallerState.handoff_from;
		delete mergedCallerState.upstream_handoff_at;
	}

	await beginWorkflowTransactionJournal({
		cwd,
		sessionId,
		mutationId,
		caller,
		callee: workflowCallee,
		paths: [calleePath, callerPath, activeStateFile(cwd, sessionId)],
	});

	// Atomic write order (architecture blocker AR-3): mode-state files first,
	// then a single atomic active-state mutation per file (session before root)
	// via applyHandoffToActiveState. The single-write transaction prevents the
	// HUD from observing a window where neither caller nor callee is active,
	// and write order keeps the session-scoped source of truth ahead of the
	// root aggregate. strict:true on the active-state read tolerates ENOENT
	// only; corrupt JSON / IO failures propagate as non-zero CLI status.
	const calleeWrite = await writeJsonAtomic(cwd, calleePath, mergedCalleeState, "handoff", {
		sessionId,
		skill: workflowCallee,
		mutationId,
		force: forced,
		fromPhase: typeof existingCallee.current_phase === "string" ? existingCallee.current_phase : undefined,
		toPhase: calleeInitial,
		lockHeld: options.calleeLockHeld,
	});
	await updateWorkflowTransactionJournal(cwd, sessionId, mutationId, { steps: ["callee-mode-state"] });
	if (process.env.GJC_STATE_HANDOFF_FAIL_AFTER_CALLEE === mutationId) {
		throw new StateCommandError(1, `injected handoff failure after callee write for ${mutationId}`);
	}
	const callerWrite = await writeJsonAtomic(cwd, callerPath, mergedCallerState, "handoff", {
		sessionId,
		skill: caller,
		mutationId,
		force: forced,
		fromPhase: typeof existingCaller.current_phase === "string" ? existingCaller.current_phase : undefined,
		toPhase: "handoff",
		lockHeld: options.callerLockHeld,
	});
	await updateWorkflowTransactionJournal(cwd, sessionId, mutationId, {
		steps: ["callee-mode-state", "caller-mode-state"],
	});
	const warnings = [calleeWrite.warning, callerWrite.warning].filter(
		(warning): warning is string => typeof warning === "string",
	);
	const stampedCallerReceipt = isPlainObject(callerWrite.stamped.receipt) ? callerWrite.stamped.receipt : {};
	const stampedCalleeReceipt = isPlainObject(calleeWrite.stamped.receipt) ? calleeWrite.stamped.receipt : {};
	for (const warning of warnings) emitStateWarning(warning);
	if (process.env.GJC_STATE_HANDOFF_FAIL_AFTER_CALLER === mutationId) {
		throw new StateCommandError(1, `injected handoff failure after caller write for ${mutationId}`);
	}
	await applyHandoffToActiveState({
		cwd,
		nowIso: handoffAt,
		strict: true,
		caller: {
			cwd,
			skill: caller,
			active: false,
			phase: "handoff",
			sessionId,
			threadId,
			turnId,
			source: "gjc-state-cli",
			hud: buildHudForMode(caller, mergedCallerState),
			handoff_to: callee,
			handoff_at: handoffAt,
			receipt: callerReceipt,
		},
		callee: {
			cwd,
			skill: workflowCallee,
			active: true,
			phase: calleeInitial,
			sessionId,
			threadId,
			turnId,
			source: "gjc-state-cli",
			hud: buildHudForMode(workflowCallee, mergedCalleeState),
			handoff_from: caller,
			handoff_at: handoffAt,
			receipt: calleeReceipt,
			ralplanGeneration,
		},
	});
	await updateWorkflowTransactionJournal(cwd, sessionId, mutationId, {
		steps: ["callee-mode-state", "caller-mode-state", "active-state"],
	});
	const handoffAuditOptions: HandoffAuditOptions = {
		cwd,
		sessionId,
		caller,
		callee: workflowCallee,
		callerPath,
		calleePath,
		activePath,
		mutationId,
		handoffAt,
		fromPhase: typeof existingCaller.current_phase === "string" ? existingCaller.current_phase : undefined,
		callerState: callerWrite.stamped,
		calleeState: calleeWrite.stamped,
		forced,
	};
	await appendHandoffAudit(handoffAuditOptions, {
		afterIndex: () =>
			updateWorkflowTransactionJournal(cwd, sessionId, mutationId, {
				steps: ["callee-mode-state", "caller-mode-state", "active-state", "handoff-index"],
			}),
		afterAudit: () =>
			updateWorkflowTransactionJournal(cwd, sessionId, mutationId, {
				steps: ["callee-mode-state", "caller-mode-state", "active-state", "handoff-index", "handoff-audit"],
			}),
	});
	await completeWorkflowTransactionJournal(cwd, sessionId, mutationId);
	await touchStateActivityMarker(cwd, sessionId, callerPath);

	return {
		status: 0,
		stdout: renderCliWriteReceipt({
			ok: true,
			from: caller,
			to: callee,
			handoff_at: handoffAt,
			phases: {
				from: mergedCallerState.current_phase,
				to: mergedCalleeState.current_phase,
			},
			receipts: {
				from: {
					mutation_id: stampedCallerReceipt.mutation_id,
					status: stampedCallerReceipt.status,
					content_sha256: stampedCallerReceipt.content_sha256,
				},
				to: {
					mutation_id: stampedCalleeReceipt.mutation_id,
					status: stampedCalleeReceipt.status,
					content_sha256: stampedCalleeReceipt.content_sha256,
				},
			},
			paths: {
				from: callerPath,
				to: calleePath,
				active_state: activeStateFile(cwd, sessionId),
			},
		}),
		...(warnings.length ? { stderr: warnings.map(warning => `${warning}\n`).join("") } : {}),
	};
}

async function handleHandoff(args: readonly string[], cwd: string): Promise<StateCommandResult> {
	const resolved = await resolveHandoffSelectors(args, cwd);
	const { selectors, callerPath } = resolved;
	// Serialize concurrent handoffs on a dedicated sentinel lock, NOT on the
	// derived `skill-active-state.json` cache. The inner transaction
	// (applyHandoffToActiveState / syncSkillActiveState -> rebuildActiveSnapshot)
	// re-locks that cache file, and `withFileLock` is not reentrant: holding the
	// active-state lock here made the inner rebuild self-contend and fail after
	// all retries whenever `cwd === process.cwd()` (the real CLI case). Pass
	// `{ cwd }` so the sentinel resolves against the handoff cwd rather than
	// `process.cwd()`.
	const handoffLock = path.join(sessionStateDir(cwd, selectors.gjcSessionId), "handoff");
	const runHandoff = () =>
		withWorkflowStateLock(callerPath, () => handleHandoffUnlocked(args, cwd, resolved, { callerLockHeld: true }), {
			cwd,
		});
	return withWorkflowStateLock(
		handoffLock,
		() =>
			resolved.caller === "autoresearch"
				? withWorkflowStateLock(getAutoresearchPaths(cwd, selectors.gjcSessionId).missionPath, runHandoff, {
						cwd,
					})
				: runHandoff(),
		{ cwd },
	);
}

interface ExecutionApprovalAuditOptions {
	cwd: string;
	sessionId: string;
	statePath: string;
	approvalRecordPath?: string;
	questionId?: string;
	gateId?: string;
	target?: "ultragoal";
	answerHash?: string;
	approvedAt: string;
	mutationId: string;
	revision: number;
	receipt: WorkflowStateReceipt;
}

function buildExecutionApprovalAuditEntry(
	options: ExecutionApprovalAuditOptions,
): AuditEntry & Record<string, unknown> {
	return {
		ts: options.approvedAt,
		skill: "deep-interview",
		category: "state",
		verb: "approve-execution",
		owner: "gjc-state-cli",
		mutation_id: options.mutationId,
		from_phase: "handoff",
		to_phase: "handoff",
		forced: false,
		paths: [options.statePath],
		...(options.approvalRecordPath ? { approval_record_path: options.approvalRecordPath } : {}),
		...(options.questionId ? { question_id: options.questionId } : {}),
		...(options.gateId ? { gate_id: options.gateId } : {}),
		...(options.target ? { target: options.target } : {}),
		...(options.answerHash ? { answer_hash: options.answerHash } : {}),
		approved_at: options.approvedAt,
		state_path: options.statePath,
		state_revision: options.revision,
		receipt_state_revision: options.revision,
		receipt: options.receipt,
	} as AuditEntry & Record<string, unknown>;
}

function isSpecializedApprovalAuditLine(line: string, mutationId: string): boolean {
	if (!line.includes(mutationId) || !line.includes('"approve-execution"')) return false;
	try {
		const parsed: unknown = JSON.parse(line);
		return (
			isPlainObject(parsed) &&
			parsed.skill === "deep-interview" &&
			parsed.category === "state" &&
			parsed.verb === "approve-execution" &&
			parsed.mutation_id === mutationId &&
			typeof parsed.approved_at === "string" &&
			Number.isSafeInteger(parsed.receipt_state_revision)
		);
	} catch {
		return false;
	}
}

async function approvalAuditContainsMutation(filePath: string, mutationId: string): Promise<boolean> {
	const raw = await readBoundedIdentityText(filePath, 8 * 1024 * 1024, "execution approval recovery audit", {
		tail: true,
	});
	if (!raw) return false;
	return raw.split(/\r?\n/).some(line => isSpecializedApprovalAuditLine(line, mutationId));
}

async function approvalAuditContainsMutationAtOffset(
	filePath: string,
	mutationId: string,
	offset: number,
): Promise<boolean> {
	const raw = await readBoundedIdentityText(filePath, 128 * 1024, "execution approval recovery audit offset", {
		offset,
	});
	if (raw === undefined) return false;
	return isSpecializedApprovalAuditLine(raw.split(/\r?\n/, 1)[0] ?? "", mutationId);
}

async function appendExecutionApprovalAuditIdempotent(
	options: ExecutionApprovalAuditOptions,
	entry: AuditEntry & Record<string, unknown>,
	knownOffset?: number,
	beforeAppend?: (offset: number) => Promise<unknown>,
): Promise<number | undefined> {
	const filePath = auditPath(options.cwd, options.sessionId);
	return withWorkflowStateLock(
		filePath,
		async () => {
			if (
				knownOffset !== undefined &&
				Number.isSafeInteger(knownOffset) &&
				knownOffset >= 0 &&
				(await approvalAuditContainsMutationAtOffset(filePath, options.mutationId, knownOffset))
			)
				return knownOffset;
			if (knownOffset === undefined && (await approvalAuditContainsMutation(filePath, options.mutationId))) return;
			let appendedOffset: number | undefined;
			await appendAuditEntry(options.cwd, options.sessionId, entry, {
				lockHeld: true,
				beforeAppend: async offset => {
					appendedOffset = offset;
					await beforeAppend?.(offset);
				},
			});
			return appendedOffset;
		},
		{ cwd: options.cwd },
	);
}

async function writeExecutionApprovalIndex(
	options: ExecutionApprovalAuditOptions,
	entry: AuditEntry & Record<string, unknown>,
): Promise<void> {
	await writeArtifact(
		path.join(sessionStateDir(options.cwd, options.sessionId), "deep-interview-approval-audit.json"),
		`${JSON.stringify(entry)}\n`,
		{
			cwd: options.cwd,
			audit: {
				category: "artifact",
				verb: "write",
				owner: "gjc-state-cli",
				skill: "deep-interview",
				sessionId: options.sessionId,
				mutationId: options.mutationId,
			},
		},
	);
}

async function appendExecutionApprovalAudit(
	options: ExecutionApprovalAuditOptions,
	hooks: {
		afterIndex?: () => Promise<unknown>;
		beforeAudit?: (offset: number) => Promise<unknown>;
		afterAudit?: () => Promise<unknown>;
	} = {},
): Promise<void> {
	const entry = buildExecutionApprovalAuditEntry(options);
	const filePath = auditPath(options.cwd, options.sessionId);
	await withWorkflowStateLock(
		filePath,
		async () => {
			if (process.env.GJC_STATE_APPROVAL_FAIL_BEFORE_AUDIT === "1")
				await appendAuditEntry(options.cwd, options.sessionId, entry, {
					lockHeld: true,
					beforeAppend: async offset => {
						await hooks.beforeAudit?.(offset);
						throw new StateCommandError(1, "injected approval audit failure");
					},
				});
			else
				await appendAuditEntry(options.cwd, options.sessionId, entry, {
					lockHeld: true,
					beforeAppend: hooks.beforeAudit,
				});
		},
		{ cwd: options.cwd },
	);
	await writeExecutionApprovalIndex(options, entry);
	await hooks.afterIndex?.();
	await hooks.afterAudit?.();
}

async function handleApproveExecutionUnlocked(cwd: string, selectors: ResolvedSelectors): Promise<StateCommandResult> {
	if (
		(selectors.mode === "deep-interview" || selectors.mode === "ralplan") &&
		(await executionApprovalLineage(cwd, selectors.gjcSessionId, selectors.mode)) === "ordinary"
	)
		return consumeNonCrystalApprovalUnlocked(cwd, selectors.gjcSessionId, selectors.mode);
	if (selectors.mode !== "deep-interview")
		throw new StateCommandError(2, "approve-execution requires --mode deep-interview");
	const approvalRecordPath = deepInterviewExecutionApprovalRecordPath(cwd, selectors.gjcSessionId);
	return withWorkflowStateLock(
		approvalRecordPath,
		() => handleApproveExecutionRecordLocked(cwd, selectors, approvalRecordPath),
		{ cwd },
	);
}

async function handleApproveExecutionRecordLocked(
	cwd: string,
	selectors: ResolvedSelectors,
	approvalRecordPath: string,
): Promise<StateCommandResult> {
	if (selectors.mode !== "deep-interview")
		throw new StateCommandError(2, "approve-execution requires --mode deep-interview");
	const statePath = modeStateFile(cwd, "deep-interview", selectors.gjcSessionId);
	const current = await readExistingStateForMutation(statePath);
	if (current.kind !== "valid")
		throw new StateCommandError(2, "approve-execution requires valid active deep-interview state");
	assertScopedWorkflowEnvelope(current.value, "deep-interview", selectors.gjcSessionId, "approve-execution");
	const envelope = normalizeDeepInterviewEnvelope(current.value) as Record<string, unknown>;
	if (envelope.version !== WORKFLOW_STATE_VERSION)
		throw new StateCommandError(2, "approve-execution requires current deep-interview state version");
	const ralplanApproval =
		envelope.active === false &&
		envelope.handoff_to === "ralplan" &&
		typeof envelope.handoff_at === "string" &&
		(await hasAuditedDeepInterviewHandoff(cwd, selectors.gjcSessionId, "ralplan", {
			handoffAt: envelope.handoff_at,
		}));
	if (envelope.active !== true && !ralplanApproval)
		throw new StateCommandError(2, "approve-execution requires active or Ralplan-handed-off deep-interview state");
	if (envelope.current_phase !== "handoff")
		throw new StateCommandError(2, "approve-execution requires deep-interview current_phase handoff");
	const inner = isPlainObject(envelope.state) ? envelope.state : {};
	const crystal = requireReadyCanonicalCrystal(inner.crystal);
	const approvedAt = nowIso();
	const mutationId = `deep-interview:approve-execution:${approvedAt}`;
	const currentRevision = existingStateRevision(envelope);
	if (typeof currentRevision !== "number" || !Number.isSafeInteger(currentRevision) || currentRevision < 0)
		throw new StateCommandError(2, "approve-execution requires a valid deep-interview state revision");
	const approvalRevision = currentRevision + 1;
	const resolvedStatePath = path.resolve(statePath);
	const publicationReceipt = isPlainObject(envelope.receipt) ? envelope.receipt : undefined;
	const publicationChecksum = isPlainObject(publicationReceipt?.content_sha256)
		? publicationReceipt.content_sha256
		: undefined;
	if (
		inner.execution_approval !== "approved" &&
		((ralplanApproval
			? publicationReceipt?.owner !== "gjc-state-cli" ||
				publicationReceipt.command !== "gjc state deep-interview handoff --to ralplan"
			: publicationReceipt?.owner !== "gjc-runtime" ||
				publicationReceipt.command !== "gjc deep-interview crystallize") ||
			publicationChecksum?.algorithm !== "sha256" ||
			typeof publicationChecksum?.value !== "string" ||
			publicationChecksum.value.length !== 64 ||
			!(await isSamePathIdentity(publicationChecksum.covered_path, statePath)))
	)
		throw new StateCommandError(2, "approve-execution requires a canonically published Crystal receipt");
	const integrityWarning = await warnAndAuditOutOfBandIfNeeded(
		cwd,
		selectors.gjcSessionId,
		statePath,
		"deep-interview",
		{ mutationId },
	);
	if (integrityWarning) throw new StateCommandError(2, `${integrityWarning}; approval refuses tampered mode-state`);
	await assertDeepInterviewHandoffReady(envelope, {
		cwd,
		sessionId: selectors.gjcSessionId,
		statePath,
	});
	const existingReceipt = isPlainObject(inner.execution_approval_receipt)
		? inner.execution_approval_receipt
		: undefined;
	if (inner.execution_approval === "approved") {
		if (existingReceipt?.schema_version !== 1 || existingReceipt.method !== "explicit-state-action")
			throw new StateCommandError(2, "deep-interview execution approval lacks explicit provenance");
		if (typeof existingReceipt.mutation_id !== "string")
			throw new StateCommandError(2, "deep-interview execution approval lacks explicit provenance");
	}
	const approvalRecord = await readDeepInterviewExecutionApprovalRecord(approvalRecordPath);
	if (!approvalRecord)
		throw new StateCommandError(2, "approve-execution requires a user-origin execution approval record");
	const approvalProvenance = approvalRecord.answer_provenance;
	if (!isExecutionApprovalAnswerProvenance(approvalProvenance))
		throw new StateCommandError(2, "approve-execution requires authenticated human-origin approval provenance");
	await assertExecutionApprovalSpecIdentity(approvalRecord);
	await assertExecutionApprovalTranscriptBoundary(
		cwd,
		selectors.gjcSessionId,
		approvalRecord.transcript_path,
		approvalRecord.transcript_sha256,
		approvalRecord.transcript_boundary,
	);
	await assertRalplanApprovalRecordCurrent(cwd, selectors.gjcSessionId, approvalRecord);
	await assertExecutionApprovalRecordMatchesCurrentState(approvalRecord, {
		sessionId: selectors.gjcSessionId,
		statePath,
		envelope,
		crystal,
		recordRevision: inner.execution_approval === "approved" ? currentRevision - 1 : currentRevision,
		allowConsumed: inner.execution_approval === "approved",
	});
	if (inner.execution_approval !== "approved" && approvalRecord.status !== "pending")
		throw new StateCommandError(2, "approve-execution requires an unconsumed execution approval record");
	if (inner.execution_approval === "approved") {
		if (
			!existingReceipt ||
			typeof existingReceipt.mutation_id !== "string" ||
			typeof existingReceipt.approved_at !== "string" ||
			typeof existingReceipt.state_revision !== "number"
		)
			throw new StateCommandError(2, "deep-interview execution approval lacks explicit provenance");
		if (
			existingReceipt.question_id !== approvalRecord.question_id ||
			existingReceipt.gate_id !== approvalRecord.gate_id ||
			existingReceipt.answer_hash !== approvalRecord.answer_hash ||
			!(await isSamePathIdentity(existingReceipt.transcript_path, approvalRecord.transcript_path)) ||
			existingReceipt.transcript_sha256 !== approvalRecord.transcript_sha256 ||
			JSON.stringify(existingReceipt.transcript_boundary) !== JSON.stringify(approvalRecord.transcript_boundary) ||
			existingReceipt.answer_provenance !== approvalProvenance ||
			existingReceipt.target !== approvalRecord.target ||
			existingReceipt.approval_stage !== (approvalRecord.approval_stage ?? "deep-interview") ||
			!(await samePathIdentityOrBothAbsent(existingReceipt.ralplan_state_path, approvalRecord.ralplan_state_path)) ||
			existingReceipt.ralplan_state_revision !== approvalRecord.ralplan_state_revision ||
			existingReceipt.ralplan_run_id !== approvalRecord.ralplan_run_id ||
			!(await samePathIdentityOrBothAbsent(existingReceipt.ralplan_final_path, approvalRecord.ralplan_final_path)) ||
			existingReceipt.ralplan_final_sha256 !== approvalRecord.ralplan_final_sha256
		)
			throw new StateCommandError(2, "deep-interview execution approval recovery receipt identity mismatch");
		if (
			approvalRecord.status === "consumed" &&
			(approvalRecord.consumed_mutation_id !== existingReceipt.mutation_id ||
				approvalRecord.consumed_at !== existingReceipt.approved_at)
		)
			throw new StateCommandError(2, "deep-interview execution approval record provenance mismatch");
		const pendingJournal = await readWorkflowTransactionJournal(
			cwd,
			selectors.gjcSessionId,
			existingReceipt.mutation_id,
		);
		if (pendingJournal?.status !== "pending")
			throw new StateCommandError(2, "deep-interview execution approval record is already consumed");
		const persistedReceipt = persistedWorkflowReceipt(envelope.receipt, "deep-interview");
		const persistedRevision = existingStateRevision(envelope);
		const expectedJournalPaths = [resolvedStatePath, approvalRecordPath, auditPath(cwd, selectors.gjcSessionId)];
		let journalPathsMatch = pendingJournal.paths.length === expectedJournalPaths.length;
		for (const [index, value] of pendingJournal.paths.entries()) {
			if (!journalPathsMatch) break;
			journalPathsMatch = await isSamePathIdentity(value, expectedJournalPaths[index]!);
		}
		if (
			!persistedReceipt ||
			typeof persistedRevision !== "number" ||
			persistedRevision !== existingReceipt.state_revision ||
			persistedReceipt.mutation_id !== existingReceipt.mutation_id ||
			persistedReceipt.mutated_at !== existingReceipt.approved_at ||
			pendingJournal.mutation_id !== existingReceipt.mutation_id ||
			!journalPathsMatch
		)
			throw new StateCommandError(2, "pending execution approval recovery journal identity mismatch");
		const recoverySteps = new Set(pendingJournal.steps);
		if (approvalRecord.status === "pending") {
			const consumedRecord: DeepInterviewExecutionApprovalRecord = {
				...approvalRecord,
				status: "consumed",
				consumed_at: existingReceipt.approved_at as string,
				consumed_mutation_id: existingReceipt.mutation_id,
			};
			await writeDeepInterviewExecutionApprovalRecord(cwd, selectors.gjcSessionId, consumedRecord);
			recoverySteps.add("approval-record");
		}
		const approvalOptions: ExecutionApprovalAuditOptions = {
			cwd,
			sessionId: selectors.gjcSessionId,
			statePath: resolvedStatePath,
			approvalRecordPath: path.resolve(approvalRecordPath),
			questionId: approvalRecord.question_id,
			gateId: approvalRecord.gate_id,
			target: approvalRecord.target,
			answerHash: approvalRecord.answer_hash,
			approvedAt: existingReceipt.approved_at as string,
			mutationId: existingReceipt.mutation_id,
			revision: persistedRevision,
			receipt: persistedReceipt,
		};
		const indexed = await readBoundedIdentityText(
			path.join(sessionStateDir(cwd, selectors.gjcSessionId), "deep-interview-approval-audit.json"),
			64 * 1024,
			"deep-interview execution approval index",
		);
		const expectedApprovalEntry = buildExecutionApprovalAuditEntry(approvalOptions);
		let indexedMatches = false;
		if (indexed) {
			try {
				const parsed: unknown = JSON.parse(indexed);
				indexedMatches = isPlainObject(parsed) && JSON.stringify(parsed) === JSON.stringify(expectedApprovalEntry);
			} catch {}
		}
		let approvalAuditOffset = pendingJournal.approval_audit_offset;
		if (!recoverySteps.has("approval-audit")) {
			approvalAuditOffset = await appendExecutionApprovalAuditIdempotent(
				approvalOptions,
				expectedApprovalEntry,
				approvalAuditOffset,
				offset =>
					updateWorkflowTransactionJournal(cwd, selectors.gjcSessionId, approvalOptions.mutationId, {
						steps: [...recoverySteps],
						approval_audit_offset: offset,
					}),
			);
			recoverySteps.add("approval-audit");
		}
		if (!indexedMatches) await writeExecutionApprovalIndex(approvalOptions, expectedApprovalEntry);
		recoverySteps.add("approval-index");
		await updateWorkflowTransactionJournal(cwd, selectors.gjcSessionId, existingReceipt.mutation_id, {
			steps: [...recoverySteps],
			approval_audit_offset: approvalAuditOffset,
		});
		await completeWorkflowTransactionJournal(cwd, selectors.gjcSessionId, existingReceipt.mutation_id);
		await assertDeepInterviewHandoffReady(envelope, {
			cwd,
			sessionId: selectors.gjcSessionId,
			statePath,
			requireExecutionApproval: true,
		});
		return {
			status: 0,
			stdout: `${JSON.stringify({ skill: "deep-interview", execution_approval: "approved", state_path: statePath })}\n`,
		};
	}
	inner.execution_approval = "approved";
	inner.execution_approval_receipt = {
		schema_version: 1,
		method: "explicit-state-action",
		approved_at: approvedAt,
		mutation_id: mutationId,
		state_revision: approvalRevision,
		state_path: resolvedStatePath,
		spec_sha256: envelope.spec_sha256,
		crystal_spec_version: crystal.spec_version,
		crystal_source_digest: (crystal.source as Record<string, unknown>).digest,
		approval_record_path: path.resolve(approvalRecordPath),
		question_id: approvalRecord.question_id,
		gate_id: approvalRecord.gate_id,
		answer_hash: approvalRecord.answer_hash,
		transcript_path: approvalRecord.transcript_path,
		transcript_sha256: approvalRecord.transcript_sha256,
		transcript_boundary: approvalRecord.transcript_boundary,
		answer_provenance: approvalProvenance,
		target: approvalRecord.target,
		approval_stage: approvalRecord.approval_stage ?? "deep-interview",
		...(approvalRecord.approval_stage === "ralplan"
			? {
					ralplan_state_path: approvalRecord.ralplan_state_path,
					ralplan_state_revision: approvalRecord.ralplan_state_revision,
					ralplan_run_id: approvalRecord.ralplan_run_id,
					ralplan_final_path: approvalRecord.ralplan_final_path,
					ralplan_final_sha256: approvalRecord.ralplan_final_sha256,
				}
			: {}),
	};
	envelope.state = inner;
	envelope.updated_at = approvedAt;
	await beginWorkflowTransactionJournal({
		cwd,
		sessionId: selectors.gjcSessionId,
		mutationId,
		caller: "deep-interview",
		paths: [resolvedStatePath, path.resolve(approvalRecordPath), auditPath(cwd, selectors.gjcSessionId)],
	});
	const writeResult = await writeGuardedWorkflowEnvelopeAtomic(statePath, envelope, {
		cwd,
		policy: "source",
		lockHeld: true,
		receipt: {
			cwd,
			skill: "deep-interview",
			owner: "gjc-state-cli",
			command: "gjc state deep-interview approve-execution",
			sessionId: selectors.gjcSessionId,
			nowIso: approvedAt,
			mutationId,
			verb: "approve-execution",
			fromPhase: "handoff",
			toPhase: "handoff",
			forced: false,
		},
		audit: {
			category: "state",
			verb: "approve-execution",
			owner: "gjc-state-cli",
			sessionId: selectors.gjcSessionId,
			skill: "deep-interview",
			mutationId,
			fromPhase: "handoff",
			toPhase: "handoff",
			forced: false,
		},
	});
	if (!writeResult.written || !isPlainObject(writeResult.stamped))
		throw new StateCommandError(1, "approval writer did not return a stamped workflow envelope");
	const stampedApprovalReceipt = isPlainObject(writeResult.stamped.receipt) ? writeResult.stamped.receipt : undefined;
	if (!stampedApprovalReceipt)
		throw new StateCommandError(1, "approval writer did not return a stamped workflow receipt");
	await updateWorkflowTransactionJournal(cwd, selectors.gjcSessionId, mutationId, {
		steps: ["approval-state"],
	});
	const consumedApprovalRecord: DeepInterviewExecutionApprovalRecord = {
		...approvalRecord,
		status: "consumed",
		consumed_at: approvedAt,
		consumed_mutation_id: mutationId,
	};
	await writeDeepInterviewExecutionApprovalRecord(cwd, selectors.gjcSessionId, consumedApprovalRecord);
	await updateWorkflowTransactionJournal(cwd, selectors.gjcSessionId, mutationId, {
		steps: ["approval-state", "approval-record"],
	});
	const approvalAuditOptions: ExecutionApprovalAuditOptions = {
		cwd,
		sessionId: selectors.gjcSessionId,
		statePath: resolvedStatePath,
		approvalRecordPath: path.resolve(approvalRecordPath),
		questionId: approvalRecord.question_id,
		gateId: approvalRecord.gate_id,
		target: approvalRecord.target,
		answerHash: approvalRecord.answer_hash,
		approvedAt,
		mutationId,
		revision: writeResult.revision,
		receipt: persistedWorkflowReceipt(stampedApprovalReceipt, "deep-interview")!,
	};
	await appendExecutionApprovalAudit(approvalAuditOptions, {
		afterIndex: () =>
			updateWorkflowTransactionJournal(cwd, selectors.gjcSessionId, mutationId, {
				steps: ["approval-state", "approval-record", "approval-index"],
			}),
		beforeAudit: offset =>
			updateWorkflowTransactionJournal(cwd, selectors.gjcSessionId, mutationId, {
				steps: ["approval-state", "approval-record", "approval-index"],
				approval_audit_offset: offset,
			}),
		afterAudit: () =>
			updateWorkflowTransactionJournal(cwd, selectors.gjcSessionId, mutationId, {
				steps: ["approval-state", "approval-record", "approval-index", "approval-audit"],
			}),
	});
	await completeWorkflowTransactionJournal(cwd, selectors.gjcSessionId, mutationId);
	await syncSkillActiveState({
		cwd,
		skill: "deep-interview",
		active: true,
		phase: typeof envelope.current_phase === "string" ? envelope.current_phase : "handoff",
		sessionId: selectors.gjcSessionId,
		threadId: selectors.threadId,
		turnId: selectors.turnId,
		source: "gjc-state-cli",
		hud: buildHudForMode("deep-interview", envelope),
		sourceRevision: writeResult.revision,
	});
	await touchStateActivityMarker(cwd, selectors.gjcSessionId, statePath);
	return {
		status: 0,
		stdout: `${JSON.stringify({ skill: "deep-interview", execution_approval: "approved", state_path: statePath, mutation_id: mutationId })}\n`,
	};
}

async function handleApproveExecution(args: readonly string[], cwd: string): Promise<StateCommandResult> {
	const selectors = await resolveSelectors(args, cwd, "approve-execution");
	if (selectors.mode !== "deep-interview" && selectors.mode !== "ralplan")
		throw new StateCommandError(2, "approve-execution requires --mode deep-interview or ralplan");
	const statePath = modeStateFile(cwd, selectors.mode, selectors.gjcSessionId);
	return withWorkflowStateLock(statePath, () => handleApproveExecutionUnlocked(cwd, selectors), { cwd });
}

async function handleContract(args: readonly string[], cwd: string): Promise<StateCommandResult> {
	const { mode } = await resolveSelectors(args, cwd, "read");
	if (!mode) {
		throw new StateCommandError(2, "gjc state contract requires --mode <skill>, positional <skill>, or input.skill");
	}
	const payload = { skill: mode, contract: describeWorkflowStateContract(mode) };
	return {
		status: 0,
		stdout: hasFlag(args, "--json")
			? `${JSON.stringify(payload, null, 2)}\n`
			: renderContractMarkdown(mode, payload.contract),
	};
}

function parseNonNegativeIntegerFlag(args: readonly string[], flag: string): number | undefined {
	const value = flagValue(args, flag);
	if (value === undefined) return undefined;
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < 0) {
		throw new StateCommandError(2, `gjc state ${flag} requires a non-negative integer value`);
	}
	return parsed;
}

function statusFromFile(value: unknown): string | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	if (typeof record.status === "string") return record.status;
	if (record.receipt && typeof record.receipt === "object" && !Array.isArray(record.receipt)) {
		const receiptStatus = (record.receipt as Record<string, unknown>).status;
		if (typeof receiptStatus === "string") return receiptStatus;
	}
	return undefined;
}

interface RetentionCandidate {
	path: string;
	relativePath: string;
	category: string;
	mtimeMs: number;
	policy: { keep?: number; maxAgeDays?: number };
}

interface GcSummary {
	skill: CanonicalGjcWorkflowSkill | "all";
	dry_run: boolean;
	eligible: string[];
	pruned: string[];
	counts: Record<string, number>;
}

function categoryForStateRelativePath(relativePath: string): string | undefined {
	const normalized = relativePath.split(path.sep).join("/");
	if (normalized === "audit.jsonl") return undefined;
	if (normalized === SKILL_ACTIVE_STATE_FILE || normalized.endsWith(`/${SKILL_ACTIVE_STATE_FILE}`)) return undefined;
	if (normalized.startsWith("active/") || normalized.includes("/active/")) return undefined;
	if (/^[^/]+-state\.json$/.test(normalized) || false) return undefined;
	if (normalized.startsWith("artifacts/") || normalized.includes("/artifacts/")) return "artifact";
	if (
		normalized.startsWith("logs/") ||
		normalized.includes("/logs/") ||
		normalized.endsWith(".log") ||
		normalized.endsWith(".jsonl")
	)
		return "log";
	if (normalized.startsWith("reports/") || normalized.includes("/reports/")) return "report";
	if (normalized.startsWith("ledgers/") || normalized.includes("/ledgers/")) return "ledger";
	if (normalized.startsWith("agents/") || normalized.includes("/agents/")) return "agents";
	if (normalized.startsWith("force/") || normalized.includes("/force/")) return "force";
	if (
		normalized.startsWith("prune/") ||
		normalized.includes("/prune/") ||
		normalized.startsWith("delete/") ||
		normalized.includes("/delete/")
	)
		return "prune/delete";
	if (normalized.startsWith("transactions/") || normalized.includes("/transactions/")) return "prune/delete";
	return undefined;
}

async function collectRetentionCandidates(
	cwd: string,
	sessionId: string,
	skills: readonly CanonicalGjcWorkflowSkill[],
): Promise<RetentionCandidate[]> {
	const stateRoot = sessionStateDir(cwd, sessionId);
	const policies = new Map<string, { keep?: number; maxAgeDays?: number }>();
	for (const skill of skills) {
		for (const policy of getSkillManifest(skill).retention) {
			const existing = policies.get(policy.category);
			policies.set(policy.category, {
				keep: Math.max(existing?.keep ?? 0, policy.keep ?? 0) || undefined,
				maxAgeDays:
					existing?.maxAgeDays === undefined
						? policy.maxAgeDays
						: policy.maxAgeDays === undefined
							? existing.maxAgeDays
							: Math.max(existing.maxAgeDays, policy.maxAgeDays),
			});
		}
	}
	const candidates: RetentionCandidate[] = [];
	async function visit(dir: string): Promise<void> {
		let entries: string[];
		try {
			entries = await fs.readdir(dir);
		} catch (error) {
			const err = error as NodeJS.ErrnoException;
			if (err.code === "ENOENT") return;
			throw error;
		}
		for (const entry of entries) {
			const filePath = path.join(dir, entry);
			const stat = await fs.stat(filePath);
			if (stat.isDirectory()) {
				await visit(filePath);
				continue;
			}
			if (!stat.isFile()) continue;
			const relativePath = path.relative(stateRoot, filePath);
			const category = categoryForStateRelativePath(relativePath);
			if (!category) continue;
			const policy = policies.get(category);
			if (!policy) continue;
			candidates.push({ path: filePath, relativePath, category, mtimeMs: stat.mtimeMs, policy });
		}
	}
	await visit(stateRoot);
	return candidates;
}

function selectRetentionEligible(candidates: readonly RetentionCandidate[]): RetentionCandidate[] {
	const now = Date.now();
	const byCategory = new Map<string, RetentionCandidate[]>();
	for (const candidate of candidates) {
		const list = byCategory.get(candidate.category) ?? [];
		list.push(candidate);
		byCategory.set(candidate.category, list);
	}
	const eligible = new Set<RetentionCandidate>();
	for (const list of byCategory.values()) {
		list.sort((a, b) => b.mtimeMs - a.mtimeMs || a.relativePath.localeCompare(b.relativePath));
		for (let index = 0; index < list.length; index += 1) {
			const candidate = list[index];
			const keep = candidate.policy.keep ?? 0;
			if (keep > 0 && index < keep) continue;
			if (candidate.policy.maxAgeDays !== undefined) {
				const maxAgeMs = candidate.policy.maxAgeDays * 24 * 60 * 60 * 1000;
				if (now - candidate.mtimeMs < maxAgeMs) continue;
			}
			if (candidate.policy.keep !== undefined || candidate.policy.maxAgeDays !== undefined) eligible.add(candidate);
		}
	}
	return [...eligible].sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

async function buildGcSummary(
	args: readonly string[],
	cwd: string,
	positionalSkill: string | undefined,
	dryRun: boolean,
): Promise<GcSummary> {
	const rawSkill =
		flagValue(args, "--skill")?.trim() || flagValue(args, "--mode")?.trim() || positionalSkill?.trim() || "all";
	if (rawSkill !== "all") assertKnownMode(rawSkill);
	const skills = rawSkill === "all" ? CANONICAL_GJC_WORKFLOW_SKILLS : [rawSkill as CanonicalGjcWorkflowSkill];
	const session = await resolveGjcSessionForRead(cwd, {
		flagValue: flagValue(args, "--session-id"),
		envSessionId: process.env.GJC_SESSION_ID,
	});
	const eligible = selectRetentionEligible(await collectRetentionCandidates(cwd, session.gjcSessionId, skills));
	const counts: Record<string, number> = {};
	for (const candidate of eligible) counts[candidate.category] = (counts[candidate.category] ?? 0) + 1;
	const targets: GenericHardPruneTarget[] = eligible.map(candidate => ({
		path: candidate.path,
		category: candidate.category,
	}));
	let pruned: string[] = [];
	if (!dryRun && targets.length > 0) {
		const eligiblePaths = new Set(eligible.map(candidate => path.resolve(candidate.path)));
		pruned = await hardPrune(targets, context => eligiblePaths.has(path.resolve(context.path)), {
			cwd,
			audit: {
				cwd,
				sessionId: session.gjcSessionId,
				skill: rawSkill,
				category: "prune",
				verb: "gc",
				owner: "gjc-state-cli",
			},
		});
	}
	return {
		skill: rawSkill as CanonicalGjcWorkflowSkill | "all",
		dry_run: dryRun,
		eligible: eligible.map(candidate => candidate.relativePath),
		pruned: pruned.map(filePath => path.relative(sessionStateDir(cwd, session.gjcSessionId), filePath)),
		counts,
	};
}

async function handleGraph(
	args: readonly string[],
	_cwd: string,
	positionalSkill: string | undefined,
): Promise<StateCommandResult> {
	if (hasFlag(args, "--history")) {
		const session = await resolveGjcSessionForRead(_cwd, {
			flagValue: flagValue(args, "--session-id"),
			envSessionId: process.env.GJC_SESSION_ID,
		});
		const history = await readAuditWindow(_cwd, args, session.gjcSessionId);
		return {
			status: 0,
			stdout: hasFlag(args, "--json") ? `${JSON.stringify(history, null, 2)}\n` : renderHistoryMarkdown(history),
		};
	}
	const rawSkill = flagValue(args, "--skill")?.trim() || positionalSkill?.trim() || "all";
	if (rawSkill !== "all") assertKnownMode(rawSkill);
	const format = flagValue(args, "--format")?.trim() || "ascii";
	if (!GRAPH_FORMATS.has(format)) {
		throw new StateCommandError(2, `Invalid graph format: ${format}. Expected one of: ascii, mermaid, dot.`);
	}
	return {
		status: 0,
		stdout: renderStateGraph(rawSkill as CanonicalGjcWorkflowSkill | "all", format as StateGraphFormat),
	};
}

async function handlePrune(args: readonly string[], cwd: string): Promise<StateCommandResult> {
	const selectors = await resolveSelectors(args, cwd, "prune");
	const mode = selectors.mode ?? (await inferModeFromActiveState(cwd, selectors.gjcSessionId));
	if (!mode) {
		throw new StateCommandError(
			2,
			"gjc state prune requires --mode <skill>, positional <skill>, input.skill, or an active workflow in the current session active state",
		);
	}
	const filePath = modeStateFile(cwd, mode, selectors.gjcSessionId);
	const olderThanDays = parseNonNegativeIntegerFlag(args, "--older-than");
	const status = flagValue(args, "--status")?.trim();
	const targets: GenericHardPruneTarget[] = [{ path: filePath, category: "prune" }];
	const audit: StateWriterAuditContext = {
		cwd,
		sessionId: selectors.gjcSessionId,
		skill: mode,
		category: "prune",
		verb: hasFlag(args, "--hard") ? "hard-prune" : "soft-delete",
		owner: "gjc-state-cli",
	};
	const olderThanMs = olderThanDays === undefined ? undefined : olderThanDays * 24 * 60 * 60 * 1000;
	const matchesSelector = async (
		stat: { mtimeMs: number | bigint },
		readJson: () => Promise<unknown>,
	): Promise<boolean> => {
		const mtimeMs = typeof stat.mtimeMs === "bigint" ? Number(stat.mtimeMs) : stat.mtimeMs;
		if (olderThanMs !== undefined && Date.now() - mtimeMs < olderThanMs) return false;
		if (status) return statusFromFile(await readJson()) === status;
		return true;
	};
	if (hasFlag(args, "--hard")) {
		const pruned = await hardPrune(
			targets,
			context => (context.stat ? matchesSelector(context.stat, context.readJson) : false),
			{ cwd, audit },
		);
		return { status: 0, stdout: `${JSON.stringify({ skill: mode, hard: true, pruned }, null, 2)}\n` };
	}
	let deleted: string[] = [];
	try {
		const stat = await fs.stat(filePath);
		if (await matchesSelector(stat, async () => JSON.parse(await fs.readFile(filePath, "utf-8")))) {
			const archivedPath = await softDelete(
				filePath,
				{ skill: mode, reason: "gjc state prune", status: status ?? null, older_than_days: olderThanDays ?? null },
				{ cwd, audit },
			);
			deleted = [archivedPath];
		}
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		if (err.code !== "ENOENT") throw error;
	}
	return { status: 0, stdout: `${JSON.stringify({ skill: mode, hard: false, soft_deleted: deleted }, null, 2)}\n` };
}

async function handleGc(
	args: readonly string[],
	cwd: string,
	positionalSkill: string | undefined,
): Promise<StateCommandResult> {
	const summary = await buildGcSummary(args, cwd, positionalSkill, hasFlag(args, "--dry-run"));
	return { status: 0, stdout: `${JSON.stringify(summary, null, 2)}\n` };
}

async function handleMigrate(args: readonly string[], cwd: string): Promise<StateCommandResult> {
	const selectors = await resolveSelectors(args, cwd, "migrate");
	const mode = selectors.mode ?? (await inferModeFromActiveState(cwd, selectors.gjcSessionId));
	if (!mode) {
		throw new StateCommandError(
			2,
			"gjc state migrate requires --mode <skill>, positional <skill>, input.skill, or an active workflow in the current session active state",
		);
	}
	const filePath = modeStateFile(cwd, mode, selectors.gjcSessionId);
	const forced = hasFlag(args, "--force");
	const mismatchWarning = await warnAndAuditOutOfBandIfNeeded(cwd, selectors.gjcSessionId, filePath, mode, {
		forced,
	});
	if (mismatchWarning && !forced) {
		throw new StateCommandError(2, `${mismatchWarning}; use --force to migrate tampered mode-state`);
	}
	const existingRead = await readExistingStateForMutation(filePath);
	if (existingRead.kind === "valid")
		assertScopedWorkflowEnvelope(existingRead.value, mode, selectors.gjcSessionId, `migration of ${mode}`);
	const result = await migrateAndPersistLegacyState({
		cwd,
		skill: mode,
		statePath: filePath,
		sessionId: selectors.gjcSessionId,
	});
	return {
		status: 0,
		stdout: `${JSON.stringify({ skill: mode, ...result, integrity_mismatch: Boolean(mismatchWarning) }, null, 2)}\n`,
		...(mismatchWarning ? { stderr: `${mismatchWarning}\n` } : {}),
	};
}

export async function runNativeStateCommand(
	args: string[],
	cwd = process.cwd(),
	options: { ultragoalClear?: Parameters<typeof handleClear>[2] } = {},
): Promise<StateCommandResult> {
	try {
		// `--input @file` resolves against the cwd as spelled; only workflow state
		// identity uses the canonical physical root (#7562).
		args = anchorInputFileArgs(args, path.resolve(cwd));
		const parsed = classifyStateArgv(args);
		assertStateFlags(parsed);
		cwd = await physicalPathIdentity(cwd);
		switch (parsed.effectiveAction) {
			case "read":
				return await handleRead(args, cwd);
			case "write":
				return await handleWrite(args, cwd);
			case "clear":
				return await handleClear(args, cwd, options.ultragoalClear);
			case "contract":
				return await handleContract(args, cwd);
			case "approve-execution":
				return await handleApproveExecution(args, cwd);
			case "status":
				return await handleStatus(args, cwd);
			case "doctor":
				return await handleDoctor(args, cwd, parsed.positionalSkill);
			case "handoff":
				return await handleHandoff(args, cwd);
			case "graph":
				return await handleGraph(args, cwd, parsed.positionalSkill);
			case "prune":
				return await handlePrune(args, cwd);
			case "gc":
				return await handleGc(args, cwd, parsed.positionalSkill);
			case "migrate":
				return await handleMigrate(args, cwd);
		}
	} catch (error) {
		if (error instanceof CommandError) return { status: error.exitStatus, stderr: `${error.message}\n` };
		if (error instanceof SessionResolutionError) return { status: 2, stderr: `${error.message}\n` };
		return { status: 1, stderr: `${error instanceof Error ? error.message : String(error)}\n` };
	}
}
