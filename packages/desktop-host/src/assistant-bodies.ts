import { randomUUID } from "node:crypto";
import type { DesktopMessage } from "./protocol";

// Even worst-case JSON escaping of a slice fits comfortably in a native frame.
const SLICE = 64 * 1024;
/** Replaced chunks stay readable only long enough for an in-flight request to finish. */
const FALLBACK_BYTES = 4 * 1024 * 1024;
const FALLBACK_TTL_MS = 30_000;
/** One previous history page may remain readable, bounded independently of the fallback. */
const PREVIOUS_PAGE_BYTES = 8 * 1024 * 1024;

interface Body {
	serialized: string;
	chunks: string[];
	offsets: number[];
	bytes: number;
}

interface FallbackChunk {
	text: string;
	messageId: string;
	hash: string;
	bytes: number;
	expiresAt: number;
}

export interface AssistantBodiesOptions {
	now?: () => number;
	fallbackBytes?: number;
	fallbackTtlMs?: number;
	previousPageBytes?: number;
}

const changed = () => new Error("This answer has changed. Reload the conversation.");
const fallbackKey = (messageId: string, index: number, hash: string): string =>
	JSON.stringify([messageId, index, hash]);
const utf8Bytes = (value: string): number => Buffer.byteLength(value, "utf8");

/** A display projection only. Never cache raw SDK messages or grant copy/edit authority. */
export class AssistantBodies {
	#bodies = new Map<string, Body>();
	#retained = new Set<string>();
	#previous = new Map<string, Body>();
	#previousBytes = 0;
	#fallback = new Map<string, FallbackChunk>();
	#fallbackBytes = 0;
	/** Distinguishes references issued by this projection store, even for identical content. */
	#issuance: string;
	#now: () => number;
	#fallbackBytesLimit: number;
	#fallbackTtlMs: number;
	#previousPageBytes: number;

	constructor(
		readonly sessionId: string,
		readonly secretEpoch: number,
		options: AssistantBodiesOptions = {},
	) {
		this.#now = options.now ?? Date.now;
		this.#issuance = randomUUID();
		this.#fallbackBytesLimit = options.fallbackBytes ?? FALLBACK_BYTES;
		this.#fallbackTtlMs = options.fallbackTtlMs ?? FALLBACK_TTL_MS;
		this.#previousPageBytes = options.previousPageBytes ?? PREVIOUS_PAGE_BYTES;
	}

	project = (message: DesktopMessage): DesktopMessage => {
		message = this.#identify(message);
		if (!message.blocks && message.text.length < SLICE) return message;
		const serialized = JSON.stringify({ text: message.text, blocks: message.blocks });
		return serialized.length < SLICE ? message : this.#reference(message, serialized);
	};

	fit = (message: DesktopMessage): DesktopMessage => {
		if (message.bodyRef) {
			if (message.bodyRef.sessionId !== this.sessionId || message.bodyRef.secretEpoch !== this.secretEpoch)
				return {
					...message,
					bodyIdentity: undefined,
					bodyRef: undefined,
					text: "",
					blocks: undefined,
					truncated: true,
				};
			return this.#identify(message);
		}
		return this.#reference(this.#identify(message), JSON.stringify({ text: message.text, blocks: message.blocks }));
	};

