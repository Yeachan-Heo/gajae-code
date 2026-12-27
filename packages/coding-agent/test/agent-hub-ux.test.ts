import { beforeAll, expect, test } from "bun:test";
import type { AgentEvent } from "@gajae-code/agent-core";
import { type MouseEvent, visibleWidth } from "@gajae-code/tui";
import {
	formatAttachCommand,
	formatAttachCommandAffordance,
	resolveAttachCommandLauncher,
} from "../src/modes/attach-command";
import type { JobsOverlayController } from "../src/modes/components/jobs-overlay";
import { SessionHub } from "../src/modes/components/session-hub";
import { SessionObserverOverlayComponent } from "../src/modes/components/session-observer-overlay";
import { IrcObservationLedger } from "../src/modes/irc-observation-ledger";
import { EMPTY_JOBS_SNAPSHOT, type JobsSnapshot } from "../src/modes/jobs-observer";
import { SessionObserverRegistry } from "../src/modes/session-observer-registry";
import { initTheme } from "../src/modes/theme/theme";
import {
	type SubsessionChild,
	SubsessionError,
	SubsessionService,
	type SubsessionTranscriptPage,
	type SubsessionTurn,
} from "../src/sdk/subsession-service";
import type { TurnResultPage } from "../src/sdk/turn-result";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "../src/task/types";
import { EventBus } from "../src/utils/event-bus";

beforeAll(() => initTheme());
const flush = async (rounds = 4) => {
	for (let i = 0; i < rounds; i++) await Bun.sleep(0);
};

interface FixtureOptions {
	initial?: "Sessions" | "Jobs" | "IRC";
	id?: string;
	jobs?: JobsSnapshot;
	withTasks?: boolean;
	attachAgentDir?: string;
	copyToClipboard?: (text: string) => unknown;
}

