/**
 * Append-only context mode — stabilizes the byte prefix sent to the LLM
 * across turns so provider prefix caches (DeepSeek, Anthropic, etc.)
 * hit at the maximum possible rate.
 *
 * Two mechanisms:
 *
 * 1. **StablePrefix** — system prompt + tool specs are computed once
 *    and frozen. Subsequent turns reuse the exact same byte sequence
 *    unless `invalidate()` is called (e.g. after MCP reconnect).
 *
 * 2. **AppendOnlyLog** — messages only grow; prior turns are never
 *    re-serialized. Combined with a stable prefix, only the user's new
 *    message delta is a cache miss each turn.
 */

import * as util from "node:util";
import type { Context, Message, Tool } from "@gajae-code/ai";
import { carryThinkingPrefixInvalidated } from "@gajae-code/ai/providers/transform-messages";
import { normalizeTools } from "./agent-loop";
import { seedDigest, snapshotSeedMessage } from "./seed-snapshot";
import type { AgentContext } from "./types";

// ---------------------------------------------------------------------------
// StablePrefix (formerly ImmutablePrefix)
// ---------------------------------------------------------------------------

/** Frozen system prompt + tool spec snapshot. */
export interface StablePrefixSnapshot {
	systemPrompt: string[];
	tools: Tool[];
	fingerprint: string;
	/** Producer's intent-tracing policy used to compute the fingerprint. */
	intentTracing: boolean;
}

/** Options threaded through `build()` so the snapshot reflects loop-time settings. */
export interface BuildOptions {
	/** Inject the `intent` field into tool schemas (must match agent-loop's normalizeTools). */
	intentTracing: boolean;
}

/**
 * A frozen prefix (system prompt + tools) that produces stable byte
 * sequences across `build()` calls.
 *
 * The first `build()` snapshots the live state. Subsequent calls reuse
 * the cached copy until `invalidate()` is called or the live state's
 * fingerprint changes.
 */
export class StablePrefix {
	#snapshot: StablePrefixSnapshot | null = null;
	#version = 0;
	#sourceSystemPrompt: readonly string[] | null = null;
	#sourceTools: AgentContext["tools"] | null = null;
	#sourceIntentTracing: boolean | null = null;

	get fingerprint(): string {
		return this.#snapshot?.fingerprint ?? "<unbuilt>";
	}
	get version(): number {
		return this.#version;
	}
	get built(): boolean {
		return this.#snapshot !== null;
	}

	exportSnapshot(): StablePrefixSnapshot | null {
		return this.#snapshot ? cloneJson(this.#snapshot) : null;
	}

	importSnapshot(snapshot: StablePrefixSnapshot, _options: BuildOptions): void {
		// The snapshot tools were already normalized by `takeSnapshot()` at export
		// time. Re-normalizing the cloned JSON would apply `normalizeTools` a
		// second time, which is not idempotent: a tool whose `intent` policy is a
		// function resolves as "omit" at export (no `intent` injected), but the
		// function value is dropped by `cloneJson`, so a second pass resolves the
		// missing field as "optional" and injects `intent` — changing `parameters` and
		// diverging the recomputed fingerprint from the stored one. Verify against
		// the stored tools as-is; the deep clone still keeps `toContext()` results
		// isolated from later mutation.
		const systemPrompt = cloneJson(snapshot.systemPrompt);
		const tools = cloneJson(snapshot.tools);
		const fingerprint = computeFingerprint(systemPrompt, tools, { intentTracing: snapshot.intentTracing });
		this.#sourceSystemPrompt = null;
		this.#sourceTools = null;
		this.#sourceIntentTracing = null;
		if (fingerprint !== snapshot.fingerprint) {
			throw new Error(
				`StablePrefix.importSnapshot() fingerprint mismatch: expected ${fingerprint}, received ${snapshot.fingerprint}`,
			);
		}
		this.#snapshot = { systemPrompt, tools, fingerprint, intentTracing: snapshot.intentTracing };
		this.#version++;
	}

