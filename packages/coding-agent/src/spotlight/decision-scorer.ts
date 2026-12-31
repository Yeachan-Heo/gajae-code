/**
 * Opt-in decision-model fallback for Spotlight when local BM25 has no signal.
 *
 * The fallback never runs for small results, when BM25 returns usable scores,
 * or unless `spotlight.decision.enabled` is explicitly true. It judges bounded
 * blocks of lines through the provider-neutral DecisionClient, caps blocks,
 * characters, requests and time, and fails closed to today's output.
 */
import { estimateTextTokensHeuristic } from "@gajae-code/agent-core/compaction";
import type { DecisionBackend, DecisionCredentialStore, DecisionResult } from "@gajae-code/ai/decision-client";
import {
	DecisionClient,
	OPEN_GATEWAY_DEFAULT_MODEL,
	OPENAI_DEFAULT_MODEL,
	TYPESAFE_DEFAULT_MODEL,
} from "@gajae-code/ai/decision-client";
import { tokenizeSearchText } from "../utils/bm25";
import { Bm25SpotlightScorer, buildBm25Query } from "./bm25";
import type {
	SpotlightCallContext,
	SpotlightDecisionFallbackMeta,
	SpotlightScorer,
	SpotlightSkipReason,
} from "./types";

export const SPOTLIGHT_DECISION_MAX_BLOCKS = 64;
export const SPOTLIGHT_DECISION_BLOCK_LINES = 8;
export const SPOTLIGHT_DECISION_MAX_BLOCK_CHARS = 1_000;
export const SPOTLIGHT_DECISION_MAX_TOTAL_CHARS = 24_000;
export const SPOTLIGHT_DECISION_MAX_INPUT_TOKENS = 6_000;
export const SPOTLIGHT_DECISION_MAX_REQUESTS = 1;
export const SPOTLIGHT_DECISION_MAX_RESPONSE_BYTES = 64 * 1024;
export const SPOTLIGHT_DECISION_TIMEOUT_DEFAULT_MS = 10_000;
export const SPOTLIGHT_DECISION_TIMEOUT_MAX_MS = 30_000;

interface CandidateBlock {
	readonly itemIndexes: number[];
	readonly text: string;
}

interface DecisionFallbackOptions {
	readonly backend: DecisionBackend;
	readonly model?: string;
	readonly baseUrl?: string;
	readonly authStorage?: DecisionCredentialStore;
	readonly credentialSessionId?: string;
	readonly redact?: (text: string) => string;
	readonly timeoutMs: number;
	readonly maxBlocks?: number;
	readonly blockLines?: number;
	readonly maxBlockChars?: number;
	readonly maxTotalChars?: number;
	readonly maxInputTokens?: number;
	readonly maxResponseBytes?: number;
}

function normalizedDecisionPattern(line: string): string {
	return line
		.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "{{uuid}}")
		.replace(/\b[0-9a-f]{12,}\b/gi, "{{hex}}")
		.replace(/\d+(?:\.\d+)?/g, "{{n}}");
}

/** Compact payload for the decision model; never used as final model-visible output. */
function compactBlockPayload(lines: readonly string[], maxChars: number): string {
	const patterns = new Map<string, { count: number; sample: string }>();
	for (const line of lines) {
		const key = normalizedDecisionPattern(line);
		const existing = patterns.get(key);
		if (existing) {
			existing.count++;
		} else {
			patterns.set(key, { count: 1, sample: line });
		}
	}
	let payload: string;
	if (patterns.size === lines.length) {
		payload = lines.join("\n");
	} else {
		const compact = [...patterns.values()].map(entry =>
			entry.count > 1 ? `[x${entry.count}] ${entry.sample}` : entry.sample,
		);
		payload = `${lines.length} lines, ${patterns.size} digit-normalized patterns:\n${compact.join("\n")}`;
	}
	return payload.length <= maxChars ? payload : payload.slice(0, maxChars);
}

