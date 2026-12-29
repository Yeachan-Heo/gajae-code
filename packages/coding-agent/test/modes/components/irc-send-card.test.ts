import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentTool } from "@gajae-code/agent-core";
import { type Component, Container, TUI } from "@gajae-code/tui";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal";
import { resetSettingsForTest, Settings } from "../../../src/config/settings";
import { buildIrcObservationComponents } from "../../../src/modes/components/irc-observation";
import { resolveIrcToolCardPresentation } from "../../../src/modes/components/irc-send-card";
import { ToolExecutionComponent } from "../../../src/modes/components/tool-execution";
import { buildTranscriptComponents } from "../../../src/modes/components/transcript-components";
import { EventController } from "../../../src/modes/controllers/event-controller";
import { IrcObservationLedger } from "../../../src/modes/irc-observation-ledger";
import { IrcObservationPresence } from "../../../src/modes/irc-observation-presence";
import { initTheme } from "../../../src/modes/theme/theme";
import type { InteractiveModeContext } from "../../../src/modes/types";
import { parseIrcMessage } from "../../../src/modes/utils/irc-message";
import { UiHelpers } from "../../../src/modes/utils/ui-helpers";
import type { SessionContext } from "../../../src/session/session-manager";

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd: process.cwd() });
	await initTheme(false, undefined, undefined, "red-claw", "blue-crab");
});

afterEach(() => {
	resetSettingsForTest();
	vi.restoreAllMocks();
});

const ircTool = { name: "irc", label: "IRC" } as unknown as AgentTool;
const fakeUi = { requestRender: () => {}, getLiveTranscriptRowBudget: () => 2048 };

function plain(lines: readonly string[]): string[] {
	return lines.map(line => Bun.stripANSI(line).trimEnd());
}

function makeTool(
	presence: IrcObservationPresence,
	toolCallId: string,
	args: Record<string, unknown>,
	extra: { onVisibleTranscriptMutation?: () => void; ircSendLive?: boolean } = {},
): ToolExecutionComponent {
	return new ToolExecutionComponent(
		"irc",
		args,
		{ ircObservationPresence: presence, ...extra },
		ircTool,
		fakeUi,
		"/tmp",
		toolCallId,
	);
}

function successResult(
	overrides: Partial<{
		to: string;
		delivered: string[];
		replies: Array<{ from: string; text: string }>;
		failed: Array<{ id: string; error: string }>;
		notFound: string[];
		observations: Array<{ target: string; incomingObservationId: string; replyObservationId?: string }>;
		isError: boolean;
	}> = {},
) {
	return {
		content: [{ type: "text", text: "Delivered to 1 peer(s): peer" }],
		details: {
			op: "send" as const,
			from: "0-Main",
			to: overrides.to ?? "peer",
			delivered: overrides.delivered ?? ["peer"],
			...(overrides.replies ? { replies: overrides.replies } : {}),
			...(overrides.failed ? { failed: overrides.failed } : {}),
			...(overrides.notFound ? { notFound: overrides.notFound } : {}),
			...(overrides.observations
				? { observations: overrides.observations }
				: { observations: [{ target: "peer", incomingObservationId: "obs-in" }] }),
		},
		...(overrides.isError ? { isError: true } : {}),
	};
}