	/**
	 * Build or rebuild from live context.
	 * Returns `true` if the prefix actually changed (cache miss imminent).
	 */
	build(context: AgentContext, options: BuildOptions): boolean {
		if (
			this.#snapshot &&
			this.#sourceSystemPrompt === context.systemPrompt &&
			this.#sourceTools === context.tools &&
			this.#sourceIntentTracing === options.intentTracing
		) {
			const sourceFingerprint = takeSnapshot(context, options).fingerprint;
			if (this.#snapshot.fingerprint === sourceFingerprint) return false;
		}
		const snapshot = takeSnapshot(context, options);
		if (this.#snapshot && this.#snapshot.fingerprint === snapshot.fingerprint) {
			this.#sourceSystemPrompt = context.systemPrompt;
			this.#sourceTools = context.tools;
			this.#sourceIntentTracing = options.intentTracing;
			return false;
		}
		this.#snapshot = snapshot;
		this.#sourceSystemPrompt = context.systemPrompt;
		this.#sourceTools = context.tools;
		this.#sourceIntentTracing = options.intentTracing;
		this.#version++;
		return true;
	}

	/** Force rebuild on the next `build()` call. */
	invalidate(): void {
		this.#snapshot = null;
		this.#sourceSystemPrompt = null;
		this.#sourceTools = null;
		this.#sourceIntentTracing = null;
	}

	/**
	 * Returns the cached prefix.
	 * @throws if `build()` was never called.
	 */
	toContext(): { systemPrompt: string[]; tools: Tool[] } {
		const s = this.#snapshot;
		if (!s) throw new Error("StablePrefix.toContext() called before build()");
		return { systemPrompt: cloneJson(s.systemPrompt), tools: cloneJson(s.tools) };
	}
}

// ---------------------------------------------------------------------------
// AppendOnlyLog
// ---------------------------------------------------------------------------

/**
 * Append-only message log at the `Message[]` (provider-level) layer.
 *
 * The only mutation path is `replaceTail()`, reserved for compaction.
 * Every other operation is append-only.
 */
export class AppendOnlyLog {
	// Two segments: an immutable vector shared across generations and a
	// transient append buffer. Materialize only at the provider array boundary.
	static readonly #vectors = new WeakSet<readonly Message[]>();
	#base: readonly Message[] = [];
	#tail: Message[] = [];

	get immutablePrefixLength(): number {
		return this.#base.length;
	}

	seedAt(index: number): Message | undefined {
		return this.#base[index];
	}

	/** Install an immutable fork prefix before appending child-local entries. */
	seed(messages: readonly Message[]): void {
		this.#base = AppendOnlyLog.#vectors.has(messages) ? messages : Object.freeze(messages.map(snapshotSeedMessage));
		AppendOnlyLog.#vectors.add(this.#base);
		this.#tail = [];
	}

	resetToSeed(): void {
		this.#tail = [];
	}

	get length(): number {
		return this.#base.length + this.#tail.length;
	}

	append(message: any): void {
		this.#tail.push(message);
	}

	extend(messages: any[]): void {
		for (const m of messages) this.#tail.push(m);
	}

