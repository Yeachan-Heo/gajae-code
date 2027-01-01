/**
 * Custom message types and transformers for the coding agent.
 *
 * Extends the base AgentMessage type with coding-agent specific message types,
 * and provides a transformer to convert them to LLM-compatible messages.
 */
import type { AgentMessage } from "@gajae-code/agent-core";
import {
	type BranchSummaryMessage,
	type CompactionSummaryMessage,
	renderBranchSummaryContext,
	renderCompactionSummaryContext,
} from "@gajae-code/agent-core/compaction/messages";
import type {
	AssistantMessage,
	AudioAttachment,
	ImageContent,
	Message,
	MessageAttribution,
	TextContent,
	ToolResultMessage,
	VideoReferenceContent,
} from "@gajae-code/ai/core";
import { SILENT_ABORT_MARKER } from "@gajae-code/ai/providers/transform-messages";

export {
	type BranchSummaryMessage,
	type CompactionSummaryMessage,
	createBranchSummaryMessage,
	createCompactionSummaryMessage,
} from "@gajae-code/agent-core/compaction/messages";

import type { LoadedSubskillActivation } from "../extensibility/gjc-plugins";
import type { OutputMeta } from "../tools/output-meta";
import { formatOutputNotice } from "../tools/output-meta";

/**
 * Encode untrusted values embedded in prompt markup. Control and bidi characters become visible
 * escape sequences so they cannot alter markup structure or display. Isolated UTF-16 surrogates
 * are also escaped; valid Unicode pairs remain intact.
 */
