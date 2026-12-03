import type { FallbackTriggerClass } from "@gajae-code/ai/utils/fallback-transport";
import { redactCrashSecrets } from "@gajae-code/utils";

/** Immutable configured fallback intent. Transient attempt state never belongs here. */
export interface ConfiguredFallbackChain {
	role: string;
	entries: readonly string[];
	origin: string;
	identity?: string;
	explicitHead: boolean;
}

export interface FallbackFailure {
	selector: string;
	triggerClass: FallbackTriggerClass;
	reason: string;
}

export type FallbackFailureResult = "retry" | "advance" | "exhausted";

export interface FallbackChainRuntimeState {
	activeIndex: number;
	attemptsUsed: number;
	totalAttemptsUsed: number;
	attemptStarted: boolean;
	restoredEntryIndices: number[];
	tried: FallbackFailure[];
	skips: Array<{ selector: string; reason: string }>;
	exhaustedForTurn: boolean;
}

/**
 * In-memory policy state for one fallback-chain scope. A controller is deliberately
 * not serializable: configured chain intent is durable, current position is not.
 */
export class FallbackChainController {
	readonly chain: ConfiguredFallbackChain;
	readonly maxAttempts: number;
	activeIndex = 0;
	attemptsUsed = 0;
	tried: FallbackFailure[] = [];

	#attemptStarted = false;
	#totalAttemptsUsed = 0;
	#restoredEntryIndices = new Set<number>();
	skips: Array<{ selector: string; reason: string }> = [];
	exhaustedForTurn = false;

