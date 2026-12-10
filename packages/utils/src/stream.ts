import { createAbortableStream } from "./abortable";

const LF = 0x0a;
const CR = 0x0d;
const EMPTY_BYTES = new Uint8Array(0);
type JsonlChunkResult = {
	values: unknown[];
	error: unknown;
	read: number;
	done: boolean;
};

function parseJsonlChunkCompat(input: Uint8Array, beg?: number, end?: number): JsonlChunkResult;
function parseJsonlChunkCompat(input: string): JsonlChunkResult;
function parseJsonlChunkCompat(input: Uint8Array | string, beg?: number, end?: number): JsonlChunkResult {
	if (typeof input === "string") {
		const { values, error, read, done } = Bun.JSONL.parseChunk(input);
		return { values, error, read, done };
	}
	const start = beg ?? 0;
	const stop = end ?? input.length;
	const { values, error, read, done } = Bun.JSONL.parseChunk(input, start, stop);
	return { values, error, read, done };
}

export async function* readLines(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
	const buffer = new ConcatSink();
	const source = createAbortableStream(stream, signal);
	try {
		for await (const chunk of source) {
			for (const line of buffer.appendAndFlushLines(chunk)) {
				yield line;
			}
		}
		if (!buffer.isEmpty) {
			const tail = buffer.flush();
			if (tail) {
				buffer.clear();
				yield tail;
			}
		}
	} catch (err) {
		// Abort errors are expected — just stop the generator.
		if (signal?.aborted) return;
		throw err;
	}
}

export type JsonlLineObserver = (raw: string) => void;

function notifyJsonlLineObserver(observer: JsonlLineObserver | undefined, raw: string): void {
	if (!observer) return;
	try {
		observer(raw);
	} catch {
		// Diagnostic observers must never perturb provider stream consumption.
	}
}

export async function* readJsonl<T>(
	stream: ReadableStream<Uint8Array>,
	signal?: AbortSignal,
	onLine?: JsonlLineObserver,
): AsyncGenerator<T> {
	const buffer = new ConcatSink();
	const rawLineState = onLine
		? {
				buffer: new ConcatSink(),
				decoder: new TextDecoder(),
			}
		: undefined;
	const source = createAbortableStream(stream, signal);
	try {
		for await (const chunk of source) {
			if (rawLineState) {
				for (const line of rawLineState.buffer.appendAndFlushLines(chunk)) {
					notifyJsonlLineObserver(onLine, rawLineState.decoder.decode(line));
				}
			}
			yield* buffer.pullJSONL<T>(chunk, 0, chunk.length);
		}
		if (rawLineState && !rawLineState.buffer.isEmpty) {
			const rawTail = rawLineState.buffer.flush();
			if (rawTail) notifyJsonlLineObserver(onLine, rawLineState.decoder.decode(rawTail));
			rawLineState.buffer.clear();
		}
		if (!buffer.isEmpty) {
			const tail = buffer.flush();
			if (tail) {
				buffer.clear();
				const { values, error, done } = parseJsonlChunkCompat(tail, 0, tail.length);
				if (values.length > 0) {
					yield* values as T[];
				}
				if (error) throw error;
				if (!done) {
					throw new Error("JSONL stream ended unexpectedly");
				}
			}
		}
	} catch (err) {
		// Abort errors are expected — just stop the generator.
		if (signal?.aborted) return;
		throw err;
	}
}

// =============================================================================
// SSE (Server-Sent Events)
// =============================================================================

class ConcatSink {
	#space?: Buffer;
	#length = 0;

	#ensureCapacity(size: number): Buffer {
		const space = this.#space;
		if (space && space.length >= size) return space;
		const nextSize = space ? Math.max(size, space.length * 2) : size;
		const next = Buffer.allocUnsafe(nextSize);
		if (space && this.#length > 0) {
			space.copy(next, 0, 0, this.#length);
		}
		this.#space = next;
		return next;
	}

