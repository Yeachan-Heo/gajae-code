import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import http2 from "node:http2";
import type * as tls from "node:tls";
import { create, fromBinary, fromJson, type JsonValue, toBinary, toJson } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { $env, extractHttpStatusFromError, sanitizeText } from "@gajae-code/utils";
import { modelUsesSampledVideoFrames } from "../model-thinking";
import { calculateCost } from "../models";
import type {
	Api,
	AssistantMessage,
	Context,
	CursorExecHandlerResult,
	CursorExecHandlers,
	CursorMcpCall,
	CursorShellStreamCallbacks,
	CursorToolResultHandler,
	ImageContent,
	Message,
	Model,
	StreamFunction,
	StreamOptions,
	TextContent,
	ThinkingContent,
	Tool,
	ToolCall,
	ToolResultMessage,
} from "../types";
import { neutralizeReservedControlTokens, normalizeSystemPrompts } from "../utils";
import { kProviderResolvedToolCall } from "../utils/block-symbols";
import { AssistantMessageEventStream } from "../utils/event-stream";
import { transportFailureFacts } from "../utils/fallback-transport";
import { FirstEventTimeoutError, getStreamFirstEventTimeoutMs, getStreamIdleTimeoutMs } from "../utils/idle-iterator";
import {
	finalizeProviderDispatch,
	invokeProviderDispatch,
	isLocalDispatchRefusalError,
	markLocalDispatchRefusal,
	type ProviderDispatchFinalizer,
} from "../utils/provider-dispatch";
import { connectProxiedSocket, getProxyForUrl } from "../utils/proxy";
import { formatErrorMessageWithRetryAfter } from "../utils/retry-after";
import { projectSampledVideoFrames } from "../utils/sampled-video";
import { flattenToolRootCombinators, toolWireSchema } from "../utils/schema";
import { CURSOR_COMPOSER_EDIT_DISCIPLINE_PROMPT, isComposerHarnessModel } from "./composer-discipline";
import { CURSOR_CLIENT_VERSION } from "./cursor/client-version";
import {
	buildMcpStateResult,
	buildNeutralHookResult,
	buildPiBashError,
	buildPiBashResult,
	buildPiEditError,
	buildPiEditRejected,
	buildPiEditResult,
	buildPiFindError,
	buildPiFindResult,
	buildPiGrepError,
	buildPiGrepResult,
	buildPiLsError,
	buildPiLsResult,
	buildPiReadError,
	buildPiReadResult,
	buildPiWriteError,
	buildPiWriteRejected,
	buildPiWriteResult,
	piEscapeRegexLiteral,
	piJoinPath,
	piLimit,
	piLsPath,
	piReadDisplayPath,
	piTimeout,
} from "./cursor/exec-modern";
import type { CursorRule, McpToolDefinition, RequestedModel_ModelParameterbytes } from "./cursor/gen/agent_pb";
import {
	AgentClientMessageSchema,
	AgentConversationTurnStructureSchema,
	AgentRunRequestSchema,
	type AgentServerMessage,
	AgentServerMessageSchema,
	AssistantMessageSchema,
	BackgroundShellSpawnResultSchema,
	ClientHeartbeatSchema,
	ComputerUseResultSchema,
	ConversationActionSchema,
	type ConversationStateStructure,
	ConversationStateStructureSchema,
	ConversationStepSchema,
	ConversationTokenDetailsSchema,
	ConversationTurnStructureSchema,
	CursorRuleSchema,
	CursorRuleSource,
	CursorRuleTypeGlobalSchema,
	CursorRuleTypeSchema,
	DeleteErrorSchema,
	DeleteRejectedSchema,
	DeleteResultSchema,
	DeleteSuccessSchema,
	DiagnosticsErrorSchema,
	DiagnosticsRejectedSchema,
	DiagnosticsResultSchema,
	DiagnosticsSuccessSchema,
	ExecClientControlMessageSchema,
	type ExecClientMessage,
	ExecClientMessageSchema,
	ExecClientStreamCloseSchema,
	ExecClientThrowSchema,
	type ExecServerMessage,
	FetchErrorSchema,
	FetchResultSchema,
	GetBlobResultSchema,
	GrepContentMatchSchema,
	GrepContentResultSchema,
	GrepCountResultSchema,
	GrepErrorSchema,
	type GrepFileCount,
	GrepFileCountSchema,
	GrepFileMatchSchema,
	GrepFilesResultSchema,
	GrepResultSchema,
	GrepSuccessSchema,
	type GrepUnionResult,
	GrepUnionResultSchema,
	KvClientMessageSchema,
	type KvServerMessage,
	ListMcpResourcesExecResultSchema,
	type LsDirectoryTreeNode,
	type LsDirectoryTreeNode_File,
	LsDirectoryTreeNode_FileSchema,
	LsDirectoryTreeNodeSchema,
	LsErrorSchema,
	LsRejectedSchema,
	LsResultSchema,
	LsSuccessSchema,
	McpAllowlistPrecheckResultSchema,
	McpErrorSchema,
	McpImageContentSchema,
	McpResultSchema,
	McpSuccessSchema,
	McpTextContentSchema,
	McpToolDefinitionSchema,
	McpToolNotFoundSchema,
	McpToolResultContentItemSchema,
	ModelDetailsSchema,
	ReadErrorSchema,
	ReadMcpResourceExecResultSchema,
	ReadRejectedSchema,
	ReadResultSchema,
	ReadSuccessSchema,
	RecordScreenResultSchema,
	RequestContextResultSchema,
	RequestContextSchema,
	RequestContextSuccessSchema,
	RequestedModel_ModelParameterbytesSchema,
	RequestedModelSchema,
	ResumeActionSchema,
	SelectedContextSchema,
	SelectedImageSchema,
	SetBlobResultSchema,
	ShellAllowlistPrecheckResultSchema,
	type ShellArgs,
	ShellFailureSchema,
	ShellRejectedSchema,
	type ShellResult,
	ShellResultSchema,
	type ShellStream,
	ShellStreamExitSchema,
	ShellStreamSchema,
	ShellStreamStartSchema,
	ShellStreamStderrSchema,
	ShellStreamStdoutSchema,
	ShellSuccessSchema,
	UserMessageActionSchema,
	UserMessageSchema,
	WebFetchAllowlistPrecheckResultSchema,
	WriteErrorSchema,
	WriteRejectedSchema,
	WriteResultSchema,
	WriteShellStdinErrorSchema,
	WriteShellStdinResultSchema,
	WriteSuccessSchema,
} from "./cursor/gen/agent_pb";

export const CURSOR_API_URL = "https://api2.cursor.sh";
export { CURSOR_CLIENT_VERSION };

interface CursorConversationContext {
	endpointKey: string;
	credentialKey: string;
	modelKey: string;
	systemPromptKey: string;
	customSystemPromptKey: string;
	toolsKey: string;
	messageKeys: string[];
}

interface CursorConversationCacheEntry {
	state: ConversationStateStructure;
	blobs: Map<string, Uint8Array>;
	context: CursorConversationContext;
}

const conversationCache = new Map<string, CursorConversationCacheEntry>();
// A capped non-abortable mutation may outlive the provider turn. Keep a
// conversation-scoped lock until the actual handler settles so a retry or a
// later turn cannot start another request while the detached mutation is still
// changing local state.
const conversationMutationLocks = new Map<string, Promise<void>>();

// F15: bound the module-global conversation caches so long-lived / many-session use cannot
// grow them without limit. LRU by conversation count + TTL on idle conversations.
const CURSOR_MAX_CONVERSATIONS = 64;
const CURSOR_CONVERSATION_TTL_MS = 60 * 60 * 1000;
const conversationLastAccess = new Map<string, number>();

const conversationMutationLockReservations = new Set<string>();

function reserveCursorMutationLock(conversationId: string): boolean {
	if (conversationMutationLocks.has(conversationId) || conversationMutationLockReservations.has(conversationId))
		return false;
	if (conversationMutationLocks.size + conversationMutationLockReservations.size >= CURSOR_MAX_CONVERSATIONS) {
		return false;
	}
	conversationMutationLockReservations.add(conversationId);
	return true;
}

function releaseCursorMutationLockReservation(conversationId: string): void {
	conversationMutationLockReservations.delete(conversationId);
}

function registerCursorMutationLock(conversationId: string, lock: Promise<void>): void {
	conversationMutationLocks.set(conversationId, lock);
	void lock.then(() => {
		if (conversationMutationLocks.get(conversationId) === lock) conversationMutationLocks.delete(conversationId);
	});
}

/** Drop all cached state + blob bytes for a conversation (F15 bound + session-teardown hook). */
export function disposeCursorConversation(conversationId: string): void {
	conversationCache.delete(conversationId);
	conversationLastAccess.delete(conversationId);
}

async function waitForCursorSetup<T>(
	setup: Promise<T>,
	signal: AbortSignal | undefined,
	timeoutMs: number | undefined,
	timeoutError: () => Error,
): Promise<T> {
	setup.catch(() => {});
	const deadline = Promise.withResolvers<never>();
	deadline.promise.catch(() => {});
	const deadlineTimer =
		timeoutMs !== undefined && timeoutMs > 0
			? setTimeout(() => deadline.reject(timeoutError()), timeoutMs)
			: undefined;
	const aborted = Promise.withResolvers<never>();
	aborted.promise.catch(() => {});
	const onAbort = () => aborted.reject(cursorAbortError(signal!));
	if (signal) {
		signal.addEventListener("abort", onAbort, { once: true });
		if (signal.aborted) onAbort();
	}
	try {
		const racers: Promise<T | never>[] = [setup];
		if (deadlineTimer) racers.push(deadline.promise);
		if (signal) racers.push(aborted.promise);
		return await Promise.race(racers);
	} finally {
		if (signal) signal.removeEventListener("abort", onAbort);
		if (deadlineTimer) clearTimeout(deadlineTimer);
	}
}

async function waitForCursorMutationLock(
	conversationId: string,
	signal: AbortSignal | undefined,
	timeoutMs: number | undefined,
	timeoutError: () => Error,
): Promise<void> {
	const lock = conversationMutationLocks.get(conversationId);
	if (!lock) return;
	if (signal?.aborted) throw cursorAbortError(signal);
	const deadline = Promise.withResolvers<never>();
	deadline.promise.catch(() => {});
	const deadlineTimer =
		timeoutMs !== undefined && timeoutMs > 0
			? setTimeout(() => deadline.reject(timeoutError()), timeoutMs)
			: undefined;
	const aborted = Promise.withResolvers<never>();
	aborted.promise.catch(() => {});
	const onAbort = () => aborted.reject(cursorAbortError(signal!));
	if (signal) signal.addEventListener("abort", onAbort, { once: true });
	try {
		const racers: Promise<never>[] = [deadline.promise];
		if (signal) racers.push(aborted.promise);
		await Promise.race([lock, ...racers]);
	} finally {
		if (signal) signal.removeEventListener("abort", onAbort);
		if (deadlineTimer) clearTimeout(deadlineTimer);
	}
}

/** Refresh recency for a conversation and evict TTL-stale / LRU-overflow entries (F15). */
function touchCursorConversation(conversationId: string): void {
	const now = Date.now();
	for (const [id, ts] of conversationLastAccess) {
		if (id !== conversationId && now - ts > CURSOR_CONVERSATION_TTL_MS) disposeCursorConversation(id);
	}
	conversationLastAccess.set(conversationId, now);
	const entry = conversationCache.get(conversationId);
	if (entry !== undefined) {
		conversationCache.delete(conversationId);
		conversationCache.set(conversationId, entry);
	}
	while (conversationCache.size > CURSOR_MAX_CONVERSATIONS) {
		const oldest = conversationCache.keys().next().value;
		if (oldest === undefined || oldest === conversationId) break;
		disposeCursorConversation(oldest);
	}
}

export interface CursorOptions extends StreamOptions {
	customSystemPrompt?: string;
	conversationId?: string;
	execHandlers?: CursorExecHandlers;
	onToolResult?: CursorToolResultHandler;
}

const CONNECT_END_STREAM_FLAG = 0b00000010;
const CURSOR_MAX_PENDING_SERVER_MESSAGES = 256;
const CURSOR_MAX_QUEUED_SERVER_BYTES = 64 * 1024 * 1024;
// Connect frames routinely carry tool payloads and checkpoint blobs larger than
// 4 KiB. Keep a finite protocol bound for hostile peers, but do not reject
// valid server messages merely because they exceed the old debug-text limit.
const CURSOR_MAX_GRPC_MESSAGE_LENGTH = 16 * 1024 * 1024;
// A held exec cannot be allowed to turn the response stream into an unbounded
// staging area. One maximum-sized frame plus its envelope is enough to retain
// a complete frame while parser backpressure is active; additional input is a
// protocol failure rather than silently dropping raw progress.
const CURSOR_MAX_PENDING_SERVER_BYTES = CURSOR_MAX_GRPC_MESSAGE_LENGTH + 5;
// The conversation blob store is a content-addressed cache written by BOTH
// sides: request construction stores one blob per history message plus the
// per-turn structures, and the server stores its own state through `setBlob`.
// Bound it by bytes only. A separate entry ceiling was below the working set of
// an ordinary long session — a few hundred small blobs — so it rejected writes
// while the store held well under a megabyte.
const CURSOR_MAX_BLOB_STORE_BYTES = 64 * 1024 * 1024;
const CURSOR_BLOB_ID_BYTES = 32;

/** Exported for deterministic validation of fragmented Connect progress. */
export function isPlausibleCursorConnectProgressForTest(
	bufferedLength: number,
	flags: number,
	messageLength?: number,
): boolean {
	if (bufferedLength <= 0 || (flags & ~CONNECT_END_STREAM_FLAG) !== 0) return false;
	if (bufferedLength < 5) return true;
	return messageLength !== undefined && messageLength <= CURSOR_MAX_GRPC_MESSAGE_LENGTH;
}
const CURSOR_MAX_GRPC_ERROR_MESSAGE_LENGTH = 4096;
const CURSOR_EXEC_DEADLINE_MULTIPLIER = 4;
const CURSOR_MIN_EXEC_DEADLINE_MS = 100;

interface CursorPendingChunk {
	bytes: Buffer;
	offset: number;
	next: CursorPendingChunk | null;
}

/**
 * Bounded response staging for Connect frames. Incoming HTTP/2 chunks are
 * retained by reference and consumed from the head; a frame split across
 * chunks is copied once for protobuf decoding instead of repeatedly growing a
 * single Buffer with Buffer.concat.
 */
class CursorPendingBuffer {
	#head: CursorPendingChunk | null = null;
	#tail: CursorPendingChunk | null = null;
	#byteLength = 0;
	#lookup: {
		logicalOffset: number;
		chunk: CursorPendingChunk;
		chunkOffset: number;
	} | null = null;

	get length(): number {
		return this.#byteLength;
	}

	append(bytes: Uint8Array): void {
		if (bytes.length === 0) return;
		const chunk: CursorPendingChunk = {
			bytes: Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes),
			offset: 0,
			next: null,
		};
		if (this.#tail) this.#tail.next = chunk;
		else this.#head = chunk;
		this.#tail = chunk;
		this.#byteLength += chunk.bytes.length;
	}

	clear(): void {
		this.#head = null;
		this.#tail = null;
		this.#byteLength = 0;
		this.#lookup = null;
	}

	consume(length: number): void {
		if (!Number.isInteger(length) || length < 0 || length > this.#byteLength) {
			throw new RangeError(`Cannot consume ${length} bytes from a ${this.#byteLength}-byte buffer`);
		}
		let remaining = length;
		while (remaining > 0) {
			const chunk = this.#head;
			if (!chunk) throw new RangeError("Pending buffer ended while consuming bytes");
			const available = chunk.bytes.length - chunk.offset;
			const consumed = Math.min(remaining, available);
			chunk.offset += consumed;
			remaining -= consumed;
			if (chunk.offset === chunk.bytes.length) {
				this.#head = chunk.next;
				chunk.next = null;
				if (!this.#head) this.#tail = null;
			}
		}
		this.#byteLength -= length;
		this.#lookup = null;
	}

	#locate(offset: number): { chunk: CursorPendingChunk; chunkOffset: number } {
		if (!Number.isInteger(offset) || offset < 0 || offset >= this.#byteLength) {
			throw new RangeError(`Pending buffer offset ${offset} is outside ${this.#byteLength} bytes`);
		}

		let chunk: CursorPendingChunk | null;
		let chunkOffset: number;
		let logicalOffset: number;
		if (this.#lookup && offset >= this.#lookup.logicalOffset) {
			chunk = this.#lookup.chunk;
			chunkOffset = this.#lookup.chunkOffset;
			logicalOffset = this.#lookup.logicalOffset;
		} else {
			chunk = this.#head;
			chunkOffset = chunk?.offset ?? 0;
			logicalOffset = 0;
		}

		while (chunk) {
			const available = chunk.bytes.length - chunkOffset;
			if (offset < logicalOffset + available) {
				this.#lookup = { logicalOffset: offset, chunk, chunkOffset: chunkOffset + (offset - logicalOffset) };
				return { chunk, chunkOffset: chunkOffset + (offset - logicalOffset) };
			}
			logicalOffset += available;
			chunk = chunk.next;
			chunkOffset = chunk?.offset ?? 0;
		}

		throw new RangeError(`Pending buffer offset ${offset} is outside ${this.#byteLength} bytes`);
	}

	byteAt(offset: number): number {
		const location = this.#locate(offset);
		return location.chunk.bytes[location.chunkOffset];
	}

	readUInt32BE(offset: number): number {
		if (!Number.isInteger(offset) || offset < 0 || offset + 4 > this.#byteLength) {
			throw new RangeError(`Cannot read a 32-bit value at offset ${offset}`);
		}
		return (
			((this.byteAt(offset) << 24) |
				(this.byteAt(offset + 1) << 16) |
				(this.byteAt(offset + 2) << 8) |
				this.byteAt(offset + 3)) >>>
			0
		);
	}

	subarray(offset: number, length: number): Buffer {
		if (!Number.isInteger(length) || length < 0 || offset < 0 || offset + length > this.#byteLength) {
			throw new RangeError(`Cannot slice ${length} bytes at offset ${offset}`);
		}
		if (length === 0) return Buffer.alloc(0);
		const first = this.#locate(offset);
		const contiguous = first.chunk.bytes.length - first.chunkOffset;
		if (length <= contiguous) return first.chunk.bytes.subarray(first.chunkOffset, first.chunkOffset + length);

		const result = Buffer.allocUnsafe(length);
		let written = 0;
		let chunk: CursorPendingChunk | null = first.chunk;
		let chunkOffset = first.chunkOffset;
		while (chunk && written < length) {
			const available = Math.min(length - written, chunk.bytes.length - chunkOffset);
			chunk.bytes.copy(result, written, chunkOffset, chunkOffset + available);
			written += available;
			chunk = chunk.next;
			chunkOffset = chunk?.offset ?? 0;
		}
		return result;
	}
}

function cursorAbortError(signal: AbortSignal): Error {
	const reason = signal.reason;
	if (reason instanceof Error) {
		// Normalize the default AbortError DOMException Bun supplies when abort()
		// runs without a custom reason: Cursor's established terminal text is
		// "Request was aborted", and the generic-abort matcher keys on it. Keep
		// custom AbortError diagnostics intact; the name alone does not prove the
		// caller omitted a reason.
		if (
			reason.name === "AbortError" &&
			(reason.message === "The operation was aborted." || reason.message === "This operation was aborted")
		) {
			return new Error("Request was aborted");
		}
		return reason;
	}
	return new Error("Request was aborted");
}

/** Marker failures must escape resolveExecHandler instead of becoming a late wire response. */
class CursorExecAdmissionClosedError extends Error {
	constructor(message = "Cursor non-abortable exec was marked after wrapper terminalization") {
		super(message);
		this.name = "CursorExecAdmissionClosedError";
	}
}

/** Exported for deterministic coverage of the Cursor exec-budget derivation. */
export function cursorExecDeadlineMsForTest(idleTimeoutMs: number | undefined): number {
	// A non-positive idle override explicitly DISABLES the transport watchdog;
	// it must not collapse the exec deadline to the minimum clamp. Treat it
	// like the normal 120-second input so disabling transport watching cannot
	// make local tools stricter than the default (for example, bash's 300s).
	if (idleTimeoutMs === undefined || idleTimeoutMs <= 0) {
		return 120_000 * CURSOR_EXEC_DEADLINE_MULTIPLIER;
	}
	return Math.max(CURSOR_MIN_EXEC_DEADLINE_MS, idleTimeoutMs * CURSOR_EXEC_DEADLINE_MULTIPLIER);
}

/** Settlement proof for a started non-abortable Cursor exec. */
export interface CursorNonAbortableSettlement {
	/** Resolves when the marked mutation settles; never rejects. */
	settled: Promise<void>;
}

function runWithCursorExecDeadline<T>(
	operation: (signal: AbortSignal, markNonAbortable: () => void) => Promise<T>,
	signal: AbortSignal | undefined,
	deadlineMs: number,
	onNonAbortableStarted?: (settlement: CursorNonAbortableSettlement) => void,
	onOperationFinished?: () => void,
	onWrapperFinished?: () => void,
	onControllerReady?: (abort: (reason?: Error) => void) => void,
	transportTerminated?: () => boolean,
): Promise<T> {
	const result = Promise.withResolvers<T>();
	const operationCompletion = Promise.withResolvers<void>();
	operationCompletion.promise.catch(() => {});
	const controller = new AbortController();
	const abortController = (reason?: Error): void => {
		if (!controller.signal.aborted) controller.abort(reason);
	};
	let settled = false;
	let nonAbortableStarted = false;
	let abortError: Error | undefined;
	let timer: NodeJS.Timeout | undefined;

	const cleanup = () => {
		if (timer) clearTimeout(timer);
		if (signal) signal.removeEventListener("abort", onAbort);
	};
	const settle = (settlement: () => void) => {
		if (settled) return;
		settled = true;
		cleanup();
		onWrapperFinished?.();
		settlement();
	};
	const onAbort = () => {
		if (signal) {
			abortError = cursorAbortError(signal);
			abortController(abortError);
			if (!nonAbortableStarted) settle(() => result.reject(abortError!));
		}
	};
	onControllerReady?.(abortController);

	if (signal?.aborted) {
		abortController(cursorAbortError(signal));
		settle(() => result.reject(cursorAbortError(signal)));
		onOperationFinished?.();
		return result.promise;
	}
	if (signal) signal.addEventListener("abort", onAbort, { once: true });
	timer = setTimeout(() => {
		// The deadline cannot forcibly cancel the handler's local work; it aborts
		// the per-exec signal so cooperative tools stop, and the rejection below
		// still bounds how long this turn waits for the handler promise.
		abortError = new Error(`Cursor local exec exceeded its ${deadlineMs}ms deadline`);
		abortController(abortError);
		if (!nonAbortableStarted) settle(() => result.reject(abortError!));
	}, deadlineMs);
	void operation(controller.signal, () => {
		if (nonAbortableStarted) return;
		if (settled || transportTerminated?.()) {
			throw new CursorExecAdmissionClosedError();
		}
		nonAbortableStarted = true;
		onNonAbortableStarted?.({
			settled: operationCompletion.promise,
		});
	}).then(
		value => {
			operationCompletion.resolve();
			onOperationFinished?.();
			settle(() => (abortError ? result.reject(abortError) : result.resolve(value)));
		},
		error => {
			operationCompletion.resolve();
			onOperationFinished?.();
			settle(() => result.reject(abortError ?? error));
		},
	);
	return result.promise;
}

