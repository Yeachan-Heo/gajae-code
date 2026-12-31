import type { AgentMessage, AgentTool } from "@gajae-code/agent-core";
import type {
	AssistantMessage,
	AudioAttachment,
	ImageContent,
	Message,
	ToolCall,
	ToolResultMessage,
} from "@gajae-code/ai/core";
import { isProviderResolvedToolCall } from "@gajae-code/ai/utils/block-symbols";
import { type Component, Spacer, Text, type TUI } from "@gajae-code/tui";
import { sanitizeDisplayLine } from "@gajae-code/utils";
import type { MessageRenderer } from "../../extensibility/extensions/types";
import { BTW_HANDOFF_MESSAGE_TYPE, type BtwHandoffDetails } from "../../session/btw-contract";
import {
	type CustomMessage,
	isSilentAbort,
	SKILL_PROMPT_MESSAGE_TYPE,
	type SkillPromptDetails,
} from "../../session/messages";
import type { ProviderSafetyStopHintSession } from "../../session/provider-safety-stop-hint";
import { formatBytes, formatDuration } from "../../tools/render-utils";
import { reportFindingTool } from "../../tools/review";
import { renderYieldCall, renderYieldResult } from "../../tools/yield";
import { audioMimeType } from "../../utils/audio";
import { imageReferenceNumbers } from "../../utils/pasted-image-path";
import { IrcObservationPresence } from "../irc-observation-presence";
import { theme } from "../theme/theme";
import { buildAbortDisplayMessage } from "../utils/abort-message";
import { isIrcCustomType, type ParsedIrcMessage, parseIrcMessage } from "../utils/irc-message";
import { AssistantMessageComponent } from "./assistant-message";
import { BashExecutionComponent } from "./bash-execution";
import { BranchSummaryMessageComponent } from "./branch-summary-message";
import { CompactionSummaryMessageComponent } from "./compaction-summary-message";
import { CustomMessageComponent } from "./custom-message";
import { EvalExecutionComponent } from "./eval-execution";
import { buildIrcObservationComponents } from "./irc-observation";
import { ReadToolGroupComponent, readArgsHaveTarget, readArgsTargetInternalUrl } from "./read-tool-group";
import { SkillMessageComponent } from "./skill-message";
import { providerToolDisplayResult, ToolExecutionComponent, type ToolExecutionHandle } from "./tool-execution";
import { UserMessageComponent } from "./user-message";

const PRESENTATION_ONLY_TOOLS: Record<string, AgentTool> = {
	yield: {
		name: "yield",
		label: "Yield",
		description: "",
		parameters: { type: "object" } as AgentTool["parameters"],
		execute: async () => ({ content: [] }),
		renderCall: renderYieldCall,
		renderResult: renderYieldResult,
	} as AgentTool,
	report_finding: reportFindingTool as unknown as AgentTool,
};

function transcriptTool(host: TranscriptRenderHost, name: string): AgentTool | undefined {
	return host.getToolByName(name) ?? PRESENTATION_ONLY_TOOLS[name];
}

const AUDIO_WAVEFORM_GLYPHS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;
const MAX_AUDIO_WAVEFORM_BARS = 16;
const MAX_AUDIO_WAVEFORM_SOURCE_SAMPLES = 1024;
const MAX_AUDIO_LABEL_CHARS = 60;

function truncateAudioLabel(value: string): string {
	const characters = Array.from(value);
	return characters.length > MAX_AUDIO_LABEL_CHARS
		? `${characters.slice(0, MAX_AUDIO_LABEL_CHARS - 1).join("")}…`
		: value;
}

function sanitizeAudioLabel(value: string, fallback = "audio"): string {
	const cleaned = sanitizeDisplayLine(value).replace(/\s+/gu, " ").trim();
	return cleaned ? truncateAudioLabel(cleaned) : fallback;
}

function sanitizeAudioFileLabel(filePath: string): string {
	const normalized = sanitizeDisplayLine(filePath).replaceAll("\\", "/");
	const basename = normalized.split("/").filter(Boolean).pop() ?? "";
	return sanitizeAudioLabel(basename);
}

