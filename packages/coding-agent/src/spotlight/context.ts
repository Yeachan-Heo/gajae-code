/**
 * Builds the per-call context sent to the Spotlight scorer from the session
 * branch (first real user task, most recent real user request, last assistant
 * text, call intent, explicit search terms, earlier commands).
 */
import type { SessionEntry } from "../session/session-manager";
import { SPOTLIGHT_SEARCH_TERMS_FIELD } from "./schema";
import type { SpotlightCallContext } from "./types";

const CONTEXT_FIELD_CHARS = 2_000;
const SOURCE_CHARS = 2_000;
const SEARCH_TERMS_CHARS = 500;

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

/** Synthetic/system-injected user messages must not replace a real user request. */
function isRealUserMessage(message: { role?: unknown; synthetic?: unknown; attribution?: unknown }): boolean {
	if (message.role !== "user") return false;
	if (message.synthetic === true) return false;
	if (message.attribution === "agent") return false;
	return true;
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
	let recentTask = "";
	let said = "";
	let intent = "";
	const commands: string[] = [];
	const currentCommand = (() => {
		const params = parseArguments(options.params);
		const command = params?.command;
		return typeof command === "string" ? redact(command) : "";
	})();
	const paramsForSearchTerms = parseArguments(options.params);
	const rawSearchTerms = paramsForSearchTerms?.[SPOTLIGHT_SEARCH_TERMS_FIELD];
	const searchTerms =
		typeof rawSearchTerms === "string" ? clamp(redact(rawSearchTerms).trim(), SEARCH_TERMS_CHARS) : "";

	for (const entry of entries) {
		if (entry?.type !== "message") continue;
		const message = (
			entry as {
				message?: { role?: unknown; content?: unknown; synthetic?: unknown; attribution?: unknown };
			}
		).message;
		if (!message) continue;
		if (message.role === "user") {
			if (isRealUserMessage(message)) {
				const text = redact(textFromContent(message.content)).trim();
				if (text) {
					if (!task) task = clamp(text);
					recentTask = clamp(text);
				}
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
		const description = params
			? compactValue({ ...params, intent: undefined, [SPOTLIGHT_SEARCH_TERMS_FIELD]: undefined }, redact)
			: "";
		source = clamp(`${options.toolName}${description ? ` ${description}` : ""}`, SOURCE_CHARS);
	}

	return {
		task,
		recentTask,
		said,
		intent,
		searchTerms,
		commands: recentCommands,
		source,
	};
}
