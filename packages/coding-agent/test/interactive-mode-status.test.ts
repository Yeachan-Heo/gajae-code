import { beforeAll, describe, expect, test, vi } from "bun:test";
import type { AgentMessage } from "@gajae-code/agent-core";
import { IrcObservationLedger } from "@gajae-code/coding-agent/modes/irc-observation-ledger";
import { initTheme } from "@gajae-code/coding-agent/modes/theme/theme";
import type { InteractiveModeContext } from "@gajae-code/coding-agent/modes/types";
import { UiHelpers } from "@gajae-code/coding-agent/modes/utils/ui-helpers";
import { buildSessionContext, type SessionContext } from "@gajae-code/coding-agent/session/session-manager";
import { type Component, Container } from "@gajae-code/tui";

function liveCard(isTranscriptSettled = () => false): Component {
	return {
		render: () => ["RUNNING"],
		invalidate: () => {},
		moveToTranscriptTail: () => {},
		isTranscriptSettled,
	};
}

function renderLastLine(container: Container, width = 120): string {
	const last = container.children[container.children.length - 1];
	if (!last) return "";
	return last.render(width).join("\n");
}

function renderContainer(container: Container, width = 120): string {
	return container.render(width).join("\n");
}

function createInitialRenderHarness(): { ctx: InteractiveModeContext; helpers: UiHelpers } {
	let helpers: UiHelpers;
	const ctx = {
		chatContainer: new Container(),
		ircLedger: new IrcObservationLedger(),
		pendingMessagesContainer: new Container(),
		pendingBashComponents: [],
		pendingPythonComponents: [],
		pendingTools: new Map(),
		ui: { requestRender: vi.fn() },
		isBackgrounded: false,
		sessionManager: {
			buildSessionContext: () => buildSessionContext([]),
			getEntries: () => [],
			getLeafId: () => null,
			getBranch: () => [],
		},
		statusLine: { invalidate: vi.fn() },
		updateEditorBorderColor: vi.fn(),
		renderSessionContext: (
			context: SessionContext,
			options?: { updateFooter?: boolean; populateHistory?: boolean },
		) => helpers.renderSessionContext(context, options),
		addMessageToChat: (message: AgentMessage) => helpers.addMessageToChat(message),
		settings: { get: () => false },
		session: {
			retryAttempt: 0,
			getToolByName: () => undefined,
		},
		toolOutputExpanded: false,
		hideThinkingBlock: false,
		resetAssistantTextPresentation: vi.fn(),
	} as unknown as InteractiveModeContext;
	helpers = new UiHelpers(ctx);
	return { ctx, helpers };
}

