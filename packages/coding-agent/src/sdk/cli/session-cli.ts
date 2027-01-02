import { createHash, randomBytes } from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { replaceTabs, truncateToWidth } from "@gajae-code/tui";
import { getAgentDir, isRecord, logger, sanitizeDisplayLine } from "@gajae-code/utils";
import {
	PUBLIC_COMMAND_DIAGNOSTICS,
	type PublicCommandDiagnosticCode,
	PublicCommandFailure,
	type PublicEffectProof,
	type PublicFailureKind,
} from "../../cli/public-command-errors";
import type { EvidenceReference } from "../../cli/public-command-evidence";
import { loadHostSessionStorage } from "../../session/host-session-storage";
import { repo as resolveGitRepository } from "../../utils/git";
import { ensureBroker } from "../broker/ensure";
import { normalizeBrokerLockRefusalError } from "../broker/lock-refusal";
import { resolveSessionLocator } from "../broker/session-index";
import {
	MASTER_OWNER_SESSION_ENV,
	resolveScopeRequest,
	type ScopeNameV1,
	type ScopeRequestV1,
	type SdkSearchResultV1,
	type SdkSearchRowV1,
	withSpawnOwnerSelf,
} from "../broker/session-scope";
import { lifecycleRequestTimeoutMs } from "../broker/startup-budget";
import { BrokerStartupError } from "../broker/startup-failure";
import { bounded, readSdkBrokerDiscovery, SdkClient, SdkClientError } from "../client";
import { createBrokerSessionLifecycleService } from "../lifecycle/broker-client";
import type {
	SessionLifecycleLookupOutcome,
	SessionLifecycleMutationRequest,
	SessionLifecycleOperation,
	SessionLifecycleResult,
	SessionLifecycleSavedSession,
	SessionLifecycleSavedSessionIdentity,
	SessionLifecycleService,
	SessionReconcileUncertainTarget,
} from "../lifecycle/service";
import { isSessionLifecycleMutationOperation } from "../lifecycle/service";
import { PROMPT_CLIENT_REF_MAX_LENGTH } from "../prompt-status";
import {
	containsSecretConfigKey,
	validateAdapterControl,
	validateAdapterSecretFields,
	validateRequiredPromptText,
} from "../protocol/adapter-validation";
import { adapterDispositionError, findOperation, type OperationKind } from "../protocol/operation-registry";
import { normalizeSdkRevisionInput } from "../protocol/revision-contracts";
import { type SessionAttachment, SessionRouter, SessionRouterError, type SessionRouterFrame } from "../router";
import { SessionListTraversalError, sessionListPageFromResponse, traverseSessionList } from "../session-list";
import type { SessionStorageRangeSnapshot, SessionStorageStat } from "../session-readonly/storage";
import { SESSION_REQUEST_TIMEOUT_MS } from "../session-reconnect";
import {
	type SdkCheckpointRecordV1,
	type SdkRetentionGapV1,
	type SdkRingPositionV1,
	type SdkSessionRowV1,
	type SdkTailItemV1,
	SESSION_ROWS_VERSION,
	stripSecretFields,
	TailRevisionBuffer,
	tailItemKey,
	toCheckpointRecordV1,
	toRetentionGapV1,
	toSessionRowV1,
	toTailItemV1,
} from "./rows";

export type SdkSessionCliAction =
	| "list"
	| "search"
	| "inspect"
	| "send"
	| "status"
	| "tail"
	| "close"
	| "retire"
	| "global"
	| "raw"
	| "control"
	| "query";
export type SdkSessionListScope = "repo" | "cwd" | "worktree" | "all";
export type SdkSessionCliRawKind = "control" | "query" | "global";

export interface SdkSessionCliArgs {
	action?: string;
	rawAction?: string;
	sessionId?: string;
	opRef?: string;
	operation?: string;
	query?: string;
	text?: string;
	jsonInput?: string;
	jsonInputFile?: string;
	jsonInputStdin?: boolean;
	idempotencyKey?: string;
	confirm?: boolean;
	cursor?: string;
	wait?: boolean;
	timeoutMs?: number;
	strict?: boolean;
	untilIdle?: boolean;
	ifIdle?: boolean;
	allEvents?: boolean;
	/** tail --cursor: transcript row id the caller has already processed; rows up to and including it are omitted. */
	afterTranscriptId?: string;
	page?: boolean;
	repo?: string;
	scope?: string;
	limit?: number;
	json?: boolean;

	agentDir?: string;
}

export interface SdkSessionCliDependencies {
	readonly lifecycleService?: SessionLifecycleService;
}

type JsonRecord = Record<string, unknown>;
type LifecycleMutationOperation = Exclude<SessionLifecycleOperation, "session.lookup" | "session.list">;
/** Why a tail call returned: the turn went idle, the session closed, or the caller's wait window closed (non-terminal). */
type TailExitReason = "idle" | "close" | "timeout";
export interface RetainedTranscriptTailReader {
	readonly size: number;
	readRange(start: number, end: number): Promise<Uint8Array>;
}

const SDK_SESSION_CLI_LIFECYCLE_ACTOR = { id: "gjc-sdk-session-cli", namespace: "sdk:session-cli" } as const;
const ROUTER_START_TIMEOUT_MS = 10_000;
const ROUTER_STOP_TIMEOUT_MS = 5_000;
const TAIL_STATUS_POLL_MS = 100;
const TAIL_OFFLINE_MAX_ENTRIES = 200;
const TAIL_OFFLINE_SCAN_CHUNK_BYTES = 64 * 1024;
const TAIL_OFFLINE_MAX_SCAN_BYTES = 4 * 1024 * 1024;
const TAIL_OFFLINE_MAX_SCANNED_LINES = 4_096;
const TAIL_OFFLINE_MAX_LINE_BYTES = 256 * 1024;
const HOST_TAIL_HASH_CHUNK_BYTES = 1024 * 1024;
const transcriptDecoder = new TextDecoder("utf-8", { fatal: true });
const SEARCH_PROBE_TIMEOUT_MS = 2_000;
const SEARCH_PROBE_MAX_ROWS = 100;
const SEARCH_TEXT_WIDTH = 80;
export const SDK_JSON_INPUT_FILE_MAX_BYTES = 4 * 1024 * 1024;

const TERMINAL_TURN_KINDS = new Set(["turn_end", "agent_end"]);
const START_TURN_KINDS = new Set(["turn_start", "agent_start"]);
const CLOSE_EVENT_KINDS = new Set(["session_closed", "session_terminated"]);
const DEFAULT_TAIL_KINDS = new Set([
	"session_ready",
	"session_prepared",
	"session_closed",
	"session_terminated",
	"turn_start",
	"turn_end",
	"agent_start",
	"agent_end",
	"agent_failed",
]);

class SdkSessionCliError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly exitCode: 1 | 2,
		readonly details?: unknown,
	) {
		super(message);
	}
}

/** Translate only SDK-owned codes and explicitly allowlisted reconciliation fields. */
export function sdkPublicFailure(code: string, details?: unknown, proof?: PublicEffectProof): PublicCommandFailure {
	const kinds: Record<string, PublicFailureKind> = {
		usage: "usage",
		invalid_input: "usage",
		unknown_operation: "usage",
		not_a_repository: "usage",
		invalid_json: "invalid_json",
		broker_unavailable: "broker_unavailable",
		session_unavailable: "endpoint_stale",
		endpoint_stale: "endpoint_stale",
		broker_restarting: "broker_restarting",
		unavailable: "unavailable",
		timeout: "timeout",
		tail_timeout: "timeout",
		wait_timeout: "wait_timeout",
		uncertain_after_send: "uncertain_after_send",
		busy: "busy",
		not_found: "not_found",
		authorization_denied: "authorization_denied",
		unauthorized: "authorization_denied",
		forbidden: "authorization_denied",
		master_context_required: "authorization_denied",
		adapter_operation_prohibited: "authorization_denied",
		endpoint_credential_forbidden: "authorization_denied",
		operator_control_unsupported: "authorization_denied",
	};
	const references: EvidenceReference[] = [];
	const source = object(details);
	for (const [field, kind] of [
		["sessionId", "sessionId"],
		["operationRef", "operationRef"],
		["clientRef", "operationRef"],
		["idempotencyKey", "idempotencyKey"],
		["claimId", "claimId"],
		["commandId", "commandId"],
		["turnId", "turnId"],
	] as const) {
		if (typeof source?.[field] === "string") references.push({ kind, value: source[field] as string });
	}
	return new PublicCommandFailure({
		kind: Object.hasOwn(kinds, code) ? kinds[code]! : "operation_failed",
		// The broker refuses an operator abort for a host without operator authority
		// before it opens the session endpoint, so nothing was sent to the session.
		proof: code === "wait_timeout" ? "accepted" : code === "operator_control_unsupported" ? "pre-send" : proof,
		references,
		// A typed `resource_gone` keeps its public classification; the fixed
		// diagnostic only separates absent resource state from an empty result.
		// It asserts no cause and echoes no host-supplied text. The usage-mapped
		// codes likewise attach fixed guidance instead of the original message.
		...(code === "resource_gone"
			? { diagnostics: ["sdk_resource_gone" as const] }
			: code === "unknown_operation"
				? { diagnostics: ["sdk_unknown_operation" as const] }
				: code === "not_a_repository"
					? { diagnostics: ["sdk_scope_requires_repository" as const] }
					: code === "operator_control_unsupported"
						? { diagnostics: ["sdk_operator_control_unsupported" as const] }
						: {}),
	});
}

/**
 * `broker_unavailable` with the fixed `lock_refused` diagnostic when a detached
 * broker refused an existing `broker.lock`; `undefined` for any other error.
 * Neither the lock path nor the broker's message is exposed.
 * Unwraps AggregateError to handle cleanup failures alongside primary refusal.
 */
export function brokerLockRefusalFailure(error: unknown, details?: unknown): PublicCommandFailure | undefined {
	const normalized = normalizeBrokerLockRefusalError(error);
	if (normalized.refusalCode === undefined) {
		// Also check BrokerStartupError with lockRefused (when refusal code info was lost)
		if (!(normalized.primaryError instanceof BrokerStartupError) || !normalized.primaryError.lockRefused)
			return undefined;
	}
	return new PublicCommandFailure({
		...sdkPublicFailure("broker_unavailable", details, "pre-send").input,
		diagnostics: normalized.cleanupUnverified ? ["lock_refused", "broker_cleanup_unverified"] : ["lock_refused"],
	});
}

function normalizeSessionFailure(error: unknown, args: SdkSessionCliArgs): PublicCommandFailure {
	if (error instanceof PublicCommandFailure)
		return new PublicCommandFailure({
			...error.input,
			references: [
				...(error.input.references ?? []),
				...(sdkPublicFailure("operation_failed", {
					sessionId: args.sessionId,
					operationRef: args.opRef,
					idempotencyKey: args.idempotencyKey,
				}).input.references ?? []),
			],
		});
	const context = { sessionId: args.sessionId, operationRef: args.opRef, idempotencyKey: args.idempotencyKey };
	const lockFailure = brokerLockRefusalFailure(error, context);
	if (lockFailure) return lockFailure;
	if (error instanceof SdkSessionCliError)
		return sdkPublicFailure(
			error.exitCode === 2 && error.code !== "invalid_json" ? "usage" : error.code,
			{ ...context, ...object(error.details) },
			error.exitCode === 2 ? "pre-effect" : undefined,
		);
	if (error instanceof SdkClientError)
		return sdkPublicFailure(
			error.code,
			{ ...context, ...object(error.details) },
			object(error.details)?.requestSent === false
				? "pre-send"
				: object(error.details)?.requestSent === true
					? "sent"
					: undefined,
		);
	if (error instanceof SessionRouterError)
		return sdkPublicFailure(
			error.phase === "pre_send" ? "endpoint_stale" : "uncertain_after_send",
			context,
			error.phase === "pre_send" ? "pre-send" : "sent",
		);
	return sdkPublicFailure("operation_failed", context);
}

/** Lifecycle terminality/retryability is not, by itself, proof of an effect outcome. */
/**
 * Lifecycle codes the broker produces when it refuses the request payload itself. Input shape is
decided before the request can be dispatched, and an outcome the broker cannot establish comes
back as `terminal_uncertain` instead, so these codes never stand for an applied operation. They
still collapse into `operation_failed` below, which cannot say why the request was refused, so
the refusal class survives as one fixed diagnostic.
 */
const LIFECYCLE_INPUT_REFUSAL_CODES = new Set(["invalid_input", "invalid_request"]);

export function lifecyclePublicFailure(outcome: Extract<SessionLifecycleResult, { ok: false }>): PublicCommandFailure {
	const failure = sdkPublicFailure(outcome.error.code);
	// The service emits retryable protocol_error only when requestSent is explicitly false.
	// For close_refused, check if the close was actually dispatched to the endpoint.
	const closeDispatched = object(outcome.error.details)?.closeDispatched;
	const proof: PublicEffectProof =
		outcome.error.code === "busy"
			? "pre-effect"
			: outcome.error.code === "close_refused" && closeDispatched === false
				? "pre-send"
				: outcome.certainty === "retryable" && outcome.error.code === "protocol_error"
					? "pre-send"
					: "unknown";
	// `operation_failed` cannot distinguish a conflict or an input refusal from any other failed
	// operation, so each survives as one fixed diagnostic. The broker message itself is never
	// rendered: it may carry request keys, paths, or credentials, and its cause is not decidable
	// from the code alone.
	let diagnostic: PublicCommandDiagnosticCode | undefined;
	if (outcome.error.code === "idempotency_conflict") {
		diagnostic = "lifecycle_idempotency_conflict";
	} else if (outcome.error.code === "legacy_lifecycle_ambiguous") {
		diagnostic = "lifecycle_legacy_history_ambiguous";
	} else if (LIFECYCLE_INPUT_REFUSAL_CODES.has(outcome.error.code)) {
		diagnostic = "lifecycle_input_refused";
	} else if (
		outcome.operation === "session.resume" &&
		outcome.error.code === "live_session" &&
		outcome.error.holder !== undefined
	) {
		// Only the single-owner refusal names a holder; a live session whose endpoint authority is
		// unavailable is a different `live_session` and keeps no diagnostic.
		diagnostic = "lifecycle_session_held";
	}
	const diagnostics: readonly PublicCommandDiagnosticCode[] | undefined =
		diagnostic === undefined ? undefined : [diagnostic];
	return new PublicCommandFailure({
		...failure.input,
		...(diagnostics === undefined ? {} : { diagnostics }),
		// Generic lifecycle codes cannot override the authoritative, conservative proof.
		kind:
			failure.input.kind === "usage" || failure.input.kind === "invalid_json"
				? "operation_failed"
				: failure.input.kind === "wait_timeout"
					? "timeout"
					: failure.input.kind,
		proof,
	});
}

