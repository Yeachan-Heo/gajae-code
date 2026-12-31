/**
 * Built-in local BM25 Spotlight scorer.
 *
 * Scores each line of a tool result against the current call context entirely
 * in-process: no network, no external endpoint, no extra dependency. When the
 * query has no lexical signal (no query term appears in any item, or every item
 * scores the same) it returns null so the caller keeps today's output.
 */
import { bm25Idf, bm25TermWeight, tokenizeSearchText } from "../utils/bm25";
import type { SpotlightCallContext, SpotlightScorer, SpotlightSkipReason } from "./types";

/**
 * Maximum candidate lines the local scorer will index. Larger results fall back
 * to today's unshaped output instead of allocating per-line token maps without bound.
 */
export const SPOTLIGHT_BM25_MAX_CANDIDATES = 10_000;

/** Weighted query fields; recent request outranks the first request, explicit terms outrank both. */
export const SPOTLIGHT_BM25_QUERY_WEIGHTS = {
	searchTerms: 4,
	recentTask: 2.5,
	intent: 1.5,
	task: 1,
	source: 1,
	commands: 0.75,
} as const;

function addTerms(terms: Map<string, number>, text: string, weight: number): void {
	if (!text) return;
	for (const token of tokenizeSearchText(text)) {
		const previous = terms.get(token) ?? 0;
		if (weight > previous) terms.set(token, weight);
	}
}

/**
 * Build the weighted BM25 query from the call context. Explicit search terms
 * carry the most weight, the most recent user request outranks the first
 * request, and the tool intent/source/commands provide fallback context.
 */
export function buildBm25Query(context: SpotlightCallContext): Map<string, number> {
	const terms = new Map<string, number>();
	addTerms(terms, context.searchTerms, SPOTLIGHT_BM25_QUERY_WEIGHTS.searchTerms);
	addTerms(terms, context.recentTask, SPOTLIGHT_BM25_QUERY_WEIGHTS.recentTask);
	addTerms(terms, context.intent, SPOTLIGHT_BM25_QUERY_WEIGHTS.intent);
	addTerms(terms, context.task, SPOTLIGHT_BM25_QUERY_WEIGHTS.task);
	addTerms(terms, context.source, SPOTLIGHT_BM25_QUERY_WEIGHTS.source);
	for (const command of context.commands) addTerms(terms, command, SPOTLIGHT_BM25_QUERY_WEIGHTS.commands);
	return terms;
}

export class Bm25SpotlightScorer implements SpotlightScorer {
	#lastSkipReason: SpotlightSkipReason | undefined;
	readonly #redactSource: ((text: string) => string) | undefined;
	readonly #hasRegexRedaction: boolean;

	constructor(options: { redact?: (text: string) => string; hasRegexRedaction?: boolean } = {}) {
		this.#redactSource = options.redact;
		this.#hasRegexRedaction = options.hasRegexRedaction === true;
	}

	/** Whether regex secret masking needs the complete source before column caps split a match. */
	usesRegexRedaction(): boolean {
		return this.#hasRegexRedaction;
	}

	redactSource(text: string): string {
		return this.#redactSource ? this.#redactSource(text) : text;
	}

	lastSkipReason(): SpotlightSkipReason | undefined {
		return this.#lastSkipReason;
	}

	async score(
		items: readonly string[],
		context: SpotlightCallContext,
		signal?: AbortSignal,
	): Promise<readonly number[] | null> {
		this.#lastSkipReason = undefined;
		if (items.length === 0) return [];
		if (items.length > SPOTLIGHT_BM25_MAX_CANDIDATES) {
			this.#lastSkipReason = "candidate-bound";
			return null;
		}
		if (signal?.aborted) {
			this.#lastSkipReason = "aborted";
			return null;
		}
		const query = buildBm25Query(context);
		if (query.size === 0) {
			this.#lastSkipReason = "no-match";
			return null;
		}

		const documentCount = items.length;
		const termFrequencies: Array<Map<string, number>> = [];
		const documentLengths: number[] = [];
		const documentFrequencies = new Map<string, number>();
		let totalDocumentLength = 0;

		for (let index = 0; index < items.length; index++) {
			if (index > 0 && index % 256 === 0 && signal?.aborted) {
				this.#lastSkipReason = "aborted";
				return null;
			}
			const item = items[index]!;
			const tokens = tokenizeSearchText(item);
			documentLengths.push(tokens.length);
			totalDocumentLength += tokens.length;
			const frequencies = new Map<string, number>();
			for (const token of tokens) {
				if (!query.has(token)) continue;
				frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
			}
			for (const token of frequencies.keys()) {
				documentFrequencies.set(token, (documentFrequencies.get(token) ?? 0) + 1);
			}
			termFrequencies.push(frequencies);
		}
		if (documentFrequencies.size === 0) {
			this.#lastSkipReason = "no-match";
			return null;
		}

		const averageLength = totalDocumentLength / documentCount || 1;
		const idfByTerm = new Map<string, number>();
		for (const term of documentFrequencies.keys()) {
			idfByTerm.set(term, bm25Idf(documentCount, documentFrequencies.get(term)!));
		}

		const scores: number[] = [];
		let allEqual = true;
		for (let i = 0; i < items.length; i++) {
			if (i > 0 && i % 256 === 0 && signal?.aborted) {
				this.#lastSkipReason = "aborted";
				return null;
			}
			const frequencies = termFrequencies[i]!;
			let score = 0;
			const itemLength = documentLengths[i]!;
			for (const [term, frequency] of frequencies) {
				const weight = query.get(term)!;
				score += weight * idfByTerm.get(term)! * bm25TermWeight(frequency, itemLength, averageLength);
			}
			if (i > 0 && score !== scores[0]) allEqual = false;
			scores.push(score);
		}

		if (allEqual) {
			this.#lastSkipReason = "no-match";
			return null;
		}

		return scores;
	}
}
