import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { getIrcHistorySemanticProjection } from "@gajae-code/coding-agent/modes/components/irc-history";
import { EventController } from "@gajae-code/coding-agent/modes/controllers/event-controller";
import { IrcObservationLedger } from "@gajae-code/coding-agent/modes/irc-observation-ledger";
import { initTheme } from "@gajae-code/coding-agent/modes/theme/theme";
import type { InteractiveModeContext } from "@gajae-code/coding-agent/modes/types";
import { UiHelpers } from "@gajae-code/coding-agent/modes/utils/ui-helpers";
import type { CustomMessage } from "@gajae-code/coding-agent/session/messages";
import { Container } from "@gajae-code/tui";

beforeAll(() => initTheme());
afterEach(() => vi.useRealTimers());

function ircMessage(observationId: string, timestamp: number, text: string): CustomMessage {
	return {
		role: "custom",
		customType: "irc:incoming",
		content: text,
		display: true,
		details: { observationId, from: "peer", to: "0-Main", message: text },
		attribution: "agent",
		timestamp,
	};
}

function eventContext() {
	const chatContainer = new Container();
	const ledger = new IrcObservationLedger();
	const ctx = {
		isInitialized: true,
		statusLine: { invalidate: vi.fn() },
		updateEditorTopBorder: vi.fn(),
		ui: { requestRender: vi.fn() },
		chatContainer,
		captureIrcArrivalSnapshot: () => ({ resolvedToggleKey: "Alt+I" }),
		ircLedger: ledger,
		session: {},
		sessionManager: { getLeafId: () => null, getBranch: () => [] },
	} as unknown as InteractiveModeContext;
	const helpers = new UiHelpers(ctx);
	ctx.removeRenderedIrcInlineComponents = observationId => helpers.removeRenderedIrcInlineComponents(observationId);
	ctx.resetRenderedIrcInlineComponents = () => helpers.resetRenderedIrcInlineComponents();
	ctx.addMessageToChat = message => helpers.addMessageToChat(message);
	const addLiveIrcObservationToChat = vi.fn((message, arrival) =>
		helpers.addLiveIrcObservationToChat(message, arrival),
	);
	ctx.addLiveIrcObservationToChat = addLiveIrcObservationToChat;
	return { ctx, chatContainer, ledger, addLiveIrcObservationToChat };
}

function history(ledger: IrcObservationLedger): string {
	return getIrcHistorySemanticProjection(ledger, 100)
		.lines.map(line => line.text)
		.join("\n");
}

describe("IRC visualization red-team", () => {
	it("keeps same-millisecond observations distinct and deduplicates persisted delivery without leaking bodies", async () => {
		const { ctx, chatContainer, ledger, addLiveIrcObservationToChat } = eventContext();
		const controller = new EventController(ctx);
		const first = ircMessage("red-one", 1234, "first private body");
		const second = ircMessage("red-two", 1234, "second private body");
		await controller.handleEvent({ type: "irc_message", message: first });
		await controller.handleEvent({ type: "irc_message", message: second });
		await controller.handleEvent({ type: "message_start", message: first });
		expect(addLiveIrcObservationToChat).toHaveBeenCalledTimes(2);
		expect(chatContainer.children).toHaveLength(2);
		const transcript = Bun.stripANSI(chatContainer.render(100).join("\n"));
		expect(transcript.match(/\[IRC\]/g)).toHaveLength(2);
		for (const body of ["first private body", "second private body"]) {
			expect(transcript).not.toContain(body);
			expect(history(ledger)).toContain(body);
		}
		expect(ledger.getHistoryRecords().map(record => record.text)).toEqual([
			"first private body",
			"second private body",
		]);
	});

	it("removes notices on session reset and accepts a fresh observation", async () => {
		const { ctx, chatContainer, ledger } = eventContext();
		const controller = new EventController(ctx);
		await controller.handleEvent({ type: "irc_message", message: ircMessage("before-reset", 1, "before reset") });
		expect(chatContainer.children).toHaveLength(1);
		ledger.reset();
		controller.resetIrcSession();
		expect(chatContainer.children).toHaveLength(0);
		expect(history(ledger)).toBe("");
		await controller.handleEvent({ type: "irc_message", message: ircMessage("after-reset", 2, "after reset") });
		expect(chatContainer.children).toHaveLength(1);
		expect(history(ledger)).toContain("after reset");
		expect(history(ledger)).not.toContain("before reset");
	});

	it("retains compact notices and history bodies beyond the former expiry deadline", async () => {
		vi.useFakeTimers({ now: 0 });
		const { ctx, chatContainer, ledger } = eventContext();
		const controller = new EventController(ctx);
		await controller.handleEvent({ type: "irc_message", message: ircMessage("persistent", 0, "retained body") });
		const notice = chatContainer.render(100).join("\n");
		vi.advanceTimersByTime(60_000);
		expect(chatContainer.render(100).join("\n")).toBe(notice);
		expect(chatContainer.children).toHaveLength(1);
		expect(Bun.stripANSI(notice)).toContain("[IRC]");
		expect(notice).not.toContain("retained body");
		expect(history(ledger)).toContain("retained body");
	});
});