	constructor(chain: ConfiguredFallbackChain, maxAttempts: number) {
		if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
			throw new Error("fallback.maxAttempts must be a positive integer");
		}
		this.chain = { ...chain, entries: [...chain.entries] };
		this.maxAttempts = maxAttempts;
		if (this.chain.entries.length === 0) this.exhaustedForTurn = true;
	}

	snapshotRuntimeState(): FallbackChainRuntimeState {
		return {
			activeIndex: this.activeIndex,
			attemptsUsed: this.attemptsUsed,
			totalAttemptsUsed: this.#totalAttemptsUsed,
			attemptStarted: this.#attemptStarted,
			restoredEntryIndices: [...this.#restoredEntryIndices],
			tried: this.tried.map(failure => ({ ...failure })),
			skips: this.skips.map(skip => ({ ...skip })),
			exhaustedForTurn: this.exhaustedForTurn,
		};
	}

	restoreRuntimeState(state: FallbackChainRuntimeState): void {
		this.activeIndex = state.activeIndex;
		this.attemptsUsed = state.attemptsUsed;
		this.#totalAttemptsUsed = state.totalAttemptsUsed;
		this.#attemptStarted = state.attemptStarted;
		this.#restoredEntryIndices = new Set(state.restoredEntryIndices);
		this.tried = state.tried.map(failure => ({ ...failure }));
		this.skips = state.skips.map(skip => ({ ...skip }));
		this.exhaustedForTurn = state.exhaustedForTurn;
	}

	get totalAttemptsUsed(): number {
		return this.#totalAttemptsUsed;
	}

	#maxTotalAttempts(): number {
		return this.maxAttempts * this.chain.entries.length + this.#restoredEntryIndices.size;
	}

	currentSelector(): string | undefined {
		return this.chain.entries[this.activeIndex];
	}

	onResolutionSkip(reason: string): boolean {
		const selector = this.currentSelector();
		if (selector) this.skips.push({ selector, reason });
		return this.advance();
	}

	/** Charge an upstream request at its concrete transport boundary. */
	onAttemptStarted(): void {
		if (!this.currentSelector() || this.exhaustedForTurn) return;
		if (this.#totalAttemptsUsed >= this.#maxTotalAttempts()) {
			this.activeIndex = this.chain.entries.length;
			this.exhaustedForTurn = true;
			return;
		}
		this.attemptsUsed += 1;
		this.#totalAttemptsUsed += 1;
		this.#attemptStarted = true;
	}

	/** Remove the current started request from fallback-policy accounting without erasing prior failures. */
	discardStartedAttempt(): void {
		if (!this.#attemptStarted) return;
		this.attemptsUsed = Math.max(0, this.attemptsUsed - 1);
		this.#totalAttemptsUsed = Math.max(0, this.#totalAttemptsUsed - 1);
		this.#attemptStarted = false;
	}

	/** Start a logically new request with a fresh fallback-chain budget. */
	resetAttemptBudget(): void {
		this.attemptsUsed = 0;
		this.#totalAttemptsUsed = 0;
		this.tried = [];
		this.#restoredEntryIndices.clear();
		this.#attemptStarted = false;
	}

	/** Seed a controller from auth-aware resolution without charging requests. */
	seedResolution(activeIndex: number, skips: Array<{ selector: string; reason: string }>): void {
		this.activeIndex = Math.min(Math.max(0, activeIndex), this.chain.entries.length);
		this.skips = [...skips];
		this.attemptsUsed = 0;
		this.#totalAttemptsUsed = 0;
		this.#restoredEntryIndices.clear();
		this.#attemptStarted = false;
		this.exhaustedForTurn = this.activeIndex >= this.chain.entries.length;
	}

	onAttemptFailure(triggerClass: FallbackTriggerClass, reason: string): FallbackFailureResult {
		const selector = this.currentSelector();
		if (!selector || this.exhaustedForTurn) return "exhausted";
		if (!this.#attemptStarted) {
			this.attemptsUsed += 1;
			this.#totalAttemptsUsed += 1;
		}
		this.#attemptStarted = false;
		this.tried.push({ selector, triggerClass, reason });
		if (this.#totalAttemptsUsed >= this.#maxTotalAttempts()) {
			this.activeIndex = this.chain.entries.length;
			this.exhaustedForTurn = true;
			return "exhausted";
		}
		if (this.attemptsUsed < this.maxAttempts) return "retry";
		return this.advance() ? "advance" : "exhausted";
	}

	/**
	 * Record one bounded escaped-argument exhaustion for the active model and
	 * advance immediately. The discarded wire attempts are intentionally not
	 * provider charges; this single policy charge prevents the same model from
	 * being retried forever while still allowing every eligible fallback model
	 * its own literal-UTF-8 recovery budget.
	 */
	recordEscapedArgumentsFailure(reason: string, advance = true): boolean {
		const selector = this.currentSelector();
		if (!selector || this.exhaustedForTurn) return false;
		this.#attemptStarted = false;
		this.attemptsUsed = this.maxAttempts;
		this.#totalAttemptsUsed += 1;
		this.tried.push({ selector, triggerClass: "unknown", reason });
		return advance ? this.advance() : this.activeIndex + 1 < this.chain.entries.length;
	}

	advance(): boolean {
		if (this.exhaustedForTurn) return false;
		this.activeIndex += 1;
		this.attemptsUsed = 0;
		this.#attemptStarted = false;
		if (this.activeIndex >= this.chain.entries.length) {
			this.exhaustedForTurn = true;
			return false;
		}
		return true;
	}

	/**
	 * Restore the entry that just advanced for one attempt with a rotated credential.
	 * Each non-terminal entry may be restored once, so credential rotation remains
	 * bounded and cannot consume the attempts reserved for downstream entries.
	 */
	restorePreviousEntryForRetry(): boolean {
		const previousIndex = this.activeIndex - 1;
		if (
			previousIndex < 0 ||
			this.exhaustedForTurn ||
			this.#restoredEntryIndices.has(previousIndex) ||
			this.#totalAttemptsUsed >= this.#maxTotalAttempts()
		) {
			return false;
		}
		this.#restoredEntryIndices.add(previousIndex);
		this.activeIndex = previousIndex;
		this.attemptsUsed = this.maxAttempts - 1;
		this.exhaustedForTurn = false;
		this.#attemptStarted = false;
		return true;
	}

	isExhausted(): boolean {
		return this.exhaustedForTurn;
	}

	resetForNewTurn(): void {
		this.resetSticky();
	}

	resetSticky(): void {
		this.activeIndex = 0;
		this.attemptsUsed = 0;
		this.#totalAttemptsUsed = 0;
		this.tried = [];
		this.#restoredEntryIndices.clear();
		this.skips = [];
		this.exhaustedForTurn = this.chain.entries.length === 0;
		this.#attemptStarted = false;
	}
}

export function cappedExponentialWithFullJitter(
	baseDelayMs: number,
	maxDelayMs: number,
	attemptK: number,
	random: () => number = Math.random,
): number {
	const exponential = baseDelayMs * 2 ** Math.max(0, attemptK - 1);
	const cap = maxDelayMs > 0 ? Math.min(exponential, maxDelayMs) : exponential;
	return Math.floor(Math.max(0, cap) * Math.max(0, Math.min(1, random())));
}

/**
 * Legacy auto-compaction retry delay.
 *
 * Unlike managed fallback, this path recovers
 * Retry-After by regex over provider error prose (`#parseRetryAfterMsFromError`),
 * so it follows the documented legacy rule — `retry.maxDelayMs` caps every
 * legacy session retry delay, including provider retry-after hints. Managed
 * fallback ignores these hints when scheduling its attempt-based retries.
 *
 * `maxDelayMs <= 0` means "no cap", matching `cappedExponentialWithFullJitter`.
 * A missing, NaN, or infinite hint collapses to "no usable hint".
 */
