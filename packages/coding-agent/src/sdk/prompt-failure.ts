/**
 * Safe failure shaping shared by SDK transports and reconciliation stores.
 * Provider error text is retained only in the local diagnostic log; wire and
 * persisted reconciliation details expose a fixed redacted message.
 */
import type { ProviderDiagnostic } from "@gajae-code/ai/core";
import { sanitizeProviderDiagnostic } from "@gajae-code/ai/core";
import {
	isLocalModelRefusal,
	MODEL_UNAVAILABLE_CODE,
	MODEL_UNAVAILABLE_RECOVERY_MESSAGE,
	markLocalModelRefusal,
} from "../setup/model-onboarding-guidance";
import type {
	SdkPromptFailureCategory,
	SdkPromptFailurePhase,
	SdkPromptFailureRetryability,
	SdkPromptTerminalOutcome,
} from "./prompt-status";

export const PROMPT_FAILURE_CODE_MAX = 64;
const LOCAL_FAILURE_LOG_MAX = 16_384;

/** Provider failure codes retained across deadline recovery instead of being cleared. */
const PRESERVED_PROVIDER_FAILURE_CODES = new Set([
	"provider_down",
	"provider_unavailable",
	"provider_rejected",
	"upstream_stream_interrupted",
	"argument_validation",
	"execution",
	"upstream_error",
	"transport_reset",
]);

export function isPreservedProviderFailure(code: string | undefined): boolean {
	return code !== undefined && (PRESERVED_PROVIDER_FAILURE_CODES.has(code) || code.startsWith("provider_http_"));
}

export const PROMPT_FAILURE_MESSAGE_SUBMISSION = "Prompt submission failed.";
export const PROMPT_FAILURE_MESSAGE_POST_START_PROVIDER = "Provider failure after execution started.";
export const PROMPT_FAILURE_MESSAGE_POST_START_AGENT = "Agent run failed after execution started.";
export const PROMPT_FAILURE_MESSAGE_DEADLINE = "Prompt deadline exceeded.";

/** Evidence that decides whether a failure happened before or after the run started. */
export interface PromptFailureEvidence {
	startedAt?: number;
	hasActivity?: boolean;
}

/** Start/activity evidence for phase derivation from a reconciliation record. */
export function failureEvidence(record: { startedAt?: number }, hasActivity?: boolean): PromptFailureEvidence {
	return {
		...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
		...(hasActivity === true ? { hasActivity: true } : {}),
	};
}

/**
 * Bounded classifier sets. Only these safe tokens may select a category; any
 * other value (including `undefined`) stays `unknown` instead of guessing, so
 * an unrecognized or provider-invented code cannot masquerade as a known class.
 */
const PROVIDER_TRANSPORT_CODES = new Set([
	"provider_down",
	"provider_unavailable",
	"upstream_stream_interrupted",
	"upstream_error",
	"transport_reset",
	"stream_first_event_timeout",
	"empty_response",
	"server_is_overloaded",
]);
const PROVIDER_REJECTED_CODES = new Set(["provider_rejected", "provider_http_402", "provider_http_429"]);
const AGENT_RUNTIME_CODES = new Set([
	"agent_failed",
	"internal",
	"local_snapshot_failure",
	"local_buffer_overflow",
	"argument_validation",
	"execution",
	"io_error",
	"skill_runtime",
	"escaped_arguments_discarded",
	"prompt_failed",
	"aborted",
]);

/** Whether the run had already started when the failure was recorded. */
export function promptFailurePhase(evidence: PromptFailureEvidence): SdkPromptFailurePhase {
	return evidence.startedAt !== undefined || evidence.hasActivity === true ? "post_start" : "submission";
}

export function isSdkPromptFailurePhase(value: unknown): value is SdkPromptFailurePhase {
	return value === "submission" || value === "post_start";
}

/**
 * Whether a failure record proves a local admission or dispatch refusal rather than a bare
 * `model_unavailable` token: an identity-marked projection, a recorded `localRefusal` flag,
 * an `agent_runtime` classification, or a durable local error row carrying the fixed recovery
 * wording only the new local projection writes. A legacy bare primary `model_unavailable` code
 * (the deferred-deadline recovery promotion) or a provider primary code is no evidence.
 */
export function hasLocalRefusalEvidence(
	record: { code?: unknown; message?: unknown; category?: unknown; localRefusal?: unknown } | undefined,
): boolean {
	if (hasLocalRefusalProvenance(record) || record?.localRefusal === true) return true;
	return record?.code === MODEL_UNAVAILABLE_CODE && record?.message === MODEL_UNAVAILABLE_RECOVERY_MESSAGE;
}

