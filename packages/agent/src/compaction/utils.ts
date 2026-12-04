/**
 * Shared utilities for compaction and branch summarization.
 */

import type { AssistantMessage, Message, ThinkingContent } from "@gajae-code/ai";
import { prompt } from "@gajae-code/utils";
import type { AgentMessage } from "../types";
import fileOperationsTemplate from "./prompts/file-operations.md" with { type: "text" };
import summarizationSystemPrompt from "./prompts/summarization-system.md" with { type: "text" };

// ============================================================================
// File Operation Tracking
// ============================================================================

export interface FileOperations {
	read: Set<string>;
	written: Set<string>;
	edited: Set<string>;
}

export function createFileOps(): FileOperations {
	return {
		read: new Set(),
		written: new Set(),
		edited: new Set(),
	};
}

/**
 * Extract file operations from tool calls in an assistant message.
 */
export function extractFileOpsFromMessage(message: AgentMessage, fileOps: FileOperations): void {
	if (message.role !== "assistant") return;
	if (!("content" in message) || !Array.isArray(message.content)) return;

	for (const block of message.content) {
		if (typeof block !== "object" || block === null) continue;
		if (!("type" in block) || block.type !== "toolCall") continue;
		if (!("arguments" in block) || !("name" in block)) continue;

		const args = block.arguments as Record<string, unknown> | undefined;
		if (!args) continue;

		const path = typeof args.path === "string" ? args.path : undefined;
		if (!path) continue;

		switch (block.name) {
			case "read":
				fileOps.read.add(path);
				break;
			case "write":
				fileOps.written.add(path);
				break;
			case "edit":
				fileOps.edited.add(path);
				break;
		}
	}
}

/**
 * Compute final file lists from file operations.
 * Returns readFiles (files only read, not modified) and modifiedFiles.
 */
export function computeFileLists(fileOps: FileOperations): { readFiles: string[]; modifiedFiles: string[] } {
	const modified = new Set([...fileOps.edited, ...fileOps.written]);
	const readOnly = [...fileOps.read].filter(f => !modified.has(f)).sort();
	const modifiedFiles = [...modified].sort();
	return { readFiles: readOnly, modifiedFiles };
}

/**
 * Format file operations as XML tags for summary.
 */
const FILE_OPERATION_SUMMARY_LIMIT = 20;

function truncateFileList(files: string[]): string[] {
	if (files.length <= FILE_OPERATION_SUMMARY_LIMIT) return files;
	const omitted = files.length - FILE_OPERATION_SUMMARY_LIMIT;
	return [...files.slice(0, FILE_OPERATION_SUMMARY_LIMIT), `… (${omitted} more files omitted)`];
}

function stripFileOperationTags(summary: string): string {
	const withoutReadFiles = summary.replace(/<read-files>[\s\S]*?<\/read-files>\s*/g, "");
	const withoutModifiedFiles = withoutReadFiles.replace(/<modified-files>[\s\S]*?<\/modified-files>\s*/g, "");
	return withoutModifiedFiles.trimEnd();
}
export function formatFileOperations(readFiles: string[], modifiedFiles: string[]): string {
	if (readFiles.length === 0 && modifiedFiles.length === 0) return "";
	return prompt.render(fileOperationsTemplate, {
		readFiles: truncateFileList(readFiles),
		modifiedFiles: truncateFileList(modifiedFiles),
	});
}

export function upsertFileOperations(summary: string, readFiles: string[], modifiedFiles: string[]): string {
	const baseSummary = stripFileOperationTags(summary);
	const fileOperations = formatFileOperations(readFiles, modifiedFiles);
	if (!fileOperations) return baseSummary;
	if (!baseSummary) return fileOperations;
	return `${baseSummary}\n\n${fileOperations}`;
}

// ============================================================================
// Message Serialization
// ============================================================================

/** Maximum characters for a tool result in serialized summaries. */
const TOOL_RESULT_MAX_CHARS = 2000;

/**
 * Truncate text to a maximum character length for summarization.
 * Keeps the beginning and appends a truncation marker.
 */
