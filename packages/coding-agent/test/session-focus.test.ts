import { beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentEvent } from "@gajae-code/agent-core";
import type { AssistantMessage } from "@gajae-code/ai/core";
import type { TuiShellHost } from "@gajae-code/tui";
import { getKeybindings, setKeybindings } from "@gajae-code/tui";
import type { AsyncJobManager } from "../src/async/job-manager";
import { KeybindingsManager } from "../src/config/keybindings";
import { Settings } from "../src/config/settings";
import * as focus from "../src/modes/components/session-observer-overlay";
import { SessionObserverOverlayComponent } from "../src/modes/components/session-observer-overlay";
import { SelectorController } from "../src/modes/controllers/selector-controller";
import { SessionObserverRegistry } from "../src/modes/session-observer-registry";
import { initTheme } from "../src/modes/theme/theme";
import type { InteractiveModeContext } from "../src/modes/types";
import { TASK_SUBAGENT_EVENT_CHANNEL, TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "../src/task/types";
import { EventBus } from "../src/utils/event-bus";
import { createMainRootStub } from "./helpers/main-root-stub";

beforeAll(async () => {
	initTheme();
	await Settings.init({ inMemory: true });
});
function setup() {
	const bus = new EventBus();
	const registry = new SessionObserverRegistry();
	registry.setMainSession();
	registry.subscribeToEventBus(bus);
	for (const id of ["a", "b"])
		bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { id, agent: "executor", status: "started", index: 0 });
	return { bus, registry };
}
function assistant(text: string): AssistantMessage {
	return { role: "assistant", content: [{ type: "text", text }], timestamp: 1 } as AssistantMessage;
}
function emit(bus: EventBus, id: string, event: AgentEvent) {
	bus.emit(TASK_SUBAGENT_EVENT_CHANNEL, { id, event });
}