/** Exported for production-bridge coverage of non-abortable terminal ordering. */
export function runWithCursorExecDeadlineForTest<T>(
	operation: (signal: AbortSignal, markNonAbortable: () => void) => Promise<T>,
	signal: AbortSignal | undefined,
	deadlineMs: number,
): Promise<T> {
	return runWithCursorExecDeadline(operation, signal, deadlineMs);
}

interface CursorLogEntry {
	ts: number;
	type: string;
	subtype?: string;
	data?: unknown;
}

async function appendCursorDebugLog(entry: CursorLogEntry): Promise<void> {
	const logPath = $env.DEBUG_CURSOR_LOG;
	if (!logPath) return;
	try {
		await fs.appendFile(logPath, `${JSON.stringify(entry, debugReplacer)}\n`);
	} catch {
		// Ignore debug log failures
	}
}

function log(type: string, subtype?: string, data?: unknown): void {
	if (!$env.DEBUG_CURSOR) return;
	const normalizedData = data ? decodeLogData(data) : data;
	const entry: CursorLogEntry = { ts: Date.now(), type, subtype, data: normalizedData };
	const verbose = $env.DEBUG_CURSOR === "2" || $env.DEBUG_CURSOR === "verbose";
	const dataStr = verbose && normalizedData ? ` ${JSON.stringify(normalizedData, debugReplacer)?.slice(0, 500)}` : "";
	console.error(`[CURSOR] ${type}${subtype ? `: ${subtype}` : ""}${dataStr}`);
	void appendCursorDebugLog(entry);
}

function frameConnectMessage(data: Uint8Array, flags = 0): Buffer {
	const frame = Buffer.alloc(5 + data.length);
	frame[0] = flags;
	frame.writeUInt32BE(data.length, 1);
	frame.set(data, 5);
	return frame;
}

function isClosedCursorRequest(request: http2.ClientHttp2Stream): boolean {
	return request.closed || request.destroyed || request.writableEnded || request.writableFinished;
}

const CURSOR_WRITE_DRAIN_TIMEOUT_MS = 5_000;
const CURSOR_MAX_PENDING_SHELL_WRITE_BYTES = 1024 * 1024;
const pendingCursorWrites = new WeakMap<object, Set<Promise<void>>>();
const cursorWriteErrors = new WeakMap<object, unknown>();
interface CursorWriteListeners {
	finishes: Set<(error?: unknown) => void>;
	onError: (error: unknown) => void;
	onClose: () => void;
}
const cursorWriteListeners = new WeakMap<object, CursorWriteListeners>();

function closeStalledCursorRequest(request: http2.ClientHttp2Stream): void {
	// A request whose peer stopped reading may never invoke a write callback. Close
	// and destroy both sides of the stream so the bounded drain cannot leave a
	// live HTTP/2 transport behind. Test writers may only implement one of these
	// methods, hence the defensive checks.
	try {
		request.close?.();
	} catch {
		// Teardown is best effort; the timeout remains the authoritative result.
	}
	try {
		request.destroy?.();
	} catch {
		// Teardown is best effort; the timeout remains the authoritative result.
	}
}

/** Await request-side END_STREAM under the same bounded teardown contract used by Cursor streams. */
export async function endCursorRequestForTest(
	request: Pick<http2.ClientHttp2Stream, "end">,
	timeoutMs = 100,
): Promise<boolean> {
	const completion = Promise.withResolvers<boolean>();
	let settled = false;
	const settle = (value: boolean): void => {
		if (settled) return;
		settled = true;
		completion.resolve(value);
	};
	const timer = setTimeout(() => settle(false), timeoutMs);
	try {
		request.end(() => settle(true));
	} catch {
		settle(false);
	}
	const completed = await completion.promise;
	clearTimeout(timer);
	return completed;
}

/** Wait until every frame accepted by a request has reached the HTTP/2 writer. */
async function waitForCursorWrites(
	request: http2.ClientHttp2Stream | null,
	timeoutMs = CURSOR_WRITE_DRAIN_TIMEOUT_MS,
	onTimeout?: (error: Error) => void,
): Promise<void> {
	if (!request) return;
	const pending = pendingCursorWrites.get(request);
	if (!pending) return;
	const boundedTimeoutMs = Math.max(1, timeoutMs);
	const deadline = Date.now() + boundedTimeoutMs;
	let timeout: NodeJS.Timeout | undefined;
	try {
		while (pending.size > 0) {
			const writesDone = Promise.all([...pending]);
			// The timeout race may win while one or more writes later reject. Keep a
			// rejection handler attached so late callback errors never become unhandled.
			writesDone.catch(() => {});
			const remainingMs = deadline - Date.now();
			if (remainingMs <= 0) {
				const error = new Error(`Cursor request write drain timed out after ${boundedTimeoutMs}ms`);
				try {
					onTimeout?.(error);
				} catch {
					// The transport teardown callback is best effort.
				}
				if (!onTimeout) closeStalledCursorRequest(request);
				throw error;
			}
			const timeoutDeferred = Promise.withResolvers<never>();
			timeoutDeferred.promise.catch(() => {});
			timeout = setTimeout(() => {
				const error = new Error(`Cursor request write drain timed out after ${boundedTimeoutMs}ms`);
				// Reject first so teardown callbacks that synchronously complete or
				// fail a write cannot replace the deterministic timeout outcome.
				timeoutDeferred.reject(error);
				try {
					onTimeout?.(error);
				} catch {
					// The transport teardown callback is best effort.
				}
				if (!onTimeout) closeStalledCursorRequest(request);
			}, remainingMs);
			const timeoutPromise = timeoutDeferred.promise;
			await Promise.race([writesDone, timeoutPromise]);
			if (timeout) {
				clearTimeout(timeout);
				timeout = undefined;
			}
			const writeError = cursorWriteErrors.get(request);
			if (writeError !== undefined) throw writeError;
		}
		const writeError = cursorWriteErrors.get(request);
		if (writeError !== undefined) throw writeError;
	} finally {
		if (timeout) clearTimeout(timeout);
		pendingCursorWrites.delete(request);
		cursorWriteErrors.delete(request);
	}
}

/** Exported for deterministic coverage of successful writer teardown ordering. */
export function waitForCursorWritesForTest(request: http2.ClientHttp2Stream | null, timeoutMs?: number): Promise<void> {
	return waitForCursorWrites(request, timeoutMs);
}

async function waitForCursorWriteDrain(
	request: http2.ClientHttp2Stream,
	timeoutMs = CURSOR_WRITE_DRAIN_TIMEOUT_MS,
): Promise<void> {
	if (isClosedCursorRequest(request)) throw new Error("Cursor request closed while waiting for write backpressure");
	const settled = Promise.withResolvers<void>();
	const onDrain = () => settled.resolve();
	const onClose = () => settled.reject(new Error("Cursor request closed while waiting for write backpressure"));
	const onError = (error: unknown) => settled.reject(error);
	request.once("drain", onDrain);
	request.once("close", onClose);
	request.once("error", onError);
	const timeout = setTimeout(
		() => {
			const error = new Error(`Cursor request write backpressure timed out after ${timeoutMs}ms`);
			settled.reject(error);
			closeStalledCursorRequest(request);
		},
		Math.max(1, timeoutMs),
	);
	try {
		await settled.promise;
	} finally {
		clearTimeout(timeout);
		request.removeListener("drain", onDrain);
		request.removeListener("close", onClose);
		request.removeListener("error", onError);
	}
}

export function waitForCursorWriteDrainForTest(request: http2.ClientHttp2Stream, timeoutMs?: number): Promise<void> {
	return waitForCursorWriteDrain(request, timeoutMs);
}

/**
 * Late exec/stream handlers can finish after the bounded settlement fence has
 * closed the HTTP/2 request. Treat those writes as dropped transport output;
 * never let a synchronous write-after-end error escape into the process.
 */
function writeCursorFrame(request: http2.ClientHttp2Stream, frame: Uint8Array): boolean {
	if (isClosedCursorRequest(request)) return false;
	let completed = false;
	const completion = Promise.withResolvers<void>();
	const pending = pendingCursorWrites.get(request) ?? new Set<Promise<void>>();
	pendingCursorWrites.set(request, pending);
	// The final request drain observes this rejection, but an asynchronous writer
	// callback can run before that drain starts. Mark it handled immediately so a
	// late transport error cannot surface as an unhandled rejection in the gap.
	completion.promise.catch(() => {});
	pending.add(completion.promise);
	let listeners = cursorWriteListeners.get(request);
	if (!listeners) {
		const finishes = new Set<(error?: unknown) => void>();
		const onError = (error: unknown) => {
			for (const finish of [...finishes]) finish(error);
		};
		listeners = {
			finishes,
			onError,
			onClose: () => onError(new Error("Cursor request closed before write completed")),
		};
		cursorWriteListeners.set(request, listeners);
	}
	const shared = listeners;
	const finish = (error?: unknown) => {
		if (completed) return;
		completed = true;
		pending.delete(completion.promise);
		if (error != null && !cursorWriteErrors.has(request)) cursorWriteErrors.set(request, error);
		shared.finishes.delete(finish);
		if (shared.finishes.size === 0) {
			if (typeof request.removeListener === "function") {
				request.removeListener("close", shared.onClose);
				request.removeListener("error", shared.onError);
			}
			cursorWriteListeners.delete(request);
			// Keep the pending set and first error until the final drain observes them.
		}
		if (error == null) completion.resolve();
		else completion.reject(error);
	};
	shared.finishes.add(finish);
	try {
		// The real HTTP/2 stream always exposes EventEmitter methods. Keep the
		// test seam tolerant of a minimal writer stub as well.
		if (shared.finishes.size === 1 && typeof request.once === "function") {
			request.once("close", shared.onClose);
			request.once("error", shared.onError);
		}
		return request.write(frame, finish) !== false;
	} catch (error) {
		if (isClosedCursorRequest(request)) {
			finish();
			return false;
		}
		const code = (error as NodeJS.ErrnoException).code;
		if (
			code === "ERR_STREAM_WRITE_AFTER_END" ||
			code === "ERR_HTTP2_INVALID_STREAM" ||
			code === "ERR_HTTP2_STREAM_CLOSED"
		) {
			finish();
			return false;
		}
		finish(error);
		throw error;
	}
}

/** Exported for deterministic coverage of the post-fence write race. */
export function writeCursorFrameForTest(request: http2.ClientHttp2Stream, frame: Uint8Array): boolean {
	return writeCursorFrame(request, frame);
}

interface CursorRequestWriter extends http2.ClientHttp2Stream {
	isActive(): boolean;
	registerShellGate(close: () => void): () => void;
}

function parseConnectEndStream(data: Uint8Array): Error | null {
	try {
		const payload = JSON.parse(new TextDecoder().decode(data));
		if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
			return new Error("Invalid Connect end stream envelope");
		}
		if ("error" in payload && (!payload.error || typeof payload.error !== "object" || Array.isArray(payload.error))) {
			return new Error("Invalid Connect end stream error envelope");
		}
		const error = payload.error as { code?: unknown; message?: unknown } | undefined;
		if (error) {
			const code =
				typeof error.code === "string" ? error.code.slice(0, CURSOR_MAX_GRPC_ERROR_MESSAGE_LENGTH) : "unknown";
			const message =
				typeof error.message === "string"
					? error.message.slice(0, CURSOR_MAX_GRPC_ERROR_MESSAGE_LENGTH)
					: "Unknown error";
			return new Error(`Connect error ${code}: ${message}`);
		}
		return null;
	} catch {
		return new Error("Failed to parse Connect end stream");
	}
}

function decodeGrpcMessage(value: unknown): string {
	const raw = typeof value === "string" ? value : value == null ? "" : String(value);
	const boundedRaw = raw.slice(0, CURSOR_MAX_GRPC_ERROR_MESSAGE_LENGTH);
	try {
		return decodeURIComponent(boundedRaw).slice(0, CURSOR_MAX_GRPC_ERROR_MESSAGE_LENGTH);
	} catch {
		return boundedRaw;
	}
}

function debugBytes(bytes: Uint8Array, asHex: boolean): string {
	if (asHex) {
		return Buffer.from(bytes).toString("hex");
	}
	try {
		const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		if (/^[\x20-\x7E\s]*$/.test(text)) return text;
	} catch {}
	return Buffer.from(bytes).toString("hex");
}

function debugReplacer(key: string, value: unknown): unknown {
	if (
		value instanceof Uint8Array ||
		(value && typeof value === "object" && "type" in value && value.type === "Buffer")
	) {
		const bytes = value instanceof Uint8Array ? value : new Uint8Array((value as any).data);
		const asHex = key === "blobId" || key === "blob_id" || key.endsWith("Id") || key.endsWith("_id");
		return debugBytes(bytes, asHex);
	}
	if (typeof value === "bigint") return value.toString();
	return value;
}

function extractLogBytes(value: unknown): Uint8Array | null {
	if (value instanceof Uint8Array) {
		return value;
	}
	if (value && typeof value === "object" && "type" in value && value.type === "Buffer") {
		const data = (value as { data?: number[] }).data;
		if (Array.isArray(data)) {
			return new Uint8Array(data);
		}
	}
	return null;
}

function decodeMcpArgsForLog(args?: Record<string, unknown>): Record<string, unknown> | undefined {
	if (!args) {
		return undefined;
	}
	let mutated = false;
	const decoded: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(args)) {
		const bytes = extractLogBytes(value);
		if (bytes) {
			decoded[key] = decodeMcpArgValue(bytes);
			mutated = true;
			continue;
		}
		const normalizedValue = decodeLogData(value);
		decoded[key] = normalizedValue;
		if (normalizedValue !== value) {
			mutated = true;
		}
	}
	return mutated ? decoded : args;
}

function decodeLogData(value: unknown): unknown {
	if (!value || typeof value !== "object") {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map(entry => decodeLogData(entry));
	}
	const record = value as Record<string, unknown>;
	const typeName = record.$typeName;
	const stripTypeName = typeof typeName === "string" && typeName.startsWith("agent.v1.");

	if (typeName === "agent.v1.McpArgs") {
		const decodedArgs = decodeMcpArgsForLog(record.args as Record<string, unknown> | undefined);
		const base = stripTypeName ? omitTypeName(record) : record;
		return decodedArgs ? { ...base, args: decodedArgs } : base;
	}
	if (typeName === "agent.v1.McpToolCall") {
		const argsRecord = record.args as Record<string, unknown> | undefined;
		const decodedArgs = decodeMcpArgsForLog(argsRecord?.args as Record<string, unknown> | undefined);
		const base = stripTypeName ? omitTypeName(record) : record;
		if (decodedArgs && argsRecord) {
			return { ...base, args: { ...argsRecord, args: decodedArgs } };
		}
		return base;
	}

	let mutated = stripTypeName;
	const decoded: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(record)) {
		if (stripTypeName && key === "$typeName") {
			continue;
		}
		const normalizedEntry = decodeLogData(entry);
		decoded[key] = normalizedEntry;
		if (normalizedEntry !== entry) {
			mutated = true;
		}
	}
	return mutated ? decoded : record;
}

function omitTypeName(record: Record<string, unknown>): Record<string, unknown> {
	const { $typeName: _, ...rest } = record;
	return rest;
}

const CURSOR_MODEL_EFFORT_RE = /^(.*)-(minimal|low|medium|high|xhigh|max)(-fast)?$/;
const CURSOR_GPT_MODEL_RE =
	/^gpt-\d+(?:\.\d+){0,2}(?:-(?:codex-spark|codex-mini|codex-max|codex|luna|mini|max|nano|sol|terra))?$/;
// `codex-max` is itself an intrinsic Cursor model, not an effort suffix. Keep
// its canonical and canonical-fast forms intact before parsing effort aliases.
const CURSOR_INTRINSIC_CODEX_MAX_RE = /^gpt-\d+(?:\.\d+){0,2}-codex-max(?:-fast)?$/;

/** Build the ordered global USER rules Cursor expects for the current system prompt. */
export function buildCursorRequestContextRules(systemPrompt: readonly string[] | undefined): CursorRule[] {
	return normalizeSystemPrompts(systemPrompt).map((content, index) =>
		create(CursorRuleSchema, {
			fullPath: `/gjc/system-prompt/${index}.mdc`,
			content,
			type: create(CursorRuleTypeSchema, {
				type: {
					case: "global",
					value: create(CursorRuleTypeGlobalSchema, {}),
				},
			}),
			source: CursorRuleSource.USER,
		}),
	);
}

export interface CursorWireModelResolution {
	modelId: string;
	parameters: RequestedModel_ModelParameterbytes[];
	translated: boolean;
}

/** Resolve a Cursor model's GPT effort suffix into its wire model and parameter. */
export function resolveCursorWireModelForTest(
	model: Pick<Model<"cursor-agent">, "id" | "wireModelId">,
): CursorWireModelResolution {
	const wireModelId = model.wireModelId ?? model.id;
	if (CURSOR_INTRINSIC_CODEX_MAX_RE.test(wireModelId)) {
		return { modelId: wireModelId, parameters: [], translated: false };
	}
	const match = CURSOR_MODEL_EFFORT_RE.exec(wireModelId);
	if (!match || !CURSOR_GPT_MODEL_RE.test(match[1])) {
		return { modelId: wireModelId, parameters: [], translated: false };
	}

	const [, baseModelId, effort, fastSuffix] = match;
	const modelId = `${baseModelId}${fastSuffix ?? ""}`;
	return {
		modelId,
		parameters: [
			create(RequestedModel_ModelParameterbytesSchema, {
				id: "reasoning",
				value: effort,
			}),
		],
		translated: true,
	};
}

/** Turn Cursor's opaque HTTP/2 failure into a useful transport diagnosis. */
export function mapH2TransportError(error: unknown, baseUrl: string): unknown {
	if (!error || typeof error !== "object") return error;
	const candidate = error as { code?: unknown; message?: unknown };
	if (candidate.code !== "ERR_HTTP2_ERROR" || typeof candidate.message !== "string") return error;
	if (!/h2 is not supported/i.test(candidate.message)) return error;
	return new Error(
		`Cursor HTTP/2 is not supported by ${baseUrl}. Use an HTTP/2-capable endpoint, configure a proxy tunnel that preserves ALPN h2, or set providers.cursor.baseUrl to an HTTP/2 endpoint.`,
		{ cause: error },
	);
}

/** Whether a decoded server envelope carries a known semantic message. */
function isMeaningfulCursorServerMessage(msg: AgentServerMessage): boolean {
	switch (msg.message.case) {
		case "interactionUpdate":
			return msg.message.value.message.case !== undefined;
		case "execServerMessage":
			return msg.message.value.message.case !== undefined;
		case "kvServerMessage":
			return msg.message.value.message.case !== undefined;
		case "conversationCheckpointUpdate":
			return true;
		default:
			return false;
	}
}

