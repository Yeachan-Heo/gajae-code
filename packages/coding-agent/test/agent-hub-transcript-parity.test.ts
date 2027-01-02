import { beforeAll, describe, expect, test } from "bun:test";
import * as fsAsync from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@gajae-code/agent-core";
import { Container, ImageProtocol, setTerminalImageProtocol, TERMINAL, visibleWidth } from "@gajae-code/tui";
import { Settings } from "../src/config/settings";
import { ReadToolGroupComponent } from "../src/modes/components/read-tool-group";
import { SessionObserverOverlayComponent } from "../src/modes/components/session-observer-overlay";
import { buildTranscriptComponents, type TranscriptRenderHost } from "../src/modes/components/transcript-components";
import { IrcObservationLedger } from "../src/modes/irc-observation-ledger";
import type { ObservableSession, SessionObserverRegistry } from "../src/modes/session-observer-registry";
import { initTheme } from "../src/modes/theme/theme";
import type { InteractiveModeContext } from "../src/modes/types";
import { parseIrcMessage } from "../src/modes/utils/irc-message";
import { UiHelpers } from "../src/modes/utils/ui-helpers";
import type { SessionContext } from "../src/session/session-manager";

beforeAll(async () => {
	initTheme();
	await Settings.init({ inMemory: true });
});

const usage = {
	input: 12,
	output: 8,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 20,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(id: string, content: unknown[], stopReason: "toolUse" | "stop" = "toolUse"): AgentMessage {
	return {
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "openai",
		model: "test-model",
		usage,
		stopReason,
		timestamp: id.length,
	} as unknown as AgentMessage;
}

function toolResult(id: string, callId: string, toolName: string, text: string, details?: unknown): AgentMessage {
	return {
		role: "toolResult",
		toolCallId: callId,
		toolName,
		content: [{ type: "text", text }],
		details,
		isError: false,
		timestamp: id.length,
	} as unknown as AgentMessage;
}

const parityMessages: AgentMessage[] = [
	{
		role: "user",
		content:
			"한국어 검토 및 日本語レビュー와中文检查을 위한 긴 문장을 확인합니다. " +
			"LongSentence ".repeat(18) +
			"TAIL_MARKER",
		timestamp: 1,
	} as unknown as AgentMessage,
	assistant("assistant-main", [
		{ type: "thinking", thinking: "**Reporting the gap**\n\nNeed to compare rendered rows." },
		{
			type: "text",
			text: "# Heading\n\nParagraph with **bold**, `inline`, and [link](https://example.com).\n\n- item one\n- item two\n\n| col | value |\n| --- | --- |\n| a | b |\n\n```ts\nconst x = 1;\n```",
		},
		{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "src/alpha.ts" } },
		{ type: "toolCall", id: "read-2", name: "read", arguments: { path: "src/beta.ts" } },
		{ type: "toolCall", id: "bash-1", name: "bash", arguments: { command: "echo hello" } },
		{
			type: "toolCall",
			id: "yield-1",
			name: "yield",
			arguments: { data: { summary: "RAW_YIELD_KEY_TEXT" }, status: "success" },
		},
		{
			type: "toolCall",
			id: "finding-1",
			name: "report_finding",
			arguments: {
				title: "RAW_FINDING_KEY_TEXT",
				body: "details",
				priority: "P1",
				confidence: 0.9,
				file_path: "src/alpha.ts",
				line_start: 1,
				line_end: 2,
			},
		},
	]),
	toolResult("res-read-1", "read-1", "read", "alpha read result"),
	toolResult("res-read-2", "read-2", "read", "beta read result"),
	toolResult("res-bash", "bash-1", "bash", "hello\nline 2"),
	toolResult("res-yield", "yield-1", "yield", "Result submitted.", { data: { summary: "ok" }, status: "success" }),
	toolResult("res-finding", "finding-1", "report_finding", "Finding recorded: P1 RAW_FINDING_KEY_TEXT", {
		title: "RAW_FINDING_KEY_TEXT",
		body: "details",
		priority: "P1",
		confirm: 0.9,
		file_path: "src/alpha.ts",
		line_start: 1,
		line_end: 2,
	}),
	{
		role: "custom",
		customType: "irc:incoming",
		content: "peer says hello",
		display: true,
		attribution: "agent",
		details: {
			observationId: "parity-irc",
			from: "peer",
			to: "you",
			message: "peer says hello",
		},
		timestamp: 100,
	} as unknown as AgentMessage,
	assistant("assistant-final", [{ type: "text", text: "Final answer line." }], "stop"),
];