function sanitizeFileMentionPath(filePath: string): string {
	return sanitizeDisplayLine(filePath).replace(/\t/g, " ");
}

function formatAudioFormatLabel(audio: AudioAttachment): string | undefined {
	const mimeType = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)[;,]/.exec(audio.audio_url ?? "")?.[1];
	const raw = mimeType ?? audio.format?.type ?? audio.codec;
	if (!raw) return undefined;
	const cleaned = sanitizeDisplayLine(raw).replace(/\s+/gu, " ").trim();
	return cleaned ? truncateAudioLabel(cleaned) : undefined;
}

function formatAudioDurationLabel(seconds: number | undefined): string | undefined {
	if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return undefined;
	return `${Number(seconds.toFixed(2))}s`;
}

function formatAudioWaveform(waveform: readonly number[] | undefined): string | undefined {
	if (!Array.isArray(waveform) || waveform.length === 0) return undefined;
	const sourceCount = Math.min(waveform.length, MAX_AUDIO_WAVEFORM_SOURCE_SAMPLES);
	const barCount = Math.min(MAX_AUDIO_WAVEFORM_BARS, sourceCount);
	const bars: string[] = [];
	for (let bar = 0; bar < barCount; bar++) {
		const start = Math.floor((bar * sourceCount) / barCount);
		const end = Math.max(start + 1, Math.floor(((bar + 1) * sourceCount) / barCount));
		let sum = 0;
		let count = 0;
		for (let index = start; index < end; index++) {
			const value = waveform[index];
			if (typeof value !== "number" || !Number.isFinite(value)) continue;
			sum += Math.min(1, Math.max(0, value));
			count++;
		}
		if (count === 0) continue;
		const average = sum / count;
		bars.push(AUDIO_WAVEFORM_GLYPHS[Math.round(average * (AUDIO_WAVEFORM_GLYPHS.length - 1))] ?? "▁");
	}
	return bars.length > 0 ? bars.join("") : undefined;
}

function audioAttachmentMetadataParts(audio: AudioAttachment, includeFormat: boolean): string[] {
	const parts: string[] = [];
	if (includeFormat) {
		const format = formatAudioFormatLabel(audio);
		if (format) parts.push(format);
	}
	const duration = formatAudioDurationLabel(audio.durationSeconds);
	if (duration) parts.push(duration);
	const waveform = formatAudioWaveform(audio.waveform);
	if (waveform) parts.push(waveform);
	return parts;
}

function formatAudioAttachmentMarker(audio: AudioAttachment): string {
	const label = formatAudioFormatLabel(audio) ?? "audio";
	return `[audio: ${[label, ...audioAttachmentMetadataParts(audio, false)].join(", ")}]`;
}

/** Transcript text of a user message, with markers for unreferenced media attachments. */
export function userMessageDisplayText(message: Extract<Message, { role: "user" }>): string {
	const text =
		typeof message.content === "string"
			? message.content
			: message.content
					.filter(content => content.type === "text")
					.map(content => content.text)
					.join("");
	const markers: string[] = [];
	if (typeof message.content !== "string") {
		const images = message.content.filter(block => block.type === "image");
		const references = [...new Set(imageReferenceNumbers(text))];
		const byNumber = references.every(number => number <= images.length);
		const unreferenced = byNumber
			? images.filter((_, index) => !references.includes(index + 1))
			: images.slice(references.length);
		markers.push(...unreferenced.map(image => `[image: ${image.mimeType}]`));
	}
	for (const audio of message.audioAttachments ?? []) {
		if (!audio || typeof audio !== "object") continue;
		markers.push(formatAudioAttachmentMarker(audio));
	}
	if (markers.length === 0) return text;
	return text ? `${text}\n\n${markers.join(" ")}` : markers.join(" ");
}

function cloneRenderArgs(args: Record<string, unknown>): Record<string, unknown> {
	try {
		return structuredClone(args);
	} catch {
		return { ...args };
	}
}