function buildBlocks(
	items: readonly string[],
	options: {
		readonly maxBlocks: number;
		readonly blockLines: number;
		readonly maxBlockChars: number;
		readonly maxTotalChars: number;
		readonly maxInputTokens: number;
	},
): {
	readonly blocks: CandidateBlock[];
	readonly totalChars: number;
	readonly totalTokens: number;
	readonly capped: boolean;
} {
	const blocks: CandidateBlock[] = [];
	let currentIndexes: number[] = [];
	let currentLines: string[] = [];
	let currentChars = 0;
	let totalChars = 0;
	let capped = false;

	const flush = (): void => {
		if (currentIndexes.length === 0) return;
		if (blocks.length >= options.maxBlocks) {
			capped = true;
			currentIndexes = [];
			currentLines = [];
			currentChars = 0;
			return;
		}
		const text = compactBlockPayload(currentLines, options.maxBlockChars);
		totalChars += text.length;
		blocks.push({ itemIndexes: currentIndexes, text });
		currentIndexes = [];
		currentLines = [];
		currentChars = 0;
	};

	for (let index = 0; index < items.length; index++) {
		const clipped = items[index]!.slice(0, options.maxBlockChars);
		if (
			currentIndexes.length >= options.blockLines ||
			(currentIndexes.length > 0 && currentChars + clipped.length + 1 > options.maxBlockChars)
		) {
			flush();
			if (capped) break;
		}
		currentIndexes.push(index);
		currentLines.push(clipped);
		currentChars += clipped.length + 1;
	}
	if (!capped) flush();
	if (capped || blocks.length > options.maxBlocks || totalChars > options.maxTotalChars) {
		return { blocks: [], totalChars, totalTokens: 0, capped: true };
	}
	const totalTokens = blocks.reduce((sum, block) => sum + estimateTextTokensHeuristic(block.text), 0);
	if (totalTokens > options.maxInputTokens) {
		return { blocks: [], totalChars, totalTokens, capped: true };
	}
	return { blocks, totalChars, totalTokens, capped: false };
}

export class DecisionBlockSpotlightScorer implements SpotlightScorer {
	readonly #options: DecisionFallbackOptions;
	#lastMeta: SpotlightDecisionFallbackMeta;
	#lastSkipReason: SpotlightSkipReason | undefined;

	constructor(options: DecisionFallbackOptions) {
		this.#options = options;
		this.#lastMeta = { enabled: true, attempted: false, backend: options.backend };
	}

	decisionFallbackMeta(): SpotlightDecisionFallbackMeta {
		return this.#lastMeta;
	}

	lastSkipReason(): SpotlightSkipReason | undefined {
		return this.#lastSkipReason;
	}