export function escapePromptMetadata(value: string, options: { preserveNewlines?: boolean } = {}): string {
	return value.replace(
		/[&<>"\u0000-\u001f\u007f-\u009f\u061c\u200e-\u200f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/g,
		(char, offset) => {
			const code = char.charCodeAt(0);
			if (
				(code >= 0xd800 &&
					code <= 0xdbff &&
					value.charCodeAt(offset + 1) >= 0xdc00 &&
					value.charCodeAt(offset + 1) <= 0xdfff) ||
				(code >= 0xdc00 &&
					code <= 0xdfff &&
					value.charCodeAt(offset - 1) >= 0xd800 &&
					value.charCodeAt(offset - 1) <= 0xdbff)
			) {
				return char;
			}
			if (options.preserveNewlines && (char === "\n" || char === "\t")) return char;
			switch (char) {
				case "&":
					return "&amp;";
				case "<":
					return "&lt;";
				case ">":
					return "&gt;";
				case '"':
					return "&quot;";
				default:
					return `\\u${code.toString(16).padStart(4, "0")}`;
			}
		},
	);
}
export const SKILL_PROMPT_MESSAGE_TYPE = "skill-prompt";

export interface SkillPromptDetails {
	name: string;
	path: string;
	args?: string;
	lineCount: number;
	subskillActivation?: LoadedSubskillActivation;
	subskillActivationSet?: LoadedSubskillActivation[];
	/** Internal: tag used by AgentSession to remove the pending-display chip
	 *  from `#steeringMessages` / `#followUpMessages` when the agent consumes
	 *  this message. Not surfaced to renderers; the `__` prefix signals
	 *  "private". Optional — non-streaming skill prompts never set it. Stripped
	 *  from persisted `details` by `SessionManager.appendCustomMessageEntry`
	 *  via the `INTERNAL_DETAILS_FIELDS` allowlist below. */
	__pendingDisplayTag?: string;
}

/** @internal Compare selected images in reference order, not by mutable object identity. */
export function sameInputImages(
	before: readonly ImageContent[] | undefined,
	after: readonly ImageContent[] | undefined,
): boolean {
	if (!before?.length) return !after?.length;
	return (
		before.length === after?.length &&
		before.every((image, index) => {
			const current = after[index];
			return current?.type === image.type && current.mimeType === image.mimeType && current.data === image.data;
		})
	);
}

// Neither identity is serializable. Only the entry writer records provenance.
const explicitUserSkillPrompts = new WeakSet<object>();
const labeledSkillContents = new WeakSet<object>();
const explicitSkillAppends = new WeakSet<object>();

/** @internal Input rewrites affect provenance, not the TUI's label/image layout. */
export function hasSkillImageLabels(content: object): boolean {
	return labeledSkillContents.has(content);
}

/** @internal Dispatch attribution does not establish whether the input came directly from the user. */
export function createSkillPromptEnvelope(
	content: CustomMessage["content"],
	details: SkillPromptDetails,
	explicitUserSkill: boolean,
) {
	const message = {
		customType: SKILL_PROMPT_MESSAGE_TYPE,
		content,
		display: true,
		details,
		attribution: "user" as const,
	};
	if (Array.isArray(content)) labeledSkillContents.add(content);
	if (explicitUserSkill) explicitUserSkillPrompts.add(message);
	return message;
}

/** @internal The generic custom-message payload cannot assert this provenance. */
export function isExplicitUserSkillPrompt(message: object): boolean {
	return explicitUserSkillPrompts.has(message);
}

/** @internal Snapshot skill details and hand provenance to SessionManager for this append only. */
export function prepareSkillPromptDetailsForPersistence(details: unknown, explicitUserSkill: boolean): unknown {
	if (!explicitUserSkill || !details || typeof details !== "object" || Array.isArray(details)) return details;
	const prepared = { ...details };
	explicitSkillAppends.add(prepared);
	return prepared;
}

/** @internal Consume the authorization before the writer copies or sanitizes details. */
export function consumeExplicitSkillAppend(details: unknown): boolean {
	return typeof details === "object" && details !== null && explicitSkillAppends.delete(details);
}

export { SILENT_ABORT_MARKER };

/** Type-guard for `SILENT_ABORT_MARKER`. Renderers MUST branch on this rather
 *  than string-comparing inline so refactors to the marker constant (e.g.,
 *  namespacing changes) propagate through every consumer in lockstep. */
export function isSilentAbort(errorMessage: string | undefined): boolean {
	return errorMessage === SILENT_ABORT_MARKER;
}

/** Extract the optional `__pendingDisplayTag` field from a CustomMessage's
 *  `details` blob. Safe over `unknown`; returns undefined when the field is
 *  absent or non-string. */
export function readPendingDisplayTag(details: unknown): string | undefined {
	if (typeof details !== "object" || details === null) return undefined;
	const candidate = (details as { __pendingDisplayTag?: unknown }).__pendingDisplayTag;
	return typeof candidate === "string" ? candidate : undefined;
}

/** Explicit allowlist of `details` field names that are AgentSession-internal
 *  transient bookkeeping and MUST be removed before SessionManager persists
 *  the CustomMessageEntry to disk. Scoped intentionally narrow: only fields
 *  declared here are stripped. Adding a new entry is a deliberate, reviewed
 *  change — unrelated future payload fields are never silently dropped. */
export const INTERNAL_DETAILS_FIELDS = ["__pendingDisplayTag", "ownedCompletions"] as const;

/** Remove transient fields without changing extension-defined metadata. */
export function stripInternalDetailsFields<T>(details: T | undefined): T | undefined {
	if (details == null || typeof details !== "object") return details;
	const obj = details as Record<string, unknown>;
	if (!INTERNAL_DETAILS_FIELDS.some(key => key in obj)) return details;
	const cleaned = { ...obj };
	for (const key of INTERNAL_DETAILS_FIELDS) {
		delete cleaned[key];
	}
	return cleaned as T;
}

function getPrunedToolResultContent(message: ToolResultMessage): (TextContent | ImageContent)[] {
	if (message.prunedAt === undefined) {
		return message.content;
	}
	const textBlocks = message.content.filter((content): content is TextContent => content.type === "text");
	const text = textBlocks.map(block => block.text).join("") || "[Output truncated]";
	return [{ type: "text", text }];
}

export const PRE_ADMISSION_ARTIFACT_SPILL_HEAD_BYTES = 4096;
export const PRE_ADMISSION_ARTIFACT_SPILL_TAIL_BYTES = 4096;

/**
 * Keep an authenticated `#GJC1_` placeholder whole when the byte cut lands
 * inside it. Short inputs whose head and tail already overlap stay on the
 * original byte limits.
 */
function retainStraddlingPlaceholders(text: string, head: string, tail: string): { head: string; tail: string } {
	const headEnd = head.length;
	const tailStart = text.length - tail.length;
	if (headEnd > tailStart) return { head, tail };

	let nextHeadEnd = headEnd;
	let nextTailStart = tailStart;
	const placeholder = /#GJC1_[A-Za-z0-9_-]{22}#/g;
	for (;;) {
		const match = placeholder.exec(text);
		if (match === null) break;
		const start = match.index;
		const stop = start + match[0].length;
		if (start < headEnd && stop > headEnd) nextHeadEnd = Math.max(nextHeadEnd, stop);
		if (start < tailStart && stop > tailStart) nextTailStart = Math.min(nextTailStart, start);
	}
	if (nextHeadEnd > nextTailStart) return { head, tail };
	return {
		head: nextHeadEnd === headEnd ? head : text.slice(0, nextHeadEnd),
		tail: nextTailStart === tailStart ? tail : text.slice(nextTailStart),
	};
}

function utf8Prefix(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text, "utf-8") <= maxBytes) return text;
	let bytes = 0;
	let end = 0;
	for (const character of text) {
		const characterBytes = Buffer.byteLength(character, "utf-8");
		if (bytes + characterBytes > maxBytes) break;
		bytes += characterBytes;
		end += character.length;
	}
	return text.slice(0, end);
}

