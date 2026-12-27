import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { getIrcHistorySemanticProjection } from "@gajae-code/coding-agent/modes/components/irc-history";
import { IrcObservationLedger } from "@gajae-code/coding-agent/modes/irc-observation-ledger";
import { initTheme } from "@gajae-code/coding-agent/modes/theme/theme";
import type { InteractiveModeContext } from "@gajae-code/coding-agent/modes/types";
import { UiHelpers } from "@gajae-code/coding-agent/modes/utils/ui-helpers";
import type { SessionContext } from "@gajae-code/coding-agent/session/session-manager";
import { Container, Text } from "@gajae-code/tui";

beforeAll(() => initTheme());
afterEach(() => vi.useRealTimers());

function makeContext(branchEntryIds: string[] = []) {
	const chatContainer = new Container();
	const ledger = new IrcObservationLedger();
	const mockSessionManager = { getBranch: () => branchEntryIds.map(id => ({ id })) };
	const ctx = {
		chatContainer,
		pendingTools: new Map(),
		pendingBashComponents: [],
		pendingPythonComponents: [],
		ircLedger: ledger,
		ui: { requestRender: vi.fn() },
		session: {},
		sessionManager: mockSessionManager,
	} as unknown as InteractiveModeContext;
	const helpers = new UiHelpers(ctx);
	ctx.removeRenderedIrcInlineComponents = observationId => helpers.removeRenderedIrcInlineComponents(observationId);
	ctx.resetRenderedIrcInlineComponents = () => helpers.resetRenderedIrcInlineComponents();
	ctx.addMessageToChat = message => helpers.addMessageToChat(message);
	ctx.getUserMessageText = message => helpers.getUserMessageText(message);
	return { ledger, helpers, chatContainer, mockSessionManager };
}

const emptyContext = { messages: [] } as unknown as SessionContext;
const incoming = {
	observationId: "inline",
	kind: "incoming" as const,
	from: "peer",
	to: "you",
	text: "first line\nsecond line",
	timestamp: 0,
};
const eligibleArrival = { resolvedToggleKey: "Ctrl+I" };
function transcript(container: Container): string {
	return Bun.stripANSI(container.render(100).join("\n"));
}

it("rebuilds one compact header without consuming the first live hint", () => {
	const { helpers, chatContainer } = makeContext();
	expect(helpers.addRebuiltIrcObservationToChat(incoming)).toHaveLength(1);
	expect(transcript(chatContainer)).toContain("[IRC] peer → you");
	expect(transcript(chatContainer)).not.toContain("opens Agent Hub: IRC");
	expect(transcript(chatContainer)).not.toContain("first line");
	chatContainer.clear();
	expect(helpers.addLiveIrcObservationToChat(incoming, eligibleArrival)).toHaveLength(1);
	expect(transcript(chatContainer)).toContain("Ctrl+I opens Agent Hub: IRC");
	expect(transcript(chatContainer)).not.toContain("second line");
});

it("shows the live hint once and rearms it only on explicit reset", () => {
	const { helpers, chatContainer } = makeContext();
	helpers.addLiveIrcObservationToChat(incoming, eligibleArrival);
	chatContainer.clear();
	helpers.addLiveIrcObservationToChat({ ...incoming, observationId: "second" }, eligibleArrival);
	expect(transcript(chatContainer)).not.toContain("opens Agent Hub: IRC");
	helpers.resetIrcHint();
	chatContainer.clear();
	helpers.addLiveIrcObservationToChat({ ...incoming, observationId: "third" }, eligibleArrival);
	expect(transcript(chatContainer)).toContain("Ctrl+I opens Agent Hub: IRC");
});

it("does not consume the hint while the Hub toggle is unbound", () => {
	const { helpers, chatContainer } = makeContext();
	for (const resolvedToggleKey of [null, ""]) {
		helpers.addLiveIrcObservationToChat(incoming, { resolvedToggleKey });
		expect(transcript(chatContainer)).not.toContain("opens Agent Hub: IRC");
		chatContainer.clear();
	}
	helpers.addLiveIrcObservationToChat(incoming, eligibleArrival);
	expect(transcript(chatContainer)).toContain("Ctrl+I opens Agent Hub: IRC");
});

it("uses only the rebuild API for ledger projection", () => {
	const { ledger, helpers } = makeContext();
	ledger.observe(incoming);
	const rebuilt = vi.spyOn(helpers, "addRebuiltIrcObservationToChat");
	const live = vi.spyOn(helpers, "addLiveIrcObservationToChat");
	helpers.renderSessionContext(emptyContext);
	expect(rebuilt).toHaveBeenCalledWith(expect.objectContaining({ observationId: "inline" }));
	expect(live).not.toHaveBeenCalled();
});

