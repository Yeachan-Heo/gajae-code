import { beforeAll, expect, test } from "bun:test";
import { type MouseEvent, type TUI, type TuiShellHost, visibleWidth } from "@gajae-code/tui";
import { Settings } from "../src/config/settings";
import { BUILTIN_SLASH_COMMANDS } from "../src/extensibility/slash-commands";
import { SessionHub } from "../src/modes/components/session-hub";
import { SessionObserverOverlayComponent } from "../src/modes/components/session-observer-overlay";
import { ToolExecutionComponent } from "../src/modes/components/tool-execution";
import { SelectorController } from "../src/modes/controllers/selector-controller";
import { IrcObservationLedger } from "../src/modes/irc-observation-ledger";
import { EMPTY_JOBS_SNAPSHOT } from "../src/modes/jobs-observer";
import { SessionObserverRegistry } from "../src/modes/session-observer-registry";
import { initTheme } from "../src/modes/theme/theme";
import type { InteractiveModeContext } from "../src/modes/types";
import { SubsessionError } from "../src/sdk/subsession-service";
import { type BuiltinSlashCommandRuntime, executeBuiltinSlashCommand } from "../src/slash-commands/builtin-registry";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "../src/task/types";
import { SubsessionTool } from "../src/tools/subsession";
import { EventBus } from "../src/utils/event-bus";
import { createMainRootStub } from "./helpers/main-root-stub";

beforeAll(async () => {
	initTheme();
	await Settings.init({ inMemory: true });
});
test("hub autocomplete, tab and exact target dispatch share the TUI entry without clearing another draft", async () => {
	const command = BUILTIN_SLASH_COMMANDS.find(item => item.name === "hub");
	expect(command?.getArgumentCompletions?.("")?.map(item => item.value)).toEqual(["sessions ", "jobs ", "irc "]);
	const calls: unknown[][] = [];
	const runtime = {
		composer: { ownsComposer: false },
		ctx: {
			editor: {
				setText() {
					throw Error("draft cleared");
				},
			},
			showSessionObserver(...args: unknown[]) {
				calls.push(args);
			},

			showError() {
				calls.push(["error"]);
			},
		},
	} as unknown as BuiltinSlashCommandRuntime;
	for (const text of [
		"/hub",
		"/hub sessions review",
		"/hub jobs watch",
		"/hub irc",
		"/hub bad",
		"/hub sessions a b",
		"/jobs",
		"/monitors",
	])
		expect(await executeBuiltinSlashCommand(text, runtime)).toBe(true);
	expect(calls).toEqual([
		["Sessions", undefined],
		["Sessions", "review"],
		["Jobs", "watch"],
		["IRC", undefined],
		["error"],
		["error"],
		["Jobs"],
		["Jobs"],
	]);
});
test("inline help follows active context and never takes input from the child", () => {
	const { bus, keys, view } = fixture();
	bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { id: "review", agent: "executor", status: "started", index: 0 });
	expect(view()).toContain("?:help");
	keys("?");
	expect(view()).toContain("j/k:select");
	keys("?", "j", "\r", "i", "?");
	expect(view()).not.toContain("Tab/Shift");
	expect(view()).toContain("Enter:queue steer");
	keys(esc, esc, "\t", "\r", "j", "j", "j", "j", "\r");
	expect(view()).not.toContain("Tab/Shift");
	expect(view()).toContain("y:confirm");
});
test("hub forwards transcript clicks to the session viewer below its header", () => {
	const { bus, keys, hub, sessions } = fixture();
	const calls: MouseEvent[] = [];
	sessions.handleMouse = event => calls.push(event);
	bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { id: "review", agent: "executor", status: "started", index: 0 });
	hub.render(80);
	hub.handleMouse({ kind: "click", button: 0, x: 1, y: 2, localX: 1, localY: 2 });
	expect(calls).toHaveLength(0);
	keys("j", "\r");
	hub.render(80);
	hub.handleMouse({ kind: "click", button: 0, x: 1, y: 5, localX: 1, localY: 5 });
	expect(calls).toHaveLength(0);
	hub.handleMouse({ kind: "click", button: 0, x: 1, y: 6, localX: 1, localY: 6 });
	expect(calls).toHaveLength(1);
	expect(calls[0]?.localY).toBe(1);
});
test("main attention badges only while Main is hidden and keys stay with the active pane", () => {
	const { bus, keys, view, hub } = fixture();
	bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { id: "review", agent: "executor", status: "started", index: 0 });
	keys("j", "\r");
	expect(hub.focus).toBe("child");
	hub.setMainAttention(true);
	expect(view(120)).toContain("! Main needs input");
	// Hidden Main does not receive keys while the child owns input.
	expect(hub.handleInput("x")).toBe(true);
	// Return to the roster, then expose Main: the real prompt owns input and the
	// live badge clears.
	keys(esc);
	expect(hub.focus).toBe("sidebar");
	keys(esc);
	expect(hub.focus).toBe("main");
	expect(hub.mainLive).toBe(true);
	expect(view(120)).not.toContain("! Main needs input");
	expect(hub.handleInput("x")).toBe(false);
});
test("job links resolve exact details and unavailable targets do not open another row", () => {
	expect(fixture("Jobs", "watch").view()).toContain("compiling");
	expect(fixture("Jobs", "lost").view()).toContain("delivery failed");
	for (const tab of ["Jobs", "Sessions"] as const) {
		const { view } = fixture(tab, "missing");
		expect(view()).toContain("Target unavailable");
		expect(view()).not.toContain("compiling");
	}
});
function fixture(initial?: "Jobs" | "Sessions", id?: string) {
	const registry = new SessionObserverRegistry();
	registry.setMainSession();
	const bus = new EventBus();
	registry.subscribeToEventBus(bus);
	const ledger = new IrcObservationLedger();
	const actions: string[] = [];
	const close = () => {
		actions.push("editor");
	};
	const sessions = new SessionObserverOverlayComponent(registry, close, [], {
		startOnRoster: true,
		intervene: async (id, text) => {
			actions.push(`${id}:${text}`);
		},
	});
	const hub = new SessionHub(
		sessions,
		ledger,
		{
			getSnapshot: () => ({
				...EMPTY_JOBS_SNAPSHOT,
				monitors: [{ id: "watch", label: "Build", status: "running", startTime: 1 }],
				foldedJobs: [
					{
						id: "lost",
						kind: "bash",
						label: "CI",
						generation: "one",
						status: "failed",
						backgrounded: true,
						deliveryState: "failed-visible",
						errorText: "delivery failed",
					},
				],
			}),
			getMonitorOutput: () => "compiling",
			acknowledgeFailures() {
				actions.push("ack");
			},
			cancelMonitor(id) {
				actions.push(id);
				return true;
			},
			deleteCron() {
				throw Error("unexpected delete");
			},
		},
		["ctrl+x"],
		{ close, requestRender() {} },
		initial,
		id,
	);
	const keys = (...keys: string[]) => {
		for (const key of keys) hub.handleInput(key);
	};
	const view = (width = 80) => {
		const rows = hub.render(width);
		for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
		return Bun.stripANSI(rows.join("\n"));
	};
	return { bus, keys, view, actions, ledger, hub, sessions };
}
const esc = "\x1b",
	back = "\x18",
	prev = "\x1b[Z";
