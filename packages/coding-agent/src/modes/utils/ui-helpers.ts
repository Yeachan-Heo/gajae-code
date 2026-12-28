import type { AgentMessage } from "@gajae-code/agent-core";
import type { AssistantMessage, AudioAttachment, ImageContent, Message } from "@gajae-code/ai/core";
import { isProviderResolvedToolCall } from "@gajae-code/ai/utils/block-symbols";
import { type Component, Loader, Spacer, Text, TruncatedText, type TUI } from "@gajae-code/tui";
import { sanitizeDisplayLine } from "@gajae-code/utils";
import { settings } from "../../config/settings";
import { resolveSubskillActivationForSkillInvocation } from "../../extensibility/gjc-plugins";
import { buildSkillPromptMessage, parseSkillInvocations } from "../../extensibility/skills";
import { AssistantMessageComponent } from "../../modes/components/assistant-message";
import { BashExecutionComponent } from "../../modes/components/bash-execution";
import { BranchSummaryMessageComponent } from "../../modes/components/branch-summary-message";
import { CompactionSummaryMessageComponent } from "../../modes/components/compaction-summary-message";
import { CustomMessageComponent } from "../../modes/components/custom-message";
import { DynamicBorder } from "../../modes/components/dynamic-border";
import { EvalExecutionComponent } from "../../modes/components/eval-execution";
import {
	ReadToolGroupComponent,
	readArgsHaveTarget,
	readArgsTargetInternalUrl,
} from "../../modes/components/read-tool-group";
import { SkillMessageComponent } from "../../modes/components/skill-message";
import {
	hubReceiptOptions,
	providerToolDisplayResult,
	ToolExecutionComponent,
} from "../../modes/components/tool-execution";
import { UserMessageComponent } from "../../modes/components/user-message";
import { restorePreflightDraft } from "../../modes/controllers/input-controller";
import { theme } from "../../modes/theme/theme";
import {
	type CompactionQueuedMessage,
	type CompactionQueueOptions,
	canApplyComposerSubmission,
	type InteractiveModeContext,
	type IrcArrivalSnapshot,
	type TranscriptRebuildPolicy,
} from "../../modes/types";
import { BTW_HANDOFF_MESSAGE_TYPE, type BtwHandoffDetails } from "../../session/btw-contract";
import {
	type CustomMessage,
	createSkillPromptEnvelope,
	isSilentAbort,
	isTranscriptOnlyIrcMessage,
	SKILL_PROMPT_MESSAGE_TYPE,
	type SkillPromptDetails,
} from "../../session/messages";
import { operatorErrorMessage } from "../../session/operator-error-message";
import {
	associateSessionMessageViewportAnchorId,
	getSessionMessageEntryId,
	getSessionMessageViewportAnchorId,
	type SessionContext,
} from "../../session/session-manager";
import { formatBytes, formatDuration } from "../../tools/render-utils";
import { audioMimeType } from "../../utils/audio";
import { imageReferenceNumbers } from "../../utils/pasted-image-path";
import { buildAbortDisplayMessage } from "./abort-message";
import {
	formatIrcMessageBlock,
	isIrcCustomType,
	type ParsedIrcMessage,
	parseIrcMessage,
	projectIrcText,
} from "./irc-message";

export type { TranscriptRebuildPolicy } from "../../modes/types";

export function prepareTranscriptRebuild(ui: TUI, policy: TranscriptRebuildPolicy): void {
	if (policy === "replace-identity") {
		settledTasks.delete(ui);
		ui.resetViewportAnchorIntent();
	} else ui.prepareViewportAnchorForTranscriptRebuild();
}

export const RESUME_PROGRESS_COMMIT_TIMEOUT_MS = 250;

const IRC_INLINE_BODY_MAX_RENDER_ROWS = 2_048;
const IRC_INLINE_BODY_MAX_RENDER_SOURCE_UTF8_BYTES = 64 * 1_024;
const IRC_INLINE_BODY_ELISION = "  … message elided …";

export interface ResumeProgressLease {
	readonly committed: Promise<boolean>;
	clear(): void;
}

/**
 * Mount a resume loader on the live status rail and wait for its render generation
 * to commit before session I/O begins. The commit is advisory: a stopped or
 * unavailable terminal resolves false and callers continue without blocking.
 *
 * Fail open (no-op lease, committed=false) when the status rail or UI lacks the
 * child-mutation/render-commit surface required to mount progress. Headless and
 * minimal controller contexts keep resume/migration semantics; full interactive
 * TUI containers retain progress-before-switch.
 */
export function acquireResumeProgressLease(
	ctx: Pick<InteractiveModeContext, "ui" | "statusContainer">,
): ResumeProgressLease {
	if (!canMountResumeProgressLease(ctx)) {
		return {
			committed: Promise.resolve(false),
			clear(): void {},
		};
	}

	const statusContainer = ctx.statusContainer as ResumeProgressStatusSurface;
	const ui = ctx.ui as ResumeProgressUiSurface;
	const loader = new Loader(
		ui,
		spinner => theme?.fg?.("accent", spinner) ?? spinner,
		message => theme?.fg?.("muted", message) ?? message,
		"Resuming session…",
	);
	statusContainer.addChild(loader);
	const generation = ui.requestRenderWithGeneration(false, "resume-progress");
	let active = true;
	const committed = ui.waitForRenderCommit(generation, RESUME_PROGRESS_COMMIT_TIMEOUT_MS).catch(() => false);
	return {
		committed,
		clear(): void {
			if (!active) return;
			active = false;
			if (statusContainer.children.includes(loader)) statusContainer.removeChild(loader);
			else loader.stop();
			ui.requestRender(false, "resume-progress-clear");
		},
	};
}

type ResumeProgressStatusSurface = {
	addChild: (child: Component) => void;
	removeChild: (child: Component) => void;
	children: Component[];
};

type ResumeProgressUiSurface = InteractiveModeContext["ui"] & {
	requestRenderWithGeneration: (force?: boolean, source?: string) => number;
	waitForRenderCommit: (generation: number, timeoutMs?: number) => Promise<boolean>;
	requestRender: (force?: boolean, source?: string) => void;
};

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

/**
 * The transcript text of a user message: its text, plus a marker for each attached image the text does not
 * reference and each attached audio clip. Prompts written in this TUI name their images (`[image 1]`); prompts
 * from another client (ACP, SDK, a phone) carry media blocks only, which otherwise left no trace, and a media-only
 * prompt left no message at all. Audio markers show only sanitized format/duration/bounded waveform, never raw
 * paths or encoded bytes.
 */