	/** Replace the last entry — only legal for compaction. */
	replaceTail(replacement: any): void {
		if (this.#tail.length) this.#tail[this.#tail.length - 1] = replacement;
		else if (this.#base.length) {
			this.#base = Object.freeze(this.#base.slice(0, -1));
			this.#tail.push(replacement);
		}
	}

	/** Returns a shallow copy of all entries. */
	toMessages(): Message[] {
		return this.#base.length ? this.#base.concat(this.#tail) : this.#tail.slice();
	}

	/** Pure seed vectors can be inherited without copying their index. */
	entries(): readonly Message[] {
		return this.#tail.length ? this.toMessages() : this.#base;
	}

	clear(): void {
		this.#base = [];
		this.#tail = [];
	}
}

// ---------------------------------------------------------------------------
// AppendOnlyContextManager
// ---------------------------------------------------------------------------

/**
 * Manages a stable prefix + append-only log for the agent loop.
 *
 * Call `build(context)` each turn to get a `Context` with stable
 * `systemPrompt` and `tools` and append-only messages. Call
 * `syncMessages(normalizedMessages)` after `convertToLlm` each
 * turn to keep the log in sync.
 *
 * Example:
 * ```
 * const mgr = new AppendOnlyContextManager();
 * const ctx = mgr.build(context);  // first call snapshots prefix
 * mgr.syncMessages(normalized);    // grow the log
 * ctx = mgr.build(context);        // subsequent calls use cache
 * ```
 */
export interface AppendOnlyContextManagerOptions {
	/**
	 * Invoked whenever the stable prefix fingerprint changes on `build()` (a
	 * provider prompt-cache prefix reset). Used for per-session diagnostics; must
	 * not throw. `from` is `<unbuilt>` on the first build.
	 */
	readonly onPrefixChange?: (info: { from: string; to: string; version: number }) => void;
}

export class AppendOnlyContextManager {
	readonly prefix = new StablePrefix();
	readonly log = new AppendOnlyLog();
	/** How many normalized messages were synced into the log as of the last sync. */
	#lastSyncCount = 0;
	/** Per-synced-message content hashes (rolling digest). Detects in-place rewrites without retaining a full serialized-history string. */
	#syncedHashes: (number | bigint)[] = [];
	/** Number of provider-normalized messages that were seeded before child-local messages. */
	#seededPrefixCount = 0;
	readonly #onPrefixChange: AppendOnlyContextManagerOptions["onPrefixChange"];

	constructor(options: AppendOnlyContextManagerOptions = {}) {
		this.#onPrefixChange = options.onPrefixChange;
	}

	static forkFromSeed(args: {
		prefixSnapshot?: StablePrefixSnapshot;
		messages?: readonly Message[];
		options: BuildOptions;
	}): AppendOnlyContextManager {
		const manager = new AppendOnlyContextManager();
		if (args.prefixSnapshot) {
			manager.prefix.importSnapshot(args.prefixSnapshot, args.options);
		}
		if (args.messages) {
			manager.seedNormalizedMessages(args.messages);
		}
		return manager;
	}

	build(context: AgentContext, options: BuildOptions): Context {
		const previousFingerprint = this.prefix.fingerprint;
		const changed = this.prefix.build(context, options);
		if (changed && this.#onPrefixChange) {
			this.#onPrefixChange({
				from: previousFingerprint,
				to: this.prefix.fingerprint,
				version: this.prefix.version,
			});
		}
		const { systemPrompt, tools } = this.prefix.toContext();
		return { systemPrompt, messages: this.log.toMessages(), tools };
	}