export function argsWithPartialJson(args: unknown, partialJson: unknown): unknown {
	if (typeof partialJson !== "string" || !args || typeof args !== "object" || Array.isArray(args)) return args;
	const renderArgs = cloneRenderArgs(args as Record<string, unknown>);
	Object.defineProperty(renderArgs, "__partialJson", {
		value: partialJson,
		enumerable: false,
		configurable: true,
		writable: true,
	});
	return renderArgs;
}

export type TranscriptRenderUi = Pick<TUI, "requestRender" | "requestLayoutRender"> &
	Partial<Pick<TUI, "getLiveTranscriptRowBudget">>;

export interface TranscriptRenderHost {
	ui: TranscriptRenderUi;
	cwd: string;
	hideThinkingBlock: boolean;
	toolOutputExpanded: boolean;
	showImages: boolean;
	readToolResultPreview: boolean;
	editFuzzyThreshold?: number;
	editAllowFuzzy?: boolean;
	observerShortcut?: string;
	parentAgentId?: string;
	retryAttempt?: number;
	hintSession?: ProviderSafetyStopHintSession;
	terminal?: boolean;
	getToolByName(name: string): AgentTool | undefined;
	/** Rendered IRC observation presence for this transcript surface. */
	ircObservationPresence?: IrcObservationPresence;
	/** Route asynchronous component repaint requests to the entry that owns the component. */
	requestEntryRender?(entryId: string | undefined): void;
	getMessageRenderer?(customType: string): MessageRenderer | undefined;
	populateHistory?(text: string): void;
	userAnchorId?(message: Extract<Message, { role: "user" }>): string | undefined;
	assistantAnchorId?(message: AssistantMessage): string | undefined;
	renderIrcMessage?(
		message: CustomMessage,
		parsed: ParsedIrcMessage,
		context: { history: boolean; entryId?: string },
	): Component[] | "skip" | undefined;
	settleToolCall?(
		call: ToolCall,
		context: { assistant: AssistantMessage; terminal: boolean },
	): ToolResultMessage | undefined;
	onPendingTool?(toolCallId: string, component: Component & ToolExecutionHandle): void;
	applyPendingToolResult?(
		message: ToolResultMessage,
		component: Component & ToolExecutionHandle,
		options: { partial: boolean },
	): void;
}

export interface TranscriptBuildBlock {
	entryId?: string;
	primaryEntryId?: string;
	kind: "user" | "assistant" | "tool" | "irc" | "summary" | "notice";
	components: Component[];
	copyText: string;
	rawText: string;
	message?: AgentMessage;
}

export interface TranscriptBuildResult {
	blocks: TranscriptBuildBlock[];
	components: Component[];
}

export interface TranscriptBuildOptions {
	populateHistory?: boolean;
	entryIds?: readonly (string | undefined)[];
	history?: boolean;
	partialToolResultIds?: ReadonlySet<string>;
}

function pushBlock(
	result: TranscriptBuildResult,
	block: Omit<TranscriptBuildBlock, "components" | "copyText" | "rawText"> & {
		components: Component[];
		copyText?: string;
		rawText?: string;
	},
): void {
	if (block.components.length === 0) return;
	result.blocks.push({ copyText: block.copyText ?? "", rawText: block.rawText ?? block.copyText ?? "", ...block });
	result.components.push(...block.components);
}

interface PendingTool {
	component: Component & ToolExecutionHandle;
	block?: TranscriptBuildBlock;
	call?: ToolCall;
	assistant?: AssistantMessage;
}

