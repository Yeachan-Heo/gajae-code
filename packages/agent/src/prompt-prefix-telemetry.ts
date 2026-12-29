/**
 * Per-request prompt-prefix telemetry (issue #5946).
 *
 * Provider prompt caches are prefix caches. When a mid-session request sends
 * almost no `cacheRead`, the miss was either caused by the client (it changed
 * bytes the previous request had already sent) or by the provider (routing,
 * eviction, TTL). Comparing each request against the previous request from the
 * same agent separates the two without retaining any prompt text.
 */

import * as util from "node:util";
import type { Context, Message, Model, PromptPrefixChange, PromptPrefixTelemetry } from "@gajae-code/ai";
import { isFrozenJsonSnapshot } from "./append-only-context";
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
	structuralWords: Uint32Array;
	structuralValid: Uint8Array;
	messageRoles: Message["role"][];
	messageCsv: string;
	hash: string;
}

const DEFAULT_OPTIONS_HASH = Bun.hash.xxHash64("[null,null,null]");
const EMPTY_ARRAY_HASH = Bun.hash.xxHash64("[]");

// Trusted deeply-frozen JSON trees (created by append-only-context.ts or verified deeply frozen).
const frozenDigestCache = new WeakMap<object, bigint>();
// Mutable message digest cache validated via zero-alloc structural hashing.
// Retains only numeric digests — never prompt text.
const mutableMessageCache = new WeakMap<object, { h1: number; h2: number; digest: bigint }>();

const lookupGetter = (Object.prototype as { __lookupGetter__(key: string): unknown }).__lookupGetter__;
const STRUCT_OUT = new Uint32Array(2);
const NUMBER_F64 = new Float64Array(1);
const NUMBER_U32 = new Uint32Array(NUMBER_F64.buffer);

const TAG_NULL = 0x01;
const TAG_FALSE = 0x02;
const TAG_TRUE = 0x03;
const TAG_NUMBER = 0x04;
const TAG_STRING = 0x05;
const TAG_BIGINT = 0x06;
const TAG_ARRAY_START = 0x07;
const TAG_ARRAY_END = 0x08;
const TAG_OBJECT_START = 0x09;
const TAG_OBJECT_KEY = 0x0a;
const TAG_OBJECT_END = 0x0b;
const SIMD_STRING_MIN_LENGTH = 24;

interface StructuralHashState {
	h1: number;
	h2: number;
	active: Set<object>;
}

const SHARED_HASH_STATE: StructuralHashState = { h1: 0, h2: 0, active: new Set<object>() };
let sharedHashStateInUse = false;

function mix32(state: StructuralHashState, v: number): void {
	let h1 = (state.h1 ^ v) | 0;
	h1 = Math.imul(h1, 0x85ebca6b);
	h1 ^= h1 >>> 13;
	state.h1 = h1;
	let h2 = (state.h2 + Math.imul(v, 0xc2b2ae35)) | 0;
	h2 = (h2 << 15) | (h2 >>> 17);
	state.h2 = Math.imul(h2, 0x27d4eb2f);
}

function mixStringFast(state: StructuralHashState, str: string): void {
	const len = str.length;
	mix32(state, TAG_STRING);
	mix32(state, len);
	// Native SIMD xxHash64 for well-formed strings avoids O(chars) JS loops on large
	// tool outputs/messages; lone surrogates fall back to code-unit mixing because
	// UTF-8 encoding collapses unpaired surrogates to U+FFFD.
	if (len >= SIMD_STRING_MIN_LENGTH && str.isWellFormed()) {
		const digest = Bun.hash.xxHash64(str);
		mix32(state, Number(digest & 0xffff_ffffn));
		mix32(state, Number((digest >> 32n) & 0xffff_ffffn));
		return;
	}
	for (let i = 0; i < len; i++) {
		mix32(state, str.charCodeAt(i));
	}
}