function utf8Suffix(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text, "utf-8") <= maxBytes) return text;
	let bytes = 0;
	let retainedStart = text.length;
	for (let index = text.length; index > 0; ) {
		let characterStart = --index;
		const codeUnit = text.charCodeAt(characterStart);
		if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff && characterStart > 0) characterStart--;
		const character = text.slice(characterStart, index + 1);
		const characterBytes = Buffer.byteLength(character, "utf-8");
		if (bytes + characterBytes > maxBytes) break;
		bytes += characterBytes;
		retainedStart = characterStart;
		index = characterStart;
	}
	return text.slice(retainedStart);
}

/**
 * Build the deterministic inline receipt for a tool result saved before the
 * next provider context is constructed. Byte boundaries never split UTF-8
 * code points, so head/tail recovery remains readable for emoji and CJK text.
 *
 * `redact` runs on the complete text before the cut. The digest stays the
 * caller's hash of the stored artifact; the omitted count is the redacted
 * preview's omitted bytes.
 */
export function createPreAdmissionArtifactSpillPreview(
	fullText: string,
	artifactId: string,
	digest: string,
	redact?: (text: string) => string,
): string {
	const source = redact ? redact(fullText) : fullText;
	const totalBytes = Buffer.byteLength(source, "utf-8");
	const head = utf8Prefix(source, PRE_ADMISSION_ARTIFACT_SPILL_HEAD_BYTES);
	const tail = utf8Suffix(source, PRE_ADMISSION_ARTIFACT_SPILL_TAIL_BYTES);
	// Without redaction the cut stays on the historical byte limits, including
	// when the tool text itself contains a placeholder-shaped string.
	const retained = redact ? retainStraddlingPlaceholders(source, head, tail) : { head, tail };
	const retainedBytes = Buffer.byteLength(retained.head, "utf-8") + Buffer.byteLength(retained.tail, "utf-8");
	const omittedBytes = Math.max(0, totalBytes - retainedBytes);
	const receipt = `[${omittedBytes} bytes omitted; sha256:${digest}; full output: artifact://${artifactId}]`;
	return `${retained.head}\n\n${receipt}\n\n${retained.tail}`;
}

/**
 * Message type for bash executions via the ! command.
 */
export interface BashExecutionMessage {
	role: "bashExecution";
	command: string;
	output: string;
	exitCode: number | undefined;
	signal?: string;
	cancelled: boolean;
	truncated: boolean;
	meta?: OutputMeta;
	timestamp: number;
	/** If true, this message is excluded from LLM context (!! prefix) */
	excludeFromContext?: boolean;
}

/**
 * Message type for user-initiated Python executions via the $ command.
 * Shares the same kernel session as eval's Python backend.
 */
export interface PythonExecutionMessage {
	role: "pythonExecution";
	code: string;
	output: string;
	exitCode: number | undefined;
	cancelled: boolean;
	truncated: boolean;
	meta?: OutputMeta;
	timestamp: number;
	/** If true, this message is excluded from LLM context ($$ prefix) */
	excludeFromContext?: boolean;
}

