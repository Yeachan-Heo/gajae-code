import type { AgentMessage } from "@gajae-code/agent-core";
import { getSessionMessageEntryId } from "@gajae-code/coding-agent/sdk";
import type { DesktopMessage, DesktopMessageBlock, DesktopMessageRevision } from "./protocol";
import {
	MAX_REDACTION_CHARS,
	projectToolCall,
	secretEpoch,
	type ToolCallSource,
	toolCallBlocks,
	toolResultStatus,
	withholdPartialSecrets,
} from "./tool-projection";

export const HISTORY_LIMIT = 160;
export const TEXT_LIMIT = 8_000;
export const HISTORY_PAGE_BYTES = 2_000_000;
/** Maximum encoded bytes for one inline preview. The enclosing page has a shared budget too. */
export const IMAGE_PREVIEW_BYTES = 256_000;
const MAX_BLOCKS = 128;
/** Only large settled assistant bodies are worth remembering; small redactions are cheap. */
const ASSISTANT_CACHE_MIN_CHARS = 32 * 1024;
/** Bounded UTF-16 storage for reused assistant redactions across frames. */
export const ASSISTANT_CACHE_BYTES = 32 * 1024 * 1024;
const ASSISTANT_CACHE_ENTRY_BYTES = 256;
const withheld = "[withheld: display limit]";
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const unavailable = "Image preview is unavailable.";
const tooLarge = "Image is too large to preview.";
const record = (value: unknown): Record<string, unknown> | undefined =>
	value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8") + 1;

interface AssistantRedaction {
	epoch: object;
	generation: number | undefined;
	kind: "message" | "block";
	type: "text" | "thinking";
	source: string;
	redacted: string;
	bytes: number;
}

/**
 * Reuses the redaction of a large settled assistant body while its source string, redaction scope,
 * and session generation are unchanged. The caller still applies storeBody every frame, so a body
 * evicted from that store is rebuilt instead of serving a stale reference.
 *
 * Entries live in a shared 32 MiB LRU, so sources for off-display pages can remain cached after
 * those pages are replaced. Owner revocation and secret generation changes call
 * `clearAssistantRedactions`, releasing those retained sources.
 */
const assistantRedactions = new Map<object, AssistantRedaction>();
let assistantRedactionBytes = 0;

/** Release cached source strings when a view closes, an owner retires, or secret scope changes. */
export function clearAssistantRedactions(): void {
	assistantRedactions.clear();
	assistantRedactionBytes = 0;
}

function dropAssistantRedaction(key: object, entry: AssistantRedaction): void {
	assistantRedactions.delete(key);
	assistantRedactionBytes -= entry.bytes;
}

function rememberAssistantRedaction(
	key: object,
	kind: AssistantRedaction["kind"],
	type: AssistantRedaction["type"],
	source: string,
	redacted: string,
	epoch: object,
	generation: number | undefined,
): void {
	const previous = assistantRedactions.get(key);
	if (previous) dropAssistantRedaction(key, previous);
	const size = ASSISTANT_CACHE_ENTRY_BYTES + (source.length + redacted.length) * 2;
	if (size > ASSISTANT_CACHE_BYTES) return;
	while (assistantRedactionBytes + size > ASSISTANT_CACHE_BYTES && assistantRedactions.size > 0) {
		const oldest = assistantRedactions.keys().next().value!;
		dropAssistantRedaction(oldest, assistantRedactions.get(oldest)!);
	}
	assistantRedactions.set(key, { epoch, generation, kind, type, source, redacted, bytes: size });
	assistantRedactionBytes += size;
}

function redactAssistantContent(
	key: object,
	kind: AssistantRedaction["kind"],
	type: AssistantRedaction["type"],
	content: string,
	scope: { epoch: object; generation: number | undefined } | undefined,
	redact: (text: string) => string,
): string {
	if (!scope || content.length < ASSISTANT_CACHE_MIN_CHARS) return redact(content);
	const cached = assistantRedactions.get(key);
	if (
		cached &&
		cached.epoch === scope.epoch &&
		cached.generation === scope.generation &&
		cached.kind === kind &&
		cached.type === type &&
		cached.source === content
	) {
		// Refresh the entry's position for least-recently-used eviction.
		assistantRedactions.delete(key);
		assistantRedactions.set(key, cached);
		return cached.redacted;
	}
	const redacted = redact(content);
	rememberAssistantRedaction(key, kind, type, content, redacted, scope.epoch, scope.generation);
	return redacted;
}

