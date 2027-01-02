import * as crypto from "node:crypto";
import * as fs from "node:fs";
import type { AgentMessage, AgentTool } from "@gajae-code/agent-core";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@gajae-code/ai/core";
import { type Component, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@gajae-code/tui";
import {
	formatDuration,
	formatNumber,
	getAgentDir,
	getProjectDir,
	sanitizeDisplayLine,
	sanitizeText,
} from "@gajae-code/utils";
import type { AsyncJobManager } from "../../async/job-manager";
import type { KeyId } from "../../config/keybindings";
import { settings } from "../../config/settings";
import type { MessageRenderer } from "../../extensibility/extensions/types";
import { isCanonicalSessionId } from "../../sdk/session-id";
import type { HostedFocusTarget, HostedSessionSummary, RetainedSubsessionSummary } from "../../sdk/subsession-service";
import { isSilentAbort } from "../../session/messages";
import type { FileEntry, SessionEntry, SessionMessageEntry } from "../../session/session-manager";
import {
	buildSessionContext,
	getSessionMessageEntryId,
	migrateSessionEntries,
	parseSessionEntries,
} from "../../session/session-manager";
import { formatAttachCommand, formatAttachCommandAffordance, isAttachAvailable } from "../attach-command";
import { abandonPendingSteerFor, type FocusService, HostedFocus, pendingSteerFor } from "../hosted-focus";
import {
	type HubSessionKind,
	type HubSessionState,
	hostedHubState,
	hubAttentionCount,
	isTerminalHubState,
	summarizeHubStates,
	taskHubState,
} from "../hub-model";
import { IrcObservationPresence } from "../irc-observation-presence";
import type { ObservableSession, SessionObserverRegistry } from "../session-observer-registry";
import { theme } from "../theme/theme";
import { AssistantMessageComponent } from "./assistant-message";
import { HubComposer } from "./hub-composer";
import type { ToolExecutionHandle } from "./tool-execution";
import {
	buildToolTranscriptEntry,
	composeToolText,
	createToolTranscriptRenderDescriptor,
} from "./tool-transcript-format";
import {
	buildTranscriptComponents,
	type TranscriptBuildBlock,
	type TranscriptRenderHost,
	type TranscriptRenderUi,
} from "./transcript-components";
import {
	type TranscriptViewerEntry,
	TranscriptViewerOverlay,
	type TranscriptViewState,
} from "./transcript-viewer-overlay";

type HostedRow = HostedSessionSummary | HostedFocusTarget | RetainedSubsessionSummary;

export interface ObserverRenderOptions {
	ui?: TranscriptRenderUi;
	cwd?: string | (() => string);
	getToolByName?: (name: string) => AgentTool | undefined;
	getMessageRenderer?: (customType: string) => MessageRenderer | undefined;
	hideThinkingBlock?: boolean;
	toolOutputExpanded?: boolean;
	showImages?: boolean;
	readToolResultPreview?: boolean;
	editFuzzyThreshold?: number;
	editAllowFuzzy?: boolean;
	observerShortcut?: string;
	parentAgentId?: string;
	getLeafId?: () => string | null;
}
type HubRow = {
	key: string;
	kind: "Main" | HubSessionKind;
	label: string;
	id: string;
	state?: HubSessionState;
	activity?: string;
	cwd?: string;
	hostState?: string;
};
function hostedKey(child: HostedRow) {
	return `GJC:${"handle" in child ? child.handle : child.sessionId}`;
}
function singleLine(text: string): string {
	return sanitizeDisplayLine(text).replace(/\t/g, " ");
}

function optionalSetting<T>(read: () => T, fallback: T): T {
	try {
		return read();
	} catch {
		return fallback;
	}
}
const FATAL_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

/**
 * Focus intervention adapted to GJC's manager-owned handles, inspired by
 * oh-my-pi's SessionFocusController (c938fe4d27, MIT; see NOTICE.md).
 * The observer owns rendering; this boundary never prompts the main session.
 */
export async function steerFocusedSubagent(
	manager: AsyncJobManager | undefined,
	ownerId: string | undefined,
	id: string,
	message: string,
): Promise<void> {
	if (!message.trim()) throw new Error("Enter a non-empty steer message.");
	if (!manager || !ownerId) throw new Error("No subagent manager is available in this session.");
	const record = manager.getSubagentRecord(id, { ownerId });
	if (record?.status !== "running") throw new Error(`Subagent ${id} is not running; steer was not sent.`);
	const handle = manager.getLiveHandle(record.subagentId);
	if (!handle) throw new Error(`Subagent ${id} has no live handle; steer was not sent.`);
	await handle.injectMessage(message, "steer", { fromAgentId: ownerId });
}

type FileIdentity = { dev: bigint; ino: bigint };
type StableSnapshot = {
	identity: FileIdentity;
	size: number;
	prefix: Buffer;
	tail: Buffer;
	offsetReset: boolean;
};
type SnapshotReadResult =
	| { status: "stable"; snapshot: StableSnapshot }
	| { status: "unstable" }
	| { status: "unavailable" };

class UnstableSnapshotError extends Error {}
type ObserverCache = {
	path: string;
	leafId?: string | null;
	identity: FileIdentity;
	completeOffset: number;
	prefixDigest: string;
	prefixSegments?: { length: number; digest: string }[];
	rawEntries: SessionEntry[];
	entries: SessionMessageEntry[];
	model?: string;
	projectedCount: number;
	projectedOutput: TranscriptViewerEntry[];
	toolCallOutputIndex: Map<string, number>;
	projectionSafe: boolean;
	/** Absolute file offset of the first retained byte; > 0 marks a bounded tail window. */
	windowStartOffset?: number;
	/** Start of the cached suffix validated before accepting a deferred append. */
	prefixValidationStartOffset?: number;
	fileSize?: number;
	mtimeNs?: bigint;
	ctimeNs?: bigint;
};

type DeferredLoadTarget = {
	filePath: string;
	leafId?: string | null;
	sourceKey: string;
	preview: boolean;
	generation: number;
	retries: number;
	full?: boolean;
};

type DeferredLoadResult =
	| { status: "stable"; cache: ObserverCache; preserveLayoutCache: boolean; changed: boolean }
	| { status: "unavailable"; reason: string }
	| { status: "unstable" };

const DEFERRED_PREVIEW_WINDOW_BYTES = 256 * 1024;
const DEFERRED_APPEND_MAX_BYTES = 2 * 1024 * 1024;
const DEFERRED_READ_RETRIES = 3;
const DEFERRED_RETRY_STEADY_MS = 250;
const DEFERRED_RETRY_BACKOFF_MAX_MS = 4000;

type ProjectionState = Pick<
	ObserverCache,
	"projectedCount" | "projectedOutput" | "toolCallOutputIndex" | "projectionSafe"
>;
type ProjectionUpdate = { state: ProjectionState; preserveLayoutCache: boolean };
type LeafCacheUpdate = {
	leafId: string | null | undefined;
	entries: ObserverCache["entries"];
	projectionState: ProjectionState;
	preserveLayoutCache: boolean;
};

export type SessionObserverProjectionCountersSnapshot = {
	projectionFullRuns: number;
	projectionIncrementalRuns: number;
	sourceMessagesProjected: number;
	projectedEntriesAppended: number;
	resultPatchCount: number;
};

export const __sessionObserverProjectionCounters = {
	enabled: false,
	projectionFullRuns: 0,
	projectionIncrementalRuns: 0,
	sourceMessagesProjected: 0,
	projectedEntriesAppended: 0,
	resultPatchCount: 0,
	snapshot(): SessionObserverProjectionCountersSnapshot {
		return {
			projectionFullRuns: this.projectionFullRuns,
			projectionIncrementalRuns: this.projectionIncrementalRuns,
			sourceMessagesProjected: this.sourceMessagesProjected,
			projectedEntriesAppended: this.projectedEntriesAppended,
			resultPatchCount: this.resultPatchCount,
		};
	},
	enable(): void {
		this.enabled = true;
	},
	disable(): void {
		this.enabled = false;
	},
	reset(): void {
		this.projectionFullRuns = 0;
		this.projectionIncrementalRuns = 0;
		this.sourceMessagesProjected = 0;
		this.projectedEntriesAppended = 0;
		this.resultPatchCount = 0;
	},
};

function recordProjectionCounter(counter: keyof SessionObserverProjectionCountersSnapshot, amount = 1): void {
	if (__sessionObserverProjectionCounters.enabled) __sessionObserverProjectionCounters[counter] += amount;
}

export type SessionObserverPathCountersSnapshot = {
	entriesRecomputes: number;
	richPrefixBuilds: number;
	richPrefixExtensions: number;
	richSuffixBuilds: number;
	contextRecomputes: number;
	snapshotBytesRead: number;
	sliceBytesRead: number;
	splitBytesRead: number;
};

export const __sessionObserverPathCounters = {
	enabled: false,
	entriesRecomputes: 0,
	richPrefixBuilds: 0,
	richPrefixExtensions: 0,
	richSuffixBuilds: 0,
	contextRecomputes: 0,
	snapshotBytesRead: 0,
	sliceBytesRead: 0,
	splitBytesRead: 0,
	snapshot(): SessionObserverPathCountersSnapshot {
		return {
			entriesRecomputes: this.entriesRecomputes,
			richPrefixBuilds: this.richPrefixBuilds,
			richPrefixExtensions: this.richPrefixExtensions,
			richSuffixBuilds: this.richSuffixBuilds,
			contextRecomputes: this.contextRecomputes,
			snapshotBytesRead: this.snapshotBytesRead,
			sliceBytesRead: this.sliceBytesRead,
			splitBytesRead: this.splitBytesRead,
		};
	},
	enable(): void {
		this.enabled = true;
	},
	disable(): void {
		this.enabled = false;
	},
	reset(): void {
		this.entriesRecomputes = 0;
		this.richPrefixBuilds = 0;
		this.richPrefixExtensions = 0;
		this.richSuffixBuilds = 0;
		this.contextRecomputes = 0;
		this.snapshotBytesRead = 0;
		this.sliceBytesRead = 0;
		this.splitBytesRead = 0;
	},
};

function recordPathCounter(counter: keyof SessionObserverPathCountersSnapshot, amount = 1): void {
	if (__sessionObserverPathCounters.enabled) __sessionObserverPathCounters[counter] += amount;
}

const EMPTY_SESSION_ENTRIES: readonly SessionMessageEntry[] = [];

type RichSourceMessage = { message: AgentMessage; entryId: string | undefined };
type RichPrefixCache = {
	source: readonly SessionMessageEntry[];
	sourceLength: number;
	hostKey: string;
	ircObservationPresence: IrcObservationPresence;
	nonSummary: RichSourceMessage[];
	summaries: RichSourceMessage[];
	knownCalls: Set<string>;
	knownResults: Set<string>;
	sourceRunningResults: Set<string>;
	cut: number;
	blockCount: number;
	components: Component[];
	entries: TranscriptViewerEntry[];
	summaryComponents: Component[];
	summaryBlocks: TranscriptBuildBlock[];
	summaryEntries: TranscriptViewerEntry[];
};

const ENTRY_EXTENSION_BASE = new WeakMap<readonly SessionMessageEntry[], WeakRef<readonly SessionMessageEntry[]>>();

function extendSessionEntries(
	previous: SessionMessageEntry[],
	reconstructed: SessionMessageEntry[],
): SessionMessageEntry[] {
	if (!isMessageEntryPrefix(previous, reconstructed)) return reconstructed;
	if (reconstructed.length === previous.length) return previous;
	const merged = [...previous, ...reconstructed.slice(previous.length)];
	ENTRY_EXTENSION_BASE.set(merged, new WeakRef(previous));
	return merged;
}
type RichSuffixPending = {
	component: Component & ToolExecutionHandle;
	block: TranscriptBuildBlock;
	blockIndex: number;
};
type RichSuffixCache = {
	prefix: RichPrefixCache;
	liveMessageKey: string;
	liveToolKey: string;
	settlementSig: string;
	blockCount: number;
	components: Component[];
	entries: TranscriptViewerEntry[];
	pending: Map<string, RichSuffixPending>;
};

function rawToolResultText(result: ToolResultMessage): string {
	return result.content
		.filter(part => part.type === "text")
		.map(part => part.text)
		.join("\n");
}

function stableToolCallArgs(tool: ToolCall): string {
	try {
		return JSON.stringify(tool.arguments);
	} catch {
		return "?";
	}
}

function asyncToolState(details: unknown): string | undefined {
	const state = (details as { async?: { state?: unknown } } | undefined)?.async?.state;
	return typeof state === "string" ? state : undefined;
}

function isRunningBackgroundResult(message: AgentMessage): message is Extract<AgentMessage, { role: "toolResult" }> {
	return message.role === "toolResult" && asyncToolState(message.details) === "running";
}

function isPartialLiveToolResult(result: ToolResultMessage): boolean {
	const state = asyncToolState(result.details);
	return state !== "completed" && state !== "failed";
}

function normalizeLiveToolResult(result: ToolResultMessage): ToolResultMessage {
	if (asyncToolState(result.details) === "failed" && !result.isError) return { ...result, isError: true };
	return result;
}

function richClosedPrefixCut(messages: readonly RichSourceMessage[]): number {
	const callIndex = new Map<string, number>();
	const resultIndex = new Map<string, number>();
	const liveMutableCalls = new Set<string>();
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index]!.message;
		if (message.role === "assistant") {
			for (const part of message.content) {
				if (part.type === "toolCall" && !callIndex.has(part.id)) callIndex.set(part.id, index);
			}
		} else if (message.role === "toolResult") {
			if (!resultIndex.has(message.toolCallId)) resultIndex.set(message.toolCallId, index);
			if (isRunningBackgroundResult(message)) liveMutableCalls.add(message.toolCallId);
		}
	}
	let cut = messages.length;
	let changed = true;
	while (changed) {
		changed = false;
		for (const [id, index] of callIndex) {
			if (index >= cut) continue;
			const result = resultIndex.get(id);
			if (result === undefined || result >= cut || liveMutableCalls.has(id)) {
				cut = index;
				changed = true;
			}
		}
	}
	return cut;
}

function richHostKey(host: TranscriptRenderHost): string {
	return JSON.stringify([
		host.cwd,
		host.hideThinkingBlock,
		host.toolOutputExpanded,
		host.showImages,
		host.readToolResultPreview,
		host.editFuzzyThreshold,
		host.editAllowFuzzy,
		host.observerShortcut,
		host.parentAgentId,
		host.retryAttempt,
		host.terminal === true,
	]);
}

/** Session-observer adapter. The shared viewer owns navigation and fold state. */
export class SessionObserverOverlayComponent extends TranscriptViewerOverlay {
	#registry: SessionObserverRegistry;
	#onDone: () => void;
	#observeKeys: readonly KeyId[];
	#selectedKey?: string;
	#hosted?: () => readonly HostedRow[];
	#service?: FocusService;
	#detail?: HostedFocus;
	#views = new Map<string, TranscriptViewState>();
	#lastEntrySignatures = new Map<string, { id: string; kind: string; label: string; text: string } | undefined>();
	#liveToolResultSigCache = new WeakMap<object, string>();
	#settlementSigCache = new WeakMap<object, string>();
	#hostedStates = new Map<string, { turnRef: string; state: HubSessionState }>();
	#polledHostedTurns = new Set<string>();
	#hostedPollTimer?: ReturnType<typeof setTimeout>;
	#newOutput = false;
	#disposed = false;
	#recipient?: HostedFocus;
	#drafts = new Map<string, string>();
	#cache?: ObserverCache;
	#rosterKey?: string;
	#composer = new HubComposer();
	#composing = false;
	#renderOptions: ObserverRenderOptions = {};
	#richSource?: readonly SessionMessageEntry[];
	#richLiveMessage?: AssistantMessage;
	#richLiveMessageSig = "";
	#richLiveSig = "";
	#richSettlementSig = "";
	#richEntries: TranscriptViewerEntry[] = [];
	#richPrefix?: RichPrefixCache;
	#richSuffix?: RichSuffixCache;
	#buildingEntries = false;
	#entryRenderPending = false;
	#entryRenderQueued = false;
	#expandedBlocks = new Set<string>();
	#collapsedBlocks = new Set<string>();
	#recency = new Map<string, number>();
	#recencySeq = 0;
	#previewQueued = false;
	#deferTranscriptLoad = false;
	#hostedStatus?: () => { loading?: boolean; error?: string };
	#desiredDeferredLoad?: DeferredLoadTarget;
	#inFlightDeferredLoad?: DeferredLoadTarget;
	#deferredLoadTimer?: NodeJS.Timeout;
	#deferredLoadPendingDelay?: number;
	#deferredLoadInFlight = false;
	#revalidateAfterDeferredLoad = false;
	#loadGeneration = 0;
	#olderLoadInFlight = false;
	#olderRetryTimer?: NodeJS.Timeout;
	#previewLoading = false;
	#previewError?: string;
	readonly #startOnRoster: boolean;