async function writeSession(file: string, id: string, messages: readonly AgentMessage[]): Promise<void> {
	const records = messages.map((message, index) =>
		JSON.stringify({
			type: "message",
			id: `entry-${index}`,
			parentId: index === 0 ? null : `entry-${index - 1}`,
			timestamp: new Date(1000 + index).toISOString(),
			message,
		}),
	);
	await Bun.write(
		file,
		`${JSON.stringify({ type: "session", version: 3, id, timestamp: new Date(1000).toISOString() })}\n${records.join("\n")}\n`,
	);
}

function observerForSession(
	file: string,
	options: { status?: ObservableSession["status"]; progress?: ObservableSession["progress"] } = {},
) {
	const session: ObservableSession = {
		id: "parity-session",
		kind: "subagent",
		label: "Parity Session",
		status: options.status ?? "active",
		sessionFile: file,
		order: 1,
		lastUpdate: 1,
		progress: options.progress,
	};
	const registry = {
		getSessions: () => [session],
		onChange: () => () => {},
		setMainSession: () => {},
		getActiveSubagentCount: () => 1,
	} as unknown as SessionObserverRegistry;
	const overlay = new SessionObserverOverlayComponent(registry, () => {}, [], {
		render: { cwd: "/repo" },
	});
	overlay.focusSession(session.id);
	return overlay;
}

function renderMain(messages: readonly AgentMessage[], width: number): string[] {
	const container = new Container();
	const ledger = new IrcObservationLedger();
	const irc = messages.find(message => message.role === "custom" && message.customType === "irc:incoming");
	if (irc && irc.role === "custom") {
		const parsed = parseIrcMessage(irc as never);
		if (parsed) ledger.observe(parsed, "anchor");
	}
	const ctx = {
		chatContainer: container,
		pendingTools: new Map(),
		ircLedger: ledger,
		ui: { requestRender: () => {}, requestLayoutRender: () => {}, getLiveTranscriptRowBudget: () => 1000 },
		session: {},
		sessionManager: {
			getBranch: () => [{ id: "anchor" }],
			getCwd: () => "/repo",
		},
		hideThinkingBlock: false,
		toolOutputExpanded: false,
	} as unknown as InteractiveModeContext;
	const helpers = new UiHelpers(ctx);
	helpers.renderSessionContext({ messages } as unknown as SessionContext);
	return container.render(width);
}

