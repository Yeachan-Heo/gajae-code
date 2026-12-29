import { Agent } from "@gajae-code/agent-core";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@gajae-code/coding-agent/config/settings";
import { HookSelectorComponent } from "@gajae-code/coding-agent/modes/components/hook-selector";
import { InteractiveMode } from "@gajae-code/coding-agent/modes/interactive-mode";
import { initTheme } from "@gajae-code/coding-agent/modes/theme/theme";
import { addChatChild } from "@gajae-code/coding-agent/modes/utils/ui-helpers";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import type { Component } from "@gajae-code/tui";
import { TempDir } from "@gajae-code/utils";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal";

export interface MainRootCheckpoint {
	name: string;
	scrollback: string[];
	viewport: string[];
	combined: string[];
}

const plain = (lines: string[]): string[] => lines.map(line => Bun.stripANSI(line).trimEnd());

function fixed(lines: string[]): Component {
	return { render: () => lines, invalidate() {} };
}

async function waitFor(condition: () => boolean, description: string, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
		await Bun.sleep(1);
	}
}

export async function runMainRootScrollbackScenario(): Promise<MainRootCheckpoint[]> {
	resetSettingsForTest();
	const dir = TempDir.createSync("@main-root-scrollback-");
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
			initialState: { model, systemPrompt: ["Main root scrollback characterization"], tools: [], messages: [] },
		}),
		sessionManager: SessionManager.create(dir.path(), dir.path()),
		settings,
		modelRegistry: registry,
	});
	const terminal = new VirtualTerminal(80, 12, { isProcessTerminal: true });
	const shellRows = Array.from({ length: 5 }, (_, index) => `shell-history-${index}`);
	terminal.write(`${shellRows.join("\r\n")}\r\n`);
	await terminal.flush();
	const mode = new InteractiveMode(
		session,
		"characterization",
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		{ platform: "linux" },
	);
	(mode.ui as unknown as { terminal: VirtualTerminal }).terminal = terminal;
	const checkpoints: MainRootCheckpoint[] = [];
	const capture = async (name: string) => {
		await terminal.waitForRender();
		const all = plain(terminal.getScrollBuffer());
		const viewport = plain(terminal.getViewport());
		const scrollback = all.slice(0, -terminal.rows);
		checkpoints.push({ name, scrollback, viewport, combined: [...scrollback, ...viewport] });
	};

	try {
		await mode.init();
		await capture("init");

		addChatChild(mode, fixed(Array.from({ length: 40 }, (_, index) => `history-${index}`)));
		mode.ui.requestRender();
		await capture("overflow");

		const streamingLines = Array.from({ length: 24 }, (_, index) => `stream-${index}`);
		let streamed = 8;
		let streamingSettled = false;
		const streaming: Component = {
			render: () => streamingLines.slice(0, streamed),
			isTranscriptSettled: () => streamingSettled,
			invalidate() {},
		};
		addChatChild(mode, streaming);
		mode.ui.requestRender();
		await capture("streaming-unsettled-8");
		streamed = 18;
		mode.ui.requestRender();
		await capture("streaming-unsettled-18");
		streamed = streamingLines.length;
		streamingSettled = true;
		mode.ui.requestRender();
		await capture("streaming-settled");

		mode.showModelSelector();
		await waitFor(
			() =>
				mode.editorContainer.children.length === 1 &&
				mode.editorContainer.children[0] !== mode.editor &&
				mode.ui.getFocusedComponent() !== mode.editor,
			"model selector to mount and take focus",
		);
		await capture("selector-open");
		terminal.sendInput("\u001b");
		await waitFor(
			() =>
				mode.editorContainer.children.length === 1 &&
				mode.editorContainer.children[0] === mode.editor &&
				mode.ui.getFocusedComponent() === mode.editor,
			"model selector to close and restore editor focus",
		);
		await capture("selector-closed");

		const approval = mode.showHookConfirm("Approve tool?", "Allow this action?");
		await waitFor(
			() => mode.editorContainer.children[0] instanceof HookSelectorComponent,
			"approval dialog to mount",
		);
		await capture("approval-open");
		terminal.sendInput("\r");
		if (!(await approval)) throw new Error("Expected approval dialog to answer Yes");
		await waitFor(
			() =>
				mode.editorContainer.children.length === 1 &&
				mode.editorContainer.children[0] === mode.editor &&
				mode.ui.getFocusedComponent() === mode.editor,
			"approval dialog to close and restore editor focus",
		);
		await capture("approval-closed");

		if (!mode.ui.scrollViewportPages(-1)) throw new Error("Expected manual history scroll to succeed");
		await capture("manual-history");
		if (!mode.ui.followLiveViewport()) throw new Error("Expected follow-live viewport to succeed");
		await capture("followed");

		terminal.resize(100, 20);
		mode.ui.requestResizeRender();
		await capture("resize-wide");
		terminal.resize(64, 10);
		mode.ui.requestResizeRender();
		await capture("resize-narrow");

		for (const checkpoint of checkpoints) {
			const history = checkpoint.scrollback.filter(line => line.startsWith("shell-history-"));
			if (history.join(",") !== shellRows.join(",")) {
				throw new Error(`Shell history changed at ${checkpoint.name}: ${history.join(",")}`);
			}
			const committed = checkpoint.scrollback.filter(line => line.startsWith("history-"));
			for (let index = 1; index < committed.length; index++) {
				if (committed[index] !== `history-${index}`) {
					throw new Error(`History order changed at ${checkpoint.name}: ${committed.join(",")}`);
				}
			}
		}
		return checkpoints;
	} finally {
		mode.stop();
		await session.dispose();
		auth.close();
		registry.dispose();
		await dir.remove();
		resetSettingsForTest();
	}
}