	append(chunk: Uint8Array) {
		const n = chunk.length;
		if (!n) return;
		const offset = this.#length;
		const space = this.#ensureCapacity(offset + n);
		space.set(chunk, offset);
		this.#length += n;
	}

	reset(chunk: Uint8Array) {
		const n = chunk.length;
		if (!n) {
			this.#length = 0;
			return;
		}
		const space = this.#ensureCapacity(n);
		space.set(chunk, 0);
		this.#length = n;
	}

	get isEmpty(): boolean {
		return this.#length === 0;
	}

	get length(): number {
		return this.#length;
	}

	flush(): Uint8Array | undefined {
		if (!this.#length) return undefined;
		return this.#space!.subarray(0, this.#length);
	}

	clear() {
		this.#length = 0;
	}

	*appendAndFlushLines(chunk: Uint8Array, maxLineBytes?: () => number) {
		let pos = 0;
		while (pos < chunk.length) {
			const nl = chunk.indexOf(LF, pos);
			if (nl === -1) {
				if (maxLineBytes && this.#length + chunk.length - pos > maxLineBytes()) {
					throw new Error("SSE event exceeds size limit");
				}
				this.append(chunk.subarray(pos));
				return;
			}
			const suffix = chunk.subarray(pos, nl);
			pos = nl + 1;
			if (maxLineBytes && this.#length + suffix.length + 1 > maxLineBytes()) {
				throw new Error("SSE event exceeds size limit");
			}
			if (this.isEmpty) {
				yield suffix;
			} else {
				this.append(suffix);
				const payload = this.flush();
				if (payload) {
					yield payload;
					this.clear();
				}
			}
		}
	}
	*pullJSONL<T>(chunk: Uint8Array, beg: number, end: number) {
		if (this.isEmpty) {
			const { values, error, read, done } = parseJsonlChunkCompat(chunk, beg, end);
			if (values.length > 0) {
				yield* values as T[];
			}
			if (error) throw error;
			if (done) return;
			this.reset(chunk.subarray(read, end));
			return;
		}

		const offset = this.#length;
		const n = end - beg;
		const total = offset + n;
		const space = this.#ensureCapacity(total);
		space.set(chunk.subarray(beg, end), offset);
		this.#length = total;

		const { values, error, read, done } = parseJsonlChunkCompat(space.subarray(0, total), 0, total);
		if (values.length > 0) {
			yield* values as T[];
		}
		if (error) throw error;
		if (done) {
			this.#length = 0;
			return;
		}
		const rem = total - read;
		if (rem < total) {
			space.copyWithin(0, read, total);
		}
		this.#length = rem;
	}
}

/**
 * Stream parsed JSON objects from SSE `data:` lines.
 *
 * Thin wrapper over {@link readSseEvents}: yields one parsed JSON value per
 * dispatched SSE event, skipping events with empty `data` and stopping at the
 * OpenAI-style `[DONE]` sentinel. If your consumer doesn't care about `event:`
 * names or doesn't need a custom parse step, use this; otherwise call
 * `readSseEvents` directly.
 *
 * @example
 * ```ts
 * for await (const obj of readSseJson(response.body!)) {
 *   console.log(obj);
 * }
 * ```
 */
export type SseEventObserver = (event: ServerSentEvent) => void;

export interface SseReadOptions {
	maxEventBytes?: number;
	maxTotalBytes?: number;
}

function notifySseEventObserver(observer: SseEventObserver | undefined, event: ServerSentEvent): void {
	if (!observer) return;
	try {
		observer(event);
	} catch {
		// Diagnostic observers must never perturb provider stream consumption.
	}
}

export async function* readSseJson<T>(
	stream: ReadableStream<Uint8Array>,
	signal?: AbortSignal,
	onEvent?: SseEventObserver,
	options?: SseReadOptions,
): AsyncGenerator<T> {
	for await (const sse of readSseEvents(stream, signal, options)) {
		notifySseEventObserver(onEvent, sse);
		const data = sse.data;
		if (data === "" || data === "[DONE]") {
			if (data === "[DONE]") return;
			continue;
		}
		yield JSON.parse(data) as T;
	}
}

/**
 * A single Server-Sent Event dispatched on a blank-line boundary.
 *
 * - `event` is the value of the most recent `event:` field, or `null` if none.
 * - `data` is the concatenation (joined by `\n`) of every `data:` field in the
 *   event, exactly as required by the SSE spec.
 * - `raw` is the list of decoded non-empty lines that made up the event,
 *   preserved for diagnostic context (error reporting, debugging). The
 *   dispatching blank line is not included.
 */
export interface ServerSentEvent {
	event: string | null;
	data: string;
	raw: string[];
}

interface SseEventState {
	event: string | null;
	// `data` accumulates across multiple `data:` lines per the SSE spec, joined
	// by `\n`. We keep the running string here and append as lines arrive instead
	// of buffering an array and joining at flush. `null` means "no data: field
	// seen yet" (distinct from a `data:` field with an empty value).
	data: string | null;
	raw: string[];
}

// Single decoder reused for all line decodes. Safe because lines are split on
// LF (0x0a) which is always a single-byte ASCII char in UTF-8 and never appears
// inside a multi-byte sequence — so each line is itself a complete UTF-8 run.
const SSE_LINE_DECODER = new TextDecoder("utf-8");

function flushSseEvent(state: SseEventState): ServerSentEvent | null {
	if (state.event === null && state.data === null) {
		state.raw = [];
		return null;
	}
	const event: ServerSentEvent = {
		event: state.event,
		data: state.data ?? "",
		raw: state.raw,
	};
	state.event = null;
	state.data = null;
	state.raw = [];
	return event;
}

function pushSseLine(line: Uint8Array, state: SseEventState): ServerSentEvent | null {
	if (line.length === 0) return flushSseEvent(state);

	// Comment line: keep in `raw` for diagnostic context, skip parsing.
	if (line[0] === 0x3a /* ':' */) {
		state.raw.push(SSE_LINE_DECODER.decode(line));
		return null;
	}

	const text = SSE_LINE_DECODER.decode(line);
	state.raw.push(text);

	const colon = text.indexOf(":");
	if (colon === -1) {
		if (text === "event") {
			state.event = "";
		} else if (text === "data") {
			if (state.data === null) {
				state.data = "";
			} else {
				state.data += "\n";
			}
		}
		return null;
	}

	const valueStart = text.charCodeAt(colon + 1) === 0x20 /* ' ' */ ? colon + 2 : colon + 1;
	if (colon === 4 && text.startsWith("data")) {
		const value = text.slice(valueStart);
		if (state.data === null) {
			state.data = value;
		} else {
			state.data += "\n";
			state.data += value;
		}
	} else if (colon === 5 && text.startsWith("event")) {
		state.event = text.slice(valueStart);
	}
	// `id` and `retry` are intentionally ignored — the providers we consume
	// don't use them, and the underlying transport handles reconnects itself.
	return null;
}

// SSE accepts CR, LF and CRLF. Keep this framing separate from readLines and
// JSONL, whose LF-only behavior must not change.
class SseLineBuffer {
	#buffer = new ConcatSink();
	#afterCr = false;