export const streamCursor: StreamFunction<"cursor-agent"> = (
	model: Model<"cursor-agent">,
	context: Context,
	options?: CursorOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();
	// Cursor owns this watchdog, so the budget begins at streamCursor()
	// invocation—before system-prompt normalization/rule protobuf construction
	// as well as history/blob/request serialization.
	const firstEventStartedAt = Date.now();
	const idleTimeoutMs = options?.streamIdleTimeoutMs ?? getStreamIdleTimeoutMs();
	const firstEventTimeoutMs = options?.streamFirstEventTimeoutMs ?? getStreamFirstEventTimeoutMs(idleTimeoutMs);
	const endpointClass = (model.baseUrl || CURSOR_API_URL) === CURSOR_API_URL ? "canonical" : "custom";
	const requestContextRules = buildCursorRequestContextRules(context.systemPrompt);

	(async () => {
		const startTime = Date.now();
		let firstTokenTime: number | undefined;

		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "cursor-agent" as Api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};

		let h2Client: http2.ClientHttp2Session | null = null;
		let h2Request: http2.ClientHttp2Stream | null = null;
		const shellGates = new Set<() => void>();
		let proxiedSocket: tls.TLSSocket | null = null;
		let heartbeatTimer: NodeJS.Timeout | null = null;
		let h2ClientErrorHandler: ((error: Error) => void) | undefined;
		let h2ClientCloseHandler: (() => void) | undefined;
		let h2RequestErrorHandler: ((error: Error) => void) | undefined;
		let h2RequestCloseHandler: (() => void) | undefined;
		let h2RequestAbortedHandler: (() => void) | undefined;
		let gracefulCloseCheckTimer: NodeJS.Timeout | undefined;
		let completedSuccessfully = false;
		const baseUrl = model.baseUrl || CURSOR_API_URL;
		const h2Completion = Promise.withResolvers<void>();
		h2Completion.promise.catch(() => {});
		let h2Settled = false;
		let h2Failure: unknown;
		let sawTurnEnded = false;
		let terminalAdmissionMode: "open" | "raw-eof" | "closed" = "open";
		let responseEnded = false;
		let queueDrained = false;
		let postTurnEndedCheckpointTimer: NodeJS.Timeout | undefined;
		let endStreamError: Error | null = null;
		const pendingBuffer = new CursorPendingBuffer();
		let bufferedObservationOffset = 0;
		let bufferedObservationTurnEnded = false;
		const closeTerminalAdmission = (pauseRequest = true): void => {
			terminalAdmissionMode = "closed";
			transportWatchdogClosed = true;
			if (transportWatchdog) {
				clearTimeout(transportWatchdog);
				transportWatchdog = null;
			}
			if (pauseRequest) h2Request?.pause();
		};
		const sealExecAdmissionAtRawEof = (): void => {
			if (terminalAdmissionMode !== "open") return;
			terminalAdmissionMode = "raw-eof";
		};
		const settleH2 = (error?: unknown): void => {
			if (h2Settled) return;
			h2Settled = true;
			if (error !== undefined) {
				h2Failure = mapH2TransportError(error, baseUrl);
				h2Completion.reject(h2Failure);
			} else {
				h2Completion.resolve();
			}
		};
		const hasCompleteBufferedFrame = (): boolean =>
			pendingBuffer.length >= 5 && pendingBuffer.length >= 5 + pendingBuffer.readUInt32BE(1);
		const hasPlausibleBufferedFrameProgress = (): boolean => {
			if (pendingBuffer.length === 0) return false;
			const flags = pendingBuffer.byteAt(0);
			return isPlausibleCursorConnectProgressForTest(
				pendingBuffer.length,
				flags,
				pendingBuffer.length >= 5 ? pendingBuffer.readUInt32BE(1) : undefined,
			);
		};
		const refreshPostTurnEndedGrace = (): void => {
			if (!postTurnEndedCheckpointTimer || !hasPlausibleBufferedFrameProgress()) return;
			clearTimeout(postTurnEndedCheckpointTimer);
			postTurnEndedCheckpointTimer = undefined;
		};
		const settleH2WhenReady = (): void => {
			if (terminalDrainMode) return;
			if (!queueDrained) return;
			if (hasCompleteBufferedFrame()) return;
			if (endStreamError) {
				settleBehindFence(() => settleH2(endStreamError));
			} else if (sawTurnEnded && responseEnded) {
				// A drained turnEnded is the successful terminal condition; Cursor
				// may leave the HTTP/2 response open after sending it.
				settleBehindFence(() => settleH2());
			} else if (sawTurnEnded && !postTurnEndedCheckpointTimer) {
				// Cursor may send a final conversation checkpoint immediately after
				// turnEnded without an END_STREAM frame. Give that non-executable
				// message a bounded grace window before publishing the terminal.
				postTurnEndedCheckpointTimer = setTimeout(() => {
					postTurnEndedCheckpointTimer = undefined;
					const request = h2Request;
					if (!request || isClosedCursorRequest(request)) {
						settleBehindFence(() => settleH2());
						return;
					}
					settleBehindFence(() => {
						localTransportCloseRequested = true;
						let finished = false;
						const finish = (): void => {
							if (finished) return;
							finished = true;
							closeStalledCursorRequest(request);
							settleH2();
						};
						const forceTimer = setTimeout(finish, 100);
						request.end(() => {
							clearTimeout(forceTimer);
							finish();
						});
					});
				}, 25);
			} else if (responseEnded) {
				settleBehindFence(() => settleH2(new Error("Cursor HTTP/2 stream ended before turnEnded")));
			}
		};
		let transportWatchdog: NodeJS.Timeout | null = null;
		let transportWatchdogClosed = false;
		let callerAbortError: Error | undefined;
		let pendingNonAbortableExec: CursorNonAbortableSettlement | undefined;
		let processingPausedForQueue = false;
		let localTransportCloseRequested = false;
		let transportTerminalized = false;
		let terminalDrainMode = false;
		let terminalDrain: (() => void) | undefined;
		let terminalDrainStarted = false;
		let execQueuePrefix: Promise<void> | undefined;
		let terminalPendingError: unknown;
		let requestCloseError: (Error & { http2RstCode?: number; nativeErrorCode?: string }) | undefined;
		// Native errors may be frozen; keep observations separate from their identity.
		const requestErrorResetCodes = new WeakMap<Error, number | undefined>();
		let terminalBoundarySeen = false;
		// Lookahead can validate turnEnded while an exec handler holds the normal
		// parser. Close new exec admission immediately, but leave the validated
		// prefix available for ordered processing once that handler settles.
		let terminalBoundaryObserved = false;
		// When lookahead observes turnEnded in a coalesced buffer, retain its byte
		// offset so processPendingBuffer can drain the validated prefix without
		// admitting executable frames from the tail after that boundary.
		let bufferedTerminalBoundaryOffset: number | undefined;
		let processPendingBuffer: (() => void) | undefined;
		let activeExecAbort: ((reason?: Error) => void) | undefined;
		const closeTransportLocally = (): void => {
			localTransportCloseRequested = true;
			h2Request?.close();
			h2Client?.close();
			proxiedSocket?.destroy();
		};
		const forceCloseTransport = (): void => {
			closeTransportLocally();
			try {
				h2Request?.destroy();
			} catch {
				// Teardown is best effort; the write-drain timeout remains authoritative.
			}
			try {
				h2Client?.destroy();
			} catch {
				// Teardown is best effort; the write-drain timeout remains authoritative.
			}
			proxiedSocket?.destroy();
		};
		// Terminal publication (caller abort, transport error, or stream end)
		// must wait for any started non-abortable mutation to settle: a network
		// reset mid-exec otherwise publishes the terminal and lets a retry start
		// while the filesystem mutation is still running. Non-abortable means the
		// mutation promise itself is the terminal boundary; publishing earlier
		// would permit a post-terminal filesystem commit.
		const settleBehindFence = (publish: () => void): void => {
			if (pendingNonAbortableExec) {
				void pendingNonAbortableExec.settled.then(publish);
				return;
			}
			publish();
		};
		const terminalize = (error: unknown, mode: "hard" | "drainable" = "hard"): void => {
			if (transportTerminalized) {
				if (callerAbortError) {
					terminalPendingError = callerAbortError;
					terminalDrainMode = false;
					settleBehindFence(() => settleH2(callerAbortError));
				}
				return;
			}
			transportTerminalized = true;
			terminalDrainMode = mode === "drainable" && !callerAbortError;
			if (callerAbortError) terminalPendingError = callerAbortError;
			else if (terminalPendingError === undefined) terminalPendingError = error;
			for (const close of shellGates) close();
			shellGates.clear();
			activeExecAbort?.(error instanceof Error ? error : new Error(String(error)));
			activeExecAbort = undefined;
			closeTerminalAdmission();
			closeTransportLocally();
			if (terminalDrainMode) {
				processPendingBuffer?.();
				terminalDrain?.();
			} else {
				settleBehindFence(() => settleH2(error));
			}
		};
		const closeForCallerAbort = () => {
			terminalize(callerAbortError!);
		};
		const onCallerAbort = () => {
			const signal = options?.signal;
			if (!signal) return;
			if (callerAbortError) return;
			callerAbortError = cursorAbortError(signal);
			closeForCallerAbort();
		};
		// Abort fence: install the listener before any setup work so a caller that
		// aborts during payload construction or a proxy handshake can never lose the
		// race against request creation and credential transmission.
		if (options?.signal) {
			// Adding an abort listener to an ALREADY-aborted signal never fires
			// (and the watchdog-owning provider disabled the wrapper's immediate
			// aborted check), so onCallerAbort is invoked directly: the cancelled
			// request must terminate promptly instead of opening an HTTP/2 stream
			// and lingering until the first-event timeout. The in-try aborted
			// check converts this into the stream's aborted terminal.
			if (options.signal.aborted) onCallerAbort();
			options.signal.addEventListener("abort", onCallerAbort, { once: true });
		}
		const usageState: UsageState = {
			sawTokenDelta: false,
			conversationUsedTokens: 0,
			checkpointOutputTokens: 0,
			hasConversationCheckpoint: false,
		};

		try {
			if (options?.signal?.aborted) throw cursorAbortError(options.signal);
			const apiKey = options?.apiKey;
			if (!apiKey) {
				throw new Error("Cursor API key (access token) is required");
			}
			if (options?.signal?.aborted) throw cursorAbortError(options.signal);
			// Cursor owns the first-event watchdog, so its budget starts before
			// history/blob/protobuf serialization. Synchronous setup cannot be
			// interrupted by a timer; the remaining-budget check below prevents a
			// credential-bearing request after serialization already exhausted it.
			let requestByteLength = 0;
			const createFirstEventTimeoutError = (): FirstEventTimeoutError =>
				new FirstEventTimeoutError("Cursor stream timed out while waiting for the first transport event", {
					requestBytes: requestByteLength,
					firstEventElapsedMs: Date.now() - firstEventStartedAt,
					firstEventTimeoutMs,
					endpointClass,
				});
			const getRemainingFirstEventTimeoutMs = (): number | undefined =>
				firstEventTimeoutMs === undefined || firstEventTimeoutMs <= 0
					? firstEventTimeoutMs
					: firstEventTimeoutMs - (Date.now() - firstEventStartedAt);
			const assertFirstEventBudget = (): number | undefined => {
				const remaining = getRemainingFirstEventTimeoutMs();
				if (
					remaining !== undefined &&
					firstEventTimeoutMs !== undefined &&
					firstEventTimeoutMs > 0 &&
					remaining <= 0
				) {
					throw createFirstEventTimeoutError();
				}
				return remaining;
			};
			const conversationId = options?.conversationId ?? options?.sessionId ?? crypto.randomUUID();
			const previousCacheEntry = conversationCache.get(conversationId);
			const conversationContext = buildCursorConversationContext(context, model, options, baseUrl, apiKey);
			const reusableCacheEntry =
				options?.onPayload === undefined &&
				previousCacheEntry &&
				canReuseCursorConversationContext(previousCacheEntry.context, conversationContext)
					? previousCacheEntry
					: undefined;
			// Request construction writes history and attachment blobs. Work against a
			// private snapshot so aborts, hook failures, and transport failures cannot
			// publish partial state or leak blobs into a later request reusing the ID.
			const blobStore = new Map(reusableCacheEntry?.blobs);
			const cachedState = reusableCacheEntry?.state;
			usageState.conversationUsedTokens = cachedState?.tokenDetails?.usedTokens ?? 0;
			const setupPromise = buildGrpcRequest(model, context, options, {
				conversationId,
				blobStore,
				conversationState: cachedState,
			});
			const { requestBytes, conversationState } = await waitForCursorSetup(
				setupPromise,
				options?.signal,
				assertFirstEventBudget(),
				createFirstEventTimeoutError,
			);
			requestByteLength = requestBytes.length;
			let remainingFirstEventTimeoutMs = assertFirstEventBudget();
			// A capped non-abortable mutation remains the conversation's admission
			// lock until its actual handler settles. Wait before opening another
			// authenticated transport request.
			await waitForCursorMutationLock(
				conversationId,
				options?.signal,
				remainingFirstEventTimeoutMs,
				createFirstEventTimeoutError,
			);
			remainingFirstEventTimeoutMs = assertFirstEventBudget();
			// Recheck immediately before any network work: the caller may have
			// aborted while the payload was being constructed.
			if (options?.signal?.aborted) throw cursorAbortError(options.signal);
			const requestContextTools = buildMcpToolDefinitions(context.tools);
			const targetUrl = new URL(baseUrl);
			const proxyUrl = getProxyForUrl(model.provider, targetUrl);
			remainingFirstEventTimeoutMs = assertFirstEventBudget();
			const requestHeaders = {
				":method": "POST",
				":path": "/agent.v1.AgentService/Run",
				"content-type": "application/connect+proto",
				"connect-protocol-version": "1",
				te: "trailers",
				authorization: `Bearer ${apiKey}`,
				"x-ghost-mode": "true",
				"x-cursor-client-version": CURSOR_CLIENT_VERSION,
				"x-cursor-client-type": "cli",
				"x-request-id": crypto.randomUUID(),
			};
			const dispatchProviderSend = async (): Promise<ProviderDispatchFinalizer | undefined> => {
				if (!options?.onProviderDispatch) return undefined;
				const dispatchHeaders = new Headers();
				for (const [name, value] of Object.entries(requestHeaders)) {
					if (name.startsWith(":")) continue;
					dispatchHeaders.set(name, value);
				}
				const finalize = await invokeProviderDispatch(options.onProviderDispatch, {
					api: model.api,
					url: `${targetUrl.origin}/agent.v1.AgentService/Run`,
					method: "POST",
					headers: dispatchHeaders,
					body: new Uint8Array(requestBytes),
				});
				if (options?.signal?.aborted) throw cursorAbortError(options.signal);
				return finalize;
			};

			// Cursor owns the first-event watchdog, so its budget starts before
			// history/blob/protobuf serialization. Synchronous setup cannot be
			// interrupted by a timer; the remaining-budget check below prevents a
			// credential-bearing request after serialization already exhausted it.
			const idleTimeoutMs = options?.streamIdleTimeoutMs ?? getStreamIdleTimeoutMs();
			const clearTransportWatchdog = () => {
				if (transportWatchdog) {
					clearTimeout(transportWatchdog);
					transportWatchdog = null;
				}
			};
			const armTransportWatchdog = (timeoutMs: number | undefined, errorFactory: () => Error) => {
				if (transportWatchdogClosed) return;
				clearTransportWatchdog();
				if (timeoutMs === undefined || timeoutMs <= 0) return;
				transportWatchdog = setTimeout(() => {
					if (transportWatchdogClosed) return;
					const error = errorFactory();
					terminalize(error);
				}, timeoutMs);
			};
			const refreshTransportWatchdog = () => {
				if (terminalAdmissionMode !== "open") return;
				// An in-flight exec handler legitimately produces no inbound frames
				// while it runs: a heartbeat/checkpoint arriving after it started
				// must not re-arm the watchdog the exec path cleared, or a slow
				// local tool call would terminalize the stream mid-exec.
				if (execInFlight) return;
				armTransportWatchdog(idleTimeoutMs, () => new Error("stream stalled while waiting for the next event"));
			};
			armTransportWatchdog(remainingFirstEventTimeoutMs, createFirstEventTimeoutError);
			if (proxyUrl) {
				// The watchdog settles the h2 promise but cannot interrupt the
				// handshake await below: race the tunnel connect against the same
				// first-event deadline so setup is actually bounded, and destroy the
				// socket if it materializes after the deadline already fired.
				const tunnel = connectProxiedSocket(proxyUrl, baseUrl, {
					signal: options?.signal,
					timeoutMs: 30_000,
				});
				let tunnelDeadline: NodeJS.Timeout | undefined;
				const deadline = Promise.withResolvers<never>();
				const boundedTunnel =
					remainingFirstEventTimeoutMs !== undefined && remainingFirstEventTimeoutMs > 0
						? Promise.race([
								tunnel,
								deadline.promise.catch(error => {
									throw error;
								}),
							])
						: null;
				if (boundedTunnel) {
					// The rejection may never be observed when the tunnel wins the
					// race; keep it handled so it cannot surface as unhandled.
					deadline.promise.catch(() => {});
					tunnelDeadline = setTimeout(
						() => deadline.reject(createFirstEventTimeoutError()),
						remainingFirstEventTimeoutMs,
					);
				}
				try {
					proxiedSocket = await (boundedTunnel ?? tunnel);
				} catch (error) {
					// If the real tunnel still completes after the deadline won the
					// race, it must not leak: destroy it as soon as it lands.
					void tunnel.then(
						socket => socket.destroy(),
						() => {},
					);
					throw error;
				} finally {
					if (tunnelDeadline) clearTimeout(tunnelDeadline);
				}
				// The handshake may have outlived the first-event watchdog: never
				// create the authenticated request once the stream already failed.
				if (h2Settled) {
					proxiedSocket.destroy();
					await h2Completion.promise;
				}
				assertFirstEventBudget();
				h2Client = http2.connect(baseUrl, { createConnection: () => proxiedSocket! });
			} else {
				h2Client = http2.connect(baseUrl);
			}
			if (h2Settled) await h2Completion.promise;
			assertFirstEventBudget();
			// Recheck after the (possibly async) proxy handshake, immediately before
			// the bearer-authenticated request is created.
			if (options?.signal?.aborted) throw cursorAbortError(options.signal);
			h2ClientErrorHandler = error => {
				if (terminalBoundarySeen || terminalBoundaryObserved || sawTurnEnded) return;
				terminalize(error, "drainable");
			};
			h2Client.on("error", h2ClientErrorHandler);
			h2ClientCloseHandler = () => {
				if (h2Settled || localTransportCloseRequested || responseEnded || sawTurnEnded) return;
				terminalize(new Error("Cursor HTTP/2 session closed before turnEnded"), "drainable");
			};
			h2Client.on("close", h2ClientCloseHandler);

			options?.onStreamCreated?.();
			if (options?.signal?.aborted) throw cursorAbortError(options.signal);
			// Invoke the public dispatch hook once at the actual HTTP handoff (after
			// connection setup), then run its synchronous finalizer before the request.
			const finalizeProviderSend = await dispatchProviderSend();
			if (h2Settled) {
				await h2Completion.promise;
				return;
			}
			assertFirstEventBudget();
			finalizeProviderDispatch(finalizeProviderSend);
			h2Request = h2Client.request(requestHeaders);
			const writer = h2Request as CursorRequestWriter;
			writer.isActive = () => !h2Settled && !transportTerminalized && !isClosedCursorRequest(writer);
			writer.registerShellGate = close => {
				if (!writer.isActive()) {
					close();
					return () => {};
				}
				shellGates.add(close);
				return () => shellGates.delete(close);
			};
			h2RequestErrorHandler = error => {
				if (terminalBoundarySeen || terminalBoundaryObserved || sawTurnEnded) return;
				// Enrich only the synthetic reset diagnostic with the first observed
				// native code. Never replace its message, priority, or retry class.
				if (requestCloseError && !requestCloseError.nativeErrorCode) {
					requestCloseError.nativeErrorCode = transportFailureFacts(error)?.nativeErrorCode;
				}
				if (!requestErrorResetCodes.has(error)) requestErrorResetCodes.set(error, h2Request?.rstCode);
				terminalize(error, "drainable");
			};
			h2Request.on("error", h2RequestErrorHandler);
			const handleUnexpectedRequestClose = (kind: "closed" | "aborted"): void => {
				if (h2Settled || localTransportCloseRequested || responseEnded || sawTurnEnded) return;
				// Node emits `aborted`/`close` with rstCode=0 for a graceful remote
				// end while a request stream is paused. Preserve the raw-EOF path so
				// buffered turnEnded frames can still be parsed. A nonzero reset code
				// is a terminal transport failure: close admission and abort the active
				// exec before any queued frame can dispatch.
				if ((h2Request?.rstCode ?? 0) === 0) {
					// A graceful close can be reported before the final data/end event;
					// defer one turn so a coalesced turnEnded can establish success. If
					// no frame arrives, treat a close with no buffered work as terminal
					// and abort any active exec rather than waiting for the watchdog.
					if (gracefulCloseCheckTimer) return;
					gracefulCloseCheckTimer = setTimeout(() => {
						gracefulCloseCheckTimer = undefined;
						if (h2Settled || localTransportCloseRequested || responseEnded || sawTurnEnded) return;
						const error = new Error("Cursor stream ended before turnEnded");
						if (pendingBuffer.length === 0 && !processingPausedForQueue) {
							responseEnded = true;
							terminalize(error, "drainable");
							return;
						}
						responseEnded = true;
						observeBufferedTerminal(true);
						if (transportTerminalized) return;
						if (!sawTurnEnded) {
							terminalize(
								pendingBuffer.length > 0 ? new Error("Cursor HTTP/2 stream ended before turnEnded") : error,
								"drainable",
							);
							return;
						}
						sealExecAdmissionAtRawEof();
						processPendingBuffer?.();
						finishResponseAfterParsing();
					}, 0);
					return;
				}
				responseEnded = true;
				requestCloseError = Object.assign(new Error(`Cursor HTTP/2 request ${kind} before turnEnded`), {
					http2RstCode: h2Request?.rstCode,
				});
				terminalize(requestCloseError, "drainable");
			};
			h2RequestCloseHandler = () => handleUnexpectedRequestClose("closed");
			h2RequestAbortedHandler = () => handleUnexpectedRequestClose("aborted");
			h2Request.on("close", h2RequestCloseHandler);
			h2Request.on("aborted", h2RequestAbortedHandler);
			if (options?.signal?.aborted) throw cursorAbortError(options.signal);
			// Cursor owns the first-event watchdog, so its budget starts before
			// history/blob/protobuf serialization. Synchronous setup cannot be
			// interrupted by a timer; the remaining-budget check below prevents a
			// credential-bearing request after serialization already exhausted it.
			stream.push({ type: "start", partial: output });

			let currentTextBlock: (TextContent & { index: number }) | null = null;
			let currentThinkingBlock: (ThinkingContent & { index: number }) | null = null;
			let currentToolCall: ToolCallState | null = null;
			let pendingConversationCheckpoint: ConversationStateStructure | undefined;
			const state: BlockState = {
				get currentTextBlock() {
					return currentTextBlock;
				},
				get currentThinkingBlock() {
					return currentThinkingBlock;
				},
				get currentToolCall() {
					return currentToolCall;
				},
				get firstTokenTime() {
					return firstTokenTime;
				},
				setTextBlock: b => {
					currentTextBlock = b;
				},
				setThinkingBlock: b => {
					currentThinkingBlock = b;
				},
				setToolCall: t => {
					currentToolCall = t;
				},
				setFirstTokenTime: () => {
					if (!firstTokenTime) firstTokenTime = Date.now();
				},
			};

			const onConversationCheckpoint = (checkpoint: ConversationStateStructure) => {
				pendingConversationCheckpoint = checkpoint;
			};

			const messageQueue = createCursorMessageQueueForTest(error => {
				log("error", "handleServerMessage", { error: String(error) });
				terminalize(error);
			});
			terminalDrain = (): void => {
				if (terminalDrainStarted) return;
				terminalDrainStarted = true;
				// A transport terminal can preempt an abortable exec whose handler ignores
				// its signal. Do not wait on that queue chain; the bounded settlement fence
				// below still protects any mutation that explicitly became non-abortable.
				const queueCompletion =
					processingPausedForExec || execInFlight ? (execQueuePrefix ?? Promise.resolve()) : messageQueue.drain();
				void queueCompletion.then(
					() => {
						queueDrained = true;
						settleBehindFence(() => settleH2(terminalPendingError));
					},
					error => {
						queueDrained = true;
						settleBehindFence(() => settleH2(error));
					},
				);
			};
			const drainMessageQueue = (): void => {
				void messageQueue.drain().then(
					() => {
						queueDrained = true;
						settleH2WhenReady();
					},
					error => {
						queueDrained = true;
						settleBehindFence(() => settleH2(error));
					},
				);
			};
			h2Request.on("trailers", trailers => {
				const status = trailers["grpc-status"];
				const msg = trailers["grpc-message"];
				if (status && status !== "0") {
					terminalize(new Error(`gRPC error ${status}: ${decodeGrpcMessage(msg)}`), "drainable");
				}
			});

			let processingPausedForExec = false;
			// True while any exec server message handler is running; suppresses
			// transport-watchdog refreshes for the duration (see refreshTransportWatchdog).
			let execInFlight = false;
			/**
			 * Inspect buffered protocol frames while normal parsing is paused behind an
			 * exec. This deliberately shares the Connect/protobuf framing rules with the
			 * main parser: a complete terminal frame can preempt a held handler, while
			 * malformed, oversized, or EOF-truncated bytes fail immediately instead of
			 * remaining in an unbounded side buffer.
			 */
			const observeBufferedTerminal = (atEof = false): boolean => {
				// Once a validated terminal boundary is known, every later byte is a
				// tail. Never inspect its framing: a malformed or oversized tail must
				// not replace the already-authoritative success.
				if (terminalBoundarySeen || terminalBoundaryObserved) return true;
				let offset = bufferedObservationOffset;
				let observedTurnEnded = sawTurnEnded || bufferedObservationTurnEnded;
				while (pendingBuffer.length - offset >= 5) {
					const flags = pendingBuffer.byteAt(offset);
					const msgLen = pendingBuffer.readUInt32BE(offset + 1);
					if (msgLen > CURSOR_MAX_GRPC_MESSAGE_LENGTH) {
						const error = new Error("Cursor HTTP/2 frame exceeds the maximum message length");
						endStreamError = error;
						responseEnded = true;
						terminalize(error);
						return true;
					}
					if (pendingBuffer.length - offset < 5 + msgLen) break;
					const messageBytes = pendingBuffer.subarray(offset + 5, msgLen);
					if (flags & CONNECT_END_STREAM_FLAG) {
						const error = parseConnectEndStream(messageBytes);
						if (error) {
							endStreamError = error;
							responseEnded = true;
							terminalize(error, "drainable");
							return true;
						}
						if (!observedTurnEnded) {
							const missingTurnEnded = new Error("Cursor HTTP/2 stream ended before turnEnded");
							endStreamError = missingTurnEnded;
							responseEnded = true;
							terminalize(missingTurnEnded, "drainable");
							return true;
						}
						terminalBoundarySeen = true;
						closeTerminalAdmission();
						bufferedObservationOffset = offset + 5 + msgLen;
						bufferedObservationTurnEnded = observedTurnEnded;
						drainMessageQueue();
						return true;
					}
					try {
						const message = fromBinary(AgentServerMessageSchema, messageBytes);
						if (
							message.message.case === "interactionUpdate" &&
							message.message.value.message?.case === "turnEnded"
						) {
							observedTurnEnded = true;
							sawTurnEnded = true;
							terminalBoundaryObserved = true;
							bufferedTerminalBoundaryOffset = offset;
							closeTerminalAdmission();
							bufferedObservationOffset = offset + 5 + msgLen;
							bufferedObservationTurnEnded = true;
							return true;
						}
					} catch (error) {
						const parseError = error instanceof Error ? error : new Error(String(error));
						endStreamError = parseError;
						responseEnded = true;
						terminalize(parseError);
						return true;
					}
					offset += 5 + msgLen;
				}
				bufferedObservationOffset = offset;
				bufferedObservationTurnEnded = observedTurnEnded;
				if (atEof && pendingBuffer.length > offset) {
					const error = new Error("Cursor HTTP/2 stream ended with a truncated Connect frame");
					endStreamError = error;
					terminalize(error);
					return true;
				}
				return false;
			};
			const applyBufferedNonExecMessage = (serverMessage: AgentServerMessage): void => {
				log("serverMessage", serverMessage.message.case, serverMessage.message.value);
				switch (serverMessage.message.case) {
					case "interactionUpdate":
						processInteractionUpdate(serverMessage.message.value, output, stream, state, usageState);
						return;
					case "kvServerMessage":
						handleKvServerMessage(serverMessage.message.value as KvServerMessage, blobStore, writer);
						return;
					case "conversationCheckpointUpdate":
						handleConversationCheckpointUpdate(
							serverMessage.message.value,
							output,
							usageState,
							onConversationCheckpoint,
						);
						return;
					default:
						return;
				}
			};
			const finishResponseAfterParsing = (): void => {
				if (processingPausedForExec || processingPausedForQueue) return;
				if (!responseEnded) {
					if (terminalBoundarySeen && !hasCompleteBufferedFrame()) drainMessageQueue();
					return;
				}
				if (terminalBoundarySeen) {
					// A validated turnEnded makes every remaining byte transport tail,
					// including an incomplete 1–4 byte frame header. Never turn tail
					// noise into a truncated-stream failure after the authoritative boundary.
					pendingBuffer.clear();
				} else if (pendingBuffer.length > 0) {
					endStreamError = new Error("Cursor HTTP/2 stream ended with a truncated Connect frame");
				}
				drainMessageQueue();
			};
			processPendingBuffer = () => {
				if ((processingPausedForExec || processingPausedForQueue) && !terminalDrainMode) {
					observeBufferedTerminal(responseEnded);
					return;
				}
				while (pendingBuffer.length >= 5) {
					if (terminalBoundarySeen) {
						const flags = pendingBuffer.byteAt(0);
						const msgLen = pendingBuffer.readUInt32BE(1);
						if (pendingBuffer.length < 5 + msgLen) {
							if (responseEnded) pendingBuffer.clear();
							break;
						}
						const messageBytes = pendingBuffer.subarray(5, msgLen);
						pendingBuffer.consume(5 + msgLen);
						if (flags & CONNECT_END_STREAM_FLAG) {
							responseEnded = true;
							const endError = parseConnectEndStream(messageBytes);
							if (endError) {
								endStreamError = endError;
								terminalize(endError, "drainable");
							}
							pendingBuffer.clear();
							continue;
						}
						try {
							const serverMessage = fromBinary(AgentServerMessageSchema, messageBytes);
							if (serverMessage.message.case === "conversationCheckpointUpdate") {
								if (messageQueue.pendingBytes() + 5 + msgLen > CURSOR_MAX_QUEUED_SERVER_BYTES) {
									terminalize(new Error("Cursor server-message queue exceeded its bounded byte capacity"));
									break;
								}
								queueDrained = false;
								const queuedCheckpoint = messageQueue.enqueue(
									() => applyBufferedNonExecMessage(serverMessage),
									5 + msgLen,
								);
								void queuedCheckpoint.catch(() => {});
								drainMessageQueue();
							}
						} catch {
							// A validated terminal boundary makes all non-checkpoint bytes tail.
						}
						continue;
					}
					const flags = pendingBuffer.byteAt(0);
					const msgLen = pendingBuffer.readUInt32BE(1);
					if (msgLen > CURSOR_MAX_GRPC_MESSAGE_LENGTH) {
						terminalize(new Error("Cursor HTTP/2 frame exceeds the maximum message length"));
						break;
					}
					if (pendingBuffer.length < 5 + msgLen) break;

					// Lookahead may have found turnEnded later in this same buffer while
					// an earlier exec was held. Track the boundary as frames are consumed;
					// once it is reached, normal parsing handles turnEnded and then drops
					// the entire tail. This keeps late execs from setting the exec pause.
					const atBufferedTerminalBoundary = terminalBoundaryObserved && bufferedTerminalBoundaryOffset === 0;
					const consumedFrameLength = 5 + msgLen;
					const messageBytes = pendingBuffer.subarray(5, msgLen);
					pendingBuffer.consume(consumedFrameLength);
					if (bufferedTerminalBoundaryOffset !== undefined) {
						bufferedTerminalBoundaryOffset = Math.max(0, bufferedTerminalBoundaryOffset - consumedFrameLength);
					}
					bufferedObservationOffset = 0;
					bufferedObservationTurnEnded = false;
					if (
						terminalAdmissionMode === "closed" &&
						!(flags & CONNECT_END_STREAM_FLAG) &&
						!terminalDrainMode &&
						!terminalBoundaryObserved
					)
						continue;

					if (flags & CONNECT_END_STREAM_FLAG) {
						closeTerminalAdmission();
						responseEnded = true;
						terminalBoundaryObserved = false;
						const parsedEndError = parseConnectEndStream(messageBytes);
						const endError =
							parsedEndError ??
							(!sawTurnEnded ? new Error("Cursor HTTP/2 stream ended before turnEnded") : undefined);
						if (endError) {
							endStreamError = endError;
							terminalize(endError, "drainable");
						} else {
							terminalBoundarySeen = true;
						}
						pendingBuffer.clear();
						break;
					}
					if (messageQueue.pendingBytes() + consumedFrameLength > CURSOR_MAX_QUEUED_SERVER_BYTES) {
						terminalize(new Error("Cursor server-message queue exceeded its bounded byte capacity"));
						break;
					}

					try {
						const serverMessage = fromBinary(AgentServerMessageSchema, messageBytes);
						// Cursor can make meaningful progress (heartbeats, usage deltas,
						// checkpoints, and server-side exec) without emitting a normalized
						// assistant event. Watch the validated Connect/protobuf boundary rather
						// than the normalized stream so those turns do not false-stall.
						const isMeaningful = isMeaningfulCursorServerMessage(serverMessage);
						if (isMeaningful) refreshTransportWatchdog();
						const isTurnEnded =
							serverMessage.message.case === "interactionUpdate" &&
							serverMessage.message.value.message?.case === "turnEnded";
						const isConversationCheckpoint = serverMessage.message.case === "conversationCheckpointUpdate";
						if (isTurnEnded) {
							// Record the boundary at parse time, before the queued handler runs,
							// so a following coalesced END_STREAM cannot race ahead of the
							// already-admitted prefix and report a false missing-turn failure.
							sawTurnEnded = true;
							terminalBoundarySeen = true;
							terminalBoundaryObserved = false;
							closeTerminalAdmission(false);
							if (!processingPausedForExec && !processingPausedForQueue) h2Request?.resume();
						}
						if (isConversationCheckpoint && terminalBoundarySeen) {
							applyBufferedNonExecMessage(serverMessage);
							continue;
						}
						if (atBufferedTerminalBoundary && !isTurnEnded) continue;
						// Serialize handlers: exec messages can be asynchronous, and resolving the
						// request on turnEnded before prior handlers finish loses their responses.
						const isExecServerMessage = serverMessage.message.case === "execServerMessage";
						if (terminalAdmissionMode === "raw-eof" && isExecServerMessage && !sawTurnEnded) continue;
						if (terminalDrainMode) {
							if (terminalBoundarySeen || isExecServerMessage) continue;
							if (isTurnEnded) {
								sawTurnEnded = true;
								terminalBoundarySeen = true;
								closeTerminalAdmission();
								continue;
							}
							applyBufferedNonExecMessage(serverMessage);
							continue;
						}
						const isExecutable = isExecServerMessage && isMeaningful;
						if (isExecutable) {
							processingPausedForExec = true;
							h2Request!.pause();
							clearTransportWatchdog();
							execQueuePrefix = messageQueue.drain();
						}
						let mutationSlotReserved = false;
						const queued = messageQueue.enqueue(async () => {
							const dropExecutable = (): void => {
								if (!isExecutable) return;
								processingPausedForExec = false;
								processPendingBuffer?.();
							};
							if (transportTerminalized && !(terminalDrainMode && !isExecServerMessage)) {
								dropExecutable();
								return;
							}
							if (
								isExecServerMessage &&
								terminalAdmissionMode === "closed" &&
								!(terminalBoundaryObserved && !terminalBoundarySeen)
							) {
								dropExecutable();
								return;
							}
							// An exec frame asks this process to perform work before Cursor can
							// response. Its deadline is independent from raw transport
							// progress, and pausing the request supplies bounded backpressure.
							if (isExecutable) {
								clearTransportWatchdog();
								execInFlight = true;
							}
							let execSucceeded = false;
							try {
								const run = (execSignal?: AbortSignal, markNonAbortable?: () => void) =>
									handleServerMessage(
										serverMessage,
										output,
										stream,
										state,
										blobStore,
										writer,
										options?.execHandlers,
										options?.onToolResult,
										usageState,
										requestContextTools,
										onConversationCheckpoint,
										requestContextRules,
										execSignal,
										markNonAbortable,
									);
								if (isExecutable) {
									// The deadline races the handler promise but the per-exec
									// AbortSignal it owns reaches cooperative handlers so caller
									// cancellation and the local deadline can actually stop work.
									await runWithCursorExecDeadline(
										run,
										options?.signal,
										cursorExecDeadlineMsForTest(idleTimeoutMs),
										settlement => {
											if (!reserveCursorMutationLock(conversationId)) {
												throw new CursorExecAdmissionClosedError(
													"Cursor non-abortable mutation capacity exhausted",
												);
											}
											mutationSlotReserved = true;
											pendingNonAbortableExec = settlement;
											const lock = settlement.settled.then(
												() => undefined,
												() => undefined,
											);
											registerCursorMutationLock(conversationId, lock);
											releaseCursorMutationLockReservation(conversationId);
											mutationSlotReserved = false;
										},
										() => {
											if (mutationSlotReserved) {
												releaseCursorMutationLockReservation(conversationId);
												mutationSlotReserved = false;
											}
										},
										() => {
											activeExecAbort = undefined;
											if (mutationSlotReserved) {
												releaseCursorMutationLockReservation(conversationId);
												mutationSlotReserved = false;
											}
										},
										abort => {
											activeExecAbort = abort;
										},
										() => transportTerminalized,
									);
								} else {
									await run();
								}
								execSucceeded = true;
							} finally {
								if (isExecutable) {
									execInFlight = false;
									if (
										execSucceeded &&
										!transportWatchdogClosed &&
										!callerAbortError &&
										terminalAdmissionMode !== "closed"
									) {
										processingPausedForExec = false;
										h2Request!.resume();
										if (isMeaningful) refreshTransportWatchdog();
										processPendingBuffer?.();
									} else if (transportTerminalized || terminalAdmissionMode === "closed") {
										// A queued exec may be dropped after a trailer/reset or another
										// earlier terminal closes admission. Do not leave parser state
										// permanently paused while that dropped promise accounts down.
										processingPausedForExec = false;
										if (terminalBoundaryObserved || terminalBoundarySeen) h2Request!.resume();
										processPendingBuffer?.();
									}
								}
							}
						}, consumedFrameLength);
						void queued.catch(() => {});
						// Terminal bookkeeping belongs to the validated frame boundary,
						// before parser backpressure can break this loop. The queued handler
						// still runs in order, while settlement waits for queue drain.
						if (isTurnEnded) {
							sawTurnEnded = true;
							// Make the boundary durable before inspecting the next frame's
							// header. A malformed or oversized coalesced tail is not allowed
							// to replace this validated terminal success.
							terminalBoundarySeen = true;
							terminalBoundaryObserved = false;
							closeTerminalAdmission(false);
							drainMessageQueue();
						}
						// A single HTTP/2 data chunk can contain hundreds of valid,
						// inexpensive Connect frames. Stop parsing at the queue bound and
						// resume after the ordered chain drains instead of rejecting the
						// 257th frame before any queued microtask can decrement pending.
						if (!isExecServerMessage && messageQueue.pending() >= CURSOR_MAX_PENDING_SERVER_MESSAGES) {
							processingPausedForQueue = true;
							if (!terminalBoundaryObserved && !terminalBoundarySeen) h2Request!.pause();
							const resumeAfterDrain = () => {
								processingPausedForQueue = false;
								if (processingPausedForExec || callerAbortError) return;
								if (transportWatchdogClosed && !terminalBoundaryObserved && !terminalBoundarySeen) return;
								if (terminalAdmissionMode !== "closed" || terminalBoundaryObserved || terminalBoundarySeen)
									h2Request!.resume();
								// A lookahead turnEnded closes admission before the validated
								// prefix reaches the queue bound. Continue parsing that prefix
								// without reopening transport or admitting tail execs.
								if (
									!transportTerminalized ||
									terminalDrainMode ||
									terminalBoundaryObserved ||
									terminalBoundarySeen
								)
									processPendingBuffer?.();
							};
							// Consume both outcomes: `finally()` would create a second rejected
							// promise when the boundary handler fails, even though the queue's
							// normal error path already consumed the original rejection.
							void messageQueue.drain().then(resumeAfterDrain, resumeAfterDrain);
							break;
						}

						if (isExecutable) {
							observeBufferedTerminal(responseEnded);
							break;
						}
					} catch (e) {
						log("error", "parseServerMessage", { error: String(e) });
						terminalize(e);
						break;
					}
				}
				// HTTP/2 can emit `end` while a coalesced chunk still has frames
				// parked behind queue backpressure. Drain only after every buffered
				// frame has been parsed into the ordered queue.
				finishResponseAfterParsing();
			};

			h2Request.on("end", () => {
				responseEnded = true;
				if (endStreamError && !h2Settled) {
					terminalize(endStreamError);
					return;
				}
				if (observeBufferedTerminal(true)) {
					if (terminalDrainMode) {
						processPendingBuffer?.();
						terminalDrain?.();
					}
					return;
				}
				if (transportTerminalized) return;
				if (!sawTurnEnded && !h2Settled) {
					terminalize(
						pendingBuffer.length > 0
							? new Error("Cursor HTTP/2 stream ended before turnEnded")
							: new Error("Cursor stream ended before turnEnded"),
						"drainable",
					);
					return;
				}
				sealExecAdmissionAtRawEof();
				processPendingBuffer?.();
				finishResponseAfterParsing();
			});

			h2Request.on("data", (chunk: Buffer) => {
				if (terminalBoundarySeen) {
					const remaining = CURSOR_MAX_PENDING_SERVER_BYTES - pendingBuffer.length;
					if (remaining > 0) pendingBuffer.append(chunk.subarray(0, remaining));
					refreshPostTurnEndedGrace();
					processPendingBuffer?.();
					return;
				}
				let offset = 0;
				while (
					offset < chunk.length &&
					!h2Settled &&
					!transportTerminalized &&
					!terminalBoundarySeen &&
					!terminalBoundaryObserved
				) {
					const available = CURSOR_MAX_PENDING_SERVER_BYTES - pendingBuffer.length;
					if (available <= 0) {
						processPendingBuffer?.();
						if (h2Settled) return;
						const error = new Error("Cursor HTTP/2 response exceeded the maximum pending byte length");
						endStreamError = error;
						terminalize(error);
						return;
					}
					const length = Math.min(available, chunk.length - offset);
					pendingBuffer.append(chunk.subarray(offset, offset + length));
					offset += length;
					processPendingBuffer?.();
				}
			});

			if (callerAbortError) throw callerAbortError;
			if (h2Settled) {
				await h2Completion.promise;
			}
			writeCursorFrame(writer, frameConnectMessage(requestBytes));

			const sendHeartbeat = () => {
				if (h2Settled || isClosedCursorRequest(writer)) return;
				const heartbeatMessage = create(AgentClientMessageSchema, {
					message: { case: "clientHeartbeat", value: create(ClientHeartbeatSchema, {}) },
				});
				const heartbeatBytes = toBinary(AgentClientMessageSchema, heartbeatMessage);
				writeCursorFrame(writer, frameConnectMessage(heartbeatBytes));
			};

			heartbeatTimer = setInterval(sendHeartbeat, 5000);
			// The watchdog was armed before setup; never restart it after request creation.
			await h2Completion.promise;
			// A successful terminal frame can settle before the HTTP/2 writer callback.
			// Bound this final drain so a peer that stopped reading cannot hold the
			// request open forever, and surface asynchronous callback failures as a
			// failed request instead of publishing a false successful result.
			await waitForCursorWrites(h2Request, CURSOR_WRITE_DRAIN_TIMEOUT_MS, forceCloseTransport);

			if (state.currentTextBlock) {
				const idx = output.content.indexOf(state.currentTextBlock);
				stream.push({
					type: "text_end",
					contentIndex: idx,
					content: state.currentTextBlock.text,
					partial: output,
				});
			}
			if (state.currentThinkingBlock) {
				const idx = output.content.indexOf(state.currentThinkingBlock);
				stream.push({
					type: "thinking_end",
					contentIndex: idx,
					content: state.currentThinkingBlock.thinking,
					partial: output,
				});
			}
			if (state.currentToolCall) {
				const idx = output.content.indexOf(state.currentToolCall);
				delete (state.currentToolCall as Partial<ToolCallState>).index;
				delete (state.currentToolCall as Partial<ToolCallState>).kind;
				stream.push({
					type: "toolcall_end",
					contentIndex: idx,
					toolCall: state.currentToolCall,
					partial: output,
				});
			}

			finalizeCursorUsage(output, usageState);
			if (options?.onPayload === undefined && conversationCache.get(conversationId) === previousCacheEntry) {
				const checkpointState = pendingConversationCheckpoint ?? conversationState;
				const stateToCommit =
					usageState.hasConversationCheckpoint || usageState.conversationUsedTokens > 0
						? create(ConversationStateStructureSchema, {
								...checkpointState,
								tokenDetails: create(ConversationTokenDetailsSchema, {
									usedTokens: output.usage.totalTokens,
									maxTokens: checkpointState.tokenDetails?.maxTokens ?? 0,
								}),
							})
						: checkpointState;
				conversationCache.set(conversationId, {
					state: stateToCommit,
					blobs: blobStore,
					context: {
						...conversationContext,
						messageKeys: [...conversationContext.messageKeys, hashCursorConversationMessage(output)],
					},
				});
				touchCursorConversation(conversationId);
			}
			calculateCost(model, output.usage);

			output.duration = Date.now() - startTime;
			if (firstTokenTime) output.ttft = firstTokenTime - startTime;
			completedSuccessfully = true;
			stream.push({
				type: "done",
				reason: output.stopReason as "stop" | "length" | "toolUse",
				message: output,
			});
			stream.end();
		} catch (error) {
			// Keep the completion promise terminal even for synchronous setup/write
			// failures that may not emit a separate HTTP/2 error event.
			if (!h2Settled) terminalize(error);
			// Caller cancellation remains authoritative even when a transport event
			// rejected h2Completion first; the abort listener can run while the
			// settlement fence is awaiting a detached mutation.
			const mappedError = callerAbortError ?? h2Failure ?? error;
			markLocalDispatchRefusal(output, mappedError);
			if (!output.errorKind && isLocalDispatchRefusalError(error)) markLocalDispatchRefusal(output, error);
			output.stopReason = callerAbortError || options?.signal?.aborted ? "aborted" : "error";
			output.errorStatus = extractHttpStatusFromError(mappedError);
			output.transportFailure = transportFailureFacts(mappedError);
			if (mappedError instanceof Error && requestErrorResetCodes.has(mappedError)) {
				output.transportFailure = transportFailureFacts({
					...output.transportFailure,
					// The native error can precede the request's reset observation.
					// Fill a missing observation at settlement, after terminal draining;
					// local teardown may supply it, so this is not remote-cause evidence.
					http2RstCode: requestErrorResetCodes.get(mappedError) ?? h2Request?.rstCode,
				});
			}
			output.errorMessage = formatErrorMessageWithRetryAfter(mappedError);
			finalizeCursorUsage(output, usageState);
			calculateCost(model, output.usage);
			output.duration = Date.now() - startTime;
			if (firstTokenTime) output.ttft = firstTokenTime - startTime;
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		} finally {
			options?.signal?.removeEventListener("abort", onCallerAbort);
			if (gracefulCloseCheckTimer) {
				clearTimeout(gracefulCloseCheckTimer);
				gracefulCloseCheckTimer = undefined;
			}
			pendingBuffer.clear();
			bufferedObservationOffset = 0;
			bufferedObservationTurnEnded = false;
			bufferedTerminalBoundaryOffset = undefined;
			terminalBoundaryObserved = false;
			transportWatchdogClosed = true;
			if (transportWatchdog) {
				clearTimeout(transportWatchdog);
				transportWatchdog = null;
			}
			if (heartbeatTimer) {
				clearInterval(heartbeatTimer);
				heartbeatTimer = null;
			}
			if (postTurnEndedCheckpointTimer) {
				clearTimeout(postTurnEndedCheckpointTimer);
				postTurnEndedCheckpointTimer = undefined;
			}
			if (h2Request && h2RequestErrorHandler) {
				h2Request.removeListener("error", h2RequestErrorHandler);
			}
			if (h2Client && h2ClientErrorHandler) {
				// Keep a listener installed while the session closes. Node treats a late
				// ClientHttp2Session error without listeners as an uncaught exception.
				h2Client.on("error", () => {});
				h2Client.removeListener("error", h2ClientErrorHandler);
			}
			// A queued exec handler can still be draining when the caller aborts; its
			// late writes must fail quietly on the closed stream instead of crashing
			// the process with ERR_STREAM_WRITE_AFTER_END.
			h2Request?.on("error", () => {});
			// `write()` only queues the frame. Await each accepted frame's completion
			// callback before tearing down a successful HTTP/2 request, otherwise the
			// final exec response can be lost when close wins the writer race.
			await waitForCursorWrites(h2Request, CURSOR_WRITE_DRAIN_TIMEOUT_MS, forceCloseTransport).catch(() => {});
			if (completedSuccessfully) {
				const requestEnded = h2Request
					? isClosedCursorRequest(h2Request) || (await endCursorRequestForTest(h2Request))
					: true;
				if (!requestEnded) forceCloseTransport();
				h2Client?.close();
				// A valid turnEnded can arrive before the peer closes its response half.
				// Send END_STREAM first; only force cleanup after a bounded grace period
				// when the peer leaves the completed stream open indefinitely.
				if (requestEnded && h2Request && !h2Request.closed && !h2Request.destroyed) {
					const gracefulTeardownTimer = setTimeout(forceCloseTransport, 100);
					h2Request.once("close", () => clearTimeout(gracefulTeardownTimer));
				}
			} else {
				h2Request?.close();
				h2Client?.close();
			}
			proxiedSocket?.destroy();
		}
	})();

	return stream;
};

