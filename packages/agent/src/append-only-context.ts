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
import { isZodSchema } from "@gajae-code/ai/agent-runtime";
import { carryThinkingPrefixInvalidated } from "@gajae-code/ai/providers/transform-messages";
import { isIntentFieldDisabled } from "@gajae-code/ai/utils/intent-field";
import { normalizeTools } from "./agent-loop";
import { seedDigest, snapshotSeedMessage } from "./seed-snapshot";
import type { AgentContext, AgentTool } from "./types";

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

/** Lightweight signature of a source `AgentTool` used to detect in-place edits without re-normalizing. */
interface SourceToolSignature {
	tool: AgentTool;
	name: string;
	description: string | undefined;
	parameters: unknown;
	parametersHasDigest: boolean;
	parametersH1: number;
	parametersH2: number;
	strict: boolean | undefined;
	customFormat: unknown;
	customFormatHasDigest: boolean;
	customFormatH1: number;
	customFormatH2: number;
	customWireName: string | undefined;
	intent: AgentTool["intent"];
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
	#providerTools: Tool[] | null = null;
	#version = 0;
	#sourceToolSigs: SourceToolSignature[] | null = null;
	#sourceIntentTracing: boolean | null = null;
	#sourceIntentDisabled: boolean | null = null;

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
		this.#sourceToolSigs = null;
		this.#sourceIntentTracing = null;
		this.#sourceIntentDisabled = null;
		if (fingerprint !== snapshot.fingerprint) {
			throw new Error(
				`StablePrefix.importSnapshot() fingerprint mismatch: expected ${fingerprint}, received ${snapshot.fingerprint}`,
			);
		}
		freezeOwnedTree(systemPrompt);
		freezeOwnedTree(tools);
		this.#snapshot = { systemPrompt, tools, fingerprint, intentTracing: snapshot.intentTracing };
		this.#providerTools = null;
		this.#version++;
	}

	/**
	 * Build or rebuild from live context.
	 * Returns `true` if the prefix actually changed (cache miss imminent).
	 */
	build(context: AgentContext, options: BuildOptions): boolean {
		const intentDisabled = isIntentFieldDisabled();
		if (
			this.#snapshot &&
			this.#sourceToolSigs !== null &&
			this.#sourceIntentTracing === options.intentTracing &&
			this.#sourceIntentDisabled === intentDisabled &&
			systemPromptMatchesSnapshot(context.systemPrompt, this.#snapshot.systemPrompt) &&
			toolsMatchSource(context.tools, this.#sourceToolSigs)
		) {
			return false;
		}
		const snapshot = takeSnapshot(context, options);
		const sourceToolSigs = captureSourceToolSignatures(context.tools);
		if (this.#snapshot && this.#snapshot.fingerprint === snapshot.fingerprint) {
			this.#sourceToolSigs = sourceToolSigs;
			this.#sourceIntentTracing = options.intentTracing;
			this.#sourceIntentDisabled = intentDisabled;
			return false;
		}
		this.#snapshot = snapshot;
		this.#providerTools = null;
		this.#sourceToolSigs = sourceToolSigs;
		this.#sourceIntentTracing = options.intentTracing;
		this.#sourceIntentDisabled = intentDisabled;
		this.#version++;
		return true;
	}

	/** Force rebuild on the next `build()` call. */
	invalidate(): void {
		this.#snapshot = null;
		this.#providerTools = null;
		this.#sourceToolSigs = null;
		this.#sourceIntentTracing = null;
		this.#sourceIntentDisabled = null;
	}

	/**
	 * Returns the cached frozen system prompt and a provider-safe tool array.
	 *
	 * `#snapshot.tools` is deeply frozen so callers can never corrupt the
	 * canonical snapshot or its fingerprint. Provider schema utilities in
	 * `@gajae-code/ai` (`toolWireSchema`, `normalizeAnthropicToolSchema`,
	 * `normalizeSchemaForGoogle`, `normalizeSchemaForCCA`, `toStrictSchema`)
	 * legitimately stamp non-enumerable symbol caches directly onto
	 * `tool.parameters` and its nested nodes, which throws on frozen objects.
	 * We therefore freeze the outer `tools` array, each `Tool` wrapper, and
	 * `customFormat`, while keeping `tool.parameters` extensible in a cached
	 * view that is re-materialized from `#snapshot.tools` if its JSON surface
	 * ever diverges.
	 *
	 * @throws if `build()` was never called.
	 */
	toContext(): { systemPrompt: string[]; tools: Tool[] } {
		const s = this.#snapshot;
		if (!s) throw new Error("StablePrefix.toContext() called before build()");
		if (this.#providerTools === null || !providerToolsMatchSnapshot(this.#providerTools, s.tools)) {
			this.#providerTools = createProviderToolsView(s.tools);
		}
		return { systemPrompt: s.systemPrompt, tools: this.#providerTools };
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

	at(index: number): Message | undefined {
		if (index < 0) return undefined;
		const baseLen = this.#base.length;
		return index < baseLen ? this.#base[index] : this.#tail[index - baseLen];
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
	#syncedHashes: bigint[] = [];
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
		const count = normalizedMessages.length;

		// Fast path for non-seeded sessions (the common case): verify already-synced
		// entries by structural snapshot equality against the owned log clones before
		// falling back to zero-alloc structural hashing, and only hash/clone new delta.
		if (seededPrefixLength === 0) {
			const synced = this.#lastSyncCount;
			if (count >= synced) {
				for (let i = 0; i < synced; i++) {
					const candidate = normalizedMessages[i];
					const stored = this.log.at(i);
					if (stored !== undefined && matchesSnapshotValue(candidate, stored)) continue;
					const digest = this.#hashMessage(candidate);
					if (digest === this.#syncedHashes[i]) continue;
					// In-place rewrite detected at `i`: rebuild log cleanly.
					const hashes = this.#syncedHashes.slice(0, i);
					hashes.push(digest);
					for (let j = i + 1; j < count; j++) {
						hashes.push(this.#hashMessage(normalizedMessages[j]));
					}
					this.log.clear();
					for (let j = 0; j < count; j++) {
						this.log.append(cloneMessage(normalizedMessages[j], hashes[j]));
					}
					this.#lastSyncCount = count;
					this.#syncedHashes = hashes;
					return;
				}
				for (let i = synced; i < count; i++) {
					const digest = this.#hashMessage(normalizedMessages[i]);
					this.log.append(cloneMessage(normalizedMessages[i], digest));
					this.#syncedHashes.push(digest);
				}
				this.#lastSyncCount = count;
				return;
			}
			// Compaction — array shrunk.
			this.log.clear();
			const hashes = new Array<bigint>(count);
			for (let i = 0; i < count; i++) {
				const digest = this.#hashMessage(normalizedMessages[i]);
				hashes[i] = digest;
				this.log.append(cloneMessage(normalizedMessages[i], digest));
			}
			this.#lastSyncCount = count;
			this.#syncedHashes = hashes;
			return;
		}

		// Recheck mutable inputs on every sync. Only owned immutable snapshots
		// can reuse digests across turns, including when a fork inherits a fork.
		const compareSeed = this.log.immutablePrefixLength === seededPrefixLength && count >= seededPrefixLength;
		// Check explicit seed entries once. Avoid copying or comparing their
		// digests again on the ordinary append path. If the prefix diverges,
		// reuse the already verified hashes instead of re-reading accessors.
		if (compareSeed) {
			for (let index = 0; index < seededPrefixLength; index++) {
				const message = normalizedMessages[index];
				const seed = this.log.seedAt(index)!;
				if (matchesSnapshotValue(message, seed)) continue;
				const digest = this.#hashMessage(message);
				if (digest === this.#syncedHashes[index]) continue;
				const hashes = this.#syncedHashes.slice(0, index);
				hashes.push(digest);
				for (let i = index + 1; i < count; i++) hashes.push(this.#hashMessage(normalizedMessages[i]));
				this.#syncChild(normalizedMessages, hashes, seededPrefixLength);
				return;
			}
			const syncedTotal = this.#lastSyncCount;
			if (count >= syncedTotal) {
				for (let i = seededPrefixLength; i < syncedTotal; i++) {
					const candidate = normalizedMessages[i];
					const stored = this.log.at(i);
					if (stored !== undefined && matchesSnapshotValue(candidate, stored)) continue;
					const digest = this.#hashMessage(candidate);
					if (digest === this.#syncedHashes[i]) continue;
					const hashes = this.#syncedHashes.slice(0, i);
					hashes.push(digest);
					for (let j = i + 1; j < count; j++) hashes.push(this.#hashMessage(normalizedMessages[j]));
					this.#rebaseToBaseline(normalizedMessages, hashes, seededPrefixLength);
					return;
				}
				for (let i = syncedTotal; i < count; i++) {
					const digest = this.#hashMessage(normalizedMessages[i]);
					this.log.append(cloneMessage(normalizedMessages[i], digest));
					this.#syncedHashes.push(digest);
				}
				this.#lastSyncCount = count;
				return;
			}
			const tail = this.#hashRange(normalizedMessages, seededPrefixLength, count);
			this.#rebaseToBaseline(
				normalizedMessages,
				this.#syncedHashes.slice(0, seededPrefixLength).concat(tail),
				seededPrefixLength,
			);
			return;
		}

		// Child-only histories need neither a synthetic concatenation nor a scan
		// of the immutable prefix. An explicit prefix is possible only if it fits.
		if (this.log.immutablePrefixLength === seededPrefixLength) {
			this.#syncChildDirect(normalizedMessages, seededPrefixLength);
			return;
		}

		let messagesToSync: readonly Message[] = normalizedMessages;
		let hashes = this.#hashRange(normalizedMessages, 0, count);
		const entries = this.log.entries();
		const seedHashes = this.#hashRange(entries, 0, seededPrefixLength);
		if (seedHashes.some((hash, index) => hashes[index] !== hash)) {
			messagesToSync = entries.slice(0, seededPrefixLength).concat(normalizedMessages);
			hashes = seedHashes.concat(hashes);
		}

		// Detect in-place rewrites of already-synced messages via per-message content
		// hashes (no retained full serialized-history string; F5).
		if (
			this.#lastSyncCount > 0 &&
			this.#lastSyncCount <= messagesToSync.length &&
			this.#prefixChanged(hashes, this.#lastSyncCount)
		) {
			// F9: a seeded fork whose inherited prefix changed (e.g. after compaction)
			// rebases onto the new provider context instead of throwing.
			this.#rebaseToBaseline(messagesToSync, hashes, seededPrefixLength);
			return;
		}

		// Compaction — array shrunk. A genuine seeded compaction rebases (F9).
		if (messagesToSync.length < this.#lastSyncCount) {
			this.#rebaseToBaseline(messagesToSync, hashes, seededPrefixLength);
			return;
		}

		for (let index = this.#lastSyncCount; index < messagesToSync.length; index++) {
			this.log.append(cloneMessage(messagesToSync[index], hashes[index]));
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

	#hashMessage(message: unknown): bigint {
		if (message !== null && typeof message === "object") {
			if (frozenClonedTrees.has(message) || seedDigest(message as Message) !== undefined) {
				let cached = frozenStructuralHashes.get(message);
				if (cached === undefined) {
					cached = hashJsonStructural(message);
					frozenStructuralHashes.set(message, cached);
				}
				return cached;
			}
		}
		return hashJsonStructural(message);
	}

	#syncChild(messages: readonly Message[], hashes: bigint[], offset: number): void {
		let synced = this.#lastSyncCount - offset;
		if (synced > messages.length || hashes.some((hash, i) => i < synced && hash !== this.#syncedHashes[offset + i])) {
			this.log.resetToSeed();
			this.#syncedHashes.length = offset;
			synced = 0;
		}
		for (let i = synced; i < messages.length; i++) {
			this.log.append(cloneMessage(messages[i], hashes[i]));
			this.#syncedHashes.push(hashes[i]);
		}
		this.#lastSyncCount = offset + messages.length;
	}

	#syncChildDirect(messages: readonly Message[], offset: number): void {
		const synced = this.#lastSyncCount - offset;
		const count = messages.length;
		if (count >= synced) {
			for (let i = 0; i < synced; i++) {
				const candidate = messages[i];
				const stored = this.log.at(offset + i);
				if (stored !== undefined && matchesSnapshotValue(candidate, stored)) continue;
				const digest = this.#hashMessage(candidate);
				if (digest === this.#syncedHashes[offset + i]) continue;
				const hashes = this.#syncedHashes.slice(offset, offset + i);
				hashes.push(digest);
				for (let j = i + 1; j < count; j++) hashes.push(this.#hashMessage(messages[j]));
				this.#syncChild(messages, hashes, offset);
				return;
			}
			for (let i = synced; i < count; i++) {
				const digest = this.#hashMessage(messages[i]);
				this.log.append(cloneMessage(messages[i], digest));
				this.#syncedHashes.push(digest);
			}
			this.#lastSyncCount = offset + count;
			return;
		}
		this.log.resetToSeed();
		this.#syncedHashes.length = offset;
		for (let i = 0; i < count; i++) {
			const digest = this.#hashMessage(messages[i]);
			this.log.append(cloneMessage(messages[i], digest));
			this.#syncedHashes.push(digest);
		}
		this.#lastSyncCount = offset + count;
	}

	#hashRange(messages: readonly unknown[], start: number, end: number): bigint[] {
		const out = new Array<bigint>(end - start);
		for (let i = start; i < end; i++) out[i - start] = this.#hashMessage(messages[i]);
		return out;
	}

	/** True when any of the first `count` already-synced messages changed content (in-place rewrite). */
	#prefixChanged(hashes: readonly bigint[], count: number): boolean {
		if (count > this.#syncedHashes.length) return false;
		for (let i = 0; i < count; i++) {
			if (hashes[i] !== this.#syncedHashes[i]) return true;
		}
		return false;
	}

	/** F9: reset the log to a new provider-visible baseline after seeded compaction/rebase. */
	#rebaseToBaseline(messages: readonly unknown[], hashes: bigint[], seededPrefixCount: number): void {
		this.log.clear();
		this.log.seed(messages.slice(0, seededPrefixCount) as Message[]);
		for (let index = seededPrefixCount; index < messages.length; index++) {
			this.log.append(cloneMessage(messages[index], hashes[index]));
		}
		this.#lastSyncCount = messages.length;
		this.#seededPrefixCount = seededPrefixCount;
		this.#syncedHashes = hashes;
	}
}

// ---------------------------------------------------------------------------
// Snapshot helpers
// ---------------------------------------------------------------------------

// Owned JSON trees cloned and deeply frozen here. Callers can never forge
// membership, so telemetry and sync can trust object identity in O(1).
const frozenClonedTrees = new WeakSet<object>();
const frozenStructuralHashes = new WeakMap<object, bigint>();

export function isFrozenJsonSnapshot(value: unknown): boolean {
	return typeof value === "object" && value !== null && frozenClonedTrees.has(value);
}

function freezeTreeRecursive(value: unknown): void {
	if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) freezeTreeRecursive(value[i]);
	} else {
		for (const key of Object.keys(value)) {
			freezeTreeRecursive((value as Record<string, unknown>)[key]);
		}
	}
	Object.freeze(value);
}

function freezeOwnedTree(value: unknown): void {
	if (!value || typeof value !== "object") return;
	freezeTreeRecursive(value);
	frozenClonedTrees.add(value);
}

// The Bun runtime exposes this standard Annex B intrinsic. On plain objects
// with known own keys this avoids allocating a descriptor per property.
const lookupGetter = (Object.prototype as { __lookupGetter__(key: string): unknown }).__lookupGetter__;

// Compare mutable candidate trees against an owned detached JSON snapshot
// without allocating serialized content or scanning pointer-identical strings.
// Exotic objects, getters, toJSON, and proxies return false to fall back to hashing.
function matchesSnapshotValue(candidate: unknown, stored: unknown): boolean {
	if (candidate === stored) {
		if (candidate === null || typeof candidate !== "object") return true;
		return frozenClonedTrees.has(candidate) || seedDigest(candidate as Message) !== undefined;
	}
	if (candidate === null || stored === null || typeof candidate !== "object" || typeof stored !== "object") {
		return false;
	}
	if (util.types.isProxy(candidate) || "toJSON" in candidate) return false;
	if (Array.isArray(stored)) {
		if (!Array.isArray(candidate) || Object.getPrototypeOf(candidate) !== Array.prototype) return false;
		const len = stored.length;
		if (candidate.length !== len) return false;
		for (let i = 0; i < len; i++) {
			if (!Object.hasOwn(candidate, i) || lookupGetter.call(candidate, String(i))) return false;
			if (!matchesSnapshotValue(candidate[i], stored[i])) return false;
		}
		return true;
	}
	if (Array.isArray(candidate) || Object.getPrototypeOf(candidate) !== Object.prototype) return false;
	const candidateKeys = Object.keys(candidate);
	const storedKeys = Object.keys(stored);
	if (candidateKeys.length !== storedKeys.length) return false;
	const candidateRecord = candidate as Record<string, unknown>;
	const storedRecord = stored as Record<string, unknown>;
	for (let i = 0; i < candidateKeys.length; i++) {
		const key = candidateKeys[i]!;
		if (key !== storedKeys[i] || lookupGetter.call(candidate, key)) return false;
		if (!matchesSnapshotValue(candidateRecord[key], storedRecord[key])) return false;
	}
	return true;
}

// ---------------------------------------------------------------------------
// Zero-allocation structural JSON hasher
// ---------------------------------------------------------------------------

const FLOAT_SCRATCH = new Float64Array(1);
const FLOAT_U32 = new Uint32Array(FLOAT_SCRATCH.buffer);

const TAG_NULL = 0x11a5c301;
const TAG_FALSE = 0x22b6d402;
const TAG_TRUE = 0x33c7e503;
const TAG_NUMBER = 0x44d8f604;
const TAG_STRING = 0x55e90705;
const TAG_BIGINT = 0x66fa1806;
const TAG_ARRAY_START = 0x770b2907;
const TAG_ARRAY_END = 0x881c3a08;
const TAG_OBJECT_START = 0x992d4b09;
const TAG_OBJECT_END = 0xaa3e5c0a;
const TAG_OBJECT_KEY = 0xbb4f6d0b;

interface StructuralHashState {
	h1: number;
	h2: number;
	active: Set<object>;
}

const SHARED_HASH_STATE: StructuralHashState = { h1: 0, h2: 0, active: new Set<object>() };
let sharedHashStateInUse = false;

function mix32(state: StructuralHashState, v: number): void {
	let h1 = Math.imul(state.h1 ^ v, 0x85ebca6b);
	h1 = (h1 << 13) | (h1 >>> 19);
	let h2 = Math.imul(state.h2 ^ ((v + 0x9e3779b9) | 0), 0xc2b2ae35);
	h2 = (h2 << 15) | (h2 >>> 17);
	state.h1 = (h1 + h2) | 0;
	state.h2 = h2;
}

const HAS_BUN_XXHASH64 = typeof Bun !== "undefined" && typeof Bun.hash?.xxHash64 === "function";

function mixString(state: StructuralHashState, value: string): void {
	const len = value.length;
	let h1 = Math.imul(state.h1 ^ TAG_STRING, 0x85ebca6b);
	h1 = (h1 << 13) | (h1 >>> 19);
	let h2 = Math.imul(state.h2 ^ ((TAG_STRING + 0x9e3779b9) | 0), 0xc2b2ae35);
	h2 = (h2 << 15) | (h2 >>> 17);
	h1 = (h1 + h2) | 0;

	h1 = Math.imul(h1 ^ len, 0x85ebca6b);
	h1 = (h1 << 13) | (h1 >>> 19);
	h2 = Math.imul(h2 ^ ((len + 0x9e3779b9) | 0), 0xc2b2ae35);
	h2 = (h2 << 15) | (h2 >>> 17);
	h1 = (h1 + h2) | 0;

	if (len > 64 && HAS_BUN_XXHASH64 && value.isWellFormed()) {
		const digest = Bun.hash.xxHash64(value);
		const lo = Number(digest & 0xffffffffn) | 0;
		const hi = Number((digest >> 32n) & 0xffffffffn) | 0;
		h1 = Math.imul(h1 ^ lo, 0x85ebca6b);
		h1 = (h1 << 13) | (h1 >>> 19);
		h2 = Math.imul(h2 ^ ((lo + 0x9e3779b9) | 0), 0xc2b2ae35);
		h2 = (h2 << 15) | (h2 >>> 17);
		h1 = (h1 + h2) | 0;

		h1 = Math.imul(h1 ^ hi, 0x85ebca6b);
		h1 = (h1 << 13) | (h1 >>> 19);
		h2 = Math.imul(h2 ^ ((hi + 0x9e3779b9) | 0), 0xc2b2ae35);
		h2 = (h2 << 15) | (h2 >>> 17);
		state.h1 = (h1 + h2) | 0;
		state.h2 = h2;
		return;
	}

	let i = 0;
	for (; i + 1 < len; i += 2) {
		const w = value.charCodeAt(i) | (value.charCodeAt(i + 1) << 16);
		h1 = Math.imul(h1 ^ w, 0x85ebca6b);
		h1 = (h1 << 13) | (h1 >>> 19);
		h2 = Math.imul(h2 ^ ((w + 0x9e3779b9) | 0), 0xc2b2ae35);
		h2 = (h2 << 15) | (h2 >>> 17);
		h1 = (h1 + h2) | 0;
	}
	if (i < len) {
		const w = value.charCodeAt(i);
		h1 = Math.imul(h1 ^ w, 0x85ebca6b);
		h1 = (h1 << 13) | (h1 >>> 19);
		h2 = Math.imul(h2 ^ ((w + 0x9e3779b9) | 0), 0xc2b2ae35);
		h2 = (h2 << 15) | (h2 >>> 17);
		h1 = (h1 + h2) | 0;
	}
	state.h1 = h1;
	state.h2 = h2;
}

function mixNumber(state: StructuralHashState, value: number): void {
	if (!Number.isFinite(value)) {
		mix32(state, TAG_NULL);
		return;
	}
	FLOAT_SCRATCH[0] = value === 0 ? 0 : value;
	mix32(state, TAG_NUMBER);
	mix32(state, FLOAT_U32[0]!);
	mix32(state, FLOAT_U32[1]!);
}

function hashResolvedJson(state: StructuralHashState, value: unknown): void {
	if (value === null) {
		mix32(state, TAG_NULL);
		return;
	}
	const type = typeof value;
	if (type === "string") {
		mixString(state, value as string);
		return;
	}
	if (type === "number") {
		mixNumber(state, value as number);
		return;
	}
	if (type === "boolean") {
		mix32(state, value ? TAG_TRUE : TAG_FALSE);
		return;
	}
	if (type === "bigint") {
		throw new TypeError("Do not know how to serialize a BigInt");
	}
	if (type !== "object") {
		mix32(state, TAG_NULL);
		return;
	}
	const obj = value as object;
	if (Array.isArray(obj)) {
		if (state.active.has(obj)) throw new TypeError("Converting circular structure to JSON");
		state.active.add(obj);
		mix32(state, TAG_ARRAY_START);
		const len = obj.length;
		mix32(state, len);
		for (let i = 0; i < len; i++) {
			if (!Object.hasOwn(obj, i)) {
				mix32(state, TAG_NULL);
				continue;
			}
			let item: unknown = obj[i];
			if (item !== null && typeof item === "object") {
				const toJSON = (item as { toJSON?: unknown }).toJSON;
				if (typeof toJSON === "function") item = toJSON.call(item, String(i));
			}
			const it = typeof item;
			if (it === "undefined" || it === "function" || it === "symbol") {
				mix32(state, TAG_NULL);
			} else {
				hashResolvedJson(state, item);
			}
		}
		mix32(state, TAG_ARRAY_END);
		state.active.delete(obj);
		return;
	}
	const proto = Object.getPrototypeOf(obj);
	if (proto !== Object.prototype && proto !== null) {
		if (obj instanceof Number) {
			mixNumber(state, obj.valueOf());
			return;
		}
		if (obj instanceof String) {
			mixString(state, obj.valueOf());
			return;
		}
		if (obj instanceof Boolean) {
			mix32(state, obj.valueOf() ? TAG_TRUE : TAG_FALSE);
			return;
		}
	}
	if (state.active.has(obj)) throw new TypeError("Converting circular structure to JSON");
	state.active.add(obj);
	mix32(state, TAG_OBJECT_START);
	let emitted = 0;
	const record = obj as Record<string, unknown>;
	for (const key of Object.keys(obj)) {
		let prop: unknown = record[key];
		if (prop !== null && typeof prop === "object") {
			const toJSON = (prop as { toJSON?: unknown }).toJSON;
			if (typeof toJSON === "function") prop = toJSON.call(prop, key);
		}
		const pt = typeof prop;
		if (pt === "undefined" || pt === "function" || pt === "symbol") continue;
		mix32(state, TAG_OBJECT_KEY);
		mixString(state, key);
		emitted++;
		hashResolvedJson(state, prop);
	}
	mix32(state, emitted);
	mix32(state, TAG_OBJECT_END);
	state.active.delete(obj);
}

export function hashJsonStructural(value: unknown): bigint {
	const useShared = !sharedHashStateInUse;
	const state = useShared ? SHARED_HASH_STATE : { h1: 0, h2: 0, active: new Set<object>() };
	if (useShared) sharedHashStateInUse = true;
	state.h1 = 0x9e3779b9;
	state.h2 = 0x85ebca6b;
	try {
		let root: unknown = value;
		if (root !== null && typeof root === "object") {
			const toJSON = (root as { toJSON?: unknown }).toJSON;
			if (typeof toJSON === "function") root = toJSON.call(root, "");
		}
		const rt = typeof root;
		if (rt === "undefined" || rt === "function" || rt === "symbol") {
			mix32(state, TAG_NULL);
		} else {
			hashResolvedJson(state, root);
		}
		// Finalize avalanche across both lanes.
		mix32(state, state.h2);
		mix32(state, state.h1);
		return (BigInt(state.h1 >>> 0) << 32n) | BigInt(state.h2 >>> 0);
	} finally {
		state.active.clear();
		if (useShared) sharedHashStateInUse = false;
	}
}

const PLAIN_HASH_OUT = new Uint32Array(2);

/**
 * Strict zero-alloc structural hash for plain JSON objects/arrays only.
 * Returns false on Proxy, getters, custom prototypes, toJSON, disallowed bigint, or cycles.
 */
function hashPlainJson(state: StructuralHashState, value: unknown, allowBigInt: boolean): boolean {
	if (value === null) {
		mix32(state, TAG_NULL);
		return true;
	}
	const type = typeof value;
	if (type === "string") {
		mixString(state, value as string);
		return true;
	}
	if (type === "number") {
		mixNumber(state, value as number);
		return true;
	}
	if (type === "boolean") {
		mix32(state, value ? TAG_TRUE : TAG_FALSE);
		return true;
	}
	if (type === "bigint") {
		if (!allowBigInt) return false;
		mix32(state, TAG_BIGINT);
		mixString(state, (value as bigint).toString());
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
			} else if (!hashPlainJson(state, item, allowBigInt)) {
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
		mixString(state, key);
		emitted++;
		if (!hashPlainJson(state, prop, allowBigInt)) {
			state.active.delete(obj);
			return false;
		}
	}
	mix32(state, emitted);
	mix32(state, TAG_OBJECT_END);
	state.active.delete(obj);
	return true;
}

/**
 * Compute a zero-alloc 64-bit structural digest (written as two uint32s into `out`)
 * for plain JSON trees without getters/Proxies/toJSON/cycles.
 */
export function tryHashPlainJson(value: unknown, out: Uint32Array, allowBigInt = false): boolean {
	const useShared = !sharedHashStateInUse;
	const state = useShared ? SHARED_HASH_STATE : { h1: 0, h2: 0, active: new Set<object>() };
	if (useShared) sharedHashStateInUse = true;
	state.h1 = 0x9e3779b9;
	state.h2 = 0x85ebca6b;
	try {
		if (!hashPlainJson(state, value, allowBigInt)) return false;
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

function systemPromptMatchesSnapshot(source: readonly string[] | undefined, snapshot: readonly string[]): boolean {
	if (!Array.isArray(source) || source.length !== snapshot.length) return false;
	if (util.types.isProxy(source) || Object.getPrototypeOf(source) !== Array.prototype || "toJSON" in source) {
		return false;
	}
	for (let i = 0; i < snapshot.length; i++) {
		if (!Object.hasOwn(source, i) || lookupGetter.call(source, String(i))) return false;
		if (source[i] !== snapshot[i]) return false;
	}
	return true;
}

function captureSourceToolSignatures(tools: AgentContext["tools"]): SourceToolSignature[] | null {
	if (tools === undefined) return [];
	if (
		!Array.isArray(tools) ||
		util.types.isProxy(tools) ||
		Object.getPrototypeOf(tools) !== Array.prototype ||
		"toJSON" in tools
	) {
		return null;
	}
	const sigs = new Array<SourceToolSignature>(tools.length);
	for (let i = 0; i < tools.length; i++) {
		if (!Object.hasOwn(tools, i) || lookupGetter.call(tools, String(i))) return null;
		const t = tools[i];
		if (!t || typeof t !== "object" || util.types.isProxy(t)) return null;
		const parameters: unknown = t.parameters;
		let parametersHasDigest = false;
		let parametersH1 = 0;
		let parametersH2 = 0;
		if (parameters !== null && typeof parameters === "object" && !isZodSchema(parameters)) {
			if (!tryHashPlainJson(parameters, PLAIN_HASH_OUT, false)) return null;
			parametersHasDigest = true;
			parametersH1 = PLAIN_HASH_OUT[0]!;
			parametersH2 = PLAIN_HASH_OUT[1]!;
		}
		const customFormat: unknown = t.customFormat;
		let customFormatHasDigest = false;
		let customFormatH1 = 0;
		let customFormatH2 = 0;
		if (customFormat !== null && typeof customFormat === "object") {
			if (!tryHashPlainJson(customFormat, PLAIN_HASH_OUT, false)) return null;
			customFormatHasDigest = true;
			customFormatH1 = PLAIN_HASH_OUT[0]!;
			customFormatH2 = PLAIN_HASH_OUT[1]!;
		}
		sigs[i] = {
			tool: t,
			name: t.name,
			description: t.description,
			parameters,
			parametersHasDigest,
			parametersH1,
			parametersH2,
			strict: t.strict,
			customFormat,
			customFormatHasDigest,
			customFormatH1,
			customFormatH2,
			customWireName: t.customWireName,
			intent: t.intent,
		};
	}
	return sigs;
}

function toolsMatchSource(tools: AgentContext["tools"], sigs: readonly SourceToolSignature[]): boolean {
	if (tools === undefined) return sigs.length === 0;
	if (!Array.isArray(tools) || tools.length !== sigs.length) return false;
	if (util.types.isProxy(tools) || Object.getPrototypeOf(tools) !== Array.prototype || "toJSON" in tools) {
		return false;
	}
	for (let i = 0; i < sigs.length; i++) {
		if (!Object.hasOwn(tools, i) || lookupGetter.call(tools, String(i))) return false;
		const t = tools[i];
		const sig = sigs[i]!;
		if (t !== sig.tool) return false;
		if (
			t.name !== sig.name ||
			t.description !== sig.description ||
			t.strict !== sig.strict ||
			t.customWireName !== sig.customWireName ||
			t.intent !== sig.intent ||
			t.parameters !== sig.parameters ||
			t.customFormat !== sig.customFormat
		) {
			return false;
		}
		if (sig.parametersHasDigest) {
			if (
				!tryHashPlainJson(t.parameters, PLAIN_HASH_OUT, false) ||
				PLAIN_HASH_OUT[0] !== sig.parametersH1 ||
				PLAIN_HASH_OUT[1] !== sig.parametersH2
			) {
				return false;
			}
		}
		if (sig.customFormatHasDigest) {
			if (
				!tryHashPlainJson(t.customFormat, PLAIN_HASH_OUT, false) ||
				PLAIN_HASH_OUT[0] !== sig.customFormatH1 ||
				PLAIN_HASH_OUT[1] !== sig.customFormatH2
			) {
				return false;
			}
		}
	}
	return true;
}

function createProviderToolsView(frozenTools: readonly Tool[]): Tool[] {
	const view = new Array<Tool>(frozenTools.length);
	for (let i = 0; i < frozenTools.length; i++) {
		const t = frozenTools[i]!;
		const copy: Tool = {
			...t,
			parameters: cloneJson(t.parameters),
		};
		Object.freeze(copy);
		view[i] = copy;
	}
	return Object.freeze(view) as Tool[];
}

function providerToolsMatchSnapshot(view: readonly Tool[], frozenTools: readonly Tool[]): boolean {
	if (view.length !== frozenTools.length) return false;
	for (let i = 0; i < frozenTools.length; i++) {
		if (!matchesSnapshotValue(view[i]!.parameters, frozenTools[i]!.parameters)) {
			return false;
		}
	}
	return true;
}

function takeSnapshot(context: AgentContext, options: BuildOptions): StablePrefixSnapshot {
	const systemPrompt = cloneJson([...context.systemPrompt]);
	const tools = cloneJson(normalizeTools(context.tools, options.intentTracing) ?? []);
	const fingerprint = computeFingerprint(systemPrompt, tools, options);
	freezeOwnedTree(systemPrompt);
	freezeOwnedTree(tools);
	return {
		systemPrompt,
		tools,
		fingerprint,
		intentTracing: options.intentTracing,
	};
}

/** JSON-clone a message, freeze the owned copy, and keep its identity-based thinking mark. */
function cloneMessage<T>(message: T, structuralDigest?: bigint): T {
	const cloned = cloneJson(message);
	if (message !== null && typeof message === "object" && cloned !== null && typeof cloned === "object") {
		freezeOwnedTree(cloned);
		carryThinkingPrefixInvalidated(message, cloned);
		if (structuralDigest !== undefined) {
			frozenStructuralHashes.set(cloned, structuralDigest);
		}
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
