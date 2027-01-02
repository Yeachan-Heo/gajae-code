import { createHmac, randomBytes } from "node:crypto";
import type { AgentMessage } from "@gajae-code/agent-core";
import type {
	ImageContent,
	Message,
	RedactedThinkingContent,
	TextContent,
	ThinkingContent,
	ToolCall,
} from "@gajae-code/ai/core";
import { carryThinkingPrefixInvalidated } from "@gajae-code/ai/core";
import { copyProviderResolvedToolCall } from "@gajae-code/ai/utils/block-symbols";
import {
	getSessionMessageEntryId,
	type SessionContext,
	transferSessionMessageIdentity,
} from "../session/session-manager";
import { plainSecretVariants } from "./plain-secrets";
import { compileSecretRegex } from "./regex";

// ═══════════════════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════════════════

export interface SecretEntry {
	type: "plain" | "regex";
	content: string;
	mode?: "obfuscate" | "replace";
	replacement?: string;
	flags?: string;
}

// ═══════════════════════════════════════════════════════════════════════════
// Deterministic replacement generation
// ═══════════════════════════════════════════════════════════════════════════

const REPLACEMENT_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/**
 * Domain separator for replace-mode replacement derivation. Distinct from
 * `PLACEHOLDER_DOMAIN` so a value minted under one construction can never be
 * confused with a value minted under the other, even with the same key.
 */
const REPLACEMENT_DOMAIN = "gjc.secret-obfuscation.replacement.v1\0";

/** One HMAC-SHA256 digest block length in bytes. */
const REPLACEMENT_DIGEST_BYTES = 32;

/** Largest accepted byte for uniform rejection sampling (256 - (256 % 62)). */
const REPLACEMENT_REJECT_THRESHOLD = 248;

/**
 * Generate a deterministic, keyed, same-length replacement string from a
 * secret value.
 *
 * COMPATIBILITY CONTRACT (required behavior, must never regress):
 * - Deterministic within a process: the same secret under the same key always
 *   yields the same replacement, independent of entry order or call order.
 * - Same length: `result.length === secret.length` (UTF-16 code units, i.e.
 *   `String.prototype.length` semantics — unchanged from the pre-fix
 *   implementation). Astral-plane characters count as two units, exactly as
 *   they did before.
 * - Allowed characters: output is restricted to `[A-Za-z0-9]` (62 chars).
 * - Explicit `replacement` values in secrets.yml are authoritative and are
 *   never derived; this path runs only when `replacement` is undefined.
 * - Replace mode stays one-way: the derived value is never reversed by
 *   `deobfuscate()`.
 *
 * THREAT MODEL (issue #4166):
 * - Attacker model: an observer sees one or more replacements (model context,
 *   provider-side logs, saved/shared transcripts) and has full knowledge of
 *   the public algorithm. Without the 32-byte obfuscation key they cannot
 *   confirm a candidate secret offline and cannot predict or precompute the
 *   replacement for any secret. The construction is a keyed PRF
 *   (HMAC-SHA256), so output is unpredictable without the key, and keyed
 *   domain separation keeps this construction distinct from the placeholder
 *   construction.
 * - Accepted residual disclosure: the replacement is same-length by design
 *   (required behavior above), so the secret's exact length is still
 *   observable. This is inherent to size-preserving substitution and is
 *   explicitly out of scope; the fix removes the *keyless confirmation*
 *   oracle, not the length signal.
 * - Cross-process stability / key rotation: the process key is generated per
 *   process (`PROCESS_SECRET_OBFUSCATION_KEY`), so derived replacements are
 *   stable within a process and differ across processes or after a key
 *   rotation. This is a deliberate decision, identical in scope to the
 *   obfuscate-mode placeholder behavior. Users who need stable values across
 *   processes or restarts must set an explicit `replacement` in secrets.yml.
 * - Collision/bias: output is a keyed pseudorandom mapping. Two distinct
 *   secrets can in principle collide (birthday bound over the 62^len output
 *   space); for realistic secret lengths this is negligible. Character
 *   distribution is uniform by construction: digest bytes are rejection-
 *   sampled (bytes 248-255 rejected, 256 - (256 % 62) = 248 = 62 * 4), so
 *   every character is exactly equally likely, with no modulo bias.
 * - Empty secrets: a zero-length secret yields an empty replacement and the
 *   obfuscator treats it as a no-op (load-time validation rejects empty
 *   content anyway). Unicode secrets are hashed as UTF-8 bytes, so encoding
 *   is canonical. Very long secrets expand via a counter-based HMAC stream
 *   in O(length) blocks; generation cost is linear in the secret length.
 * - Overlapping secrets and streaming: derivation is per-secret and does not
 *   depend on matching semantics (longest-first overlap handling is
 *   unchanged), and `obfuscate()` runs per complete text payload, so chunked
 *   output (e.g. streamed LLM messages) sees the same deterministic
 *   replacement for the same secret within a process.
 */