type ToolCallState = ToolCall & {
	index: number;
	kind: "todo_write" | "native" | "cursor-exec";
	[kProviderResolvedToolCall]: true;
};

interface BlockState {
	currentTextBlock: (TextContent & { index: number }) | null;
	currentThinkingBlock: (ThinkingContent & { index: number }) | null;
	currentToolCall: ToolCallState | null;
	firstTokenTime: number | undefined;
	setTextBlock: (b: (TextContent & { index: number }) | null) => void;
	setThinkingBlock: (b: (ThinkingContent & { index: number }) | null) => void;
	setToolCall: (t: ToolCallState | null) => void;
	setFirstTokenTime: () => void;
}

interface UsageState {
	sawTokenDelta: boolean;
	conversationUsedTokens: number;
	checkpointOutputTokens: number;
	hasConversationCheckpoint: boolean;
}

async function handleServerMessage(
	msg: AgentServerMessage,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	state: BlockState,
	blobStore: Map<string, Uint8Array>,
	writer: CursorRequestWriter,
	execHandlers: CursorExecHandlers | undefined,
	onToolResult: CursorToolResultHandler | undefined,
	usageState: UsageState,
	requestContextTools: McpToolDefinition[],
	onConversationCheckpoint?: (checkpoint: ConversationStateStructure) => void,
	requestContextRules: CursorRule[] = [],
	execSignal?: AbortSignal,
	markNonAbortable?: () => void,
): Promise<void> {
	const msgCase = msg.message.case;

	log("serverMessage", msgCase, msg.message.value);

	if (msgCase === "interactionUpdate") {
		processInteractionUpdate(msg.message.value, output, stream, state, usageState);
	} else if (msgCase === "kvServerMessage") {
		handleKvServerMessage(msg.message.value as KvServerMessage, blobStore, writer);
	} else if (msgCase === "execServerMessage") {
		await handleExecServerMessage(
			msg.message.value as ExecServerMessage,
			writer,
			execHandlers,
			onToolResult,
			requestContextTools,
			output,
			stream,
			requestContextRules,
			execSignal,
			markNonAbortable,
		);
	} else if (msgCase === "conversationCheckpointUpdate") {
		handleConversationCheckpointUpdate(msg.message.value, output, usageState, onConversationCheckpoint);
	}
}