/**
 * Message type for extension-injected messages via sendMessage().
 */
export interface CustomMessage<T = unknown> {
	role: "custom";
	customType: string;
	content: string | (TextContent | ImageContent)[];
	display: boolean;
	details?: T;
	/** Who initiated this message for billing/attribution semantics. */
	attribution?: MessageAttribution;
	timestamp: number;
}

export interface IrcExchangeDetails {
	observationId: string;
	snapshotClearRootId?: string | null;
	excludeFromContext?: true;
}

export function isIrcExchangeType(customType: string): boolean {
	return customType === "irc:incoming" || customType === "irc:autoreply";
}

function readIrcExchangeDetails(
	message: Pick<CustomMessage, "customType" | "details">,
): IrcExchangeDetails | undefined {
	if (!isIrcExchangeType(message.customType)) return undefined;
	const { details } = message;
	if (
		details &&
		typeof details === "object" &&
		"observationId" in details &&
		typeof details.observationId === "string"
	) {
		return details as IrcExchangeDetails;
	}
	return undefined;
}

export function readIrcExchangeObservationId(
	message: Pick<CustomMessage, "customType" | "details">,
): string | undefined {
	return readIrcExchangeDetails(message)?.observationId;
}

export function isTranscriptOnlyIrcMessage(message: CustomMessage): boolean {
	return readIrcExchangeDetails(message)?.excludeFromContext === true;
}

/**
 * Legacy hook message type (pre-extensions). Kept for session migration.
 */
export interface HookMessage<T = unknown> {
	role: "hookMessage";
	customType: string;
	content: string | (TextContent | ImageContent)[];
	display: boolean;
	details?: T;
	/** Who initiated this message for billing/attribution semantics. */
	attribution?: MessageAttribution;
	timestamp: number;
}

/**
 * Message type for auto-read file mentions via @filepath syntax.
 */
export interface FileMentionMessage {
	role: "fileMention";
	files: Array<{
		path: string;
		content: string;
		lineCount?: number;
		/** File size in bytes, if known. */
		byteSize?: number;
		/** Why the file contents were omitted from auto-read. */
		skippedReason?: "tooLarge";
		image?: ImageContent;
		/** Native video reference for a model that accepts video input. */
		video?: VideoReferenceContent;
		/** Inline audio attachment for a model that accepts audio input. */
		audio?: AudioAttachment;
		/** Set when this mention duplicated a recently shown path (compact note, no full body). */
		duplicate?: boolean;
		/** Set when a stale entry was pruned to a digest notice (never silently deleted). */
		pruned?: boolean;
	}>;
	timestamp: number;
}

// Extend CustomAgentMessages via declaration merging
// Legacy hookMessage is kept for migration; new code should use custom.
declare module "@gajae-code/agent-core" {
	interface CustomAgentMessages {
		bashExecution: BashExecutionMessage;
		pythonExecution: PythonExecutionMessage;
		custom: CustomMessage;
		hookMessage: HookMessage;
		branchSummary: BranchSummaryMessage;
		compactionSummary: CompactionSummaryMessage;
		fileMention: FileMentionMessage;
	}
}

/**
 * Convert a BashExecutionMessage to user message text for LLM context.
 */
export function bashExecutionToText(msg: BashExecutionMessage): string {
	let text = `Ran \`${msg.command}\`\n`;
	if (msg.output) {
		text += `\`\`\`\n${msg.output}\n\`\`\``;
	} else {
		text += "(no output)";
	}
	if (msg.cancelled) {
		text += "\n\n(command cancelled)";
	} else if (msg.signal) {
		text += `\n\nCommand terminated by ${msg.signal}${
			msg.exitCode !== null && msg.exitCode !== undefined ? ` (exit code ${msg.exitCode})` : ""
		}`;
	} else if (msg.exitCode !== null && msg.exitCode !== undefined && msg.exitCode !== 0) {
		text += `\n\nCommand exited with code ${msg.exitCode}`;
	}
	text += formatOutputNotice(msg.meta);
	return text;
}

