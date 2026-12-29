import type { AgentEvent } from "@gajae-code/agent-core";
import type { AssistantMessage } from "@gajae-code/ai/core";
import { Input, type KeyId, truncateToWidth } from "@gajae-code/tui";
import { resetSettingsForTest, Settings } from "../../../src/config/settings";
import type { JobsOverlayController } from "../../../src/modes/components/jobs-overlay";
import { SessionHub } from "../../../src/modes/components/session-hub";
import { SessionObserverOverlayComponent } from "../../../src/modes/components/session-observer-overlay";
import type { FocusService } from "../../../src/modes/hosted-focus";
import { IrcObservationLedger } from "../../../src/modes/irc-observation-ledger";
import { EMPTY_JOBS_SNAPSHOT, type JobsSnapshot } from "../../../src/modes/jobs-observer";
import { SessionObserverRegistry } from "../../../src/modes/session-observer-registry";
import { initTheme } from "../../../src/modes/theme/theme";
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
	| "jobs-failure-latch"
	| "jobs-list"
	| "jobs-detail"
	| "jobs-confirm"
	| "irc-unread"
	| "irc-scroll"
	| "irc-elision"
	| "irc-empty"
	| "return-main-draft";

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
	"jobs-failure-latch",
	"jobs-list",
	"jobs-detail",
	"jobs-confirm",
	"irc-unread",
	"irc-scroll",
	"irc-elision",
	"irc-empty",
	"return-main-draft",
];

export interface AgentHubShowcaseEntry {
	stateId: AgentHubShowcaseStateId;
	columns: number;
	rows: number;
	renderMode: AgentHubShowcaseRenderMode;
	scroll?: AgentHubShowcaseScroll;
}

const SCROLLABLE = new Set<AgentHubShowcaseStateId>(["sessions-gjc-detail-scroll", "irc-scroll"]);
export const AGENT_HUB_SHOWCASE_ENTRIES: readonly AgentHubShowcaseEntry[] = [
	...AGENT_HUB_SHOWCASE_STATE_IDS.filter(stateId => stateId !== "sessions-cjk-narrow").flatMap(stateId => {
		if (SCROLLABLE.has(stateId)) {
			return AGENT_HUB_SHOWCASE_VIEWPORTS.flatMap(viewport =>
				(["top", "middle", "bottom"] as const).map(scroll => ({
					stateId,
					...viewport,
					renderMode: "unicode-color" as const,
					scroll,
				})),
			);
		}
		return AGENT_HUB_SHOWCASE_VIEWPORTS.map(viewport => ({
			stateId,
			...viewport,
			renderMode: "unicode-color" as const,
		}));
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
	return Bun.stripANSI(text).replace(/[─━]/g, "-").replace(/[│┃]/g, "|").replace(/…/g, "...");
}

async function flush(rounds = 4): Promise<void> {
	for (let i = 0; i < rounds; i++) await Bun.sleep(0);
}

function createBase(cjk = false) {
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
			label: cjk ? "동기화" : "Sync",
			cwd: "~/repo",
			behavior: "closing",
		},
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
		const plainLines = ansiLines.map(line => Bun.stripANSI(line));
		const asciiLines = plainLines.map(line => truncateToWidth(toAsciiNoColor(line), entry.columns));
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

async function renderScenario(entry: AgentHubShowcaseEntry): Promise<{
	lines: string[];
	extra?: { returnedToMain?: boolean; draftPreserved?: boolean };
}> {
	const key = (...keys: string[]) => {
		for (const input of keys) target.hub.handleInput(input);
	};
	let target!: ReturnType<typeof createHub>;
	const cjk = entry.stateId === "sessions-cjk-narrow";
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
			returned = returned || hub.focus === "main";
			const editor = new Input();
			editor.setValue("main draft preserved");
			return {
				lines: editor.render(entry.columns),
				extra: { returnedToMain: returned, draftPreserved: editor.getValue() === "main draft preserved" },
			};
		}
	}
}
