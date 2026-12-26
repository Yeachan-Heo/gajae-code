import type { AgentEvent } from "@gajae-code/agent-core";
import type { AssistantMessage } from "@gajae-code/ai/core";
import { Input, type KeyId, truncateToWidth, visibleWidth } from "@gajae-code/tui";
import { Ellipsis } from "@gajae-code/tui/utils";
import { resetSettingsForTest, Settings } from "../../../src/config/settings";
import { AttachTerminalComponent } from "../../../src/modes/attached-session-mode";
import type { JobsOverlayController } from "../../../src/modes/components/jobs-overlay";
import { SessionHub } from "../../../src/modes/components/session-hub";
import { SessionObserverOverlayComponent } from "../../../src/modes/components/session-observer-overlay";
import type { FocusService } from "../../../src/modes/hosted-focus";
import { IrcObservationLedger } from "../../../src/modes/irc-observation-ledger";
import { EMPTY_JOBS_SNAPSHOT, type JobsSnapshot } from "../../../src/modes/jobs-observer";
import { SessionObserverRegistry } from "../../../src/modes/session-observer-registry";
import { initTheme } from "../../../src/modes/theme/theme";
import { AttachedSession, type AttachedSessionTransport } from "../../../src/sdk/attached-session";
import type { HostedFocusTarget, SubsessionTranscriptPage, SubsessionTurn } from "../../../src/sdk/subsession-service";
import type { TurnResultPage } from "../../../src/sdk/turn-result";
import {
	TASK_SUBAGENT_EVENT_CHANNEL,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "../../../src/task/types";
import { EventBus } from "../../../src/utils/event-bus";

export const AGENT_HUB_FIXED_NOW_MS = Date.UTC(2026, 11, 17, 3, 0, 0);
export const AGENT_HUB_SHOWCASE_VIEWPORTS = [
	{ id: "80x24", columns: 80, rows: 24 },
	{ id: "120x36", columns: 120, rows: 36 },
	{ id: "160x48", columns: 160, rows: 48 },
] as const;
/** Production sources whose bytes every retained Agent Hub capture must match. */
export const AGENT_HUB_SHOWCASE_SOURCE_PATHS = [
	"packages/coding-agent/src/modes/components/session-hub.ts",
	"packages/coding-agent/src/modes/components/session-observer-overlay.ts",
	"packages/coding-agent/src/modes/components/jobs-overlay.ts",
	"packages/coding-agent/src/modes/hosted-focus.ts",
	"packages/coding-agent/src/modes/attached-session-mode.ts",
	"packages/coding-agent/src/modes/attach-pending.ts",
	"packages/coding-agent/src/sdk/attached-session.ts",
] as const;
const NARROW_VIEWPORT = { id: "48x36", columns: 48, rows: 36 } as const;
export type AgentHubShowcaseRenderMode = "unicode-color" | "ascii-no-color";
export type AgentHubShowcaseScroll = "top" | "middle" | "bottom";

export type AgentHubShowcaseStateId =
	| "sessions-empty"
	| "sessions-mixed-roster"
	| "sessions-cjk-narrow"
	| "sessions-task-detail-running"
	| "sessions-gjc-detail-running"
	| "sessions-gjc-detail-scroll"
	| "sessions-gjc-steer-draft"
	| "sessions-gjc-idle-prompt"
	| "sessions-gjc-sending"
	| "sessions-gjc-queued"
	| "sessions-gjc-rejected"
	| "sessions-gjc-uncertain"
	| "sessions-paused-task"
	| "sessions-completed-task"
	| "sessions-closed-gjc"
	| "sessions-follow-new-output"
	| "sessions-print-child"
	| "sessions-acp-child"
	| "sessions-nested-owner-closing"
	| "jobs-failure-latch"
	| "jobs-list"
	| "jobs-detail"
	| "jobs-confirm"
	| "irc-unread"
	| "irc-scroll"
	| "irc-elision"
	| "irc-empty"
	| "return-main-draft"
	| "attach-read-only-refusal"
	| "attach-control-composer"
	| "attach-pending-gate"
	| "attach-close-confirm"
	| "attach-reconnecting"
	| "attach-unavailable"
	| "attach-generation-replaced"
	| "attach-roster"
	| "attach-read-only-scroll"
	| "attach-cjk-narrow"
	| "attach-print-child"
	| "attach-acp-child"
	| "attach-pending-permission"
	| "attach-capacity-refusal";

export const AGENT_HUB_SHOWCASE_STATE_IDS: readonly AgentHubShowcaseStateId[] = [
	"sessions-empty",
	"sessions-mixed-roster",
	"sessions-cjk-narrow",
	"sessions-task-detail-running",
	"sessions-gjc-detail-running",
	"sessions-gjc-detail-scroll",
	"sessions-gjc-steer-draft",
	"sessions-gjc-idle-prompt",
	"sessions-gjc-sending",
	"sessions-gjc-queued",
	"sessions-gjc-rejected",
	"sessions-gjc-uncertain",
	"sessions-paused-task",
	"sessions-completed-task",
	"sessions-closed-gjc",
	"sessions-follow-new-output",
	"sessions-print-child",
	"sessions-acp-child",
	"sessions-nested-owner-closing",
	"jobs-failure-latch",
	"jobs-list",
	"jobs-detail",
	"jobs-confirm",
	"irc-unread",
	"irc-scroll",
	"irc-elision",
	"irc-empty",
	"return-main-draft",
	"attach-read-only-refusal",
	"attach-control-composer",
	"attach-pending-gate",
	"attach-close-confirm",
	"attach-reconnecting",
	"attach-unavailable",
	"attach-generation-replaced",
	"attach-roster",
	"attach-read-only-scroll",
	"attach-cjk-narrow",
	"attach-print-child",
	"attach-acp-child",
	"attach-pending-permission",
	"attach-capacity-refusal",
];

export interface AgentHubShowcaseEntry {
	stateId: AgentHubShowcaseStateId;
	columns: number;
	rows: number;
	renderMode: AgentHubShowcaseRenderMode;
	scroll?: AgentHubShowcaseScroll;
}

const SCROLLABLE = new Set<AgentHubShowcaseStateId>([
	"sessions-gjc-detail-scroll",
	"irc-scroll",
	"attach-read-only-scroll",
]);
const NARROW_ONLY_STATES = new Set<AgentHubShowcaseStateId>(["sessions-cjk-narrow", "attach-cjk-narrow"]);
export const AGENT_HUB_SHOWCASE_ENTRIES: readonly AgentHubShowcaseEntry[] = [
	...AGENT_HUB_SHOWCASE_STATE_IDS.filter(stateId => !NARROW_ONLY_STATES.has(stateId)).flatMap(stateId => {
		const modes: readonly AgentHubShowcaseRenderMode[] = stateId.startsWith("attach-")
			? ["unicode-color", "ascii-no-color"]
			: ["unicode-color"];
		if (SCROLLABLE.has(stateId)) {
			return AGENT_HUB_SHOWCASE_VIEWPORTS.flatMap(viewport =>
				modes.flatMap(renderMode =>
					(["top", "middle", "bottom"] as const).map(scroll => ({
						stateId,
						...viewport,
						renderMode,
						scroll,
					})),
				),
			);
		}
		return AGENT_HUB_SHOWCASE_VIEWPORTS.flatMap(viewport =>
			modes.map(renderMode => ({
				stateId,
				...viewport,
				renderMode,
			})),
		);
	}),
	...(
		[
			["sessions-mixed-roster", 80, 24],
			["sessions-gjc-steer-draft", 80, 24],
			["jobs-confirm", 80, 24],
			["irc-unread", 80, 24],
		] as const
	).map(([stateId, columns, rows]) => ({
		stateId,
		columns,
		rows,
		renderMode: "ascii-no-color" as const,
	})),
	{ stateId: "sessions-cjk-narrow", ...NARROW_VIEWPORT, renderMode: "unicode-color" },
	{ stateId: "sessions-cjk-narrow", ...NARROW_VIEWPORT, renderMode: "ascii-no-color" },
	{ stateId: "attach-cjk-narrow", ...NARROW_VIEWPORT, renderMode: "unicode-color" },
	{ stateId: "attach-cjk-narrow", ...NARROW_VIEWPORT, renderMode: "ascii-no-color" },
];

export interface AgentHubShowcaseRender {
	stateId: AgentHubShowcaseStateId;
	columns: number;
	rows: number;
	renderMode: AgentHubShowcaseRenderMode;
	scroll?: AgentHubShowcaseScroll;
	ansi: string;
	text: string;
	returnedToMain?: boolean;
	draftPreserved?: boolean;
}

type HostedBehavior = "running" | "idle" | "closed" | "closing";
interface HostedSpec {
	handle: string;
	sessionId: string;
	label: string;
	cwd: string;
	behavior: HostedBehavior;
	steer?: "queued" | "acknowledged" | "pending" | "reject" | "uncertain";
	entries?: { id: string; text: string }[];
}

function turnFor(id: string, suffix = "turn"): SubsessionTurn {
	return { clientRef: `${id}-${suffix}`, commandId: `${id}-command`, turnId: `${id}-${suffix}` };
}

function assistantEntry(id: string, text: string): { id: string; text: string } {
	return { id, text: JSON.stringify({ role: "assistant", body: text, ts: "" }) };
}

function attachMessageEntry(id: string, role: "user" | "assistant", body: string, ts = ""): Record<string, unknown> {
	return { id, type: "message", role, body, ts };
}

class HostedHubFixture {
	readonly service: FocusService;
	readonly #specs = new Map<string, HostedSpec>();
	readonly #targets = new Map<string, HostedFocusTarget>();
	readonly #listeners = new Map<string, (event?: AgentEvent) => void>();
	readonly #entries = new Map<string, { id: string; text: string }[]>();

	constructor(specs: HostedSpec[]) {
		for (const spec of specs) {
			this.#specs.set(spec.handle, spec);
			this.#targets.set(spec.handle, {
				handle: spec.handle,
				sessionId: spec.sessionId,
				label: spec.label,
				cwd: spec.cwd,
				hostState: spec.behavior === "closed" ? "closed" : spec.behavior === "closing" ? "closing" : "open",
				turn: turnFor(spec.handle),
			});
			this.#entries.set(spec.handle, spec.entries ?? []);
		}
		this.service = this as unknown as FocusService;
	}

	focusRoster(): HostedFocusTarget[] {
		return [...this.#targets.values()];
	}
	assertFocus(target: HostedFocusTarget): void {
		const spec = this.#specs.get(target.handle);
		const current = this.#targets.get(target.handle);
		if (!spec || !current || current.hostState !== "open") throw new Error("Child or turn unavailable.");
	}
	subscribeFocus(target: HostedFocusTarget, listener: (event?: AgentEvent) => void): () => void {
		this.assertFocus(target);
		this.#listeners.set(target.handle, listener);
		return () => {
			if (this.#listeners.get(target.handle) === listener) this.#listeners.delete(target.handle);
		};
	}
	read(handle: string): Promise<SubsessionTranscriptPage> {
		const entries = this.#entries.get(handle) ?? [];
		return Promise.resolve({ entries: entries.map(entry => ({ ...entry })), truncated: false, retentionGap: false });
	}
	result(handle: string): Promise<TurnResultPage> {
		const spec = this.#specs.get(handle);
		const status = spec?.behavior === "running" ? "in_flight" : spec?.behavior === "idle" ? "terminal_ok" : "unknown";
		return Promise.resolve({ status } as TurnResultPage);
	}
	steer(handle: string, _turn: SubsessionTurn): Promise<"queued" | "acknowledged"> {
		const behavior = this.#specs.get(handle)?.steer ?? "queued";
		if (behavior === "pending") return new Promise<never>(() => {});
		if (behavior === "reject") return Promise.reject(new Error("Steer rejected: run ended."));
		if (behavior === "uncertain") return Promise.reject(Object.assign(new Error("lost"), { phase: "ambiguous" }));
		return Promise.resolve(behavior);
	}
	prompt(handle: string): Promise<SubsessionTurn> {
		const current = this.#targets.get(handle);
		if (!current) return Promise.reject(new Error("Child unavailable."));
		const next = turnFor(handle, "turn-2");
		this.#targets.set(handle, { ...current, turn: next });
		return Promise.resolve(next);
	}
	emit(handle: string, event: AgentEvent): void {
		this.#listeners.get(handle)?.(event);
	}
	setEntries(handle: string, entries: { id: string; text: string }[]): void {
		this.#entries.set(handle, entries);
	}
	setSteer(handle: string, steer: HostedSpec["steer"]): void {
		const spec = this.#specs.get(handle);
		if (!spec) throw new Error(`missing hosted fixture ${handle}`);
		this.#specs.set(handle, { ...spec, steer });
	}
}

function createJobsController(initial: JobsSnapshot): JobsOverlayController & { acknowledged: boolean } {
	let snapshot = initial;
	const controller = {
		acknowledged: false,
		acknowledgeFailures() {
			controller.acknowledged = true;
			snapshot = { ...snapshot, failedUnacknowledged: false };
		},
		getSnapshot: () => snapshot,
		getMonitorOutput: () => "build watch\nlatest output",
		cancelMonitor: () => true,
		deleteCron: () => true,
	};
	return controller;
}

function baseJobsSnapshot(): JobsSnapshot {
	return {
		...EMPTY_JOBS_SNAPSHOT,
		monitors: [
			{ id: "build-watch", label: "Build watch", status: "running", startTime: AGENT_HUB_FIXED_NOW_MS - 60_000 },
		],
		crons: [
			{
				id: "nightly",
				humanSchedule: "0 3 * * *",
				cronExpression: "0 3 * * *",
				prompt: "Run nightly checks",
				recurring: true,
				createdAt: AGENT_HUB_FIXED_NOW_MS - 3_600_000,
			},
		],
		jobs: [
			{
				id: "hosted-turn-observation",
				kind: "task",
				label: "Hosted turn review-2 / turn",
				status: "running",
				generation: "one",
				backgrounded: true,
				deliveryState: "pending",
			},
			{
				id: "build-shell",
				kind: "bash",
				label: "bun test",
				status: "completed",
				generation: "two",
				backgrounded: false,
				deliveryState: "delivered",
			},
		],
		foldedJobs: [
			{
				id: "ci-delivery",
				kind: "bash",
				label: "CI delivery",
				generation: "three",
				status: "failed",
				backgrounded: true,
				deliveryState: "failed-visible",
				errorText: "delivery failed after retry",
			},
		],
		deadLettered: [],
		activeMonitorCount: 1,
		activeCronCount: 1,
		worstState: "failed",
		failedUnacknowledged: true,
	};
}

function fitSurface(lines: string[], columns: number, rows: number): string[] {
	const out = lines.slice(0, rows).map(line => truncateToWidth(line, columns));
	while (out.length < rows) out.push("");
	return out;
}

function toAsciiNoColor(text: string): string {
	return Bun.stripANSI(text).replace(/[─━]/g, "-").replace(/[│┃]/g, "|").replace(/…/g, "...").replace(/▶/g, ">");
}

async function flush(rounds = 4): Promise<void> {
	for (let i = 0; i < rounds; i++) await Bun.sleep(0);
}

function createBase(cjk = false, extraHosted: HostedSpec[] = []) {
	const registry = new SessionObserverRegistry();
	const bus = new EventBus();
	registry.setMainSession();
	registry.subscribeToEventBus(bus);
	const tasks: Array<{
		id: string;
		description: string;
		status: "started" | "paused" | "completed" | "failed" | "aborted";
	}> = [
		{ id: "scout", description: cjk ? "한국어 검토 · 日本語レビュー" : "Scout", status: "started" },
		{ id: "tests", description: cjk ? "中文检查" : "Tests", status: "paused" },
		{ id: "docs", description: cjk ? "문서 검증" : "Docs", status: "completed" },
		{ id: "verify", description: cjk ? "계약 확인" : "Verify", status: "failed" },
	];
	for (const [index, task] of tasks.entries()) {
		bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id: task.id,
			description: task.description,
			agent: "executor",
			status: task.status,
			index,
		});
	}
	bus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
		index: 0,
		agent: "executor",
		agentSource: "bundled",
		task: taskForDescription(tasks[0].description),
		progress: {
			index: 0,
			id: "scout",
			agent: "executor",
			agentSource: "bundled",
			status: "running",
			task: taskForDescription(tasks[0].description),
			currentTool: "read",
			recentTools: [],
			recentOutput: [],
			toolCount: 1,
			tokens: 0,
			contextTokens: 0,
			cost: 0,
			durationMs: 0,
		},
	});
	const entries = [
		assistantEntry("review-0", "Checking the session ownership boundary."),
		assistantEntry("review-1", "The child is registered; checking cancellation next."),
	];
	const hosted = new HostedHubFixture([
		{
			handle: "review-2",
			sessionId: "review-2",
			label: cjk ? "리뷰 세션 · 日本語" : "Review",
			cwd: "~/repo/.worktrees/review",
			behavior: "running",
			entries: entries,
		},
		{
			handle: "docs-3",
			sessionId: "docs-3",
			label: cjk ? "문서 정리" : "Docs",
			cwd: "~/repo",
			behavior: "idle",
			entries: [assistantEntry("docs-0", "Findings are ready for review.")],
		},
		{
			handle: "legacy-4",
			sessionId: "legacy-4",
			label: cjk ? "종료됨" : "Legacy",
			cwd: "~/repo",
			behavior: "closed",
		},
		{
			handle: "sync-5",
			sessionId: "sync-5",
			label: cjk ? "同步" : "Sync",
			cwd: "~/repo",
			behavior: "closing",
		},
		...extraHosted,
	]);
	const ledger = new IrcObservationLedger();
	return { registry, bus, hosted, ledger };
}