async function fixture(options: FixtureOptions = {}) {
	const registry = new SessionObserverRegistry();
	const bus = new EventBus();
	registry.setMainSession();
	registry.subscribeToEventBus(bus);
	const ledger = new IrcObservationLedger();
	const listeners = new Map<string, (event?: AgentEvent) => void>();
	const results = new Map<string, "in_flight" | "terminal_ok">([
		["alpha", "in_flight"],
		["beta", "terminal_ok"],
	]);
	const steerCalls: { id: string; text: string; requestKey: string; turn: SubsessionTurn }[] = [];
	const promptCalls: {
		id: string;
		text: string;
		requestKey: string;
		expectedTurn: SubsessionTurn | null | undefined;
	}[] = [];
	let steerHandler: (id: string, text: string, key: string) => Promise<"queued" | "acknowledged"> = async () =>
		"queued";
	const children = new Map<string, SubsessionChild>();
	const service = new SubsessionService(
		{
			async spawn({ requestKey: id }) {
				const child: SubsessionChild = {
					sessionId: id,
					cwd: `/repo/${id}`,
					transcriptRef: id,
					initialTurn: { clientRef: `${id}-turn`, commandId: `${id}-command`, turnId: `${id}-turn` },
					async read() {
						return {
							entries: Array.from({ length: 12 }, (_, i) => ({
								id: `${id}-${i}`,
								text: JSON.stringify({ role: "assistant", body: `${id} line ${i}` }),
							})),
							truncated: false,
							retentionGap: false,
						} satisfies SubsessionTranscriptPage;
					},
					async result() {
						return { status: results.get(id) ?? "in_flight" };
					},
					subscribe(listener) {
						listeners.set(id, listener);
						return () => {
							if (listeners.get(id) === listener) listeners.delete(id);
						};
					},
					async steer(text, requestKey, turn) {
						steerCalls.push({ id, text, requestKey, turn });
						return steerHandler(id, text, requestKey);
					},
					async prompt(text, clientRef, expectedTurn) {
						promptCalls.push({ id, text, requestKey: clientRef, expectedTurn });
						return { clientRef, turnId: `${id}-next`, commandId: `${id}-next` };
					},
					async close() {
						return "closed";
					},
					async cancelTurn() {
						return "cancelled";
					},
				};
				children.set(id, child);
				return child;
			},
		},
		{ async connect() {}, assertCurrent() {}, async close() {} },
		{ allowPersistedChildren: true },
	);
	const alpha = await service.spawn({ requestKey: "alpha", prompt: "seed", label: "Review" });
	const beta = await service.spawn({ requestKey: "beta", prompt: "seed", label: "Docs" });
	const actions: string[] = [];
	const sessions = new SessionObserverOverlayComponent(registry, () => actions.push("editor"), [], {
		startOnRoster: true,
		hosted: () => service.focusRoster(),
		service,
		intervene: async (id, text) => {
			actions.push(`steer:${id}:${text}`);
		},
		requestRender: () => {},
		attachAgentDir: options.attachAgentDir ?? "/tmp/gjc-agent",
		copyToClipboard: options.copyToClipboard,
	});
	const offRoster = service.onRosterChange(() => sessions.refreshFromRegistry());
	const jobs: JobsOverlayController & { acked: boolean } = {
		acked: false,
		acknowledgeFailures() {
			jobs.acked = true;
		},
		getSnapshot: () => options.jobs ?? { ...EMPTY_JOBS_SNAPSHOT },
		getMonitorOutput: () => "output",
		cancelMonitor: () => true,
		deleteCron: () => true,
	};
	const hub = new SessionHub(
		sessions,
		ledger,
		jobs,
		["ctrl+s"],
		{ close: () => actions.push("editor"), requestRender: () => {} },
		options.initial ?? "Sessions",
		options.id,
		{ parentLabel: "0-Main", formatKey: key => (key === "ctrl+s" ? "Ctrl+S" : key) },
	);
	if (options.withTasks !== false) {
		for (const [index, task] of [
			{ id: "scout", description: "Scout", status: "started" },
			{ id: "tests", description: "Tests", status: "paused" },
			{ id: "docs-task", description: "Docs task", status: "completed" },
			{ id: "verify", description: "Verify", status: "failed" },
		].entries()) {
			bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				id: task.id,
				description: task.description,
				agent: "executor",
				status: task.status,
				index,
			});
		}
	}
	const keys = (...inputs: string[]) => {
		for (const input of inputs) hub.handleInput(input);
	};
	const view = (columns = 120, rows = 36) => {
		Object.defineProperty(process.stdout, "rows", { value: rows, configurable: true });
		const lines = hub.render(columns);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(columns);
		expect(lines.length).toBeLessThanOrEqual(rows);
		return Bun.stripANSI(lines.join("\n"));
	};
	const dispose = async () => {
		offRoster();
		hub.dispose();
		await service.dispose();
	};
	return {
		hub,
		sessions,
		jobs,
		ledger,
		registry,
		bus,
		service,
		children,
		listeners,
		actions,
		alpha,
		beta,
		steerCalls,
		promptCalls,
		focus: (id: string) => sessions.focusChild(id),
		setSteerHandler(fn: typeof steerHandler) {
			steerHandler = fn;
		},
		keys,
		view,
		dispose,
	};
}

test("roster reports mixed Task/GJC states and Jobs excludes session-backed task jobs", async () => {
	const f = await fixture({
		jobs: {
			...EMPTY_JOBS_SNAPSHOT,
			jobs: [
				{
					id: "task-backed",
					kind: "task",
					label: "Hosted turn alpha / turn",
					status: "running",
					generation: "one",
					backgrounded: true,
					deliveryState: "pending",
				},
				{
					id: "bash-job",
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
					id: "failed-job",
					kind: "bash",
					label: "CI delivery",
					generation: "three",
					status: "failed",
					backgrounded: true,
					deliveryState: "failed-visible",
					errorText: "delivery failed",
				},
			],
		},
	});
	await flush();
	const roster = f.view(160, 36);
	expect(roster).toContain("[Sessions 6 !1]");
	expect(roster).toContain("Running 2");
	expect(roster).toContain("Finished 2");
	expect(roster).toContain("Error 1");
	expect(roster).toContain("Paused 1");
	expect(roster).toContain("Task 4 / GJC 2");
	expect(f.jobs.acked).toBe(false);
	f.keys("\t");
	const jobsView = f.view(120, 36);
	expect(f.jobs.acked).toBe(true);
	expect(jobsView).toContain("CI delivery");
	expect(jobsView).not.toContain("Hosted turn alpha");
	expect(jobsView).toContain("Failed 1");
	await f.dispose();
});