function createCustomComponents(
	message: Extract<AgentMessage, { role: "custom" | "hookMessage" }>,
	host: TranscriptRenderHost,
	history: boolean,
	entryId?: string,
): Component[] {
	if (!message.display) return [];
	const custom = message as CustomMessage<unknown>;
	if (custom.customType === "async-result") {
		const details = (
			message as CustomMessage<{
				jobId?: string;
				type?: "bash" | "task";
				label?: string;
				durationMs?: number;
				jobs?: Array<{
					jobId?: string;
					type?: "bash" | "task";
					label?: string;
					durationMs?: number;
				}>;
			}>
		).details;
		const jobs =
			details?.jobs && details.jobs.length > 0
				? details.jobs
				: [
						{
							jobId: details?.jobId,
							type: details?.type,
							label: details?.label,
							durationMs: details?.durationMs,
						},
					];
		return jobs.map(job => {
			const jobId = job.jobId ?? "unknown";
			const typeLabel = job.type ? `[${job.type}]` : "[job]";
			const duration = typeof job.durationMs === "number" ? formatDuration(job.durationMs) : undefined;
			const line = [
				theme.fg("success", `${theme.status.success} Background job completed`),
				theme.fg("dim", typeLabel),
				theme.fg("accent", jobId),
				duration ? theme.fg("dim", `(${duration})`) : undefined,
			]
				.filter(Boolean)
				.join(" ");
			return new Text(line, 1, 0);
		});
	}
	if (custom.customType === BTW_HANDOFF_MESSAGE_TYPE) {
		const count = (custom as CustomMessage<Partial<BtwHandoffDetails>>).details?.exchangeCount;
		const countLabel = typeof count === "number" ? ` (${count} ${count === 1 ? "exchange" : "exchanges"})` : "";
		return [
			new Spacer(1),
			new Text(`${theme.fg("accent", "Handed off /btw side chat")}${theme.fg("dim", countLabel)}`, 1, 0),
		];
	}
	if (custom.customType === SKILL_PROMPT_MESSAGE_TYPE) {
		const component = new SkillMessageComponent(message as CustomMessage<SkillPromptDetails>);
		component.setExpanded(host.toolOutputExpanded);
		return [component];
	}
	if (message.role === "custom" && isIrcCustomType(message.customType)) {
		const parsed = parseIrcMessage(message);
		if (!parsed) return [];
		if (host.renderIrcMessage) {
			const rendered = host.renderIrcMessage(message, parsed, { history, entryId });
			if (rendered === "skip" || rendered === undefined) return [];
			return rendered;
		}
		const components = buildIrcObservationComponents(parsed);
		host.ircObservationPresence?.markPresent(parsed.observationId, parsed.toolCallId);
		return components;
	}
	if (custom.customType === "subagent:steer" || custom.customType === "subagent:steer:relay") {
		const details = (
			custom as CustomMessage<{
				from?: string;
				to?: string;
				body?: string;
				state?: string;
			}>
		).details;
		const components: Component[] = [];
		const header = `${theme.fg("accent", `[Steer ${details?.state ?? "queued"}] ${details?.from ?? "?"} ⇨ ${details?.to ?? "?"}`)}`;
		components.push(new Text(header, 1, 0));
		if (details?.body) {
			for (const line of details.body.split("\n")) {
				components.push(new Text(theme.fg("muted", `  ${line}`), 0, 0));
			}
		}
		return components;
	}
	const renderer = host.getMessageRenderer?.(custom.customType);
	const component = new CustomMessageComponent(custom, renderer);
	component.setExpanded(host.toolOutputExpanded);
	return [component];
}