/** Offline test seam for the same server-message boundary used by streamCursor. */
export function createCursorServerMessageHandlerForTest(
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	write: (frame: Uint8Array, done: () => void) => boolean,
	options: CursorOptions = {},
): (message: AgentServerMessage) => Promise<void> {
	const state: BlockState = {
		currentTextBlock: null,
		currentThinkingBlock: null,
		currentToolCall: null,
		firstTokenTime: undefined,
		setTextBlock(block) {
			this.currentTextBlock = block;
		},
		setThinkingBlock(block) {
			this.currentThinkingBlock = block;
		},
		setToolCall(block) {
			this.currentToolCall = block;
		},
		setFirstTokenTime() {
			this.firstTokenTime ??= Date.now();
		},
	};
	const usageState: UsageState = {
		sawTokenDelta: false,
		conversationUsedTokens: 0,
		checkpointOutputTokens: 0,
		hasConversationCheckpoint: false,
	};
	const writer = { write, isActive: () => true } as unknown as CursorRequestWriter;
	const blobs = new Map<string, Uint8Array>();
	return message =>
		handleServerMessage(
			message,
			output,
			stream,
			state,
			blobs,
			writer,
			options.execHandlers,
			options.onToolResult,
			usageState,
			[],
			undefined,
			[],
			options.signal,
		);
}

function handleKvServerMessage(
	kvMsg: KvServerMessage,
	blobStore: Map<string, Uint8Array>,
	writer: CursorRequestWriter,
): void {
	const kvCase = kvMsg.message.case;

	if (kvCase === "getBlobArgs") {
		const blobId = kvMsg.message.value.blobId;
		const blobIdKey = Buffer.from(blobId).toString("hex");

		const blobData = blobStore.get(blobIdKey);

		const response = create(KvClientMessageSchema, {
			id: kvMsg.id,
			message: {
				case: "getBlobResult",
				value: create(GetBlobResultSchema, blobData ? { blobData } : {}),
			},
		});

		const kvClientMessage = create(AgentClientMessageSchema, {
			message: { case: "kvClientMessage", value: response },
		});

		const responseBytes = toBinary(AgentClientMessageSchema, kvClientMessage);
		writeCursorFrame(writer, frameConnectMessage(responseBytes));

		log("kvClient", "getBlobResult", { blobId: blobIdKey.slice(0, 40) });
	} else if (kvCase === "setBlobArgs") {
		const { blobId, blobData } = kvMsg.message.value;
		const blobIdKey = Buffer.from(blobId).toString("hex");
		const stored = blobId.byteLength === CURSOR_BLOB_ID_BYTES && putCursorBlob(blobStore, blobIdKey, blobData);

		const response = create(KvClientMessageSchema, {
			id: kvMsg.id,
			message: {
				case: "setBlobResult",
				value: create(SetBlobResultSchema, {
					error: stored ? undefined : { message: "Cursor blob store exceeded its bounded capacity" },
				}),
			},
		});

		const kvClientMessage = create(AgentClientMessageSchema, {
			message: { case: "kvClientMessage", value: response },
		});

		const responseBytes = toBinary(AgentClientMessageSchema, kvClientMessage);
		writeCursorFrame(writer, frameConnectMessage(responseBytes));

		log("kvClient", "setBlobResult", { blobId: blobIdKey.slice(0, 40) });
	}
}

/**
 * Insert a blob into the conversation store under a byte budget, shedding the
 * least recently written entries when the budget is exceeded.
 *
 * Refusing the write is not an option a conversation can recover from. The
 * store is carried across turns, so once it is full every later `setBlob`
 * fails, every tool result that depends on one fails with it, and the session
 * is dead for the rest of its life — compaction and process restart both
 * rebuild the same oversized store. A dropped historical blob is an already
 * modelled `getBlob` miss; a refused write is terminal. Shed instead.
 *
 * Only two writes are refused: a blob larger than the entire budget, which can
 * never be retained, and an invalid identifier (rejected by the caller).
 */
function putCursorBlob(
	blobStore: Map<string, Uint8Array>,
	blobId: string,
	blobData: Uint8Array,
	limits: { maxBytes: number } = { maxBytes: CURSOR_MAX_BLOB_STORE_BYTES },
): boolean {
	if (blobData.byteLength > limits.maxBytes) return false;
	// Re-insert so an overwritten or re-stored blob counts as the newest entry:
	// Map iteration order is insertion order, which is what eviction walks.
	blobStore.delete(blobId);
	blobStore.set(blobId, blobData);
	let totalBytes = 0;
	for (const value of blobStore.values()) totalBytes += value.byteLength;
	if (totalBytes <= limits.maxBytes) return true;
	for (const [key, value] of blobStore) {
		if (totalBytes <= limits.maxBytes) break;
		if (key === blobId) continue;
		blobStore.delete(key);
		totalBytes -= value.byteLength;
	}
	return true;
}

export function storeCursorBlobForTest(
	blobStore: Map<string, Uint8Array>,
	blobId: Uint8Array,
	blobData: Uint8Array,
	limits: { maxBytes: number },
): boolean {
	return (
		blobId.byteLength === CURSOR_BLOB_ID_BYTES &&
		putCursorBlob(blobStore, Buffer.from(blobId).toString("hex"), blobData, limits)
	);
}

function sendShellStreamEvent(
	h2Request: CursorRequestWriter,
	execMsg: ExecServerMessage,
	event: ShellStream["event"],
): void {
	sendExecClientMessage(h2Request, execMsg, "shellStream", create(ShellStreamSchema, { event }));
}

function sanitizeShellExecResult(execResult: ShellResult): ShellResult {
	const result = execResult.result;
	if (!result) return execResult;

	switch (result.case) {
		case "success":
		case "failure": {
			const value = result.value;
			return {
				...execResult,
				result: {
					case: result.case,
					value: {
						...value,
						stdout: value.stdout ? sanitizeText(value.stdout) : value.stdout,
						stderr: value.stderr ? sanitizeText(value.stderr) : value.stderr,
					},
				},
			} as ShellResult;
		}
		default:
			return execResult;
	}
}

