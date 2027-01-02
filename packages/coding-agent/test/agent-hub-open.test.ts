import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as fsAsync from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { MouseEvent } from "@gajae-code/tui";
import { Settings, settings } from "../src/config/settings";
import { SessionHub } from "../src/modes/components/session-hub";
import {
	__sessionObserverProjectionCounters,
	SessionObserverOverlayComponent,
} from "../src/modes/components/session-observer-overlay";
import { SelectorController } from "../src/modes/controllers/selector-controller";
import type { IrcObservationLedger } from "../src/modes/irc-observation-ledger";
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
import { TASK_SUBAGENT_EVENT_CHANNEL, TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "../src/task/types";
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

function customPadLine(id: string, parentId: string, text: string): string {
	return JSON.stringify({
		type: "custom",
		id,
		parentId,
		timestamp: "2025-01-01T00:00:01.000Z",
		customType: "pad",
		data: { text },
	});
}

function assistantToolCallLine(id: string, callId: string, parentId: string | null = null): string {
	return JSON.stringify({
		type: "message",
		id,
		parentId,
		timestamp: "2025-01-01T00:00:02.000Z",
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: callId, name: "bash", arguments: { command: "echo ok" } }],
			timestamp: 2,
		},
	});
}

function toolResultLine(id: string, callId: string, text: string, parentId: string | null = null): string {
	return JSON.stringify({
		type: "message",
		id,
		parentId,
		timestamp: "2025-01-01T00:00:03.000Z",
		message: {
			role: "toolResult",
			toolCallId: callId,
			toolName: "bash",
			content: [{ type: "text", text }],
			isError: false,
			timestamp: 3,
		},
	});
}

function ircToolCallLine(id: string, callId: string, parentId: string | null = null): string {
	return JSON.stringify({
		type: "message",
		id,
		parentId,
		timestamp: "2025-01-01T00:00:02.000Z",
		message: {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: callId,
					name: "irc",
					arguments: { op: "send", to: "peer", message: "hi" },
				},
			],
			timestamp: 2,
		},
	});
}

function ircToolResultLine(id: string, callId: string, parentId: string | null = null): string {
	return JSON.stringify({
		type: "message",
		id,
		parentId,
		timestamp: "2025-01-01T00:00:03.000Z",
		message: {
			role: "toolResult",
			toolCallId: callId,
			toolName: "irc",
			content: [{ type: "text", text: "sent" }],
			isError: false,
			timestamp: 3,
		},
	});
}

function ircIncomingLine(id: string, parentId: string | null, callId: string): string {
	return JSON.stringify({
		type: "custom_message",
		id,
		parentId,
		timestamp: "2025-01-01T00:00:04.000Z",
		customType: "irc:incoming",
		content: "hello",
		display: true,
		attribution: "agent",
		details: { observationId: "obs-1", from: "peer", message: "hello", toolCallId: callId },
	});
}

function trackOverlayRefresh(): { maxDepth: () => number; callCount: () => number; restore: () => void } {
	const original = SessionObserverOverlayComponent.prototype.refresh;
	let depth = 0;
	let max = 0;
	let calls = 0;
	const spy = spyOn(SessionObserverOverlayComponent.prototype, "refresh").mockImplementation(function (
		this: SessionObserverOverlayComponent,
		...args: Parameters<typeof original>
	) {
		depth++;
		calls++;
		max = Math.max(max, depth);
		try {
			return original.apply(this, args);
		} finally {
			depth--;
		}
	});
	return {
		maxDepth: () => max,
		callCount: () => calls,
		restore: () => spy.mockRestore(),
	};
}

function numberedMessages(prefix: string, count: number): { records: string[]; lastId: string } {
	const records: string[] = [];
	let parentId: string | null = null;
	for (let index = 0; index < count; index++) {
		const id = `${prefix.toLowerCase()}-${index}`;
		records.push(messageLine(id, `${prefix}-${String(index).padStart(3, "0")}`, parentId));
		parentId = id;
	}
	return { records, lastId: parentId! };
}

function completedMessageEnd(role: "assistant" | "toolResult" = "assistant"): Record<string, unknown> {
	return {
		type: "message_end",
		message: {
			role,
			content: [],
			timestamp: 10,
			...(role === "toolResult" ? { toolCallId: "call-1", toolName: "bash", isError: false } : {}),
		},
	};
}

function propertyTranscript(seed: number): {
	content: string;
	firstMarker: string;
	lastMarker: string;
	patchedMarker?: string;
} {
	let state = (seed + 1) >>> 0;
	const next = () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 4294967296;
	};
	const header = JSON.stringify({
		type: "session",
		version: 5,
		id: `property-${seed}`,
		timestamp: "2025-01-01T00:00:00.000Z",
		cwd: `/workspace/property-${seed}`,
	});
	const records: string[] = [header];
	let parentId: string | null = null;
	const count = 4 + Math.floor(next() * 4);
	const firstMarker = `PROP-${seed}-FIRST`;
	const lastMarker = `PROP-${seed}-LAST`;
	let patchedMarker: string | undefined;
	for (let index = 0; index < count; index++) {
		const id = `m${index}`;
		let content =
			index === 0
				? firstMarker
				: index === count - 1
					? lastMarker
					: `PROP-${seed}-MID-${index}-${"가나다😀".repeat(1 + Math.floor(next() * 12))}`;
		if (index === 1) content += `${"long-line-".repeat(700)}${"한글".repeat(400)}`;
		records.push(
			JSON.stringify({
				type: "message",
				id,
				parentId,
				timestamp: "2025-01-01T00:00:01.000Z",
				message: { role: "user", content, timestamp: 1000 + index },
			}),
		);
		parentId = id;
		if (index === 0) {
			if (seed % 2 === 0) {
				patchedMarker = `PROP-${seed}-PATCHED`;
				records.push(
					JSON.stringify({
						type: "entry_patch",
						entryId: "m0",
						patch: { message: { role: "user", content: patchedMarker, timestamp: 2000 } },
					}),
				);
			}
			records.push(customPadLine("pad", parentId, "P".repeat(260 * 1024 + Math.floor(next() * 40 * 1024))));
			parentId = "pad";
		}
	}
	records.push(
		JSON.stringify({
			type: "header_patch",
			patch: { cwd: `/workspace/property-${seed}-moved`, title: `Property ${seed}`, starred: seed % 2 === 0 },
		}),
	);
	let content = `${records.join("\n")}\n`;
	if (seed % 10 !== 0) {
		// Leave a torn final line for most cases; it must not affect either reader.
		content += `{"type":"message","id":"partial","parentId":${JSON.stringify(parentId)}`;
	}
	return {
		content,
		firstMarker: patchedMarker ?? firstMarker,
		lastMarker,
		...(patchedMarker ? { patchedMarker } : {}),
	};
}