function taskForDescription(description: string): string {
	return description;
}

interface HubOptions {
	initial?: "Sessions" | "Jobs" | "IRC";
	id?: string;
	jobs?: JobsSnapshot;
	observeKeys?: KeyId[];
	closed?: () => void;
}

function createHub(
	base: ReturnType<typeof createBase>,
	options: HubOptions = {},
): {
	hub: SessionHub;
	sessions: SessionObserverOverlayComponent;
	jobs: JobsOverlayController & { acknowledged: boolean };
	closed: () => boolean;
} {
	let closed = false;
	const close = () => {
		closed = true;
		options.closed?.();
	};
	const sessions = new SessionObserverOverlayComponent(base.registry, close, [], {
		startOnRoster: true,
		hosted: () => base.hosted.focusRoster(),
		service: base.hosted.service,
		requestRender: () => {},
		intervene: async () => {},
	});
	const jobs = createJobsController(options.jobs ?? baseJobsSnapshot());
	const hub = new SessionHub(
		sessions,
		base.ledger,
		jobs,
		options.observeKeys ?? ["ctrl+s"],
		{ close, requestRender: () => {} },
		options.initial ?? "Sessions",
		options.id,
		{ parentLabel: "0-Main", formatKey: key => (key === "ctrl+s" ? "Ctrl+S" : key) },
	);
	return { hub, sessions, jobs, closed: () => closed };
}