async function handleShellStreamArgs(
	args: ShellArgs,
	execMsg: ExecServerMessage,
	h2Request: CursorRequestWriter,
	execHandlers: CursorExecHandlers | undefined,
	onToolResult: CursorToolResultHandler | undefined,
	execSignal?: AbortSignal,
	markNonAbortable?: () => void,
): Promise<void> {
	const normalizedWorkingDirectory = args.workingDirectory || process.cwd();
	const normalizedArgs: ShellArgs = { ...args, workingDirectory: normalizedWorkingDirectory };
	const startTs = Date.now();
	log("shellStream", "start", {
		command: (args as any).command,
		workingDirectory: normalizedWorkingDirectory,
		execId: execMsg.execId,
		hasExecHandlers: !!execHandlers,
		hasShell: !!execHandlers?.shell,
		hasShellStream: !!execHandlers?.shellStream,
	});

	sendShellStreamEvent(h2Request, execMsg, { case: "start", value: create(ShellStreamStartSchema, {}) });

	// Buffer for incomplete ANSI sequences across chunks
	let stdoutBuffer = "";
	let stderrBuffer = "";
	let callbacksOpen = true;
	let pendingShellWriteBytes = 0;
	let shellWriteFailure: unknown;
	let shellWriteChain = Promise.resolve();
	const queueShellStreamEvent = (event: ShellStream["event"]): void => {
		if (shellWriteFailure || !callbacksOpen || !h2Request.isActive()) return;
		const frame = encodeExecClientMessageFrame(execMsg, {
			case: "shellStream",
			value: create(ShellStreamSchema, { event }),
		});
		if (pendingShellWriteBytes + frame.length > CURSOR_MAX_PENDING_SHELL_WRITE_BYTES) {
			const error = new Error(
				`Cursor shell output exceeded ${CURSOR_MAX_PENDING_SHELL_WRITE_BYTES} pending write bytes`,
			);
			shellWriteFailure = error;
			callbacksOpen = false;
			closeStalledCursorRequest(h2Request);
			shellWriteChain = shellWriteChain.then(() => {
				throw error;
			});
			shellWriteChain.catch(() => {});
			return;
		}
		pendingShellWriteBytes += frame.length;
		const queuedWrite = shellWriteChain
			.then(async () => {
				if (shellWriteFailure) throw shellWriteFailure;
				const writable = writeCursorFrame(h2Request, frame);
				if (writable) return;
				if (isClosedCursorRequest(h2Request)) {
					throw new Error("Cursor request closed while forwarding shell output");
				}
				await waitForCursorWriteDrain(h2Request);
			})
			.finally(() => {
				pendingShellWriteBytes -= frame.length;
			});
		shellWriteChain = queuedWrite;
		queuedWrite.catch(error => {
			shellWriteFailure ??= error;
			callbacksOpen = false;
			closeStalledCursorRequest(h2Request);
		});
	};
	const unregisterShellGate = h2Request.registerShellGate(() => {
		callbacksOpen = false;
		if (stdoutFlushTimer) clearTimeout(stdoutFlushTimer);
		if (stderrFlushTimer) clearTimeout(stderrFlushTimer);
	});

	const incompleteEscapeRegex = /\x1b(|\[|\[\d*|\[\?|\[\?\d*|\]\d*;?)$/;

	const flushStdout = () => {
		if (stdoutBuffer) {
			let safeEnd = stdoutBuffer.length;
			const match = stdoutBuffer.match(incompleteEscapeRegex);
			if (match && match[0].length > 0) {
				safeEnd = stdoutBuffer.length - match[0].length;
			}
			const toSend = stdoutBuffer.slice(0, safeEnd);
			const remaining = stdoutBuffer.slice(safeEnd);
			if (toSend) {
				queueShellStreamEvent({
					case: "stdout",
					value: create(ShellStreamStdoutSchema, { data: sanitizeText(toSend) }),
				});
			}
			stdoutBuffer = remaining;
		}
	};

	const flushStderr = () => {
		if (stderrBuffer) {
			let safeEnd = stderrBuffer.length;
			const match = stderrBuffer.match(incompleteEscapeRegex);
			if (match && match[0].length > 0) {
				safeEnd = stderrBuffer.length - match[0].length;
			}
			const toSend = stderrBuffer.slice(0, safeEnd);
			const remaining = stderrBuffer.slice(safeEnd);
			if (toSend) {
				queueShellStreamEvent({
					case: "stderr",
					value: create(ShellStreamStderrSchema, { data: sanitizeText(toSend) }),
				});
			}
			stderrBuffer = remaining;
		}
	};

	let stdoutFlushTimer: NodeJS.Timeout | null = null;
	let stderrFlushTimer: NodeJS.Timeout | null = null;

	const scheduleStdoutFlush = () => {
		if (!stdoutFlushTimer) {
			stdoutFlushTimer = setTimeout(() => {
				stdoutFlushTimer = null;
				flushStdout();
			}, 100);
		}
	};

	const scheduleStderrFlush = () => {
		if (!stderrFlushTimer) {
			stderrFlushTimer = setTimeout(() => {
				stderrFlushTimer = null;
				flushStderr();
			}, 100);
		}
	};

	const streamCallbacks: CursorShellStreamCallbacks = {
		onStdout(data: string) {
			if (!callbacksOpen || !h2Request.isActive()) return;
			stdoutBuffer += data;
			if (stdoutBuffer.includes("\n") || stdoutBuffer.length > 4096) {
				if (stdoutFlushTimer) {
					clearTimeout(stdoutFlushTimer);
					stdoutFlushTimer = null;
				}
				flushStdout();
			} else {
				scheduleStdoutFlush();
			}
		},
		onStderr(data: string) {
			if (!callbacksOpen || !h2Request.isActive()) return;
			stderrBuffer += data;
			if (stderrBuffer.includes("\n") || stderrBuffer.length > 4096) {
				if (stderrFlushTimer) {
					clearTimeout(stderrFlushTimer);
					stderrFlushTimer = null;
				}
				flushStderr();
			} else {
				scheduleStderrFlush();
			}
		},
	};

	// Prefer the streaming handler — it forwards output chunks in real time.
	// Falls back to the batch shell handler otherwise.
	const streamHandler = execHandlers?.shellStream?.bind(execHandlers);
	const batchHandler = execHandlers?.shell?.bind(execHandlers);
	const handler = streamHandler
		? (shellArgs: ShellArgs) => streamHandler(shellArgs, streamCallbacks, execSignal, markNonAbortable)
		: batchHandler
			? (shellArgs: ShellArgs) => batchHandler(shellArgs, execSignal, markNonAbortable)
			: undefined;

	const { execResult } = await resolveExecHandler(
		args as any,
		handler,
		onToolResult,
		toolResult => buildShellResultFromToolResult(normalizedArgs as any, toolResult),
		reason =>
			buildShellRejectedResult((normalizedArgs as any).command, (normalizedArgs as any).workingDirectory, reason),
		error =>
			buildShellFailureResult((normalizedArgs as any).command, (normalizedArgs as any).workingDirectory, error),
	);

	// When using the batch handler (no shellStream), send buffered stdout/stderr
	// after execution completes. With shellStream these were already sent in real time.
	const sendBufferedOutput = !streamHandler;
	const sanitizedExecResult = sanitizeShellExecResult(execResult);

	// Flush any remaining buffered output before sending results
	if (stdoutFlushTimer) clearTimeout(stdoutFlushTimer);
	if (stderrFlushTimer) clearTimeout(stderrFlushTimer);
	flushStdout();
	flushStderr();
	await shellWriteChain;
	if (shellWriteFailure) throw shellWriteFailure;

	sendShellStreamExitFromResult(h2Request, execMsg, sanitizedExecResult, sendBufferedOutput);
	// Cursor can keep the turn pending when it receives only stream deltas.
	// Send the final structured shellResult as completion acknowledgement.
	sendExecClientMessage(h2Request, execMsg, "shellResult", sanitizedExecResult);
	sendExecClientStreamClose(h2Request, execMsg);
	callbacksOpen = false;
	unregisterShellGate();

	log("shellStream", "done", { elapsed: Date.now() - startTs });
}

function sendShellStreamExitFromResult(
	h2Request: CursorRequestWriter,
	execMsg: ExecServerMessage,
	execResult: ShellResult,
	sendBufferedOutput: boolean,
): void {
	const result = execResult.result;
	switch (result.case) {
		case "success": {
			const value = result.value;
			if (sendBufferedOutput) {
				if (value.stdout) {
					sendShellStreamEvent(h2Request, execMsg, {
						case: "stdout",
						value: create(ShellStreamStdoutSchema, { data: sanitizeText(value.stdout) }),
					});
				}
				if (value.stderr) {
					sendShellStreamEvent(h2Request, execMsg, {
						case: "stderr",
						value: create(ShellStreamStderrSchema, { data: sanitizeText(value.stderr) }),
					});
				}
			}
			sendShellStreamEvent(h2Request, execMsg, {
				case: "exit",
				value: create(ShellStreamExitSchema, {
					code: value.exitCode,
					cwd: value.workingDirectory,
					aborted: false,
				}),
			});
			return;
		}
		case "failure": {
			const value = result.value;
			if (sendBufferedOutput) {
				if (value.stdout) {
					sendShellStreamEvent(h2Request, execMsg, {
						case: "stdout",
						value: create(ShellStreamStdoutSchema, { data: sanitizeText(value.stdout) }),
					});
				}
				if (value.stderr) {
					sendShellStreamEvent(h2Request, execMsg, {
						case: "stderr",
						value: create(ShellStreamStderrSchema, { data: sanitizeText(value.stderr) }),
					});
				}
			}
			sendShellStreamEvent(h2Request, execMsg, {
				case: "exit",
				value: create(ShellStreamExitSchema, {
					code: value.exitCode,
					cwd: value.workingDirectory,
					aborted: value.aborted,
					abortReason: value.abortReason,
				}),
			});
			return;
		}
		case "rejected": {
			sendShellStreamEvent(h2Request, execMsg, { case: "rejected", value: result.value });
			sendShellStreamEvent(h2Request, execMsg, {
				case: "exit",
				value: create(ShellStreamExitSchema, {
					code: 1,
					cwd: result.value.workingDirectory,
					aborted: false,
				}),
			});
			return;
		}
		case "timeout": {
			const value = result.value;
			sendShellStreamEvent(h2Request, execMsg, {
				case: "stderr",
				value: create(ShellStreamStderrSchema, {
					data: `Command timed out after ${value.timeoutMs}ms`,
				}),
			});
			sendShellStreamEvent(h2Request, execMsg, {
				case: "exit",
				value: create(ShellStreamExitSchema, {
					code: 1,
					cwd: value.workingDirectory,
					aborted: true,
				}),
			});
			return;
		}
		case "permissionDenied": {
			sendShellStreamEvent(h2Request, execMsg, { case: "permissionDenied", value: result.value });
			sendShellStreamEvent(h2Request, execMsg, {
				case: "exit",
				value: create(ShellStreamExitSchema, {
					code: 1,
					cwd: result.value.workingDirectory,
					aborted: false,
				}),
			});
			return;
		}
		default:
			return;
	}
}

async function handleExecServerMessage(
	execMsg: ExecServerMessage,
	h2Request: CursorRequestWriter,
	execHandlers: CursorExecHandlers | undefined,
	onToolResult: CursorToolResultHandler | undefined,
	requestContextTools: McpToolDefinition[],
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	requestContextRules: CursorRule[] = [],
	execSignal?: AbortSignal,
	markNonAbortable?: () => void,
): Promise<void> {
	const execCase = execMsg.message.case;
	log("exec", "dispatch", { execCase, execId: execMsg.execId, hasHandlers: !!execHandlers });
	if (execCase === "requestContextArgs") {
		const requestContext = create(RequestContextSchema, {
			rules: requestContextRules,
			repositoryInfo: [],
			tools: requestContextTools,
			gitRepos: [],
			projectLayouts: [],
			mcpInstructions: [],
			fileContents: {},
			customSubagents: [],
		});

		const requestContextResult = create(RequestContextResultSchema, {
			result: {
				case: "success",
				value: create(RequestContextSuccessSchema, { requestContext }),
			},
		});

		sendExecClientMessage(h2Request, execMsg, "requestContextResult", requestContextResult);
		log("execClient", "requestContextResult");
		return;
	}

	if (!execCase) {
		return;
	}

	switch (execCase) {
		case "readArgs": {
			const args = execMsg.message.value;
			const { execResult } = await resolveExecHandler(
				args,
				execHandlers?.read?.bind(execHandlers),
				onToolResult,
				toolResult => buildReadResultFromToolResult(args.path, toolResult),
				reason => buildReadRejectedResult(args.path, reason),
				error => buildReadErrorResult(args.path, error),
				execSignal,
				markNonAbortable,
			);
			sendExecClientMessage(h2Request, execMsg, "readResult", execResult);
			return;
		}
		case "lsArgs": {
			const args = execMsg.message.value;
			const { execResult } = await resolveExecHandler(
				args,
				execHandlers?.ls?.bind(execHandlers),
				onToolResult,
				toolResult => buildLsResultFromToolResult(args.path, toolResult),
				reason => buildLsRejectedResult(args.path, reason),
				error => buildLsErrorResult(args.path, error),
				execSignal,
				markNonAbortable,
			);
			sendExecClientMessage(h2Request, execMsg, "lsResult", execResult);
			return;
		}
		case "grepArgs": {
			const args = execMsg.message.value;
			const { execResult } = await resolveExecHandler(
				args,
				execHandlers?.grep?.bind(execHandlers),
				onToolResult,
				toolResult => buildGrepResultFromToolResult(args, toolResult),
				reason => buildGrepErrorResult(reason),
				error => buildGrepErrorResult(error),
				execSignal,
			);
			sendExecClientMessage(h2Request, execMsg, "grepResult", execResult);
			return;
		}
		case "writeArgs": {
			const args = execMsg.message.value;
			const { execResult } = await resolveExecHandler(
				args,
				execHandlers?.write?.bind(execHandlers),
				onToolResult,
				toolResult =>
					buildWriteResultFromToolResult(
						{
							path: args.path,
							fileText: args.fileText,
							fileBytes: args.fileBytes,
							returnFileContentAfterWrite: args.returnFileContentAfterWrite,
						},
						toolResult,
					),
				reason => buildWriteRejectedResult(args.path, reason),
				error => buildWriteErrorResult(args.path, error),
				execSignal,
				markNonAbortable,
			);
			sendExecClientMessage(h2Request, execMsg, "writeResult", execResult);
			return;
		}
		case "deleteArgs": {
			const args = execMsg.message.value;
			const { execResult } = await resolveExecHandler(
				args,
				execHandlers?.delete?.bind(execHandlers),
				onToolResult,
				toolResult => buildDeleteResultFromToolResult(args.path, toolResult),
				reason => buildDeleteRejectedResult(args.path, reason),
				error => buildDeleteErrorResult(args.path, error),
				execSignal,
				markNonAbortable,
			);
			sendExecClientMessage(h2Request, execMsg, "deleteResult", execResult);
			return;
		}
		case "shellArgs": {
			const args = execMsg.message.value;
			const normalizedArgs: ShellArgs = { ...args, workingDirectory: args.workingDirectory || process.cwd() };
			const { execResult } = await resolveExecHandler(
				args,
				execHandlers?.shell?.bind(execHandlers),
				onToolResult,
				toolResult => buildShellResultFromToolResult(normalizedArgs, toolResult),
				reason => buildShellRejectedResult(normalizedArgs.command, normalizedArgs.workingDirectory, reason),
				error => buildShellFailureResult(normalizedArgs.command, normalizedArgs.workingDirectory, error),
				execSignal,
				markNonAbortable,
			);
			const sanitizedExecResult = sanitizeShellExecResult(execResult);
			sendExecClientMessage(h2Request, execMsg, "shellResult", sanitizedExecResult);
			return;
		}
		case "shellStreamArgs": {
			const args = execMsg.message.value;
			await handleShellStreamArgs(
				args,
				execMsg,
				h2Request,
				execHandlers,
				onToolResult,
				execSignal,
				markNonAbortable,
			);
			return;
		}
		case "backgroundShellSpawnArgs": {
			const args = execMsg.message.value;
			const execResult = create(BackgroundShellSpawnResultSchema, {
				result: {
					case: "rejected",
					value: create(ShellRejectedSchema, {
						command: args.command,
						workingDirectory: args.workingDirectory,
						reason: "Not implemented",
						isReadonly: false,
					}),
				},
			});
			sendExecClientMessage(h2Request, execMsg, "backgroundShellSpawnResult", execResult);
			return;
		}
		case "writeShellStdinArgs": {
			const execResult = create(WriteShellStdinResultSchema, {
				result: {
					case: "error",
					value: create(WriteShellStdinErrorSchema, {
						error: "Not implemented",
					}),
				},
			});
			sendExecClientMessage(h2Request, execMsg, "writeShellStdinResult", execResult);
			return;
		}
		case "fetchArgs": {
			const args = execMsg.message.value;
			const execResult = create(FetchResultSchema, {
				result: {
					case: "error",
					value: create(FetchErrorSchema, {
						url: args.url,
						error: "Not implemented",
					}),
				},
			});
			sendExecClientMessage(h2Request, execMsg, "fetchResult", execResult);
			return;
		}
		case "diagnosticsArgs": {
			const args = execMsg.message.value;
			const { execResult } = await resolveExecHandler(
				args,
				execHandlers?.diagnostics?.bind(execHandlers),
				onToolResult,
				toolResult => buildDiagnosticsResultFromToolResult(args.path, toolResult),
				reason => buildDiagnosticsRejectedResult(args.path, reason),
				error => buildDiagnosticsErrorResult(args.path, error),
				execSignal,
			);
			sendExecClientMessage(h2Request, execMsg, "diagnosticsResult", execResult);
			return;
		}
		case "mcpArgs": {
			const args = execMsg.message.value;
			const mcpCall = decodeMcpCall(args);
			synthesizeCursorExecToolCall(output, stream, mcpCall.toolCallId, mcpCall.toolName, mcpCall.args);
			const { execResult } = await resolveExecHandler(
				mcpCall,
				execHandlers?.mcp?.bind(execHandlers),
				onToolResult,
				toolResult => buildMcpResultFromToolResult(mcpCall, toolResult),
				_reason => buildMcpToolNotFoundResult(mcpCall),
				error => buildMcpErrorResult(error),
				execSignal,
				markNonAbortable,
			);
			sendExecClientMessage(h2Request, execMsg, "mcpResult", execResult);
			return;
		}
		case "listMcpResourcesExecArgs": {
			const execResult = create(ListMcpResourcesExecResultSchema, {});
			sendExecClientMessage(h2Request, execMsg, "listMcpResourcesExecResult", execResult);
			return;
		}
		case "readMcpResourceExecArgs": {
			const execResult = create(ReadMcpResourceExecResultSchema, {});
			sendExecClientMessage(h2Request, execMsg, "readMcpResourceExecResult", execResult);
			return;
		}
		case "recordScreenArgs": {
			const execResult = create(RecordScreenResultSchema, {});
			sendExecClientMessage(h2Request, execMsg, "recordScreenResult", execResult);
			return;
		}
		case "computerUseArgs": {
			const execResult = create(ComputerUseResultSchema, {});
			sendExecClientMessage(h2Request, execMsg, "computerUseResult", execResult);
			return;
		}
		case "piReadArgs": {
			const args = execMsg.message.value;
			const toolCallId = crypto.randomUUID();
			synthesizeCursorExecToolCall(output, stream, toolCallId, "read", {
				path: piReadDisplayPath(args.path, args.offset, args.limit),
			});
			const call = { args, toolCallId, signal: execSignal, markNonAbortable };
			const { execResult } = await resolveExecHandler(
				call,
				execHandlers?.piRead?.bind(execHandlers),
				onToolResult,
				buildPiReadResult,
				buildPiReadError,
				buildPiReadError,
			);
			sendExecClientMessage(h2Request, execMsg, "piReadResult", execResult);
			return;
		}
		case "piBashArgs": {
			const args = execMsg.message.value;
			const toolCallId = crypto.randomUUID();
			synthesizeCursorExecToolCall(output, stream, toolCallId, "bash", {
				command: args.command,
				timeout: piTimeout(args.timeout),
			});
			const call = { args, toolCallId, signal: execSignal, markNonAbortable };
			const { execResult } = await resolveExecHandler(
				call,
				execHandlers?.piBash?.bind(execHandlers),
				onToolResult,
				buildPiBashResult,
				buildPiBashError,
				buildPiBashError,
			);
			sendExecClientMessage(h2Request, execMsg, "piBashResult", execResult);
			return;
		}
		case "piEditArgs": {
			const args = execMsg.message.value;
			const toolCallId = crypto.randomUUID();
			synthesizeCursorExecToolCall(output, stream, toolCallId, "edit", {
				path: args.path,
				edits: args.edits.map(edit => ({ old_text: edit.oldText, new_text: edit.newText })),
			});
			const call = { args, toolCallId, signal: execSignal, markNonAbortable };
			const { execResult } = await resolveExecHandler(
				call,
				execHandlers?.piEdit?.bind(execHandlers),
				onToolResult,
				buildPiEditResult,
				buildPiEditRejected,
				buildPiEditError,
			);
			sendExecClientMessage(h2Request, execMsg, "piEditResult", execResult);
			return;
		}
		case "piWriteArgs": {
			const args = execMsg.message.value;
			const toolCallId = crypto.randomUUID();
			synthesizeCursorExecToolCall(output, stream, toolCallId, "write", {
				path: args.path,
				content: args.content,
			});
			const call = { args, toolCallId, signal: execSignal, markNonAbortable };
			const { execResult } = await resolveExecHandler(
				call,
				execHandlers?.piWrite?.bind(execHandlers),
				onToolResult,
				buildPiWriteResult,
				buildPiWriteRejected,
				buildPiWriteError,
			);
			sendExecClientMessage(h2Request, execMsg, "piWriteResult", execResult);
			return;
		}
		case "piGrepArgs": {
			const args = execMsg.message.value;
			const toolCallId = crypto.randomUUID();
			synthesizeCursorExecToolCall(output, stream, toolCallId, "search", {
				pattern: args.literal === true ? piEscapeRegexLiteral(args.pattern) : args.pattern,
				paths: [args.glob ? piJoinPath(args.path, args.glob) : args.path || "."],
				// The model-facing search schema uses `i: true` for
				// case-insensitive matching. Keep the field absent otherwise.
				...(args.ignoreCase === true ? { i: true } : {}),
				context: args.context,
				limit: piLimit(args.limit),
			});
			const call = { args, toolCallId, signal: execSignal };
			const { execResult } = await resolveExecHandler(
				call,
				execHandlers?.piGrep?.bind(execHandlers),
				onToolResult,
				buildPiGrepResult,
				buildPiGrepError,
				buildPiGrepError,
			);
			sendExecClientMessage(h2Request, execMsg, "piGrepResult", execResult);
			return;
		}
		case "piFindArgs": {
			const args = execMsg.message.value;
			const toolCallId = crypto.randomUUID();
			synthesizeCursorExecToolCall(output, stream, toolCallId, "find", {
				paths: [piJoinPath(args.path, args.pattern)],
				limit: piLimit(args.limit),
			});
			const call = { args, toolCallId, signal: execSignal };
			const { execResult } = await resolveExecHandler(
				call,
				execHandlers?.piFind?.bind(execHandlers),
				onToolResult,
				buildPiFindResult,
				buildPiFindError,
				buildPiFindError,
			);
			sendExecClientMessage(h2Request, execMsg, "piFindResult", execResult);
			return;
		}
		case "piLsArgs": {
			const args = execMsg.message.value;
			const toolCallId = crypto.randomUUID();
			synthesizeCursorExecToolCall(output, stream, toolCallId, "read", { path: piLsPath(args.path) });
			const call = { args, toolCallId, signal: execSignal, markNonAbortable };
			const { execResult } = await resolveExecHandler(
				call,
				execHandlers?.piLs?.bind(execHandlers),
				onToolResult,
				buildPiLsResult,
				buildPiLsError,
				buildPiLsError,
			);
			sendExecClientMessage(h2Request, execMsg, "piLsResult", execResult);
			return;
		}
		case "mcpStateExecArgs": {
			sendExecClientMessage(
				h2Request,
				execMsg,
				"mcpStateExecResult",
				buildMcpStateResult(requestContextTools, execMsg.message.value.serverIdentifiers),
			);
			return;
		}
		case "executeHookArgs": {
			const execResult = buildNeutralHookResult(execMsg.message.value.request);
			if (!execResult) {
				sendExecClientThrow(
					h2Request,
					execMsg,
					`Unsupported hook request: ${execMsg.message.value.request?.request.case ?? "unset"}`,
					"unknown_hook_request",
				);
				return;
			}
			sendExecClientMessage(h2Request, execMsg, "executeHookResult", execResult);
			return;
		}
		case "shellAllowlistPrecheckArgs": {
			sendExecClientMessage(
				h2Request,
				execMsg,
				"shellAllowlistPrecheckResult",
				create(ShellAllowlistPrecheckResultSchema, { allowlisted: false }),
			);
			return;
		}
		case "mcpAllowlistPrecheckArgs": {
			sendExecClientMessage(
				h2Request,
				execMsg,
				"mcpAllowlistPrecheckResult",
				create(McpAllowlistPrecheckResultSchema, { allowlisted: false }),
			);
			return;
		}
		case "webFetchAllowlistPrecheckArgs": {
			sendExecClientMessage(
				h2Request,
				execMsg,
				"webFetchAllowlistPrecheckResult",
				create(WebFetchAllowlistPrecheckResultSchema, { allowlisted: false }),
			);
			return;
		}
		default: {
			log("warn", "unhandledExecMessage", { execCase });
			sendExecClientThrow(
				h2Request,
				execMsg,
				`No handler for exec message of type ${execCase}`,
				"exec_variant_unsupported",
			);
		}
	}
}

function sendExecClientMessage<TCase extends NonNullable<ExecClientMessage["message"]["case"]>>(
	h2Request: CursorRequestWriter,
	execMsg: ExecServerMessage,
	messageCase: TCase,
	value: Extract<ExecClientMessage["message"], { case: TCase }>["value"],
): void {
	writeCursorFrame(
		h2Request,
		encodeExecClientMessageFrame(execMsg, { case: messageCase, value } as ExecClientMessage["message"]),
	);
	log("execClientMessage", messageCase, value);
}

function encodeExecClientMessageFrame(execMsg: ExecServerMessage, message: ExecClientMessage["message"]): Buffer {
	const execClientMessage = create(ExecClientMessageSchema, {
		id: execMsg.id,
		execId: execMsg.execId,
		message,
	});

	const clientMessage = create(AgentClientMessageSchema, {
		message: { case: "execClientMessage", value: execClientMessage },
	});

	const responseBytes = toBinary(AgentClientMessageSchema, clientMessage);
	return frameConnectMessage(responseBytes);
}

function sendExecClientThrow(
	h2Request: CursorRequestWriter,
	execMsg: ExecServerMessage,
	error: string,
	errorCode: string,
): void {
	const controlMessage = create(ExecClientControlMessageSchema, {
		message: {
			case: "throw",
			value: create(ExecClientThrowSchema, { id: execMsg.id, error, errorCode }),
		},
	});
	const clientMessage = create(AgentClientMessageSchema, {
		message: { case: "execClientControlMessage", value: controlMessage },
	});
	writeCursorFrame(h2Request, frameConnectMessage(toBinary(AgentClientMessageSchema, clientMessage)));
	sendExecClientStreamClose(h2Request, execMsg);
}

function sendExecClientStreamClose(h2Request: CursorRequestWriter, execMsg: ExecServerMessage): void {
	const closeMessage = create(ExecClientControlMessageSchema, {
		message: {
			case: "streamClose",
			value: create(ExecClientStreamCloseSchema, {
				id: execMsg.id,
			}),
		},
	});
	const clientMessage = create(AgentClientMessageSchema, {
		message: { case: "execClientControlMessage", value: closeMessage },
	});
	const responseBytes = toBinary(AgentClientMessageSchema, clientMessage);
	writeCursorFrame(h2Request, frameConnectMessage(responseBytes));
	log("execClientControl", "streamClose", { id: execMsg.id, execId: execMsg.execId });
}

/** Exported for tests: verifies handler is invoked with correct `this` when passed as bound. */
export async function resolveExecHandler<TArgs, TResult>(
	args: TArgs,
	handler:
		| ((
				args: TArgs,
				signal?: AbortSignal,
				markNonAbortable?: () => void,
		  ) => Promise<CursorExecHandlerResult<TResult>>)
		| undefined,
	onToolResult: CursorToolResultHandler | undefined,
	buildFromToolResult: (toolResult: ToolResultMessage) => TResult,
	buildRejected: (reason: string) => TResult,
	buildError: (error: string) => TResult,
	signal?: AbortSignal,
	markNonAbortable?: () => void,
): Promise<{ execResult: TResult; toolResult?: ToolResultMessage }> {
	if (!handler) {
		return { execResult: buildRejected("Tool not available") };
	}

	try {
		const handlerResult = await handler(args, signal, markNonAbortable);
		const { execResult, toolResult } = splitExecHandlerResult(handlerResult);
		const finalToolResult = await applyToolResultHandler(toolResult, onToolResult);

		if (execResult) {
			return { execResult, toolResult: finalToolResult };
		}
		if (finalToolResult) {
			return { execResult: buildFromToolResult(finalToolResult), toolResult: finalToolResult };
		}
		return { execResult: buildRejected("Tool returned no result") };
	} catch (error) {
		if (error instanceof CursorExecAdmissionClosedError) throw error;
		const message = error instanceof Error ? error.message : String(error);
		return { execResult: buildError(message) };
	}
}

/** Exported for deterministic coverage of ordered server-message handling. */
export function createCursorMessageQueueForTest(
	onError?: (error: unknown) => void,
	maxPendingBytes = CURSOR_MAX_QUEUED_SERVER_BYTES,
): {
	enqueue(handler: () => void | Promise<void>, byteSize?: number): Promise<void>;
	drain(): Promise<void>;
	pending(): number;
	pendingBytes(): number;
} {
	let chain = Promise.resolve();
	let pending = 0;
	let pendingBytes = 0;
	let closed = false;
	let hasAdmittedTask = false;
	return {
		enqueue(handler, byteSize = 0) {
			if (closed) return Promise.reject(new Error("Cursor server-message queue is closed"));
			if (pending >= CURSOR_MAX_PENDING_SERVER_MESSAGES) {
				const error = new Error("Cursor server-message queue exceeded its bounded capacity");
				closed = true;
				onError?.(error);
				return Promise.reject(error);
			}
			if (byteSize < 0 || pendingBytes + byteSize > maxPendingBytes) {
				const error = new Error("Cursor server-message queue exceeded its bounded byte capacity");
				closed = true;
				onError?.(error);
				return Promise.reject(error);
			}
			pending += 1;
			pendingBytes += byteSize;
			let result: Promise<void>;
			if (!hasAdmittedTask) {
				hasAdmittedTask = true;
				try {
					result = Promise.resolve(handler());
				} catch (error) {
					result = Promise.reject(error);
				}
			} else {
				result = chain.then(handler);
			}
			const accounting = result.finally(() => {
				pending -= 1;
				pendingBytes -= byteSize;
			});
			chain = accounting.catch(error => {
				onError?.(error);
			});
			return accounting;
		},
		drain() {
			return chain;
		},
		pending() {
			return pending;
		},
		pendingBytes() {
			return pendingBytes;
		},
	};
}

function splitExecHandlerResult<TResult>(result: CursorExecHandlerResult<TResult>): {
	execResult?: TResult;
	toolResult?: ToolResultMessage;
} {
	if (isToolResultMessage(result)) {
		return { toolResult: result };
	}
	if (result && typeof result === "object") {
		const record = result as Record<string, unknown>;
		if ("execResult" in record) {
			const { execResult, toolResult } = record as {
				execResult: TResult;
				toolResult?: ToolResultMessage;
			};
			return { execResult, toolResult };
		}
		if ("toolResult" in record && !isToolResultMessage(record)) {
			const { result: execResult, toolResult } = record as {
				result?: TResult;
				toolResult?: ToolResultMessage;
			};
			return { execResult, toolResult };
		}
		if ("result" in record && !("$typeName" in record)) {
			const { result: execResult, toolResult } = record as {
				result: TResult;
				toolResult?: ToolResultMessage;
			};
			return { execResult, toolResult };
		}
	}
	return { execResult: result as TResult };
}

function isToolResultMessage(value: unknown): value is ToolResultMessage {
	return !!value && typeof value === "object" && (value as ToolResultMessage).role === "toolResult";
}

async function applyToolResultHandler(
	toolResult: ToolResultMessage | undefined,
	onToolResult: CursorToolResultHandler | undefined,
): Promise<ToolResultMessage | undefined> {
	if (!toolResult || !onToolResult) {
		return toolResult;
	}
	const updated = await onToolResult(toolResult);
	return updated ?? toolResult;
}

function toolResultToText(toolResult: ToolResultMessage): string {
	return toolResult.content.map(item => (item.type === "text" ? item.text : `[${item.mimeType} image]`)).join("\n");
}

const CURSOR_TOOL_RESULT_OPEN = "<untrusted-content>\n";
const CURSOR_TOOL_RESULT_CLOSE = "\n</untrusted-content>";

/**
 * Frame one tool-result string at the Cursor prompt boundary.
 * `neutralizeReservedControlTokens` breaks reserved `<|...|>` markers.
 * Fence-tag spellings inside the tool text are escaped so they cannot close this frame.
 * The frame wraps the full string from `toolResultToText`; this path does not slice it afterward.
 */
function frameCursorToolResultText(text: string): string {
	const body = neutralizeReservedControlTokens(text).replace(
		/<\/?\s*untrusted-content(?=[\s>/]|$)/gi,
		tag => `&lt;${tag.slice(1)}`,
	);
	return `${CURSOR_TOOL_RESULT_OPEN}[Tool Result]\n${body}${CURSOR_TOOL_RESULT_CLOSE}`;
}

function toolResultWasTruncated(toolResult: ToolResultMessage): boolean {
	if (!toolResult.details || typeof toolResult.details !== "object") {
		return false;
	}
	const truncation = (toolResult.details as { truncation?: { truncated?: boolean } }).truncation;
	return !!truncation?.truncated;
}

function toolResultDetailBoolean(toolResult: ToolResultMessage, key: string): boolean {
	if (!toolResult.details || typeof toolResult.details !== "object") {
		return false;
	}
	const value = (toolResult.details as Record<string, unknown>)[key];
	return typeof value === "boolean" ? value : false;
}

function buildReadResultFromToolResult(path: string, toolResult: ToolResultMessage) {
	const text = toolResultToText(toolResult);
	if (toolResult.isError) {
		return buildReadErrorResult(path, text || "Read failed");
	}
	const totalLines = text ? text.split("\n").length : 0;
	return create(ReadResultSchema, {
		result: {
			case: "success",
			value: create(ReadSuccessSchema, {
				path,
				totalLines,
				fileSize: BigInt(Buffer.byteLength(text, "utf-8")),
				truncated: toolResultWasTruncated(toolResult),
				output: { case: "content", value: text },
			}),
		},
	});
}

function buildReadErrorResult(path: string, error: string) {
	return create(ReadResultSchema, {
		result: {
			case: "error",
			value: create(ReadErrorSchema, { path, error }),
		},
	});
}

function buildReadRejectedResult(path: string, reason: string) {
	return create(ReadResultSchema, {
		result: {
			case: "rejected",
			value: create(ReadRejectedSchema, { path, reason }),
		},
	});
}

function buildWriteResultFromToolResult(
	args: { path: string; fileText?: string; fileBytes?: Uint8Array; returnFileContentAfterWrite?: boolean },
	toolResult: ToolResultMessage,
) {
	const text = toolResultToText(toolResult);
	if (toolResult.isError) {
		return buildWriteErrorResult(args.path, text || "Write failed");
	}
	const fileText = args.fileText ?? "";
	const fileSize = args.fileBytes?.length ?? Buffer.byteLength(fileText, "utf-8");
	const linesCreated = fileText ? fileText.split("\n").length : 0;
	return create(WriteResultSchema, {
		result: {
			case: "success",
			value: create(WriteSuccessSchema, {
				path: args.path,
				linesCreated,
				fileSize,
				fileContentAfterWrite: args.returnFileContentAfterWrite ? fileText : undefined,
			}),
		},
	});
}

function buildWriteErrorResult(path: string, error: string) {
	return create(WriteResultSchema, {
		result: {
			case: "error",
			value: create(WriteErrorSchema, { path, error }),
		},
	});
}

function buildWriteRejectedResult(path: string, reason: string) {
	return create(WriteResultSchema, {
		result: {
			case: "rejected",
			value: create(WriteRejectedSchema, { path, reason }),
		},
	});
}

function buildDeleteResultFromToolResult(path: string, toolResult: ToolResultMessage) {
	const text = toolResultToText(toolResult);
	if (toolResult.isError) {
		return buildDeleteErrorResult(path, text || "Delete failed");
	}
	return create(DeleteResultSchema, {
		result: {
			case: "success",
			value: create(DeleteSuccessSchema, {
				path,
				deletedFile: path,
				fileSize: BigInt(0),
				prevContent: "",
			}),
		},
	});
}

function buildDeleteErrorResult(path: string, error: string) {
	return create(DeleteResultSchema, {
		result: {
			case: "error",
			value: create(DeleteErrorSchema, { path, error }),
		},
	});
}

function buildDeleteRejectedResult(path: string, reason: string) {
	return create(DeleteResultSchema, {
		result: {
			case: "rejected",
			value: create(DeleteRejectedSchema, { path, reason }),
		},
	});
}

function buildShellResultFromToolResult(
	args: { command: string; workingDirectory: string },
	toolResult: ToolResultMessage,
) {
	const output = toolResultToText(toolResult);
	if (toolResult.isError) {
		return buildShellFailureResult(args.command, args.workingDirectory, output || "Shell failed");
	}
	return create(ShellResultSchema, {
		result: {
			case: "success",
			value: create(ShellSuccessSchema, {
				command: args.command,
				workingDirectory: args.workingDirectory,
				exitCode: 0,
				signal: "",
				stdout: output,
				stderr: "",
				executionTime: 0,
			}),
		},
	});
}

function buildShellFailureResult(command: string, workingDirectory: string, error: string) {
	return create(ShellResultSchema, {
		result: {
			case: "failure",
			value: create(ShellFailureSchema, {
				command,
				workingDirectory,
				exitCode: 1,
				signal: "",
				stdout: "",
				stderr: error,
				executionTime: 0,
				aborted: false,
			}),
		},
	});
}

function buildShellRejectedResult(command: string, workingDirectory: string, reason: string) {
	return create(ShellResultSchema, {
		result: {
			case: "rejected",
			value: create(ShellRejectedSchema, {
				command,
				workingDirectory,
				reason,
				isReadonly: false,
			}),
		},
	});
}

function buildLsResultFromToolResult(path: string, toolResult: ToolResultMessage) {
	const text = toolResultToText(toolResult);
	if (toolResult.isError) {
		return buildLsErrorResult(path, text || "Ls failed");
	}
	const rootPath = path || ".";
	const entries = text
		.split("\n")
		.map(line => line.trim())
		.filter(line => line.length > 0 && !line.startsWith("["));
	const childrenDirs: LsDirectoryTreeNode[] = [];
	const childrenFiles: LsDirectoryTreeNode_File[] = [];

	for (const entry of entries) {
		const name = entry.split(" (")[0];
		if (name.endsWith("/")) {
			const dirName = name.slice(0, -1);
			childrenDirs.push(
				create(LsDirectoryTreeNodeSchema, {
					absPath: `${rootPath.replace(/\/$/, "")}/${dirName}`,
					childrenDirs: [],
					childrenFiles: [],
					childrenWereProcessed: false,
					fullSubtreeExtensionCounts: {},
					numFiles: 0,
				}),
			);
		} else {
			childrenFiles.push(create(LsDirectoryTreeNode_FileSchema, { name }));
		}
	}

	const root = create(LsDirectoryTreeNodeSchema, {
		absPath: rootPath,
		childrenDirs,
		childrenFiles,
		childrenWereProcessed: true,
		fullSubtreeExtensionCounts: {},
		numFiles: childrenFiles.length,
	});

	return create(LsResultSchema, {
		result: {
			case: "success",
			value: create(LsSuccessSchema, { directoryTreeRoot: root }),
		},
	});
}

function buildLsErrorResult(path: string, error: string) {
	return create(LsResultSchema, {
		result: {
			case: "error",
			value: create(LsErrorSchema, { path, error }),
		},
	});
}

function buildLsRejectedResult(path: string, reason: string) {
	return create(LsResultSchema, {
		result: {
			case: "rejected",
			value: create(LsRejectedSchema, { path, reason }),
		},
	});
}

function buildGrepResultFromToolResult(
	args: { pattern: string; path?: string; outputMode?: string },
	toolResult: ToolResultMessage,
) {
	const text = toolResultToText(toolResult);
	if (toolResult.isError) {
		return buildGrepErrorResult(text || "Grep failed");
	}

	const outputMode = args.outputMode || "content";
	const clientTruncated = toolResultDetailBoolean(toolResult, "truncated");
	const lines = text
		.split("\n")
		.map(line => line.trimEnd())
		.filter(line => line.length > 0 && !line.startsWith("[") && !line.toLowerCase().startsWith("no matches"));

	const workspaceKey = args.path || ".";
	let unionResult: GrepUnionResult;

	if (outputMode === "files_with_matches") {
		const files = lines;
		unionResult = create(GrepUnionResultSchema, {
			result: {
				case: "files",
				value: create(GrepFilesResultSchema, {
					files,
					totalFiles: files.length,
					clientTruncated,
					ripgrepTruncated: false,
				}),
			},
		});
	} else if (outputMode === "count") {
		const counts = lines
			.map(line => {
				const separatorIndex = line.lastIndexOf(":");
				if (separatorIndex === -1) {
					return null;
				}
				const file = line.slice(0, separatorIndex);
				const count = Number.parseInt(line.slice(separatorIndex + 1), 10);
				if (!file || Number.isNaN(count)) {
					return null;
				}
				return create(GrepFileCountSchema, { file, count });
			})
			.filter((entry): entry is GrepFileCount => entry !== null);
		const totalMatches = counts.reduce((sum, entry) => sum + entry.count, 0);
		unionResult = create(GrepUnionResultSchema, {
			result: {
				case: "count",
				value: create(GrepCountResultSchema, {
					counts,
					totalFiles: counts.length,
					totalMatches,
					clientTruncated,
					ripgrepTruncated: false,
				}),
			},
		});
	} else {
		const matchMap = new Map<string, Array<{ line: number; content: string; isContextLine: boolean }>>();
		let totalMatchedLines = 0;

		for (const line of lines) {
			const matchLine = line.match(/^(.+?):(\d+):\s?(.*)$/);
			const contextLine = line.match(/^(.+?)-(\d+)-\s?(.*)$/);
			const match = matchLine ?? contextLine;
			if (!match) {
				continue;
			}
			const [, file, lineNumber, content] = match;
			const isContextLine = Boolean(contextLine);
			const list = matchMap.get(file) ?? [];
			list.push({ line: Number(lineNumber), content, isContextLine });
			matchMap.set(file, list);
			if (!isContextLine) {
				totalMatchedLines += 1;
			}
		}

		const matches = Array.from(matchMap.entries()).map(([file, matches]) =>
			create(GrepFileMatchSchema, {
				file,
				matches: matches.map(entry =>
					create(GrepContentMatchSchema, {
						lineNumber: entry.line,
						content: entry.content,
						contentTruncated: false,
						isContextLine: entry.isContextLine,
					}),
				),
			}),
		);
		const totalLines = matches.reduce((sum, entry) => sum + entry.matches.length, 0);
		unionResult = create(GrepUnionResultSchema, {
			result: {
				case: "content",
				value: create(GrepContentResultSchema, {
					matches,
					totalLines,
					totalMatchedLines,
					clientTruncated,
					ripgrepTruncated: false,
				}),
			},
		});
	}

	return create(GrepResultSchema, {
		result: {
			case: "success",
			value: create(GrepSuccessSchema, {
				pattern: args.pattern,
				path: args.path || "",
				outputMode,
				workspaceResults: { [workspaceKey]: unionResult },
			}),
		},
	});
}

function buildGrepErrorResult(error: string) {
	return create(GrepResultSchema, {
		result: {
			case: "error",
			value: create(GrepErrorSchema, { error }),
		},
	});
}

function buildDiagnosticsResultFromToolResult(path: string, toolResult: ToolResultMessage) {
	const text = toolResultToText(toolResult);
	if (toolResult.isError) {
		return buildDiagnosticsErrorResult(path, text || "Diagnostics failed");
	}
	return create(DiagnosticsResultSchema, {
		result: {
			case: "success",
			value: create(DiagnosticsSuccessSchema, {
				path,
				diagnostics: [],
				totalDiagnostics: 0,
			}),
		},
	});
}

function buildDiagnosticsErrorResult(_path: string, error: string) {
	return create(DiagnosticsResultSchema, {
		result: {
			case: "error",
			value: create(DiagnosticsErrorSchema, { error }),
		},
	});
}

function buildDiagnosticsRejectedResult(path: string, reason: string) {
	return create(DiagnosticsResultSchema, {
		result: {
			case: "rejected",
			value: create(DiagnosticsRejectedSchema, { path, reason }),
		},
	});
}

function parseToolArgsJson(text: string): unknown {
	const trimmed = text.trim();
	if (!trimmed) {
		return text;
	}
	try {
		const normalized = trimmed
			.replace(/\bNone\b/g, "null")
			.replace(/\bTrue\b/g, "true")
			.replace(/\bFalse\b/g, "false");
		return Bun.JSON5.parse(normalized);
	} catch {}
	return text;
}

function decodeMcpArgValue(value: Uint8Array): unknown {
	try {
		const parsedValue = fromBinary(ValueSchema, value);
		const jsonValue = toJson(ValueSchema, parsedValue) as JsonValue;
		if (typeof jsonValue === "string") {
			return parseToolArgsJson(jsonValue);
		}
		return jsonValue;
	} catch {}
	const text = new TextDecoder().decode(value);
	return parseToolArgsJson(text);
}

function decodeMcpCall(args: {
	name: string;
	args: Record<string, Uint8Array>;
	toolCallId: string;
	providerIdentifier: string;
	toolName: string;
}): CursorMcpCall {
	const decodedArgs: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(args.args ?? {})) {
		decodedArgs[key] = decodeMcpArgValue(value);
	}
	return {
		name: args.name,
		providerIdentifier: args.providerIdentifier,
		toolName: args.toolName || args.name,
		toolCallId: args.toolCallId || crypto.randomUUID(),
		args: decodedArgs,
		rawArgs: args.args ?? {},
	};
}

function mapTodoStatusValue(status?: number): "pending" | "in_progress" | "completed" {
	switch (status) {
		case 2:
			return "in_progress";
		case 3:
			return "completed";
		default:
			return "pending";
	}
}

interface CursorTodoItem {
	id?: string;
	content?: string;
	status?: number;
}

interface CursorUpdateTodosToolCall {
	updateTodosToolCall?: { args?: { todos?: CursorTodoItem[] } };
	tool?: { case?: string; value?: { args?: { todos?: CursorTodoItem[] } } };
}

function buildTodoWriteArgs(toolCall: CursorUpdateTodosToolCall): {
	todos: Array<{ id?: string; content: string; activeForm: string; status: "pending" | "in_progress" | "completed" }>;
} | null {
	const updateCall =
		toolCall.tool?.case === "updateTodosToolCall" ? toolCall.tool.value : toolCall.updateTodosToolCall;
	const todos = updateCall?.args?.todos;
	if (!todos) return null;
	return {
		todos: todos.map(todo => ({
			id: typeof todo.id === "string" && todo.id.length > 0 ? todo.id : undefined,
			content: typeof todo.content === "string" ? todo.content : "",
			activeForm: typeof todo.content === "string" ? todo.content : "",
			status: mapTodoStatusValue(typeof todo.status === "number" ? todo.status : undefined),
		})),
	};
}

// Map a cursor ToolCall oneof field name (e.g. "shellToolCall") to a display tool
// name. Mirrors cli-jaw's cursorToolKindLabel (src/agent/events/cursor.ts) so the
// two surfaces label cursor-native tools identically.
const CURSOR_NATIVE_KIND_ALIASES: Record<string, string> = {
	shell: "bash",
	read: "read",
	write: "write",
	delete: "delete",
	edit: "edit",
	grep: "grep",
	glob: "glob",
	ls: "ls",
	semSearch: "codebase_search",
	webSearch: "web_search",
	fetch: "fetch",
	task: "task",
	createPlan: "create_plan",
	askQuestion: "ask_question",
	readLints: "read_lints",
	applyAgentDiff: "apply_diff",
};

function cursorNativeToolName(kindKey: string): string {
	const base = kindKey.replace(/ToolCall$/i, "");
	if (!base) return "tool";
	return CURSOR_NATIVE_KIND_ALIASES[base] ?? base;
}

// Cursor's model sometimes calls its own native IDE tools (shell/glob/grep/…)
// instead of the advertised MCP tools. Those arrive as ToolCall oneof variants we
// do not otherwise handle (everything except mcpToolCall / updateTodosToolCall), so
// without this they are silently dropped and never render. Build a generic toolCall
// block from whichever *ToolCall field is set so the call (and its result) is shown.

/** Hard node budget for one native-payload conversion; bounds hostile or cyclic graphs. */
const CURSOR_JSON_SAFE_MAX_NODES = 10_000;
const CURSOR_JSON_SAFE_MAX_DEPTH = 100;
/** Generic boundaries remain lossless within explicit resource limits. */
const CURSOR_GENERIC_JSON_SAFE_MAX_NODES = 100_000;
const CURSOR_GENERIC_JSON_SAFE_MAX_DEPTH = 1_000;

interface CursorJsonSafeOptions {
	stripTypeName: boolean;
	maxNodes?: number;
	maxDepth?: number;
	throwOnLimit?: boolean;
}

const CURSOR_NATIVE_JSON_SAFE_OPTIONS: CursorJsonSafeOptions = {
	stripTypeName: true,
	maxNodes: CURSOR_JSON_SAFE_MAX_NODES,
	maxDepth: CURSOR_JSON_SAFE_MAX_DEPTH,
};

/** Generic JSON boundaries must preserve every schema/context entry losslessly. */
const CURSOR_GENERIC_JSON_SAFE_OPTIONS: CursorJsonSafeOptions = {
	stripTypeName: false,
	maxNodes: CURSOR_GENERIC_JSON_SAFE_MAX_NODES,
	maxDepth: CURSOR_GENERIC_JSON_SAFE_MAX_DEPTH,
	throwOnLimit: true,
};

class CursorJsonSafeLimitError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CursorJsonSafeLimitError";
	}
}