test("wide hub splits roster and transcript while narrow replaces roster; tab round trips retain target and draft", async () => {
	const f = await fixture({ withTasks: false });
	f.focus(f.alpha.handle);
	await flush();
	const wide = f.view(120, 36);
	expect(wide.split("\n").some(line => line.includes("Sessions [") && line.includes("Review [GJC]"))).toBe(true);
	f.keys("i");
	for (const char of "draft stays") f.keys(char);
	expect(f.view(80, 24)).toContain("Steer Review · GJC");
	f.keys("\x1b", "\t");
	expect(f.view(120, 36)).toContain("[Jobs 0]");
	f.keys("\t");
	expect(f.view(120, 36)).toContain("[IRC 0 unread]");
	f.keys("\x1b[Z", "\x1b[Z");
	const back = f.view(80, 24);
	expect(back).toContain("Review [GJC]");
	expect(back).not.toContain("Sessions [");
	f.keys("i");
	expect(f.view(80, 24)).toContain("draft stays");
	await f.dispose();
});

test("hub forwards session transcript clicks to the active viewer", async () => {
	const f = await fixture({ withTasks: false });
	f.focus(f.alpha.handle);
	await flush();
	const lines = f.view(120, 36).split("\n");
	const target = lines.findIndex(line => line.includes("alpha line 8"));
	expect(target).toBeGreaterThan(0);
	f.hub.handleMouse({
		kind: "click",
		button: 0,
		x: 100,
		y: target + 1,
		localX: 100,
		localY: target + 1,
	} as MouseEvent);
	expect(f.sessions.selectedEntryId).toBe("alpha-8:text:0");
	f.hub.handleMouse({
		kind: "click",
		button: 0,
		x: 5,
		y: target + 1,
		localX: 5,
		localY: target + 1,
	} as MouseEvent);
	expect(f.sessions.selectedEntryId).toBe("alpha-8:text:0");
	const nextTarget = lines.findIndex(line => line.includes("alpha line 5"));
	expect(nextTarget).toBeGreaterThan(0);
	f.hub.handleMouse({
		kind: "click",
		button: 0,
		x: 100,
		y: nextTarget + 1,
		localX: 100,
		localY: nextTarget + 1,
	} as MouseEvent);
	expect(f.sessions.selectedEntryId).toBe("alpha-5:text:0");
	const narrowLines = f.view(80, 24).split("\n");
	const narrowTarget = narrowLines.findIndex(line => /alpha line \d+/.test(line));
	expect(narrowTarget).toBeGreaterThan(0);
	const expected = /alpha line (\d+)/.exec(narrowLines[narrowTarget]!)?.[1];
	expect(expected).toBeDefined();
	f.hub.handleMouse({
		kind: "click",
		button: 0,
		x: 40,
		y: narrowTarget + 1,
		localX: 40,
		localY: narrowTarget + 1,
	} as MouseEvent);
	expect(f.sessions.selectedEntryId).toBe(`alpha-${expected}:text:0`);
	await f.dispose();
});

test("idle hosted target opens prompt composer and accepts a turn reference without steering", async () => {
	const f = await fixture({ withTasks: false });
	f.focus(f.beta.handle);
	await flush();
	const initial = f.view(120, 36);
	expect(initial).toContain("Docs [GJC] [Finished]");
	expect(initial).toContain("prompt available");
	f.keys("i");
	const composer = f.view(120, 36);
	expect(composer).toContain("Prompt Docs · GJC · idle");
	expect(composer).toContain("Enter:send prompt");
	for (const char of "summarize") f.keys(char);
	f.keys("\r");
	await flush();
	expect(f.promptCalls).toHaveLength(1);
	expect(f.promptCalls[0]).toMatchObject({ id: "beta", text: "summarize", expectedTurn: null });
	expect(f.promptCalls[0]!.requestKey.length).toBeGreaterThan(0);
	expect(f.steerCalls).toHaveLength(0);
	const accepted = f.view(120, 36);
	expect(accepted).toMatch(/Prompt accepted for beta · turn \S+\./);
	expect(accepted).not.toContain("summarize");
	await f.dispose();
});

test("idle hosted prompt rejected at admission retains the draft and never becomes steering", async () => {
	const f = await fixture({ withTasks: false });
	const beta = f.children.get("beta")!;
	const calls: Array<{ text: string; expectedTurn: SubsessionTurn | null | undefined }> = [];
	beta.prompt = async (text, _clientRef, expectedTurn) => {
		calls.push({ text, expectedTurn });
		throw Object.assign(new Error("Session is not idle."), { code: "busy" });
	};
	f.focus(f.beta.handle);
	await flush();
	f.keys("i");
	for (const char of "race") f.keys(char);
	f.keys("\r");
	await flush();
	expect(calls).toEqual([{ text: "race", expectedTurn: null }]);
	expect(f.steerCalls).toHaveLength(0);
	expect(f.promptCalls).toHaveLength(0);
	const rejected = f.view(120, 36);
	expect(rejected).toContain("Session is not idle.");
	expect(rejected).toContain("race");
	expect(rejected).not.toContain("Prompt accepted");
	await f.dispose();
});