const messageId = (index: number, timestamp: unknown): string =>
	`${index}:${typeof timestamp === "number" && Number.isFinite(timestamp) ? timestamp : ""}`;
/** The source transcript index a projected message id encodes (see `messageId`). */
const projectedIndex = (message: DesktopMessage): number => Number.parseInt(message.id, 10);

function projectText(
	value: string,
	limit: number,
	redact: (text: string) => string,
	head = false,
): { text: string; truncated: boolean } {
	if (value.length > MAX_REDACTION_CHARS) return { text: withheld.slice(0, limit), truncated: true };
	// Exact-secret matching must see the entire canonical string before any display cut.
	const safe = redact(value);
	if (safe.length > MAX_REDACTION_CHARS) return { text: withheld.slice(0, limit), truncated: true };
	return {
		text: head ? safe.slice(0, limit) : safe.slice(-limit),
		truncated: value.length > limit || safe.length > limit,
	};
}

/**
 * Re-redacts assistant text blocks as their rendered text is joined. Per-block redaction cannot see
 * a multi-line secret split across a block boundary; joining sees it. Changed runs collapse into one
 * safe block unless a non-text block intervenes, in which case each text block keeps its position
 * and untouched safe suffix while untouched blocks keep their content and order.
 */
function redactAssistantTextBoundaries(
	blocks: DesktopMessageBlock[],
	redact: (text: string) => string,
): DesktopMessageBlock[] {
	const indices: number[] = [];
	for (let index = 0; index < blocks.length; index++) if (blocks[index]!.type === "text") indices.push(index);
	if (indices.length < 2) return blocks;
	const texts = indices.map(index => (blocks[index] as Extract<DesktopMessageBlock, { type: "text" }>).text);
	const joined = texts.join("\n");
	const safe = redact(joined);
	if (safe === joined) return blocks;

	const kept = texts.map(() => true);
	const replacement = [...texts];
	const assign = (start: number, end: number, slice: string): void => {
		const crossesNonText = indices[end - 1]! - indices[start]! > end - start - 1;
		if (!crossesNonText) {
			replacement[start] = slice;
			for (let remove = start + 1; remove < end; remove++) kept[remove] = false;
			return;
		}
		// Non-text blocks keep their position: leave each later block's untouched safe suffix in place.
		let remaining = slice;
		for (let index = end - 1; index > start; index--) {
			const original = texts[index]!;
			let suffix = 0;
			while (
				suffix < remaining.length &&
				suffix < original.length &&
				remaining[remaining.length - 1 - suffix] === original[original.length - 1 - suffix]
			)
				suffix++;
			// A credential can itself end in part of the replacement marker (for example `]`).
			const marker = "[redacted]";
			const markerStart = remaining.lastIndexOf(marker, remaining.length - suffix - 1);
			if (markerStart >= 0) suffix = Math.min(suffix, remaining.length - markerStart - marker.length);
			if (!suffix) {
				kept[index] = false;
				continue;
			}
			replacement[index] = remaining.slice(remaining.length - suffix);
			remaining = remaining.slice(0, remaining.length - suffix);
		}
		replacement[start] = remaining;
	};
	let cursor = 0;
	let blockIndex = 0;
	while (blockIndex < texts.length) {
		const current = texts[blockIndex]!;
		const contentEnd = cursor + current.length;
		const intact =
			safe.startsWith(current, cursor) &&
			(blockIndex === texts.length - 1 ? contentEnd === safe.length : safe[contentEnd] === "\n");
		if (intact) {
			cursor = blockIndex === texts.length - 1 ? contentEnd : contentEnd + 1;
			blockIndex++;
			continue;
		}
		let anchor = -1;
		let anchorStart = -1;
		for (let candidate = blockIndex + 1; candidate < texts.length; candidate++) {
			const next = texts[candidate]!;
			const position =
				candidate === texts.length - 1
					? safe.endsWith(next)
						? safe.length - next.length
						: -1
					: safe.indexOf(next, cursor);
			if (position <= cursor || safe[position - 1] !== "\n") continue;
			anchor = candidate;
			anchorStart = position;
			break;
		}
		if (anchor === -1) {
			assign(blockIndex, texts.length, safe.slice(cursor));
			break;
		}
		assign(blockIndex, anchor, safe.slice(cursor, anchorStart - 1));
		cursor = anchorStart;
		blockIndex = anchor;
	}

	let textIndex = 0;
	const projected: DesktopMessageBlock[] = [];
	for (const block of blocks) {
		if (block.type !== "text") {
			projected.push(block);
			continue;
		}
		const index = textIndex++;
		if (kept[index]) projected.push({ ...block, text: replacement[index]! });
	}
	return projected;
}