	get composing(): boolean {
		return this.#composing;
	}
	get childCount(): number {
		return this.#rows().filter(row => row.key !== "main").length;
	}
	get mainLabel(): string {
		return this.#registry.getSessions().find(row => row.kind === "main")?.label ?? "Main";
	}
	get rosterSelectionKey(): string | undefined {
		return this.#rosterKey ?? this.#selectedKey;
	}
	get controlAllowed(): boolean {
		return this.#controlGate?.().allowed ?? true;
	}
	controlDisabledReason(): string {
		return this.#controlGate?.().reason ?? "Read-only attach · press c to enable controls.";
	}
	showNotice(text: string): void {
		this.#notice = text;
		this.#requestRender();
	}
	#attachTarget(key = this.#selectedKey): { sessionId: string; hostState: string; command: string } | undefined {
		if (!this.#attachHintEnabled || !key?.startsWith("GJC:")) return undefined;
		const child = (this.#hosted?.() ?? []).find(row => hostedKey(row) === key);
		if (!child || !isAttachAvailable(child.hostState) || !isCanonicalSessionId(child.sessionId)) return undefined;
		return {
			sessionId: child.sessionId,
			hostState: child.hostState,
			command: formatAttachCommand(child.sessionId, this.#attachAgentDir),
		};
	}
	#attachNotice(hostState: string, display: string, suffix = ""): string {
		return hostState === "open"
			? `Attach from another terminal: ${display}${suffix}`
			: `Child host is ${hostState}; once running, attach with: ${display}${suffix}`;
	}
	#attachFailure(error: unknown, display: string): string {
		const message = error instanceof Error ? error.message : String(error);
		return `Failed to copy attach command: ${message} — ${display}`;
	}
	#copyAttachCommand(hostState: string, command: string): void {
		const display = formatAttachCommandAffordance(command);
		const copy = this.#copyToClipboard;
		if (!copy) {
			this.#notice = this.#attachNotice(hostState, display);
			this.#requestRender();
			return;
		}
		const serial = ++this.#attachCopySerial;
		let result: unknown;
		try {
			result = copy(command);
		} catch (error) {
			if (serial === this.#attachCopySerial) {
				this.#notice = this.#attachFailure(error, display);
				this.#requestRender();
			}
			return;
		}
		if (!result || typeof (result as PromiseLike<unknown>).then !== "function") {
			if (serial === this.#attachCopySerial) {
				this.#notice = this.#attachNotice(hostState, display, " (copied)");
				this.#requestRender();
			}
			return;
		}
		this.#notice = this.#attachNotice(hostState, display, " (copying…)");
		this.#requestRender();
		void Promise.resolve(result).then(
			() => {
				if (serial !== this.#attachCopySerial) return;
				this.#notice = this.#attachNotice(hostState, display, " (copied)");
				this.#requestRender();
			},
			error => {
				if (serial !== this.#attachCopySerial) return;
				this.#notice = this.#attachFailure(error, display);
				this.#requestRender();
			},
		);
	}
	attachActionHint(): string {
		return this.#attachTarget() ? "a:attach  " : "";
	}
	get composerMode(): "steer" | "prompt" | undefined {
		if (!this.controlAllowed) return undefined;
		if (this.#selectedKey?.startsWith("GJC:")) {
			const child = this.#child();
			if (!child || !("handle" in child) || child.hostState !== "open" || !this.#detail) return undefined;
			if (!this.#detail.loaded || this.#detail.turnState === "Unavailable") return undefined;
			return this.#detail.running ? "steer" : "prompt";
		}
		return this.#task()?.status === "active" && this.#intervene ? "steer" : undefined;
	}
	get composerLabel(): string {
		if (this.#recipient) {
			const { target } = this.#recipient;
			const name = singleLine(target.label || target.sessionId);
			return this.#recipient.running ? `Steer ${name} · GJC` : `Prompt ${name} · GJC · idle`;
		}
		const task = this.#task();
		if (task) return `Steer ${task.id} · Task`;
		return "Steer";
	}
	get hubNewOutput(): boolean {
		return this.#newOutput;
	}
	hubSummary(): {
		states: HubSessionState[];
		taskCount: number;
		gjcCount: number;
		attention: number;
		summary: string;
	} {
		const rows = this.#hubRows().filter(row => row.kind !== "Main");
		const states = rows.flatMap(row => (row.state ? [row.state] : []));
		return {
			states,
			taskCount: rows.filter(row => row.kind === "Task").length,
			gjcCount: rows.filter(row => row.kind === "GJC").length,
			attention: hubAttentionCount(states),
			summary: summarizeHubStates(states),
		};
	}
	#sending = false;
	#notice = "";
	#intervene?: (id: string, text: string) => Promise<void>;
	#requestRender: () => void;
	#controlGate?: () => { allowed: boolean; reason?: string };
	#attachHintEnabled = true;
	#attachAgentDir = getAgentDir();
	#copyToClipboard?: (text: string) => unknown;
	#attachCopySerial = 0;
	readonly #backLabel: string;

	constructor(
		registry: SessionObserverRegistry,
		onDone: () => void,
		observeKeys: KeyId[],
		options: {
			startOnRoster?: boolean;
			/** Initial transcript source when opening directly instead of on the roster. */
			initialKey?: string;
			hosted?: () => readonly HostedRow[];
			service?: FocusService;
			intervene?: (id: string, text: string) => Promise<void>;
			requestRender?: () => void;
			/** Render Hub chrome immediately and fill transcript sources asynchronously. */
			deferTranscriptLoad?: boolean;
			/** Roster-level retained-child loader state. */
			hostedStatus?: () => { loading?: boolean; error?: string };
			controlGate?: () => { allowed: boolean; reason?: string };
			backLabel?: string;
			attachHint?: boolean;
			attachAgentDir?: string;
			copyToClipboard?: (text: string) => unknown;
			render?: ObserverRenderOptions;
		} = {},
	) {
		// The option closures run during the base constructor's initial refresh,
		// where `this` is still in its temporal dead zone; route through a box
		// that is populated immediately after super() returns.
		const box: { component?: SessionObserverOverlayComponent } = {};
		super({
			title: "Session Observer",
			getEntries: () => (box.component ? box.component.#entries() : []),
			onClose: onDone,
			requestRender: () => {},
			enterExpands: true,
			initialSelection: "latest",
			followTail: true,
			maxExpandedLines: 100,
			getHeaderLines: () => (box.component ? box.component.#headerLines() : []),
			getFooterLines: () => (box.component ? box.component.#footerLines() : []),
			getEmptyText: () =>
				box.component ? box.component.#emptyTranscriptText() : theme.fg("dim", "No transcript entries yet."),
			get footerControls() {
				const detail = box.component ? box.component.#detail : undefined;
				const allowed = box.component ? box.component.controlAllowed : true;
				if (detail) {
					const action = allowed ? (detail.running ? "i:steer  " : "i:prompt  ") : "c:enable controls  ";
					const attach = box.component?.attachActionHint() ?? "";
					return `${action}${attach}Esc:roster  G:follow  [/]:sessions  j/k:select  Enter:expand`;
				}
				const canSteer = box.component
					? allowed && box.component.#intervene && box.component.#task()?.status === "active"
					: false;
				const back = box.component ? box.component.#backLabel : (options.backLabel ?? "main");
				return `j/k:select  Enter:expand  [/]:sessions  s:sessions  ${canSteer ? "i:steer  " : ""}Esc:${options.startOnRoster ? "roster" : back}`;
			},
		});
		box.component = this;
		this.#registry = registry;
		this.#hosted = options.hosted;
		this.#service = options.service;
		this.#onDone = onDone;
		this.#observeKeys = observeKeys;
		this.#intervene = options.intervene;
		this.#requestRender = options.requestRender ?? (() => {});
		this.#controlGate = options.controlGate;
		this.#attachHintEnabled = options.attachHint !== false;
		this.#attachAgentDir = options.attachAgentDir ?? getAgentDir();
		this.#copyToClipboard = options.copyToClipboard;
		this.#backLabel = options.backLabel ?? "main";
		this.#renderOptions = options.render ?? {};
		this.#composer.onEscape = () => {
			this.#composing = false;
			this.#recipient = undefined;
			this.#requestRender();
		};
		this.#composer.onSubmit = text => {
			void this.#send(text);
		};
		this.#startOnRoster = options.startOnRoster === true;
		this.#deferTranscriptLoad = options.deferTranscriptLoad === true;
		this.#hostedStatus = options.hostedStatus;
		if (this.#startOnRoster) {
			this.#rosterKey = this.#rows()[0]?.key ?? "main";
			this.#pollHostedStates();
			return;
		}
		const recent = this.#mostRecent();
		this.#selectedKey = options.initialKey ?? (recent ? `Task:${recent.id}` : this.#defaultChildKey());
		if (!this.#selectedKey) queueMicrotask(onDone);
		this.#refreshCurrentSource();
		this.#pollHostedStates();
	}
	#recordRecency(keys: readonly string[]): void {
		const present = new Set(keys);
		for (const key of [...this.#recency.keys()]) {
			if (!present.has(key)) this.#recency.delete(key);
		}
		for (const key of keys) {
			if (key !== "main" && !this.#recency.has(key)) this.#recency.set(key, ++this.#recencySeq);
		}
	}
	#sortByRecency<T extends { key: string }>(rows: readonly T[]): T[] {
		const main = rows.filter(row => row.key === "main");
		const children = rows
			.filter(row => row.key !== "main")
			.sort((a, b) => (this.#recency.get(b.key) ?? 0) - (this.#recency.get(a.key) ?? 0));
		return [...main, ...children];
	}
	#rows() {
		const rows = this.#registry.getSessions().map(session => ({
			key: session.kind === "main" ? "main" : `Task:${session.id}`,
			text: session.kind === "main" ? session.label : `[Task] [${session.status}] ${session.label} (${session.id})`,
		}));
		for (const child of this.#hosted?.() ?? [])
			rows.push({
				key: hostedKey(child),
				text: `[GJC] [${child.hostState}] ${child.label} (${child.sessionId})`,
			});
		this.#recordRecency(rows.map(row => row.key));
		return this.#sortByRecency(rows);
	}
	#hostedPollPending(): boolean {
		return (this.#hosted?.() ?? []).some(child => {
			if (!("handle" in child) || child.hostState !== "open") return false;
			const cached = this.#hostedStates.get(child.handle);
			return !(cached && cached.turnRef === child.turn.clientRef && isTerminalHubState(cached.state));
		});
	}
	#scheduleHostedPoll(): void {
		if (this.#disposed || this.#hostedPollTimer !== undefined || !this.#hostedPollPending()) return;
		const timer = setTimeout(() => {
			this.#hostedPollTimer = undefined;
			if (!this.#disposed) this.#pollHostedStates();
		}, 1_000);
		timer.unref?.();
		this.#hostedPollTimer = timer;
	}
	#pollHostedStates(): void {
		const service = this.#service;
		if (!service) return;
		if (this.#hostedPollTimer !== undefined) {
			clearTimeout(this.#hostedPollTimer);
			this.#hostedPollTimer = undefined;
		}
		for (const child of this.#hosted?.() ?? []) {
			if (!("handle" in child) || child.hostState !== "open") continue;
			const turnRef = child.turn.clientRef;
			const cached = this.#hostedStates.get(child.handle);
			if (cached?.turnRef === turnRef && isTerminalHubState(cached.state)) continue;
			const key = `${child.handle}:${turnRef}`;
			if (this.#polledHostedTurns.has(key)) continue;
			this.#polledHostedTurns.add(key);
			const acceptResult = (state: HubSessionState) => {
				if (this.#disposed) return;
				const current = this.#hosted?.().find(candidate => hostedKey(candidate) === hostedKey(child));
				if (!current || !("handle" in current) || current.turn.clientRef !== turnRef) return;
				this.#hostedStates.set(child.handle, { turnRef, state });
				this.#requestRender();
			};
			void service
				.result(child.handle, child.turn)
				.then(result => {
					const state: HubSessionState =
						result.status === "in_flight" || result.status === "accepted"
							? "Running"
							: result.status === "terminal_ok"
								? "Finished"
								: result.status === "failed"
									? "Error"
									: result.status === "unknown"
										? "Unavailable"
										: "Waiting";
					acceptResult(state);
				})
				.catch(() => {
					acceptResult("Unavailable");
				})
				.finally(() => {
					this.#polledHostedTurns.delete(key);
					if (!this.#disposed) this.#scheduleHostedPoll();
				});
		}
		if (this.#hostedPollPending()) this.#scheduleHostedPoll();
	}
	#hubRows(): HubRow[] {
		const rows: HubRow[] = [];
		for (const session of this.#registry.getSessions()) {
			if (session.kind === "main") {
				rows.push({ key: "main", kind: "Main", label: session.label, id: session.id });
				continue;
			}
			const progress = session.progress;
			rows.push({
				key: `Task:${session.id}`,
				kind: "Task",
				label: session.label,
				id: session.id,
				state: taskHubState(session.status),
				activity: progress?.currentTool ?? progress?.lastIntent,
			});
		}
		for (const child of this.#hosted?.() ?? []) {
			const key = hostedKey(child);
			const detail = key === this.#selectedKey ? this.#detail : undefined;
			const running = detail?.running === true;
			const handle = "handle" in child ? child.handle : undefined;
			const cached = handle ? this.#hostedStates.get(handle) : undefined;
			const cachedState =
				child.hostState === "open" && cached && "turn" in child && cached.turnRef === child.turn.clientRef
					? cached.state
					: undefined;
			const state =
				detail && child.hostState === "open"
					? detail.turnState
					: (cachedState ?? hostedHubState(child.hostState, running));
			rows.push({
				key,
				kind: "GJC",
				label: child.label,
				id: handle ?? child.sessionId,
				state,
				cwd: child.cwd,
				hostState: child.hostState,
			});
		}
		this.#recordRecency(rows.map(row => row.key));
		return this.#sortByRecency(rows);
	}
	#task(): ObservableSession | undefined {
		return this.#registry
			.getSessions()
			.find(row => row.kind === "subagent" && `Task:${row.id}` === this.#selectedKey);
	}
	/** Main remains running underneath this modal; returning never retargets its editor. */
	focusSession(id: string): void {
		this.#focus(id === "main" ? "main" : `Task:${id}`);
	}
	focusChild(id: string): boolean {
		const hosted = (this.#hosted?.() ?? [])
			.filter(row => ("handle" in row ? row.handle === id || row.sessionId === id : row.sessionId === id))
			.map(row => hostedKey(row));
		const tasks = this.#registry
			.getSessions()
			.filter(row => row.kind === "subagent" && row.id === id)
			.map(row => `Task:${row.id}`);
		const matches = [...hosted, ...tasks];
		if (matches.length !== 1) return false;
		this.#focus(matches[0]!);
		return true;
	}
	get onRoster(): boolean {
		return this.#rosterKey !== undefined;
	}
	override scrollByLines(delta: number): void {
		super.scrollByLines(delta);
		if (delta < 0) this.#maybeLoadOlderHistory();
	}
	#sessionForSource(): ObservableSession | undefined {
		if (this.#selectedKey === "main") return this.#registry.getSessions().find(session => session.kind === "main");
		return this.#task();
	}
	#scheduleRosterPreview(): void {
		if (this.#previewQueued) return;
		this.#previewQueued = true;
		queueMicrotask(() => {
			this.#previewQueued = false;
			if (this.#disposed || this.#rosterKey === undefined || this.#composing) return;
			this.#focus(this.#rosterKey, { preview: true });
			this.#requestRender();
		});
	}
	#applyRosterPreview(key: string | undefined): void {
		if (!key || this.#composing || key === this.#selectedKey) return;
		if (this.#rosterKey !== undefined && !this.#rows().some(row => row.key === key)) return;
		this.#previewQueued = false;
		this.#focus(key, { preview: true });
	}
	#focus(key: string, options: { preview?: boolean } = {}): void {
		if (this.#composing || !this.#rows().some(row => row.key === key)) return;
		if (key === "main" && !options.preview) {
			this.#onDone();
			return;
		}
		if (!options.preview) this.#rosterKey = undefined;
		if (this.#selectedKey === key) {
			if (
				!options.preview &&
				(key.startsWith("GJC:") ||
					(this.#deferTranscriptLoad &&
						(this.#desiredDeferredLoad?.preview === true ||
							this.#inFlightDeferredLoad?.preview === true ||
							(this.#cache?.windowStartOffset ?? 0) > 0)))
			) {
				this.#refreshCurrentSource();
			}
			return;
		}
		if (this.#selectedKey) {
			this.#drafts.set(this.#selectedKey, this.#composer.getValue());
			this.#views.set(this.#selectedKey, this.captureView());
		}
		this.#detail?.dispose();
		this.#detail = undefined;
		this.#newOutput = false;
		this.#selectedKey = key;
		this.#composer.setValue(this.#drafts.get(key) ?? "");

		this.#notice = "";
		this.#invalidateDeferredLoad();
		this.#cache = undefined;
		this.#clearRichEntries();
		this.resetSourceState();
		this.#refreshCurrentSource();
		const view = this.#views.get(key);
		if (view && !this.#detail && this.canRestoreView(view)) this.restoreView(view);
	}
	dispose() {
		this.#disposed = true;
		this.#invalidateDeferredLoad();
		if (this.#hostedPollTimer !== undefined) {
			clearTimeout(this.#hostedPollTimer);
			this.#hostedPollTimer = undefined;
		}
		this.#detail?.dispose();
		this.#clearRichEntries();
		this.#composer.dispose();
	}
	#child() {
		return this.#hosted?.().find(row => hostedKey(row) === this.#selectedKey);
	}
	#assertRecipient(detail: HostedFocus) {
		if (!this.controlAllowed) throw new Error(this.controlDisabledReason());
		if (
			this.#disposed ||
			this.#detail !== detail ||
			this.#child()?.hostState !== "open" ||
			!detail.loaded ||
			!detail.running
		)
			throw new Error("Child or run unavailable; draft retained.");
		detail.service.assertFocus(detail.target);
	}
	#assertPromptable(detail: HostedFocus) {
		if (!this.controlAllowed) throw new Error(this.controlDisabledReason());
		if (this.#disposed || this.#detail !== detail || this.#child()?.hostState !== "open")
			throw new Error("Host closed or attachment unavailable; draft retained.");
		if (!detail.idle) throw new Error("Target is not confirmed idle; draft retained.");
		detail.service.assertFocus(detail.target);
	}
	#unavailableReason(): string {
		if (this.#selectedKey === "main") return "Main session is running underneath; Esc restores the editor.";
		if (this.#selectedKey?.startsWith("GJC:")) {
			const child = this.#child();
			if (!child) return "Session target is unavailable; draft retained.";
			if (!("handle" in child)) {
				if (child.hostState === "offline") return "Host offline; read-only transcript retained.";
				if (child.hostState === "unavailable") return "Child history unavailable; controls are unavailable.";
				if (child.hostState === "closed") return "Host closed; transcript retained.";
				return "Missing owned handle; controls are unavailable.";
			}
			if (child.hostState === "closed") return "Host closed; transcript retained.";
			if (child.hostState === "closing") return "Host is closing; controls are unavailable.";
			if (child.hostState === "uncertain") return "Host state is uncertain; controls are unavailable.";
			if (!this.#service) return "Hosted controls are unavailable in this session.";
			if (!this.#detail) return "Transcript attachment is not ready; draft retained.";
			if (this.#detail.status === "Child attachment or run unavailable")
				return "Lost child attachment; draft retained.";
			if (!this.#detail.loaded) return "Waiting for target state; draft retained.";
			if (this.#detail.turnState === "Unavailable") return "Target state unavailable; draft retained.";
			return "";
		}
		const task = this.#task();
		if (!task) return "Session target is unavailable; draft retained.";
		switch (task.status) {
			case "paused":
				return "Paused Task cannot be steered; draft retained.";
			case "completed":
				return "Finished Task is read-only; draft retained.";
			case "failed":
				return "Failed Task is read-only; draft retained.";
			case "aborted":
				return "Cancelled Task is read-only; draft retained.";
			case "active":
				return this.#intervene ? "" : "Missing owned live handle; draft retained.";
		}
	}
	#pendingSteerNotice(pending: { turn: { clientRef: string } }, currentTurnRef?: string): string {
		const previousTurn = currentTurnRef !== undefined && pending.turn.clientRef !== currentTurnRef;
		return previousTurn
			? "Delivery unconfirmed; retry the same draft. Press Ctrl+X to abandon the previous-turn request."
			: "Delivery unconfirmed; retry the same draft. Press Ctrl+X to abandon.";
	}
	#unconfirmedNotice(detail?: HostedFocus): string {
		if (!detail) return "";
		if (detail.pendingPrompt()) return "Delivery unconfirmed; retry the same draft.";
		const pending = detail.pendingSteer();
		return pending ? this.#pendingSteerNotice(pending, detail.target.turn.clientRef) : "";
	}
	#hasPendingSteer(): boolean {
		const handle = this.#detail?.target.handle ?? this.#hostedHandle();
		const service = this.#service;
		if (!service || !handle) return false;
		return this.#detail?.pendingSteer() !== undefined || pendingSteerFor(service, handle) !== undefined;
	}
	#hostedHandle(): string | undefined {
		const child = this.#child();
		if (child && "handle" in child) return child.handle;
		return this.#selectedKey?.startsWith("GJC:") ? this.#selectedKey.slice("GJC:".length) : undefined;
	}
	#abandonPendingSteer(composing: boolean): boolean {
		const detail = this.#detail;
		const handle = detail?.target.handle ?? this.#hostedHandle();
		const service = this.#service;
		if (!service || !handle) return false;
		const abandoned = detail ? detail.abandonPendingSteer() : abandonPendingSteerFor(service, handle);
		if (!abandoned) return false;
		this.#notice = composing
			? "Unconfirmed steer abandoned; submit a new draft."
			: "Unconfirmed steer abandoned; draft retained for a new request.";
		this.#requestRender();
		return true;
	}
	async #send(text: string): Promise<void> {
		const task = this.#task();
		const recipient = this.#recipient;
		if (!text.trim() || this.#sending) return;
		if (!this.controlAllowed) {
			this.#notice = this.controlDisabledReason();
			if (this.#selectedKey) this.#drafts.set(this.#selectedKey, this.#composer.getValue());
			this.#requestRender();
			return;
		}
		this.#sending = true;
		this.#notice = "Sending… Navigation locked";
		this.#requestRender();
		try {
			if (recipient) {
				const { target } = recipient;
				const pendingPrompt = recipient.pendingPrompt();
				const pendingSteer = recipient.pendingSteer();
				if (pendingSteer) {
					if (pendingSteer.text !== text) throw new Error("Delivery unconfirmed; retry the original draft first.");
					if (recipient.running) this.#assertRecipient(recipient);
					else this.#assertPromptable(recipient);
					const status = await recipient.steer(text);
					this.#notice =
						status === "queued"
							? `Steer queued for ${target.sessionId}; takes effect at its next steering boundary.`
							: `Steer acknowledged for ${target.sessionId}.`;
				} else if (recipient.running && pendingPrompt) {
					if (pendingPrompt.text !== text)
						throw new Error("Delivery unconfirmed; retry the original draft first.");
					this.#assertRecipient(recipient);
					const turn = await recipient.prompt(text);
					this.#notice = `Prompt accepted for ${target.sessionId} · turn ${turn.clientRef}.`;
				} else if (recipient.running) {
					this.#assertRecipient(recipient);
					const status = await recipient.steer(text);
					this.#notice =
						status === "queued"
							? `Steer queued for ${target.sessionId}; takes effect at its next steering boundary.`
							: `Steer acknowledged for ${target.sessionId}.`;
				} else {
					this.#assertPromptable(recipient);
					const turn = await recipient.prompt(text, null);
					this.#notice = `Prompt accepted for ${target.sessionId} · turn ${turn.clientRef}.`;
				}
			} else {
				if (!this.#intervene || task?.status !== "active")
					throw new Error(this.#unavailableReason() || "Steering is unavailable in this session.");
				await this.#intervene(task.id, text);
				this.#notice = `Steer queued for ${task.id}; takes effect at its next steering boundary.`;
			}
			this.#recipient = undefined;
			this.#composer.clearSubmitted();
			this.#composing = false;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.#notice = message.includes("unconfirmed") ? "Delivery unconfirmed; retry the same draft." : message;
			if (this.#selectedKey) this.#drafts.set(this.#selectedKey, this.#composer.getValue());
		} finally {
			this.#sending = false;
			if (this.#selectedKey?.startsWith("GJC:")) this.#refreshCurrentSource({ preserveNotice: true });
			this.#requestRender();
		}
	}
	override render(width: number): string[] {
		const line = (text: string) => truncateToWidth(singleLine(Bun.stripANSI(text)), width);
		if (this.#rosterKey !== undefined) {
			const sessions = this.#rows();
			const selected = sessions.findIndex(row => row.key === this.#rosterKey);
			const start = Math.max(0, selected - 7);
			return [
				line(
					`Sessions [${sessions.filter(row => row.key !== "main").length}] — j/k:select  Enter:focus  Esc:${this.#backLabel}`,
				),
				...sessions
					.slice(start, start + 15)
					.map((row, index) => line(`${index + start === selected ? ">" : " "} ${row.text}`)),
				line(selected < 0 ? "Selection unavailable" : `${selected + 1}/${sessions.length} rows`),
			];
		}
		if (this.#selectedKey?.startsWith("GJC:") && !this.#detail) {
			const child = this.#child();
			const hasOfflineTranscript = child && "sessionFile" in child && typeof child.sessionFile === "string";
			if (!hasOfflineTranscript)
				return [
					child
						? `[GJC] [${child.hostState}] ${child.label} (${child.sessionId})`
						: `Session unavailable: ${this.#selectedKey}`,
					...(child
						? [`cwd: ${child.cwd}`, "Last recorded host state only. Transcript and controls unavailable."]
						: []),
					...(this.#notice ? [this.#notice] : []),
					...(this.#composing ? this.#renderComposer(width) : []),
					"[/]:cycle  s:sessions  Esc:roster",
				].map(line);
		}
		const lines = super.render(width);
		const footer: string[] = [];
		if (this.#notice) footer.push(line(this.#notice));
		if (this.#composing) footer.push(...this.#renderComposer(width));
		if (footer.length === 0) return lines;
		return [...lines.slice(0, Math.max(0, lines.length - footer.length)), ...footer];
	}

	hubHelp(): string {
		if (this.#composing) return this.hubHint();
		if (this.onRoster) return `Tab/Shift+Tab:tabs  j/k:select  Enter:focus  Esc:${this.#backLabel}  ?:close`;
		const action = !this.controlAllowed
			? "c:enable controls  "
			: this.composerMode === "prompt"
				? "i:prompt  "
				: this.composerMode === "steer"
					? "i:steer  "
					: "i:unavailable  ";
		const abandon = this.#hasPendingSteer() ? "  x:abandon  " : "";
		return `Tab/Shift+Tab:tabs  j/k:select  Enter:expand  PgUp/PgDn:page  g/G:top/bottom  y:copy  r:raw  ${action}${this.attachActionHint()}[/]:cycle  s:roster${abandon}  Esc:roster  ?:close`;
	}
	hubHint(width = 120): string {
		const abandon = this.#hasPendingSteer() ? "  Ctrl+X:abandon" : "";
		if (this.#composing)
			return `Enter:${this.#recipient && !this.#recipient.running ? "send prompt" : "queue steer"}  Esc:leave composer${abandon}`;
		if (this.onRoster) return `j/k:select  Enter:focus  Esc:${this.#backLabel}`;
		if (!this.#attachHintEnabled) {
			if (width < 76) return "j/k:sel Enter:open G:follow Esc:roster";
			const action = !this.controlAllowed
				? "c:controls  "
				: this.composerMode === "prompt"
					? "i:prompt  "
					: this.composerMode === "steer"
						? "i:steer  "
						: "";
			return `${action}j/k:select  Enter:expand  G:follow  Esc:roster`;
		}
		const action = !this.controlAllowed
			? "c:enable controls  "
			: this.composerMode === "prompt"
				? "i:prompt  "
				: this.composerMode === "steer"
					? "i:steer  "
					: "";
		return `${action}${this.attachActionHint()}j/k:select  Enter:expand  G:follow  [/]:cycle  s:roster  Esc:roster`;
	}
	#hubStyledHeader(left: string, right: string, width: number): string {
		const rightWidth = right ? visibleWidth(right) : 0;
		if (right && width > rightWidth + 4) {
			const clipped = truncateToWidth(left, width - rightWidth - 1);
			const gap = Math.max(1, width - visibleWidth(clipped) - rightWidth);
			return `${clipped}${" ".repeat(gap)}${right}`;
		}
		return truncateToWidth(left, width);
	}
	#hubRowLine(row: HubRow, selected: boolean, focused: boolean, width: number): string {
		const cursor = selected && focused ? theme.fg("accent", ">") : " ";
		const suffix =
			row.kind === "Main"
				? ""
				: ` [${row.kind}] [${row.state ?? "Unavailable"}]${row.kind === "GJC" && row.hostState === "open" && row.state === "Finished" ? " · open" : ""}`;
		const available = Math.max(1, width - 2 - visibleWidth(suffix));
		const label = truncateToWidth(singleLine(row.label), available);
		const styled = selected ? theme.fg("accent", label) : row.kind === "Main" ? theme.bold(label) : label;
		return `${cursor} ${styled}${theme.fg("dim", suffix)}`;
	}
	renderHubRoster(width: number, height: number, options: { focused?: boolean } = {}): string[] {
		const rows = this.#hubRows();
		const selectionKey = options.focused ? (this.#rosterKey ?? this.#selectedKey) : this.#selectedKey;
		let selected = rows.findIndex(row => row.key === selectionKey);
		if (selected < 0) selected = 0;
		const children = rows.filter(row => row.kind !== "Main");
		const capacity = Math.max(1, height - 2);
		const start = Math.max(0, Math.min(selected - Math.floor(capacity / 2), Math.max(0, rows.length - capacity)));
		const visible = rows.slice(start, start + capacity);
		const lines = [
			theme.bold(theme.fg("accent", `Sessions [${children.length}]`)),
			...visible.map((row, index) =>
				this.#hubRowLine(row, start + index === selected, options.focused !== false, width),
			),
			visible.length < capacity ? "" : "",
		];
		const taskCount = children.filter(row => row.kind === "Task").length;
		const gjcCount = children.filter(row => row.kind === "GJC").length;
		const baseFooter = `${children.length} children · Task ${taskCount} / GJC ${gjcCount}`;
		const hosted = this.#hostedStatus?.();
		const retainedNotice = hosted?.error
			? `Retained sessions unavailable: ${singleLine(hosted.error)}`
			: hosted?.loading
				? "Loading retained sessions…"
				: "";
		const footer =
			children.length === 0
				? retainedNotice || "No child sessions yet"
				: retainedNotice
					? `${children.length} children · ${retainedNotice}`
					: baseFooter;
		while (lines.length < Math.max(1, height - 1)) lines.push("");
		lines.push(truncateToWidth(theme.fg("dim", footer), width));
		return lines.slice(0, Math.max(1, height)).map(line => truncateToWidth(line, width));
	}
	#renderComposer(width: number): string[] {
		const editing = this.#composing && !this.#sending;
		this.#composer.focused = editing;
		const reason = !this.controlAllowed
			? this.controlDisabledReason()
			: this.#selectedKey === "main"
				? "Main session is running underneath; Esc restores the editor."
				: this.#unavailableReason();
		if (editing) {
			this.#composer.setTopBorder(theme.fg("accent", sanitizeText(this.composerLabel)));
			this.#composer.setPlaceholder(this.hubHint());
		} else if (reason) {
			this.#composer.setTopBorder(theme.fg("dim", sanitizeText(reason)));
			this.#composer.setPlaceholder("Read-only · draft retained");
		} else if (this.#rosterKey !== undefined) {
			this.#composer.setTopBorder(theme.fg("dim", "Preview"));
			this.#composer.setPlaceholder("Read-only · Enter to focus");
		} else {
			this.#composer.setTopBorder(theme.fg("accent", sanitizeText(this.composerLabel)));
			this.#composer.setPlaceholder(this.composerMode === "prompt" ? "i: prompt" : "i: steer");
		}
		return this.#composer.render(width);
	}
	#hubPreviewLines(key: string | undefined, width: number): string[] {
		const row = this.#hubRows().find(candidate => candidate.key === key);
		if (!row) return [theme.fg("dim", "Session unavailable.")];
		if (row.kind === "Main")
			return [
				theme.bold(singleLine(row.label)),
				theme.fg("dim", "Main remains running underneath; Esc restores the editor."),
			];
		const header = this.#hubStyledHeader(
			`${theme.bold(singleLine(row.label))} ${theme.fg("muted", `[${row.kind}]`)} ${theme.fg(row.state === "Error" ? "error" : "accent", `[${row.state}]`)}`,
			"",
			width,
		);
		const attachTarget = this.#attachTarget(key);
		return [
			header,
			...(row.cwd ? [truncateToWidth(theme.fg("dim", `cwd: ${singleLine(row.cwd)}`), width)] : []),
			...(attachTarget
				? [
						truncateToWidth(
							theme.fg(
								"dim",
								`attach from another terminal: ${singleLine(formatAttachCommandAffordance(attachTarget.command))}`,
							),
							width,
						),
					]
				: []),
			theme.fg("dim", "Enter:focus to open transcript"),
		];
	}
	renderHubDetail(
		width: number,
		height: number,
		options: { previewKey?: string; parentLabel?: string } = {},
	): string[] {
		this.#applyRosterPreview(options.previewKey);
		const key = this.#selectedKey;
		const row = key ? this.#hubRows().find(candidate => candidate.key === key) : undefined;
		if (!key || !row) {
			const fallback =
				key === "main" ? this.#hubPreviewLines("main", width) : [theme.fg("dim", "Session unavailable.")];
			return [...fallback, ...this.#renderComposer(width)]
				.slice(0, height)
				.map(line => truncateToWidth(line, width));
		}
		const isGjc = key.startsWith("GJC:");
		const isMain = row.kind === "Main";
		const parentLabel = options.parentLabel ?? this.mainLabel;
		if (isGjc && !this.#detail && !("sessionFile" in (this.#child() ?? {}))) {
			const child = this.#child();
			const composerLines = this.#renderComposer(width);
			if (!child) {
				return [
					truncateToWidth(theme.fg("error", `Session unavailable: ${sanitizeText(key)}`), width),
					...composerLines,
				]
					.slice(0, height)
					.map(line => truncateToWidth(line, width));
			}
			const state = row.state ?? hostedHubState(child.hostState);
			const noticeLines = this.#notice
				? wrapTextWithAnsi(sanitizeText(this.#notice), Math.max(1, width)).slice(0, 3)
				: [];
			return [
				this.#hubStyledHeader(
					`${theme.bold(singleLine(child.label))} ${theme.fg("muted", "[GJC]")} [${state}]`,
					"",
					width,
				),
				truncateToWidth(
					theme.fg("dim", `cwd: ${singleLine(child.cwd)}   parent: ${singleLine(parentLabel)}`),
					width,
				),
				theme.fg("dim", "Last recorded host state only. Transcript and controls unavailable."),
				...noticeLines,
				...composerLines,
			]
				.slice(0, height)
				.map(line => truncateToWidth(line, width));
		}
		const state: HubSessionState | undefined = row.state;
		const left = isMain
			? `${theme.bold(singleLine(row.label))} ${theme.fg("muted", "[Main]")}`
			: `${theme.bold(singleLine(row.label))} ${theme.fg("muted", `[${row.kind}]`)} ${theme.fg(state === "Error" ? "error" : "accent", `[${state ?? "Unavailable"}]`)}${isGjc && state === "Finished" && width >= 64 ? theme.fg("dim", " · prompt available") : ""}`;
		const follow = this.followingTail
			? theme.fg("accent", "FOLLOW")
			: this.#newOutput
				? theme.fg("warning", "G:follow")
				: "";
		const header = [this.#hubStyledHeader(left, follow, width)];
		if (isMain) {
			header.push(
				truncateToWidth(theme.fg("dim", "Main remains running underneath; Esc restores the editor."), width),
			);
		} else if (isGjc) {
			const child = this.#child();
			const cwd = this.#detail?.target.cwd ?? child?.cwd ?? row.cwd ?? "";
			header.push(
				truncateToWidth(
					`${theme.fg("muted", `cwd: ${singleLine(cwd)}`)}   ${theme.fg("dim", `parent: ${singleLine(parentLabel)}`)}`,
					width,
				),
			);
			const attachTarget = this.#attachTarget(key);
			if (attachTarget && height >= 5)
				header.push(
					truncateToWidth(
						theme.fg(
							"dim",
							`attach from another terminal: ${sanitizeText(formatAttachCommandAffordance(attachTarget.command))} (a:copy)`,
						),
						width,
					),
				);
			if (this.#detail?.status && this.#detail.status !== "Loading transcript…")
				header.push(truncateToWidth(theme.fg("dim", sanitizeText(this.#detail.status)), width));
			else if (!this.#detail)
				header.push(
					truncateToWidth(theme.fg("dim", "Read-only retained transcript · controls unavailable"), width),
				);
		} else {
			const task = this.#task();
			const info = [task?.agent, row.activity].filter(Boolean).join(" · ");
			if (info) header.push(truncateToWidth(theme.fg("dim", singleLine(info)), width));
		}
		if (this.#previewError && this.#cache) {
			header.push(
				truncateToWidth(
					theme.fg("error", `Transcript error: ${singleLine(this.#previewError).slice(0, 160)}`),
					width,
				),
			);
		}
		const noticeLines = this.#notice
			? wrapTextWithAnsi(sanitizeText(this.#notice), Math.max(1, width)).slice(0, 3)
			: [];
		const footerLines = this.#footerLines().map(text => truncateToWidth(singleLine(text), width));
		const composerLines = this.#renderComposer(width);
		const fixedRows = header.length + noticeLines.length + footerLines.length + composerLines.length + 1;
		const transcriptHeight = Math.max(1, height - fixedRows);
		const transcript = this.renderEmbedded(width, transcriptHeight, header.length + 1);
		const paddedTranscript = [
			...transcript.lines,
			...Array(Math.max(0, transcriptHeight - transcript.lines.length)).fill(""),
		];
		const rangeLine = transcript.range ? [theme.fg("dim", transcript.range)] : [];
		const lines = [...header, ...paddedTranscript, ...rangeLine, ...noticeLines, ...footerLines, ...composerLines];
		const total =
			header.length +
			transcriptHeight +
			rangeLine.length +
			noticeLines.length +
			footerLines.length +
			composerLines.length;
		while (lines.length < Math.min(height, total + Math.max(0, height - total))) lines.push("");
		return lines.slice(0, height).map(line => truncateToWidth(line, width));
	}

	refreshFromRegistry(): void {
		if (this.#composing && !this.#sending) {
			const reason = this.#unavailableReason();
			if (reason) {
				this.#composing = false;
				this.#recipient = undefined;
				this.#notice = reason;
				if (this.#selectedKey) this.#drafts.set(this.#selectedKey, this.#composer.getValue());
			}
		}
		this.#pollHostedStates();
		this.#refreshCurrentSource();
	}
	#refreshCurrentSource(options: { preserveNotice?: boolean } = {}): void {
		if (this.#sending) return;
		const child = this.#child();
		const pendingHandle = child && "handle" in child ? child.handle : this.#hostedHandle();
		const pendingSteer = this.#service && pendingHandle ? pendingSteerFor(this.#service, pendingHandle) : undefined;
		if (pendingSteer && (!options.preserveNotice || !this.#notice)) {
			const currentTurnRef = child && "turn" in child ? child.turn.clientRef : undefined;
			this.#notice = this.#pendingSteerNotice(pendingSteer, currentTurnRef);
		}
		if (this.#detail) {
			const sameTarget = Boolean(
				child &&
					"handle" in child &&
					child.hostState === "open" &&
					child.turn.clientRef === this.#detail.target.turn.clientRef,
			);
			if (sameTarget && this.#detail.active) return;
			if (sameTarget) {
				this.#detail.dispose();
				this.#detail = undefined;
			} else {
				const closedOutcome = isTerminalHubState(this.#detail.turnState) ? this.#detail.turnState : "Error";
				this.#detail.dispose();
				this.#detail.running = false;
				this.#detail.turnState = closedOutcome;
				this.#detail.status = "Child or run unavailable";
				if (!options.preserveNotice && (this.#composing || this.#composer.getValue().length > 0)) {
					const currentTurnRef = child && "turn" in child ? child.turn.clientRef : undefined;
					this.#notice = pendingSteer
						? this.#pendingSteerNotice(pendingSteer, currentTurnRef)
						: this.#unavailableReason() || "Child or run unavailable; draft retained.";
				}
				if (!this.#sending) {
					this.#composing = false;
					this.#recipient = undefined;
					if (this.#selectedKey) this.#drafts.set(this.#selectedKey, this.#composer.getValue());
				}
				if (child?.hostState !== "open" || this.#sending) {
					this.refresh(undefined, false);
					return;
				}
			}
		}
		if (child && !("handle" in child) && this.#selectedKey?.startsWith("GJC:")) {
			const sessionFile = "sessionFile" in child ? child.sessionFile : undefined;
			if (sessionFile) {
				if (this.#deferTranscriptLoad) {
					this.#requestDeferredLoad(sessionFile, undefined, this.#selectedKey ?? "");
					this.refreshWhenEntriesChanged(true);
					this.#trackOutput();
					return;
				}
				const preserve = this.#load(sessionFile);
				this.refresh(undefined, preserve);
				this.#trackOutput();
				return;
			}
			this.#invalidateDeferredLoad();
			this.#clearSource();
			this.refresh(undefined, false);
			this.#trackOutput();
			return;
		}
		if (child && "handle" in child && child.hostState === "open" && this.#service) {
			const view = this.#views.get(hostedKey(child));
			const previousRecipient = this.#recipient;
			let restored = false;
			this.refresh();
			const detail = new HostedFocus(this.#service, child, output => {
				if (output && !this.followingTail) this.#newOutput = true;
				if (this.#sending && this.#recipient && !this.#recipient.running)
					this.#notice = "Child finished; steer unavailable pending acknowledgement.";
				this.refresh();
				if (
					view &&
					!restored &&
					this.#detail?.messages.length &&
					(this.canRestoreView(view) || !this.#detail.hasContinuation)
				) {
					this.restoreView(view);
					restored = true;
				}
				this.#requestRender();
			});
			this.#detail = detail;
			if (previousRecipient && !previousRecipient.active) this.#recipient = detail;
			const pendingPrompt = detail.pendingPrompt();
			const pending = pendingPrompt?.text ?? detail.pendingSteerDraft();
			if (pending !== undefined && this.#composer.getValue() === "") this.#composer.setValue(pending);
			const unconfirmed = this.#unconfirmedNotice(detail);
			if (unconfirmed && (!options.preserveNotice || !this.#notice)) this.#notice = unconfirmed;
			detail.start();
			return;
		}
		if (this.#selectedKey?.startsWith("GJC:")) {
			this.#invalidateDeferredLoad();
			this.#clearSource();
			this.refresh(undefined, false);
			this.#trackOutput();
			return;
		}

		const session = this.#sessionForSource();
		if (!session?.sessionFile) {
			this.#invalidateDeferredLoad();
			this.#clearSource();
			this.refresh(undefined, false);
			this.#trackOutput();
			return;
		}
		const leafId = session.kind === "main" ? this.#renderOptions.getLeafId?.() : undefined;
		if (this.#deferTranscriptLoad) {
			this.#requestDeferredLoad(session.sessionFile, leafId, this.#selectedKey ?? "main");
			this.refreshWhenEntriesChanged(true);
			this.#trackOutput();
			return;
		}
		const preserveLayoutCache = this.#load(session.sessionFile, leafId);
		// Rich entries key layout variants by content version, so live updates can keep
		// cached history layouts while only changed live entries miss the cache.
		this.refresh(undefined, preserveLayoutCache);
		this.#trackOutput();
	}
	#trackOutput(): void {
		const key = this.#selectedKey;
		if (!key) return;
		const last = this.#entries().at(-1);
		if (!last && this.#previewLoading) return;
		const signature = last
			? { id: last.id, kind: last.kind, label: last.label ?? "", text: last.payload.text }
			: undefined;
		if (this.#lastEntrySignatures.has(key)) {
			const previous = this.#lastEntrySignatures.get(key);
			const changed =
				previous === undefined
					? signature !== undefined
					: signature === undefined ||
						previous.id !== signature.id ||
						previous.kind !== signature.kind ||
						previous.label !== signature.label ||
						previous.text !== signature.text;
			if (changed && !this.followingTail) this.#newOutput = true;
		}
		this.#lastEntrySignatures.set(key, signature);
	}
	override handleInput(keyData: string): void {
		if (this.#composing) {
			if (this.#sending) return;
			if (matchesKey(keyData, "ctrl+x") && this.#recipient?.pendingSteer()) {
				this.#abandonPendingSteer(true);
				return;
			}
			this.#composer.handleInput(keyData);
			return;
		}
		if (keyData === "G") this.#newOutput = false;
		if (this.#rosterKey !== undefined) {
			const sessions = this.#rows();
			const index = sessions.findIndex(row => row.key === this.#rosterKey);
			if (matchesKey(keyData, "escape")) this.#onDone();
			else if (matchesKey(keyData, "enter")) this.#focus(this.#rosterKey);
			else if (
				keyData === "g" ||
				keyData === "G" ||
				matchesKey(keyData, "pageUp") ||
				matchesKey(keyData, "pageDown")
			) {
				super.handleInput(keyData);
				if (keyData === "g" || matchesKey(keyData, "pageUp")) this.#maybeLoadOlderHistory();
			} else if (sessions.length) {
				const previous = this.#rosterKey;
				if (keyData === "j" || matchesKey(keyData, "down"))
					this.#rosterKey = sessions[(index + 1) % sessions.length].key;
				if (keyData === "k" || matchesKey(keyData, "up"))
					this.#rosterKey = sessions[(Math.max(index, 0) + sessions.length - 1) % sessions.length].key;
				if (this.#rosterKey !== previous) this.#scheduleRosterPreview();
			}
			return;
		}
		if (keyData === "s" || (this.#startOnRoster && matchesKey(keyData, "escape"))) {
			this.#rosterKey = this.#startOnRoster ? (this.#selectedKey ?? this.#rows()[0]?.key) : this.#rows()[0]?.key;
			return;
		}
		if (keyData === "i") {
			if (!this.controlAllowed) {
				this.#notice = this.controlDisabledReason();
				if (this.#selectedKey) this.#drafts.set(this.#selectedKey, this.#composer.getValue());
				this.#requestRender();
				return;
			}
			const reason = this.#unavailableReason();
			if (reason) {
				const unconfirmed = this.#unconfirmedNotice(this.#detail);
				this.#notice = unconfirmed ? `${unconfirmed} ${reason}` : reason;
				if (this.#selectedKey) this.#drafts.set(this.#selectedKey, this.#composer.getValue());
				return;
			}
			if (this.#detail) {
				try {
					if (this.#detail.running) this.#assertRecipient(this.#detail);
					else this.#assertPromptable(this.#detail);
				} catch {
					this.#notice = "Target unavailable; draft retained.";
					return;
				}
				this.#recipient = this.#detail;
			} else if (this.#task()?.status !== "active" || !this.#intervene) {
				this.#notice = reason || "Steering is unavailable in this session.";
				return;
			}
			this.#composing = true;
			this.#notice = this.#unconfirmedNotice(this.#recipient);
			return;
		}
		if (
			(keyData === "x" || matchesKey(keyData, "ctrl+x")) &&
			this.#selectedKey?.startsWith("GJC:") &&
			this.#abandonPendingSteer(false)
		)
			return;
		if (this.#observeKeys.some(key => matchesKey(keyData, key))) {
			this.#onDone();
			return;
		}
		if (keyData === "]" || matchesKey(keyData, "right") || matchesKey(keyData, "tab")) {
			this.#cycle(1);
			return;
		}
		if (keyData === "[" || matchesKey(keyData, "left") || matchesKey(keyData, "shift+tab")) {
			this.#cycle(-1);
			return;
		}
		if (keyData === "a" && this.#attachHintEnabled) {
			const target = this.#attachTarget();
			if (target) {
				this.#copyAttachCommand(target.hostState, target.command);
				return;
			}
			const key = this.#selectedKey;
			if (key?.startsWith("GJC:")) {
				const child = (this.#hosted?.() ?? []).find(row => hostedKey(row) === key);
				if (child && !isAttachAvailable(child.hostState)) {
					this.#notice = `Attach command unavailable for a ${child.hostState} child session.`;
					this.#requestRender();
					return;
				}
			}
		}
		if (keyData === "G") this.#newOutput = false;
		if (this.#selectedKey?.startsWith("GJC:") && matchesKey(keyData, "escape")) {
			this.#rosterKey = this.#selectedKey;
			return;
		}
		super.handleInput(keyData);
		if (keyData === "g" || matchesKey(keyData, "pageUp") || keyData === "k" || matchesKey(keyData, "up"))
			this.#maybeLoadOlderHistory();
	}
	#defaultChildKey(): string | undefined {
		const task = this.#registry.getSessions().find(session => session.kind === "subagent");
		if (task) return `Task:${task.id}`;
		const hosted = this.#hosted?.()[0];
		return hosted ? hostedKey(hosted) : undefined;
	}
	#mostRecent(): ObservableSession | undefined {
		const all = this.#registry.getSessions().filter(session => session.kind === "subagent");
		return (
			all.filter(session => session.status === "active").sort((a, b) => b.lastUpdate - a.lastUpdate)[0] ??
			all.sort((a, b) => b.lastUpdate - a.lastUpdate)[0]
		);
	}
	#cycle(direction: 1 | -1): void {
		const rows = this.#rows().filter(row => row.key !== "main");
		const current = rows.findIndex(row => row.key === this.#selectedKey);
		if (!rows.length || (rows.length === 1 && current === 0)) return;
		this.#focus(
			rows[current < 0 ? (direction === 1 ? 0 : rows.length - 1) : (current + direction + rows.length) % rows.length]
				.key,
		);
	}
	#entrySettlementSignature(): string {
		const detail = this.#detail;
		if (detail) return `detail:${isTerminalHubState(detail.turnState)}:${detail.turnState}`;
		const session = this.#sessionForSource();
		if (!session) return "";
		const yieldItems = session.progress?.extractedToolData?.yield as
			| Array<{ data?: unknown; status?: string; error?: string }>
			| undefined;
		const last = Array.isArray(yieldItems) ? yieldItems.at(-1) : undefined;
		let lastSignature = "";
		if (last && typeof last === "object") {
			let cached = this.#settlementSigCache.get(last);
			if (cached === undefined) {
				try {
					cached = JSON.stringify(last) ?? "null";
				} catch {
					cached = "?";
				}
				this.#settlementSigCache.set(last, cached);
			}
			lastSignature = cached;
		} else {
			try {
				lastSignature = JSON.stringify(last ?? null);
			} catch {
				lastSignature = "?";
			}
		}
		return `${isTerminalHubState(taskHubState(session.status))}:${session.status}:${lastSignature}`;
	}
	#invalidateEntryRender(entryId: string | undefined): void {
		if (this.#disposed) return;
		const ids = entryId
			? this.#richEntries
					.filter(entry => entry.id === entryId || entry.id.startsWith(`${entryId}:`))
					.map(entry => entry.id)
			: [];
		this.invalidateLayoutEntries(ids.length > 0 ? ids : this.#richEntries.map(entry => entry.id));
		if (this.#buildingEntries) {
			this.#entryRenderPending = true;
			return;
		}
		this.refresh(undefined, true);
		this.#requestRender();
	}
	#queueEntryRender(): void {
		if (this.#disposed || this.#entryRenderQueued) return;
		this.#entryRenderQueued = true;
		queueMicrotask(() => {
			this.#entryRenderQueued = false;
			if (this.#disposed || !this.#entryRenderPending) return;
			this.#entryRenderPending = false;
			this.#requestRender();
		});
	}
	#disposeComponents(components: readonly Component[]): void {
		for (const component of components) {
			(component as Component & { dispose?: () => void }).dispose?.();
		}
	}
	#disposeRichPrefix(prefix: RichPrefixCache | undefined): void {
		if (!prefix) return;
		this.#disposeComponents(prefix.components);
		this.#disposeComponents(prefix.summaryComponents);
	}
	#clearRichEntries(): void {
		this.#disposeRichPrefix(this.#richPrefix);
		this.#disposeComponents(this.#richSuffix?.components ?? []);
		this.#richPrefix = undefined;
		this.#richSuffix = undefined;
		this.#richEntries = [];
		this.#richSource = undefined;
		this.#richLiveMessage = undefined;
		this.#richLiveMessageSig = "";
		this.#richLiveSig = "";
		this.#richSettlementSig = "";
	}
	#liveMessageSignature(message: AssistantMessage | undefined): string {
		if (!message) return "";
		const hash = crypto.createHash("sha1");
		hash.update(`${message.timestamp}:${message.stopReason ?? ""}:${message.errorMessage ?? ""}\u0000`);
		for (const part of message.content) {
			hash.update(part.type);
			hash.update("\u0000");
			if (part.type === "text") hash.update(part.text);
			else if (part.type === "thinking") hash.update(part.thinking);
			else if (part.type === "toolCall") {
				hash.update(part.id);
				hash.update("\u0000");
				hash.update(part.name);
				hash.update("\u0000");
				try {
					hash.update(JSON.stringify(part.arguments));
				} catch {
					hash.update("?");
				}
			}
			hash.update("\u0000");
		}
		return hash.digest("hex");
	}
	#liveToolResultSignature(result: ToolResultMessage): string {
		const cached = this.#liveToolResultSigCache.get(result);
		if (cached !== undefined) return cached;
		let details = "";
		if (result.details !== undefined) {
			try {
				details = JSON.stringify(result.details) ?? "";
			} catch {
				details = "?";
			}
		}
		const signature = `${result.timestamp}:${result.isError ? 1 : 0}:${result.content
			.map(part => (part.type === "text" ? part.text : `[${part.type}]`))
			.join("\n")}:${details}`;
		this.#liveToolResultSigCache.set(result, signature);
		return signature;
	}
	#liveToolsSignature(liveTools: ObservableSession["liveTools"]): string {
		if (!liveTools?.size) return "";
		let joined = "";
		for (const [id, tool] of liveTools.entries()) {
			let args = "";
			try {
				args = JSON.stringify(tool.call.arguments);
			} catch {
				args = "?";
			}
			const result = tool.result ? this.#liveToolResultSignature(tool.result) : "";
			const part = `${id}:${tool.call.name}:${args}:${result}`;
			joined = joined ? `${joined}|${part}` : part;
		}
		return joined;
	}
	#transcriptHost(): TranscriptRenderHost {
		const options = this.#renderOptions;
		const selectedSession = this.#sessionForSource();
		const child = this.#selectedKey?.startsWith("GJC:") ? this.#child() : undefined;
		const cwdOption = options.cwd;
		const cwd =
			child && "cwd" in child
				? child.cwd
				: typeof cwdOption === "function"
					? cwdOption()
					: (cwdOption ?? getProjectDir());
		const fallbackUi: TranscriptRenderUi = {
			requestRender: () => {},
			requestLayoutRender: () => {},
			getLiveTranscriptRowBudget: () => 2048,
		};
		const detail = this.#detail;
		const terminal = detail
			? isTerminalHubState(detail.turnState)
			: selectedSession
				? isTerminalHubState(taskHubState(selectedSession.status))
				: false;
		return {
			ui: options.ui ?? fallbackUi,
			cwd,
			hideThinkingBlock:
				options.hideThinkingBlock ?? optionalSetting(() => settings.get("hideThinkingBlock"), false),
			toolOutputExpanded: options.toolOutputExpanded ?? false,
			showImages: options.showImages ?? optionalSetting(() => settings.get("terminal.showImages"), true),
			readToolResultPreview:
				options.readToolResultPreview ?? optionalSetting(() => settings.get("read.toolResultPreview"), false),
			editFuzzyThreshold:
				options.editFuzzyThreshold ?? optionalSetting(() => settings.get("edit.fuzzyThreshold"), 0.95),
			editAllowFuzzy: options.editAllowFuzzy ?? optionalSetting(() => settings.get("edit.fuzzyMatch"), true),
			observerShortcut: options.observerShortcut,
			parentAgentId: options.parentAgentId,
			terminal,
			requestEntryRender: entryId => this.#invalidateEntryRender(entryId),
			getToolByName: options.getToolByName ?? (() => undefined),
			getMessageRenderer: options.getMessageRenderer,
			settleToolCall: call => this.#settledToolCall(call, terminal),
		};
	}
	#settledToolCall(call: ToolCall, terminal: boolean): ToolResultMessage | undefined {
		if (!terminal || call.name !== "yield") return undefined;
		let status: "success" | "aborted" | "error" = "success";
		let error: string | undefined;
		let data: unknown;
		if (this.#detail) {
			const state = this.#detail.turnState;
			if (state === "Error") {
				status = "error";
				error = "Subagent failed";
			}
		} else {
			const session = this.#task();
			const yieldItems = session?.progress?.extractedToolData?.yield as
				| Array<{ data?: unknown; status?: string; error?: string }>
				| undefined;
			const last = Array.isArray(yieldItems) ? yieldItems.at(-1) : undefined;
			data = last?.data;
			if (last?.status === "aborted") {
				status = "aborted";
				error = last.error ?? "Aborted";
			} else if (last?.status && last.status !== "success") {
				status = "error";
				error = last.error ?? `Yield ${last.status}`;
			} else if (session?.status === "failed") {
				status = "error";
				error = "Subagent failed";
			} else if (session?.status === "aborted") {
				status = "aborted";
				error = "Subagent aborted";
			}
		}
		const text =
			status === "success"
				? "Result submitted."
				: `Task ${status === "aborted" ? "aborted" : "failed"}: ${error ?? "No result"}`;
		return {
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text }],
			details: { data, status, error },
			isError: status !== "success",
			timestamp: Date.now(),
		};
	}
	#blockExpandable(block: TranscriptBuildBlock): boolean {
		return block.components.some(
			component =>
				component instanceof AssistantMessageComponent ||
				typeof (component as { setExpanded?: unknown }).setExpanded === "function",
		);
	}
	#applyBlockExpanded(block: TranscriptBuildBlock, expanded: boolean): void {
		for (const component of block.components) {
			if (component instanceof AssistantMessageComponent) {
				component.setHideThinkingBlock(!expanded);
				component.invalidate();
			} else if (typeof (component as { setExpanded?: unknown }).setExpanded === "function") {
				(component as unknown as { setExpanded: (value: boolean) => void }).setExpanded(expanded);
			}
		}
	}
	#blockVersion(block: TranscriptBuildBlock): string {
		const hash = crypto.createHash("sha1");
		hash.update(block.kind);
		hash.update("\u0000");
		hash.update(block.copyText);
		hash.update("\u0000");
		hash.update(block.rawText);
		hash.update("\u0000");
		hash.update(String(block.components.length));
		for (const component of block.components) {
			if (component instanceof AssistantMessageComponent) {
				hash.update("\u0000");
				hash.update("assistant-image:");
				hash.update(component.imageRevision);
			}
			const revision = (component as { revision?: unknown }).revision;
			if (typeof revision === "number") {
				hash.update("\u0000");
				hash.update("revision:");
				hash.update(String(revision));
			}
		}
		return hash.digest("hex");
	}
	#richEntryFromBlock(block: TranscriptBuildBlock, index: number): TranscriptViewerEntry {
		const baseId = block.primaryEntryId ?? block.entryId ?? `block:${index}`;
		const expandable = this.#blockExpandable(block);
		const explicitlyExpanded = this.#expandedBlocks.has(baseId);
		const explicitlyCollapsed = this.#collapsedBlocks.has(baseId);
		if (explicitlyExpanded) this.#applyBlockExpanded(block, true);
		else if (explicitlyCollapsed) this.#applyBlockExpanded(block, false);
		const toolOutputExpanded = this.#renderOptions.toolOutputExpanded ?? false;
		const hideThinkingBlock =
			this.#renderOptions.hideThinkingBlock ?? optionalSetting(() => settings.get("hideThinkingBlock"), false);
		let defaultExpanded = block.components.some(component => {
			if (component instanceof AssistantMessageComponent) return !hideThinkingBlock;
			return typeof (component as { setExpanded?: unknown }).setExpanded === "function" && toolOutputExpanded;
		});
		if (explicitlyExpanded) defaultExpanded = true;
		else if (explicitlyCollapsed) defaultExpanded = false;
		return {
			id: baseId,
			kind: block.kind,
			label: block.kind,
			payload: { text: block.copyText, metadata: { kind: block.kind }, source: block.message },
			copyable: true,
			foldable: expandable,
			rawViewable: false,
			defaultExpanded,
			renderMainVersion: this.#blockVersion(block),
			renderMainLines: width => block.components.flatMap(component => component.render(width)),
			toggleExpanded: expandable
				? expanded => {
						if (expanded) {
							this.#expandedBlocks.add(baseId);
							this.#collapsedBlocks.delete(baseId);
						} else {
							this.#expandedBlocks.delete(baseId);
							this.#collapsedBlocks.add(baseId);
						}
						this.#applyBlockExpanded(block, expanded);
					}
				: undefined,
		};
	}
	#buildRichPrefix(
		sourceEntries: readonly SessionMessageEntry[],
		host: TranscriptRenderHost,
		hostKey: string,
	): RichPrefixCache {
		recordPathCounter("richPrefixBuilds");
		const nonSummary: RichSourceMessage[] = [];
		const summaries: RichSourceMessage[] = [];
		const knownCalls = new Set<string>();
		const knownResults = new Set<string>();
		const sourceRunningResults = new Set<string>();
		for (const entry of sourceEntries) {
			const record = { message: entry.message, entryId: entry.id };
			const message = entry.message;
			if (message.role === "assistant") {
				for (const part of message.content) if (part.type === "toolCall") knownCalls.add(part.id);
			} else if (message.role === "toolResult") {
				knownResults.add(message.toolCallId);
				if (isRunningBackgroundResult(message)) sourceRunningResults.add(message.toolCallId);
			}
			if (message.role === "compactionSummary") summaries.push(record);
			else nonSummary.push(record);
		}
		const cut = richClosedPrefixCut(nonSummary);
		const prefixMessages = nonSummary.slice(0, cut);
		const ircObservationPresence = new IrcObservationPresence();
		const prefixResult = buildTranscriptComponents(
			prefixMessages.map(entry => entry.message),
			{ ...host, ircObservationPresence },
			{ entryIds: prefixMessages.map(entry => entry.entryId), history: true },
		);
		const summaryResult = buildTranscriptComponents(
			summaries.map(entry => entry.message),
			host,
			{ entryIds: summaries.map(entry => entry.entryId), history: true },
		);
		return {
			source: sourceEntries,
			sourceLength: sourceEntries.length,
			hostKey,
			ircObservationPresence,
			nonSummary,
			summaries,
			knownCalls,
			knownResults,
			sourceRunningResults,
			cut,
			blockCount: prefixResult.blocks.length,
			components: prefixResult.components,
			entries: prefixResult.blocks.map((block, index) => this.#richEntryFromBlock(block, index)),
			summaryComponents: summaryResult.components,
			summaryBlocks: summaryResult.blocks,
			summaryEntries: summaryResult.blocks.map((block, index) =>
				this.#richEntryFromBlock(block, prefixResult.blocks.length + index),
			),
		};
	}
	#extendRichPrefix(
		prefix: RichPrefixCache,
		sourceEntries: readonly SessionMessageEntry[],
		host: TranscriptRenderHost,
	): void {
		const start = prefix.sourceLength;
		const appendedNonSummary: RichSourceMessage[] = [];
		const appendedSummaries: RichSourceMessage[] = [];
		for (let index = start; index < sourceEntries.length; index++) {
			const entry = sourceEntries[index]!;
			const record = { message: entry.message, entryId: entry.id };
			const message = entry.message;
			if (message.role === "assistant") {
				for (const part of message.content) if (part.type === "toolCall") prefix.knownCalls.add(part.id);
			} else if (message.role === "toolResult") {
				prefix.knownResults.add(message.toolCallId);
				if (isRunningBackgroundResult(message)) prefix.sourceRunningResults.add(message.toolCallId);
			}
			if (message.role === "compactionSummary") appendedSummaries.push(record);
			else appendedNonSummary.push(record);
		}
		for (const record of appendedNonSummary) prefix.nonSummary.push(record);
		for (const record of appendedSummaries) prefix.summaries.push(record);
		const previousCut = prefix.cut;
		const cut = appendedNonSummary.length > 0 ? richClosedPrefixCut(prefix.nonSummary) : previousCut;
		const extensionMessages = cut > previousCut ? prefix.nonSummary.slice(previousCut, cut) : [];
		if (extensionMessages.length > 0) {
			const extensionResult = buildTranscriptComponents(
				extensionMessages.map(entry => entry.message),
				{ ...host, ircObservationPresence: prefix.ircObservationPresence },
				{ entryIds: extensionMessages.map(entry => entry.entryId), history: true },
			);
			const blockOffset = prefix.blockCount;
			prefix.components.push(...extensionResult.components);
			prefix.entries.push(
				...extensionResult.blocks.map((block, index) => this.#richEntryFromBlock(block, blockOffset + index)),
			);
			prefix.blockCount += extensionResult.blocks.length;
		}
		prefix.cut = cut;
		if (appendedSummaries.length > 0) {
			this.#disposeComponents(prefix.summaryComponents);
			const summaryResult = buildTranscriptComponents(
				prefix.summaries.map(entry => entry.message),
				host,
				{ entryIds: prefix.summaries.map(entry => entry.entryId), history: true },
			);
			prefix.summaryComponents = summaryResult.components;
			prefix.summaryBlocks = summaryResult.blocks;
			prefix.summaryEntries = prefix.summaryBlocks.map((block, index) =>
				this.#richEntryFromBlock(block, prefix.blockCount + index),
			);
		}
		prefix.source = sourceEntries;
		prefix.sourceLength = sourceEntries.length;
		if (this.#richSuffix) {
			this.#disposeComponents(this.#richSuffix.components);
			this.#richSuffix = undefined;
		}
		recordPathCounter("richPrefixExtensions");
	}
	#entries(): readonly TranscriptViewerEntry[] {
		const session = this.#detail?.live ?? this.#sessionForSource();
		const sourceEntries = this.#detail ? this.#detail.messages : (this.#cache?.entries ?? EMPTY_SESSION_ENTRIES);
		const liveMessage = session?.liveMessage;
		const liveTools = session?.liveTools;
		const liveMessageSig = this.#liveMessageSignature(liveMessage);
		const liveSig = this.#liveToolsSignature(liveTools);
		const settlementSig = this.#entrySettlementSignature();
		if (this.#richSettlementSig !== settlementSig) {
			// Settlement only affects pending tools at the tail; the closed prefix never calls settleToolCall.
			const pendingEntryIds = this.#richSuffix?.entries.map(entry => entry.id) ?? [];
			if (pendingEntryIds.length > 0) this.invalidateLayoutEntries(pendingEntryIds);
		}
		if (
			this.#richSource === sourceEntries &&
			this.#richLiveMessage === liveMessage &&
			this.#richLiveMessageSig === liveMessageSig &&
			this.#richLiveSig === liveSig &&
			this.#richSettlementSig === settlementSig
		) {
			return this.#richEntries;
		}

		this.#buildingEntries = true;
		try {
			return this.#buildEntries(sourceEntries, liveMessage, liveTools, liveMessageSig, liveSig, settlementSig);
		} finally {
			this.#buildingEntries = false;
			if (this.#entryRenderPending) this.#queueEntryRender();
		}
	}
	#buildEntries(
		sourceEntries: readonly SessionMessageEntry[],
		liveMessage: AssistantMessage | undefined,
		liveTools: ObservableSession["liveTools"],
		liveMessageSig: string,
		liveSig: string,
		settlementSig: string,
	): readonly TranscriptViewerEntry[] {
		recordPathCounter("entriesRecomputes");
		const host = this.#transcriptHost();
		const hostKey = richHostKey(host);
		const extensionBase = ENTRY_EXTENSION_BASE.get(sourceEntries)?.deref();
		const reusablePrefix =
			this.#richPrefix &&
			this.#richPrefix.hostKey === hostKey &&
			((this.#richPrefix.source === sourceEntries && this.#richPrefix.sourceLength === sourceEntries.length) ||
				(this.#richPrefix.source === extensionBase && this.#richPrefix.sourceLength === extensionBase.length))
				? this.#richPrefix
				: undefined;
		if (!reusablePrefix) {
			this.#disposeRichPrefix(this.#richPrefix);
			this.#richPrefix = this.#buildRichPrefix(sourceEntries, host, hostKey);
		} else if (reusablePrefix.source !== sourceEntries) {
			this.#extendRichPrefix(reusablePrefix, sourceEntries, host);
		}
		ENTRY_EXTENSION_BASE.delete(sourceEntries);
		const prefix = this.#richPrefix!;

		const liveMessageAppended = liveMessage !== undefined && sourceEntries.at(-1)?.message !== liveMessage;
		const sourceRunningResults = prefix.sourceRunningResults;
		const localKnownCalls = new Set<string>();
		const localKnownResults = new Set<string>();
		const hasKnownCall = (id: string): boolean => localKnownCalls.has(id) || prefix.knownCalls.has(id);
		const hasKnownResult = (id: string): boolean => localKnownResults.has(id) || prefix.knownResults.has(id);
		const recordKnown = (message: AgentMessage): void => {
			if (message.role === "assistant") {
				for (const part of message.content) if (part.type === "toolCall") localKnownCalls.add(part.id);
			} else if (message.role === "toolResult") localKnownResults.add(message.toolCallId);
		};
		if (liveMessageAppended && liveMessage) recordKnown(liveMessage);

		const partialToolResultIds = new Set<string>();
		const liveResultsByCallId = new Map<string, ToolResultMessage>();
		const liveToolEntries: {
			callId: string;
			call: ToolCall;
			result?: ToolResultMessage;
			needsSynthetic: boolean;
			appendResult: boolean;
		}[] = [];
		const liveToolKeyParts: string[] = [];
		for (const [callId, tool] of liveTools?.entries() ?? []) {
			const needsSynthetic = !hasKnownCall(callId);
			if (needsSynthetic) localKnownCalls.add(callId);
			const normalizedResult = tool.result ? normalizeLiveToolResult(tool.result) : undefined;
			const substitutesRunning = normalizedResult !== undefined && sourceRunningResults.has(callId);
			const appendResult = normalizedResult !== undefined && !substitutesRunning && !hasKnownResult(callId);
			if (appendResult) localKnownResults.add(callId);
			const effectiveResult = substitutesRunning || appendResult ? normalizedResult : undefined;
			if (effectiveResult) {
				liveResultsByCallId.set(callId, effectiveResult);
				if (isPartialLiveToolResult(effectiveResult)) partialToolResultIds.add(callId);
			}
			liveToolKeyParts.push(
				`${callId}\u0000${tool.call.name}\u0000${stableToolCallArgs(tool.call)}\u0000${needsSynthetic ? 1 : 0}\u0000${substitutesRunning ? 1 : 0}\u0000${appendResult ? 1 : 0}\u0000${effectiveResult ? 1 : 0}`,
			);
			liveToolEntries.push({
				callId,
				call: tool.call,
				result: effectiveResult,
				needsSynthetic,
				appendResult,
			});
		}
		const liveToolKey = liveToolKeyParts.join("|");
		const liveMessageKey = liveMessageAppended ? liveMessageSig : "";

		const suffixMessages: AgentMessage[] = [];
		const suffixEntryIds: (string | undefined)[] = [];
		for (const entry of prefix.nonSummary.slice(prefix.cut)) {
			const message = entry.message;
			const substitute =
				message.role === "toolResult" && sourceRunningResults.has(message.toolCallId)
					? liveResultsByCallId.get(message.toolCallId)
					: undefined;
			suffixMessages.push(substitute ?? message);
			suffixEntryIds.push(entry.entryId);
		}
		const liveId = `live:${this.#detail?.target.sessionId ?? this.#task()?.id ?? "session"}`;
		if (liveMessageAppended && liveMessage) {
			suffixMessages.push(liveMessage);
			suffixEntryIds.push(liveId);
		}
		for (const entry of liveToolEntries) {
			if (entry.needsSynthetic) {
				const synthetic = {
					role: "assistant",
					content: [entry.call],
					api: "unknown",
					provider: "unknown",
					model: "",
					timestamp: Date.now(),
					stopReason: "toolUse",
				} as unknown as AssistantMessage;
				suffixMessages.push(synthetic);
				suffixEntryIds.push(undefined);
			}
			if (entry.appendResult && entry.result) {
				suffixMessages.push(entry.result);
				suffixEntryIds.push(undefined);
			}
		}

		const cachedSuffix = this.#richSuffix;
		const reusableSuffix =
			cachedSuffix !== undefined &&
			cachedSuffix.prefix === prefix &&
			cachedSuffix.liveMessageKey === liveMessageKey &&
			cachedSuffix.liveToolKey === liveToolKey &&
			cachedSuffix.settlementSig === settlementSig &&
			liveToolEntries.every(entry => entry.result === undefined || cachedSuffix.pending.has(entry.callId));

		let suffixEntries: TranscriptViewerEntry[];
		let suffixBlockCount: number;
		if (reusableSuffix && cachedSuffix) {
			for (const entry of liveToolEntries) {
				if (!entry.result) continue;
				const pending = cachedSuffix.pending.get(entry.callId)!;
				pending.component.updateResult(entry.result, isPartialLiveToolResult(entry.result), entry.callId);
				pending.block.copyText = rawToolResultText(entry.result);
				const previousEntry = cachedSuffix.entries[pending.blockIndex];
				if (previousEntry) this.invalidateLayoutEntries([previousEntry.id]);
				cachedSuffix.entries[pending.blockIndex] = this.#richEntryFromBlock(
					pending.block,
					prefix.blockCount + pending.blockIndex,
				);
			}
			suffixEntries = cachedSuffix.entries;
			suffixBlockCount = cachedSuffix.blockCount;
		} else {
			recordPathCounter("richSuffixBuilds");
			this.#disposeComponents(this.#richSuffix?.components ?? []);
			const capturedPending = new Map<string, Component & ToolExecutionHandle>();
			const suffixHost: TranscriptRenderHost = {
				...host,
				onPendingTool: (callId, component) => {
					capturedPending.set(callId, component);
					host.onPendingTool?.(callId, component);
				},
			};
			const suffixResult = buildTranscriptComponents(suffixMessages, suffixHost, {
				entryIds: suffixEntryIds,
				history: true,
				partialToolResultIds: partialToolResultIds.size > 0 ? partialToolResultIds : undefined,
			});
			suffixEntries = suffixResult.blocks.map((block, index) =>
				this.#richEntryFromBlock(block, prefix.blockCount + index),
			);
			suffixBlockCount = suffixResult.blocks.length;
			const pending = new Map<string, RichSuffixPending>();
			for (const [callId, component] of capturedPending) {
				const blockIndex = suffixResult.blocks.findIndex(block => block.components.includes(component));
				const block = blockIndex < 0 ? undefined : suffixResult.blocks[blockIndex];
				if (!block) continue;
				pending.set(callId, { component, block, blockIndex });
			}
			this.#richSuffix = {
				prefix,
				liveMessageKey,
				liveToolKey,
				settlementSig,
				blockCount: suffixResult.blocks.length,
				components: suffixResult.components,
				entries: suffixEntries,
				pending,
			};
		}
		const summaryEntries =
			prefix.summaryEntries.length === prefix.summaryBlocks.length &&
			(suffixBlockCount === 0 ||
				prefix.summaryBlocks.every(block => block.primaryEntryId !== undefined || block.entryId !== undefined))
				? prefix.summaryEntries
				: prefix.summaryBlocks.map((block, index) =>
						this.#richEntryFromBlock(block, prefix.blockCount + suffixBlockCount + index),
					);
		this.#richEntries = [...prefix.entries, ...suffixEntries, ...summaryEntries];
		this.#richSource = sourceEntries;
		this.#richLiveMessage = liveMessage;
		this.#richLiveMessageSig = liveMessageSig;
		this.#richLiveSig = liveSig;
		this.#richSettlementSig = settlementSig;
		return this.#richEntries;
	}
	#headerLines(): string[] {
		if (this.#detail) {
			const child = this.#detail.target;
			return [
				`[GJC] [${this.#child()?.hostState ?? "unavailable"}] ${child.label} (${child.sessionId})`,
				`${this.#detail.status} · cwd: ${child.cwd}`,
			].map(text => sanitizeDisplayLine(text).replace(/\t/g, " "));
		}
		if (this.#selectedKey?.startsWith("GJC:")) {
			const child = this.#child();
			if (child && !("handle" in child)) {
				const hasTranscript = "sessionFile" in child && typeof child.sessionFile === "string";
				return [
					`[GJC] [${child.hostState}] ${child.label} (${child.sessionId})`,
					`${hasTranscript ? "Read-only retained transcript" : "Child history unavailable"} · cwd: ${child.cwd}`,
				].map(text => Bun.stripANSI(text).replace(/[\r\n\t]/g, " "));
			}
		}

		const session = this.#sessionForSource();
		if (!session) return [theme.fg("dim", "Session no longer available.")];
		const rows = this.#rows().filter(row => row.key !== "main");
		const position =
			session.kind !== "main" && rows.length > 1
				? theme.fg("dim", ` (${rows.findIndex(row => row.key === this.#selectedKey) + 1}/${rows.length})`)
				: "";
		const color = session.status === "active" ? "success" : session.status === "failed" ? "error" : "dim";
		const model = this.#cache?.model ? theme.fg("muted", ` · ${this.#cache.model}`) : "";
		return [
			session.kind === "main"
				? `${theme.bold(session.label)} ${theme.fg("muted", "[Main]")}${model}`
				: `${theme.bold(session.label)} ${theme.fg(color, `[${session.status}]`)}${session.agent ? theme.fg("dim", ` ${session.agent}`) : ""}${position}${model}`,
		];
	}
	#footerLines(): string[] {
		if (this.#newOutput) return ["New output — G to follow"];
		const session = this.#task();
		const progress = session?.progress;
		if (!progress) return [];
		const stats: string[] = [];
		if (progress.toolCount > 0) stats.push(`${formatNumber(progress.toolCount)} tools`);
		if (progress.contextTokens && progress.contextTokens > 0) {
			stats.push(
				progress.contextWindow && progress.contextWindow > 0
					? `${formatNumber(progress.contextTokens)}/${formatNumber(progress.contextWindow)} ctx`
					: `${formatNumber(progress.contextTokens)} ctx`,
			);
			if (progress.tokens > 0) stats.push(`Σ${formatNumber(progress.tokens)}`);
		} else if (progress.tokens > 0) stats.push(`Σ${formatNumber(progress.tokens)}`);
		if (progress.durationMs > 0) stats.push(formatDuration(progress.durationMs));
		if (progress.cost > 0) stats.push(`$${progress.cost.toFixed(2)}`);
		return stats.length ? [theme.fg("dim", stats.join(theme.sep.dot))] : [];
	}
	#emptyTranscriptText(): string {
		if (this.#previewError) return theme.fg("error", `Transcript unavailable: ${sanitizeText(this.#previewError)}`);
		if (this.#previewLoading) return theme.fg("dim", "Loading transcript…");
		return theme.fg("dim", "No transcript entries yet.");
	}
	#load(filePath: string, leafId?: string | null): boolean {
		if (this.#cache && this.#cache.path !== filePath) {
			this.#cache = undefined;
			this.resetSourceState();
		}

		const cache = this.#cache;
		const read = readStableSnapshot(filePath, cache?.completeOffset ?? 0);
		if (read.status === "unstable") return cache !== undefined;
		if (read.status === "unavailable") {
			if (cache) this.#clearSource();
			return false;
		}
		const snapshot = read.snapshot;
		const canAppend =
			cache &&
			!snapshot.offsetReset &&
			sameIdentity(cache.identity, snapshot.identity) &&
			snapshot.size >= cache.completeOffset &&
			digest(snapshot.prefix) === cache.prefixDigest;
		if (canAppend) return this.#appendStable(cache, snapshot, leafId);

		const candidate = cacheEntries(filePath, asFullSnapshot(snapshot), leafId);
		if (!candidate) {
			this.#clearSource();
			return false;
		}
		this.#cache = candidate;
		if (cache) this.resetSourceState();
		return false;
	}
	#appendStable(cache: ObserverCache, snapshot: StableSnapshot, leafId?: string | null): boolean {
		const complete = completePrefix(snapshot.tail);
		if (!complete) {
			if (!isValidUtf8Prefix(snapshot.tail)) {
				this.#clearSource();
				return false;
			}
			if (cache.leafId === leafId) return true;
			const reconstructed = contextMessageEntries(cache.rawEntries, leafId);
			const isPrefix = isMessageEntryPrefix(cache.entries, reconstructed);
			const entries = isPrefix ? extendSessionEntries(cache.entries, reconstructed) : reconstructed;
			const projection = isPrefix
				? this.#appendProjection(cache, reconstructed.slice(cache.entries.length))
				: { state: fullProjection(reconstructed), preserveLayoutCache: false };
			this.#cache = { ...cache, leafId, entries, ...projection.state };
			return projection.preserveLayoutCache;
		}
		const remainder = snapshot.tail.subarray(complete.bytes.length);
		if (!isValidUtf8Prefix(remainder)) {
			this.#clearSource();
			return false;
		}
		const parsed = parseCompleteEntries(complete.bytes);
		if (!parsed) {
			this.#clearSource();
			return false;
		}
		if (parsed.hasEntryPatchRecords) {
			const candidate = cacheEntries(cache.path, asFullSnapshot(snapshot), leafId);
			if (!candidate) {
				this.#clearSource();
				return false;
			}
			this.#cache = candidate;
			return false;
		}

		const rawEntries = [...cache.rawEntries, ...parsed.sessionEntries];
		const reconstructed = contextMessageEntries(rawEntries, leafId);
		const isPrefix = isMessageEntryPrefix(cache.entries, reconstructed);
		const entries = isPrefix ? extendSessionEntries(cache.entries, reconstructed) : reconstructed;
		const projection = isPrefix
			? this.#appendProjection(cache, reconstructed.slice(cache.entries.length))
			: { state: fullProjection(reconstructed), preserveLayoutCache: false };
		this.#cache = {
			...cache,
			leafId,
			completeOffset: cache.completeOffset + complete.bytes.length,
			prefixDigest: crypto.createHash("sha256").update(snapshot.prefix).update(complete.bytes).digest("hex"),
			rawEntries,
			entries,
			model: parsed.model ?? cache.model,
			...projection.state,
		};
		return projection.preserveLayoutCache;
	}
	#appendProjection(cache: ObserverCache, suffix: readonly SessionMessageEntry[]): ProjectionUpdate {
		if (suffix.length === 0) {
			return {
				state: projectionState(cache),
				preserveLayoutCache: true,
			};
		}
		if (!cache.projectionSafe || cache.projectedCount !== cache.entries.length) {
			return {
				state: fullProjection([...cache.entries, ...suffix]),
				preserveLayoutCache: false,
			};
		}

		const projectedOutput = [...cache.projectedOutput];
		const toolCallOutputIndex = new Map(cache.toolCallOutputIndex);
		const patchedIds: string[] = [];
		let appendedCount = 0;
		let patchCount = 0;
		for (const entry of suffix) {
			const message = entry.message;
			if (message.role === "toolResult") {
				const index = toolCallOutputIndex.get(message.toolCallId);
				const existing = index === undefined ? undefined : projectedOutput[index];
				const source = existing?.payload.source;
				const call = isToolProjectionSource(source) ? source.call : undefined;
				if (index === undefined || !call) {
					return {
						state: fullProjection([...cache.entries, ...suffix]),
						preserveLayoutCache: false,
					};
				}
				projectedOutput[index] = toolEntry(call, message);
				patchedIds.push(projectedOutput[index].id);
				patchCount++;
				continue;
			}

			const appended = entriesFromMessages([entry]);
			for (const outputEntry of appended) {
				if (outputEntry.id.startsWith("tool:")) {
					const callId = outputEntry.id.slice("tool:".length);
					if (toolCallOutputIndex.has(callId)) {
						return {
							state: fullProjection([...cache.entries, ...suffix]),
							preserveLayoutCache: false,
						};
					}
					toolCallOutputIndex.set(callId, projectedOutput.length);
				}
				projectedOutput.push(outputEntry);
			}
			appendedCount += appended.length;
		}
		if (patchedIds.length > 0) this.invalidateLayoutEntries(patchedIds);
		recordProjectionCounter("projectionIncrementalRuns");
		recordProjectionCounter("sourceMessagesProjected", suffix.length);
		recordProjectionCounter("projectedEntriesAppended", appendedCount);
		recordProjectionCounter("resultPatchCount", patchCount);
		return {
			state: {
				projectedCount: cache.projectedCount + suffix.length,
				projectedOutput,
				toolCallOutputIndex,
				projectionSafe: true,
			},
			preserveLayoutCache: true,
		};
	}
	#invalidateDeferredLoad(): void {
		this.#loadGeneration++;
		this.#desiredDeferredLoad = undefined;
		this.#deferredLoadPendingDelay = undefined;
		this.#revalidateAfterDeferredLoad = false;
		if (this.#deferredLoadTimer !== undefined) {
			clearTimeout(this.#deferredLoadTimer);
			this.#deferredLoadTimer = undefined;
		}
		if (this.#olderRetryTimer !== undefined) {
			clearTimeout(this.#olderRetryTimer);
			this.#olderRetryTimer = undefined;
		}
		this.#previewLoading = false;
		this.#previewError = undefined;
	}

	#requestDeferredLoad(
		filePath: string,
		leafId: string | null | undefined,
		sourceKey: string,
		options: { full?: boolean } = {},
	): void {
		const preview = this.#rosterKey !== undefined;
		const active = this.#inFlightDeferredLoad ?? this.#desiredDeferredLoad;
		if (
			active &&
			active.generation === this.#loadGeneration &&
			active.filePath === filePath &&
			(active.leafId ?? null) === (leafId ?? null) &&
			active.sourceKey === sourceKey &&
			active.preview === preview &&
			!options.full
		) {
			if (this.#inFlightDeferredLoad) this.#revalidateAfterDeferredLoad = true;
			else this.#scheduleDeferredPump(0);
			return;
		}
		this.#desiredDeferredLoad = {
			filePath,
			leafId,
			sourceKey,
			preview,
			generation: ++this.#loadGeneration,
			retries: 0,
			...(options.full ? { full: true } : {}),
		};
		this.#previewLoading = !this.#cache || this.#cache.path !== filePath;
		if (!this.#cache || this.#cache.path !== filePath) this.#previewError = undefined;
		this.#scheduleDeferredPump(0);
	}

	#scheduleDeferredPump(delay = 0): void {
		if (this.#disposed || this.#desiredDeferredLoad === undefined) return;
		if (this.#deferredLoadInFlight) {
			this.#deferredLoadPendingDelay = Math.max(this.#deferredLoadPendingDelay ?? 0, delay);
			return;
		}
		if (this.#deferredLoadTimer !== undefined) return;
		const scheduledDelay = Math.max(delay, this.#deferredLoadPendingDelay ?? 0);
		this.#deferredLoadPendingDelay = undefined;
		const timer = setTimeout(() => {
			this.#deferredLoadTimer = undefined;
			void this.#pumpDeferredLoad();
		}, scheduledDelay);
		timer.unref?.();
		this.#deferredLoadTimer = timer;
	}

	#scheduleRetainedPreviewRetry(target: DeferredLoadTarget, steady: boolean): void {
		if (this.#disposed) return;
		const retries = target.retries + 1;
		const delay = steady
			? Math.min(DEFERRED_RETRY_BACKOFF_MAX_MS, DEFERRED_RETRY_STEADY_MS * 2 ** Math.min(target.retries, 4))
			: target.retries < DEFERRED_READ_RETRIES
				? 25
				: DEFERRED_RETRY_STEADY_MS;
		this.#previewLoading = false;
		this.#desiredDeferredLoad = {
			...target,
			retries,
			generation: this.#loadGeneration,
		};
		this.#scheduleDeferredPump(delay);
	}

	async #pumpDeferredLoad(): Promise<void> {
		const target = this.#desiredDeferredLoad;
		if (this.#disposed || this.#deferredLoadInFlight || !target) return;
		this.#desiredDeferredLoad = undefined;
		this.#deferredLoadInFlight = true;
		this.#inFlightDeferredLoad = target;
		try {
			const result = await this.#loadDeferredTarget(target);
			const current =
				!this.#disposed && target.generation === this.#loadGeneration && this.#selectedKey === target.sourceKey;
			if (current) {
				const retainedPreview = this.#cache?.path === target.filePath ? this.#cache : undefined;
				if (result.status === "unstable") {
					if (retainedPreview) {
						this.#scheduleRetainedPreviewRetry(target, false);
					} else if (target.retries < DEFERRED_READ_RETRIES) {
						this.#desiredDeferredLoad = {
							...target,
							retries: target.retries + 1,
							generation: this.#loadGeneration,
						};
						this.#scheduleDeferredPump(25);
					} else {
						this.#applyDeferredLoadError("Transcript is changing too quickly.");
					}
				} else if (result.status === "unavailable") {
					if (retainedPreview) {
						this.#previewError = result.reason;
						this.#scheduleRetainedPreviewRetry(target, true);
						this.#requestRender();
					} else {
						this.#applyDeferredLoadError(result.reason);
					}
				} else {
					const previous = this.#cache;
					const sameSource = previous?.path === result.cache.path;
					const keepView = sameSource && !this.followingTail ? this.captureView() : undefined;
					const savedView = sameSource ? undefined : this.#views.get(target.sourceKey);
					this.#previewLoading = false;
					this.#previewError = undefined;
					if (result.changed || previous !== result.cache) {
						const preserve = result.preserveLayoutCache && sameSource;
						if (!preserve) this.resetSourceState();
						this.#cache = result.cache;
						this.refresh(undefined, preserve);
						if (keepView && this.canRestoreView(keepView)) this.restoreView(keepView);
						else if (savedView && this.canRestoreView(savedView)) this.restoreView(savedView);
						this.#trackOutput();
					}
					this.#requestRender();
				}
			}
		} catch (error) {
			if (!this.#disposed && target.generation === this.#loadGeneration && this.#selectedKey === target.sourceKey) {
				if (this.#cache?.path === target.filePath) {
					this.#previewError =
						error instanceof Error && error.message ? error.message : "Transcript could not be loaded.";
					this.#scheduleRetainedPreviewRetry(target, true);
					this.#requestRender();
				} else {
					this.#applyDeferredLoadError(
						error instanceof Error && error.message ? error.message : "Transcript could not be loaded.",
					);
				}
			}
		} finally {
			const finished = this.#inFlightDeferredLoad;
			this.#deferredLoadInFlight = false;
			this.#inFlightDeferredLoad = undefined;
			const recheck = this.#revalidateAfterDeferredLoad;
			this.#revalidateAfterDeferredLoad = false;
			if (
				recheck &&
				!this.#disposed &&
				finished &&
				finished.generation === this.#loadGeneration &&
				this.#selectedKey === finished.sourceKey &&
				!this.#desiredDeferredLoad
			) {
				this.#desiredDeferredLoad = { ...finished, retries: 0, full: false };
			}
			if (this.#desiredDeferredLoad && !this.#disposed) this.#scheduleDeferredPump(0);
		}
	}

	#applyDeferredLoadError(reason: string): void {
		if (this.#cache) this.resetSourceState();
		this.#cache = undefined;
		this.#previewLoading = false;
		this.#previewError = reason || "Transcript could not be loaded.";
		this.refresh(undefined, false);
		this.#trackOutput();
		this.#requestRender();
	}

	#leafUpdate(
		cache: ObserverCache,
		rawEntries: readonly SessionEntry[],
		leafId: string | null | undefined,
	): LeafCacheUpdate | undefined {
		if (hasRequestedLeaf(leafId) && !rawEntries.some(entry => entry.id === leafId)) return undefined;
		const reconstructed = contextMessageEntries(rawEntries, leafId);
		const prefix = isMessageEntryPrefix(cache.entries, reconstructed);
		const entries = extendSessionEntries(cache.entries, reconstructed);
		const projection = prefix
			? this.#appendProjection(cache, reconstructed.slice(cache.entries.length))
			: { state: fullProjection(reconstructed), preserveLayoutCache: false };
		return {
			leafId,
			entries,
			projectionState: projection.state,
			preserveLayoutCache: projection.preserveLayoutCache,
		};
	}

	async #loadDeferredTarget(target: DeferredLoadTarget): Promise<DeferredLoadResult> {
		const existing = !target.full && this.#cache && this.#cache.path === target.filePath ? this.#cache : undefined;
		const coversRequestedWindow = target.preview || (existing?.windowStartOffset ?? 0) === 0;
		let existingStat: TranscriptStat | undefined;
		if (
			existing &&
			coversRequestedWindow &&
			existing.fileSize !== undefined &&
			existing.mtimeNs !== undefined &&
			existing.ctimeNs !== undefined
		) {
			existingStat = await statTranscriptFile(target.filePath);
			if (existingStat === "unavailable")
				return { status: "unavailable", reason: "Transcript file is unavailable." };
			if (
				sameIdentity(existing.identity, { dev: existingStat.dev, ino: existingStat.ino }) &&
				existingStat.size === existing.fileSize &&
				existingStat.mtimeNs === existing.mtimeNs &&
				existingStat.ctimeNs === existing.ctimeNs
			) {
				if ((existing.leafId ?? null) === (target.leafId ?? null))
					return { status: "stable", cache: existing, preserveLayoutCache: true, changed: false };
				const updated = this.#leafUpdate(existing, existing.rawEntries, target.leafId);
				if (updated) {
					const cache: ObserverCache = {
						...existing,
						leafId: updated.leafId,
						entries: updated.entries,
						...updated.projectionState,
					};
					return {
						status: "stable",
						cache,
						preserveLayoutCache: updated.preserveLayoutCache,
						changed: true,
					};
				}
				if ((existing.windowStartOffset ?? 0) === 0)
					return { status: "stable", cache: existing, preserveLayoutCache: true, changed: false };
			}
		}

		let reloadPreview = false;
		if (
			existing &&
			(target.preview || (existing.windowStartOffset ?? 0) === 0) &&
			existing.fileSize !== undefined &&
			existing.mtimeNs !== undefined
		) {
			existingStat ??= await statTranscriptFile(target.filePath);
			if (existingStat === "unavailable")
				return { status: "unavailable", reason: "Transcript file is unavailable." };
			if (
				sameIdentity(existing.identity, { dev: existingStat.dev, ino: existingStat.ino }) &&
				existingStat.size > existing.fileSize &&
				existingStat.size > existing.completeOffset &&
				existingStat.size - existing.completeOffset <= DEFERRED_APPEND_MAX_BYTES
			) {
				const append = await readTranscriptSplit(
					target.filePath,
					existing.prefixValidationStartOffset ?? existing.windowStartOffset ?? 0,
					existing.completeOffset,
				);
				if (append.status === "unavailable")
					return { status: "unavailable", reason: "Transcript file is unavailable." };
				if (append.status === "unstable") return { status: "unstable" };
				const slice = append.status === "stable" ? append.slice : undefined;
				if (
					slice &&
					sameIdentity(existing.identity, slice.identity) &&
					matchesCachedPrefix(existing, slice.prefix)
				) {
					const complete = completePrefix(slice.bytes);
					if (!complete) {
						if (!isValidUtf8Prefix(slice.bytes))
							return { status: "unavailable", reason: "Transcript contains invalid UTF-8." };
						const updated =
							(existing.leafId ?? null) === (target.leafId ?? null)
								? undefined
								: this.#leafUpdate(existing, existing.rawEntries, target.leafId);
						const cache: ObserverCache = {
							...existing,
							...(updated
								? {
										leafId: updated.leafId,
										entries: updated.entries,
										...updated.projectionState,
									}
								: {}),
							fileSize: slice.size,
							mtimeNs: slice.mtimeNs,
							ctimeNs: slice.ctimeNs,
						};
						return {
							status: "stable",
							cache,
							preserveLayoutCache: updated ? updated.preserveLayoutCache : true,
							changed: updated !== undefined,
						};
					}
					const remainder = slice.bytes.subarray(complete.bytes.length);
					if (!isValidUtf8Prefix(remainder))
						return { status: "unavailable", reason: "Transcript contains invalid UTF-8." };
					const parsed = parseCompleteEntries(complete.bytes);
					if (!parsed) return { status: "unavailable", reason: "Transcript contains malformed JSONL." };
					if (!parsed.hasEntryPatchRecords) {
						const rawEntries = [...existing.rawEntries, ...parsed.sessionEntries];
						// Prefix segments validate appends incrementally; prefixDigest is only used by
						// caches without segments, so it need not be rehashed once segments are present.
						const prefixDigest = existing.prefixSegments
							? existing.prefixDigest
							: crypto.createHash("sha256").update(slice.prefix).update(complete.bytes).digest("hex");
						let prefixSegments = existing.prefixSegments;
						if (prefixSegments) {
							const appended = {
								length: complete.bytes.length,
								digest: digest(complete.bytes),
							};
							prefixSegments = appended.length > 0 ? [...prefixSegments, appended] : prefixSegments;
						}
						const updated = this.#leafUpdate(existing, rawEntries, target.leafId);
						if (
							updated &&
							(existing.windowStartOffset ?? 0) > 0 &&
							previewHasUnresolvedToolResults(updated.entries)
						)
							reloadPreview = true;
						else if (updated) {
							const cache: ObserverCache = {
								...existing,
								leafId: updated.leafId,
								completeOffset: existing.completeOffset + complete.bytes.length,
								prefixDigest,
								...(prefixSegments ? { prefixSegments } : {}),
								rawEntries,
								entries: updated.entries,
								model: parsed.model ?? existing.model,
								...updated.projectionState,
								fileSize: slice.size,
								mtimeNs: slice.mtimeNs,
								ctimeNs: slice.ctimeNs,
							};
							return {
								status: "stable",
								cache,
								preserveLayoutCache: updated.preserveLayoutCache,
								changed: true,
							};
						} else if ((existing.windowStartOffset ?? 0) === 0) {
							const cache: ObserverCache = {
								...existing,
								completeOffset: existing.completeOffset + complete.bytes.length,
								prefixDigest,
								...(prefixSegments ? { prefixSegments } : {}),
								rawEntries,
								model: parsed.model ?? existing.model,
								fileSize: slice.size,
								mtimeNs: slice.mtimeNs,
								ctimeNs: slice.ctimeNs,
							};
							return {
								status: "stable",
								cache,
								preserveLayoutCache: true,
								changed: true,
							};
						}
					}
				}
			}
		}

		if ((!existing || reloadPreview) && target.preview && !target.full) {
			const savedView = this.#views.get(target.sourceKey);
			let windowBytes = DEFERRED_PREVIEW_WINDOW_BYTES;
			for (;;) {
				const slice = await readTranscriptSlice(target.filePath, "tail", windowBytes);
				if (slice.status === "unavailable")
					return { status: "unavailable", reason: "Transcript file is unavailable." };
				if (slice.status === "unstable") return { status: "unstable" };
				const candidate = cacheWindowedEntries(target.filePath, slice, target.leafId);
				if (slice.startOffset === 0) {
					if (!candidate)
						return { status: "unavailable", reason: "Transcript contains invalid or incomplete data." };
					// A full read accepted despite an unresolved tool result stays cached; validate only
					// a retained tail suffix on later appends instead of rereading the whole transcript.
					if (previewHasUnresolvedToolResults(candidate.entries) && slice.size > DEFERRED_PREVIEW_WINDOW_BYTES) {
						const tailStart = slice.size - DEFERRED_PREVIEW_WINDOW_BYTES;
						const newline = slice.bytes.indexOf(0x0a, tailStart);
						if (newline >= tailStart && newline + 1 < candidate.completeOffset) {
							const validationStart = newline + 1;
							const validationBytes = slice.bytes.subarray(validationStart, candidate.completeOffset);
							candidate.prefixValidationStartOffset = validationStart;
							candidate.prefixSegments = [{ length: validationBytes.length, digest: digest(validationBytes) }];
						}
					}
					return { status: "stable", cache: candidate, preserveLayoutCache: false, changed: true };
				}
				if (
					candidate &&
					previewHasUsableEntries(candidate, target.leafId) &&
					(savedView === undefined || cacheCanRestoreView(candidate, savedView))
				)
					return { status: "stable", cache: candidate, preserveLayoutCache: false, changed: true };
				const next = Math.min(slice.size, Math.max(windowBytes * 2, windowBytes + 1));
				if (next <= windowBytes) {
					windowBytes = slice.size;
					continue;
				}
				windowBytes = next;
			}
		}

		const slice = await readTranscriptSlice(target.filePath, "full");
		if (slice.status === "unavailable") return { status: "unavailable", reason: "Transcript file is unavailable." };
		if (slice.status === "unstable") return { status: "unstable" };
		const snapshot: StableSnapshot = {
			identity: slice.identity,
			size: slice.size,
			prefix: Buffer.alloc(0),
			tail: slice.bytes,
			offsetReset: true,
		};
		const candidate = cacheEntries(target.filePath, snapshot, target.leafId);
		if (!candidate) return { status: "unavailable", reason: "Transcript contains invalid or incomplete data." };
		candidate.windowStartOffset = 0;
		candidate.fileSize = slice.size;
		candidate.mtimeNs = slice.mtimeNs;
		candidate.ctimeNs = slice.ctimeNs;
		candidate.prefixSegments = [{ length: candidate.completeOffset, digest: candidate.prefixDigest }];
		if (
			hasRequestedLeaf(target.leafId) &&
			!candidate.rawEntries.some(entry => entry.id === target.leafId) &&
			existing
		) {
			const cache: ObserverCache = {
				...candidate,
				leafId: existing.leafId,
				entries: existing.entries,
				projectedCount: existing.projectedCount,
				projectedOutput: existing.projectedOutput,
				toolCallOutputIndex: existing.toolCallOutputIndex,
				projectionSafe: existing.projectionSafe,
			};
			return { status: "stable", cache, preserveLayoutCache: true, changed: true };
		}
		return { status: "stable", cache: candidate, preserveLayoutCache: false, changed: true };
	}

	#clearSource(): void {
		if (this.#cache) this.resetSourceState();
		this.#cache = undefined;
	}

	#maybeLoadOlderHistory(force = false): void {
		if (this.#disposed || this.#detail || this.#olderLoadInFlight) return;
		const cache = this.#cache;
		if (!cache || (cache.windowStartOffset ?? 0) <= 0) return;
		if (!force && this.captureView().scrollOffset > 0) return;
		if (this.#deferredLoadInFlight || this.#desiredDeferredLoad !== undefined) {
			this.#scheduleOlderRetry();
			return;
		}
		this.#olderLoadInFlight = true;
		const sourceKey = this.#selectedKey;
		const endBoundary = cache.windowStartOffset!;
		void this.#loadOlderHistory(cache.path, endBoundary, sourceKey).finally(() => {
			this.#olderLoadInFlight = false;
		});
	}

	#scheduleOlderRetry(): void {
		if (this.#disposed || this.#olderRetryTimer !== undefined) return;
		const timer = setTimeout(() => {
			this.#olderRetryTimer = undefined;
			this.#maybeLoadOlderHistory(true);
		}, DEFERRED_RETRY_STEADY_MS);
		timer.unref?.();
		this.#olderRetryTimer = timer;
	}

	async #loadOlderHistory(filePath: string, endBoundary: number, sourceKey: string | undefined): Promise<void> {
		let chunk = DEFERRED_PREVIEW_WINDOW_BYTES;
		for (;;) {
			if (this.#disposed || this.#selectedKey !== sourceKey) return;
			const cache = this.#cache;
			if (!cache || cache.path !== filePath || (cache.windowStartOffset ?? 0) !== endBoundary) return;
			const desiredStart = Math.max(0, endBoundary - chunk);
			const readStart = desiredStart > 0 ? desiredStart - 1 : 0;
			const slice = await readTranscriptSlice(filePath, "span", readStart, endBoundary);
			if (this.#disposed || this.#selectedKey !== sourceKey) return;
			if (slice.status === "unstable" || slice.status === "unavailable") {
				this.#scheduleOlderRetry();
				return;
			}
			const current = this.#cache;
			if (!current || current.path !== filePath || (current.windowStartOffset ?? 0) !== endBoundary) return;
			if (this.#deferredLoadInFlight || this.#desiredDeferredLoad !== undefined) {
				this.#scheduleOlderRetry();
				return;
			}
			if (
				!sameIdentity(current.identity, slice.identity) ||
				current.fileSize !== slice.size ||
				current.mtimeNs !== slice.mtimeNs ||
				current.ctimeNs !== slice.ctimeNs
			) {
				const currentStat = await statTranscriptFile(filePath);
				if (
					this.#disposed ||
					this.#selectedKey !== sourceKey ||
					this.#cache !== current ||
					this.#deferredLoadInFlight ||
					this.#desiredDeferredLoad !== undefined
				)
					return;
				if (
					currentStat !== "unavailable" &&
					sameIdentity(current.identity, { dev: currentStat.dev, ino: currentStat.ino }) &&
					current.fileSize === currentStat.size &&
					current.mtimeNs === currentStat.mtimeNs &&
					current.ctimeNs === currentStat.ctimeNs
				) {
					this.#scheduleOlderRetry();
				} else if (sourceKey) {
					this.#requestDeferredLoad(filePath, current.leafId, sourceKey);
				} else {
					this.#scheduleOlderRetry();
				}
				return;
			}
			let bytes = slice.bytes;
			let boundary = 0;
			if (readStart > 0) {
				if (bytes.length === 0) {
					if (desiredStart === 0) return;
					chunk = Math.max(chunk * 2, chunk + 1);
					continue;
				}
				if (bytes[0] === 0x0a) {
					bytes = bytes.subarray(1);
					boundary = desiredStart;
				} else {
					const newline = bytes.indexOf(0x0a, 1);
					if (newline < 0) {
						if (desiredStart === 0) return;
						chunk = Math.max(chunk * 2, chunk + 1);
						continue;
					}
					bytes = bytes.subarray(newline + 1);
					boundary = readStart + newline + 1;
				}
			}
			const complete = completePrefix(bytes);
			if (!complete) {
				if (slice.startOffset === 0) return;
				chunk = Math.max(chunk * 2, chunk + 1);
				continue;
			}
			const remainder = bytes.subarray(complete.bytes.length);
			if (!isValidUtf8Prefix(remainder)) return;
			const parsed = parseCompleteEntries(complete.bytes, { migrate: true });
			if (parsed?.hasEntryPatchRecords || parsed?.needsMigration) {
				if (sourceKey) this.#requestDeferredLoad(filePath, current.leafId, sourceKey, { full: true });
				else this.#scheduleOlderRetry();
				return;
			}
			if (!parsed || boundary >= endBoundary) {
				if (slice.startOffset === 0) return;
				chunk = Math.max(chunk * 2, chunk + 1);
				continue;
			}
			const rawEntries = [...parsed.sessionEntries, ...current.rawEntries];
			const entries = contextMessageEntries(rawEntries, current.leafId);
			if (previewHasUnresolvedToolResults(entries) && boundary > 0) {
				chunk = Math.max(chunk * 2, chunk + 1);
				continue;
			}
			const view = this.captureView();
			if (this.#olderRetryTimer !== undefined) {
				clearTimeout(this.#olderRetryTimer);
				this.#olderRetryTimer = undefined;
			}
			const prefixSegments = [{ length: bytes.length, digest: digest(bytes) }, ...(current.prefixSegments ?? [])];
			this.#cache = {
				...current,
				identity: slice.identity,
				rawEntries,
				entries,
				model: current.model ?? parsed.model,
				...fullProjection(entries),
				prefixSegments,
				windowStartOffset: boundary,
				fileSize: slice.size,
				mtimeNs: slice.mtimeNs,
				ctimeNs: slice.ctimeNs,
			};
			this.refresh(undefined, true);
			if (this.canRestoreView(view)) this.restoreView(view);
			this.#requestRender();
			return;
		}
	}
}

type ToolProjectionSource = { call: ToolCall; result?: ToolResultMessage };

function isToolProjectionSource(source: unknown): source is ToolProjectionSource {
	if (!source || typeof source !== "object" || !("call" in source)) return false;
	const call = source.call;
	return Boolean(call && typeof call === "object" && "type" in call && call.type === "toolCall");
}

function projectionState(cache: ObserverCache): ProjectionState {
	return {
		projectedCount: cache.projectedCount,
		projectedOutput: cache.projectedOutput,
		toolCallOutputIndex: cache.toolCallOutputIndex,
		projectionSafe: cache.projectionSafe,
	};
}

function fullProjection(
	entries: readonly SessionMessageEntry[],
): Pick<ObserverCache, "projectedCount" | "projectedOutput" | "toolCallOutputIndex" | "projectionSafe"> {
	const projectedOutput = entriesFromMessages(entries);
	const toolCallOutputIndex = new Map<string, number>();
	let projectionSafe = true;
	const knownToolCallIds = new Set<string>();
	const unresolvedToolResultIds = new Set<string>();
	for (const entry of entries) {
		const message = entry.message;
		if (message.role === "assistant") {
			for (const content of message.content) if (content.type === "toolCall") knownToolCallIds.add(content.id);
		} else if (message.role === "toolResult") unresolvedToolResultIds.add(message.toolCallId);
	}
	for (const callId of knownToolCallIds) unresolvedToolResultIds.delete(callId);
	if (unresolvedToolResultIds.size > 0) projectionSafe = false;
	for (let index = 0; index < projectedOutput.length; index++) {
		const id = projectedOutput[index].id;
		if (!id.startsWith("tool:")) continue;
		const callId = id.slice("tool:".length);
		if (toolCallOutputIndex.has(callId)) projectionSafe = false;
		else toolCallOutputIndex.set(callId, index);
	}
	recordProjectionCounter("projectionFullRuns");
	recordProjectionCounter("sourceMessagesProjected", entries.length);
	return { projectedCount: entries.length, projectedOutput, toolCallOutputIndex, projectionSafe };
}

function toolEntry(call: ToolCall, result?: ToolResultMessage): TranscriptViewerEntry {
	const resultText =
		result?.content
			.filter(part => part.type === "text")
			.map(part => part.text)
			.join("\n")
			.trim() ?? "";
	const hasResult = result !== undefined;
	const canonicalPayload = {
		text: composeToolText({
			name: call.name,
			args: call.arguments,
			intent: call.intent,
			resultText,
			isError: result?.isError ?? false,
			hasResult,
		}),
		metadata: {
			name: call.name,
			arguments: call.arguments,
			intent: call.intent,
			resultText,
			isError: result?.isError ?? false,
			hasResult,
			detailsData: result?.details,
		},
		source: { call, result },
	};
	return buildToolTranscriptEntry({
		canonicalPayload,
		renderDescriptor: createToolTranscriptRenderDescriptor({
			name: call.name,
			args: call.arguments,
			intent: call.intent,
			resultContent: resultText,
			isError: result?.isError,
			hasResult,
			detailsData: result?.details,
		}),
		capabilities: { copyable: true, foldable: true, rawViewable: true },
		identity: { id: `tool:${call.id}`, label: call.name, display: "full" },
	});
}

/**
 * This deliberately remains the eager full-history projection. PR2 owns projection
 * virtualization/incrementalization; source acquisition above only controls snapshot safety.
 */
export function entriesFromMessages(entries: readonly SessionMessageEntry[]): TranscriptViewerEntry[] {
	const results = new Map<string, ToolResultMessage>();
	for (const entry of entries)
		if (entry.message.role === "toolResult") results.set(entry.message.toolCallId, entry.message);
	const output: TranscriptViewerEntry[] = [];
	for (const entry of entries) {
		const message = entry.message;
		if (message.role === "assistant") {
			if (message.errorMessage && !isSilentAbort(message.errorMessage))
				output.push({
					id: `${entry.id}:error`,
					kind: "text",
					label: "✗ Error:",
					payload: { text: message.errorMessage, metadata: {}, source: message },
					foldable: true,
				});
			message.content.forEach((content, contentIndex) => {
				if (content.type === "thinking" && content.thinking.trim())
					output.push({
						id: `${entry.id}:thinking:${contentIndex}`,
						kind: "thinking",
						label: "Thinking",
						payload: { text: content.thinking, metadata: {}, source: content },
						foldable: true,
						getDisplayText: expanded => truncateThinking(content.thinking, expanded),
					});
				if (content.type === "text" && content.text.trim())
					output.push({
						id: `${entry.id}:text:${contentIndex}`,
						kind: "text",
						label: "Response",
						payload: { text: content.text, metadata: {}, source: content },
						foldable: true,
					});
				if (content.type === "toolCall") output.push(toolEntry(content, results.get(content.id)));
			});
		}
		if (message.role === "user" || message.role === "developer") {
			const text =
				typeof message.content === "string"
					? message.content
					: message.content
							.filter(part => part.type === "text")
							.map(part => part.text)
							.join("\n");
			if (text.trim())
				output.push({
					id: entry.id,
					kind: "user",
					label: message.role === "developer" ? "System" : "User",
					payload: { text, metadata: {}, source: message },
					foldable: true,
				});
		}
	}
	return output;
}

function truncateThinking(text: string, expanded: boolean): string {
	const limit = expanded ? 4_000 : 200;
	return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

function readStableSnapshot(filePath: string, completeOffset: number): SnapshotReadResult {
	let fd: number | undefined;
	try {
		fd = fs.openSync(filePath, "r");
		const before = fs.fstatSync(fd, { bigint: true });
		if (before.size > BigInt(Number.MAX_SAFE_INTEGER)) return { status: "unavailable" };
		const size = Number(before.size);
		const offsetReset = completeOffset > size;
		const offset = offsetReset ? 0 : completeOffset;
		const prefix = readExactly(fd, 0, offset);
		const tail = readExactly(fd, offset, size - offset);
		recordPathCounter("snapshotBytesRead", prefix.length + tail.length);
		const after = fs.fstatSync(fd, { bigint: true });
		if (
			before.dev !== after.dev ||
			before.ino !== after.ino ||
			before.size !== after.size ||
			before.mtimeNs !== after.mtimeNs ||
			before.ctimeNs !== after.ctimeNs
		)
			return { status: "unstable" };
		return {
			status: "stable",
			snapshot: { identity: { dev: before.dev, ino: before.ino }, size, prefix, tail, offsetReset },
		};
	} catch (err) {
		return err instanceof UnstableSnapshotError ? { status: "unstable" } : { status: "unavailable" };
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

function asFullSnapshot(snapshot: StableSnapshot): StableSnapshot {
	if (snapshot.prefix.length === 0) return snapshot;
	return {
		...snapshot,
		prefix: Buffer.alloc(0),
		tail: Buffer.concat([snapshot.prefix, snapshot.tail]),
		offsetReset: true,
	};
}

function readExactly(fd: number, position: number, length: number): Buffer {
	const buffer = Buffer.alloc(length);
	let offset = 0;
	while (offset < length) {
		const bytesRead = fs.readSync(fd, buffer, offset, length - offset, position + offset);
		if (bytesRead === 0) throw new UnstableSnapshotError("Short session file read");
		offset += bytesRead;
	}
	return buffer;
}

type StableTranscriptSlice = {
	status: "stable";
	identity: FileIdentity;
	size: number;
	startOffset: number;
	bytes: Buffer;
	mtimeNs: bigint;
	ctimeNs: bigint;
};

type TranscriptSlice = StableTranscriptSlice | { status: "unavailable" } | { status: "unstable" };

type TranscriptStat = { dev: bigint; ino: bigint; size: number; mtimeNs: bigint; ctimeNs: bigint } | "unavailable";

async function statTranscriptFile(filePath: string): Promise<TranscriptStat> {
	try {
		const handle = await fs.promises.open(filePath, "r");
		try {
			const stat = await handle.stat({ bigint: true });
			if (!stat.isFile() || stat.size > BigInt(Number.MAX_SAFE_INTEGER)) return "unavailable";
			return {
				dev: stat.dev,
				ino: stat.ino,
				size: Number(stat.size),
				mtimeNs: stat.mtimeNs,
				ctimeNs: stat.ctimeNs,
			};
		} finally {
			await handle.close();
		}
	} catch {
		return "unavailable";
	}
}

async function readTranscriptSlice(
	filePath: string,
	mode: "full" | "tail" | "range" | "span",
	amount = 0,
	end = 0,
): Promise<TranscriptSlice> {
	try {
		const handle = await fs.promises.open(filePath, "r");
		try {
			const before = await handle.stat({ bigint: true });
			if (!before.isFile() || before.size > BigInt(Number.MAX_SAFE_INTEGER)) return { status: "unavailable" };
			const size = Number(before.size);
			let startOffset = 0;
			let length = size;
			if (mode === "tail") {
				startOffset = Math.max(0, size - amount);
				length = size - startOffset;
			} else if (mode === "range") {
				startOffset = Math.min(Math.max(0, amount), size);
				length = size - startOffset;
			} else if (mode === "span") {
				startOffset = Math.min(Math.max(0, amount), size);
				const endOffset = Math.min(Math.max(startOffset, end), size);
				length = endOffset - startOffset;
			}
			const bytes = Buffer.allocUnsafe(length);
			let offset = 0;
			while (offset < length) {
				const { bytesRead } = await handle.read(bytes, offset, length - offset, startOffset + offset);
				if (bytesRead === 0) throw new UnstableSnapshotError("Short session file read");
				offset += bytesRead;
			}
			recordPathCounter("sliceBytesRead", bytes.length);
			const after = await handle.stat({ bigint: true });
			if (
				before.dev !== after.dev ||
				before.ino !== after.ino ||
				before.size !== after.size ||
				before.mtimeNs !== after.mtimeNs ||
				before.ctimeNs !== after.ctimeNs
			)
				return { status: "unstable" };
			return {
				status: "stable",
				identity: { dev: before.dev, ino: before.ino },
				size,
				startOffset,
				bytes,
				mtimeNs: before.mtimeNs,
				ctimeNs: before.ctimeNs,
			};
		} finally {
			await handle.close();
		}
	} catch (error) {
		return error instanceof UnstableSnapshotError ? { status: "unstable" } : { status: "unavailable" };
	}
}

type SplitTranscriptRead =
	| {
			status: "stable";
			slice: {
				identity: FileIdentity;
				size: number;
				prefix: Buffer;
				bytes: Buffer;
				mtimeNs: bigint;
				ctimeNs: bigint;
			};
	  }
	| { status: "unavailable" }
	| { status: "unstable" }
	| { status: "shifted" };

async function readTranscriptSplit(
	filePath: string,
	prefixStart: number,
	offset: number,
): Promise<SplitTranscriptRead> {
	try {
		const handle = await fs.promises.open(filePath, "r");
		try {
			const before = await handle.stat({ bigint: true });
			if (!before.isFile() || before.size > BigInt(Number.MAX_SAFE_INTEGER)) return { status: "unavailable" };
			const size = Number(before.size);
			if (offset > size || prefixStart > offset) return { status: "shifted" };
			const prefix = Buffer.allocUnsafe(offset - prefixStart);
			let position = 0;
			while (position < prefix.length) {
				const { bytesRead } = await handle.read(prefix, position, prefix.length - position, prefixStart + position);
				if (bytesRead === 0) throw new UnstableSnapshotError("Short session file read");
				position += bytesRead;
			}
			const bytes = Buffer.allocUnsafe(size - offset);
			position = 0;
			while (position < bytes.length) {
				const { bytesRead } = await handle.read(bytes, position, bytes.length - position, offset + position);
				if (bytesRead === 0) throw new UnstableSnapshotError("Short session file read");
				position += bytesRead;
			}
			recordPathCounter("splitBytesRead", prefix.length + bytes.length);
			const after = await handle.stat({ bigint: true });
			if (
				before.dev !== after.dev ||
				before.ino !== after.ino ||
				before.size !== after.size ||
				before.mtimeNs !== after.mtimeNs ||
				before.ctimeNs !== after.ctimeNs
			)
				return { status: "unstable" };
			return {
				status: "stable",
				slice: {
					identity: { dev: before.dev, ino: before.ino },
					size,
					prefix,
					bytes,
					mtimeNs: before.mtimeNs,
					ctimeNs: before.ctimeNs,
				},
			};
		} finally {
			await handle.close();
		}
	} catch (error) {
		return error instanceof UnstableSnapshotError ? { status: "unstable" } : { status: "unavailable" };
	}
}

function cacheWindowedEntries(
	filePath: string,
	slice: StableTranscriptSlice,
	leafId?: string | null,
): ObserverCache | null {
	let bytes = slice.bytes;
	let windowStartOffset = slice.startOffset;
	if (windowStartOffset > 0) {
		const newline = bytes.indexOf(0x0a);
		if (newline < 0) {
			if (!isValidUtf8Prefix(bytes)) return null;
			return {
				path: filePath,
				leafId,
				identity: slice.identity,
				completeOffset: slice.size,
				prefixDigest: digest(Buffer.alloc(0)),
				prefixSegments: [],
				rawEntries: [],
				entries: [],
				...fullProjection([]),
				windowStartOffset: slice.size,
				fileSize: slice.size,
				mtimeNs: slice.mtimeNs,
				ctimeNs: slice.ctimeNs,
			};
		}
		bytes = bytes.subarray(newline + 1);
		windowStartOffset += newline + 1;
	}
	const complete = completePrefix(bytes);
	if (!complete) {
		if (!isValidUtf8Prefix(bytes)) return null;
		return {
			path: filePath,
			leafId,
			identity: slice.identity,
			completeOffset: windowStartOffset,
			prefixDigest: digest(Buffer.alloc(0)),
			prefixSegments: [],
			rawEntries: [],
			entries: [],
			...fullProjection([]),
			windowStartOffset,
			fileSize: slice.size,
			mtimeNs: slice.mtimeNs,
			ctimeNs: slice.ctimeNs,
		};
	}
	const remainder = bytes.subarray(complete.bytes.length);
	if (!isValidUtf8Prefix(remainder)) return null;
	const parsed = parseCompleteEntries(complete.bytes, { migrate: true });
	if (!parsed) return null;
	if ((parsed.hasEntryPatchRecords || parsed.needsMigration) && windowStartOffset > 0) return null;
	const entries = contextMessageEntries(parsed.sessionEntries, leafId);
	return {
		path: filePath,
		leafId,
		identity: slice.identity,
		completeOffset: windowStartOffset + complete.bytes.length,
		prefixDigest: digest(complete.bytes),
		prefixSegments: [{ length: complete.bytes.length, digest: digest(complete.bytes) }],
		rawEntries: parsed.sessionEntries,
		entries,
		model: parsed.model,
		...fullProjection(entries),
		windowStartOffset,
		fileSize: slice.size,
		mtimeNs: slice.mtimeNs,
		ctimeNs: slice.ctimeNs,
	};
}

function hasRequestedLeaf(leafId: string | null | undefined): leafId is string {
	return typeof leafId === "string";
}

function previewHasUnresolvedToolResults(entries: readonly SessionMessageEntry[]): boolean {
	const called = new Set<string>();
	for (const entry of entries) {
		const message = entry.message;
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type === "toolCall") called.add(block.id);
			}
		} else if (message.role === "toolResult" && message.toolName !== "read") {
			if (!called.has(message.toolCallId)) return true;
		}
	}
	return false;
}

function messageHasToolCallId(entry: SessionMessageEntry, callId: string): boolean {
	const message = entry.message;
	if (message.role === "assistant")
		return message.content.some(block => block.type === "toolCall" && block.id === callId);
	return message.role === "toolResult" && message.toolCallId === callId;
}

function cacheExposesViewAnchor(cache: ObserverCache, anchorId: string | undefined): boolean {
	if (anchorId === undefined) return true;
	if (anchorId.startsWith("tool:")) {
		const callId = anchorId.slice("tool:".length);
		return cache.entries.some(entry => messageHasToolCallId(entry, callId));
	}
	return cache.entries.some(entry => entry.id === anchorId || anchorId.startsWith(`${entry.id}:`));
}

function cacheCanRestoreView(cache: ObserverCache, view: TranscriptViewState): boolean {
	return cacheExposesViewAnchor(cache, view.selectedEntryId) && cacheExposesViewAnchor(cache, view.scrollAnchorId);
}

function previewHasUsableEntries(cache: ObserverCache, leafId: string | null | undefined): boolean {
	if (leafId === null) return true;
	if (cache.entries.length === 0) return false;
	if (leafId !== undefined && !cache.rawEntries.some(entry => entry.id === leafId)) return false;
	if (previewHasUnresolvedToolResults(cache.entries)) return false;
	return true;
}

function matchesCachedPrefix(cache: ObserverCache, prefix: Buffer): boolean {
	if (!cache.prefixSegments) return digest(prefix) === cache.prefixDigest;
	let offset = 0;
	for (const segment of cache.prefixSegments) {
		if (segment.length < 0 || offset + segment.length > prefix.length) return false;
		if (digest(prefix.subarray(offset, offset + segment.length)) !== segment.digest) return false;
		offset += segment.length;
	}
	return offset === prefix.length;
}

function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
	return left.dev === right.dev && left.ino === right.ino;
}

function digest(bytes: Buffer): string {
	return crypto.createHash("sha256").update(bytes).digest("hex");
}

function completePrefix(bytes: Buffer): { bytes: Buffer } | undefined {
	const newline = bytes.lastIndexOf(0x0a);
	return newline < 0 ? undefined : { bytes: bytes.subarray(0, newline + 1) };
}

function headerlessEntriesNeedMigration(entries: readonly SessionEntry[]): boolean {
	return entries.some(entry => {
		const record = entry as { id?: unknown; parentId?: unknown };
		if (typeof record.id !== "string" || !("parentId" in record)) return true;
		if (entry.type === "message") {
			const role = (entry.message as { role?: unknown } | undefined)?.role;
			if (role === "hookMessage") return true;
		}
		return false;
	});
}

function parseCompleteEntries(
	bytes: Buffer,
	options: { migrate?: boolean } = {},
): { sessionEntries: SessionEntry[]; model?: string; hasEntryPatchRecords: boolean; needsMigration: boolean } | null {
	try {
		const text = FATAL_UTF8_DECODER.decode(bytes);
		let hasEntryPatchRecords = false;
		for (const line of text.split("\n")) {
			if (!line.trim()) continue;
			const record: unknown = JSON.parse(line);
			if (record !== null && typeof record === "object" && "type" in record && record.type === "entry_patch")
				hasEntryPatchRecords = true;
		}
		const parsed = parseSessionEntries(text);
		if (options.migrate && parsed.some(entry => entry.type === "session")) migrateSessionEntries(parsed);
		const sessionEntries = parsed.filter((entry): entry is SessionEntry => entry.type !== "session");
		return {
			sessionEntries,
			model: modelFromEntries(parsed),
			hasEntryPatchRecords,
			needsMigration: headerlessEntriesNeedMigration(sessionEntries),
		};
	} catch {
		return null;
	}
}

function normalizeLegacyParentChain(entries: readonly SessionEntry[]): SessionEntry[] {
	if (entries.length <= 1 || entries.some(entry => entry.parentId !== null)) return [...entries];
	return entries.map((entry, index) => (index === 0 ? entry : { ...entry, parentId: entries[index - 1]!.id }));
}

function contextMessageEntries(entries: readonly SessionEntry[], leafId?: string | null): SessionMessageEntry[] {
	recordPathCounter("contextRecomputes");
	if (entries.length === 0) return [];
	const context = buildSessionContext(normalizeLegacyParentChain(entries), leafId);
	return context.messages.map((message, index) => {
		const entryId = getSessionMessageEntryId(message);
		const timestamp = Number.isFinite(message.timestamp)
			? new Date(message.timestamp).toISOString()
			: new Date(0).toISOString();
		return {
			type: "message",
			id: entryId ?? `context:${index}:${message.role}:${message.timestamp}`,
			parentId: null,
			timestamp,
			message,
		};
	});
}

function isMessageEntryPrefix(previous: readonly SessionMessageEntry[], next: readonly SessionMessageEntry[]): boolean {
	return previous.length <= next.length && previous.every((entry, index) => entry.id === next[index]?.id);
}

function modelFromEntries(entries: readonly FileEntry[]): string | undefined {
	let model: string | undefined;
	for (const entry of entries) {
		if (entry.type === "model_change") model = entry.model;
		else if (entry.type === "message" && entry.message.role === "assistant" && entry.message.model)
			model = entry.message.model;
	}
	return model;
}

function isValidUtf8Prefix(bytes: Buffer): boolean {
	try {
		new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: true });
		return true;
	} catch {
		return false;
	}
}

function cacheEntries(filePath: string, snapshot: StableSnapshot, leafId?: string | null): ObserverCache | null {
	const complete = completePrefix(snapshot.tail);
	if (!complete) {
		if (!isValidUtf8Prefix(snapshot.tail)) return null;
		return {
			path: filePath,
			leafId,
			identity: snapshot.identity,
			completeOffset: 0,
			prefixDigest: digest(Buffer.alloc(0)),
			rawEntries: [],
			entries: [],
			...fullProjection([]),
		};
	}
	const remainder = snapshot.tail.subarray(complete.bytes.length);
	if (!isValidUtf8Prefix(remainder)) return null;
	const parsed = parseCompleteEntries(complete.bytes, { migrate: true });
	if (!parsed) return null;
	const entries = contextMessageEntries(parsed.sessionEntries, leafId);
	return {
		path: filePath,
		leafId,
		identity: snapshot.identity,
		completeOffset: complete.bytes.length,
		prefixDigest: digest(complete.bytes),
		rawEntries: parsed.sessionEntries,
		entries,
		model: parsed.model,
		...fullProjection(entries),
	};
}
