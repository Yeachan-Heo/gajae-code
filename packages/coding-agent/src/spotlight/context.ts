/**
 * Builds the per-call context sent to the Spotlight scorer from the session
 * branch (first user task, last assistant text, call intent, earlier commands).
 */
import type { SessionEntry } from "../session/session-manager";
import type { SpotlightCallContext } from "./types";

const CONTEXT_FIELD_CHARS = 2_000;
const SOURCE_CHARS = 2_000;

function clamp(text: string, max = CONTEXT_FIELD_CHARS): string {
	return text.length <= max ? text : text.slice(0, max);
}

function textFromContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object") {
			const text = (block as { text?: unknown }).text;
			if (typeof text === "string" && text.length > 0) parts.push(text);
		}
	}
	return parts.join("\n");
}

function parseArguments(raw: unknown): Record<string, unknown> | undefined {
	if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
	if (typeof raw !== "string") return undefined;
	try {
		const parsed: unknown = JSON.parse(raw);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

function toolCallBlocks(message: unknown): Array<Record<string, unknown>> {
	const content = (message as { content?: unknown } | undefined)?.content;
	if (!Array.isArray(content)) return [];
	return content.filter(
		(block): block is Record<string, unknown> =>
			Boolean(block) && typeof block === "object" && (block as { type?: unknown }).type === "toolCall",
	);
}

function compactValue(value: unknown, redact?: (text: string) => string): string {
	try {
		return redact
			? JSON.stringify(value, (_key, item) => (typeof item === "string" ? redact(item) : item))
			: JSON.stringify(value);
	} catch {
		return String(value);
	}
}

export interface BuildSpotlightCallContextOptions {
	readonly branch: readonly SessionEntry[];
	readonly toolName: string;
	readonly toolCallId?: string;
	readonly params?: unknown;
	/** Override source; defaults to `toolName {json params}`. */
	readonly source?: string;
	/** Applied to complete values before truncation or JSON serialization. */
	readonly redact?: (text: string) => string;
}

export function buildSpotlightCallContext(options: BuildSpotlightCallContextOptions): SpotlightCallContext {
	const entries = options.branch;
	const redact = options.redact ?? ((text: string) => text);
	let task = "";
	let said = "";
	let intent = "";
	const commands: string[] = [];
	const currentCommand = (() => {
		const params = parseArguments(options.params);
		const command = params?.command;
		return typeof command === "string" ? redact(command) : "";
	})();

	for (const entry of entries) {
		if (entry?.type !== "message") continue;
		const message = (entry as { message?: { role?: unknown; content?: unknown } }).message;
		if (!message) continue;
		if (message.role === "user") {
			if (!task) {
				const text = redact(textFromContent(message.content)).trim();
				if (text) task = clamp(text);
			}
			continue;
		}
		if (message.role !== "assistant") continue;
		for (const block of toolCallBlocks(message)) {
			const name = block.name;
			if (name !== "bash" || (options.toolCallId && block.id === options.toolCallId)) continue;
			const args = parseArguments(block.arguments);
			const command = args?.command;
			if (typeof command === "string" && command.trim()) commands.push(clamp(redact(command), 500));
		}
	}

	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type !== "message") continue;
		const message = (entry as { message?: { role?: unknown; content?: unknown; intent?: unknown } }).message;
		if (!message) continue;
		if (!said && message.role === "assistant") {
			const text = redact(textFromContent(message.content)).trim();
			if (text) said = clamp(text);
		}
		if (!intent) {
			for (const block of toolCallBlocks(message)) {
				if (options.toolCallId && block.id === options.toolCallId) {
					const blockIntent = block.intent;
					if (typeof blockIntent === "string") {
						const redactedIntent = redact(blockIntent).trim();
						if (redactedIntent) {
							intent = clamp(redactedIntent);
							break;
						}
					}
				}
			}
		}
		if (said && intent) break;
	}

	if (!intent) {
		const params = parseArguments(options.params);
		const paramIntent = params?.intent;
		if (typeof paramIntent === "string") {
			const redactedIntent = redact(paramIntent).trim();
			if (redactedIntent) intent = clamp(redactedIntent);
		}
	}

	const recentCommands = commands.slice(-3);
	let source: string;
	if (options.source !== undefined) source = clamp(redact(options.source), SOURCE_CHARS);
	else if (options.toolName === "bash" && currentCommand) source = clamp(currentCommand, SOURCE_CHARS);
	else {
		const params = parseArguments(options.params);
		const description = params ? compactValue({ ...params, intent: undefined }, redact) : "";
		source = clamp(`${options.toolName}${description ? ` ${description}` : ""}`, SOURCE_CHARS);
	}

	return {
		task,
		said,
		intent,
		commands: recentCommands,
		source,
	};
}
