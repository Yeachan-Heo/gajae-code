import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type Component, Container, TUI } from "@gajae-code/tui";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal";
import { resetSettingsForTest, Settings } from "../../../src/config/settings";
import { ToolExecutionComponent } from "../../../src/modes/components/tool-execution";
import { initTheme, theme } from "../../../src/modes/theme/theme";
import type { AgentProgress } from "../../../src/task/types";

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd: process.cwd() });
	await initTheme(false, undefined, undefined, "red-claw", "blue-crab");
});

afterEach(() => resetSettingsForTest());

const plain = (lines: string[]): string[] => lines.map(line => Bun.stripANSI(line).trimEnd());

function fixed(lines: string[]): Component {
	return { render: () => lines, invalidate() {} };
}

const tools = [
	{ name: "bash", args: { command: "printf bash-pending" }, pendingToken: "printf bash-pending" },
	{ name: "read", args: { path: "notes/plan.ts" }, pendingToken: "notes/plan.ts" },
];

describe("pending tool cards interleaved with later transcript content", () => {
	it("isolates a failing move hook without losing another pending result or duplicating its siblings", () => {
		const chat = new Container();
		let settled = false;
		const first = {
			render: () => [settled ? "result-a" : "pending-a"],
			invalidate() {},
			isTranscriptSettled: () => settled,
			moveToTranscriptTail() {},
		};
		chat.addChild(first);
		chat.addChild(fixed(["message-x"]));
		chat.addChild({
			...fixed(["pending-b"]),
			isTranscriptSettled: () => false,
			moveToTranscriptTail() {
				throw new Error("broken card move");
			},
		});
		chat.addChild(fixed(["message-y"]));
		expect(chat.render(80)).toEqual(["message-x", "message-y", "pending-a", "[render error: Object]"]);
		settled = true;
		expect(chat.render(80)).toEqual(["message-x", "message-y", "result-a", "pending-b"]);
	});

	it("keeps a failed move out of history when a later preview fills the viewport", async () => {
		const terminal = new VirtualTerminal(40, 12, { isProcessTerminal: true });
		const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
		const chat = new Container();
		const footer = fixed(["editor", "footer"]);
		let settled = false;
		let moves = 0;
		chat.addChild({
			render: () => [settled ? "result-a" : "pending-a"],
			invalidate() {},
			isTranscriptSettled: () => settled,
			moveToTranscriptTail() {
				moves++;
				throw new Error("broken card move");
			},
		});
		tui.addChild(chat);
		tui.addChild(footer);
		tui.setBottomPinnedComponent(footer);
		const history = () => plain(terminal.getScrollBuffer()).slice(0, -terminal.rows);
		const preview = Array.from({ length: 20 }, (_, index) => `preview-b-${index}`);
		try {
			tui.start();
			await terminal.waitForRender();
			expect(plain(terminal.getViewport())).toContain("pending-a");
			chat.addChild(fixed(["message-x"]));
			chat.addChild({
				render: () => (settled ? ["result-b"] : preview),
				invalidate() {},
				isTranscriptSettled: () => settled,
				renderTranscriptStatus: () => preview,
			});
			tui.requestRender();
			await terminal.waitForRender();
			expect(moves).toBe(1);
			expect(plain(terminal.getViewport())).toEqual([...preview.slice(-10), "editor", "footer"]);
			expect(history().join("\n")).not.toMatch(/render error|pending-a|preview-b/);

			settled = true;
			tui.requestRender();
			await terminal.waitForRender();
			const lines = [...history(), ...plain(terminal.getViewport())];
			expect(lines.filter(Boolean)).toEqual(["message-x", "result-a", "result-b", "editor", "footer"]);
		} finally {
			tui.stop();
		}
	});

	for (const tool of tools) {
		for (const intermediate of ["message", "tool"] as const) {
			for (const isError of [false, true]) {
				it(`${tool.name} pending card stays live behind a later ${intermediate} and settles once (${isError ? "error" : "success"})`, async () => {
					const terminal = new VirtualTerminal(80, 24, { isProcessTerminal: true });
					const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
					const container = new Container();
					const footer = fixed(["editor", "footer"]);
					const shellRows = Array.from({ length: 6 }, (_, index) => `shell-history-${index}`);
					terminal.write(`${shellRows.join("\r\n")}\r\n`);
					await terminal.flush();

					const resultToken = `${tool.name}-finished-${isError ? "error" : "ok"}`;
					const components: ToolExecutionComponent[] = [];
					const pendingTool = new ToolExecutionComponent(tool.name, tool.args, {}, undefined, tui);
					components.push(pendingTool);
					container.addChild(pendingTool);
					tui.addChild(container);
					tui.addChild(footer);
					tui.setBottomPinnedComponent(footer);

					const combined = (): string[] => [
						...plain(terminal.getScrollBuffer()).slice(0, -terminal.rows),
						...plain(terminal.getViewport()),
					];
					const paint = async () => {
						tui.requestRender();
						await terminal.waitForRender();
						await terminal.waitForRender();
					};
					const frame = (label: string): string[] => {
						const lines = combined();
						expect(lines.join("\n"), label).not.toMatch(/\b(?:started|running)\b/i);
						expect(
							lines.filter(line => line.startsWith("shell-history-")),
							label,
						).toEqual(shellRows);
						expect(plain(terminal.getViewport()).slice(-2), label).toEqual(["editor", "footer"]);
						return lines;
					};
					const ordered = (lines: string[], tokens: string[], label: string) => {
						const positions = tokens.map(token => {
							const matches = lines.filter(line => line.includes(token));
							expect(matches, `${label}: ${token}`).toHaveLength(1);
							return lines.findIndex(line => line.includes(token));
						});
						expect(positions, label).toEqual([...positions].sort((left, right) => left - right));
						expect(new Set(positions).size, label).toBe(positions.length);
					};

					try {
						tui.start();
						await terminal.waitForRender();
						await terminal.waitForRender();
						ordered(frame("initial"), [tool.pendingToken], "initial");

						const intermediateTokens: string[] = [];
						if (intermediate === "message") {
							const replies = ["reply-between-1", "reply-between-2"];
							intermediateTokens.push(...replies);
							container.addChild(fixed(replies));
						} else {
							const finishedToken = "fast-finished";
							intermediateTokens.push(finishedToken);
							const fastTool = new ToolExecutionComponent(
								"bash",
								{ command: "printf fast-pending" },
								{},
								undefined,
								tui,
							);
							components.push(fastTool);
							container.addChild(fastTool);
							fastTool.updateResult({ content: [{ type: "text", text: finishedToken }] }, false);
						}
						await paint();
						ordered(frame("interleaved"), [...intermediateTokens, tool.pendingToken], "interleaved");

						pendingTool.updateResult({ content: [{ type: "text", text: resultToken }], isError }, false);
						await paint();
						ordered(
							frame("settled"),
							[...shellRows, ...intermediateTokens, tool.pendingToken, resultToken],
							"settled",
						);
					} finally {
						for (const component of components) component.dispose();
						tui.stop();
					}
				});
			}
		}
	}
});

