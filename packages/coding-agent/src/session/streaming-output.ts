import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentToolUpdateCallback } from "@gajae-code/agent-core";
import { search } from "@gajae-code/natives";

import { formatBytes, sanitizeText } from "@gajae-code/utils";
import {
	expandPlainSecretVariants,
	MAX_PARTIAL_PREVIEW_SECRET_CONTEXT_BYTES,
	maskMultilineSecretFragments,
	multilineSecretFragments,
} from "../secrets/plain-secrets";
import { sanitizeWithOptionalSixelPassthrough } from "../utils/sixel";

function sanitizeOutputChunk(rawChunk: string): string {
	return sanitizeWithOptionalSixelPassthrough(rawChunk, sanitizeText);
}

/**
 * Flush threshold for the opt-in sanitize-coalescing path (F21). When coalescing is enabled, raw
 * chunks accumulate until they reach this many chars, then are sanitized + delivered as one batch,
 * so many-small-chunk output pays one sanitize pass per batch instead of one per tiny chunk.
 */
const COALESCE_FLUSH_CHARS = 64 * 1024;

// =============================================================================
// Constants
// =============================================================================

export const DEFAULT_MAX_LINES = 3000;
export const DEFAULT_MAX_BYTES = 50 * 1024; // 50KB
export const DEFAULT_MAX_COLUMN = 1024; // Max chars per grep match line
export const DEFAULT_ARTIFACT_MAX_BYTES = 10 * 1024 * 1024; // 10MB
export const DEFAULT_ARTIFACT_FINALIZATION_TIMEOUT_MS = 1_000;
export const MAX_PENDING_ARTIFACT_OPERATIONS = 8;
export const ORIGINAL_ARTIFACT_UNAVAILABLE =
	"full original output could not be stored because artifact storage is unavailable.";

type StartedArtifactOperation<T> =
	| { status: "settled"; value: T }
	| { status: "failed"; error: unknown }
	| { status: "timed-out" };

type BoundedArtifactOperation<T> = StartedArtifactOperation<T> | { status: "busy" };

type ArtifactOperationPurpose = "publication" | "tool-result" | "pre-admission";

// Only original-output publishers may take either of the last two slots.
const TERMINAL_ARTIFACT_RESERVE = 2;
const MAX_PENDING_PRE_ADMISSION_SPILLS = 2;
let pendingArtifactOperations = 0;
let pendingPreAdmissionSpills = 0;

/**
 * Bound the caller's wait for an artifact finalization operation while keeping
 * late settlement observed and late rejection handled. A timed-out operation
 * must never be turned into an artifact reference by the caller. Concurrent
 * unsettled operations are capped, and capacity returns only when an operation
 * actually settles (including after the caller already timed out).
 */
export function awaitBoundedArtifactOperation<T>(
	factory: () => Promise<T>,
	purpose: ArtifactOperationPurpose = "publication",
): Promise<BoundedArtifactOperation<T>> {
	return tryStartArtifactOperation(factory, purpose) ?? Promise.resolve({ status: "busy" });
}

export function artifactSaveFailureText(outcome: {
	status: "settled" | "timed-out" | "busy" | "failed";
}): string | undefined {
	if (outcome.status === "timed-out") {
		return `save timed out after ${DEFAULT_ARTIFACT_FINALIZATION_TIMEOUT_MS}ms; no artifact reference is available`;
	}
	if (outcome.status === "busy") return "save capacity exhausted; no artifact reference is available";
	if (outcome.status === "failed") return "no artifact reference is available";
	return undefined;
}

export function formatArtifactTruncationNotice(retainedBytes: number, omittedBytes: number): string {
	return `\n[artifact truncated after ${retainedBytes} bytes; omitted at least ${omittedBytes} bytes]\n`;
}

// Admission is synchronous. A refused caller still owns its unconsumed input.
function tryStartArtifactOperation<T>(
	factory: () => Promise<T>,
	purpose: ArtifactOperationPurpose,
): Promise<StartedArtifactOperation<T>> | undefined {
	const reserve = purpose === "publication" ? 0 : TERMINAL_ARTIFACT_RESERVE;
	if (pendingArtifactOperations >= MAX_PENDING_ARTIFACT_OPERATIONS - reserve) return;
	if (purpose === "pre-admission") {
		if (pendingPreAdmissionSpills >= MAX_PENDING_PRE_ADMISSION_SPILLS) return;
		pendingPreAdmissionSpills++;
	}
	pendingArtifactOperations++;
	return runArtifactOperation(factory, purpose);
}

async function runArtifactOperation<T>(
	factory: () => Promise<T>,
	purpose: ArtifactOperationPurpose,
): Promise<StartedArtifactOperation<T>> {
	const deadline = performance.now() + DEFAULT_ARTIFACT_FINALIZATION_TIMEOUT_MS;
	const settled: Promise<StartedArtifactOperation<T>> = Promise.resolve()
		.then(factory)
		.then(
			value => ({ status: "settled" as const, value }),
			error => ({ status: "failed" as const, error }),
		)
		.finally(() => {
			pendingArtifactOperations--;
			if (purpose === "pre-admission") pendingPreAdmissionSpills--;
		});
	const timeout = Promise.withResolvers<StartedArtifactOperation<T>>();
	const timer = setTimeout(() => timeout.resolve({ status: "timed-out" }), DEFAULT_ARTIFACT_FINALIZATION_TIMEOUT_MS);
	try {
		const result = await Promise.race([settled, timeout.promise]);
		// A publisher can settle in a microtask before an overdue timer gets its turn.
		return performance.now() >= deadline ? { status: "timed-out" } : result;
	} finally {
		clearTimeout(timer);
	}
}

const NL = "\n";

const ELLIPSIS = "…";

// Bound the temporary parts/join allocation in #applyColumnCap for a single
// large callback. Keep batches small enough to avoid per-line retention work.
const COLUMN_CAP_BATCH_CHARS = 64 * 1024;

// Pressure-flush live output rather than retaining an unbounded throttle window.
const CHUNK_FLUSH_CHARS = 64 * 1024;

interface OutputRedactionScope {
	plainSecrets: readonly string[];
	redact?: (text: string) => string;
	/** Whether pattern-based redaction can match across lines or an evicted window boundary. */
	hasRegex: boolean;
	/** True when secret loading was incomplete, so filtered views cannot rely on full-source redaction. */
	redactionIncomplete?: boolean;
}

const outputRedactionScope = new AsyncLocalStorage<OutputRedactionScope>();

/**
 * Run `fn` while column caps can see these plain secrets and tool formatters can redact raw text.
 * A custom `redact` function is treated as pattern-capable unless the caller states otherwise, so
 * bounded view windows fail closed rather than returning a possible secret continuation.
 */
export function runWithOutputRedaction<T>(
	plainSecrets: readonly string[],
	fn: () => T,
	redact?: (text: string) => string,
	hasRegex = redact !== undefined,
	redactionIncomplete = false,
): T {
	return outputRedactionScope.run(
		{
			plainSecrets: expandPlainSecretVariants(plainSecrets),
			redact,
			hasRegex: redact !== undefined && hasRegex,
			redactionIncomplete,
		},
		fn,
	);
}

/** Get the active redactor from AsyncLocalStorage, if any is set. */
export function activeOutputRedactor(): ((text: string) => string) | undefined {
	return outputRedactionScope.getStore()?.redact;
}

/** Whether the active redactor has regex entries that can match across an evicted window boundary. */
function activeOutputRedactionHasRegex(): boolean {
	return outputRedactionScope.getStore()?.hasRegex === true;
}

/** Whether secret loading was incomplete, so filtered views must fail closed. */
function activeOutputRedactionIncomplete(): boolean {
	return outputRedactionScope.getStore()?.redactionIncomplete === true;
}

/** Get the active plain secrets from AsyncLocalStorage, if any are set. */
function activePlainSecrets(): readonly string[] | undefined {
	const secrets = outputRedactionScope.getStore()?.plainSecrets;
	return secrets && secrets.length > 0 ? secrets : undefined;
}

/** Whether the active output-redaction scope has any configured plain secrets. */
export function hasActivePlainSecrets(): boolean {
	return activePlainSecrets()?.some(secret => secret.length > 0) ?? false;
}

/**
 * Mask line fragments of configured multi-line plain secrets in retained
 * text. Whole-value redaction cannot recognize a fragment after the rest of
 * the value was cut away.
 */
export function maskActiveMultilineSecretFragments(text: string): string {
	const secrets = activePlainSecrets();
	if (!secrets || secrets.length === 0) return text;
	return maskMultilineSecretFragments(text, secrets);
}

export type MaskedArtifactContent =
	| { status: "masked"; content: string; secretRedactionActive: boolean }
	| { status: "failed"; diagnostic: string };

/**
 * Redact a complete artifact payload with the active configured-secret redactor.
 * Fails closed when secret loading was incomplete or the masked value still
 * exposes a configured secret (including regex matches that survive a re-scan).
 */
function maskSecretsForArtifact(
	content: string,
	redact: ((text: string) => string) | undefined,
	plainSecrets: readonly string[] | undefined,
	redactionIncomplete: boolean,
): MaskedArtifactContent {
	if (redactionIncomplete) {
		return { status: "failed", diagnostic: "artifact withheld because secret redaction is incomplete" };
	}
	const hasPlain = plainSecrets?.some(secret => secret.length > 0) ?? false;
	if (!redact && !hasPlain) return { status: "masked", content, secretRedactionActive: false };
	if (!redact) return { status: "failed", diagnostic: "artifact withheld because secret masking is unavailable" };
	let masked: string;
	try {
		masked = redact(content);
	} catch {
		return { status: "failed", diagnostic: "artifact withheld because secret masking failed" };
	}
	if (plainSecrets?.some(secret => secret.length > 0 && masked.includes(secret))) {
		return { status: "failed", diagnostic: "artifact withheld because secret masking was incomplete" };
	}
	try {
		if (redact(masked) !== masked) {
			return { status: "failed", diagnostic: "artifact withheld because secret masking was incomplete" };
		}
	} catch {
		return { status: "failed", diagnostic: "artifact withheld because secret masking failed" };
	}
	return { status: "masked", content: masked, secretRedactionActive: true };
}

/** Mask an artifact payload with the configured-secret redactor active in this async scope. */
export function maskActiveSecretsForArtifact(content: string): MaskedArtifactContent {
	return maskSecretsForArtifact(
		content,
		activeOutputRedactor(),
		activePlainSecrets(),
		activeOutputRedactionIncomplete(),
	);
}

function activePlainSecretContextBytesUncapped(): number {
	let max = 0;
	for (const secret of activePlainSecrets() ?? []) {
		max = Math.max(max, Buffer.byteLength(secret, "utf-8"));
	}
	return max;
}

function plainSecretsExceedContextCap(secrets: readonly string[]): boolean {
	for (const secret of secrets) {
		if (Buffer.byteLength(secret, "utf-8") > MAX_PARTIAL_PREVIEW_SECRET_CONTEXT_BYTES) return true;
	}
	return false;
}

/** Bounded secret lookbehind retained by single-line tail/both capture. */
export function activePlainSecretContextBytes(): number {
	return Math.min(activePlainSecretContextBytesUncapped(), MAX_PARTIAL_PREVIEW_SECRET_CONTEXT_BYTES);
}

/** Bounded secret lookbehind in UTF-16 code units for line context buffers. */
export function activePlainSecretContextChars(): number {
	let max = 0;
	for (const secret of activePlainSecrets() ?? []) max = Math.max(max, secret.length);
	return Math.min(max, MAX_PARTIAL_PREVIEW_SECRET_CONTEXT_BYTES);
}

/**
 * Partial previews crop a single line before outbound masking runs. A configured
 * regex can match across that crop, leaving a fragment that provider-side
 * redaction can no longer recognize, so partial previews fail closed whenever
 * regex masking is active or secret loading was incomplete. Preview boundaries
 * also fail closed when the configured plain-secret lookbehind exceeds the
 * finite per-read context cap instead of retaining unbounded state.
 */
export function partialPreviewMustBeSuppressed(): boolean {
	return (
		activeOutputRedactionHasRegex() ||
		activeOutputRedactionIncomplete() ||
		activePlainSecretContextBytesUncapped() > MAX_PARTIAL_PREVIEW_SECRET_CONTEXT_BYTES
	);
}

/**
 * Match targets for column clipping: configured plain-secret variants plus
 * individual line fragments of multiline secrets. A clipped line can retain a
 * prefix or suffix of a fragment after the other lines were cut away.
 */
function columnSecretTargets(secrets: readonly string[] | undefined): string[] {
	if (!secrets || secrets.length === 0) return [];
	const result: string[] = [];
	const seen = new Set<string>();
	for (const secret of secrets) {
		if (secret.length === 0 || seen.has(secret)) continue;
		seen.add(secret);
		result.push(secret);
	}
	for (const fragment of multilineSecretFragments(secrets)) {
		if (seen.has(fragment)) continue;
		seen.add(fragment);
		result.push(fragment);
	}
	return result;
}

/**
 * Pull a column-cap end back to the start of any plain secret that crosses it.
 * A secret that ends on the cut stays, so a later whole-string obfuscator can match it.
 */
function columnHeadEndOutsideSecrets(segment: string, end: number, secrets: readonly string[]): number {
	let cut = end;
	while (cut > 0) {
		let earliest = cut;
		for (const secret of secrets) {
			const secretChars = secret.length;
			if (secretChars === 0) continue;
			const windowStart = Math.max(0, cut - secretChars);
			const window = segment.slice(windowStart, Math.min(segment.length, cut + secretChars));
			const limit = cut - windowStart;
			let from = 0;
			while (from < limit) {
				const rel = window.indexOf(secret, from);
				if (rel === -1 || rel >= limit) break;
				if (rel + secretChars > limit) earliest = Math.min(earliest, windowStart + rel);
				from = rel + 1;
			}
		}
		if (earliest === cut) break;
		cut = earliest;
	}
	return cut;
}

/**
 * Pull a column-cap end off a proper prefix of a plain secret.
 * Each candidate's continuation is checked from longest to shortest.
 * A longer candidate that is already finished or contradicted does not hide
 * a shorter open prefix. A secret that already ends on the cut stays.
 */
function columnHeadEndBeforeOpenPrefix(text: string, end: number, secrets: readonly string[]): number {
	let cut = end;
	const after = text.slice(end);
	for (const secret of secrets) {
		const secretChars = secret.length;
		if (secretChars < 2 || end < 1) continue;
		if (end >= secretChars && text.slice(end - secretChars, end) === secret) continue;
		const maxPrefix = Math.min(secretChars - 1, end);
		for (let k = maxPrefix; k >= 1; k--) {
			if (text.slice(end - k, end) !== secret.slice(0, k)) continue;
			const rest = secret.slice(k);
			const have = Math.min(after.length, rest.length);
			if (have === rest.length) continue;
			if (after.slice(0, have) !== rest.slice(0, have)) continue;
			cut = Math.min(cut, end - k);
			break;
		}
	}
	return cut;
}

const ARTIFACT_WRITER_DIAGNOSTIC_MAX_BYTES = 256;

/** Never expose a secret prefix by clipping an error before redaction. */
export function boundArtifactSaveDiagnostic(error: unknown): string {
	const rejected = "artifact save rejected";
	try {
		const raw = error instanceof Error ? error.message : String(error);
		if (typeof raw !== "string" || Buffer.byteLength(raw) > ARTIFACT_WRITER_DIAGNOSTIC_MAX_BYTES) return rejected;
		const message = raw.replace(/\s+/gu, " ").trim() || "unknown storage error";
		if (activePlainSecrets()?.some(secret => secret && (raw.includes(secret) || message.includes(secret))))
			return rejected;
		return Buffer.byteLength(`failed: ${message}`) <= ARTIFACT_WRITER_DIAGNOSTIC_MAX_BYTES ? message : rejected;
	} catch {
		return rejected;
	}
}

/**
 * Terminal publisher used when managed artifact storage exposes an ID but no
 * writable pathname. The sink supplies raw content retained up to its artifact
 * hard cap; `omittedBytes` is the source-byte count already omitted by that cap.
 * A successful publisher may report additional omitted bytes (for example, a
 * downstream storage cap); those counts are added to the sink summary. Failed
 * and unavailable results are surfaced through the bounded artifact diagnostic
 * without exposing an unresolvable artifact URL.
 */
export type TerminalArtifactPublishResult =
	| { status: "published"; artifactId: string; omittedBytes?: number }
	| { status: "unavailable" }
	| { status: "failed"; diagnostic: string };

export type TerminalArtifactPublisher = (
	content: string,
	info: { totalBytes: number; omittedBytes: number },
) => Promise<TerminalArtifactPublishResult>;

// =============================================================================
// Interfaces
// =============================================================================

export interface OutputSummary {
	output: string;
	truncated: boolean;
	totalLines: number;
	totalBytes: number;
	outputLines: number;
	outputBytes: number;
	/** Bytes elided from the middle when head-retain mode is active. */
	elidedBytes?: number;
	/** Lines elided from the middle when head-retain mode is active. */
	elidedLines?: number;
	/** Bytes dropped by the per-line column cap (sum across all lines). */
	columnDroppedBytes?: number;
	/** Number of distinct lines that hit the per-line column cap. */
	columnTruncatedLines?: number;
	/** Artifact ID for internal URL access (artifact://<id>) when output was persisted. */
	artifactId?: string;
	/** Bytes omitted from artifact storage after the artifact hard cap was reached. */
	artifactTruncatedBytes?: number;
	/** Bounded diagnostic when artifact writer or terminal publisher creation, write, finalization, or publication failed. */
	artifactFailureDiagnostic?: string;
	/** Inline byte budget the caller requested for this output; later caps must honor it. */
	viewBytes?: number;
	/** True when a line filter chose the output, so it has no contiguous source line range. */
	viewFiltered?: boolean;
	/** True when the view's line count, not its byte budget, decided what was cut. */
	viewCutByLines?: boolean;
}