let themeInitialized = false;
async function ensureShowcaseTheme(): Promise<void> {
	if (themeInitialized) return;
	await initTheme();
	themeInitialized = true;
}

export async function renderAgentHubShowcase(entry: AgentHubShowcaseEntry): Promise<AgentHubShowcaseRender> {
	resetSettingsForTest();
	await ensureShowcaseTheme();
	await Settings.init({ inMemory: true, cwd: process.cwd() });
	Object.defineProperty(process.stdout, "rows", { value: entry.rows, configurable: true });
	Object.defineProperty(process.stdout, "columns", { value: entry.columns, configurable: true });
	const realNow = Date.now;
	Date.now = () => AGENT_HUB_FIXED_NOW_MS;
	try {
		const result = await renderScenario(entry);
		const ansiLines = fitSurface(result.lines, entry.columns, entry.rows);
		const ansi = `${ansiLines.join("\n")}\n`;
		const plainLines = ansiLines.map(line => Bun.stripANSI(line.replaceAll("\x1b_pi:c\x07", "")));
		const asciiLines = plainLines.map(line => {
			const ascii = toAsciiNoColor(line);
			if (visibleWidth(ascii) <= entry.columns) return ascii;
			return `${truncateToWidth(ascii, Math.max(0, entry.columns - 3), Ellipsis.Omit)}...`;
		});
		const plain = `${plainLines.join("\n")}\n`;
		const ascii = `${asciiLines.join("\n")}\n`;
		return {
			stateId: entry.stateId,
			columns: entry.columns,
			rows: entry.rows,
			renderMode: entry.renderMode,
			...(entry.scroll ? { scroll: entry.scroll } : {}),
			ansi: entry.renderMode === "ascii-no-color" ? ascii : ansi,
			text: entry.renderMode === "ascii-no-color" ? ascii : plain,
			...result.extra,
		};
	} finally {
		Date.now = realNow;
		resetSettingsForTest();
	}
}