function longPreviewRecords(tailCount = 40): { records: string[]; lastId: string } {
	const records = [
		messageLine("m1", "HEAD-MARKER"),
		customPadLine("c1", "m1", "P".repeat(300 * 1024)),
		messageLine("m2", "MIDDLE-MARKER", "c1"),
		customPadLine("c2", "m2", "Q".repeat(300 * 1024)),
	];
	let parentId = "c2";
	for (let index = 0; index < tailCount; index++) {
		const id = `t${index}`;
		records.push(
			messageLine(id, `TAIL-${index === 0 ? "FIRST" : "ROW"}-${String(index).padStart(3, "0")}`, parentId),
		);
		parentId = id;
	}
	return { records, lastId: parentId };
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
	const sessionListeners = new Set<(event: unknown) => void>();
	let focused: unknown;
	let shellActive = false;
	let leafId: string | null = null;
	const editor = { handleInput: (_data: string) => {} };
	focused = editor;
	const parent = {
		isDisposed: false,
		getAgentId: () => "parent",
		getSessionAgentDir: () => "/tmp/gjc-hub-open-agent",
		getToolByName: () => undefined,
		extensionRunner: undefined,
		subscribe: (listener: (event: unknown) => void) => {
			sessionListeners.add(listener);
			return () => {
				sessionListeners.delete(listener);
			};
		},
	};
	const ui = {
		get shellActive() {
			return shellActive;
		},
		enterShell(host: { component: SessionHub }) {
			shellActive = true;
			handles.push({ component: host.component, hidden: false });
		},
		exitShell() {
			shellActive = false;
			const current = [...handles].reverse().find(handle => !handle.hidden);
			if (current) current.hidden = true;
		},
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
			getLeafId: () => leafId,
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
		emitSessionEvent(event: unknown) {
			for (const listener of [...sessionListeners]) listener(event);
		},
		sessionListenerCount() {
			return sessionListeners.size;
		},
		setLeafId(id: string | null) {
			leafId = id;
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
			expect(harness.focused).toBe(harness.editor);

			await pending;
			await Bun.sleep(1);
			expect(listAll).toHaveBeenCalledTimes(1);

			hub.handleInput("\x13");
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

	test("closing the Hub keeps focus on a transient mounted on Main", async () => {
		const listAll = spyOn(SessionManager, "listAll").mockResolvedValue([]);
		const harness = makeControllerHarness(() => []);
		try {
			const controller = new SelectorController(harness.ctx);
			await controller.showSessionObserver(mainRegistry());
			const hub = harness.handles[0]!.component;
			const focus = { invalidate() {}, render: () => ["[selector]"] };
			const component = { invalidate() {}, render: () => ["[selector]"] };
			controller.showSelector(() => ({ component, focus }));
			expect(harness.focused).toBe(focus);
			hub.handleInput("\x13");
			expect(harness.handles[0]!.hidden).toBe(true);
			expect(harness.focused).toBe(focus);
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
			expect(harness.focusLog).toHaveLength(0);
			await Promise.all([first, second]);
			harness.handles[0]!.component.handleInput("\x13");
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
			harness.handles[0]!.component.handleInput("\x13");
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
			reopened.handleInput("\x13");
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
			hub.handleInput("\x13");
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
			hub.handleInput("\x13");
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

	test("tail preview grows the window when the final entry exceeds the preview window", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "large-entry.jsonl");
		const content = `${"L".repeat(300 * 1024)}LARGE-ENTRY-MARKER`;
		await Bun.write(file, transcript([messageLine("m1", content)]));
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const overlay = hostedOverlay(registry, () => rows);
		try {
			const preview = () => overlay.renderHubDetail(120, 30, { previewKey: "GJC:child" }).join("\n");
			await waitFor(() => preview().includes("LARGE-ENTRY-MARKER"));
			const text = preview();
			expect(text).not.toContain("No transcript entries yet.");
			expect(text).not.toContain("Transcript unavailable");
		} finally {
			overlay.dispose();
		}
	});

	test("tail preview grows past a mid-character window start on an unterminated final line", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "large-partial.jsonl");
		const prefix = transcript([messageLine("before", "STABLE-BEFORE-BIG")]);
		let payload = "";
		let tuned = false;
		for (let extra = 0; extra < 8; extra++) {
			payload = `{"type":"message","id":"huge","parentId":"before","timestamp":"2025-01-01T00:00:01.000Z","message":{"role":"user","content":"${"가".repeat(100_000)}${new Array(extra + 1).join("X")}","timestamp":1}}`;
			const candidate = Buffer.from(`${prefix}${payload}`);
			const start = candidate.length - 256 * 1024;
			if (start > 0 && (candidate[start]! & 0xc0) === 0x80) {
				tuned = true;
				break;
			}
		}
		expect(tuned).toBe(true);
		await Bun.write(file, `${prefix}${payload}`);
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const overlay = hostedOverlay(registry, () => rows);
		try {
			const preview = () => overlay.renderHubDetail(120, 30, { previewKey: "GJC:child" }).join("\n");
			await waitFor(() => preview().includes("STABLE-BEFORE-BIG"));
			const text = preview();
			expect(text).not.toContain("Transcript unavailable");
			expect(text).not.toContain("invalid or incomplete");
		} finally {
			overlay.dispose();
		}
	});

	test("main preview grows past a tail window to show the requested older leaf branch", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "main.jsonl");
		const oldBranch = messageLine("old-leaf", "OLD-BRANCH-MARKER");
		const newBranch = messageLine("new-big", `${"N".repeat(300 * 1024)}NEW-BRANCH-MARKER`);
		const newTail = messageLine("new-tail", "NEW-TAIL-MARKER", "new-big");
		await Bun.write(file, transcript([oldBranch, newBranch, newTail]));
		const registry = new SessionObserverRegistry();
		registry.setMainSession(file);
		const create = (deferTranscriptLoad: boolean) =>
			new SessionObserverOverlayComponent(registry, () => {}, ["ctrl+s"], {
				startOnRoster: true,
				deferTranscriptLoad,
				render: { getLeafId: () => "old-leaf" },
			});
		const syncOverlay = create(false);
		const overlay = create(true);
		try {
			const syncText = syncOverlay.renderHubDetail(120, 30, { previewKey: "main" }).join("\n");
			expect(syncText).toContain("OLD-BRANCH-MARKER");
			expect(syncText).not.toContain("NEW-TAIL-MARKER");
			const preview = () => overlay.renderHubDetail(120, 30, { previewKey: "main" }).join("\n");
			await waitFor(() => !preview().includes("Loading transcript…"));
			const text = preview();
			expect(text).toContain("OLD-BRANCH-MARKER");
			expect(text).not.toContain("NEW-TAIL-MARKER");
		} finally {
			overlay.dispose();
			syncOverlay.dispose();
		}
	});

	test("main preview keeps a bounded tail when the requested leaf is already present", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "main-tail-leaf.jsonl");
		const records = [
			messageLine("m1", "HEAD-MARKER"),
			customPadLine("c1", "m1", "P".repeat(300 * 1024)),
			messageLine("m2", "MIDDLE-MARKER", "c1"),
			customPadLine("c2", "m2", "Q".repeat(300 * 1024)),
			messageLine("leaf", "LEAF-TAIL-MARKER", "c2"),
		];
		await Bun.write(file, transcript(records));
		const registry = new SessionObserverRegistry();
		registry.setMainSession(file);
		const realOpen = fs.promises.open.bind(fs.promises);
		let totalRead = 0;
		const openSpy = spyOn(fs.promises, "open").mockImplementation(async (...args) => {
			const handle = await realOpen(...args);
			const originalRead = handle.read.bind(handle);
			Object.defineProperty(handle, "read", {
				configurable: true,
				value: async (...readArgs: Parameters<typeof handle.read>) => {
					const result = await originalRead(...readArgs);
					totalRead += result.bytesRead;
					return result;
				},
			});
			return handle;
		});
		const overlay = new SessionObserverOverlayComponent(registry, () => {}, ["ctrl+s"], {
			startOnRoster: true,
			deferTranscriptLoad: true,
			render: { getLeafId: () => "leaf" },
		});
		try {
			const preview = () => overlay.renderHubDetail(120, 30, { previewKey: "main" }).join("\n");
			await waitFor(() => preview().includes("LEAF-TAIL-MARKER"));
			expect(totalRead).toBeLessThanOrEqual(256 * 1024);
		} finally {
			openSpy.mockRestore();
			overlay.dispose();
		}
	});

	test("roster preview wheel and scroll keys load older history back to the first entry without jumping", async () => {
		const previousRows = process.stdout.rows;
		Object.defineProperty(process.stdout, "rows", { value: 34, configurable: true });
		const directory = await tempDir();
		const file = path.join(directory, "long-history.jsonl");
		const records = [
			messageLine("m1", "HEAD-MARKER"),
			customPadLine("c1", "m1", "P".repeat(300 * 1024)),
			messageLine("m2", "MIDDLE-MARKER", "c1"),
			customPadLine("c2", "m2", "Q".repeat(300 * 1024)),
		];
		let parentId = "c2";
		for (let index = 0; index < 80; index++) {
			const id = `t${index}`;
			records.push(
				messageLine(id, `TAIL-${index === 0 ? "FIRST" : "ROW"}-${String(index).padStart(3, "0")}`, parentId),
			);
			parentId = id;
		}
		await Bun.write(file, transcript(records));
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const overlay = hostedOverlay(registry, () => rows);
		const hub = new SessionHub(
			overlay,
			{ unreadCount: 0, getHistoryRecords: () => [], markPresented: () => {} } as unknown as IrcObservationLedger,
			undefined,
			["ctrl+s"],
			{ close: () => {}, requestRender: () => {} },
		);
		const render = () => Bun.stripANSI(hub.render(120).join("\n"));
		const firstTailRow = (text: string) => text.split("\n").find(line => /TAIL-[A-Z]+-\d+/.test(line));
		try {
			overlay.handleInput("j");
			await waitFor(() => render().includes("TAIL-ROW-079"));
			overlay.scrollByLines(-1_000_000);
			const topView = render();
			expect(topView).toContain("TAIL-FIRST-000");
			const anchored = firstTailRow(topView);
			expect(anchored).toBeDefined();

			const realOpen = fs.promises.open.bind(fs.promises);
			let opens = 0;
			const openSpy = spyOn(fs.promises, "open").mockImplementation((...args) => {
				opens++;
				return realOpen(...args);
			});
			try {
				hub.handleMouse({ kind: "wheel", direction: -1, x: 110, y: 10, localX: 110, localY: 10 } as MouseEvent);
				await waitFor(() => opens > 0);
				await Bun.sleep(10);
				const afterOlder = render();
				expect(firstTailRow(afterOlder)).toBe(anchored);
				expect(overlay.followingTail).toBe(false);

				let sawHead = false;
				for (let attempt = 0; attempt < 200; attempt++) {
					overlay.handleInput("g");
					await Bun.sleep(2);
					if (render().includes("HEAD-MARKER")) {
						sawHead = true;
						break;
					}
				}
				expect(sawHead).toBe(true);
			} finally {
				openSpy.mockRestore();
			}
		} finally {
			hub.dispose();
			Object.defineProperty(process.stdout, "rows", { value: previousRows, configurable: true });
		}
	});

	test("busy transcript keeps the last good preview through repeated unstable reads and recovers", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "busy.jsonl");
		const initial = transcript([messageLine("m1", "GOOD-MARKER")]);
		await Bun.write(file, initial);
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const overlay = hostedOverlay(registry, () => rows);
		const realOpen = fs.promises.open.bind(fs.promises);
		let unstableRemaining = 4;
		let openSpy: { mockRestore(): void } | undefined;
		try {
			const preview = () => overlay.renderHubDetail(120, 30, { previewKey: "GJC:child" }).join("\n");
			await waitFor(() => preview().includes("GOOD-MARKER"));
			openSpy = spyOn(fs.promises, "open").mockImplementation(async (...args) => {
				const handle = await realOpen(...args);
				const originalStat = handle.stat.bind(handle);
				let statCalls = 0;
				Object.defineProperty(handle, "stat", {
					configurable: true,
					value: async (options: unknown) => {
						const result = await originalStat(options as never);
						statCalls++;
						if (statCalls === 2 && unstableRemaining > 0) {
							unstableRemaining--;
							const big = result as unknown as { size: bigint; mtimeNs: bigint };
							return { ...result, size: big.size + 1n, mtimeNs: big.mtimeNs + 1n };
						}
						return result;
					},
				});
				return handle;
			});
			await Bun.write(file, `${initial}${messageLine("m2", "RECOVERED-MARKER")}\n`);
			overlay.refreshFromRegistry();
			await waitFor(() => unstableRemaining === 0);
			await Bun.sleep(10);
			expect(preview()).toContain("GOOD-MARKER");
			expect(preview()).not.toContain("Transcript unavailable");
			await waitFor(() => preview().includes("RECOVERED-MARKER"), 1000);
			expect(preview()).not.toContain("Transcript unavailable");
		} finally {
			openSpy?.mockRestore();
			overlay.dispose();
		}
	});

	test("transient unavailable reads keep the same file preview and retry", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "transient.jsonl");
		const initial = transcript([messageLine("m1", "GOOD-MARKER")]);
		await Bun.write(file, initial);
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const overlay = hostedOverlay(registry, () => rows);
		const realOpen = fs.promises.open.bind(fs.promises);
		let failuresRemaining = 1;
		let openSpy: { mockRestore(): void } | undefined;
		try {
			const preview = () => overlay.renderHubDetail(120, 30, { previewKey: "GJC:child" }).join("\n");
			await waitFor(() => preview().includes("GOOD-MARKER"));
			openSpy = spyOn(fs.promises, "open").mockImplementation((...args) => {
				if (failuresRemaining > 0) {
					failuresRemaining--;
					return Promise.reject(new Error("transient read failure"));
				}
				return realOpen(...args);
			});
			await Bun.write(file, `${initial}${messageLine("m2", "RECOVERED-MARKER")}\n`);
			overlay.refreshFromRegistry();
			await waitFor(() => failuresRemaining === 0);
			await Bun.sleep(10);
			expect(preview()).toContain("GOOD-MARKER");
			expect(preview()).not.toContain("Transcript unavailable");
			await waitFor(() => preview().includes("RECOVERED-MARKER"), 1000);
		} finally {
			openSpy?.mockRestore();
			overlay.dispose();
		}
	});

	test("retained preview retries wait for the steady retry delay", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "retry-delay.jsonl");
		await Bun.write(file, transcript([messageLine("m1", "GOOD-MARKER")]));
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const overlay = hostedOverlay(registry, () => rows);
		const preview = () => overlay.renderHubDetail(120, 30, { previewKey: "GJC:child" }).join("\n");
		try {
			await waitFor(() => preview().includes("GOOD-MARKER"));
			await fsAsync.rm(file);
			let attempts = 0;
			const openSpy = spyOn(fs.promises, "open").mockImplementation(() => {
				attempts++;
				return Promise.reject(new Error("transcript unavailable"));
			});
			try {
				overlay.refreshFromRegistry();
				await waitFor(() => attempts > 0);
				await Bun.sleep(100);
				expect(attempts).toBe(1);
				expect(preview()).toContain("GOOD-MARKER");
				await waitFor(() => attempts > 1, 1000);
			} finally {
				openSpy.mockRestore();
			}
		} finally {
			overlay.dispose();
		}
	});

	test("upgrading preview to detail keeps tail content visible until full history is ready", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "upgrade.jsonl");
		const records = [
			messageLine("m1", "HEAD-MARKER"),
			customPadLine("c1", "m1", "P".repeat(300 * 1024)),
			messageLine("m2", "TAIL-MARKER", "c1"),
		];
		await Bun.write(file, transcript(records));
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const overlay = hostedOverlay(registry, () => rows);
		const realOpen = fs.promises.open.bind(fs.promises);
		const gate = Promise.withResolvers<fsAsync.FileHandle>();
		let gated = false;
		let openSpy: { mockRestore(): void } | undefined;
		try {
			const preview = () => overlay.renderHubDetail(120, 30, { previewKey: "GJC:child" }).join("\n");
			await waitFor(() => preview().includes("TAIL-MARKER"));
			expect(preview()).not.toContain("HEAD-MARKER");
			openSpy = spyOn(fs.promises, "open").mockImplementationOnce(() => {
				gated = true;
				return gate.promise;
			});
			expect(overlay.focusChild("child")).toBe(true);
			await waitFor(() => gated);
			const detail = () => overlay.renderHubDetail(120, 30).join("\n");
			expect(detail()).toContain("TAIL-MARKER");
			expect(detail()).not.toContain("HEAD-MARKER");
			gate.resolve(await realOpen(file, "r"));
			await waitFor(() => {
				overlay.handleInput("g");
				return detail().includes("HEAD-MARKER");
			});
			expect(detail()).toContain("HEAD-MARKER");
		} finally {
			openSpy?.mockRestore();
			overlay.dispose();
		}
	});

	test("scrolled preview append preserves older history, viewport, and tail updates", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "append-scrolled.jsonl");
		const { records, lastId } = longPreviewRecords();
		await Bun.write(file, transcript(records));
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const overlay = hostedOverlay(registry, () => rows);
		const realOpen = fs.promises.open.bind(fs.promises);
		let openSpy: { mockRestore(): void } | undefined;
		try {
			const preview = () => overlay.renderHubDetail(120, 40, { previewKey: "GJC:child" }).join("\n");
			const visibleTail = (text: string) => text.split("\n").filter(line => /TAIL-(FIRST|ROW)-\d+/.test(line));
			await waitFor(() => preview().includes("TAIL-ROW-039"));
			overlay.scrollByLines(-1_000_000);
			overlay.handleInput("g");
			await waitFor(() => overlay.captureView().scrollOffset > 0);
			expect(overlay.followingTail).toBe(false);
			const beforeView = overlay.captureView();
			const beforeRows = visibleTail(preview());
			expect(beforeRows.length).toBeGreaterThan(0);

			await Bun.write(file, transcript([...records, messageLine("new-1", "NEW-AFTER-APPEND", lastId)]));
			let reads = 0;
			openSpy = spyOn(fs.promises, "open").mockImplementation(async (...args) => {
				const handle = await realOpen(...args);
				const originalRead = handle.read.bind(handle);
				Object.defineProperty(handle, "read", {
					configurable: true,
					value: async (...readArgs: Parameters<typeof handle.read>) => {
						const result = await originalRead(...readArgs);
						if (result.bytesRead > 0) reads++;
						return result;
					},
				});
				return handle;
			});
			overlay.refreshFromRegistry();
			await waitFor(() => reads > 0);
			await Bun.sleep(5);
			const afterView = overlay.captureView();
			expect(overlay.followingTail).toBe(false);
			expect(afterView.scrollOffset).toBe(beforeView.scrollOffset);
			expect(afterView.scrollAnchorId).toBe(beforeView.scrollAnchorId);
			const afterRows = visibleTail(preview());
			expect(afterRows.length).toBeGreaterThan(0);
			expect(afterRows).toEqual(beforeRows.slice(0, afterRows.length));

			overlay.handleInput("g");
			expect(preview()).toContain("MIDDLE-MARKER");
			overlay.handleInput("G");
			await waitFor(() => preview().includes("NEW-AFTER-APPEND"));
			expect(overlay.followingTail).toBe(true);
		} finally {
			openSpy?.mockRestore();
			overlay.dispose();
		}
	});

	test("following tail preview keeps following after an append", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "append-follow.jsonl");
		const { records, lastId } = longPreviewRecords(30);
		await Bun.write(file, transcript(records));
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const overlay = hostedOverlay(registry, () => rows);
		try {
			const preview = () => overlay.renderHubDetail(120, 20, { previewKey: "GJC:child" }).join("\n");
			await waitFor(() => preview().includes("TAIL-ROW-029"));
			expect(overlay.followingTail).toBe(true);
			await Bun.write(file, transcript([...records, messageLine("new-follow", "NEW-FOLLOW-MARKER", lastId)]));
			overlay.refreshFromRegistry();
			await waitFor(() => preview().includes("NEW-FOLLOW-MARKER"), 1000);
			expect(overlay.followingTail).toBe(true);
		} finally {
			overlay.dispose();
		}
	});

	test("bounded preview migrates legacy v1 messages instead of accepting a headerless tail", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "window-legacy-v1.jsonl");
		const header = JSON.stringify({
			type: "session",
			version: 1,
			id: "legacy-window-session",
			timestamp: "2025-01-01T00:00:00.000Z",
			cwd: "/workspace",
		});
		const pad = JSON.stringify({
			type: "custom",
			timestamp: "2025-01-01T00:00:01.000Z",
			customType: "pad",
			data: { text: "P".repeat(300 * 1024) },
		});
		const legacyMessage = (text: string, timestamp: number) =>
			JSON.stringify({
				type: "message",
				timestamp: "2025-01-01T00:00:02.000Z",
				message: { role: "user", content: text, timestamp },
			});
		await Bun.write(
			file,
			`${[header, pad, legacyMessage("LEGACY-FIRST", 1), legacyMessage("LEGACY-SECOND", 2)].join("\n")}\n`,
		);
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const overlay = hostedOverlay(registry, () => rows);
		const preview = () => overlay.renderHubDetail(120, 30, { previewKey: "GJC:child" }).join("\n");
		try {
			await waitFor(() => preview().includes("LEGACY-SECOND"), 1000);
			expect(preview()).toContain("LEGACY-FIRST");
		} finally {
			overlay.dispose();
		}
	});

	test("bounded preview preserves entry_patch replacements inside a headerless window", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "window-entry-patch.jsonl");
		const header = JSON.stringify({
			type: "session",
			version: 5,
			id: "patch-window-session",
			timestamp: "2025-01-01T00:00:00.000Z",
			cwd: "/workspace",
		});
		const pad = JSON.stringify({
			type: "custom",
			id: "c1",
			parentId: null,
			timestamp: "2025-01-01T00:00:01.000Z",
			customType: "pad",
			data: { text: "P".repeat(300 * 1024) },
		});
		const patched = JSON.stringify({
			type: "entry_patch",
			entryId: "m1",
			patch: { message: { role: "user", content: "NEW-MESSAGE", timestamp: 2 } },
		});
		await Bun.write(file, `${[header, pad, messageLine("m1", "OLD-MESSAGE", "c1"), patched].join("\n")}\n`);
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const overlay = hostedOverlay(registry, () => rows);
		const preview = () => overlay.renderHubDetail(120, 30, { previewKey: "GJC:child" }).join("\n");
		try {
			await waitFor(() => preview().includes("NEW-MESSAGE"), 1000);
			expect(preview()).not.toContain("OLD-MESSAGE");
		} finally {
			overlay.dispose();
		}
	});

	test("bounded preview keeps a header_patch in the tail window without reading the whole transcript", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "window-header-patch.jsonl");
		const header = JSON.stringify({
			type: "session",
			version: 5,
			id: "header-patch-window-session",
			timestamp: "2025-01-01T00:00:00.000Z",
			cwd: "/workspace",
		});
		const { records } = longPreviewRecords(40);
		const headerPatch = JSON.stringify({
			type: "header_patch",
			patch: { cwd: "/workspace/moved", title: "Patched title" },
		});
		await Bun.write(file, `${[header, ...records, headerPatch].join("\n")}\n`);
		const fileSize = (await fsAsync.stat(file)).size;
		expect(fileSize).toBeGreaterThan(256 * 1024);
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const realOpen = fs.promises.open.bind(fs.promises);
		let bytesRead = 0;
		const openSpy = spyOn(fs.promises, "open").mockImplementation(async (...args) => {
			const handle = await realOpen(...args);
			const originalRead = handle.read.bind(handle);
			Object.defineProperty(handle, "read", {
				configurable: true,
				value: async (...readArgs: Parameters<typeof handle.read>) => {
					const result = await originalRead(...readArgs);
					bytesRead += result.bytesRead;
					return result;
				},
			});
			return handle;
		});
		const overlay = hostedOverlay(registry, () => rows);
		try {
			const preview = () => overlay.renderHubDetail(120, 30, { previewKey: "GJC:child" }).join("\n");
			await waitFor(() => preview().includes("TAIL-ROW-039"), 1000);
			expect(bytesRead).toBeLessThanOrEqual(256 * 1024);
			expect(preview()).not.toContain("HEAD-MARKER");
		} finally {
			openSpy.mockRestore();
			overlay.dispose();
		}
	});

	test("bounded preview expands past a tail whose retained tool result lacks its call", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "window-orphan-tool-result.jsonl");
		await Bun.write(
			file,
			transcript([
				messageLine("intro", "INTRO-MARKER"),
				assistantToolCallLine("call-entry", "call-1", "intro"),
				customPadLine("pad", "call-entry", "P".repeat(300 * 1024)),
				toolResultLine("result-entry", "call-1", "RETAINED-TOOL-RESULT", "pad"),
			]),
		);
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const overlay = hostedOverlay(registry, () => rows);
		try {
			const preview = () => overlay.renderHubDetail(120, 30, { previewKey: "GJC:child" }).join("\n");
			await waitFor(() => preview().includes("RETAINED-TOOL-RESULT"), 1000);
			expect(preview()).not.toContain("No transcript entries yet");
			overlay.refreshFromRegistry();
			await Bun.sleep(10);
			expect(preview()).toContain("RETAINED-TOOL-RESULT");
		} finally {
			overlay.dispose();
		}
	});

	test("bounded preview reloads when an appended tool result lacks its call in cached history", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "append-orphan-tool-result.jsonl");
		const assistantCalls = JSON.stringify({
			type: "message",
			id: "call-entry",
			parentId: "intro",
			timestamp: "2025-01-01T00:00:02.000Z",
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "/workspace/example.txt" } },
					{ type: "toolCall", id: "bash-1", name: "bash", arguments: { command: "echo done" } },
				],
				timestamp: 2,
			},
		});
		const readResult = JSON.stringify({
			type: "message",
			id: "read-result",
			parentId: "pad",
			timestamp: "2025-01-01T00:00:03.000Z",
			message: {
				role: "toolResult",
				toolCallId: "read-1",
				toolName: "read",
				content: [{ type: "text", text: "READ-RESULT-MARKER" }],
				isError: false,
				timestamp: 3,
			},
		});
		const initial = transcript([
			messageLine("intro", "INTRO-MARKER"),
			assistantCalls,
			customPadLine("pad", "call-entry", "P".repeat(300 * 1024)),
			readResult,
			messageLine("tail", "PREVIEW-READY", "read-result"),
		]);
		await Bun.write(file, initial);
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const overlay = hostedOverlay(registry, () => rows);
		try {
			const preview = () => overlay.renderHubDetail(120, 30, { previewKey: "GJC:child" }).join("\n");
			await waitFor(() => preview().includes("PREVIEW-READY"), 1000);
			await Bun.write(file, `${initial}${toolResultLine("bash-result", "bash-1", "BASH-RESULT-MARKER", "tail")}\n`);
			overlay.refreshFromRegistry();
			await waitFor(() => preview().includes("BASH-RESULT-MARKER"), 1000);
			overlay.refreshFromRegistry();
			await Bun.sleep(10);
			expect(preview()).toContain("BASH-RESULT-MARKER");
		} finally {
			overlay.dispose();
		}
	});

	test("later appends after a full orphan load stay incremental", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "full-orphan-large.jsonl");
		const records = [
			messageLine("intro", "INTRO-MARKER"),
			customPadLine("pad", "intro", "P".repeat(5 * 1024 * 1024)),
			messageLine("tail-0", "TAIL-ROW-000", "pad"),
			messageLine("tail-1", "TAIL-ROW-001", "tail-0"),
		];
		const initial = transcript(records);
		expect(Buffer.byteLength(initial)).toBeGreaterThan(5 * 1024 * 1024);
		await Bun.write(file, initial);
		const realOpen = fs.promises.open.bind(fs.promises);
		let bytesRead = 0;
		const openSpy = spyOn(fs.promises, "open").mockImplementation(async (...args) => {
			const handle = await realOpen(...args);
			const originalRead = handle.read.bind(handle);
			Object.defineProperty(handle, "read", {
				configurable: true,
				value: async (...readArgs: Parameters<typeof handle.read>) => {
					const result = await originalRead(...readArgs);
					bytesRead += result.bytesRead;
					return result;
				},
			});
			return handle;
		});
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const overlay = hostedOverlay(registry, () => rows);
		try {
			const preview = () => overlay.renderHubDetail(120, 30, { previewKey: "GJC:child" }).join("\n");
			await waitFor(() => preview().includes("TAIL-ROW-001"), 2000);
			const orphan = toolResultLine("orphan-result", "missing-call", "FULL-ORPHAN-MARKER", "tail-1");
			const after = messageLine("after", "AFTER-ORPHAN-MARKER", "orphan-result");
			await Bun.write(file, `${initial}${orphan}\n${after}\n`);
			overlay.refreshFromRegistry();
			await waitFor(() => preview().includes("AFTER-ORPHAN-MARKER"), 2000);
			expect(preview()).not.toContain("FULL-ORPHAN-MARKER");
			let current = `${initial}${orphan}\n${after}\n`;
			for (let index = 0; index < 2; index++) {
				const id = `later-${index}`;
				const marker = `LATER-APPEND-${index}`;
				current += `${messageLine(id, marker, index === 0 ? "after" : `later-${index - 1}`)}\n`;
				await Bun.write(file, current);
				bytesRead = 0;
				overlay.refreshFromRegistry();
				await waitFor(() => preview().includes(marker), 3000);
				expect(bytesRead).toBeGreaterThan(0);
				expect(bytesRead).toBeLessThan(64 * 1024);
			}
		} finally {
			openSpy.mockRestore();
			overlay.dispose();
		}
	});

	test("G in roster preview clears the new-output footer", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "roster-follow.jsonl");
		const { records, lastId } = numberedMessages("ROSTER", 10);
		await Bun.write(file, transcript(records));
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const overlay = hostedOverlay(registry, () => rows);
		try {
			const preview = () => overlay.renderHubDetail(120, 30, { previewKey: "GJC:child" }).join("\n");
			await waitFor(() => preview().includes("ROSTER-009"), 1000);
			expect(overlay.onRoster).toBe(true);
			overlay.scrollByLines(-2);
			expect(overlay.followingTail).toBe(false);
			await Bun.write(file, transcript([...records, messageLine("roster-010", "ROSTER-010", lastId)]));
			overlay.refreshFromRegistry();
			await waitFor(() => overlay.hubNewOutput, 1000);
			expect(preview()).toContain("New output — G to follow");
			overlay.handleInput("G");
			await waitFor(() => preview().includes("ROSTER-010"), 1000);
			expect(overlay.hubNewOutput).toBe(false);
			expect(preview()).not.toContain("New output — G to follow");
			expect(preview()).toContain("FOLLOW");
		} finally {
			overlay.dispose();
		}
	});

	test("revalidation after a forced full reload stays incremental instead of rereading the whole file", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "full-revalidate.jsonl");
		const header = JSON.stringify({
			type: "session",
			version: 5,
			id: "full-revalidate-session",
			timestamp: "2025-01-01T00:00:00.000Z",
			cwd: "/workspace",
		});
		const patched = JSON.stringify({
			type: "entry_patch",
			entryId: "m1",
			patch: { message: { role: "user", content: "HEAD-PATCHED", timestamp: 2 } },
		});
		const records = [
			messageLine("m1", "HEAD-MARKER"),
			patched,
			customPadLine("c1", "m1", "P".repeat(300 * 1024)),
			messageLine("m2", "MIDDLE-MARKER", "c1"),
			customPadLine("c2", "m2", "Q".repeat(40 * 1024)),
		];
		let parentId = "c2";
		for (let index = 0; index < 40; index++) {
			const id = `t${index}`;
			records.push(messageLine(id, `TAIL-ROW-${String(index).padStart(3, "0")}`, parentId));
			parentId = id;
		}
		await Bun.write(file, `${[header, ...records].join("\n")}\n`);
		const fileSize = (await fsAsync.stat(file)).size;
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const realOpen = fs.promises.open.bind(fs.promises);
		let fullReads = 0;
		const gateFullRead = { pending: true };
		const fullReadStarted = Promise.withResolvers<void>();
		const releaseFullRead = Promise.withResolvers<void>();
		const openSpy = spyOn(fs.promises, "open").mockImplementation(async (...args) => {
			const handle = await realOpen(...args);
			const originalRead = handle.read.bind(handle);
			Object.defineProperty(handle, "read", {
				configurable: true,
				value: async (...readArgs: Parameters<typeof handle.read>) => {
					const length = Number((readArgs as unknown as [unknown, unknown, number?, unknown?])[2] ?? 0);
					const isFullRead = length >= fileSize - 16;
					if (isFullRead && gateFullRead.pending) {
						gateFullRead.pending = false;
						fullReadStarted.resolve();
						await releaseFullRead.promise;
					}
					const result = await originalRead(...readArgs);
					if (isFullRead && result.bytesRead > 0) fullReads++;
					return result;
				},
			});
			return handle;
		});
		const overlay = hostedOverlay(registry, () => rows);
		try {
			const preview = () => overlay.renderHubDetail(120, 30, { previewKey: "GJC:child" }).join("\n");
			await waitFor(() => preview().includes("TAIL-ROW-039"), 1000);
			overlay.scrollByLines(-1_000_000);
			for (let attempt = 0; attempt < 200; attempt++) {
				overlay.handleInput("g");
				await Bun.sleep(2);
				if (fullReads > 0 || !gateFullRead.pending) break;
			}
			await Promise.race([fullReadStarted.promise, Bun.sleep(1000)]);
			expect(gateFullRead.pending).toBe(false);
			overlay.refreshFromRegistry();
			overlay.refreshFromRegistry();
			releaseFullRead.resolve();
			await Bun.sleep(200);
			expect(fullReads).toBe(1);
		} finally {
			releaseFullRead.resolve();
			openSpy.mockRestore();
			overlay.dispose();
		}
	});

	test("permanently malformed appended line keeps preview, shows an error, backs off, and recovers", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "malformed-append.jsonl");
		const initial = transcript([messageLine("m1", "GOOD-MARKER")]);
		await Bun.write(file, initial);
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const overlay = hostedOverlay(registry, () => rows);
		const realOpen = fs.promises.open.bind(fs.promises);
		const openTimes: number[] = [];
		const openSpy = spyOn(fs.promises, "open").mockImplementation(async (...args) => {
			openTimes.push(Date.now());
			return realOpen(...args);
		});
		try {
			const preview = () => overlay.renderHubDetail(120, 30, { previewKey: "GJC:child" }).join("\n");
			await waitFor(() => preview().includes("GOOD-MARKER"), 1000);
			await Bun.write(file, `${initial}{"type":"message", broken json\n`);
			overlay.refreshFromRegistry();
			await waitFor(() => preview().includes("Transcript error:"), 1000);
			expect(preview()).toContain("GOOD-MARKER");
			expect(preview()).toContain("malformed JSONL");
			openTimes.length = 0;
			await waitFor(() => openTimes.length >= 4, 2000);
			expect(openTimes[2]! - openTimes[0]!).toBeGreaterThanOrEqual(400);
			const recovered = transcript([messageLine("m1", "GOOD-MARKER"), messageLine("m2", "RECOVERED-MARKER")]);
			await Bun.write(file, recovered);
			await waitFor(() => preview().includes("RECOVERED-MARKER"), 2500);
			expect(preview()).not.toContain("Transcript error:");
		} finally {
			openSpy.mockRestore();
			overlay.dispose();
		}
	});

	test("same-size rewrite reloads instead of merging older history with the stale suffix", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "rewrite-older.jsonl");
		const { records } = longPreviewRecords(40);
		await Bun.write(file, transcript(records));
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const overlay = hostedOverlay(registry, () => rows);
		const preview = () => overlay.renderHubDetail(120, 40, { previewKey: "GJC:child" }).join("\n");
		try {
			await waitFor(() => preview().includes("TAIL-ROW-039"));
			const before = await fsAsync.stat(file, { bigint: true });
			await Bun.sleep(5);
			const rewritten = transcript(records.map(line => line.replace("TAIL-ROW-039", "TAIL-ROW-999")));
			await fsAsync.writeFile(file, rewritten);
			const after = await fsAsync.stat(file, { bigint: true });
			expect(after.ino).toBe(before.ino);
			expect(after.size).toBe(before.size);
			overlay.scrollByLines(-1_000_000);
			await waitFor(() => {
				overlay.handleInput("G");
				return preview().includes("TAIL-ROW-999");
			}, 1000);
			expect(preview()).not.toContain("TAIL-ROW-039");
		} finally {
			overlay.dispose();
		}
	});

	test("append during an in-flight older-history load keeps both histories", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "append-race.jsonl");
		const { records, lastId } = longPreviewRecords();
		await Bun.write(file, transcript(records));
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const overlay = hostedOverlay(registry, () => rows);
		const realOpen = fs.promises.open.bind(fs.promises);
		const releaseOlder = Promise.withResolvers<void>();
		let olderPaused = false;
		let readsDone = 0;
		let gateFirstOpen = true;
		let openSpy: { mockRestore(): void } | undefined;
		try {
			const preview = () => overlay.renderHubDetail(120, 40, { previewKey: "GJC:child" }).join("\n");
			await waitFor(() => preview().includes("TAIL-ROW-039"));
			overlay.scrollByLines(-1_000_000);
			openSpy = spyOn(fs.promises, "open").mockImplementation(async (...args) => {
				const handle = await realOpen(...args);
				const originalRead = handle.read.bind(handle);
				Object.defineProperty(handle, "read", {
					configurable: true,
					value: async (...readArgs: Parameters<typeof handle.read>) => {
						const result = await originalRead(...readArgs);
						if (result.bytesRead > 0) readsDone++;
						return result;
					},
				});
				if (gateFirstOpen) {
					gateFirstOpen = false;
					const originalStat = handle.stat.bind(handle);
					let statCalls = 0;
					let oldStat: unknown;
					Object.defineProperty(handle, "stat", {
						configurable: true,
						value: async (options: unknown) => {
							statCalls++;
							if (statCalls === 1) {
								oldStat = await originalStat(options as never);
								return oldStat;
							}
							if (statCalls === 2) {
								olderPaused = true;
								await releaseOlder.promise;
								return oldStat;
							}
							return originalStat(options as never);
						},
					});
				}
				return handle;
			});
			overlay.handleInput("g");
			await waitFor(() => olderPaused);

			await Bun.write(file, transcript([...records, messageLine("new-race", "NEW-DURING-OLDER", lastId)]));
			const readsBeforeAppend = readsDone;
			overlay.refreshFromRegistry();
			await waitFor(() => readsDone > readsBeforeAppend);
			await Bun.sleep(5);
			expect(overlay.followingTail).toBe(false);

			releaseOlder.resolve();
			await waitFor(() => overlay.captureView().scrollOffset > 0, 1500);
			overlay.handleInput("g");
			expect(preview()).toContain("MIDDLE-MARKER");
			overlay.handleInput("G");
			await waitFor(() => preview().includes("NEW-DURING-OLDER"));
		} finally {
			releaseOlder.resolve();
			openSpy?.mockRestore();
			overlay.dispose();
		}
	});

	test("large append full re-read keeps loaded older range and restores scrolled view", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "append-full-reread.jsonl");
		const { records, lastId } = longPreviewRecords(40);
		await Bun.write(file, transcript(records));
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const overlay = hostedOverlay(registry, () => rows);
		const realOpen = fs.promises.open.bind(fs.promises);
		let openSpy: { mockRestore(): void } | undefined;
		try {
			const preview = () => overlay.renderHubDetail(120, 40, { previewKey: "GJC:child" }).join("\n");
			const visibleTail = (text: string) => text.split("\n").filter(line => /TAIL-(FIRST|ROW)-\d+/.test(line));
			await waitFor(() => preview().includes("TAIL-ROW-039"));
			overlay.scrollByLines(-1_000_000);
			overlay.handleInput("g");
			await waitFor(() => overlay.captureView().scrollOffset > 0);
			const beforeView = overlay.captureView();
			const beforeRows = visibleTail(preview());
			expect(beforeRows.length).toBeGreaterThan(0);

			await Bun.write(
				file,
				transcript([
					...records,
					customPadLine("big-append", lastId, "R".repeat(2 * 1024 * 1024 + 1)),
					messageLine("new-large", "NEW-AFTER-LARGE-APPEND", "big-append"),
				]),
			);
			let bytesRead = 0;
			openSpy = spyOn(fs.promises, "open").mockImplementation(async (...args) => {
				const handle = await realOpen(...args);
				const originalRead = handle.read.bind(handle);
				Object.defineProperty(handle, "read", {
					configurable: true,
					value: async (...readArgs: Parameters<typeof handle.read>) => {
						const result = await originalRead(...readArgs);
						bytesRead += result.bytesRead;
						return result;
					},
				});
				return handle;
			});
			overlay.refreshFromRegistry();
			await waitFor(() => bytesRead > 2 * 1024 * 1024, 2000);
			await Bun.sleep(10);
			const afterView = overlay.captureView();
			expect(overlay.followingTail).toBe(false);
			expect(afterView.scrollAnchorId).toBe(beforeView.scrollAnchorId);
			expect(afterView.scrollAnchorOffset).toBe(beforeView.scrollAnchorOffset);
			const afterRows = visibleTail(preview());
			expect(afterRows.length).toBeGreaterThan(0);
			expect(afterRows).toEqual(beforeRows.slice(0, afterRows.length));
			overlay.handleInput("g");
			expect(preview()).toContain("HEAD-MARKER");
			overlay.handleInput("G");
			await waitFor(() => preview().includes("NEW-AFTER-LARGE-APPEND"));
		} finally {
			openSpy?.mockRestore();
			overlay.dispose();
		}
	});

	test("moving Main leaf keeps scrolled preview history and viewport across append", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "main-moving-scrolled.jsonl");
		const { records, lastId } = longPreviewRecords();
		await Bun.write(file, transcript(records));
		const registry = new SessionObserverRegistry();
		registry.setMainSession(file);
		let leafId = lastId;
		const overlay = new SessionObserverOverlayComponent(registry, () => {}, ["ctrl+s"], {
			startOnRoster: true,
			deferTranscriptLoad: true,
			render: { getLeafId: () => leafId },
		});
		const realOpen = fs.promises.open.bind(fs.promises);
		let openSpy: { mockRestore(): void } | undefined;
		try {
			const preview = () => overlay.renderHubDetail(120, 40, { previewKey: "main" }).join("\n");
			const visibleTail = (text: string) => text.split("\n").filter(line => /TAIL-(FIRST|ROW)-\d+/.test(line));
			await waitFor(() => preview().includes("TAIL-ROW-039"));
			overlay.scrollByLines(-1_000_000);
			overlay.handleInput("g");
			await waitFor(() => overlay.captureView().scrollOffset > 0);
			expect(overlay.followingTail).toBe(false);
			const beforeView = overlay.captureView();
			const beforeRows = visibleTail(preview());
			expect(beforeRows.length).toBeGreaterThan(0);

			const nextId = "new-moving-scrolled";
			leafId = nextId;
			await Bun.write(file, transcript([...records, messageLine(nextId, "NEW-MOVING-SCROLLED", lastId)]));
			let reads = 0;
			openSpy = spyOn(fs.promises, "open").mockImplementation(async (...args) => {
				const handle = await realOpen(...args);
				const originalRead = handle.read.bind(handle);
				Object.defineProperty(handle, "read", {
					configurable: true,
					value: async (...readArgs: Parameters<typeof handle.read>) => {
						const result = await originalRead(...readArgs);
						if (result.bytesRead > 0) reads++;
						return result;
					},
				});
				return handle;
			});
			overlay.refreshFromRegistry();
			await waitFor(() => reads > 0);
			await Bun.sleep(5);
			const afterView = overlay.captureView();
			expect(overlay.followingTail).toBe(false);
			expect(afterView.scrollOffset).toBe(beforeView.scrollOffset);
			expect(afterView.scrollAnchorId).toBe(beforeView.scrollAnchorId);
			const afterRows = visibleTail(preview());
			expect(afterRows.length).toBeGreaterThan(0);
			expect(afterRows).toEqual(beforeRows.slice(0, afterRows.length));

			overlay.handleInput("g");
			expect(preview()).toContain("MIDDLE-MARKER");
			overlay.handleInput("G");
			await waitFor(() => preview().includes("NEW-MOVING-SCROLLED"));
			expect(overlay.followingTail).toBe(true);
		} finally {
			openSpy?.mockRestore();
			overlay.dispose();
		}
	});

	test("moving Main leaf while following tail reads only the appended bytes", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "main-moving-follow.jsonl");
		const { records, lastId } = longPreviewRecords(30);
		await Bun.write(file, transcript(records));
		const registry = new SessionObserverRegistry();
		registry.setMainSession(file);
		let leafId = lastId;
		const overlay = new SessionObserverOverlayComponent(registry, () => {}, ["ctrl+s"], {
			startOnRoster: true,
			deferTranscriptLoad: true,
			render: { getLeafId: () => leafId },
		});
		const realOpen = fs.promises.open.bind(fs.promises);
		let openSpy: { mockRestore(): void } | undefined;
		try {
			const preview = () => overlay.renderHubDetail(120, 20, { previewKey: "main" }).join("\n");
			await waitFor(() => preview().includes("TAIL-ROW-029"));
			expect(overlay.followingTail).toBe(true);
			const nextId = "new-moving-follow";
			leafId = nextId;
			await Bun.write(file, transcript([...records, messageLine(nextId, "NEW-MOVING-FOLLOW", lastId)]));
			let bytesRead = 0;
			openSpy = spyOn(fs.promises, "open").mockImplementation(async (...args) => {
				const handle = await realOpen(...args);
				const originalRead = handle.read.bind(handle);
				Object.defineProperty(handle, "read", {
					configurable: true,
					value: async (...readArgs: Parameters<typeof handle.read>) => {
						const result = await originalRead(...readArgs);
						bytesRead += result.bytesRead;
						return result;
					},
				});
				return handle;
			});
			overlay.refreshFromRegistry();
			await waitFor(() => preview().includes("NEW-MOVING-FOLLOW"), 1000);
			expect(overlay.followingTail).toBe(true);
			expect(bytesRead).toBeGreaterThan(0);
			expect(bytesRead).toBeLessThan(64 * 1024);
		} finally {
			openSpy?.mockRestore();
			overlay.dispose();
		}
	});

	test("long Main detail append with a moving leaf projects incrementally", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "main-detail-moving.jsonl");
		const { records, lastId } = longPreviewRecords(40);
		await Bun.write(file, transcript(records));
		const registry = new SessionObserverRegistry();
		registry.setMainSession(file);
		let leafId = lastId;
		const overlay = new SessionObserverOverlayComponent(registry, () => {}, ["ctrl+s"], {
			initialKey: "main",
			deferTranscriptLoad: true,
			render: { getLeafId: () => leafId },
		});
		try {
			const detail = () => overlay.renderHubDetail(120, 40).join("\n");
			await waitFor(() => detail().includes("TAIL-ROW-039"));
			const nextId = "new-detail-moving";
			leafId = nextId;
			await Bun.write(file, transcript([...records, messageLine(nextId, "NEW-DETAIL-MOVING", lastId)]));
			__sessionObserverProjectionCounters.reset();
			__sessionObserverProjectionCounters.enable();
			overlay.refreshFromRegistry();
			await waitFor(() => detail().includes("NEW-DETAIL-MOVING"), 1000);
			const counters = __sessionObserverProjectionCounters.snapshot();
			expect(counters.projectionFullRuns).toBe(0);
			expect(counters.projectionIncrementalRuns).toBeGreaterThan(0);
			overlay.scrollByLines(-1_000_000);
			expect(detail()).toContain("HEAD-MARKER");
		} finally {
			__sessionObserverProjectionCounters.disable();
			overlay.dispose();
		}
	});

	test("moving Main leaf during an older-history load preserves both histories", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "main-moving-race.jsonl");
		const { records, lastId } = longPreviewRecords();
		await Bun.write(file, transcript(records));
		const registry = new SessionObserverRegistry();
		registry.setMainSession(file);
		let leafId = lastId;
		const overlay = new SessionObserverOverlayComponent(registry, () => {}, ["ctrl+s"], {
			startOnRoster: true,
			deferTranscriptLoad: true,
			render: { getLeafId: () => leafId },
		});
		const realOpen = fs.promises.open.bind(fs.promises);
		const releaseOlder = Promise.withResolvers<void>();
		let olderPaused = false;
		let readsDone = 0;
		let bytesRead = 0;
		let gateFirstOpen = true;
		let openSpy: { mockRestore(): void } | undefined;
		try {
			const preview = () => overlay.renderHubDetail(120, 40, { previewKey: "main" }).join("\n");
			await waitFor(() => preview().includes("TAIL-ROW-039"));
			overlay.scrollByLines(-1_000_000);
			openSpy = spyOn(fs.promises, "open").mockImplementation(async (...args) => {
				const handle = await realOpen(...args);
				const originalRead = handle.read.bind(handle);
				Object.defineProperty(handle, "read", {
					configurable: true,
					value: async (...readArgs: Parameters<typeof handle.read>) => {
						const result = await originalRead(...readArgs);
						bytesRead += result.bytesRead;
						if (result.bytesRead > 0) readsDone++;
						return result;
					},
				});
				if (gateFirstOpen) {
					gateFirstOpen = false;
					const originalStat = handle.stat.bind(handle);
					let statCalls = 0;
					let oldStat: unknown;
					Object.defineProperty(handle, "stat", {
						configurable: true,
						value: async (options: unknown) => {
							statCalls++;
							if (statCalls === 1) {
								oldStat = await originalStat(options as never);
								return oldStat;
							}
							if (statCalls === 2) {
								olderPaused = true;
								await releaseOlder.promise;
								return oldStat;
							}
							return originalStat(options as never);
						},
					});
				}
				return handle;
			});
			overlay.handleInput("g");
			await waitFor(() => olderPaused);

			const nextId = "new-moving-race";
			leafId = nextId;
			await Bun.write(file, transcript([...records, messageLine(nextId, "NEW-MOVING-RACE", lastId)]));
			const readsBeforeAppend = readsDone;
			const bytesBeforeAppend = bytesRead;
			overlay.refreshFromRegistry();
			await waitFor(() => readsDone > readsBeforeAppend);
			await Bun.sleep(5);
			expect(overlay.followingTail).toBe(false);
			expect(bytesRead - bytesBeforeAppend).toBeLessThan(64 * 1024);

			releaseOlder.resolve();
			await waitFor(() => overlay.captureView().scrollOffset > 0, 1500);
			overlay.handleInput("g");
			expect(preview()).toContain("MIDDLE-MARKER");
			overlay.handleInput("G");
			await waitFor(() => preview().includes("NEW-MOVING-RACE"));
		} finally {
			releaseOlder.resolve();
			openSpy?.mockRestore();
			overlay.dispose();
		}
	});

	test("unchanged-file leaf move recomputes from raw entries without rereading", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "main-leaf-switch.jsonl");
		const records = [
			messageLine("root", "ROOT-MARKER"),
			messageLine("branch-a", "BRANCH-A-MARKER", "root"),
			messageLine("branch-b", "BRANCH-B-MARKER", "root"),
		];
		await Bun.write(file, transcript(records));
		const registry = new SessionObserverRegistry();
		registry.setMainSession(file);
		let leafId = "branch-b";
		const overlay = new SessionObserverOverlayComponent(registry, () => {}, ["ctrl+s"], {
			initialKey: "main",
			deferTranscriptLoad: true,
			render: { getLeafId: () => leafId },
		});
		const realOpen = fs.promises.open.bind(fs.promises);
		let openSpy: { mockRestore(): void } | undefined;
		try {
			const detail = () => overlay.renderHubDetail(120, 30).join("\n");
			await waitFor(() => detail().includes("BRANCH-B-MARKER"));
			expect(detail()).not.toContain("BRANCH-A-MARKER");
			let bytesRead = 0;
			openSpy = spyOn(fs.promises, "open").mockImplementation(async (...args) => {
				const handle = await realOpen(...args);
				const originalRead = handle.read.bind(handle);
				Object.defineProperty(handle, "read", {
					configurable: true,
					value: async (...readArgs: Parameters<typeof handle.read>) => {
						const result = await originalRead(...readArgs);
						bytesRead += result.bytesRead;
						return result;
					},
				});
				return handle;
			});
			leafId = "branch-a";
			overlay.refreshFromRegistry();
			await waitFor(() => detail().includes("BRANCH-A-MARKER"));
			expect(detail()).not.toContain("BRANCH-B-MARKER");
			expect(bytesRead).toBe(0);
		} finally {
			openSpy?.mockRestore();
			overlay.dispose();
		}
	});

	test("moving Main leaf ahead of disk keeps last good content and picks it up without a read loop", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "main-leaf-ahead.jsonl");
		const { records, lastId } = longPreviewRecords(30);
		await Bun.write(file, transcript(records));
		const registry = new SessionObserverRegistry();
		registry.setMainSession(file);
		let leafId = lastId;
		const overlay = new SessionObserverOverlayComponent(registry, () => {}, ["ctrl+s"], {
			startOnRoster: true,
			deferTranscriptLoad: true,
			render: { getLeafId: () => leafId },
		});
		const realOpen = fs.promises.open.bind(fs.promises);
		let bytesRead = 0;
		let openSpy: { mockRestore(): void } | undefined;
		try {
			const preview = () => overlay.renderHubDetail(120, 20, { previewKey: "main" }).join("\n");
			await waitFor(() => preview().includes("TAIL-ROW-029"));
			openSpy = spyOn(fs.promises, "open").mockImplementation(async (...args) => {
				const handle = await realOpen(...args);
				const originalRead = handle.read.bind(handle);
				Object.defineProperty(handle, "read", {
					configurable: true,
					value: async (...readArgs: Parameters<typeof handle.read>) => {
						const result = await originalRead(...readArgs);
						bytesRead += result.bytesRead;
						return result;
					},
				});
				return handle;
			});
			leafId = "future-leaf";
			overlay.refreshFromRegistry();
			await waitFor(() => bytesRead > 0, 1000);
			await Bun.sleep(20);
			expect(preview()).toContain("TAIL-ROW-029");
			expect(preview()).not.toContain("Transcript unavailable");
			const settledBytes = bytesRead;
			overlay.refreshFromRegistry();
			await Bun.sleep(20);
			expect(bytesRead).toBe(settledBytes);

			await Bun.write(file, transcript([...records, messageLine("future-leaf", "FUTURE-LEAF-MARKER", lastId)]));
			overlay.refreshFromRegistry();
			await waitFor(() => preview().includes("FUTURE-LEAF-MARKER"), 1000);
			expect(preview()).not.toContain("Transcript unavailable");
		} finally {
			openSpy?.mockRestore();
			overlay.dispose();
		}
	});

	test("moving Main leaf while a load is in flight is not treated as a duplicate request", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "main-leaf-in-flight.jsonl");
		await Bun.write(
			file,
			transcript([
				messageLine("root", "ROOT-MARKER"),
				messageLine("old-leaf", "OLD-BRANCH-MARKER", "root"),
				messageLine("new-leaf", "NEW-BRANCH-MARKER", "root"),
			]),
		);
		const registry = new SessionObserverRegistry();
		registry.setMainSession(file);
		let leafId = "old-leaf";
		const realOpen = fs.promises.open.bind(fs.promises);
		const gate = Promise.withResolvers<fsAsync.FileHandle>();
		let gated = false;
		let openSpy: { mockRestore(): void } | undefined;
		try {
			openSpy = spyOn(fs.promises, "open").mockImplementationOnce(() => {
				gated = true;
				return gate.promise;
			});
			const overlay = new SessionObserverOverlayComponent(registry, () => {}, ["ctrl+s"], {
				initialKey: "main",
				deferTranscriptLoad: true,
				render: { getLeafId: () => leafId },
			});
			try {
				const detail = () => overlay.renderHubDetail(120, 30).join("\n");
				await waitFor(() => gated);
				leafId = "new-leaf";
				overlay.refreshFromRegistry();
				gate.resolve(await realOpen(file, "r"));
				await waitFor(() => detail().includes("NEW-BRANCH-MARKER"), 1000);
				expect(detail()).not.toContain("OLD-BRANCH-MARKER");
			} finally {
				overlay.dispose();
			}
		} finally {
			openSpy?.mockRestore();
		}
	});

	test("returning to a source invalidates an in-flight read and still loads the preview", async () => {
		const directory = await tempDir();
		const fileA = path.join(directory, "a.jsonl");
		const fileB = path.join(directory, "b.jsonl");
		await Bun.write(fileA, transcript([messageLine("a1", "A-MARKER")]));
		await Bun.write(fileB, transcript([messageLine("b1", "B-MARKER")]));
		const registry = mainRegistry();
		const rows = [retainedRow("a", { sessionFile: fileA }), retainedRow("b", { sessionFile: fileB })];
		const overlay = hostedOverlay(registry, () => rows);
		const realOpen = fs.promises.open.bind(fs.promises);
		const gate = Promise.withResolvers<fsAsync.FileHandle>();
		let gated = false;
		let openSpy: { mockRestore(): void } | undefined;
		try {
			openSpy = spyOn(fs.promises, "open").mockImplementationOnce(() => {
				gated = true;
				return gate.promise;
			});
			const preview = (key: string) => overlay.renderHubDetail(120, 30, { previewKey: key }).join("\n");
			preview("GJC:a");
			await waitFor(() => gated);
			preview("GJC:b");
			preview("GJC:a");
			gate.resolve(await realOpen(fileA, "r"));
			await waitFor(() => preview("GJC:a").includes("A-MARKER"), 1000);
		} finally {
			openSpy?.mockRestore();
			overlay.dispose();
		}
	});

	test("returning to a preview restores its saved scroll view after the deferred load", async () => {
		const directory = await tempDir();
		const fileA = path.join(directory, "a-scrolled.jsonl");
		const fileB = path.join(directory, "b-scrolled.jsonl");
		const recordsA = Array.from({ length: 60 }, (_, index) =>
			messageLine(`a${index}`, `ALINE-${String(index).padStart(2, "0")}`),
		);
		await Bun.write(fileA, transcript(recordsA));
		await Bun.write(fileB, transcript([messageLine("b1", "B-MARKER")]));
		const registry = mainRegistry();
		const rows = [retainedRow("a", { sessionFile: fileA }), retainedRow("b", { sessionFile: fileB })];
		const overlay = hostedOverlay(registry, () => rows);
		const preview = (key: string) => overlay.renderHubDetail(120, 20, { previewKey: key }).join("\n");
		try {
			await waitFor(() => preview("GJC:a").includes("ALINE-59"));
			overlay.scrollByLines(-5);
			const savedView = overlay.captureView();
			expect(savedView.scrollOffset).toBeGreaterThan(0);
			expect(overlay.followingTail).toBe(false);
			await waitFor(() => preview("GJC:b").includes("B-MARKER"));
			preview("GJC:a");
			await waitFor(() => {
				const view = overlay.captureView();
				return view.scrollOffset === savedView.scrollOffset && view.scrollAnchorId === savedView.scrollAnchorId;
			});
			expect(overlay.followingTail).toBe(false);
		} finally {
			overlay.dispose();
		}
	});

	test("returning to a bounded preview reloads its saved older scroll anchor", async () => {
		const directory = await tempDir();
		const fileA = path.join(directory, "a-bounded-anchor.jsonl");
		const fileB = path.join(directory, "b-bounded-anchor.jsonl");
		const { records } = longPreviewRecords();
		await Bun.write(fileA, transcript(records));
		await Bun.write(fileB, transcript([messageLine("b1", "B-MARKER")]));
		const registry = mainRegistry();
		const rows = [retainedRow("a", { sessionFile: fileA }), retainedRow("b", { sessionFile: fileB })];
		const overlay = hostedOverlay(registry, () => rows);
		const preview = (key: string) => overlay.renderHubDetail(120, 20, { previewKey: key }).join("\n");
		try {
			await waitFor(() => preview("GJC:a").includes("TAIL-ROW-039"), 1000);
			overlay.scrollByLines(-1_000_000);
			for (let attempt = 0; attempt < 200; attempt++) {
				if (preview("GJC:a").includes("HEAD-MARKER")) break;
				overlay.handleInput("g");
				await Bun.sleep(2);
			}
			await waitFor(() => preview("GJC:a").includes("HEAD-MARKER"), 2000);
			const savedView = overlay.captureView();
			expect(savedView.scrollAnchorId).toBeDefined();
			expect(overlay.followingTail).toBe(false);
			await waitFor(() => preview("GJC:b").includes("B-MARKER"), 1000);
			preview("GJC:a");
			await waitFor(() => {
				const view = overlay.captureView();
				return view.scrollOffset === savedView.scrollOffset && view.scrollAnchorId === savedView.scrollAnchorId;
			}, 2000);
			expect(preview("GJC:a")).toContain("HEAD-MARKER");
			expect(overlay.hubNewOutput).toBe(false);
		} finally {
			overlay.dispose();
		}
	});

	test("older-history paging expands until retained tool results include their call", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "older-orphan-tool-result.jsonl");
		const records = [
			messageLine("head", "HEAD-MARKER"),
			assistantToolCallLine("call-entry", "call-1", "head"),
			customPadLine("c1", "call-entry", "P".repeat(300 * 1024)),
			toolResultLine("result-entry", "call-1", "OLDER-TOOL-RESULT", "c1"),
			customPadLine("c2", "result-entry", "Q".repeat(300 * 1024)),
		];
		let parentId = "c2";
		for (let index = 0; index < 40; index++) {
			const id = `t${index}`;
			records.push(messageLine(id, `TAIL-ROW-${String(index).padStart(3, "0")}`, parentId));
			parentId = id;
		}
		await Bun.write(file, transcript(records));
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const overlay = hostedOverlay(registry, () => rows);
		try {
			const preview = () => overlay.renderHubDetail(120, 30, { previewKey: "GJC:child" }).join("\n");
			await waitFor(() => preview().includes("TAIL-ROW-039"), 1000);
			overlay.scrollByLines(-1_000_000);
			await waitFor(() => overlay.captureView().scrollOffset > 0, 1500);
			overlay.restoreView({
				...overlay.captureView(),
				scrollOffset: 0,
				scrollAnchorId: undefined,
				scrollAnchorOffset: 0,
				followingTail: false,
			});
			await waitFor(() => preview().includes("OLDER-TOOL-RESULT"), 1000);
			expect(preview()).toContain("OLDER-TOOL-RESULT");
		} finally {
			overlay.dispose();
		}
	});

	test("older-history recovery does not overwrite a selection made while its stat is pending", async () => {
		const directory = await tempDir();
		const fileA = path.join(directory, "a-older-stat.jsonl");
		const fileB = path.join(directory, "b-older-stat.jsonl");
		const { records, lastId } = longPreviewRecords();
		await Bun.write(fileA, transcript(records));
		await Bun.write(fileB, transcript([messageLine("b1", "B-SELECTED-MARKER")]));
		const registry = mainRegistry();
		const rows = [retainedRow("a", { sessionFile: fileA }), retainedRow("b", { sessionFile: fileB })];
		const overlay = hostedOverlay(registry, () => rows);
		const preview = (key: string) => overlay.renderHubDetail(120, 20, { previewKey: key }).join("\n");
		const realOpen = fs.promises.open.bind(fs.promises);
		const aStatOpened = Promise.withResolvers<void>();
		const releaseA = Promise.withResolvers<void>();
		const bOpened = Promise.withResolvers<void>();
		const releaseB = Promise.withResolvers<void>();
		let aOpens = 0;
		let bOpens = 0;
		let openSpy: { mockRestore(): void } | undefined;
		try {
			await waitFor(() => preview("GJC:a").includes("TAIL-ROW-039"), 1000);
			await Bun.write(fileA, transcript([...records, messageLine("a-new", "A-CHANGED", lastId)]));
			openSpy = spyOn(fs.promises, "open").mockImplementation(async (...args) => {
				const targetPath = String(args[0]);
				if (targetPath === fileA) {
					aOpens++;
					if (aOpens === 2) {
						aStatOpened.resolve();
						await releaseA.promise;
					}
				} else if (targetPath === fileB) {
					bOpens++;
					if (bOpens === 1) {
						bOpened.resolve();
						await releaseB.promise;
					}
				}
				return realOpen(...args);
			});
			overlay.scrollByLines(-1_000_000);
			await aStatOpened.promise;
			preview("GJC:b");
			await bOpened.promise;
			releaseA.resolve();
			await Bun.sleep(20);
			releaseB.resolve();
			await waitFor(() => preview("GJC:b").includes("B-SELECTED-MARKER"), 1000);
		} finally {
			releaseA.resolve();
			releaseB.resolve();
			openSpy?.mockRestore();
			overlay.dispose();
		}
	});

	test("deferred preview rejects an in-place rewrite plus append instead of reusing cached entries", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "rewrite-append.jsonl");
		const pad = "P".repeat(300 * 1024);
		await Bun.write(file, transcript([customPadLine("c1", "root", pad), messageLine("m1", "OLD-MESSAGE", "c1")]));
		const registry = mainRegistry();
		const rows = [retainedRow("child", { sessionFile: file })];
		const overlay = hostedOverlay(registry, () => rows);
		const preview = () => overlay.renderHubDetail(120, 30, { previewKey: "GJC:child" }).join("\n");
		try {
			await waitFor(() => preview().includes("OLD-MESSAGE"));
			const before = await fsAsync.stat(file, { bigint: true });
			await fsAsync.writeFile(
				file,
				transcript([
					customPadLine("c1", "root", pad),
					messageLine("m1", "NEW-MESSAGE", "c1"),
					messageLine("m2", "APPENDED-MARKER", "m1"),
				]),
			);
			const after = await fsAsync.stat(file, { bigint: true });
			expect(after.ino).toBe(before.ino);
			expect(after.size > before.size).toBe(true);
			overlay.refreshFromRegistry();
			await waitFor(() => preview().includes("APPENDED-MARKER"), 1000);
			expect(preview()).toContain("NEW-MESSAGE");
			expect(preview()).not.toContain("OLD-MESSAGE");
		} finally {
			overlay.dispose();
		}
	});

	test("property: windowed tail reads and older-history loads match a full read", async () => {
		for (let seed = 0; seed < 8; seed++) {
			const directory = await tempDir();
			const file = path.join(directory, `property-${seed}.jsonl`);
			const generated = propertyTranscript(seed);
			await Bun.write(file, generated.content);
			const registry = mainRegistry();
			const rows = [retainedRow("child", { sessionFile: file })];
			const fullOverlay = new SessionObserverOverlayComponent(registry, () => {}, ["ctrl+s"], {
				startOnRoster: true,
				deferTranscriptLoad: false,
				hosted: () => rows,
			});
			const windowedOverlay = hostedOverlay(registry, () => rows);
			try {
				const normalize = (text: string) =>
					text
						.split("\n")
						.map(line => line.replace(/\s*(?:FOLLOW|G:follow)\s*$/, "").trimEnd())
						.join("\n");
				const fullText = () =>
					normalize(Bun.stripANSI(fullOverlay.renderHubDetail(120, 1200, { previewKey: "GJC:child" }).join("\n")));
				const windowedText = () =>
					normalize(
						Bun.stripANSI(windowedOverlay.renderHubDetail(120, 1200, { previewKey: "GJC:child" }).join("\n")),
					);
				const full = fullText();
				expect(full).toContain(generated.lastMarker);
				await waitFor(() => windowedText().includes(generated.lastMarker), 1000);
				let current = windowedText();
				for (let attempt = 0; attempt < 250 && current !== full; attempt++) {
					windowedOverlay.handleInput("g");
					await Bun.sleep(2);
					current = windowedText();
				}
				expect(current).toBe(full);
				if (generated.patchedMarker) expect(current).toContain(generated.patchedMarker);
				expect(current).not.toContain("Transcript unavailable");
			} finally {
				fullOverlay.dispose();
				windowedOverlay.dispose();
			}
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

function markerLines(text: string): string[] {
	return text.split("\n").filter(line => /(MAIN|CHILD|REPEAT)-/.test(line));
}

function previewTotal(text: string): number | undefined {
	const matches = [...text.matchAll(/\[(\d+)-(\d+)\/(\d+)\]/g)];
	const last = matches.at(-1);
	return last ? Number(last[3]) : undefined;
}

describe("Agent Hub live transcript refresh", () => {
	test("completed Main message refreshes the FOLLOW preview with no children", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "main-follow-live.jsonl");
		const { records, lastId } = numberedMessages("MAIN", 40);
		await Bun.write(file, transcript(records));
		const registry = new SessionObserverRegistry();
		registry.setMainSession(file);
		const harness = makeControllerHarness(() => []);
		harness.setLeafId(lastId);
		const listAll = spyOn(SessionManager, "listAll").mockResolvedValue([]);
		try {
			const controller = new SelectorController(harness.ctx);
			await controller.showSessionObserver(registry);
			const sessions = harness.handles[0]!.component.sessions;
			const preview = () => Bun.stripANSI(sessions.renderHubDetail(120, 30, { previewKey: "main" }).join("\n"));
			try {
				await waitFor(() => preview().includes("MAIN-039"), 1000);
				expect(sessions.followingTail).toBe(true);
				await Bun.write(file, transcript([...records, messageLine("main-040", "MAIN-040", lastId)]));
				harness.setLeafId("main-040");
				harness.emitSessionEvent(completedMessageEnd("assistant"));
				await waitFor(() => preview().includes("MAIN-040"), 1000);
				expect(sessions.followingTail).toBe(true);
				expect(markerLines(preview()).at(-1)).toContain("MAIN-040");
				harness.handles[0]!.component.handleInput("\x13");
				expect(harness.sessionListenerCount()).toBe(0);
			} finally {
				sessions.dispose();
			}
		} finally {
			listAll.mockRestore();
		}
	});

	test("completed Main tool result refreshes the open preview", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "main-tool-result.jsonl");
		const { records, lastId } = numberedMessages("MAIN", 30);
		const callEntry = assistantToolCallLine("call-entry", "call-1", lastId);
		await Bun.write(file, transcript([...records, callEntry]));
		const registry = new SessionObserverRegistry();
		registry.setMainSession(file);
		const harness = makeControllerHarness(() => []);
		harness.setLeafId("call-entry");
		const listAll = spyOn(SessionManager, "listAll").mockResolvedValue([]);
		try {
			const controller = new SelectorController(harness.ctx);
			await controller.showSessionObserver(registry);
			const sessions = harness.handles[0]!.component.sessions;
			const preview = () => Bun.stripANSI(sessions.renderHubDetail(120, 30, { previewKey: "main" }).join("\n"));
			try {
				await waitFor(() => preview().includes("echo ok"), 1000);
				expect(sessions.followingTail).toBe(true);
				await Bun.write(
					file,
					transcript([
						...records,
						callEntry,
						toolResultLine("result-entry", "call-1", "MAIN-TOOL-RESULT", "call-entry"),
					]),
				);
				harness.setLeafId("result-entry");
				harness.emitSessionEvent(completedMessageEnd("toolResult"));
				await waitFor(() => preview().includes("MAIN-TOOL-RESULT"), 1000);
				expect(sessions.followingTail).toBe(true);
			} finally {
				sessions.dispose();
			}
		} finally {
			listAll.mockRestore();
		}
	});

	test("Main update after paging up keeps visible rows, grows total, and G reaches newest", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "main-paged-live.jsonl");
		const { records, lastId } = numberedMessages("MAIN", 60);
		await Bun.write(file, transcript(records));
		const registry = new SessionObserverRegistry();
		registry.setMainSession(file);
		const harness = makeControllerHarness(() => []);
		harness.setLeafId(lastId);
		const listAll = spyOn(SessionManager, "listAll").mockResolvedValue([]);
		try {
			const controller = new SelectorController(harness.ctx);
			await controller.showSessionObserver(registry);
			const sessions = harness.handles[0]!.component.sessions;
			const preview = () => Bun.stripANSI(sessions.renderHubDetail(120, 24, { previewKey: "main" }).join("\n"));
			try {
				await waitFor(() => preview().includes("MAIN-059"), 1000);
				sessions.scrollByLines(-8);
				const before = preview();
				const totalBefore = previewTotal(before);
				const rowsBefore = markerLines(before);
				const viewBefore = sessions.captureView();
				expect(totalBefore).toBeDefined();
				expect(viewBefore.scrollOffset).toBeGreaterThan(0);
				expect(rowsBefore.length).toBeGreaterThan(0);
				expect(sessions.followingTail).toBe(false);

				await Bun.write(file, transcript([...records, messageLine("main-060", "MAIN-060", lastId)]));
				harness.setLeafId("main-060");
				harness.emitSessionEvent(completedMessageEnd("assistant"));
				await waitFor(() => (previewTotal(preview()) ?? 0) > totalBefore!, 1000);
				const after = preview();
				expect(sessions.followingTail).toBe(false);
				expect(markerLines(after)).toEqual(rowsBefore);
				expect(sessions.captureView().scrollAnchorId).toBe(viewBefore.scrollAnchorId);

				sessions.handleInput("G");
				expect(sessions.followingTail).toBe(true);
				const reached = preview();
				expect(reached).toContain("MAIN-060");
				expect(markerLines(reached).at(-1)).toContain("MAIN-060");
			} finally {
				sessions.dispose();
			}
		} finally {
			listAll.mockRestore();
		}
	});

	test("completed Main message refreshes the preview with many children", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "main-many-children.jsonl");
		const { records, lastId } = numberedMessages("MAIN", 20);
		await Bun.write(file, transcript(records));
		const childIds = Array.from({ length: 500 }, (_, index) => `child-${index}`);
		const { registry } = taskRegistry(childIds);
		registry.setMainSession(file);
		const harness = makeControllerHarness(() => []);
		harness.setLeafId(lastId);
		const listAll = spyOn(SessionManager, "listAll").mockResolvedValue([]);
		try {
			const controller = new SelectorController(harness.ctx);
			await controller.showSessionObserver(registry);
			const sessions = harness.handles[0]!.component.sessions;
			const preview = () => Bun.stripANSI(sessions.renderHubDetail(120, 30, { previewKey: "main" }).join("\n"));
			try {
				await waitFor(() => preview().includes("MAIN-019"), 1000);
				expect(sessions.followingTail).toBe(true);
				await Bun.write(file, transcript([...records, messageLine("main-020", "MAIN-020", lastId)]));
				harness.setLeafId("main-020");
				harness.emitSessionEvent(completedMessageEnd("assistant"));
				await waitFor(() => preview().includes("MAIN-020"), 1000);
				expect(sessions.followingTail).toBe(true);
				expect(markerLines(preview()).at(-1)).toContain("MAIN-020");
			} finally {
				sessions.dispose();
			}
		} finally {
			listAll.mockRestore();
		}
	});

	test("selected child tool result refreshes the FOLLOW preview", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "child-tool-result.jsonl");
		const { records, lastId } = numberedMessages("CHILD", 30);
		const callEntry = assistantToolCallLine("call-entry", "call-1", lastId);
		await Bun.write(file, transcript([...records, callEntry]));
		const bus = new EventBus();
		const registry = new SessionObserverRegistry();
		registry.setMainSession();
		registry.subscribeToEventBus(bus);
		bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id: "child",
			agent: "executor",
			status: "started",
			sessionFile: file,
			index: 0,
		});
		const harness = makeControllerHarness(() => []);
		const listAll = spyOn(SessionManager, "listAll").mockResolvedValue([]);
		try {
			const controller = new SelectorController(harness.ctx);
			await controller.showSessionObserver(registry);
			const sessions = harness.handles[0]!.component.sessions;
			const preview = () =>
				Bun.stripANSI(sessions.renderHubDetail(120, 30, { previewKey: "Task:child" }).join("\n"));
			try {
				await waitFor(() => preview().includes("echo ok"), 1000);
				expect(sessions.followingTail).toBe(true);
				await Bun.write(
					file,
					transcript([
						...records,
						callEntry,
						toolResultLine("result-entry", "call-1", "CHILD-TOOL-RESULT", "call-entry"),
					]),
				);
				bus.emit(TASK_SUBAGENT_EVENT_CHANNEL, {
					id: "child",
					event: completedMessageEnd("toolResult"),
				});
				await waitFor(() => preview().includes("CHILD-TOOL-RESULT"), 1000);
				expect(sessions.followingTail).toBe(true);
			} finally {
				sessions.dispose();
			}
		} finally {
			listAll.mockRestore();
		}
	});

	test("selected child update after paging keeps rows, grows total, and G reaches newest", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "child-paged-live.jsonl");
		const { records, lastId } = numberedMessages("CHILD", 60);
		await Bun.write(file, transcript(records));
		const bus = new EventBus();
		const registry = new SessionObserverRegistry();
		registry.setMainSession();
		registry.subscribeToEventBus(bus);
		bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id: "child",
			agent: "executor",
			status: "started",
			sessionFile: file,
			index: 0,
		});
		const harness = makeControllerHarness(() => []);
		const listAll = spyOn(SessionManager, "listAll").mockResolvedValue([]);
		try {
			const controller = new SelectorController(harness.ctx);
			await controller.showSessionObserver(registry);
			const sessions = harness.handles[0]!.component.sessions;
			const preview = () =>
				Bun.stripANSI(sessions.renderHubDetail(120, 24, { previewKey: "Task:child" }).join("\n"));
			try {
				await waitFor(() => preview().includes("CHILD-059"), 1000);
				sessions.scrollByLines(-8);
				const before = preview();
				const totalBefore = previewTotal(before);
				const rowsBefore = markerLines(before);
				const viewBefore = sessions.captureView();
				expect(totalBefore).toBeDefined();
				expect(viewBefore.scrollOffset).toBeGreaterThan(0);
				expect(rowsBefore.length).toBeGreaterThan(0);

				await Bun.write(file, transcript([...records, messageLine("child-60", "CHILD-060", lastId)]));
				bus.emit(TASK_SUBAGENT_EVENT_CHANNEL, {
					id: "child",
					event: completedMessageEnd("assistant"),
				});
				await waitFor(() => (previewTotal(preview()) ?? 0) > totalBefore!, 1000);
				const after = preview();
				expect(sessions.followingTail).toBe(false);
				expect(markerLines(after)).toEqual(rowsBefore);
				expect(sessions.captureView().scrollAnchorId).toBe(viewBefore.scrollAnchorId);

				sessions.handleInput("G");
				expect(sessions.followingTail).toBe(true);
				const reached = preview();
				expect(reached).toContain("CHILD-060");
				expect(markerLines(reached).at(-1)).toContain("CHILD-060");
			} finally {
				sessions.dispose();
			}
		} finally {
			listAll.mockRestore();
		}
	});

	test("irc tool plus irc message in the prefix builds once and renders", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "main-irc-prefix.jsonl");
		const { records, lastId } = numberedMessages("MAIN", 4);
		records.push(
			ircToolCallLine("irc-call", "irc-1", lastId),
			ircToolResultLine("irc-result", "irc-1", "irc-call"),
			ircIncomingLine("irc-msg", "irc-result", "irc-1"),
			messageLine("end", "MAIN-END", "irc-msg"),
		);
		await Bun.write(file, transcript(records));
		const registry = new SessionObserverRegistry();
		registry.setMainSession(file);
		const harness = makeControllerHarness(() => []);
		harness.setLeafId("end");
		const listAll = spyOn(SessionManager, "listAll").mockResolvedValue([]);
		const refresh = trackOverlayRefresh();
		try {
			const controller = new SelectorController(harness.ctx);
			await controller.showSessionObserver(registry);
			const sessions = harness.handles[0]!.component.sessions;
			const preview = () => Bun.stripANSI(sessions.renderHubDetail(120, 30, { previewKey: "main" }).join("\n"));
			try {
				await waitFor(() => preview().includes("MAIN-END"));
				expect(preview()).toContain("hello");
				expect(refresh.maxDepth()).toBe(1);
				const settled = refresh.callCount();
				await Bun.sleep(25);
				expect(refresh.callCount()).toBe(settled);
			} finally {
				sessions.dispose();
			}
		} finally {
			refresh.restore();
			listAll.mockRestore();
		}
	});

	test("irc tool plus irc message in the live suffix builds once and renders", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "main-irc-suffix.jsonl");
		const { records, lastId } = numberedMessages("MAIN", 4);
		records.push(
			ircToolCallLine("irc-call", "irc-1", lastId),
			ircIncomingLine("irc-msg", "irc-call", "irc-1"),
			messageLine("end", "MAIN-END", "irc-msg"),
		);
		await Bun.write(file, transcript(records));
		const registry = new SessionObserverRegistry();
		registry.setMainSession(file);
		const harness = makeControllerHarness(() => []);
		harness.setLeafId("end");
		const listAll = spyOn(SessionManager, "listAll").mockResolvedValue([]);
		const refresh = trackOverlayRefresh();
		try {
			const controller = new SelectorController(harness.ctx);
			await controller.showSessionObserver(registry);
			const sessions = harness.handles[0]!.component.sessions;
			const preview = () => Bun.stripANSI(sessions.renderHubDetail(120, 30, { previewKey: "main" }).join("\n"));
			try {
				await waitFor(() => preview().includes("MAIN-END"));
				expect(preview()).toContain("hello");
				expect(refresh.maxDepth()).toBe(1);
				const settled = refresh.callCount();
				await Bun.sleep(25);
				expect(refresh.callCount()).toBe(settled);
			} finally {
				sessions.dispose();
			}
		} finally {
			refresh.restore();
			listAll.mockRestore();
		}
	});

	test("a render request raised after the entry build still repaints", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "main-repaint.jsonl");
		const { records, lastId } = numberedMessages("MAIN", 4);
		const callEntry = assistantToolCallLine("call", "call-1", lastId);
		const resultEntry = toolResultLine("result", "call-1", "echo ok", "call");
		const end = messageLine("end", "MAIN-END", "result");
		await Bun.write(file, transcript([...records, callEntry, resultEntry, end]));
		const registry = new SessionObserverRegistry();
		registry.setMainSession(file);
		const originalOnChanged = settings.onChanged.bind(settings);
		const listeners: Array<Parameters<typeof originalOnChanged>[0]> = [];
		const onChangedSpy = spyOn(Settings.prototype, "onChanged").mockImplementation(function (
			this: Settings,
			listener,
			phase,
		) {
			listeners.push(listener);
			return originalOnChanged(listener, phase);
		});
		let renderRequests = 0;
		const overlay = new SessionObserverOverlayComponent(registry, () => {}, ["ctrl+s"], {
			startOnRoster: true,
			deferTranscriptLoad: true,
			requestRender: () => {
				renderRequests++;
			},
		});
		const refresh = trackOverlayRefresh();
		try {
			const preview = () => Bun.stripANSI(overlay.renderHubDetail(120, 30, { previewKey: "main" }).join("\n"));
			await waitFor(() => preview().includes("MAIN-END"));
			const beforeRender = renderRequests;
			const beforeRefresh = refresh.callCount();
			for (const listener of listeners) listener("terminal.showImages");
			await waitFor(() => renderRequests > beforeRender);
			expect(refresh.callCount()).toBeGreaterThan(beforeRefresh);
			expect(refresh.maxDepth()).toBe(1);
			const settled = refresh.callCount();
			await Bun.sleep(25);
			expect(refresh.callCount()).toBe(settled);
		} finally {
			refresh.restore();
			onChangedSpy.mockRestore();
			overlay.dispose();
		}
	});

	test("returning to Main with irc tool and message builds once", async () => {
		const directory = await tempDir();
		const mainFile = path.join(directory, "main-return.jsonl");
		const childFile = path.join(directory, "child-return.jsonl");
		const { records, lastId } = numberedMessages("MAIN", 4);
		records.push(
			ircToolCallLine("irc-call", "irc-1", lastId),
			ircToolResultLine("irc-result", "irc-1", "irc-call"),
			ircIncomingLine("irc-msg", "irc-result", "irc-1"),
			messageLine("end", "MAIN-END", "irc-msg"),
		);
		await Bun.write(mainFile, transcript(records));
		await Bun.write(childFile, transcript([messageLine("child-1", "CHILD-MARKER")]));
		const registry = new SessionObserverRegistry();
		registry.setMainSession(mainFile);
		const rows = [retainedRow("child", { sessionFile: childFile })];
		const overlay = hostedOverlay(registry, () => rows);
		const refresh = trackOverlayRefresh();
		try {
			const preview = (key: string) =>
				Bun.stripANSI(overlay.renderHubDetail(120, 30, { previewKey: key }).join("\n"));
			await waitFor(() => preview("main").includes("MAIN-END"));
			await waitFor(() => preview("GJC:child").includes("CHILD-MARKER"));
			await waitFor(() => preview("main").includes("MAIN-END"));
			expect(preview("main")).toContain("hello");
			expect(refresh.maxDepth()).toBe(1);
			const settled = refresh.callCount();
			await Bun.sleep(25);
			expect(refresh.callCount()).toBe(settled);
		} finally {
			overlay.dispose();
			refresh.restore();
		}
	});

	test("repeated Main updates read only appended bytes", async () => {
		const directory = await tempDir();
		const file = path.join(directory, "main-repeated.jsonl");
		const { records, lastId } = longPreviewRecords(30);
		await Bun.write(file, transcript(records));
		const registry = new SessionObserverRegistry();
		registry.setMainSession(file);
		const harness = makeControllerHarness(() => []);
		harness.setLeafId(lastId);
		const listAll = spyOn(SessionManager, "listAll").mockResolvedValue([]);
		const realOpen = fs.promises.open.bind(fs.promises);
		let bytesRead = 0;
		const openSpy = spyOn(fs.promises, "open").mockImplementation(async (...args) => {
			const handle = await realOpen(...args);
			const originalRead = handle.read.bind(handle);
			Object.defineProperty(handle, "read", {
				configurable: true,
				value: async (...readArgs: Parameters<typeof handle.read>) => {
					const result = await originalRead(...readArgs);
					bytesRead += result.bytesRead;
					return result;
				},
			});
			return handle;
		});
		try {
			const controller = new SelectorController(harness.ctx);
			await controller.showSessionObserver(registry);
			const sessions = harness.handles[0]!.component.sessions;
			const preview = () => Bun.stripANSI(sessions.renderHubDetail(120, 20, { previewKey: "main" }).join("\n"));
			try {
				await waitFor(() => preview().includes("TAIL-ROW-029"), 1000);
				const currentRecords = [...records];
				let parentId = lastId;
				let cumulativeBefore = bytesRead;
				for (let index = 0; index < 3; index++) {
					const id = `repeat-${index}`;
					const marker = `REPEAT-${index}`;
					await Bun.write(file, transcript([...currentRecords, messageLine(id, marker, parentId)]));
					currentRecords.push(messageLine(id, marker, parentId));
					parentId = id;
					harness.setLeafId(id);
					harness.emitSessionEvent(completedMessageEnd("assistant"));
					await waitFor(() => preview().includes(marker), 1000);
					const cumulativeAfter = bytesRead;
					expect(cumulativeAfter - cumulativeBefore).toBeGreaterThan(0);
					expect(cumulativeAfter - cumulativeBefore).toBeLessThan(64 * 1024);
					cumulativeBefore = cumulativeAfter;
				}
			} finally {
				sessions.dispose();
			}
		} finally {
			openSpy.mockRestore();
			listAll.mockRestore();
		}
	});
});