function createMessageComponents(
	message: AgentMessage,
	host: TranscriptRenderHost,
	options: TranscriptBuildOptions,
	entryId?: string,
): Component[] {
	switch (message.role) {
		case "bashExecution": {
			const component = new BashExecutionComponent(message.command, host.ui, message.excludeFromContext);
			if (message.output) component.appendOutput(message.output);
			component.setComplete(message.exitCode, message.cancelled, {
				signal: message.signal,
				truncation: message.meta?.truncation,
			});
			return [component];
		}
		case "pythonExecution": {
			const component = new EvalExecutionComponent(message.code, host.ui, message.excludeFromContext);
			if (message.output) component.appendOutput(message.output);
			component.setComplete(message.exitCode, message.cancelled, { truncation: message.meta?.truncation });
			return [component];
		}
		case "hookMessage":
		case "custom":
			return createCustomComponents(
				message as Extract<AgentMessage, { role: "custom" | "hookMessage" }>,
				host,
				options.history === true,
				entryId,
			);
		case "compactionSummary": {
			const component = new CompactionSummaryMessageComponent(message);
			component.setExpanded(host.toolOutputExpanded);
			return [new Spacer(1), component];
		}
		case "branchSummary": {
			const component = new BranchSummaryMessageComponent(message);
			component.setExpanded(host.toolOutputExpanded);
			return [new Spacer(1), component];
		}
		case "fileMention": {
			const components: Component[] = [];
			for (const file of message.files) {
				const isAudio = file.audio !== undefined || audioMimeType(file.path) !== undefined;
				let suffix: string;
				if (file.skippedReason === "tooLarge") {
					const size = typeof file.byteSize === "number" ? formatBytes(file.byteSize) : "unknown size";
					suffix = `(skipped: ${size})`;
				} else if (isAudio) {
					const details = file.audio ? audioAttachmentMetadataParts(file.audio, true) : [];
					suffix = details.length > 0 ? `(${details.join(", ")})` : "(audio)";
				} else {
					suffix = file.image
						? "(image)"
						: file.lineCount === undefined
							? "(unknown lines)"
							: `(${file.lineCount} lines)`;
				}
				const displayPath = isAudio ? sanitizeAudioFileLabel(file.path) : sanitizeFileMentionPath(file.path);
				const text = `${theme.fg("dim", `${theme.tree.last} `)}${theme.fg("muted", "Read")} ${theme.fg(
					"accent",
					displayPath,
				)} ${theme.fg("dim", suffix)}`;
				components.push(new Text(text, 0, 0));
			}
			return components;
		}
		case "user":
		case "developer": {
			const isSynthetic = message.role === "developer" ? true : (message.synthetic ?? false);
			const content = message.content;
			const rawText =
				typeof content === "string"
					? content
					: content
							.filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
							.map(part => part.text)
							.join("");
			const displayText = message.role === "user" ? userMessageDisplayText(message) : rawText;
			if (!displayText) return [];
			if (options.populateHistory && message.role === "user" && !isSynthetic && rawText) {
				host.populateHistory?.(rawText);
			}
			const anchorId = message.role === "user" && !isSynthetic ? host.userAnchorId?.(message) : undefined;
			const images =
				message.role === "user" && !isSynthetic && typeof content !== "string"
					? content.filter((part): part is ImageContent => part.type === "image")
					: [];
			const imageOptions =
				images.length > 0
					? {
							images,
							showImages: host.showImages,
							requestRepaint: () => {
								if (host.requestEntryRender) host.requestEntryRender(entryId);
								else host.ui.requestRender();
							},
						}
					: undefined;
			return [new UserMessageComponent(displayText, isSynthetic, anchorId, imageOptions)];
		}
		case "assistant": {
			return [
				new AssistantMessageComponent(
					message,
					host.hideThinkingBlock,
					() => {
						if (host.requestEntryRender) host.requestEntryRender(entryId);
						else host.ui.requestRender();
					},
					host.assistantAnchorId?.(message),
					undefined,
					host.hintSession,
				),
			];
		}
		case "toolResult":
			return [];
		default: {
			message satisfies never;
			return [];
		}
	}
}

function primaryEntryIdForAssistant(message: AssistantMessage, entryId: string): string {
	if (message.errorMessage && !isSilentAbort(message.errorMessage)) return `${entryId}:error`;
	for (let index = 0; index < message.content.length; index++) {
		const content = message.content[index]!;
		if (content.type === "thinking" && content.thinking.trim()) return `${entryId}:thinking:${index}`;
		if (content.type === "text" && content.text.trim()) return `${entryId}:text:${index}`;
	}
	return entryId;
}

function rawTextForMessage(message: AgentMessage): string {
	switch (message.role) {
		case "assistant":
			return message.content
				.map(block => {
					if (block.type === "text") return block.text;
					if (block.type === "thinking") return block.thinking;
					if (block.type === "toolCall") return `${block.name}(${JSON.stringify(block.arguments)})`;
					return "";
				})
				.filter(Boolean)
				.join("\n");
		case "user":
		case "developer":
			return typeof message.content === "string"
				? message.content
				: message.content
						.filter(block => block.type === "text")
						.map(block => block.text)
						.join("");
		case "toolResult":
			return message.content
				.filter(block => block.type === "text")
				.map(block => block.text)
				.join("\n");
		case "custom":
		case "hookMessage":
			return typeof message.content === "string"
				? message.content
				: message.content
						.filter(block => block.type === "text")
						.map(block => block.text)
						.join("");
		case "bashExecution":
			return `${message.command}\n${message.output ?? ""}`;
		case "pythonExecution":
			return `${message.code}\n${message.output ?? ""}`;
		case "compactionSummary":
		case "branchSummary":
			return message.summary ?? "";
		case "fileMention":
			return message.files.map(file => file.path).join("\n");
	}
}