function cursorJsonSafeLimit(options: CursorJsonSafeOptions, message: string): null {
	if (options.throwOnLimit) throw new CursorJsonSafeLimitError(message);
	return null;
}

/**
 * Total conversion of a Cursor protobuf payload into plain JSON-safe data.
 *
 * protobuf-es v2 messages are plain objects, but they carry `$typeName`
 * markers, `bigint` fields (e.g. `fileSize`, `durationMs`, `timestampMs`,
 * `fileOutputThresholdBytes`), and `Uint8Array` blobs. None of those may leak
 * into assistant message content: toolCall `arguments` are staged into managed
 * snapshots, persisted to the JSONL transcript, and replayed to providers —
 * all of which require `JSON.stringify`-safe values. Attaching the raw payload
 * is exactly the local-snapshot producer defect class behind issue #4578.
 *
 * Native payload rules: `$typeName` is stripped, safe-range bigints become
 * numbers (decimal strings beyond `Number.MAX_SAFE_INTEGER`), byte arrays
 * become base64 strings, dates become ISO strings, functions/symbols are
 * dropped, cycles and over-depth values collapse to null, and containers stop
 * accepting entries once the shared node budget is exhausted. Generic payload
 * boundaries use the same conversion with their own explicit limits and reject
 * limit exhaustion instead of returning a truncated value.
 */
function cursorJsonSafeValue(value: unknown): unknown {
	return cursorJsonSafeValueWithOptions(value, CURSOR_NATIVE_JSON_SAFE_OPTIONS);
}

function cursorJsonSafeValueWithOptions(
	value: unknown,
	options: CursorJsonSafeOptions,
	path?: Set<object>,
	budget?: { remaining: number },
	depth = 0,
): unknown {
	const seen = path ?? new Set<object>();
	const nodes = options.maxNodes === undefined ? undefined : (budget ?? { remaining: options.maxNodes });
	if (nodes && nodes.remaining-- <= 0) {
		return cursorJsonSafeLimit(
			options,
			`Cursor JSON-safe conversion exceeded the maximum node count of ${options.maxNodes?.toLocaleString("en-US")}.`,
		);
	}
	if (options.maxDepth !== undefined && depth >= options.maxDepth) {
		return cursorJsonSafeLimit(
			options,
			`Cursor JSON-safe conversion exceeded the maximum depth of ${options.maxDepth.toLocaleString("en-US")}.`,
		);
	}
	if (typeof value === "bigint") {
		return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(-Number.MAX_SAFE_INTEGER)
			? Number(value)
			: value.toString();
	}
	if (typeof value === "function" || typeof value === "symbol" || value === undefined) return null;
	if (typeof value === "number" && !Number.isFinite(value)) return null;
	if (value === null || typeof value !== "object") return value;
	if (seen.has(value)) return null;
	if (value instanceof Uint8Array)
		return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64");
	if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			const array: unknown[] = [];
			for (const entry of value) {
				if (nodes && nodes.remaining <= 0) {
					cursorJsonSafeLimit(
						options,
						`Cursor JSON-safe conversion exceeded the maximum node count of ${options.maxNodes?.toLocaleString("en-US")}.`,
					);
					break;
				}
				array.push(cursorJsonSafeValueWithOptions(entry, options, seen, nodes, depth + 1));
			}
			return array;
		}
		const record: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value)) {
			if (options.stripTypeName && key === "$typeName") continue;
			if (nodes && nodes.remaining <= 0) {
				cursorJsonSafeLimit(
					options,
					`Cursor JSON-safe conversion exceeded the maximum node count of ${options.maxNodes?.toLocaleString("en-US")}.`,
				);
				break;
			}
			Object.defineProperty(record, key, {
				value: cursorJsonSafeValueWithOptions(entry, options, seen, nodes, depth + 1),
				enumerable: true,
				configurable: true,
				writable: true,
			});
		}
		return record;
	} catch (error) {
		if (error instanceof CursorJsonSafeLimitError) throw error;
		return null;
	} finally {
		seen.delete(value);
	}
}

/** Exported for direct regression coverage of the JSON-safety boundary. */
export function cursorJsonSafeValueForTest(value: unknown): unknown {
	return cursorJsonSafeValue(value);
}

/** Serialize a generic Cursor JSON boundary without dropping keys or truncating containers. */
function cursorJsonSafeStringify(value: unknown): string {
	return JSON.stringify(cursorJsonSafeValueWithOptions(value, CURSOR_GENERIC_JSON_SAFE_OPTIONS)) ?? "";
}

/** Exported for direct regression coverage of the Cursor serialization boundary. */
export function cursorJsonSafeStringifyForTest(value: unknown): string {
	return cursorJsonSafeStringify(value);
}

function selectMcpToolCall(toolCall: any): any {
	return toolCall?.tool?.case === "mcpToolCall" ? toolCall.tool.value : toolCall?.mcpToolCall;
}

const CURSOR_EXEC_OWNED_TOOL_CASES = new Set([
	"piReadToolCall",
	"piBashToolCall",
	"piEditToolCall",
	"piWriteToolCall",
	"piGrepToolCall",
	"piFindToolCall",
	"piLsToolCall",
]);

function isExecOwnedToolCall(toolCall: any): boolean {
	return !!selectMcpToolCall(toolCall) || CURSOR_EXEC_OWNED_TOOL_CASES.has(toolCall?.tool?.case);
}

export function buildNativeToolCallBlock(
	toolCall: Record<string, unknown>,
	callId: string,
	index: number,
): ToolCallState | null {
	const oneof = toolCall.tool as { case?: string; value?: unknown } | undefined;
	if (oneof?.case && oneof.value && typeof oneof.value === "object") {
		const args = (oneof.value as { args?: unknown }).args;
		const convertedArgs = cursorJsonSafeValue(args ?? oneof.value);
		return {
			type: "toolCall",
			id: callId,
			name: cursorNativeToolName(oneof.case),
			arguments:
				convertedArgs && typeof convertedArgs === "object" && !Array.isArray(convertedArgs)
					? (convertedArgs as Record<string, unknown>)
					: { raw: convertedArgs },
			index,
			kind: "native",
			[kProviderResolvedToolCall]: true,
		};
	}
	for (const [key, payload] of Object.entries(toolCall)) {
		if (!/ToolCall$/.test(key) || !payload || typeof payload !== "object") continue;
		if (key === "mcpToolCall" || key === "updateTodosToolCall") continue;
		const args = (payload as { args?: unknown }).args;
		const hasObjectArgs = args !== null && typeof args === "object";
		const convertedArgs = hasObjectArgs ? cursorJsonSafeValue(args) : undefined;
		const safeArguments =
			convertedArgs !== undefined &&
			convertedArgs !== null &&
			typeof convertedArgs === "object" &&
			!Array.isArray(convertedArgs)
				? (convertedArgs as Record<string, unknown>)
				: { raw: hasObjectArgs ? convertedArgs : cursorJsonSafeValue(payload) };
		return {
			type: "toolCall",
			id: callId,
			name: cursorNativeToolName(key),
			arguments: safeArguments,
			index,
			kind: "native",
			[kProviderResolvedToolCall]: true,
		};
	}
	return null;
}

function buildMcpResultFromToolResult(_mcpCall: CursorMcpCall, toolResult: ToolResultMessage) {
	if (toolResult.isError) {
		return buildMcpErrorResult(toolResultToText(toolResult) || "MCP tool failed");
	}
	// This result goes straight into the running turn, so request history cannot add the video frames later.
	const [projected] = projectSampledVideoFrames([toolResult]) as [ToolResultMessage];
	const content = projected.content.map(item => {
		if (item.type === "image") {
			return create(McpToolResultContentItemSchema, {
				content: {
					case: "image",
					value: create(McpImageContentSchema, {
						data: Uint8Array.from(Buffer.from(item.data, "base64")),
						mimeType: item.mimeType,
					}),
				},
			});
		}
		return create(McpToolResultContentItemSchema, {
			content: {
				case: "text",
				value: create(McpTextContentSchema, { text: item.text }),
			},
		});
	});

	return create(McpResultSchema, {
		result: {
			case: "success",
			value: create(McpSuccessSchema, {
				content,
				isError: false,
			}),
		},
	});
}

function buildMcpToolNotFoundResult(mcpCall: CursorMcpCall) {
	return create(McpResultSchema, {
		result: {
			case: "toolNotFound",
			value: create(McpToolNotFoundSchema, { name: mcpCall.toolName, availableTools: [] }),
		},
	});
}

function buildMcpErrorResult(error: string) {
	return create(McpResultSchema, {
		result: {
			case: "error",
			value: create(McpErrorSchema, { error }),
		},
	});
}

function synthesizeCursorExecToolCall(
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	toolCallId: string,
	name: string,
	args: Record<string, unknown>,
): void {
	if (output.content.some(block => block.type === "toolCall" && block.id === toolCallId)) return;
	const block: ToolCallState = {
		type: "toolCall",
		id: toolCallId,
		name,
		arguments: cursorJsonSafeValue(args) as Record<string, unknown>,
		index: output.content.length,
		kind: "cursor-exec",
		[kProviderResolvedToolCall]: true,
	};
	output.content.push(block);
	const contentIndex = output.content.length - 1;
	stream.push({ type: "toolcall_start", contentIndex, partial: output });
	delete (block as Partial<ToolCallState>).index;
	delete (block as Partial<ToolCallState>).kind;
	stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: output });
}

function processInteractionUpdate(
	update: any,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	state: BlockState,
	usageState: UsageState,
): void {
	const updateCase = update.message?.case;

	log("interactionUpdate", updateCase, update.message?.value);

	if (updateCase === "textDelta") {
		state.setFirstTokenTime();
		const delta = update.message.value.text || "";
		if (!state.currentTextBlock) {
			const block: TextContent & { index: number } = {
				type: "text",
				text: "",
				index: output.content.length,
			};
			output.content.push(block);
			state.setTextBlock(block);
			stream.push({ type: "text_start", contentIndex: output.content.length - 1, partial: output });
		}
		state.currentTextBlock!.text += delta;
		const idx = output.content.indexOf(state.currentTextBlock!);
		stream.push({ type: "text_delta", contentIndex: idx, delta, partial: output });
	} else if (updateCase === "thinkingDelta") {
		state.setFirstTokenTime();
		const delta = update.message.value.text || "";
		if (!state.currentThinkingBlock) {
			const block: ThinkingContent & { index: number } = {
				type: "thinking",
				thinking: "",
				index: output.content.length,
			};
			output.content.push(block);
			state.setThinkingBlock(block);
			stream.push({ type: "thinking_start", contentIndex: output.content.length - 1, partial: output });
		}
		state.currentThinkingBlock!.thinking += delta;
		const idx = output.content.indexOf(state.currentThinkingBlock!);
		stream.push({ type: "thinking_delta", contentIndex: idx, delta, partial: output });
	} else if (updateCase === "thinkingCompleted") {
		if (state.currentThinkingBlock) {
			const idx = output.content.indexOf(state.currentThinkingBlock);
			delete (state.currentThinkingBlock as any).index;
			stream.push({
				type: "thinking_end",
				contentIndex: idx,
				content: state.currentThinkingBlock.thinking,
				partial: output,
			});
			state.setThinkingBlock(null);
		}
	} else if (updateCase === "toolCallStarted" && isExecOwnedToolCall(update.message.value.toolCall)) {
		// Exec owns MCP and Pi tools. Suppress interaction announcements and
		// synthesize canonical, provider-resolved blocks before executing them.
		log("exec", "streamedToolCallOwnedByExec", { case: update.message.value.toolCall?.tool?.case });
	} else if (updateCase === "toolCallStarted") {
		const toolCall = update.message.value.toolCall;
		if (toolCall) {
			const callId = update.message.value.callId || crypto.randomUUID();
			// Repeated announcements describe the same provider-owned execution.
			if (output.content.some(block => block.type === "toolCall" && block.id === callId)) return;

			const todoArgs = buildTodoWriteArgs(toolCall);
			if (todoArgs) {
				// Cursor owns its todo state; this snapshot is for display, not local { ops } dispatch.
				const block: ToolCallState = {
					type: "toolCall",
					id: callId,
					name: "todo_write",
					arguments: todoArgs,
					index: output.content.length,
					kind: "todo_write",
					[kProviderResolvedToolCall]: true,
				};
				output.content.push(block);
				state.setToolCall(block);
				stream.push({ type: "toolcall_start", contentIndex: output.content.length - 1, partial: output });
				return;
			}

			// Fallback: cursor-native tool variants (shell/glob/grep/…) we don't model
			// explicitly. Render them so the call and its result are visible instead of
			// vanishing.
			const nativeBlock = buildNativeToolCallBlock(toolCall, callId, output.content.length);
			if (nativeBlock) {
				output.content.push(nativeBlock);
				state.setToolCall(nativeBlock);
				stream.push({ type: "toolcall_start", contentIndex: output.content.length - 1, partial: output });
			}
		}
	} else if (updateCase === "toolCallCompleted") {
		if (isExecOwnedToolCall(update.message.value.toolCall)) return;
		if (state.currentToolCall) {
			const toolCall = update.message.value.toolCall;
			if (state.currentToolCall.kind === "todo_write" && toolCall) {
				const todoArgs = buildTodoWriteArgs(toolCall);
				if (todoArgs) {
					state.currentToolCall.arguments = todoArgs;
				}
			}
			const idx = output.content.indexOf(state.currentToolCall);
			delete (state.currentToolCall as Partial<ToolCallState>).index;
			delete (state.currentToolCall as Partial<ToolCallState>).kind;
			stream.push({ type: "toolcall_end", contentIndex: idx, toolCall: state.currentToolCall, partial: output });
			state.setToolCall(null);
		}
	} else if (updateCase === "turnEnded") {
		output.stopReason = "stop";
	} else if (updateCase === "tokenDelta") {
		const tokenDelta = update.message.value;
		usageState.sawTokenDelta = true;
		output.usage.output += tokenDelta.tokens || 0;
		output.usage.totalTokens =
			output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
	}
}