function generateDeterministicReplacement(secret: string, key: Uint8Array): string {
	const length = secret.length;
	if (length === 0) return "";
	const chars: string[] = [];
	// CTR-style expansion: HMAC(key, DOMAIN || counter || secret) per 32-byte
	// block. The counter is big-endian and fixed-width, so the stream is
	// unambiguous and never repeats.
	const counter = new Uint8Array(8);
	const counterView = new DataView(counter.buffer);
	let block: Uint8Array | undefined;
	let blockOffset = REPLACEMENT_DIGEST_BYTES;
	let blockIndex = 0;
	while (chars.length < length) {
		if (block === undefined || blockOffset >= REPLACEMENT_DIGEST_BYTES) {
			counterView.setUint32(4, blockIndex, false);
			block = createHmac("sha256", key).update(REPLACEMENT_DOMAIN).update(counter).update(secret, "utf8").digest();
			blockOffset = 0;
			blockIndex++;
		}
		const byte = block[blockOffset++]!;
		if (byte >= REPLACEMENT_REJECT_THRESHOLD) continue;
		chars.push(REPLACEMENT_CHARS[byte % REPLACEMENT_CHARS.length]!);
	}
	return chars.join("");
}

// ═══════════════════════════════════════════════════════════════════════════
// Placeholder format
// ═══════════════════════════════════════════════════════════════════════════

const PLACEHOLDER_DOMAIN = "gjc.secret-obfuscation.placeholder.v1\0";
const PLACEHOLDER_RE = /#GJC1_[A-Za-z0-9_-]{22}#/g;

/** Build a versioned, authenticated placeholder whose identity depends only on the key and secret. */
function buildPlaceholder(secret: string, key: Uint8Array): string {
	const tag = createHmac("sha256", key)
		.update(PLACEHOLDER_DOMAIN)
		.update(secret, "utf8")
		.digest()
		.subarray(0, 16)
		.toString("base64url");
	return `#GJC1_${tag}#`;
}

// ═══════════════════════════════════════════════════════════════════════════
// SecretObfuscator
// ═══════════════════════════════════════════════════════════════════════════

export class SecretObfuscator {
	/** Key used to authenticate reversible placeholders. */
	#placeholderKey: Uint8Array;

	/** Plain secrets: secret → index (known at construction) */
	#plainMappings = new Map<string, number>();

	/** Regex entries (patterns compiled at construction) */
	#regexEntries: Array<{ regex: RegExp; mode: "obfuscate" | "replace"; replacement?: string }> = [];

	/** All obfuscate-mode mappings: index → { secret, placeholder } */
	#obfuscateMappings = new Map<number, { secret: string; placeholder: string }>();

	/** Replace-mode plain mappings: secret → replacement */
	#replaceMappings = new Map<string, string>();

	/** Replace-mode plain mappings sorted longest-first for deterministic longest-match replacement. */
	#sortedReplaceMappings: Array<{ secret: string; replacement: string }> = [];

	/** Obfuscate-mode plain and regex-discovered mappings sorted longest-first. */
	#sortedObfuscateMappings: Array<{ secret: string; index: number; placeholder: string }> = [];

	/** Reverse lookup for obfuscate-mode secrets to avoid scanning mappings. */
	#obfuscateIndexBySecret = new Map<string, number>();

	/** Reverse lookup for deobfuscation: placeholder → secret */
	#deobfuscateMap = new Map<string, string>();

	/** Combined plain-secret regex cache for single-pass replacement. */
	#combinedPlainRegex: RegExp | undefined;
	#combinedPlainReplacementBySecret = new Map<string, string>();
	#combinedPlainRegexDirty = true;
	#useSequentialPlainReplacement = false;

	/** Next available index for regex match discoveries */
	#nextIndex: number;

	/** Whether any secrets were configured */
	#hasAny: boolean;

