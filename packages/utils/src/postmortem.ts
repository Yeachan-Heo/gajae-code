/**
 * Cleanup and postmortem handler utilities.
 *
 * This module provides a system for registering and running cleanup callbacks
 * in response to process exit, signals, or fatal exceptions. It is intended to
 * allow reliably releasing resources or shutting down subprocesses, files, sockets, etc.
 */

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import type * as NodeInspector from "node:inspector";
import * as path from "node:path";
import { isMainThread } from "node:worker_threads";
import {
	BROKEN_PIPE_EXIT_CODE,
	createProcessStderrEpipeClassifier,
	createProcessStdoutEpipeClassifier,
} from "./broken-pipe";
import {
	type CrashFingerprint,
	type CrashFingerprintInput,
	computeCrashFingerprint,
	computeHandledErrorFingerprint,
	formatCrashRecordMarker,
	normalizeCrashMessage,
	selectCrashFrameLines,
} from "./crash-fingerprint";
import type { CrashProvenance } from "./crash-journal";
import { appendCrashEvent, appendFatalCrashEvent, detectCrashProvenance } from "./crash-journal";
import {
	applyRedactions,
	asOriginalText,
	collectCrashRedactionRanges,
	findPrivateKeySpans,
	findUnpairedPrivateKeySpans,
	type MaskedCrashText,
	maskStructured,
	PRIVATE_KEY_REDACTION_MARKER,
	redactCrashSecrets,
} from "./crash-redaction";
import { getCrashEventsPath, getCrashLogPath, getHandledErrorEventsPath, getHandledErrorLogPath } from "./dirs";
import { isDesignedError } from "./error-classification";
import * as logger from "./logger";
import { safeStderrWrite } from "./safe-stderr";

// Cleanup reasons, in order of priority/meaning.
export enum Reason {
	PRE_EXIT = "pre_exit", // Pre-exit phase (not used by default)
	EXIT = "exit", // Normal process exit
	SIGINT = "sigint", // Ctrl-C or SIGINT
	SIGTERM = "sigterm", // SIGTERM
	SIGHUP = "sighup", // SIGHUP
	UNCAUGHT_EXCEPTION = "uncaught_exception", // Fatal exception
	UNHANDLED_REJECTION = "unhandled_rejection", // Unhandled promise rejection
	MANUAL = "manual", // Manual cleanup (not triggered by process)
}

interface CleanupOptions {
	quiet?: boolean;
}

type StdoutWriteCallback = (error?: Error | null) => void;

// Internal list of active cleanup callbacks (in registration order)
const callbackList: ((reason: Reason) => Promise<void> | void)[] = [];
// Tracks cleanup run state (to prevent recursion/reentry issues)
let cleanupStage: "idle" | "running" | "complete" = "idle";
let cleanupPromise: Promise<void> | undefined;
let quietShutdownStarted = false;
let ordinaryFatalStarted = false;
const stdoutEpipeClassifier = createProcessStdoutEpipeClassifier();
const stderrEpipeClassifier = createProcessStderrEpipeClassifier();

function shouldSuppressCleanupLogging(quiet: boolean): boolean {
	return quiet || quietShutdownStarted;
}

/**
 * Internal: runs all registered cleanup callbacks for the given reason.
 * Ensures each callback is invoked at most once. Handles errors and prevents reentrancy.
 *
 * Returns a Promise that settles after all cleanups complete or error out.
 */
function runCleanup(reason: Reason, options: CleanupOptions = {}): Promise<void> {
	const quiet = options.quiet === true;
	switch (cleanupStage) {
		case "idle":
			cleanupStage = "running";
			break;
		case "running":
			// Exit-bound waiters (signals, fatals, quit) legitimately join the
			// in-flight cleanup via `cleanupPromise`; only a genuine manual
			// recursion (a cleanup callback calling cleanup()) is a bug worth a
			// diagnostic.
			if (reason === Reason.MANUAL && !shouldSuppressCleanupLogging(quiet)) {
				logger.error("Cleanup invoked recursively", { stack: new Error().stack });
			}
			return Promise.resolve();
		case "complete":
			return Promise.resolve();
	}

	const { promise, resolve } = Promise.withResolvers<void>();
	cleanupPromise = promise;

	// Call .cleanup() for each callback that is still "armed".
	// Assign the shared completion promise first so synchronous re-entry joins it.
	const promises = callbackList.toReversed().map(callback => {
		return Promise.try(() => callback(reason));
	});

	void Promise.allSettled(promises).then(results => {
		try {
			if (!shouldSuppressCleanupLogging(quiet)) {
				for (const result of results) {
					if (result.status === "rejected") {
						const err = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
						logger.error("Cleanup callback failed", { err, stack: err.stack });
					}
				}
			}
		} finally {
			cleanupStage = "complete";
			resolve();
		}
	});
	return promise;
}

/**
 * Finite cleanup-liveness contract for every exit-bound wait.
 *
 * Governed waits: signal handlers (SIGINT/SIGTERM/SIGHUP), fatal handlers
 * (uncaught exception / unhandled rejection), the quiet stdout-EPIPE exit, and
 * `quit()`. Each waits at most `resolveCleanupDeadlineMs()` for the shared
 * in-flight cleanup before exiting with its own unchanged exit code (130/143/
 * 129, 1 for fatals, BROKEN_PIPE_EXIT_CODE, or quit's `code`).
 *
 * Ungoverned: `cleanup()` (Reason.MANUAL without exit) is caller-owned and
 * unbounded, and Reason.EXIT stays fire-and-forget (exit is imminent).
 *
 * On expiry the stage is forced to "complete" so late re-entries no-op, a
 * single diagnostic goes to stderr and the error log (suppressed during quiet
 * broken-pipe shutdown), and late callback settlement is ignored — rejections
 * were already routed through Promise.allSettled, so none can become unhandled.
 *
 * The deadline defaults to 5000 ms and can be overridden with
 * `GJC_CLEANUP_DEADLINE_MS` (finite values >= 0; anything else falls back to
 * the default). Values above `MAX_CLEANUP_DEADLINE_MS` are lowered to it.
 */