	/**
	 * Sync normalized (provider-level) messages into the append-only log.
	 *
	 * Detects both compaction (shorter array) and in-place rewrites
	 * (same length, changed content via a rolling digest).
	 */
	syncMessages(normalizedMessages: any[]): void {
		const seededPrefixLength = this.#seededPrefixCount;
		// Recheck mutable inputs on every sync. Only owned immutable snapshots
		// can reuse digests across turns, including when a fork inherits a fork.
		let messagesToSync = normalizedMessages;
		const compareSeed =
			this.log.immutablePrefixLength === seededPrefixLength && normalizedMessages.length >= seededPrefixLength;
		// Check explicit seed entries once. Avoid copying or comparing their
		// digests again on the ordinary append path. If the prefix diverges,
		// reuse the already verified hashes instead of re-reading accessors.
		let hashes: (number | bigint)[];
		if (compareSeed && seededPrefixLength > 0) {
			let index = 0;
			for (; index < seededPrefixLength; index++) {
				const message = normalizedMessages[index];
				const seed = this.log.seedAt(index)!;
				if (message === seed || matchesTextSnapshot(message, seed)) continue;
				const digest = this.#hashMessage(message);
				if (digest === this.#syncedHashes[index]) continue;
				hashes = this.#syncedHashes.slice(0, index);
				hashes.push(digest);
				for (let i = index + 1; i < normalizedMessages.length; i++)
					hashes.push(this.#hashMessage(normalizedMessages[i]));
				this.#syncChild(normalizedMessages, hashes, seededPrefixLength);
				return;
			}
			const tail = this.#hashRange(normalizedMessages, index, normalizedMessages.length);
			const synced = this.#lastSyncCount - index;
			if (synced <= tail.length && !tail.some((hash, i) => i < synced && hash !== this.#syncedHashes[index + i])) {
				for (let i = synced; i < tail.length; i++) {
					this.log.append(cloneMessage(normalizedMessages[index + i]));
					this.#syncedHashes.push(tail[i]);
				}
				this.#lastSyncCount = normalizedMessages.length;
				return;
			}
			this.#rebaseToBaseline(normalizedMessages, this.#syncedHashes.slice(0, index).concat(tail), index);
			return;
		}
		hashes = this.#hashRange(normalizedMessages, 0, normalizedMessages.length);
		// Child-only histories need neither a synthetic concatenation nor a scan
		// of the immutable prefix. An explicit prefix is possible only if it fits.
		if (seededPrefixLength > 0 && this.log.immutablePrefixLength === seededPrefixLength) {
			const includesSeed = hashes.length >= seededPrefixLength && !this.#prefixChanged(hashes, seededPrefixLength);
			if (!includesSeed) {
				this.#syncChild(normalizedMessages, hashes, seededPrefixLength);
				return;
			}
		} else if (seededPrefixLength > 0) {
			const entries = this.log.entries();
			const seedHashes = this.#hashRange(entries, 0, seededPrefixLength);
			if (seedHashes.some((hash, index) => hashes[index] !== hash)) {
				messagesToSync = entries.slice(0, seededPrefixLength).concat(normalizedMessages);
				hashes = seedHashes.concat(hashes);
			}
		}

		// Detect in-place rewrites of already-synced messages via per-message content
		// hashes (no retained full serialized-history string; F5).
		if (
			this.#lastSyncCount > 0 &&
			this.#lastSyncCount <= messagesToSync.length &&
			this.#prefixChanged(hashes, this.#lastSyncCount)
		) {
			if (this.#seededPrefixCount > 0) {
				// F9: a seeded fork whose inherited prefix changed (e.g. after compaction)
				// rebases onto the new provider context instead of throwing.
				this.#rebaseToBaseline(messagesToSync, hashes, seededPrefixLength);
				return;
			}
			this.log.clear();
			this.#lastSyncCount = 0;
			this.#syncedHashes = [];
		}

		// Compaction — array shrunk. Seeded forks preserve the inherited prefix and
		// append child-local deltas, so a shorter child array is not a compaction signal
		// while a seed prefix is active; a genuine seeded compaction rebases (F9).
		if (messagesToSync.length < this.#lastSyncCount) {
			if (this.#seededPrefixCount > 0) {
				this.#rebaseToBaseline(messagesToSync, hashes, seededPrefixLength);
				return;
			}
			this.log.clear();
			this.#lastSyncCount = 0;
			this.#syncedHashes = [];
		}

		for (let index = this.#lastSyncCount; index < messagesToSync.length; index++) {
			this.log.append(cloneMessage(messagesToSync[index]));
		}

		this.#lastSyncCount = messagesToSync.length;
		this.#syncedHashes = hashes;
	}

	/** Detach mutable inputs; inherited seed entries are deeply immutable and shareable. */
	seedNormalizedMessages(messages: readonly Message[], options?: { reset?: boolean }): void {
		if (this.log.length > 0 && options?.reset !== true) {
			throw new Error("AppendOnlyContextManager.seedNormalizedMessages() cannot seed a non-empty log without reset");
		}
		this.log.seed(messages);
		this.#lastSyncCount = this.log.length;
		this.#syncedHashes = this.#hashRange(this.log.entries(), 0, this.log.length);
		this.#seededPrefixCount = this.log.length;
	}

	/** Reset prefix + log for a model/provider switch while mode stays active. */
	invalidateForModelChange(): void {
		this.prefix.invalidate();
		this.log.clear();
		this.#lastSyncCount = 0;
		this.#syncedHashes = [];
		this.#seededPrefixCount = 0;
	}

	/** Reset the sync cursor AND clear the log. */
	resetSyncCursor(): void {
		this.log.clear();
		this.#lastSyncCount = 0;
		this.#syncedHashes = [];
		this.#seededPrefixCount = 0;
	}

	appendMessage(message: any): void {
		this.log.append(message);
	}

	replaceTailMessage(message: any): void {
		this.log.replaceTail(message);
	}

	/** Release provider-normalized retainers as one history-rewrite transaction. */
	releaseAfterHistoryRewrite(options: { preserveSeededPrefix?: boolean } = {}): void {
		const seeded = options.preserveSeededPrefix === true ? this.#seededPrefixCount : 0;
		const prefix = seeded > 0 ? this.log.entries().slice(0, seeded) : [];
		this.log.seed(prefix);
		this.#lastSyncCount = prefix.length;
		this.#seededPrefixCount = prefix.length;
		this.#syncedHashes = this.#hashRange(prefix, 0, prefix.length);
		this.invalidate();
	}
	invalidate(): void {
		this.prefix.invalidate();
	}

	reset(context: AgentContext, options: BuildOptions): void {
		this.prefix.invalidate();
		this.log.clear();
		this.#lastSyncCount = 0;
		this.#syncedHashes = [];
		this.#seededPrefixCount = 0;
		this.prefix.build(context, options);
	}

	#hashMessage(message: unknown): number | bigint {
		return seedDigest(message as Message)?.sync ?? hashSource(JSON.stringify(message) ?? "null");
	}

	#syncChild(messages: readonly Message[], hashes: (number | bigint)[], offset: number): void {
		let synced = this.#lastSyncCount - offset;
		if (synced > messages.length || hashes.some((hash, i) => i < synced && hash !== this.#syncedHashes[offset + i])) {
			this.log.resetToSeed();
			this.#syncedHashes.length = offset;
			synced = 0;
		}
		for (let i = synced; i < messages.length; i++) {
			this.log.append(cloneMessage(messages[i]));
			this.#syncedHashes.push(hashes[i]);
		}
		this.#lastSyncCount = offset + messages.length;
	}

	#hashRange(messages: readonly unknown[], start: number, end: number): (number | bigint)[] {
		const out = new Array<number | bigint>(end - start);
		for (let i = start; i < end; i++) out[i - start] = this.#hashMessage(messages[i]);
		return out;
	}

	/** True when any of the first `count` already-synced messages changed content (in-place rewrite). */
	#prefixChanged(hashes: readonly (number | bigint)[], count: number): boolean {
		if (count > this.#syncedHashes.length) return false;
		for (let i = 0; i < count; i++) {
			if (hashes[i] !== this.#syncedHashes[i]) return true;
		}
		return false;
	}

	/** F9: reset the log to a new provider-visible baseline after seeded compaction/rebase. */
	#rebaseToBaseline(messages: readonly unknown[], hashes: (number | bigint)[], seededPrefixCount: number): void {
		this.log.clear();
		this.log.seed(messages.slice(0, seededPrefixCount) as Message[]);
		for (let index = seededPrefixCount; index < messages.length; index++) {
			this.log.append(cloneMessage(messages[index]));
		}
		this.#lastSyncCount = messages.length;
		this.#seededPrefixCount = seededPrefixCount;
		this.#syncedHashes = hashes;
	}
}

// ---------------------------------------------------------------------------
// Snapshot helpers
// ---------------------------------------------------------------------------

// The Bun runtime exposes this standard Annex B intrinsic. On plain objects
// with known own keys this avoids allocating a descriptor per property.
const lookupGetter = (Object.prototype as { __lookupGetter__(key: string): unknown }).__lookupGetter__;

// Compare mutable text fields against the detached seed without allocating
// serialized content. Exotic objects and extra metadata retain full JSON checks.
function matchesTextSnapshot(value: unknown, seed: Message): boolean {
	if (
		!seedDigest(seed)?.plainText ||
		!value ||
		typeof value !== "object" ||
		util.types.isProxy(value) ||
		Object.getPrototypeOf(value) !== Object.prototype ||
		"toJSON" in value
	)
		return false;
	const keys = Object.keys(value);
	if (keys.length !== 3 || keys[0] !== "role" || keys[1] !== "content" || keys[2] !== "timestamp") return false;
	const candidate = value as Message;
	return (
		!lookupGetter.call(value, "role") &&
		!lookupGetter.call(value, "content") &&
		!lookupGetter.call(value, "timestamp") &&
		candidate.role === seed.role &&
		candidate.content === seed.content &&
		candidate.timestamp === seed.timestamp
	);
}

function hashSource(source: string): number | bigint {
	return typeof Bun !== "undefined" ? Bun.hash(source) : hashString32(source);
}

function hashString32(value: string): number {
	let hash = 0;
	for (let i = 0; i < value.length; i++) {
		hash = ((hash << 5) - hash + value.charCodeAt(i)) | 0;
	}
	return hash >>> 0;
}

function takeSnapshot(context: AgentContext, options: BuildOptions): StablePrefixSnapshot {
	const systemPrompt = [...context.systemPrompt];
	const tools = normalizeTools(context.tools, options.intentTracing) ?? [];
	return {
		systemPrompt,
		tools,
		fingerprint: computeFingerprint(systemPrompt, tools, options),
		intentTracing: options.intentTracing,
	};
}

/** JSON-clone a message while keeping its identity-based thinking mark, which a plain clone drops. */
function cloneMessage<T>(message: T): T {
	const cloned = cloneJson(message);
	if (message !== null && typeof message === "object" && cloned !== null && typeof cloned === "object") {
		carryThinkingPrefixInvalidated(message, cloned);
	}
	return cloned;
}

export function cloneJson<T>(value: T): T {
	return cloneJsonValue(value) as T;
}

function cloneJsonValue(value: unknown, key = "", applyToJson = true): unknown {
	if (value === null) return null;
	const type = typeof value;
	if (type === "number") return Number.isFinite(value) ? value : null;
	// JSON.stringify drops function/symbol/undefined values (object props
	// omitted, array elements become null via the array walk below).
	if (type === "undefined" || type === "function" || type === "symbol") return undefined;
	if (type !== "object") return value;
	if (applyToJson) {
		// JSON.stringify performs a single Get of `toJSON` per holder/key and
		// serializes the returned replacement WITHOUT re-dispatching the
		// replacement's own toJSON at the same level (nested properties still
		// dispatch normally). Mirror that exactly to keep byte parity.
		const toJSON = (value as { toJSON?: unknown }).toJSON;
		if (typeof toJSON === "function") {
			return cloneJsonValue(toJSON.call(value, key), key, false);
		}
	}
	if (Array.isArray(value)) {
		const cloned: unknown[] = new Array(value.length);
		for (let i = 0; i < value.length; i++) {
			const item = Object.hasOwn(value, i) ? cloneJsonValue(value[i], String(i)) : undefined;
			cloned[i] = item === undefined ? null : item;
		}
		return cloned;
	}
	const cloned: Record<string, unknown> = {};
	for (const key of Object.keys(value as object)) {
		const clonedValue = cloneJsonValue((value as Record<string, unknown>)[key], key);
		if (clonedValue !== undefined) cloned[key] = clonedValue;
	}
	return cloned;
}

function computeFingerprint(systemPrompt: string[], tools: Tool[], options: BuildOptions): string {
	const payload = JSON.stringify({
		s: systemPrompt,
		t: tools.map(t => ({
			n: t.name,
			d: t.description,
			p: t.parameters,
			s: t.strict,
			cf: t.customFormat,
			cw: t.customWireName,
		})),
		i: options.intentTracing,
	});
	let hash = 0;
	for (let i = 0; i < payload.length; i++) {
		hash = ((hash << 5) - hash + payload.charCodeAt(i)) | 0;
	}
	return (hash >>> 0).toString(36);
}