/** Withhold a trailing proper prefix of a known secret from a live streaming assistant message. */
function withholdStreamingAssistantTail(
	blocks: DesktopMessageBlock[],
	secrets: ReadonlySet<string>,
): DesktopMessageBlock[] {
	const next = blocks.map(block => (block.type === "text" || block.type === "thinking" ? { ...block } : block));
	const textBlocks = next.filter(
		(block): block is Extract<DesktopMessageBlock, { type: "text" }> => block.type === "text",
	);
	if (textBlocks.length) {
		const joined = textBlocks.map(block => block.text).join("\n");
		const safe = withholdPartialSecrets(joined, secrets);
		let remove = joined.length - safe.length;
		for (let index = textBlocks.length - 1; index >= 0 && remove > 0; index--) {
			const block = textBlocks[index]!;
			if (remove <= block.text.length) {
				block.text = block.text.slice(0, block.text.length - remove);
				remove = 0;
				continue;
			}
			remove -= block.text.length;
			block.text = "";
			if (index > 0) remove -= 1;
			if (remove < 0) remove = 0;
		}
	}
	for (const block of next) {
		if (block.type === "thinking") block.text = withholdPartialSecrets(block.text, secrets);
	}
	return next.filter(block => block.type !== "text" || block.text.length > 0);
}

/** Provider-limited answers are finished too; unknown/error/tool turns are not. */
function isFinishedAssistantAnswer(value: unknown): boolean {
	const message = record(value);
	if (
		message?.role !== "assistant" ||
		(message.stopReason !== "stop" && message.stopReason !== "length") ||
		message.isError === true ||
		message.error !== undefined ||
		(typeof message.errorMessage === "string" && !!message.errorMessage.trim())
	)
		return false;
	if (typeof message.content === "string") return !!message.content.trim();
	if (!Array.isArray(message.content)) return false;
	if (message.content.some(part => record(part)?.type === "toolCall")) return false;
	return message.content.some(part => {
		const block = record(part);
		return block?.type === "text" && typeof block.text === "string" && !!block.text.trim();
	});
}

/** Read only actual answer blocks, preserving their order and whitespace. */
function assistantAnswerText(value: unknown): string | undefined {
	if (!isFinishedAssistantAnswer(value)) return undefined;
	const message = record(value)!;
	if (typeof message.content === "string") return message.content;
	const text: string[] = [];
	if (Array.isArray(message.content)) {
		for (const part of message.content) {
			const block = record(part);
			if (block?.type === "text" && typeof block.text === "string") text.push(block.text);
		}
	}
	return text.join("\n");
}

/** The submitted prompt text exactly as stored; image-only prompts have nothing to copy. */
function userPromptText(value: unknown): string | undefined {
	const message = record(value);
	if (message?.role !== "user") return undefined;
	let text: string | undefined;
	if (typeof message.content === "string") text = message.content;
	else if (Array.isArray(message.content)) {
		const parts: string[] = [];
		for (const part of message.content) {
			const block = record(part);
			if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
		}
		text = parts.join("\n");
	}
	return text?.trim() ? text : undefined;
}

/** Exact clipboard text for a copyable transcript entry: a prompt or a finished answer. */
export function copyableMessageText(value: unknown): string | undefined {
	return record(value)?.role === "user" ? userPromptText(value) : assistantAnswerText(value);
}

/**
 * Controls the Host answers for a live session it owns. Its presence also marks tool rows as
 * expandable through `tool.detail`, which managed (SDK-owner) sessions refuse.
 */