class RetainedTranscriptTailError extends Error {
	constructor(
		readonly reason: "unavailable" | "corrupt" | "line_limit" | "scan_limit" | "changed" | "boundary_out_of_window",
		message: string,
	) {
		super(message);
	}
}

function writeJson(value: unknown): void {
	process.stdout.write(`${JSON.stringify(value)}\n`);
}

function object(value: unknown): JsonRecord | undefined {
	return isRecord(value) ? value : undefined;
}

function arrayOf(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function resultObject(response: unknown): JsonRecord | undefined {
	const record = object(response);
	return object(record?.result);
}

function parseInput(raw: string | undefined, source: string): JsonRecord {
	if (raw === undefined) return {};
	try {
		const value: unknown = JSON.parse(raw);
		if (!isRecord(value)) throw new SdkSessionCliError("invalid_input", `${source} must be a JSON object.`, 2);
		return value;
	} catch (error) {
		if (error instanceof SdkSessionCliError) throw error;
		throw new SdkSessionCliError("invalid_json", `${source} must contain valid JSON.`, 2);
	}
}

function matchesSecurePathIdentity(before: fsSync.BigIntStats, after: fsSync.BigIntStats): boolean {
	return (
		before.dev === after.dev &&
		before.ino === after.ino &&
		before.nlink === after.nlink &&
		before.mode === after.mode &&
		before.size === after.size &&
		before.mtimeNs === after.mtimeNs &&
		before.ctimeNs === after.ctimeNs
	);
}

function matchesSecureInputIdentity(before: fsSync.BigIntStats, after: fsSync.BigIntStats): boolean {
	return before.isFile() && after.isFile() && matchesSecurePathIdentity(before, after);
}

type SecureInputPathSnapshot = {
	resolvedPath: string;
	ancestors: readonly { path: string; stat: fsSync.BigIntStats }[];
};

async function secureInputPath(filePath: string): Promise<SecureInputPathSnapshot> {
	const resolved = path.resolve(filePath);
	const canonical = await fs.realpath(resolved);
	if (canonical !== resolved)
		throw new SdkSessionCliError("input_file_unavailable", "Unable to read --json-input-file.", 2);
	const ancestorPaths: string[] = [];
	for (let current = path.dirname(resolved); ; ) {
		ancestorPaths.unshift(current);
		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
	}
	const ancestors = [] as { path: string; stat: fsSync.BigIntStats }[];
	for (const ancestor of ancestorPaths) {
		const stat = await fs.lstat(ancestor, { bigint: true });
		if (!stat.isDirectory())
			throw new SdkSessionCliError("input_file_unavailable", "Unable to read --json-input-file.", 2);
		ancestors.push({ path: ancestor, stat });
	}
	return { resolvedPath: resolved, ancestors };
}

function sameSecureInputAncestors(
	before: readonly { path: string; stat: fsSync.BigIntStats }[],
	after: readonly { path: string; stat: fsSync.BigIntStats }[],
): boolean {
	return (
		before.length === after.length &&
		before.every(
			(entry, index) =>
				after[index]?.path === entry.path &&
				after[index] !== undefined &&
				matchesSecurePathIdentity(entry.stat, after[index]!.stat),
		)
	);
}

/** Reads a 0600 JSON input through one descriptor, never through a replaceable pathname. */
export async function readSecureJsonInputFile(filePath: string): Promise<string> {
	let descriptor: fs.FileHandle | undefined;
	try {
		const beforePath = await secureInputPath(filePath);
		const resolvedPath = beforePath.resolvedPath;
		const noFollow = process.platform === "win32" ? 0 : fsSync.constants.O_NOFOLLOW;
		descriptor = await fs.open(resolvedPath, fsSync.constants.O_RDONLY | noFollow);
		const before = await descriptor.stat({ bigint: true });
		const uid = process.getuid?.();
		if (
			!before.isFile() ||
			(before.mode & 0o7777n) !== 0o600n ||
			(process.platform !== "win32" && uid !== undefined && before.uid !== BigInt(uid))
		)
			throw new SdkSessionCliError(
				"input_file_permissions",
				"--json-input-file must be a regular file with 0600 permissions.",
				2,
			);
		if (before.size > BigInt(SDK_JSON_INPUT_FILE_MAX_BYTES))
			throw new SdkSessionCliError(
				"usage",
				`--json-input-file must be at most ${SDK_JSON_INPUT_FILE_MAX_BYTES} bytes.`,
				2,
			);

		const pathIdentity = await fs.lstat(resolvedPath, { bigint: true });
		const openedPath = await secureInputPath(resolvedPath);
		if (
			!matchesSecureInputIdentity(before, pathIdentity) ||
			!sameSecureInputAncestors(beforePath.ancestors, openedPath.ancestors)
		)
			throw new SdkSessionCliError("input_file_unavailable", "Unable to read --json-input-file.", 2);

		const size = Number(before.size);
		const bytes = Buffer.alloc(size);
		let offset = 0;
		while (offset < size) {
			const read = await descriptor.read(bytes, offset, size - offset, offset);
			if (read.bytesRead === 0) break;
			offset += read.bytesRead;
		}
		if (offset !== size)
			throw new SdkSessionCliError("input_file_unavailable", "Unable to read --json-input-file.", 2);

		const after = await descriptor.stat({ bigint: true });
		const finalPath = await secureInputPath(resolvedPath);
		const finalPathIdentity = await fs.lstat(resolvedPath, { bigint: true });
		if (
			!matchesSecureInputIdentity(before, after) ||
			!matchesSecureInputIdentity(before, finalPathIdentity) ||
			!sameSecureInputAncestors(beforePath.ancestors, finalPath.ancestors)
		)
			throw new SdkSessionCliError("input_file_unavailable", "Unable to read --json-input-file.", 2);
		return bytes.toString("utf8");
	} catch (error) {
		if (error instanceof SdkSessionCliError) throw error;
		throw new SdkSessionCliError("input_file_unavailable", "Unable to read --json-input-file.", 2);
	} finally {
		if (descriptor !== undefined) await descriptor.close().catch(() => {});
	}
}

async function inputFromArgs(args: SdkSessionCliArgs): Promise<JsonRecord> {
	const sources = [
		args.jsonInput !== undefined,
		args.jsonInputFile !== undefined,
		args.jsonInputStdin === true,
	].filter(Boolean).length;
	if (sources > 1) throw new SdkSessionCliError("usage", "Use only one JSON input source.", 2);
	if (args.jsonInput !== undefined) {
		const input = parseInput(args.jsonInput, "--json-input");
		if (containsSecretConfigKey(input))
			throw new SdkSessionCliError(
				"secret_field_forbidden",
				"Secret values must use --json-input-file or --json-input-stdin.",
				2,
			);
		return input;
	}
	if (args.jsonInputFile !== undefined) {
		try {
			return parseInput(await readSecureJsonInputFile(args.jsonInputFile), "--json-input-file");
		} catch (error) {
			if (error instanceof SdkSessionCliError) throw error;
			throw new SdkSessionCliError("input_file_unavailable", "Unable to read --json-input-file.", 2);
		}
	}
	return args.jsonInputStdin ? parseInput(await Bun.stdin.text(), "--json-input-stdin") : {};
}

function requireValue(value: string | undefined, flag: string): string {
	if (!value) throw new SdkSessionCliError("usage", `${flag} is required.`, 2);
	return value;
}

function isEndpointOperation(operation: string): boolean {
	return operation === "session.get_endpoint";
}

function isRawSpawnOperation(kind: OperationKind, operation: string): boolean {
	return kind === "global" && operation === "session.spawn";
}

function isLifecycleOperation(operation: string): operation is LifecycleMutationOperation {
	// The local daemon CLI additionally exposes same-session revision (G11).
	return operation === "session.revise" || isSessionLifecycleMutationOperation(operation);
}

function cliOperationError(kind: OperationKind, operation: string): { code: string; message: string } | undefined {
	const row = findOperation(kind, operation);
	const error = adapterDispositionError("daemonCli", kind, operation);
	if (!error) return undefined;
	if (row?.adapterDispositions.daemonCli === "prohibited")
		return {
			code: error.code,
			message: `${operation} is unavailable through the SDK session CLI.`,
		};
	return error;
}

function reportRouterCleanupFailure(): void {
	logger.warn("SDK session Router cleanup failed");
}

/**
 * Sessions a CLI-opened Router is allowed to attach to. Required, and required
 * to be exhaustive: attaching is not free and is not invisible, because every
 * attachment registers this process as a live client on that host and renews
 * the host's abandonment window. An omitted scope used to mean "the whole
 * fleet", so a single-session command silently kept every unrelated host alive.
 *
 * `BROKER_ONLY` is the empty scope, for work the Broker answers over its own
 * client (`session.list`) and which therefore needs no session transport at all.
 */
const BROKER_ONLY: readonly string[] = [];

async function withRouter<T>(
	agentDir: string,
	sessionIds: readonly string[],
	action: (router: SessionRouter) => Promise<T>,
	onFrame?: (attachment: SessionAttachment, frame: SessionRouterFrame) => void,
): Promise<T> {
	const router = new SessionRouter({
		agentDir,
		sessionIds,
		...(onFrame === undefined ? {} : { deps: { onFrame } }),
	});
	let result!: T;
	let actionFailed = false;
	let actionError: unknown;
	try {
		await bounded(router.start(), ROUTER_START_TIMEOUT_MS, "SDK session Router startup timed out.");
		result = await action(router);
	} catch (error) {
		actionFailed = true;
		actionError = error;
	}
	try {
		await bounded(router.stop(), ROUTER_STOP_TIMEOUT_MS, "SDK session Router shutdown timed out.");
	} catch {
		if (actionFailed) {
			const failure = normalizeSessionFailure(actionError, {});
			actionError = new PublicCommandFailure({
				...failure.input,
				diagnostics: [...(failure.input.diagnostics ?? []), "router_cleanup_failed"],
			});
		} else reportRouterCleanupFailure();
	}
	if (actionFailed) throw actionError;
	return result;
}

function attachmentFor(router: SessionRouter, sessionId: string): SessionAttachment {
	const attachment = router.attachment(sessionId);
	if (!attachment)
		throw new SdkSessionCliError(
			"session_unavailable",
			`SDK session ${sessionId} is unavailable through the session Router.`,
			1,
		);
	return attachment;
}

function throwResponseFailure(response: unknown): void {
	const record = object(response);
	if (record?.ok !== false) return;
	const failure = object(record.error);
	const failureInput = sdkPublicFailure(
		typeof failure?.code === "string" ? failure.code : "operation_failed",
		failure,
	);
	throw new PublicCommandFailure({
		...failureInput.input,
		references: [
			...(failureInput.input.references ?? []),
			...(sdkPublicFailure("operation_failed", record.result).input.references ?? []),
		],
	});
}

async function paginatedSessionList(
	router: SessionRouter,
	input: JsonRecord = {},
	requestKey = `${SDK_SESSION_CLI_LIFECYCLE_ACTOR.namespace}:session.list:${randomBytes(12).toString("hex")}`,
): Promise<unknown> {
	try {
		const pages = await traverseSessionList(
			input,
			async pageInput => {
				const cursor = typeof pageInput.cursor === "string" ? pageInput.cursor : "initial";
				const response = object(await router.listBrokerSessions(pageInput, `${requestKey}:${cursor}`));
				if (response?.ok === false) {
					const failure = object(response.error);
					throw new SdkClientError(
						typeof failure?.code === "string" ? failure.code : "broker_error",
						typeof failure?.message === "string" ? failure.message : "session.list failed",
					);
				}
				return response;
			},
			response => sessionListPageFromResponse(response),
		);
		const aggregate: JsonRecord = {};
		const sessions: unknown[] = [];
		for (const { page } of pages) {
			for (const [key, value] of Object.entries(page)) {
				if (key !== "sessions" && key !== "continuationCursor") aggregate[key] = value;
			}
			sessions.push(...page.sessions);
		}
		const result = { ...aggregate, sessions };
		const firstResponse = pages[0]?.response;
		return firstResponse && Object.hasOwn(firstResponse, "result") ? { ...firstResponse, result } : result;
	} catch (error) {
		if (error instanceof SessionListTraversalError) throw new SdkClientError("protocol_error", error.message);
		throw error;
	}
}

async function singleSessionListPage(
	router: SessionRouter,
	input: JsonRecord = {},
	requestKey = `${SDK_SESSION_CLI_LIFECYCLE_ACTOR.namespace}:session.list:${randomBytes(12).toString("hex")}`,
): Promise<unknown> {
	try {
		const cursor = typeof input.cursor === "string" ? input.cursor : "initial";
		const response = object(await router.listBrokerSessions(input, `${requestKey}:${cursor}`));
		if (response?.ok === false) {
			const failure = object(response.error);
			throw new SdkClientError(
				typeof failure?.code === "string" ? failure.code : "broker_error",
				typeof failure?.message === "string" ? failure.message : "session.list failed",
			);
		}
		const page = sessionListPageFromResponse(response);
		const continuationCursor = page?.continuationCursor;
		if (
			!page ||
			(continuationCursor !== undefined &&
				(typeof continuationCursor !== "string" || continuationCursor.length === 0))
		)
			throw new SessionListTraversalError("malformed_page");
		return response;
	} catch (error) {
		if (error instanceof SessionListTraversalError) throw new SdkClientError("protocol_error", error.message);
		throw error;
	}
}

type SessionRows = {
	indexSeq?: number;
	warnings: unknown[];
	sessions: SdkSessionRowV1[];
};

async function sessionRows(agentDir: string, input: JsonRecord = {}): Promise<SessionRows> {
	await ensureBroker({ agentDir });
	// `session.list` is answered by the Broker over its own client, so resolving a
	// row needs no session transport. `runInspect` and `runTail` resolve exactly
	// one session through here, and an unscoped lookup attached every live
	// session in the directory before the scoped operation that follows it ever
	// ran — renewing the abandonment window of hosts the caller never named.
	return await withRouter(agentDir, BROKER_ONLY, async router => {
		const response = await paginatedSessionList(router, input);
		const result = resultObject(response) ?? {};
		let sessions: SdkSessionRowV1[];
		try {
			const viewer = viewingMasterSessionId();
			sessions = arrayOf(result.sessions).map(row => withSpawnOwnerSelf(toSessionRowV1(row), viewer));
		} catch {
			throw new SdkClientError("protocol_error", "session.list returned a malformed session row.");
		}
		return {
			...(typeof result.indexSeq === "number" ? { indexSeq: result.indexSeq } : {}),
			warnings: arrayOf(result.warnings),
			sessions,
		};
	});
}

function searchScopeRequest(scope: ScopeNameV1, locator: { cwd: string; worktreeRoot: string | null }): ScopeRequestV1 {
	return { version: 1, requested: scope, requestAnchor: { cwd: locator.cwd, worktreeRoot: locator.worktreeRoot } };
}

/** The master identity a master session's Bash tool exports; undefined outside master sessions. */
function viewingMasterSessionId(): string | undefined {
	const value = process.env[MASTER_OWNER_SESSION_ENV];
	return value === undefined || value.length === 0 ? undefined : value;
}

function searchProbe(row: SdkSearchRowV1, router: SessionRouter): Promise<SdkSearchRowV1> {
	if (!row.live) return Promise.resolve({ ...row, probe: "stale" });
	return (async () => {
		try {
			const attachment = router.attachment(row.id);
			if (!attachment) return { ...row, probe: "unreachable" };
			const response = await router.request(
				row.id,
				{ type: "query_request", query: "session.checkpoint", input: {} },
				attachment.generation,
				attachment,
				{ timeoutMs: SEARCH_PROBE_TIMEOUT_MS },
			);
			return { ...row, probe: response.ok === true ? "reachable" : "unreachable" };
		} catch {
			return { ...row, probe: "unreachable" };
		}
	})();
}

export function mergeProbedSearchRows(
	rows: readonly SdkSearchRowV1[],
	probedRows: readonly SdkSearchRowV1[],
): readonly SdkSearchRowV1[] {
	return [...probedRows, ...rows.slice(probedRows.length)];
}

async function probeSearchRows(agentDir: string, result: SdkSearchResultV1): Promise<SdkSearchResultV1> {
	if (result.status === "unavailable" || result.status === "not-in-git-worktree" || result.rows.length === 0)
		return result;
	const rows = result.rows.slice(0, SEARCH_PROBE_MAX_ROWS);
	try {
		const probes = await withRouter(
			agentDir,
			rows.map(row => row.id),
			async router => await Promise.all(rows.map(row => searchProbe(row, router))),
		);
		return { ...result, rows: mergeProbedSearchRows(result.rows, probes) };
	} catch {
		return {
			...result,
			warnings: [...result.warnings, "probe_unavailable"],
			rows: mergeProbedSearchRows(
				result.rows,
				rows.map(row => (row.live ? { ...row } : { ...row, probe: "stale" as const })),
			),
		};
	}
}

/** Resolves, lists, and probes only the exact rows selected by the Broker-scoped search. */
export async function runSdkSearch(
	args: Pick<SdkSessionCliArgs, "agentDir" | "repo" | "scope" | "limit" | "cursor">,
	createService: (agentDir: string) => SessionLifecycleService = createBrokerSessionLifecycleService,
	probe: (agentDir: string, result: SdkSearchResultV1) => Promise<SdkSearchResultV1> = probeSearchRows,
): Promise<{ result: SdkSearchResultV1; exitCode: 0 }> {
	try {
		const agentDir = path.resolve(args.agentDir ?? getAgentDir());
		const locator = await resolveSessionLocator(args.repo ?? process.cwd(), agentDir);
		const scope: ScopeNameV1 =
			args.scope === undefined || args.scope === "repo" || args.scope === "pwd" || args.scope === "global"
				? ((args.scope ?? "repo") as ScopeNameV1)
				: (() => {
						throw sdkPublicFailure("usage", undefined, "pre-effect");
					})();
		const request = searchScopeRequest(scope, locator);
		await resolveScopeRequest(request);
		const outcome = await createService(agentDir).scopedList(request, args.limit, args.cursor);
		if (outcome.ok) {
			if ("rows" in outcome.result) {
				if (outcome.result.status === "not-in-git-worktree") return { result: outcome.result, exitCode: 0 };
				if (outcome.result.status === "unavailable")
					throw sdkPublicFailure(outcome.result.error?.code ?? "unavailable");
				const viewer = viewingMasterSessionId();
				const owned = { ...outcome.result, rows: outcome.result.rows.map(row => withSpawnOwnerSelf(row, viewer)) };
				return { result: await probe(agentDir, owned), exitCode: 0 };
			}
			throw sdkPublicFailure("operation_failed");
		}
		throw lifecyclePublicFailure(outcome);
	} catch (error) {
		throw normalizeSessionFailure(error, args);
	}
}

function searchScopeLabel(result: SdkSearchResultV1): string {
	const resolved = result.scope.resolved;
	if (resolved === null) return "not-in-git-worktree";
	if (resolved.kind === "repo") return resolved.worktreeRoot;
	if (resolved.kind === "pwd") return resolved.cwd;
	return resolved.visibility;
}

function safeSearchText(value: string): string {
	return truncateToWidth(
		replaceTabs(sanitizeDisplayLine(value).replaceAll(/[\u2028\u2029]/gu, " ")),
		SEARCH_TEXT_WIDTH,
	);
}

/** Renders a credential-free scope/status preamble and bounded search table. */
export function renderSdkSearchTable(result: SdkSearchResultV1): string {
	const lines = [
		`Scope requested: ${result.scope.requested}`,
		`Scope resolved: ${safeSearchText(searchScopeLabel(result))}`,
		`Status: ${safeSearchText(result.status)}`,
		`Observed at: ${safeSearchText(result.observedAt)}`,
		...(result.cursor === undefined ? [] : [`Continuation cursor: ${safeSearchText(result.cursor)}`]),
	];
	if (result.rows.length === 0) return lines.join("\n");
	lines.push("ID  PROBE        LIVE  OWNER         CWD");
	for (const row of result.rows)
		lines.push(
			`${safeSearchText(row.id).padEnd(20)}  ${safeSearchText(row.probe ?? "-").padEnd(11)}  ${String(row.live).padEnd(4)}  ${searchOwnerLabel(row).padEnd(12)}  ${safeSearchText(row.locator.cwd)}`,
		);
	return lines.join("\n");
}

/** `master` for master sessions, `self`/`other` for spawned children, `-` when ownership is unrecorded. */
function searchOwnerLabel(row: SdkSearchRowV1): string {
	const spawned =
		row.spawnedBy === undefined
			? undefined
			: row.spawnedBy.self === true
				? "self"
				: row.spawnedBy.self === false
					? "other"
					: "spawned";
	if (row.role === "master") return spawned === undefined ? "master" : `master/${spawned}`;
	return spawned ?? "-";
}

const SESSION_LIST_SCOPES: readonly SdkSessionListScope[] = ["repo", "cwd", "worktree", "all"];
/** Row workspaces whose locator cannot be canonicalized still get one deterministic identity. */
const WORKSPACE_IDENTITY_CACHE_LIMIT = 4096;

interface WorkspaceIdentity {
	/** Canonical workspace path (realpath when it exists, lexical resolve otherwise). */
	canonicalPath: string;
	/** Canonical containing worktree root; null outside a Git checkout. */
	repoRoot: string | null;
	/** Canonical Git common dir; shared by the main checkout and linked worktrees. */
	commonDir: string | null;
}

export interface SdkSessionListSelection {
	scope: SdkSessionListScope;
	selection: WorkspaceIdentity;
	/** Bounded, credential-free descriptor included in list output. */
	descriptor: {
		scope: SdkSessionListScope;
		path: string;
		worktreeRoot?: string;
		commonDir?: string;
	};
}

/** Parses `--scope`; missing means `repo`, anything else invalid is a usage error. */
export function parseSessionListScope(value: string | undefined): SdkSessionListScope {
	if (value === undefined) return "repo";
	if ((SESSION_LIST_SCOPES as readonly string[]).includes(value)) return value as SdkSessionListScope;
	throw new SdkSessionCliError(
		"usage",
		`Invalid scope "${value}". Expected one of: ${SESSION_LIST_SCOPES.join(", ")}.`,
		2,
	);
}

async function canonicalWorkspacePath(target: string): Promise<string> {
	try {
		return await fs.realpath(target);
	} catch {
		// A removed or unreadable workspace keeps a deterministic lexical identity
		// instead of guessing a broader or narrower one.
		return path.resolve(target);
	}
}

const workspaceIdentityCache = new Map<string, WorkspaceIdentity>();

/** Resolves (and caches) the Git identity of one workspace locator. */
async function workspaceIdentity(target: string): Promise<WorkspaceIdentity> {
	const canonicalPath = await canonicalWorkspacePath(target);
	const cached = workspaceIdentityCache.get(canonicalPath);
	if (cached) return cached;
	if (target === "unknown") {
		const unavailable = { canonicalPath, repoRoot: null, commonDir: null };
		workspaceIdentityCache.set(canonicalPath, unavailable);
		return unavailable;
	}
	try {
		if (!(await fs.stat(target)).isDirectory()) throw new Error("workspace is not a directory");
	} catch {
		// A removed or unreadable locator cannot prove Git membership. Keeping it
		// outside every identity is the narrowest safe result for row filtering.
		const unavailable = { canonicalPath, repoRoot: null, commonDir: null };
		workspaceIdentityCache.set(canonicalPath, unavailable);
		return unavailable;
	}
	const repository = await resolveGitRepository.resolve(canonicalPath);
	const identity: WorkspaceIdentity = repository
		? {
				canonicalPath,
				repoRoot: await canonicalWorkspacePath(repository.repoRoot),
				commonDir: await canonicalWorkspacePath(repository.commonDir),
			}
		: { canonicalPath, repoRoot: null, commonDir: null };
	if (workspaceIdentityCache.size >= WORKSPACE_IDENTITY_CACHE_LIMIT) workspaceIdentityCache.clear();
	workspaceIdentityCache.set(canonicalPath, identity);
	return identity;
}

/**
 * Resolves the list selection from `--repo` (default: process cwd) under the
 * effective scope. Outside Git, `repo`/`worktree` fail typed and actionable —
 * they never broaden to `all`; `cwd` remains an exact canonical match, and
 * `all` ignores the selection entirely so it works outside any checkout.
 */
export async function resolveSessionListSelection(
	scope: SdkSessionListScope,
	repoArg: string | undefined,
): Promise<SdkSessionListSelection> {
	const selection = await workspaceIdentity(repoArg ?? process.cwd());
	if (scope !== "cwd" && scope !== "all" && !selection.repoRoot)
		throw new SdkSessionCliError(
			"not_a_repository",
			`--scope ${scope} requires a Git repository, but "${selection.canonicalPath}" is outside any Git checkout. ` +
				"Use --scope cwd for an exact workspace match or --scope all for the full broker listing.",
			1,
		);
	const descriptor: SdkSessionListSelection["descriptor"] = {
		scope,
		path: selection.canonicalPath,
		...(selection.repoRoot ? { worktreeRoot: selection.repoRoot, commonDir: selection.commonDir! } : {}),
	};
	return { scope, selection, descriptor };
}

/**
 * Filters fully traversed broker rows by the selection scope. Row workspaces
 * are canonicalized and cached per distinct locator; `repo` matches the shared
 * common dir across the main checkout and linked worktrees, `worktree` the
 * containing worktree only, and `cwd` the exact canonical workspace.
 */
export async function filterSessionRowsByScope(
	rows: readonly SdkSessionRowV1[],
	scope: SdkSessionListScope,
	selection: SdkSessionListSelection,
): Promise<{ sessions: SdkSessionRowV1[]; warnings: string[] }> {
	if (scope === "all") return { sessions: [...rows], warnings: [] };
	const warnings: string[] = [];
	const sessions: SdkSessionRowV1[] = [];
	for (const row of rows) {
		const identity = await workspaceIdentity(row.locator.cwd);
		let keep: boolean;
		if (scope === "cwd") keep = identity.canonicalPath === selection.selection.canonicalPath;
		else if (scope === "worktree")
			keep = identity.repoRoot !== null && identity.repoRoot === selection.selection.repoRoot;
		else keep = identity.commonDir !== null && identity.commonDir === selection.selection.commonDir;
		if (keep) sessions.push(row);
		else if (identity.repoRoot === null && identity.commonDir === null)
			warnings.push(
				`Session ${row.sessionId} workspace "${row.locator.cwd}" is outside Git; excluded by scope ${scope}.`,
			);
	}
	return { sessions, warnings };
}

async function runList(agentDir: string, args: SdkSessionCliArgs): Promise<unknown> {
	const scope = parseSessionListScope(args.scope);
	const { selection, descriptor } = await resolveSessionListSelection(scope, args.repo);
	const listing = await sessionRows(agentDir);
	const filtered = await filterSessionRowsByScope(listing.sessions, scope, { scope, selection, descriptor });
	return {
		ok: true,
		result: {
			version: SESSION_ROWS_VERSION,
			source: "broker",
			scope,
			selection: descriptor,
			...(listing.indexSeq === undefined ? {} : { indexSeq: listing.indexSeq }),
			sessions: filtered.sessions,
			warnings: [...listing.warnings, ...filtered.warnings],
		},
	};
}

async function runInspect(agentDir: string, sessionId: string): Promise<unknown> {
	const listing = await sessionRows(agentDir, { resolveSessionId: sessionId });
	const session = listing.sessions.find(candidate => candidate.sessionId === sessionId);
	if (!session)
		throw new SdkSessionCliError("session_unavailable", `Session ${sessionId} is not indexed by the broker.`, 1);
	return { ok: true, result: { version: SESSION_ROWS_VERSION, source: "broker", session } };
}

/** Creates a lowercase ULID operation reference for prompt reconciliation. */
export function createOperationRef(now: number = Date.now()): string {
	const crockford = "0123456789abcdefghjkmnpqrstvwxyz";
	let random = 0n;
	for (const byte of randomBytes(10)) random = (random << 8n) | BigInt(byte);
	const value = (BigInt(now) << 80n) | random;
	let encoded = "";
	for (let shift = 125n; shift >= 0n; shift -= 5n) encoded += crockford[Number((value >> shift) & 0x1fn)];
	return encoded;
}

function clientRefFromInput(input: JsonRecord): string | undefined {
	return typeof input.clientRef === "string" ? input.clientRef.trim() : undefined;
}

function assertClientRef(clientRef: string): void {
	if (!clientRef || clientRef.length > PROMPT_CLIENT_REF_MAX_LENGTH)
		throw new SdkSessionCliError(
			"invalid_input",
			`clientRef must be a non-empty string of at most ${PROMPT_CLIENT_REF_MAX_LENGTH} characters.`,
			2,
		);
}

async function requestControl(
	router: SessionRouter,
	sessionId: string,
	operation: string,
	input: JsonRecord,
	args: SdkSessionCliArgs,
): Promise<JsonRecord> {
	const attachment = attachmentFor(router, sessionId);
	const response = await router.request(
		sessionId,
		controlRequestFrame(operation, input, args),
		attachment.generation,
		attachment,
		args.timeoutMs === undefined ? undefined : { timeoutMs: args.timeoutMs },
	);
	throwResponseFailure(response);
	return response;
}

/** Builds the public CLI control envelope without leaking envelope fields into operation input. */
export function controlRequestFrame(
	operation: string,
	input: JsonRecord,
	args: Pick<SdkSessionCliArgs, "confirm" | "idempotencyKey">,
): JsonRecord {
	return {
		type: "control_request",
		operation,
		input,
		confirm: args.confirm === true,
		...(args.idempotencyKey ? { idempotencyKey: args.idempotencyKey } : {}),
	};
}

const BROKER_OPERATOR_ABORT_FIELDS = new Set(["mode", "scope", "operator", "expectedTurnId", "expectedHoldGeneration"]);

export function operatorAbortBrokerRequest(
	sessionId: string,
	operation: string,
	input: JsonRecord,
	args: Pick<SdkSessionCliArgs, "confirm" | "idempotencyKey">,
): JsonRecord | undefined {
	if (operation === "mode.goal.operate" && Object.hasOwn(input, "force"))
		throw new SdkSessionCliError("invalid_input", "Confirm /goal drop --force in the owning terminal instead.", 2);
	if (!Object.hasOwn(input, "operator")) return undefined;
	if (operation !== "turn.abort")
		throw new SdkSessionCliError("invalid_input", "operator is only available for terminal turn.abort.", 2);
	if (input.operator !== true)
		throw new SdkSessionCliError("invalid_input", "turn.abort operator must be true when provided.", 2);
	if (input.mode !== "terminal")
		throw new SdkSessionCliError("invalid_input", 'operator turn.abort requires mode:"terminal".', 2);
	for (const key of Object.keys(input))
		if (!BROKER_OPERATOR_ABORT_FIELDS.has(key))
			throw new SdkSessionCliError(`invalid_input`, `Unknown turn.abort terminal field: ${key}`, 2);
	if (input.scope !== undefined && input.scope !== "turn" && input.scope !== "owned")
		throw new SdkSessionCliError("invalid_input", 'operator turn.abort scope must be "turn" or "owned".', 2);
	if (
		input.expectedTurnId !== undefined &&
		(typeof input.expectedTurnId !== "string" ||
			input.expectedTurnId.length === 0 ||
			input.expectedTurnId.length > 512)
	)
		throw new SdkSessionCliError(
			"invalid_input",
			"turn.abort expectedTurnId must be a nonempty string of at most 512 characters.",
			2,
		);
	if (
		input.expectedHoldGeneration !== undefined &&
		(typeof input.expectedHoldGeneration !== "number" ||
			!Number.isSafeInteger(input.expectedHoldGeneration) ||
			input.expectedHoldGeneration < 0)
	)
		throw new SdkSessionCliError(
			"invalid_input",
			"turn.abort expectedHoldGeneration must be a non-negative safe integer.",
			2,
		);
	if (args.confirm !== true)
		throw new SdkSessionCliError("invalid_input", "operator terminal abort requires --confirm.", 2);
	if (!args.idempotencyKey)
		throw new SdkSessionCliError("invalid_input", "operator terminal abort requires --idempotency-key.", 2);
	return { sessionId, operation: "turn.abort", input, confirm: true };
}

async function requestBrokerOperatorAbort(
	agentDir: string,
	request: JsonRecord,
	args: SdkSessionCliArgs,
): Promise<JsonRecord> {
	const idempotencyKey = args.idempotencyKey;
	if (!idempotencyKey)
		throw new SdkSessionCliError("invalid_input", "operator terminal abort requires --idempotency-key.", 2);
	const discovery = await readSdkBrokerDiscovery(agentDir);
	if (!discovery) throw new SdkSessionCliError("session_unavailable", "SDK broker discovery is unavailable.", 1);
	const timeoutMs = args.timeoutMs ?? SESSION_REQUEST_TIMEOUT_MS;
	const client = await SdkClient.connect(discovery.url, discovery.token, {
		timeoutMs,
		reconnectAttempts: 0,
	});
	let actionFailed = false;
	let actionError: unknown;
	let result!: JsonRecord;
	try {
		const response = await client.global("session.control", request, {
			idempotencyKey,
			timeoutMs,
		});
		const record = object(response);
		if (!record) throw new SdkClientError("protocol_error", "SDK broker returned a malformed control response.");
		throwResponseFailure(record);
		result = record;
	} catch (error) {
		actionFailed = true;
		actionError = error;
	}
	try {
		await client.close();
	} catch {
		if (actionFailed) {
			const failure = normalizeSessionFailure(actionError, args);
			actionError = new PublicCommandFailure({
				...failure.input,
				diagnostics: [...(failure.input.diagnostics ?? []), "broker_cleanup_failed"],
			});
		} else logger.warn("SDK broker client cleanup failed");
	}
	if (actionFailed) throw actionError;
	return result;
}

async function requestQuery(
	router: SessionRouter,
	sessionId: string,
	query: string,
	input: JsonRecord,
	args: SdkSessionCliArgs,
): Promise<JsonRecord> {
	const attachment = attachmentFor(router, sessionId);
	const response = await router.request(
		sessionId,
		{
			type: "query_request",
			query,
			input,
			...(args.cursor === undefined ? {} : { cursor: args.cursor }),
		},
		attachment.generation,
		attachment,
		args.timeoutMs === undefined ? undefined : { timeoutMs: args.timeoutMs },
	);
	throwResponseFailure(response);
	return response;
}

/** Exported for tests: each status poll must stay inside the caller's wait window. */
export async function waitForTerminalStatus(
	router: SessionRouter,
	sessionId: string,
	clientRef: string,
	timeoutMs: number | undefined,
): Promise<{ terminal: boolean; status: string; detail: unknown }> {
	const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
	let status = "unknown";
	let detail: unknown = {};
	for (;;) {
		// Each poll is bounded by what is left of the caller's wait window, twice over.
		// The request budget bounds the reply, and `bounded` bounds the whole poll: a
		// disconnected transport reconnects before the reply timer is even installed,
		// so without the outer bound the router's independent reconnect budget could
		// still dispatch the query after the caller's window closed.
		const remainingMs = deadline === undefined ? undefined : Math.max(1, deadline - Date.now());
		const poll = requestQuery(
			router,
			sessionId,
			"turn.result",
			{ kind: "prompt", clientRef },
			remainingMs === undefined ? {} : { timeoutMs: remainingMs },
		);
		let response: JsonRecord;
		try {
			response =
				remainingMs === undefined
					? await poll
					: await bounded(poll, remainingMs, `Prompt ${clientRef} status poll exceeded the wait window.`);
		} catch (error) {
			// An elapsed wait window is the documented `wait_timeout` outcome with the
			// last observed status, not a transport failure. Anything else — and any
			// failure with window left — is a real error the caller must see.
			if (deadline !== undefined && Date.now() >= deadline && isWaitWindowFailure(error))
				return { terminal: false, status, detail };
			throw error;
		}
		const result = resultObject(response) ?? {};
		status = typeof result.status === "string" ? result.status : "unknown";
		detail = result;
		if (status === "terminal_ok" || status === "failed") return { terminal: true, status, detail: result };
		if (deadline !== undefined && Date.now() >= deadline) return { terminal: false, status, detail: result };
		await Bun.sleep(TAIL_STATUS_POLL_MS);
	}
}

/**
 * True for the failures a poll produces when the wait window itself ends it:
 * the outer bound, the request reply timer, and the uncertain send the transport
 * reports when a request that was already on the wire is abandoned.
 */
function isWaitWindowFailure(error: unknown): boolean {
	if (error instanceof PublicCommandFailure)
		return error.input.kind === "timeout" || error.input.kind === "uncertain_after_send";
	if (error instanceof SdkClientError) return error.code === "timeout" || error.code === "uncertain_after_send";
	return error instanceof SdkSessionCliError && error.code === "timeout";
}

async function runSend(agentDir: string, sessionId: string, args: SdkSessionCliArgs): Promise<unknown> {
	const input = await inputFromArgs(args);
	if (args.text !== undefined && Object.keys(input).length > 0)
		throw new SdkSessionCliError("usage", "Use either --text or one JSON input source for the prompt, not both.", 2);
	const promptInput: JsonRecord = args.text === undefined ? { ...input } : { text: args.text };
	const promptError = validateRequiredPromptText("turn.prompt", promptInput);
	if (promptError) throw new SdkSessionCliError(promptError.code, promptError.message, 2);
	const inputRef = clientRefFromInput(promptInput);
	const clientRef = inputRef ?? args.opRef?.trim() ?? createOperationRef();
	if (args.opRef !== undefined && inputRef !== undefined && inputRef !== args.opRef.trim())
		throw new SdkSessionCliError("usage", "--op-ref must match the clientRef in the JSON input.", 2);
	assertClientRef(clientRef);
	if (inputRef === undefined) promptInput.clientRef = clientRef;
	const invalid = validateAdapterControl("turn.prompt", promptInput);
	if (invalid) throw new SdkSessionCliError(invalid.code, invalid.message, 2);
	let accepted = false;
	try {
		await ensureBroker({ agentDir });

		return await withRouter(agentDir, [sessionId], async router => {
			const response = await requestControl(router, sessionId, "turn.prompt", promptInput, args);
			accepted = true;
			const result: JsonRecord = {
				version: SESSION_ROWS_VERSION,
				operationRef: clientRef,
				status: "accepted",
				receipt: resultObject(response) ?? response,
			};
			if (args.wait === true) {
				const outcome = await waitForTerminalStatus(router, sessionId, clientRef, args.timeoutMs ?? 30_000);
				if (!outcome.terminal)
					throw new SdkSessionCliError(
						"wait_timeout",
						`Prompt ${clientRef} did not reach a terminal state within the wait window.`,
						1,
						{ operationRef: clientRef, status: outcome.status },
					);
				result.status = outcome.status;
				result.statusDetail = outcome.detail;
			}
			return { ok: true, result };
		});
	} catch (error) {
		const failure = normalizeSessionFailure(error, { ...args, sessionId, opRef: clientRef });
		throw new PublicCommandFailure({
			...failure.input,
			...(accepted
				? {
						proof: "accepted" as const,
						kind:
							failure.input.kind === "uncertain_after_send" || failure.input.kind === "timeout"
								? ("wait_timeout" as const)
								: failure.input.kind,
					}
				: failure.input.kind === "busy"
					? // turn.prompt is refused while a turn runs and its admission is released
						// before any execution, so the prompt definitively did not apply.
						{ proof: "pre-effect" as const }
					: {}),
			references: failure.input.references,
		});
	}
}

async function runStatus(
	agentDir: string,
	sessionId: string,
	opRef: string,
	args: SdkSessionCliArgs,
): Promise<unknown> {
	assertClientRef(opRef);
	await ensureBroker({ agentDir });
	return await withRouter(agentDir, [sessionId], async router => {
		const response = await requestQuery(router, sessionId, "turn.result", { kind: "prompt", clientRef: opRef }, args);
		const status = resultObject(response) ?? {};
		const raw = typeof status.status === "string" ? status.status : "unknown";
		return {
			ok: true,
			result: {
				version: SESSION_ROWS_VERSION,
				operationRef: opRef,
				status,
				summary: { completed: raw === "terminal_ok" || raw === "failed" },
			},
		};
	});
}

type CheckpointExtraction = {
	record?: SdkCheckpointRecordV1;
	cursor?: string;
	gap?: SdkRetentionGapV1;
};

function extractCheckpoint(response: unknown): CheckpointExtraction {
	const result = resultObject(response);
	if (!result) return {};
	const gap = toRetentionGapV1(result.gap);
	if (gap !== undefined) return { gap };
	const record = toCheckpointRecordV1(result.checkpoint ?? result);
	const cursor =
		typeof result.checkpointToken === "string" && result.checkpointToken ? result.checkpointToken : undefined;
	return { record, cursor };
}

function extractTranscriptPage(response: unknown): { items: unknown[]; complete: boolean; cursor?: string } {
	const record = object(response);
	const page = object(record?.page) ?? object(resultObject(response)?.page);
	if (!page) return { items: arrayOf(resultObject(response)?.items), complete: true };
	return {
		items: arrayOf(page.items),
		complete: page.complete === true,
		cursor: typeof page.continuationCursor === "string" ? page.continuationCursor : undefined,
	};
}

function mergeTailItems(
	target: SdkTailItemV1[],
	seen: Set<string>,
	items: SdkTailItemV1[],
	include: (kind: string) => boolean,
): void {
	for (const item of items) {
		const key = tailItemKey(item);
		if (seen.has(key)) continue;
		seen.add(key);
		if (include(item.kind)) target.push(item);
	}
}

/** Canonical session-wide ring position of an event item, when the host stated one. */
type TailSeqKey = SdkRingPositionV1;
type TailLocalPosition = Pick<SdkRingPositionV1, "generation" | "seq">;

function isPositionCoordinate(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function malformedPositionError(
	sessionId: string,
	kind: string,
	generation: unknown,
	seq: unknown,
): SdkSessionCliError {
	return new SdkSessionCliError(
		"protocol_error",
		"The event ring stated an incomplete or invalid generation and sequence position.",
		1,
		{
			sessionId,
			kind,
			...(generation === undefined ? {} : { generation }),
			...(seq === undefined ? {} : { seq }),
		},
	);
}

/**
 * Classifies a raw event-ring row's position claim before projection.
 *
 * `toTailItemV1` keeps a coordinate only when it is already a number, so a raw
 * `null` — which is also what a non-finite JS number becomes once it crosses
 * JSON — would lose its property presence and read as genuinely unpositioned.
 * Presence is therefore decided on the raw row, where the claim still exists.
 */
function classifyRawEventPosition(event: unknown): "unpositioned" | "malformed" | "positioned" {
	if (!isRecord(event)) return "unpositioned";
	const hasGeneration = "generation" in event;
	const hasSeq = "seq" in event;
	if (!hasGeneration && !hasSeq) return "unpositioned";
	return isPositionCoordinate(event.generation) && isPositionCoordinate(event.seq) ? "positioned" : "malformed";
}

/**
 * Classifies an event-ring item's claimed position.
 *
 * Only a pair of non-negative safe integers is canonical. Claiming exactly one
 * coordinate, or a negative, fractional, non-finite, or unsafe-integer value,
 * is a malformed claim: the host stated a position it cannot substantiate, so
 * it is never silently downgraded to unpositioned. Claiming neither coordinate
 * is a genuine unpositioned event.
 */
function classifyTailPosition(item: SdkTailItemV1): TailLocalPosition | "unpositioned" | "malformed" {
	if (item.generation === undefined && item.seq === undefined) return "unpositioned";
	if (!isPositionCoordinate(item.generation) || !isPositionCoordinate(item.seq)) return "malformed";
	return { generation: item.generation, seq: item.seq };
}

function tailSeqKey(item: SdkTailItemV1): TailSeqKey | undefined {
	const position = classifyTailPosition(item);
	return typeof position === "string" || !isPositionCoordinate(item.revision)
		? undefined
		: { revision: item.revision, ...position };
}

function compareTailSeqKeys(left: TailSeqKey, right: TailSeqKey): number {
	if (left.revision !== right.revision) return left.revision - right.revision;
	return left.generation !== right.generation ? left.generation - right.generation : left.seq - right.seq;
}

/** Event items split by whether the host stated a canonical ring position. */
type EventTailSegments = { positioned: SdkTailItemV1[]; unpositioned: SdkTailItemV1[] };

/**
 * Merges event items into canonical `(generation, seq)` order and returns only
 * the ones observed for the first time.
 *
 * The Router's attach/live frames and the CLI's explicit replay are out-of-band
 * with each other, so arrival order is not ring order: a live frame can be seen
 * before an older replayed event resolves. Ordering is established at insertion
 * rather than by sorting a completed arrival-order list, so the caller can fold
 * lifecycle state against the same canonical positions the caller returns.
 *
 * Positioned and unpositioned events are kept in separate segments. An
 * unpositioned event states no position, so it can neither be ordered against a
 * positioned event nor act as an anchor that strands positioned events on
 * either side of it; it stays visible in arrival order after the canonical
 * segment.
 */
function mergeEventTailItems(
	target: EventTailSegments,
	seen: Set<string>,
	items: SdkTailItemV1[],
	include: (kind: string) => boolean,
): { merged: SdkTailItemV1[]; malformed: SdkTailItemV1 | undefined } {
	const merged: SdkTailItemV1[] = [];
	for (const item of items) {
		// Validated before dedupe, ordering, or state so a malformed claim can
		// never occupy a key or influence turn state on its way to failing closed.
		const position = classifyTailPosition(item);
		if (position === "malformed") return { merged, malformed: item };
		const key = tailItemKey(item);
		if (seen.has(key)) continue;
		seen.add(key);
		merged.push(item);
		if (!include(item.kind)) continue;
		if (position === "unpositioned") {
			target.unpositioned.push(item);
			continue;
		}
		const orderedPosition = tailSeqKey(item);
		if (orderedPosition === undefined) throw new Error("A positioned tail item has no authoritative revision.");
		let index = target.positioned.length;
		for (; index > 0; index--) {
			const previous = tailSeqKey(target.positioned[index - 1]!);
			if (previous === undefined || compareTailSeqKeys(previous, orderedPosition) <= 0) break;
		}
		target.positioned.splice(index, 0, item);
	}
	return { merged, malformed: undefined };
}

function eventGapToRetentionGap(
	value: unknown,
	frame: JsonRecord,
	record: SdkCheckpointRecordV1 | undefined,
): SdkRetentionGapV1 | undefined {
	const existing = toRetentionGapV1(value);
	if (existing !== undefined) return existing;
	if (!isRecord(value)) return undefined;
	const revision = record?.revision ?? 0;
	if (value.kind === "sequence_gap" && typeof value.fromSeq === "number" && typeof value.toSeq === "number") {
		return {
			code: "retention_gap",
			missing: { from: value.fromSeq, to: value.toSeq },
			resync: {
				revision,
				generation: typeof frame.generation === "number" ? frame.generation : (record?.generation ?? 0),
				seq: typeof frame.lastSeq === "number" ? frame.lastSeq : value.toSeq,
			},
		};
	}
	if (value.kind === "generation_reset" && typeof value.toGeneration === "number")
		return { code: "retention_gap", resync: { revision, generation: value.toGeneration, seq: 0 } };
	return undefined;
}

function tailItemFromRouterFrame(frame: SessionRouterFrame): SdkTailItemV1 | undefined {
	if (frame.name === undefined) return undefined;
	// The replay response is an out-of-band control frame, not an event-ring
	// item. Its generation/lastSeq metadata is a response position, and it
	// intentionally has no event `seq`; projecting it as a tail item would make
	// the strict event-position validator reject every otherwise valid tail.
	if (frame.name === "event_replay_result") return undefined;
	const seq = frame.seq;
	return toTailItemV1(
		{
			kind: frame.name,
			...(frame.revision === undefined ? {} : { revision: frame.revision }),
			...(seq === undefined ? {} : { generation: frame.generation, seq }),
			payload: frame.body,
		},
		{
			kind: frame.name,
			...(frame.revision === undefined ? {} : { revision: frame.revision }),
			...(seq === undefined ? {} : { generation: frame.generation, seq }),
		},
	);
}

function retainedTranscriptUnavailable(): RetainedTranscriptTailError {
	return new RetainedTranscriptTailError("unavailable", "Retained transcript history is unavailable.");
}

function retainedTranscriptOpenFlags(): number {
	const noFollow = process.platform === "win32" ? 0 : fsSync.constants.O_NOFOLLOW;
	if (process.platform !== "win32" && !noFollow) throw retainedTranscriptUnavailable();
	return (
		fsSync.constants.O_RDONLY | noFollow | (process.platform === "win32" ? 0 : (fsSync.constants.O_NONBLOCK ?? 0))
	);
}

function retainedTranscriptIdentityMismatch(): RetainedTranscriptTailError {
	return new RetainedTranscriptTailError(
		"changed",
		"Retained transcript history no longer matches the Broker-selected identity; refusing to replay it.",
	);
}

function matchesRetainedTranscriptIdentity(
	identity: SessionLifecycleSavedSessionIdentity,
	descriptor: fsSync.BigIntStats,
): boolean {
	try {
		return (
			descriptor.isFile() &&
			descriptor.dev === BigInt(identity.dev) &&
			descriptor.ino === BigInt(identity.ino) &&
			descriptor.nlink === BigInt(identity.nlink) &&
			descriptor.size === BigInt(identity.size) &&
			descriptor.mtimeMs === BigInt(identity.mtimeMs) &&
			descriptor.mtimeNs === BigInt(identity.mtimeNs) &&
			descriptor.ctimeNs === BigInt(identity.ctimeNs)
		);
	} catch {
		return false;
	}
}

function matchesRetainedTranscriptStorageIdentity(
	identity: SessionLifecycleSavedSessionIdentity,
	stat: SessionStorageStat,
): boolean {
	try {
		return (
			stat.isFile &&
			stat.dev === BigInt(identity.dev) &&
			stat.ino === BigInt(identity.ino) &&
			(stat.nlink ?? 1n) === BigInt(identity.nlink) &&
			stat.size === identity.size &&
			stat.mtimeMs === identity.mtimeMs &&
			stat.mtimeNs === BigInt(identity.mtimeNs) &&
			stat.ctimeNs === BigInt(identity.ctimeNs)
		);
	} catch {
		return false;
	}
}

function retainedTranscriptCorrupt(): RetainedTranscriptTailError {
	return new RetainedTranscriptTailError(
		"corrupt",
		"Retained transcript history contains unparseable entries; refusing to replay corrupted history.",
	);
}

export async function scanRetainedTranscriptTail(
	reader: RetainedTranscriptTailReader,
	options: { boundaryId?: string } = {},
): Promise<unknown[]> {
	if (!Number.isSafeInteger(reader.size) || reader.size < 0) throw retainedTranscriptUnavailable();
	const entries: unknown[] = [];
	let rowsAfterBoundary = 0;
	let boundaryFound = false;
	let position = reader.size;
	let scannedBytes = 0;
	let scannedLines = 0;
	let trailingFragment = new Uint8Array();
	while (
		position > 0 &&
		(entries.length < TAIL_OFFLINE_MAX_ENTRIES || (options.boundaryId !== undefined && !boundaryFound)) &&
		(options.boundaryId === undefined || !boundaryFound)
	) {
		const remainingBytes = TAIL_OFFLINE_MAX_SCAN_BYTES - scannedBytes;
		if (remainingBytes <= 0)
			throw new RetainedTranscriptTailError(
				"scan_limit",
				"Retained transcript history exceeds the bounded tail replay limit.",
			);
		const length = Math.min(TAIL_OFFLINE_SCAN_CHUNK_BYTES, position, remainingBytes);
		const start = position - length;
		let chunk: Uint8Array;
		try {
			chunk = await reader.readRange(start, position);
		} catch {
			throw retainedTranscriptUnavailable();
		}
		if (chunk.byteLength !== length) throw retainedTranscriptUnavailable();
		scannedBytes += chunk.byteLength;
		const combined = new Uint8Array(chunk.byteLength + trailingFragment.byteLength);
		combined.set(chunk);
		combined.set(trailingFragment, chunk.byteLength);

		let complete = combined;
		let partial = new Uint8Array();
		if (start > 0) {
			const firstNewline = combined.indexOf(0x0a);
			if (firstNewline === -1) {
				if (combined.byteLength > TAIL_OFFLINE_MAX_LINE_BYTES)
					throw new RetainedTranscriptTailError(
						"line_limit",
						"Retained transcript history exceeds the bounded tail replay limit.",
					);
				trailingFragment = combined;
				position = start;
				continue;
			}
			partial = combined.subarray(0, firstNewline);
			complete = combined.subarray(firstNewline + 1);
		}

		let lineEnd = complete.byteLength;
		while (
			lineEnd > 0 &&
			(entries.length < TAIL_OFFLINE_MAX_ENTRIES || (options.boundaryId !== undefined && !boundaryFound)) &&
			(options.boundaryId === undefined || !boundaryFound)
		) {
			const newline = complete.lastIndexOf(0x0a, lineEnd - 1);
			const lineStart = newline < 0 ? 0 : newline + 1;
			const line = complete.subarray(lineStart, lineEnd);
			lineEnd = newline < 0 ? 0 : newline;
			scannedLines++;
			if (scannedLines > TAIL_OFFLINE_MAX_SCANNED_LINES)
				throw new RetainedTranscriptTailError(
					"scan_limit",
					"Retained transcript history exceeds the bounded tail replay limit.",
				);
			if (line.byteLength === 0) continue;
			if (line.byteLength > TAIL_OFFLINE_MAX_LINE_BYTES)
				throw new RetainedTranscriptTailError(
					"line_limit",
					"Retained transcript history exceeds the bounded tail replay limit.",
				);
			try {
				const entry: unknown = JSON.parse(transcriptDecoder.decode(line));
				if (options.boundaryId !== undefined && isRecord(entry) && entry.id === options.boundaryId) {
					if (rowsAfterBoundary > TAIL_OFFLINE_MAX_ENTRIES)
						throw new RetainedTranscriptTailError(
							"boundary_out_of_window",
							"The requested transcript boundary is older than the bounded offline tail window.",
						);
					boundaryFound = true;
				} else if (options.boundaryId !== undefined && !boundaryFound) {
					rowsAfterBoundary++;
				}
				if (entries.length < TAIL_OFFLINE_MAX_ENTRIES) entries.push(entry);
			} catch (error) {
				if (error instanceof RetainedTranscriptTailError) throw error;
				throw retainedTranscriptCorrupt();
			}
		}
		if (entries.length === TAIL_OFFLINE_MAX_ENTRIES && (options.boundaryId === undefined || boundaryFound)) break;
		if (start > 0) {
			if (partial.byteLength > TAIL_OFFLINE_MAX_LINE_BYTES)
				throw new RetainedTranscriptTailError(
					"line_limit",
					"Retained transcript history exceeds the bounded tail replay limit.",
				);
			trailingFragment = partial;
		}
		position = start;
	}
	return entries.reverse();
}

async function readRetainedTranscriptTail(
	savedSession: SessionLifecycleSavedSession,
	afterTranscriptId?: string,
): Promise<unknown[]> {
	const hostStorage = loadHostSessionStorage(undefined, { failOnRejected: true });
	if (hostStorage) {
		try {
			const storage = await hostStorage;
			if (savedSession.identity.size < 0 || !Number.isSafeInteger(savedSession.identity.size))
				throw retainedTranscriptUnavailable();
			let readRangeSnapshot: ((start: number, length: number) => Promise<SessionStorageRangeSnapshot>) | undefined;
			if (storage.readRangeSync) {
				readRangeSnapshot = async (start, length) => storage.readRangeSync!(savedSession.path, start, length);
			} else if (storage.readRange) {
				readRangeSnapshot = (start, length) => storage.readRange!(savedSession.path, start, length);
			} else {
				// Host stores are required to provide readSnapshotSync. Serve bounded tail ranges
				// from that exact descriptor snapshot when both optional range reads are omitted.
				const snapshot = storage.readSnapshotSync(savedSession.path);
				if (!matchesRetainedTranscriptStorageIdentity(savedSession.identity, snapshot.stat))
					throw retainedTranscriptIdentityMismatch();
				if (snapshot.bytes.byteLength !== savedSession.identity.size) throw retainedTranscriptUnavailable();
				readRangeSnapshot = (start, length) => {
					if (
						!Number.isSafeInteger(start) ||
						!Number.isSafeInteger(length) ||
						start < 0 ||
						length < 0 ||
						start > snapshot.bytes.byteLength - length
					)
						return Promise.reject(retainedTranscriptUnavailable());
					return Promise.resolve({ bytes: snapshot.bytes.subarray(start, start + length), stat: snapshot.stat });
				};
			}
			const before = storage.statSync(savedSession.path);
			if (!matchesRetainedTranscriptStorageIdentity(savedSession.identity, before))
				throw retainedTranscriptIdentityMismatch();
			if (before.size !== savedSession.identity.size) throw retainedTranscriptUnavailable();
			const hasher = createHash("sha256");
			for (let offset = 0; offset < before.size; offset += HOST_TAIL_HASH_CHUNK_BYTES) {
				const length = Math.min(HOST_TAIL_HASH_CHUNK_BYTES, before.size - offset);
				const range = await readRangeSnapshot(offset, length);
				if (range.bytes.byteLength !== length) throw retainedTranscriptUnavailable();
				if (!matchesRetainedTranscriptStorageIdentity(savedSession.identity, range.stat))
					throw retainedTranscriptIdentityMismatch();
				hasher.update(range.bytes);
			}
			if (hasher.digest("hex") !== savedSession.identity.sha256) throw retainedTranscriptIdentityMismatch();
			const entries = await scanRetainedTranscriptTail(
				{
					size: before.size,
					readRange: async (start, end) => {
						const range = await readRangeSnapshot(start, end - start);
						if (!matchesRetainedTranscriptStorageIdentity(savedSession.identity, range.stat))
							throw new RetainedTranscriptTailError(
								"changed",
								"Retained transcript history changed while reading; refusing to replay it.",
							);
						return range.bytes;
					},
				},
				{ boundaryId: afterTranscriptId },
			);
			const after = storage.statSync(savedSession.path);
			if (!matchesRetainedTranscriptStorageIdentity(savedSession.identity, after))
				throw new RetainedTranscriptTailError(
					"changed",
					"Retained transcript history changed while reading; refusing to replay it.",
				);
			return entries;
		} catch (error) {
			if (error instanceof RetainedTranscriptTailError) throw error;
			throw retainedTranscriptUnavailable();
		}
	}
	let descriptor: fs.FileHandle | undefined;
	try {
		descriptor = await fs.open(savedSession.path, retainedTranscriptOpenFlags());
		const before = await descriptor.stat({ bigint: true });
		if (!matchesRetainedTranscriptIdentity(savedSession.identity, before)) throw retainedTranscriptIdentityMismatch();
		if (before.size > BigInt(Number.MAX_SAFE_INTEGER)) throw retainedTranscriptUnavailable();
		// Bind every range read to the opened descriptor so a later pathname replacement
		// cannot change the retained history selected by the lifecycle lookup.
		const file = Bun.file(descriptor.fd);
		const entries = await scanRetainedTranscriptTail(
			{
				size: Number(before.size),
				readRange: async (start, end) => new Uint8Array(await file.slice(start, end).arrayBuffer()),
			},
			{ boundaryId: afterTranscriptId },
		);
		const after = await descriptor.stat({ bigint: true });
		if (
			!matchesRetainedTranscriptIdentity(savedSession.identity, after) ||
			before.dev !== after.dev ||
			before.ino !== after.ino ||
			before.size !== after.size ||
			before.mtimeNs !== after.mtimeNs ||
			before.ctimeNs !== after.ctimeNs
		)
			throw new RetainedTranscriptTailError(
				"changed",
				"Retained transcript history changed while reading; refusing to replay it.",
			);
		return entries;
	} catch (error) {
		if (error instanceof RetainedTranscriptTailError) throw error;
		throw retainedTranscriptUnavailable();
	} finally {
		if (descriptor !== undefined) await descriptor.close().catch(() => {});
	}
}

async function offlineTailReplay(
	repo: string,
	agentDir: string,
	sessionId: string,
	row: SdkSessionRowV1,
	afterTranscriptId?: string,
): Promise<unknown> {
	const lifecycle = createBrokerSessionLifecycleService(agentDir);
	const outcome = await lifecycle.list({
		actor: SDK_SESSION_CLI_LIFECYCLE_ACTOR,
		capability: "session.list",
		target: { cwd: repo, resolveSessionId: sessionId },
	});
	if (!outcome.ok) throw lifecyclePublicFailure(outcome);
	if ("rows" in outcome.result)
		throw new SdkSessionCliError(
			"malformed_response",
			"broker returned a scoped result for retained transcript replay",
			1,
		);
	const savedSession = outcome.result.savedSession;
	if (!savedSession)
		throw new SdkSessionCliError(
			"session_unavailable",
			`Session ${sessionId} is stopped and has no retained transcript replay.`,
			1,
		);
	let entries: unknown[];
	try {
		entries = await readRetainedTranscriptTail(savedSession, afterTranscriptId);
	} catch (error) {
		const retained = error instanceof RetainedTranscriptTailError ? error : retainedTranscriptUnavailable();
		throw new SdkSessionCliError("retention_gap", retained.message, 1, {
			code: "retention_gap",
			reason: retained.reason,
		});
	}
	const items = entries.map((entry, index) =>
		toTailItemV1(entry, { kind: "transcript", revision: index + 1, seq: index }),
	);
	// The same contract as a live resume: rows up to and including the id the
	// caller already has are omitted, so a session that stopped between two
	// polls does not replay processed history on the next one. Unknown
	// boundary keeps everything (a duplicate is recoverable; a missing row is not).
	const boundary = afterTranscriptId === undefined ? -1 : items.findIndex(item => item.id === afterTranscriptId);
	return {
		ok: true,
		result: {
			version: SESSION_ROWS_VERSION,
			source: "offline",
			session: row,
			items: boundary >= 0 ? items.slice(boundary + 1) : items,
			terminal: true,
		},
	};
}

async function runLiveTail(
	agentDir: string,
	sessionId: string,
	row: SdkSessionRowV1,
	args: SdkSessionCliArgs,
): Promise<unknown> {
	const include = (kind: string): boolean =>
		kind === "transcript" || args.allEvents === true || DEFAULT_TAIL_KINDS.has(kind);
	// Retained transcript entries keep arrival order; event items are emitted as
	// a canonical positioned segment followed by the arrival-ordered unpositioned
	// segment.
	const transcriptItems: SdkTailItemV1[] = [];
	const eventItems: EventTailSegments = { positioned: [], unpositioned: [] };
	const tailItems = (): SdkTailItemV1[] => [...transcriptItems, ...eventItems.positioned, ...eventItems.unpositioned];
	// Independent dedupe domains. A transcript row may project the same kind,
	// generation, and seq as a real event-ring row; one shared domain would let
	// whichever arrived first suppress the other, and a transcript row is not
	// event-ring authority, so it must never erase lifecycle or conflict
	// evidence.
	const seenTranscript = new Set<string>();
	const seenEvents = new Set<string>();
	// Older hosts omit revision. Match those frames before either path stamps
	// them: attachment and saved-cursor replay can observe different checkpoints.
	const seenRevisionless = new Set<string>();
	const firstDelivery = (item: SdkTailItemV1): boolean => {
		if (item.revision !== undefined || typeof classifyTailPosition(item) !== "object") return true;
		const key = `${item.kind}\u0000${item.generation}\u0000${item.seq}`;
		if (seenRevisionless.has(key)) return false;
		seenRevisionless.add(key);
		return true;
	};
	const liveRevisionBuffer = new TailRevisionBuffer();
	let checkpoint: SdkCheckpointRecordV1 | undefined;
	let transcriptCheckpoint: SdkCheckpointRecordV1 | undefined;
	let gap: SdkRetentionGapV1 | undefined;
	let liveReason: TailExitReason | undefined;
	let resolveLive: ((reason: TailExitReason) => void) | undefined;
	let rejectLive: ((error: SdkSessionCliError) => void) | undefined;
	// Lifecycle state of the newest turn, tracked by canonical ring position
	// rather than arrival order. A terminal event idles the turn and a start
	// event reopens it, but only when that event is canonically at or after the
	// event that last decided the state. An older terminal that arrives late
	// therefore cannot complete a newer turn that is still running, and a newer
	// terminal that arrives early is not undone by replayed history behind it.
	let turnIdle = false;
	let turnStateKey: TailSeqKey | undefined;
	let closed = false;
	let acceptingLiveFrames = true;
	// Lifecycle kind already claimed at each canonical position. A same-kind
	// duplicate never reaches here (dedupe keys include kind), so any entry that
	// disagrees is a host stating two different lifecycle kinds at one position.
	const claimedLifecycleKinds = new Map<string, string>();
	let malformed: SdkSessionCliError | undefined;

	const applyLifecycle = (outcome: { merged: SdkTailItemV1[]; malformed: SdkTailItemV1 | undefined }): void => {
		if (outcome.malformed !== undefined) {
			const item = outcome.malformed;
			malformed ??= malformedPositionError(sessionId, item.kind, item.generation, item.seq);
			rejectLive?.(malformed);
			return;
		}
		for (const item of outcome.merged) {
			const isStart = START_TURN_KINDS.has(item.kind);
			const isClose = CLOSE_EVENT_KINDS.has(item.kind);
			const isLifecycle = isStart || isClose || TERMINAL_TURN_KINDS.has(item.kind);
			const position = isLifecycle ? tailSeqKey(item) : undefined;
			if (position !== undefined) {
				// Every positioned lifecycle kind tail semantics consumes claims its
				// position, close kinds included, and the claim is checked before any
				// kind-specific handling. Checking it after close handling would let a
				// close at a contested position win instead of failing closed, and
				// checking it after the monotonic guard would silently skip a
				// conflicting kind at an already-decided position.
				const positionKey = `${position.revision}\u0000${position.generation}\u0000${position.seq}`;
				const claimed = claimedLifecycleKinds.get(positionKey);
				if (claimed !== undefined && claimed !== item.kind) {
					malformed ??= new SdkSessionCliError(
						"protocol_error",
						"The event ring stated different lifecycle kinds at one generation and sequence.",
						1,
						{
							sessionId,
							generation: position.generation,
							seq: position.seq,
							kinds: [claimed, item.kind].sort(),
						},
					);
					rejectLive?.(malformed);
					return;
				}
				claimedLifecycleKinds.set(positionKey, item.kind);
			}
			if (isClose) closed = true;
			if (!isStart && !TERMINAL_TURN_KINDS.has(item.kind)) continue;
			// An unsequenced lifecycle event states no position, so it cannot be
			// proven at or after a positioned state and must not supersede it. It
			// stays visible in the emitted items either way.
			if (position === undefined && turnStateKey !== undefined) continue;
			if (position !== undefined && turnStateKey !== undefined && compareTailSeqKeys(position, turnStateKey) <= 0)
				continue;
			if (position !== undefined) turnStateKey = position;
			turnIdle = !isStart;
		}
		if (closed) {
			liveReason = "close";
			resolveLive?.("close");
			return;
		}
		if (args.untilIdle === true && turnIdle) resolveLive?.("idle");
	};

	const recordLiveFrame = (attachment: SessionAttachment, frame: SessionRouterFrame): void => {
		if (!acceptingLiveFrames) return;
		if (attachment.sessionId !== sessionId) return;
		const item = tailItemFromRouterFrame(frame);
		if (!item || !firstDelivery(item)) return;
		try {
			applyLifecycle(mergeEventTailItems(eventItems, seenEvents, liveRevisionBuffer.push(item), include));
		} catch (error) {
			malformed ??= new SdkSessionCliError(
				"protocol_error",
				error instanceof Error ? error.message : "A live tail item had no authoritative revision.",
				1,
				{ sessionId, kind: item.kind, generation: item.generation, seq: item.seq },
			);
			rejectLive?.(malformed);
		}
	};

	return await withRouter(
		agentDir,
		[sessionId],
		async router => {
			const attachment = attachmentFor(router, sessionId);
			const checkpointResponse = await router.request(
				sessionId,
				{
					type: "query_request",
					query: "session.checkpoint",
					input: args.cursor === undefined ? {} : { checkpointToken: args.cursor },
				},
				attachment.generation,
				attachment,
				args.timeoutMs === undefined ? undefined : { timeoutMs: args.timeoutMs },
			);
			throwResponseFailure(checkpointResponse);
			const extraction = extractCheckpoint(checkpointResponse);
			checkpoint = extraction.record;
			transcriptCheckpoint = checkpoint;
			gap = extraction.gap;
			if (checkpoint !== undefined)
				applyLifecycle(
					mergeEventTailItems(eventItems, seenEvents, liveRevisionBuffer.resolve(checkpoint.revision), include),
				);
			if (gap !== undefined && args.strict === true)
				throw new SdkSessionCliError(
					"retention_gap",
					"Retained history is missing entries before the checkpoint (strict mode).",
					1,
					gap,
				);

			// Which snapshot to page. A fresh tail pages the checkpoint it was just
			// handed. A resumed tail (`--cursor`) must NOT page the exchanged cursor:
			// that one is pinned to the OLD snapshot at offset 0, so it would replay
			// every row the caller already processed. It pages a fresh snapshot
			// instead and drops rows up to the caller's `--after-transcript-id`, so
			// the result is exactly the transcript delta since the last tail - the
			// rows that carry tool calls and interim assistant text.
			let cursor = extraction.cursor;
			if (args.cursor !== undefined) {
				if (cursor === undefined || checkpoint === undefined)
					throw new SdkSessionCliError(
						"unavailable",
						"The host did not return the exchanged checkpoint needed to resume this tail.",
						1,
					);
				const exchangedCursor = cursor;
				let freshPagingCursor: string | undefined;
				let freshPagingCheckpoint: SdkCheckpointRecordV1 | undefined;
				try {
					const fresh = await router.request(
						sessionId,
						{ type: "query_request", query: "session.checkpoint", input: {} },
						attachment.generation,
						attachment,
						args.timeoutMs === undefined ? undefined : { timeoutMs: args.timeoutMs },
					);
					throwResponseFailure(fresh);
					const freshExtraction = extractCheckpoint(fresh);
					freshPagingCursor = freshExtraction.cursor;
					freshPagingCheckpoint = freshExtraction.record;
					if (freshPagingCursor === undefined || freshPagingCheckpoint === undefined)
						throw new Error("The host returned an incomplete transcript checkpoint.");
				} catch {
					// Keep the exchanged cursor as a complete fallback. Returning only live
					// frames after a failed fresh checkpoint would silently discard the
					// transcript delta the caller is resuming for.
					freshPagingCursor = undefined;
					freshPagingCheckpoint = undefined;
				}
				if (freshPagingCursor !== undefined && freshPagingCheckpoint !== undefined) {
					const pagingCursor = freshPagingCursor;
					const pagingCheckpoint = freshPagingCheckpoint;
					// The exchanged cursor is pinned to the old snapshot. Release it only
					// after the fresh snapshot has been acquired so a failed mint can still
					// page the exchanged snapshot instead of returning partial success.
					let drain: string | undefined = exchangedCursor;
					while (drain !== undefined) {
						try {
							const page = extractTranscriptPage(
								await router.request(
									sessionId,
									{ type: "query_request", query: "transcript.list", input: {}, cursor: drain },
									attachment.generation,
									attachment,
									args.timeoutMs === undefined ? undefined : { timeoutMs: args.timeoutMs },
								),
							);
							drain = page.complete ? undefined : page.cursor;
						} catch {
							// Releasing is best-effort; a pin that cannot be drained expires with its TTL.
							drain = undefined;
						}
					}
					cursor = pagingCursor;
					transcriptCheckpoint = pagingCheckpoint;
					applyLifecycle(
						mergeEventTailItems(
							eventItems,
							seenEvents,
							liveRevisionBuffer.resolve(pagingCheckpoint.revision),
							include,
						),
					);
				} else {
					cursor = exchangedCursor;
					transcriptCheckpoint = checkpoint;
				}
			}
			const transcriptStart = transcriptItems.length;
			while (cursor !== undefined) {
				const response = await router.request(
					sessionId,
					{ type: "query_request", query: "transcript.list", input: {}, cursor },
					attachment.generation,
					attachment,
					args.timeoutMs === undefined ? undefined : { timeoutMs: args.timeoutMs },
				);
				throwResponseFailure(response);
				const page = extractTranscriptPage(response);
				const rev = transcriptCheckpoint?.revision;
				let nextSeq = transcriptItems.length;
				mergeTailItems(
					transcriptItems,
					seenTranscript,
					page.items.map(item => {
						const it = toTailItemV1(item, { kind: "transcript" });
						if (it.revision === undefined && rev !== undefined) it.revision = rev;
						if (it.generation === undefined) it.generation = transcriptCheckpoint?.generation ?? 0;
						if (it.seq === undefined) it.seq = nextSeq++;
						return it;
					}),
					include,
				);
				if (page.complete || page.cursor === undefined) break;
				cursor = page.cursor;
			}
			if (args.cursor !== undefined && args.afterTranscriptId !== undefined) {
				// Drop the rows the caller already has. Unknown boundary (row rotated
				// out, or a different session) → keep everything: a duplicate is
				// recoverable downstream, a silently missing row is not.
				const boundary = transcriptItems.findIndex(
					(item, index) => index >= transcriptStart && item.id === args.afterTranscriptId,
				);
				if (boundary >= 0) transcriptItems.splice(transcriptStart, boundary + 1 - transcriptStart);
			}

			const replayResponse = await router.request(
				sessionId,
				{
					type: "event_replay",
					// A fresh transcript snapshot does not acknowledge any events for the caller.
					...(checkpoint === undefined
						? {}
						: { sinceGeneration: checkpoint.generation, sinceSeq: checkpoint.seq }),
				},
				attachment.generation,
				attachment,
				args.timeoutMs === undefined ? undefined : { timeoutMs: args.timeoutMs },
			);
			throwResponseFailure(replayResponse);
			const replay = object(replayResponse) ?? {};
			const replayGap = eventGapToRetentionGap(replay.gap, replay, transcriptCheckpoint);
			if (replayGap !== undefined) {
				gap = replayGap;
				if (args.strict === true)
					throw new SdkSessionCliError(
						"retention_gap",
						"The event ring dropped entries before the checkpoint (strict mode).",
						1,
						replayGap,
					);
			}
			// Raw rows are validated before projection: `toTailItemV1` drops a
			// non-numeric coordinate, so a null claim would otherwise reach the
			// projected check as a genuinely unpositioned event.
			const rawEvents = arrayOf(replay.events);
			const malformedRaw = rawEvents.find(event => classifyRawEventPosition(event) === "malformed");
			if (malformedRaw !== undefined) {
				const raw = isRecord(malformedRaw) ? malformedRaw : {};
				throw malformedPositionError(
					sessionId,
					typeof raw.kind === "string" ? raw.kind : "event",
					raw.generation,
					raw.seq,
				);
			}
			const replayItems: SdkTailItemV1[] = [];
			for (const event of rawEvents) {
				const it = toTailItemV1(event, { kind: "event" });
				if (!firstDelivery(it)) continue;
				if (it.revision === undefined && transcriptCheckpoint?.revision !== undefined)
					it.revision = transcriptCheckpoint.revision;
				replayItems.push(it);
			}
			applyLifecycle(mergeEventTailItems(eventItems, seenEvents, replayItems, include));
			if (malformed !== undefined) throw malformed;
			if (transcriptCheckpoint !== undefined) {
				const checkpointKey = {
					revision: transcriptCheckpoint.revision,
					generation: transcriptCheckpoint.generation,
					seq: transcriptCheckpoint.seq,
				};
				if (turnStateKey === undefined || compareTailSeqKeys(checkpointKey, turnStateKey) >= 0) {
					turnStateKey = checkpointKey;
					turnIdle = transcriptCheckpoint.idle;
				}
			}
			if (liveReason === undefined && args.untilIdle === true && turnIdle) liveReason = "idle";
			if (liveReason === undefined) {
				const completion = Promise.withResolvers<TailExitReason>();
				resolveLive = completion.resolve;
				rejectLive = completion.reject;
				const timeoutMs = args.timeoutMs ?? 10_000;
				// The wait window closing is not a failure: it is the caller's bound on
				// one tail call, and everything collected inside it (transcript rows,
				// replayed and live events) is a valid, non-terminal observation.
				// Throwing here discarded that observation, so a poller watching a
				// running turn with `--until-idle` saw nothing until the turn ended -
				// every mid-turn tool call and interim line was lost, and the poll
				// itself blocked for the whole window. `terminal: false` says the rest.
				const timer = setTimeout(() => completion.resolve("timeout"), timeoutMs);
				try {
					liveReason = await completion.promise;
				} finally {
					clearTimeout(timer);
					resolveLive = undefined;
					rejectLive = undefined;
				}
			}
			// Freeze collection before minting the caller's continuation. A host can
			// capture the checkpoint watermark and publish a frame before the response
			// reaches us; that frame belongs to the next poll, not behind this cursor.
			acceptingLiveFrames = false;
			// Mint the caller's continuation only after replay and live follow have
			// reached their exit condition. A checkpoint minted earlier can point
			// behind events already included in this response, causing the next poll
			// to replay observations the caller already processed.
			let resumeCursor: string | undefined;
			try {
				const fresh = await router.request(
					sessionId,
					{ type: "query_request", query: "session.checkpoint", input: {} },
					attachment.generation,
					attachment,
					args.timeoutMs === undefined ? undefined : { timeoutMs: args.timeoutMs },
				);
				throwResponseFailure(fresh);
				resumeCursor = extractCheckpoint(fresh).cursor;
			} catch (error) {
				// A closed session has no next poll that could resume, so preserve the
				// complete terminal observation even when the host tears down the
				// connection before it can mint a final cursor. Active and timed-out
				// tails still fail closed: returning them without a continuation would
				// let the caller advance past observations it cannot resume.
				if (liveReason !== "close") {
					if (error instanceof SdkSessionCliError) throw error;
					throw new SdkSessionCliError(
						"unavailable",
						"The host did not return a continuation checkpoint for this tail.",
						1,
						{ sessionId },
					);
				}
			}
			if (resumeCursor === undefined && liveReason !== "close")
				throw new SdkSessionCliError(
					"unavailable",
					"The host did not return a continuation cursor for this tail.",
					1,
					{ sessionId },
				);
			return {
				ok: true,
				result: {
					version: SESSION_ROWS_VERSION,
					source: "session",
					session: row,
					...(checkpoint === undefined ? {} : { checkpoint }),
					// A signed, UNCONSUMED checkpoint cursor to resume from. Carried as
					// `cursor`, not `checkpointToken`: output passes through
					// stripSecretFields, whose /token/i matches the latter by name, so a
					// caller never saw it and no tail could ever be resumed (every poll
					// replayed the whole session). It is an opaque per-grant cursor, not a
					// credential - the same shape `list`/`transcript` already return.
					...(resumeCursor === undefined ? {} : { cursor: resumeCursor }),
					...(gap === undefined ? {} : { gap }),
					items: tailItems(),
					terminal: liveReason === "idle" || liveReason === "close",
				},
			};
		},
		recordLiveFrame,
	);
}

export async function runTail(
	repo: string,
	agentDir: string,
	sessionId: string,
	args: SdkSessionCliArgs,
): Promise<unknown> {
	if (args.cursor !== undefined && args.afterTranscriptId === undefined)
		throw new SdkSessionCliError(
			"usage",
			"--after-transcript-id is required when resuming a session tail with --cursor.",
			2,
		);
	const row = (await sessionRows(agentDir, { resolveSessionId: sessionId })).sessions.find(
		candidate => candidate.sessionId === sessionId,
	);
	if (!row)
		throw new SdkSessionCliError("session_unavailable", `Session ${sessionId} is not indexed by the broker.`, 1);
	if (row.deleted)
		throw new SdkSessionCliError("session_deleted", `Session ${sessionId} was deleted and has no tail.`, 1);
	if (row.live && row.terminalUncertain !== true && args.afterTranscriptId !== undefined && args.cursor === undefined)
		throw new SdkSessionCliError("usage", "--after-transcript-id requires --cursor for a live session tail.", 2);
	if (!row.live || row.terminalUncertain === true)
		return await offlineTailReplay(repo, agentDir, sessionId, row, args.afterTranscriptId);
	return await runLiveTail(agentDir, sessionId, row, args);
}

async function runRawControl(
	agentDir: string,
	sessionId: string,
	operation: string,
	input: JsonRecord,
	args: SdkSessionCliArgs,
): Promise<unknown> {
	const invalid = validateAdapterControl(operation, input, { allowUltrafastTier: true });
	if (invalid) throw new SdkSessionCliError(invalid.code, invalid.message, 2);
	const operatorRequest = operatorAbortBrokerRequest(sessionId, operation, input, args);
	await ensureBroker({ agentDir });
	if (operatorRequest) return await requestBrokerOperatorAbort(agentDir, operatorRequest, args);
	return await withRouter(
		agentDir,
		[sessionId],
		async router => await requestControl(router, sessionId, operation, input, args),
	);
}

async function runRawQuery(
	agentDir: string,
	sessionId: string,
	operation: string,
	input: JsonRecord,
	args: SdkSessionCliArgs,
): Promise<unknown> {
	await ensureBroker({ agentDir });
	return await withRouter(
		agentDir,
		[sessionId],
		async router => await requestQuery(router, sessionId, operation, input, args),
	);
}

function lifecycleMutationRequest(
	operation: LifecycleMutationOperation,
	input: JsonRecord,
	requestKey: string,
	timeoutMs: number | undefined,
): SessionLifecycleMutationRequest {
	const base = {
		actor: SDK_SESSION_CLI_LIFECYCLE_ACTOR,
		requestKey,
		...(timeoutMs === undefined ? {} : { timeoutMs }),
	};
	if (operation === "session.revise") {
		const revision = normalizeSdkRevisionInput(input);
		if (!revision)
			throw new SdkSessionCliError("invalid_input", "session.revise requires valid selection or edit input.", 2);
		return { ...base, operation, capability: operation, target: revision };
	}
	if (operation === "session.create" || operation === "session.fork") {
		if (typeof input.cwd !== "string" || input.cwd.length === 0)
			throw new SdkSessionCliError("invalid_input", `${operation} requires a string cwd in the input payload.`, 2);
		const target = input as JsonRecord & { cwd: string };
		return operation === "session.create"
			? { ...base, operation, capability: operation, target }
			: { ...base, operation, capability: operation, target };
	}
	if (typeof input.sessionId !== "string" || input.sessionId.length === 0)
		throw new SdkSessionCliError(
			"invalid_input",
			`${operation} requires a string sessionId in the input payload.`,
			2,
		);
	const target = input as JsonRecord & { sessionId: string };

	if (operation === "session.resume") return { ...base, operation, capability: operation, target };
	if (operation === "session.close") return { ...base, operation, capability: operation, target };
	if (operation === "session.reconcile_uncertain")
		return {
			...base,
			operation,
			capability: operation,
			target: input as unknown as SessionReconcileUncertainTarget,
		};
	return { ...base, operation, capability: "session.delete", target };
}

async function resolveCloseAuthority(
	lifecycle: SessionLifecycleService,
	sessionId: string,
): Promise<{
	authority: { endpointGeneration: number; endpointIncarnation: string };
	retryStoredUncertain: boolean;
}> {
	const listed = await lifecycle.list({
		actor: SDK_SESSION_CLI_LIFECYCLE_ACTOR,
		capability: "session.list",
		target: { resolveSessionId: sessionId },
	});
	if (!listed.ok) throw new SdkSessionCliError(listed.error.code, listed.error.message, 1);
	if (!("sessions" in listed.result))
		throw new SdkSessionCliError("malformed_response", "broker returned a scoped result for session close", 1);
	const row = listed.result.sessions.find(session => session.sessionId === sessionId);
	if (row === undefined) throw sdkPublicFailure("not_found", { sessionId }, "pre-effect");
	if (
		typeof row.endpointGeneration !== "number" ||
		!Number.isSafeInteger(row.endpointGeneration) ||
		row.endpointGeneration <= 0 ||
		typeof row.endpointIncarnation !== "string" ||
		!/^[a-f0-9]{64}$/u.test(row.endpointIncarnation)
	)
		// Refused while resolving authority: no close request was sent and no key was bound.
		throw sdkPublicFailure("session_unavailable", { sessionId }, "pre-send");
	return {
		authority: { endpointGeneration: row.endpointGeneration, endpointIncarnation: row.endpointIncarnation },
		retryStoredUncertain: row.terminal === true || row.terminalUncertain === true,
	};
}

function sessionCloseRequestKey(
	sessionId: string,
	authority: { endpointGeneration: number; endpointIncarnation: string },
): string {
	return `${SDK_SESSION_CLI_LIFECYCLE_ACTOR.namespace}:session.close:${sessionId}:${authority.endpointGeneration}:${authority.endpointIncarnation}`;
}

/**
 * The lookup route returns its structured outcome directly: it never passes through the
 * public error envelope (nor its 8192-byte budget), and `stripSecretFields` only drops
 * secret-shaped field *names*, not a broker-controlled `message` body. A conflict message
 * can carry request keys, paths, or credentials, so exactly that code carries the same
 * fixed, cause-neutral text as the public diagnostic. Every other code — including unknown,
 * near-miss, and prototype-shaped ones — is left undiagnosed and unchanged.
 */
function sanitizedLookupOutcome(outcome: SessionLifecycleLookupOutcome): SessionLifecycleLookupOutcome {
	if (outcome.ok || outcome.error.code !== "idempotency_conflict") return outcome;
	return {
		...outcome,
		error: { ...outcome.error, message: PUBLIC_COMMAND_DIAGNOSTICS.lifecycle_idempotency_conflict },
	};
}

async function runRawGlobal(
	agentDir: string,
	operation: string,
	input: JsonRecord,
	args: SdkSessionCliArgs,
	lifecycleOverride?: SessionLifecycleService,
	derivedCloseRequestKey?: string,
): Promise<unknown> {
	if (args.page && operation !== "session.list")
		throw new SdkSessionCliError("usage", "--page is only available for raw global session.list.", 2);
	if (operation === "session.list") {
		await ensureBroker({ agentDir });
		const pageInput = { ...input };
		if (args.cursor !== undefined) {
			if (pageInput.cursor !== undefined && pageInput.cursor !== args.cursor)
				throw new SdkSessionCliError("usage", "--cursor must match the cursor in --json-input.", 2);
			pageInput.cursor = args.cursor;
		}
		if (args.limit !== undefined) {
			if (pageInput.limit !== undefined && pageInput.limit !== args.limit)
				throw new SdkSessionCliError("usage", "--limit must match the limit in --json-input.", 2);
			pageInput.limit = args.limit;
		}
		return await withRouter(
			agentDir,
			BROKER_ONLY,
			async router =>
				await (args.page ? singleSessionListPage(router, pageInput) : paginatedSessionList(router, pageInput)),
		);
	}
	if (operation === "session.lookup") {
		if (!args.idempotencyKey)
			throw new SdkSessionCliError("invalid_input", "--idempotency-key is required for session lookup.", 2);
		const lifecycle = lifecycleOverride ?? createBrokerSessionLifecycleService(agentDir);
		return sanitizedLookupOutcome(
			await lifecycle.lookup({
				actor: SDK_SESSION_CLI_LIFECYCLE_ACTOR,
				capability: "session.lookup",
				operation: "session.create",
				requestKey: args.idempotencyKey,
				target: input,
			}),
		);
	}
	if (operation === "session.exit_receipt" || operation === "session.acknowledge_exit_receipt") {
		await ensureBroker({ agentDir });
		const discovery = await readSdkBrokerDiscovery(agentDir);
		if (!discovery) throw new SdkSessionCliError("broker_unavailable", "SDK broker discovery is unavailable.", 1);
		const client = await SdkClient.connect(discovery.url, discovery.token);
		try {
			return await client.global(operation, input);
		} finally {
			try {
				await client.close();
			} catch (error) {
				logger.warn("SDK exit receipt client cleanup failed", {
					operation,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}
	if (!isLifecycleOperation(operation))
		throw new SdkSessionCliError("unknown_operation", `Unknown global operation: ${operation}`, 1);
	if (!args.idempotencyKey)
		throw new SdkSessionCliError("invalid_input", "--idempotency-key is required for lifecycle operations.", 2);
	const lifecycle = lifecycleOverride ?? createBrokerSessionLifecycleService(agentDir);
	const timeoutMs = lifecycleRequestTimeoutMs(operation, input);
	let response = await lifecycle.execute(lifecycleMutationRequest(operation, input, args.idempotencyKey, timeoutMs));
	if (
		derivedCloseRequestKey !== undefined &&
		operation === "session.close" &&
		!response.ok &&
		response.error.code === "terminal_uncertain" &&
		input.ifIdle !== true &&
		input.forceRetireStale !== true &&
		input.forceReleaseStaleWorktree !== true
	) {
		const recoveryKey = `${derivedCloseRequestKey}:recovery`;
		response = await lifecycle.execute(lifecycleMutationRequest(operation, input, recoveryKey, timeoutMs));
	}
	try {
		if (!response.ok) {
			const failure = lifecyclePublicFailure(response);
			// Ordinary close checks for an indexed target before dispatching close or
			// signalling it. Do not generalize that proof to other lifecycle operations
			// or the separate stale-retirement path.
			if (operation === "session.close" && input.forceRetireStale !== true && response.error.code === "not_found")
				throw new PublicCommandFailure({ ...failure.input, proof: "pre-effect" });
			throw failure;
		}
	} catch (error) {
		const failure = normalizeSessionFailure(error, {
			...args,
			sessionId: typeof input.sessionId === "string" ? input.sessionId : args.sessionId,
		});
		// The raw global command path does not name the operation; carry it so a busy or stale
		// close gets close guidance (wait and retry the same key) instead of steering advice.
		throw operation === "session.close"
			? new PublicCommandFailure({ ...failure.input, sessionClose: true })
			: failure;
	}
	return response;
}

function rawKind(action: string, args: SdkSessionCliArgs): SdkSessionCliRawKind | undefined {
	if (action === "raw")
		return args.rawAction === "control" || args.rawAction === "query" || args.rawAction === "global"
			? args.rawAction
			: undefined;
	return action === "control" || action === "query" || action === "global" ? action : undefined;
}

function warnIfRepoIgnoredForExactSession(args: SdkSessionCliArgs): void {
	const action = args.action;
	const exactSessionAction =
		action === "inspect" ||
		action === "send" ||
		action === "status" ||
		action === "query" ||
		(action === "raw" && args.rawAction === "query");
	if (args.repo !== undefined && exactSessionAction)
		process.stderr.write(
			"Warning: --repo is ignored for exact-session commands; the session ID selects the broker target.\n",
		);
}

/** Runs the broker-bound `gjc sdk session` command family without exposing endpoint credentials. */
export async function runSdkSessionCli(
	args: SdkSessionCliArgs,
	writeOutput: (value: unknown) => void = writeJson,
	setExitCode: (exitCode: 1 | 2) => void = exitCode => {
		process.exitCode = exitCode;
	},
	deps: SdkSessionCliDependencies = {},
): Promise<void> {
	try {
		const action = args.action;
		if (
			action !== "list" &&
			action !== "search" &&
			action !== "inspect" &&
			action !== "send" &&
			action !== "status" &&
			action !== "tail" &&
			action !== "close" &&
			action !== "retire" &&
			action !== "raw" &&
			action !== "control" &&
			action !== "query" &&
			action !== "global"
		)
			throw new SdkSessionCliError(
				"usage",
				"Expected one of: list, inspect, send, status, tail, close, retire, raw (control|query|global).",
				2,
			);
		const agentDir = path.resolve(args.agentDir ?? getAgentDir());
		if (action === "list") {
			writeOutput(stripSecretFields(await runList(agentDir, args)));
			return;
		}
		if (action === "search") {
			const search = await runSdkSearch(args);
			writeOutput(args.json === true ? search.result : renderSdkSearchTable(search.result));
			return;
		}
		if (action === "inspect") {
			writeOutput(stripSecretFields(await runInspect(agentDir, requireValue(args.sessionId, "<sessionId>"))));
			warnIfRepoIgnoredForExactSession(args);
			return;
		}
		if (action === "send") {
			writeOutput(stripSecretFields(await runSend(agentDir, requireValue(args.sessionId, "<sessionId>"), args)));
			warnIfRepoIgnoredForExactSession(args);
			return;
		}
		if (action === "status") {
			writeOutput(
				stripSecretFields(
					await runStatus(
						agentDir,
						requireValue(args.sessionId, "<sessionId>"),
						requireValue(args.opRef, "<opRef>"),
						args,
					),
				),
			);
			warnIfRepoIgnoredForExactSession(args);
			return;
		}
		if (action === "tail") {
			writeOutput(
				stripSecretFields(
					await runTail(args.repo ?? process.cwd(), agentDir, requireValue(args.sessionId, "<sessionId>"), args),
				),
			);
			return;
		}
		if (action === "close") {
			const sessionId = requireValue(args.sessionId, "<sessionId>");
			const input = await inputFromArgs(args);
			if (input.sessionId !== undefined && input.sessionId !== sessionId)
				throw new SdkSessionCliError("invalid_input", "Close sessionId does not match the selected session.", 2);
			if (args.ifIdle && Object.hasOwn(input, "ifIdle") && input.ifIdle !== true)
				throw new SdkSessionCliError("invalid_input", "--if-idle conflicts with the JSON input ifIdle value.", 2);
			const secretError = validateAdapterSecretFields("session.close", input);
			if (secretError) throw new SdkSessionCliError(secretError.code, secretError.message, 2);
			const lifecycle = deps.lifecycleService ?? createBrokerSessionLifecycleService(agentDir);
			const hasExplicitAuthority =
				Object.hasOwn(input, "endpointGeneration") || Object.hasOwn(input, "endpointIncarnation");
			let authority: { endpointGeneration: number; endpointIncarnation: string } | undefined;
			let retryStoredUncertain = false;
			if (hasExplicitAuthority) {
				authority =
					typeof input.endpointGeneration === "number" &&
					Number.isSafeInteger(input.endpointGeneration) &&
					input.endpointGeneration > 0 &&
					typeof input.endpointIncarnation === "string" &&
					/^[a-f0-9]{64}$/u.test(input.endpointIncarnation)
						? { endpointGeneration: input.endpointGeneration, endpointIncarnation: input.endpointIncarnation }
						: undefined;
			} else {
				const resolved = await resolveCloseAuthority(lifecycle, sessionId);
				authority = resolved.authority;
				retryStoredUncertain = resolved.retryStoredUncertain;
			}
			if (hasExplicitAuthority && authority === undefined)
				throw new SdkSessionCliError(
					"invalid_input",
					"endpointGeneration and endpointIncarnation must identify a valid endpoint authority.",
					2,
				);
			const target = { ...input, sessionId, ...(authority ?? {}), ...(args.ifIdle ? { ifIdle: true } : {}) };
			const derivedRequestKey = args.idempotencyKey === undefined;
			const requestKey =
				args.idempotencyKey ??
				`${sessionCloseRequestKey(sessionId, authority!)}${target.ifIdle === true ? ":if-idle" : ""}`;
			// Closing never attaches: a Router attachment registers this process as a
			// live client and renews the host's abandonment window, which is the
			// opposite of what a close is for. The Broker answers the lifecycle
			// mutation over its own client.
			//
			// The default request key is scoped to the current endpoint generation and
			// incarnation. A retry for one live host replays, while a resumed host with
			// the same session id receives a fresh lifecycle identity.
			writeOutput(
				stripSecretFields(
					await runRawGlobal(
						agentDir,
						"session.close",
						target,
						{
							...args,
							idempotencyKey: requestKey,
						},
						lifecycle,
						derivedRequestKey && retryStoredUncertain ? requestKey : undefined,
					),
				),
			);
			return;
		}
		if (action === "retire") {
			const sessionId = requireValue(args.sessionId, "<sessionId>");
			const input = await inputFromArgs(args);
			if (input.sessionId !== undefined && input.sessionId !== sessionId)
				throw new SdkSessionCliError(
					"invalid_input",
					"Retirement sessionId does not match the selected session.",
					2,
				);
			const secretError = validateAdapterSecretFields("session.reconcile_uncertain", input);
			if (secretError) throw new SdkSessionCliError(secretError.code, secretError.message, 2);
			writeOutput(
				stripSecretFields(
					await runRawGlobal(agentDir, "session.reconcile_uncertain", { ...input, sessionId }, args),
				),
			);
			return;
		}

		const kind = rawKind(requireValue(action, "<verb>"), args);
		if (!kind) throw new SdkSessionCliError("usage", "raw requires one of: control, query, global.", 2);
		const operation = kind === "query" ? requireValue(args.query, "--query") : requireValue(args.operation, "--op");
		if (isRawSpawnOperation(kind, operation))
			throw sdkPublicFailure("adapter_operation_prohibited", undefined, "pre-effect");
		const dispositionError = cliOperationError(kind, operation);
		if (dispositionError) throw sdkPublicFailure(dispositionError.code, undefined, "pre-effect");
		if (isEndpointOperation(operation))
			throw sdkPublicFailure("endpoint_credential_forbidden", undefined, "pre-effect");
		const input = await inputFromArgs(args);
		const secretError = validateAdapterSecretFields(operation, input);
		if (secretError) throw new SdkSessionCliError(secretError.code, secretError.message, 2);
		if (kind === "global") {
			const result = await runRawGlobal(agentDir, operation, input, args, deps.lifecycleService);
			writeOutput(stripSecretFields(result));
			if (isRecord(result) && result.ok === false) setExitCode(1);
			return;
		}
		const sessionId = requireValue(args.sessionId, "<sessionId>");
		writeOutput(
			stripSecretFields(
				kind === "control"
					? await runRawControl(agentDir, sessionId, operation, input, args)
					: await runRawQuery(agentDir, sessionId, operation, input, args),
			),
		);
		warnIfRepoIgnoredForExactSession(args);
	} catch (error) {
		throw normalizeSessionFailure(error, args);
	}
}