test("sending locks navigation and Enter until the single steer settles", async () => {
	const f = await fixture({ withTasks: false });
	f.focus(f.alpha.handle);
	await flush();
	const pending = Promise.withResolvers<"queued">();
	f.setSteerHandler(() => pending.promise);
	f.keys("i", "c", "h", "e", "c", "k", "\r");
	await flush();
	const sending = f.view(120, 36);
	expect(sending).toContain("Sending… Navigation locked");
	expect(sending).toContain("Review [GJC]");
	f.keys("\t", "]", "[", "j", "\x1b", "\r");
	expect(f.view(120, 36)).toContain("Review [GJC]");
	expect(f.steerCalls).toHaveLength(1);
	expect(f.view(120, 36)).toContain("check");
	pending.resolve("queued");
	await flush();
	const accepted = f.view(120, 36);
	expect(accepted).toContain("Steer queued for alpha; takes effect at its next steering boundary.");
	expect(accepted).not.toContain("Sending… Navigation locked");
	await f.dispose();
});

test("ambiguous steer keeps the draft and retries with the same request identity", async () => {
	const f = await fixture({ withTasks: false });
	f.focus(f.alpha.handle);
	await flush();
	let calls = 0;
	f.setSteerHandler(async () => {
		calls++;
		if (calls === 1) throw Object.assign(new Error("lost"), { phase: "ambiguous" });
		return "queued";
	});
	f.keys("i", "r", "e", "t", "a", "i", "n", "\r");
	await flush();
	const uncertain = f.view(120, 36);
	expect(uncertain).toContain("Delivery unconfirmed; retry the same draft.");
	expect(uncertain).toContain("retain");
	f.keys("\r");
	await flush();
	expect(f.steerCalls).toHaveLength(2);
	expect(f.steerCalls[0]!.requestKey).toBe(f.steerCalls[1]!.requestKey);
	expect(f.view(120, 36)).toContain("Steer queued for alpha; takes effect at its next steering boundary.");
	await f.dispose();
});

test("paused and completed tasks name the unavailable cause and keep drafts until active again", async () => {
	const f = await fixture({ withTasks: false });
	f.bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
		id: "slow",
		description: "Slow task",
		agent: "executor",
		status: "started",
		index: 0,
	});
	f.keys("j", "\r");
	f.keys("i");
	for (const char of "hold") f.keys(char);
	f.bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
		id: "slow",
		description: "Slow task",
		agent: "executor",
		status: "paused",
		index: 0,
	});
	f.sessions.refreshFromRegistry();
	const paused = f.view(120, 36);
	expect(paused).toContain("Paused Task cannot be steered; draft retained.");
	expect(paused).not.toContain("Steer Slow task · Task");
	f.bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
		id: "slow",
		description: "Slow task",
		agent: "executor",
		status: "started",
		index: 0,
	});
	f.sessions.refreshFromRegistry();
	f.keys("i");
	expect(f.view(120, 36)).toContain("hold");
	f.keys("\x1b");
	f.bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
		id: "slow",
		description: "Slow task",
		agent: "executor",
		status: "completed",
		index: 0,
	});
	f.sessions.refreshFromRegistry();
	f.keys("i");
	expect(f.view(120, 36)).toContain("Finished Task is read-only; draft retained.");
	await f.dispose();
});

test("manual transcript anchor survives new output and resize until G resumes follow", async () => {
	const f = await fixture({ withTasks: false });
	f.focus(f.alpha.handle);
	await flush();
	f.keys("g");
	expect(f.view(120, 36)).toContain("alpha line 0");
	f.children.get("alpha")!.read = async () => ({
		entries: Array.from({ length: 16 }, (_, i) => ({
			id: `alpha-${i}`,
			text: JSON.stringify({ role: "assistant", body: `alpha line ${i}` }),
		})),
		truncated: false,
		retentionGap: false,
	});
	f.listeners.get("alpha")?.({ type: "agent_end", messages: [] });
	await flush();
	const resized = f.view(80, 24);
	expect(resized).toContain("New output — G to follow");
	expect(resized).toContain("alpha line 0");
	f.keys("G");
	await flush();
	const followed = f.view(80, 24);
	expect(followed).not.toContain("New output — G to follow");
	expect(followed).toContain("alpha line 15");
	await f.dispose();
});