describe("irc send card presentation", () => {
	it("hides a single successful send only when its observation blocks are present", () => {
		const presence = new IrcObservationPresence();
		const tool = makeTool(presence, "call-single", {
			op: "send",
			to: "peer",
			message: "private body",
		});
		// Pending send before any observation still shows a full in-progress card.
		expect(plain(tool.render(80)).join("\n")).toContain("private body");
		presence.markPresent("obs-in", "call-single");
		// With the observation block visible, the waiting row is compact and drops the body.
		const compact = plain(tool.render(80)).join("\n");
		expect(compact).toContain("IRC → peer");
		expect(compact).toContain("awaiting reply");
		expect(compact).not.toContain("private body");

		tool.updateResult(
			successResult({
				replies: [{ from: "peer", text: "answer" }],
				observations: [{ target: "peer", incomingObservationId: "obs-in", replyObservationId: "obs-reply" }],
			}),
			false,
			"call-single",
		);
		expect(plain(tool.render(80)).join("\n")).toContain("private body");
		presence.markPresent("obs-reply", "call-single");
		expect(tool.render(80)).toEqual([]);
	});

	it("keeps a compact progress row for a long awaitReply and hides on completion", () => {
		const presence = new IrcObservationPresence();
		const tool = makeTool(presence, "call-await", {
			op: "send",
			to: "peer",
			message: "question",
			awaitReply: true,
		});
		tool.updateResult(
			{
				content: [{ type: "text", text: "Delivered to 1 peer(s): peer" }],
				details: {
					op: "send",
					from: "0-Main",
					to: "peer",
					delivered: ["peer"],
					replies: [{ from: "peer", text: "answer" }],
					observations: [{ target: "peer", incomingObservationId: "obs-in", replyObservationId: "obs-reply" }],
				},
			},
			true,
			"call-await",
		);
		expect(plain(tool.render(80)).join("\n")).toContain("question");
		presence.markPresent("obs-in", "call-await");
		const waiting = plain(tool.render(80)).join("\n");
		expect(waiting).toContain("awaiting reply");
		expect(waiting).not.toContain("question");
		presence.markPresent("obs-reply", "call-await");
		tool.updateResult(
			{
				content: [{ type: "text", text: "Delivered to 1 peer(s): peer" }],
				details: {
					op: "send",
					from: "0-Main",
					to: "peer",
					delivered: ["peer"],
					replies: [{ from: "peer", text: "answer" }],
					observations: [{ target: "peer", incomingObservationId: "obs-in", replyObservationId: "obs-reply" }],
				},
			},
			false,
			"call-await",
		);
		expect(tool.render(80)).toEqual([]);
	});

	it("hides a fully delivered broadcast and keeps partial failures visible", () => {
		const presence = new IrcObservationPresence();
		const broadcast = makeTool(presence, "call-broadcast", { op: "send", to: "all", message: "hello all" });
		const links = [
			{ target: "A", incomingObservationId: "obs-a" },
			{ target: "B", incomingObservationId: "obs-b" },
		];
		presence.markPresent("obs-a", "call-broadcast");
		presence.markPresent("obs-b", "call-broadcast");
		broadcast.updateResult(
			{
				content: [{ type: "text", text: "Delivered to 2 peer(s): A, B" }],
				details: { op: "send", from: "0-Main", to: "all", delivered: ["A", "B"], observations: links },
			},
			false,
			"call-broadcast",
		);
		expect(broadcast.render(80)).toEqual([]);

		const partial = makeTool(presence, "call-partial", { op: "send", to: "all", message: "hello all" });
		partial.updateResult(
			{
				content: [{ type: "text", text: "Delivered to 1 peer(s): A\n## Failed\n- B: timed out" }],
				details: {
					op: "send",
					from: "0-Main",
					to: "all",
					delivered: ["A"],
					failed: [{ id: "B", error: "timed out" }],
					observations: [{ target: "A", incomingObservationId: "obs-a" }],
				},
			},
			false,
			"call-partial",
		);
		expect(plain(partial.render(80)).join("\n")).toContain("timed out");
	});

	it("keeps cards for unknown peers, aborts, errors, and list", () => {
		const presence = new IrcObservationPresence();
		const unknown = makeTool(presence, "call-unknown", { op: "send", to: "ghost", message: "hi" });
		unknown.updateResult(
			{
				content: [
					{ type: "text", text: "No recipients received the message.\nUnknown / unavailable peers: ghost" },
				],
				details: { op: "send", from: "0-Main", to: "ghost", delivered: [], notFound: ["ghost"] },
			},
			false,
			"call-unknown",
		);
		expect(plain(unknown.render(80)).join("\n")).toContain("ghost");

		const aborted = makeTool(presence, "call-abort", { op: "send", to: "peer", message: "hi" });
		aborted.updateResult(
			{
				content: [{ type: "text", text: "No recipients received the message.\n## Failed\n- peer: aborted" }],
				details: {
					op: "send",
					from: "0-Main",
					to: "peer",
					delivered: [],
					failed: [{ id: "peer", error: "aborted" }],
				},
			},
			false,
			"call-abort",
		);
		expect(plain(aborted.render(80)).join("\n")).toContain("aborted");

		const errored = makeTool(presence, "call-error", { op: "send", to: "peer", message: "hi" });
		errored.updateResult(successResult({ isError: true }), false, "call-error");
		const erroredCard = plain(errored.render(80));
		expect(erroredCard.length).toBeGreaterThan(0);
		expect(erroredCard.join("\n")).toContain("IRC");
		expect(erroredCard.join("\n")).toContain("Delivered to 1 peer(s): peer");

		const list = makeTool(presence, "call-list", { op: "list" });
		list.updateResult(
			{
				content: [{ type: "text", text: "1 peer(s):\n- peer" }],
				details: { op: "list", from: "0-Main", peers: [], channels: ["all", "peer"] },
			},
			false,
			"call-list",
		);
		expect(plain(list.render(80)).join("\n")).toContain("peer");
	});

	it("links parallel sends only to their own observations and reacts to late arrival", () => {
		const presence = new IrcObservationPresence();
		const first = makeTool(presence, "call-a", { op: "send", to: "A", message: "to a" });
		const second = makeTool(presence, "call-b", { op: "send", to: "B", message: "to b" });
		first.updateResult(
			{
				content: [{ type: "text", text: "Delivered to 1 peer(s): A" }],
				details: {
					op: "send",
					from: "0-Main",
					to: "A",
					delivered: ["A"],
					observations: [{ target: "A", incomingObservationId: "obs-a" }],
				},
			},
			false,
			"call-a",
		);
		second.updateResult(
			{
				content: [{ type: "text", text: "Delivered to 1 peer(s): B" }],
				details: {
					op: "send",
					from: "0-Main",
					to: "B",
					delivered: ["B"],
					observations: [{ target: "B", incomingObservationId: "obs-b" }],
				},
			},
			false,
			"call-b",
		);
		expect(plain(first.render(80)).join("\n")).toContain("to a");
		expect(plain(second.render(80)).join("\n")).toContain("to b");

		presence.markPresent("obs-a");
		expect(first.render(80)).toEqual([]);
		expect(plain(second.render(80)).join("\n")).toContain("to b");
		presence.markPresent("obs-b");
		expect(second.render(80)).toEqual([]);

		// Eviction or rebuild that drops the block must bring the card back.
		presence.markAbsent("obs-a");
		expect(plain(first.render(80)).join("\n")).toContain("to a");
		presence.markPresent("obs-a");
		expect(first.render(80)).toEqual([]);
	});

	it("keeps replies visible until their own block exists and stays hidden when expanded", () => {
		const presence = new IrcObservationPresence();
		const tool = makeTool(presence, "call-expanded", { op: "send", to: "peer", message: "question" });
		tool.setExpanded(true);
		tool.updateResult(
			{
				content: [{ type: "text", text: "Delivered to 1 peer(s): peer\n\n## Replies\n### peer\nanswer" }],
				details: {
					op: "send",
					from: "0-Main",
					to: "peer",
					delivered: ["peer"],
					replies: [{ from: "peer", text: "answer" }],
					observations: [{ target: "peer", incomingObservationId: "obs-in", replyObservationId: "obs-reply" }],
				},
			},
			false,
			"call-expanded",
		);
		presence.markPresent("obs-in");
		expect(plain(tool.render(100)).join("\n")).toContain("answer");
		presence.markPresent("obs-reply");
		expect(tool.render(100)).toEqual([]);
	});

	it("links a live pending send to its relay observation and hides on completion", async () => {
		const presence = new IrcObservationPresence();
		const chatContainer = new Container();
		const ledger = new IrcObservationLedger();
		const ctx = {
			isInitialized: true,
			statusLine: { invalidate: vi.fn() },
			updateEditorTopBorder: vi.fn(),
			ui: { requestRender: vi.fn(), terminal: { columns: 100 } },
			chatContainer,
			ircLedger: ledger,
			ircObservationPresence: presence,
			sessionManager: { getLeafId: () => "anchor", getBranch: () => [{ id: "anchor" }], getCwd: () => "/tmp" },
			session: { getToolByName: () => ircTool },
			pendingTools: new Map(),
			captureIrcArrivalSnapshot: () => ({ resolvedToggleKey: "Undefined" }),
			recordVisibleTranscriptMutation: vi.fn(),
		} as unknown as InteractiveModeContext;
		const helpers = new UiHelpers(ctx);
		ctx.removeRenderedIrcInlineComponents = id => helpers.removeRenderedIrcInlineComponents(id);
		ctx.resetRenderedIrcInlineComponents = () => helpers.resetRenderedIrcInlineComponents();
		ctx.addLiveIrcObservationToChat = (item, snapshot) => helpers.addLiveIrcObservationToChat(item, snapshot);
		const controller = new EventController(ctx);

		await controller.handleEvent({
			type: "tool_execution_start",
			toolCallId: "call-live",
			toolName: "irc",
			args: { op: "send", to: "peer", message: "live body", awaitReply: false },
		} as never);
		expect(transcript(chatContainer)).toContain("live body");

		await controller.handleEvent({
			type: "irc_message",
			message: {
				role: "custom",
				customType: "irc:relay",
				content: "[IRC 0-Main → peer]\n\nlive body",
				display: true,
				details: {
					observationId: "obs-live",
					from: "0-Main",
					to: "peer",
					body: "live body",
					toolCallId: "call-live",
				},
				attribution: "agent",
				timestamp: 1,
			},
		} as never);
		const pending = transcript(chatContainer);
		expect(pending).toContain("IRC → peer");
		expect(pending.match(/live body/g) ?? []).toHaveLength(1);

		await controller.handleEvent({
			type: "tool_execution_end",
			toolCallId: "call-live",
			toolName: "irc",
			result: {
				content: [{ type: "text", text: "Delivered to 1 peer(s): peer" }],
				details: {
					op: "send",
					from: "0-Main",
					to: "peer",
					delivered: ["peer"],
					observations: [{ target: "peer", incomingObservationId: "obs-live" }],
				},
			},
			isError: false,
		} as never);
		const completed = transcript(chatContainer);
		expect(completed).toContain("[IRC] 0-Main → peer");
		expect(completed.match(/live body/g) ?? []).toHaveLength(1);
		expect(completed).not.toContain("Delivered to 1 peer");
	});

	it("reads the send tool link from IRC observation details", () => {
		const parsed = parseIrcMessage({
			role: "custom",
			customType: "irc:incoming",
			content: "[IRC 0-Main → peer]",
			display: true,
			details: {
				observationId: "obs-linked",
				from: "0-Main",
				to: "peer",
				body: "hello",
				kind: "relay",
				toolCallId: "call-linked",
			},
		} as never);
		expect(parsed?.observationId).toBe("obs-linked");
		expect(parsed?.toolCallId).toBe("call-linked");
	});

	it("resolves pure presentation for missing links without guessing by text", () => {
		const presence = new IrcObservationPresence();
		const args = { op: "send", to: "peer", message: "hello" };
		expect(
			resolveIrcToolCardPresentation({
				toolCallId: "call-1",
				args,
				result: {
					details: {
						op: "send",
						from: "0-Main",
						to: "peer",
						delivered: ["peer"],
					},
				},
				isPartial: false,
				presence,
			}),
		).toEqual({ kind: "full" });
		presence.markPresent("obs-in", "call-1");
		expect(
			resolveIrcToolCardPresentation({
				toolCallId: "call-1",
				args,
				isPartial: true,
				presence,
			}),
		).toMatchObject({ kind: "compact", recipient: "peer", phase: "awaiting-reply" });
	});
});

