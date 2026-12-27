import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { EventController } from "@gajae-code/coding-agent/modes/controllers/event-controller";
import {
	IRC_OBSERVATION_LEDGER_MAX_RECORDS,
	IrcObservationLedger,
} from "@gajae-code/coding-agent/modes/irc-observation-ledger";
import { initTheme } from "@gajae-code/coding-agent/modes/theme/theme";
import type { InteractiveModeContext } from "@gajae-code/coding-agent/modes/types";
import { parseIrcMessage } from "@gajae-code/coding-agent/modes/utils/irc-message";
import { UiHelpers } from "@gajae-code/coding-agent/modes/utils/ui-helpers";
import type { CustomMessage } from "@gajae-code/coding-agent/session/messages";
import { Container, Text, TUI } from "@gajae-code/tui";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal";

beforeAll(() => initTheme());
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function message(observationId: string, timestamp = 1, text = "private body"): CustomMessage {
	return {
		role: "custom",
		customType: "irc:incoming",
		content: text,
		display: true,
		details: { observationId, from: "peer", message: text },
		attribution: "agent",
		timestamp,
	};
}

function makeContext(ui?: TUI) {
	const chatContainer = new Container();
	const recordVisibleTranscriptMutation = vi.fn();
	const captureIrcArrivalSnapshot = vi.fn(() => ({ resolvedToggleKey: "Ctrl+I" }));
	const ctx = {
		sessionManager: { getLeafId: () => "anchor", getBranch: () => [{ id: "anchor" }] },
		isInitialized: true,
		statusLine: { invalidate: vi.fn() },
		updateEditorTopBorder: vi.fn(),
		ui: ui ?? { requestRender: vi.fn(), terminal: { columns: 80 } },
		chatContainer,
		ircLedger: new IrcObservationLedger(),
		session: {},
		pendingTools: new Map(),
		captureIrcArrivalSnapshot,
		recordVisibleTranscriptMutation,
	} as unknown as InteractiveModeContext;
	const helpers = new UiHelpers(ctx);
	ctx.removeRenderedIrcInlineComponents = id => helpers.removeRenderedIrcInlineComponents(id);
	ctx.resetRenderedIrcInlineComponents = () => helpers.resetRenderedIrcInlineComponents();
	ctx.addLiveIrcObservationToChat = vi.fn((item, snapshot) => helpers.addLiveIrcObservationToChat(item, snapshot));
	return { ctx, helpers, chatContainer, recordVisibleTranscriptMutation, captureIrcArrivalSnapshot };
}

function rebuild(helpers: UiHelpers): void {
	helpers.renderSessionContext({
		messages: [],
		models: {},
		configuredModelChains: {},
		injectedTtsrRules: [],
		selectedMCPToolNames: [],
		hasPersistedMCPToolSelection: false,
		mode: "none",
	});
}