interface CopyProjection {
	sessionGeneration: number;
	streamingMessage?: unknown;
	/** Resolves sibling revisions for a persisted user prompt on the active branch. */
	revision?: (entryId: string) => DesktopMessageRevision | undefined;
	/**
	 * The secrets `redact` masks. With them, a committed call's subject and intent are redacted
	 * once per secret set instead of on every projection.
	 */
	secrets?: ReadonlySet<string>;
}

function visible(value: unknown): boolean {
	const message = record(value);
	if (!message) return false;
	if (message.role === "bashExecution" || message.role === "pythonExecution")
		return (
			typeof (message.role === "bashExecution" ? message.command : message.code) === "string" &&
			typeof message.output === "string"
		);
	if (message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult") return false;
	if (message.role !== "assistant") return true;
	if (message.stopReason === "error" && typeof message.errorMessage === "string" && message.errorMessage.trim())
		return true;
	if (typeof message.content === "string") return !!message.content.trim();
	return (
		Array.isArray(message.content) &&
		message.content.some(part => {
			const block = record(part);
			return (
				(block?.type === "text" && typeof block.text === "string" && !!block.text.trim()) ||
				(block?.type === "thinking" && typeof block.thinking === "string" && !!block.thinking.trim()) ||
				block?.type === "image"
			);
		})
	);
}

export function countVisibleMessages(messages: readonly unknown[]): number {
	let count = 0;
	for (const message of messages) if (visible(message)) count++;
	return count;
}

/**
 * The call each `toolResult` at or after `from` answers, by message index: the nearest preceding
 * `toolCall` with its id, so a provider that reuses ids still pairs each result with its own
 * arguments. One backward pass stops once every result it has passed is paired, so a frame reads
 * its window and the calls just before it rather than the whole transcript. A result never answers
 * a call the streaming message is still writing, so every resolved call is complete.
 */
function resolveToolCalls(
	messages: readonly unknown[],
	streamingMessage: unknown,
	from = 0,
): Map<number, ToolCallSource> {
	const waiting = new Map<string, number[]>();
	const resolved = new Map<number, ToolCallSource>();
	for (let index = messages.length - 1; index >= 0 && (index >= from || waiting.size > 0); index--) {
		const message = record(messages[index]);
		if (message?.role === "toolResult" && typeof message.toolCallId === "string") {
			if (index >= from) waiting.set(message.toolCallId, [...(waiting.get(message.toolCallId) ?? []), index]);
		} else if (message?.role === "assistant" && messages[index] !== streamingMessage && waiting.size > 0) {
			// The last block with an id wins within one message, as a forward pass would keep it.
			const calls = new Map(toolCallBlocks(message).map(call => [call.id, call]));
			for (const [id, call] of calls) {
				for (const result of waiting.get(id) ?? []) resolved.set(result, call);
				waiting.delete(id);
			}
		}
	}
	return resolved;
}

function project(
	value: unknown,
	index: number,
	limit: number,
	redact: (text: string) => string,
	images: { remaining: number },
	copy?: CopyProjection,
	call?: ToolCallSource,
	epoch?: object,
): DesktopMessage | undefined {
	if (!visible(value)) return undefined;
	const message = record(value)!;
	if (message.role === "bashExecution" || message.role === "pythonExecution") {
		const source = (message.role === "bashExecution" ? message.command : message.code) as string;
		const output = message.output as string;
		const display =
			source.length + output.length + 1 > MAX_REDACTION_CHARS
				? { text: withheld, truncated: true }
				: projectText(`${source}\n${output}`, limit, redact);
		return {
			id: messageId(index, message.timestamp),
			role: "tool",
			toolName: message.role === "bashExecution" ? "Direct shell" : "Direct Python",
			text: display.text,
			excludeFromContext: message.excludeFromContext === true,
			...(display.truncated || message.truncated === true ? { truncated: true } : {}),
			...(message.cancelled === true
				? { cancelled: true }
				: typeof message.exitCode === "number" && message.exitCode !== 0
					? { isError: true }
					: {}),
		};
	}
	const role = message.role === "toolResult" ? "tool" : (message.role as "user" | "assistant");
	const entryId = role === "user" ? getSessionMessageEntryId(value as AgentMessage) : undefined;
	const copyEntryId =
		copy && value !== copy.streamingMessage && copyableMessageText(value) !== undefined
			? (entryId ?? getSessionMessageEntryId(value as AgentMessage))
			: undefined;
	let blocks: DesktopMessageBlock[] = [];
	const remaining = { text: limit, thinking: limit };
	const assistant = role === "assistant";
	const assistantScope =
		assistant &&
		epoch &&
		value !== copy?.streamingMessage &&
		typeof message.stopReason === "string" &&
		message.stopReason !== "error"
			? { epoch, generation: copy?.sessionGeneration }
			: undefined;
	let truncated = false;
	let rich = false;
	const rawContent = message.content;
	const stringContent = typeof rawContent === "string";
	const parts =
		typeof rawContent === "string"
			? [{ type: "text", text: rawContent }]
			: Array.isArray(rawContent)
				? rawContent
				: [];
	for (let index = parts.length - 1; index >= 0; index--) {
		const block = record(parts[index]);
		if (!block) continue;
		if (block.type === "text" || block.type === "thinking") {
			const content = block.type === "text" ? block.text : block.thinking;
			if (typeof content !== "string" || !content) continue;
			if (assistant) {
				// Assistant bodies stay whole for Host-side storage; redact the entire string first.
				const type = block.type === "text" ? "text" : "thinking";
				blocks.push({
					type,
					text: redactAssistantContent(
						stringContent ? message : block,
						stringContent ? "message" : "block",
						type,
						content,
						assistantScope,
						redact,
					),
				});
				if (type === "thinking") rich = true;
				continue;
			}
			const available = remaining[block.type];
			if (blocks.length >= MAX_BLOCKS || available <= 0) {
				truncated = true;
				continue;
			}
			const display = projectText(content, available, redact);
			if (display.truncated) truncated = true;
			remaining[block.type] -= Math.min(available, Math.max(content.length, display.text.length));
			blocks.push({ type: block.type, text: display.text });
			if (block.type === "thinking") rich = true;
		} else if (block.type === "image") {
			rich = true;
			if (blocks.length >= MAX_BLOCKS) {
				truncated = true;
				continue;
			}
			const data = block.data;
			const mimeType = block.mimeType;
			if (typeof data === "string" && (data.length > IMAGE_PREVIEW_BYTES || data.length > images.remaining))
				blocks.push({ type: "image-unavailable", reason: tooLarge });
			else if (
				typeof data !== "string" ||
				!data ||
				data.length % 4 !== 0 ||
				!/^[A-Za-z0-9+/]+={0,2}$/.test(data) ||
				typeof mimeType !== "string" ||
				!IMAGE_TYPES.has(mimeType)
			)
				blocks.push({ type: "image-unavailable", reason: unavailable });
			else if (redact(data) !== data) {
				blocks.push({ type: "image-unavailable", reason: "Image preview is unavailable for security reasons." });
			} else {
				images.remaining -= data.length;
				blocks.push({
					type: "image",
					mimeType: mimeType as "image/png" | "image/jpeg" | "image/gif" | "image/webp",
					data,
				});
			}
		}
	}
	blocks.reverse();
	if (assistant) blocks = redactAssistantTextBoundaries(blocks, redact);
	const streamingSecrets =
		value === copy?.streamingMessage && copy?.secrets && copy.secrets.size ? copy.secrets : undefined;
	if (assistant && streamingSecrets) blocks = withholdStreamingAssistantTail(blocks, streamingSecrets);
	let text = blocks
		.filter(block => block.type === "text")
		.map(block => block.text)
		.join("\n");
	const failed = message.stopReason === "error";
	if (!text.trim() && failed && typeof message.errorMessage === "string") {
		const display = projectText(
			message.errorMessage,
			limit,
			streamingSecrets ? text => withholdPartialSecrets(redact(text), streamingSecrets) : redact,
		);
		text = display.text;
		if (display.truncated) truncated = true;
		if (rich && text) blocks.push({ type: "text", text });
	}
	const revision = entryId ? copy?.revision?.(entryId) : undefined;
	const tool =
		message.role === "toolResult" && typeof message.toolCallId === "string" && message.toolCallId
			? projectToolCall(
					{
						callId: message.toolCallId,
						toolName: typeof message.toolName === "string" ? message.toolName : (call?.name ?? ""),
						call,
						result: message,
						status: toolResultStatus(message),
						detail: copy !== undefined,
						...(epoch ? { epoch } : {}),
					},
					redact,
				)
			: undefined;
	return {
		id: messageId(index, message.timestamp),
		...(entryId ? { entryId } : {}),
		...(copyEntryId && copy ? { copy: { entryId: copyEntryId, sessionGeneration: copy.sessionGeneration } } : {}),
		...(revision ? { revision } : {}),
		role,
		text,
		...(rich ? { blocks } : {}),
		...(truncated ? { truncated: true } : {}),
		...(typeof message.toolName === "string"
			? { toolName: projectText(message.toolName, 100, redact, true).text }
			: {}),
		...(message.isError === true || failed ? { isError: true } : {}),
		...(tool ? { tool } : {}),
	};
}

/** Fit the newest visible tail without separating rich text from its plain-text summary. */
function fitMessage(message: DesktopMessage, budget: number): DesktopMessage | undefined {
	const base = { ...message, text: "", truncated: true };
	if (!message.blocks) {
		if (bytes(base) > budget) return undefined;
		const characters = Array.from(message.text);
		let low = 0;
		let high = characters.length;
		while (low < high) {
			const middle = Math.ceil((low + high) / 2);
			if (bytes({ ...base, text: characters.slice(-middle).join("") }) <= budget) low = middle;
			else high = middle - 1;
		}
		return low ? { ...base, text: characters.slice(-low).join("") } : undefined;
	}
	const retained: DesktopMessageBlock[] = [];
	const candidate = (blocks: DesktopMessageBlock[]): DesktopMessage => ({
		...base,
		blocks,
		text: blocks
			.filter(block => block.type === "text")
			.map(block => block.text)
			.join("\n"),
	});
	if (bytes(candidate([])) > budget) return undefined;
	for (let index = message.blocks.length - 1; index >= 0; index--) {
		let block = message.blocks[index]!;
		if (block.type === "image") block = { type: "image-unavailable", reason: tooLarge };
		if (bytes(candidate([block, ...retained])) <= budget) {
			retained.unshift(block);
			continue;
		}
		if (block.type === "image-unavailable") continue;
		if (block.type === "text" || block.type === "thinking") {
			const characters = Array.from(block.text);
			let low = 0;
			let high = characters.length;
			while (low < high) {
				const middle = Math.ceil((low + high) / 2);
				const partial = { ...block, text: characters.slice(-middle).join("") };
				if (bytes(candidate([partial, ...retained])) <= budget) low = middle;
				else high = middle - 1;
			}
			if (low) retained.unshift({ ...block, text: characters.slice(-low).join("") });
		}
		break;
	}
	return retained.length ? candidate(retained) : undefined;
}

export function fitMessages(
	messages: DesktopMessage[],
	budget: number,
	storeBody?: (message: DesktopMessage) => DesktopMessage,
): { messages: DesktopMessage[]; truncated: boolean } {
	const result: DesktopMessage[] = [];
	// bytes() includes one comma per item; a nonempty array needs one additional bracket byte.
	let remaining = Math.max(0, budget - 1);
	let truncated = false;
	for (let i = messages.length - 1; i >= 0; i--) {
		let message = messages[i]!;
		let size = bytes(message);
		if (size > remaining && message.role === "assistant" && storeBody) {
			message = storeBody(message);
			size = bytes(message);
		}
		if (size > remaining && message.blocks?.some(block => block.type === "image")) {
			message = {
				...message,
				truncated: true,
				blocks: message.blocks.map(block =>
					block.type === "image" ? { type: "image-unavailable" as const, reason: tooLarge } : block,
				),
			};
			truncated = true;
			size = bytes(message);
		}
		if (size > remaining) {
			const fitted = fitMessage(message, remaining);
			if (fitted) result.push(fitted);
			return { messages: result.reverse(), truncated: true };
		}
		remaining -= size;
		result.push(message);
	}
	return { messages: result.reverse(), truncated };
}

/**
 * The rows a session frame shows: the newest `HISTORY_LIMIT` transcript rows with their notices,
 * then the Host's synthesized live rows. Live rows are display-only, so they come on top of that
 * window instead of taking places in it; when the byte budget still cuts older rows, or the
 * window itself drops some, `truncated` says so.
 */
export function fitDisplay(
	transcript: readonly DesktopMessage[],
	live: readonly DesktopMessage[],
	budget: number,
	storeBody?: (message: DesktopMessage) => DesktopMessage,
): { messages: DesktopMessage[]; truncated: boolean } {
	const fitted = fitMessages([...transcript.slice(-HISTORY_LIMIT), ...live], budget, storeBody);
	return { messages: fitted.messages, truncated: fitted.truncated || transcript.length > HISTORY_LIMIT };
}

/** A Host notice and the transcript position it was raised at. */
export interface AnchoredNotice {
	/**
	 * Transcript length when the notice was raised. It is positional, not an entry identity, so it
	 * is approximate across compaction or a branch switch: a shorter transcript moves it to the end.
	 */
	anchor: number;
	message: DesktopMessage;
}

/**
 * Interleave notices into messages projected by this module. Each notice goes before the first
 * message whose source index is at or after its anchor; equal anchors keep the order they were
 * raised in, and anchors past the transcript go last. Transcript messages are not altered.
 */
export function anchorNotices(
	transcript: readonly DesktopMessage[],
	notices: readonly AnchoredNotice[],
): DesktopMessage[] {
	// Array sort is stable, so equal anchors keep raise order.
	const pending = [...notices].sort((left, right) => left.anchor - right.anchor);
	const result: DesktopMessage[] = [];
	let next = 0;
	for (const message of transcript) {
		const index = projectedIndex(message);
		while (next < pending.length && pending[next]!.anchor <= index) result.push(pending[next++]!.message);
		result.push(message);
	}
	while (next < pending.length) result.push(pending[next++]!.message);
	return result;
}

export function projectMessages(
	messages: readonly unknown[],
	redact: (text: string) => string = text => text,
	imageBudget = 500_000,
	copy?: CopyProjection,
	storeBody?: (message: DesktopMessage) => DesktopMessage,
): DesktopMessage[] {
	const result: DesktopMessage[] = [];
	const images = { remaining: imageBudget };
	// The window: the newest `HISTORY_LIMIT` visible messages.
	let start = messages.length;
	for (let shown = 0; start > 0 && shown < HISTORY_LIMIT; ) if (visible(messages[--start])) shown++;
	const calls = resolveToolCalls(messages, copy?.streamingMessage, start);
	const epoch = copy?.secrets ? secretEpoch(copy.secrets) : undefined;
	for (let i = messages.length - 1; i >= 0 && result.length < HISTORY_LIMIT; i--) {
		const message = project(messages[i], i, TEXT_LIMIT, redact, images, copy, calls.get(i), epoch);
		if (message) result.push(message.role === "assistant" && storeBody ? storeBody(message) : message);
	}
	return result.reverse();
}

export function projectHistoryPage(
	messages: readonly unknown[],
	offset: number,
	limit: number,
	redact: (text: string) => string = text => text,
	copy?: CopyProjection,
	storeBody?: (message: DesktopMessage) => DesktopMessage,
): { total: number; page: DesktopMessage[]; truncated: boolean } {
	let total = 0;
	const page: DesktopMessage[] = [];
	let budget = HISTORY_PAGE_BYTES - 1;
	const images = { remaining: HISTORY_PAGE_BYTES };
	let full = false;
	const calls = resolveToolCalls(messages, copy?.streamingMessage);
	const epoch = copy?.secrets ? secretEpoch(copy.secrets) : undefined;
	for (let index = 0; index < messages.length; index++) {
		if (!visible(messages[index])) continue;
		if (total++ < offset || full || page.length >= limit) continue;
		const projected = project(messages[index], index, 32_000, redact, images, copy, calls.get(index), epoch)!;
		let message = projected.role === "assistant" && storeBody ? storeBody(projected) : projected;
		let size = bytes(message);
		if (size > budget && message.blocks?.some(block => block.type === "image")) {
			message = {
				...message,
				blocks: message.blocks.map(block =>
					block.type === "image" ? { type: "image-unavailable" as const, reason: tooLarge } : block,
				),
			};
			size = bytes(message);
		}
		if (size > budget) {
			full = true;
			continue;
		}
		budget -= size;
		page.push(message);
	}
	return { total, page, truncated: offset + page.length < total };
}