describe("IRC rebuild projection", () => {
	it("retains incoming and relay headers across elapsed time and repeated rebuilds with bodies only in history", () => {
		vi.useFakeTimers({ now: 0 });
		const { ledger, helpers, chatContainer } = makeContext();
		ledger.observe(incoming);
		ledger.observe({ ...incoming, observationId: "relay", kind: "relay", text: "relay body" });
		for (const elapsed of [0, 10_000, 60_000]) {
			vi.advanceTimersByTime(elapsed);
			chatContainer.clear();
			helpers.renderSessionContext(emptyContext);
			expect(chatContainer.children).toHaveLength(2);
			expect(helpers.getRenderedIrcInlineComponents().size).toBe(2);
			expect(transcript(chatContainer).match(/\[IRC\]/g)).toHaveLength(2);
			const history = getIrcHistorySemanticProjection(ledger, 100)
				.lines.map(line => line.text)
				.join("\n");
			for (const body of ["first line", "second line", "relay body"]) {
				expect(transcript(chatContainer)).not.toContain(body);
				expect(history).toContain(body);
			}
		}
	});

	it("keeps persisted headers between surrounding messages without duplicating the ledger tail", () => {
		const { ledger, helpers, chatContainer } = makeContext();
		ledger.observe(incoming);
		const context = {
			messages: [
				{ role: "user", content: "before", timestamp: 0 },
				{
					role: "custom",
					customType: "irc:incoming",
					content: incoming.text,
					display: true,
					attribution: "agent",
					timestamp: 0,
					details: { observationId: incoming.observationId, from: "peer", message: incoming.text },
				},
				{ role: "user", content: "after", timestamp: 1 },
			],
		} as unknown as SessionContext;
		for (let rebuild = 0; rebuild < 2; rebuild++) {
			chatContainer.clear();
			helpers.renderSessionContext(context);
			const text = transcript(chatContainer);
			expect(text.indexOf("before")).toBeLessThan(text.indexOf("[IRC]"));
			expect(text.indexOf("[IRC]")).toBeLessThan(text.indexOf("after"));
			expect(text.match(/\[IRC\]/g)).toHaveLength(1);
			expect(text).not.toContain("first line");
			expect(helpers.getRenderedIrcInlineComponents().size).toBe(1);
			expect(chatContainer.children).toHaveLength(3);
		}
	});

	it("renders persisted transcript-only bodies only when the runtime Hub history lacks them", () => {
		const { ledger, helpers, chatContainer } = makeContext();
		const resumed = {
			role: "custom",
			customType: "irc:incoming",
			content: "resumed body",
			display: true,
			attribution: "agent",
			timestamp: 0,
			details: {
				observationId: "resumed",
				from: "peer",
				message: "resumed body",
				excludeFromContext: true,
			},
		};
		const context = { messages: [resumed] } as unknown as SessionContext;

		helpers.renderSessionContext(context);
		let text = transcript(chatContainer);
		expect(text).toContain("[IRC] peer → you");
		expect(text).toContain("resumed body");

		chatContainer.clear();
		ledger.observe({ ...incoming, observationId: "resumed", text: "resumed body" });
		helpers.renderSessionContext(context);
		text = transcript(chatContainer);
		expect(text).toContain("[IRC] peer → you");
		expect(text).not.toContain("resumed body");
		expect(
			getIrcHistorySemanticProjection(ledger, 100)
				.lines.map(line => line.text)
				.join("\n"),
		).toContain("resumed body");
	});

	it("bounds persisted transcript-only IRC body fallbacks", () => {
		const { helpers } = makeContext();
		const manyLines = Array.from({ length: 5_000 }, (_, index) => `line-${index}`).join("\n");
		const giantLine = "x".repeat(100_000);
		for (const [observationId, message, maxComponents] of [
			["many-rows", manyLines, 2_049],
			["giant-line", giantLine, 3],
		] as const) {
			const components = helpers.addRebuiltIrcObservationToChat(
				{
					observationId,
					kind: "incoming",
					from: "peer",
					to: "you",
					text: message,
					timestamp: 0,
				},
				{ includeBody: true },
			);
			expect(components.length).toBeLessThanOrEqual(maxComponents);
			const rendered = Bun.stripANSI(
				components.map(component => (component instanceof Text ? component.getText() : "")).join("\n"),
			);
			expect(rendered).toContain("[IRC] peer → you");
			expect(rendered).toContain("… message elided …");
			expect(rendered).not.toContain("line-4999");
			expect(Buffer.byteLength(rendered, "utf8")).toBeLessThan(70_000);
			expect(rendered.split("\n").length).toBeLessThan(2_060);
		}
	});

	it("excludes off-branch notices while retaining same-branch runtime observations on rebuild", () => {
		const { ledger, helpers, chatContainer, mockSessionManager } = makeContext(["branch-a"]);
		ledger.observe({ ...incoming, observationId: "relay-a", kind: "relay", from: "alice" }, "branch-a");
		helpers.renderSessionContext(emptyContext);
		expect(transcript(chatContainer)).toContain("[IRC] alice → you");
		mockSessionManager.getBranch = () => [{ id: "branch-b" }];
		ledger.observe({ ...incoming, observationId: "relay-b", kind: "relay", from: "bob" }, "branch-b");
		for (let rebuild = 0; rebuild < 2; rebuild++) {
			chatContainer.clear();
			helpers.resetRenderedIrcInlineComponents();
			helpers.renderSessionContext(emptyContext);
			expect(transcript(chatContainer)).not.toContain("alice");
			expect(transcript(chatContainer)).toContain("[IRC] bob → you");
			expect(helpers.getRenderedIrcInlineComponents().has("relay-a")).toBe(false);
			expect(helpers.getRenderedIrcInlineComponents().has("relay-b")).toBe(true);
			expect(chatContainer.children).toHaveLength(1);
		}
	});
});
