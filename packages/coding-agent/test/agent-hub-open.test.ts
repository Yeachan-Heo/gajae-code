import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as fsAsync from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../src/config/settings";
import type { SessionHub } from "../src/modes/components/session-hub";
import { SessionObserverOverlayComponent } from "../src/modes/components/session-observer-overlay";
import { SelectorController } from "../src/modes/controllers/selector-controller";
import { SessionObserverRegistry } from "../src/modes/session-observer-registry";
import { initTheme } from "../src/modes/theme/theme";
import type { InteractiveModeContext } from "../src/modes/types";
import {
	SPAWN_RELATION_VERSION,
	type SpawnRelationV1,
	SUBSESSION_LINK_CUSTOM_TYPE,
} from "../src/sdk/subsession-relation";
import type { RetainedSubsessionSummary } from "../src/sdk/subsession-service";
import { type SessionInfo, SessionManager } from "../src/session/session-manager";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "../src/task/types";
import { EventBus } from "../src/utils/event-bus";
import { createMainRootStub } from "./helpers/main-root-stub";

beforeAll(async () => {
	initTheme();
	await Settings.init({ inMemory: true });
});

const directories: string[] = [];
afterEach(async () => {
	for (const directory of directories.splice(0)) await fsAsync.rm(directory, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
	const directory = await fsAsync.mkdtemp(path.join(os.tmpdir(), "gjc-hub-open-"));
	directories.push(directory);
	return directory;
}

function relation(childSessionId: string, label = `Child ${childSessionId}`): SpawnRelationV1 {
	return {
		version: SPAWN_RELATION_VERSION,
		relationId: `relation-${childSessionId}`,
		parentSessionId: "parent",
		rootSessionId: "parent",
		childSessionId,
		label,
		createdAt: 1_000,
		workspace: {
			cwd: `/workspace/${childSessionId}`,
			worktreeRoot: null,
		},
	};
}

function retainedRow(
	childSessionId: string,
	options: { label?: string; sessionFile?: string } = {},
): RetainedSubsessionSummary {
	const label = options.label ?? `Child ${childSessionId}`;
	return {
		sessionId: childSessionId,
		label,
		cwd: `/workspace/${childSessionId}`,
		hostState: "offline",
		relation: relation(childSessionId, label),
		...(options.sessionFile === undefined ? {} : { sessionFile: options.sessionFile }),
	};
}

function linkEntry(childSessionId: string, label?: string): Record<string, unknown> {
	return {
		type: "custom",
		customType: SUBSESSION_LINK_CUSTOM_TYPE,
		data: relation(childSessionId, label),
	};
}

function sessionHeader(id: string): string {
	return JSON.stringify({
		type: "session",
		version: 3,
		id,
		timestamp: "2025-01-01T00:00:00.000Z",
		cwd: "/workspace",
	});
}

function messageLine(id: string, text: string, parentId: string | null = null): string {
	return JSON.stringify({
		type: "message",
		id,
		parentId,
		timestamp: "2025-01-01T00:00:01.000Z",
		message: { role: "user", content: text, timestamp: 1 },
	});
}

function transcript(records: readonly string[]): string {
	return `${[sessionHeader("test-session"), ...records].join("\n")}\n`;
}

function mainRegistry(): SessionObserverRegistry {
	const registry = new SessionObserverRegistry();
	registry.setMainSession();
	return registry;
}

function taskRegistry(ids: readonly string[]): { registry: SessionObserverRegistry; bus: EventBus } {
	const bus = new EventBus();
	const registry = new SessionObserverRegistry();
	registry.setMainSession();
	registry.subscribeToEventBus(bus);
	for (const id of ids) {
		bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { id, agent: "executor", status: "started", index: 0 });
	}
	return { registry, bus };
}

async function waitFor(predicate: () => boolean, attempts = 300): Promise<void> {
	for (let attempt = 0; attempt < attempts; attempt++) {
		if (predicate()) return;
		await Bun.sleep(1);
	}
	if (!predicate()) throw new Error("condition was not reached");
}

function makeControllerHarness(getEntries: () => readonly unknown[]) {
	const handles: { component: SessionHub; hidden: boolean }[] = [];
	const focusLog: unknown[] = [];
	let focused: unknown;
	const editor = { handleInput: (_data: string) => {} };
	const parent = {
		isDisposed: false,
		getAgentId: () => "parent",
		getToolByName: () => undefined,
		extensionRunner: undefined,
	};
	const ui = {
		showOverlay: (component: unknown) => {
			const handle = { component: component as SessionHub, hidden: false };
			handles.push(handle);
			return {
				hide: () => {
					handle.hidden = true;
				},
			};
		},
		setFocus: (component: unknown) => {
			focused = component;
			focusLog.push(component);
		},
		requestRender: () => {},
	};
	const ctx = {
		editor,
		settings: { getAgentDir: () => "/tmp/gjc-hub-open-agent" },
		session: parent,
		sessionManager: {
			getEntries,
			getCwd: () => "/workspace",
			getLeafId: () => null,
		},
		keybindings: {
			getKeys: () => ["ctrl+s"],
			formatKeyHint: (key: string) => key,
			getDisplayString: () => "Ctrl+S",
		},
		ircLedger: {
			unreadCount: 0,
			getHistoryRecords: () => [],
			markPresented: () => {},
		},
		hideThinkingBlock: false,
		toolOutputExpanded: false,
		ui,
	} as unknown as InteractiveModeContext;
	const context = ctx as unknown as { session: unknown; mainRoot: unknown };
	context.mainRoot = createMainRootStub({
		editor,
		editorContainer: { clear() {}, addChild() {} },
		ui,
	});
	return {
		ctx,
		parent,
		editor,
		handles,
		focusLog,
		get focused() {
			return focused;
		},
		setSession(session: unknown) {
			context.session = session;
		},
	};
}

function hostedOverlay(
	registry: SessionObserverRegistry,
	rows: () => readonly RetainedSubsessionSummary[],
): SessionObserverOverlayComponent {
	return new SessionObserverOverlayComponent(registry, () => {}, ["ctrl+s"], {
		startOnRoster: true,
		deferTranscriptLoad: true,
		hosted: rows,
	});
}

describe("Agent Hub immediate open and deferred retained loading", () => {
	test("first frame renders synchronously while retained link inventory is stalled", async () => {
		const stalled = Promise.withResolvers<SessionInfo[]>();
		const listAll = spyOn(SessionManager, "listAll").mockImplementation(() => stalled.promise);
		const harness = makeControllerHarness(() => [linkEntry("old-child", "Old child")]);
		try {
			const controller = new SelectorController(harness.ctx);
			const pending = controller.showSessionObserver(mainRegistry());
			expect(harness.handles).toHaveLength(1);
			const hub = harness.handles[0]!.component;
			expect(hub.render(140).join("\n")).toContain("Agent Hub");
			expect(hub.sessions.renderHubRoster(60, 20, { focused: true }).join("\n")).toContain(
				"Loading retained sessions…",
			);
			expect(harness.focused).toBe(hub);

			await pending;
			await Bun.sleep(1);
			expect(listAll).toHaveBeenCalledTimes(1);

			hub.handleInput("\x1b");
			expect(harness.handles[0]!.hidden).toBe(true);
			expect(harness.focused).toBe(harness.editor);
			const focusCountAfterClose = harness.focusLog.length;
			stalled.resolve([]);
			await Bun.sleep(2);
			expect(harness.handles).toHaveLength(1);
			expect(harness.handles[0]!.hidden).toBe(true);
			expect(harness.focused).toBe(harness.editor);
			expect(harness.focusLog).toHaveLength(focusCountAfterClose);
		} finally {
			listAll.mockRestore();
		}
	});

	test("double Ctrl+S while retained loading keeps one Hub and does not steal focus", async () => {
		const stalled = Promise.withResolvers<SessionInfo[]>();
		const listAll = spyOn(SessionManager, "listAll").mockImplementation(() => stalled.promise);
		const harness = makeControllerHarness(() => [linkEntry("old-child", "Old child")]);
		try {
			const controller = new SelectorController(harness.ctx);
			const first = controller.showSessionObserver(mainRegistry());
			const second = controller.showSessionObserver(mainRegistry());
			expect(harness.handles).toHaveLength(1);
			expect(harness.focusLog).toHaveLength(1);
			await Promise.all([first, second]);
			harness.handles[0]!.component.handleInput("\x1b");
			expect(harness.focused).toBe(harness.editor);
			stalled.resolve([]);
			await Bun.sleep(2);
			expect(harness.handles).toHaveLength(1);
		} finally {
			listAll.mockRestore();
		}
	});

	test("reopening after close ignores the previous loader and shows no stale rows", async () => {
		const first = Promise.withResolvers<SessionInfo[]>();
		const second = Promise.withResolvers<SessionInfo[]>();
		let calls = 0;
		const listAll = spyOn(SessionManager, "listAll").mockImplementation(() => {
			calls++;
			return calls === 1 ? first.promise : second.promise;
		});
		let entries: readonly unknown[] = [linkEntry("old-child", "Old child")];
		const harness = makeControllerHarness(() => entries);
		try {
			const controller = new SelectorController(harness.ctx);
			void controller.showSessionObserver(mainRegistry());
			await Bun.sleep(1);
			expect(calls).toBe(1);
			harness.handles[0]!.component.handleInput("\x1b");
			expect(harness.handles[0]!.hidden).toBe(true);

			entries = [linkEntry("new-child", "New child")];
			void controller.showSessionObserver(mainRegistry());
			expect(harness.handles).toHaveLength(2);
			const reopened = harness.handles[1]!.component;
			expect(reopened.sessions.renderHubRoster(60, 20, { focused: true }).join("\n")).toContain(
				"Loading retained sessions…",
			);
			await Bun.sleep(1);
			expect(calls).toBe(2);

			first.resolve([]);
			await Bun.sleep(2);
			const during = reopened.sessions.renderHubRoster(60, 20, { focused: true }).join("\n");
			expect(during).not.toContain("Old child");
			expect(during).toContain("Loading retained sessions…");

			second.resolve([]);
			await waitFor(() =>
				reopened.sessions.renderHubRoster(60, 20, { focused: true }).join("\n").includes("New child"),
			);
			const finalText = reopened.sessions.renderHubRoster(60, 20, { focused: true }).join("\n");
			expect(finalText).toContain("New child");
			expect(finalText).not.toContain("Old child");
			reopened.handleInput("\x1b");
		} finally {
			listAll.mockRestore();
		}
	});

	test("keys pressed while rows are loading keep the selected row after retained rows arrive", async () => {
		const stalled = Promise.withResolvers<SessionInfo[]>();
		const listAll = spyOn(SessionManager, "listAll").mockImplementation(() => stalled.promise);
		const { registry } = taskRegistry(["a", "b"]);
		const harness = makeControllerHarness(() => [linkEntry("child", "Retained child")]);
		try {
			const controller = new SelectorController(harness.ctx);
			const pending = controller.showSessionObserver(registry);
			expect(harness.handles).toHaveLength(1);
			const hub = harness.handles[0]!.component;
			await pending;
			await Bun.sleep(1);

			hub.handleInput("j");
			hub.handleInput("k");
			hub.handleInput("j");
			const selected = hub.sessions.rosterSelectionKey;
			expect(selected).not.toBe("main");
			hub.handleInput("\r");
			expect(hub.sessions.onRoster).toBe(false);
			const selectedAfterEnter = hub.sessions.rosterSelectionKey;
			expect(selectedAfterEnter).toBe(selected);

			stalled.resolve([]);
			await waitFor(() =>
				hub.sessions.renderHubRoster(80, 20, { focused: false }).join("\n").includes("Retained child"),
			);
			expect(hub.sessions.rosterSelectionKey).toBe(selectedAfterEnter);
		} finally {
			listAll.mockRestore();
		}
	});

	test("late initial child id shows a missing warning until retained rows arrive, then focuses it", async () => {
		const stalled = Promise.withResolvers<SessionInfo[]>();
		const listAll = spyOn(SessionManager, "listAll").mockImplementation(() => stalled.promise);
		const harness = makeControllerHarness(() => [linkEntry("late-child", "Late child")]);
		try {
			const controller = new SelectorController(harness.ctx);
			void controller.showSessionObserver(mainRegistry(), undefined, "Sessions", "late-child");
			expect(harness.handles).toHaveLength(1);
			const hub = harness.handles[0]!.component;
			expect(hub.render(140).join("\n")).toContain("Target unavailable or ambiguous; select a row.");
			await Bun.sleep(1);

			stalled.resolve([]);
			await waitFor(() => hub.sessions.rosterSelectionKey === "GJC:late-child");
			expect(hub.render(140).join("\n")).not.toContain("Target unavailable or ambiguous; select a row.");
			expect(hub.render(140).join("\n")).toContain("Late child");
			hub.handleInput("\x1b");
			await Bun.sleep(1);
		} finally {
			listAll.mockRestore();
		}
	});

	test("late initial child id does not steal focus after the user moves the selection", async () => {
		const stalled = Promise.withResolvers<SessionInfo[]>();
		const listAll = spyOn(SessionManager, "listAll").mockImplementation(() => stalled.promise);
		const { registry } = taskRegistry(["a"]);
		const harness = makeControllerHarness(() => [linkEntry("late-child", "Late child")]);
		try {
			const controller = new SelectorController(harness.ctx);
			void controller.showSessionObserver(registry, undefined, "Sessions", "late-child");
			const hub = harness.handles[0]!.component;
			hub.handleInput("j");
			const selected = hub.sessions.rosterSelectionKey;
			expect(selected).not.toBe("GJC:late-child");
			await Bun.sleep(1);
			stalled.resolve([]);
			await Bun.sleep(2);
			expect(hub.sessions.rosterSelectionKey).toBe(selected);
			hub.handleInput("\x1b");
		} finally {
			listAll.mockRestore();
		}
	});

	test("deferred roster preview paints loading, then content, then refreshes after append", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "child.jsonl");
		const initial = transcript([messageLine("m1", "PREVIEW-MARKER")]);
		await Bun.write(file, initial);
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const overlay = hostedOverlay(registry, () => rows);
		try {
			const preview = () => overlay.renderHubDetail(120, 30, { previewKey: "GJC:child" }).join("\n");
			const first = preview();
			expect(first).toContain("Loading transcript…");
			expect(first).not.toContain("PREVIEW-MARKER");
			await waitFor(() => preview().includes("PREVIEW-MARKER"));

			await Bun.write(file, `${initial}${messageLine("m2", "APPENDED-MARKER")}\n`);
			overlay.refreshFromRegistry();
			await waitFor(() => preview().includes("APPENDED-MARKER"));
		} finally {
			overlay.dispose();
		}
	});

	test("retries a transcript read that changes between before/after snapshots", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "changing.jsonl");
		await Bun.write(file, transcript([messageLine("m1", "STABLE-AFTER-RETRY")]));
		const realOpen = fs.promises.open.bind(fs.promises);
		let firstOpen = true;
		const openSpy = spyOn(fs.promises, "open").mockImplementation(async (...args) => {
			const handle = await realOpen(...args);
			if (firstOpen) {
				firstOpen = false;
				const originalStat = handle.stat.bind(handle);
				let statCalls = 0;
				Object.defineProperty(handle, "stat", {
					configurable: true,
					value: async (options: unknown) => {
						const result = await originalStat(options as never);
						statCalls++;
						if (statCalls === 2) {
							const big = result as unknown as { size: bigint; mtimeNs: bigint };
							return { ...result, size: big.size + 1n, mtimeNs: big.mtimeNs + 1n };
						}
						return result;
					},
				});
			}
			return handle;
		});
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const overlay = hostedOverlay(registry, () => rows);
		try {
			const preview = () => overlay.renderHubDetail(120, 30, { previewKey: "GJC:child" }).join("\n");
			expect(preview()).toContain("Loading transcript…");
			await waitFor(() => preview().includes("STABLE-AFTER-RETRY"));
			expect(openSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
			expect(preview()).not.toContain("Transcript unavailable");
		} finally {
			openSpy.mockRestore();
			overlay.dispose();
		}
	});

	test("missing transcript shows an error instead of loading forever and recovers", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "missing.jsonl");
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const overlay = hostedOverlay(registry, () => rows);
		try {
			const preview = () => overlay.renderHubDetail(120, 30, { previewKey: "GJC:child" }).join("\n");
			expect(preview()).toContain("Loading transcript…");
			await waitFor(() => preview().includes("Transcript unavailable"));
			const errored = preview();
			expect(errored).toContain("Transcript unavailable");
			expect(errored).not.toContain("Loading transcript…");

			await Bun.write(file, transcript([messageLine("m1", "RECOVERED-MARKER")]));
			overlay.refreshFromRegistry();
			await waitFor(() => preview().includes("RECOVERED-MARKER"));
			expect(preview()).not.toContain("Transcript unavailable");
		} finally {
			overlay.dispose();
		}
	});

	test("a trailing partial JSONL line during streaming waits without dropping loaded history", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "streaming.jsonl");
		await Bun.write(file, transcript([messageLine("m1", "FIRST-MESSAGE")]));
		const realOpen = fs.promises.open.bind(fs.promises);
		let openCount = 0;
		const openSpy = spyOn(fs.promises, "open").mockImplementation((...args) => {
			openCount++;
			return realOpen(...args);
		});
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const overlay = hostedOverlay(registry, () => rows);
		try {
			expect(overlay.focusChild("child")).toBe(true);
			const detail = () => overlay.renderHubDetail(120, 40).join("\n");
			await waitFor(() => detail().includes("FIRST-MESSAGE"));
			const baseTranscript = transcript([messageLine("m1", "FIRST-MESSAGE")]);
			const nextLine = `${messageLine("m2", "SECOND-MESSAGE")}\n`;
			const split = nextLine.length - 4;
			await Bun.write(file, `${baseTranscript}${nextLine.slice(0, split)}`);
			const beforePartial = openCount;
			overlay.refreshFromRegistry();
			await waitFor(() => openCount > beforePartial);
			const duringPartial = detail();
			expect(duringPartial).toContain("FIRST-MESSAGE");
			expect(duringPartial).not.toContain("Transcript unavailable");

			await Bun.write(file, `${baseTranscript}${nextLine}`);
			overlay.refreshFromRegistry();
			await waitFor(() => detail().includes("SECOND-MESSAGE"));
			expect(detail()).not.toContain("Transcript unavailable");
		} finally {
			openSpy.mockRestore();
			overlay.dispose();
		}
	});

	test("tail preview tolerates mid-line and mid-character cuts, and focusing loads full history", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "large-child.jsonl");
		const header = sessionHeader("large-child");
		const head = messageLine("head", "HEAD-MARKER");
		const padding = messageLine("padding", "가".repeat(100_000));
		const tail = messageLine("tail", "TAIL-END-MARKER");
		let complete: Buffer | undefined;
		for (let extra = 0; extra < 4; extra++) {
			const tune = messageLine("tune", "x".repeat(1_000 + extra));
			const candidate = Buffer.from(`${[header, head, padding, tune, tail].join("\n")}\n`);
			const sliceStart = candidate.length - 256 * 1024;
			if (sliceStart > 0 && (candidate[sliceStart]! & 0xc0) === 0x80) {
				complete = candidate;
				break;
			}
		}
		expect(complete).toBeDefined();
		const partial = Buffer.from(
			'{"type":"message","id":"partial","parentId":null,"timestamp":"2025-01-01T00:00:01.000Z","message":{"role":"user","content":"가',
		);
		await Bun.write(file, Buffer.concat([complete!, partial.subarray(0, partial.length - 1)]));

		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const overlay = hostedOverlay(registry, () => rows);
		try {
			const preview = () => overlay.renderHubDetail(120, 40, { previewKey: "GJC:child" }).join("\n");
			expect(preview()).toContain("Loading transcript…");
			await waitFor(() => preview().includes("TAIL-END-MARKER"));
			const previewText = preview();
			expect(previewText).toContain("TAIL-END-MARKER");
			expect(previewText).not.toContain("Transcript unavailable");
			expect(previewText).not.toContain("HEAD-MARKER");

			expect(overlay.focusChild("child")).toBe(true);
			let sawHead = false;
			for (let attempt = 0; attempt < 300; attempt++) {
				overlay.handleInput("g");
				const detail = overlay.renderHubDetail(120, 60).join("\n");
				if (detail.includes("HEAD-MARKER")) {
					sawHead = true;
					break;
				}
				await Bun.sleep(1);
			}
			expect(sawHead).toBe(true);
		} finally {
			overlay.dispose();
		}
	});

	test("rows arriving asynchronously keep the selected roster row visible", async () => {
		const { registry } = taskRegistry(["a", "b"]);
		let rows: RetainedSubsessionSummary[] = [];
		const overlay = hostedOverlay(registry, () => rows);
		try {
			overlay.handleInput("j");
			const selected = overlay.rosterSelectionKey;
			expect(selected?.startsWith("Task:")).toBe(true);
			rows = Array.from({ length: 12 }, (_, index) => retainedRow(`late-${index}`));
			overlay.refreshFromRegistry();
			expect(overlay.rosterSelectionKey).toBe(selected);
			const roster = overlay.renderHubRoster(48, 6, { focused: true }).map(line => Bun.stripANSI(line));
			const selectedLine = roster.find(line => line.startsWith("> "));
			expect(selectedLine).toBeDefined();
			expect(selectedLine!.includes(selected!.slice("Task:".length))).toBe(true);
		} finally {
			overlay.dispose();
		}
	});
});