test("mounted hub returns input to the same editor after browsing other tabs", async () => {
	const registry = new SessionObserverRegistry();
	registry.setMainSession();
	let draft = "existing";
	const editor = {
		handleInput(key: string) {
			draft += key;
		},
	};
	let focus = editor;
	let shellHost: TuiShellHost | undefined;
	let hidden = 0;
	const controller = new SelectorController(
		(() => {
			const ctx = {
				editor,
				editorContainer: { clear() {}, addChild() {}, detachChild() {} },
				ircLedger: new IrcObservationLedger(),
				session: { getSessionAgentDir: () => "/tmp" },
				sessionManager: { getEntries: () => [] },
				settings: { getAgentDir: () => "/tmp" },
				keybindings: { getKeys: () => ["ctrl+x"] },
				ui: {
					get shellActive() {
						return shellHost !== undefined;
					},
					enterShell(host: TuiShellHost) {
						shellHost = host;
					},
					exitShell() {
						shellHost = undefined;
						hidden++;
					},
					setFocus(component: typeof editor) {
						focus = component;
					},
					requestRender() {},
				},
			} as unknown as InteractiveModeContext;
			const context = ctx as unknown as {
				editor: unknown;
				editorContainer: { clear(): void; addChild(child: unknown): void; detachChild?(child: unknown): void };
				ui: { setFocus(component: unknown): void; requestRender(): void };
				restoreComposer?: () => void;
				mainRoot?: unknown;
			};
			context.mainRoot = createMainRootStub({
				editor: context.editor,
				editorContainer: context.editorContainer,
				ui: context.ui,
				getRestoreComposer: () => context.restoreComposer,
			});
			return ctx;
		})(),
	);
	for (let i = 0; i < 2; i++) {
		await controller.showSessionObserver(registry);
		expect(shellHost).toBeDefined();
		for (const key of ["\t", "\t", "g", back]) {
			const handled = shellHost!.handleInput(key);
			if (!handled) focus.handleInput(key);
		}
		expect(focus).toBe(editor);
		focus.handleInput("!");
	}
	expect(hidden).toBe(2);
	expect(draft).toBe("existing!!");
});
test("roster survives empty startup; tab switches retain target, input owns arrows and remapped back restores editor in order", () => {
	const { bus, keys, view, actions } = fixture();
	expect(view()).toContain("Sessions [0]");
	for (const id of ["검토", "review"])
		bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { id, agent: "executor", status: "started", index: 0 });
	keys("j", "\r", "i", "draft", "\t", "\x1b[D");
	expect(view()).toContain("Steer review");
	keys(back, "\t", prev, "i");
	expect(view(120)).toContain("draft");
	keys(esc, "]", "i");
	expect(view()).not.toContain("draft");
	keys(esc, "[", "i");
	expect(view()).toContain("draft");
	keys(esc, esc);
	expect(view()).toContain("> Subagent #0 [Task] [Running]");
	expect(actions).toEqual(["ack"]);
	keys(back);
	expect(actions).toEqual(["ack", "editor"]);
});
test("Jobs retains failure evidence, confirmation is local and cancellation requires consent", () => {
	const { keys, view, actions } = fixture();
	expect(actions).toEqual([]);
	keys("\x1b[C");
	expect(view()).toContain("CI");
	keys("\r", "j", "j", "j", "j", "\r");
	expect(view()).toContain("No, keep it");
	keys("\t", back);
	expect(view()).toContain("compiling");
	keys(esc);
	expect(view()).toContain("Build");
	expect(actions).toEqual(["ack"]);
	keys("\r", "j", "j", "j", "j", "\r", "y");
	expect(actions).toEqual(["ack", "watch"]);
	keys("j", "\r");
	expect(view()).toContain("delivery failed");
	keys(esc, esc);
	expect(actions).toEqual(["ack", "watch"]);
	expect(view()).toContain("Live Main pane");
	keys(back, back);
	expect(actions.at(-1)).toBe("editor");
});
test("IRC counts only unseen retained observations and scrolls back without losing history", () => {
	const { keys, view, ledger } = fixture();
	for (let i = 0; i < 40; i++)
		ledger.observe({
			observationId: String(i),
			text: `검토 ${i}`,
			timestamp: 1,
			from: "alpha",
			to: "beta",
			kind: "incoming",
		});
	expect(view()).toContain("40 unread");
	keys(prev);
	expect(view()).toContain("검토 39");
	expect(ledger.unreadCount).toBeGreaterThan(0);
	expect(ledger.unreadCount).toBeLessThan(40);
	keys("g");
	expect(view()).toContain("검토 0");
	keys("\t", "\x1b[D");
	expect(view()).toContain("검토 0");
	keys("G");
	expect(view()).toContain("검토 39");
	ledger.reset();
	expect(view()).toContain("No IRC");
	expect(ledger.unreadCount).toBe(0);
});