function withUnreferencedImageMarkers(message: Message, text: string): string {
	const markers: string[] = [];
	if (message.role === "user") {
		if (typeof message.content !== "string") {
			const images = message.content.filter(block => block.type === "image");
			const references = [...new Set(imageReferenceNumbers(text))];
			// Numbers within the attached images name them (`[image 2]` is the second image). A number past them is taken
			// to come from the editor, which sends the images of the placeholders left in the text, in text order, without
			// renumbering: there the k-th distinct reference is the k-th image.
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
	}
	if (markers.length === 0) return text;
	return text ? `${text}\n\n${markers.join(" ")}` : markers.join(" ");
}

function canMountResumeProgressLease(ctx: Pick<InteractiveModeContext, "ui" | "statusContainer">): boolean {
	const status = ctx.statusContainer as
		| Partial<{
				addChild: unknown;
				removeChild: unknown;
				children: unknown;
		  }>
		| null
		| undefined;
	const ui = ctx.ui as
		| Partial<{
				requestRenderWithGeneration: unknown;
				waitForRenderCommit: unknown;
				requestRender: unknown;
		  }>
		| null
		| undefined;

	return (
		!!status &&
		typeof status.addChild === "function" &&
		typeof status.removeChild === "function" &&
		Array.isArray(status.children) &&
		!!ui &&
		typeof ui.requestRenderWithGeneration === "function" &&
		typeof ui.waitForRenderCommit === "function" &&
		typeof ui.requestRender === "function"
	);
}
type TextBlock = { type: "text"; text: string };
interface RenderInitialMessagesOptions {
	preserveBackgroundTools?: boolean;
	preserveExistingChat?: boolean;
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
	// Keep the transient streaming buffer on a renderer-only snapshot. The live
	// assistant message args are later validated/executed, so UI-only metadata or
	// renderer mutations must never share that object reference.
	const renderArgs = cloneRenderArgs(args as Record<string, unknown>);
	Object.defineProperty(renderArgs, "__partialJson", {
		value: partialJson,
		enumerable: false,
		configurable: true,
		writable: true,
	});
	return renderArgs;
}

const CHAT_CHILD_CAP = 400;
const CHAT_COLLAPSE_BATCH_SIZE = 300;

const chatChildAddedAt = new WeakMap<Component, number>();

// A redraw can bring back cards that live rendering collapsed. Retain results,
// not disposed renderers, within the same transcript and display budget.
interface SettledTask {
	jobId: string;
	result: Parameters<ToolExecutionComponent["updateResult"]>[0];
}
const settledTasks = new WeakMap<TUI, Map<string, SettledTask>>();

export function rememberSettledTask(ui: TUI, callId: string, result: SettledTask["result"]): void {
	const jobId = result.details?.async?.jobId;
	if (typeof jobId !== "string" || !jobId) return;
	let cards = settledTasks.get(ui);
	if (!cards) {
		cards = new Map();
		settledTasks.set(ui, cards);
	}
	cards.delete(callId);
	cards.set(callId, { jobId, result });
	if (cards.size > CHAT_CHILD_CAP) {
		const oldest = cards.keys().next();
		if (!oldest.done) cards.delete(oldest.value);
	}
}

export class CollapsedChatHistoryComponent implements Component {
	readonly isCollapsedChatHistory = true;
	count: number;
	startTime: number;
	endTime: number;

	constructor(count: number, startTime: number, endTime: number) {
		this.count = count;
		this.startTime = startTime;
		this.endTime = endTime;
	}

	merge(count: number, startTime: number, endTime: number): void {
		this.count += count;
		this.startTime = Math.min(this.startTime, startTime);
		this.endTime = Math.max(this.endTime, endTime);
	}

	render(_width: number): string[] {
		const label = `[${this.count} earlier messages collapsed — ${formatChatCollapseTime(this.startTime)} to ${formatChatCollapseTime(this.endTime)}]`;
		return [theme.fg("dim", label)];
	}

	invalidate(): void {}
}

function formatChatCollapseTime(timestamp: number): string {
	return new Date(timestamp).toLocaleTimeString(undefined, {
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
	});
}

function isCollapsedChatHistory(component: Component): component is CollapsedChatHistoryComponent {
	return component instanceof CollapsedChatHistoryComponent;
}

function isActiveChatChild(ctx: InteractiveModeContext, component: Component): boolean {
	if ([...ctx.pendingTools.values()].includes(component as never)) return true;
	if (ctx.pendingBashComponents.includes(component as never)) return true;
	if (ctx.pendingPythonComponents.includes(component as never)) return true;
	return component === ctx.bashComponent || component === ctx.pythonComponent || component === ctx.streamingComponent;
}

function getChatChildTime(component: Component): number {
	return chatChildAddedAt.get(component) ?? Date.now();
}

function stableSemanticIdPart(value: string): string {
	let hash = 0xcbf29ce484222325n;
	for (const char of value) {
		hash ^= BigInt(char.codePointAt(0)!);
		hash = BigInt.asUintN(64, hash * 0x100000001b3n);
	}
	return hash.toString(36);
}

export function addChatChild(ctx: InteractiveModeContext, component: Component): void {
	ctx.chatContainer.addChild(component);

	chatChildAddedAt.set(component, Date.now());
	trimChatChildren(ctx);
}

/**
 * Parked `!`/`$` execution components are listed in `pendingBashComponents` /
 * `pendingPythonComponents`, but `pendingMessagesContainer` is the only
 * authority on parentage: `/clear`, `/context-clear`, extension redraws and the
 * selector all call `pendingMessagesContainer.clear()`, which disposes and
 * evicts parked components without touching those arrays. Drop every entry the
 * container no longer holds so nothing downstream can move a dead component.
 */
export function syncPendingExecutionComponents(ctx: InteractiveModeContext): void {
	const container = ctx.pendingMessagesContainer;
	ctx.pendingBashComponents = ctx.pendingBashComponents.filter(component => container.hasLiveChild(component));
	ctx.pendingPythonComponents = ctx.pendingPythonComponents.filter(component => container.hasLiveChild(component));
}

/**
 * Whether the session already owns this execution's message, i.e. the rebuilt
 * transcript renders the block from session state. Set by the controller when
 * `executeBash()` / `executePython()` reports the result as persisted.
 */
function hasPersistedExecutionResult(component: Component): boolean {
	if (component instanceof BashExecutionComponent) return component.hasPersistedResult();
	if (component instanceof EvalExecutionComponent) return component.hasPersistedResult();
	return false;
}

export function trimChatChildren(ctx: InteractiveModeContext): void {
	const children = ctx.chatContainer.children;

	// Collapse the oldest completed children into history placeholders until the cap is
	// satisfied or no further reduction is structurally possible. Active (pending/running)
	// children and existing placeholders are never collapsed, so a conversation whose
	// top-level children are dominated by active components may legitimately exceed the cap.
	let scanFrom = 0;
	while (children.length > CHAT_CHILD_CAP) {
		// Advance to the oldest collapsible completed child, skipping active children and
		// existing placeholders so the cap is enforced even when the oldest child is active.
		while (
			scanFrom < children.length &&
			(isActiveChatChild(ctx, children[scanFrom]) || isCollapsedChatHistory(children[scanFrom]))
		) {
			scanFrom++;
		}
		if (scanFrom >= children.length) return; // only active/placeholder children remain

		// Extend over the oldest contiguous run of completed children (up to the batch size).
		let collapseEndExclusive = scanFrom;
		const maxEnd = Math.min(children.length, scanFrom + CHAT_COLLAPSE_BATCH_SIZE);
		while (
			collapseEndExclusive < maxEnd &&
			!isActiveChatChild(ctx, children[collapseEndExclusive]) &&
			!isCollapsedChatHistory(children[collapseEndExclusive])
		) {
			collapseEndExclusive++;
		}
		const collapseCount = collapseEndExclusive - scanFrom;

		const prev = scanFrom > 0 ? children[scanFrom - 1] : undefined;
		const mergeTarget = prev && isCollapsedChatHistory(prev) ? prev : undefined;
		// A lone completed child with no adjacent placeholder to merge into cannot reduce
		// the child count (collapsing it yields a 1-count placeholder). Skip past it.
		if (!mergeTarget && collapseCount <= 1) {
			scanFrom += Math.max(collapseCount, 1);
			continue;
		}

		const collapsed = children.slice(scanFrom, collapseEndExclusive);
		const startTime = getChatChildTime(collapsed[0]);
		const endTime = getChatChildTime(collapsed[collapsed.length - 1]);
		for (const child of collapsed) {
			child.dispose?.();
		}

		if (mergeTarget) {
			mergeTarget.merge(collapseCount, startTime, endTime);
			children.splice(scanFrom, collapseCount);
			chatChildAddedAt.set(mergeTarget, mergeTarget.startTime);
			// scanFrom stays; whatever follows the merged run is next.
		} else {
			const placeholder = new CollapsedChatHistoryComponent(collapseCount, startTime, endTime);
			children.splice(scanFrom, collapseCount, placeholder);
			chatChildAddedAt.set(placeholder, startTime);
			scanFrom++; // step past the freshly created placeholder
		}
	}
}

export class UiHelpers {
	#liveCardsBeforeStatus = new WeakSet<Component>();
	#compactionFlushRetryBatch: CompactionQueuedMessage[] | undefined;
	#renderedIrcInlineComponents = new Map<string, readonly Component[]>();
	#viewportAnchorOccurrences = new WeakMap<object, { base: string; epoch: number; id: string }>();
	#nextViewportAnchorOccurrence = new Map<string, number>();
	#viewportAnchorOccurrenceEpoch = 0;
	#ircHintShown = false;

	constructor(private ctx: InteractiveModeContext) {}

	#resetViewportAnchorOccurrencePass(): void {
		this.#viewportAnchorOccurrenceEpoch += 1;
		this.#nextViewportAnchorOccurrence.clear();
	}

	#viewportAnchorOccurrenceId(message: object, base: string): string {
		const existing = this.#viewportAnchorOccurrences.get(message);
		if (existing?.base === base && existing.epoch === this.#viewportAnchorOccurrenceEpoch) return existing.id;
		const occurrence = this.#nextViewportAnchorOccurrence.get(base) ?? 0;
		this.#nextViewportAnchorOccurrence.set(base, occurrence + 1);
		const id = `${base}:occurrence:${occurrence}`;
		this.#viewportAnchorOccurrences.set(message, {
			base,
			epoch: this.#viewportAnchorOccurrenceEpoch,
			id,
		});
		return id;
	}

	assistantViewportAnchorId(message: AssistantMessage): string {
		const semanticId = getSessionMessageViewportAnchorId(message);
		if (semanticId) return semanticId;
		const entryId = getSessionMessageEntryId(message);
		if (entryId) return `assistant:entry:${entryId}`;
		const base = `assistant:${message.api}:${message.provider}:${message.model}:${message.timestamp}`;
		const id = this.#viewportAnchorOccurrenceId(message, base);
		associateSessionMessageViewportAnchorId(message, id);
		return id;
	}

	#userViewportAnchorId(message: Extract<Message, { role: "user" }>): string {
		const semanticId = getSessionMessageViewportAnchorId(message);
		if (semanticId) return semanticId;
		const entryId = getSessionMessageEntryId(message);
		if (entryId) {
			const id = `user:entry:${entryId}`;
			associateSessionMessageViewportAnchorId(message, id);
			return id;
		}
		const base = `user:local:${message.timestamp}:${stableSemanticIdPart(JSON.stringify(message.content))}`;
		const id = this.#viewportAnchorOccurrenceId(message, base);
		associateSessionMessageViewportAnchorId(message, id);
		return id;
	}

	getRenderedIrcInlineComponents(): Map<string, readonly Component[]> {
		return this.#renderedIrcInlineComponents;
	}

	removeRenderedIrcInlineComponents(observationId: string): readonly Component[] | undefined {
		const components = this.#renderedIrcInlineComponents.get(observationId);
		this.#renderedIrcInlineComponents.delete(observationId);
		return components;
	}

	resetRenderedIrcInlineComponents(): readonly (readonly Component[])[] {
		const components = [...this.#renderedIrcInlineComponents.values()];
		this.#renderedIrcInlineComponents.clear();
		return components;
	}

	#addIrcObservationToChat(message: ParsedIrcMessage, hint?: string, includeBody = false): Component[] {
		const projectedBody = includeBody
			? projectIrcText(message.text, IRC_INLINE_BODY_MAX_RENDER_SOURCE_UTF8_BYTES)
			: undefined;
		const block = formatIrcMessageBlock(projectedBody ? { ...message, text: projectedBody.text } : message);
		const header = `${theme.fg("accent", `[IRC] ${block.sender} → ${block.recipient} · ${block.time}`)}${hint ? theme.fg("dim", hint) : ""}`;
		const headerComponent = new Text(header, 1, 0);
		addChatChild(this.ctx, headerComponent);
		const components: Component[] = [headerComponent];
		if (projectedBody) {
			const visibleLines = block.bodyLines.slice(0, IRC_INLINE_BODY_MAX_RENDER_ROWS - 1);
			const elided = projectedBody.truncated || block.bodyLines.length > visibleLines.length;
			const lines = elided ? [...visibleLines, IRC_INLINE_BODY_ELISION] : visibleLines;
			for (const line of lines) {
				const bodyComponent = new Text(theme.fg("muted", `  ${line}`), 0, 0);
				addChatChild(this.ctx, bodyComponent);
				components.push(bodyComponent);
			}
		}
		return components;
	}

	addLiveIrcObservationToChat(message: ParsedIrcMessage, arrival: IrcArrivalSnapshot): Component[] {
		const showHint = Boolean(arrival.resolvedToggleKey) && !this.#ircHintShown;
		if (showHint) this.#ircHintShown = true;
		return this.#addIrcObservationToChat(
			message,
			showHint ? ` · ${arrival.resolvedToggleKey} opens Agent Hub: IRC` : undefined,
		);
	}

	addRebuiltIrcObservationToChat(message: ParsedIrcMessage, options?: { includeBody?: boolean }): Component[] {
		return this.#addIrcObservationToChat(message, undefined, options?.includeBody === true);
	}

	resetIrcHint(): void {
		this.#ircHintShown = false;
	}

	/** Extract text content from a user message */
	getUserMessageText(message: Message): string {
		if (message.role !== "user") return "";
		const textBlocks =
			typeof message.content === "string"
				? [{ type: "text", text: message.content }]
				: message.content.filter((content): content is TextBlock => content.type === "text");
		return textBlocks.map(block => block.text).join("");
	}

	#isLiveTailCard(child: Component): boolean {
		try {
			return !!child.moveToTranscriptTail && child.isTranscriptSettled?.() === false;
		} catch {
			// An unknown settlement state must not hide intervening output.
			return false;
		}
	}

	/**
	 * Show a status message in the chat.
	 *
	 * If multiple status messages are emitted back-to-back (without anything else being added to the chat),
	 * we update the previous status line instead of appending new ones to avoid log spam.
	 */
	showStatus(message: string, options?: { dim?: boolean }): void {
		if (this.ctx.isBackgrounded) {
			return;
		}
		const children = this.ctx.chatContainer.children;
		// prepareTranscriptTail can move existing live cards past the pair, but a new card breaks the run.
		let end = children.length;
		while (end > 2) {
			const child = children[end - 1];
			if (!this.#liveCardsBeforeStatus.has(child) || !this.#isLiveTailCard(child)) break;
			end--;
		}
		const last = children[end - 1];
		const secondLast = children[end - 2];
		const useDim = options?.dim ?? true;
		const rendered = useDim ? theme.fg("dim", message) : message;

		if (last && secondLast && last === this.ctx.lastStatusText && secondLast === this.ctx.lastStatusSpacer) {
			this.ctx.lastStatusText.setText(rendered);
			this.ctx.ui.requestRender();
			return;
		}

		this.#liveCardsBeforeStatus = new WeakSet();
		for (const child of children) {
			if (this.#isLiveTailCard(child)) this.#liveCardsBeforeStatus.add(child);
		}
		const spacer = new Spacer(1);
		const text = new Text(rendered, 1, 0);
		addChatChild(this.ctx, spacer);
		addChatChild(this.ctx, text);
		this.ctx.lastStatusSpacer = spacer;
		this.ctx.lastStatusText = text;
		this.ctx.ui.requestRender();
	}

	addMessageToChat(message: AgentMessage, options?: { populateHistory?: boolean }): Component[] {
		switch (message.role) {
			case "bashExecution": {
				const component = new BashExecutionComponent(message.command, this.ctx.ui, message.excludeFromContext);
				if (message.output) {
					component.appendOutput(message.output);
				}
				component.setComplete(message.exitCode, message.cancelled, {
					signal: message.signal,
					truncation: message.meta?.truncation,
				});
				addChatChild(this.ctx, component);
				break;
			}
			case "pythonExecution": {
				const component = new EvalExecutionComponent(message.code, this.ctx.ui, message.excludeFromContext);
				if (message.output) {
					component.appendOutput(message.output);
				}
				component.setComplete(message.exitCode, message.cancelled, {
					truncation: message.meta?.truncation,
				});
				addChatChild(this.ctx, component);
				break;
			}
			case "hookMessage":
			case "custom": {
				if (message.display) {
					if (message.customType === "async-result") {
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
						for (const job of jobs) {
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
							addChatChild(this.ctx, new Text(line, 1, 0));
						}
						break;
					}
					if (message.customType === BTW_HANDOFF_MESSAGE_TYPE) {
						// The content is the model-facing nonce-framed handoff with the
						// verbatim exchanges; show a compact marker instead.
						const count = (message as CustomMessage<Partial<BtwHandoffDetails>>).details?.exchangeCount;
						const countLabel =
							typeof count === "number" ? ` (${count} ${count === 1 ? "exchange" : "exchanges"})` : "";
						addChatChild(this.ctx, new Spacer(1));
						addChatChild(
							this.ctx,
							new Text(`${theme.fg("accent", "Handed off /btw side chat")}${theme.fg("dim", countLabel)}`, 1, 0),
						);
						break;
					}
					if (message.customType === SKILL_PROMPT_MESSAGE_TYPE) {
						const component = new SkillMessageComponent(message as CustomMessage<SkillPromptDetails>);
						component.setExpanded(this.ctx.toolOutputExpanded);
						addChatChild(this.ctx, component);
						break;
					}
					if (message.role === "custom" && isIrcCustomType(message.customType)) {
						const parsed = parseIrcMessage(message);
						if (parsed)
							return this.addRebuiltIrcObservationToChat(parsed, {
								includeBody: !this.ctx.ircLedger.getRecord(parsed.observationId),
							});
					}
					if (message.customType === "subagent:steer" || message.customType === "subagent:steer:relay") {
						const details = (
							message as CustomMessage<{
								from?: string;
								to?: string;
								body?: string;
								state?: string;
							}>
						).details;
						const components: Component[] = [];
						const header = `${theme.fg("accent", `[Steer ${details?.state ?? "queued"}] ${details?.from ?? "?"} ⇨ ${details?.to ?? "?"}`)}`;
						const headerComponent = new Text(header, 1, 0);
						addChatChild(this.ctx, headerComponent);
						components.push(headerComponent);
						if (details?.body) {
							for (const line of details.body.split("\n")) {
								const lineComponent = new Text(theme.fg("muted", `  ${line}`), 0, 0);
								addChatChild(this.ctx, lineComponent);
								components.push(lineComponent);
							}
						}
						return components;
					}
					const renderer = this.ctx.session.extensionRunner?.getMessageRenderer(message.customType);
					// Both HookMessage and CustomMessage have the same structure, cast for compatibility
					const component = new CustomMessageComponent(message as CustomMessage<unknown>, renderer);
					component.setExpanded(this.ctx.toolOutputExpanded);
					addChatChild(this.ctx, component);
				}
				break;
			}
			case "compactionSummary": {
				addChatChild(this.ctx, new Spacer(1));
				const component = new CompactionSummaryMessageComponent(message);
				component.setExpanded(this.ctx.toolOutputExpanded);
				addChatChild(this.ctx, component);
				break;
			}
			case "branchSummary": {
				addChatChild(this.ctx, new Spacer(1));
				const component = new BranchSummaryMessageComponent(message);
				component.setExpanded(this.ctx.toolOutputExpanded);
				addChatChild(this.ctx, component);
				break;
			}
			case "fileMention": {
				// Render compact file mention display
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
					const displayPath = isAudio ? sanitizeAudioFileLabel(file.path) : file.path;
					const text = `${theme.fg("dim", `${theme.tree.last} `)}${theme.fg("muted", "Read")} ${theme.fg(
						"accent",
						displayPath,
					)} ${theme.fg("dim", suffix)}`;
					addChatChild(this.ctx, new Text(text, 0, 0));
				}
				break;
			}
			case "user":
			case "developer": {
				const textContent = this.ctx.getUserMessageText(message);
				const displayText = withUnreferencedImageMarkers(message, textContent);
				if (displayText) {
					const isSynthetic = message.role === "developer" ? true : (message.synthetic ?? false);
					const userComponent = new UserMessageComponent(
						displayText,
						isSynthetic,
						message.role === "user" && !isSynthetic ? this.#userViewportAnchorId(message) : undefined,
					);
					addChatChild(this.ctx, userComponent);
					if (options?.populateHistory && message.role === "user" && !isSynthetic && textContent) {
						this.ctx.editor.addToHistory(textContent);
					}
				}
				break;
			}
			case "assistant": {
				const assistantComponent = new AssistantMessageComponent(
					message,
					this.ctx.hideThinkingBlock,
					() => this.ctx.ui.requestRender(),
					this.assistantViewportAnchorId(message),
					undefined,
					this.ctx.session,
				);
				addChatChild(this.ctx, assistantComponent);
				break;
			}
			case "toolResult": {
				// Tool results are rendered inline with tool calls, handled separately
				break;
			}
			default: {
				message satisfies never;
			}
		}
		return [];
	}

	/**
	 * Render session context to chat. Used for initial load and rebuild after compaction.
	 * @param sessionContext Session context to render
	 * @param options.updateFooter Update footer state
	 * @param options.populateHistory Add user messages to editor history
	 */
	renderSessionContext(
		sessionContext: SessionContext,
		options: { updateFooter?: boolean; populateHistory?: boolean; preserveBackgroundTools?: boolean } = {},
	): void {
		if (!options.preserveBackgroundTools) settledTasks.delete(this.ctx.ui);
		const previous = options.preserveBackgroundTools ? new Map(this.ctx.pendingTools) : undefined;
		const restored = new Set<string>();
		// Preserved: message_start handler owns this lifecycle (see #783)
		this.ctx.pendingTools.clear();

		if (options.updateFooter) {
			this.ctx.statusLine.invalidate();
			this.ctx.updateEditorBorderColor();
		}

		let readGroup: ReadToolGroupComponent | null = null;
		const readToolCallArgs = new Map<string, Record<string, unknown>>();
		const readToolCallAssistantComponents = new Map<string, AssistantMessageComponent>();
		const deferredMessages: AgentMessage[] = [];
		const persistedIrcObservationIds = new Set<string>();
		this.#resetViewportAnchorOccurrencePass();
		this.#renderedIrcInlineComponents.clear();
		for (const message of sessionContext.messages) {
			// Defer compaction summaries so they render at the bottom (visible after scroll)
			if (message.role === "compactionSummary") {
				deferredMessages.push(message);
				continue;
			}
			if (message.role === "custom" && isIrcCustomType(message.customType)) {
				const parsed = parseIrcMessage(message);
				if (parsed && !persistedIrcObservationIds.has(parsed.observationId)) {
					persistedIrcObservationIds.add(parsed.observationId);
					if (message.display && isTranscriptOnlyIrcMessage(message)) {
						this.addRebuiltIrcObservationToChat(parsed, {
							includeBody: !this.ctx.ircLedger.getRecord(parsed.observationId),
						});
						continue;
					}
					const record = this.ctx.ircLedger.getRecord(parsed.observationId);
					if (record && !this.#renderedIrcInlineComponents.has(record.observationId)) {
						this.#renderedIrcInlineComponents.set(
							record.observationId,
							this.addRebuiltIrcObservationToChat(record),
						);
					}
				}
				continue;
			}

			// Assistant messages need special handling for tool calls
			if (message.role === "assistant") {
				this.ctx.addMessageToChat(message);
				const lastChild = this.ctx.chatContainer.children[this.ctx.chatContainer.children.length - 1];
				const assistantComponent = lastChild instanceof AssistantMessageComponent ? lastChild : undefined;
				if (assistantComponent) {
					assistantComponent.setUsageInfo(message.usage);
				}
				readGroup = null;
				const isAbortedSilently = message.stopReason === "aborted" && isSilentAbort(message.errorMessage);
				const hasErrorStop =
					!isAbortedSilently && (message.stopReason === "aborted" || message.stopReason === "error");
				const errorMessage = hasErrorStop
					? message.stopReason === "aborted"
						? buildAbortDisplayMessage({
								errorMessage: message.errorMessage,
								retryAttempt: this.ctx.session.retryAttempt,
							})
						: message.errorMessage || "Error"
					: null;

				// Render tool call components
				for (const content of message.content) {
					if (content.type !== "toolCall") {
						continue;
					}

					// Symbols are not persisted. Only recognize a recorded ACP annotation
					// on its originating API and matching call, never on a local tool.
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
								readGroup = new ReadToolGroupComponent({
									showContentPreview: this.ctx.settings.get("read.toolResultPreview"),
								});
								readGroup.setExpanded(this.ctx.toolOutputExpanded);
								addChatChild(this.ctx, readGroup);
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
							if (assistantComponent) {
								readToolCallAssistantComponents.set(content.id, assistantComponent);
							}
						}
						continue;
					}

					readGroup = null;
					const tool = this.ctx.session.getToolByName(content.name);
					const renderArgs = argsWithPartialJson(
						content.arguments,
						"partialJson" in content ? content.partialJson : undefined,
					);
					const component = new ToolExecutionComponent(
						content.name,
						renderArgs,
						{
							showImages: settings.get("terminal.showImages"),
							...hubReceiptOptions(content.name, this.ctx),
							editFuzzyThreshold: settings.get("edit.fuzzyThreshold"),
							editAllowFuzzy: settings.get("edit.fuzzyMatch"),
						},
						tool,
						this.ctx.ui,
						this.ctx.sessionManager.getCwd(),
						content.id,
					);
					component.setExpanded(this.ctx.toolOutputExpanded);
					addChatChild(this.ctx, component);

					if (providerSettled) {
						component.updateResult(providerToolDisplayResult(acp, interrupted), false, content.id);
					} else if (hasErrorStop && errorMessage) {
						component.updateResult(
							{ content: [{ type: "text", text: errorMessage }], isError: true },
							false,
							content.id,
						);
					} else {
						this.ctx.pendingTools.set(content.id, component);
					}
				}
			} else if (message.role === "toolResult") {
				const pendingReadComponent = this.ctx.pendingTools.get(message.toolCallId);
				const isReadGroupResult =
					message.toolName === "read" &&
					(!pendingReadComponent || pendingReadComponent instanceof ReadToolGroupComponent);
				if (isReadGroupResult) {
					const assistantComponent = readToolCallAssistantComponents.get(message.toolCallId);
					const images: ImageContent[] = message.content.filter(
						(content): content is ImageContent => content.type === "image",
					);
					if (images.length > 0 && assistantComponent && settings.get("terminal.showImages")) {
						assistantComponent.setToolResultImages(message.toolCallId, images);
						const hasText = message.content.some(c => c.type === "text");
						if (!hasText) {
							readToolCallArgs.delete(message.toolCallId);
							readToolCallAssistantComponents.delete(message.toolCallId);
							continue;
						}
					}
					let component = this.ctx.pendingTools.get(message.toolCallId);
					if (!component) {
						if (!readGroup) {
							readGroup = new ReadToolGroupComponent({
								showContentPreview: this.ctx.settings.get("read.toolResultPreview"),
							});
							readGroup.setExpanded(this.ctx.toolOutputExpanded);
							addChatChild(this.ctx, readGroup);
						}
						const args = readToolCallArgs.get(message.toolCallId);
						if (args) {
							readGroup.updateArgs(args, message.toolCallId);
						}
						component = readGroup;
						this.ctx.pendingTools.set(message.toolCallId, readGroup);
					}
					component.updateResult(message, false, message.toolCallId);
					this.ctx.pendingTools.delete(message.toolCallId);
					readToolCallArgs.delete(message.toolCallId);
					readToolCallAssistantComponents.delete(message.toolCallId);
					continue;
				}

				// A running receipt records launch, not completion. Only rebind an
				// existing subscription when rebuilding the same transcript.
				const component = this.ctx.pendingTools.get(message.toolCallId);
				if (component) {
					const prior = previous?.get(message.toolCallId);
					const job = (message.details as { async?: { state?: string; jobId?: string } } | undefined)?.async;
					if (
						component instanceof ToolExecutionComponent &&
						prior instanceof ToolExecutionComponent &&
						job?.state === "running" &&
						job.jobId &&
						component.restoreBackgroundProgress(prior, job.jobId)
					) {
						// Keep it in pendingTools so trimChatChildren cannot dispose it.
						restored.add(message.toolCallId);
					} else {
						const settled =
							message.toolName === "task" && job?.state === "running" && job.jobId
								? settledTasks.get(this.ctx.ui)?.get(message.toolCallId)
								: undefined;
						component.updateResult(
							settled && settled.jobId === job?.jobId ? settled.result : message,
							false,
							message.toolCallId,
						);
						this.ctx.pendingTools.delete(message.toolCallId);
					}
				}
			} else {
				// All other messages use standard rendering
				this.ctx.addMessageToChat(message, options);
			}
		}

		// Render deferred messages (compaction summaries) at the bottom so they're visible
		for (const message of deferredMessages) {
			this.ctx.addMessageToChat(message, options);
		}

		const currentBranchEntryIds = new Set<string>(this.ctx.sessionManager.getBranch().map(entry => entry.id));

		for (const record of this.ctx.ircLedger.getHistoryRecords()) {
			if (
				persistedIrcObservationIds.has(record.observationId) ||
				this.#renderedIrcInlineComponents.has(record.observationId)
			) {
				continue;
			}
			// The ledger spans the whole runtime; an observation made on another branch
			// stays in the IRC tab instead of flooding this branch's transcript.
			if (record.anchorEntryId !== undefined && !currentBranchEntryIds.has(record.anchorEntryId)) continue;

			this.#renderedIrcInlineComponents.set(record.observationId, this.addRebuiltIrcObservationToChat(record));
		}

		for (const id of this.ctx.pendingTools.keys()) {
			if (!restored.has(id)) this.ctx.pendingTools.delete(id);
		}
		this.ctx.ui.requestRender();
	}

	renderInitialMessages(prebuiltContext?: SessionContext, options: RenderInitialMessagesOptions = {}): void {
		// This path is used to rebuild the visible chat transcript (e.g. after custom/debug UI).
		// Clear existing rendered chat first to avoid duplicating the full session in the container.
		const preservedChatChildren = options.preserveExistingChat ? this.ctx.chatContainer.children : undefined;
		// A still-running deferred `!`/`$` block is the only rendering of output whose
		// message has not been published to the session yet, so the rebuild must keep it
		// parked instead of disposing it. Finished blocks are dropped here: the rebuilt
		// transcript renders them from the session. A block whose result was persisted
		// while its controller was still suspended is finished for this purpose — keeping
		// it would render the same execution twice.
		const runningExecutionComponents = this.#detachPendingMessages(
			component =>
				(component === this.ctx.bashComponent || component === this.ctx.pythonComponent) &&
				!hasPersistedExecutionResult(component),
		);
		this.ctx.pendingBashComponents = this.ctx.pendingBashComponents.filter(component =>
			runningExecutionComponents.includes(component),
		);
		this.ctx.pendingPythonComponents = this.ctx.pendingPythonComponents.filter(component =>
			runningExecutionComponents.includes(component),
		);
		this.ctx.resetAssistantTextPresentation();
		this.ctx.chatContainer.clear();

		// Reuse a pre-built context when available (e.g. from navigateTree) to avoid a second O(N) walk.
		const context = prebuiltContext ?? this.ctx.sessionManager.buildSessionContext();
		this.ctx.renderSessionContext(context, {
			...(options.preserveBackgroundTools && { preserveBackgroundTools: true }),
			updateFooter: true,
			populateHistory: true,
		});

		// Show compaction info if session was compacted
		const allEntries = this.ctx.sessionManager.getEntries();
		let compactionCount = 0;
		for (const entry of allEntries) {
			if (entry.type === "compaction") {
				compactionCount++;
			}
		}
		if (compactionCount > 0) {
			const times = compactionCount === 1 ? "1 time" : `${compactionCount} times`;
			this.ctx.showStatus(`Session compacted ${times}`);
		}
		for (const component of runningExecutionComponents) {
			this.ctx.pendingMessagesContainer.addChild(component);
		}
		if (preservedChatChildren && preservedChatChildren.length > 0) {
			for (const child of preservedChatChildren) {
				addChatChild(this.ctx, child);
			}
			this.ctx.ui.requestRender();
		}
	}

	clearEditor(): void {
		if (this.ctx.isBackgrounded) {
			return;
		}
		this.ctx.editor.setText("");
		this.ctx.pendingImages = [];
		this.ctx.ui.requestRender();
	}

	showError(errorMessage: string): void {
		if (this.ctx.isBackgrounded) {
			process.stderr.write(`Error: ${errorMessage}\n`);
			return;
		}
		addChatChild(this.ctx, new Spacer(1));
		addChatChild(this.ctx, new Text(theme.fg("error", `Error: ${errorMessage}`), 1, 0));
		this.ctx.ui.requestRender();
	}

	showWarning(warningMessage: string): void {
		if (this.ctx.isBackgrounded) {
			process.stderr.write(`Warning: ${warningMessage}\n`);
			return;
		}
		addChatChild(this.ctx, new Spacer(1));
		addChatChild(this.ctx, new Text(theme.fg("warning", `Warning: ${warningMessage}`), 1, 0));
		this.ctx.ui.requestRender();
	}

	showNewVersionNotification(newVersion: string): void {
		addChatChild(this.ctx, new Spacer(1));
		addChatChild(this.ctx, new DynamicBorder(text => theme.fg("warning", text)));
		addChatChild(
			this.ctx,
			new Text(
				theme.bold(theme.fg("warning", "Update Available")) +
					"\n" +
					theme.fg("muted", `New version ${newVersion} is available. Run: `) +
					theme.fg("accent", "gjc update"),
				1,
				0,
			),
		);
		addChatChild(this.ctx, new DynamicBorder(text => theme.fg("warning", text)));
		this.ctx.ui.requestRender();
	}

	/**
	 * Empty the pending container, disposing the queued-message chips but handing back
	 * the parked `!`/`$` execution components matched by `retain`, in render order.
	 *
	 * `Container.clear()` disposes every child, which would tear down a running
	 * execution block mid-flight; retained components are reused instances that the
	 * caller re-attaches (pending area or chat transcript).
	 */
	#detachPendingMessages(retain: (component: Component) => boolean): Component[] {
		syncPendingExecutionComponents(this.ctx);
		const parked = new Set<Component>([...this.ctx.pendingBashComponents, ...this.ctx.pendingPythonComponents]);
		const retained: Component[] = [];
		for (const child of this.ctx.pendingMessagesContainer.children) {
			if (parked.has(child) && retain(child)) {
				retained.push(child);
			} else {
				child.dispose?.();
			}
		}
		this.ctx.pendingMessagesContainer.detachAll();
		return retained;
	}

	updatePendingMessagesDisplay(): void {
		// Rebuild only the queued-message chips: parked execution components stay attached
		// so a mid-turn queue/dequeue event cannot dispose a streaming `!`/`$` block.
		for (const component of this.#detachPendingMessages(() => true)) {
			this.ctx.pendingMessagesContainer.addChild(component);
		}
		const queuedMessages = this.ctx.session.getQueuedMessageEntries();

		const steeringMessages: Array<{ message: string; label: string }> = [];
		for (const entry of queuedMessages) {
			if (entry.mode === "steer") steeringMessages.push({ message: entry.text, label: entry.label });
		}
		for (const entry of this.ctx.compactionQueuedMessages as CompactionQueuedMessage[]) {
			if (entry.mode === "steer") {
				steeringMessages.push({ message: entry.text, label: "Steer" });
			}
		}

		const followUpMessages: Array<{ message: string; label: string }> = [];
		for (const entry of queuedMessages) {
			if (entry.mode === "followUp") followUpMessages.push({ message: entry.text, label: entry.label });
		}
		for (const entry of this.ctx.compactionQueuedMessages as CompactionQueuedMessage[]) {
			if (entry.mode === "followUp") {
				followUpMessages.push({ message: entry.text, label: "Queued" });
			}
		}

		const allMessages = [...steeringMessages, ...followUpMessages];
		if (allMessages.length > 0) {
			this.ctx.pendingMessagesContainer.addChild(new Spacer(1));
			for (const entry of allMessages) {
				const queuedText = theme.fg("dim", `${entry.label}: ${entry.message}`);
				this.ctx.pendingMessagesContainer.addChild(new TruncatedText(queuedText, 1, 0));
			}
			const dequeueKey = this.ctx.keybindings.getDisplayString("app.message.dequeue");
			if (dequeueKey) {
				const hintText = theme.fg("dim", `${theme.tree.hook} ${dequeueKey} to select/edit/reorder`);
				this.ctx.pendingMessagesContainer.addChild(new TruncatedText(hintText, 1, 0));
			}
		}
	}

	queueCompactionMessage(text: string, mode: "steer" | "followUp", options?: CompactionQueueOptions): void {
		const entry: CompactionQueuedMessage = { text, mode };
		if (options?.inputRewritten) entry.inputRewritten = true;
		if (options?.originalText !== undefined && options.originalText !== text) {
			entry.originalText = options.originalText;
		}
		// A composer steer keeps the same one-per-poll delivery it would have had
		// without compaction: the mark has to survive the park/replay round trip.
		if (mode === "steer") {
			entry.steerQueuePolicy = "sequential";
		}
		if (mode === "followUp") {
			entry.followUpQueuePolicy = "sequential";
		}
		this.ctx.compactionQueuedMessages.push(entry);
		// Esc may have replaced the batch after the end event. Give the new
		// input its own watcher, without inheriting the cancelled turn's retry.
		if (this.#compactionFlushRetryBatch && this.#compactionFlushRetryBatch !== this.ctx.compactionQueuedMessages) {
			void this.flushCompactionQueue();
		}
		if (canApplyComposerSubmission(options, this.ctx.editor)) {
			this.ctx.editor.addToHistory(text);
			this.ctx.editor.setText("");
		}
		this.ctx.updatePendingMessagesDisplay();
		this.ctx.showStatus("Queued message for after compaction");
	}
	#hasSkillInvocations(text: string): boolean {
		return parseSkillInvocations(text, this.ctx.skillCommands ?? new Map()).length > 0;
	}

	#isCompactionCommandMessage(text: string): boolean {
		return this.#hasSkillInvocations(text) || this.isKnownSlashCommand(text);
	}

	#compactionFollowUpQueuePolicy(message: CompactionQueuedMessage): "sequential" | undefined {
		if (message.mode !== "followUp") return undefined;
		return message.followUpQueuePolicy ?? "sequential";
	}

	#compactionSteerQueuePolicy(message: CompactionQueuedMessage): "sequential" | undefined {
		if (message.mode !== "steer") return undefined;
		return message.steerQueuePolicy ?? "sequential";
	}

	async #deliverQueuedMessage(
		message: CompactionQueuedMessage,
		canDispatch: () => boolean,
		cancelSkill: (remaining: string | undefined) => void,
	): Promise<void> {
		const invocations = parseSkillInvocations(message.text, this.ctx.skillCommands ?? new Map());
		if (invocations.length === 0) {
			return this.#deliverQueuedNonSkillMessage(message);
		}

		const cancelFrom = (index: number) => {
			if (!canDispatch()) return;
			if (index === 0) return cancelSkill(message.originalText ?? message.text);
			if (index === invocations.length) return cancelSkill(undefined);
			const original = message.originalText && parseSkillInvocations(message.originalText, this.ctx.skillCommands);
			const source = original && original.length === invocations.length ? original : invocations;
			cancelSkill(
				source
					.slice(index)
					.map(item => `/${item.commandName} ${item.args}`.trimEnd())
					.join("\n"),
			);
		};
		const session = this.ctx.session;
		for (let index = 0; index < invocations.length; index += 1) {
			if (!canDispatch()) return;
			const invocation = invocations[index];
			if (!invocation) continue;

			// Abort advances the prompt generation synchronously. Scope this check to
			// loading: dispatch itself can legitimately start a new prompt generation.
			const generation = session.transcriptPromptGeneration;
			const stillLoading = () => {
				if (!canDispatch()) return false;
				if (session.transcriptPromptGeneration === generation) return true;
				cancelFrom(index);
				return false;
			};
			const handleLoadFailure = (error: unknown) => {
				if (stillLoading()) throw error;
			};
			const includeProject = this.ctx.sessionManager.isFilesystemConfined?.() !== true;
			const origin = { cwd: this.ctx.sessionManager.getCwd(), sessionId: session.sessionId };
			const activationResult = await resolveSubskillActivationForSkillInvocation({
				...origin,
				skillName: invocation.skill.name,
				args: invocation.args,
				includeProject,
			}).catch(handleLoadFailure);
			if (!activationResult || !stillLoading()) return;
			const built = await buildSkillPromptMessage(invocation.skill, activationResult.cleanedArgs, {
				subskillActivation: activationResult.activation,
				subskillActivationSet: activationResult.activeSubskillsToPersist,
				...origin,
				includeProject,
			}).catch(handleLoadFailure);
			if (!built || !stillLoading()) return;
			const details = built.details;
			const displayText = `/${invocation.commandName}${activationResult.cleanedArgs ? ` ${activationResult.cleanedArgs}` : ""}`;

			if (session.isStreaming) {
				const tag = session.enqueueCustomMessageDisplay(displayText, message.mode);
				details.__pendingDisplayTag = tag;
			}

			const isLast = index === invocations.length - 1;
			const skillPrompt = createSkillPromptEnvelope(built.message, details, !message.inputRewritten);
			if (!session.isStreaming && !isLast) {
				await session.sendCustomMessage(skillPrompt);
				continue;
			}

			const promptOptions =
				message.mode === "followUp"
					? {
							streamingBehavior: message.mode,
							followUpQueuePolicy: this.#compactionFollowUpQueuePolicy(message),
						}
					: {
							streamingBehavior: message.mode,
							steerQueuePolicy: this.#compactionSteerQueuePolicy(message),
						};
			// An idle skill starts its own preflight. Only its acceptance transfers ownership.
			let accepted = false;
			try {
				await session.promptCustomMessage(skillPrompt, {
					...promptOptions,
					onPreflightAccepted: () => {
						accepted = true;
					},
				});
			} catch (error) {
				if (!(error instanceof Error && error.name === "PromptPreflightCancelledError")) throw error;
				cancelFrom(accepted ? index + 1 : index);
				return;
			}
		}

		if (canDispatch() && session.isStreaming) {
			this.ctx.updatePendingMessagesDisplay();
			this.ctx.ui.requestRender();
		}
	}

	async #deliverQueuedNonSkillMessage(message: CompactionQueuedMessage): Promise<void> {
		if (this.isKnownSlashCommand(message.text)) {
			if (message.inputRewritten)
				await this.ctx.session.prompt(message.text, {
					inputRewritten: true,
					originalInputText: message.originalText,
				});
			else await this.ctx.session.prompt(message.text);
			return;
		}
		await this.ctx.withLocalSubmission(message.text, () =>
			message.mode === "followUp"
				? this.ctx.session.followUp(message.text, undefined, {
						...(message.inputRewritten ? { inputRewritten: true, originalInputText: message.originalText } : {}),
						followUpQueuePolicy: this.#compactionFollowUpQueuePolicy(message),
					})
				: this.ctx.session.prompt(message.text, {
						...(message.inputRewritten ? { inputRewritten: true, originalInputText: message.originalText } : {}),
						streamingBehavior: "steer",
						onPendingSubmissionChange: () => {
							this.ctx.updatePendingMessagesDisplay();
							this.ctx.ui.requestRender();
						},
						steerQueuePolicy: this.#compactionSteerQueuePolicy(message),
					}),
		);
	}

	isKnownSlashCommand(text: string): boolean {
		if (!text.startsWith("/")) return false;
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		if (!commandName) return false;

		if (this.ctx.session.extensionRunner?.getCommand(commandName)) {
			return true;
		}

		for (const command of this.ctx.session.customCommands) {
			if (command.command.name === commandName) {
				return true;
			}
		}

		return this.ctx.fileSlashCommands.has(commandName);
	}

	async flushCompactionQueue(options?: { willRetry?: boolean }): Promise<void> {
		// An input extension can still append to this batch between the end
		// event and maintenance actually clearing, even if it is empty now.
		if (this.ctx.session.isCompacting || this.ctx.session.isBashRunning || this.ctx.session.isEvalRunning) {
			if (this.#compactionFlushRetryBatch !== this.ctx.compactionQueuedMessages) {
				const queuedBatch = this.ctx.compactionQueuedMessages;
				this.#compactionFlushRetryBatch = queuedBatch;
				void (async () => {
					while (
						// Keep the end-event marker through an empty replacement until
						// maintenance clears or a new submission takes ownership.
						this.#compactionFlushRetryBatch === queuedBatch &&
						(this.ctx.session.isCompacting || this.ctx.session.isBashRunning || this.ctx.session.isEvalRunning)
					) {
						await Bun.sleep(50);
					}
					if (this.#compactionFlushRetryBatch === queuedBatch) this.#compactionFlushRetryBatch = undefined;
					// Restoring input on Esc replaces the queue. A delayed flush belongs
					// only to its original batch, never to a later submission.
					if (this.ctx.compactionQueuedMessages !== queuedBatch) return;
					await this.flushCompactionQueue(options);
				})();
			}
			return;
		}
		if (this.ctx.compactionQueuedMessages.length === 0) {
			return;
		}

		const queuedMessages = [...(this.ctx.compactionQueuedMessages as CompactionQueuedMessage[])];
		this.ctx.compactionQueuedMessages = [] as CompactionQueuedMessage[];
		this.ctx.updatePendingMessagesDisplay();

		// Track all session queue entries admitted by this flush (including steers admitted by preCommands
		// and the fire-and-forget first prompt, even if the prompt fails asynchronously). On failure, only
		// these tracked entries are removed; independent submissions (from other threads, extensions, or
		// code paths not in the flush pipeline) are preserved via AsyncLocalStorage ownership semantics.
		const ownedByFlush = new Set<AgentMessage>();
		const session = this.ctx.session;
		const submittedSessionId = this.ctx.sessionManager?.getSessionId();
		const submittedBranch = this.ctx.sessionManager?.getBranchGeneration();
		const ownsSession = () =>
			this.ctx.session === session &&
			this.ctx.sessionManager?.getSessionId() === submittedSessionId &&
			this.ctx.sessionManager?.getBranchGeneration() === submittedBranch;
		let restored = false;
		const canDispatch = () => !restored && ownsSession();
		const returnUnsent = (unsent: CompactionQueuedMessage[]) => {
			if (!canDispatch()) return;
			restored = true;
			if (!unsent.length) return;
			restorePreflightDraft(this.ctx, {
				text: unsent.map(message => message.originalText ?? message.text).join("\n\n"),
			});
			this.ctx.updateEditorBorderColor();
			this.ctx.ui.requestRender();
		};
		const deliver = async (message: CompactionQueuedMessage): Promise<void> => {
			if (!canDispatch()) return;
			await session.collectQueuedMessages(ownedByFlush, () =>
				this.#deliverQueuedMessage(message, canDispatch, remaining => {
					const tail = queuedMessages.slice(queuedMessages.indexOf(message) + 1);
					returnUnsent(remaining === undefined ? tail : [{ ...message, originalText: remaining }, ...tail]);
				}),
			);
		};

		const restoreQueue = (error: unknown) => {
			// A `rest` delivery and the fire-and-forget first prompt can both fail; restore once to avoid
			// duplicate removals or stale state mutations. The owned set captures all messages admitted
			// during collectQueuedMessages contexts, including those admitted after synchronous return but
			// within the same async call chain (e.g., a steer admitted during prompt resolution).
			if (!canDispatch()) return;
			restored = true;
			session.dropQueuedUserInput(ownedByFlush);
			this.ctx.compactionQueuedMessages = queuedMessages;
			this.ctx.updatePendingMessagesDisplay();
			this.ctx.showError(
				`Failed to send queued message${queuedMessages.length > 1 ? "s" : ""}: ${operatorErrorMessage(
					error,
					String(error),
				)}`,
			);
		};

		try {
			if (options?.willRetry) {
				for (const message of queuedMessages) {
					await deliver(message);
				}
				this.ctx.updatePendingMessagesDisplay();
				return;
			}

			let firstPromptIndex = -1;
			for (let i = 0; i < queuedMessages.length; i++) {
				if (!this.#isCompactionCommandMessage(queuedMessages[i].text)) {
					firstPromptIndex = i;
					break;
				}
			}
			if (firstPromptIndex === -1) {
				for (const message of queuedMessages) {
					await deliver(message);
				}
				return;
			}

			const preCommands = queuedMessages.slice(0, firstPromptIndex);
			const firstPrompt = queuedMessages[firstPromptIndex];
			const rest = queuedMessages.slice(firstPromptIndex + 1);

			for (const message of preCommands) {
				// preCommands are all slash commands; #deliverQueuedNonSkillMessage handles
				// that branch (no local-submission marking needed since slash
				// commands don't generate a matching user message_start).
				await deliver(message);
			}
			if (!canDispatch()) return;

			// Pass streamingBehavior so that if the session is still streaming when
			// compaction-end fires (race window between isStreaming flipping false and
			// the event landing here), prompt() routes the message into the steer/
			// follow-up queue instead of throwing AgentBusyError. When the session is
			// genuinely idle, streamingBehavior is ignored and a fresh prompt runs as
			// before. This keeps the steer preview honest: if delivery has to be
			// deferred, the message lands in the same queue every other consumer
			// (Alt+Up dequeue, post-stream drain) already drains, instead of being
			// stranded in compactionQueuedMessages with no drainer.
			//
			// firstPrompt is fire-and-forget — its rejection is funneled through
			// `restoreQueue` rather than rethrown, so we use the primitive
			// recordLocalSubmission and dispose manually in the catch.
			const disposeFirstPrompt = this.ctx.recordLocalSubmission(firstPrompt.text);
			const firstPromptOptions =
				firstPrompt.mode === "followUp"
					? {
							streamingBehavior: "followUp" as const,
							followUpQueuePolicy: this.#compactionFollowUpQueuePolicy(firstPrompt),
						}
					: {
							streamingBehavior: "steer" as const,
							steerQueuePolicy: this.#compactionSteerQueuePolicy(firstPrompt),
						};
			// An idle drain can start another preflight. Keep the remainder unsent until
			// admission: Esc cannot drain this local snapshot or interrupt skill building.
			const needsAdmission =
				rest.length > 0 &&
				(!this.ctx.session.isStreaming || rest.some(message => this.#hasSkillInvocations(message.text)));
			const admission = needsAdmission ? Promise.withResolvers<void>() : undefined;
			let accepted = false;
			const promptPromise = this.ctx.session
				.collectQueuedMessages(ownedByFlush, () =>
					this.ctx.session.prompt(firstPrompt.text, {
						...firstPromptOptions,
						...(firstPrompt.inputRewritten
							? { inputRewritten: true, originalInputText: firstPrompt.originalText }
							: {}),
						onPreflightAccepted: () => {
							accepted = true;
							admission?.resolve();
						},
					}),
				)
				.catch((error: unknown) => {
					disposeFirstPrompt();
					if (error instanceof Error && error.name === "PromptPreflightCancelledError") {
						if (!accepted) returnUnsent(admission ? [firstPrompt, ...rest] : [firstPrompt]);
						return;
					}
					restoreQueue(error);
				});

			if (admission) {
				await Promise.race([admission.promise, promptPromise]);
				if (!canDispatch()) return;
			}
			for (const message of rest) {
				await deliver(message);
				// The first prompt failed while the rest was still being delivered: the whole batch is
				// back in the compaction queue, so take back all entries owned by the failed flush. At this point,
				// ownedByFlush contains entries from preCommands, the first prompt (including any steer), and any
				// rest messages delivered so far. Independent submissions queued outside of collectQueuedMessages
				// contexts are not in the set and are preserved on the queue.
				if (!canDispatch()) {
					if (ownsSession() && this.ctx.compactionQueuedMessages === queuedMessages) {
						session.dropQueuedUserInput(ownedByFlush);
					}
					return;
				}
			}
			this.ctx.updatePendingMessagesDisplay();
			void promptPromise;
		} catch (error) {
			restoreQueue(error);
		}
	}

	/** Move pending bash/python components from the pending area to chat */
	flushPendingBashComponents(): void {
		// Move (detach, not dispose) the live execution components from the pending
		// area into the chat transcript — they are reused instances, so a disposing
		// removeChild() would tear them down before re-adding. Walk the container so
		// the transcript keeps the order the pending area rendered, and so a
		// component the container no longer holds can never be re-parented.
		syncPendingExecutionComponents(this.ctx);
		const parked = new Set<Component>([...this.ctx.pendingBashComponents, ...this.ctx.pendingPythonComponents]);
		for (const component of [...this.ctx.pendingMessagesContainer.children]) {
			if (!parked.has(component)) continue;
			this.ctx.pendingMessagesContainer.detachChild(component);
			addChatChild(this.ctx, component);
		}
		this.ctx.pendingBashComponents = [];
		this.ctx.pendingPythonComponents = [];
	}

	findLastAssistantMessage(): AssistantMessage | undefined {
		for (let i = this.ctx.session.messages.length - 1; i >= 0; i--) {
			const message = this.ctx.session.messages[i];
			if (message?.role === "assistant") {
				return message as AssistantMessage;
			}
		}
		return undefined;
	}

	extractAssistantText(message: AssistantMessage): string {
		let text = "";
		for (const content of message.content) {
			if (content.type === "text") {
				text += content.text;
			}
		}
		return text.trim();
	}
}