test("hosted detail shows the attach command hint and copies it with a", async () => {
	const copied: string[] = [];
	const f = await fixture({
		copyToClipboard: text => {
			copied.push(text);
		},
	});
	try {
		f.focus("alpha");
		await flush(6);
		const before = f.view(120, 36);
		expect(before).toContain("attach from another terminal: gjc attach alpha --agent-dir /tmp/gjc-agent");
		expect(before).toContain("a:attach");
		f.hub.handleInput("a");
		expect(copied).toEqual(["gjc attach alpha --agent-dir /tmp/gjc-agent"]);
		expect(f.view(120, 36)).toContain(
			"Attach from another terminal: gjc attach alpha --agent-dir /tmp/gjc-agent (copied)",
		);
	} finally {
		await f.dispose();
	}
});

test("attach command quoting preserves an agent directory with spaces and quotes", async () => {
	const copied: string[] = [];
	const f = await fixture({
		attachAgentDir: "/tmp/gjc agent/it's",
		copyToClipboard: text => {
			copied.push(text);
		},
	});
	try {
		f.focus("alpha");
		await flush(6);
		expect(f.view(120, 36)).toContain(
			"attach from another terminal: gjc attach alpha --agent-dir '/tmp/gjc agent/it'\\''s'",
		);
		f.hub.handleInput("a");
		expect(copied).toEqual(["gjc attach alpha --agent-dir '/tmp/gjc agent/it'\\''s'"]);
	} finally {
		await f.dispose();
	}
});

test("attach copy waits for clipboard delivery and reports SSH failures", async () => {
	const pending: Array<ReturnType<typeof Promise.withResolvers<void>>> = [];
	const f = await fixture({
		copyToClipboard: () => {
			const deferred = Promise.withResolvers<void>();
			pending.push(deferred);
			return deferred.promise;
		},
	});
	try {
		f.focus("alpha");
		await flush(6);
		f.hub.handleInput("a");
		await flush();
		expect(pending).toHaveLength(1);
		const waiting = f.view(120, 36);
		expect(waiting).toContain("Attach from another terminal: gjc attach alpha --agent-dir /tmp/gjc-agent");
		expect(waiting).not.toContain("(copied)");
		pending[0]!.resolve();
		await flush();
		expect(f.view(120, 36)).toContain(
			"Attach from another terminal: gjc attach alpha --agent-dir /tmp/gjc-agent (copied)",
		);

		f.hub.handleInput("a");
		await flush();
		expect(pending).toHaveLength(2);
		expect(f.view(120, 36)).not.toContain("(copied)");
		pending[1]!.reject(new Error("ssh clipboard delivery failed"));
		await flush();
		const failed = f.view(120, 36);
		expect(failed).toContain("Failed to copy attach command: ssh clipboard delivery failed");
		expect(failed).not.toContain("(copied)");
	} finally {
		await f.dispose();
	}
});