/** Caller-selected view of the final output. The raw stream still goes to the artifact. */
export interface OutputView {
	/** Keep only lines matching this regex. */
	match?: string;
	/** Keep at most this many trailing lines, counted after `match`. */
	lines?: number;
	/** Keep at most this many trailing bytes. */
	maxBytes: number;
}

export interface OutputSinkOptions {
	/**
	 * Deprecated managed artifact pathname. Bare paths are deliberately ignored:
	 * streaming output must be terminally published through ArtifactManager.
	 */
	artifactPath?: string;
	artifactId?: string;
	/**
	 * Optional terminal publisher for managed artifact stores that do not expose a
	 * writable path. It is invoked only when visible spill/truncation requires an
	 * artifact, and receives raw content bounded by `artifactMaxBytes`.
	 */
	artifactPublisher?: TerminalArtifactPublisher;
	/** Tail buffer budget (bytes). Default DEFAULT_MAX_BYTES. */
	spillThreshold?: number;
	/**
	 * When > 0, the sink keeps the first `headBytes` of output in addition to
	 * the rolling tail window. Output between the two windows is elided
	 * (middle elision). Default 0 = tail-only behavior.
	 */
	headBytes?: number;
	/**
	 * Per-line byte cap. When > 0, lines wider than `maxColumns` bytes are
	 * truncated with an ellipsis at write time; remaining bytes up to the next
	 * `\n` are dropped. Cap state persists across chunks so split-mid-line
	 * writes still respect the budget. Default 0 = no per-line cap.
	 */
	maxColumns?: number;
	/** Hard cap for artifact writes/pending replay. Default DEFAULT_ARTIFACT_MAX_BYTES. */
	artifactMaxBytes?: number;
	/**
	 * Receives the complete sanitized, uncapped stream, optionally in batches.
	 * Callback failures are sticky: push/replace/dump propagate them, with dump
	 * completing artifact cleanup before rejecting, including timer-originated failures.
	 */
	onChunk?: (chunk: string) => void;
	/**
	 * Coalesce onChunk calls over this many ms. 0 = every chunk (default).
	 * Pending output is flushed sooner at dump() or under buffer pressure.
	 */
	chunkThrottleMs?: number;
	/**
	 * Unthrottled per-chunk callback fired *after* sanitization but *before*
	 * any throttle gating, column capping, or head/tail bookkeeping. Used by
	 * background-job substrate to record the complete process stream for the
	 * Monitor tool while keeping `onChunk` cheap for UI/progress.
	 *
	 * Receives the sanitized chunk verbatim; never receives the column-capped
	 * or minimized text. Implementations must be fast and side-effect-free
	 * relative to the sink (the sink does not catch errors from this callback).
	 */
	onRawChunk?: (chunk: string) => void;
	/**
	 * Opt-in (F21): when true, sanitization + live callback delivery + retention are coalesced over
	 * batched raw chunks instead of run per chunk, bounding sync CPU for many-small-chunk output. The
	 * raw artifact mirror stays byte-correct. Defaults to the PI_OUTPUT_SANITIZE_COALESCE env flag
	 * (default OFF — the per-chunk path is byte-identical to historical behavior).
	 */
	coalesceSanitize?: boolean;
	/** Retain the processed (sanitized, column-capped) stream for Spotlight shaping. Off by default. */
	captureProcessedOutput?: boolean;
	/** Overrides `spillThreshold` and `headBytes` and selects the lines `dump()` returns. */
	view?: OutputView;
	/** True when the input is already missing leading bytes (for example an upstream client cap). */
	sourceTruncated?: boolean;
	/** Shared aggregate budget for active match-source windows in one session. */
	matchSourceBudget?: MatchSourceBudget;
}

export interface TruncationResult {
	content: string;
	truncated?: boolean;
	truncatedBy?: "lines" | "bytes" | "middle";
	totalLines: number;
	totalBytes: number;
	outputLines?: number;
	outputBytes?: number;
	/** Bytes elided from the middle (truncateMiddle only). */
	elidedBytes?: number;
	/** Lines elided from the middle (truncateMiddle only). */
	elidedLines?: number;
	lastLinePartial?: boolean;
	firstLineExceedsLimit?: boolean;
	lastLineExceedsLimit?: boolean;
}

/** Direction vocabulary used by callers that select which end of content to retain. */
export type TruncationDirection = "head" | "last" | "both";

export interface TruncationOptions {
	/** Maximum number of lines (default: 3000) */
	maxLines?: number;
	/** Maximum number of bytes (default: 50KB) */
	maxBytes?: number;
	/**
	 * For `truncateMiddle`: bytes reserved for the head window. The tail
	 * window receives `maxBytes - maxHeadBytes`. Default `floor(maxBytes/2)`.
	 */
	maxHeadBytes?: number;
	/**
	 * For `truncateMiddle`: lines reserved for the head window. The tail
	 * window receives `maxLines - maxHeadLines`. Default `floor(maxLines/2)`.
	 */
	maxHeadLines?: number;
	/** Direction to dispatch through truncateContent (head, last, or both). */
	direction?: TruncationDirection;
	/**
	 * Mask line fragments of configured multi-line plain secrets in the result.
	 * Raw reads pass false to keep verbatim output. Default true.
	 */
	maskMultilineSecretFragments?: boolean;
}

/** Result from byte-level truncation helpers. */
export interface ByteTruncationResult {
	text: string;
	bytes: number;
}

export interface TailTruncationNoticeOptions {
	fullOutputPath?: string;
	originalContent?: string;
	suffix?: string;
}

export interface HeadTruncationNoticeOptions {
	startLine?: number;
	totalFileLines?: number;
}

// =============================================================================
// Internal low-level helpers
// =============================================================================

/** Count newline characters via native substring search. */
function countNewlines(text: string): number {
	let count = 0;
	let pos = text.indexOf(NL);
	while (pos !== -1) {
		count++;
		pos = text.indexOf(NL, pos + 1);
	}
	return count;
}

/** Zero-copy view of a Uint8Array as a Buffer (copies only if already a Buffer). */
function asBuffer(data: Uint8Array): Buffer {
	return Buffer.isBuffer(data) ? (data as Buffer) : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

/** Advance past UTF-8 continuation bytes (10xxxxxx) to a leading byte. */
function findUtf8BoundaryForward(buf: Buffer, pos: number): number {
	let i = Math.max(0, pos);
	while (i < buf.length && (buf[i] & 0xc0) === 0x80) i++;
	return i;
}

/** Retreat past UTF-8 continuation bytes to land on a leading byte. */
function findUtf8BoundaryBackward(buf: Buffer, cut: number): number {
	let i = Math.min(buf.length, Math.max(0, cut));
	// If the cut is at end-of-buffer, it's already a valid boundary.
	if (i >= buf.length) return buf.length;
	while (i > 0 && (buf[i] & 0xc0) === 0x80) i--;
	return i;
}

// =============================================================================
// Byte-level truncation (windowed encoding)
// =============================================================================

function decodeBoundedBytes(slice: Buffer, maxBytes: number, mode: "head" | "tail"): ByteTruncationResult {
	const text = slice.toString("utf-8");
	const bytes = Buffer.byteLength(text, "utf-8");
	if (bytes <= maxBytes) return { text, bytes };
	// Lenient decoding of malformed bytes replaces each invalid byte with a
	// three-byte U+FFFD, which can expand past the allocated byte budget. Clamp
	// the decoded text so the emitted preview and its metadata stay within budget.
	const buf = Buffer.from(text, "utf-8");
	if (mode === "head") {
		const end = findUtf8BoundaryBackward(buf, maxBytes);
		if (end <= 0) return { text: "", bytes: 0 };
		const bounded = buf.subarray(0, end);
		return { text: bounded.toString("utf-8"), bytes: bounded.length };
	}
	const start = findUtf8BoundaryForward(buf, buf.length - maxBytes);
	const bounded = buf.subarray(start);
	return { text: bounded.toString("utf-8"), bytes: bounded.length };
}

function truncateBytesWindowed(
	data: string | Uint8Array,
	maxBytesRaw: number,
	mode: "head" | "tail",
): ByteTruncationResult {
	const maxBytes = maxBytesRaw;
	if (maxBytes === 0) return { text: "", bytes: 0 };

	// --------------------------
	// String path (windowed)
	// --------------------------
	if (typeof data === "string") {
		// Fast non-truncation check only when it *might* fit.
		if (data.length <= maxBytes) {
			const len = Buffer.byteLength(data, "utf-8");
			if (len <= maxBytes) return { text: data, bytes: len };
			// else: multibyte-heavy string; fall through to truncation using full string as window.
		}

		const window =
			mode === "head"
				? data.substring(0, Math.min(data.length, maxBytes))
				: data.substring(Math.max(0, data.length - maxBytes));

		const buf = Buffer.from(window, "utf-8");

		if (mode === "head") {
			const end = findUtf8BoundaryBackward(buf, maxBytes);
			if (end <= 0) return { text: "", bytes: 0 };
			const slice = buf.subarray(0, end);
			return { text: slice.toString("utf-8"), bytes: slice.length };
		} else {
			const startAt = Math.max(0, buf.length - maxBytes);
			const start = findUtf8BoundaryForward(buf, startAt);
			const slice = buf.subarray(start);
			return { text: slice.toString("utf-8"), bytes: slice.length };
		}
	}

	// --------------------------
	// Uint8Array / Buffer path
	// --------------------------
	const buf = asBuffer(data);
	if (buf.length <= maxBytes) return decodeBoundedBytes(buf, maxBytes, mode);

	if (mode === "head") {
		const end = findUtf8BoundaryBackward(buf, maxBytes);
		if (end <= 0) return { text: "", bytes: 0 };
		return decodeBoundedBytes(buf.subarray(0, end), maxBytes, "head");
	} else {
		const startAt = buf.length - maxBytes;
		const start = findUtf8BoundaryForward(buf, startAt);
		return decodeBoundedBytes(buf.subarray(start), maxBytes, "tail");
	}
}

/**
 * Truncate a string/buffer to fit within a byte limit, keeping the tail.
 * Handles multi-byte UTF-8 boundaries correctly.
 */
export function truncateTailBytes(data: string | Uint8Array, maxBytes: number): ByteTruncationResult {
	return truncateBytesWindowed(data, maxBytes, "tail");
}

/**
 * Advance a tail-window start past any configured plain secret that crosses it.
 * A retained suffix that begins inside a secret cannot be recognized by the
 * downstream whole-secret obfuscator, so keep only bytes after the secret.
 */
function columnTailStartOutsideSecrets(text: string, start: number, secrets: readonly string[]): number {
	let cut = start;
	while (cut < text.length) {
		let next = cut;
		for (const secret of secrets) {
			const secretChars = secret.length;
			if (secretChars < 2) continue;
			let occurrence = text.indexOf(secret, Math.max(0, cut - secretChars + 1));
			while (occurrence !== -1 && occurrence < cut) {
				if (occurrence + secretChars > cut) next = Math.max(next, occurrence + secretChars);
				occurrence = text.indexOf(secret, occurrence + 1);
			}
		}
		if (next === cut) break;
		cut = next;
	}
	return cut;
}

/**
 * Truncate a string/buffer to fit within a byte limit while keeping the tail,
 * advancing the cut past any configured plain secret that the tail cutoff
 * would partially expose. The returned byte count matches the adjusted text so
 * truncation metadata stays accurate after secret-aware trimming.
 */
export function truncateTailBytesWithSecretAwareness(
	data: string | Uint8Array,
	maxBytes: number,
	secrets?: readonly string[],
): ByteTruncationResult {
	if (partialPreviewMustBeSuppressed()) return { text: "", bytes: 0 };
	const tail = truncateTailBytes(data, maxBytes);
	const activeSecrets = secrets ?? activePlainSecrets();
	const targets = columnSecretTargets(activeSecrets);
	if (tail.bytes === 0 || targets.length === 0) return tail;
	if (!activeSecrets || plainSecretsExceedContextCap(activeSecrets)) return { text: "", bytes: 0 };
	const sourceBytes = typeof data === "string" ? Buffer.byteLength(data, "utf-8") : asBuffer(data).length;
	if (sourceBytes <= maxBytes) return tail;
	const source = typeof data === "string" ? data : asBuffer(data).toString("utf-8");
	let start: number;
	if (typeof data === "string") {
		const windowStart = Math.max(0, source.length - maxBytes);
		const window = source.substring(windowStart);
		const buf = Buffer.from(window, "utf-8");
		const startAt = Math.max(0, buf.length - maxBytes);
		const startByte = findUtf8BoundaryForward(buf, startAt);
		start = windowStart + buf.subarray(0, startByte).toString("utf-8").length;
	} else {
		start = source.length - tail.text.length;
	}
	const adjusted = columnTailStartOutsideSecrets(source, start, targets);
	if (adjusted <= start) return tail;
	const text = source.slice(adjusted);
	return { text, bytes: Buffer.byteLength(text, "utf-8") };
}

/**
 * Truncate a string/buffer to fit within a byte limit, keeping the head.
 * Handles multi-byte UTF-8 boundaries correctly.
 */
export function truncateHeadBytes(data: string | Uint8Array, maxBytes: number): ByteTruncationResult {
	return truncateBytesWindowed(data, maxBytes, "head");
}

/**
 * Truncate a string/buffer to fit within a byte limit while keeping the head,
 * pulling the cut back before any configured plain secret that the preview
 * cutoff would partially expose. The returned byte count matches the adjusted
 * text so truncation metadata stays accurate after masking.
 */
export function truncateHeadBytesWithSecretAwareness(
	data: string | Uint8Array,
	maxBytes: number,
	secrets?: readonly string[],
): ByteTruncationResult {
	if (partialPreviewMustBeSuppressed()) return { text: "", bytes: 0 };
	const head = truncateHeadBytes(data, maxBytes);
	const activeSecrets = secrets ?? activePlainSecrets();
	const targets = columnSecretTargets(activeSecrets);
	if (head.bytes === 0 || targets.length === 0) return head;
	if (!activeSecrets || plainSecretsExceedContextCap(activeSecrets)) return { text: "", bytes: 0 };
	const source = typeof data === "string" ? data : asBuffer(data).toString("utf-8");
	let cut = head.text.length;
	while (cut > 0) {
		const next = Math.min(
			columnHeadEndOutsideSecrets(source, cut, targets),
			columnHeadEndBeforeOpenPrefix(source, cut, targets),
		);
		if (next >= cut) break;
		cut = next;
	}
	while (cut > 0 && cut < source.length) {
		const prev = source.charCodeAt(cut - 1);
		const curr = source.charCodeAt(cut);
		if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) cut--;
		else break;
	}
	if (cut >= head.text.length) return head;
	const text = source.slice(0, cut);
	return { text, bytes: Buffer.byteLength(text, "utf-8") };
}

// =============================================================================
// Line-level utilities
// =============================================================================

/**
 * Truncate a single line to max characters, appending '…' if truncated.
 */
export function truncateLine(
	line: string,
	maxChars: number = DEFAULT_MAX_COLUMN,
): { text: string; wasTruncated: boolean } {
	if (line.length <= maxChars) return { text: line, wasTruncated: false };
	const end = alignHeadEndToUnicodeBoundary(line, maxChars);
	return { text: `${line.slice(0, end)}…`, wasTruncated: true };
}

/** Surrounding source coordinates for a single-line preview. */
export interface SecretSourceContext {
	/** Full source text containing the preview. */
	sourceText: string;
	/** Character offset of the preview's first character within `sourceText`. */
	contentStart: number;
}