const DEFAULT_CLEANUP_DEADLINE_MS = 5_000;

/**
 * Longest delay setTimeout honors. Bun, like Node, treats any larger delay as 1 ms,
 * so a very long deadline would otherwise expire before cleanup could run.
 */
const MAX_CLEANUP_DEADLINE_MS = 2 ** 31 - 1;

export function resolveCleanupDeadlineMs(): number {
	const raw = process.env.GJC_CLEANUP_DEADLINE_MS;
	if (raw === undefined || raw.trim() === "") return DEFAULT_CLEANUP_DEADLINE_MS;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_CLEANUP_DEADLINE_MS;
	return Math.min(parsed, MAX_CLEANUP_DEADLINE_MS);
}

async function awaitCleanupWithDeadline(reason: Reason, options: CleanupOptions = {}): Promise<void> {
	const pending = cleanupPromise;
	if (!pending || cleanupStage === "complete") return;
	const deadlineMs = resolveCleanupDeadlineMs();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timedOut = await Promise.race([
		pending.then(() => false),
		new Promise<boolean>(resolve => {
			// Deliberately referenced: the timer is also the liveness floor that
			// keeps the process alive until the bounded wait settles, so an
			// otherwise-empty event loop cannot exit 0 underneath a governed wait.
			timer = setTimeout(() => resolve(true), deadlineMs);
		}),
	]);
	if (timer) clearTimeout(timer);
	if (!timedOut) return;
	// Force the terminal stage so late settlement and re-entries are no-ops.
	cleanupStage = "complete";
	if (!shouldSuppressCleanupLogging(options.quiet === true)) {
		const diagnostic = `[postmortem] cleanup deadline (${deadlineMs}ms) expired for ${reason}; exiting without waiting for remaining callbacks.\n`;
		safeStderrWrite(diagnostic);
		logger.error("Cleanup deadline expired", { reason, deadlineMs });
	}
}

async function runCleanupBounded(reason: Reason, options: CleanupOptions = {}): Promise<void> {
	void runCleanup(reason, options);
	await awaitCleanupWithDeadline(reason, options);
}

/**
 * Wrap a process output stream's `write` so every error it produces is marked as a direct
 * write error of that stream before it can escape to `handleFatalError`.
 */
function installDirectWriteClassifier(stream: NodeJS.WriteStream, mark: (error: unknown) => void): void {
	const originalWrite = stream.write.bind(stream);
	const markCallback = (callback: StdoutWriteCallback): StdoutWriteCallback => {
		return error => {
			mark(error);
			callback(error);
		};
	};

	const markedWrite = (
		chunk: string | Uint8Array,
		encoding?: BufferEncoding | StdoutWriteCallback,
		callback?: StdoutWriteCallback,
	): boolean => {
		// Bun 1.4 stopped surfacing a broken stdout pipe as a synchronous throw
		// from `write()`; it now rejects asynchronously (via the write's own
		// callback and an `unhandledRejection`) with an error object that lacks
		// the `fd`/`syscall` fields the fallback attribution path relies on.
		// Always attach an internal callback — even when the caller passed none —
		// so `mark` still runs before that async
		// rejection reaches `handleFatalError`. The synchronous `try/catch` below
		// stays as a fallback for Bun/Node versions that still throw synchronously.
		try {
			if (typeof encoding === "function") return originalWrite(chunk, markCallback(encoding));
			if (callback) {
				return typeof chunk === "string"
					? originalWrite(chunk, encoding, markCallback(callback))
					: originalWrite(chunk, markCallback(callback));
			}
			return typeof chunk === "string"
				? originalWrite(
						chunk,
						encoding,
						markCallback(() => {}),
					)
				: originalWrite(
						chunk,
						markCallback(() => {}),
					);
		} catch (error) {
			mark(error);
			throw error;
		}
	};

	stream.write = markedWrite as typeof stream.write;
}

const UNREADABLE_FIELD = "[unreadable]";
const UNREADABLE_THROWABLE = "[unreadable throwable]";
const ERROR_FIELDS = ["name", "message", "stack"] as const;
type ErrorField = (typeof ERROR_FIELDS)[number];
const CRASH_CONTEXT_FIELDS = new Set([
	"code",
	"errno",
	"syscall",
	"path",
	"dest",
	"address",
	"port",
	"fd",
	"status",
	"statusCode",
	"url",
	"method",
	"phase",
	"reason",
	"exitCode",
	"stderr",
]);
const CRASH_CONTEXT_FIELD_MAX_BYTES = 4 * 1024;
const CRASH_CONTEXT_FIELD_TRUNCATION_MARKER = "… [field truncated]";
const UNDEFINED_FIELD = "[undefined]";

type FieldRead =
	| { readonly kind: "missing" }
	| { readonly kind: "unreadable" }
	| { readonly kind: "value"; readonly value: unknown };

interface CapturedPayload {
	/** Fields masked in full and then cut to the preview bound; the printed payload. */
	readonly masked: string;
}

/** Reads one top-level field exactly once and keeps both its value and refusal state. */
function readField(reason: object, key: string, preserveUndefined = false): FieldRead {
	try {
		const value = (reason as Record<string, unknown>)[key];
		return value === undefined && !preserveUndefined ? { kind: "missing" } : { kind: "value", value };
	} catch {
		return { kind: "unreadable" };
	}
}

function capturedValue(field: FieldRead): unknown {
	if (field.kind === "value") return field.value;
	if (field.kind === "unreadable") return UNREADABLE_FIELD;
	return undefined;
}