	get pendingBytes(): number {
		return this.#buffer.length;
	}

	get afterCr(): boolean {
		return this.#afterCr;
	}

	set afterCr(value: boolean) {
		this.#afterCr = value;
	}

	consumeLine(chunk: Uint8Array, start: number, end: number): Uint8Array {
		if (this.#buffer.isEmpty) {
			return start === end ? EMPTY_BYTES : chunk.subarray(start, end);
		}
		if (end > start) {
			this.#buffer.append(chunk.subarray(start, end));
		}
		const line = this.#buffer.flush() ?? EMPTY_BYTES;
		this.#buffer.clear();
		return line;
	}

	appendTail(chunk: Uint8Array, start: number): void {
		if (start < chunk.length) {
			this.#buffer.append(chunk.subarray(start));
		}
	}

	flush(): Uint8Array | undefined {
		return this.#buffer.flush();
	}
}

/**
 * Stream raw Server-Sent Events from an HTTP response body.
 *
 * Yields one `ServerSentEvent` per blank-line dispatch. The consumer is
 * responsible for parsing `data` (e.g. JSON, plain text, error envelope).
 * Use `readSseJson` instead when every event is a single `data:` JSON object
 * and you don't need access to the `event:` field.
 *
 * Internally backed by a Buffer-based line reader (`ConcatSink`) so chunk
 * concatenation is O(n) and never triggers per-line string slicing of the
 * accumulated buffer.
 *
 * @example
 * ```ts
 * for await (const sse of readSseEvents(response.body!)) {
 *   if (sse.event === "ping") continue;
 *   const obj = JSON.parse(sse.data);
 * }
 * ```
 */
export async function* readSseEvents(
	stream: ReadableStream<Uint8Array>,
	signal?: AbortSignal,
	options?: SseReadOptions,
): AsyncGenerator<ServerSentEvent> {
	if (signal?.aborted) {
		const reader = stream.getReader();
		try {
			void reader.cancel(signal.reason).catch(() => {});
		} catch {
			// Ignore cancellation errors on pre-aborted streams.
		} finally {
			reader.releaseLock();
		}
		return;
	}

	const lineBuffer = new SseLineBuffer();
	const state: SseEventState = { event: null, data: null, raw: [] };
	const maxEventBytes = options?.maxEventBytes;
	const maxTotalBytes = options?.maxTotalBytes;
	let eventBytes = 0;
	let totalBytes = 0;
	let crBoundaryBytes: number | undefined;
	let heldEvent: ServerSentEvent | undefined;
	const checkEventBytes = (bytes: number): void => {
		if (maxEventBytes !== undefined && bytes > maxEventBytes) {
			throw new Error("SSE event exceeds size limit");
		}
	};

	const reader = stream.getReader();
	let streamDone = false;
	let readerCancelled = false;
	const cancelReader = (reason?: unknown): void => {
		if (streamDone || readerCancelled) return;
		readerCancelled = true;
		try {
			void reader.cancel(reason).catch(() => {});
		} catch {
			// Cleanup must not replace the caller's error or abort reason.
		}
	};
	const onAbort = signal ? () => cancelReader(signal.reason) : undefined;
	if (signal && onAbort) {
		signal.addEventListener("abort", onAbort, { once: true });
	}

	try {
		while (true) {
			if (signal?.aborted) {
				cancelReader(signal.reason);
				return;
			}
			const { done, value: chunk } = await reader.read();
			if (done) {
				streamDone = true;
				break;
			}
			if (signal?.aborted) {
				cancelReader(signal.reason);
				return;
			}
			const len = chunk.length;
			if (len === 0) continue;
			totalBytes += len;
			if (maxTotalBytes !== undefined && totalBytes > maxTotalBytes) {
				throw new Error("SSE stream exceeds size limit");
			}

			let start = 0;
			if (lineBuffer.afterCr) {
				lineBuffer.afterCr = false;
				if (chunk[0] === LF) {
					// The LF of CRLF still counts toward the original byte budget,
					// including when the CR already dispatched the event.
					if (crBoundaryBytes !== undefined) checkEventBytes(crBoundaryBytes + 1);
					else {
						eventBytes += 1;
						checkEventBytes(eventBytes);
					}
					crBoundaryBytes = undefined;
					start = 1;
				} else {
					crBoundaryBytes = undefined;
					if (heldEvent) {
						const ev = heldEvent;
						heldEvent = undefined;
						yield ev;
						if (signal?.aborted) return;
					}
				}
			}

			let nextLf = -2;
			let nextCr = -2;
			while (start < len) {
				if (nextLf < start && nextLf !== -1) {
					nextLf = chunk.indexOf(LF, start);
				}
				if (nextCr < start && nextCr !== -1) {
					nextCr = chunk.indexOf(CR, start);
				}
				let delim: number;
				let isCr = false;
				if (nextLf === -1) {
					if (nextCr === -1) break;
					delim = nextCr;
					isCr = true;
				} else if (nextCr === -1 || nextLf < nextCr) {
					delim = nextLf;
				} else {
					delim = nextCr;
					isCr = true;
				}

				const lineRawBytes = lineBuffer.pendingBytes + (delim - start) + 1;
				checkEventBytes(eventBytes + lineRawBytes);
				const line = lineBuffer.consumeLine(chunk, start, delim);
				crBoundaryBytes = undefined;
				eventBytes += lineRawBytes;
				const event = pushSseLine(line, state);
				if (line.length === 0) {
					if (isCr) crBoundaryBytes = eventBytes;
					eventBytes = 0;
				}

				if (isCr) {
					const nextIdx = delim + 1;
					if (nextIdx < len) {
						if (chunk[nextIdx] === LF) {
							if (crBoundaryBytes !== undefined) {
								checkEventBytes(crBoundaryBytes + 1);
							} else {
								eventBytes += 1;
								checkEventBytes(eventBytes);
							}
							crBoundaryBytes = undefined;
							start = nextIdx + 1;
							if (event) {
								yield event;
								if (signal?.aborted) return;
							}
						} else {
							crBoundaryBytes = undefined;
							start = nextIdx;
							if (event) {
								yield event;
								if (signal?.aborted) return;
							}
						}
					} else {
						lineBuffer.afterCr = true;
						start = nextIdx;
						if (event) {
							// At an exact-limit CR boundary, only a following LF can
							// put this event over budget. Resolve that byte before delivery.
							if (crBoundaryBytes !== undefined && maxEventBytes === crBoundaryBytes) heldEvent = event;
							else {
								yield event;
								if (signal?.aborted) return;
							}
						}
					}
				} else {
					start = delim + 1;
					if (event) {
						yield event;
						if (signal?.aborted) return;
					}
				}
			}

			if (start < len) {
				checkEventBytes(eventBytes + lineBuffer.pendingBytes + (len - start));
				lineBuffer.appendTail(chunk, start);
			} else if (maxEventBytes !== undefined) {
				checkEventBytes(eventBytes + lineBuffer.pendingBytes);
			}
		}

		if (signal?.aborted) return;
		if (heldEvent) {
			yield heldEvent;
			if (signal?.aborted) return;
		}
		// Treat any trailing partial line (no terminating LF) as a complete line.
		if (lineBuffer.pendingBytes > 0) {
			const tail = lineBuffer.flush();
			if (tail) {
				const event = pushSseLine(tail, state);
				if (event) {
					yield event;
					if (signal?.aborted) return;
				}
			}
		}
		// Real services don't always close on a blank line — flush any pending event.
		const trailing = flushSseEvent(state);
		if (trailing) yield trailing;
	} catch (err) {
		if (signal?.aborted) return;
		throw err;
	} finally {
		if (signal && onAbort) {
			signal.removeEventListener("abort", onAbort);
		}
		if (!streamDone) {
			cancelReader(signal?.aborted ? signal.reason : undefined);
		}
		reader.releaseLock();
	}
}

/**
 * Parse a complete JSONL string, skipping malformed lines instead of throwing.
 *
 * Uses `Bun.JSONL.parseChunk` internally. On parse errors, the malformed
 * region is skipped up to the next newline and parsing continues.
 *
 * @example
 * ```ts
 * const entries = parseJsonlLenient<MyType>(fileContents);
 * ```
 */
export function parseJsonlLenient<T>(buffer: string): T[] {
	let entries: T[] | undefined;

	while (buffer.length > 0) {
		const { values, error, read, done } = parseJsonlChunkCompat(buffer);
		if (values.length > 0) {
			const ext = values as T[];
			if (!entries) {
				entries = ext;
			} else {
				entries.push(...ext);
			}
		}
		if (error) {
			const nextNewline = buffer.indexOf("\n", read);
			if (nextNewline === -1) break;
			buffer = buffer.substring(nextNewline + 1);
			continue;
		}
		if (read === 0) break;
		buffer = buffer.substring(read);
		if (done) break;
	}
	return entries ?? [];
}
