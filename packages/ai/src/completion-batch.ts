import { completeSimple } from "./stream";
import type { Api, AssistantMessage, Context, Model, SimpleStreamOptions } from "./types";

export interface CompletionBatchRequest {
	model: Model<Api>;
	context: Context;
	options?: SimpleStreamOptions;
}

export interface CompletionBatchConfig {
	concurrency: number;
	shard?: { index: number; count: number };
	signal?: AbortSignal;
}

export interface CompletionBatchResult {
	index: number;
	result: PromiseSettledResult<AssistantMessage>;
}

/** Run independent completions with a per-shard concurrency limit, preserving input order. */
export async function completeBatch(
	requests: readonly CompletionBatchRequest[],
	config: CompletionBatchConfig,
): Promise<CompletionBatchResult[]> {
	const { concurrency, shard = { index: 0, count: 1 }, signal } = config;
	if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
		throw new RangeError("concurrency must be a positive safe integer");
	}
	const { index: first, count } = shard;
	if (!Number.isSafeInteger(count) || count < 1) {
		throw new RangeError("shard.count must be a positive safe integer");
	}
	if (!Number.isSafeInteger(first) || first < 0 || first >= count) {
		throw new RangeError("shard.index must be a safe integer in [0, shard.count)");
	}
	signal?.throwIfAborted();
	const size = Math.max(0, Math.ceil((requests.length - first) / count));
	const results = new Array<CompletionBatchResult>(size);
	let next = 0;
	async function worker(): Promise<void> {
		while (next < size && !signal?.aborted) {
			const slot = next++;
			const index = first + slot * count;
			try {
				const { model, context, options } = requests[index]!;
				const requestSignal = signal && options?.signal ? AbortSignal.any([signal, options.signal]) : signal;
				const value = await completeSimple(
					model,
					context,
					requestSignal ? { ...options, signal: requestSignal } : options,
				);
				results[slot] = { index, result: { status: "fulfilled", value } };
			} catch (reason) {
				results[slot] = { index, result: { status: "rejected", reason } };
			}
		}
	}

	await Promise.all(Array.from({ length: Math.min(concurrency, size) }, worker));
	signal?.throwIfAborted();
	return results;
}