function isHighSurrogateCode(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogateCode(code: number): boolean {
	return code >= 0xdc00 && code <= 0xdfff;
}

/** Advance a suffix start past the low half of a split surrogate pair. */
function alignTailStartToUnicodeBoundary(line: string, start: number): number {
	if (
		start > 0 &&
		start < line.length &&
		isLowSurrogateCode(line.charCodeAt(start)) &&
		isHighSurrogateCode(line.charCodeAt(start - 1))
	) {
		return start + 1;
	}
	return start;
}

/** Move a prefix end backward off the high half of a split surrogate pair. */
function alignHeadEndToUnicodeBoundary(line: string, end: number): number {
	if (
		end > 0 &&
		end < line.length &&
		isHighSurrogateCode(line.charCodeAt(end - 1)) &&
		isLowSurrogateCode(line.charCodeAt(end))
	) {
		return end - 1;
	}
	return end;
}

function truncateSingleLineTailWithSecretContext(
	line: string,
	maxChars: number,
	activeSecrets: readonly string[] | undefined,
	sourceContext: SecretSourceContext,
): { text: string; wasTruncated: boolean } {
	let start = line.length > maxChars ? line.length - maxChars : 0;
	const columnTruncated = start > 0;
	if (start > 0) start = alignTailStartToUnicodeBoundary(line, start);
	const usableSecrets = columnSecretTargets(activeSecrets);
	let secretTrimmed = false;
	if (usableSecrets.length > 0 && start < line.length) {
		const maxSecretChars = usableSecrets.reduce((max, secret) => Math.max(max, secret.length), 0);
		const absEnd = sourceContext.contentStart + line.length;
		let moved = true;
		while (moved && start < line.length) {
			moved = false;
			const absStart = sourceContext.contentStart + start;
			const windowStart = Math.max(0, absStart - maxSecretChars + 1);
			const windowEnd = Math.min(sourceContext.sourceText.length, absEnd + maxSecretChars);
			const region = sourceContext.sourceText.slice(windowStart, windowEnd);
			for (const secret of usableSecrets) {
				let found = region.indexOf(secret);
				while (found !== -1) {
					const occurrenceStart = windowStart + found;
					const occurrenceEnd = occurrenceStart + secret.length;
					if (occurrenceEnd > absStart && occurrenceStart < absEnd) {
						const completeInPreview = occurrenceStart >= absStart && occurrenceEnd <= absEnd;
						if (!completeInPreview) {
							if (occurrenceEnd > absEnd) {
								// A multiline secret continues past this preview; no suffix of the
								// line can retain it without exposing a fragment.
								return { text: "", wasTruncated: true };
							}
							const nextStart = alignTailStartToUnicodeBoundary(
								line,
								occurrenceEnd - sourceContext.contentStart,
							);
							if (nextStart > start) {
								start = nextStart;
								secretTrimmed = true;
								moved = true;
								break;
							}
						}
					}
					found = region.indexOf(secret, found + 1);
				}
				if (moved) break;
			}
		}
	}
	return { text: line.slice(start), wasTruncated: columnTruncated || secretTrimmed };
}

export interface SecretAwareTextTruncationOptions {
	/** Set false for raw previews that must skip fragment replacement. */
	maskMultilineSecretFragments?: boolean;
}

function finalizeSecretAwareTextTruncation(
	text: string,
	maxChars: number,
	secrets: readonly string[] | undefined,
	wasTruncated: boolean,
	options: SecretAwareTextTruncationOptions,
	retain: "first" | "last" = "first",
): { text: string; wasTruncated: boolean } {
	if (options.maskMultilineSecretFragments === false) return { text, wasTruncated };
	const masked = maskSecretsForText(text, secrets);
	if (masked === text) return { text, wasTruncated };
	const originalLines = text.split(NL);
	const maskedLines = masked.split(NL);
	let bounded = false;
	const boundedLines = maskedLines.map((line, index) => {
		const originalLength = originalLines[index]?.length ?? 0;
		if (retain === "last") {
			if (line.length <= maxChars || line.length <= originalLength) return line;
			bounded = true;
			return line.slice(Math.max(0, line.length - maxChars));
		}
		if (line.length > maxChars + ELLIPSIS.length || (line.length > maxChars && line.length > originalLength)) {
			bounded = true;
			return truncateLine(line, maxChars).text;
		}
		return line;
	});
	return {
		text: bounded ? boundedLines.join(NL) : masked,
		wasTruncated: wasTruncated || bounded,
	};
}

/**
 * Truncate each line to max characters without leaving a configured plain-secret
 * prefix in the retained text. Prior uncapped lines remain in scope because a
 * later line's cut can split a multiline secret. When `sourceContext` is given
 * for a single-line tail preview, surrounding source text is searched so a
 * multiline secret is matched before the crop drops its other component.
 */
export function truncateTextTailWithSecretAwareness(
	text: string,
	maxChars: number = DEFAULT_MAX_COLUMN,
	secrets?: readonly string[],
	sourceContext?: SecretSourceContext,
	options: SecretAwareTextTruncationOptions = {},
): { text: string; wasTruncated: boolean } {
	const activeSecrets = secrets ?? activePlainSecrets();
	if (sourceContext && !text.includes(NL)) {
		const result = truncateSingleLineTailWithSecretContext(text, maxChars, activeSecrets, sourceContext);
		return finalizeSecretAwareTextTruncation(
			result.text,
			maxChars,
			activeSecrets,
			result.wasTruncated,
			options,
			"last",
		);
	}
	const lines = text.split(NL);
	let wasTruncated = false;
	const targets = columnSecretTargets(activeSecrets);
	const truncated = lines.map(line => {
		if (line.length <= maxChars) return line;
		wasTruncated = true;
		let start = line.length - maxChars;
		start = alignTailStartToUnicodeBoundary(line, start);
		if (targets.length > 0) {
			let moved = true;
			while (moved && start < line.length) {
				moved = false;
				for (const secret of targets) {
					if (secret.length === 0) continue;
					const from = Math.max(0, start - secret.length + 1);
					let found = line.indexOf(secret, from);
					while (found !== -1 && found < start) {
						const end = found + secret.length;
						if (end > start) {
							start = alignTailStartToUnicodeBoundary(line, end);
							moved = true;
							break;
						}
						found = line.indexOf(secret, found + 1);
					}
					if (moved) break;
				}
			}
		}
		return line.slice(start);
	});
	return finalizeSecretAwareTextTruncation(truncated.join(NL), maxChars, activeSecrets, wasTruncated, options, "last");
}

function maskSecretsForText(text: string, secrets: readonly string[] | undefined): string {
	if (text.length === 0 || !secrets || secrets.length === 0) return text;
	return maskMultilineSecretFragments(text, secrets);
}

function truncateSingleLineHeadWithSecretContext(
	line: string,
	maxChars: number,
	activeSecrets: readonly string[] | undefined,
	sourceContext: SecretSourceContext,
): { text: string; wasTruncated: boolean } {
	let end = alignHeadEndToUnicodeBoundary(line, Math.min(line.length, maxChars));
	const columnTruncated = line.length > maxChars;
	const usableSecrets = columnSecretTargets(activeSecrets);
	let secretTrimmed = false;
	if (usableSecrets.length > 0 && end > 0) {
		const maxSecretChars = usableSecrets.reduce((max, secret) => Math.max(max, secret.length), 0);
		const absStart = sourceContext.contentStart;
		let changed = true;
		while (changed && end > 0) {
			changed = false;
			const absEnd = absStart + end;
			const windowStart = Math.max(0, absStart - maxSecretChars + 1);
			const windowEnd = Math.min(sourceContext.sourceText.length, absEnd + maxSecretChars);
			const region = sourceContext.sourceText.slice(windowStart, windowEnd);
			for (const secret of usableSecrets) {
				let found = region.indexOf(secret);
				while (found !== -1) {
					const occurrenceStart = windowStart + found;
					const occurrenceEnd = occurrenceStart + secret.length;
					if (occurrenceEnd > absStart && occurrenceStart < absEnd) {
						const completeInPreview = occurrenceStart >= absStart && occurrenceEnd <= absEnd;
						if (!completeInPreview) {
							const nextEnd = alignHeadEndToUnicodeBoundary(
								line,
								Math.min(end, Math.max(0, occurrenceStart - absStart)),
							);
							if (nextEnd < end) {
								end = nextEnd;
								secretTrimmed = true;
								changed = true;
								break;
							}
						}
					}
					found = region.indexOf(secret, found + 1);
				}
				if (changed) break;
			}
		}
	}
	if (end === 0) {
		return { text: "", wasTruncated: columnTruncated || secretTrimmed };
	}
	if (!columnTruncated && !secretTrimmed) return { text: line, wasTruncated: false };
	end = alignHeadEndToUnicodeBoundary(line, end);
	return { text: `${line.slice(0, end)}${ELLIPSIS}`, wasTruncated: true };
}

export function truncateTextWithSecretAwareness(
	text: string,
	maxChars: number = DEFAULT_MAX_COLUMN,
	secrets?: readonly string[],
	sourceContext?: SecretSourceContext,
	options: SecretAwareTextTruncationOptions = {},
): { text: string; wasTruncated: boolean } {
	const activeSecrets = secrets ?? activePlainSecrets();
	if (sourceContext && !text.includes(NL)) {
		const result = truncateSingleLineHeadWithSecretContext(text, maxChars, activeSecrets, sourceContext);
		return finalizeSecretAwareTextTruncation(result.text, maxChars, activeSecrets, result.wasTruncated, options);
	}
	const lines = text.split(NL);
	const targets = columnSecretTargets(activeSecrets);
	if (targets.length === 0) {
		let wasTruncated = false;
		const truncated = lines.map(line => {
			const result = truncateLine(line, maxChars);
			wasTruncated ||= result.wasTruncated;
			return result.text;
		});
		return finalizeSecretAwareTextTruncation(truncated.join(NL), maxChars, activeSecrets, wasTruncated, options);
	}

	const contextChars = targets.reduce((max, secret) => Math.max(max, secret.length), 0);
	let context = "";
	const outputParts: string[] = [];
	let wasTruncated = false;
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] ?? "";
		const newline = index < lines.length - 1 ? NL : "";
		if (line.length <= maxChars) {
			outputParts.push(line, newline);
			context = (context + line + newline).slice(-contextChars);
			continue;
		}

		wasTruncated = true;
		const combined = context + line;
		let end = alignHeadEndToUnicodeBoundary(combined, context.length + maxChars);
		while (end > 0) {
			const next = Math.min(
				columnHeadEndOutsideSecrets(combined, end, targets),
				columnHeadEndBeforeOpenPrefix(combined, end, targets),
			);
			if (next >= end) break;
			end = alignHeadEndToUnicodeBoundary(combined, next);
		}
		end = alignHeadEndToUnicodeBoundary(combined, end);

		if (end < context.length) {
			const retract = context.slice(end);
			let output = outputParts.join("");
			if (output.endsWith(retract)) {
				output = output.slice(0, output.length - retract.length);
				output += NL.repeat(countNewlines(retract));
			} else {
				output = NL.repeat(countNewlines(output));
			}
			outputParts.length = 0;
			outputParts.push(output);
		}
		const keptChars = Math.max(0, end - context.length);
		outputParts.push(line.slice(0, keptChars), ELLIPSIS, newline);
		context = "";
	}
	return finalizeSecretAwareTextTruncation(outputParts.join(""), maxChars, activeSecrets, wasTruncated, options);
}

// =============================================================================
// Content truncation (line + byte aware, no full Buffer allocation)
// =============================================================================

/** Shared helper to build a no-truncation result. */
export function noTruncResult(content: string, totalLines?: number, totalBytes?: number): TruncationResult {
	if (totalLines == null) totalLines = countNewlines(content) + 1;
	if (totalBytes == null) totalBytes = Buffer.byteLength(content, "utf-8");
	return { content, totalLines, totalBytes };
}

/**
 * Truncate content from the head (keep first N lines/bytes).
 * Never returns partial lines. If the first line exceeds the byte limit,
 * returns empty content with firstLineExceedsLimit=true.
 *
 * This implementation avoids Buffer.from(content) for the whole input.
 * It only computes UTF-8 byteLength for candidate lines that can still fit.
 */
export function truncateHead(content: string, options: TruncationOptions = {}): TruncationResult {
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

	const totalBytes = Buffer.byteLength(content, "utf-8");
	const totalLines = countNewlines(content) + 1;

	if (totalLines <= maxLines && totalBytes <= maxBytes) {
		return noTruncResult(content, totalLines, totalBytes);
	}

	let includedLines = 0;
	let bytesUsed = 0;
	let cutIndex = 0; // char index where we cut (exclusive)
	let cursor = 0;

	let truncatedBy: "lines" | "bytes" = "lines";

	while (includedLines < maxLines) {
		const nl = content.indexOf(NL, cursor);
		const lineEnd = nl === -1 ? content.length : nl;

		const sepBytes = includedLines > 0 ? 1 : 0;
		const remaining = maxBytes - bytesUsed - sepBytes;

		// No room even for separators / bytes.
		if (remaining < 0) {
			truncatedBy = "bytes";
			break;
		}

		// Fast reject huge lines without slicing/encoding:
		// UTF-8 bytes >= UTF-16 code units, so if code units exceed remaining, bytes must exceed too.
		const lineCodeUnits = lineEnd - cursor;
		if (lineCodeUnits > remaining) {
			truncatedBy = "bytes";
			if (includedLines === 0) {
				return {
					content: "",
					truncated: true,
					truncatedBy: "bytes",
					totalLines,
					totalBytes,
					outputLines: 0,
					outputBytes: 0,
					lastLinePartial: false,
					firstLineExceedsLimit: true,
				};
			}
			break;
		}

		// Small slice (bounded by remaining <= maxBytes) for exact UTF-8 byte count.
		const lineText = content.slice(cursor, lineEnd);
		const lineBytes = Buffer.byteLength(lineText, "utf-8");

		if (lineBytes > remaining) {
			truncatedBy = "bytes";
			if (includedLines === 0) {
				return {
					content: "",
					truncated: true,
					truncatedBy: "bytes",
					totalLines,
					totalBytes,
					outputLines: 0,
					outputBytes: 0,
					lastLinePartial: false,
					firstLineExceedsLimit: true,
				};
			}
			break;
		}

		// Include the line (join semantics: no trailing newline after the last included line).
		bytesUsed += sepBytes + lineBytes;
		includedLines++;

		cutIndex = nl === -1 ? content.length : nl; // exclude the newline after the last included line
		if (nl === -1) break;
		cursor = nl + 1;
	}

	if (includedLines >= maxLines && bytesUsed <= maxBytes) truncatedBy = "lines";

	return {
		content: content.slice(0, cutIndex),
		truncated: true,
		truncatedBy,
		totalLines,
		totalBytes,
		outputLines: includedLines,
		outputBytes: bytesUsed,
		lastLinePartial: false,
		firstLineExceedsLimit: false,
	};
}

/**
 * Truncate content from the tail (keep last N lines/bytes).
 * May return a partial first line if the last line exceeds the byte limit.
 *
 * Also avoids Buffer.from(content) for the whole input.
 */
export function truncateTail(content: string, options: TruncationOptions = {}): TruncationResult {
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

	const totalBytes = Buffer.byteLength(content, "utf-8");
	const totalLines = countNewlines(content) + 1;

	if (totalLines <= maxLines && totalBytes <= maxBytes) {
		return noTruncResult(content, totalLines, totalBytes);
	}

	let includedLines = 0;
	let bytesUsed = 0;
	let startIndex = content.length; // char index where output starts
	let end = content.length; // char index where current line ends (exclusive)

	let truncatedBy: "lines" | "bytes" = "lines";

	const partialTailResult = (tail: ByteTruncationResult, lines: number, bytes: number): TruncationResult => {
		if (tail.bytes === 0 || tail.text.length === 0) {
			return {
				content: "",
				truncated: true,
				truncatedBy: "bytes",
				totalLines: lines,
				totalBytes: bytes,
				outputLines: 0,
				outputBytes: 0,
				lastLinePartial: false,
				firstLineExceedsLimit: false,
				lastLineExceedsLimit: true,
			};
		}
		return {
			content: tail.text,
			truncated: true,
			truncatedBy: "bytes",
			totalLines: lines,
			totalBytes: bytes,
			outputLines: 1,
			outputBytes: tail.bytes,
			lastLinePartial: true,
			firstLineExceedsLimit: false,
			lastLineExceedsLimit: true,
		};
	};

	while (includedLines < maxLines) {
		// A terminal LF is a line terminator, not a content line. When the preceding
		// content line cannot fit the byte budget, keep that oversized line as the
		// tail candidate instead of returning only the synthetic empty EOF record.
		if (includedLines === 0 && end === content.length && content.length > 1 && content.charCodeAt(end - 1) === 0x0a) {
			const prevNl = content.lastIndexOf(NL, end - 2);
			const prevStart = prevNl === -1 ? 0 : prevNl + 1;
			const prevEnd = end - 1;
			const prevCodeUnits = prevEnd - prevStart;
			if (prevCodeUnits > 0) {
				const prevBytes =
					prevCodeUnits > maxBytes ? prevCodeUnits : Buffer.byteLength(content.slice(prevStart, prevEnd), "utf-8");
				if (prevBytes > maxBytes) end = prevEnd;
			}
		}
		const nl = content.lastIndexOf(NL, end - 1);
		const lineStart = nl === -1 ? 0 : nl + 1;

		const sepBytes = includedLines > 0 ? 1 : 0;
		const remaining = maxBytes - bytesUsed - sepBytes;

		if (remaining < 0) {
			truncatedBy = "bytes";
			break;
		}

		const lineCodeUnits = end - lineStart;

		// Fast reject huge line without slicing/encoding.
		if (lineCodeUnits > remaining) {
			truncatedBy = "bytes";
			if (includedLines === 0) {
				// Window the line substring to avoid materializing a giant string,
				// keeping a bounded prefix as context for secret-crossing detection.
				const windowStart = Math.max(lineStart, end - maxBytes);
				const secretContextChars = activePlainSecretContextChars();
				const window = content.substring(Math.max(lineStart, windowStart - secretContextChars), end);
				const tail = truncateTailBytesWithSecretAwareness(window, maxBytes);
				return partialTailResult(tail, totalLines, totalBytes);
			}
			break;
		}

		const lineText = content.slice(lineStart, end);
		const lineBytes = Buffer.byteLength(lineText, "utf-8");

		if (lineBytes > remaining) {
			truncatedBy = "bytes";
			if (includedLines === 0) {
				const tail = truncateTailBytesWithSecretAwareness(lineText, maxBytes);
				return partialTailResult(tail, totalLines, totalBytes);
			}
			break;
		}

		bytesUsed += sepBytes + lineBytes;
		includedLines++;
		startIndex = lineStart;

		if (nl === -1) break;
		end = nl; // exclude the newline itself; it'll be accounted as sepBytes in the next iteration
	}

	if (includedLines >= maxLines && bytesUsed <= maxBytes) truncatedBy = "lines";

	return {
		content: content.slice(startIndex),
		truncated: true,
		truncatedBy,
		totalLines,
		totalBytes,
		outputLines: includedLines,
		outputBytes: bytesUsed,
		lastLinePartial: false,
		firstLineExceedsLimit: false,
	};
}

// =============================================================================
// Middle elision (keep head + tail, drop middle)
// =============================================================================

/**
 * Format the inline marker substituted for the elided middle region.
 * Returned without surrounding newlines so callers can position it freely.
 */
export function formatMiddleElisionMarker(elidedLines: number, elidedBytes: number): string {
	const linesPart = `${elidedLines.toLocaleString()} line${elidedLines === 1 ? "" : "s"}`;
	return `[… ${linesPart} elided (${formatBytes(elidedBytes)}) …]`;
}

/**
 * A retained source segment returned by {@link truncateMiddleWindows}.
 * Line coordinates are 1-indexed and inclusive.
 */
export type ReadSegment =
	| {
			kind: "lines";
			content: string;
			lines: number;
			bytes: number;
			origin: { startLine: number; endLine: number };
			lastLinePartial: false;
	  }
	| {
			kind: "partial-line";
			content: string;
			lines: 1;
			bytes: number;
			origin: { startLine: number; endLine: number };
			sourceLineBytes: number;
			lastLinePartial: true;
	  };