function boundedJsonString(value: string): string {
	const serialized = JSON.stringify(value);
	if (Buffer.byteLength(serialized, "utf8") <= CRASH_CONTEXT_FIELD_MAX_BYTES) return serialized;

	let low = 0;
	let high = value.length;
	while (low < high) {
		const midpoint = Math.ceil((low + high) / 2);
		const candidate = JSON.stringify(`${value.slice(0, midpoint)}${CRASH_CONTEXT_FIELD_TRUNCATION_MARKER}`);
		if (Buffer.byteLength(candidate, "utf8") <= CRASH_CONTEXT_FIELD_MAX_BYTES) low = midpoint;
		else high = midpoint - 1;
	}
	let end = low;
	if (end > 0 && /[\uD800-\uDBFF]/.test(value[end - 1] ?? "")) end--;
	return JSON.stringify(`${value.slice(0, end)}${CRASH_CONTEXT_FIELD_TRUNCATION_MARKER}`);
}

/**
 * Capture complete text once, before masking or bounding. Keep strings separate from serialized
 * objects so masking happens before their JSON quoting and preview bounds are applied.
 */
function serializeCapturedValue(value: unknown): { text: string; isString: boolean } {
	if (value === undefined) return { text: UNDEFINED_FIELD, isString: true };
	if (typeof value === "string") return { text: value, isString: true };

	try {
		const serialized = JSON.stringify(value);
		if (typeof serialized !== "string") return { text: String(value), isString: true };
		return { text: serialized, isString: false };
	} catch {
		try {
			return { text: String(value), isString: true };
		} catch {
			return { text: UNREADABLE_FIELD, isString: true };
		}
	}
}

function boundedSerialized(text: string): string {
	return Buffer.byteLength(text, "utf8") <= CRASH_CONTEXT_FIELD_MAX_BYTES ? text : boundedJsonString(text);
}

/**
 * Captures only stable diagnostic context. Each field is classified in full before its preview is
 * cut, and the masked preview is never fed back into a detector; the record's header and stack are
 * classified separately when it is written. Arbitrary request objects and bodies are intentionally
 * excluded: they are large, routinely contain credentials, and add less crash value than
 * transport, process, and lifecycle metadata.
 */
function capturePayload(reason: object): CapturedPayload | undefined {
	let keys: string[];
	try {
		keys = Object.keys(reason);
	} catch {
		return undefined;
	}

	const fields: { key: string; text: string; isString: boolean; start: number }[] = [];
	let offset = 0;
	for (const key of keys) {
		if (!CRASH_CONTEXT_FIELDS.has(key)) continue;
		const captured = serializeCapturedValue(capturedValue(readField(reason, key, true)));
		fields.push({ key, ...captured, start: offset });
		offset += captured.text.length + 1;
	}
	if (fields.length === 0) return undefined;
	// Detect paired keys before a field-local preview can erase their opener. Project the
	// original spans back onto each field so split bodies are masked without losing JSON keys.
	const privateKeys = findPrivateKeySpans(asOriginalText(fields.map(field => field.text).join("\n")));
	const maskedProperties = fields.map(field => {
		const original = asOriginalText(field.text);
		const mappedKeys = privateKeys
			.filter(span => span.start < field.start + field.text.length && span.end > field.start)
			.map(span => ({
				start: Math.max(0, span.start - field.start),
				end: Math.min(field.text.length, span.end - field.start),
			}));
		const masked = applyRedactions(original, [
			...collectCrashRedactionRanges(original, mappedKeys),
			...findUnpairedPrivateKeySpans(original).map(span => ({ ...span, label: PRIVATE_KEY_REDACTION_MARKER })),
		]);
		const preview = field.isString ? boundedJsonString(masked) : boundedSerialized(masked);
		return `${JSON.stringify(field.key)}:${preview}`;
	});
	return { masked: `{${maskedProperties.join(",")}}` };
}

function fieldText(field: FieldRead, fallback: string): string {
	if (field.kind === "unreadable") return UNREADABLE_FIELD;
	if (field.kind !== "value") return fallback;
	try {
		const text = typeof field.value === "string" ? field.value : String(field.value);
		return text || fallback;
	} catch {
		return UNREADABLE_FIELD;
	}
}

/** A throwable reduced to captured text; formatting redacts the header and stack once. */
interface FatalDiagnostic {
	name: string;
	message: string;
	/** True when `message` is captured payload output that was already masked at capture. */
	messageIsMasked?: boolean;
	stack: string;
	/** Captured context, masked in full and cut to the per-field preview bound. */
	payload?: string;
}

/**
 * The single read of an unknown throwable, and the only one this module has.
 *
 * Objects retain the named diagnostic fields independently from the optional
 * allowlisted context payload. Context never replaces a readable identity,
 * message, or stack.
 */
function describeFatal(reason: unknown): FatalDiagnostic {
	try {
		if (typeof reason !== "object" || reason === null) {
			let message: string;
			try {
				message = String(reason);
			} catch {
				message = UNREADABLE_THROWABLE;
			}
			return { name: "Error", message: message || "(no message)", stack: "" };
		}

		const fields: Record<ErrorField, FieldRead> = {
			name: readField(reason, "name"),
			message: readField(reason, "message"),
			stack: readField(reason, "stack"),
		};
		const payload = capturePayload(reason);
		const payloadIsMessage = payload !== undefined && ERROR_FIELDS.every(key => fields[key].kind === "missing");

		const name = fieldText(fields.name, "Error");
		const message = fieldText(fields.message, "(no message)");
		let stack = "";
		if (fields.stack.kind === "unreadable") {
			stack = `${name}: ${message}\n${UNREADABLE_FIELD}`;
		} else if (
			fields.stack.kind === "value" &&
			typeof fields.stack.value === "string" &&
			fields.stack.value.length > 0
		) {
			stack = fields.stack.value.includes("\n") ? fields.stack.value : `${name}: ${message}\n${fields.stack.value}`;
		}

		return {
			name,
			message: payloadIsMessage ? payload.masked : message,
			messageIsMasked: payloadIsMessage ? true : undefined,
			stack,
			payload: payloadIsMessage ? undefined : payload?.masked,
		};
	} catch {
		return { name: "Error", message: UNREADABLE_THROWABLE, stack: "" };
	}
}