class AttachShowcaseTransport implements AttachedSessionTransport {
	readonly controls: Array<{ operation: string; input: Record<string, unknown> }> = [];
	readonly info: Record<string, unknown>;
	transcriptItems: Record<string, unknown>[];
	asks: Record<string, unknown>[] = [];
	permissions: Record<string, unknown>[] = [];
	gates: Record<string, unknown>[] = [];

	constructor(options: {
		label?: string;
		cwd?: string;
		entries?: Record<string, unknown>[];
		pending?: boolean;
	}) {
		this.info = {
			sessionId: "review-2",
			name: options.label ?? "Review",
			cwd: options.cwd ?? "~/repo/.worktrees/review",
			streaming: false,
		};
		this.transcriptItems = options.entries ?? [
			attachMessageEntry("review-0", "user", "Please review the attach ownership flow.", "2026-12-17T02:59:00.000Z"),
			attachMessageEntry("review-1", "assistant", "Checking the session ownership boundary."),
			attachMessageEntry("review-2", "assistant", "The child is registered; checking cancellation next."),
		];
		if (options.pending) {
			this.asks = [
				{
					id: "ask-1",
					question: "Which plan should I implement?",
					options: ["Plan A", "Plan B"],
					interaction: "selector",
					controls: [],
					recommendedIndex: 0,
				},
			];
			this.permissions = [
				{
					id: "perm-1",
					toolCall: {
						toolCallId: "tool-1",
						toolName: "bash",
						title: "echo hi",
						kind: "execute",
						status: "pending",
						rawInput: { command: "echo hi" },
						content: [{ type: "content", content: { type: "text", text: "$ echo hi" } }],
						locations: [{ path: "/tmp/review-child" }],
					},
					options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
					expiresAt: "2099-01-01T00:00:00.000Z",
				},
			];
			this.gates = [
				{
					gate_id: "gate-1",
					tag: "pending",
					stage: "plan",
					kind: "approval",
					schema: { type: "object", properties: { decision: { enum: ["approve"] } } },
					context: { title: "Approve the plan?" },
					options: [{ value: { decision: "approve" }, label: "Approve" }],
				},
			];
		}
	}