function hashPlainJsonFast(state: StructuralHashState, value: unknown, allowBigInt: boolean): boolean {
	if (value === null) {
		mix32(state, TAG_NULL);
		return true;
	}
	const type = typeof value;
	if (type === "string") {
		mixStringFast(state, value as string);
		return true;
	}
	if (type === "number") {
		const num = value as number;
		if (!Number.isFinite(num)) {
			mix32(state, TAG_NULL);
		} else {
			NUMBER_F64[0] = num === 0 ? 0 : num;
			mix32(state, TAG_NUMBER);
			mix32(state, NUMBER_U32[0]!);
			mix32(state, NUMBER_U32[1]!);
		}
		return true;
	}
	if (type === "boolean") {
		mix32(state, value ? TAG_TRUE : TAG_FALSE);
		return true;
	}
	if (type === "bigint") {
		if (!allowBigInt) return false;
		mix32(state, TAG_BIGINT);
		mixStringFast(state, (value as bigint).toString());
		return true;
	}
	if (type !== "object") return false;
	const obj = value as object;
	if (util.types.isProxy(obj) || "toJSON" in obj) return false;
	if (state.active.has(obj)) return false;
	if (Array.isArray(obj)) {
		if (Object.getPrototypeOf(obj) !== Array.prototype) return false;
		state.active.add(obj);
		mix32(state, TAG_ARRAY_START);
		const len = obj.length;
		mix32(state, len);
		for (let i = 0; i < len; i++) {
			if (!Object.hasOwn(obj, i)) {
				mix32(state, TAG_NULL);
				continue;
			}
			if (lookupGetter.call(obj, String(i))) {
				state.active.delete(obj);
				return false;
			}
			const item: unknown = obj[i];
			const it = typeof item;
			if (it === "undefined" || it === "function" || it === "symbol") {
				mix32(state, TAG_NULL);
			} else if (!hashPlainJsonFast(state, item, allowBigInt)) {
				state.active.delete(obj);
				return false;
			}
		}
		mix32(state, TAG_ARRAY_END);
		state.active.delete(obj);
		return true;
	}
	if (Object.getPrototypeOf(obj) !== Object.prototype) return false;
	state.active.add(obj);
	mix32(state, TAG_OBJECT_START);
	let emitted = 0;
	const record = obj as Record<string, unknown>;
	for (const key of Object.keys(obj)) {
		if (lookupGetter.call(obj, key)) {
			state.active.delete(obj);
			return false;
		}
		const prop: unknown = record[key];
		const pt = typeof prop;
		if (pt === "undefined" || pt === "function" || pt === "symbol") continue;
		mix32(state, TAG_OBJECT_KEY);
		mixStringFast(state, key);
		emitted++;
		if (!hashPlainJsonFast(state, prop, allowBigInt)) {
			state.active.delete(obj);
			return false;
		}
	}
	mix32(state, emitted);
	mix32(state, TAG_OBJECT_END);
	state.active.delete(obj);
	return true;
}

function tryHashPlainJsonFast(value: unknown, out: Uint32Array, allowBigInt = false): boolean {
	const useShared = !sharedHashStateInUse;
	const state = useShared ? SHARED_HASH_STATE : { h1: 0, h2: 0, active: new Set<object>() };
	if (useShared) sharedHashStateInUse = true;
	state.h1 = 0x9e3779b9;
	state.h2 = 0x85ebca6b;
	try {
		if (!hashPlainJsonFast(state, value, allowBigInt)) return false;
		mix32(state, state.h2);
		mix32(state, state.h1);
		out[0] = state.h1 >>> 0;
		out[1] = state.h2 >>> 0;
		return true;
	} finally {
		state.active.clear();
		if (useShared) sharedHashStateInUse = false;
	}
}

function isDeeplyFrozenPlainJsonNode(value: unknown, active: Set<object>): boolean {
	if (value === null || typeof value !== "object") return true;
	if (!Object.isFrozen(value) || util.types.isProxy(value) || "toJSON" in value) return false;
	if (active.has(value)) return false;
	if (Array.isArray(value)) {
		if (Object.getPrototypeOf(value) !== Array.prototype) return false;
		active.add(value);
		for (let i = 0; i < value.length; i++) {
			if (!Object.hasOwn(value, i)) continue;
			if (lookupGetter.call(value, String(i))) {
				active.delete(value);
				return false;
			}
			if (!isDeeplyFrozenPlainJsonNode(value[i], active)) {
				active.delete(value);
				return false;
			}
		}
		active.delete(value);
		return true;
	}
	if (Object.getPrototypeOf(value) !== Object.prototype) return false;
	active.add(value);
	const record = value as Record<string, unknown>;
	for (const key of Object.keys(value)) {
		if (lookupGetter.call(value, key)) {
			active.delete(value);
			return false;
		}
		if (!isDeeplyFrozenPlainJsonNode(record[key], active)) {
			active.delete(value);
			return false;
		}
	}
	active.delete(value);
	return true;
}

function isDeeplyFrozenPlainJson(value: object): boolean {
	if (!Object.isFrozen(value)) return false;
	return isDeeplyFrozenPlainJsonNode(value, new Set<object>());
}

