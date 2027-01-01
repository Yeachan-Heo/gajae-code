import type { EndpointConfiguration } from "@gajae-code/utils";
import { appendUrlPath, isOpenAIHostBaseUrl, resolveOpenAIProviderBaseUrl } from "./providers/openai-base-url";
import { resolveOpenGatewayProviderBaseUrl } from "./providers/opengateway-base-url";
import { getEnvApiKey } from "./stream";
import type { FetchImpl } from "./types";

export type DecisionBackend = "openai" | "typesafe" | "opengateway";

export type DecisionChoiceValue = string | boolean;

export interface DecisionChoiceOption {
	readonly value: DecisionChoiceValue;
	readonly description?: string;
}

export type DecisionScoreLevel = string | { readonly label: string; readonly description?: string };

export interface DecisionPredicateQuestion {
	readonly type: "predicate";
	readonly name: string;
	readonly instructions: string;
}

export interface DecisionChoiceQuestion {
	readonly type: "choice";
	readonly name: string;
	readonly instructions: string;
	readonly choices: readonly DecisionChoiceOption[];
}

export interface DecisionScoreQuestion {
	readonly type: "score";
	readonly name: string;
	readonly instructions: string;
	readonly levels: readonly DecisionScoreLevel[];
}

export type DecisionQuestion = DecisionPredicateQuestion | DecisionChoiceQuestion | DecisionScoreQuestion;

export type DecisionJsonPrimitive = string | number | boolean | null;

export interface DecisionJsonObject {
	readonly [key: string]: DecisionJsonValue;
}

export type DecisionJsonArray = readonly DecisionJsonValue[];

export type DecisionJsonValue = DecisionJsonPrimitive | DecisionJsonObject | DecisionJsonArray;

/** Evidence evaluated by every question. It leaves the machine when a request is sent. */
export type DecisionEvidence = string | DecisionJsonObject | DecisionJsonArray;

export interface DecisionRequest {
	/** Evidence evaluated by every question. It leaves the machine when a request is sent. */
	readonly evidence: DecisionEvidence;
	readonly questions: readonly DecisionQuestion[];
}

export interface DecisionChoiceProbability {
	readonly value: DecisionChoiceValue;
	readonly probability: number;
}

export interface DecisionScoreProbability {
	readonly value: number;
	readonly label: string;
	readonly probability: number;
}

export type DecisionAnswer =
	| { readonly type: "predicate"; readonly name: string; readonly probability: number }
	| {
			readonly type: "choice";
			readonly name: string;
			readonly choice: DecisionChoiceValue;
			readonly confidence: number;
			readonly probabilities: readonly DecisionChoiceProbability[];
	  }
	| {
			readonly type: "score";
			readonly name: string;
			readonly score: number;
			readonly confidence: number;
			readonly probabilities: readonly DecisionScoreProbability[];
	  }
	| { readonly type: "refusal"; readonly name: string };

export interface DecisionUsage {
	readonly inputTokens?: number;
	readonly outputTokens?: number;
	readonly totalTokens?: number;
	readonly cachedInputTokens?: number;
}

export type DecisionErrorCode =
	| "invalid_configuration"
	| "invalid_request"
	| "unsupported_question"
	| "redaction_failed"
	| "credential_unavailable"
	| "unsupported_credential"
	| "aborted"
	| "timeout"
	| "redirect_refused"
	| "transport_error"
	| "http_error"
	| "auth_401"
	| "auth_403"
	| "response_too_large"
	| "invalid_json"
	| "invalid_response"
	| "invalid_probability"
	| "missing_answer"
	| "duplicate_answer"
	| "unknown_answer"
	| "model_mismatch";

export interface DecisionError {
	readonly code: DecisionErrorCode;
	readonly message: string;
	readonly status?: number;
}

export type DecisionResult =
	| {
			readonly ok: true;
			readonly answers: readonly DecisionAnswer[];
			readonly usage: DecisionUsage;
			readonly model: string;
	  }
	| { readonly ok: false; readonly error: DecisionError };

export interface DecisionCredentialStore {
	getApiKey(
		provider: string,
		sessionId?: string,
		options?: { readonly signal?: AbortSignal; readonly baseUrl?: string },
	): Promise<string | undefined>;
	captureOAuthCredential<T>(resolve: () => Promise<T>): Promise<{ result: T; credential?: unknown }>;
}

/**
 * Options for {@link DecisionClient}. The client has no credential store of its own:
 * provide `apiKey`, an existing `authStorage`, or rely on the provider's environment name.
 */
export interface DecisionClientOptions {
	readonly backend: DecisionBackend;
	readonly model?: string;
	readonly baseUrl?: string;
	readonly apiKey?: string;
	readonly authStorage?: DecisionCredentialStore;
	readonly credentialSessionId?: string;
	readonly endpointConfiguration?: EndpointConfiguration;
	readonly fetch?: FetchImpl;
	readonly timeoutMs?: number;
	readonly maxResponseBytes?: number;
	/**
	 * Maximum questions sent in one request. Defaults to 400 for OpenAI's default
	 * api.openai.com endpoint, 64 for OpenGateway and unknown custom OpenAI-compatible
	 * endpoints, and no count limit for TypeSafe. Callers may lower it; for an unknown
	 * custom endpoint they may set an asserted limit up to 400. Values above OpenAI's 400
	 * or OpenGateway's 64 maximum, or invalid values, fail configuration.
	 */
	readonly maxQuestionsPerRequest?: number;
	/** Applied to every outbound caller-supplied string before batching or serialization. */
	readonly redact?: (text: string) => string;
}

export interface DecisionCallOptions {
	readonly signal?: AbortSignal;
}

export const OPENAI_DEFAULT_MODEL = "gpt-6-luna";
export const TYPESAFE_DEFAULT_MODEL = "jev-latest";
export const OPEN_GATEWAY_DEFAULT_MODEL = "sionic-ai/decider-4b";
const TYPESAFE_DEFAULT_BASE_URL = "https://api.typesafe.ai";
const OPENAI_MAX_QUESTIONS = 400;
const OPEN_GATEWAY_MAX_QUESTIONS = 64;
const UNKNOWN_ENDPOINT_MAX_QUESTIONS = 64;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_TIMEOUT_MS = 600_000;

