import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";

import { getIrcHistorySemanticProjection } from "@gajae-code/coding-agent/modes/components/irc-history";
import { IRC_INLINE_RENDER_LIMITS } from "@gajae-code/coding-agent/modes/components/irc-observation";
import { UserMessageSelectorComponent } from "@gajae-code/coding-agent/modes/components/user-message-selector";
import { CommandController } from "@gajae-code/coding-agent/modes/controllers/command-controller";
import { EventController } from "@gajae-code/coding-agent/modes/controllers/event-controller";
import { SelectorController } from "@gajae-code/coding-agent/modes/controllers/selector-controller";
import { getWelcomeTranscriptReservedRows } from "@gajae-code/coding-agent/modes/interactive-mode";
import {
	IRC_OBSERVATION_LEDGER_MAX_RECORDS,
	IRC_OBSERVATION_LEDGER_MAX_SEEN_IDENTITIES,
	IrcObservationLedger,
} from "@gajae-code/coding-agent/modes/irc-observation-ledger";
import { setThemeInstance } from "@gajae-code/coding-agent/modes/theme/theme";
import type { InteractiveModeContext } from "@gajae-code/coding-agent/modes/types";
import { UiHelpers } from "@gajae-code/coding-agent/modes/utils/ui-helpers";
import * as titleGenerator from "@gajae-code/coding-agent/utils/title-generator";
import { Container, Text, visibleWidth } from "@gajae-code/tui";
import { createMainRootStub } from "./helpers/main-root-stub";
import { loadTestTheme } from "./helpers/test-theme";

async function dispatchAndSelectFork(ctx: InteractiveModeContext): Promise<void> {
	await new CommandController(ctx).handleForkCommand();
	const selector = ctx.editorContainer.children.find(child => child instanceof UserMessageSelectorComponent);
	if (!(selector instanceof UserMessageSelectorComponent)) throw new Error("Expected fork prompt selector");
	selector.getMessageList().handleInput("\r");
	for (let attempt = 0; attempt < 20; attempt++) {
		if (ctx.editorContainer.children.length === 1 && ctx.editorContainer.children[0] === ctx.editor) return;
		await Promise.resolve();
	}
	throw new Error("Timed out waiting for fork selection");
}

