import { afterEach, beforeEach, describe, expect, it, mock, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import type { AssistantMessage } from "@gajae-code/ai";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@gajae-code/coding-agent/config/settings";
import { CustomEditor } from "@gajae-code/coding-agent/modes/components/custom-editor";
import * as statusLineGh from "@gajae-code/coding-agent/modes/components/status-line/gh";
import { StatusLineComponent } from "@gajae-code/coding-agent/modes/components/tool-status-header";
import { EventController } from "@gajae-code/coding-agent/modes/controllers/event-controller";
import { InteractiveMode } from "@gajae-code/coding-agent/modes/interactive-mode";
import { initTheme } from "@gajae-code/coding-agent/modes/theme/theme";
import type { AgentSessionEvent } from "@gajae-code/coding-agent/session/agent-session";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import * as git from "@gajae-code/coding-agent/utils/git";
import { __editorPerfCounters, Editor } from "@gajae-code/tui";
import { getProjectDir, setProjectDir, TempDir } from "@gajae-code/utils";
import { defaultEditorTheme } from "../../tui/test/test-themes";

const originalProjectDir = getProjectDir();
const presets = ["default", "default-usage", "minimal", "compact", "full", "nerd", "ascii"] as const;

const tempDirs: TempDir[] = [];
const modes: InteractiveMode[] = [];
const sessions: AgentSession[] = [];
const authStorages: AuthStorage[] = [];

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, overrides: { "starReminder.enabled": false } });
	await initTheme(false);
	spyOn(git.status, "summary").mockResolvedValue({ staged: 0, unstaged: 0, untracked: 0 });
	spyOn(git.branch, "default").mockResolvedValue("main");
	// The `pr` segment would otherwise spawn a real `gh pr view` per lookup; it
	// outlives the test and writes gh state into the isolated HOME after cleanup.
	spyOn(statusLineGh, "lookupCurrentPrCached").mockResolvedValue(null);
});

afterEach(async () => {
	vi.restoreAllMocks();
	mock.restore();
	for (const mode of modes.splice(0)) {
		mode.stop();
	}
	for (const session of sessions.splice(0)) {
		await session.dispose();
	}
	for (const authStorage of authStorages.splice(0)) {
		authStorage.close();
	}
	for (const dir of tempDirs.splice(0)) {
		await dir.remove();
	}
	setProjectDir(originalProjectDir);
	resetSettingsForTest();
});

async function createGitRepoDir(initialBranch: string): Promise<string> {
	const dir = TempDir.createSync("@gjc-status-delta-cache-");
	tempDirs.push(dir);
	const repoPath = dir.path();
	const refPath = path.join(repoPath, ".git", "refs", "heads", initialBranch);
	await fs.mkdir(path.dirname(refPath), { recursive: true });
	await fs.writeFile(path.join(repoPath, ".git", "HEAD"), `ref: refs/heads/${initialBranch}\n`);
	await fs.writeFile(refPath, "0123456789abcdef0123456789abcdef01234567\n");
	return repoPath;
}

async function switchRepoHead(repoPath: string, nextBranch: string): Promise<void> {
	const refPath = path.join(repoPath, ".git", "refs", "heads", nextBranch);
	await fs.mkdir(path.dirname(refPath), { recursive: true });
	await fs.writeFile(refPath, "fedcba9876543210fedcba9876543210fedcba98\n");
	await fs.writeFile(path.join(repoPath, ".git", "HEAD"), `ref: refs/heads/${nextBranch}\n`);
}

async function createInteractiveHarness(cwd: string): Promise<{
	session: AgentSession;
	mode: InteractiveMode;
	controller: EventController;
}> {
	const authStorage = await AuthStorage.create(":memory:");
	authStorages.push(authStorage);
	const modelRegistry = new ModelRegistry(authStorage);
	const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected bundled claude-sonnet-4-5 model");

	const session = new AgentSession({
		agent: new Agent({
			initialState: {
				model,
				systemPrompt: ["Test system prompt"],
				tools: [],
				messages: [],
			},
		}),
		sessionManager: SessionManager.inMemory(cwd),
		settings: Settings.isolated(),
		modelRegistry,
	});
	sessions.push(session);

	const mode = new InteractiveMode(session, "1.0.0-test");
	modes.push(mode);
	mode.ui.requestRender = () => {};
	mode.ui.enqueueBeforeRender = () => () => {};
	mode.isInitialized = true;

	const controller = new EventController(mode);
	return { session, mode, controller };
}