function truncateForSummary(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const truncatedChars = text.length - maxChars;
	return `${text.slice(0, maxChars)}\n\n[... ${truncatedChars} more characters truncated]`;
}

/**
 * APIs that speak the OpenAI Responses protocol. Their reasoning items carry a
 * `summary` array that the protocol defines as provider-displayable text, kept
 * apart from raw reasoning (`content` / `encrypted_content`); the adapters
 * record that split as `provenance` plus `summaryText` / `rawText`.
 */
const RESPONSES_PROTOCOL_APIS: ReadonlySet<AssistantMessage["api"]> = new Set([
	"openai-responses",
	"openai-codex-responses",
	"azure-openai-responses",
]);

/**
 * The provider-published reasoning summary of a thinking block, or undefined.
 *
 * Only a Responses-protocol summary qualifies: a block from a Responses API that
 * is explicitly marked `provenance: "summary" | "mixed"`, and then only its
 * `summaryText`. Raw (`rawText`), unmarked, and redacted reasoning never
 * qualify. Anthropic thinking does not qualify either, even when it carries
 * `provenance: "summary"` from `display: "summarized"`: that text is Claude's
 * own reasoning, and pasting it back as text is the request shape refused as
 * "Refusal (reasoning_extraction)" (issue #8204).
 */
function providerReasoningSummary(block: ThinkingContent, api: AssistantMessage["api"]): string | undefined {
	if (!RESPONSES_PROTOCOL_APIS.has(api)) return undefined;
	if (block.provenance !== "summary" && block.provenance !== "mixed") return undefined;
	const summary = block.summaryText;
	return summary?.trim() ? summary : undefined;
}

/**
 * Serialize LLM messages to text for summarization.
 * This prevents the model from treating it as a conversation to continue.
 * Call convertToLlm() first to handle custom message types.
 */
export function serializeConversation(messages: Message[]): string {
	const parts: string[] = [];

	for (const msg of messages) {
		if (msg.role === "user") {
			const content =
				typeof msg.content === "string"
					? msg.content
					: msg.content
							.filter((c): c is { type: "text"; text: string } => c.type === "text")
							.map(c => c.text)
							.join("");
			if (content) parts.push(`[User]: ${content}`);
		} else if (msg.role === "assistant") {
			const reasoningSummaryParts: string[] = [];
			const textParts: string[] = [];
			const toolCalls: string[] = [];

			// Thinking content never enters the summarization transcript. Sending a
			// model's reasoning back as plain text is the pattern Anthropic's
			// reasoning_extraction classifier refuses with "Refusal
			// (reasoning_extraction)" (issue #8204), and the summary does not need
			// it: assistant text and tool calls carry the work. Redacted (opaque)
			// payloads stay out too. The one exception is a provider-published
			// Responses reasoning summary, which can be the only rationale next to
			// a tool call; see providerReasoningSummary.
			for (const block of msg.content) {
				if (block.type === "thinking") {
					const summary = providerReasoningSummary(block, msg.api);
					if (summary) reasoningSummaryParts.push(summary);
					continue;
				}
				if (block.type === "redactedThinking") {
					continue;
				}
				if (block.type === "text") {
					textParts.push(block.text);
				} else if (block.type === "toolCall") {
					// `arguments` is typed non-null, but persisted history can carry a
					// null/non-object payload from an aborted or malformed tool call.
					// Summarization must never throw here: this runs inside compaction,
					// which is itself the recovery path for context overflow.
					const args = block.arguments as Record<string, unknown> | null | undefined;
					const argsStr = Object.entries(args && typeof args === "object" ? args : {})
						.map(([k, v]) => `${k}=${JSON.stringify(v)}`)
						.join(", ");
					toolCalls.push(`${block.name}(${argsStr})`);
				}
			}

			if (reasoningSummaryParts.length > 0) {
				parts.push(`[Assistant reasoning summary]: ${reasoningSummaryParts.join("\n")}`);
			}
			if (textParts.length > 0) {
				parts.push(`[Assistant]: ${textParts.join("\n")}`);
			}
			if (toolCalls.length > 0) {
				parts.push(`[Assistant tool calls]: ${toolCalls.join("; ")}`);
			}
		} else if (msg.role === "toolResult") {
			const content = msg.content
				.filter((c): c is { type: "text"; text: string } => c.type === "text")
				.map(c => c.text)
				.join("");
			if (content) {
				parts.push(`[Tool result]: ${truncateForSummary(content, TOOL_RESULT_MAX_CHARS)}`);
			}
		}
	}

	return parts.join("\n\n");
}