/** The actual windows retained by middle truncation. */
export interface ReadWindow {
	kind: "full" | "head-only" | "tail-only" | "middle";
	head?: ReadSegment;
	tail?: ReadSegment;
	// With normalized head/tail line budgets, an overlap cannot occur: a
	// source that can fit both windows returns `full`, otherwise their kept
	// line counts sum to less than the source. Retain this defensive value for
	// custom/future budgets and wire compatibility.
	overlap: "disjoint" | "adjacent" | "overlapping";
	elidedLines: number;
	elidedBytes: number;
	totalLines: number;
	totalBytes: number;
	/** @deprecated Non-enumerable compatibility reason for older consumers. */
	truncatedBy?: "lines" | "bytes" | "middle";
}

function outputLineCount(result: TruncationResult): number {
	return result.outputLines ?? (result.content.length === 0 ? 0 : countNewlines(result.content) + 1);
}

function outputByteCount(result: TruncationResult): number {
	return result.outputBytes ?? Buffer.byteLength(result.content, "utf-8");
}

function lastSourceLineBytes(content: string): number {
	// A trailing LF terminates the last content line instead of adding another line.
	let end = content.length;
	if (end > 0 && content.charCodeAt(end - 1) === 0x0a) end -= 1;
	const lineStart = content.lastIndexOf(NL, end - 1) + 1;
	return Buffer.byteLength(content.slice(lineStart, end), "utf-8");
}

function makeReadSegment(
	result: TruncationResult,
	startLine: number,
	totalLines: number,
	sourceContent: string = result.content,
): ReadSegment | undefined {
	const lines = outputLineCount(result);
	if (lines <= 0) return undefined;
	const bytes = outputByteCount(result);
	const endLine = Math.min(totalLines, startLine + lines - 1);
	if (result.lastLinePartial) {
		const partialLine = endLine;
		return {
			kind: "partial-line",
			content: result.content,
			lines: 1,
			bytes,
			origin: { startLine: partialLine, endLine: partialLine },
			sourceLineBytes: lastSourceLineBytes(sourceContent),
			lastLinePartial: true,
		};
	}
	return {
		kind: "lines",
		content: result.content,
		lines,
		bytes,
		origin: { startLine, endLine },
		lastLinePartial: false,
	};
}

function withMiddleWindowReason(windows: ReadWindow, truncatedBy: "lines" | "bytes" | "middle"): ReadWindow {
	Object.defineProperty(windows, "truncatedBy", { value: truncatedBy, enumerable: false });
	return windows;
}

function fullReadWindow(
	content: string,
	totalLines: number,
	totalBytes: number,
	overlap: ReadWindow["overlap"] = "disjoint",
): ReadWindow {
	return {
		kind: "full",
		head: {
			kind: "lines",
			content,
			lines: totalLines,
			bytes: totalBytes,
			origin: { startLine: 1, endLine: totalLines },
			lastLinePartial: false,
		},
		overlap,
		elidedLines: 0,
		elidedBytes: 0,
		totalLines,
		totalBytes,
	};
}

/**
 * Truncate content while exposing the exact retained head/tail windows.
 *
 * The budget split and fallback ordering intentionally mirror truncateMiddle.
 * The overlap classification is performed before resolving an overlap to a
 * full window, so callers can distinguish disjoint, adjacent and overlapping
 * candidate windows even when no marker is needed.
 */
export function truncateMiddleWindows(content: string, options: TruncationOptions = {}): ReadWindow {
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const headBytes = options.maxHeadBytes ?? Math.floor(maxBytes / 2);
	const tailBytes = Math.max(0, maxBytes - headBytes);
	const headLines = options.maxHeadLines ?? Math.max(1, Math.floor(maxLines / 2));
	const tailLines = Math.max(0, maxLines - headLines);

	const totalBytes = Buffer.byteLength(content, "utf-8");
	const totalLines = countNewlines(content) + 1;
	if (totalBytes <= maxBytes && totalLines <= maxLines) return fullReadWindow(content, totalLines, totalBytes);

	const oneSided = (kind: "head-only" | "tail-only", result: TruncationResult, startLine: number): ReadWindow => {
		const lines = outputLineCount(result);
		const bytes = outputByteCount(result);
		const segment = makeReadSegment(result, startLine, totalLines, content);

		const windows: ReadWindow = {
			kind,
			...(kind === "head-only" ? (segment ? { head: segment } : {}) : segment ? { tail: segment } : {}),
			overlap: "disjoint",
			elidedLines: Math.max(0, totalLines - lines),
			elidedBytes: Math.max(0, totalBytes - bytes),
			totalLines,
			totalBytes,
		};
		return withMiddleWindowReason(windows, result.truncatedBy === "lines" ? "lines" : "bytes");
	};

	const tailStartLine = (tail: TruncationResult): number => {
		const kept = outputLineCount(tail);
		const skippedTrailingEmpty =
			tail.lastLinePartial === true && content.length > 0 && content.charCodeAt(content.length - 1) === 0x0a;
		return totalLines - kept + (skippedTrailingEmpty ? 0 : 1);
	};

	// Keep this order identical to truncateMiddle: degenerate budgets are
	// resolved before either one-sided truncator is called.
	if (headBytes <= 0 || headLines <= 0) {
		const tail = truncateTail(content, { maxBytes: tailBytes || maxBytes, maxLines: tailLines || maxLines });
		return oneSided("tail-only", tail, tailStartLine(tail));
	}
	if (tailBytes <= 0 || tailLines <= 0) {
		const head = truncateHead(content, { maxBytes: headBytes, maxLines: headLines });
		// A degenerate tail line allocation from a non-zero total line budget (for
		// example maxLines=1) still allows one partial line; a zero total line
		// budget must keep its empty head window.
		if (head.firstLineExceedsLimit && maxLines > 0) {
			const tail = truncateTail(content, { maxBytes: tailBytes || maxBytes, maxLines: Math.max(1, tailLines) });
			return oneSided("tail-only", tail, tailStartLine(tail));
		}
		return oneSided("head-only", head, 1);
	}

	const head = truncateHead(content, { maxBytes: headBytes, maxLines: headLines });
	const tail = truncateTail(content, { maxBytes: tailBytes, maxLines: tailLines });
	const headLinesKept = outputLineCount(head);
	const tailLinesKept = outputLineCount(tail);
	const headBytesKept = outputByteCount(head);
	const tailBytesKept = outputByteCount(tail);

	// Head unusable (first line exceeds budget) → tail-only.
	if (headLinesKept === 0 || head.firstLineExceedsLimit) {
		return oneSided("tail-only", tail, tailStartLine(tail));
	}
	// Tail unusable → head-only.
	if (tailLinesKept === 0) return oneSided("head-only", head, 1);

	const headEnd = headLinesKept;
	const tailStart = tailStartLine(tail);
	const overlap: ReadWindow["overlap"] =
		headEnd + 1 < tailStart ? "disjoint" : headEnd + 1 === tailStart ? "adjacent" : "overlapping";
	const tailPartial = tail.lastLinePartial === true;

	// Adjacent/overlapping complete windows cover the whole source. Return one
	// full segment so renderers never insert a marker for an overlap.
	if (headLinesKept + tailLinesKept >= totalLines && !tailPartial) {
		return fullReadWindow(content, totalLines, totalBytes, overlap);
	}

	const headWindow = makeReadSegment(head, 1, totalLines, content);
	const tailWindow = makeReadSegment(tail, tailStart, totalLines, content);
	if (!headWindow || !tailWindow) return fullReadWindow(content, totalLines, totalBytes, overlap);

	const partialSourceBytes = tailWindow.kind === "partial-line" ? tailWindow.sourceLineBytes : tailWindow.bytes;
	const elidedLines = tailPartial
		? Math.max(0, tailStart - headEnd - 1)
		: Math.max(0, totalLines - headLinesKept - tailLinesKept);
	const elidedBytes = tailPartial
		? Math.max(0, totalBytes - headBytesKept - partialSourceBytes)
		: Math.max(0, totalBytes - headBytesKept - tailBytesKept);
	return withMiddleWindowReason(
		{
			kind: "middle",
			head: headWindow,
			tail: tailWindow,
			overlap,
			elidedLines,
			elidedBytes,
			totalLines,
			totalBytes,
		},
		"middle",
	);
}

/**
 * Truncate content keeping a head window and a tail window, eliding the middle.
 * The composed return shape remains field-for-field compatible with the
 * historical implementation; callers that need coordinates use
 * truncateMiddleWindows directly.
 */
export function truncateMiddle(content: string, options: TruncationOptions = {}): TruncationResult {
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const headBytes = options.maxHeadBytes ?? Math.floor(maxBytes / 2);
	const tailBytes = Math.max(0, maxBytes - headBytes);
	const headLines = options.maxHeadLines ?? Math.max(1, Math.floor(maxLines / 2));
	const tailLines = Math.max(0, maxLines - headLines);
	const windows = truncateMiddleWindows(content, options);

	switch (windows.kind) {
		case "full":
			return noTruncResult(content, windows.totalLines, windows.totalBytes);
		case "tail-only":
			return truncateTail(content, { maxBytes: tailBytes || maxBytes, maxLines: tailLines || maxLines });
		case "head-only":
			return truncateHead(content, { maxBytes: headBytes, maxLines: headLines });
		case "middle": {
			const head = windows.head;
			const tail = windows.tail;
			if (!head || !tail) return noTruncResult(content, windows.totalLines, windows.totalBytes);
			if (head.lines + tail.lines >= windows.totalLines)
				return noTruncResult(content, windows.totalLines, windows.totalBytes);
			const legacyElidedLines = Math.max(0, windows.totalLines - head.lines - tail.lines);
			const legacyElidedBytes =
				tail.kind === "partial-line"
					? Math.max(0, windows.totalBytes - head.bytes - tail.bytes)
					: windows.elidedBytes;
			const marker = formatMiddleElisionMarker(legacyElidedLines, legacyElidedBytes);
			const markerBytes = Buffer.byteLength(marker, "utf-8");
			return {
				content: `${head.content}\n${marker}\n${tail.content}`,
				truncated: true,
				truncatedBy: "middle",
				totalLines: windows.totalLines,
				totalBytes: windows.totalBytes,
				outputLines: head.lines + tail.lines + 1,
				outputBytes: head.bytes + tail.bytes + markerBytes + 2,
				elidedLines: legacyElidedLines,
				elidedBytes: legacyElidedBytes,
				lastLinePartial: tail.lastLinePartial,
				firstLineExceedsLimit: false,
				...(tail.lastLinePartial ? { lastLineExceedsLimit: true } : {}),
			};
		}
	}
}

/**
 * Dispatch truncation using the caller-facing direction vocabulary.
 */
function truncateByDirection(content: string, options: TruncationOptions): TruncationResult {
	return options.direction === "last"
		? truncateTail(content, options)
		: options.direction === "both"
			? truncateMiddle(content, options)
			: truncateHead(content, options);
}

/**
 * Dispatch truncation using the caller-facing direction vocabulary.
 *
 * Fragment masking runs after the selected truncator so fragments cut from a
 * multiline secret are masked. Masking can expand the retained text (for
 * example one single-character fragment replaced many times), so the masked
 * result is re-bounded against the same byte cap and the final truncation
 * metadata is derived from that bounded output while source totals stay intact.
 */
export function truncateContent(content: string, options: TruncationOptions = {}): TruncationResult {
	const result = truncateByDirection(content, options);
	if (options.maskMultilineSecretFragments === false) return result;
	const masked = maskSecretsForText(result.content, activePlainSecrets());
	if (masked === result.content) return result;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	const maskedBytes = Buffer.byteLength(masked, "utf-8");
	if (maskedBytes <= maxBytes) {
		return {
			...result,
			content: masked,
			...(result.outputBytes !== undefined ? { outputBytes: maskedBytes } : {}),
		};
	}
	const finalResult = truncateByDirection(masked, options);
	return {
		...finalResult,
		totalLines: result.totalLines,
		totalBytes: result.totalBytes,
	};
}

// =============================================================================
// TailChunkQueue & TailBuffer — amortized tail buffer with lazy UTF-8 trim/join
// =============================================================================

/**
 * Shared chunk queue with 2x high-water mark amortization.
 *
 * Dropping stale prefix chunks advances a head cursor in O(1) amortized and
 * avoids UTF-8 re-encoding or intermediate string joins until the exact tail
 * window is materialized (or a single oversized head chunk forces a cut).
 */
class TailChunkQueue {
	#chunks: string[] = [];
	#chunkBytes: number[] = [];
	#head = 0;
	#totalBytes = 0;
	#cachedText: string | undefined;

	get totalBytes(): number {
		return this.#totalBytes;
	}

	clear(): void {
		this.#chunks.length = 0;
		this.#chunkBytes.length = 0;
		this.#head = 0;
		this.#totalBytes = 0;
		this.#cachedText = undefined;
	}

	setSingle(text: string, bytes: number): void {
		if (bytes === 0 || text.length === 0) {
			this.clear();
			return;
		}
		this.#chunks[0] = text;
		this.#chunks.length = 1;
		this.#chunkBytes[0] = bytes;
		this.#chunkBytes.length = 1;
		this.#head = 0;
		this.#totalBytes = bytes;
		this.#cachedText = undefined;
	}

	push(text: string, bytes: number, mergeSurrogateBoundary = false): void {
		if (bytes === 0 || text.length === 0) return;
		this.#cachedText = undefined;

		if (mergeSurrogateBoundary) {
			const len = this.#chunks.length;
			if (len > this.#head) {
				const firstCode = text.charCodeAt(0);
				if (firstCode >= 0xdc00 && firstCode <= 0xdfff) {
					const lastIdx = len - 1;
					const prev = this.#chunks[lastIdx]!;
					const lastCode = prev.charCodeAt(prev.length - 1);
					if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
						const merged = prev + text;
						const mergedBytes = Buffer.byteLength(merged, "utf-8");
						this.#totalBytes += mergedBytes - this.#chunkBytes[lastIdx]!;
						this.#chunks[lastIdx] = merged;
						this.#chunkBytes[lastIdx] = mergedBytes;
						return;
					}
				}
			}
		}