// --- rebuild / scrollback tests -------------------------------------------------

function makeRebuildContext(presence: IrcObservationPresence, branchEntryIds: string[] = []) {
	const chatContainer = new Container();
	const ledger = new IrcObservationLedger();
	const mockSessionManager = { getBranch: () => branchEntryIds.map(id => ({ id })), getLeafId: () => null };
	const ctx = {
		chatContainer,
		pendingTools: new Map(),
		pendingBashComponents: [],
		pendingPythonComponents: [],
		ircLedger: ledger,
		ircObservationPresence: presence,
		ui: { requestRender: vi.fn() },
		session: {},
		sessionManager: mockSessionManager,
	} as unknown as InteractiveModeContext;
	const helpers = new UiHelpers(ctx);
	ctx.removeRenderedIrcInlineComponents = id => helpers.removeRenderedIrcInlineComponents(id);
	ctx.resetRenderedIrcInlineComponents = () => helpers.resetRenderedIrcInlineComponents();
	ctx.addMessageToChat = message => helpers.addMessageToChat(message);
	ctx.getUserMessageText = message => helpers.getUserMessageText(message);
	return { ledger, helpers, chatContainer, mockSessionManager };
}

function sendExchangeMessages() {
	return {
		messages: [
			{
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call-send",
						name: "irc",
						arguments: { op: "send", to: "peer", message: "hello" },
					},
				],
				api: "unknown",
				provider: "unknown",
				model: "",
				timestamp: 1,
				stopReason: "toolUse",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			{
				role: "toolResult",
				toolCallId: "call-send",
				toolName: "irc",
				content: [{ type: "text", text: "Delivered to 1 peer(s): peer" }],
				details: {
					op: "send",
					from: "0-Main",
					to: "peer",
					delivered: ["peer"],
					observations: [{ target: "peer", incomingObservationId: "obs-in" }],
				},
				timestamp: 2,
			},
		],
	} as unknown as SessionContext;
}