function makeAssistantMessage(text: string, outputTokens = 10, timestamp = 1_000): AssistantMessage {
	return {
		role: "assistant",
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		timestamp,
		stopReason: "stop",
		usage: {
			input: 100,
			output: outputTokens,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 100 + outputTokens,
			cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
		},
		content: [{ type: "text", text }],
	};
}

describe("StatusLine and Editor streaming delta cache preservation", () => {
	it("preserves git branch 1s TTL cache across 200 streaming message_update deltas and updates on tool end, invalidate, and TTL expiry", async () => {
		const repoPath = await createGitRepoDir("feature/stream-start");
		setProjectDir(repoPath);

		let now = 500_000;
		spyOn(Date, "now").mockImplementation(() => now);
		const resolveSyncSpy = spyOn(git.head, "resolveSync");

		const { mode, controller } = await createInteractiveHarness(repoPath);
		mode.statusLine.updateSettings({
			preset: "custom",
			leftSegments: ["model", "git", "path"],
			rightSegments: ["token_rate", "context_pct"],
			showSkillHud: false,
			showHookStatus: false,
			sessionAccent: false,
			segmentOptions: {
				git: { showBranch: true, showStaged: false, showUnstaged: false, showUntracked: false },
			},
		});

		try {
			const initialRendered = mode.statusLine.render(120).join("\n");
			expect(initialRendered).toContain("feature/stream-start");
			expect(resolveSyncSpy).toHaveBeenCalledTimes(1);
			resolveSyncSpy.mockClear();

			await switchRepoHead(repoPath, "feature/after-stream");
			const message = makeAssistantMessage("", 20, now - 1_000);
			await controller.handleEvent({ type: "message_start", message } as AgentSessionEvent);
			// message_start is a lifecycle event (within 1s TTL, or after clearing); reset spy before delta burst.
			mode.statusLine.render(120);
			resolveSyncSpy.mockClear();

			now += 200; // Still inside 1s TTL window across all 200 streaming deltas
			const beforeDeltaStats = mode.statusLine.getCacheStatsForTest();
			for (let i = 0; i < 200; i++) {
				(message.content[0] as { type: "text"; text: string }).text += `tok${i} `;
				await controller.handleEvent({
					type: "message_update",
					message,
					assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `tok${i} `, partial: message },
				} as AgentSessionEvent);
				const rows = mode.statusLine.render(120);
				expect(rows.join("\n")).toContain("feature/after-stream");
			}
			const afterDeltaStats = mode.statusLine.getCacheStatsForTest();

			// Zero synchronous git HEAD reads during the 200-delta stream!
			expect(resolveSyncSpy).not.toHaveBeenCalled();
			expect(afterDeltaStats.rowHits - beforeDeltaStats.rowHits).toBe(200);
			expect(afterDeltaStats.rowMisses - beforeDeltaStats.rowMisses).toBe(0);

			// Switch branch again inside TTL: tool_execution_update stays cached, tool_execution_end invalidates immediately.
			await switchRepoHead(repoPath, "feature/after-tool");
			await controller.handleEvent({
				type: "tool_execution_start",
				toolCallId: "call-1",
				toolName: "bash",
				args: { command: "git checkout feature/after-tool" },
			} as AgentSessionEvent);
			mode.statusLine.render(120);
			resolveSyncSpy.mockClear();

			for (let i = 0; i < 10; i++) {
				await controller.handleEvent({
					type: "tool_execution_update",
					toolCallId: "call-1",
					toolName: "bash",
					args: { command: "git checkout feature/after-tool" },
					partialResult: { content: [{ type: "text", text: `line ${i}` }], details: {} },
				} as AgentSessionEvent);
				mode.statusLine.render(120);
			}
			expect(resolveSyncSpy).not.toHaveBeenCalled();

			await controller.handleEvent({
				type: "tool_execution_end",
				toolCallId: "call-1",
				toolName: "bash",
				result: { content: [{ type: "text", text: "ok" }], details: {} },
				isError: false,
			} as AgentSessionEvent);
			const afterToolEnd = mode.statusLine.render(120).join("\n");
			expect(resolveSyncSpy).toHaveBeenCalledTimes(1);
			expect(afterToolEnd).toContain("feature/after-tool");

			// Explicit invalidate() updates immediately inside the TTL.
			await switchRepoHead(repoPath, "feature/explicit-invalidate");
			resolveSyncSpy.mockClear();
			mode.statusLine.invalidate();
			const afterExplicitInvalidate = mode.statusLine.render(120).join("\n");
			expect(resolveSyncSpy).toHaveBeenCalledTimes(1);
			expect(afterExplicitInvalidate).toContain("feature/explicit-invalidate");

			// TTL expiry (> 1000ms) updates accurately without explicit invalidate().
			await switchRepoHead(repoPath, "feature/ttl-expired");
			resolveSyncSpy.mockClear();
			now += 1_001;
			const afterTtl = mode.statusLine.render(120).join("\n");
			expect(resolveSyncSpy).toHaveBeenCalledTimes(1);
			expect(afterTtl).toContain("feature/ttl-expired");
		} finally {
			controller.dispose();
		}
	}, 15_000);

	it("does not invoke editor.setTopBorder or invalidate Editor.#layoutCache per message_update delta", async () => {
		const repoPath = await createGitRepoDir("feature/editor-layout");
		setProjectDir(repoPath);

		const { mode, controller } = await createInteractiveHarness(repoPath);
		mode.editor.setText(
			[
				"Line 1: composer draft line one",
				"Line 2: composer draft line two",
				"Line 3: composer draft line three",
				"Line 4: composer draft line four",
				"Line 5: composer draft line five",
			].join("\n"),
		);

		try {
			// Warm Editor.#layoutCache before streaming begins.
			mode.editor.render(120);
			__editorPerfCounters.reset();

			const setTopBorderSpy = spyOn(mode.editor, "setTopBorder");
			const baseSetTopBorderSpy = spyOn(Editor.prototype, "setTopBorder");

			const message = makeAssistantMessage("");
			await controller.handleEvent({ type: "message_start", message } as AgentSessionEvent);
			for (let i = 0; i < 200; i++) {
				(message.content[0] as { type: "text"; text: string }).text += `d${i} `;
				await controller.handleEvent({
					type: "message_update",
					message,
					assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `d${i} `, partial: message },
				} as AgentSessionEvent);
				mode.editor.render(120);
			}

			expect(setTopBorderSpy).not.toHaveBeenCalled();
			expect(baseSetTopBorderSpy).not.toHaveBeenCalled();
			expect(__editorPerfCounters.layoutLogicalLinesProcessed).toBe(0);

			// Moving cursor during streaming patches only the cursor line via preserved #layoutCache.
			mode.editor.handleInput("\x1b[D");
			mode.editor.render(120);
			expect(__editorPerfCounters.layoutLogicalLinesProcessed).toBe(1);

			// Guarding still clears a real non-undefined top border once and stops afterwards.
			mode.editor.setTopBorder({ content: "TEMP", width: 4 });
			expect(baseSetTopBorderSpy).toHaveBeenCalledTimes(1);
			setTopBorderSpy.mockClear();
			baseSetTopBorderSpy.mockClear();

			mode.updateEditorTopBorder();
			mode.updateEditorTopBorder();
			mode.updateEditorChrome();
			expect(setTopBorderSpy).toHaveBeenCalledTimes(1);
			expect(baseSetTopBorderSpy).toHaveBeenCalledTimes(1);
			expect(mode.editor.getTopBorder()).toBeUndefined();

			// Direct CustomEditor.setTopBorder(undefined) when already undefined is also a no-op.
			const standalone = new CustomEditor(defaultEditorTheme);
			standalone.setText("a\nb\nc");
			standalone.render(80);
			__editorPerfCounters.reset();
			standalone.setTopBorder(undefined);
			standalone.render(80);
			expect(baseSetTopBorderSpy).toHaveBeenCalledTimes(1);
			expect(__editorPerfCounters.layoutLogicalLinesProcessed).toBe(0);
		} finally {
			controller.dispose();
		}
	}, 15_000);

	it("keeps status line rendered ANSI output 100% byte-identical across presets, widths, cache hits, and dynamic updates", async () => {
		const repoPath = await createGitRepoDir("feature/byte-identical");
		setProjectDir(repoPath);

		const now = 900_000;
		spyOn(Date, "now").mockImplementation(() => now);
		const assistant = makeAssistantMessage("streaming", 120, now - 2_000);
		let contextPercent = 12.5;
		const usageStats = {
			input: 1_200,
			output: 120,
			cacheRead: 300,
			cacheWrite: 50,
			premiumRequests: 1,
			cost: 0.42,
		};

		const session = {
			messages: [{ role: "user", content: "hi" }, assistant],
			state: {
				messages: [{ role: "user", content: "hi" }, assistant],
				model: {
					id: "claude-sonnet-4-5",
					name: "claude-sonnet-4-5",
					provider: "anthropic",
					contextWindow: 200_000,
				},
				thinkingLevel: "high",
			},
			model: { id: "claude-sonnet-4-5", name: "claude-sonnet-4-5", provider: "anthropic", contextWindow: 200_000 },
			isStreaming: true,
			isFastModeActive: () => false,
			isUltrafastActive: () => false,
			modelRegistry: { isUsingOAuth: () => false },
			settings: { get: () => false },
			sessionManager: {
				getUsageStatistics: () => usageStats,
				getSessionName: () => "byte-check",
				getSessionId: () => "session-12345678",
			},
			getContextUsage: () => ({ tokens: 25_000, contextWindow: 200_000, percent: contextPercent }),
			getAsyncJobSnapshot: () => ({ running: [] }),
		} as unknown as AgentSession;

		const cached = new StatusLineComponent(session, { version: "1.0.0" });
		cached.setSessionStartTime(now - 35_000);

		for (const preset of presets) {
			for (const width of [120, 80, 40, 16]) {
				const settings = {
					preset,
					showSkillHud: false,
					showHookStatus: false,
					showActionHints: false,
				};
				cached.updateSettings(settings);
				// Miss then hit vs fresh uncached component.
				const firstMiss = cached.render(width);
				const secondHit = cached.render(width);
				const fresh = new StatusLineComponent(session, { version: "1.0.0" });
				fresh.setSessionStartTime(now - 35_000);
				fresh.updateSettings(settings);
				const freshRendered = fresh.render(width);

				expect(secondHit).toEqual(firstMiss);
				expect(secondHit).toEqual(freshRendered);
				fresh.dispose();
			}
		}

		// Even without statusLine.invalidate(), dynamic context/TPS updates re-render immediately.
		cached.updateSettings({ preset: "default", showSkillHud: false, showHookStatus: false, showActionHints: false });
		const beforeDynamic = cached.render(120);
		usageStats.output = 800;
		usageStats.cost = 1.25;
		contextPercent = 45.0;
		const afterDynamic = cached.render(120);
		expect(afterDynamic).not.toEqual(beforeDynamic);
		expect(afterDynamic.join("\n")).toContain("45.0%");
		expect(afterDynamic.join("\n")).toContain("$1.25");

		// invalidateRenderCache drops row cache while preserving 1s git branch TTL cache.
		const resolveSyncSpy = spyOn(git.head, "resolveSync");
		cached.invalidateRenderCache();
		cached.render(120);
		expect(resolveSyncSpy).not.toHaveBeenCalled();

		cached.dispose();
	});
});