	#identify(message: DesktopMessage): DesktopMessage {
		const identity = message.bodyIdentity;
		if (identity?.sessionId === this.sessionId && identity.secretEpoch === this.secretEpoch) return message;
		const bodyIdentity = { sessionId: this.sessionId, secretEpoch: this.secretEpoch };
		if (identity) return { ...message, bodyIdentity };
		message.bodyIdentity = bodyIdentity;
		return message;
	}

	#reference(message: DesktopMessage, serialized: string): DesktopMessage {
		let body = this.#bodies.get(message.id);
		if (body?.serialized !== serialized) {
			const prior = body ?? this.#previous.get(message.id);
			if (!body) this.#dropPrevious(message.id);
			const { chunks, offsets } = this.#chunk(serialized, prior);
			if (prior) this.#rememberReplaced(message.id, prior, chunks);
			body = { serialized, chunks, offsets, bytes: utf8Bytes(serialized) };
			this.#bodies.set(message.id, body);
		}
		return {
			...message,
			text: "",
			blocks: undefined,
			bodyRef: { sessionId: this.sessionId, secretEpoch: this.secretEpoch, chunks: body.chunks },
		};
	}

	#chunk(serialized: string, previous?: Body): { chunks: string[]; offsets: number[] } {
		let prefix = 0;
		if (previous) {
			if (serialized.startsWith(previous.serialized)) prefix = previous.serialized.length;
			else {
				const limit = Math.min(previous.serialized.length, serialized.length);
				while (prefix < limit && previous.serialized.charCodeAt(prefix) === serialized.charCodeAt(prefix)) prefix++;
			}
		}
		const chunks: string[] = [];
		const offsets = [0];
		for (let offset = 0, index = 0; offset < serialized.length; index++) {
			let end = Math.min(serialized.length, offset + SLICE);
			if (serialized.charCodeAt(end - 1) >= 0xd800 && serialized.charCodeAt(end - 1) <= 0xdbff) end--;
			const hash =
				previous &&
				index < previous.chunks.length &&
				previous.offsets[index] === offset &&
				previous.offsets[index + 1] === end &&
				end <= prefix
					? previous.chunks[index]!
					: new Bun.CryptoHasher("sha256")
							.update(`${this.secretEpoch}\u0000${this.#issuance}\u0000`)
							.update(serialized.slice(offset, end))
							.digest("hex");
			chunks.push(hash);
			offsets.push(end);
			offset = end;
		}
		return { chunks, offsets };
	}

	#rememberReplaced(messageId: string, previous: Body, nextChunks: string[]): void {
		for (let index = 0; index < previous.chunks.length; index++) {
			const hash = previous.chunks[index]!;
			if (nextChunks[index] === hash) continue;
			const text = previous.serialized.slice(previous.offsets[index], previous.offsets[index + 1]);
			this.#storeFallback(messageId, index, hash, text);
		}
	}

	#storeFallback(messageId: string, index: number, hash: string, text: string): void {
		const now = this.#now();
		this.#pruneFallback(now);
		const bytes = utf8Bytes(text);
		if (bytes > this.#fallbackBytesLimit) return;
		const key = fallbackKey(messageId, index, hash);
		const existing = this.#fallback.get(key);
		if (existing) {
			this.#fallback.delete(key);
			this.#fallbackBytes -= existing.bytes;
		}
		while (this.#fallbackBytes + bytes > this.#fallbackBytesLimit) {
			const oldest = this.#fallback.entries().next().value;
			if (!oldest) break;
			this.#fallback.delete(oldest[0]);
			this.#fallbackBytes -= oldest[1].bytes;
		}
		if (this.#fallbackBytes + bytes > this.#fallbackBytesLimit) return;
		this.#fallback.set(key, { text, messageId, hash, bytes, expiresAt: now + this.#fallbackTtlMs });
		this.#fallbackBytes += bytes;
	}

	/** Every chunk hash this store can still serve, including the previous page and live fallback. */
	liveChunks(): Map<string, Set<string>> {
		this.#pruneFallback(this.#now());
		const live = new Map<string, Set<string>>();
		const add = (messageId: string, hash: string) => {
			let hashes = live.get(messageId);
			if (!hashes) {
				hashes = new Set();
				live.set(messageId, hashes);
			}
			hashes.add(hash);
		};
		for (const [messageId, body] of this.#bodies) for (const hash of body.chunks) add(messageId, hash);
		for (const [messageId, body] of this.#previous) for (const hash of body.chunks) add(messageId, hash);
		for (const entry of this.#fallback.values()) add(entry.messageId, entry.hash);
		return live;
	}

	#pruneFallback(now: number): void {
		for (const [key, entry] of this.#fallback) {
			if (entry.expiresAt > now) continue;
			this.#fallback.delete(key);
			this.#fallbackBytes -= entry.bytes;
		}
	}

	#readFallback(messageId: string, index: number, hash: string): string | undefined {
		const key = fallbackKey(messageId, index, hash);
		const entry = this.#fallback.get(key);
		if (!entry) return undefined;
		if (entry.expiresAt <= this.#now()) {
			this.#fallback.delete(key);
			this.#fallbackBytes -= entry.bytes;
			return undefined;
		}
		return entry.text;
	}

	#dropPrevious(messageId: string): void {
		const body = this.#previous.get(messageId);
		if (!body) return;
		this.#previous.delete(messageId);
		this.#previousBytes -= body.bytes;
	}

	#addPrevious(messageId: string, body: Body): void {
		if (body.bytes > this.#previousPageBytes) return;
		this.#dropPrevious(messageId);
		this.#previous.set(messageId, body);
		this.#previousBytes += body.bytes;
		while (this.#previousBytes > this.#previousPageBytes) {
			const oldest = this.#previous.entries().next().value;
			if (!oldest) break;
			this.#previous.delete(oldest[0]);
			this.#previousBytes -= oldest[1].bytes;
		}
	}

	retain(messages: DesktopMessage[]): void {
		const ids = new Set(messages.filter(message => message.bodyRef).map(message => message.id));
		const same = ids.size === this.#retained.size && [...ids].every(id => this.#retained.has(id));
		const removed: Array<[string, Body]> = [];
		for (const [id, body] of this.#bodies) if (!ids.has(id)) removed.push([id, body]);
		for (const [id] of removed) this.#bodies.delete(id);
		if (same) {
			for (const id of ids) this.#dropPrevious(id);
		} else {
			this.#previous.clear();
			this.#previousBytes = 0;
			// Only rows actually returned on the previous page are a previous page; a row projected
			// for the budget but not returned must not evict it on a repeat page fetch.
			for (const [id, body] of removed) if (this.#retained.has(id)) this.#addPrevious(id, body);
		}
		this.#retained = ids;
	}

	read(params: Record<string, unknown>): { text: string } {
		const { messageId, hash, index, sessionId } = params;
		if (sessionId !== undefined && sessionId !== this.sessionId) throw changed();
		if (
			typeof messageId !== "string" ||
			typeof index !== "number" ||
			!Number.isSafeInteger(index) ||
			index < 0 ||
			typeof hash !== "string"
		)
			throw changed();
		const body = this.#bodies.get(messageId);
		if (body?.chunks[index] === hash)
			return { text: body.serialized.slice(body.offsets[index], body.offsets[index + 1]) };
		const previous = this.#previous.get(messageId);
		if (previous?.chunks[index] === hash)
			return { text: previous.serialized.slice(previous.offsets[index], previous.offsets[index + 1]) };
		const fallback = this.#readFallback(messageId, index, hash);
		if (fallback !== undefined) return { text: fallback };
		throw changed();
	}
}