test("hub hints list every configured observe shortcut with one Esc presentation", () => {
	const registry = new SessionObserverRegistry();
	registry.setMainSession();
	const sessions = new SessionObserverOverlayComponent(registry, () => {}, [], { startOnRoster: true });
	const hub = new SessionHub(
		sessions,
		new IrcObservationLedger(),
		undefined,
		["ctrl+s", "ctrl+o"],
		{ close() {}, requestRender() {} },
		"Jobs",
		undefined,
		{ formatKey: key => (key === "ctrl+s" ? "Ctrl+S" : key === "ctrl+o" ? "Ctrl+O" : key) },
	);
	const view = Bun.stripANSI(hub.render(120).join("\n"));
	expect(view).toContain("Esc:main  Ctrl+S/Ctrl+O:close");
	hub.dispose();
	const escapedRegistry = new SessionObserverRegistry();
	escapedRegistry.setMainSession();
	const escapedSessions = new SessionObserverOverlayComponent(escapedRegistry, () => {}, [], { startOnRoster: true });
	const escapedHub = new SessionHub(
		escapedSessions,
		new IrcObservationLedger(),
		undefined,
		["escape", "ctrl+s"],
		{ close() {}, requestRender() {} },
		"Jobs",
		undefined,
		{ formatKey: key => (key === "ctrl+s" ? "Ctrl+S" : key) },
	);
	expect(Bun.stripANSI(escapedHub.render(120).join("\n"))).toContain("Esc/Ctrl+S:close");
	escapedHub.dispose();
});
test("Sessions footer separates Esc destination from the observe-key close action", () => {
	const { bus, keys, view, actions } = fixture();
	bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { id: "review", agent: "executor", status: "started", index: 0 });
	const rosterHint = view(120);
	expect(rosterHint).toContain("Esc:main  ctrl+x:close");
	expect(rosterHint).not.toContain("Esc/Ctrl+X:main");
	keys("j", "\r");
	expect(view(120)).toContain("Esc:roster  ctrl+x:close");
	expect(view(120)).not.toContain("Esc/Ctrl+X:roster");
	keys(back);
	expect(actions).toContain("editor");
});
test("short Hub shell keeps transcript space ahead of chrome and never drops the Main pane", () => {
	const { bus, keys, hub } = fixture();
	try {
		bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { id: "review", agent: "executor", status: "started", index: 0 });
		keys("j", "\r", esc, esc);
		expect(hub.focus).toBe("main");
		const compact = hub.shellView(47, 13);
		expect(compact.mainPane).toEqual({ x: 0, y: 1, width: 47, height: 11 });
		expect(Bun.stripANSI(compact.lines[0] ?? "")).toContain("Agent Hub");
		for (const [width, height] of [
			[47, 13],
			[47, 12],
			[47, 11],
			[47, 10],
			[47, 9],
			[47, 8],
			[47, 7],
			[47, 6],
			[47, 5],
			[47, 4],
			[47, 3],
			[47, 2],
			[24, 8],
			[10, 6],
			[4, 4],
		] as const) {
			const view = hub.shellView(width, height);
			expect(view.lines.length).toBeLessThanOrEqual(height);
			for (const row of view.lines) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
			expect(view.mainPane).not.toBeNull();
			expect(view.mainPane!.height).toBeGreaterThanOrEqual(Math.min(height, 2));
			if (height <= 10 && height >= 3 && width >= 24) {
				const header = Bun.stripANSI(view.lines[0] ?? "");
				expect(header).toContain("ctrl+x:roster/close");
			}
		}
	} finally {
		hub.dispose();
	}
});