		this.#chunks.push(text);
		this.#chunkBytes.push(bytes);
		this.#totalBytes += bytes;
	}

	replaceWithDominant(text: string, bytes: number, budget: number): void {
		if (budget <= 0) {
			this.clear();
			return;
		}
		if (bytes <= budget * 2) {
			this.setSingle(text, bytes);
			return;
		}
		const trimmed = truncateTailBytes(text, budget);
		this.setSingle(trimmed.text, trimmed.bytes);
	}

	amortizeTo(budget: number): void {
		if (budget <= 0) {
			this.clear();
			return;
		}
		if (this.#totalBytes <= budget * 2) return;
		this.#dropWholeLeadingChunks(budget);
		if (this.#totalBytes > budget * 2) {
			this.trimTo(budget);
		}
	}

	trimTo(maxBytes: number): void {
		if (maxBytes <= 0) {
			this.clear();
			return;
		}
		if (this.#totalBytes <= maxBytes) return;

		this.#dropWholeLeadingChunks(maxBytes);

		const len = this.#chunks.length;
		if (this.#head < len && this.#totalBytes > maxBytes) {
			const headBytes = this.#chunkBytes[this.#head]!;
			const suffixBytes = this.#totalBytes - headBytes;
			const budget = maxBytes - suffixBytes;
			const trimmed = truncateTailBytes(this.#chunks[this.#head]!, budget);
			this.#cachedText = undefined;
			if (trimmed.bytes === 0) {
				this.#chunks[this.#head] = "";
				this.#head++;
				this.#totalBytes = suffixBytes;
			} else {
				this.#chunks[this.#head] = trimmed.text;
				this.#chunkBytes[this.#head] = trimmed.bytes;
				this.#totalBytes = suffixBytes + trimmed.bytes;
			}
			this.#compact();
		}
	}

	join(collapse = false): string {
		const len = this.#chunks.length;
		if (this.#head >= len) return "";
		if (this.#head === len - 1) return this.#chunks[this.#head]!;
		if (this.#cachedText !== undefined) return this.#cachedText;
		const joined = this.#head === 0 ? this.#chunks.join("") : this.#chunks.slice(this.#head).join("");
		if (collapse) {
			this.setSingle(joined, this.#totalBytes);
		}
		this.#cachedText = joined;
		return joined;
	}

	#dropWholeLeadingChunks(targetBytes: number): void {
		const chunks = this.#chunks;
		const chunkBytes = this.#chunkBytes;
		const len = chunks.length;
		let head = this.#head;
		let total = this.#totalBytes;
		if (head >= len || total - chunkBytes[head]! < targetBytes) return;

		this.#cachedText = undefined;
		while (head < len && total - chunkBytes[head]! >= targetBytes) {
			total -= chunkBytes[head]!;
			chunks[head] = "";
			head++;
		}
		this.#head = head;
		this.#totalBytes = total;
		this.#compact();
	}

	#compact(): void {
		const len = this.#chunks.length;
		if (this.#head >= len) {
			this.#chunks.length = 0;
			this.#chunkBytes.length = 0;
			this.#head = 0;
			return;
		}
		if (this.#head >= 32 && this.#head * 2 >= len) {
			const remaining = len - this.#head;
			this.#chunks.copyWithin(0, this.#head);
			this.#chunks.length = remaining;
			this.#chunkBytes.copyWithin(0, this.#head);
			this.#chunkBytes.length = remaining;
			this.#head = 0;
		}
	}
}

export class TailBuffer {
	readonly #tail = new TailChunkQueue();

	constructor(readonly maxBytes: number) {}

	append(text: string): void {
		if (!text) return;

		const max = this.maxBytes;
		if (max <= 0) {
			this.#tail.clear();
			return;
		}

		const n = Buffer.byteLength(text, "utf-8");

		// If the incoming chunk alone is >= budget, it fully dominates the tail.
		if (n >= max) {
			this.#tail.replaceWithDominant(text, n, max);
			return;
		}

		this.#tail.push(text, n, true);

		// Drop stale prefix chunks when we exceed 2× budget to amortize cost.
		this.#tail.amortizeTo(max);
	}

	text(): string {
		this.#tail.trimTo(this.maxBytes);
		return this.#tail.join(false);
	}

	bytes(): number {
		this.#tail.trimTo(this.maxBytes);
		return this.#tail.totalBytes;
	}
}

// =============================================================================
// OutputSink — line-buffered output with file spill support
// =============================================================================

const ARTIFACT_PUBLISH_MODE = 0o600;
const ARTIFACT_WRITE_HIGH_WATER = 64 * 1024;

type ArtifactByteSink = {
	write(chunk: string | Uint8Array): number;
	settled(): Promise<void> | undefined;
	writeFailed(): boolean;
	end(): Promise<void>;
	discard(): Promise<void>;
};

function artifactNoFollowFlag(): number {
	return process.platform === "win32" ? 0 : (fs.constants.O_NOFOLLOW ?? 0);
}

function unlinkStagingIfSame(stagingPath: string, staged: { dev: bigint; ino: bigint }): void {
	try {
		const leftover = fs.lstatSync(stagingPath, { bigint: true });
		if (leftover.isSymbolicLink() || leftover.dev !== staged.dev || leftover.ino !== staged.ino) return;
		fs.unlinkSync(stagingPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

/**
 * Publish a 0600 staging inode onto `destination`.
 * `rename` replaces the directory entry and does not follow a symlink there.
 */
function publishArtifactStaging(stagingPath: string, destination: string, staged: { dev: bigint; ino: bigint }): void {
	let existing: fs.Stats | undefined;
	try {
		existing = fs.lstatSync(destination);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	if (existing && !existing.isFile() && !existing.isSymbolicLink()) {
		throw new Error("artifact destination is not a regular file");
	}
	try {
		fs.renameSync(stagingPath, destination);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (process.platform !== "win32" || (code !== "EEXIST" && code !== "EPERM") || !existing) throw error;
		const again = fs.lstatSync(destination);
		if (again.isSymbolicLink() !== existing.isSymbolicLink() || again.ino !== existing.ino) {
			throw new Error("artifact destination changed");
		}
		fs.unlinkSync(destination);
		fs.renameSync(stagingPath, destination);
	}
	const named = fs.lstatSync(destination, { bigint: true });
	if (named.isSymbolicLink() || !named.isFile() || named.dev !== staged.dev || named.ino !== staged.ino) {
		throw new Error("artifact destination changed");
	}
	if (process.platform !== "win32" && (Number(named.mode) & 0o777) !== ARTIFACT_PUBLISH_MODE) {
		throw new Error("artifact mode");
	}
}

class ArtifactStagingSink implements ArtifactByteSink {
	#fd: number | undefined;
	#ended = false;
	#discarded = false;
	#queued = 0;
	#busy = false;
	#pending: Buffer | undefined;
	#pendingLen = 0;
	#tail: Promise<void> = Promise.resolve();
	#writeError: unknown;
	readonly #stagingPath: string;
	readonly #destination: string;
	readonly #inPlace: boolean;

	constructor(fd: number, stagingPath: string, destination: string, inPlace = false) {
		this.#fd = fd;
		this.#stagingPath = stagingPath;
		this.#destination = destination;
		this.#inPlace = inPlace;
	}

	write(chunk: string | Uint8Array): number {
		const fd = this.#fd;
		if (fd === undefined || this.#ended) throw new Error("artifact sink closed");
		if (this.#writeError) throw this.#writeError;
		const incoming = typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk);
		if (incoming.length === 0) return 0;
		// Callers that ignore settled() still run. One fs.write stays in flight; the rest share one buffer.
		this.#queued += incoming.length;
		this.#appendPending(incoming);
		this.#schedule(fd);
		return incoming.length;
	}

	settled(): Promise<void> | undefined {
		return this.#queued > ARTIFACT_WRITE_HIGH_WATER ? this.#tail : undefined;
	}

	writeFailed(): boolean {
		return this.#writeError !== undefined;
	}

	#appendPending(incoming: Buffer): void {
		if (this.#pending === undefined || this.#pendingLen === 0) {
			this.#pending = incoming;
			this.#pendingLen = incoming.length;
			return;
		}
		const need = this.#pendingLen + incoming.length;
		if (need > this.#pending.length) {
			const grown = Buffer.allocUnsafe(Math.max(need, this.#pending.length * 2));
			this.#pending.copy(grown, 0, 0, this.#pendingLen);
			this.#pending = grown;
		}
		incoming.copy(this.#pending, this.#pendingLen);
		this.#pendingLen = need;
	}

	#schedule(fd: number): void {
		if (this.#busy) return;
		this.#busy = true;
		this.#tail = this.#tail
			.then(() => this.#drain(fd))
			.finally(() => {
				this.#busy = false;
				const next = this.#fd;
				if (next !== undefined && this.#pendingLen > 0 && !this.#writeError) this.#schedule(next);
			});
	}

	async #drain(fd: number): Promise<void> {
		while (this.#pending && this.#pendingLen > 0 && !this.#writeError) {
			const pending = this.#pending;
			const length = this.#pendingLen;
			const buffer = length === pending.length ? pending : pending.subarray(0, length);
			this.#pending = undefined;
			this.#pendingLen = 0;
			await this.#flush(fd, buffer);
			this.#queued -= length;
		}
	}

	async #flush(fd: number, buffer: Buffer): Promise<void> {
		let offset = 0;
		try {
			while (!this.#writeError && offset < buffer.length) {
				const wrote = await new Promise<number>((resolve, reject) => {
					fs.write(fd, buffer, offset, buffer.length - offset, (error, bytes) =>
						error ? reject(error) : resolve(bytes),
					);
				});
				if (wrote <= 0) throw new Error("artifact write failed");
				offset += wrote;
			}
		} catch (error) {
			this.#writeError ??= error;
		}
	}

	async end(): Promise<void> {
		if (this.#ended) return;
		this.#ended = true;
		while (this.#busy || (this.#pendingLen > 0 && !this.#writeError)) {
			if (!this.#busy && this.#fd !== undefined) this.#schedule(this.#fd);
			const tail = this.#tail;
			await tail;
			if (tail === this.#tail && !this.#busy && (this.#pendingLen === 0 || this.#writeError)) break;
		}
		if (this.#writeError) {
			const failed = this.#fd;
			this.#fd = undefined;
			if (failed !== undefined)
				try {
					fs.closeSync(failed);
				} catch {
					/* keep the write error */
				}
			throw this.#writeError;
		}
		const fd = this.#fd;
		this.#fd = undefined;
		let staged: { dev: bigint; ino: bigint } | undefined;
		let closeError: unknown;
		try {
			if (fd === undefined) return;
			if (process.platform !== "win32") fs.fchmodSync(fd, ARTIFACT_PUBLISH_MODE);
			fs.fsyncSync(fd);
			const stat = fs.fstatSync(fd, { bigint: true });
			if (!stat.isFile()) throw new Error("artifact staging is not a regular file");
			if (process.platform !== "win32" && (Number(stat.mode) & 0o777) !== ARTIFACT_PUBLISH_MODE) {
				throw new Error("artifact mode");
			}
			staged = { dev: stat.dev, ino: stat.ino };
		} finally {
			if (fd !== undefined) {
				try {
					fs.closeSync(fd);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "EBADF") closeError = error;
				}
			}
		}
		if (closeError) throw closeError;
		if (!staged) return;
		if (this.#inPlace) {
			const named = fs.lstatSync(this.#destination, { bigint: true });
			if (named.isSymbolicLink() || !named.isFile() || named.dev !== staged.dev || named.ino !== staged.ino) {
				throw new Error("artifact destination changed");
			}
			if (process.platform !== "win32" && (Number(named.mode) & 0o777) !== ARTIFACT_PUBLISH_MODE) {
				throw new Error("artifact mode");
			}
			return;
		}
		try {
			publishArtifactStaging(this.#stagingPath, this.#destination, staged);
		} catch (error) {
			unlinkStagingIfSame(this.#stagingPath, staged);
			throw error;
		}
	}

	async discard(): Promise<void> {
		if (this.#discarded) return;
		this.#discarded = true;
		this.#ended = true;
		this.#pending = undefined;
		this.#pendingLen = 0;
		this.#queued = 0;
		await this.#tail;
		const fd = this.#fd;
		this.#fd = undefined;
		if (fd !== undefined) {
			if (this.#inPlace) {
				try {
					fs.ftruncateSync(fd, 0);
				} catch {
					// The artifact is withheld even if the pre-existing destination cannot be emptied.
				}
			}
			try {
				fs.closeSync(fd);
			} catch {
				// Best-effort close; the artifact is withheld either way.
			}
		}
		if (this.#inPlace) return;
		try {
			if (!fs.lstatSync(this.#stagingPath).isSymbolicLink()) fs.unlinkSync(this.#stagingPath);
		} catch {
			// Staging is already gone.
		}
	}
}

function openExistingArtifactNoCreate(destination: string, createError: NodeJS.ErrnoException): ArtifactStagingSink {
	let existing: fs.BigIntStats;
	try {
		existing = fs.lstatSync(destination, { bigint: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") throw createError;
		throw error;
	}
	// A missing write bit on the parent blocks create and rename. An existing regular file can still be opened.
	if (existing.isSymbolicLink() || !existing.isFile()) {
		throw new Error("artifact destination is not a regular file");
	}
	const flags = fs.constants.O_WRONLY | artifactNoFollowFlag();
	const fd = fs.openSync(destination, flags);
	try {
		const opened = fs.fstatSync(fd, { bigint: true });
		if (!opened.isFile() || opened.dev !== existing.dev || opened.ino !== existing.ino) {
			throw new Error("artifact destination changed");
		}
		if (process.platform !== "win32") {
			fs.fchmodSync(fd, ARTIFACT_PUBLISH_MODE);
			if ((Number(fs.fstatSync(fd).mode) & 0o777) !== ARTIFACT_PUBLISH_MODE) throw new Error("artifact mode");
		}
		fs.ftruncateSync(fd, 0);
		return new ArtifactStagingSink(fd, destination, destination, true);
	} catch (error) {
		try {
			fs.closeSync(fd);
		} catch {
			// The original open error is the one callers record.
		}
		throw error;
	}
}

function openArtifactStaging(destination: string): ArtifactStagingSink {
	const stagingPath = path.join(path.dirname(destination), `.${randomUUID()}.staging`);
	const flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | artifactNoFollowFlag();
	let fd: number;
	try {
		fd = fs.openSync(stagingPath, flags, ARTIFACT_PUBLISH_MODE);
	} catch (error) {
		const denied = error as NodeJS.ErrnoException;
		if (denied.code === "EACCES" || denied.code === "EPERM") return openExistingArtifactNoCreate(destination, denied);
		throw error;
	}
	try {
		if (process.platform !== "win32") fs.fchmodSync(fd, ARTIFACT_PUBLISH_MODE);
		return new ArtifactStagingSink(fd, stagingPath, destination);
	} catch (error) {
		try {
			fs.closeSync(fd);
		} catch {
			// The original open error is the one callers record.
		}
		try {
			if (!fs.lstatSync(stagingPath).isSymbolicLink()) fs.unlinkSync(stagingPath);
		} catch {
			// Staging is already gone.
		}
		throw error;
	}
}

const ARTIFACT_BATCH_LIMIT = 64;

/**
 * Accumulates string chunks in chronological order while keeping retained
 * fragment references bounded to O(log N) via binary-carry compaction.
 */
export class BoundedChunkAccumulator {
	#batch: string[] = [];
	#blocks: (string | undefined)[] = [];

	push(chunk: string): void {
		if (chunk.length === 0) return;
		this.#batch.push(chunk);
		if (this.#batch.length < ARTIFACT_BATCH_LIMIT) return;
		let merged = this.#batch.join("");
		this.#batch.length = 0;
		let level = 0;
		while (this.#blocks[level] !== undefined) {
			merged = `${this.#blocks[level]}${merged}`;
			this.#blocks[level] = undefined;
			level++;
		}
		this.#blocks[level] = merged;
	}

	get retainedChunkCount(): number {
		let blocks = 0;
		for (const block of this.#blocks) {
			if (block !== undefined) blocks++;
		}
		return blocks + this.#batch.length;
	}

	peek(): string {
		const parts: string[] = [];
		for (let i = this.#blocks.length - 1; i >= 0; i--) {
			const block = this.#blocks[i];
			if (block !== undefined) parts.push(block);
		}
		if (this.#batch.length > 0) {
			parts.push(this.#batch.length === 1 ? this.#batch[0]! : this.#batch.join(""));
		}
		return parts.length === 0 ? "" : parts.length === 1 ? parts[0]! : parts.join("");
	}

	consume(): string {
		const parts: string[] = [];
		for (let i = this.#blocks.length - 1; i >= 0; i--) {
			const block = this.#blocks[i];
			if (block !== undefined) parts.push(block);
		}
		this.#blocks.length = 0;
		if (this.#batch.length > 0) {
			parts.push(this.#batch.length === 1 ? this.#batch[0]! : this.#batch.join(""));
			this.#batch.length = 0;
		}
		return parts.length === 0 ? "" : parts.length === 1 ? parts[0]! : parts.join("");
	}

	/** Remove a trailing suffix already pushed; returns false if it is not the current suffix. */
	retractSuffix(suffix: string): boolean {
		if (suffix.length === 0) return true;
		const text = this.peek();
		if (!text.endsWith(suffix)) return false;
		const remaining = text.slice(0, -suffix.length);
		this.#batch.length = 0;
		this.#blocks.length = 0;
		if (remaining.length > 0) this.push(remaining);
		return true;
	}
}

/** How much recent output a `match` view can search. */
const MATCH_SOURCE_MAX_BYTES = DEFAULT_ARTIFACT_MAX_BYTES;
/** Aggregate match-source retention allowed across active sinks in one session. */
export const DEFAULT_MATCH_SOURCE_BUDGET_BYTES = 64 * 1024 * 1024;

interface MatchSourceBudgetParticipant {
	setMatchSourceBudgetShare(shareBytes: number): void;
}

/**
 * Bounds aggregate retained match-source bytes across concurrent sinks. Each active
 * sink gets an equal share, capped at the single-sink window, and shrinks its
 * retained window immediately when another sink joins. Callers report the actual
 * retained window size rather than the nominal 10 MiB constant.
 */
export class MatchSourceBudget {
	readonly maxBytes: number;
	readonly #active = new Set<MatchSourceBudgetParticipant>();

	constructor(maxBytes = DEFAULT_MATCH_SOURCE_BUDGET_BYTES) {
		this.maxBytes = Math.max(0, Math.floor(maxBytes));
	}

	register(participant: MatchSourceBudgetParticipant): void {
		this.#active.add(participant);
		this.#refresh();
	}

	unregister(participant: MatchSourceBudgetParticipant): void {
		if (this.#active.delete(participant)) this.#refresh();
	}

	#refresh(): void {
		const active = this.#active.size;
		const share = active > 0 ? Math.floor(this.maxBytes / active) : MATCH_SOURCE_MAX_BYTES;
		for (const participant of this.#active) participant.setMatchSourceBudgetShare(share);
	}
}

interface SelectedView {
	text: string;
	notice: string;
	/** True when the selection left out output that the byte budget alone would not report. */
	omitted: boolean;
	cutByLines: boolean;
}

/** Logical line count: a trailing newline terminates the last line rather than adding one. */
function logicalLineCount(text: string): number {
	if (text.length === 0) return 0;
	return countNewlines(text) + (text.endsWith(NL) ? 0 : 1);
}

/** Last `count` lines of `text`; a trailing newline terminates the last line rather than adding one. */
function lastLines(text: string, count: number): string {
	let start = text.endsWith(NL) ? text.length - 1 : text.length;
	for (let kept = 0; kept < count; kept++) {
		if (start <= 0) return text;
		start = text.lastIndexOf(NL, start - 1);
		if (start === -1) return text;
	}
	return text.slice(start + 1);
}

/**
 * Return the original source lines at the 1-indexed line numbers, preserving
 * whitespace that the native search strips from its display lines.
 */
function sourceLinesAt(source: string, lineNumbers: readonly number[]): string {
	const wanted = new Set(lineNumbers);
	const lines = new Map<number, string>();
	let lineNumber = 1;
	let start = 0;
	while (wanted.size > 0) {
		const newline = source.indexOf(NL, start);
		const end = newline === -1 ? source.length : newline;
		if (wanted.has(lineNumber)) {
			lines.set(lineNumber, source.slice(start, end));
			wanted.delete(lineNumber);
		}
		if (newline === -1) break;
		start = newline + 1;
		lineNumber++;
	}
	return lineNumbers.map(number => lines.get(number) ?? "").join(NL);
}

/** Drop `count` newline-terminated lines from the start of `text`. */
function sliceAfterNewlines(text: string, count: number): string {
	if (count <= 0) return text;
	let start = 0;
	for (let line = 0; line < count; line++) {
		const newline = text.indexOf(NL, start);
		if (newline === -1) return "";
		start = newline + 1;
	}
	return text.slice(start);
}

export class OutputSink {
	#tail = new TailChunkQueue();
	#head = "";
	#headBytes = 0;
	#headRetentionDisabled = false;
	#totalLines = 0; // newline count
	#totalBytes = 0;
	#processedBytes = 0;
	#processedLines = 0; // newline count after sanitize/column-cap
	#sawData = false;
	#endsWithNewline = false;
	#truncated = false;
	#lastChunkTime = Number.NEGATIVE_INFINITY;
	#pendingChunks: string[] = [];
	#pendingChunkChars = 0;
	#chunkTimer?: NodeJS.Timeout;
	#chunkError?: { error: unknown };
	#artifactBytes = 0;
	#artifactTruncatedBytes = 0;
	#artifactTruncationNoticeWritten = false;
	#artifactFailureDiagnostic?: string;
	#publishedArtifactId?: string;
	#artifactFinalizationFailed = false;

	// Per-line column cap streaming state (persists across `push` calls so a
	// long line split across chunks still trips the same trigger).
	#currentLineBytes = 0;
	#columnEllipsisAdded = false;
	#columnDroppedBytes = 0;
	#columnTruncatedLines = 0;
	/** Plain secrets captured when this sink is built inside an active redaction scope. */
	readonly #plainSecrets?: readonly string[];
	readonly #plainSecretContextChars: number;
	/** Active plain secrets exceed the retained lookbehind, so column clipping must fail closed. */
	readonly #columnSecretContextUnsafe: boolean;
	#columnSecretClipWithheld = false;
	/**
	 * Bytes retained before the match window so the redactor sees secrets that
	 * cross its boundary. This must span the full plain secret: unlike partial
	 * previews, a match filter cannot withhold only a cropped line.
	 */
	readonly #matchSourceContextBytes: number;
	/** Text already retained for the open line. A later chunk may shorten it. */
	#columnLine = "";
	/** Bounded suffix of prior uncapped output, preserved for multiline secrets. */
	#columnLineContext = "";
	#file?: {
		path: string;
		artifactId?: string;
		sink: ArtifactByteSink;
	};

	// Raw prefix chunks not yet confirmed written to the file sink. This queue is
	// the pathname-backed artifact replay source; retained head/tail windows are lossy views.
	#pendingFileWrites?: BoundedChunkAccumulator;
	#pendingFileWriteBytes = 0;
	// Raw chunks retained for a terminal publisher. Fragment count is bounded via
	// `BoundedChunkAccumulator` alongside `#artifactMaxBytes`, and never used by pathname-backed sinks.
	#pendingArtifactContent?: BoundedChunkAccumulator;
	#artifactPublishAttempted = false;
	#finalized = false;

	#fileReady = false;

	readonly #artifactPath?: string;
	readonly #artifactId?: string;
	readonly #spillThreshold: number;
	readonly #headLimit: number;
	readonly #onChunk?: (chunk: string) => void;
	readonly #onRawChunk?: (chunk: string) => void;
	readonly #chunkThrottleMs: number;
	readonly #maxColumns: number;
	readonly #artifactMaxBytes: number;
	readonly #artifactPublisher?: TerminalArtifactPublisher;
	readonly #coalesceSanitize: boolean;
	readonly #captureProcessedOutput: boolean;
	#processedCapture?: BoundedChunkAccumulator;
	#processedCaptureBytes = 0;
	#processedCaptureOverflow = false;
	#coalesceBuf = "";
	readonly #view?: OutputView;
	/** Sanitized text before the column cap, so `match` sees whole lines. Keeps the newest bytes. */
	readonly #matchSource?: TailChunkQueue;
	readonly #matchSourceBudget?: MatchSourceBudget;
	#matchSourceBudgetRegistered = false;
	#matchSourceLimit = MATCH_SOURCE_MAX_BYTES;
	readonly #redact?: (text: string) => string;
	/** Pattern-based redaction can span the evicted match-window boundary. */
	readonly #hasRegexRedaction: boolean;
	readonly #redactionIncomplete: boolean;
	#matchSourceTrimmed = false;
	/** True when the input is already missing leading bytes from an upstream truncation. */
	readonly #sourceTruncated: boolean;
	#diagnostics = "";

	constructor(options?: OutputSinkOptions) {
		const {
			artifactPath,
			artifactId,
			spillThreshold = DEFAULT_MAX_BYTES,
			headBytes = 0,
			maxColumns = 0,
			onChunk,
			chunkThrottleMs = 0,
			onRawChunk,
			artifactMaxBytes = DEFAULT_ARTIFACT_MAX_BYTES,
			artifactPublisher,
			coalesceSanitize = process.env.PI_OUTPUT_SANITIZE_COALESCE === "1",
			captureProcessedOutput = false,
			view,
			sourceTruncated = false,
			matchSourceBudget,
		} = options ?? {};
		// Managed callers omit artifactPath at the allocation boundary; explicit callers
		// retain the existing pathname-backed streaming contract.
		this.#artifactPath = artifactPath;
		this.#artifactId = artifactId;
		this.#view = view;
		this.#spillThreshold = view?.maxBytes ?? spillThreshold;
		this.#headLimit = view ? 0 : Math.max(0, headBytes);
		this.#maxColumns = Math.max(0, maxColumns);
		this.#onChunk = onChunk;
		this.#onRawChunk = onRawChunk;
		this.#chunkThrottleMs = chunkThrottleMs;
		this.#artifactMaxBytes = Math.max(0, artifactMaxBytes);
		this.#artifactPublisher = artifactPublisher;
		this.#coalesceSanitize = coalesceSanitize;
		this.#captureProcessedOutput = captureProcessedOutput;
		this.#redact = activeOutputRedactor();
		this.#hasRegexRedaction = activeOutputRedactionHasRegex();
		this.#redactionIncomplete = activeOutputRedactionIncomplete();
		this.#plainSecrets = activePlainSecrets();
		this.#columnSecretContextUnsafe =
			this.#plainSecrets !== undefined && plainSecretsExceedContextCap(this.#plainSecrets);
		if (view && (view.match !== undefined || this.#redact !== undefined)) this.#matchSource = new TailChunkQueue();
		this.#sourceTruncated = sourceTruncated;
		if (sourceTruncated && this.#matchSource) this.#matchSourceTrimmed = true;
		this.#plainSecretContextChars = activePlainSecretContextChars();
		this.#matchSourceContextBytes = activePlainSecretContextBytesUncapped();
		this.#matchSourceBudget = matchSourceBudget;
		if (this.#matchSource && this.#matchSourceBudget) {
			this.#matchSourceBudgetRegistered = true;
			this.#matchSourceBudget.register(this);
		}
	}

	setMatchSourceBudgetShare(shareBytes: number): void {
		if (!this.#matchSource) return;
		const next = Math.max(
			0,
			Math.min(MATCH_SOURCE_MAX_BYTES, Math.floor(shareBytes) - this.#matchSourceContextBytes),
		);
		this.#matchSourceLimit = next;
		const cap = next + this.#matchSourceContextBytes;
		if (this.#matchSource.totalBytes > cap) {
			this.#matchSourceTrimmed = true;
			this.#matchSource.trimTo(cap);
		}
	}

	#registerMatchSourceBudget(): void {
		if (this.#matchSourceBudgetRegistered || !this.#matchSource || !this.#matchSourceBudget) return;
		this.#matchSourceBudgetRegistered = true;
		this.#matchSourceBudget.register(this);
	}

	#unregisterMatchSourceBudget(): void {
		if (!this.#matchSourceBudgetRegistered) return;
		this.#matchSourceBudgetRegistered = false;
		this.#matchSourceBudget?.unregister(this);
	}

	#trimMatchSourceToLimit(): string {
		if (!this.#matchSource) return "";
		this.#matchSource.trimTo(this.#matchSourceLimit + this.#matchSourceContextBytes);
		return this.#matchSource.join(true);
	}

	#matchSourceSearchableBytes(retained: string): number {
		return Math.min(this.#matchSourceLimit, Buffer.byteLength(retained, "utf-8"));
	}

	#headText(): string {
		return this.#head;
	}

	#tailText(): string {
		this.#tail.trimTo(this.#spillThreshold);
		return this.#tail.join(true);
	}

	#setTail(text: string, bytes = text.length > 0 ? Buffer.byteLength(text, "utf-8") : 0): void {
		this.#tail.setSingle(text, bytes);
	}

	#appendTail(text: string, bytes: number): void {
		this.#tail.push(text, bytes);
	}

	#appendHead(text: string, bytes: number): void {
		this.#head += text;
		this.#headBytes += bytes;
	}

	#trimTailTo(maxBytes: number): void {
		this.#tail.trimTo(maxBytes);
	}

	/**
	 * Push a chunk of output. Raw bytes are mirrored to artifacts, while the
	 * visible retention windows are selected from the sanitized/column-capped
	 * stream so production-default display matches the historical processed view.
	 */
	// F21: with coalescing enabled, accumulate raw chunks and process them in batches; the default
	// (disabled) path calls #ingest directly and is byte-identical to the historical per-chunk path.
	push(chunk: string): void | Promise<void> {
		this.#throwChunkError();
		if (!this.#coalesceSanitize) this.#ingest(chunk);
		else {
			this.#coalesceBuf += chunk;
			if (this.#coalesceBuf.length >= COALESCE_FLUSH_CHARS) this.#flushCoalesced();
		}
		this.#throwChunkError();
		return this.#file?.sink.settled();
	}

	#throwChunkError(): void {
		if (this.#chunkError) throw this.#chunkError.error;
	}

	#emitChunk(chunk: string): void {
		if (this.#chunkError) return;
		this.#lastChunkTime = Date.now();
		try {
			this.#onChunk?.(chunk);
		} catch (error) {
			// Timer callbacks cannot throw into the producer. Keep the failure sticky
			// until an operation can report it, including after dump's artifact cleanup.
			this.#chunkError = { error };
		}
	}

	#flushPendingChunks(): void {
		if (this.#chunkTimer !== undefined) {
			clearTimeout(this.#chunkTimer);
			this.#chunkTimer = undefined;
		}
		if (this.#pendingChunks.length === 0) return;
		const chunks = this.#pendingChunks;
		this.#pendingChunks = [];
		this.#pendingChunkChars = 0;
		this.#emitChunk(chunks.join(""));
	}

	#queueChunk(chunk: string): void {
		if (!this.#onChunk || this.#chunkError) return;
		const elapsed = Date.now() - this.#lastChunkTime;
		if (this.#chunkThrottleMs <= 0 || (this.#pendingChunks.length === 0 && elapsed >= this.#chunkThrottleMs)) {
			this.#emitChunk(chunk);
			return;
		}
		if (chunk.length > 0) {
			this.#pendingChunks.push(chunk);
			this.#pendingChunkChars += chunk.length;
		}
		if (this.#pendingChunkChars >= CHUNK_FLUSH_CHARS || elapsed >= this.#chunkThrottleMs) {
			this.#flushPendingChunks();
		} else if (this.#pendingChunks.length > 0 && this.#chunkTimer === undefined) {
			this.#chunkTimer = setTimeout(() => this.#flushPendingChunks(), this.#chunkThrottleMs - elapsed);
		}
	}

	/** Process any buffered coalesced chunks as a single batch (F21). */
	#flushCoalesced(): void {
		if (this.#coalesceBuf.length === 0) return;
		const batch = this.#coalesceBuf;
		this.#coalesceBuf = "";
		this.#ingest(batch);
	}

	#ingest(chunk: string): void {
		const rawChunk = chunk;

		// Live callbacks historically observe sanitized, uncapped chunks. The same
		// sanitized text is also the input to visible accounting/retention.
		const sanitizedChunk = sanitizeOutputChunk(rawChunk);

		if (this.#onRawChunk && sanitizedChunk.length > 0) {
			this.#onRawChunk(sanitizedChunk);
		}

		this.#queueChunk(sanitizedChunk);
		if (this.#matchSource && sanitizedChunk.length > 0) {
			this.#registerMatchSourceBudget();
			this.#matchSource.push(sanitizedChunk, Buffer.byteLength(sanitizedChunk, "utf-8"));
			const cap = this.#matchSourceLimit + this.#matchSourceContextBytes;
			if (this.#matchSource.totalBytes > cap) {
				this.#matchSourceTrimmed = true;
				this.#matchSource.trimTo(cap);
			}
		}

		const rawBytes = rawChunk.length > 0 ? Buffer.byteLength(rawChunk, "utf-8") : 0;
		this.#totalBytes += rawBytes;

		let rawNewlines = 0;
		if (rawChunk.length > 0) {
			this.#sawData = true;
			rawNewlines = countNewlines(rawChunk);
			this.#totalLines += rawNewlines;
			this.#endsWithNewline = rawChunk.endsWith(NL);
		}

		// Mirror the original, unsanitized/uncapped bytes. Until the artifact sink is
		// open, keep an independent raw replay prefix because retained head/tail
		// windows are trimmed and cannot reconstruct byte-correct artifacts.
		if (this.#artifactPath && this.#maxColumns === 0) this.#enqueueFileWrite(rawChunk, rawBytes);
		else if (this.#artifactPublisher && this.#maxColumns === 0)
			this.#enqueueTerminalArtifactChunk(rawChunk, rawBytes);

		if (rawBytes === 0) return;

		if (this.#artifactPath && this.#maxColumns > 0) this.#enqueueFileWrite(rawChunk, rawBytes);
		else if (this.#artifactPublisher && this.#maxColumns > 0) this.#enqueueTerminalArtifactChunk(rawChunk, rawBytes);

		if (this.#maxColumns > 0) {
			if (this.#plainSecrets) {
				// Secret-aware cuts can retract text from an earlier line, so retain
				// each line before processing the next one.
				let cursor = 0;
				while (cursor < sanitizedChunk.length) {
					const newline = sanitizedChunk.indexOf(NL, cursor);
					const end = newline === -1 ? sanitizedChunk.length : newline + 1;
					this.#retainVisible(this.#applyColumnCap(sanitizedChunk.slice(cursor, end)));
					cursor = end;
				}
			} else {
				// Batch ordinary output while bounding #applyColumnCap's temporary
				// parts/join allocation for large single callbacks. Retaining each
				// line separately repeats accounting millions of times.
				let cursor = 0;
				while (cursor < sanitizedChunk.length) {
					let end = Math.min(cursor + COLUMN_CAP_BATCH_CHARS, sanitizedChunk.length);
					// UTF-8 byte accounting must not observe a surrogate pair as two
					// replacement characters when a batch boundary lands between them.
					if (end < sanitizedChunk.length) {
						const before = sanitizedChunk.charCodeAt(end - 1);
						const after = sanitizedChunk.charCodeAt(end);
						if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) end--;
					}
					this.#retainVisible(this.#applyColumnCap(sanitizedChunk.slice(cursor, end)));
					cursor = end;
				}
			}
		} else if (sanitizedChunk === rawChunk) {
			this.#retainVisible(sanitizedChunk, rawBytes, rawNewlines);
		} else {
			this.#retainVisible(sanitizedChunk);
		}
		if (this.#columnDroppedBytes > 0) this.#createFileSink();
	}

	#retainVisible(
		visibleChunk: string,
		visibleBytes = visibleChunk.length > 0 ? Buffer.byteLength(visibleChunk, "utf-8") : 0,
		visibleNewlines = visibleChunk.length > 0 ? countNewlines(visibleChunk) : 0,
	): void {
		if (this.#captureProcessedOutput && visibleChunk.length > 0) {
			this.#processedCapture ??= new BoundedChunkAccumulator();
			if (this.#processedCaptureBytes + visibleBytes <= this.#artifactMaxBytes) {
				this.#processedCapture.push(visibleChunk);
				this.#processedCaptureBytes += visibleBytes;
			} else {
				this.#processedCaptureOverflow = true;
			}
		}
		if (visibleChunk.length > 0) {
			this.#processedBytes += visibleBytes;
			this.#processedLines += visibleNewlines;
		}
		if (visibleBytes === 0) return;

		let tailChunk = visibleChunk;
		let tailBytes = visibleBytes;

		if (this.#headLimit > 0 && !this.#headRetentionDisabled && this.#headBytes < this.#headLimit) {
			const room = this.#headLimit - this.#headBytes;
			if (visibleBytes <= room) {
				this.#appendHead(visibleChunk, visibleBytes);
				return;
			}
			const headSlice = truncateHeadBytes(visibleChunk, room);
			this.#headRetentionDisabled = true;
			if (headSlice.bytes > 0) {
				this.#appendHead(headSlice.text, headSlice.bytes);
				tailChunk = visibleChunk.substring(headSlice.text.length);
				tailBytes = visibleBytes - headSlice.bytes;
			}
		}

		this.#pushTail(tailChunk, tailBytes);
	}

	/**
	 * Apply the per-line byte cap to `chunk`, dropping bytes that would push the
	 * current line beyond `#maxColumns`. Emits a single `…` once a line trips the
	 * cap; subsequent bytes are skipped until the next `\n`. State persists
	 * across calls so a long line split across chunks still produces one marker.
	 */

	#applyColumnCap(chunk: string): string {
		if (chunk.length === 0) return chunk;
		const max = this.#maxColumns;
		const parts: string[] = [];
		let cursor = 0;
		while (cursor < chunk.length) {
			const nlIdx = chunk.indexOf(NL, cursor);
			const segEnd = nlIdx === -1 ? chunk.length : nlIdx;
			if (segEnd > cursor) {
				const segment = chunk.substring(cursor, segEnd);
				const segBytes = Buffer.byteLength(segment, "utf-8");
				if (this.#columnEllipsisAdded) {
					// Past the cap; drop until newline.
					this.#columnDroppedBytes += segBytes;
				} else {
					const remaining = max - this.#currentLineBytes;
					if (segBytes <= remaining) {
						parts.push(segment);
						this.#currentLineBytes += segBytes;
						if (this.#plainSecrets) this.#columnLine += segment;
					} else {
						// First overflow on this line: keep what fits, append ellipsis,
						// arm the skip-until-newline flag. With secrets, do not emit a
						// kept-head suffix that is still a prefix of a plain secret, and
						// do not end inside one the whole-string obfuscator must see whole.
						const ellipsisBytes = 3; // "…" in UTF-8
						const secrets = this.#plainSecrets;
						if (secrets && this.#columnSecretContextUnsafe) {
							// A secret longer than the retained context can continue from before
							// the bounded lookbehind; clipping cannot prove the cut is outside it.
							this.#columnSecretClipWithheld = true;
							if (this.#captureProcessedOutput) {
								this.#processedCapture = undefined;
								this.#processedCaptureBytes = 0;
								this.#processedCaptureOverflow = true;
							}
							parts.push(ELLIPSIS);
							this.#columnDroppedBytes += segBytes;
							this.#columnTruncatedLines++;
							this.#columnEllipsisAdded = true;
						} else {
							const headRoom = Math.max(0, remaining - ellipsisBytes);
							let keptBytes = 0;
							let keptText = "";
							if (headRoom > 0) {
								const sliced = truncateHeadBytes(segment, headRoom);
								keptText = sliced.text;
								keptBytes = sliced.bytes;
							}
							let lineBytesReset = false;
							if (secrets && segment.startsWith(keptText)) {
								const prior = this.#columnLine;
								const prefix = this.#columnLineContext + prior;
								const text = prefix + segment;
								const cut = prefix.length + keptText.length;
								let end = cut;
								while (end > 0) {
									const next = Math.min(
										columnHeadEndOutsideSecrets(text, end, secrets),
										columnHeadEndBeforeOpenPrefix(text, end, secrets),
									);
									if (next >= end) break;
									end = next;
								}
								if (end < cut) {
									if (end < prefix.length) {
										this.#retractColumnSuffix(prefix.slice(end));
										if (end < this.#columnLineContext.length) {
											this.#columnLineContext = this.#columnLineContext.slice(0, end);
											this.#columnLine = "";
										} else {
											this.#columnLine = prior.slice(0, end - this.#columnLineContext.length);
										}
										keptText = "";
										keptBytes = 0;
									} else {
										keptText = segment.slice(0, end - prefix.length);
										keptBytes = Buffer.byteLength(keptText, "utf-8");
										this.#columnLine = prior + keptText;
									}
									// columnLine already includes the bytes kept from this segment.
									this.#currentLineBytes = Buffer.byteLength(this.#columnLine, "utf-8");
									lineBytesReset = true;
								} else {
									this.#columnLine = prior + keptText;
								}
							}
							if (keptText.length > 0) parts.push(keptText);
							parts.push(ELLIPSIS);
							this.#columnDroppedBytes += segBytes - keptBytes;
							this.#columnTruncatedLines++;
							this.#currentLineBytes += (lineBytesReset ? 0 : keptBytes) + ellipsisBytes;
							this.#columnEllipsisAdded = true;
						}
					}
				}
			}
			if (nlIdx === -1) break;
			parts.push(NL);
			if (this.#plainSecretContextChars > 0 && !this.#columnEllipsisAdded) {
				const context = this.#columnLineContext + this.#columnLine + NL;
				this.#columnLineContext = context.slice(-this.#plainSecretContextChars);
			} else {
				this.#columnLineContext = "";
			}
			this.#currentLineBytes = 0;
			this.#columnEllipsisAdded = false;
			this.#columnLine = "";
			cursor = nlIdx + 1;
		}
		return parts.join("");
	}

	/** Remove a suffix of previously retained output after a secret-aware cut-back. */
	#retractColumnSuffix(suffix: string): void {
		if (suffix.length === 0) return;
		this.#trimTailTo(this.#spillThreshold);
		const bytes = Buffer.byteLength(suffix, "utf-8");
		const startByte = Math.max(0, this.#processedBytes - bytes);
		const tailBytes = this.#tail.totalBytes;
		const tailStartByte = Math.max(0, this.#processedBytes - tailBytes);
		const keptTailBytes = Math.max(0, Math.min(tailBytes, startByte - tailStartByte));
		if (keptTailBytes < tailBytes) {
			const nextTail = truncateHeadBytes(this.#tailText(), keptTailBytes);
			this.#setTail(nextTail.text, nextTail.bytes);
		}
		if (startByte < this.#headBytes) {
			const nextHead = truncateHeadBytes(this.#head, startByte);
			this.#head = nextHead.text;
			this.#headBytes = nextHead.bytes;
		}
		const retractedBytes = Math.max(0, this.#processedBytes - startByte);
		if (this.#captureProcessedOutput && !this.#processedCaptureOverflow) {
			if (this.#processedCapture?.retractSuffix(suffix)) {
				this.#processedCaptureBytes = Math.max(0, this.#processedCaptureBytes - retractedBytes);
			} else {
				this.#processedCaptureOverflow = true;
			}
		}
		this.#processedBytes = Math.max(0, this.#processedBytes - bytes);
		this.#processedLines = Math.max(0, this.#processedLines - countNewlines(suffix));
		this.#columnDroppedBytes += bytes;
	}

	#willOverflow(dataBytes: number): boolean {
		// Triggers file mirroring as soon as the next chunk would push us over
		// the tail budget (head retention does not change spill-to-artifact).
		return this.#tail.totalBytes + dataBytes > this.#spillThreshold;
	}

	#pushTail(chunk: string, dataBytes: number): void {
		if (dataBytes === 0) return;

		const threshold = this.#spillThreshold;
		const willOverflow = this.#tail.totalBytes + dataBytes > threshold;

		if (!willOverflow) {
			this.#appendTail(chunk, dataBytes);
			return;
		}

		// Overflow: keep only an amortized tail window in memory; exact
		// `threshold` trim happens once we exceed 2× `threshold` or materialize.
		this.#truncated = true;

		if (dataBytes >= threshold) {
			this.#tail.replaceWithDominant(chunk, dataBytes, threshold);
		} else {
			this.#appendTail(chunk, dataBytes);
			this.#tail.amortizeTo(threshold);
		}
	}

	#artifactTruncationNotice(droppedBytes: number): string {
		return formatArtifactTruncationNotice(this.#artifactBytes, droppedBytes);
	}

	#recordArtifactFailure(phase: "create" | "write" | "end", error: unknown): void {
		if (this.#artifactFailureDiagnostic) return;
		const message = (error instanceof Error ? error.message : String(error)).replace(/\s+/gu, " ").trim();
		const normalized = message || "unknown storage error";
		this.#artifactFailureDiagnostic = truncateHeadBytes(
			`${phase}: ${normalized}`,
			ARTIFACT_WRITER_DIAGNOSTIC_MAX_BYTES,
		).text;
	}

	#recordTerminalArtifactDiagnostic(kind: "unavailable" | "failed", error?: unknown): void {
		if (this.#artifactFailureDiagnostic) return;
		const message =
			error === undefined ? "terminal artifact publisher unavailable" : boundArtifactSaveDiagnostic(error);
		this.#artifactFailureDiagnostic = truncateHeadBytes(
			`${kind}: ${message}`,
			ARTIFACT_WRITER_DIAGNOSTIC_MAX_BYTES,
		).text;
	}

	// A failed write may have committed only a prefix, so the replay queue is no longer trustworthy.
	#failArtifact(phase: "create" | "write" | "end", error: unknown, sink?: ArtifactByteSink): void {
		this.#recordArtifactFailure(phase, error);
		this.#artifactFinalizationFailed = true;
		this.#file = undefined;
		this.#fileReady = false;
		this.#pendingFileWrites = undefined;
		this.#pendingFileWriteBytes = 0;
		if (!sink) return;
		try {
			void Promise.resolve(sink.end()).catch(endError => this.#recordArtifactFailure("end", endError));
		} catch (endError) {
			this.#recordArtifactFailure("end", endError);
		}
	}

	#capArtifactChunk(chunk: string, bytes: number): { chunk: string; bytes: number } | null {
		if (bytes === 0) return null;
		// A split UTF-8 code point can leave space after the first omission.
		// Never fill that gap with bytes from a later chunk.
		if (this.#artifactTruncatedBytes > 0 || this.#artifactBytes >= this.#artifactMaxBytes) {
			this.#artifactTruncatedBytes += bytes;
			return null;
		}
		const room = this.#artifactMaxBytes - this.#artifactBytes;
		if (bytes <= room) {
			return { chunk, bytes };
		}
		const kept = truncateHeadBytes(chunk, room);
		this.#artifactTruncatedBytes += bytes - kept.bytes;
		return kept.bytes > 0 ? { chunk: kept.text, bytes: kept.bytes } : null;
	}

	async #writeArtifactTruncationNotice(): Promise<void> {
		if (
			this.#artifactFinalizationFailed ||
			this.#artifactTruncatedBytes <= 0 ||
			this.#artifactTruncationNoticeWritten
		)
			return;
		const notice = this.#artifactTruncationNotice(this.#artifactTruncatedBytes);
		try {
			if (this.#fileReady && this.#file) {
				await this.#file.sink.write(notice);
			} else {
				this.#queuePendingFileWrite(notice, Buffer.byteLength(notice, "utf-8"));
			}
			this.#artifactTruncationNoticeWritten = true;
		} catch (error) {
			this.#failArtifact("write", error, this.#file?.sink);
		}
	}

	#queuePendingFileWrite(chunk: string, bytes = Buffer.byteLength(chunk, "utf-8")): void {
		this.#pendingFileWrites ??= new BoundedChunkAccumulator();
		this.#pendingFileWrites.push(chunk);
		this.#pendingFileWriteBytes += bytes;
	}

	#enqueueFileWrite(chunk: string, bytes: number): void {
		if (this.#artifactFinalizationFailed || this.#finalized) return;
		const capped = this.#capArtifactChunk(chunk, bytes);
		if (!capped) return;
		this.#artifactBytes += capped.bytes;
		if (!this.#fileReady || !this.#file) {
			this.#queuePendingFileWrite(capped.chunk, capped.bytes);
			if (this.#willOverflow(bytes) || this.#pendingFileWriteBytes > this.#spillThreshold) this.#createFileSink();
			return;
		}

		try {
			this.#file.sink.write(capped.chunk);
		} catch (error) {
			this.#failArtifact("write", error, this.#file.sink);
		}
	}

	#enqueueTerminalArtifactChunk(chunk: string, bytes: number): void {
		if (this.#artifactFinalizationFailed || this.#finalized) return;
		const capped = this.#capArtifactChunk(chunk, bytes);
		if (!capped) return;
		this.#artifactBytes += capped.bytes;
		this.#pendingArtifactContent ??= new BoundedChunkAccumulator();
		this.#pendingArtifactContent.push(capped.chunk);
	}

	#createFileSink(): boolean {
		if (this.#finalized || this.#artifactFinalizationFailed) return false;

		if (!this.#artifactPath) return false;
		if (this.#fileReady) return this.#file != null;

		let sink: ArtifactByteSink;
		try {
			sink = openArtifactStaging(this.#artifactPath);
		} catch (error) {
			this.#recordArtifactFailure("create", error);
			return false;
		}
		this.#file = { path: this.#artifactPath, artifactId: this.#artifactId, sink };

		try {
			const pending = this.#pendingFileWrites;
			this.#pendingFileWrites = undefined;
			if (pending) {
				const initial = pending.consume();
				if (initial.length > 0) sink.write(initial);
			}
		} catch (error) {
			this.#failArtifact("write", error, sink);
			return false;
		}

		this.#fileReady = true;
		this.#pendingFileWrites = undefined;
		this.#pendingFileWriteBytes = 0;
		return true;
	}

	#shouldPublishTerminalArtifact(): boolean {
		return (
			this.#artifactPublisher !== undefined &&
			this.#artifactPath === undefined &&
			(this.#truncated || this.#columnDroppedBytes > 0 || this.#artifactTruncatedBytes > 0)
		);
	}

	#hasActiveSecretMasking(): boolean {
		return (
			this.#redactionIncomplete ||
			this.#redact !== undefined ||
			(this.#plainSecrets?.some(secret => secret.length > 0) ?? false)
		);
	}

	#maskArtifactContent(content: string): MaskedArtifactContent {
		if (this.#artifactTruncatedBytes > 0) {
			return {
				status: "failed",
				diagnostic: "artifact withheld because secret-masked artifact would be incomplete",
			};
		}
		const masked = maskSecretsForArtifact(content, this.#redact, this.#plainSecrets, this.#redactionIncomplete);
		if (masked.status === "failed") return masked;
		if (Buffer.byteLength(masked.content, "utf-8") > this.#artifactMaxBytes) {
			return {
				status: "failed",
				diagnostic: "artifact withheld because secret-masked output exceeds the artifact size limit",
			};
		}
		return masked;
	}

	#prepareMaskedFileArtifact(): boolean {
		if (this.#fileReady || this.#file) {
			this.#recordArtifactFailure(
				"create",
				new Error("artifact withheld because secret-masked artifact would be incomplete"),
			);
			this.#artifactFinalizationFailed = true;
			return false;
		}
		const pending = this.#pendingFileWrites;
		const content = pending ? pending.consume() : "";
		this.#pendingFileWrites = undefined;
		this.#pendingFileWriteBytes = 0;
		const masked = this.#maskArtifactContent(content);
		if (masked.status === "failed") {
			this.#recordArtifactFailure("create", new Error(masked.diagnostic));
			this.#artifactFinalizationFailed = true;
			return false;
		}
		const bytes = Buffer.byteLength(masked.content, "utf-8");
		this.#artifactBytes = bytes;
		if (bytes > 0) this.#queuePendingFileWrite(masked.content, bytes);
		return true;
	}

	async #discardFileSink(): Promise<void> {
		const file = this.#file;
		this.#file = undefined;
		this.#fileReady = false;
		this.#pendingFileWrites = undefined;
		this.#pendingFileWriteBytes = 0;
		if (!file) return;
		try {
			await file.sink.discard();
		} catch (error) {
			this.#recordArtifactFailure("end", error);
		}
	}

	// null means no publication was admitted. Unlike a dispatched timeout or
	// failure, a later explicit dump on the same sink may still publish once.
	async #publishTerminalArtifact(): Promise<string | null | undefined> {
		if (
			!this.#shouldPublishTerminalArtifact() ||
			this.#artifactPublishAttempted ||
			this.#artifactFinalizationFailed
		) {
			return this.#publishedArtifactId;
		}
		const pending = this.#pendingArtifactContent;
		const totalBytes = this.#totalBytes;
		const omittedBytes = this.#artifactTruncatedBytes;
		const operation = tryStartArtifactOperation(async () => {
			let content = pending ? pending.consume() : "";
			if (this.#hasActiveSecretMasking()) {
				const masked = this.#maskArtifactContent(content);
				if (masked.status === "failed") return { status: "failed" as const, diagnostic: masked.diagnostic };
				content = masked.content;
			}
			return await this.#artifactPublisher!(content, { totalBytes, omittedBytes });
		}, "publication");
		if (!operation) return null;
		this.#artifactPublishAttempted = true;
		this.#pendingArtifactContent = undefined;
		const timeoutMs = DEFAULT_ARTIFACT_FINALIZATION_TIMEOUT_MS;
		try {
			const outcome = await operation;
			if (outcome.status === "timed-out") {
				this.#recordTerminalArtifactDiagnostic("failed", `terminal publication timed out after ${timeoutMs}ms`);
				this.#artifactFinalizationFailed = true;
				return undefined;
			}
			if (outcome.status === "failed") {
				this.#recordTerminalArtifactDiagnostic("failed", "terminal publication rejected");
				this.#artifactFinalizationFailed = true;
				return undefined;
			}
			const published = outcome.value;
			if (published.status === "unavailable") {
				this.#recordTerminalArtifactDiagnostic("unavailable");
				this.#artifactFinalizationFailed = true;
				return undefined;
			}
			if (published.status === "failed") {
				this.#recordTerminalArtifactDiagnostic("failed", published.diagnostic);
				this.#artifactFinalizationFailed = true;
				return undefined;
			}
			if (published.artifactId.length === 0) {
				this.#recordTerminalArtifactDiagnostic("failed", "storage returned no artifact id");
				this.#artifactFinalizationFailed = true;
				return undefined;
			}
			if (published.omittedBytes !== undefined) {
				if (!Number.isSafeInteger(published.omittedBytes) || published.omittedBytes < 0) {
					this.#recordTerminalArtifactDiagnostic("failed", "publisher returned invalid omitted-byte accounting");
					this.#artifactFinalizationFailed = true;
					return undefined;
				}
				this.#artifactTruncatedBytes += published.omittedBytes;
			}
			this.#publishedArtifactId = published.artifactId;
			this.#finalized = true;
			return this.#publishedArtifactId;
		} catch (error) {
			this.#recordTerminalArtifactDiagnostic("failed", error);
			this.#artifactFinalizationFailed = true;
			return undefined;
		} finally {
			this.#pendingArtifactContent = undefined;
		}
	}

	createInput(): WritableStream<Uint8Array | string> {
		const dec = new TextDecoder("utf-8", { ignoreBOM: true });
		const finalize = () => {
			this.push(dec.decode());
		};
		return new WritableStream({
			write: chunk => this.push(typeof chunk === "string" ? chunk : dec.decode(chunk, { stream: true })),
			close: finalize,
			abort: finalize,
		});
	}

	/**
	 * Replace the in-memory buffer with the given text. Used when an upstream
	 * minimizer rewrites the captured output after the raw bytes have already
	 * been streamed.
	 *
	 * After this call the replacement is authoritative: counters reflect its full
	 * size, the configured head+tail byte windows are retained with UTF-8-safe
	 * boundaries, and future head accumulation is disabled so later `push()` calls
	 * append directly to the tail without reordering the replacement.
	 */
	replace(text: string): void {
		this.#throwChunkError();
		this.#coalesceBuf = "";
		this.#columnLine = "";
		this.#columnLineContext = "";
		this.#columnSecretClipWithheld = false;
		const replacementBytes = Buffer.byteLength(text, "utf-8");
		this.#head = "";
		this.#headBytes = 0;
		this.#setTail("");

		if (this.#headLimit > 0) {
			const head = truncateHeadBytes(text, this.#headLimit);
			this.#appendHead(head.text, head.bytes);
			const tailText = text.substring(head.text.length);
			this.#setTail(tailText, replacementBytes - head.bytes);
		} else {
			this.#setTail(text, replacementBytes);
		}
		this.#trimTailTo(this.#spillThreshold);
		this.#headRetentionDisabled = true;
		this.#totalBytes = replacementBytes;
		this.#processedBytes = replacementBytes;
		this.#totalLines = countNewlines(text);
		this.#processedLines = this.#totalLines;
		this.#sawData = text.length > 0;
		this.#endsWithNewline = text.length > 0 && text.endsWith(NL);
		this.#truncated = replacementBytes > this.#headBytes + this.#tail.totalBytes;
		this.#currentLineBytes = 0;
		this.#columnEllipsisAdded = false;
		this.#columnDroppedBytes = 0;
		this.#columnTruncatedLines = 0;
	}

	/** Processed stream retained only when `captureProcessedOutput` is enabled. */
	peekProcessedOutput(): { text: string; complete: boolean } | undefined {
		if (!this.#captureProcessedOutput) return undefined;
		// Coalesced mode buffers small outputs until dump(); flush first so a snapshot sees the complete stream.
		this.#flushCoalesced();
		return { text: this.#processedCapture?.peek() ?? "", complete: !this.#processedCaptureOverflow };
	}

	/** Add harness text that a view must never filter out or trim. */
	pushDiagnostic(text: string): void {
		if (this.#view) this.#diagnostics += text;
		else this.push(text);
	}

	/** Select the last lines of the retained tail. */
	#selectTail(view: OutputView): SelectedView {
		const tail = this.#tailText();
		const text = view.lines === undefined ? tail : lastLines(tail, view.lines);
		const cutByLines = text.length < tail.length;
		return { text, notice: "", omitted: cutByLines, cutByLines };
	}

	/**
	 * Withhold a view when source truncation may have cut a secret's context: a regex can start
	 * before any retained window boundary, and literal plain-secret redaction cannot match a
	 * value whose missing prefix was already discarded upstream.
	 */
	#withheldSourceSecretNotice(retained: string): string | undefined {
		if (this.#matchSourceTrimmed && this.#hasRegexRedaction) {
			return `[output withheld: a regex secret may continue from before the last ${formatBytes(this.#matchSourceSearchableBytes(retained))} of output]`;
		}
		if (this.#sourceTruncated && this.#plainSecrets !== undefined) {
			return "[output withheld: a plain secret may continue from before the retained output]";
		}
		return undefined;
	}

	/**
	 * Select a view tail from the retained pre-view source and redact it before any line or byte
	 * selection can discard a multiline secret's prefix. If a secret may cross an evicted or
	 * upstream-truncated boundary, fail closed instead of returning possible continuation fragments.
	 */
	#selectRedactedTail(view: OutputView): SelectedView {
		if (!this.#matchSource) return this.#selectTail(view);
		const retained = this.#trimMatchSourceToLimit();
		const withheldNotice = this.#withheldSourceSecretNotice(retained);
		if (withheldNotice) {
			return {
				text: "",
				notice: withheldNotice,
				omitted: true,
				cutByLines: false,
			};
		}
		const redacted = this.#redact ? this.#redact(retained) : retained;
		const selected = view.lines === undefined ? redacted : lastLines(redacted, view.lines);
		const cutByLines = selected.length < redacted.length;
		const columnCapped =
			this.#maxColumns > 0
				? truncateTextWithSecretAwareness(selected, this.#maxColumns, this.#plainSecrets ?? [])
				: { text: selected, wasTruncated: false };
		const text = truncateTailBytes(columnCapped.text, view.maxBytes).text;
		return {
			text,
			notice: "",
			omitted:
				this.#matchSourceTrimmed ||
				cutByLines ||
				columnCapped.wasTruncated ||
				text.length < columnCapped.text.length,
			cutByLines,
		};
	}

	/** Select the requested lines, plus a notice when `match` left the output non-contiguous. */
	#selectView(view: OutputView): SelectedView {
		if (this.#redactionIncomplete) {
			return {
				text: "",
				omitted: true,
				cutByLines: false,
				notice: "[output withheld: secret loading was incomplete, so filtered output is not shown]",
			};
		}
		if (this.#columnSecretClipWithheld) {
			return {
				text: "",
				omitted: true,
				cutByLines: false,
				notice:
					"[output withheld: a configured secret exceeds the retained column-cap context and may have been split]",
			};
		}
		if (view.match === undefined) {
			if (!this.#matchSource) {
				const withheldNotice = this.#withheldSourceSecretNotice("");
				if (withheldNotice) {
					return { text: "", omitted: true, cutByLines: false, notice: withheldNotice };
				}
				return this.#selectTail(view);
			}
			return this.#selectRedactedTail(view);
		}
		if (!this.#matchSource) return this.#selectTail(view);
		const retained = this.#trimMatchSourceToLimit();
		const searchableBytes = this.#matchSourceSearchableBytes(retained);
		const searchableScope = ` in the last ${formatBytes(searchableBytes)} of output`;
		// Redact first: a filter could otherwise return one line of a multiline secret.
		const redacted = this.#redact ? this.#redact(retained) : retained;
		let source = redacted;
		if (this.#matchSourceTrimmed) {
			// Trimming can cut a line in half; a fragment must not match as a line. Drop
			// the context prefix plus the (possibly partial) first line of the window.
			const windowText = truncateTailBytes(retained, this.#matchSourceLimit).text;
			const windowStart = retained.length - windowText.length;
			const firstNewline = windowText.indexOf(NL);
			if (firstNewline === -1) {
				// The whole window is a suffix of one line whose start was evicted.
				source = "";
			} else {
				const dropped = retained.slice(0, windowStart + firstNewline + 1);
				source = sliceAfterNewlines(redacted, countNewlines(dropped));
			}
		}
		const counted = search(source, { pattern: view.match, mode: "count" as never });
		if (counted.error) {
			// The command already ran, so return its tail rather than losing the result.
			const fallback = this.#redact ? this.#selectRedactedTail(view) : this.#selectTail(view);
			return {
				...fallback,
				notice: `[output filter failed: ${counted.error}; showing unfiltered tail]`,
			};
		}
		const total = counted.matchCount;
		const plainSecretMaybeTruncated = this.#sourceTruncated && this.#plainSecrets !== undefined;
		if (this.#matchSourceTrimmed && (this.#hasRegexRedaction || plainSecretMaybeTruncated) && total > 0) {
			const secretKind = this.#hasRegexRedaction ? "a regex secret" : "a plain secret";
			return {
				text: "",
				omitted: true,
				cutByLines: false,
				notice: `[output filter withheld: ${total} matching line${total === 1 ? "" : "s"}${searchableScope}; ${secretKind} may continue from before the window]`,
			};
		}
		// Every retained line costs at least one byte, so this bounds the match objects.
		const keep = Math.min(total, view.lines ?? view.maxBytes, view.maxBytes);
		const matches =
			keep === 0 ? [] : search(source, { pattern: view.match, offset: total - keep, maxCount: keep }).matches;
		// The native search trims trailing whitespace from its display lines. Select the
		// original source lines by line number so a match filter preserves the output.
		const selected = sourceLinesAt(
			source,
			matches.map(match => match.lineNumber),
		);
		const columnCapped =
			this.#maxColumns > 0
				? truncateTextWithSecretAwareness(selected, this.#maxColumns, this.#plainSecrets ?? [])
				: { text: selected, wasTruncated: false };
		const tailTruncated = truncateTail(columnCapped.text, {
			maxBytes: view.maxBytes,
			maxLines: Math.max(1, keep),
		});
		const text = tailTruncated.content;
		const shown = logicalLineCount(text);
		const clipped = columnCapped.wasTruncated || tailTruncated.truncated === true;
		const scope = this.#matchSourceTrimmed ? searchableScope : "";
		const sourceLines = logicalLineCount(source);
		return {
			text,
			omitted: this.#matchSourceTrimmed || shown < sourceLines || clipped,
			cutByLines: false,
			notice: `[output filter: ${total} matching line${total === 1 ? "" : "s"}${scope}${shown < total ? `; showing last ${shown}` : ""}]`,
		};
	}

	/** A separate original-output save owns the raw stream, including any omission accounting. */
	settleOriginalPublication(result: TerminalArtifactPublishResult): void {
		if (this.#artifactPath || this.#artifactPublishAttempted) return;
		this.#artifactPublishAttempted = true;
		this.#pendingArtifactContent = undefined;
		this.#artifactTruncatedBytes = 0;
		if (result.status === "published") {
			this.#publishedArtifactId = result.artifactId;
			this.#artifactTruncatedBytes = result.omittedBytes ?? 0;
			this.#finalized = true;
			return;
		}
		this.#artifactFinalizationFailed = true;
		if (result.status === "unavailable")
			this.#recordTerminalArtifactDiagnostic("unavailable", ORIGINAL_ARTIFACT_UNAVAILABLE);
		else
			this.#recordTerminalArtifactDiagnostic(
				"failed",
				result.diagnostic.replace(/^(?:failed|unavailable):\s*/u, ""),
			);
	}

	/**
	 * Release shared match-source registration and retained buffers when execution fails
	 * before `dump()` (for example shell startup or run rejection). Idempotent; a sink
	 * that already dumped may still be disposed from cleanup paths.
	 */
	dispose(): void {
		this.#unregisterMatchSourceBudget();
		if (this.#chunkTimer !== undefined) {
			clearTimeout(this.#chunkTimer);
			this.#chunkTimer = undefined;
		}
		this.#pendingChunks = [];
		this.#pendingChunkChars = 0;
		this.#coalesceBuf = "";
		this.#matchSource?.clear();
		this.#tail.clear();
		this.#head = "";
		this.#headBytes = 0;
		this.#columnLine = "";
		this.#columnLineContext = "";
		this.#pendingFileWrites = undefined;
		this.#pendingFileWriteBytes = 0;
		this.#pendingArtifactContent = undefined;
		this.#processedCapture = undefined;
	}

	/** Await each dump before pushing more data or requesting another summary. */
	async dump(notice?: string): Promise<OutputSummary> {
		this.#flushCoalesced();
		this.#flushPendingChunks();
		this.#trimTailTo(this.#spillThreshold);
		const noticeLine = notice ? `[${notice}]\n` : "";
		const totalLines = this.#sawData ? this.#totalLines + 1 : 0;
		// Select before publishing: a view that omits output must keep an artifact.
		const view = this.#view ? this.#selectView(this.#view) : undefined;
		this.#unregisterMatchSourceBudget();
		const viewTotalLines = this.#sawData ? this.#totalLines + (this.#endsWithNewline ? 0 : 1) : 0;
		if (view?.omitted) this.#truncated = true;
		if (this.#columnSecretClipWithheld) this.#truncated = true;

		let artifactId: string | undefined;
		let busyDiagnostic: string | undefined;
		if (this.#finalized) {
			artifactId = this.#publishedArtifactId ?? this.#artifactId;
		} else if (!this.#artifactFinalizationFailed) {
			if (this.#artifactPublisher && !this.#artifactPath) {
				const published = await this.#publishTerminalArtifact();
				if (published === null)
					busyDiagnostic = "failed: terminal publication skipped: pending artifact operation limit reached";
				else artifactId = published;
			}
			if (!this.#artifactFinalizationFailed && this.#artifactPath) {
				if (view?.omitted && this.#hasActiveSecretMasking()) {
					if (this.#prepareMaskedFileArtifact()) this.#createFileSink();
				} else if (view?.omitted || this.#artifactTruncatedBytes > 0) {
					this.#createFileSink();
				}
				if (this.#artifactFinalizationFailed) await this.#discardFileSink();
				await this.#writeArtifactTruncationNotice();
				if (!this.#artifactFinalizationFailed && this.#file) {
					try {
						await this.#file.sink.end();
						artifactId = this.#file.artifactId;
						this.#finalized = true;
					} catch (error) {
						this.#recordArtifactFailure(this.#file.sink.writeFailed() ? "write" : "end", error);
						this.#artifactFinalizationFailed = true;
						await this.#discardFileSink();
					}
				}
			}
		}
		if (this.#finalized) {
			// Terminal: the artifact is closed; replay state is no longer needed.
			this.#pendingFileWrites = undefined;
			this.#pendingFileWriteBytes = 0;
			this.#fileReady = false;
			this.#pendingArtifactContent = undefined;
		}
		// Non-finalized dumps (no artifact sink ever opened) keep the raw replay
		// queue so a later post-dump push that spills produces a CUMULATIVE
		// artifact, matching the cumulative visible summary/counters.

		// Compose the visible output from already-processed retention windows.
		const processedTotalLines = this.#sawData ? this.#processedLines + 1 : 0;
		const headText = this.#headText();
		const headBytes = this.#headBytes;
		const headNewlines = headText.length > 0 ? countNewlines(headText) : 0;
		const headLines = headNewlines + (headBytes > 0 && !headText.endsWith("\n") ? 1 : 0);
		const tailBuf = this.#tailText();
		const tailBytes = this.#tail.totalBytes;
		const tailNewlines = tailBuf.length > 0 ? countNewlines(tailBuf) : 0;
		const tailLines = tailBuf.length > 0 ? tailNewlines + 1 : 0;
		const effectiveTotalBytes = this.#processedBytes;

		let body: string;
		let outputBytes: number;
		let outputLines: number;
		let elidedBytes: number | undefined;
		let elidedLines: number | undefined;

		if (headBytes > 0 && effectiveTotalBytes > headBytes + tailBytes) {
			// Middle was elided. Emit both explicit windows, including when they are
			// fragments of one source line (the marker still carries byte evidence).
			elidedBytes = Math.max(0, effectiveTotalBytes - headBytes - tailBytes);
			elidedLines = Math.max(0, processedTotalLines - headLines - tailLines);
			const marker = formatMiddleElisionMarker(elidedLines, elidedBytes);
			const markerBytes = Buffer.byteLength(marker, "utf-8");
			const headSep = headText.endsWith("\n") ? "" : "\n";
			const tailSep = tailBuf.startsWith("\n") ? "" : "\n";
			body = `${headText}${headSep}${marker}${tailSep}${tailBuf}`;
			outputBytes = headBytes + markerBytes + tailBytes + headSep.length + tailSep.length;
			outputLines = headLines + 1 + tailLines;
			this.#truncated = true;
		} else if (headBytes > 0) {
			// Head + tail combine into the full buffered output (no overlap or elision).
			body = `${headText}${tailBuf}`;
			outputBytes = headBytes + tailBytes;
			outputLines = headNewlines + tailNewlines + 1;
		} else {
			body = tailBuf;
			outputBytes = tailBytes;
			outputLines = tailLines;
		}

		if (view) {
			const parts = [view.text, view.notice, this.#diagnostics].filter(part => part.length > 0);
			body = parts.reduce((text, part) => `${text}${text === "" || text.endsWith(NL) ? "" : NL}${part}`, "");
			outputBytes = Buffer.byteLength(view.text, "utf-8");
			outputLines = logicalLineCount(view.text);
		} else if (this.#columnSecretClipWithheld) {
			body =
				"[output withheld: a configured secret exceeds the retained column-cap context and may have been split]";
			outputBytes = Buffer.byteLength(body, "utf-8");
			outputLines = 1;
		}

		if (this.#columnDroppedBytes > 0) this.#truncated = true;
		this.#throwChunkError();
		return {
			output: `${noticeLine}${body}`,
			truncated: this.#truncated,
			totalLines: view ? viewTotalLines : totalLines,
			totalBytes: this.#totalBytes,
			outputLines,
			outputBytes,
			elidedBytes,
			elidedLines,
			columnDroppedBytes: this.#columnDroppedBytes > 0 ? this.#columnDroppedBytes : undefined,
			columnTruncatedLines: this.#columnTruncatedLines > 0 ? this.#columnTruncatedLines : undefined,
			artifactTruncatedBytes: this.#artifactTruncatedBytes > 0 ? this.#artifactTruncatedBytes : undefined,
			artifactFailureDiagnostic: busyDiagnostic ?? this.#artifactFailureDiagnostic,
			artifactId,
			...(this.#view ? { viewBytes: this.#view.maxBytes } : {}),
			...(this.#view?.match !== undefined ? { viewFiltered: true } : {}),
			...(view?.cutByLines ? { viewCutByLines: true } : {}),
		};
	}
}

// =============================================================================
// Truncation notice formatting
// =============================================================================

/**
 * Format a truncation notice for tail-truncated output (bash, python, ssh).
 * Returns empty string if not truncated.
 */
export function formatTailTruncationNotice(
	truncation: TruncationResult,
	options: TailTruncationNoticeOptions = {},
): string {
	if (!truncation.truncated) return "";

	const { fullOutputPath, originalContent, suffix = "" } = options;
	const startLine = truncation.totalLines - (truncation.outputLines ?? truncation.totalLines) + 1;
	const endLine = truncation.totalLines;
	const fullOutputPart = fullOutputPath ? `. Full output: ${fullOutputPath}` : "";

	let notice: string;
	if (truncation.lastLinePartial) {
		let lastLineSizePart = "";
		if (originalContent) {
			const lastNl = originalContent.lastIndexOf(NL);
			const lastLine = lastNl === -1 ? originalContent : originalContent.substring(lastNl + 1);
			lastLineSizePart = ` (line is ${formatBytes(Buffer.byteLength(lastLine, "utf-8"))})`;
		}
		notice = `[Showing last ${formatBytes(truncation.outputBytes ?? truncation.totalBytes)} of line ${endLine}${lastLineSizePart}${fullOutputPart}${suffix}]`;
	} else {
		notice = `[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}${fullOutputPart}${suffix}]`;
	}

	return `\n\n${notice}`;
}

/**
 * Format a truncation notice for head-truncated output (read tool).
 * Returns empty string if not truncated.
 */
export function formatHeadTruncationNotice(
	truncation: TruncationResult,
	options: HeadTruncationNoticeOptions = {},
): string {
	if (!truncation.truncated) return "";

	const startLineDisplay = options.startLine ?? 1;
	const totalFileLines = options.totalFileLines ?? truncation.totalLines;
	const endLineDisplay = startLineDisplay + (truncation.outputLines ?? truncation.totalLines) - 1;
	const nextOffset = endLineDisplay + 1;
	const notice = `[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines}. Use :${nextOffset} to continue]`;
	return `\n\n${notice}`;
}

// =============================================================================
// Streaming tail update helper (shared by bash/ssh tools)
// =============================================================================

/**
 * Build an onChunk handler that appends to a TailBuffer and emits a streaming
 * update (when `onUpdate` is defined) with the buffer's current text.
 */
export function streamTailUpdates<TDetails, TInput = unknown>(
	tailBuffer: TailBuffer,
	onUpdate: AgentToolUpdateCallback<TDetails, TInput> | undefined,
): (chunk: string) => void {
	return chunk => {
		tailBuffer.append(chunk);
		if (onUpdate) {
			onUpdate({
				content: [{ type: "text", text: tailBuffer.text() }],
				details: {} as TDetails,
			});
		}
	};
}