describe("EventController compact IRC observations", () => {
	it("deduplicates delivery and preserves compact notices without expiry", async () => {
		vi.useFakeTimers({ now: 0 });
		const { ctx, chatContainer, recordVisibleTranscriptMutation, captureIrcArrivalSnapshot } = makeContext();
		const controller = new EventController(ctx);
		await controller.handleEvent({ type: "irc_message", message: message("one") });
		await controller.handleEvent({ type: "irc_message", message: message("two") });
		await controller.handleEvent({ type: "message_start", message: message("one") });
		expect(ctx.addLiveIrcObservationToChat).toHaveBeenCalledTimes(2);
		expect(captureIrcArrivalSnapshot).toHaveBeenCalledTimes(3);
		expect(recordVisibleTranscriptMutation).toHaveBeenCalledTimes(2);
		const before = chatContainer.render(80);
		expect(before.join("\n")).toContain("peer");
		expect(before.join("\n")).not.toContain("private body");
		vi.advanceTimersByTime(60_000);
		expect(chatContainer.render(80)).toEqual(before);
		expect(recordVisibleTranscriptMutation).toHaveBeenCalledTimes(2);
		expect(ctx.ircLedger.getRecord("one")?.anchorEntryId).toBe("anchor");
	});

	it("resets live and rebuilt notices without removing unrelated transcript content", async () => {
		const { ctx, helpers, chatContainer } = makeContext();
		const unrelated = new Text("keep me", 0, 0);
		chatContainer.addChild(unrelated);
		const controller = new EventController(ctx);
		await controller.handleEvent({ type: "irc_message", message: message("live") });
		chatContainer.clear();
		chatContainer.addChild(unrelated);
		rebuild(helpers);
		await controller.handleEvent({ type: "irc_message", message: message("also-live") });
		ctx.ircLedger.reset({ retireCurrentSessionIdentities: true });
		controller.resetIrcSession();
		expect(chatContainer.children).toEqual([unrelated]);
		await controller.handleEvent({ type: "irc_message", message: message("live") });
		expect(chatContainer.children).toEqual([unrelated]);
	});

	it("cleans up rebuilt notices on eviction and coalesces the visible mutation", async () => {
		const { ctx, helpers, chatContainer, recordVisibleTranscriptMutation } = makeContext();
		ctx.ircLedger.observe(parseIrcMessage(message("oldest"))!, "anchor");
		rebuild(helpers);
		const rebuilt = [...chatContainer.children];
		for (let index = 1; index < IRC_OBSERVATION_LEDGER_MAX_RECORDS; index++) {
			ctx.ircLedger.observe(parseIrcMessage(message(`record-${index}`))!);
		}
		await new EventController(ctx).handleEvent({ type: "irc_message", message: message("new") });
		for (const component of rebuilt) expect(chatContainer.children).not.toContain(component);
		expect(ctx.ircLedger.getRecord("oldest")).toBeUndefined();
		expect(recordVisibleTranscriptMutation).toHaveBeenCalledTimes(1);
	});

	it("rebuilds only current-branch notices without consuming unread history", () => {
		const { ctx, helpers, chatContainer } = makeContext();
		ctx.ircLedger.observe(parseIrcMessage(message("current", 1, "current body"))!, "anchor");
		ctx.ircLedger.observe(parseIrcMessage(message("other", 1, "other body"))!, "other-branch");
		rebuild(helpers);
		expect(chatContainer.children).toHaveLength(1);
		expect(chatContainer.render(80).join("\n")).not.toContain("current body");
		expect(ctx.ircLedger.getHistoryRecords()).toHaveLength(2);
		expect(ctx.ircLedger.unreadCount).toBe(2);
		chatContainer.clear();
		ctx.sessionManager.getBranch = () => [];
		rebuild(helpers);
		expect(chatContainer.children).toHaveLength(0);
	});

	it("does not report a visible mutation when no notice was rendered", async () => {
		const { ctx, recordVisibleTranscriptMutation } = makeContext();
		ctx.addLiveIrcObservationToChat = vi.fn(() => []);
		await new EventController(ctx).handleEvent({ type: "irc_message", message: message("hidden") });
		expect(recordVisibleTranscriptMutation).not.toHaveBeenCalled();
	});

	it("preserves a manual viewport and pinned rails through the production notice pipeline", async () => {
		const terminal = new VirtualTerminal(100, 24, { isProcessTerminal: true });
		const tui = new TUI(terminal);
		const { ctx, chatContainer } = makeContext(tui);
		for (let index = 0; index < 36; index++) {
			const row = new Text(`history row ${index}`, 0, 0);
			chatContainer.addChild(row);
			chatContainer.setViewportAnchorSource(row, { id: `row-${index}` });
		}
		const status = new Text("status: pinned", 0, 0);
		tui.addChild(chatContainer);
		tui.setViewportAnchorComponent(chatContainer);
		tui.addChild(status);
		tui.addChild(new Text("> editor: pinned", 0, 0));
		tui.setBottomPinnedComponent(status);
		let revision = 0n;
		ctx.recordVisibleTranscriptMutation = vi.fn(() =>
			tui.setViewportOutputSource({ identity: "session:test", revision: ++revision }),
		);
		const controller = new EventController(ctx);
		try {
			tui.setViewportOutputSource({ identity: "session:test", revision });
			tui.start();
			await terminal.waitForRender();
			expect(tui.scrollViewportBy(-6, { pin: "stable" })).toBe(true);
			await terminal.waitForRender();
			const top = terminal.getViewport()[0];
			await controller.handleEvent({ type: "irc_message", message: message("live") });
			await terminal.waitForRender();
			await controller.handleEvent({ type: "irc_message", message: message("live") });
			expect(revision).toBe(1n);
			const frame = terminal.getViewport();
			expect(frame[0]).toBe(top);
			expect(frame[21]).toContain("New output — type to follow");
			expect(frame[22]).toContain("status: pinned");
			expect(frame[23]).toContain("> editor: pinned");
			expect(frame.join("\n")).not.toContain("history row 35");
		} finally {
			tui.stop();
		}
	});
});

describe("parseIrcMessage UI sanitization", () => {
	it("strips terminal controls while preserving tabs and newlines", () => {
		const parsed = parseIrcMessage({
			...message("controls"),
			customType: "irc:relay",
			details: {
				from: "peer\x1b]8;;https://example.test\x1b\\name\x1b]8;;\x1b\\",
				to: "you\x1bPqpayload\x1b\\",
				body: "first\tline\nsecond\x1b[31m line",
			},
		});
		expect(parsed).toMatchObject({ from: "peername", to: "you", text: "first\tline\nsecond line" });
	});
	it("uses current time for malformed timestamps", () => {
		vi.spyOn(Date, "now").mockReturnValue(1234567890);
		expect(parseIrcMessage(message("time", Number.NaN))?.timestamp).toBe(1234567890);
	});
});