test("failed subsession cards show local admission reasons without backend output or a Hub target", async () => {
	for (const [code, message] of [
		["capacity", "Subsession capacity has been reached."],
		["invalid_input", "Invalid subsession arguments. Supply only the fields documented for this action."],
		["closed", "The parent or child is closed for this operation."],
	] as const) {
		const tool = new SubsessionTool(() => {
			throw new SubsessionError(code, "private-backend-secret\x1b]52;c;private-clipboard\x07");
		});
		const result = await tool.execute("spawn-error", { action: "spawn", prompt: "private-prompt" });
		expect(result.details).toEqual({ error: { code, message } });
		expect(result.isError).toBe(true);
		const component = new ToolExecutionComponent(
			"subsession",
			{ action: "spawn", prompt: "private-prompt" },
			{ showImages: false },
			undefined,
			{ requestRender() {} } as unknown as TUI,
		);
		try {
			component.updateResult(result, true);
			expect(Bun.stripANSI(component.render(160).join("\n"))).toContain("admission pending");
			component.updateResult(result);
			for (const expanded of [false, true]) {
				component.setExpanded(expanded);
				const output = Bun.stripANSI(component.render(160).join("\n"));
				expect(output).toContain("Subsession admission failed");
				expect(output).toContain(`${code}: ${message}`);
				expect(output).not.toContain("private-");
				expect(output).not.toContain("awaiting a validated");
				expect(output).not.toContain("/hub");
			}
			for (const details of [
				{ error: { code, message: "private-forged-message" } },
				{ error: { code: "private-unknown-code", message: "private-forged-message" } },
				{ error: { code: "__proto__" } },
				null,
			]) {
				component.updateResult({
					content: [{ type: "text", text: "private-raw-output" }],
					details,
					isError: true,
				});
				for (const expanded of [false, true]) {
					component.setExpanded(expanded);
					const output = Bun.stripANSI(component.render(160).join("\n"));
					expect(output).toContain(details?.error.code === code ? `${code}: ${message}` : "unavailable:");
					expect(output).not.toContain("private-");
					expect(output).not.toContain("/hub");
				}
				for (const row of component.render(40)) expect(visibleWidth(row)).toBeLessThanOrEqual(40);
			}
		} finally {
			component.dispose();
		}
	}
});

test("wide roster preview composer advertises focus instead of an ignored composer action", async () => {
	const { bus, keys, view, hub } = fixture();
	try {
		bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { id: "review", agent: "executor", status: "started", index: 0 });
		keys("j");
		await Bun.sleep(0);
		const text = view(120);
		expect(text).toContain("Read-only · Enter to focus");
		expect(text).not.toContain("i: steer");
		expect(text).not.toContain("i: prompt");
	} finally {
		hub.dispose();
	}
});