const ERROR_MESSAGES: Readonly<Record<DecisionErrorCode, string>> = {
	invalid_configuration: "Invalid decision client configuration.",
	invalid_request: "Invalid decision request.",
	unsupported_question: "The selected backend does not support this question.",
	redaction_failed: "The redaction callback failed or produced an unusable value.",
	credential_unavailable: "No usable API key is available for the selected backend.",
	unsupported_credential: "OAuth credentials are not supported for decision requests.",
	aborted: "The decision request was aborted.",
	timeout: "The decision request timed out.",
	redirect_refused: "Decision requests do not follow redirects.",
	transport_error: "The decision request failed before receiving a response.",
	http_error: "The decision backend returned an unsuccessful HTTP status.",
	auth_401: "The decision backend rejected the API key.",
	auth_403: "The decision backend refused the API key.",
	response_too_large: "The decision backend response exceeded the size limit.",
	invalid_json: "The decision backend response was not valid JSON.",
	invalid_response: "The decision backend response was malformed.",
	invalid_probability: "The decision backend returned an invalid probability.",
	missing_answer: "The decision backend omitted an answer.",
	duplicate_answer: "The decision backend returned a duplicate answer.",
	unknown_answer: "The decision backend returned an answer for an unknown question.",
	model_mismatch: "The decision backend reported different models across batches.",
};

type DecisionFailure = { readonly ok: false; readonly error: DecisionError };
type DecisionSuccess = Extract<DecisionResult, { ok: true }>;

function failure(code: DecisionErrorCode, status?: number): DecisionFailure {
	const error: DecisionError =
		status === undefined ? { code, message: ERROR_MESSAGES[code] } : { code, message: ERROR_MESSAGES[code], status };
	return { ok: false, error };
}

type StopReason = "timeout" | "aborted";

class DecisionStop extends Error {
	readonly stop: StopReason;

	constructor(stop: StopReason) {
		super(stop);
		this.stop = stop;
	}
}

interface Deadline {
	readonly signal: AbortSignal;
	race<T>(operation: Promise<T>): Promise<T>;
	reason(): StopReason | undefined;
	dispose(): void;
}

