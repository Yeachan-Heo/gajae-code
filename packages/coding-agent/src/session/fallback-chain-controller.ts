import type { FallbackTriggerClass } from "@gajae-code/ai/utils/fallback-transport";
import { replaceAbsolutePaths } from "@gajae-code/utils/crash-fingerprint";
import { redactCrashSecrets } from "@gajae-code/utils/crash-redaction";
import { sanitizeDisplayLine } from "@gajae-code/utils/sanitize-text";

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
	/**
	 * Credentials this candidate was tried with. Their exact values are withheld from the displayed reason
	 * whatever their shape; never stored on the resulting error.
	 */
	readonly credentials?: readonly string[];
}

const COMPACTION_FAILURE_REASON_MAX_LENGTH = 512;
/** Provider bodies are unbounded; every scan below runs on at most this much input. */
const COMPACTION_FAILURE_SCAN_MAX_LENGTH = 8_192;
/** Credential wording a provider echoes a value after, with or without a delimiter. */
const ECHOED_CREDENTIAL_PATTERN =
	/\b((?:api[\s_-]?key|access[\s_-]?token|refresh[\s_-]?token|token|secret|password|credential|key)s?(?:\s+(?:provided|is|was))?)(["'`]?\s*[:=]?\s*["'`]?)([^\s"'`,;]+)/gi;
/** Function words that follow credential wording in ordinary sentences, never a key value. */
const CREDENTIAL_PROSE_WORDS = new Set([
	"a",
	"an",
	"and",
	"are",
	"at",
	"by",
	"for",
	"from",
	"has",
	"have",
	"in",
	"into",
	"is",
	"missing",
	"not",
	"of",
	"on",
	"or",
	"the",
	"to",
	"via",
	"was",
	"were",
	"with",
]);
/** Non-overlapping runs of token characters; a single pass, no backtracking across runs. */
const TOKEN_RUN_PATTERN = /[A-Za-z0-9_+/=-]+/g;
/**
 * Shortest unlabelled run treated as a credential. 16 is the shortest body any vendor rule in the shared
 * redactor accepts (`sk_live_…{16,}`).
 */
const UNLABELLED_CREDENTIAL_MIN_LENGTH = 16;
const UNLABELLED_CREDENTIAL_PATTERN = new RegExp(
	`(?=[A-Za-z0-9]*[A-Za-z])(?=[A-Za-z0-9]*\\d)[A-Za-z0-9]{${UNLABELLED_CREDENTIAL_MIN_LENGTH},}`,
);
/** Markers left by `redactCrashSecrets` («redacted…») and by the echo/token rules above ([redacted]). */
const CREDENTIAL_WITHHELD = "[credential details withheld]";
const CREDENTIAL_MARKER_PATTERN = /«redacted[^»]*»|\[redacted\]/;

/**
 * A Windows drive or UNC path may contain spaces (`C:\\Users\\First Last\\…`), so no word boundary
 * marks its end, and spaces and commas are valid in it. Fail closed: everything up to the next quote or
 * line break is the path.
 */
const WINDOWS_PATH_PATTERN = /(?:\b[A-Za-z]:|\\\\[^\\\s"'`]+)\\[^"'`\r\n<>|]*/g;
/**
 * POSIX absolute and home paths may contain spaces too (`/opt/Private Workspace/notes.txt`). Same fail-closed
 * rule: a `/` or `~/` that does not continue a word, relative path or URL starts a path that runs to the next
 * quote or line break. `and/or`, `text/plain` and `1/2` continue a word and are left alone.
 */
const POSIX_PATH_PATTERN = /(?<![\w.~/-])~?\/(?=[^\s/"'`])[^"'`\r\n<>|]*/g;
/** `Basic`/`Bearer` scheme values, quoted or not, including colon-bearing `user:password` pairs. */
const AUTH_SCHEME_PATTERN = /\b(basic|bearer)\s+(?:"[^"\r\n]*"?|'[^'\r\n]*'?|`[^`\r\n]*`?|[^\s"'`,;]+)/gi;

function scrubUrlsAndPaths(text: string): string {
	return replaceAbsolutePaths(
		text
			// A JSON-escaped `\/` is a plain `/`; unescaping it first lets the URL and path rules see whole
			// `https://…` and `/dir/with space/…` forms instead of a fragment ending at the backslash.
			.replace(/\\\//g, "/")
			.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>'"\\]+/gi, "[redacted URL]")
			.replace(WINDOWS_PATH_PATTERN, "<path>")
			.replace(POSIX_PATH_PATTERN, "<path>")
			.replace(AUTH_SCHEME_PATTERN, "$1 [redacted]"),
	);
}

function decodeJsonEscapes(text: string): string {
	return text
		.replace(/\\u([0-9a-fA-F]{4})/g, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
		.replace(/\\[nrt]/g, " ")
		.replace(/\\(["/])/g, "$1");
}

/**
 * A candidate failure is an ordinary provider error, usually multi-line or carrying escaped JSON.
 * Scrub credentials, provider URLs and local paths in place and keep the rest of the reason,
 * single-lined and bounded. The auth-broker `cleanReason` is not used here: it drops the whole
 * message on any newline or backslash, which hid every real provider failure (#8216).
 */
export function sanitizeCompactionCandidateFailureMessage(
	message: string,
	credentials: readonly string[] = [],
): string {
	// The credentials the candidate was actually called with are withheld by exact value first: no shape
	// heuristic can tell a custom key (`ABCD-EFGH-IJKL-MNOP`, all letters, short) from ordinary text.
	// Any length: a short key is still a key. A key that also occurs as ordinary text withholds more of the
	// reason than needed (from its first occurrence on), which is the fail-closed direction.
	const withholdKnown = (text: string): string => {
		for (const credential of credentials) if (credential) text = text.replaceAll(credential, "[redacted]");
		return text;
	};
	const scanned = withholdKnown(message.slice(0, COMPACTION_FAILURE_SCAN_MAX_LENGTH));
	// URLs and paths are scrubbed on the raw text first: decoding `\t`/`\n` inside a raw Windows path
	// (`C:\temp\alice`) would otherwise split it before the path scrubber sees it. They are scrubbed
	// again after decoding for forms only the escapes hid (`https:\/\/…`).
	// Structured credentials are redacted on the untouched input, before any rewrite: unescaping `\"`
	// or rewriting an auth scheme, URL or path inside a JSON string value would destroy its string
	// boundary and expose the value's suffix.
	// Every normalization that can rejoin characters happens here, before the credential checks below run
	// again: JSON escapes are decoded (`\u006d` -> `m`), and the text is reduced to one display row with
	// ANSI, controls and every format character (bidi controls, zero-width joiners and spaces) removed, so
	// an echoed key split by one of them is whole again when it is checked.
	const decoded = sanitizeDisplayLine(decodeJsonEscapes(scrubUrlsAndPaths(redactCrashSecrets(scanned)))).replace(
		/\p{Cf}/gu,
		"",
	);
	// Structured credential containers first: the echo rewrite below would otherwise consume their
	// delimiters and hide them from the shared redactor.
	const reason = redactCrashSecrets(scrubUrlsAndPaths(withholdKnown(decoded)))
		.replace(ECHOED_CREDENTIAL_PATTERN, (match, label: string, separator: string, value: string) =>
			// Fail closed: the word after key, secret, password or credential wording is redacted even
			// when short ("Invalid API key foo"), unless it is a sentence function word ("credentials
			// for", "key or"). Bare "token(s)" keeps the shape test so "523041 tokens > 500000" survives.
			// Punctuation alone ("account key. Check …") is sentence structure, not a value.
			/[A-Za-z0-9]/.test(value) &&
			(/[:=]/.test(separator) ||
				/\d/.test(value) ||
				value.length >= 12 ||
				(!/^tokens?$/i.test(label) && !CREDENTIAL_PROSE_WORDS.has(value.toLowerCase())))
				? `${label}${separator}[redacted]`
				: match,
		)
		// Fail closed on free-form echoes of credentials that were not configured for this candidate: an
		// unbroken alphanumeric stretch of UNLABELLED_CREDENTIAL_MIN_LENGTH or more mixing letters and
		// digits is a credential, whatever precedes it. All-letter runs are left alone so error identifiers
		// (`ServiceUnavailableException`) survive; the candidate's own keys are withheld above by value and
		// labelled values by the echo rule, at any shape.
		.replace(TOKEN_RUN_PATTERN, token => (UNLABELLED_CREDENTIAL_PATTERN.test(token) ? "[redacted]" : token));
	// The reason is rendered as one warning row; it was display-sanitized above, so only whitespace folds.
	const display = reason.replace(/[\u0000-\u001f\u007f-\u009f\s]+/gu, " ").trim();
	if (!display) return "Compaction candidate failed.";
	// Fail closed after the first credential: partial in-place redaction has repeatedly let a secret's
	// remainder through when a rewrite moved its boundary (escaped quotes, escaped keys, scheme pairs).
	// Text before the first detected credential is kept; everything from it on is withheld.
	const credentialAt = display.search(CREDENTIAL_MARKER_PATTERN);
	const withheld = credentialAt < 0 ? undefined : display.slice(0, credentialAt).trimEnd();
	const kept = withheld ?? display;
	const suffix = withheld === undefined ? "" : withheld ? ` ${CREDENTIAL_WITHHELD}` : CREDENTIAL_WITHHELD;
	// The display cap covers the withheld form too: the first reason is shown twice in the aggregate.
	const budget = COMPACTION_FAILURE_REASON_MAX_LENGTH - suffix.length;
	return kept.length > budget ? `${kept.slice(0, budget - 3)}...${suffix}` : `${kept}${suffix}`;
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
/**
 * The part of a raw candidate failure that overflow classification may read: the same bounded
 * prefix the display keeps, so an incidental phrase deep in an unbounded proxy body cannot arm the
 * unchanged-request skip.
 */
export function compactionFailureClassificationText(message: string): string {
	return message.slice(0, COMPACTION_FAILURE_REASON_MAX_LENGTH);
}

export class CompactionCandidatesFailedError extends Error {
	override readonly name = "CompactionCandidatesFailedError";
	/** The raw, unsanitized failure of every candidate, for classification only; never display these. */
	readonly failures: readonly CompactionCandidateFailure[];

	constructor(message: string, failures: readonly CompactionCandidateFailure[], options?: ErrorOptions) {
		super(message, options);
		this.failures = failures;
	}
}

export function describeCompactionCandidateFailures(
	failures: readonly CompactionCandidateFailure[],
	lastError: unknown,
): Error {
	if (failures.length === 0)
		return new CompactionCandidatesFailedError(
			"Compaction failed: no candidate failure details available.",
			failures,
			{
				cause: lastError,
			},
		);
	const first = failures[0]!;
	// Every candidate's credentials are withheld from every line: a provider may echo another candidate's key.
	const credentials = failures.flatMap(failure => failure.credentials ?? []);
	const firstMessage = sanitizeCompactionCandidateFailureMessage(first.message, credentials);
	const lines = failures.map(
		failure => `  ${failure.model}: ${sanitizeCompactionCandidateFailureMessage(failure.message, credentials)}`,
	);
	return new CompactionCandidatesFailedError(
		`${firstMessage} (${first.model}); ${failures.length} compaction candidates failed:\n${lines.join("\n")}`,
		failures.map(({ model, message }) => ({ model, message })),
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