	async query(query: string): Promise<Record<string, unknown>> {
		switch (query) {
			case "session.info":
				return { ok: true, result: { ...this.info } };
			case "session.checkpoint":
				return {
					ok: true,
					result: {
						checkpointToken: "cp-7-5",
						checkpoint: { revision: 2, generation: 7, seq: 5, idle: false },
					},
				};
			case "transcript.list":
				return { ok: true, page: { items: [...this.transcriptItems], complete: true, revision: "rev-1" } };
			case "ask.requests.list":
				return { ok: true, page: { items: [...this.asks], complete: true, revision: "rev-1" } };
			case "permission.requests.list":
				return { ok: true, result: { sessionId: "review-2", enabled: true, requests: [...this.permissions] } };
			case "workflow.gates.list":
				return { ok: true, page: { items: [...this.gates], complete: true, revision: "rev-1" } };
			case "turn.result":
				return { ok: true, result: { status: "terminal_ok" } };
			default:
				return { ok: false, error: { code: "unavailable", message: `Unknown query ${query}` } };
		}
	}

	async control(operation: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
		this.controls.push({ operation, input });
		if (operation === "ask.answer") this.asks = this.asks.filter(ask => ask.id !== input.id);
		if (operation === "permission.respond")
			this.permissions = this.permissions.filter(request => request.id !== input.id);
		if (operation === "workflow.gate_answer") this.gates = this.gates.filter(gate => gate.gate_id !== input.id);
		switch (operation) {
			case "ask.answer":
				return { ok: true, result: { kind: "commit" } };
			case "permission.respond":
				return { ok: true, result: { accepted: true } };
			case "workflow.gate_answer":
				return { ok: true, result: { status: "accepted" } };
			case "turn.prompt":
				return { ok: true, result: { commandId: "cmd", turnId: "turn", clientRef: input.clientRef } };
			case "turn.steer":
				return { ok: true, result: { accepted: true, queued: true } };
			default:
				return { ok: false, error: { code: "unknown_operation", message: operation } };
		}
	}

	async operatorAbort(): Promise<Record<string, unknown>> {
		return { aborted: true, turn: "stopped" };
	}

	async closeSession(): Promise<Record<string, unknown>> {
		return { status: "closed" };
	}
}

async function createAttachShowcase(
	options: {
		label?: string;
		cwd?: string;
		entries?: Record<string, unknown>[];
		pending?: boolean;
		controlMode?: boolean;
	} = {},
) {
	const transport = new AttachShowcaseTransport(options);
	const attached = new AttachedSession({
		agentDir: "/unused",
		sessionId: "review-2",
		pollIntervalMs: 0,
		controlMode: options.controlMode === true,
		transport,
	});
	await attached.start();
	attached.receiveAttachment(7, false);
	const component = new AttachTerminalComponent(
		attached,
		() => {},
		() => {},
	);
	await flush(12);
	return { attached, component, transport };
}