function createDeadline(timeoutMs: number, parent?: AbortSignal): Deadline {
	const controller = new AbortController();
	const stopped = Promise.withResolvers<StopReason>();
	let stopReason: StopReason | undefined;
	const stop = (reason: StopReason): void => {
		if (stopReason) return;
		stopReason = reason;
		controller.abort();
		stopped.resolve(reason);
	};
	const timer = setTimeout(() => stop("timeout"), timeoutMs);
	const onAbort = (): void => stop("aborted");
	if (parent?.aborted) stop("aborted");
	else parent?.addEventListener("abort", onAbort, { once: true });
	const race = async <T>(operation: Promise<T>): Promise<T> => {
		const wrapped = operation.then(value => ({ kind: "value" as const, value }));
		void wrapped.catch(() => undefined);
		const outcome = await Promise.race([
			wrapped,
			stopped.promise.then(reason => ({ kind: "stop" as const, reason })),
		]);
		if (outcome.kind === "stop") throw new DecisionStop(outcome.reason);
		return outcome.value;
	};
	return {
		signal: controller.signal,
		race,
		reason: () => stopReason,
		dispose: () => {
			clearTimeout(timer);
			parent?.removeEventListener("abort", onAbort);
		},
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isProbability(value: unknown): value is number {
	return isFiniteNumber(value) && value >= 0 && value <= 1;
}

function isNonNegativeInteger(value: unknown): value is number {
	return isFiniteNumber(value) && value >= 0 && Number.isInteger(value);
}

function isUsableBearerKey(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && !/[\u0000-\u001f\u007f\s]/u.test(value);
}

function typedChoiceKey(value: DecisionChoiceValue): string {
	return typeof value === "boolean" ? `b:${value}` : `s:${value}`;
}

function normalizeScoreLevel(level: DecisionScoreLevel): { label: string; description?: string } | undefined {
	if (typeof level === "string") return { label: level };
	if (isRecord(level) && typeof level.label === "string") {
		if (level.description === undefined) return { label: level.label };
		if (typeof level.description === "string") return { label: level.label, description: level.description };
	}
	return undefined;
}

interface NormalizedChoice {
	readonly value: DecisionChoiceValue;
	readonly description?: string;
}

interface NormalizedQuestion {
	readonly type: "predicate" | "choice" | "score";
	readonly name: string;
	readonly instructions: string;
	readonly choices?: readonly NormalizedChoice[];
	readonly levels?: readonly { readonly label: string; readonly description?: string }[];
}

function isDecisionEvidenceShape(value: unknown): value is DecisionEvidence {
	if (typeof value === "string") return true;
	if (Array.isArray(value)) return true;
	return isRecord(value);
}

function validateRequest(
	request: DecisionRequest,
): { ok: true; evidence: DecisionEvidence; questions: NormalizedQuestion[] } | DecisionFailure {
	const raw = request as unknown;
	if (
		!isRecord(raw) ||
		!isDecisionEvidenceShape(raw.evidence) ||
		!Array.isArray(raw.questions) ||
		raw.questions.length === 0
	)
		return failure("invalid_request");
	const names = new Set<string>();
	const questions: NormalizedQuestion[] = [];
	for (const entry of raw.questions) {
		if (
			!isRecord(entry) ||
			typeof entry.name !== "string" ||
			entry.name.trim().length === 0 ||
			typeof entry.instructions !== "string"
		)
			return failure("invalid_request");
		if (typeof entry.type !== "string") return failure("invalid_request");
		if (entry.type !== "predicate" && entry.type !== "choice" && entry.type !== "score")
			return failure("unsupported_question");
		if (names.has(entry.name)) return failure("invalid_request");
		names.add(entry.name);
		if (entry.type === "predicate") {
			questions.push({ type: "predicate", name: entry.name, instructions: entry.instructions });
			continue;
		}
		if (entry.type === "choice") {
			if (!Array.isArray(entry.choices) || entry.choices.length < 2 || entry.choices.length > 255)
				return failure("invalid_request");
			const values = new Set<string>();
			const choices: NormalizedChoice[] = [];
			for (const choice of entry.choices) {
				if (!isRecord(choice)) return failure("invalid_request");
				const value = choice.value;
				if (typeof value !== "string" && typeof value !== "boolean") return failure("invalid_request");
				if (choice.description !== undefined && typeof choice.description !== "string")
					return failure("invalid_request");
				const key = typedChoiceKey(value);
				if (values.has(key)) return failure("invalid_request");
				values.add(key);
				choices.push(choice.description === undefined ? { value } : { value, description: choice.description });
			}
			questions.push({ type: "choice", name: entry.name, instructions: entry.instructions, choices });
			continue;
		}
		if (!Array.isArray(entry.levels) || entry.levels.length < 2 || entry.levels.length > 10)
			return failure("invalid_request");
		const levels: { label: string; description?: string }[] = [];
		for (const level of entry.levels) {
			const normalized = normalizeScoreLevel(level as DecisionScoreLevel);
			if (!normalized) return failure("invalid_request");
			levels.push(normalized);
		}
		questions.push({ type: "score", name: entry.name, instructions: entry.instructions, levels });
	}
	return { ok: true, evidence: raw.evidence, questions };
}

interface PreparedChoice {
	readonly redactedValue: DecisionChoiceValue;
	readonly originalValue: DecisionChoiceValue;
	readonly description?: string;
}

interface PreparedLevel {
	readonly label: string;
	readonly originalLabel: string;
	readonly description?: string;
}

interface PreparedQuestionBase {
	readonly originalName: string;
	readonly redactedName: string;
	readonly instructions: string;
}

type PreparedQuestion =
	| (PreparedQuestionBase & { readonly type: "predicate" })
	| (PreparedQuestionBase & { readonly type: "choice"; readonly choices: readonly PreparedChoice[] })
	| (PreparedQuestionBase & { readonly type: "score"; readonly levels: readonly PreparedLevel[] });

type PreparedEvidence =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "json"; readonly value: DecisionJsonValue };

interface PreparedRequest {
	readonly model: string;
	readonly evidence: PreparedEvidence;
	readonly questions: readonly PreparedQuestion[];
}

function applyRedaction(
	redact: (text: string) => string,
	value: string,
): { ok: true; value: string } | DecisionFailure {
	try {
		const result = redact(value);
		if (typeof result !== "string") return failure("redaction_failed");
		return { ok: true, value: result };
	} catch {
		return failure("redaction_failed");
	}
}

function redactJsonValue(
	value: unknown,
	redact: (text: string) => string,
	ancestors: WeakSet<object>,
): { ok: true; value: DecisionJsonValue } | DecisionFailure {
	try {
		if (value === null || typeof value === "boolean") return { ok: true, value };
		if (typeof value === "number") {
			if (!Number.isFinite(value)) return failure("invalid_request");
			return { ok: true, value };
		}
		if (typeof value === "string") {
			const redacted = applyRedaction(redact, value);
			if (!redacted.ok) return redacted;
			return { ok: true, value: redacted.value };
		}
		if (Array.isArray(value)) {
			if (ancestors.has(value)) return failure("invalid_request");
			ancestors.add(value);
			try {
				const result: DecisionJsonValue[] = [];
				for (let index = 0; index < value.length; index++) {
					if (!(index in value)) return failure("invalid_request");
					const item = redactJsonValue(value[index], redact, ancestors);
					if (!item.ok) return item;
					result.push(item.value);
				}
				return { ok: true, value: result };
			} finally {
				ancestors.delete(value);
			}
		}
		if (typeof value === "object") {
			const prototype = Object.getPrototypeOf(value);
			if (prototype !== Object.prototype && prototype !== null) return failure("invalid_request");
			if (Object.getOwnPropertySymbols(value).length > 0) return failure("invalid_request");
			if (ancestors.has(value)) return failure("invalid_request");
			ancestors.add(value);
			try {
				const result = Object.create(null) as Record<string, DecisionJsonValue>;
				const seenKeys = new Set<string>();
				for (const key of Object.keys(value)) {
					const redactedKey = applyRedaction(redact, key);
					if (!redactedKey.ok) return redactedKey;
					if (seenKeys.has(redactedKey.value)) return failure("redaction_failed");
					seenKeys.add(redactedKey.value);
					const child = redactJsonValue((value as Record<string, unknown>)[key], redact, ancestors);
					if (!child.ok) return child;
					result[redactedKey.value] = child.value;
				}
				return { ok: true, value: result };
			} finally {
				ancestors.delete(value);
			}
		}
		return failure("invalid_request");
	} catch {
		return failure("invalid_request");
	}
}

function prepareEvidence(
	evidence: DecisionEvidence,
	redact: (text: string) => string,
	backend: DecisionBackend,
): { ok: true; evidence: PreparedEvidence } | DecisionFailure {
	if (typeof evidence === "string") {
		const redacted = applyRedaction(redact, evidence);
		if (!redacted.ok) return redacted;
		return { ok: true, evidence: { kind: "text", text: redacted.value } };
	}
	if (evidence === null || typeof evidence !== "object") return failure("invalid_request");
	const redacted = redactJsonValue(evidence, redact, new WeakSet());
	if (!redacted.ok) return redacted;
	if (backend === "openai" && Array.isArray(redacted.value) && redacted.value.some(item => !isRecord(item))) {
		return failure("invalid_request");
	}
	return { ok: true, evidence: { kind: "json", value: redacted.value } };
}

function prepareRequest(
	request: DecisionRequest,
	config: ResolvedClientConfig,
): { ok: true; request: PreparedRequest } | DecisionFailure {
	const validated = validateRequest(request);
	if (!validated.ok) return validated;
	for (const question of validated.questions) {
		if ((config.backend === "typesafe" || config.backend === "opengateway") && question.type === "choice") {
			if (question.choices?.some(choice => typeof choice.value === "boolean"))
				return failure("unsupported_question");
		}
	}
	const model = applyRedaction(config.redact, config.model);
	if (!model.ok) return model;
	if (model.value.trim().length === 0) return failure("redaction_failed");
	const preparedEvidence = prepareEvidence(validated.evidence, config.redact, config.backend);
	if (!preparedEvidence.ok) return preparedEvidence;
	const names = new Set<string>();
	const questions: PreparedQuestion[] = [];
	for (const question of validated.questions) {
		const name = applyRedaction(config.redact, question.name);
		if (!name.ok) return name;
		if (name.value.trim().length === 0 || names.has(name.value)) return failure("redaction_failed");
		names.add(name.value);
		const instructions = applyRedaction(config.redact, question.instructions);
		if (!instructions.ok) return instructions;
		const base = { originalName: question.name, redactedName: name.value, instructions: instructions.value };
		if (question.type === "predicate") {
			questions.push({ ...base, type: "predicate" });
			continue;
		}
		if (question.type === "choice") {
			const values = new Set<string>();
			const choices: PreparedChoice[] = [];
			for (const choice of question.choices ?? []) {
				let redactedValue: DecisionChoiceValue = choice.value;
				if (typeof choice.value === "string") {
					const redacted = applyRedaction(config.redact, choice.value);
					if (!redacted.ok) return redacted;
					redactedValue = redacted.value;
				}
				const key = typedChoiceKey(redactedValue);
				if (values.has(key)) return failure("redaction_failed");
				values.add(key);
				let description: string | undefined;
				if (choice.description !== undefined) {
					const redacted = applyRedaction(config.redact, choice.description);
					if (!redacted.ok) return redacted;
					description = redacted.value;
				}
				choices.push({
					redactedValue,
					originalValue: choice.value,
					...(description === undefined ? {} : { description }),
				});
			}
			questions.push({ ...base, type: "choice", choices });
			continue;
		}
		const levels: PreparedLevel[] = [];
		for (const level of question.levels ?? []) {
			const label = applyRedaction(config.redact, level.label);
			if (!label.ok) return label;
			let description: string | undefined;
			if (level.description !== undefined) {
				const redacted = applyRedaction(config.redact, level.description);
				if (!redacted.ok) return redacted;
				description = redacted.value;
			}
			levels.push({
				label: label.value,
				originalLabel: level.label,
				...(description === undefined ? {} : { description }),
			});
		}
		questions.push({ ...base, type: "score", levels });
	}
	return { ok: true, request: { model: model.value, evidence: preparedEvidence.evidence, questions } };
}

interface ResolvedClientConfig {
	readonly backend: DecisionBackend;
	readonly provider: DecisionBackend;
	readonly model: string;
	readonly baseUrl: string;
	readonly endpointUrl: string;
	readonly timeoutMs: number;
	readonly maxResponseBytes: number;
	readonly maxQuestionsPerRequest: number | undefined;
	readonly fetchFn: FetchImpl;
	readonly authStorage?: DecisionCredentialStore;
	readonly credentialSessionId?: string;
	readonly endpointConfiguration?: EndpointConfiguration;
	readonly apiKey?: string;
	readonly redact: (text: string) => string;
}

function resolveClientConfig(
	options: DecisionClientOptions,
): { ok: true; config: ResolvedClientConfig } | DecisionFailure {
	const raw = options as unknown;
	if (!isRecord(raw)) return failure("invalid_configuration");
	const backend = raw.backend;
	if (backend !== "openai" && backend !== "typesafe" && backend !== "opengateway")
		return failure("invalid_configuration");
	const provider = backend;
	const defaultModel =
		backend === "openai"
			? OPENAI_DEFAULT_MODEL
			: backend === "typesafe"
				? TYPESAFE_DEFAULT_MODEL
				: OPEN_GATEWAY_DEFAULT_MODEL;
	let model = defaultModel;
	if (raw.model !== undefined) {
		if (typeof raw.model !== "string" || raw.model.trim().length === 0) return failure("invalid_configuration");
		model = raw.model.trim();
	}
	let timeoutMs = DEFAULT_TIMEOUT_MS;
	if (raw.timeoutMs !== undefined) {
		if (!isNonNegativeInteger(raw.timeoutMs) || raw.timeoutMs < 1 || raw.timeoutMs > MAX_TIMEOUT_MS)
			return failure("invalid_configuration");
		timeoutMs = raw.timeoutMs;
	}
	let maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES;
	if (raw.maxResponseBytes !== undefined) {
		if (!isNonNegativeInteger(raw.maxResponseBytes) || raw.maxResponseBytes < 1)
			return failure("invalid_configuration");
		maxResponseBytes = raw.maxResponseBytes;
	}
	const fetchFn = raw.fetch === undefined ? globalThis.fetch : raw.fetch;
	if (typeof fetchFn !== "function") return failure("invalid_configuration");
	const redact = raw.redact === undefined ? (text: string) => text : raw.redact;
	if (typeof redact !== "function") return failure("invalid_configuration");
	if (raw.apiKey !== undefined && typeof raw.apiKey !== "string") return failure("invalid_configuration");
	if (raw.baseUrl !== undefined && typeof raw.baseUrl !== "string") return failure("invalid_configuration");
	if (raw.authStorage !== undefined) {
		if (raw.authStorage === null || typeof raw.authStorage !== "object") return failure("invalid_configuration");
		const store = raw.authStorage as DecisionCredentialStore;
		if (typeof store.getApiKey !== "function" || typeof store.captureOAuthCredential !== "function")
			return failure("invalid_configuration");
	}
	if (raw.credentialSessionId !== undefined && typeof raw.credentialSessionId !== "string")
		return failure("invalid_configuration");
	const endpointConfiguration = raw.endpointConfiguration as EndpointConfiguration | undefined;
	let baseUrl: string;
	let endpointUrl: string | undefined;
	try {
		if (backend === "openai") {
			baseUrl = resolveOpenAIProviderBaseUrl(raw.baseUrl as string | undefined, "api_key", endpointConfiguration);
			endpointUrl = appendUrlPath(baseUrl, "decisions");
		} else if (backend === "opengateway") {
			baseUrl = resolveOpenGatewayProviderBaseUrl(raw.baseUrl as string | undefined, endpointConfiguration);
			endpointUrl = appendUrlPath(baseUrl, "decisions");
		} else {
			const explicit = typeof raw.baseUrl === "string" ? raw.baseUrl.trim() : "";
			baseUrl = explicit.length > 0 ? explicit : TYPESAFE_DEFAULT_BASE_URL;
			endpointUrl = appendUrlPath(baseUrl, "v1/systemone");
		}
	} catch {
		return failure("invalid_configuration");
	}
	if (!endpointUrl) return failure("invalid_configuration");
	try {
		const parsed = new URL(endpointUrl);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return failure("invalid_configuration");
	} catch {
		return failure("invalid_configuration");
	}
	const knownOpenAIEndpoint = backend === "openai" && isOpenAIHostBaseUrl(baseUrl);
	let maxQuestionsPerRequest: number | undefined =
		backend === "typesafe"
			? undefined
			: backend === "opengateway"
				? OPEN_GATEWAY_MAX_QUESTIONS
				: knownOpenAIEndpoint
					? OPENAI_MAX_QUESTIONS
					: UNKNOWN_ENDPOINT_MAX_QUESTIONS;
	if (raw.maxQuestionsPerRequest !== undefined) {
		if (!isNonNegativeInteger(raw.maxQuestionsPerRequest) || raw.maxQuestionsPerRequest < 1)
			return failure("invalid_configuration");
		const requested = raw.maxQuestionsPerRequest;
		if (backend === "openai" && requested > OPENAI_MAX_QUESTIONS) return failure("invalid_configuration");
		if (backend === "opengateway" && requested > OPEN_GATEWAY_MAX_QUESTIONS) return failure("invalid_configuration");
		maxQuestionsPerRequest = requested;
	}
	return {
		ok: true,
		config: {
			backend,
			provider,
			model,
			baseUrl,
			endpointUrl,
			timeoutMs,
			maxResponseBytes,
			maxQuestionsPerRequest,
			fetchFn: fetchFn as FetchImpl,
			authStorage: raw.authStorage as DecisionCredentialStore | undefined,
			credentialSessionId: raw.credentialSessionId as string | undefined,
			endpointConfiguration,
			apiKey: raw.apiKey as string | undefined,
			redact: redact as (text: string) => string,
		},
	};
}

async function resolveCredential(
	config: ResolvedClientConfig,
	deadline: Deadline,
): Promise<{ ok: true; key: string } | DecisionFailure> {
	let key: unknown;
	if (config.apiKey !== undefined) {
		key = config.apiKey;
	} else if (config.authStorage) {
		const storage = config.authStorage;
		let captured: { result: string | undefined; credential?: unknown };
		try {
			captured = await deadline.race(
				storage.captureOAuthCredential(() =>
					storage.getApiKey(config.provider, config.credentialSessionId, {
						signal: deadline.signal,
						baseUrl: config.baseUrl,
					}),
				),
			);
		} catch (error) {
			if (error instanceof DecisionStop) throw error;
			const reason = deadline.reason();
			if (reason) throw new DecisionStop(reason);
			return failure("credential_unavailable");
		}
		const reason = deadline.reason();
		if (reason) throw new DecisionStop(reason);
		if (captured.credential !== undefined && captured.credential !== null) return failure("unsupported_credential");
		key = captured.result;
	} else {
		try {
			key = getEnvApiKey(config.provider, config.endpointConfiguration);
		} catch {
			return failure("invalid_configuration");
		}
	}
	const reason = deadline.reason();
	if (reason) throw new DecisionStop(reason);
	if (!isUsableBearerKey(key)) return failure("credential_unavailable");
	return { ok: true, key };
}

function splitQuestions(
	config: ResolvedClientConfig,
	questions: readonly PreparedQuestion[],
): readonly (readonly PreparedQuestion[])[] {
	const limit = config.maxQuestionsPerRequest;
	if (limit === undefined || questions.length <= limit) return [questions];
	const batches: PreparedQuestion[][] = [];
	for (let index = 0; index < questions.length; index += limit) {
		batches.push(questions.slice(index, index + limit));
	}
	return batches;
}

function buildOpenAIQuestion(question: PreparedQuestion): Record<string, unknown> {
	if (question.type === "predicate") {
		return { type: "predicate", name: question.redactedName, instructions: question.instructions };
	}
	if (question.type === "choice") {
		return {
			type: "choice",
			name: question.redactedName,
			instructions: question.instructions,
			choices: question.choices.map(choice => ({
				value: choice.redactedValue,
				...(choice.description === undefined ? {} : { description: choice.description }),
			})),
		};
	}
	return {
		type: "score",
		name: question.redactedName,
		instructions: question.instructions,
		levels: question.levels.map(level => ({
			label: level.label,
			...(level.description === undefined ? {} : { description: level.description }),
		})),
	};
}

function openGatewayScoreCriterion(level: { readonly label: string; readonly description?: string }): string {
	return level.description === undefined ? level.label : `${level.label}: ${level.description}`;
}

function buildSystemOneQuestion(
	question: PreparedQuestion,
	backend: "typesafe" | "opengateway",
): Record<string, unknown> {
	if (question.type === "predicate") {
		return { type: "noul", instructions: question.instructions };
	}
	if (question.type === "choice") {
		const criteria = Object.create(null) as Record<string, string | null>;
		for (const choice of question.choices) {
			criteria[choice.redactedValue as string] = choice.description ?? null;
		}
		return { type: "choice", instructions: question.instructions, criteria };
	}
	return {
		type: "score",
		instructions: question.instructions,
		criteria: question.levels.map(level =>
			backend === "opengateway"
				? openGatewayScoreCriterion(level)
				: level.description === undefined
					? level.label
					: { label: level.label, description: level.description },
		),
	};
}

function buildBatchBody(
	config: ResolvedClientConfig,
	prepared: PreparedRequest,
	batch: readonly PreparedQuestion[],
): Record<string, unknown> {
	if (config.backend === "openai") {
		const input =
			prepared.evidence.kind === "text"
				? prepared.evidence.text
				: [{ role: "user", content: [{ type: "input_json", data: prepared.evidence.value }] }];
		return { model: prepared.model, input, questions: batch.map(buildOpenAIQuestion) };
	}
	const questions = Object.create(null) as Record<string, unknown>;
	for (const question of batch) questions[question.redactedName] = buildSystemOneQuestion(question, config.backend);
	const state = prepared.evidence.kind === "text" ? prepared.evidence.text : prepared.evidence.value;
	return { model: prepared.model, state, questions };
}

function cancelReader(reader: { cancel(): Promise<void> }): void {
	try {
		void reader.cancel().catch(() => undefined);
	} catch {
		/* cancellation is best effort */
	}
}

async function readBoundedBody(
	response: Response,
	maxBytes: number,
	deadline: Deadline,
): Promise<{ ok: true; text: string } | DecisionFailure> {
	const contentLength = response.headers.get("content-length");
	if (contentLength !== null) {
		const parsed = Number(contentLength);
		if (Number.isFinite(parsed) && parsed > maxBytes) {
			void response.body?.cancel().catch(() => undefined);
			return failure("response_too_large");
		}
	}
	const reader = response.body?.getReader();
	if (!reader) return { ok: true, text: "" };
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			if (deadline.reason()) throw new DecisionStop(deadline.reason()!);
			const part = await deadline.race(reader.read());
			if (part.done) break;
			if (!part.value || part.value.byteLength === 0) continue;
			total += part.value.byteLength;
			if (total > maxBytes) {
				cancelReader(reader);
				return failure("response_too_large");
			}
			chunks.push(part.value);
		}
		const bytes = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			bytes.set(chunk, offset);
			offset += chunk.byteLength;
		}
		let text: string;
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		} catch {
			return failure("invalid_json");
		}
		return { ok: true, text };
	} catch (error) {
		cancelReader(reader);
		throw error;
	} finally {
		try {
			reader.releaseLock();
		} catch {
			/* lock release is best effort */
		}
	}
}