function createForkContext(branch: () => Promise<boolean>, committedFailure = false) {
	const chatContainer = new Container();
	const editor = new Text("", 0, 0);
	const editorContainer = new Container();
	editorContainer.addChild(editor);
	const ledger = new IrcObservationLedger();
	let sessionFile = "/tmp/sessions/parent.jsonl";
	vi.spyOn(titleGenerator, "setSessionTerminalTitle").mockImplementation(() => {});

	const ctx = {
		session: {
			isStreaming: false,
			getUserMessagesForBranching: () => [{ entryId: "selected-prompt", text: "selected prompt" }],
			branch: async () => {
				if (committedFailure) sessionFile = "/tmp/sessions/child.jsonl";
				const accepted = await branch();
				if (accepted) sessionFile = "/tmp/sessions/child.jsonl";
				return { selectedText: "selected prompt", cancelled: !accepted };
			},
			get sessionFile() {
				return sessionFile;
			},
		},
		sessionManager: {
			getSessionFile: () => sessionFile,
			getSessionId: () => sessionFile,
			getCwd: () => "/tmp",
			getLeafId: () => null,
			getBranch: () => [],
		},
		editor,
		editorContainer,
		isInitialized: true,
		loadingAnimation: undefined,
		statusContainer: { clear: vi.fn() },
		statusLine: { invalidate: vi.fn(), setSessionStartTime: vi.fn() },
		updateEditorTopBorder: vi.fn(),
		updateEditorBorderColor: vi.fn(),
		resetObserverRegistry: vi.fn(),
		reloadTodos: vi.fn(async () => {}),
		chatContainer,
		pendingTools: new Map<string, never>(),
		pendingBashComponents: [],
		pendingPythonComponents: [],
		bashComponent: undefined,
		pythonComponent: undefined,
		streamingComponent: undefined,
		hasPendingSubmission: () => false,
		hasActiveBtw: () => false,
		handleBtwEscape: vi.fn(),

		ircLedger: ledger,
		ui: { requestRender: vi.fn(), setFocus: vi.fn() },
		showStatus: vi.fn(),
		showError: vi.fn(),
		showWarning: vi.fn(),
		goalModeController: {
			enabled: false,
			paused: false,
			handleCommand: vi.fn(),
			cancelContinuation: vi.fn(),
			scheduleContinuation: vi.fn(),
		},
		captureIrcArrivalSnapshot: () => ({
			resolvedToggleKey: "Ctrl+I",
		}),
	} as unknown as InteractiveModeContext;
	const context = ctx as unknown as {
		editor: unknown;
		editorContainer: typeof editorContainer;
		ui: { setFocus(component: unknown): void; requestRender(): void };
		restoreComposer?: () => void;
		mainRoot?: unknown;
	};
	context.mainRoot = createMainRootStub({
		editor,
		editorContainer,
		ui: context.ui,
		getRestoreComposer: () => context.restoreComposer,
	});
	const selectorController = new SelectorController(ctx);
	ctx.showUserMessageSelector = () => selectorController.showUserMessageSelector();
	ctx.rebuildInitialMessages = vi.fn();
	const helpers = new UiHelpers(ctx);
	ctx.addLiveIrcObservationToChat = (message, arrival) => helpers.addLiveIrcObservationToChat(message, arrival);
	ctx.removeRenderedIrcInlineComponents = observationId => helpers.removeRenderedIrcInlineComponents(observationId);
	ctx.resetRenderedIrcInlineComponents = () => helpers.resetRenderedIrcInlineComponents();
	let controller: EventController;
	ctx.resetIrcSession = () => {
		ledger.reset({ retireCurrentSessionIdentities: true });
		controller.resetIrcSession();
		helpers.resetIrcHint();
	};
	controller = new EventController(ctx);
	return {
		ctx,
		helpers,
		chatContainer,
		ledger,
		controller,
	};
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

beforeAll(async () => {
	const theme = await loadTestTheme();
	setThemeInstance(theme);
});

describe("bounded IRC inline projection", () => {
	it("bounds oversized bodies in live and rebuilt transcript rows", () => {
		const chatContainer = new Container();
		const helpers = new UiHelpers({ chatContainer } as InteractiveModeContext);
		const message = {
			observationId: "inline-budget",
			kind: "incoming" as const,
			from: "peer",
			to: "you",
			text: "x".repeat(15 * 1_024 * 1_024),
			timestamp: 1,
		};
		const assertBounded = (lines: string[]): void => {
			expect(lines.length).toBeLessThanOrEqual(IRC_INLINE_RENDER_LIMITS.maxRows + 1);
			expect(lines.every(line => visibleWidth(line) <= 80)).toBe(true);
			const rendered = Bun.stripANSI(lines.join("\n"));
			expect(rendered).toContain("[IRC] peer → you");
			expect(rendered).toContain("… message elided …");
		};
		helpers.addLiveIrcObservationToChat(message, {
			resolvedToggleKey: null,
		});
		assertBounded(chatContainer.render(80));

		chatContainer.clear();
		helpers.addRebuiltIrcObservationToChat(message);
		assertBounded(chatContainer.render(80));
	});
});

const incoming = {
	observationId: "hint",
	kind: "incoming" as const,
	from: "peer",
	to: "you",
	text: "hello",
	timestamp: 0,
};
const eligibleArrival = {
	resolvedToggleKey: "Ctrl+I",
};

function transcriptIncludesHint(chatContainer: Container): boolean {
	return Bun.stripANSI(chatContainer.render(100).join("\n")).includes("opens Agent Hub: IRC");
}

describe("IRC lifecycle resets", () => {
	it("releases real IRC owners after a successful fork and rejects its delayed replay", async () => {
		vi.useFakeTimers({ now: 0 });
		const fixture = createForkContext(async () => true);
		const message = {
			role: "custom" as const,
			customType: "irc:incoming" as const,
			content: "before fork",
			display: true,
			attribution: "agent" as const,
			timestamp: 0,
			details: { observationId: "before-fork", from: "peer", to: "you", message: "before fork" },
		};

		await fixture.controller.handleEvent({ type: "irc_message", message });
		expect(fixture.ledger.getHistoryRecords()).toHaveLength(1);
		expect(fixture.chatContainer.children).toHaveLength(2);
		fixture.chatContainer.clear();
		fixture.helpers.renderSessionContext({ messages: [] } as never);
		expect(fixture.helpers.getRenderedIrcInlineComponents().has("before-fork")).toBe(true);
		for (let index = 0; index < IRC_OBSERVATION_LEDGER_MAX_RECORDS; index++) {
			fixture.ledger.observe({
				observationId: `fork-filler-${index}`,
				kind: "incoming",
				from: "peer",
				to: "you",
				text: "filler",
				timestamp: index + 1,
			});
		}
		expect(fixture.ledger.getHistoryRecords().some(record => record.observationId === "before-fork")).toBe(false);

		await dispatchAndSelectFork(fixture.ctx);
		expect(fixture.ledger.getHistoryRecords()).toEqual([]);
		expect(Bun.stripANSI(fixture.chatContainer.render(100).join("\n"))).not.toContain("before fork");
		expect(fixture.helpers.getRenderedIrcInlineComponents()).toEqual(new Map());
		const postForkChildCount = fixture.chatContainer.children.length;

		await fixture.controller.handleEvent({ type: "irc_message", message });
		expect(fixture.ledger.getHistoryRecords()).toEqual([]);
		expect(fixture.chatContainer.children).toHaveLength(postForkChildCount);
		expect(Bun.stripANSI(fixture.chatContainer.render(100).join("\n"))).not.toContain("before fork");

		await fixture.controller.handleEvent({
			type: "irc_message",
			message: {
				...message,
				content: "after fork",
				details: { ...message.details, observationId: "after-fork", message: "after fork" },
			},
		});
		expect(fixture.ledger.getHistoryRecords().map(record => record.observationId)).toEqual(["after-fork"]);
	});

	it("preserves real IRC ownership when a fork is cancelled or fails", async () => {
		const message = {
			role: "custom" as const,
			customType: "irc:incoming" as const,
			content: "still here",
			display: true,
			attribution: "agent" as const,
			timestamp: 0,
			details: { observationId: "still-here", from: "peer", to: "you", message: "still here" },
		};
		const cancelled = createForkContext(async () => false);
		await cancelled.controller.handleEvent({ type: "irc_message", message });
		await dispatchAndSelectFork(cancelled.ctx);
		expect(cancelled.ledger.getHistoryRecords()).toHaveLength(1);
		expect(cancelled.chatContainer.children).toHaveLength(2);

		const failed = createForkContext(async () => Promise.reject(new Error("disk failure")));
		await failed.controller.handleEvent({
			type: "irc_message",
			message: { ...message, details: { ...message.details, observationId: "failed" } },
		});
		await dispatchAndSelectFork(failed.ctx);
		expect(failed.ledger.getHistoryRecords()).toHaveLength(1);
		expect(failed.chatContainer.children).toHaveLength(2);
	});

	it("retires parent IRC ownership when a fork rejects after committing a child", async () => {
		const fixture = createForkContext(async () => {
			throw new Error("post-commit setup failed");
		}, true);
		const message = {
			role: "custom" as const,
			customType: "irc:incoming" as const,
			content: "parent-only message",
			display: true,
			attribution: "agent" as const,
			timestamp: 0,
			details: { observationId: "parent-only", from: "peer", to: "you", message: "parent-only message" },
		};
		await fixture.controller.handleEvent({ type: "irc_message", message });
		await dispatchAndSelectFork(fixture.ctx);
		expect(fixture.ledger.getHistoryRecords()).toEqual([]);
		expect(fixture.helpers.getRenderedIrcInlineComponents()).toEqual(new Map());
		expect(fixture.ctx.rebuildInitialMessages).toHaveBeenCalledWith("replace-identity");
		expect(fixture.ctx.showError).toHaveBeenCalledWith(
			"Fork created, but session setup failed: post-commit setup failed",
		);
		await fixture.controller.handleEvent({ type: "irc_message", message });
		expect(fixture.ledger.getHistoryRecords()).toEqual([]);
	});

	it("retains inline owners and history after ten seconds and suppresses duplicate delivery", async () => {
		vi.useFakeTimers({ now: 0 });
		const fixture = createForkContext(async () => true);
		const message = {
			role: "custom" as const,
			customType: "irc:incoming" as const,
			content: "persistent arrival",
			display: true,
			attribution: "agent" as const,
			timestamp: 0,
			details: { observationId: "persistent-notice", from: "peer", to: "you", message: "persistent arrival" },
		};
		await fixture.controller.handleEvent({ type: "irc_message", message });
		fixture.chatContainer.clear();
		fixture.helpers.renderSessionContext({ messages: [] } as never);

		vi.advanceTimersByTime(10_000);
		expect(fixture.ledger.getHistoryRecords().map(record => record.observationId)).toEqual(["persistent-notice"]);
		expect(fixture.helpers.getRenderedIrcInlineComponents().has("persistent-notice")).toBe(true);
		expect(fixture.chatContainer.children).toHaveLength(2);

		await fixture.controller.handleEvent({ type: "irc_message", message });
		expect(fixture.chatContainer.children).toHaveLength(2);
		expect(fixture.ledger.getHistoryRecords()).toHaveLength(1);
	});

	it("bounds the ledger by count with deterministic oldest-first eviction and insertion order", () => {
		const ledger = new IrcObservationLedger();
		for (let index = 0; index <= 10_000; index++) {
			ledger.observe({
				observationId: `count-${index}`,
				kind: "incoming",
				from: "peer",
				to: "you",
				text: "x",
				timestamp: index,
			});
		}

		const records = ledger.getHistoryRecords();
		expect(records).toHaveLength(10_000);
		expect(records[0]?.observationId).toBe("count-1");
		expect(records.at(-1)?.observationId).toBe("count-10000");
		expect(ledger.drainEvictedObservationIds()).toEqual(["count-0"]);
	});

	it("never resurrects an evicted identity after more than the retained-count window", () => {
		const ledger = new IrcObservationLedger();
		for (let index = 0; index <= 20_000; index++) {
			ledger.observe({
				observationId: `replay-${index}`,
				kind: "incoming",
				from: "peer",
				to: "you",
				text: "x",
				timestamp: index,
			});
		}

		expect(ledger.getRecord("replay-0")).toBeUndefined();
		expect(
			ledger.observe({
				observationId: "replay-0",
				kind: "incoming",
				from: "peer",
				to: "you",
				text: "resurrected",
				timestamp: 30_000,
			}),
		).toBeUndefined();
		expect(ledger.getHistoryRecords().some(record => record.text === "resurrected")).toBe(false);
	});

	it("keeps distinct lone-surrogate observation IDs distinct in replay suppression", () => {
		const ledger = new IrcObservationLedger();
		const first = ledger.observe({
			observationId: "\uD800",
			kind: "incoming",
			from: "peer",
			to: "you",
			text: "first",
			timestamp: 1,
		});
		const second = ledger.observe({
			observationId: "\uD801",
			kind: "incoming",
			from: "peer",
			to: "you",
			text: "second",
			timestamp: 2,
		});

		expect(first).toBeDefined();
		expect(second).toBeDefined();
		expect(ledger.getHistoryRecords().map(record => record.text)).toEqual(["first", "second"]);
	});

	it("fails closed after the bounded unique-identity capacity is exhausted", () => {
		const ledger = new IrcObservationLedger();
		for (let index = 0; index < 100_000; index++) {
			ledger.observe({
				observationId: `capacity-${index}`,
				kind: "incoming",
				from: "peer",
				to: "you",
				text: "x",
				timestamp: index,
			});
		}

		expect(
			ledger.observe({
				observationId: "capacity-overflow",
				kind: "incoming",
				from: "peer",
				to: "you",
				text: "new",
				timestamp: 100_000,
			}),
		).toBeUndefined();
		expect(ledger.getHistoryRecords().at(-1)?.observationId).toBe("capacity-99999");

		ledger.reset({ retireCurrentSessionIdentities: true });
		expect(
			ledger.observe({
				observationId: "capacity-0",
				kind: "incoming",
				from: "peer",
				to: "you",
				text: "old",
				timestamp: 0,
			}),
		).toBeUndefined();
		expect(
			ledger.observe({
				observationId: "capacity-current-session",
				kind: "incoming",
				from: "peer",
				to: "you",
				text: "current",
				timestamp: 100_001,
			}),
		).toBeDefined();
		ledger.reset({ retireCurrentSessionIdentities: true });
		expect(
			ledger.observe({
				observationId: "capacity-0",
				kind: "incoming",
				from: "peer",
				to: "you",
				text: "rolled",
				timestamp: 0,
			}),
		).toBeDefined();
		expect(
			ledger.observe({
				observationId: `capacity-${IRC_OBSERVATION_LEDGER_MAX_SEEN_IDENTITIES - 1}`,
				kind: "incoming",
				from: "peer",
				to: "you",
				text: "recent",
				timestamp: 100_002,
			}),
		).toBeUndefined();
		ledger.reset();
		expect(
			ledger.observe({
				observationId: "capacity-recovered",
				kind: "incoming",
				from: "peer",
				to: "you",
				text: "recovered",
				timestamp: 100_003,
			}),
		).toBeDefined();
	});

	it("bounds the ledger by retained UTF-8 payload bytes with deterministic eviction", () => {
		const ledger = new IrcObservationLedger();
		const payload = "b".repeat(9 * 1024 * 1024);
		ledger.observe({
			observationId: "bytes-first",
			kind: "incoming",
			from: "peer",
			to: "you",
			text: payload,
			timestamp: 0,
		});
		ledger.observe({
			observationId: "bytes-second",
			kind: "incoming",
			from: "peer",
			to: "you",
			text: payload,
			timestamp: 1,
		});

		expect(ledger.getHistoryRecords().map(record => record.observationId)).toEqual(["bytes-second"]);
		expect(ledger.drainEvictedObservationIds()).toEqual(["bytes-first"]);
	});

	it("rejects oversized payloads without retaining their bytes and preserves first-arrival duplicates", () => {
		const ledger = new IrcObservationLedger();
		const oversizedText = "oversized-original-payload".repeat(1024 * 1024);
		expect(
			ledger.observe({
				observationId: "oversized",
				kind: "incoming",
				from: "peer",
				to: "you",
				text: oversizedText,
				timestamp: 0,
			}),
		).toBeUndefined();
		expect(ledger.getHistoryRecords()).toEqual([]);
		expect(JSON.stringify(ledger.getHistoryRecords())).not.toContain("oversized-original-payload");

		const first = ledger.observe({
			observationId: "duplicate",
			kind: "incoming",
			from: "first",
			to: "you",
			text: "first",
			timestamp: 1,
		});
		const duplicate = ledger.observe({
			observationId: "duplicate",
			kind: "incoming",
			from: "second",
			to: "you",
			text: "second",
			timestamp: 2,
		});
		expect(duplicate).toBe(first);
		expect(ledger.getHistoryRecords().map(record => [record.observationId, record.from, record.text])).toEqual([
			["duplicate", "first", "first"],
		]);
	});

	it("re-arms the live-only Hub hint after a successful fork reset", async () => {
		const { ctx, helpers, chatContainer } = createForkContext(async () => true);
		helpers.addLiveIrcObservationToChat(incoming, eligibleArrival);
		expect(transcriptIncludesHint(chatContainer)).toBe(true);

		await dispatchAndSelectFork(ctx);
		chatContainer.clear();
		helpers.addLiveIrcObservationToChat({ ...incoming, observationId: "hint-after-fork" }, eligibleArrival);
		expect(transcriptIncludesHint(chatContainer)).toBe(true);
	});

	it("reserves welcome rows from the transcript instead of the IRC history projection", () => {
		const transcript = new Container();
		transcript.addChild(new Text("transcript\nrow"));
		const transcriptReservation = getWelcomeTranscriptReservedRows(transcript, 80);
		const ledger = new IrcObservationLedger();
		for (let index = 0; index < 50; index++) {
			ledger.observe({
				observationId: `backlog-${index}`,
				kind: "incoming",
				from: "peer",
				to: "you",
				text: "one\ntwo",
				timestamp: index,
			});
		}
		const history = getIrcHistorySemanticProjection(ledger, 80);

		expect(history.lines.length).toBeGreaterThan(transcriptReservation);
		expect(getWelcomeTranscriptReservedRows(transcript, 80)).toBe(transcriptReservation);
	});
});