test("windows attach commands default to cmd.exe quoting and offer PowerShell quoting", () => {
	expect(formatAttachCommand("alpha", "C:\\Users\\O'Brien\\gjc agent", "win32")).toBe(
		'gjc attach alpha --agent-dir "C:\\Users\\O\'Brien\\gjc agent"',
	);
	expect(formatAttachCommand("alpha", "C:\\Users\\O'Brien\\gjc agent", "win32", "powershell")).toBe(
		"gjc attach 'alpha' --agent-dir 'C:\\Users\\O''Brien\\gjc agent'",
	);
	expect(formatAttachCommandAffordance('gjc attach alpha --agent-dir "C:\\gjc agent"', "win32")).toBe(
		'cmd.exe: gjc attach alpha --agent-dir "C:\\gjc agent"',
	);
	const percentPrefix = "powershell -NoLogo -NoProfile -EncodedCommand ";
	const percentCmd = formatAttachCommand("alpha", "C:\\Users\\%USERNAME%\\gjc%PATH%", "win32");
	expect(percentCmd).not.toContain("%");
	expect(percentCmd.startsWith(percentPrefix)).toBe(true);
	const percentEncoded = percentCmd.slice(percentPrefix.length);
	expect(/^[A-Za-z0-9+/]+=*$/u.test(percentEncoded)).toBe(true);
	expect(Buffer.from(percentEncoded, "base64").toString("utf16le")).toBe(
		"gjc attach 'alpha' --agent-dir 'C:\\Users\\%USERNAME%\\gjc%PATH%'",
	);
	const percentSession = formatAttachCommand("a%PATH%", "C:\\gjc agent", "win32");
	expect(percentSession).not.toContain("%");
	expect(percentSession.startsWith(percentPrefix)).toBe(true);
	expect(Buffer.from(percentSession.slice(percentPrefix.length), "base64").toString("utf16le")).toBe(
		"gjc attach 'a%PATH%' --agent-dir 'C:\\gjc agent'",
	);
	for (const agentDir of ["C:\\Users\\a!USERNAME!\\gjc agent", "C:\\Users\\a!\\gjc"]) {
		const cmd = formatAttachCommand("alpha", agentDir, "win32");
		expect(cmd).not.toContain("!");
		const prefix = "powershell -NoLogo -NoProfile -EncodedCommand ";
		expect(cmd.startsWith(prefix)).toBe(true);
		const encoded = cmd.slice(prefix.length);
		expect(/^[A-Za-z0-9+/]+=*$/u.test(encoded)).toBe(true);
		expect(Buffer.from(encoded, "base64").toString("utf16le")).toBe(
			`gjc attach 'alpha' --agent-dir '${agentDir.replaceAll("'", "''")}'`,
		);
	}
	expect(formatAttachCommand("alpha", "C:\\Users\\a!USERNAME!\\gjc agent", "win32", "powershell")).toBe(
		"gjc attach 'alpha' --agent-dir 'C:\\Users\\a!USERNAME!\\gjc agent'",
	);
});

test("source-run attach commands use the active Bun launcher", () => {
	expect(
		resolveAttachCommandLauncher("linux", {
			argv: ["/opt/bun/bin/bun", "/repo/packages/coding-agent/src/cli.ts"],
			execPath: "/opt/bun/bin/bun",
			compiled: false,
		}),
	).toEqual(["/opt/bun/bin/bun", "/repo/packages/coding-agent/src/cli.ts"]);
	expect(
		resolveAttachCommandLauncher("linux", {
			argv: ["/opt/bun/bin/bun", "src/cli.ts"],
			execPath: "/opt/bun/bin/bun",
			cwd: "/repo/packages/coding-agent",
			compiled: false,
		}),
	).toEqual(["/opt/bun/bin/bun", "/repo/packages/coding-agent/src/cli.ts"]);
	expect(
		resolveAttachCommandLauncher("linux", {
			argv: ["/opt/bun/bin/bun", "/repo/packages/coding-agent/test/attach.test.ts"],
			execPath: "/opt/bun/bin/bun",
			compiled: false,
		}),
	).toEqual(["gjc"]);
	expect(
		resolveAttachCommandLauncher("linux", {
			argv: ["gjc"],
			execPath: "/home/user/.local/bin/gjc",
			compiled: true,
		}),
	).toEqual(["gjc"]);
	expect(
		formatAttachCommand("alpha", "/tmp/gjc agent", "linux", undefined, [
			"/opt/my bun/bun",
			"/repo/with space/cli.ts",
		]),
	).toBe("'/opt/my bun/bun' '/repo/with space/cli.ts' attach alpha --agent-dir '/tmp/gjc agent'");
	const percentLauncher = formatAttachCommand("alpha", "C:\\gjc agent", "win32", undefined, [
		"C:\\Users\\%USERNAME%\\bun.exe",
		"C:\\repo\\cli.ts",
	]);
	expect(percentLauncher).not.toContain("%");
	const prefix = "powershell -NoLogo -NoProfile -EncodedCommand ";
	expect(percentLauncher.startsWith(prefix)).toBe(true);
	expect(Buffer.from(percentLauncher.slice(prefix.length), "base64").toString("utf16le")).toBe(
		"'C:\\Users\\%USERNAME%\\bun.exe' 'C:\\repo\\cli.ts' attach 'alpha' --agent-dir 'C:\\gjc agent'",
	);
});

