import { beforeAll, describe, expect, test } from "bun:test";
import { Agent } from "@gajae-code/agent-core";
import type { AssistantMessage } from "@gajae-code/ai";
import type { Component } from "@gajae-code/tui";
import { TempDir } from "@gajae-code/utils";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { ModelRegistry } from "../src/config/model-registry";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { initTheme } from "../src/modes/theme/theme";
import { addChatChild } from "../src/modes/utils/ui-helpers";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { TASK_SUBAGENT_EVENT_CHANNEL, TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "../src/task";
import { EventBus } from "../src/utils/event-bus";

const plain = (lines: string[]): string[] => lines.map(line => Bun.stripANSI(line).trimEnd());

class Mut implements Component {
	lines: string[];
	settled = true;
	moves = false;
	moved = false;
	constructor(lines: string[]) {
		this.lines = lines;
	}
	isTranscriptSettled() {
		return this.settled;
	}
	moveToTranscriptTail() {
		if (this.moves) this.moved = true;
	}
	render(width: number) {
		return this.lines.map(line => line.slice(0, Math.max(0, width)));
	}
	invalidate() {}
}

function assistantMsg(text: string, stopReason: "stop" | "toolUse" = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason,
		timestamp: Date.now(),
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

async function waitFor(condition: () => boolean, description: string, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
		await Bun.sleep(1);
	}
}

describe("Agent Hub shell scrollback regression", () => {
	beforeAll(() => resetSettingsForTest());

	test("repeated open/close with real streaming events keeps Main markers once and in order", async () => {
		const dir = TempDir.createSync("@agent-hub-repro-");
		const auth = await AuthStorage.create(":memory:");
		const settings = Settings.isolated();
		const overrides = {
			"startup.quiet": true,
			"mouse.enabled": false,
			"statusLine.preset": "custom",
			"statusLine.leftSegments": ["model"],
			"statusLine.rightSegments": [],
		} as const;
		await initTheme(false, "unicode", false, "red-claw", "red-claw");
		await Settings.init({ inMemory: true, cwd: dir.path(), overrides });
		for (const [key, value] of Object.entries(overrides)) settings.set(key as never, value as never);
		const registry = new ModelRegistry(auth);
		const model = registry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 in bundled models");
		const session = new AgentSession({
			agent: new Agent({
				initialState: { model, systemPrompt: ["Agent Hub shell repro"], tools: [], messages: [] },
			}),
			sessionManager: SessionManager.create(dir.path(), dir.path()),
			settings,
			modelRegistry: registry,
		});
		const terminal = new VirtualTerminal(117, 41, { isProcessTerminal: true });
		terminal.write("shell-history-0\r\nshell-history-1\r\n");
		await terminal.flush();
		const bus = new EventBus();
		const mode = new InteractiveMode(session, "hub-repro-test", undefined, undefined, undefined, undefined, bus, {
			platform: "linux",
		});
		(mode.ui as unknown as { terminal: VirtualTerminal }).terminal = terminal;
		const combined = (): string[] => {
			const all = plain(terminal.getScrollBuffer());
			return [...all.slice(0, -terminal.rows), ...plain(terminal.getViewport())];
		};
		const waitForShell = (active: boolean) =>
			waitFor(() => mode.ui.shellActive === active && terminal.alternateScreenActive === active, `shell ${active}`);
		const expectedTicks: string[] = [];
		const validate = (label: string) => {
			const rows = combined();
			const joined = rows.join("\n");
			const problems: string[] = [];
			let last = -1;
			for (const marker of expectedTicks) {
				const first = joined.indexOf(marker);
				const second = first < 0 ? -1 : joined.indexOf(marker, first + 1);
				if (first < 0) problems.push(`missing-${marker}`);
				else if (second >= 0) problems.push(`duplicate-${marker}`);
				else if (first < last) problems.push(`order-${marker}`);
				last = first;
			}
			for (const marker of ["TASK-header", "prompt-1", "prompt-2"]) {
				const count = rows.filter(row => row.includes(marker)).length;
				if (count !== 1) problems.push(`${marker}x${count}`);
			}
			if (joined.includes("CHILD-STREAM-")) problems.push("child-frame-in-native-scrollback");
			expect(problems, label).toEqual([]);
		};
		try {
			await mode.init();
			const prompt = new Mut(["prompt-1", "prompt-2"]);
			addChatChild(mode, prompt);
			const card = new Mut(["TASK-header", "card-detail-init"]);
			card.settled = true;
			card.moves = true;
			addChatChild(mode, card);
			mode.ui.requestRender();
			await terminal.waitForRender();

			const lines: string[] = [];
			let tick = 0;
			const pushTick = (target: string, rows = lines) => {
				tick++;
				const marker = `${target}-tick-${String(tick).padStart(3, "0")}`;
				expectedTicks.push(marker);
				rows.push(`${marker} 한글 wrap ${"a".repeat(60)}`);
			};
			await mode.eventController.handleEvent({
				type: "message_start",
				message: assistantMsg(""),
			} as never);
			for (let k = 0; k < 38; k++) {
				pushTick("RIVER");
				await mode.eventController.handleEvent({
					type: "message_update",
					message: assistantMsg(lines.join("\n")),
					assistantMessageEvent: { type: "text_delta", contentIndex: 0 },
				} as never);
				await terminal.waitForRender();
			}
			bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				id: "child-1",
				agent: "executor",
				agentSource: "bundled",
				description: "Child task",
				status: "started",
				index: 0,
			});
			await Bun.sleep(1);
			validate("before shell");

			let childTick = 0;
			const pushChild = async () => {
				childTick++;
				bus.emit(TASK_SUBAGENT_EVENT_CHANNEL, {
					id: "child-1",
					event: {
						type: "message_update",
						message: assistantMsg(
							`CHILD-STREAM-${String(childTick).padStart(3, "0")} child output ${"한".repeat(20)}`,
						),
					},
				});
				await Bun.sleep(0);
			};

			// Cycle 1: real key navigation to child then main, draft, streaming while open, close
			terminal.sendInput("\u0013");
			await waitForShell(true);
			await terminal.waitForRender();
			terminal.sendInput("\u001b[B");
			await terminal.waitForRender();
			terminal.sendInput("\r");
			await terminal.waitForRender();
			await pushChild();
			terminal.sendInput("\u001b");
			await terminal.waitForRender();
			terminal.sendInput("\u001b");
			await terminal.waitForRender();
			terminal.sendInput("draft-1");
			await terminal.waitForRender();
			expect(mode.editor.getText()).toBe("draft-1");
			for (let k = 0; k < 12; k++) {
				pushTick("RIVER");
				await mode.eventController.handleEvent({
					type: "message_update",
					message: assistantMsg(lines.join("\n")),
					assistantMessageEvent: { type: "text_delta", contentIndex: 0 },
				} as never);
				await pushChild();
				const detailCount = k % 4;
				card.lines = ["TASK-header", ...Array.from({ length: detailCount }, (_, i) => `card-detail-${k}-${i}`)];
				await terminal.waitForRender();
			}
			// Reporter resize sequence while Main outputs and child frames continue streaming.
			for (const [cols, rows] of [
				[52, 20],
				[47, 13],
				[119, 42],
				[50, 19],
				[117, 41],
				[50, 19],
				[117, 41],
				[50, 19],
				[117, 41],
			] as const) {
				terminal.resize(cols, rows);
				mode.ui.requestResizeRender();
				await terminal.waitForRender();
				pushTick("RIVER");
				await mode.eventController.handleEvent({
					type: "message_update",
					message: assistantMsg(lines.join("\n")),
					assistantMessageEvent: { type: "text_delta", contentIndex: 0 },
				} as never);
				await pushChild();
				await terminal.waitForRender();
			}
			card.lines = ["TASK-header"];
			terminal.sendInput("\u0013");
			await terminal.waitForRender();
			terminal.sendInput("\u0013");
			await waitForShell(false);
			await terminal.waitForRender();
			validate("after cycle 1");

			// Finish streams after close
			for (let k = 0; k < 20; k++) {
				pushTick("RIVER");
				await mode.eventController.handleEvent({
					type: "message_update",
					message: assistantMsg(lines.join("\n")),
					assistantMessageEvent: { type: "text_delta", contentIndex: 0 },
				} as never);
				await pushChild();
				await terminal.waitForRender();
			}
			await mode.eventController.handleEvent({
				type: "message_end",
				message: assistantMsg(lines.join("\n"), "stop"),
			} as never);
			await terminal.waitForRender();
			validate("after stream end");

			// scroll up then return to bottom
			mode.ui.scrollViewportPages(-1);
			await terminal.waitForRender();
			mode.ui.followLiveViewport();
			await terminal.waitForRender();
			validate("after follow");

			// Cycle 2: reopen and close with no streaming, then resize exit cycle.
			terminal.sendInput("\u0013");
			await waitForShell(true);
			await terminal.waitForRender();
			terminal.sendInput("\u0013");
			await waitForShell(false);
			await terminal.waitForRender();
			validate("after cycle 2");

			// Follow-up stream (separate message content)
			const followLines: string[] = [];
			await mode.eventController.handleEvent({
				type: "message_start",
				message: assistantMsg(""),
			} as never);
			for (let k = 0; k < 10; k++) {
				pushTick("RIVER", followLines);
				await mode.eventController.handleEvent({
					type: "message_update",
					message: assistantMsg(followLines.join("\n")),
					assistantMessageEvent: { type: "text_delta", contentIndex: 0 },
				} as never);
				await terminal.waitForRender();
			}
			await mode.eventController.handleEvent({
				type: "message_end",
				message: assistantMsg(followLines.join("\n"), "stop"),
			} as never);
			await terminal.waitForRender();
			validate("after follow-up");
		} finally {
			mode.stop();
			await session.dispose();
			auth.close();
			registry.dispose();
			await dir.remove();
			resetSettingsForTest();
		}
	}, 60_000);
});