/**
 * Identity- or classification-bound local-refusal evidence for in-memory error paths. Unlike
 * {@link hasLocalRefusalEvidence}, a bare `model_unavailable` token is not enough: only an
 * identity-marked local failure or an already-classified `agent_runtime` outcome qualifies.
 */
export function hasLocalRefusalProvenance(record: { code?: unknown; category?: unknown } | undefined): boolean {
	return isLocalModelRefusal(record) || record?.category === "agent_runtime";
}

/**
 * Allowlisted origin category for a bounded safe classifier + provenance. `model_unavailable` is
 * the local admission refusal (`agent_runtime`) only with `localRefusal` evidence; the token alone
 * stays `unknown`, as any other unrecognized provider code.
 */
export function promptFailureCategory(
	code: string | undefined,
	provenance: "agent_failed" | "deadline",
	localRefusal = false,
): SdkPromptFailureCategory {
	if (provenance === "deadline" || code === "prompt_deadline_exceeded") return "deadline";
	if (code === undefined) return "unknown";
	// The refused request never reached the provider.
	if (code === MODEL_UNAVAILABLE_CODE) return localRefusal ? "agent_runtime" : "unknown";
	if (PROVIDER_TRANSPORT_CODES.has(code) || /^provider_http_5\d\d$/.test(code)) return "provider_transport";
	if (PROVIDER_REJECTED_CODES.has(code) || /^provider_http_4\d\d$/.test(code)) return "provider_rejected";
	if (AGENT_RUNTIME_CODES.has(code)) return "agent_runtime";
	return "unknown";
}

/**
 * Whether the bounded category says an identical re-submission could still
 * succeed. Read off the category alone, so it cannot drift from the sets above.
 *
 * `provider_transport` is the only transient class: every classifier in
 * `PROVIDER_TRANSPORT_CODES` (and the 5xx range) describes the link to the
 * provider failing, never a judgement about the request, so the same bytes may
 * well succeed on a second attempt. That is exactly the class the shipped
 * first-turn gate (`isStartupReadinessFailure`, issue #5574) already treats as
 * re-submittable, so the wire signal and the internal gate stay in agreement.
 *
 * Everything else is terminal for this turn: `provider_rejected` is the provider
 * judging this request (quota, refusal, 4xx) and re-sending it reproduces the
 * rejection; `deadline` means the turn's budget is spent, which a re-submit does
 * not restore; `agent_runtime` is a local fault that re-running the same prompt
 * re-enters. `unknown` stays `unknown` — the module's standing contract is to
 * preserve uncertain attribution rather than guess a recovery for it.
 *
 * This is advisory classification for the caller, not a retry gate: nothing in
 * this repo's retry paths consults it.
 */
export function promptFailureRetryability(category: SdkPromptFailureCategory): SdkPromptFailureRetryability {
	if (category === "provider_transport") return "transient";
	if (category === "unknown") return "unknown";
	return "terminal";
}

/**
 * Whether a value is a safe bounded classifier token — the same rule
 * `sanitizePromptFailure` and `assistantFailureCode` apply before retaining one.
 * Anything else is provider text rather than a classifier and must not be
 * forwarded to a caller.
 */
export function isSafePromptFailureCode(value: unknown): value is string {
	return typeof value === "string" && value.length <= PROMPT_FAILURE_CODE_MAX && /^[A-Za-z0-9._-]+$/.test(value);
}

/**
 * Whether a provider-supplied value may be kept as a classifier: a safe token other than the
 * reserved `model_unavailable`, which only the session's own admission refusal publishes. A
 * provider reporting that spelling must stay a provider failure, never the local recovery.
 */
export function isProviderFailureCode(value: unknown): value is string {
	return isSafePromptFailureCode(value) && value !== MODEL_UNAVAILABLE_CODE;
}

/**
 * Phase- and category-aware safe wording. A post-start failure is never
 * described as a submission rejection; the wording says only what the bounded
 * category actually proves.
 */
export function promptFailureMessage(phase: SdkPromptFailurePhase, category: SdkPromptFailureCategory): string {
	if (category === "deadline") return PROMPT_FAILURE_MESSAGE_DEADLINE;
	if (phase === "submission") return PROMPT_FAILURE_MESSAGE_SUBMISSION;
	if (category === "provider_transport" || category === "provider_rejected")
		return PROMPT_FAILURE_MESSAGE_POST_START_PROVIDER;
	return PROMPT_FAILURE_MESSAGE_POST_START_AGENT;
}

