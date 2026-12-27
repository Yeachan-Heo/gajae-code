import * as crypto from "node:crypto";
import * as fs from "node:fs";
import type { ToolCall, ToolResultMessage } from "@gajae-code/ai/core";
import { Input, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@gajae-code/tui";
import { formatDuration, formatNumber, getAgentDir, sanitizeDisplayLine, sanitizeText } from "@gajae-code/utils";
import type { AsyncJobManager } from "../../async/job-manager";
import type { KeyId } from "../../config/keybindings";
import { isCanonicalSessionId } from "../../sdk/session-id";
import type { HostedFocusTarget, HostedSessionSummary, RetainedSubsessionSummary } from "../../sdk/subsession-service";
import { isSilentAbort } from "../../session/messages";
import type { FileEntry, SessionMessageEntry } from "../../session/session-manager";
import { parseSessionEntries } from "../../session/session-manager";
import { formatAttachCommand, formatAttachCommandAffordance, isAttachAvailable } from "../attach-command";
import { type FocusService, HostedFocus } from "../hosted-focus";
import {
	type HubSessionKind,
	type HubSessionState,
	hostedHubState,
	hubAttentionCount,
	isTerminalHubState,
	summarizeHubStates,
	taskHubState,
} from "../hub-model";
import type { ObservableSession, SessionObserverRegistry } from "../session-observer-registry";
import { theme } from "../theme/theme";
import {
	buildToolTranscriptEntry,
	composeToolText,
	createToolTranscriptRenderDescriptor,
} from "./tool-transcript-format";
import {
	type TranscriptViewerEntry,
	TranscriptViewerOverlay,
	type TranscriptViewState,
} from "./transcript-viewer-overlay";

type HostedRow = HostedSessionSummary | HostedFocusTarget | RetainedSubsessionSummary;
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
	identity: FileIdentity;
	completeOffset: number;
	prefixDigest: string;
	entries: SessionMessageEntry[];
	model?: string;
	projectedCount: number;
	projectedOutput: TranscriptViewerEntry[];
	toolCallOutputIndex: Map<string, number>;
	projectionSafe: boolean;
};

type ProjectionState = Pick<
	ObserverCache,
	"projectedCount" | "projectedOutput" | "toolCallOutputIndex" | "projectionSafe"
>;
type ProjectionUpdate = { state: ProjectionState; preserveLayoutCache: boolean };