async function postBatch(
	config: ResolvedClientConfig,
	key: string,
	body: Record<string, unknown>,
	deadline: Deadline,
): Promise<{ ok: true; text: string } | DecisionFailure> {
	if (deadline.reason()) return failure(deadline.reason()!);
	let payload: string;
	try {
		payload = JSON.stringify(body);
	} catch {
		return failure("invalid_request");
	}
	const pending = config.fetchFn(config.endpointUrl, {
		method: "POST",
		redirect: "error",
		headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
		body: payload,
		signal: deadline.signal,
	});
	void pending.then(
		response => {
			if (deadline.reason()) void response.body?.cancel().catch(() => undefined);
		},
		() => undefined,
	);
	const response = await deadline.race(pending);
	if (deadline.reason()) {
		void response.body?.cancel().catch(() => undefined);
		throw new DecisionStop(deadline.reason()!);
	}
	if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
		void response.body?.cancel().catch(() => undefined);
		return failure("redirect_refused", response.status || undefined);
	}
	if (!response.ok) {
		void response.body?.cancel().catch(() => undefined);
		if (response.status === 401) return failure("auth_401", 401);
		if (response.status === 403) return failure("auth_403", 403);
		return failure("http_error", response.status);
	}
	return readBoundedBody(response, config.maxResponseBytes, deadline);
}