/** Outcome wording for a classifier: a refused model keeps its recovery, every other one its class wording. */
function failedOutcomeMessage(
	code: string | undefined,
	phase: SdkPromptFailurePhase,
	category: SdkPromptFailureCategory,
): string {
	if (code === MODEL_UNAVAILABLE_CODE && category === "agent_runtime") return MODEL_UNAVAILABLE_RECOVERY_MESSAGE;
	return promptFailureMessage(phase, category);
}

/**
 * Recompute `phase`, `category` and `message` for a failed outcome from the
 * bounded classifier plus the record's start/activity evidence. The outcome's
 * recorded category is the local-refusal evidence, so a replayed provider
 * `model_unavailable` keeps its non-local category. Non-failed outcomes pass
 * through untouched. Idempotent.
 */
export function rephaseFailedOutcome(
	outcome: SdkPromptTerminalOutcome,
	evidence: PromptFailureEvidence,
): SdkPromptTerminalOutcome {
	if (outcome.kind !== "failed") return outcome;
	const classifier = outcome.providerCode ?? outcome.code;
	const category = promptFailureCategory(classifier, outcome.provenance, hasLocalRefusalEvidence(outcome));
	const phase = promptFailurePhase(evidence);
	const message = failedOutcomeMessage(classifier, phase, category);
	// A decoded durable outcome may carry a malformed diagnostic, or a valid core
	// with extra keys the sanitizer would drop. Replace it with the canonical
	// object either way: comparing only presence let a valid-core value keep
	// arbitrary extras (and their bytes) all the way to the public result.
	const diagnostic = sanitizeProviderDiagnostic(outcome.providerDiagnostic);
	const diagnosticChanged = !isCanonicalDiagnostic(outcome.providerDiagnostic, diagnostic);
	if (category === outcome.category && phase === outcome.phase && message === outcome.message && !diagnosticChanged)
		return outcome;
	const rephased = { ...outcome, category, phase, message };
	if (diagnostic === undefined) delete rephased.providerDiagnostic;
	else rephased.providerDiagnostic = diagnostic;
	return rephased;
}

/**
 * Primary failure code re-recorded from a failed outcome: its classifier, except that a
 * `model_unavailable` token without local-refusal evidence falls back to the outcome code, so
 * re-recording an older writer's provider failure never forges the local refusal's primary code.
 */
export function failedOutcomePrimaryCode(outcome: Extract<SdkPromptTerminalOutcome, { kind: "failed" }>): string {
	if (outcome.providerCode === MODEL_UNAVAILABLE_CODE && !hasLocalRefusalEvidence(outcome)) return outcome.code;
	return outcome.providerCode ?? outcome.code;
}

/** Build a complete failed outcome from a bounded classifier and evidence. */
export function failedPromptOutcome(input: {
	code: "prompt_failed" | "prompt_deadline_exceeded";
	provenance: "agent_failed" | "deadline";
	providerCode?: string;
	/** {@link hasLocalRefusalEvidence} of the record the classifier was read from. */
	localRefusal?: boolean;
	phase?: SdkPromptFailurePhase;
	evidence: PromptFailureEvidence;
	/** Revalidated here; a malformed value is dropped, never partially kept. */
	providerDiagnostic?: ProviderDiagnostic;
}): Extract<SdkPromptTerminalOutcome, { kind: "failed" }> {
	const classifier = input.providerCode ?? input.code;
	const category = promptFailureCategory(classifier, input.provenance, input.localRefusal);
	const phase = input.phase ?? promptFailurePhase(input.evidence);
	return {
		kind: "failed",
		code: input.code,
		message: failedOutcomeMessage(classifier, phase, category),
		provenance: input.provenance,
		phase,
		category,
		...(input.providerCode !== undefined ? { providerCode: input.providerCode } : {}),
		...(classifier === MODEL_UNAVAILABLE_CODE && category === "agent_runtime" ? { localRefusal: true as const } : {}),
		...providerDiagnosticField(input.providerDiagnostic),
	};
}

/**
 * Whether the stored value is already exactly the canonical diagnostic: same
 * presence, same own keys, same values. An extra key, a changed value or a
 * non-record makes it non-canonical, so callers rewrite it.
 */