	async score(
		items: readonly string[],
		context: SpotlightCallContext,
		signal?: AbortSignal,
	): Promise<readonly number[] | null> {
		const started = performance.now();
		const backend = this.#options.backend;
		const maxBlocks = Math.max(1, this.#options.maxBlocks ?? SPOTLIGHT_DECISION_MAX_BLOCKS);
		const blockLines = Math.max(1, this.#options.blockLines ?? SPOTLIGHT_DECISION_BLOCK_LINES);
		const maxBlockChars = Math.max(1, this.#options.maxBlockChars ?? SPOTLIGHT_DECISION_MAX_BLOCK_CHARS);
		const maxTotalChars = Math.max(1, this.#options.maxTotalChars ?? SPOTLIGHT_DECISION_MAX_TOTAL_CHARS);
		const maxInputTokens = Math.max(1, this.#options.maxInputTokens ?? SPOTLIGHT_DECISION_MAX_INPUT_TOKENS);
		const blocksResult = buildBlocks(items, {
			maxBlocks,
			blockLines,
			maxBlockChars,
			maxTotalChars,
			maxInputTokens,
		});
		const elapsed = () => Math.round(performance.now() - started);
		const base = (
			outcome: SpotlightDecisionFallbackMeta["outcome"],
			extra: Partial<SpotlightDecisionFallbackMeta> = {},
		): SpotlightDecisionFallbackMeta => ({
			enabled: true,
			attempted: true,
			backend,
			blocks: blocksResult.blocks.length,
			requests: 0,
			elapsedMs: elapsed(),
			outcome,
			...extra,
		});
		const fail = (reason: SpotlightSkipReason, meta: SpotlightDecisionFallbackMeta): null => {
			this.#lastSkipReason = reason;
			this.#lastMeta = meta;
			return null;
		};

		if (signal?.aborted) return fail("aborted", base("aborted", { attempted: false }));
		if (blocksResult.capped || blocksResult.blocks.length === 0) {
			return fail("decision-cap", base("capped", { errorCode: "block_cap" }));
		}

		const requestText = [context.recentTask, context.task, context.intent, context.searchTerms]
			.filter(part => part.trim().length > 0)
			.join("\n");
		if (requestText.trim().length === 0) {
			return fail("decision-no-match", base("no-match", { attempted: false }));
		}
		const evidence = `Tool output ranking request:\n${requestText}`;
		const questions = blocksResult.blocks.map((block, index) => ({
			type: "choice" as const,
			name: `block_${index + 1}`,
			instructions:
				"Does this bounded block of tool output lines contain any lines needed to answer the request? Answer relevant only when the block contains needed evidence; otherwise answer irrelevant.\n\n" +
				block.text,
			choices: [
				{ value: "relevant", description: "The block contains lines needed for the request." },
				{ value: "irrelevant", description: "The block does not contain lines needed for the request." },
			],
		}));
		let serializedPayload: string;
		try {
			const redactText = this.#options.redact ?? ((text: string) => text);
			const redactedEvidence = redactText(evidence);
			const redactedQuestions = questions.map(question => ({
				type: question.type,
				name: redactText(question.name),
				instructions: redactText(question.instructions),
				choices: question.choices.map(choice => ({
					value: typeof choice.value === "string" ? redactText(choice.value) : choice.value,
					description: choice.description === undefined ? undefined : redactText(choice.description),
				})),
			}));
			// Use DecisionClient's default model names for budget accounting.
			const modelName =
				this.#options.model ??
				(backend === "openai"
					? OPENAI_DEFAULT_MODEL
					: backend === "opengateway"
						? OPEN_GATEWAY_DEFAULT_MODEL
						: TYPESAFE_DEFAULT_MODEL);
			const openAIEnvelope = JSON.stringify({
				model: redactText(modelName),
				input: redactedEvidence,
				questions: redactedQuestions,
			});
			const typeSafeQuestions = Object.fromEntries(
				redactedQuestions.map(question => [
					question.name,
					{ type: question.type, instructions: question.instructions, choices: question.choices },
				]),
			);
			const typeSafeEnvelope = JSON.stringify({
				model: redactText(modelName),
				state: redactedEvidence,
				questions: typeSafeQuestions,
			});
			// Conservative envelope overhead covers provider-specific keys and JSON framing.
			serializedPayload =
				(openAIEnvelope.length >= typeSafeEnvelope.length ? openAIEnvelope : typeSafeEnvelope) + "x".repeat(128);
		} catch {
			return fail("decision-failed", base("failed", { errorCode: "redaction_failed" }));
		}
		const requestChars = serializedPayload.length;
		const requestTokens = estimateTextTokensHeuristic(serializedPayload);
		if (requestChars > maxTotalChars || requestTokens > maxInputTokens) {
			return fail(
				"decision-cap",
				base("capped", {
					errorCode: "request_budget",
					budgetChars: requestChars,
					budgetTokens: requestTokens,
				}),
			);
		}

		const client = new DecisionClient({
			backend,
			...(this.#options.model === undefined ? {} : { model: this.#options.model }),
			...(this.#options.baseUrl === undefined ? {} : { baseUrl: this.#options.baseUrl }),
			...(this.#options.authStorage === undefined ? {} : { authStorage: this.#options.authStorage }),
			...(this.#options.credentialSessionId === undefined
				? {}
				: { credentialSessionId: this.#options.credentialSessionId }),
			...(this.#options.redact === undefined ? {} : { redact: this.#options.redact }),
			timeoutMs: Math.max(1, Math.min(SPOTLIGHT_DECISION_TIMEOUT_MAX_MS, Math.trunc(this.#options.timeoutMs))),
			maxResponseBytes: this.#options.maxResponseBytes ?? SPOTLIGHT_DECISION_MAX_RESPONSE_BYTES,
			// OpenGateway accepts at most 64 questions per request; keep a hard cap here
			// even though the block budget is also 64.
			...(backend === "opengateway" ? { maxQuestionsPerRequest: SPOTLIGHT_DECISION_MAX_BLOCKS } : {}),
		});
		let result: DecisionResult;
		try {
			result = await client.decide({ evidence, questions }, { signal });
		} catch {
			return fail("decision-failed", base("failed", { requests: 1, errorCode: "transport_error" }));
		}
		const elapsedMs = elapsed();
		const usage = result.ok
			? {
					...(result.usage.inputTokens === undefined ? {} : { inputTokens: result.usage.inputTokens }),
					...(result.usage.outputTokens === undefined ? {} : { outputTokens: result.usage.outputTokens }),
					...(result.usage.totalTokens === undefined ? {} : { totalTokens: result.usage.totalTokens }),
					...(result.usage.cachedInputTokens === undefined
						? {}
						: { cachedInputTokens: result.usage.cachedInputTokens }),
				}
			: {};
		if (!result.ok) {
			const requestWasSent =
				result.error.code !== "credential_unavailable" &&
				result.error.code !== "unsupported_credential" &&
				result.error.code !== "invalid_configuration" &&
				result.error.code !== "invalid_request" &&
				result.error.code !== "redaction_failed" &&
				result.error.code !== "aborted";
			const outcome: SpotlightDecisionFallbackMeta["outcome"] =
				result.error.code === "aborted" ? "aborted" : "failed";
			return fail(
				result.error.code === "aborted" ? "aborted" : "decision-failed",
				base(outcome, {
					requests: requestWasSent ? 1 : 0,
					errorCode: result.error.code,
					...usage,
				}),
			);
		}

		const answerByName = new Map(result.answers.map(answer => [answer.name, answer]));
		const selectedBlocks: number[] = [];
		for (let index = 0; index < blocksResult.blocks.length; index++) {
			const answer = answerByName.get(`block_${index + 1}`);
			if (answer?.type !== "choice") {
				return fail(
					"decision-failed",
					base("failed", {
						requests: 1,
						errorCode: "invalid_response",
						...usage,
					}),
				);
			}
			if (answer.choice === "relevant") selectedBlocks.push(index);
			else if (answer.choice !== "irrelevant") {
				return fail(
					"decision-failed",
					base("failed", {
						requests: 1,
						errorCode: "invalid_response",
						...usage,
					}),
				);
			}
		}
		if (selectedBlocks.length === 0) {
			return fail(
				"decision-no-match",
				base("no-match", {
					requests: 1,
					...usage,
					elapsedMs,
				}),
			);
		}
		if (selectedBlocks.length === blocksResult.blocks.length) {
			return fail(
				"decision-all-relevant",
				base("all-relevant", {
					requests: 1,
					...usage,
					elapsedMs,
				}),
			);
		}
		const scores = Array.from<number>({ length: items.length }).fill(0);
		// Selected block lines rank first; within a selected block, local query-term
		// overlap breaks ties so a relevant line late in the block is not dropped
		// first under a tight shaping budget. Adjacent lines get lower rank so the
		// final selection includes neighbouring context without any score cutoff.
		const query = buildBm25Query(context);
		let totalQueryWeight = 0;
		for (const weight of query.values()) totalQueryWeight += weight;
		const selectedItems = new Set<number>();
		for (const blockIndex of selectedBlocks) {
			const block = blocksResult.blocks[blockIndex]!;
			for (const itemIndex of block.itemIndexes) {
				let overlap = 0;
				if (totalQueryWeight > 0) {
					const matchedTerms = new Set<string>();
					for (const token of tokenizeSearchText(items[itemIndex]!)) {
						if (matchedTerms.has(token) || !query.has(token)) continue;
						matchedTerms.add(token);
						overlap += query.get(token)!;
					}
				}
				scores[itemIndex] = 2 + (totalQueryWeight > 0 ? overlap / totalQueryWeight : 0);
				selectedItems.add(itemIndex);
			}
		}
		for (const blockIndex of selectedBlocks) {
			const block = blocksResult.blocks[blockIndex]!;
			for (const neighbour of [block.itemIndexes[0]! - 1, block.itemIndexes[block.itemIndexes.length - 1]! + 1]) {
				if (
					neighbour >= 0 &&
					neighbour < items.length &&
					!selectedItems.has(neighbour) &&
					scores[neighbour] === 0
				) {
					scores[neighbour] = 1;
				}
			}
		}
		this.#lastSkipReason = undefined;
		this.#lastMeta = base("selected", { requests: 1, ...usage, elapsedMs });
		return scores;
	}
}

export interface Bm25DecisionFallbackOptions {
	readonly backend: DecisionBackend;
	readonly model?: string;
	readonly baseUrl?: string;
	readonly authStorage?: DecisionCredentialStore;
	readonly credentialSessionId?: string;
	readonly redact?: (text: string) => string;
	readonly hasRegexRedaction?: boolean;
	readonly timeoutMs: number;
	readonly setupError?: string;
	readonly maxBlocks?: number;
	readonly blockLines?: number;
	readonly maxBlockChars?: number;
	readonly maxTotalChars?: number;
	readonly maxInputTokens?: number;
}

/**
 * Uses local BM25 first. Only when BM25 returns null does it consult the
 * explicitly enabled decision-model fallback. Records per-call fallback
 * diagnostics for local result details.
 */
export class Bm25DecisionFallbackScorer implements SpotlightScorer {
	readonly #primary = new Bm25SpotlightScorer();
	readonly #fallback: DecisionBlockSpotlightScorer | undefined;
	readonly #backend: DecisionBackend;
	readonly #setupError: string | undefined;
	readonly #redactSource: ((text: string) => string) | undefined;
	readonly #hasRegexRedaction: boolean;
	#lastMeta: SpotlightDecisionFallbackMeta;
	#lastSkipReason: SpotlightSkipReason | undefined;

	constructor(options: Bm25DecisionFallbackOptions) {
		this.#backend = options.backend;
		this.#setupError = options.setupError;
		this.#redactSource = options.redact;
		this.#hasRegexRedaction = options.hasRegexRedaction === true;
		this.#fallback = options.setupError
			? undefined
			: new DecisionBlockSpotlightScorer({
					backend: options.backend,
					...(options.model === undefined ? {} : { model: options.model }),
					...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
					...(options.authStorage === undefined ? {} : { authStorage: options.authStorage }),
					...(options.credentialSessionId === undefined
						? {}
						: { credentialSessionId: options.credentialSessionId }),
					...(options.redact === undefined ? {} : { redact: options.redact }),
					timeoutMs: options.timeoutMs,
					...(options.maxBlocks === undefined ? {} : { maxBlocks: options.maxBlocks }),
					...(options.blockLines === undefined ? {} : { blockLines: options.blockLines }),
					...(options.maxBlockChars === undefined ? {} : { maxBlockChars: options.maxBlockChars }),
					...(options.maxTotalChars === undefined ? {} : { maxTotalChars: options.maxTotalChars }),
					...(options.maxInputTokens === undefined ? {} : { maxInputTokens: options.maxInputTokens }),
				});
		this.#lastMeta = { enabled: true, attempted: false, backend: this.#backend };
	}

	redactSource(text: string): string {
		return this.#redactSource ? this.#redactSource(text) : text;
	}

	usesRegexRedaction(): boolean {
		return this.#hasRegexRedaction;
	}

	lastSkipReason(): SpotlightSkipReason | undefined {
		return this.#lastSkipReason;
	}

	decisionFallbackMeta(): SpotlightDecisionFallbackMeta {
		return this.#lastMeta;
	}

	async score(
		items: readonly string[],
		context: SpotlightCallContext,
		signal?: AbortSignal,
	): Promise<readonly number[] | null> {
		const primaryScores = await this.#primary.score(items, context, signal);
		if (primaryScores !== null) {
			this.#lastSkipReason = undefined;
			this.#lastMeta = { enabled: true, attempted: false, backend: this.#backend };
			return primaryScores;
		}
		const primarySkipReason = this.#primary.lastSkipReason?.();
		this.#lastSkipReason = primarySkipReason;
		if (signal?.aborted || primarySkipReason === "aborted") {
			this.#lastMeta = { enabled: true, attempted: false, backend: this.#backend, outcome: "aborted" };
			return null;
		}
		if (primarySkipReason === "candidate-bound") {
			this.#lastMeta = {
				enabled: true,
				attempted: false,
				backend: this.#backend,
				outcome: "capped",
				errorCode: "candidate_bound",
			};
			return null;
		}
		if (!this.#fallback) {
			this.#lastMeta = {
				enabled: true,
				attempted: false,
				backend: this.#backend,
				outcome: "failed",
				errorCode: this.#setupError ?? "fallback_unavailable",
			};
			this.#lastSkipReason = "decision-failed";
			return null;
		}
		const scores = await this.#fallback.score(items, context, signal);
		this.#lastMeta = this.#fallback.decisionFallbackMeta();
		if (scores === null) this.#lastSkipReason = this.#fallback.lastSkipReason?.() ?? "decision-failed";
		return scores;
	}
}