function transcript(container: Container): string {
	return Bun.stripANSI(container.render(100).join("\n"));
}

describe("irc send card rebuild behavior", () => {
	it("suppresses the card after compaction rebuild when the observation remains rendered", () => {
		const presence = new IrcObservationPresence();
		const { ledger, helpers, chatContainer } = makeRebuildContext(presence);
		ledger.observe({
			observationId: "obs-in",
			kind: "relay",
			from: "0-Main",
			to: "peer",
			text: "hello",
			timestamp: 0,
		});
		for (let rebuild = 0; rebuild < 2; rebuild++) {
			chatContainer.clear();
			helpers.renderSessionContext(sendExchangeMessages());
			const text = transcript(chatContainer);
			expect(text).toContain("[IRC] 0-Main → peer");
			expect(text.match(/hello/g)).toHaveLength(1);
			expect(text).not.toContain("Delivered to 1 peer");
		}
	});

	it("keeps the card after resume when the relay observation was never persisted", () => {
		const presence = new IrcObservationPresence();
		const { helpers, chatContainer } = makeRebuildContext(presence);
		helpers.renderSessionContext(sendExchangeMessages());
		const text = transcript(chatContainer);
		expect(text).toContain("Delivered to 1 peer");
		expect(text).toContain("hello");
	});

	it("re-shows the card when a branch switch drops the matching observation", () => {
		const presence = new IrcObservationPresence();
		const { ledger, helpers, chatContainer, mockSessionManager } = makeRebuildContext(presence, ["branch-a"]);
		ledger.observe(
			{
				observationId: "obs-in",
				kind: "relay",
				from: "0-Main",
				to: "peer",
				text: "hello",
				timestamp: 0,
			},
			"branch-a",
		);
		helpers.renderSessionContext(sendExchangeMessages());
		expect(transcript(chatContainer)).not.toContain("Delivered to 1 peer");
		mockSessionManager.getBranch = () => [{ id: "branch-b" }];
		chatContainer.clear();
		helpers.renderSessionContext(sendExchangeMessages());
		expect(transcript(chatContainer)).toContain("Delivered to 1 peer");
	});
});