async function renderScenario(entry: AgentHubShowcaseEntry): Promise<{
	lines: string[];
	extra?: { returnedToMain?: boolean; draftPreserved?: boolean };
}> {
	const key = (...keys: string[]) => {
		for (const input of keys) target.hub.handleInput(input);
	};
	let target!: ReturnType<typeof createHub>;
	const cjk = entry.stateId === "sessions-cjk-narrow" || entry.stateId === "attach-cjk-narrow";
	const base = createBase(cjk);
	const baseSetup = () => {
		target = createHub(base, { jobs: baseJobsSnapshot() });
	};
	const wait = () => flush();

	switch (entry.stateId) {
		case "sessions-empty": {
			const emptyBase = createBase();
			const emptyRegistry = new SessionObserverRegistry();
			emptyRegistry.setMainSession();
			const sessions = new SessionObserverOverlayComponent(emptyRegistry, () => {}, [], {
				startOnRoster: true,
				requestRender: () => {},
			});
			const hub = new SessionHub(
				sessions,
				emptyBase.ledger,
				createJobsController({ ...EMPTY_JOBS_SNAPSHOT }),
				["ctrl+s"],
				{ close: () => {}, requestRender: () => {} },
				"Sessions",
				undefined,
				{ parentLabel: "0-Main", formatKey: key => (key === "ctrl+s" ? "Ctrl+S" : key) },
			);
			return { lines: hub.render(entry.columns) };
		}
		case "sessions-mixed-roster":
		case "sessions-cjk-narrow": {
			baseSetup();
			return { lines: target.hub.render(entry.columns) };
		}
		case "sessions-task-detail-running": {
			target = createHub(base, { id: "scout", jobs: baseJobsSnapshot() });
			base.bus.emit(TASK_SUBAGENT_EVENT_CHANNEL, {
				id: "scout",
				event: {
					type: "message_start",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "Inspecting the workspace layout." }],
						timestamp: AGENT_HUB_FIXED_NOW_MS,
					} as AssistantMessage,
				},
			});
			target.sessions.refreshFromRegistry();
			return { lines: target.hub.render(entry.columns) };
		}
		case "sessions-gjc-detail-running": {
			target = createHub(base, { id: "review-2", jobs: baseJobsSnapshot() });
			await wait();
			return { lines: target.hub.render(entry.columns) };
		}
		case "sessions-gjc-detail-scroll": {
			const longEntries = Array.from({ length: 60 }, (_, index) =>
				assistantEntry(`review-${index}`, `Transcript line ${index} for the hosted session.`),
			);
			base.hosted.setEntries("review-2", longEntries);
			target = createHub(base, { id: "review-2", jobs: baseJobsSnapshot() });
			await wait();
			if (entry.scroll === "top") key("g");
			else if (entry.scroll === "middle") {
				key("g");
				for (let i = 0; i < 6; i++) key("\x1b[6~");
			} else key("G");
			return { lines: target.hub.render(entry.columns) };
		}
		case "sessions-gjc-steer-draft": {
			target = createHub(base, { id: "review-2", jobs: baseJobsSnapshot() });
			await wait();
			key("i");
			for (const char of "Keep the review read-only; report the ownership issue.") key(char);
			return { lines: target.hub.render(entry.columns) };
		}
		case "sessions-gjc-idle-prompt": {
			target = createHub(base, { id: "docs-3", jobs: baseJobsSnapshot() });
			await wait();
			key("i");
			for (const char of "Summarize the findings.") key(char);
			return { lines: target.hub.render(entry.columns) };
		}
		case "sessions-gjc-sending": {
			const pendingBase = createBase();
			pendingBase.hosted.setSteer("review-2", "pending");
			target = createHub(pendingBase, { id: "review-2", jobs: baseJobsSnapshot() });
			await wait();
			key("i", "c", "h", "e", "c", "k", "\r");
			await wait();
			return { lines: target.hub.render(entry.columns) };
		}
		case "sessions-gjc-queued": {
			const queuedBase = createBase();
			queuedBase.hosted.setSteer("review-2", "queued");
			target = createHub(queuedBase, { id: "review-2", jobs: baseJobsSnapshot() });
			await wait();
			key("i", "c", "h", "e", "c", "k", "\r");
			await wait();
			return { lines: target.hub.render(entry.columns) };
		}
		case "sessions-gjc-rejected": {
			const rejectedBase = createBase();
			rejectedBase.hosted.setSteer("review-2", "reject");
			target = createHub(rejectedBase, { id: "review-2", jobs: baseJobsSnapshot() });
			await wait();
			key("i", "k", "e", "e", "p", "\r");
			await wait();
			return { lines: target.hub.render(entry.columns) };
		}
		case "sessions-gjc-uncertain": {
			const uncertainBase = createBase();
			uncertainBase.hosted.setSteer("review-2", "uncertain");
			target = createHub(uncertainBase, { id: "review-2", jobs: baseJobsSnapshot() });
			await wait();
			key("i", "r", "e", "t", "r", "y", "\r");
			await wait();
			return { lines: target.hub.render(entry.columns) };
		}
		case "sessions-paused-task": {
			target = createHub(base, { id: "tests", jobs: baseJobsSnapshot() });
			key("i");
			return { lines: target.hub.render(entry.columns) };
		}
		case "sessions-completed-task": {
			target = createHub(base, { id: "docs", jobs: baseJobsSnapshot() });
			key("i");
			return { lines: target.hub.render(entry.columns) };
		}
		case "sessions-closed-gjc": {
			target = createHub(base, { id: "legacy-4", jobs: baseJobsSnapshot() });
			key("i");
			return { lines: target.hub.render(entry.columns) };
		}
		case "sessions-follow-new-output": {
			target = createHub(base, { id: "review-2", jobs: baseJobsSnapshot() });
			await wait();
			key("g");
			base.hosted.setEntries("review-2", [
				assistantEntry("review-0", "Checking the session ownership boundary."),
				assistantEntry("review-1", "The child is registered; checking cancellation next."),
				assistantEntry("review-2", "New live output arrived after manual scrolling."),
			]);
			base.hosted.emit("review-2", {
				type: "tool_execution_start",
				toolCallId: "call-1",
				toolName: "read",
				args: { path: "src/sdk/broker/broker.ts" },
			});
			await wait();
			return { lines: target.hub.render(entry.columns) };
		}
		case "sessions-print-child": {
			const printBase = createBase(false, [
				{
					handle: "print-2",
					sessionId: "print-child-2",
					label: "Review · print parent",
					cwd: "~/repo/print",
					behavior: "running",
					entries: [assistantEntry("print-0", "Child activity stays out of clean parent stdout.")],
				},
			]);
			target = createHub(printBase, { id: "print-2", jobs: baseJobsSnapshot() });
			await wait();
			return { lines: target.hub.render(entry.columns) };
		}
		case "sessions-acp-child": {
			const acpBase = createBase(false, [
				{
					handle: "acp-2",
					sessionId: "acp-child-2",
					label: "Review · ACP parent",
					cwd: "~/repo/acp",
					behavior: "idle",
					entries: [assistantEntry("acp-0", "Child activity is namespaced under the parent tool call.")],
				},
			]);
			target = createHub(acpBase, { id: "acp-2", jobs: baseJobsSnapshot() });
			await wait();
			return { lines: target.hub.render(entry.columns) };
		}
		case "sessions-nested-owner-closing": {
			const nestedBase = createBase(false, [
				{
					handle: "nested-6",
					sessionId: "nested-owner-6",
					label: "Nested review · depth 2",
					cwd: "~/repo/nested",
					behavior: "closing",
					entries: [assistantEntry("nested-0", "Nested owner closing; root capacity remains charged.")],
				},
			]);
			target = createHub(nestedBase, { id: "nested-6", jobs: baseJobsSnapshot() });
			await wait();
			return { lines: target.hub.render(entry.columns) };
		}
		case "jobs-failure-latch": {
			target = createHub(base, { initial: "Sessions", jobs: baseJobsSnapshot() });
			return { lines: target.hub.render(entry.columns) };
		}
		case "jobs-list": {
			target = createHub(base, { initial: "Jobs", jobs: baseJobsSnapshot() });
			return { lines: target.hub.render(entry.columns) };
		}
		case "jobs-detail": {
			target = createHub(base, { initial: "Jobs", id: "build-watch", jobs: baseJobsSnapshot() });
			return { lines: target.hub.render(entry.columns) };
		}
		case "jobs-confirm": {
			target = createHub(base, { initial: "Jobs", id: "build-watch", jobs: baseJobsSnapshot() });
			key("j", "j", "j", "j", "\r");
			return { lines: target.hub.render(entry.columns) };
		}
		case "irc-unread": {
			for (let i = 0; i < 40; i++) {
				base.ledger.observe({
					observationId: `irc-${i}`,
					text: `Message ${i} from the IRC room`,
					timestamp: AGENT_HUB_FIXED_NOW_MS - (40 - i) * 1000,
					from: "alpha",
					to: "beta",
					kind: "incoming",
				});
			}
			target = createHub(base, { initial: "IRC", jobs: baseJobsSnapshot() });
			return { lines: target.hub.render(entry.columns) };
		}
		case "irc-scroll": {
			for (let i = 0; i < 60; i++) {
				base.ledger.observe({
					observationId: `irc-${i}`,
					text: `Message ${i} from the IRC room with enough words to wrap across lines safely`,
					timestamp: AGENT_HUB_FIXED_NOW_MS - (60 - i) * 1000,
					from: "alpha",
					to: "beta",
					kind: "incoming",
				});
			}
			target = createHub(base, { initial: "IRC", jobs: baseJobsSnapshot() });
			if (entry.scroll === "top") key("g");
			else if (entry.scroll === "middle") {
				key("g");
				key("\x1b[6~");
			} else key("G");
			return { lines: target.hub.render(entry.columns) };
		}
		case "irc-elision": {
			for (let i = 0; i < 600; i++) {
				base.ledger.observe({
					observationId: `irc-${i}`,
					text: `Retained message ${i} ${"detail ".repeat(24)}`,
					timestamp: AGENT_HUB_FIXED_NOW_MS - (600 - i) * 1000,
					from: "alpha",
					to: "beta",
					kind: "incoming",
				});
			}
			target = createHub(base, { initial: "IRC", jobs: baseJobsSnapshot() });
			key("g");
			return { lines: target.hub.render(entry.columns) };
		}
		case "irc-empty": {
			target = createHub(base, { initial: "IRC", jobs: baseJobsSnapshot() });
			return { lines: target.hub.render(entry.columns) };
		}
		case "attach-read-only-refusal": {
			const attach = await createAttachShowcase();
			attach.component.handleInput("i");
			const lines = attach.component.render(entry.columns);
			attach.component.dispose();
			await attach.attached.stop();
			return { lines };
		}
		case "attach-control-composer": {
			const attach = await createAttachShowcase({ controlMode: true });
			attach.component.handleInput("i");
			for (const char of "Keep the review read-only; report the ownership issue.") {
				attach.component.handleInput(char);
			}
			const lines = attach.component.render(entry.columns);
			attach.component.dispose();
			await attach.attached.stop();
			return { lines, extra: { draftPreserved: true } };
		}
		case "attach-pending-gate": {
			const attach = await createAttachShowcase({ pending: true, controlMode: true });
			attach.component.handleInput("p");
			attach.component.handleInput("3");
			attach.component.handleInput("\r");
			await flush(2);
			const lines = attach.component.render(entry.columns);
			attach.component.dispose();
			await attach.attached.stop();
			return { lines };
		}
		case "attach-close-confirm": {
			const attach = await createAttachShowcase({ controlMode: true });
			attach.component.handleInput("X");
			const lines = attach.component.render(entry.columns);
			attach.component.dispose();
			await attach.attached.stop();
			return { lines };
		}
		case "attach-reconnecting": {
			const attach = await createAttachShowcase();
			attach.attached.markReconnecting();
			await flush(4);
			const lines = attach.component.render(entry.columns);
			attach.component.dispose();
			await attach.attached.stop();
			return { lines };
		}
		case "attach-unavailable": {
			const attach = await createAttachShowcase();
			attach.attached.markUnavailable();
			await flush(4);
			const lines = attach.component.render(entry.columns);
			attach.component.dispose();
			await attach.attached.stop();
			return { lines };
		}
		case "attach-generation-replaced": {
			const attach = await createAttachShowcase({ controlMode: true });
			attach.transport.transcriptItems = [
				attachMessageEntry("gen8", "user", "Prompt after host restart."),
				attachMessageEntry("gen8-reply", "assistant", "Generation 8 replaced the previous host stream."),
			];
			attach.attached.receiveAttachment(8, false);
			await flush(20);
			const lines = attach.component.render(entry.columns);
			attach.component.dispose();
			await attach.attached.stop();
			return { lines };
		}
		case "attach-roster": {
			const attach = await createAttachShowcase({ controlMode: true });
			attach.component.handleInput("\x1b");
			const lines = attach.component.render(entry.columns);
			attach.component.dispose();
			await attach.attached.stop();
			return { lines };
		}
		case "attach-read-only-scroll": {
			const entries = Array.from({ length: 60 }, (_, index) => ({
				id: `attach-scroll-${index}`,
				type: "message",
				role: index % 2 === 0 ? "user" : "assistant",
				body: `Attach transcript line ${index} for the hosted session.`,
				ts: `2026-12-17T02:59:${String(index % 60).padStart(2, "0")}.000Z`,
			}));
			const attach = await createAttachShowcase({ entries });
			if (entry.scroll === "top") attach.component.handleInput("g");
			else if (entry.scroll === "middle") {
				attach.component.handleInput("g");
				for (let i = 0; i < 5; i++) attach.component.handleInput("\x1b[6~");
			} else attach.component.handleInput("G");
			const lines = attach.component.render(entry.columns);
			attach.component.dispose();
			await attach.attached.stop();
			return { lines };
		}
		case "attach-print-child": {
			const attach = await createAttachShowcase({
				label: "Review · print parent",
				cwd: "~/repo/print-child",
				entries: [
					attachMessageEntry("print-0", "user", "Started by a print parent; attach works while it runs."),
					attachMessageEntry("print-1", "assistant", "Child output stays out of clean parent stdout."),
				],
			});
			const lines = attach.component.render(entry.columns);
			attach.component.dispose();
			await attach.attached.stop();
			return { lines };
		}
		case "attach-acp-child": {
			const attach = await createAttachShowcase({
				label: "Review · ACP parent",
				cwd: "~/repo/acp-child",
				entries: [
					attachMessageEntry("acp-0", "user", "Started from a hosted ACP parent session."),
					attachMessageEntry(
						"acp-1",
						"assistant",
						"Parent host outlives editor disconnect; child remains attachable.",
					),
				],
			});
			const lines = attach.component.render(entry.columns);
			attach.component.dispose();
			await attach.attached.stop();
			return { lines };
		}
		case "attach-pending-permission": {
			const attach = await createAttachShowcase({ pending: true, controlMode: true });
			attach.component.handleInput("p");
			attach.component.handleInput("2");
			attach.component.handleInput("\r");
			await flush(2);
			const lines = attach.component.render(entry.columns);
			attach.component.dispose();
			await attach.attached.stop();
			return { lines };
		}
		case "attach-capacity-refusal": {
			const attach = await createAttachShowcase({
				label: "Review · capacity refused",
				entries: [
					attachMessageEntry("cap-0", "user", "Spawn another child under this root."),
					attachMessageEntry(
						"cap-1",
						"assistant",
						"Hosted child cap 4 reached for this root. Close an existing child and wait for confirmed release.",
					),
				],
			});
			const lines = attach.component.render(entry.columns);
			attach.component.dispose();
			await attach.attached.stop();
			return { lines };
		}
		case "attach-cjk-narrow": {
			const attach = await createAttachShowcase({
				label: "리뷰 세션 · 日本語",
				entries: [
					attachMessageEntry("cjk-0", "user", "한국어 검토를 시작합니다."),
					attachMessageEntry("cjk-1", "assistant", "日本語のレビュー結果と中文说明を表示します。"),
				],
			});
			const lines = attach.component.render(entry.columns);
			attach.component.dispose();
			await attach.attached.stop();
			return { lines };
		}
		case "return-main-draft": {
			let returned = false;
			const sessions = new SessionObserverOverlayComponent(
				base.registry,
				() => {
					returned = true;
				},
				[],
				{ startOnRoster: true, requestRender: () => {} },
			);
			const hub = new SessionHub(
				sessions,
				base.ledger,
				createJobsController(baseJobsSnapshot()),
				["ctrl+s"],
				{
					close: () => {
						returned = true;
					},
					requestRender: () => {},
				},
				"Sessions",
				undefined,
				{ parentLabel: "0-Main", formatKey: key => (key === "ctrl+s" ? "Ctrl+S" : key) },
			);
			hub.handleInput("\x1b");
			const editor = new Input();
			editor.setValue("main draft preserved");
			return {
				lines: editor.render(entry.columns),
				extra: { returnedToMain: returned, draftPreserved: editor.getValue() === "main draft preserved" },
			};
		}
	}
}
