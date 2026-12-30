import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { KeybindingsManager } from "@gajae-code/coding-agent/config/keybindings";
import { resetSettingsForTest, Settings } from "@gajae-code/coding-agent/config/settings";
import { EventController } from "@gajae-code/coding-agent/modes/controllers/event-controller";
import { initTheme } from "@gajae-code/coding-agent/modes/theme/theme";
import type { InteractiveModeContext } from "@gajae-code/coding-agent/modes/types";
import { Container } from "@gajae-code/tui";

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd: process.cwd() });
	await initTheme(false);
});

afterEach(() => {
	resetSettingsForTest();
	vi.restoreAllMocks();
});

function createContext(platform: NodeJS.Platform) {
	const statusContainer = new Container();
	const keybindings = KeybindingsManager.inMemory();
	keybindings.setDisplayContext({ platform });
	const ctx = {
		isInitialized: true,
		ui: { requestRender: vi.fn() },
		statusContainer,
		keybindings,
		sessionManager: { getSessionName: () => undefined },
		session: { isCompacting: false, isStreaming: false },
		statusLine: { invalidate: vi.fn() },
		updateEditorTopBorder: vi.fn(),
	} as unknown as InteractiveModeContext;
	return { ctx, statusContainer };
}

function renderStatus(statusContainer: Container): string {
	return stripVTControlCharacters(statusContainer.render(120).join("\n"));
}

describe("EventController auto retry hint", () => {
	it("renders app.interrupt through the platform-aware key display", async () => {
		const { ctx, statusContainer } = createContext("darwin");
		const controller = new EventController(ctx);

		await controller.handleEvent({
			type: "auto_retry_start",
			attempt: 1,
			maxAttempts: 3,
			delayMs: 0,
			errorMessage: "rate limit exceeded",
		});

		expect(renderStatus(statusContainer)).toContain("⎋ to cancel");
		controller.dispose();
	});
});