/**
 * Convert a PythonExecutionMessage to user message text for LLM context.
 */
export function pythonExecutionToText(msg: PythonExecutionMessage): string {
	let text = `Ran Python:\n\`\`\`python\n${msg.code}\n\`\`\`\n`;
	if (msg.output) {
		text += `Output:\n\`\`\`\n${msg.output}\n\`\`\``;
	} else {
		text += "(no output)";
	}
	if (msg.cancelled) {
		text += "\n\n(execution cancelled)";
	} else if (msg.exitCode !== null && msg.exitCode !== undefined && msg.exitCode !== 0) {
		text += `\n\nExecution failed with code ${msg.exitCode}`;
	}
	text += formatOutputNotice(msg.meta);
	return text;
}

export function sanitizeRehydratedOpenAIResponsesAssistantMessage(message: AssistantMessage): AssistantMessage {
	if (message.providerPayload?.type !== "openaiResponsesHistory") {
		return message;
	}

	let didSanitizeContent = false;
	const sanitizedContent = message.content.map(block => {
		if (block.type !== "thinking" || block.thinkingSignature === undefined) {
			return block;
		}

		didSanitizeContent = true;
		return { ...block, thinkingSignature: undefined };
	});

	// Strip the assistant-side native replay payload entirely.
	// After rehydration it belongs to a previous live provider connection and
	// replaying it on a warmed session causes 401 rejections from GitHub Copilot.
	// User/developer payloads are preserved separately by the caller.
	return {
		...message,
		...(didSanitizeContent ? { content: sanitizedContent } : {}),
		providerPayload: undefined,
	};
}

/** Convert CustomMessageEntry to AgentMessage format */
export function createCustomMessage(
	customType: string,
	content: string | (TextContent | ImageContent)[],
	display: boolean,
	details: unknown | undefined,
	timestamp: string,
	attribution?: MessageAttribution,
): CustomMessage {
	return {
		role: "custom",
		customType,
		content,
		display,
		details,
		attribution,
		timestamp: new Date(timestamp).getTime(),
	};
}

/**
 * Same closer escape as URL and tool framing: whitespace between the tag name
 * and ">" still closes the element, so those spellings are neutralized too.
 */
export function escapeUntrustedContent(content: string): string {
	return content
		.replace(/<\/untrusted-content>/gi, "&lt;/untrusted-content>")
		.replace(/<\/untrusted-content[ \t\n\r\f]+>/gi, "&lt;/untrusted-content>");
}

export function wrapUntrustedContent(content: string): string {
	return `<untrusted-content>\n${escapeUntrustedContent(content)}\n</untrusted-content>`;
}

/**
 * Break reserved prompt tags in workspace rule text so a rule file cannot close
 * `<system-interrupt>` or `<system-reminder>`. Ordinary markup such as `<Button>`
 * stays intact.
 */
export function neutralizeReservedPromptTag(value: string): string {
	return value.replace(
		/<\/?\s*(?:system-interrupt|system-reminder|untrusted-content|rules)(?=[\s>/]|$)/gi,
		tag => `&lt;${tag.slice(1)}`,
	);
}

/** Attribute-encode a TTSR name or path, and neutralize reserved tags in the body. */
export function ttsrPromptFields(rule: { name: string; path: string; content: string }): {
	name: string;
	path: string;
	content: string;
} {
	return {
		name: escapePromptMetadata(rule.name),
		path: escapePromptMetadata(rule.path),
		content: neutralizeReservedPromptTag(rule.content),
	};
}

/**
 * Frame stored `!` / `$` text at the model boundary. The command runner already
 * cut the excerpt that was recorded; do not slice this string again.
 */
function frameStoredLocalExecution(text: string): string {
	return wrapUntrustedContent(text);
}

const MODEL_BOUNDARY_FRAMED_TOOLS = new Set(["debug", "bisect", "job", "task"]);

/**
 * Frame debug, bisect, job, and task tool text at the model boundary. Output
 * capture, tool receipts, persisted pre-upgrade task/job summaries, and
 * pre-admission spill already cut the excerpt; do not slice this string again.
 */