describe("InteractiveMode.showStatus", () => {
	beforeAll(async () => {
		// showStatus uses the global theme instance
		await initTheme();
	});

	test("coalesces immediately-sequential status messages", () => {
		const ctx = {
			chatContainer: new Container(),
			ui: { requestRender: vi.fn() },
			isBackgrounded: false,
			lastStatusSpacer: undefined,
			lastStatusText: undefined,
		} as unknown as InteractiveModeContext;
		const helpers = new UiHelpers(ctx);

		helpers.showStatus("STATUS_ONE");
		expect(ctx.chatContainer.children).toHaveLength(2);
		expect(renderLastLine(ctx.chatContainer)).toContain("STATUS_ONE");

		helpers.showStatus("STATUS_TWO");
		// second status updates the previous line instead of appending
		expect(ctx.chatContainer.children).toHaveLength(2);
		expect(renderLastLine(ctx.chatContainer)).toContain("STATUS_TWO");
		expect(renderLastLine(ctx.chatContainer)).not.toContain("STATUS_ONE");
	});

	test("reuses the same pair across repeated live card tail moves", () => {
		const { ctx, helpers } = createInitialRenderHarness();
		const chat = ctx.chatContainer;
		const bash = liveCard();
		const evalCard = liveCard();
		chat.addChild(bash);
		chat.addChild(evalCard);
		helpers.showStatus("FIRST");
		const [lastStatusSpacer, lastStatusText] = chat.children.slice(-2);
		for (const message of ["SECOND", "THIRD"]) {
			chat.prepareTranscriptTail(120, null);
			helpers.showStatus(message);
			expect(chat.children).toHaveLength(4);
			expect(chat.children[0]).toBe(lastStatusSpacer);
			expect(chat.children[1]).toBe(lastStatusText);
			expect(chat.children[2]).toBe(bash);
			expect(chat.children[3]).toBe(evalCard);
			expect(renderContainer(chat)).toContain(message);
		}
	});

	for (const kind of ["live card", "message"]) {
		test(`starts a new pair after a new ${kind} despite tail movement`, () => {
			const { ctx, helpers } = createInitialRenderHarness();
			const chat = ctx.chatContainer;
			chat.addChild(liveCard());
			helpers.showStatus("FIRST");
			chat.prepareTranscriptTail(120, null);
			chat.addChild(kind === "live card" ? liveCard() : { render: () => ["OTHER"], invalidate: () => {} });
			chat.prepareTranscriptTail(120, null);
			helpers.showStatus("SECOND");
			chat.prepareTranscriptTail(120, null);
			helpers.showStatus("THIRD");
			expect(chat.children).toHaveLength(6);
			const output = renderContainer(chat);
			expect(output).toContain("FIRST");
			expect(output).not.toContain("SECOND");
			expect(output).toContain("THIRD");
		});
	}

	for (const state of ["settled", "throwing"]) {
		test(`treats a ${state} card as a status boundary`, () => {
			const { ctx, helpers } = createInitialRenderHarness();
			const chat = ctx.chatContainer;
			let closed = false;
			const card = liveCard(() => {
				if (closed && state === "throwing") throw new Error("disposed");
				return closed;
			});
			chat.addChild(card);
			helpers.showStatus("FIRST");
			chat.prepareTranscriptTail(120, null);
			closed = true;
			helpers.showStatus("SECOND");
			expect(chat.children).toHaveLength(5);
			expect(renderLastLine(chat)).toContain("SECOND");
		});
	}

	test("appends a new status line if something else was added in between", () => {
		const ctx = {
			chatContainer: new Container(),
			ui: { requestRender: vi.fn() },
			isBackgrounded: false,
			lastStatusSpacer: undefined,
			lastStatusText: undefined,
		} as unknown as InteractiveModeContext;
		const helpers = new UiHelpers(ctx);

		helpers.showStatus("STATUS_ONE");
		expect(ctx.chatContainer.children).toHaveLength(2);

		// Something else gets added to the chat in between status updates
		ctx.chatContainer.addChild({ render: () => ["OTHER"], invalidate: () => {} });
		expect(ctx.chatContainer.children).toHaveLength(3);

		helpers.showStatus("STATUS_TWO");
		// adds spacer + text
		expect(ctx.chatContainer.children).toHaveLength(5);
		expect(renderLastLine(ctx.chatContainer)).toContain("STATUS_TWO");
	});

	test("preserves startup notifications while rendering the initial transcript", () => {
		const { ctx, helpers } = createInitialRenderHarness();

		helpers.showWarning("startup notification probe");
		helpers.renderInitialMessages(undefined, { preserveExistingChat: true });

		expect(renderContainer(ctx.chatContainer)).toContain("startup notification probe");
		expect(ctx.resetAssistantTextPresentation).toHaveBeenCalledTimes(1);
	});

	test("preserves optimistic user signatures when rebuilding transcript state", () => {
		const ctx = {
			chatContainer: new Container(),
			ircLedger: new IrcObservationLedger(),
			pendingTools: new Map(),
			ui: { requestRender: vi.fn() },
			optimisticUserMessageSignature: "hello\u00001",
			sessionManager: { getLeafId: () => null, getBranch: () => [] },
		} as unknown as InteractiveModeContext;
		const helpers = new UiHelpers(ctx);

		helpers.renderSessionContext(buildSessionContext([]));

		// renderSessionContext must not clear the signature — the message_start
		// handler owns this lifecycle and uses it to guard against clearing the
		// user's in-progress editor draft during an optimistic send (#783).
		expect(ctx.optimisticUserMessageSignature).toBe("hello\u00001");
	});
});