function isCanonicalDiagnostic(stored: unknown, canonical: ProviderDiagnostic | undefined): boolean {
	if (canonical === undefined) return stored === undefined;
	if (stored === null || typeof stored !== "object") return false;
	try {
		// Fail closed on anything that is not a plain own-data record: an inherited
		// `toJSON`, a getter, a symbol key or a non-enumerable property can carry a
		// payload that matching keys and values never reveal, and returning the
		// original would publish it verbatim.
		if (Object.getPrototypeOf(stored) !== Object.prototype) return false;
		if (Object.getOwnPropertySymbols(stored).length > 0) return false;
		const storedNames = Object.getOwnPropertyNames(stored);
		const canonicalNames = Object.getOwnPropertyNames(canonical);
		if (storedNames.length !== canonicalNames.length) return false;
		return canonicalNames.every(name => {
			const descriptor = Object.getOwnPropertyDescriptor(stored, name);
			if (!descriptor?.enumerable || !("value" in descriptor)) return false;
			return descriptor.value === (canonical as unknown as Record<string, unknown>)[name];
		});
	} catch {
		return false;
	}
}

/**
 * Public projection of a terminal outcome: a fresh object whose optional
 * diagnostic is re-validated and rebuilt, so a caller that mutates the returned
 * DTO cannot reach stored reconciliation state.
 */
export function publicTerminalOutcome<T extends SdkPromptTerminalOutcome | undefined>(outcome: T): T {
	if (outcome === undefined || outcome.kind !== "failed") return outcome;
	// Remove the stored value FIRST, then re-add only a validated canonical
	// snapshot: spreading an empty validation result over the original left a
	// rejected diagnostic in place, which is exactly the value that must not ship.
	const failed = outcome as Extract<SdkPromptTerminalOutcome, { kind: "failed" }>;
	const projected: Extract<SdkPromptTerminalOutcome, { kind: "failed" }> = { ...failed };
	delete projected.providerDiagnostic;
	const validated = providerDiagnosticField(failed.providerDiagnostic);
	if (validated.providerDiagnostic !== undefined) projected.providerDiagnostic = validated.providerDiagnostic;
	return projected as T;
}

/** `{ providerDiagnostic }` only when the value survives closed revalidation. */
export function providerDiagnosticField(value: unknown): { providerDiagnostic?: ProviderDiagnostic } {
	const providerDiagnostic = sanitizeProviderDiagnostic(value);
	return providerDiagnostic === undefined ? {} : { providerDiagnostic };
}

/**
 * Bounded provider diagnostic carried by an `agent_failed` diagnostic. The
 * value is revalidated here, so neither a legacy record nor a hostile payload
 * can inject an unchecked classification.
 */
export function failureProviderDiagnostic(failure: unknown): ProviderDiagnostic | undefined {
	try {
		const candidate = failure as { providerDiagnostic?: unknown } | undefined;
		return sanitizeProviderDiagnostic(candidate?.providerDiagnostic);
	} catch {
		return undefined;
	}
}

/**
 * Bounded safe classifier read off a terminal assistant message: the provider's
 * own `errorCode`, else the typed transport fact's `providerCode`. Only a
 * provider classifier token is accepted; anything else is dropped rather than forwarded.
 */
export function assistantFailureCode(assistant: unknown): string | undefined {
	try {
		const candidate = assistant as { errorCode?: unknown; transportFailure?: { providerCode?: unknown } } | undefined;
		const direct = candidate?.errorCode;
		if (isProviderFailureCode(direct)) return direct;
		const transport = candidate?.transportFailure?.providerCode;
		if (isProviderFailureCode(transport)) return transport;
		return undefined;
	} catch {
		return undefined;
	}
}

/** True only when a refusal explicitly carries the session's `admitted: false` marker. */
export function refusalNotAdmitted(error: unknown): boolean {
	try {
		return error !== null && typeof error === "object" && (error as { admitted?: unknown }).admitted === false;
	} catch {
		return false;
	}
}

/**
 * Marks a known pre-acceptance host rejection with the explicit non-admission
 * marker without changing its code, message, or class where the error object
 * permits it. Only call this at a host boundary that proves acceptance never
 * committed (for example before the preflight accept callback ran).
 */
export function markRefusalNotAdmitted<T>(error: T): T {
	if (error === null || typeof error !== "object") return error;
	if (refusalNotAdmitted(error)) return error;
	const candidate = error as { code?: unknown; message?: unknown; admitted?: unknown };
	try {
		Object.defineProperty(error, "admitted", {
			value: false,
			enumerable: true,
			configurable: true,
			writable: true,
		});
	} catch {
		// Non-extensible/frozen errors use the wrapper below.
	}
	if (refusalNotAdmitted(error)) return error;
	const message = typeof candidate.message === "string" ? candidate.message : "Prompt submission failed.";
	const code = typeof candidate.code === "string" ? { code: candidate.code } : {};
	return Object.assign(new Error(message, { cause: error }), { ...code, admitted: false as const }) as T;
}