function isPlainArray(value: unknown): value is readonly unknown[] {
	return (
		Array.isArray(value) &&
		!util.types.isProxy(value) &&
		Object.getPrototypeOf(value) === Array.prototype &&
		!("toJSON" in value)
	);
}

function isPlainStringArray(value: readonly unknown[]): value is readonly string[] {
	for (let i = 0; i < value.length; i++) {
		if (!Object.hasOwn(value, i) || lookupGetter.call(value, String(i)) || typeof value[i] !== "string") {
			return false;
		}
	}
	return true;
}

function getOrComputeFrozenDigest(value: object): bigint {
	let cached = frozenDigestCache.get(value);
	if (cached === undefined) {
		cached = hashJson(value);
		frozenDigestCache.set(value, cached);
	}
	return cached;
}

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
	#lastSystemPromptStr: string | undefined;
	#lastSystemPromptArr: readonly string[] | undefined;
	#lastSystemPromptHash: bigint | undefined;
	#lastToolsLength = -1;
	#lastToolsH1 = 0;
	#lastToolsH2 = 0;
	#lastToolsHash: bigint | undefined;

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
			this.#lastSystemPromptStr = undefined;
			this.#lastSystemPromptArr = undefined;
			this.#lastSystemPromptHash = undefined;
			this.#lastToolsLength = -1;
			this.#lastToolsHash = undefined;
			return undefined;
		}
	}

	#hashSystemPrompt(rawSystemPrompt: Context["systemPrompt"]): bigint {
		if (rawSystemPrompt === undefined) return EMPTY_ARRAY_HASH;
		if (typeof rawSystemPrompt === "string") {
			if (this.#lastSystemPromptStr === rawSystemPrompt && this.#lastSystemPromptHash !== undefined) {
				return this.#lastSystemPromptHash;
			}
			const digest = hashJson(rawSystemPrompt);
			this.#lastSystemPromptStr = rawSystemPrompt;
			this.#lastSystemPromptArr = undefined;
			this.#lastSystemPromptHash = digest;
			return digest;
		}
		if (isFrozenJsonSnapshot(rawSystemPrompt)) {
			return getOrComputeFrozenDigest(rawSystemPrompt);
		}
		if (isPlainArray(rawSystemPrompt)) {
			if (rawSystemPrompt.length === 0) return EMPTY_ARRAY_HASH;
			const cachedArr = this.#lastSystemPromptArr;
			if (
				cachedArr !== undefined &&
				this.#lastSystemPromptHash !== undefined &&
				cachedArr.length === rawSystemPrompt.length
			) {
				let matched = true;
				for (let i = 0; i < cachedArr.length; i++) {
					if (
						!Object.hasOwn(rawSystemPrompt, i) ||
						lookupGetter.call(rawSystemPrompt, String(i)) ||
						rawSystemPrompt[i] !== cachedArr[i]
					) {
						matched = false;
						break;
					}
				}
				if (matched) return this.#lastSystemPromptHash;
			}
			const digest = hashJson(rawSystemPrompt);
			if (isPlainStringArray(rawSystemPrompt)) {
				this.#lastSystemPromptStr = undefined;
				this.#lastSystemPromptArr = rawSystemPrompt.slice();
				this.#lastSystemPromptHash = digest;
			} else {
				this.#lastSystemPromptStr = undefined;
				this.#lastSystemPromptArr = undefined;
				this.#lastSystemPromptHash = undefined;
			}
			return digest;
		}
		return hashJson(rawSystemPrompt);
	}

	#hashTools(rawTools: Context["tools"]): bigint {
		if (rawTools === undefined) return EMPTY_ARRAY_HASH;
		// Provider schema adapters in `@gajae-code/ai` stamp non-enumerable symbol
		// caches onto `tool.parameters`, so `StablePrefix.toContext().tools` keeps
		// `tool.parameters` extensible rather than deeply frozen. Validate via the
		// zero-alloc structural hasher (which ignores Symbol stamps while catching
		// any enumerable mutation to `tool.parameters` or `customFormat`).
		if (isPlainArray(rawTools)) {
			if (rawTools.length === 0) return EMPTY_ARRAY_HASH;
			if (tryHashPlainJsonFast(rawTools, STRUCT_OUT, true)) {
				const h1 = STRUCT_OUT[0]!;
				const h2 = STRUCT_OUT[1]!;
				if (
					this.#lastToolsHash !== undefined &&
					this.#lastToolsLength === rawTools.length &&
					this.#lastToolsH1 === h1 &&
					this.#lastToolsH2 === h2
				) {
					return this.#lastToolsHash;
				}
				const digest = hashJson(rawTools);
				this.#lastToolsLength = rawTools.length;
				this.#lastToolsH1 = h1;
				this.#lastToolsH2 = h2;
				this.#lastToolsHash = digest;
				return digest;
			}
		}
		return hashJson(rawTools);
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
		const systemHash = this.#hashSystemPrompt(context.systemPrompt);
		const toolsHash = this.#hashTools(context.tools);
		const count = context.messages.length;
		const previous = this.#previous;
		// Consume the old buffers in place. On serialization failure observe resets the lineage.
		this.#previous = undefined;
		const roles = previous?.messageRoles ?? [];
		const previousMessages = roles.length;
		const prevMessageHashes = previous?.messageHashes;
		const prevStructuralWords = previous?.structuralWords;
		const prevStructuralValid = previous?.structuralValid;

		const needsResize =
			!prevMessageHashes || count > prevMessageHashes.length || count * 4 < prevMessageHashes.length;
		const messageHashes: BigUint64Array = needsResize ? new BigUint64Array(count + (count >>> 2)) : prevMessageHashes;
		const words = prevMessageHashes === messageHashes ? previous!.words : new Uint32Array(messageHashes.buffer);
		const structuralWords =
			!needsResize && prevStructuralWords ? prevStructuralWords : new Uint32Array(messageHashes.length * 2);
		const structuralValid =
			!needsResize && prevStructuralValid ? prevStructuralValid : new Uint8Array(messageHashes.length);

		const current: PromptPrefixObservation = {
			modelKey,
			optionsHash,
			systemHash,
			toolsHash,
			messageHashes,
			words,
			structuralWords,
			structuralValid,
			messageRoles: roles,
			messageCsv: "",
			hash: "",
		};
		let reusedMessages = 0;
		let divergedRole = count < previousMessages ? roles[count] : undefined;
		const oldWords = previous?.modelKey === modelKey ? previous.words : undefined;
		for (let index = 0; index < count; index++) {
			const message = context.messages[index];
			const offset = index * 2;
			const canReusePrefix = oldWords !== undefined && index === reusedMessages && index < previousMessages;
			// Capture previous slot metadata BEFORE writing because buffers share storage except during resize.
			const a = canReusePrefix ? oldWords[offset]! : 0;
			const b = canReusePrefix ? oldWords[offset + 1]! : 0;
			const hasPrevSlot = previous !== undefined && index < previousMessages;
			const prevValid = hasPrevSlot ? prevStructuralValid![index]! : 0;
			const prevH1 = prevValid ? prevStructuralWords![offset]! : 0;
			const prevH2 = prevValid ? prevStructuralWords![offset + 1]! : 0;

			let digest: bigint;
			const seed = seedDigest(message);
			if (seed !== undefined) {
				digest = seed.telemetry;
				structuralValid[index] = 0;
			} else if (typeof message === "object" && message !== null) {
				const cachedFrozen = frozenDigestCache.get(message);
				if (cachedFrozen !== undefined) {
					digest = cachedFrozen;
					structuralValid[index] = 0;
				} else if (isFrozenJsonSnapshot(message) || isDeeplyFrozenPlainJson(message)) {
					digest = getOrComputeFrozenDigest(message);
					structuralValid[index] = 0;
				} else if (tryHashPlainJsonFast(message, STRUCT_OUT, true)) {
					const h1 = STRUCT_OUT[0]!;
					const h2 = STRUCT_OUT[1]!;
					if (prevValid === 1 && prevH1 === h1 && prevH2 === h2) {
						digest = prevMessageHashes![index]!;
					} else {
						const cached = mutableMessageCache.get(message);
						if (cached && cached.h1 === h1 && cached.h2 === h2) {
							digest = cached.digest;
						} else {
							digest = hashJson(message);
							if (cached) {
								cached.h1 = h1;
								cached.h2 = h2;
								cached.digest = digest;
							} else {
								mutableMessageCache.set(message, { h1, h2, digest });
							}
						}
					}
					structuralWords[offset] = h1;
					structuralWords[offset + 1] = h2;
					structuralValid[index] = 1;
				} else {
					structuralValid[index] = 0;
					digest = hashJson(message);
				}
			} else {
				structuralValid[index] = 0;
				digest = hashJson(message);
			}

			messageHashes[index] = digest;
			if (canReusePrefix) {
				if (a === words[offset] && b === words[offset + 1]) reusedMessages++;
				else divergedRole = roles[index];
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