function isRedirectError(error: unknown): boolean {
	const seen = new Set<unknown>();
	let current: unknown = error;
	while (current !== undefined && current !== null && !seen.has(current)) {
		seen.add(current);
		if (typeof current === "string") return /redirect/i.test(current);
		if (typeof current !== "object") break;
		const candidate = current as { message?: unknown; cause?: unknown };
		if (typeof candidate.message === "string" && /redirect/i.test(candidate.message)) return true;
		current = candidate.cause;
	}
	return false;
}

function hasDuplicateJsonKeys(text: string): boolean {
	interface Frame {
		readonly kind: "object" | "array";
		readonly keys?: Set<string>;
		expectKey?: boolean;
	}
	const stack: Frame[] = [];
	let index = 0;
	while (index < text.length) {
		const char = text[index];
		if (char === " " || char === "\t" || char === "\r" || char === "\n") {
			index++;
			continue;
		}
		if (char === "{") {
			stack.push({ kind: "object", keys: new Set<string>(), expectKey: true });
			index++;
			continue;
		}
		if (char === "[") {
			stack.push({ kind: "array" });
			index++;
			continue;
		}
		if (char === "}" || char === "]") {
			stack.pop();
			index++;
			continue;
		}
		if (char === ":" || char === ",") {
			if (char === ",") {
				const top = stack[stack.length - 1];
				if (top?.kind === "object") top.expectKey = true;
			}
			index++;
			continue;
		}
		if (char === '"') {
			const start = index;
			index++;
			while (index < text.length) {
				const inner = text[index];
				if (inner === "\\") {
					index += 2;
					continue;
				}
				if (inner === '"') {
					index++;
					break;
				}
				index++;
			}
			const top = stack[stack.length - 1];
			if (top?.kind === "object" && top.expectKey) {
				const rawKey = text.slice(start, index);
				const key = JSON.parse(rawKey) as string;
				if (top.keys?.has(key)) return true;
				top.keys?.add(key);
				top.expectKey = false;
			}
			continue;
		}
		while (index < text.length && !'{}[]:," \t\r\n'.includes(text[index]!)) index++;
	}
	return false;
}