/** Safe-token code capped at 64; arbitrary failure text is never retained. */
export function sanitizePromptFailure(error: unknown): { code: string; message: string } {
	let rawCode = "";
	try {
		const candidate = error as { code?: unknown } | undefined;
		rawCode = typeof candidate?.code === "string" ? candidate.code : "";
	} catch {
		// Untrusted error records may expose throwing accessors.
	}
	// A turn refused because another process holds the session (`SessionHeldError`, code
	// `session_held`) is published as the broker's `live_session`, the code every remote client
	// already reads for a held session, so a prompt record never carries a second spelling of it.
	if (rawCode === "session_held") return { code: "live_session", message: "Prompt submission failed." };
	// A model refused at admission keeps its fixed recovery: choosing the model again is the remedy.
	// Only the session's identity-bound refusal may publish the reserved token; a provider-supplied
	// `model_unavailable` stays a provider failure.
	if (rawCode === MODEL_UNAVAILABLE_CODE) {
		if (isLocalModelRefusal(error)) {
			const localRefusal = { code: rawCode, message: MODEL_UNAVAILABLE_RECOVERY_MESSAGE };
			markLocalModelRefusal(localRefusal);
			return localRefusal;
		}
		return { code: "provider_rejected", message: "Prompt submission failed." };
	}
	const code = rawCode.length <= PROMPT_FAILURE_CODE_MAX && /^[A-Za-z0-9._-]+$/.test(rawCode) ? rawCode : "internal";
	return { code, message: "Prompt submission failed." };
}

/**
 * Durable record projection of a failure cause: the bounded `code`/`message`
 * plus the refusal marker when the failure explicitly proved the submission
 * was never admitted.
 */
export function sanitizePromptFailureRecord(error: unknown): {
	code: string;
	message: string;
	admitted?: false;
} {
	const failure = sanitizeDurablePromptFailure(error);
	return refusalNotAdmitted(error) ? { ...failure, admitted: false } : failure;
}

/**
 * Publication/recovery projection of a failure cause: the existing bounded
 * `code`/`message` exactly as before, plus the validated optional diagnostic
 * when the cause carried one.
 *
 * Kept separate from `sanitizePromptFailure` on purpose: that result is what
 * durable records store as `error`, and widening the persisted failure shape is
 * not part of this contract.
 */
export function publishedPromptFailure(error: unknown): {
	code: string;
	message: string;
	providerDiagnostic?: ProviderDiagnostic;
} {
	const failure = sanitizePromptFailure(error);
	const published = { ...failure, ...providerDiagnosticField(failureProviderDiagnostic(error)) };
	if (isLocalModelRefusal(failure)) markLocalModelRefusal(published);
	return published;
}

/**
 * Sanitize a durable error row. Only a row carrying the new local projection's fixed recovery
 * wording restores the local refusal mark: a legacy bare primary `model_unavailable` code (a
 * provider code promoted by deferred-deadline recovery) stays a provider failure.
 */
export function sanitizeDurablePromptFailure(error: unknown): { code: string; message: string } {
	if (
		typeof error === "object" &&
		error !== null &&
		(error as { code?: unknown }).code === MODEL_UNAVAILABLE_CODE &&
		(error as { message?: unknown }).message === MODEL_UNAVAILABLE_RECOVERY_MESSAGE
	) {
		markLocalModelRefusal(error);
	}
	return sanitizePromptFailure(error);
}

/** Best-effort local diagnostic text that never crosses the SDK boundary. */
export function formatPromptFailureForLocalLog(error: unknown): string {
	try {
		let detail: string;
		if (error instanceof Error) {
			const stack = error.stack;
			detail = typeof stack === "string" ? stack : error.message;
		} else if (typeof error === "string") detail = error;
		else if (error !== null && typeof error === "object") {
			const candidate = error as { code?: unknown; message?: unknown };
			const code = typeof candidate.code === "string" ? candidate.code : undefined;
			const message = typeof candidate.message === "string" ? candidate.message : undefined;
			detail =
				[code, message].filter((value): value is string => value !== undefined).join(": ") ||
				"<object prompt failure>";
		} else detail = String(error);
		return detail.length <= LOCAL_FAILURE_LOG_MAX ? detail : `${detail.slice(0, LOCAL_FAILURE_LOG_MAX)}…`;
	} catch {
		return "<unserializable prompt failure>";
	}
}