test("long CJK labels keep source and state badges inside narrow width", async () => {
	const f = await fixture({ withTasks: false });
	f.bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
		id: "cjk",
		description: "한국어 검토 및 日本語レビューと中文检查の非常に長い説明",
		agent: "executor",
		status: "started",
		index: 0,
	});
	const narrow = f.view(48, 24);
	expect(narrow).toContain("[Task] [Running]");
	const line = narrow.split("\n").find(row => row.includes("[Task] [Running]"));
	expect(line).toBeDefined();
	expect(visibleWidth(line!)).toBeLessThanOrEqual(48);
	await f.dispose();
});

test("short terminals collapse hub chrome so focused session content remains visible", async () => {
	const f = await fixture({ withTasks: false });
	f.focus(f.alpha.handle);
	await flush();
	const five = f.view(80, 5);
	expect(five.split("\n")).toHaveLength(5);
	expect(five).toContain("alpha line");
	await f.dispose();
});

test("uncertain prompt delivery keeps its identity across conflict and uncertain-send errors", async () => {
	for (const code of ["client_ref_conflict", "uncertain_after_send"] as const) {
		const f = await fixture({ withTasks: false });
		f.focus(f.beta.handle);
		await flush();
		const refs: string[] = [];
		f.children.get("beta")!.prompt = async (_text, clientRef) => {
			refs.push(clientRef);
			if (refs.length === 1) throw Object.assign(new Error("delivery uncertain"), { code });
			return { clientRef, turnId: "next", commandId: "next" };
		};
		f.keys("i");
		for (const char of "summarize") f.keys(char);
		f.keys("\r");
		await flush();
		expect(f.view(120, 36)).toContain("Delivery unconfirmed; retry the same draft.");
		expect(f.view(120, 36)).toContain("summarize");
		f.keys("\r");
		await flush();
		expect(refs).toHaveLength(2);
		expect(refs[0]).toBe(refs[1]);
		expect(f.view(120, 36)).toContain("Prompt accepted for beta");
		await f.dispose();
	}
});

test("a definite pre-effect prompt rejection releases the retry identity", async () => {
	const f = await fixture({ withTasks: false });
	f.focus(f.beta.handle);
	await flush();
	const refs: string[] = [];
	f.children.get("beta")!.prompt = async (_text, clientRef) => {
		refs.push(clientRef);
		if (refs.length === 1) throw Object.assign(new Error("invalid prompt"), { code: "invalid_input" });
		return { clientRef, turnId: "next", commandId: "next" };
	};
	f.keys("i");
	for (const char of "summarize") f.keys(char);
	f.keys("\r");
	await flush();
	expect(f.view(120, 36)).toContain("invalid prompt");
	expect(f.view(120, 36)).not.toContain("Delivery unconfirmed");
	f.keys("\r");
	await flush();
	expect(refs).toHaveLength(2);
	expect(refs[1]).not.toBe(refs[0]);
	await f.dispose();
});

test("a retained preflight rejection surfaces definitively while preserving the draft for a fresh attempt", async () => {
	const f = await fixture({ withTasks: false });
	f.focus(f.beta.handle);
	await flush();
	const refs: string[] = [];
	f.children.get("beta")!.prompt = async (_text, clientRef) => {
		refs.push(clientRef);
		if (refs.length === 1)
			throw new SubsessionError(
				"prompt_rejected",
				"The submission was rejected before it was accepted. It never ran and was not recorded in the transcript; submit it again.",
			);
		return { clientRef, turnId: "next", commandId: "next" };
	};
	f.keys("i");
	for (const char of "summarize") f.keys(char);
	f.keys("\r");
	await flush();
	expect(f.view(120, 36)).toContain("rejected before it was accepted");
	expect(f.view(120, 36)).toContain("summarize");
	expect(f.view(120, 36)).not.toContain("Delivery unconfirmed");
	f.keys("\r");
	await flush();
	expect(refs).toHaveLength(2);
	expect(refs[1]).not.toBe(refs[0]);
	expect(f.view(120, 36)).toContain("Prompt accepted for beta");
	await f.dispose();
});

test("short terminals size the embedded Jobs selector to the Hub body and keep selection visible", async () => {
	const f = await fixture({
		initial: "Jobs",
		withTasks: false,
		jobs: {
			...EMPTY_JOBS_SNAPSHOT,
			monitors: [
				{ id: "job-1", label: "first job", status: "running", startTime: 1 },
				{ id: "job-2", label: "second job", status: "running", startTime: 2 },
				{ id: "job-3", label: "third job", status: "running", startTime: 3 },
				{ id: "job-4", label: "fourth job", status: "running", startTime: 4 },
			],
		},
	});
	f.keys("j", "j", "j");
	const view = f.view(80, 10);
	expect(view).toContain("fourth job");
	f.keys("\r");
	expect(f.view(80, 10)).toContain("fourth job");
	await f.dispose();
});