function frameModelBoundaryToolResult(message: ToolResultMessage): (TextContent | ImageContent)[] {
	const content = getPrunedToolResultContent(message);
	if (!MODEL_BOUNDARY_FRAMED_TOOLS.has(message.toolName)) return content;
	return content.map(block => (block.type === "text" ? { ...block, text: wrapUntrustedContent(block.text) } : block));
}

/**
 * Transform AgentMessages (including custom types) to LLM-compatible Messages.
 *
 * This is used by:
 * - Agent's transormToLlm option (for prompt calls and queued messages)
 * - Compaction's generateSummary (for summarization)
 * - Custom extensions and tools
 */
export function convertToLlm(messages: AgentMessage[]): Message[] {
	return messages
		.map((m): Message | undefined => {
			switch (m.role) {
				case "bashExecution":
					if (m.excludeFromContext) {
						return undefined;
					}
					return {
						role: "user",
						content: [{ type: "text", text: frameStoredLocalExecution(bashExecutionToText(m)) }],
						attribution: "user",
						timestamp: m.timestamp,
					};
				case "pythonExecution":
					if (m.excludeFromContext) {
						return undefined;
					}
					return {
						role: "user",
						content: [{ type: "text", text: frameStoredLocalExecution(pythonExecutionToText(m)) }],
						attribution: "user",
						timestamp: m.timestamp,
					};
				case "custom":
				case "hookMessage": {
					if (m.role === "custom" && isTranscriptOnlyIrcMessage(m)) return undefined;
					const content = typeof m.content === "string" ? [{ type: "text" as const, text: m.content }] : m.content;
					const role = "user";
					const attribution = m.attribution;
					return {
						role,
						content,
						attribution,
						timestamp: m.timestamp,
					};
				}
				case "branchSummary":
					return {
						role: "user",
						content: [
							{
								type: "text" as const,
								text: renderBranchSummaryContext(m.summary),
							},
						],
						attribution: "agent",
						timestamp: m.timestamp,
					};
				case "compactionSummary":
					return {
						role: "user",
						content: [
							{
								type: "text" as const,
								text: renderCompactionSummaryContext(m.summary),
							},
						],
						attribution: "agent",
						providerPayload: m.providerPayload,
						timestamp: m.timestamp,
					};
				case "fileMention": {
					const fileContents = m.files
						.map(file => {
							const inner = file.content
								? `\n${escapePromptMetadata(file.content, { preserveNewlines: true })}\n`
								: "\n";
							return `<file path="${escapePromptMetadata(file.path)}">${inner}</file>`;
						})
						.join("\n\n");
					const content: (TextContent | ImageContent)[] = [
						{ type: "text" as const, text: `<system-reminder>\n${fileContents}\n</system-reminder>` },
					];
					const videoReferences: VideoReferenceContent[] = [];
					const audioAttachments: AudioAttachment[] = [];
					for (const file of m.files) {
						if (file.image) {
							content.push(file.image);
						}
						if (file.video) {
							videoReferences.push(file.video);
						}
						if (file.audio) {
							audioAttachments.push(file.audio);
						}
					}
					return {
						role: "user",
						content,
						attribution: "user",
						timestamp: m.timestamp,
						...(videoReferences.length > 0 ? { videoReferences } : {}),
						...(audioAttachments.length > 0 ? { audioAttachments } : {}),
					};
				}
				case "user":
					return { ...m, attribution: m.attribution ?? "user" };
				case "developer":
					return { ...m, attribution: m.attribution ?? "agent" };
				case "assistant":
					return m;
				case "toolResult": {
					const toolResult = m as ToolResultMessage;
					const converted: ToolResultMessage = {
						role: "toolResult",
						toolCallId: toolResult.toolCallId,
						toolName: toolResult.toolName,
						content: frameModelBoundaryToolResult(toolResult),
						isError: toolResult.isError,
						attribution: toolResult.attribution ?? "agent",
						timestamp: toolResult.timestamp,
					};
					if (toolResult.providerMetadata !== undefined) converted.providerMetadata = toolResult.providerMetadata;
					if (toolResult.prunedAt !== undefined) converted.prunedAt = toolResult.prunedAt;
					return converted;
				}
				default:
					m satisfies never;
					return undefined;
			}
		})
		.filter(m => m !== undefined);
}