/** The label the serializer put in front of assistant thinking before issue #8204. */
const LEGACY_THINKING_PART_LABEL = "[Assistant thinking]:";

/** Part labels {@link serializeConversation} writes; each one opens the next part. */
const SERIALIZER_PART_LABEL = /^\[(?:User|Assistant|Assistant reasoning summary|Assistant tool calls|Tool result)\]:/;

/**
 * Headings the summary templates ask for (summary, update, turn prefix). Only
 * these are known to be summary structure; a heading a copied thinking part
 * brought along is not.
 */
const SUMMARY_TEMPLATE_HEADING =
	/^#{1,6}\s+(?:Goal|Constraints & Preferences|Progress|Done|In Progress|Blocked|Pending|Key Decisions|Next Steps|Critical Context|Additional Notes|Original Request|Early Progress|Context for Suffix)\s*$/i;

/**
 * Other structure compaction puts in a stored summary: the split-turn
 * separator and the file-operation blocks.
 */
const SUMMARY_STRUCTURE_LINE = /^(?:---\s*$|<(?:read-files|modified-files)>)/;

/** A list item or numbered step: summary content the model wrote, not a continuation of prose. */
const LIST_LINE = /^\s*(?:[-*+]|\d+[.)])\s/;

/**
 * Drop thinking parts that a summary stored before issue #8204 copied from the
 * old transcript, for an outbound copy of that summary.
 *
 * The old serializer sent each assistant thinking block to the summarizer as a
 * part starting with `[Assistant thinking]:` at the start of a line, and the
 * returned summary was stored as is. A stored summary is re-sent on every later
 * turn and as the previous summary of the next compaction, so a copied part
 * would keep putting reasoning text into requests after the serializer stopped
 * producing it.
 *
 * Only the labelled line and its continuation lines are removed, and the part
 * ends at the first of: a blank line (the old serializer separated parts with
 * one; that line goes with the part), a serializer part label, a list or numbered line, a heading of the
 * summary templates, the split-turn separator, a file-operation block. What the
 * model wrote after the pasted thinking, such as a progress list, stays. Where
 * the boundary cannot be told, the text stays: a copied thinking that itself
 * contains a blank line or a list loses only the lines before that point. A
 * heading that is not a template heading belongs to the part. The label
 * anywhere but the start of a line, such as a summary that discusses the
 * serializer, stays. The stored summary itself is not rewritten.
 */
export function stripLegacyThinkingParts(summary: string): string {
	if (!summary.includes(LEGACY_THINKING_PART_LABEL)) return summary;
	const kept: string[] = [];
	let inThinkingPart = false;
	for (const line of summary.split("\n")) {
		if (line.startsWith(LEGACY_THINKING_PART_LABEL)) {
			inThinkingPart = true;
			continue;
		}
		if (inThinkingPart && line.trim() === "") {
			// The blank line the old serializer put between parts goes with the part.
			inThinkingPart = false;
			continue;
		}
		if (
			inThinkingPart &&
			(SERIALIZER_PART_LABEL.test(line) ||
				LIST_LINE.test(line) ||
				SUMMARY_TEMPLATE_HEADING.test(line) ||
				SUMMARY_STRUCTURE_LINE.test(line))
		) {
			inThinkingPart = false;
		}
		if (!inThinkingPart) kept.push(line);
	}
	return kept.join("\n");
}

// ============================================================================
// Summarization System Prompt
// ============================================================================

export const SUMMARIZATION_SYSTEM_PROMPT = prompt.render(summarizationSystemPrompt);