test("hosted target is not promptable until the result query confirms idle state", async () => {
	const f = await fixture({ withTasks: false });
	const pending = Promise.withResolvers<TurnResultPage>();
	f.children.get("alpha")!.result = () => pending.promise;
	f.focus(f.alpha.handle);
	f.keys("i");
	const loading = f.view(120, 36);
	expect(loading).toContain("Waiting for target state; draft retained.");
	expect(loading).not.toContain("Steer Review · GJC");
	pending.resolve({ status: "in_flight" });
	await flush();
	f.keys("i");
	expect(f.view(120, 36)).toContain("Steer Review · GJC");
	await f.dispose();
});

test("submitting a prompt re-evaluates the hosted target and steers once running", async () => {
	const f = await fixture({ withTasks: false });
	f.focus(f.beta.handle);
	await flush();
	f.keys("i");
	for (const char of "check") f.keys(char);
	f.children.get("beta")!.result = async () => ({ status: "in_flight" });
	f.listeners.get("beta")?.({ type: "agent_end", messages: [] });
	await flush();
	f.keys("\r");
	await flush();
	expect(f.steerCalls).toHaveLength(1);
	expect(f.promptCalls).toHaveLength(0);
	await f.dispose();
});

test("Jobs keeps failed task delivery rows visible and counted", async () => {
	const f = await fixture({
		withTasks: false,
		jobs: {
			...EMPTY_JOBS_SNAPSHOT,
			jobs: [
				{
					id: "task-failed",
					kind: "task",
					label: "Hosted turn alpha",
					status: "failed",
					generation: "one",
					backgrounded: true,
					deliveryState: "failed-visible",
				},
				{
					id: "task-running",
					kind: "task",
					label: "Hosted turn beta",
					status: "running",
					generation: "two",
					backgrounded: true,
					deliveryState: "pending",
				},
			],
			foldedJobs: [
				{
					id: "folded-task-failed",
					kind: "task",
					label: "Folded task failure",
					generation: "three",
					status: "failed",
					backgrounded: true,
					deliveryState: "failed-visible",
					errorText: "delivery failed",
				},
			],
		},
	});
	f.keys("\t");
	const jobsView = f.view(120, 36);
	expect(jobsView).toContain("Hosted turn alpha");
	expect(jobsView).not.toContain("Hosted turn beta");
	expect(jobsView).toContain("Folded task failure");
	expect(jobsView).toContain("Failed 2");
	expect(f.jobs.acked).toBe(true);
	await f.dispose();
});

test("untrusted labels flatten in hub detail and preview and drop bidi controls", async () => {
	const f = await fixture({ withTasks: false });
	const child = await f.service.spawn({
		requestKey: "evil",
		prompt: "seed",
		label: "safe\nFAKE ROW\t\u202Eevil",
	});
	await flush();
	f.focus(child.handle);
	await flush();
	const detail = f.view(120, 24);
	expect(detail).not.toContain("\u202E");
	expect(detail.split("\n").some(line => line.trimStart().startsWith("FAKE ROW"))).toBe(false);
	expect(detail).toContain("safe FAKE ROW");
	const preview = Bun.stripANSI(f.sessions.renderHubDetail(80, 10, { previewKey: `GJC:${child.handle}` }).join("\n"));
	expect(preview).not.toContain("\u202E");
	expect(preview).toContain("safe FAKE ROW");
	await f.dispose();
});

test("IRC header acknowledges visible bodies before computing unread counts", async () => {
	const f = await fixture({ withTasks: false, initial: "IRC" });
	try {
		for (let i = 0; i < 3; i++)
			f.ledger.observe({
				observationId: `irc-${i}`,
				text: `message ${i}`,
				timestamp: 1,
				from: "alpha",
				to: "beta",
				kind: "incoming",
			});
		const frame = f.view(120, 36);
		expect(f.ledger.unreadCount).toBe(0);
		expect(frame).toContain("[IRC 0 unread]");
		expect(frame).toContain("0 unread · 3 retained");
		expect(frame).not.toContain("3 unread");
	} finally {
		await f.dispose();
	}
});