function parseJson(text: string): { ok: true; value: unknown } | DecisionFailure {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return failure("invalid_json");
	}
	if (hasDuplicateJsonKeys(text)) return failure("invalid_response");
	return { ok: true, value };
}

function parseBasicUsage(value: unknown): { ok: true; inputTokens: number; outputTokens: number } | DecisionFailure {
	if (!isRecord(value) || !isNonNegativeInteger(value.input_tokens) || !isNonNegativeInteger(value.output_tokens))
		return failure("invalid_response");
	return { ok: true, inputTokens: value.input_tokens, outputTokens: value.output_tokens };
}

function parseOpenAIUsage(value: unknown): { ok: true; usage: DecisionUsage } | DecisionFailure {
	const basics = parseBasicUsage(value);
	if (!basics.ok) return basics;
	const record = value as Record<string, unknown>;
	let totalTokens: number | undefined;
	if (record.total_tokens !== undefined) {
		if (!isNonNegativeInteger(record.total_tokens)) return failure("invalid_response");
		totalTokens = record.total_tokens;
	}
	let cachedInputTokens: number | undefined;
	if (record.input_tokens_details !== undefined) {
		if (!isRecord(record.input_tokens_details)) return failure("invalid_response");
		if (
			record.input_tokens_details.cached_tokens !== undefined &&
			!isNonNegativeInteger(record.input_tokens_details.cached_tokens)
		)
			return failure("invalid_response");
		if (isNonNegativeInteger(record.input_tokens_details.cached_tokens))
			cachedInputTokens = record.input_tokens_details.cached_tokens;
	}
	const usage: DecisionUsage = {
		inputTokens: basics.inputTokens,
		outputTokens: basics.outputTokens,
		...(totalTokens === undefined ? {} : { totalTokens }),
		...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
	};
	return { ok: true, usage };
}

function parseOpenGatewayUsage(value: unknown): { ok: true; usage: DecisionUsage } | DecisionFailure {
	const basics = parseBasicUsage(value);
	if (!basics.ok) return basics;
	const record = value as Record<string, unknown>;
	if (!isNonNegativeInteger(record.total_tokens)) return failure("invalid_response");
	return {
		ok: true,
		usage: {
			inputTokens: basics.inputTokens,
			outputTokens: basics.outputTokens,
			totalTokens: record.total_tokens,
		},
	};
}

function parseTypeSafeUsage(value: unknown): { ok: true; usage: DecisionUsage } | DecisionFailure {
	const basics = parseBasicUsage(value);
	if (!basics.ok) return basics;
	return { ok: true, usage: { inputTokens: basics.inputTokens, outputTokens: basics.outputTokens } };
}