describe("detached background task cards and live-tail admission", () => {
	const taskProgress = (id: string, status: "pending" | "running" | "completed" | "failed"): AgentProgress => ({
		index: 0,
		id,
		agent: "executor",
		agentSource: "bundled" as const,
		status,
		task: id,
		description: id,
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		tokens: 0,
		cost: 0,
		durationMs: 0,
	});
	const taskResult = (progress: AgentProgress[], state: "running" | "completed" | "failed") => ({
		content: [{ type: "text" as const, text: "Started 1 background task job using executor." }],
		details: {
			projectAgentsDir: null,
			results: [],
			totalDurationMs: 0,
			progress,
			async: { state, jobId: `job-${progress[0]?.id ?? "task"}`, type: "task" as const },
		},
	});

	it("does not infer completion or ongoing work from a replayed launch receipt", () => {
		const tui = new TUI(new VirtualTerminal(80, 24));
		const card = new ToolExecutionComponent("task", { agent: "executor" }, {}, undefined, tui);
		try {
			card.updateResult(taskResult([taskProgress("Receipt", "pending")], "running"), false);
			const rendered = card.render(80);
			expect(rendered.join("\n")).not.toContain(theme.getBgAnsi("toolSuccessBg"));
			const text = plain(rendered).join("\n");
			expect(text).toContain("Task: executor");
			expect(text).toContain("Receipt");
			expect(text).not.toContain("✔");
			expect(text).not.toContain("⏳");
		} finally {
			card.dispose();
		}
	});

	it("keeps a detached background task card in place before later settled output", async () => {
		const terminal = new VirtualTerminal(80, 24, { isProcessTerminal: true });
		const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
		const chat = new Container();
		const footer = fixed(["editor", "footer"]);
		const card = new ToolExecutionComponent(
			"task",
			{ agent: "executor", tasks: [{ id: "Receipt", description: "Receipt", assignment: "Do work." }] },
			{},
			undefined,
			tui,
		);
		card.updateResult(taskResult([taskProgress("Receipt", "running")], "running"), true);
		chat.addChild(card);
		tui.addChild(chat);
		tui.addChild(footer);
		tui.setBottomPinnedComponent(footer);
		try {
			tui.start();
			await terminal.waitForRender();
			chat.addChild(fixed(["USER-AFTER-CARD"]));
			chat.addChild(fixed(["ASSISTANT-AFTER-CARD"]));
			tui.requestRender();
			await terminal.waitForRender();
			expect(chat.children[0]).toBe(card);
			const logical = plain(chat.render(80)).join("\n");
			expect(logical.indexOf("Task: executor")).toBeGreaterThanOrEqual(0);
			expect(logical.indexOf("USER-AFTER-CARD")).toBeGreaterThan(logical.indexOf("Task: executor"));
			expect(logical.indexOf("ASSISTANT-AFTER-CARD")).toBeGreaterThan(logical.indexOf("USER-AFTER-CARD"));

			card.updateResult(taskResult([taskProgress("Receipt", "completed")], "completed"), false);
			tui.requestRender();
			await terminal.waitForRender();
			expect(chat.children[0]).toBe(card);
			const combined = [
				...plain(terminal.getScrollBuffer()).slice(0, -terminal.rows),
				...plain(terminal.getViewport()),
			].join("\n");
			expect(combined.match(/Task: executor/g)).toHaveLength(1);
			expect(combined).toContain("USER-AFTER-CARD");
			expect(combined).toContain("ASSISTANT-AFTER-CARD");
		} finally {
			card.dispose();
			tui.stop();
		}
	});

	it("commits settled rows above a live preview when a status sibling follows the transcript", async () => {
		const terminal = new VirtualTerminal(60, 12, { isProcessTerminal: true });
		const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
		const chat = new Container();
		const status = new Container();
		const footer = fixed(["status-line", "editor"]);
		status.addChild(fixed(["WORKING"]));
		tui.addChild(chat);
		tui.addChild(status);
		tui.addChild(footer);
		tui.setViewportAnchorComponent(chat);
		tui.setBottomPinnedComponent(footer);
		let liveSettled = false;
		try {
			tui.start();
			await terminal.waitForRender();
			chat.addChild(fixed(Array.from({ length: 8 }, (_, index) => `old-${index}`)));
			tui.requestRender();
			await terminal.waitForRender();

			chat.addChild(fixed(["USER-MESSAGE-REACHABLE"]));
			chat.addChild(fixed(["ASSISTANT-REPLY-REACHABLE"]));
			chat.addChild({
				render: () =>
					liveSettled ? ["live-result"] : Array.from({ length: 20 }, (_, index) => `live-preview-${index}`),
				invalidate() {},
				isTranscriptSettled: () => liveSettled,
				renderTranscriptStatus: () => ["live-compact"],
			});
			tui.requestRender();
			await terminal.waitForRender();
			await terminal.waitForRender();
			const combined = (): string[] => [
				...plain(terminal.getScrollBuffer()).slice(0, -terminal.rows),
				...plain(terminal.getViewport()),
			];
			const rows = combined();
			expect(rows.filter(line => line.includes("USER-MESSAGE-REACHABLE"))).toHaveLength(1);
			expect(rows.filter(line => line.includes("ASSISTANT-REPLY-REACHABLE"))).toHaveLength(1);
			expect(rows.filter(line => line.includes("old-"))).toHaveLength(8);

			liveSettled = true;
			tui.requestRender();
			await terminal.waitForRender();
			await terminal.waitForRender();
			const settledRows = combined();
			expect(settledRows.filter(line => line.includes("USER-MESSAGE-REACHABLE"))).toHaveLength(1);
			expect(settledRows.filter(line => line.includes("ASSISTANT-REPLY-REACHABLE"))).toHaveLength(1);
			expect(settledRows.filter(line => line.includes("old-"))).toHaveLength(8);
			expect(settledRows.some(line => line.includes("live-result"))).toBe(true);
		} finally {
			tui.stop();
		}
	});
});