describe("Agent Hub main-transcript parity", () => {
	test("renders the same session entries as the main transcript at wide and narrow widths", async () => {
		const dir = await fsAsync.mkdtemp(path.join(os.tmpdir(), "hub-parity-"));
		try {
			const file = path.join(dir, "session.jsonl");
			await writeSession(file, "parity-session", parityMessages);
			const overlay = observerForSession(file);
			for (const width of [80, 100, 48]) {
				const main = renderMain(parityMessages, width);
				const hub = overlay.renderEmbedded(width, 10_000).lines;
				expect(hub).toEqual(main);
				const plain = Bun.stripANSI(hub.join("\n"));
				expect(plain).not.toContain("[read]");
				expect(plain).not.toContain("[bash]");
				expect(plain).not.toContain("[report_finding]");
				expect(plain).not.toContain("RAW_YIELD_KEY_TEXT");
				expect(plain).not.toContain('"file_path"');
				expect(plain).not.toContain('"priority"');
				expect(plain).toContain("report_finding");
				expect(plain).not.toContain("**Reporting the gap**");
				expect(plain).toContain("Reporting the gap");
				expect(plain).toContain("한국어");
				expect(plain).toContain("日本語");
				expect(plain).toContain("中文");
				expect(plain).toContain("TAIL_MARKER");
				expect(plain).toContain("Heading");
				expect(plain).toContain("bold");
				expect(plain).toContain("const x = 1;");
				expect(plain).toContain("item one");
				expect(plain).toContain("example.com");
				expect(plain).toContain("[IRC] peer → you");
				expect(plain).toContain("peer says hello");
				expect(hub.some(line => line.includes("LongSentence") && line.includes("…"))).toBe(false);
				expect(hub.every(line => visibleWidth(line) <= width)).toBe(true);
			}
			overlay.dispose();
		} finally {
			await fsAsync.rm(dir, { recursive: true, force: true });
		}
	});

	test("preserves every grouped read result in the copy payload", () => {
		const messages = [
			assistant("assistant-reads", [
				{ type: "toolCall", id: "read-a", name: "read", arguments: { path: "a.ts" } },
				{ type: "toolCall", id: "read-b", name: "read", arguments: { path: "b.ts" } },
			]),
			toolResult("res-read-a", "read-a", "read", "alpha result"),
			toolResult("res-read-b", "read-b", "read", "beta result"),
		] as unknown as AgentMessage[];
		const host: TranscriptRenderHost = {
			ui: { requestRender: () => {}, requestLayoutRender: () => {} },
			cwd: "/repo",
			hideThinkingBlock: false,
			toolOutputExpanded: false,
			showImages: false,
			readToolResultPreview: false,
			getToolByName: () => undefined,
		};
		const built = buildTranscriptComponents(messages, host);
		const readBlock = built.blocks.find(block => block.kind === "tool" && block.copyText.includes("result"));
		expect(readBlock?.copyText).toContain("alpha result");
		expect(readBlock?.copyText).toContain("beta result");
		expect(readBlock?.rawText).toContain("alpha result");
		expect(readBlock?.rawText).toContain("beta result");
	});

	test("settles a pending yield call when the selected task becomes terminal without transcript changes", async () => {
		const dir = await fsAsync.mkdtemp(path.join(os.tmpdir(), "hub-yield-transition-"));
		try {
			const file = path.join(dir, "session.jsonl");
			await writeSession(file, "yield-transition", [
				assistant("yield-pending", [
					{
						type: "toolCall",
						id: "yield-pending",
						name: "yield",
						arguments: { data: { key: "pending" }, status: "success" },
					},
				]),
			]);
			const session: ObservableSession = {
				id: "yield-transition",
				kind: "subagent",
				label: "Yield Transition",
				status: "active",
				sessionFile: file,
				order: 1,
				lastUpdate: 1,
			};
			const registry = {
				getSessions: () => [session],
				onChange: () => () => {},
				setMainSession: () => {},
				getActiveSubagentCount: () => 1,
			} as unknown as SessionObserverRegistry;
			const overlay = new SessionObserverOverlayComponent(registry, () => {}, [], { render: { cwd: "/repo" } });
			overlay.focusSession(session.id);
			const before = Bun.stripANSI(overlay.renderEmbedded(100, 100).lines.join("\n"));
			expect(before).toContain("yield");
			expect(before).not.toContain("Result submitted.");
			session.status = "completed";
			session.progress = {
				id: "yield-transition",
				index: 0,
				agent: "executor",
				status: "completed",
				recentTools: [],
				recentOutput: [],
				toolCount: 1,
				tokens: 1,
				cost: 0,
				durationMs: 10,
				extractedToolData: { yield: [{ status: "success", data: { key: "ok" } }] },
			} as never;
			overlay.refreshFromRegistry();
			const after = Bun.stripANSI(overlay.renderEmbedded(100, 100).lines.join("\n"));
			expect(after).toContain("Result submitted.");
			overlay.dispose();
		} finally {
			await fsAsync.rm(dir, { recursive: true, force: true });
		}
	});

	test("routes tool component repaint requests to the tool entry id", async () => {
		const originalImageProtocol = TERMINAL.imageProtocol;
		try {
			setTerminalImageProtocol(ImageProtocol.Kitty);
			const webpBase64 = Buffer.from(
				await Bun.file(path.join(import.meta.dir, "../../../assets/tool-image-fixture.webp")).arrayBuffer(),
			).toBase64();
			const repainted = Promise.withResolvers<string | undefined>();
			const timeout = Promise.withResolvers<string>();
			const timer = setTimeout(() => timeout.resolve("timeout"), 1_000);
			timer.unref?.();
			try {
				const host: TranscriptRenderHost = {
					ui: { requestRender: () => {}, requestLayoutRender: () => {} },
					cwd: "/repo",
					hideThinkingBlock: false,
					toolOutputExpanded: false,
					showImages: true,
					readToolResultPreview: false,
					getToolByName: () => undefined,
					requestEntryRender: entryId => repainted.resolve(entryId),
				};
				const messages = [
					assistant("assistant-view", [{ type: "toolCall", id: "view-1", name: "view_image", arguments: {} }]),
					{
						role: "toolResult",
						toolCallId: "view-1",
						toolName: "view_image",
						content: [{ type: "image", data: webpBase64, mimeType: "image/webp" }],
						isError: false,
						timestamp: 2,
					} as unknown as AgentMessage,
				];
				buildTranscriptComponents(messages, host, { entryIds: ["entry-1", "entry-2"] });
				expect(await Promise.race([repainted.promise, timeout.promise])).toBe("tool:view-1");
			} finally {
				clearTimeout(timer);
			}
		} finally {
			setTerminalImageProtocol(originalImageProtocol);
		}
	});

	test("keeps separated pending read groups distinct and updates them in place", () => {
		const host: TranscriptRenderHost = {
			ui: { requestRender: () => {}, requestLayoutRender: () => {} },
			cwd: "/repo",
			hideThinkingBlock: false,
			toolOutputExpanded: false,
			showImages: false,
			readToolResultPreview: false,
			getToolByName: () => undefined,
		};
		const messages = [
			assistant("assistant-mixed-reads", [
				{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "one.ts" } },
				{ type: "toolCall", id: "bash-1", name: "bash", arguments: { command: "true" } },
				{ type: "toolCall", id: "read-2", name: "read", arguments: { path: "two.ts" } },
			]),
			toolResult("res-read-1", "read-1", "read", "one result"),
			toolResult("res-read-2", "read-2", "read", "two result"),
		] as unknown as AgentMessage[];
		const built = buildTranscriptComponents(messages, host, { entryIds: ["entry-1", "entry-2", "entry-3"] });
		const readBlocks = built.blocks.filter(
			block => block.kind === "tool" && block.components[0] instanceof ReadToolGroupComponent,
		);
		expect(readBlocks).toHaveLength(2);
		expect(readBlocks.map(block => block.primaryEntryId)).toEqual(["entry-1:read:read-1", "entry-1:read:read-2"]);
		const rendered = Bun.stripANSI(built.components.flatMap(component => component.render(100)).join("\n"));
		expect(rendered.match(/one\.ts/g)).toHaveLength(1);
		expect(rendered.match(/two\.ts/g)).toHaveLength(1);
	});

	test("renders persisted compaction summaries without deferring them again", async () => {
		const dir = await fsAsync.mkdtemp(path.join(os.tmpdir(), "hub-compaction-"));
		try {
			const messages = [
				{ role: "user", content: "before compaction", timestamp: 1 },
				{
					role: "compactionSummary",
					summary: "Detailed summary that stays hidden while collapsed.",
					shortSummary: "Compact summary marker",
					tokensBefore: 1234,
					timestamp: 2,
				},
				{ role: "user", content: "after compaction", timestamp: 3 },
			] as unknown as AgentMessage[];
			const file = path.join(dir, "session.jsonl");
			await writeSession(file, "compaction-session", messages);
			const main = renderMain(messages, 100);
			const plainMain = Bun.stripANSI(main.join("\n"));
			expect(plainMain).toContain("before compaction");
			expect(plainMain).toContain("after compaction");
			expect(plainMain).toContain("Compacted from 1,234 tokens");
			expect(plainMain).toContain("Compact summary marker");
			expect(plainMain.match(/Compact summary marker/g)).toHaveLength(1);
			const overlay = observerForSession(file);
			expect(overlay.renderEmbedded(100, 1_000).lines).toEqual(main);
			overlay.dispose();
		} finally {
			await fsAsync.rm(dir, { recursive: true, force: true });
		}
	});

	test("settles an unresolved yield call when the Task is finished", async () => {
		const dir = await fsAsync.mkdtemp(path.join(os.tmpdir(), "hub-yield-"));
		try {
			const file = path.join(dir, "session.jsonl");
			const messages = [
				assistant("yield-assistant", [
					{
						type: "toolCall",
						id: "yield-pending",
						name: "yield",
						arguments: { data: { key: "RAW_PENDING_JSON" }, status: "success" },
					},
				]),
			];
			await writeSession(file, "yield-session", messages);
			const overlay = observerForSession(file, {
				status: "completed",
				progress: {
					id: "yield-session",
					index: 0,
					agent: "executor",
					status: "completed",
					recentTools: [],
					recentOutput: [],
					toolCount: 1,
					tokens: 1,
					cost: 0,
					durationMs: 10,
					extractedToolData: { yield: [{ status: "success", data: { key: "ok" } }] },
				} as never,
			});
			const text = Bun.stripANSI(overlay.renderEmbedded(100, 100).lines.join("\n"));
			expect(text).toContain("yield");
			expect(text).toContain("Result submitted.");
			expect(text).not.toContain("RAW_PENDING_JSON");
			expect(text).not.toContain("pending");
			overlay.dispose();
		} finally {
			await fsAsync.rm(dir, { recursive: true, force: true });
		}
	});

	test("shows received and sent IRC bodies from the subagent point of view", async () => {
		const dir = await fsAsync.mkdtemp(path.join(os.tmpdir(), "hub-irc-pov-"));
		try {
			const file = path.join(dir, "session.jsonl");
			const messages = [
				{
					role: "custom",
					customType: "irc:incoming",
					content: "received body",
					display: true,
					attribution: "agent",
					details: { observationId: "irc-in", from: "peer", to: "you", message: "received body" },
					timestamp: 1,
				},
				{
					role: "custom",
					customType: "irc:autoreply",
					content: "sent body",
					display: true,
					attribution: "agent",
					details: { observationId: "irc-out", to: "peer", reply: "sent body" },
					timestamp: 2,
				},
			] as unknown as AgentMessage[];
			await writeSession(file, "irc-session", messages);
			const overlay = observerForSession(file);
			const text = Bun.stripANSI(overlay.renderEmbedded(100, 100).lines.join("\n"));
			expect(text).toContain("[IRC] peer → you");
			expect(text).toContain("received body");
			expect(text).toContain("[IRC] you → peer");
			expect(text).toContain("sent body");
			overlay.dispose();
		} finally {
			await fsAsync.rm(dir, { recursive: true, force: true });
		}
	});

	test("sanitizes control sequences in persisted fileMention paths", async () => {
		const dir = await fsAsync.mkdtemp(path.join(os.tmpdir(), "hub-mention-path-"));
		try {
			const file = path.join(dir, "session.jsonl");
			const hostilePath = "notes-\x1b]52;c;Zm9v\x07.ts";
			const messages = [
				{
					role: "fileMention",
					files: [{ path: hostilePath, content: "hidden body", lineCount: 1 }],
					timestamp: 1,
				},
			] as unknown as AgentMessage[];
			await writeSession(file, "mention-session", messages);
			const overlay = observerForSession(file);
			const lines = overlay.renderEmbedded(100, 1_000).lines;
			const raw = lines.join("\n");
			expect(raw).not.toContain("\x07");
			expect(raw).not.toContain("]52;c;");
			expect(Bun.stripANSI(raw)).toContain("notes-.ts");
			overlay.dispose();
		} finally {
			await fsAsync.rm(dir, { recursive: true, force: true });
		}
	});
});