function validateChoiceAnswer(
	question: PreparedQuestion & { type: "choice" },
	raw: Record<string, unknown>,
	backend: DecisionBackend,
): DecisionAnswer | DecisionFailure {
	const choices = question.choices;
	const redactedToOriginal = new Map<string, DecisionChoiceValue>();
	for (const choice of choices) redactedToOriginal.set(typedChoiceKey(choice.redactedValue), choice.originalValue);
	if (!isProbability(raw.confidence)) {
		return typeof raw.confidence === "number" ? failure("invalid_probability") : failure("invalid_response");
	}
	const rawChoice = raw.choice;
	if (typeof rawChoice !== "string" && typeof rawChoice !== "boolean") return failure("invalid_response");
	const chosenKey = typedChoiceKey(rawChoice);
	if (!redactedToOriginal.has(chosenKey)) return failure("invalid_response");
	const probabilitiesRaw = raw.probabilities;
	const probabilityByKey = new Map<string, number>();
	const readProbability = (value: unknown): number | DecisionFailure => {
		if (typeof value !== "number") return failure("invalid_response");
		if (!isProbability(value)) return failure("invalid_probability");
		return value;
	};
	if (backend === "openai") {
		if (!Array.isArray(probabilitiesRaw)) return failure("invalid_response");
		for (const entry of probabilitiesRaw) {
			if (!isRecord(entry)) return failure("invalid_response");
			const value = entry.value;
			if (typeof value !== "string" && typeof value !== "boolean") return failure("invalid_response");
			const key = typedChoiceKey(value);
			if (!redactedToOriginal.has(key) || probabilityByKey.has(key)) return failure("invalid_response");
			const probability = readProbability(entry.probability);
			if (typeof probability !== "number") return probability;
			probabilityByKey.set(key, probability);
		}
	} else {
		if (!isRecord(probabilitiesRaw)) return failure("invalid_response");
		for (const [keyName, value] of Object.entries(probabilitiesRaw)) {
			const key = `s:${keyName}`;
			if (!redactedToOriginal.has(key) || probabilityByKey.has(key)) return failure("invalid_response");
			const probability = readProbability(value);
			if (typeof probability !== "number") return probability;
			probabilityByKey.set(key, probability);
		}
	}
	if (probabilityByKey.size !== choices.length) return failure("invalid_response");
	const probabilities: DecisionChoiceProbability[] = [];
	for (const choice of choices) {
		const key = typedChoiceKey(choice.redactedValue);
		const probability = probabilityByKey.get(key);
		if (probability === undefined) return failure("invalid_response");
		probabilities.push({ value: choice.originalValue, probability });
	}
	return {
		type: "choice",
		name: question.originalName,
		choice: redactedToOriginal.get(chosenKey)!,
		confidence: raw.confidence,
		probabilities,
	};
}

function validateScoreAnswer(
	question: PreparedQuestion & { type: "score" },
	raw: Record<string, unknown>,
	backend: DecisionBackend,
): DecisionAnswer | DecisionFailure {
	const levels = question.levels;
	const probabilityByIndex = new Map<number, number>();
	if (!isFiniteNumber(raw.score)) return failure("invalid_response");
	if (raw.score < -1e-9 || raw.score > levels.length - 1 + 1e-9) return failure("invalid_response");
	if (!isProbability(raw.confidence)) {
		return typeof raw.confidence === "number" ? failure("invalid_probability") : failure("invalid_response");
	}
	const rawProbabilities = raw.probabilities;
	if (backend === "openai") {
		if (!Array.isArray(rawProbabilities)) return failure("invalid_response");
		for (const entry of rawProbabilities) {
			if (!isRecord(entry)) return failure("invalid_response");
			if (typeof entry.value !== "number" || !isNonNegativeInteger(entry.value)) return failure("invalid_response");
			const index = entry.value;
			if (index >= levels.length || probabilityByIndex.has(index)) return failure("invalid_response");
			if (typeof entry.label !== "string" || entry.label !== levels[index]?.label)
				return failure("invalid_response");
			if (typeof entry.probability !== "number") return failure("invalid_response");
			if (!isProbability(entry.probability)) return failure("invalid_probability");
			probabilityByIndex.set(index, entry.probability);
		}
	} else {
		if (!isRecord(rawProbabilities) || !isRecord(raw.legend)) return failure("invalid_response");
		const legendKeys = Object.keys(raw.legend).sort();
		const probabilityKeys = Object.keys(rawProbabilities).sort();
		const expectedKeys = levels.map((_, index) => String(index)).sort();
		if (legendKeys.join("|") !== expectedKeys.join("|") || probabilityKeys.join("|") !== expectedKeys.join("|"))
			return failure("invalid_response");
		for (let index = 0; index < levels.length; index++) {
			const key = String(index);
			const level = levels[index]!;
			const legendValue = raw.legend[key];
			if (backend === "typesafe") {
				if (level.description === undefined) {
					if (typeof legendValue !== "string" || legendValue !== level.label) return failure("invalid_response");
				} else if (
					!isRecord(legendValue) ||
					legendValue.label !== level.label ||
					legendValue.description !== level.description
				) {
					return failure("invalid_response");
				}
			} else if (typeof legendValue !== "string" || legendValue !== openGatewayScoreCriterion(level)) {
				return failure("invalid_response");
			}
			const value = rawProbabilities[key];
			if (typeof value !== "number") return failure("invalid_response");
			if (!isProbability(value)) return failure("invalid_probability");
			probabilityByIndex.set(index, value);
		}
	}
	if (probabilityByIndex.size !== levels.length) return failure("invalid_response");
	const probabilities: DecisionScoreProbability[] = [];
	for (let index = 0; index < levels.length; index++) {
		const probability = probabilityByIndex.get(index);
		if (probability === undefined) return failure("invalid_response");
		probabilities.push({ value: index, label: levels[index]!.originalLabel, probability });
	}
	return { type: "score", name: question.originalName, score: raw.score, confidence: raw.confidence, probabilities };
}

function validateAnswerForQuestion(
	question: PreparedQuestion,
	raw: Record<string, unknown>,
	backend: DecisionBackend,
): DecisionAnswer | DecisionFailure {
	if (question.type === "predicate") {
		const probability = backend === "openai" ? raw.probability : raw.noul;
		if (typeof probability !== "number") return failure("invalid_response");
		if (!isProbability(probability)) return failure("invalid_probability");
		return { type: "predicate", name: question.originalName, probability };
	}
	if (question.type === "choice") return validateChoiceAnswer(question, raw, backend);
	return validateScoreAnswer(question, raw, backend);
}