describe("Agent Hub transcript renderer", () => {
	it("uses transcript-local observation presence to hide a send card when its block exists", () => {
		const sendMessages = [
			{
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call-hub",
						name: "irc",
						arguments: { op: "send", to: "peer", message: "hub body" },
					},
				],
				api: "unknown",
				provider: "unknown",
				model: "",
				timestamp: 1,
				stopReason: "toolUse",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			{
				role: "custom",
				customType: "irc:relay",
				content: "[IRC 0-Main → peer]\n\nhub body",
				display: true,
				details: { observationId: "obs-hub", from: "0-Main", to: "peer", body: "hub body" },
				attribution: "agent",
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "call-hub",
				toolName: "irc",
				content: [{ type: "text", text: "Delivered to 1 peer(s): peer" }],
				details: {
					op: "send",
					from: "0-Main",
					to: "peer",
					delivered: ["peer"],
					observations: [{ target: "peer", incomingObservationId: "obs-hub" }],
				},
				timestamp: 3,
			},
		] as unknown[];
		const host = {
			cwd: "/tmp",
			hideThinkingBlock: false,
			toolOutputExpanded: false,
			showImages: false,
			readToolResultPreview: false,
			ui: { requestRender: () => {} },
			getToolByName: () => ircTool,
			settings: { get: () => undefined },
		};
		const built = buildTranscriptComponents(sendMessages as never, host as never, { history: true });
		const text = Bun.stripANSI(
			built.blocks.flatMap(block => block.components.flatMap(c => c.render(100))).join("\n"),
		);
		expect(text).toContain("hub body");
		expect(text).not.toContain("Delivered to 1 peer");
	});
});