export function compactionRetryDelay(
	baseDelayMs: number,
	maxDelayMs: number,
	attempt: number,
	retryAfterMs: number | undefined,
): number {
	const exponential = baseDelayMs * 2 ** Math.max(0, attempt);
	const hint = Number.isFinite(retryAfterMs) ? Math.max(0, retryAfterMs as number) : 0;
	const hinted = Math.max(exponential, hint);
	const bounded = maxDelayMs > 0 ? Math.min(hinted, maxDelayMs) : hinted;
	return Math.max(0, bounded);
}

export interface CompactionCandidateFailure {
	readonly model: string;
	readonly message: string;
}

const COMPACTION_FAILURE_REASON_MAX_LENGTH = 512;
// An unseparated alphanumeric run of 20+ characters, with any prefix such as `sk-proj-`. Model ids
// and dates split into short hyphenated segments and never match.
const ECHOED_CREDENTIAL_PATTERN =
	/\b((?:api[\s_-]?key|access[\s_-]?token|refresh[\s_-]?token|token|secret|password|credential)s?(?:\s+(?:provided|is|was))?\s*[:=]?\s*["'`]?)(?!\[redacted)[A-Za-z0-9_\-.+/=]{12,}/gi;
const OPAQUE_TOKEN_PATTERN = /[A-Za-z0-9_-]*[A-Za-z0-9]{20,}[A-Za-z0-9_+/=-]*/g;

/**
 * A candidate failure is an ordinary provider error, usually multi-line or carrying escaped JSON.
 * Scrub credentials and provider URLs in place and keep the rest of the reason, single-lined and
 * bounded. The auth-broker `cleanReason` is not used here: it drops the whole message on any
 * newline or backslash, which hid every real provider failure (#8216).
 */
export function sanitizeCompactionCandidateFailureMessage(message: string): string {
	const reason = redactCrashSecrets(
		message
			// JSON-escaped slashes (`https:\\/\\/host`) would hide URLs from the scrubbers below.
			.replace(/\\+\//g, "/")
			.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>'"\\]+/gi, "[redacted URL]")
			// A value a provider echoes after credential wording, with or without a delimiter.
			.replace(ECHOED_CREDENTIAL_PATTERN, "$1[redacted]"),
	)
		// Fail closed on free-form echoes ("Invalid API key AIza…"): any long unseparated run that mixes
		// letters and digits is treated as a credential, whatever label precedes it.
		.replace(OPAQUE_TOKEN_PATTERN, token => (/[a-z]/i.test(token) && /\d/.test(token) ? "[redacted]" : token))
		.replace(/[\u0000-\u001f\u007f-\u009f\s]+/gu, " ")
		.trim();
	if (!reason) return "Compaction candidate failed.";
	return reason.length > COMPACTION_FAILURE_REASON_MAX_LENGTH
		? `${reason.slice(0, COMPACTION_FAILURE_REASON_MAX_LENGTH - 3)}...`
		: reason;
}

/**
 * Error for an auto-compaction run whose every candidate failed.
 *
 * The candidate chain starts at the session model and includes only explicitly
 * configured role candidates. The message leads with the first failure (the
 * one the user can act on), then lists every candidate that was tried with its
 * own error. `cause` is the final error so callers that classify by type keep
 * the same object.
 */
/** The display aggregate of every failed compaction candidate; `cause` is the last raw failure. */
export class CompactionCandidatesFailedError extends Error {
	override readonly name = "CompactionCandidatesFailedError";
}

export function describeCompactionCandidateFailures(
	failures: readonly CompactionCandidateFailure[],
	lastError: unknown,
): Error {
	if (failures.length === 0)
		return new CompactionCandidatesFailedError("Compaction failed: no candidate failure details available.", {
			cause: lastError,
		});
	const first = failures[0]!;
	const firstMessage = sanitizeCompactionCandidateFailureMessage(first.message);
	const lines = failures.map(
		failure => `  ${failure.model}: ${sanitizeCompactionCandidateFailureMessage(failure.message)}`,
	);
	return new CompactionCandidatesFailedError(
		`${firstMessage} (${first.model}); ${failures.length} compaction candidates failed:\n${lines.join("\n")}`,
		{ cause: lastError },
	);
}

export function effectiveFallbackDelay(
	baseDelayMs: number,
	maxDelayMs: number,
	attemptK: number,
	random: () => number = Math.random,
): number {
	return cappedExponentialWithFullJitter(baseDelayMs, maxDelayMs, attemptK, random);
}