	constructor(entries: SecretEntry[], key: Uint8Array = randomBytes(32)) {
		if (key.byteLength !== 32) throw new Error("Secret obfuscation key must be 32 bytes");
		this.#placeholderKey = Uint8Array.from(key);
		let index = 0;
		for (const entry of entries) {
			const mode = entry.mode ?? "obfuscate";

			if (entry.type === "plain") {
				if (mode === "obfuscate") {
					const placeholder = buildPlaceholder(entry.content, this.#placeholderKey);
					this.#plainMappings.set(entry.content, index);
					this.#obfuscateMappings.set(index, { secret: entry.content, placeholder });
					this.#deobfuscateMap.set(placeholder, entry.content);
					this.#obfuscateIndexBySecret.set(entry.content, index);
					index++;
				} else {
					// replace mode
					const replacement =
						entry.replacement ?? generateDeterministicReplacement(entry.content, this.#placeholderKey);
					this.#replaceMappings.set(entry.content, replacement);
				}
			} else {
				// regex type — compiled here, matches discovered during obfuscate()
				try {
					const regex = compileSecretRegex(entry.content, entry.flags);
					this.#regexEntries.push({ regex, mode, replacement: entry.replacement });
				} catch {
					// Invalid regex — skip silently (validation happens at load time)
				}
			}
		}
		// Captured output is sanitized before reaching the provider, so a configured
		// plain secret can appear in its sanitized or display form. Register those
		// variants against the same placeholder/replacement as the raw value.
		for (const entry of entries) {
			if (entry.type !== "plain") continue;
			const mode = entry.mode ?? "obfuscate";
			if (mode === "obfuscate") {
				const mappingIndex = this.#obfuscateIndexBySecret.get(entry.content);
				if (mappingIndex === undefined) continue;
				for (const variant of plainSecretVariants(entry.content)) {
					if (variant === entry.content) continue;
					if (this.#plainMappings.has(variant) || this.#replaceMappings.has(variant)) continue;
					this.#plainMappings.set(variant, mappingIndex);
					this.#obfuscateIndexBySecret.set(variant, mappingIndex);
				}
			} else {
				const replacement = this.#replaceMappings.get(entry.content);
				if (replacement === undefined) continue;
				for (const variant of plainSecretVariants(entry.content)) {
					if (variant === entry.content) continue;
					if (this.#plainMappings.has(variant) || this.#replaceMappings.has(variant)) continue;
					this.#replaceMappings.set(variant, replacement);
				}
			}
		}

		this.#nextIndex = index;
		this.#sortedReplaceMappings = [...this.#replaceMappings]
			.sort((a, b) => b[0].length - a[0].length)
			.map(([secret, replacement]) => ({ secret, replacement }));
		this.#sortedObfuscateMappings = [...this.#plainMappings]
			.sort((a, b) => b[0].length - a[0].length)
			.map(([secret, mappingIndex]) => ({
				secret,
				index: mappingIndex,
				placeholder: this.#obfuscateMappings.get(mappingIndex)!.placeholder,
			}));
		this.#hasAny = entries.length > 0;
	}

	/** @internal Preserve learned secrets but isolate further regex discoveries during read-only checks. */
	forkForPreview(): SecretObfuscator {
		const copy = new SecretObfuscator([], this.#placeholderKey);
		copy.#hasAny = this.#hasAny;
		copy.#nextIndex = this.#nextIndex;
		copy.#regexEntries = this.#regexEntries.map(entry => ({ ...entry, regex: new RegExp(entry.regex) }));
		copy.#plainMappings = new Map(this.#plainMappings);
		copy.#replaceMappings = new Map(this.#replaceMappings);
		copy.#sortedReplaceMappings = this.#sortedReplaceMappings.slice();
		copy.#obfuscateMappings = new Map(this.#obfuscateMappings);
		copy.#sortedObfuscateMappings = this.#sortedObfuscateMappings.slice();
		copy.#obfuscateIndexBySecret = new Map(this.#obfuscateIndexBySecret);
		copy.#deobfuscateMap = new Map(this.#deobfuscateMap);
		return copy;
	}

	hasSecrets(): boolean {
		return this.#hasAny;
	}

	/** @internal Git can show just one line of a multiline secret, even in a hunk heading. */
	createGitRedactor() {
		// Git controls paths, diagnostics and status as well as diff lines. Never
		// run a general backtracking expression on any of them. Only allow a
		// short nonempty literal with optional anchors and no regex operators.
		if (
			this.#regexEntries.some(
				({ regex }) =>
					regex.ignoreCase || regex.source.length > 256 || !/^\^?[a-zA-Z0-9 _:-]+\$?$/.test(regex.source),
			)
		) {
			return Object.assign(() => "[Git evidence withheld]", { withholdDiff: true, withholdWorkspace: true });
		}
		const fragments = new Set<string>();
		// Git adds status columns, path prefixes and rename separators. A match
		// anchored to the original filename need not match the decorated text.
		// The allowlist above guarantees a single nonempty literal per pattern.
		for (const { regex } of this.#regexEntries) {
			if (regex.sticky || regex.source.startsWith("^") || regex.source.endsWith("$")) {
				fragments.add(regex.source.replace(/^\^|\$$/g, ""));
			}
		}
		for (const keys of [this.#plainMappings.keys(), this.#replaceMappings.keys()]) {
			for (const secret of keys) {
				if (!/[\r\n]/.test(secret)) continue;
				for (const line of secret.split(/[\r\n]+/)) {
					if (line) fragments.add(line);
				}
			}
		}
		const lines = [...fragments].sort((a, b) => b.length - a.length);
		const redact = (text: string) => {
			let masked = this.obfuscate(text);
			for (const line of lines) masked = masked.replaceAll(line, "[redacted]");
			return masked;
		};
		return Object.assign(redact, { withholdDiff: false, withholdWorkspace: false });
	}

	/** Obfuscate all secrets in text. Bidirectional placeholders for obfuscate mode, one-way for replace mode. */
	obfuscate(text: string): string {
		if (!this.#hasAny) return text;
		let result = this.#obfuscatePlainMappings(text);

		// 3. Process regex entries — discover new matches
		for (const entry of this.#regexEntries) {
			entry.regex.lastIndex = 0;
			const matches = new Set<string>();
			for (;;) {
				const match = entry.regex.exec(result);
				if (match === null) break;
				if (match[0].length === 0) {
					entry.regex.lastIndex++;
					continue;
				}
				matches.add(match[0]);
			}

			for (const matchValue of matches) {
				if (entry.mode === "replace") {
					const replacement =
						entry.replacement ?? generateDeterministicReplacement(matchValue, this.#placeholderKey);
					result = replaceAll(result, matchValue, replacement);
				} else {
					// obfuscate mode — get or create stable index
					let index = this.#findObfuscateIndex(matchValue);
					if (index === undefined) {
						index = this.#nextIndex++;
						const placeholder = buildPlaceholder(matchValue, this.#placeholderKey);
						this.#obfuscateMappings.set(index, { secret: matchValue, placeholder });
						this.#deobfuscateMap.set(placeholder, matchValue);
						this.#obfuscateIndexBySecret.set(matchValue, index);
						this.#insertSortedObfuscateMapping({ secret: matchValue, index, placeholder });
						this.#combinedPlainRegexDirty = true;
					}
					const mapping = this.#obfuscateMappings.get(index)!;
					result = replaceAll(result, matchValue, mapping.placeholder);
				}
			}
		}

		return result;
	}

	/** Deobfuscate obfuscate-mode placeholders back to original secrets. Replace-mode is NOT reversed. */
	deobfuscate(text: string): string {
		if (!this.#hasAny || !text.includes("#")) return text;
		return text.replace(PLACEHOLDER_RE, match => {
			return this.#deobfuscateMap.get(match) ?? match;
		});
	}

	/** Deep-walk an object, deobfuscating all string values. */
	deobfuscateObject<T>(obj: T): T {
		if (!this.#hasAny) return obj;
		return deepWalkStrings(obj, s => this.deobfuscate(s));
	}

	/** Find the obfuscate index for a known secret value. */
	#findObfuscateIndex(secret: string): number | undefined {
		return this.#obfuscateIndexBySecret.get(secret);
	}

	#insertSortedObfuscateMapping(mapping: { secret: string; index: number; placeholder: string }): void {
		let lo = 0;
		let hi = this.#sortedObfuscateMappings.length;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (this.#sortedObfuscateMappings[mid]!.secret.length < mapping.secret.length) {
				hi = mid;
			} else {
				lo = mid + 1;
			}
		}
		this.#sortedObfuscateMappings.splice(lo, 0, mapping);
	}

	#obfuscatePlainMappings(text: string): string {
		this.#ensureCombinedPlainRegex();
		if (this.#useSequentialPlainReplacement) return this.#obfuscatePlainMappingsSequential(text);
		if (!this.#combinedPlainRegex) return text;
		return text.replace(
			this.#combinedPlainRegex,
			match => this.#combinedPlainReplacementBySecret.get(match) ?? match,
		);
	}

	#obfuscatePlainMappingsSequential(text: string): string {
		let result = text;
		for (const mapping of this.#sortedReplaceMappings) {
			result = replaceAll(result, mapping.secret, mapping.replacement);
		}
		for (const mapping of this.#sortedObfuscateMappings) {
			result = replaceAll(result, mapping.secret, mapping.placeholder);
		}
		return result;
	}

	#ensureCombinedPlainRegex(): void {
		if (!this.#combinedPlainRegexDirty) return;
		this.#combinedPlainRegexDirty = false;
		this.#combinedPlainReplacementBySecret = new Map<string, string>();

		const mappings = [
			...this.#sortedReplaceMappings.map(mapping => ({ secret: mapping.secret, replacement: mapping.replacement })),
			...this.#sortedObfuscateMappings.map(mapping => ({
				secret: mapping.secret,
				replacement: mapping.placeholder,
			})),
		];

		this.#useSequentialPlainReplacement = mappings.some((mapping, index) =>
			mappings.some(
				(other, otherIndex) =>
					other.secret.length > 0 &&
					(mapping.replacement.includes(other.secret) ||
						(index !== otherIndex &&
							(mapping.secret.includes(other.secret) || other.secret.includes(mapping.secret)))),
			),
		);
		for (const mapping of mappings) {
			if (!this.#combinedPlainReplacementBySecret.has(mapping.secret))
				this.#combinedPlainReplacementBySecret.set(mapping.secret, mapping.replacement);
		}
		this.#combinedPlainRegex =
			mappings.length > 0
				? new RegExp(mappings.map(mapping => escapeRegex(mapping.secret)).join("|"), "g")
				: undefined;
	}
}

export function deobfuscateSessionContext(
	sessionContext: SessionContext,
	obfuscator: SecretObfuscator | undefined,
): SessionContext {
	if (!obfuscator?.hasSecrets()) return sessionContext;
	const messages = obfuscator.deobfuscateObject(sessionContext.messages);
	if (messages === sessionContext.messages) return sessionContext;
	transferSessionMessageIdentity(sessionContext.messages, messages);
	return { ...sessionContext, messages };
}

// ═══════════════════════════════════════════════════════════════════════════
// Message obfuscation (outbound to LLM)
// ═══════════════════════════════════════════════════════════════════════════

type OutboundBlock = TextContent | ImageContent | ThinkingContent | RedactedThinkingContent | ToolCall;

/** Obfuscate outbound string content and thinking prose before they reach the provider. */
export function obfuscateMessages(obfuscator: SecretObfuscator, messages: Message[]): Message[] {
	return messages.map(msg => obfuscateOutboundMessage(obfuscator, msg));
}

function obfuscateOutboundMessage(obfuscator: SecretObfuscator, msg: Message): Message {
	const content = obfuscateMessageContent(obfuscator, msg);
	const dropSignedCompactionReplay = signedCompactionReplayContainsSecret(obfuscator, msg);
	if (content === msg.content && !dropSignedCompactionReplay) return msg;
	const copy = { ...msg, content } as typeof msg & { providerPayload?: unknown };
	if (dropSignedCompactionReplay) delete copy.providerPayload;
	carryThinkingPrefixInvalidated(msg, copy as typeof msg);
	return copy as typeof msg;
}

/**
 * A persisted signed compaction block cannot be edited without invalidating its
 * signature, so if an active secret appears inside it the block must not be
 * replayed; dropping the payload sends the obfuscated readable summary instead.
 */
function signedCompactionReplayContainsSecret(obfuscator: SecretObfuscator, msg: Message): boolean {
	const payload = (msg as { providerPayload?: { type?: unknown; block?: unknown } }).providerPayload;
	if (payload?.type !== "anthropicCompaction") return false;
	return containsSecretValue(obfuscator, payload.block);
}

function containsSecretValue(obfuscator: SecretObfuscator, value: unknown): boolean {
	if (typeof value === "string") return obfuscator.obfuscate(value) !== value;
	if (Array.isArray(value)) return value.some(item => containsSecretValue(obfuscator, item));
	if (value !== null && typeof value === "object") {
		return Object.values(value as Record<string, unknown>).some(item => containsSecretValue(obfuscator, item));
	}
	return false;
}

function obfuscateMessageContent(obfuscator: SecretObfuscator, msg: Message): Message["content"] {
	if (typeof msg.content === "string") {
		const obfuscated = obfuscator.obfuscate(msg.content);
		return obfuscated === msg.content ? msg.content : obfuscated;
	}
	let changed = false;
	const next: OutboundBlock[] = [];
	for (const block of msg.content as OutboundBlock[]) {
		const updated = obfuscateOutboundBlock(obfuscator, block);
		if (updated === undefined) {
			changed = true;
			continue;
		}
		if (updated !== block) changed = true;
		next.push(updated);
	}
	return (changed ? next : msg.content) as Message["content"];
}

function obfuscateOutboundBlock(obfuscator: SecretObfuscator, block: OutboundBlock): OutboundBlock | undefined {
	switch (block.type) {
		case "text": {
			const text = obfuscator.obfuscate(block.text);
			return text === block.text ? block : { ...block, text };
		}
		case "thinking":
			return obfuscateThinkingBlock(obfuscator, block);
		default:
			return block;
	}
}

/**
 * Unsigned thinking prose is masked in place. A block whose prose would change
 * while a provider signature is still attached is omitted: the signature has to
 * stay paired with the original bytes, and the secret must not be sent.
 */
function obfuscateThinkingBlock(obfuscator: SecretObfuscator, block: ThinkingContent): ThinkingContent | undefined {
	const thinking = obfuscator.obfuscate(block.thinking);
	const summaryText = block.summaryText === undefined ? undefined : obfuscator.obfuscate(block.summaryText);
	const rawText = block.rawText === undefined ? undefined : obfuscator.obfuscate(block.rawText);
	if (thinking === block.thinking && summaryText === block.summaryText && rawText === block.rawText) return block;
	if (block.thinkingSignature) return undefined;
	return {
		...block,
		thinking,
		...(summaryText !== undefined ? { summaryText } : {}),
		...(rawText !== undefined ? { rawText } : {}),
	};
}

// ═══════════════════════════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════════════════════════

/** Replace all occurrences of `search` in `text` with `replacement`. */
function replaceAll(text: string, search: string, replacement: string): string {
	if (search.length === 0 || !text.includes(search)) return text;
	return text.split(search).join(replacement);
}

function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Keep the wire tag type-checked without loading the fresh-audit runtime from this module.
const RESTART_SEED_TYPE: typeof import("../fresh-audit/evidence").FRESH_AUDIT_RESTART_MESSAGE_TYPE =
	"fresh-audit-restart";

function isOpaqueSignedAnthropicCompactionPayload(record: Record<string, unknown>): boolean {
	if (record.type !== "anthropicCompaction") return false;
	const block = record.block;
	if (block === null || typeof block !== "object" || Array.isArray(block)) return false;
	const candidate = block as Record<string, unknown>;
	return (
		candidate.type === "compaction" &&
		typeof candidate.signature === "string" &&
		candidate.signature.trim().length > 0
	);
}

/** Deep-walk an object, transforming all string values. */
function deepWalkStrings<T>(obj: T, transform: (s: string) => string): T {
	if (typeof obj === "string") {
		return transform(obj) as unknown as T;
	}
	if (Array.isArray(obj)) {
		let changed = false;
		const result = obj.map(item => {
			const transformed = deepWalkStrings(item, transform);
			if (transformed !== item) changed = true;
			return transformed;
		});
		return (changed ? result : obj) as unknown as T;
	}
	if (obj !== null && typeof obj === "object") {
		const record = obj as Record<string, unknown>;
		// The signed compaction block is opaque and its signature covers its exact bytes.
		// Deobfuscating a masked placeholder inside it would send the raw secret when replayed.
		if (isOpaqueSignedAnthropicCompactionPayload(record)) {
			return obj;
		}
		// A projected seed was authorized in this exact masked form. File/tool data that
		// happens to contain the same role and type has no session message identity.
		if (
			(record.role === "custom" || record.role === "hookMessage") &&
			record.customType === RESTART_SEED_TYPE &&
			getSessionMessageEntryId(record as unknown as AgentMessage) !== undefined
		) {
			return obj;
		}
		let changed = false;
		const result: Record<string, unknown> = {};
		for (const key of Object.keys(record)) {
			const value = record[key];
			const transformed = deepWalkStrings(value, transform);
			if (transformed !== value) changed = true;
			result[key] = transformed;
		}
		if (changed) {
			copyProviderResolvedToolCall(result, record);
			return result as T;
		}
		return obj;
	}
	return obj;
}
