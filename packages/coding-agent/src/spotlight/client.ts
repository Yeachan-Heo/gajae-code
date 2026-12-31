/**
 * HTTP Spotlight scorer.
 *
 * Speaks the omp Spotlight client wire format (`POST` JSON with `state`,
 * `source`, `items`, and `questions.line.probe`; reads `answers.line.scores`).
 * There is no default endpoint: callers pass the user-configured URL.
 */
import probe from "../prompts/spotlight/probe.md" with { type: "text" };
import type { SpotlightCallContext, SpotlightScorer } from "./types";

const DEFAULT_MODEL = "gjc-spotlight";
const THINKING = "low";
export const MAX_SPOTLIGHT_RESPONSE_BYTES = 1_048_576;

export interface HttpSpotlightScorerOptions {
	url: string;
	timeoutMs: number;
	/** Existing secret redaction applied to every outbound string. */
	redact?: (text: string) => string;
	/** True when regex patterns cannot reliably mask a prefix split by column caps. */
	hasRegexRedaction?: boolean;
	model?: string;
}

function isHttpUrl(value: string): boolean {
	try {
		const parsed = new URL(value);
		return parsed.protocol === "http:" || parsed.protocol === "https:";
	} catch {
		return false;
	}
}

/** Read a response body without buffering more than `maxBytes`; null means the body exceeded the bound. */
async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string | null> {
	const declared = response.headers.get("content-length");
	if (declared) {
		const declaredBytes = Number(declared);
		if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
			try {
				await response.body?.cancel();
			} catch {
				// body already closed
			}
			return null;
		}
	}
	if (!response.body) {
		const text = await response.text();
		return Buffer.byteLength(text, "utf-8") > maxBytes ? null : text;
	}
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let bytes = 0;
	let text = "";
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			bytes += value.byteLength;
			if (bytes > maxBytes) {
				try {
					await reader.cancel();
				} catch {
					// body already closed
				}
				return null;
			}
			text += decoder.decode(value, { stream: true });
		}
		text += decoder.decode();
		return text;
	} catch {
		return null;
	} finally {
		try {
			reader.releaseLock();
		} catch {
			// reader already released
		}
	}
}

function parseScores(text: string, itemCount: number): readonly number[] | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object") return null;
	const answers = (parsed as { answers?: unknown }).answers;
	if (!answers || typeof answers !== "object") return null;
	const line = (answers as { line?: unknown }).line;
	if (!line || typeof line !== "object") return null;
	const scores = (line as { scores?: unknown }).scores;
	if (!Array.isArray(scores) || scores.length !== itemCount) return null;
	if (!scores.every(value => typeof value === "number" && Number.isFinite(value))) return null;
	return scores as number[];
}

/**
 * Scores lines by POSTing them to a user-configured URL. Every failure —
 * invalid config, transport error, timeout, cancellation, non-200, or a
 * malformed/wrong-length reply — resolves to `null` after the time budget.
 */
export class HttpSpotlightScorer implements SpotlightScorer {
	readonly #url: string;
	readonly #timeoutMs: number;
	readonly #model: string;
	readonly #redact: (text: string) => string;
	readonly #hasRegexRedaction: boolean;

	constructor(options: HttpSpotlightScorerOptions) {
		this.#url = options.url;
		this.#timeoutMs = Math.max(1, Math.trunc(options.timeoutMs));
		this.#model = options.model ?? DEFAULT_MODEL;
		this.#redact = options.redact ?? (text => text);
		this.#hasRegexRedaction = options.hasRegexRedaction === true;
	}

	/** Whether regex secret masking needs the complete source before column caps split a match. */
	usesRegexRedaction(): boolean {
		return this.#hasRegexRedaction;
	}

	/** Redact the complete result source before shape splits it into per-line items. */
	redactSource(text: string): string {
		return this.#redact(text);
	}

	async score(
		items: readonly string[],
		context: SpotlightCallContext,
		signal?: AbortSignal,
	): Promise<readonly number[] | null> {
		if (items.length === 0) return [];
		if (signal?.aborted) return null;
		if (!isHttpUrl(this.#url)) return null;

		const redact = this.#redact;
		// Keep the existing wire keys so configured HTTP scorers remain compatible,
		// while supplying the latest real request and model-provided search terms.
		const recentTask = context.recentTask.trim();
		const firstTask = context.task.trim();
		const mergedTask = recentTask
			? firstTask && firstTask !== recentTask
				? `${recentTask}\nEarlier request: ${firstTask}`
				: recentTask
			: firstTask;
		const intent = context.intent;
		const searchTerms = context.searchTerms.trim();
		const mergedIntent = searchTerms ? (intent ? `${intent} ${searchTerms}` : searchTerms) : intent;
		const state = {
			task: redact(mergedTask),
			commands: context.commands.map(command => redact(command)),
			said: redact(context.said),
			intent: redact(mergedIntent),
		};
		const payload = {
			model: this.#model,
			state,
			source: redact(context.source),
			items: items.map(item => redact(item)),
			questions: {
				line: { probe: probe.trimEnd() },
			},
			thinking: THINKING,
		};

		const deadline = AbortSignal.timeout(this.#timeoutMs);
		const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
		try {
			const response = await fetch(this.#url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(payload),
				signal: requestSignal,
				redirect: "error",
			});
			const text = await readBoundedResponseText(response, MAX_SPOTLIGHT_RESPONSE_BYTES);
			if (text === null) return null;
			if (!response.ok) return null;
			return parseScores(text, items.length);
		} catch {
			return null;
		}
	}
}