/**
 * Build the transcript component tree for a sequence of messages using the
 * same component classes and tool-call/tool-result pairing rules as the main
 * conversation history. Returning structured blocks lets Agent Hub reuse the
 * exact rendered output while preserving its viewport navigation.
 */
export function buildTranscriptComponents(
	messages: readonly AgentMessage[],
	inputHost: TranscriptRenderHost,
	options: TranscriptBuildOptions = {},
): TranscriptBuildResult {
	const host: TranscriptRenderHost = inputHost.ircObservationPresence
		? inputHost
		: { ...inputHost, ircObservationPresence: new IrcObservationPresence() };
	const result: TranscriptBuildResult = { blocks: [], components: [] };
	const entryRenderUi = (host: TranscriptRenderHost, entryId: string | undefined): TranscriptRenderUi => {
		const getBudget = host.ui.getLiveTranscriptRowBudget;
		return {
			requestRender: () => host.requestEntryRender?.(entryId),
			requestLayoutRender: () => host.requestEntryRender?.(entryId),
			getLiveTranscriptRowBudget: getBudget ? () => getBudget.call(host.ui) : undefined,
		};
	};
	const pendingTools = new Map<string, PendingTool>();
	const readToolCallArgs = new Map<string, Record<string, unknown>>();
	const readToolCallAssistantComponents = new Map<string, AssistantMessageComponent>();
	let readGroup: ReadToolGroupComponent | null = null;
	let readGroupBlock: TranscriptBuildBlock | undefined;
	const deferred: { message: AgentMessage; index: number }[] = [];

	const push = (
		components: Component[],
		meta: Omit<TranscriptBuildBlock, "components" | "copyText" | "rawText"> & {
			copyText?: string;
			rawText?: string;
		},
	): TranscriptBuildBlock | undefined => {
		if (components.length === 0) return undefined;
		pushBlock(result, { ...meta, components });
		return result.blocks.at(-1);
	};

	const processMessage = (message: AgentMessage, index: number, deferCompaction = true): void => {
		const entryId = options.entryIds?.[index];
		if (message.role === "compactionSummary" && deferCompaction) {
			deferred.push({ message, index });
			return;
		}
		if (message.role === "custom" && isIrcCustomType(message.customType)) {
			const components = createMessageComponents(message, host, options, entryId);
			push(components, {
				entryId,
				primaryEntryId: entryId,
				kind: "irc",
				copyText: rawTextForMessage(message),
				message,
			});
			return;
		}
		if (message.role === "assistant") {
			const assistantComponents = createMessageComponents(message, host, options, entryId);
			const assistantComponent = assistantComponents[0];
			if (assistantComponent instanceof AssistantMessageComponent && message.usage) {
				assistantComponent.setUsageInfo(message.usage);
			}
			const primary = entryId !== undefined ? primaryEntryIdForAssistant(message, entryId) : undefined;
			push(assistantComponents, {
				entryId,
				primaryEntryId: primary,
				kind: "assistant",
				copyText: rawTextForMessage(message),
				message,
			});
			readGroup = null;
			const isAbortedSilently = message.stopReason === "aborted" && isSilentAbort(message.errorMessage);
			const hasErrorStop =
				!isAbortedSilently && (message.stopReason === "aborted" || message.stopReason === "error");
			const errorMessage = hasErrorStop
				? message.stopReason === "aborted"
					? buildAbortDisplayMessage({
							errorMessage: message.errorMessage,
							retryAttempt: host.retryAttempt ?? 0,
						})
					: message.errorMessage || "Error"
				: null;

			for (const content of message.content) {
				if (content.type !== "toolCall") continue;
				const acp = content.arguments?._acp;
				const interrupted = message.stopReason === "aborted" || message.stopReason === "error";
				const providerSettled =
					isProviderResolvedToolCall(content) ||
					((message.api === "devin-acp" || message.api === "antigravity-acp") &&
						acp !== null &&
						typeof acp === "object" &&
						"toolCallId" in acp &&
						acp.toolCallId === content.id &&
						(interrupted || ("status" in acp && (acp.status === "completed" || acp.status === "failed"))));
				if (
					!providerSettled &&
					content.name === "read" &&
					readArgsHaveTarget(content.arguments) &&
					!readArgsTargetInternalUrl(content.arguments)
				) {
					if (hasErrorStop && errorMessage) {
						if (!readGroup) {
							readGroup = new ReadToolGroupComponent({ showContentPreview: host.readToolResultPreview });
							readGroup.setExpanded(host.toolOutputExpanded);
							readGroupBlock = push([readGroup], {
								entryId,
								primaryEntryId: entryId ? `${entryId}:read:${content.id}` : undefined,
								kind: "tool",
								copyText: errorMessage,
								message,
							});
						}
						readGroup.updateArgs(content.arguments, content.id);
						readGroup.updateResult(
							{ content: [{ type: "text", text: errorMessage }], isError: true },
							false,
							content.id,
						);
					} else {
						const normalizedArgs =
							content.arguments && typeof content.arguments === "object" && !Array.isArray(content.arguments)
								? (content.arguments as Record<string, unknown>)
								: {};
						readToolCallArgs.set(content.id, normalizedArgs);
						if (assistantComponent instanceof AssistantMessageComponent) {
							readToolCallAssistantComponents.set(content.id, assistantComponent);
						}
						if (!readGroup) {
							readGroup = new ReadToolGroupComponent({ showContentPreview: host.readToolResultPreview });
							readGroup.setExpanded(host.toolOutputExpanded);
							readGroupBlock = push([readGroup], {
								entryId,
								primaryEntryId: entryId ? `${entryId}:read:${content.id}` : `tool:${content.id}`,
								kind: "tool",
								message,
							});
						}
						readGroup.updateArgs(normalizedArgs, content.id);
						pendingTools.set(content.id, { component: readGroup, block: readGroupBlock });
					}
					continue;
				}

				readGroup = null;
				const tool = transcriptTool(host, content.name);
				const renderArgs = argsWithPartialJson(
					content.arguments,
					"partialJson" in content ? content.partialJson : undefined,
				);
				const component = new ToolExecutionComponent(
					content.name,
					renderArgs,
					{
						showImages: host.showImages,
						observerShortcut: host.observerShortcut,
						parentAgentId: host.parentAgentId,
						editFuzzyThreshold: host.editFuzzyThreshold,
						editAllowFuzzy: host.editAllowFuzzy,
						ircObservationPresence: host.ircObservationPresence,
					},
					tool,
					host.requestEntryRender ? entryRenderUi(host, `tool:${content.id}`) : host.ui,
					host.cwd,
					content.id,
				);
				component.setExpanded(host.toolOutputExpanded);
				const toolBlock = push([component], {
					entryId,
					primaryEntryId: `tool:${content.id}`,
					kind: "tool",
					copyText: `${content.name} ${JSON.stringify(content.arguments)}`,
					message,
				});
				if (providerSettled) {
					component.updateResult(providerToolDisplayResult(acp, interrupted), false, content.id);
				} else if (hasErrorStop && errorMessage) {
					component.updateResult(
						{ content: [{ type: "text", text: errorMessage }], isError: true },
						false,
						content.id,
					);
				} else {
					pendingTools.set(content.id, {
						component,
						block: toolBlock,
						call: content,
						assistant: message,
					});
					host.onPendingTool?.(content.id, component);
				}
			}
			return;
		}
		if (message.role === "toolResult") {
			const partialResult = options.partialToolResultIds?.has(message.toolCallId) === true;
			const pendingReadComponent = pendingTools.get(message.toolCallId)?.component;
			const isReadGroupResult =
				message.toolName === "read" &&
				(!pendingReadComponent || pendingReadComponent instanceof ReadToolGroupComponent);
			if (isReadGroupResult) {
				const assistantComponent = readToolCallAssistantComponents.get(message.toolCallId);
				const images: ImageContent[] = message.content.filter(
					(content): content is ImageContent => content.type === "image",
				);
				if (images.length > 0 && assistantComponent && host.showImages) {
					assistantComponent.setToolResultImages(message.toolCallId, images);
					const hasText = message.content.some(content => content.type === "text");
					if (!hasText) {
						const pending = pendingTools.get(message.toolCallId);
						pending?.component.updateResult(message, partialResult, message.toolCallId);
						if (pending?.block) {
							const copy = rawTextForMessage(message);
							pending.block.copyText = pending.block.copyText ? `${pending.block.copyText}\n${copy}` : copy;
							pending.block.rawText = pending.block.copyText;
						}
						pendingTools.delete(message.toolCallId);
						readToolCallArgs.delete(message.toolCallId);
						readToolCallAssistantComponents.delete(message.toolCallId);
						return;
					}
				}
				let pending = pendingTools.get(message.toolCallId);
				let component = pending?.component;
				let pendingBlock = pending?.block;
				if (!component) {
					if (!readGroup) {
						readGroup = new ReadToolGroupComponent({ showContentPreview: host.readToolResultPreview });
						readGroup.setExpanded(host.toolOutputExpanded);
						const group = readGroup;
						readGroupBlock = push([group], {
							entryId,
							primaryEntryId: entryId ? `${entryId}:read:${message.toolCallId}` : `tool:${message.toolCallId}`,
							kind: "tool",
							message,
						});
					}
					const args = readToolCallArgs.get(message.toolCallId);
					if (args) readGroup.updateArgs(args, message.toolCallId);
					component = readGroup;
					pendingBlock = readGroupBlock;
					pending = { component: readGroup, block: pendingBlock };
					pendingTools.set(message.toolCallId, pending);
				}
				component.updateResult(message, partialResult, message.toolCallId);
				if (pendingBlock) {
					const copy = rawTextForMessage(message);
					pendingBlock.copyText = pendingBlock.copyText ? `${pendingBlock.copyText}\n${copy}` : copy;
					pendingBlock.rawText = pendingBlock.copyText;
				}
				pendingTools.delete(message.toolCallId);
				readToolCallArgs.delete(message.toolCallId);
				readToolCallAssistantComponents.delete(message.toolCallId);
				return;
			}

			const pending = pendingTools.get(message.toolCallId);
			if (pending) {
				if (host.applyPendingToolResult) {
					host.applyPendingToolResult(message, pending.component, { partial: partialResult });
				} else {
					pending.component.updateResult(message, partialResult, message.toolCallId);
				}
				if (pending.block) pending.block.copyText = rawTextForMessage(message);
				pendingTools.delete(message.toolCallId);
			}
			return;
		}
		const components = createMessageComponents(message, host, options, entryId);
		const kind =
			message.role === "user" || message.role === "developer"
				? "user"
				: message.role === "branchSummary"
					? "summary"
					: "notice";
		const primaryEntryId = entryId;
		push(components, {
			entryId,
			primaryEntryId,
			kind,
			copyText: rawTextForMessage(message),
			message,
		});
	};

	for (let index = 0; index < messages.length; index++) {
		processMessage(messages[index]!, index);
	}
	for (const deferredMessage of deferred) {
		processMessage(deferredMessage.message, deferredMessage.index, false);
	}
	for (const pending of pendingTools.values()) {
		if (!pending.call || !pending.assistant) continue;
		const settled = host.settleToolCall?.(pending.call, {
			assistant: pending.assistant,
			terminal: host.terminal === true,
		});
		if (settled) pending.component.updateResult(settled, false, pending.call.id);
	}
	return result;
}

export function createTranscriptMessageComponents(
	message: AgentMessage,
	host: TranscriptRenderHost,
	options: TranscriptBuildOptions = {},
): Component[] {
	return createMessageComponents(message, host, options);
}