describe("focused sub-session", () => {
	test("paused Task disables steering without losing its draft across a hosted cycle", () => {
		const { registry, bus } = setup();
		const sent: string[] = [];
		const overlay = new SessionObserverOverlayComponent(registry, () => {}, [], {
			intervene: async id => {
				sent.push(id);
			},
			hosted: () => [{ sessionId: "main", label: "Remote", cwd: "/repo", hostState: "closed" }],
		});
		overlay.focusSession("b");
		overlay.handleInput("i");
		overlay.handleInput("hold");
		bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { id: "b", status: "paused" });
		overlay.refreshFromRegistry();
		overlay.handleInput("i");
		overlay.handleInput("\r");
		expect(sent).toEqual([]);
		expect(overlay.render(80).join("\n")).toContain("[paused]");
		overlay.handleInput("[");
		expect(overlay.render(80).join("\n")).toContain("[GJC] [closed]");
		overlay.handleInput("]");
		bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { id: "b", status: "started" });
		overlay.refreshFromRegistry();
		overlay.handleInput("i");
		expect(overlay.render(80).join("\n")).toContain("hold");
	});
	test("mixed roster pins source and identity across reorder, loss and colliding Task IDs", () => {
		const { registry } = setup();
		const child = { sessionId: "a", label: "Hosted", cwd: "/repo", hostState: "open" as const };
		let hosted = [child];
		let closed = false;
		const sent: string[] = [];
		const overlay = new SessionObserverOverlayComponent(
			registry,
			() => {
				closed = true;
			},
			[],
			{
				hosted: () => hosted,
				intervene: async id => {
					sent.push(id);
				},
			},
		);
		const view = () => overlay.render(80).join("\n");
		overlay.focusSession("a");
		overlay.handleInput("i");
		overlay.handleInput("draft-a");
		overlay.handleInput("\x1b");
		overlay.handleInput("s");
		expect(view()).toContain("Sessions [3]");
		expect(view()).toContain("[Task]");
		for (let i = 0; i < 1; i++) overlay.handleInput("j");
		hosted = [{ ...child, sessionId: "other", label: "Another" }, child];
		overlay.handleInput("\r");
		expect(view()).toContain("Hosted");
		expect(view()).toContain("[GJC]");
		expect(view()).not.toContain("i:steer");
		overlay.handleInput("i");
		overlay.handleInput("\r");
		expect(sent).toEqual([]);
		expect(view()).not.toContain("draft-a");
		hosted = [];
		overlay.refreshFromRegistry();
		expect(view()).toContain("unavailable");
		expect(closed).toBe(false);
		overlay.focusSession("b");
		overlay.handleInput("i");
		expect(view()).not.toContain("draft-a");
		overlay.handleInput("\x1b");
		overlay.focusSession("a");
		overlay.handleInput("i");
		expect(view()).toContain("draft-a");
	});
	test("hosted-only focus reports host state without inventing a turn", async () => {
		const registry = new SessionObserverRegistry();
		registry.setMainSession();
		let closed = false;
		const overlay = new SessionObserverOverlayComponent(
			registry,
			() => {
				closed = true;
			},
			[],
			{
				hosted: () => [{ sessionId: "x", label: "검토", cwd: "/project", hostState: "uncertain" }],
			},
		);
		await Promise.resolve();
		expect(closed).toBe(false);
		const view = overlay.render(80).join("\n");
		expect(view).toContain("uncertain");
		expect(view).toContain("/project");
		expect(view).not.toContain("Finished");
	});
	test("selector returns focus and subsequent input to the main editor", async () => {
		for (const focusMainBeforeClose of [false, true]) {
			const { registry } = setup();
			const received: string[] = [];
			const editor = { handleInput: (data: string) => received.push(data) };
			let focused: { handleInput: (data: string) => void } = editor;
			let hidden = false;
			let shellHost: TuiShellHost | undefined;
			const ctx = {
				editor,
				settings: { getAgentDir: () => "/tmp" },
				session: { getSessionAgentDir: () => "/tmp" },
				sessionManager: { getEntries: () => [] },
				keybindings: { getKeys: () => ["ctrl+s"] },
				ui: {
					get shellActive() {
						return shellHost !== undefined;
					},
					enterShell(host: TuiShellHost) {
						shellHost = host;
					},
					exitShell() {
						shellHost = undefined;
						hidden = true;
					},
					setFocus: (component: { handleInput: (data: string) => void }) => {
						focused = component;
					},
					requestRender: () => {},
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
				editor,
				editorContainer: { clear() {}, addChild() {} },
				ui: context.ui,
				getRestoreComposer: () => context.restoreComposer,
			});
			await new SelectorController(ctx).showSessionObserver(registry);
			expect(focused).toBe(editor);
			expect(shellHost).toBeDefined();
			if (focusMainBeforeClose) {
				expect(shellHost!.handleInput("\x1b")).toBe(true);
				expect(hidden).toBe(false);
				// Main keys are routed back to the live focused component.
				expect(shellHost!.handleInput("x")).toBe(false);
				focused.handleInput("x");
				expect(received).toEqual(["x"]);
				// Observe shortcut returns to sidebar, then closes the shell.
				expect(shellHost!.handleInput("\u0013")).toBe(true);
				expect(hidden).toBe(false);
				expect(shellHost!.handleInput("\u0013")).toBe(true);
			} else {
				expect(shellHost!.handleInput("\u0013")).toBe(true);
			}
			expect(hidden).toBe(true);
			expect(focused).toBe(editor);
			focused.handleInput("main draft");
			expect(received).toEqual(focusMainBeforeClose ? ["x", "main draft"] : ["main draft"]);
		}
	});
	test("interleaved child deltas remain separate and end clears the in-flight slot", () => {
		const { bus, registry } = setup();
		emit(bus, "a", { type: "message_start", message: assistant("alpha") });
		emit(bus, "b", { type: "message_start", message: assistant("beta") });
		expect(registry.getSessions().find(s => s.id === "a")?.liveMessage?.content).toEqual(assistant("alpha").content);
		expect(registry.getSessions().find(s => s.id === "b")?.liveMessage?.content).toEqual(assistant("beta").content);
		emit(bus, "a", { type: "message_end", message: assistant("alpha") });
		expect(registry.getSessions().find(s => s.id === "a")?.liveMessage).toBeUndefined();
		expect(registry.getSessions().find(s => s.id === "b")?.liveMessage).toBeDefined();
	});
	test("terminal lifecycle clears a stream that never persisted", () => {
		const { bus, registry } = setup();
		emit(bus, "a", { type: "message_start", message: assistant("unfinished") });
		expect(registry.getSessions().find(s => s.id === "a")?.liveMessage).toBeDefined();
		bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { id: "a", status: "aborted" });
		expect(registry.getSessions().find(s => s.id === "a")?.liveMessage).toBeUndefined();
	});
	test("focus roster selects a child and main returns without sending", () => {
		const { registry } = setup();
		let closed = 0;
		const overlay = new SessionObserverOverlayComponent(registry, () => closed++, ["ctrl+s"]);
		overlay.handleInput("s");
		expect(overlay.render(100).join("\n")).toContain("Main Session");
		overlay.handleInput("j");
		overlay.handleInput("\r");
		expect(closed).toBe(0);
		overlay.handleInput("s");
		overlay.handleInput("\r");
		expect(closed).toBe(1);
	});
	test("unpersisted assistant is visible without a session file", () => {
		const { bus, registry } = setup();
		emit(bus, "a", { type: "message_start", message: assistant("live words") });
		const overlay = new SessionObserverOverlayComponent(registry, () => {}, ["ctrl+s"]);
		overlay.focusSession("a");
		expect(overlay.render(100).join("\n")).toContain("live words");
	});
	test("live slot is replaced by persisted entry and equal timestamps do not merge messages", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "focus-test-"));
		try {
			const file = path.join(dir, "a.jsonl");
			const { bus, registry } = setup();
			bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { id: "a", status: "started", sessionFile: file });
			emit(bus, "a", { type: "message_start", message: assistant("first phrase") });
			const overlay = new SessionObserverOverlayComponent(registry, () => {}, ["ctrl+s"]);
			overlay.focusSession("a");
			expect(overlay.render(100).join("\n")).toContain("first phrase");
			const records = ["first phrase", "second phrase"].map((text, i) =>
				JSON.stringify({
					type: "message",
					id: `entry-${i}`,
					parentId: null,
					timestamp: "",
					message: assistant(text),
				}),
			);
			await Bun.write(
				file,
				`${JSON.stringify({ type: "session", version: 3, id: "a", timestamp: "" })}\n${records.join("\n")}\n`,
			);
			emit(bus, "a", { type: "message_end", message: assistant("first phrase") });
			overlay.refreshFromRegistry();
			const rendered = overlay.render(100).join("\n");
			expect(rendered.split("first phrase").length - 1).toBe(1);
			expect(rendered.split("second phrase").length - 1).toBe(1);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	test("live tool updates replace the call row and clear at completion", () => {
		const { bus, registry } = setup();
		emit(bus, "a", { type: "tool_execution_start", toolCallId: "t", toolName: "read", args: { path: "a.ts" } });
		emit(bus, "a", {
			type: "tool_execution_update",
			toolCallId: "t",
			toolName: "read",
			args: { path: "a.ts" },
			partialResult: { content: [{ type: "text", text: "partial output" }] },
		});
		const overlay = new SessionObserverOverlayComponent(registry, () => {}, ["ctrl+s"]);
		overlay.focusSession("a");
		expect(Bun.stripANSI(overlay.render(100).join("\n"))).toContain("Read a.ts");
		emit(bus, "a", { type: "tool_execution_end", toolCallId: "t", toolName: "read", result: { content: [] } });
		expect(registry.getSessions().find(s => s.id === "a")?.liveTools?.size).toBe(0);
	});
	test("steer uses only the selected owned child handle", async () => {
		const sent: unknown[] = [];
		const manager = {
			getSubagentRecord: (id: string, filter: unknown) => {
				sent.push([id, filter]);
				return { subagentId: id, status: "running" };
			},
			getLiveHandle: (id: string) => ({
				injectMessage: async (...args: unknown[]) => {
					sent.push([id, ...args]);
				},
			}),
		} as unknown as AsyncJobManager;
		await focus.steerFocusedSubagent(manager, "0-Main", "b", "change approach");
		expect(sent).toEqual([
			["b", { ownerId: "0-Main" }],
			["b", "change approach", "steer", { fromAgentId: "0-Main" }],
		]);
	});
	test("finished, absent, and missing-handle children fail closed", async () => {
		for (const status of ["completed", "aborted", undefined, "running"]) {
			const manager = {
				getSubagentRecord: () => (status ? { subagentId: "a", status } : undefined),
				getLiveHandle: () => undefined,
			} as unknown as AsyncJobManager;
			await expect(focus.steerFocusedSubagent(manager, "0-Main", "a", "hello")).rejects.toThrow(
				"steer was not sent",
			);
		}
		await expect(focus.steerFocusedSubagent(undefined, "0-Main", "a", "hello")).rejects.toThrow(
			"No subagent manager",
		);
	});
	test("composer reports rejection, retains draft, and never sends to main", async () => {
		const { registry } = setup();
		const sent: string[] = [];
		const overlay = new SessionObserverOverlayComponent(registry, () => {}, ["ctrl+s"], {
			intervene: async (id, text) => {
				sent.push(`${id}:${text}`);
				throw new Error("Child finished; steer was not sent.");
			},
		});
		overlay.focusSession("b");
		overlay.handleInput("i");
		overlay.handleInput("hello");
		overlay.handleInput("\r");
		await Promise.resolve();
		expect(sent).toEqual(["b:hello"]);
		expect(overlay.render(100).join("\n")).toContain("steer was not sent");
		expect(overlay.render(100).join("\n")).toContain("hello");
	});
	test("preserves expanded paste draft text across session switches and other submissions", async () => {
		const { registry } = setup();
		const sent: string[] = [];
		const overlay = new SessionObserverOverlayComponent(registry, () => {}, ["ctrl+s"], {
			intervene: async (id, text) => {
				sent.push(`${id}:${text}`);
			},
		});
		const pastedText = Array.from({ length: 12 }, (_, index) => `pasted line ${index + 1}`).join("\n");
		try {
			overlay.focusSession("a");
			overlay.handleInput("i");
			overlay.handleInput(`\x1b[200~${pastedText}\x1b[201~`);
			overlay.handleInput("\x1b");
			overlay.focusSession("b");
			overlay.handleInput("i");
			overlay.handleInput("other session message");
			overlay.handleInput("\r");
			await Promise.resolve();
			expect(sent).toEqual(["b:other session message"]);

			overlay.focusSession("a");
			overlay.handleInput("i");
			overlay.handleInput("\r");
			await Promise.resolve();
			expect(sent).toEqual(["b:other session message", `a:${pastedText}`]);
		} finally {
			overlay.dispose();
		}
	});
	test("clears a submitted prompt even when submit is rebound off Enter", async () => {
		const { registry } = setup();
		const sent: string[] = [];
		const previous = getKeybindings();
		setKeybindings(KeybindingsManager.inMemory({ "tui.input.submit": "ctrl+enter" }));
		const overlay = new SessionObserverOverlayComponent(registry, () => {}, ["ctrl+s"], {
			intervene: async (id, text) => {
				sent.push(`${id}:${text}`);
			},
		});
		try {
			overlay.focusSession("a");
			overlay.handleInput("i");
			overlay.handleInput("first prompt");
			overlay.handleInput("\r");
			await Promise.resolve();
			expect(sent).toEqual(["a:first prompt"]);

			overlay.handleInput("i");
			expect(overlay.render(100).join("\n")).not.toContain("first prompt");
			overlay.handleInput("\r");
			await Promise.resolve();
			expect(sent).toEqual(["a:first prompt"]);
		} finally {
			overlay.dispose();
			setKeybindings(previous);
		}
	});
	test("routes configured submit keys through the composer and clears only after success", async () => {
		const { registry } = setup();
		const sent: string[] = [];
		const previous = getKeybindings();
		setKeybindings(KeybindingsManager.inMemory({ "tui.input.submit": "ctrl+s" }));
		let fail = true;
		const overlay = new SessionObserverOverlayComponent(registry, () => {}, ["ctrl+s"], {
			intervene: async (id, text) => {
				sent.push(`${id}:${text}`);
				if (fail) throw new Error("Steer rejected; draft retained.");
			},
		});
		try {
			overlay.focusSession("a");
			overlay.handleInput("i");
			overlay.handleInput("configured draft");
			overlay.handleInput("\x13");
			await Promise.resolve();
			expect(sent).toEqual(["a:configured draft"]);
			expect(overlay.render(100).join("\n")).toContain("configured draft");

			overlay.handleInput("\x1b");
			overlay.handleInput("i");
			fail = false;
			overlay.handleInput("\x13");
			await Promise.resolve();
			expect(sent).toEqual(["a:configured draft", "a:configured draft"]);
			overlay.handleInput("i");
			expect(overlay.render(100).join("\n")).not.toContain("configured draft");
		} finally {
			overlay.dispose();
			setKeybindings(previous);
		}
	});

	test("streamed Task live message updates show the off-tail notice", () => {
		const { bus, registry } = setup();
		emit(bus, "a", { type: "message_start", message: assistant("first phrase") });
		const overlay = new SessionObserverOverlayComponent(registry, () => {}, ["ctrl+s"]);
		overlay.focusSession("a");
		overlay.render(100);
		overlay.handleInput("g");
		emit(bus, "a", {
			type: "message_update",
			message: assistant("first phrase expanded"),
			assistantMessageEvent: {
				type: "text_delta",
				contentIndex: 0,
				delta: " expanded",
				partial: assistant("first phrase expanded"),
			},
		} as AgentEvent);
		overlay.refreshFromRegistry();
		expect(overlay.hubNewOutput).toBe(true);
		expect(overlay.render(100).join("\n")).toContain("New output — G to follow");
	});
});
