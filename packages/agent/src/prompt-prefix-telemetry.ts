/**
 * Per-request prompt-prefix telemetry (issue #5946).
 *
 * Provider prompt caches are prefix caches. When a mid-session request sends
 * almost no `cacheRead`, the miss was either caused by the client (it changed
 * bytes the previous request had already sent) or by the provider (routing,
 * eviction, TTL). Comparing each request against the previous request from the
 * same agent separates the two without retaining any prompt text.
 */

import type { Context, Message, Model, PromptPrefixChange, PromptPrefixTelemetry } from "@gajae-code/ai";
import { seedDigest } from "./seed-snapshot";

/**
 * Per-call request options that provider adapters use when serializing the
 * context (e.g. Anthropic drops replayed thinking under a forced tool choice).
 * They are part of the provider-visible request, so a change is client-caused.
 */
export interface PromptPrefixRequestOptions {
	toolChoice?: unknown;
	reasoning?: unknown;
	serviceTier?: unknown;
}

interface PromptPrefixObservation {
	modelKey: string;
	optionsHash: bigint;
	systemHash: bigint;
	toolsHash: bigint;
	messageHashes: BigUint64Array;
	words: Uint32Array;
	messageRoles: Message["role"][];
	messageCsv: string;
	hash: string;
}

const DEFAULT_OPTIONS_HASH = Bun.hash.xxHash64("[null,null,null]");

/** Tool schemas can carry bigint bounds (e.g. 64-bit integer limits), which plain JSON.stringify rejects. */
function bigintSafe(_key: string, value: unknown): unknown {
	return typeof value === "bigint" ? `${value}n` : value;
}

function hashJson(value: unknown): bigint {
	let serialized: string | undefined;
	try {
		serialized = JSON.stringify(value);
	} catch (error) {
		if (!(error instanceof TypeError)) throw error;
		serialized = JSON.stringify(value, bigintSafe);
	}
	return Bun.hash.xxHash64(serialized ?? "null");
}

/**
 * Tracks the last request an agent sent and classifies how the next request's
 * prefix relates to it. One tracker per agent: subagents and side-channel
 * sessions have their own provider cache lineage.
 */
export class PromptPrefixTracker {
	#previous: PromptPrefixObservation | undefined;
	#lastSystemPrompt: string | undefined;
	#lastSystemPromptHash: bigint | undefined;

	/**
	 * Record the exact provider-visible request and classify it against the previous one.
	 * Telemetry must never fail a turn: an unhashable request yields `undefined` and
	 * resets the lineage so the next request is reported as `initial`.
	 */
	observe(
		model: Pick<Model, "provider" | "id">,
		context: Context,
		options: PromptPrefixRequestOptions = {},
	): PromptPrefixTelemetry | undefined {
		try {
			return this.#observe(model, context, options);
		} catch {
			this.#previous = undefined;
			return undefined;
		}
	}

	#observe(
		model: Pick<Model, "provider" | "id">,
		context: Context,
		options: PromptPrefixRequestOptions = {},
	): PromptPrefixTelemetry {
		const modelKey = `${model.provider}/${model.id}`;
		const optionsHash =
			options.toolChoice === undefined && options.reasoning === undefined && options.serviceTier === undefined
				? DEFAULT_OPTIONS_HASH
				: hashJson([options.toolChoice ?? null, options.reasoning ?? null, options.serviceTier ?? null]);
		const rawSystemPrompt = context.systemPrompt;
		let systemHash: bigint;
		if (typeof rawSystemPrompt === "string") {
			if (this.#lastSystemPrompt === rawSystemPrompt && this.#lastSystemPromptHash !== undefined) {
				systemHash = this.#lastSystemPromptHash;
			} else {
				systemHash = hashJson(rawSystemPrompt);
				this.#lastSystemPrompt = rawSystemPrompt;
				this.#lastSystemPromptHash = systemHash;
			}
		} else {
			systemHash = hashJson(rawSystemPrompt ?? []);
		}
		const toolsHash = hashJson(context.tools ?? []);
		const count = context.messages.length;
		const previous = this.#previous;
		// Consume the old buffers in place. On serialization failure observe resets the lineage.
		this.#previous = undefined;
		const roles = previous?.messageRoles ?? [];
		const previousMessages = roles.length;
		let messageHashes = previous?.messageHashes;
		if (!messageHashes || count > messageHashes.length || count * 4 < messageHashes.length) {
			messageHashes = new BigUint64Array(count + (count >>> 2));
		}
		const words = previous?.messageHashes === messageHashes ? previous.words : new Uint32Array(messageHashes.buffer);
		const current: PromptPrefixObservation = {
			modelKey,
			optionsHash,
			systemHash,
			toolsHash,
			messageHashes,
			words,
			messageRoles: roles,
			messageCsv: "",
			hash: "",
		};
		let reusedMessages = 0;
		let divergedRole = count < previousMessages ? roles[count] : undefined;
		const oldWords = previous?.modelKey === modelKey ? previous.words : undefined;
		for (let index = 0; index < count; index++) {
			const message = context.messages[index];
			const digest = seedDigest(message)?.telemetry ?? hashJson(message);
			if (oldWords && index === reusedMessages && index < previousMessages) {
				// Compare both native-order halves without boxing bigint reads. Save them
				// before writing because the views share storage except during resize.
				const offset = index * 2;
				const a = oldWords[offset];
				const b = oldWords[offset + 1];
				messageHashes[index] = digest;
				if (a === words[offset] && b === words[offset + 1]) reusedMessages++;
				else divergedRole = roles[index];
			} else {
				messageHashes[index] = digest;
			}
			roles[index] = message.role;
		}
		roles.length = count;

		let change: PromptPrefixChange;
		if (!previous) change = "initial";
		else if (previous.modelKey !== current.modelKey) change = "model";
		else if (previous.toolsHash !== current.toolsHash) change = "tools";
		else if (previous.systemHash !== current.systemHash) change = "system";
		else if (reusedMessages < previousMessages) change = "messages";
		else if (previous.optionsHash !== current.optionsHash) change = "options";
		else change = "append";

		// Keep only the last request's decimal digests, never message JSON. The
		// legacy hash needs the exact comma-separated bytes, not a rolling hash.
		if (previous && reusedMessages === previousMessages) {
			current.messageCsv = previous.messageCsv;
			if (reusedMessages < count) {
				const suffix = messageHashes.subarray(reusedMessages, count).join(",");
				current.messageCsv += reusedMessages ? `,${suffix}` : suffix;
			}
		} else {
			current.messageCsv = messageHashes.subarray(0, count).join(",");
		}
		if (previous && change === "append" && reusedMessages === count) {
			current.hash = previous.hash;
		} else {
			current.hash = Bun.hash
				.xxHash64(
					`${current.modelKey}|${current.optionsHash}|${current.toolsHash}|${current.systemHash}|${current.messageCsv}`,
				)
				.toString(16)
				.padStart(16, "0");
		}
		this.#previous = current;
		return {
			hash: current.hash,
			messages: count,
			reusedMessages,
			previousMessages,
			change,
			...(change === "messages" ? { divergedRole } : {}),
		};
	}
}