/** Rebuild an `Error` for structured logging out of strings that are already safe to read. */
function fatalErrorForLog(fatal: FatalDiagnostic): Error {
	const error = new Error(fatal.message);
	error.name = fatal.name;
	if (fatal.stack) error.stack = fatal.stack;
	return error;
}

// Register signal and error event handlers to trigger cleanup before exit.
// Main thread: full signal handling (SIGINT, SIGTERM, SIGHUP) + exceptions + exit
// Worker thread: exit only (workers use self.addEventListener for exceptions)
let inspectorOpened = false;
let nodeInspectorModule: typeof NodeInspector | undefined;

function getNodeInspector(): typeof NodeInspector {
	nodeInspectorModule ??= require("node:inspector") as typeof NodeInspector;
	return nodeInspectorModule;
}

/**
 * Operator-facing guidance carried by a typed error. A fatal record keeps the
 * raw diagnostic; this is additive so the user learns what to do next instead
 * of only seeing an internal error code.
 */
function operatorGuidance(reason: unknown): string | undefined {
	if (reason === null || typeof reason !== "object") return undefined;
	let value: unknown;
	try {
		value = (reason as { operatorMessage?: unknown }).operatorMessage;
	} catch {
		return undefined;
	}
	if (typeof value !== "string") return undefined;
	const trimmed = redactCrashSecrets(value)
		.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
		.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function formatFatalError(label: string, fatal: FatalDiagnostic): string {
	const stackLines = fatal.stack.split("\n").slice(1);
	const formattedStack = stackLines.length > 0 ? `\n${stackLines.join("\n")}` : "";
	const formattedPayload = fatal.payload ? `\n${fatal.payload}` : "";
	// Redact the entire combined diagnostic in one pass to ensure secrets spanning across
	// message, stack, and payload boundaries are properly masked.
	return boundCrashRecord(
		redactCrashSecrets(`\n[${label}] ${fatal.name}: ${fatal.message}${formattedStack}${formattedPayload}\n`),
	);
}
/** Cap for the durable crash log; it is reset past this so a crash loop cannot fill the disk. */
export const CRASH_LOG_MAX_BYTES = 512 * 1024;
/**
 * Per-record budget so a single oversized error body cannot bypass the file
 * cap: every persisted record is truncated to this many bytes (UTF-8 safe,
 * with a marker) before the append/reset decision.
 */
export const CRASH_RECORD_MAX_BYTES = 64 * 1024;
const CRASH_RECORD_TRUNCATION_MARKER = "\n… [crash record truncated]\n\n";

export { redactCrashSecrets };

/**
 * Bound one record to `maxBytes` without splitting a UTF-8 sequence. Keeps the
 * header (timestamp/label/message) at the front, where the diagnostic value is
 * highest.
 */
function boundCrashRecord(report: string, maxBytes: number = CRASH_RECORD_MAX_BYTES): string {
	if (Buffer.byteLength(report, "utf8") <= maxBytes) return report;
	const bytes = Buffer.from(report, "utf8");
	const budget = maxBytes - Buffer.byteLength(CRASH_RECORD_TRUNCATION_MARKER, "utf8");
	let end = budget;
	// Drop trailing continuation bytes of a truncated multi-byte sequence.
	while (end > 0 && (bytes[end - 1] & 0xc0) === 0x80) end--;
	// Drop the now-incomplete lead byte, if any.
	if (end > 0 && bytes[end - 1] >= 0xc0) end--;
	return bytes.subarray(0, end).toString("utf8") + CRASH_RECORD_TRUNCATION_MARKER;
}

function truncateCrashText(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	const bytes = Buffer.from(text, "utf8");
	let end = Math.min(maxBytes, bytes.length);
	while (end > 0 && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
	return bytes.subarray(0, end).toString("utf8");
}

function boundedMessagePreservingClass(
	message: string,
	targetClass: string,
	maxBytes: number,
	fallback: string,
): string {
	if (maxBytes <= 0) return "";
	const prefix = truncateCrashText(message, maxBytes);
	if (normalizeCrashMessage(prefix, { alreadyMasked: true }) === targetClass) return prefix;
	return fallback;
}

/**
 * Smallest bounded projection of a message that still normalizes to its class.
 *
 * Normalized classes are not always idempotent: a class truncated at the byte
 * cap can end inside an open quoted credential, so re-normalizing the class
 * itself changes it. Search prefixes of the persisted message that preserve
 * the exact target class instead; a prefix ending within the truncation limit
 * does so without changing fingerprint identity.
 */
function minimalClassPreservingMessage(message: string, targetClass: string, maxBytes: number): string | undefined {
	if (maxBytes <= 0) return undefined;
	const targetBytes = Buffer.byteLength(targetClass, "utf8");
	if (
		targetBytes > 0 &&
		targetBytes <= maxBytes &&
		normalizeCrashMessage(targetClass, { alreadyMasked: true }) === targetClass
	)
		return targetClass;
	const bounded = truncateCrashText(message, maxBytes);
	const limit = Buffer.byteLength(bounded, "utf8");
	if (limit === 0) return normalizeCrashMessage("", { alreadyMasked: true }) === targetClass ? "" : undefined;
	for (let size = 1; ; size = Math.min(limit, size * 2)) {
		const prefix = truncateCrashText(bounded, size);
		if (normalizeCrashMessage(prefix, { alreadyMasked: true }) === targetClass) return prefix;
		if (size >= limit) break;
	}
	// When no prefix reproduces a non-idempotent class (for example a class
	// truncated inside an open quoted value), persist the bounded normalized
	// class itself; the marker is recomputed from this stored projection.
	return targetBytes <= maxBytes ? targetClass : undefined;
}

function boundCrashStack(stack: string, maxTextBytes: number): string {
	if (!stack) return "";
	const full = `${stack}\n`;
	if (Buffer.byteLength(full, "utf8") <= maxTextBytes) return full;
	if (maxTextBytes <= 1) return "";
	const selected = selectCrashFrameLines(stack);
	if (selected.length === 0) {
		const lines = stack.split("\n");
		let prefix = "";
		let used = 0;
		for (const line of lines) {
			const lineBytes = Buffer.byteLength(line, "utf8") + 1;
			if (used + lineBytes > maxTextBytes) break;
			prefix += `${line}\n`;
			used += lineBytes;
		}
		return prefix;
	}
	const selectedText = `${selected.map(item => item.line).join("\n")}\n`;
	const selectedBytes = Buffer.byteLength(selectedText, "utf8");
	if (selectedBytes > maxTextBytes) return "";
	const lastSelectedIndex = selected[selected.length - 1]?.index ?? -1;
	const selectedIndexes = new Set(selected.map(item => item.index));
	const lines = stack.split("\n");
	const prefixBudget = maxTextBytes - selectedBytes;
	const prefixLines: string[] = [];
	let used = 0;
	for (let index = 0; index < lastSelectedIndex; index++) {
		if (selectedIndexes.has(index)) continue;
		const line = lines[index] ?? "";
		const lineBytes = Buffer.byteLength(line, "utf8") + 1;
		if (used + lineBytes > prefixBudget) break;
		prefixLines.push(line);
		used += lineBytes;
	}
	const prefix = prefixLines.length > 0 ? `${prefixLines.join("\n")}\n` : "";
	return `${prefix}${selectedText}`;
}

interface BoundedCrashDiagnostic {
	readonly message: string;
	readonly stackText: string;
	readonly payloadText: string;
}

function boundCrashDiagnostic(
	persisted: CrashFingerprintInput,
	payload: string,
	targetMessageClass: string,
	budget: number,
): BoundedCrashDiagnostic | undefined {
	const namePrefixBytes = Buffer.byteLength(`${persisted.name}: `, "utf8");
	const fixedBytes = namePrefixBytes + 1;
	if (fixedBytes >= budget) return undefined;
	const available = budget - fixedBytes;
	const minimalMessage = minimalClassPreservingMessage(persisted.message, targetMessageClass, available);
	if (minimalMessage === undefined) return undefined;
	const minimalMessageBytes = Buffer.byteLength(minimalMessage, "utf8");
	const stackText = boundCrashStack(persisted.stack, available - minimalMessageBytes);
	const usedStack = Buffer.byteLength(stackText, "utf8");
	const message = boundedMessagePreservingClass(
		persisted.message,
		targetMessageClass,
		available - usedStack,
		minimalMessage,
	);
	const usedMessage = Buffer.byteLength(message, "utf8");
	const remaining = available - usedStack - usedMessage;
	let payloadText = "";
	if (payload && remaining > 1) {
		const payloadSlice = truncateCrashText(payload, remaining - 1);
		if (payloadSlice.length > 0) payloadText = `${payloadSlice}\n`;
	}
	return {
		message,
		stackText,
		payloadText,
	};
}

/**
 * Append a fatal-crash record to the dedicated, rotation-immune crash log
 * (`~/.gjc/agent/gjc-crash.log`).
 *
 * The daily logger file is gzip-archived at date rollover by every gjc process
 * independently; that shared-archive race can truncate a day's log to an empty
 * `.gz`, destroying the `logger.error` crash record written here. This
 * append-only file is never rotated, so a crash stays diagnosable regardless.
 *
 * Fully defensive: it never throws (a failing crash writer must not mask the
 * original fatal) and uses synchronous IO so the record lands before
 * `process.exit`. Returns the path written, or `undefined` on failure.
 */
export function recordFatalCrash(label: string, reason: unknown, options: CrashRecordOptions = {}): string | undefined {
	const provenance = detectCrashProvenance();
	const written = writeCrashRecord(label, describeFatal(reason), { ...options, provenance });
	if (!written) return undefined;
	appendFatalCrashEvent(
		{
			kind: "occurrence",
			fingerprint: written.fingerprint.fingerprint,
			fpv: written.fingerprint.version,
			recordId: written.recordId,
			at: written.now.getTime(),
			errorName: written.fingerprint.errorName,
			messageClass: written.fingerprint.messageClass,
			provenance,
		},
		getCrashEventsTarget(written.target, options.path),
	);
	return written.target;
}

/**
 * Classify only process-level harness modes that are explicit and stable.
 * Everything else is product provenance, including source checkouts, CLI
 * invocations, SDK/ACP hosts, and native-loader failures.
 */

const handledErrorFingerprints = new Set<string>();
const HANDLED_ERROR_FINGERPRINT_LIMIT = 256;

export interface HandledErrorRecordOptions {
	/** Override the log target; defaults to `getHandledErrorLogPath()`. */
	readonly path?: string;
	readonly now?: Date;
}

/**
 * Record one handled (non-fatal) error, at most once per fingerprint while it
 * stays hot.
 *
 * A handled error is only useful when its stack establishes a stable identity.
 * The bounded process-local set prevents one retry loop from turning routine
 * failures into disk churn while preserving the fatal crash store's signal.
 * The set is LRU with a hard cap: at saturation the coldest fingerprint is
 * evicted so a long-lived process keeps recording newly seen failure classes
 * instead of going permanently blind past the cap.
 */
export function recordHandledError(
	label: string,
	error: unknown,
	options: HandledErrorRecordOptions = {},
): string | undefined {
	try {
		if (
			!(error instanceof Error) ||
			isDesignedError(error) ||
			typeof error.stack !== "string" ||
			error.stack.length === 0
		)
			return undefined;
		const fatal = describeFatal(error);
		// Persisted fields are already masked; the identity consumes them without detecting again.
		const persisted = persistedCrashInput(fatal);
		const fingerprint = computeHandledErrorFingerprint(persisted, { alreadyMasked: true }).fingerprint;
		if (handledErrorFingerprints.has(fingerprint)) {
			// Still hot: dedupe, but refresh recency so an actively failing class
			// is not the one evicted under pressure.
			handledErrorFingerprints.delete(fingerprint);
			handledErrorFingerprints.add(fingerprint);
			return undefined;
		}
		if (handledErrorFingerprints.size >= HANDLED_ERROR_FINGERPRINT_LIMIT) {
			const coldest = handledErrorFingerprints.values().next().value;
			if (coldest !== undefined) handledErrorFingerprints.delete(coldest);
		}
		handledErrorFingerprints.add(fingerprint);
		const written = writeCrashRecord(label, fatal, {
			path: options.path ?? getHandledErrorLogPath(),
			now: options.now,
			handled: true,
		});
		if (!written) {
			handledErrorFingerprints.delete(fingerprint);
			return undefined;
		}
		appendCrashEvent(
			{
				kind: "occurrence",
				fingerprint: written.fingerprint.fingerprint,
				fpv: written.fingerprint.version,
				recordId: written.recordId,
				at: written.now.getTime(),
				errorName: written.fingerprint.errorName,
				messageClass: written.fingerprint.messageClass,
			},
			getHandledErrorEventsTarget(written.target, options.path),
		);
		return written.target;
	} catch {
		return undefined;
	}
}

/** Reset handled-error process dedupe so isolated tests can exercise repeats. */
export function resetHandledErrorDedupeForTest(): void {
	handledErrorFingerprints.clear();
}

interface CrashRecordOptions {
	path?: string;
	now?: Date;
	provenance?: CrashProvenance;
	handled?: boolean;
}

interface WrittenCrashRecord {
	readonly target: string;
	readonly now: Date;
	readonly fingerprint: CrashFingerprint;
	readonly recordId: string;
}

function getCrashEventsTarget(target: string, configuredPath: string | undefined): string {
	return configuredPath === undefined
		? getCrashEventsPath()
		: path.join(path.dirname(target), path.basename(getCrashEventsPath()));
}

function getHandledErrorEventsTarget(target: string, configuredPath: string | undefined): string {
	return configuredPath === undefined
		? getHandledErrorEventsPath()
		: path.join(path.dirname(target), path.basename(getHandledErrorEventsPath()));
}

/**
 * Redact the whole stack before splitting. Nothing is inserted into the text
 * the redactor sees. When the stack starts with `name: message`, or with a
 * name-only header for an empty message (`Error\n    at …`), and no credential
 * replacement crosses that boundary, only the redacted header is flattened and
 * frame newlines stay. A crossing replacement, or any other shape, flattens
 * the whole redacted stack so the credential is still removed.
 */
function crashLogStack(name: string, message: string, stack: string): string {
	const allControls = /[\u0000-\u001f\u007f-\u009f]/g;
	const frameControls = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g;
	const masked = maskStructured(stack);
	const boundary = headerBoundary(name, message, stack);
	const preserved =
		boundary === undefined || boundary <= 0 || boundary > stack.length
			? undefined
			: flattenAtFrameBoundary(masked, boundary, allControls, frameControls);
	return preserved ?? masked.text.replace(allControls, " ");
}

function headerBoundary(name: string, message: string, stack: string): number | undefined {
	const rawHeader = `${name}: ${message}`;
	if (rawHeader.length > 0 && stack.startsWith(rawHeader)) return rawHeader.length;
	// Bun prints an empty-message Error as `Error\n    at …`, while the stored
	// message is `(no message)`. That prefix is not `name: message`.
	if (message !== "" && message !== "(no message)") return undefined;
	if (name.length === 0) return undefined;
	const newline = stack.indexOf("\n");
	if (newline <= 0) return undefined;
	const first = stack.slice(0, newline).replace(/\r$/, "");
	return first === name ? newline : undefined;
}

/**
 * Flatten the header's control characters while keeping the frame newlines in the tail. The
 * classification already ran over the whole original stack; only the boundary is resolved here.
 * A replacement that crosses the boundary has no clean split, so the caller flattens everything.
 */
function flattenAtFrameBoundary(
	masked: MaskedCrashText,
	boundary: number,
	allControls: RegExp,
	frameControls: RegExp,
): string | undefined {
	let outputBoundary = boundary;
	for (const mask of masked.masks) {
		if (mask.start < boundary && mask.end > boundary) return undefined;
		// A replacement shortens the text by its input span minus the label it prints.
		if (mask.end <= boundary) outputBoundary -= mask.end - mask.start - mask.label.length;
	}
	const head = masked.text.slice(0, outputBoundary).replace(allControls, " ");
	const tail = masked.text.slice(outputBoundary).replace(frameControls, " ");
	return `${head}${tail}`;
}

/** The name, message, and stack strings that the crash log actually stores. */
function persistedCrashInput(fatal: FatalDiagnostic): CrashFingerprintInput {
	// A payload used as the message was masked at capture, so its markers are final.
	const message = fatal.messageIsMasked ? fatal.message : redactCrashSecrets(fatal.message);
	return {
		name: redactCrashSecrets(fatal.name).replace(/[\u0000-\u001f\u007f-\u009f]/g, " "),
		message: message.replace(/[\u0000-\u001f\u007f-\u009f]/g, " "),
		stack: fatal.stack ? crashLogStack(fatal.name, fatal.message, fatal.stack) : "",
	};
}

function writeCrashRecord(
	label: string,
	fatal: FatalDiagnostic,
	options: CrashRecordOptions = {},
): WrittenCrashRecord | undefined {
	try {
		const target = options.path ?? getCrashLogPath();
		const now = options.now ?? new Date();
		const persisted = persistedCrashInput(fatal);
		const payload = fatal.payload ?? "";
		// The marker must match the diagnostic a reader rebuilds from this text. The persisted
		// fields are already masked, so the fingerprint consumes them without re-running detection.
		const preFingerprint = options.handled
			? computeHandledErrorFingerprint(persisted, { alreadyMasked: true })
			: computeCrashFingerprint(persisted, { alreadyMasked: true });
		const recordId = randomBytes(8).toString("hex");
		const markerProbe = formatCrashRecordMarker("0".repeat(32), preFingerprint.version, "0".repeat(recordId.length));
		const markerLineBudget = Buffer.byteLength(`${markerProbe}\n`, "utf8");
		const maxBodyBytes = CRASH_RECORD_MAX_BYTES - markerLineBudget - 1;
		const prefix =
			`${now.toISOString()} pid=${process.pid} ` +
			`[${label}${options.provenance && options.provenance !== "product" ? `;provenance=${options.provenance}` : ""}] `;
		const fullStackText = persisted.stack ? `${persisted.stack}\n` : "";
		const fullPayloadText = payload ? `${payload}\n` : "";
		const fullDiagnostic = `${persisted.name}: ${persisted.message}\n${fullStackText}${fullPayloadText}`;
		let boundedInput: CrashFingerprintInput = persisted;
		let body: string;
		if (Buffer.byteLength(prefix + fullDiagnostic, "utf8") <= maxBodyBytes) {
			body = prefix + fullDiagnostic;
		} else {
			const diagnosticBudget =
				maxBodyBytes -
				Buffer.byteLength(prefix, "utf8") -
				Buffer.byteLength(CRASH_RECORD_TRUNCATION_MARKER, "utf8");
			const bounded = boundCrashDiagnostic(persisted, payload, preFingerprint.messageClass, diagnosticBudget);
			if (bounded) {
				boundedInput = {
					name: persisted.name,
					message: bounded.message,
					stack: bounded.stackText.endsWith("\n") ? bounded.stackText.slice(0, -1) : bounded.stackText,
				};
				body = `${prefix}${persisted.name}: ${bounded.message}\n${bounded.stackText}${bounded.payloadText}${CRASH_RECORD_TRUNCATION_MARKER}`;
			} else {
				body = boundCrashRecord(prefix + fullDiagnostic, maxBodyBytes);
			}
		}
		// The marker must match the diagnostic a reader rebuilds from this text.
		const fingerprint = options.handled
			? computeHandledErrorFingerprint(boundedInput, { alreadyMasked: true })
			: computeCrashFingerprint(boundedInput, { alreadyMasked: true });
		const markerLine = `${formatCrashRecordMarker(fingerprint.fingerprint, fingerprint.version, recordId)}\n`;
		const report = `${body}${markerLine}\n`;
		fs.mkdirSync(path.dirname(target), { recursive: true });
		let existingSize = 0;
		try {
			existingSize = fs.statSync(target).size;
		} catch {}
		// Reset (rather than append) when the file would exceed the cap so the
		// newest crash is always retained without unbounded growth. Every record
		// is individually bounded above, so no single crash can bypass the cap.
		if (existingSize + Buffer.byteLength(report, "utf8") > CRASH_LOG_MAX_BYTES) {
			fs.writeFileSync(target, report, { mode: 0o600 });
		} else {
			fs.appendFileSync(target, report, { mode: 0o600 });
		}
		// A pre-existing file may carry looser permissions; enforce owner-only.
		try {
			fs.chmodSync(target, 0o600);
		} catch {}
		return { target, now, fingerprint, recordId };
	} catch {
		return undefined;
	}
}

async function exitQuietlyForBrokenOutputPipe(reason: Reason): Promise<void> {
	if (ordinaryFatalStarted || quietShutdownStarted) return;
	quietShutdownStarted = true;
	// Set the observable status before cleanup can await or trigger another error.
	process.exitCode = BROKEN_PIPE_EXIT_CODE;
	await runCleanupBounded(reason, { quiet: true });
	// An ordinary fatal that arrived during quiet cleanup takes precedence.
	if (process.exitCode === BROKEN_PIPE_EXIT_CODE) process.exit(BROKEN_PIPE_EXIT_CODE);
}

async function handleFatalError(label: string, reason: unknown, cleanupReason: Reason): Promise<void> {
	// A peer-closed stdout or stderr (e.g. `gjc ... 2>&1 | head`, a closed console on
	// Windows) is a broken output pipe, not a crash (#7790).
	if (
		stdoutEpipeClassifier.isAttributableProcessStdoutEpipe(reason) ||
		stderrEpipeClassifier.isAttributableProcessStderrEpipe(reason)
	) {
		await exitQuietlyForBrokenOutputPipe(cleanupReason);
		return;
	}

	// A distinct ordinary fatal must retain its normal diagnostic and status-1
	// contract, including when it arrives while quiet cleanup is still pending.
	ordinaryFatalStarted = true;
	process.exitCode = 1;
	const fatal = describeFatal(reason);
	// Persist first: the rotation-immune record must land before any
	// best-effort stderr output, so a slow or failing stderr cannot cost the
	// crash record. Cleanup (which may itself hang or fail) runs afterwards.
	const crashLogPath = recordFatalCrash(label, reason);
	safeStderrWrite(formatFatalError(label, fatal));
	const guidance = operatorGuidance(reason);
	if (guidance) safeStderrWrite(`${guidance}\n`);
	if (crashLogPath) safeStderrWrite(`[${label}] crash recorded at ${crashLogPath}\n`);
	if (!quietShutdownStarted) {
		const err = fatalErrorForLog(fatal);
		logger.error(label === "Uncaught Exception" ? "Uncaught exception" : "Unhandled rejection", {
			err,
			stack: err.stack,
		});
	}
	await runCleanupBounded(cleanupReason);
	process.exit(1);
}

if (isMainThread) {
	installDirectWriteClassifier(process.stdout, error =>
		stdoutEpipeClassifier.markDirectProcessStdoutWriteError(error),
	);
	installDirectWriteClassifier(process.stderr, error =>
		stderrEpipeClassifier.markDirectProcessStderrWriteError(error),
	);
	process
		.on("SIGINT", async () => {
			await runCleanupBounded(Reason.SIGINT);
			process.exit(130); // 128 + SIGINT (2)
		})
		.on("SIGUSR1", () => {
			if (inspectorOpened) return;
			inspectorOpened = true;
			const inspector = getNodeInspector();
			inspector.open(undefined, undefined, false);
			const url = inspector.url();
			safeStderrWrite(`Inspector opened: ${url}\n`);
		})
		.on("uncaughtException", async error => {
			await handleFatalError("Uncaught Exception", error, Reason.UNCAUGHT_EXCEPTION);
		})
		.on("unhandledRejection", async reason => {
			await handleFatalError("Unhandled Rejection", reason, Reason.UNHANDLED_REJECTION);
		})
		.on("exit", async () => {
			void runCleanup(Reason.EXIT); // fire and forget (exit imminent)
		})
		.on("SIGTERM", async () => {
			await runCleanupBounded(Reason.SIGTERM);
			process.exit(143); // 128 + SIGTERM (15)
		})
		.on("SIGHUP", async () => {
			await runCleanupBounded(Reason.SIGHUP);
			process.exit(129); // 128 + SIGHUP (1)
		});
} else {
	// Worker thread: only register exit handler for cleanup.
	// DO NOT register uncaughtException/unhandledRejection handlers here -
	// they would swallow errors before the worker's own handlers (self.addEventListener)
	// can report failures back to the parent thread.
	process.on("exit", () => {
		void runCleanup(Reason.EXIT);
	});
}

/**
 * Register a process cleanup callback, to be run on shutdown, signal, or fatal error.
 *
 * Returns a Callback instance that can be used to cancel (unregister) or manually clean up.
 * If register is called after cleanup already began, invokes callback on a microtask.
 */
/**
 * Whether shutdown cleanup has begun for any reason (signal, fatal error, exit or
 * manual cleanup). Signal handlers start it synchronously, so code that runs after
 * a handled termination signal always observes it.
 */
export function cleanupStarted(): boolean {
	return cleanupStage !== "idle";
}

export function register(id: string, callback: (reason: Reason) => void | Promise<void>): () => void {
	let done = false;
	const exec = (reason: Reason) => {
		if (done) return;
		done = true;
		try {
			return callback(reason);
		} catch (error) {
			if (quietShutdownStarted) return;
			const err = error instanceof Error ? error : new Error(String(error));
			logger.error("Cleanup callback failed", { err, id, stack: err.stack });
		}
	};

	const cancel = () => {
		const index = callbackList.indexOf(exec);
		if (index >= 0) {
			callbackList.splice(index, 1);
		}
		done = true;
	};

	if (cleanupStage !== "idle") {
		if (quietShutdownStarted) {
			queueMicrotask(() => {
				void Promise.try(() => exec(Reason.MANUAL)).catch(() => {});
			});
			return () => {
				done = true;
			};
		}
		// If cleanup is already running/completed, warn and run on microtask.
		logger.warn("Cleanup invoked recursively", { id });
		queueMicrotask(() => {
			void Promise.try(() => exec(Reason.MANUAL)).catch(error => {
				const err = error instanceof Error ? error : new Error(String(error));
				logger.error("Cleanup callback failed", { err, id, stack: err.stack });
			});
		});
		return () => {};
	}

	// Register callback as "armed" (active).
	callbackList.push(exec);
	return cancel;
}

/**
 * Runs all cleanup callbacks without exiting.
 * Use this in workers or when you need to clean up but continue execution.
 */
export function cleanup(): Promise<void> {
	return runCleanup(Reason.MANUAL);
}

/**
 * For testing: run cleanup callbacks with a specific reason without exiting.
 * Never use in production code.
 */
export function cleanupWithReasonForTest(reason: Reason): Promise<void> {
	return runCleanup(reason);
}

interface ProcessOutputDrain {
	promise: Promise<void>;
	cancel: () => void;
}

function waitForProcessOutput(stream: NodeJS.WriteStream): ProcessOutputDrain | undefined {
	if (!stream.writable || stream.destroyed || stream.writableFinished) return undefined;

	const { promise, resolve } = Promise.withResolvers<void>();
	let settled = false;
	const finish = (): void => {
		if (settled) return;
		settled = true;
		stream.off("close", finish);
		stream.off("error", finish);
		resolve();
	};

	stream.once("close", finish);
	stream.once("error", finish);
	try {
		stream.end(finish);
	} catch {
		finish();
	}
	return { promise, cancel: finish };
}

async function waitForProcessOutputDrain(): Promise<void> {
	const drains = [waitForProcessOutput(process.stdout), waitForProcessOutput(process.stderr)].filter(
		(drain): drain is ProcessOutputDrain => drain !== undefined,
	);
	if (drains.length === 0) return;

	const { promise: deadline, resolve: resolveDeadline } = Promise.withResolvers<void>();
	const timer = setTimeout(resolveDeadline, 5_000);
	try {
		await Promise.race([Promise.all(drains.map(drain => drain.promise)), deadline]);
	} finally {
		clearTimeout(timer);
		for (const drain of drains) drain.cancel();
	}
}

/**
 * Runs all cleanup callbacks and exits.
 *
 * In main thread: waits for stdout and stderr drain, then calls process.exit().
 * In workers: runs cleanup only (process.exit would kill entire process).
 */
export async function quit(code: number = 0): Promise<void> {
	const cleanupWasRunning = cleanupStage === "running";
	void runCleanup(Reason.MANUAL);
	const completion = cleanupPromise ?? Promise.resolve();

	if (!isMainThread) {
		if (!cleanupWasRunning) await completion;
		return;
	}

	const exitAfterCleanup = async (): Promise<void> => {
		await awaitCleanupWithDeadline(Reason.MANUAL);
		await waitForProcessOutputDrain();
		process.exit(code);
	};

	if (cleanupWasRunning) {
		void exitAfterCleanup();
		return;
	}
	await exitAfterCleanup();
}