function handleConversationCheckpointUpdate(
	checkpoint: ConversationStateStructure,
	output: AssistantMessage,
	usageState: UsageState,
	onConversationCheckpoint?: (checkpoint: ConversationStateStructure) => void,
): void {
	onConversationCheckpoint?.(checkpoint);
	const usedTokens = checkpoint.tokenDetails?.usedTokens ?? 0;
	if (!checkpoint.tokenDetails) {
		return;
	}
	const previousUsedTokens = usageState.conversationUsedTokens;
	usageState.conversationUsedTokens = usedTokens;
	usageState.checkpointOutputTokens = usedTokens < previousUsedTokens ? 0 : output.usage.output;
	usageState.hasConversationCheckpoint = true;
}

/** Derive prompt usage from Cursor's whole-conversation checkpoint total. */
export function finalizeCursorUsage(output: AssistantMessage, usageState: UsageState): void {
	const used = usageState.conversationUsedTokens;
	if (!usageState.hasConversationCheckpoint && used <= 0) return;
	const outputIncludedInSnapshot = usageState.hasConversationCheckpoint ? usageState.checkpointOutputTokens : 0;
	output.usage.input = Math.max(0, used - outputIncludedInSnapshot);
	output.usage.totalTokens =
		output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
}

function createBlobId(data: Uint8Array): Uint8Array {
	return new Uint8Array(createHash("sha256").update(data).digest());
}

function storeCursorBlob(blobStore: Map<string, Uint8Array>, data: Uint8Array): Uint8Array {
	const blobId = createBlobId(data);
	// Request construction is the larger writer of the two. Charging it to the
	// same budget is what makes the budget describe the real map.
	putCursorBlob(blobStore, Buffer.from(blobId).toString("hex"), data);
	return blobId;
}

function readCursorBlob(blobStore: Map<string, Uint8Array>, blobId: Uint8Array): Uint8Array {
	const data = blobStore.get(Buffer.from(blobId).toString("hex"));
	if (!data) {
		throw new Error("Cursor blob not found");
	}
	return data;
}

const CURSOR_NATIVE_TOOL_NAMES = new Set(["bash", "read", "write", "delete", "ls", "grep", "lsp", "todo_write"]);

interface CursorWireToolIdentity {
	name: string;
	description: string;
	inputSchema: JsonValue;
}

function buildCursorWireToolIdentities(tools: Tool[] | undefined): CursorWireToolIdentity[] {
	if (!tools || tools.length === 0) return [];

	return tools
		.filter(tool => !CURSOR_NATIVE_TOOL_NAMES.has(tool.name))
		.map(tool => {
			const jsonSchema = cursorJsonSafeValueWithOptions(
				flattenToolRootCombinators(toolWireSchema(tool)),
				CURSOR_GENERIC_JSON_SAFE_OPTIONS,
			);
			return {
				name: tool.name,
				description: tool.description || "",
				inputSchema:
					jsonSchema && typeof jsonSchema === "object"
						? (jsonSchema as JsonValue)
						: { type: "object", properties: {}, required: [] },
			};
		});
}

function buildCursorUsageToolsKey(tools: Tool[] | undefined): string {
	return hashCursorConversationValue(buildCursorWireToolIdentities(tools));
}

function buildMcpToolDefinitions(tools: Tool[] | undefined): McpToolDefinition[] {
	return buildCursorWireToolIdentities(tools).map(tool => {
		const inputSchema = toBinary(ValueSchema, fromJson(ValueSchema, tool.inputSchema));
		return create(McpToolDefinitionSchema, {
			name: tool.name,
			description: tool.description,
			providerIdentifier: "pi-agent",
			toolName: tool.name,
			inputSchema,
		});
	});
}

/**
 * Extract text content from a user or developer message.
 */
function extractUserMessageText(msg: Message): string {
	if (msg.role !== "user" && msg.role !== "developer") return "";
	const content = msg.content;
	if (typeof content === "string") return content.trim();
	const text = content
		.filter((c): c is TextContent => c.type === "text")
		.map(c => c.text)
		.join("\n");
	return text.trim();
}

function hasUserMessageImages(msg: Message): boolean {
	return (
		(msg.role === "user" || msg.role === "developer") &&
		Array.isArray(msg.content) &&
		msg.content.some(item => item.type === "image")
	);
}

type CursorRootPromptContentPart = { type: "text"; text: string } | { type: "image"; image: string; mediaType: string };

function buildCursorRootPromptContent(content: string | (TextContent | ImageContent)[]): CursorRootPromptContentPart[] {
	if (typeof content === "string") {
		const text = content.trim();
		return text ? [{ type: "text", text }] : [];
	}
	const parts: CursorRootPromptContentPart[] = [];
	for (const item of content) {
		if (item.type === "text") {
			const text = item.text.trim();
			if (text) {
				parts.push({ type: "text", text });
			}
		} else {
			parts.push({ type: "image", image: item.data, mediaType: item.mimeType });
		}
	}
	return parts;
}

function cursorUserContentKey(content: string | (TextContent | ImageContent)[]): string {
	if (typeof content === "string") {
		return content.trim();
	}
	const hash = createHash("sha256");
	for (const item of content) {
		hash.update(item.type);
		if (item.type === "text") {
			hash.update(item.text);
		} else {
			hash.update(item.mimeType);
			hash.update(item.data);
		}
	}
	return hash.digest("hex");
}

/**
 * Extract text content from an assistant message.
 */
function extractAssistantMessageText(msg: Message): string {
	if (msg.role !== "assistant") return "";
	if (!Array.isArray(msg.content)) return "";
	return msg.content
		.filter((c): c is TextContent => c.type === "text")
		.map(c => c.text)
		.join("\n");
}

/**
 * Derive a stable, UUID-formatted `message_id` from a content key.
 * Ensures identical historical messages hash to the same blob IDs across
 * requests, so `conversationBlobStores` does not grow unboundedly and
 * unchanged history reuses existing blob IDs.
 */
type CursorMessageId = `${string}-${string}-${string}-${string}-${string}`;

function deterministicMessageId(key: string): CursorMessageId {
	const hex = createHash("sha256").update(key).digest("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Index of the last user/developer message in `messages`, or -1 if none.
 * Used to exclude the current user turn from history builders — it goes in
 * `ConversationActionSchema.userMessageAction`, not in history structures.
 */
function findLastUserMessageIndex(messages: Message[]): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		const role = messages[i].role;
		if (role === "user" || role === "developer") {
			return i;
		}
	}
	return -1;
}

/**
 * Build `ConversationStateStructure.rootPromptMessagesJson` blob IDs for the
 * system prompt plus prior conversation history, as JSON blobs matching
 * Cursor's internal Vercel-AI-SDK-shaped message format.
 *
 * Cursor's server uses `rootPromptMessagesJson` (not `turns[]`) to build the
 * actual model prompt. `turns[]` is UI/display metadata. Without populating
 * this field, multi-turn conversations lose prior context — the model sees
 * only an empty placeholder where historical user turns should be.
 * The last user message is excluded because it is sent in the action.
 */
/**
 * Build one Cursor system-message JSON blob per ordered system prompt. Emitting separate blobs
 * (rather than a single `\n\n`-joined string) lets Cursor's blob cache hit independently per
 * entry: changing only the last prompt does not invalidate earlier blob ids, so the prefix
 * up to the changed prompt remains cached on the server side.
 *
 * When no system prompts are provided, returns a single default greeting so we never emit
 * an empty `rootPromptMessagesJson` head.
 */
export function buildCursorSystemPromptJsons(systemPrompt: readonly string[] | undefined, modelId?: string): string[] {
	const systemPrompts = normalizeSystemPrompts(systemPrompt);
	const jsons =
		systemPrompts.length === 0
			? [cursorJsonSafeStringify({ role: "system", content: "You are a helpful assistant." })]
			: systemPrompts.map(content => cursorJsonSafeStringify({ role: "system", content }));
	// Composer-harness models need anchor/edit discipline pinned ahead of any
	// host/default prompt (see composer-discipline.ts for the observed failure modes).
	if (modelId !== undefined && isComposerHarnessModel(modelId)) {
		jsons.unshift(cursorJsonSafeStringify({ role: "system", content: CURSOR_COMPOSER_EDIT_DISCIPLINE_PROMPT }));
	}
	return jsons;
}

function buildRootPromptMessagesJson(
	messages: Message[],
	systemPromptIds: Uint8Array[],
	blobStore: Map<string, Uint8Array>,
): Uint8Array[] {
	const entries: Uint8Array[] = [...systemPromptIds];
	const lastUserIdx = findLastUserMessageIndex(messages);

	const pushJson = (obj: unknown) => {
		const bytes = new TextEncoder().encode(cursorJsonSafeStringify(obj));
		entries.push(storeCursorBlob(blobStore, bytes));
	};

	for (let i = 0; i < messages.length; i++) {
		if (i === lastUserIdx) break;
		const msg = messages[i];
		if (msg.role === "user" || msg.role === "developer") {
			const content = buildCursorRootPromptContent(msg.content);
			if (content.length === 0) continue;
			pushJson({ role: "user", content });
		} else if (msg.role === "assistant") {
			const text = extractAssistantMessageText(msg);
			if (!text) continue;
			pushJson({ role: "assistant", content: [{ type: "text", text }] });
		} else if (msg.role === "toolResult") {
			const text = toolResultToText(msg);
			if (!text) continue;
			pushJson({
				role: "user",
				content: [{ type: "text", text: frameCursorToolResultText(text) }],
			});
		}
	}

	return entries;
}

/**
 * Convert context.messages to Cursor's ConversationTurnStructure blob IDs.
 * Groups messages into turns: each turn is a user message followed by the assistant's response.
 * Excludes the last user message (which goes in the action).
 *
 * Each `AgentConversationTurnStructure.user_message`, `steps[]`, and the outer
 * `ConversationStateStructure.turns[]` entry is a blob ID into `blobStore`.
 */
function buildConversationTurns(messages: Message[], blobStore: Map<string, Uint8Array>): Uint8Array[] {
	const turns: Uint8Array[] = [];

	// Find turn boundaries - each turn starts with a user message
	let i = 0;
	while (i < messages.length) {
		const msg = messages[i];

		// Skip non-user messages at the start
		if (msg.role !== "user" && msg.role !== "developer") {
			i++;
			continue;
		}

		// Check if this is the last user message (which goes in the action, not turns)
		let isLastUserMessage = true;
		for (let j = i + 1; j < messages.length; j++) {
			if (messages[j].role === "user" || messages[j].role === "developer") {
				isLastUserMessage = false;
				break;
			}
		}
		if (isLastUserMessage) {
			break;
		}

		// Create and serialize user message
		const userText = extractUserMessageText(msg);
		if (userText.length === 0 && !hasUserMessageImages(msg)) {
			i++;
			continue;
		}

		const userMessage = createCursorUserMessage(
			msg.content,
			userText,
			deterministicMessageId(`u:${turns.length}:${cursorUserContentKey(msg.content)}`),
		);
		const userMessageBytes = toBinary(UserMessageSchema, userMessage);
		const userMessageBlobId = storeCursorBlob(blobStore, userMessageBytes);

		// Collect and serialize steps until next user message
		const stepBlobIds: Uint8Array[] = [];
		i++;

		while (i < messages.length && messages[i].role !== "user" && messages[i].role !== "developer") {
			const stepMsg = messages[i];

			if (stepMsg.role === "assistant") {
				const text = extractAssistantMessageText(stepMsg);
				if (text) {
					const step = create(ConversationStepSchema, {
						message: {
							case: "assistantMessage",
							value: create(AssistantMessageSchema, { text }),
						},
					});
					stepBlobIds.push(storeCursorBlob(blobStore, toBinary(ConversationStepSchema, step)));
				}
			} else if (stepMsg.role === "toolResult") {
				// Include tool results as assistant text for context
				const text = toolResultToText(stepMsg);
				if (text) {
					const step = create(ConversationStepSchema, {
						message: {
							case: "assistantMessage",
							value: create(AssistantMessageSchema, { text: frameCursorToolResultText(text) }),
						},
					});
					stepBlobIds.push(storeCursorBlob(blobStore, toBinary(ConversationStepSchema, step)));
				}
			}

			i++;
		}

		// Create the serialized turn using Structure types. The bytes fields
		// (user_message, steps) are blob IDs resolved through the KV store.
		const agentTurn = create(AgentConversationTurnStructureSchema, {
			userMessage: userMessageBlobId,
			steps: stepBlobIds,
		});
		const turn = create(ConversationTurnStructureSchema, {
			turn: {
				case: "agentConversationTurn",
				value: agentTurn,
			},
		});
		turns.push(storeCursorBlob(blobStore, toBinary(ConversationTurnStructureSchema, turn)));
	}

	return turns;
}

/** Exported for regression coverage of the tool usage-cache identity boundary. */
export function buildCursorUsageToolsKeyForTest(tools: Tool[]): string {
	return buildCursorUsageToolsKey(tools);
}

/** Exported for regression coverage of the generic tool-schema wire boundary. */
export function buildCursorWireToolIdentitiesForTest(
	tools: Tool[],
): Array<{ name: string; description: string; inputSchema: JsonValue }> {
	return buildCursorWireToolIdentities(tools);
}

/** Exported for regression coverage of lossless conversation identity hashing. */
export function hashCursorConversationValueForTest(value: unknown): string {
	return hashCursorConversationValue(value);
}

/** Exported for tests: decodes Cursor history blobs built from conversation messages. */
export function buildCursorHistoryForTest(messages: Message[]): {
	rootPromptMessagesJson: unknown[];
	turnUserMessagesJson: JsonValue[];
	turnStepTexts: string[];
} {
	const blobStore = new Map<string, Uint8Array>();
	const rootPromptMessagesJson = buildRootPromptMessagesJson(messages, [], blobStore).map(blobId =>
		JSON.parse(new TextDecoder().decode(readCursorBlob(blobStore, blobId))),
	);
	const turnUserMessagesJson: JsonValue[] = [];
	const turnStepTexts: string[] = [];
	for (const turnBlobId of buildConversationTurns(messages, blobStore)) {
		const turn = fromBinary(ConversationTurnStructureSchema, readCursorBlob(blobStore, turnBlobId));
		if (turn.turn.case !== "agentConversationTurn") {
			continue;
		}
		const userMessage = fromBinary(UserMessageSchema, readCursorBlob(blobStore, turn.turn.value.userMessage));
		turnUserMessagesJson.push(toJson(UserMessageSchema, userMessage));
		for (const stepBlobId of turn.turn.value.steps) {
			const step = fromBinary(ConversationStepSchema, readCursorBlob(blobStore, stepBlobId));
			if (step.message.case === "assistantMessage") {
				turnStepTexts.push(step.message.value.text);
			}
		}
	}
	return { rootPromptMessagesJson, turnUserMessagesJson, turnStepTexts };
}
function createCursorUserMessage(
	content: string | (TextContent | ImageContent)[],
	text: string,
	messageId = crypto.randomUUID(),
) {
	const images = typeof content === "string" ? [] : extractImages(content);
	return create(UserMessageSchema, {
		text,
		messageId,
		...(images.length > 0
			? {
					selectedContext: create(SelectedContextSchema, {
						selectedImages: images,
					}),
				}
			: {}),
	});
}

function extractImages(content: (TextContent | ImageContent)[]) {
	return content
		.filter((item): item is ImageContent => item.type === "image")
		.map(image =>
			create(SelectedImageSchema, {
				uuid: crypto.randomUUID(),
				mimeType: image.mimeType,
				dataOrBlobId: {
					case: "data",
					value: Uint8Array.from(Buffer.from(image.data, "base64")),
				},
			}),
		);
}

function cursorRequestMessages(model: Model<"cursor-agent">, context: Context): Message[] {
	if (!modelUsesSampledVideoFrames(model) || context.tools?.some(tool => tool.name === "video_read") !== true)
		return context.messages;
	return projectSampledVideoFrames(context.messages);
}

function buildCursorConversationContext(
	context: Context,
	model: Model<"cursor-agent">,
	options: CursorOptions | undefined,
	baseUrl: string,
	apiKey: string,
): CursorConversationContext {
	return {
		endpointKey: hashCursorConversationValue(baseUrl),
		credentialKey: hashCursorConversationValue({ apiKey, authCredentialType: options?.authCredentialType }),
		modelKey: hashCursorConversationValue({
			provider: model.provider,
			id: model.id,
			wireModelId: model.wireModelId,
		}),
		systemPromptKey: hashCursorConversationValue(context.systemPrompt ?? []),
		customSystemPromptKey: hashCursorConversationValue(options?.customSystemPrompt ?? ""),
		toolsKey: buildCursorUsageToolsKey(context.tools),
		messageKeys: cursorRequestMessages(model, context).map(hashCursorConversationMessage),
	};
}

function hashCursorConversationMessage(message: { role: string; content: unknown }): string {
	return hashCursorConversationValue({ role: message.role, content: message.content });
}

function hashCursorConversationValue(value: unknown): string {
	return createHash("sha256").update(cursorJsonSafeStringify(value)).digest("hex");
}

function canReuseCursorConversationContext(
	previous: CursorConversationContext,
	current: CursorConversationContext,
): boolean {
	if (
		previous.endpointKey !== current.endpointKey ||
		previous.credentialKey !== current.credentialKey ||
		previous.modelKey !== current.modelKey ||
		previous.systemPromptKey !== current.systemPromptKey ||
		previous.customSystemPromptKey !== current.customSystemPromptKey ||
		previous.toolsKey !== current.toolsKey ||
		previous.messageKeys.length > current.messageKeys.length
	) {
		return false;
	}
	return previous.messageKeys.every((key, index) => key === current.messageKeys[index]);
}

async function buildGrpcRequest(
	model: Model<"cursor-agent">,
	context: Context,
	options: CursorOptions | undefined,
	state: {
		conversationId: string;
		blobStore: Map<string, Uint8Array>;
		conversationState?: ConversationStateStructure;
	},
): Promise<{
	requestBytes: Uint8Array;
	blobStore: Map<string, Uint8Array>;
	conversationState: ConversationStateStructure;
}> {
	const blobStore = state.blobStore;
	const messages = cursorRequestMessages(model, context);

	const systemPromptIds = buildCursorSystemPromptJsons(context.systemPrompt, model.id).map(json =>
		storeCursorBlob(blobStore, new TextEncoder().encode(json)),
	);

	const lastMessage = messages[messages.length - 1];
	let userContent: string | (TextContent | ImageContent)[] | undefined;
	let userText = "";
	let hasUserImages = false;
	if (lastMessage?.role === "user" || lastMessage?.role === "developer") {
		userContent = lastMessage.content;
		if (typeof userContent === "string") {
			userText = userContent.trim();
		} else {
			userText = extractText(userContent);
			hasUserImages = hasImages(userContent);
		}
	}

	const action = create(ConversationActionSchema, {
		action:
			userContent && (userText.trim().length > 0 || hasUserImages)
				? {
						case: "userMessageAction",
						value: create(UserMessageActionSchema, {
							userMessage: createCursorUserMessage(userContent, userText),
						}),
					}
				: {
						case: "resumeAction",
						value: create(ResumeActionSchema, {}),
					},
	});

	// Build conversation turns from prior messages (excluding the last user message).
	// This populates the UI-side history view (`turns[]`).
	const turns = buildConversationTurns(messages, blobStore);

	// Build `rootPromptMessagesJson` from prior messages. Cursor's server uses this
	// field (not `turns[]`) to construct the actual model prompt; if we only send the
	// system prompt here, multi-turn conversations lose prior context and the model
	// sees only the current user message.
	const rootPromptMessagesJson = buildRootPromptMessagesJson(messages, systemPromptIds, blobStore);

	// Preserve cached non-history state fields (todos, file states, summaries, etc.)
	// when the system prompt is unchanged; otherwise start fresh.
	const cachedPromptHead = state.conversationState?.rootPromptMessagesJson?.slice(0, systemPromptIds.length) ?? [];
	const hasMatchingPrompt =
		cachedPromptHead.length === systemPromptIds.length &&
		systemPromptIds.every((id, idx) => Buffer.from(cachedPromptHead[idx]).equals(id));
	const baseState =
		state.conversationState && hasMatchingPrompt
			? state.conversationState
			: create(ConversationStateStructureSchema, {
					rootPromptMessagesJson: systemPromptIds,
					turns: [],
					todos: [],
					pendingToolCalls: [],
					previousWorkspaceUris: [],
					fileStates: {},
					fileStatesV2: {},
					summaryArchives: [],
					turnTimings: [],
					subagentStates: {},
					selfSummaryCount: 0,
					readPaths: [],
				});

	// Always override `rootPromptMessagesJson` and `turns` with content freshly built from
	// `context.messages`. The server-echoed checkpoint replaces historical user entries
	// with empty placeholders, so we cannot rely on the cached `rootPromptMessagesJson`.
	const conversationState = create(ConversationStateStructureSchema, {
		...baseState,
		rootPromptMessagesJson,
		turns,
	});

	const resolvedModel = resolveCursorWireModelForTest(model);
	const modelDetails = create(ModelDetailsSchema, {
		modelId: resolvedModel.modelId,
		displayModelId: model.id,
		displayName: model.name,
	});

	let runRequest = create(AgentRunRequestSchema, {
		conversationState,
		action,
		modelDetails,
		conversationId: state.conversationId,
		...(resolvedModel.translated
			? {
					requestedModel: create(RequestedModelSchema, {
						modelId: resolvedModel.modelId,
						parameters: resolvedModel.parameters,
					}),
				}
			: {}),
	});

	if (options?.onPayload || options?.onPayloadObserved) {
		const payload = toJson(AgentRunRequestSchema, runRequest);
		if (options.onPayload) {
			const replacement = await options.onPayload(payload, model, options.attemptScope, options.signal);
			if (replacement !== undefined) {
				runRequest = fromJson(AgentRunRequestSchema, replacement as JsonValue);
			}
		}
		options?.onPayloadObserved?.(
			toJson(AgentRunRequestSchema, runRequest),
			model,
			options?.attemptScope,
			options?.signal,
		);
	}

	// Tools are sent later via requestContext (exec handshake)

	if (options?.customSystemPrompt) {
		runRequest.customSystemPrompt = options.customSystemPrompt;
	}

	const clientMessage = create(AgentClientMessageSchema, {
		message: { case: "runRequest", value: runRequest },
	});

	const requestBytes = toBinary(AgentClientMessageSchema, clientMessage);

	const toolNames = context.tools?.map(tool => tool.name) ?? [];
	const detail =
		$env.DEBUG_CURSOR === "2"
			? ` ${JSON.stringify(clientMessage.message.value, debugReplacer, 2)?.slice(0, 2000)}`
			: "";
	log("info", "builtRunRequest", {
		bytes: requestBytes.length,
		tools: toolNames.length,
		toolNames: toolNames.slice(0, 20),
		detail: detail || undefined,
	});

	return { requestBytes, blobStore, conversationState };
}

function hasImages(content: (TextContent | ImageContent)[]): boolean {
	return content.some(item => item.type === "image");
}
function extractText(content: (TextContent | ImageContent)[]): string {
	return content
		.filter((c): c is TextContent => c.type === "text")
		.map(c => c.text)
		.join("\n");
}