function fixed(lines: string[]): Component {
	return { render: () => lines, invalidate() {} };
}

async function renderFrame(tui: TUI, terminal: VirtualTerminal, rounds = 2): Promise<void> {
	for (let index = 0; index < rounds; index++) {
		tui.requestRender();
		await terminal.waitForRender();
	}
}

describe("irc send card TUI lifecycle", () => {
	it("removes the pending card on completion without gaps or duplicates", async () => {
		const terminal = new VirtualTerminal(80, 24, { isProcessTerminal: true });
		const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
		const presence = new IrcObservationPresence();
		let revision = 0n;
		const bump = () => tui.setViewportOutputSource({ identity: "irc-send-test", revision: ++revision });
		const chat = new Container();
		const history = Array.from({ length: 36 }, (_, index) => `history-${index}`);
		chat.addChild(fixed(history));
		const footer = fixed(["editor", "footer"]);
		tui.addChild(chat);
		tui.addChild(footer);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportAnchorComponent(chat);
		tui.setViewportOutputSource({ identity: "irc-send-test", revision });
		const observation = buildIrcObservationComponents({
			observationId: "obs-in",
			kind: "relay",
			from: "0-Main",
			to: "peer",
			text: "sent body",
			timestamp: 0,
			toolCallId: "call-tui",
		});
		const tool = makeTool(
			presence,
			"call-tui",
			{ op: "send", to: "peer", message: "sent body" },
			{
				onVisibleTranscriptMutation: bump,
				ircSendLive: true,
			},
		);
		try {
			tui.start();
			await terminal.waitForRender();
			chat.addChild(tool);
			await renderFrame(tui, terminal);
			for (const component of observation) chat.addChild(component);
			presence.markPresent("obs-in", "call-tui");
			await renderFrame(tui, terminal);
			const pendingViewport = plain(terminal.getViewport()).join("\n");
			expect(pendingViewport).toContain("IRC → peer");
			expect(pendingViewport).toContain("awaiting reply");
			expect(pendingViewport.match(/sent body/g) ?? []).toHaveLength(1);
			const pendingLines = pendingViewport.split("\n");
			const compactIndex = pendingLines.findIndex(line => line.includes("IRC → peer"));
			expect(compactIndex).toBeGreaterThan(0);
			expect(pendingLines[compactIndex - 1]).toContain("sent body");

			tool.updateResult(
				{
					content: [{ type: "text", text: "Delivered to 1 peer(s): peer" }],
					details: {
						op: "send",
						from: "0-Main",
						to: "peer",
						delivered: ["peer"],
						observations: [{ target: "peer", incomingObservationId: "obs-in" }],
					},
				},
				false,
				"call-tui",
			);
			await renderFrame(tui, terminal, 3);

			const observationLines = plain(observation.flatMap(component => component.render(80)));
			const expected = [...history, ...observationLines, "editor", "footer"];
			if (process.env.DEBUG_IRC_TEST) {
				await Bun.write(
					"/tmp/irc-debug-view.json",
					JSON.stringify(
						{
							view: plain(terminal.getViewport()),
							scroll: plain(terminal.getScrollBuffer()),
							expected,
							chat: plain(chat.render(80)),
							tool: plain(tool.render(80)),
						},
						null,
						2,
					),
				);
			}

			expect(plain(terminal.getViewport())).toEqual(expected.slice(-24));
			const full = plain(terminal.getScrollBuffer());
			expect(full.slice(0, -24)).toEqual(expected.slice(0, -24));
			expect(full.join("\n")).not.toContain("IRC → peer");
			expect(full.join("\n").match(/sent body/g) ?? []).toHaveLength(1);
			expect(full.join("\n")).not.toContain("Delivered to 1 peer");

			const redraws = tui.fullRedraws;
			await renderFrame(tui, terminal);
			expect(tui.fullRedraws).toBe(redraws);
		} finally {
			tool.dispose();
			tui.stop();
		}
	});

	it("removes a late-hidden card that already scrolled offscreen without gaps or stale scrollback", async () => {
		const terminal = new VirtualTerminal(80, 24, { isProcessTerminal: true });
		const tui = new TUI(terminal, undefined, { widthSettleMs: 0 });
		const presence = new IrcObservationPresence();
		let revision = 0n;
		const bump = () => tui.setViewportOutputSource({ identity: "irc-send-test", revision: ++revision });
		const chat = new Container();
		const before = Array.from({ length: 30 }, (_, index) => `before-${index}`);
		const after = Array.from({ length: 40 }, (_, index) => `after-${index}`);
		chat.addChild(fixed(before));
		const tool = makeTool(
			presence,
			"call-late",
			{ op: "send", to: "peer", message: "late body" },
			{
				onVisibleTranscriptMutation: bump,
				ircSendLive: true,
			},
		);
		chat.addChild(tool);
		const footer = fixed(["editor", "footer"]);
		tui.addChild(chat);
		tui.addChild(footer);
		tui.setBottomPinnedComponent(footer);
		tui.setViewportAnchorComponent(chat);
		tui.setViewportOutputSource({ identity: "irc-send-test", revision });
		try {
			tui.start();
			await terminal.waitForRender();
			tool.updateResult(
				{
					content: [{ type: "text", text: "Delivered to 1 peer(s): peer" }],
					details: {
						op: "send",
						from: "0-Main",
						to: "peer",
						delivered: ["peer"],
						observations: [{ target: "peer", incomingObservationId: "obs-late" }],
					},
				},
				false,
				"call-late",
			);
			await renderFrame(tui, terminal, 3);
			chat.addChild(fixed(after));
			bump();
			await renderFrame(tui, terminal, 3);
			expect(plain(terminal.getViewport()).join("\n")).not.toContain("late body");

			const observation = buildIrcObservationComponents({
				observationId: "obs-late",
				kind: "relay",
				from: "0-Main",
				to: "peer",
				text: "late body",
				timestamp: 0,
				toolCallId: "call-late",
			});
			for (const component of observation) chat.addChild(component);
			presence.markPresent("obs-late", "call-late");
			await renderFrame(tui, terminal, 3);

			const observationLines = plain(observation.flatMap(component => component.render(80)));
			const expected = [...before, ...after, ...observationLines, "editor", "footer"];
			if (process.env.DEBUG_IRC_TEST) {
				await Bun.write(
					"/tmp/irc-debug2.json",
					JSON.stringify(
						{
							view: plain(terminal.getViewport()),
							scroll: plain(terminal.getScrollBuffer()),
							expected,
							chat: plain(chat.render(80)),
							tool: plain(tool.render(80)),
						},
						null,
						2,
					),
				);
			}
			expect(plain(terminal.getViewport())).toEqual(expected.slice(-24));
			const full = plain(terminal.getScrollBuffer());
			expect(full.slice(0, -24)).toEqual(expected.slice(0, -24));
			expect(full.join("\n")).not.toContain("IRC → peer");
			expect(full.join("\n").match(/late body/g) ?? []).toHaveLength(1);
			expect(full.join("\n")).not.toContain("Delivered to 1 peer");
		} finally {
			tool.dispose();
			tui.stop();
		}
	});
});