function validateOpenAIAnswers(
	rawAnswers: unknown,
	batch: readonly PreparedQuestion[],
): { ok: true; answers: DecisionAnswer[] } | DecisionFailure {
	if (!Array.isArray(rawAnswers)) return failure("invalid_response");
	const expected = new Map<string, PreparedQuestion>();
	for (const question of batch) expected.set(question.redactedName, question);
	const received = new Map<string, Record<string, unknown>>();
	for (const entry of rawAnswers) {
		if (!isRecord(entry) || typeof entry.name !== "string") return failure("invalid_response");
		const name = entry.name;
		if (!expected.has(name)) return failure("unknown_answer");
		if (received.has(name)) return failure("duplicate_answer");
		received.set(name, entry);
	}
	for (const question of batch) {
		if (!received.has(question.redactedName)) return failure("missing_answer");
	}
	const answers: DecisionAnswer[] = [];
	for (const question of batch) {
		const raw = received.get(question.redactedName)!;
		if (raw.type === "refusal") {
			answers.push({ type: "refusal", name: question.originalName });
			continue;
		}
		if (raw.type !== question.type) return failure("invalid_response");
		const answer = validateAnswerForQuestion(question, raw, "openai");
		if ("ok" in answer) return answer;
		answers.push(answer);
	}
	return { ok: true, answers };
}

function validateSystemOneAnswers(
	rawAnswers: unknown,
	batch: readonly PreparedQuestion[],
	backend: "typesafe" | "opengateway",
): { ok: true; answers: DecisionAnswer[] } | DecisionFailure {
	if (!isRecord(rawAnswers)) return failure("invalid_response");
	const expected = new Set(batch.map(question => question.redactedName));
	for (const key of Object.keys(rawAnswers)) {
		if (!expected.has(key)) return failure("unknown_answer");
	}
	for (const question of batch) {
		if (!Object.hasOwn(rawAnswers, question.redactedName)) return failure("missing_answer");
	}
	const answers: DecisionAnswer[] = [];
	for (const question of batch) {
		const raw = rawAnswers[question.redactedName];
		if (!isRecord(raw)) return failure("invalid_response");
		const expectedType = question.type === "predicate" ? "noul" : question.type;
		if (raw.type !== expectedType) return failure("invalid_response");
		const answer = validateAnswerForQuestion(question, raw, backend);
		if ("ok" in answer) return answer;
		answers.push(answer);
	}
	return { ok: true, answers };
}

function validateBatchResponse(
	config: ResolvedClientConfig,
	text: string,
	batch: readonly PreparedQuestion[],
): { ok: true; answers: DecisionAnswer[]; usage: DecisionUsage; model: string } | DecisionFailure {
	const parsed = parseJson(text);
	if (!parsed.ok) return parsed;
	if (!isRecord(parsed.value)) return failure("invalid_response");
	const envelope = parsed.value;
	const answersResult =
		config.backend === "openai"
			? validateOpenAIAnswers(envelope.answers, batch)
			: validateSystemOneAnswers(envelope.answers, batch, config.backend);
	if (!answersResult.ok) return answersResult;
	if (typeof envelope.model !== "string") return failure("invalid_response");
	const usageResult =
		config.backend === "openai"
			? parseOpenAIUsage(envelope.usage)
			: config.backend === "opengateway"
				? parseOpenGatewayUsage(envelope.usage)
				: parseTypeSafeUsage(envelope.usage);
	if (!usageResult.ok) return usageResult;
	return { ok: true, answers: answersResult.answers, usage: usageResult.usage, model: envelope.model };
}

function addUsage(total: DecisionUsage | undefined, usage: DecisionUsage): DecisionUsage {
	const sum = (left: number | undefined, right: number | undefined): number | undefined => {
		if (left === undefined && right === undefined) return undefined;
		return (left ?? 0) + (right ?? 0);
	};
	const inputTokens = sum(total?.inputTokens, usage.inputTokens);
	const outputTokens = sum(total?.outputTokens, usage.outputTokens);
	const totalTokens = sum(total?.totalTokens, usage.totalTokens);
	const cachedInputTokens = sum(total?.cachedInputTokens, usage.cachedInputTokens);
	return {
		...(inputTokens === undefined ? {} : { inputTokens }),
		...(outputTokens === undefined ? {} : { outputTokens }),
		...(totalTokens === undefined ? {} : { totalTokens }),
		...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
	};
}

/**
 * Provider-neutral client for typed decision requests. It is opt-in: callers decide
 * when evidence may leave the machine. The client has no logging and never sends a
 * second credential store, reading either an explicit key, an existing AuthStorage,
 * or the provider's established environment variable.
 */
export class DecisionClient {
	readonly #options: DecisionClientOptions;

	constructor(options: DecisionClientOptions) {
		this.#options = options;
	}

	async decide(request: DecisionRequest, options: DecisionCallOptions = {}): Promise<DecisionResult> {
		const resolved = resolveClientConfig(this.#options);
		if (!resolved.ok) return resolved;
		const config = resolved.config;
		const deadline = createDeadline(config.timeoutMs, options.signal);
		try {
			if (deadline.reason()) return failure(deadline.reason()!);
			const prepared = prepareRequest(request, config);
			if (!prepared.ok) return prepared;
			const credential = await resolveCredential(config, deadline);
			if (!credential.ok) return credential;
			const batches = splitQuestions(config, prepared.request.questions);
			const answers: DecisionAnswer[] = [];
			let usage: DecisionUsage = {};
			let model: string | undefined;
			for (const batch of batches) {
				if (deadline.reason()) return failure(deadline.reason()!);
				const body = buildBatchBody(config, prepared.request, batch);
				const posted = await postBatch(config, credential.key, body, deadline);
				if (!posted.ok) return posted;
				const validated = validateBatchResponse(config, posted.text, batch);
				if (!validated.ok) return validated;
				if (model === undefined) model = validated.model;
				else if (model !== validated.model) return failure("model_mismatch");
				answers.push(...validated.answers);
				usage = addUsage(usage, validated.usage);
			}
			if (model === undefined) return failure("invalid_response");
			const result: DecisionSuccess = { ok: true, answers, usage, model };
			return result;
		} catch (error) {
			if (error instanceof DecisionStop) return failure(error.stop);
			const reason = deadline.reason();
			if (reason) return failure(reason);
			if (isRedirectError(error)) return failure("redirect_refused");
			return failure("transport_error");
		} finally {
			deadline.dispose();
		}
	}
}