export const __sessionObserverProjectionCounters = {
	enabled: false,
	projectionFullRuns: 0,
	projectionIncrementalRuns: 0,
	sourceMessagesProjected: 0,
	projectedEntriesAppended: 0,
	resultPatchCount: 0,
	snapshot() {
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

function recordProjectionCounter(
	counter: keyof ReturnType<typeof __sessionObserverProjectionCounters.snapshot>,
	amount = 1,
): void {
	if (__sessionObserverProjectionCounters.enabled) __sessionObserverProjectionCounters[counter] += amount;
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
	#lastEntrySignatures = new Map<string, string | undefined>();
	#hostedStates = new Map<string, { turnRef: string; state: HubSessionState }>();
	#polledHostedTurns = new Set<string>();
	#hostedPollTimer?: ReturnType<typeof setTimeout>;
	#newOutput = false;
	#disposed = false;
	#recipient?: HostedFocus;
	#drafts = new Map<string, string>();
	#cache?: ObserverCache;
	#rosterKey?: string;
	#composer = new Input();
	#composing = false;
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
			hosted?: () => readonly HostedRow[];
			service?: FocusService;
			intervene?: (id: string, text: string) => Promise<void>;
			requestRender?: () => void;
			controlGate?: () => { allowed: boolean; reason?: string };
			backLabel?: string;
			attachHint?: boolean;
			attachAgentDir?: string;
			copyToClipboard?: (text: string) => unknown;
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
		this.#composer.onEscape = () => {
			this.#composing = false;
			this.#recipient = undefined;
			this.#requestRender();
		};
		this.#composer.onSubmit = text => {
			void this.#send(text);
		};
		this.#startOnRoster = options.startOnRoster === true;
		if (this.#startOnRoster) {
			this.#rosterKey = this.#rows()[0]?.key ?? "main";
			this.#pollHostedStates();
			return;
		}
		const recent = this.#mostRecent();
		this.#selectedKey = recent ? `Task:${recent.id}` : this.#rows().find(row => row.key !== "main")?.key;
		if (!this.#selectedKey) queueMicrotask(onDone);
		this.#refreshCurrentSource();
		this.#pollHostedStates();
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
		return rows;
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
		return rows;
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
	#focus(key: string): void {
		if (this.#composing || !this.#rows().some(row => row.key === key)) return;
		if (key === "main") {
			this.#onDone();
			return;
		}
		this.#rosterKey = undefined;
		if (this.#selectedKey === key) return;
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
		this.#cache = undefined;
		this.resetSourceState();
		this.#refreshCurrentSource();
		const view = this.#views.get(key);
		if (view && !this.#detail) this.restoreView(view);
	}
	dispose() {
		this.#disposed = true;
		if (this.#hostedPollTimer !== undefined) {
			clearTimeout(this.#hostedPollTimer);
			this.#hostedPollTimer = undefined;
		}
		this.#detail?.dispose();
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
		let refreshAfter = false;
		try {
			if (recipient) {
				const { target } = recipient;
				const pendingPrompt = recipient.pendingPrompt();
				if (recipient.running && pendingPrompt) {
					if (pendingPrompt.text !== text)
						throw new Error("Delivery unconfirmed; retry the original draft first.");
					this.#assertRecipient(recipient);
					const turn = await recipient.prompt(text);
					this.#notice = `Prompt accepted for ${target.sessionId} · turn ${turn.clientRef}.`;
					refreshAfter = true;
				} else if (recipient.running) {
					this.#assertRecipient(recipient);
					const status = await recipient.steer(text);
					this.#notice =
						status === "queued"
							? `Steer queued for ${target.sessionId}; takes effect at its next steering boundary.`
							: `Steer acknowledged for ${target.sessionId}.`;
					refreshAfter = true;
				} else {
					this.#assertPromptable(recipient);
					const turn = await recipient.prompt(text, null);
					this.#notice = `Prompt accepted for ${target.sessionId} · turn ${turn.clientRef}.`;
					refreshAfter = true;
				}
			} else {
				if (!this.#intervene || task?.status !== "active")
					throw new Error(this.#unavailableReason() || "Steering is unavailable in this session.");
				await this.#intervene(task.id, text);
				this.#notice = `Steer queued for ${task.id}; takes effect at its next steering boundary.`;
			}
			this.#recipient = undefined;
			this.#composer.setValue("");
			this.#composing = false;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.#notice = message.includes("unconfirmed") ? "Delivery unconfirmed; retry the same draft." : message;
			if (this.#selectedKey) this.#drafts.set(this.#selectedKey, this.#composer.getValue());
		} finally {
			this.#sending = false;
			if (refreshAfter && this.#selectedKey?.startsWith("GJC:"))
				this.#refreshCurrentSource({ preserveNotice: true });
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
					"[/]:cycle  s:sessions  Esc:roster",
				].map(line);
		}
		const lines = super.render(width);
		const footer: string[] = [];
		if (this.#notice) footer.push(line(this.#notice));
		if (this.#composing) {
			footer.push(line(`${this.composerLabel} — ${this.hubHint()}`));
			this.#composer.focused = true;
			footer.push(...this.#composer.render(width));
		}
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
		return `Tab/Shift+Tab:tabs  j/k:select  Enter:expand  PgUp/PgDn:page  g/G:top/bottom  y:copy  r:raw  ${action}${this.attachActionHint()}[/]:cycle  s:roster  Esc:roster  ?:close`;
	}
	hubHint(width = 120): string {
		if (this.#composing)
			return `Enter:${this.#recipient && !this.#recipient.running ? "send prompt" : "queue steer"}  Esc:leave composer`;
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
		const footer =
			children.length === 0
				? "No child sessions yet"
				: `${children.length} children · Task ${taskCount} / GJC ${gjcCount}`;
		while (lines.length < Math.max(1, height - 1)) lines.push("");
		lines.push(truncateToWidth(theme.fg("dim", footer), width));
		return lines.slice(0, Math.max(1, height)).map(line => truncateToWidth(line, width));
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
		if (options.previewKey && options.previewKey !== this.#selectedKey) {
			return this.#hubPreviewLines(options.previewKey, width).slice(0, height);
		}
		const key = this.#selectedKey;
		if (!key || key === "main") {
			return this.#hubPreviewLines(key ?? "main", width).slice(0, height);
		}
		const row = this.#hubRows().find(candidate => candidate.key === key);
		const parentLabel = options.parentLabel ?? this.mainLabel;
		if (key.startsWith("GJC:") && !this.#detail && !("sessionFile" in (this.#child() ?? {}))) {
			const child = this.#child();
			if (!child) {
				return [truncateToWidth(theme.fg("error", `Session unavailable: ${sanitizeText(key)}`), width)];
			}
			const state = row?.state ?? hostedHubState(child.hostState);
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
				...(this.#notice ? wrapTextWithAnsi(sanitizeText(this.#notice), Math.max(1, width)).slice(0, 3) : []),
			].slice(0, height);
		}
		const isGjc = key.startsWith("GJC:");
		const state: HubSessionState | undefined = row?.state;
		const left = `${theme.bold(singleLine(row?.label ?? key))} ${theme.fg("muted", `[${row?.kind ?? (isGjc ? "GJC" : "Task")}]`)} ${theme.fg(state === "Error" ? "error" : "accent", `[${state ?? "Unavailable"}]`)}${isGjc && state === "Finished" && width >= 64 ? theme.fg("dim", " · prompt available") : ""}`;
		const follow = this.followingTail
			? theme.fg("accent", "FOLLOW")
			: this.#newOutput
				? theme.fg("warning", "G:follow")
				: "";
		const header = [this.#hubStyledHeader(left, follow, width)];
		if (isGjc) {
			const child = this.#child();
			const cwd = this.#detail?.target.cwd ?? child?.cwd ?? row?.cwd ?? "";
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
			const info = [task?.agent, row?.activity].filter(Boolean).join(" · ");
			if (info) header.push(truncateToWidth(theme.fg("dim", singleLine(info)), width));
		}
		const noticeLines = this.#notice
			? wrapTextWithAnsi(sanitizeText(this.#notice), Math.max(1, width)).slice(0, 3)
			: [];
		const footerLines = this.#footerLines().map(text => truncateToWidth(singleLine(text), width));
		const composerLines: string[] = [];
		if (this.#composing) {
			composerLines.push(truncateToWidth(theme.fg("accent", this.composerLabel), width));
			this.#composer.focused = !this.#sending;
			composerLines.push(...this.#composer.render(width));
		}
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
				this.#detail.dispose();
				this.#detail.running = false;
				this.#detail.turnState = "Unavailable";
				this.#detail.status = "Child or run unavailable";
				if (!options.preserveNotice && (this.#composing || this.#composer.getValue().length > 0))
					this.#notice = this.#unavailableReason() || "Child or run unavailable; draft retained.";
				if (!this.#sending) {
					this.#composing = false;
					this.#recipient = undefined;
					if (this.#selectedKey) this.#drafts.set(this.#selectedKey, this.#composer.getValue());
				}
				if (child?.hostState !== "open" || this.#sending) return;
			}
		}
		if (child && !("handle" in child) && this.#selectedKey?.startsWith("GJC:")) {
			const sessionFile = "sessionFile" in child ? child.sessionFile : undefined;
			if (sessionFile) {
				const preserve = this.#load(sessionFile);
				this.refresh(undefined, preserve);
				this.#trackOutput();
				return;
			}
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
			this.#detail = new HostedFocus(this.#service, child, output => {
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
			if (previousRecipient && !previousRecipient.active) this.#recipient = this.#detail;
			const pendingPrompt = this.#detail.pendingPrompt();
			const pending = pendingPrompt?.text ?? this.#detail.pendingSteerDraft();
			if (pending !== undefined && this.#composer.getValue() === "") this.#composer.setValue(pending);
			if (pendingPrompt && this.#composer.getValue() === pendingPrompt.text)
				this.#notice = "Delivery unconfirmed; retry the same draft.";
			this.#detail.start();
			return;
		}
		if (this.#selectedKey?.startsWith("GJC:")) {
			this.#clearSource();
			this.refresh(undefined, false);
			this.#trackOutput();
			return;
		}

		const session = this.#task();
		if (!session?.sessionFile) {
			this.#clearSource();
			this.refresh(undefined, false);
			this.#trackOutput();
			return;
		}
		const preserveLayoutCache = this.#load(session.sessionFile);
		this.refresh(undefined, preserveLayoutCache && !session.liveMessage && !session.liveTools?.size);
		this.#trackOutput();
	}
	#trackOutput(): void {
		const key = this.#selectedKey;
		if (!key) return;
		const last = this.#entries().at(-1);
		const signature = last
			? `${last.id}\u0000${last.kind}\u0000${last.label ?? ""}\u0000${last.payload.text}`
			: undefined;
		if (this.#lastEntrySignatures.has(key)) {
			const previous = this.#lastEntrySignatures.get(key);
			if (previous !== signature && !this.followingTail) this.#newOutput = true;
		}
		this.#lastEntrySignatures.set(key, signature);
	}
	override handleInput(keyData: string): void {
		if (this.#composing) {
			if (!this.#sending) this.#composer.handleInput(keyData);
			return;
		}
		if (this.#rosterKey !== undefined) {
			const sessions = this.#rows();
			const index = sessions.findIndex(row => row.key === this.#rosterKey);
			if (matchesKey(keyData, "escape")) this.#onDone();
			else if (matchesKey(keyData, "enter")) this.#focus(this.#rosterKey);
			else if (sessions.length) {
				if (keyData === "j" || matchesKey(keyData, "down"))
					this.#rosterKey = sessions[(index + 1) % sessions.length].key;
				if (keyData === "k" || matchesKey(keyData, "up"))
					this.#rosterKey = sessions[(Math.max(index, 0) + sessions.length - 1) % sessions.length].key;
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
				this.#notice = reason;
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
			this.#notice = this.#recipient?.pendingPrompt() ? "Delivery unconfirmed; retry the same draft." : "";
			return;
		}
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
	#entries(): readonly TranscriptViewerEntry[] {
		const persisted = this.#detail
			? entriesFromMessages(this.#detail.messages)
			: (this.#cache?.projectedOutput ?? []);
		const session = this.#detail?.live ?? this.#task();
		if (!session?.liveMessage && !session?.liveTools?.size) return persisted;
		const live = session.liveMessage
			? entriesFromMessages([
					{
						type: "message",
						id: `live:${this.#detail?.target.sessionId ?? this.#task()?.id}`,
						parentId: null,
						timestamp: "",
						message: session.liveMessage,
					},
				])
			: [];
		for (const tool of session.liveTools?.values() ?? []) {
			const entry = toolEntry(tool.call, tool.result);
			const index = live.findIndex(candidate => candidate.id === entry.id);
			if (index === -1) live.push(entry);
			else live[index] = entry;
		}
		const ids = new Set(live.map(entry => entry.id));
		return [...persisted.filter(entry => !ids.has(entry.id)), ...live];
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
				].map(text => sanitizeDisplayLine(text).replace(/\t/g, " "));
			}
		}

		const session = this.#task();
		if (!session) return [theme.fg("dim", "Session no longer available.")];
		const rows = this.#rows().filter(row => row.key !== "main");
		const position =
			rows.length > 1
				? theme.fg("dim", ` (${rows.findIndex(row => row.key === this.#selectedKey) + 1}/${rows.length})`)
				: "";
		const color = session.status === "active" ? "success" : session.status === "failed" ? "error" : "dim";
		const model = this.#cache?.model ? theme.fg("muted", ` · ${this.#cache.model}`) : "";
		return [
			`${theme.bold(session.label)} ${theme.fg(color, `[${session.status}]`)}${session.agent ? theme.fg("dim", ` ${session.agent}`) : ""}${position}${model}`,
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
	#load(filePath: string): boolean {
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
		if (canAppend) return this.#appendStable(cache, snapshot);

		const candidate = cacheEntries(filePath, asFullSnapshot(snapshot));
		if (!candidate) {
			this.#clearSource();
			return false;
		}
		this.#cache = candidate;
		if (cache) this.resetSourceState();
		return false;
	}
	#appendStable(cache: ObserverCache, snapshot: StableSnapshot): boolean {
		const complete = completePrefix(snapshot.tail);
		if (!complete) {
			if (!isValidUtf8Prefix(snapshot.tail)) {
				this.#clearSource();
				return false;
			}
			return true;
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
		if (parsed.hasPatchRecords) {
			const candidate = cacheEntries(cache.path, asFullSnapshot(snapshot));
			if (!candidate) {
				this.#clearSource();
				return false;
			}
			this.#cache = candidate;
			return false;
		}

		const entries = [...cache.entries, ...parsed.entries];
		const projection = this.#appendProjection(cache, parsed.entries);
		this.#cache = {
			...cache,
			completeOffset: cache.completeOffset + complete.bytes.length,
			prefixDigest: crypto.createHash("sha256").update(snapshot.prefix).update(complete.bytes).digest("hex"),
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
	#clearSource(): void {
		if (this.#cache) this.resetSourceState();
		this.#cache = undefined;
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

function parseCompleteEntries(
	bytes: Buffer,
): { entries: SessionMessageEntry[]; model?: string; hasPatchRecords: boolean } | null {
	try {
		const text = FATAL_UTF8_DECODER.decode(bytes);
		let hasPatchRecords = false;
		for (const line of text.split("\n")) {
			if (!line.trim()) continue;
			const record: unknown = JSON.parse(line);
			if (
				record !== null &&
				typeof record === "object" &&
				"type" in record &&
				(record.type === "entry_patch" || record.type === "header_patch")
			)
				hasPatchRecords = true;
		}
		const parsed = parseSessionEntries(text);
		return {
			entries: parsed.filter((entry): entry is SessionMessageEntry => entry.type === "message"),
			model: modelFromEntries(parsed),
			hasPatchRecords,
		};
	} catch {
		return null;
	}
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

function cacheEntries(filePath: string, snapshot: StableSnapshot): ObserverCache | null {
	const complete = completePrefix(snapshot.tail);
	if (!complete) {
		if (!isValidUtf8Prefix(snapshot.tail)) return null;
		return {
			path: filePath,
			identity: snapshot.identity,
			completeOffset: 0,
			prefixDigest: digest(Buffer.alloc(0)),
			entries: [],
			...fullProjection([]),
		};
	}
	const remainder = snapshot.tail.subarray(complete.bytes.length);
	if (!isValidUtf8Prefix(remainder)) return null;
	const parsed = parseCompleteEntries(complete.bytes);
	if (!parsed) return null;
	return {
		path: filePath,
		identity: snapshot.identity,
		completeOffset: complete.bytes.length,
		prefixDigest: digest(complete.bytes),
		entries: parsed.entries,
		model: parsed.model,
		...fullProjection(parsed.entries),
	};
}
