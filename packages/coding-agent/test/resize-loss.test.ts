import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import * as path from "node:path";
import { AsyncJobManager } from "@gajae-code/coding-agent/async/job-manager";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@gajae-code/coding-agent/config/settings";
import { InteractiveMode } from "@gajae-code/coding-agent/modes/interactive-mode";
import { initTheme } from "@gajae-code/coding-agent/modes/theme/theme";
import { createAgentSession } from "@gajae-code/coding-agent/sdk";
import type { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";

setDefaultTimeout(60_000);

type Completion = {
	content?: string;
	toolCalls?: Array<{ id: string; name: string; arguments: string }>;
};
type ModelRequest = {
	msgs: Array<{ role?: string; content?: unknown }>;
	last: { role?: string; content?: unknown } | undefined;
	lastText: string;
	allText: string;
};
type ModelHandler = (request: ModelRequest) => Completion | Response | Promise<Completion | Response>;

const plain = (lines: string[]): string[] => lines.map(line => Bun.stripANSI(line).trimEnd());

function sseChunk(model: string, delta: object, finish: string | null): string {
	return `data: ${JSON.stringify({
		id: "chunk",
		object: "chat.completion.chunk",
		created: 1,
		model,
		choices: [{ index: 0, delta, finish_reason: finish }],
	})}\n\n`;
}

function sseResponse(model: string, completion: Completion): Response {
	let streamBody = "";
	if (completion.content) streamBody += sseChunk(model, { role: "assistant", content: completion.content }, null);
	for (let i = 0; i < (completion.toolCalls?.length ?? 0); i++) {
		const tc = completion.toolCalls![i]!;
		streamBody += sseChunk(
			model,
			{
				role: "assistant",
				tool_calls: [{ index: i, id: tc.id, type: "function", function: { name: tc.name, arguments: "" } }],
			},
			null,
		);
		streamBody += sseChunk(model, { tool_calls: [{ index: i, function: { arguments: tc.arguments } }] }, null);
	}
	streamBody += sseChunk(model, {}, completion.toolCalls?.length ? "tool_calls" : "stop");
	streamBody += "data: [DONE]\n\n";
	return new Response(streamBody, { headers: { "content-type": "text/event-stream" } });
}

function streamingTextResponse(model: string, first: string, rest: string, gate: PromiseWithResolvers<void>): Response {
	const encoder = new TextEncoder();
	const body = new ReadableStream<Uint8Array>({
		async start(controller) {
			controller.enqueue(encoder.encode(sseChunk(model, { role: "assistant", content: first }, null)));
			await gate.promise;
			controller.enqueue(encoder.encode(sseChunk(model, { content: rest }, null)));
			controller.enqueue(encoder.encode(sseChunk(model, {}, "stop")));
			controller.enqueue(encoder.encode("data: [DONE]\n\n"));
			controller.close();
		},
	});
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

type Harness = {
	tempDir: TempDir;
	server: Bun.Server<undefined>;
	session: AgentSession;
	mode: InteractiveMode;
	terminal: VirtualTerminal;
	events: Array<{ type: string; [key: string]: unknown }>;
	close: () => Promise<void>;
};

async function createHarness(
	handler: ModelHandler,
	size: { columns: number; rows: number } = { columns: 148, rows: 41 },
): Promise<Harness> {
	const tempDir = TempDir.createSync("@gjc-resize-loss-");
	const agentDir = tempDir.path();
	resetSettingsForTest();
	await Settings.init({
		inMemory: true,
		cwd: agentDir,
		overrides: {
			"startup.quiet": true,
			"async.enabled": true,
			"compaction.enabled": false,
			"pet.mode": "off",
			"retry.enabled": false,
		},
	});
	initTheme();
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(request) {
			const url = new URL(request.url);
			if (!url.pathname.endsWith("/chat/completions")) {
				return new Response("{}", { headers: { "content-type": "application/json" } });
			}
			const body = (await request.json()) as {
				model?: string;
				messages?: Array<{ role?: string; content?: unknown }>;
			};
			const msgs = body.messages ?? [];
			const last = msgs.at(-1);
			const lastText = JSON.stringify(last?.content ?? "");
			const allText = JSON.stringify(msgs);
			const outcome = await handler({ msgs, last, lastText, allText });
			if (outcome instanceof Response) return outcome;
			return sseResponse(body.model ?? "fake-model", outcome);
		},
	});
	if (server.port === undefined) throw new Error("fake model server has no port");
	await Bun.write(
		path.join(agentDir, "models.yml"),
		`providers:
  fake:
    baseUrl: http://127.0.0.1:${server.port}/v1
    apiKey: test-key
    api: openai-completions
    models:
      - id: fake-model
        name: Fake Model
        contextWindow: 20000
        maxTokens: 1000
        input: [text]
        output: [text]
`,
	);
	const authStorage = await AuthStorage.create(path.join(agentDir, "auth.db"));
	const registry = new ModelRegistry(authStorage, path.join(agentDir, "models.yml"), Settings.isolated({}));
	await registry.refresh("online-if-uncached");
	const model = registry.find("fake", "fake-model");
	if (!model) throw new Error("fake model not found");
	const sessionManager = SessionManager.inMemory(agentDir);
	const created = await createAgentSession({
		cwd: agentDir,
		agentDir,
		sessionManager,
		authStorage,
		modelRegistry: registry,
		model,
		toolNames: ["task", "subagent", "bash", "read"],
		hasUI: true,
		disableExtensionDiscovery: true,
		extensions: [],
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		sdkHostModeSupported: false,
		notificationHostModeSupported: false,
	});
	const { session } = created;
	const events: Array<{ type: string; [key: string]: unknown }> = [];
	session.subscribe(event => events.push(event as unknown as { type: string; [key: string]: unknown }));
	const terminal = new VirtualTerminal(size.columns, size.rows, { isProcessTerminal: true });
	const mode = new InteractiveMode(session, "test");
	mode.ui.terminal = terminal;
	await mode.init();
	await terminal.waitForRender();
	return {
		tempDir,
		server,
		session,
		mode,
		terminal,
		events,
		close: async () => {
			mode.stop();
			await session.dispose();
			authStorage.close();
			AsyncJobManager.resetForTests();
			server.stop(true);
			tempDir.removeSync();
			resetSettingsForTest();
		},
	};
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 30000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(20);
	}
	throw new Error(`timed out waiting for ${label}`);
}

const TASK_A = {
	id: "task-call-a",
	name: "task",
	arguments: JSON.stringify({
		agent: "executor",
		tasks: [
			{
				id: "ReceiptE767",
				description: "ReceiptE767",
				assignment: "Do child ReceiptE767 only.",
				inheritContext: "none",
			},
			{
				id: "ConflictE767",
				description: "ConflictE767",
				assignment: "Do child ConflictE767 only.",
				inheritContext: "none",
			},
		],
	}),
};
const TASK_B = {
	id: "task-call-b",
	name: "task",
	arguments: JSON.stringify({
		agent: "critic",
		tasks: [
			{
				id: "FrozenReviewE767",
				description: "FrozenReviewE767",
				assignment: "Do child FrozenReviewE767 only.",
				inheritContext: "none",
			},
			{
				id: "BriefReviewE767",
				description: "BriefReviewE767",
				assignment: "Do child BriefReviewE767 only.",
				inheritContext: "none",
			},
		],
	}),
};
const TASK_C = {
	id: "task-call-c",
	name: "task",
	arguments: JSON.stringify({
		agent: "executor",
		tasks: [
			{ id: "CancelMe", description: "CancelMe", assignment: "Do child CancelMe only.", inheritContext: "none" },
		],
	}),
};

function countOccurrences(haystack: string, needle: string): number {
	return haystack.split(needle).length - 1;
}

function expectMarkersOnceInOrder(text: string, markers: string[]): void {
	for (const marker of markers) {
		expect(countOccurrences(text, marker)).toBe(1);
	}
	const positions = markers.map(marker => text.indexOf(marker));
	expect(positions).toEqual([...positions].sort((a, b) => a - b));
}

async function settle(terminal: VirtualTerminal): Promise<void> {
	await terminal.waitForRender();
	await Bun.sleep(60);
	await terminal.waitForRender();
	await terminal.flush();
}

describe("interactive mode terminal resize history", () => {
	let harness: Harness | undefined;
	afterEach(async () => {
		await harness?.close();
		harness = undefined;
	});

	it("keeps messages and finished background task cards in order across shrink, grow and repeated resizes", async () => {
		const childNames = ["ReceiptE767", "ConflictE767", "FrozenReviewE767", "BriefReviewE767", "CancelMe"];
		const childGates = new Map(childNames.map(name => [name, Promise.withResolvers<void>()]));
		const childArrived = new Map(childNames.map(name => [name, Promise.withResolvers<void>()]));
		const followStreamGate = Promise.withResolvers<void>();
		const errors = new Set(["FrozenReviewE767"]);
		harness = await createHarness(async ({ last, lastText, allText }) => {
			const child = childNames.find(name => last?.role === "user" && lastText.includes(`Do child ${name} only`));
			if (child) {
				childArrived.get(child)!.resolve();
				await childGates.get(child)!.promise;
				const index = childNames.indexOf(child);
				return {
					toolCalls: [
						{
							id: `yield-${index}`,
							name: "yield",
							arguments: JSON.stringify(
								errors.has(child)
									? { result: { error: `${child} failed` } }
									: { result: { data: `${child} completed` } },
							),
						},
					],
				};
			}
			if (last?.role === "user" && lastText.includes("launch late cards")) {
				return { toolCalls: [TASK_A, TASK_B, TASK_C] };
			}
			if (last?.role === "user" && lastText.includes("follow up")) {
				return streamingTextResponse("fake-model", "FOLLOW-ALPHA-", "FOLLOW-BETA", followStreamGate);
			}
			if (last?.role === "user" && lastText.includes("steer during stream")) {
				return { content: "STEER-REPLY" };
			}
			if (
				last?.role === "tool" &&
				allText.includes("ReceiptE767") &&
				allText.includes("FrozenReviewE767") &&
				allText.includes("CancelMe")
			) {
				return { content: "LAUNCHED-LATE" };
			}
			return { content: "OTHER-REPLY" };
		});
		const { session, mode, terminal } = harness;
		const markers = [
			"launch late cards",
			"LAUNCHED-LATE",
			"follow up",
			"FOLLOW-ALPHA-",
			"FOLLOW-BETA",
			"steer during stream",
			"STEER-REPLY",
		];
		const verify = () => {
			const fullText = plain(terminal.getScrollBuffer()).join("\n");
			expectMarkersOnceInOrder(fullText, markers);
			const buffer = plain(terminal.getScrollBuffer());
			expect(buffer.filter(line => line.includes("Task: executor"))).toHaveLength(2);
			expect(buffer.filter(line => line.includes("Task: critic"))).toHaveLength(1);
			const chat = plain(mode.chatContainer.render(terminal.columns)).join("\n");
			expectMarkersOnceInOrder(chat, markers);
		};
		const resize = async (width: number, height: number) => {
			terminal.resize(width, height);
			await settle(terminal);
			verify();
		};

		mode.renderInitialMessages();
		await session.prompt("launch late cards");
		await waitFor(
			() =>
				mode.pendingTools.has("task-call-a") &&
				mode.pendingTools.has("task-call-b") &&
				mode.pendingTools.has("task-call-c"),
			"task launch",
		);
		await Promise.all(childNames.map(name => childArrived.get(name)!.promise));

		const follow = session.prompt("follow up");
		await waitFor(
			() =>
				harness!.events.some(
					event => event.type === "message_update" && JSON.stringify(event).includes("FOLLOW-ALPHA-"),
				),
			"main stream start",
		);
		terminal.sendInput("draft-in-progress");
		await terminal.waitForRender();
		expect(mode.editor.getText()).toBe("draft-in-progress");
		const steer = session.prompt("steer during stream", { streamingBehavior: "steer" });
		steer.catch(() => {});

		childGates.get("ReceiptE767")!.resolve();
		await waitFor(
			() =>
				harness!.events.some(
					event =>
						event.type === "tool_execution_update" &&
						event.toolCallId === "task-call-a" &&
						JSON.stringify(event).includes("ReceiptE767") &&
						JSON.stringify(event).includes('"status":"completed"'),
				),
			"partial task update during stream",
		);
		const manager = session.getAsyncJobManager();
		const cancelJob = manager
			?.getJobsSnapshot()
			?.jobs.find(job => job.label.includes("CancelMe") && job.status === "running");
		expect(cancelJob).toBeDefined();
		expect(manager?.cancel(cancelJob!.id)).toBe(true);
		await waitFor(() => !mode.pendingTools.has("task-call-c"), "cancel card settled");

		childGates.get("FrozenReviewE767")!.resolve();
		await waitFor(
			() =>
				harness!.events.some(
					event =>
						event.type === "tool_execution_update" &&
						event.toolCallId === "task-call-b" &&
						JSON.stringify(event).includes("FrozenReviewE767") &&
						/"status":"(?:aborted|failed)"/.test(JSON.stringify(event)),
				),
			"late failure during stream",
		);
		childGates.get("ConflictE767")!.resolve();
		childGates.get("BriefReviewE767")!.resolve();
		await waitFor(
			() =>
				!mode.pendingTools.has("task-call-a") &&
				!mode.pendingTools.has("task-call-b") &&
				!mode.pendingTools.has("task-call-c"),
			"all cards settled during stream",
		);
		expect(mode.editor.getText()).toBe("draft-in-progress");

		followStreamGate.resolve();
		await follow;
		await steer.catch(() => {});
		await settle(terminal);
		expect(mode.pendingTools.size).toBe(0);
		verify();

		// Shrink both axes, grow back, repeat, then isolate width-only and height-only changes.
		await resize(100, 30);
		await resize(148, 41);
		await resize(100, 30);
		await resize(148, 41);
		await resize(100, 41);
		await resize(148, 41);
		await resize(148, 30);
		await resize(148, 41);

		// The debounced width repair and a forced redraw must not resurrect or duplicate rows.
		await Bun.sleep(1100);
		await settle(terminal);
		verify();
		mode.ui.requestRender(true, "full-redraw");
		await settle(terminal);
		verify();

		// Resizing while the user reads older history, then returning to live output.
		expect(mode.ui.scrollViewportPages(-1)).toBe(true);
		await settle(terminal);
		terminal.resize(100, 30);
		await settle(terminal);
		expect(mode.ui.manualViewportActive).toBe(true);
		terminal.resize(148, 41);
		await settle(terminal);
		if (mode.ui.manualViewportActive) expect(mode.ui.followLiveViewport()).toBe(true);
		await settle(terminal);
		verify();
	});

	it("keeps streamed messages in order across resizes with no background tasks while streaming and idle", async () => {
		const streamGate = Promise.withResolvers<void>();
		const seedReplies = new Map<string, string>();
		harness = await createHarness(async ({ last, lastText }) => {
			if (last?.role === "user" && lastText.includes("stream final")) {
				return streamingTextResponse("fake-model", "STREAM-ALPHA-", "STREAM-BETA", streamGate);
			}
			const seed = last?.role === "user" ? /seed-(\d\d)/.exec(lastText)?.[1] : undefined;
			if (seed) {
				const reply = `REPLY-${seed}`;
				seedReplies.set(seed, reply);
				return { content: reply };
			}
			return { content: "OTHER-REPLY" };
		});
		const { session, mode, terminal } = harness;
		const allMarkers = (streaming: boolean) => {
			const ordered: string[] = [];
			for (const seed of Array.from({ length: 8 }, (_, i) => String(i + 1).padStart(2, "0"))) {
				ordered.push(`seed-${seed}`, seedReplies.get(seed) ?? `REPLY-${seed}`);
			}
			ordered.push("stream final", "STREAM-ALPHA-");
			if (!streaming) ordered.push("STREAM-BETA");
			return ordered;
		};
		const verify = (streaming: boolean) => {
			const markers = allMarkers(streaming);
			const text = plain(terminal.getScrollBuffer()).join("\n");
			expectMarkersOnceInOrder(text, markers);
			const chat = plain(mode.chatContainer.render(terminal.columns)).join("\n");
			expectMarkersOnceInOrder(chat, markers);
		};
		const resize = async (width: number, height: number, streaming: boolean) => {
			terminal.resize(width, height);
			await settle(terminal);
			verify(streaming);
		};

		mode.renderInitialMessages();
		for (const seed of Array.from({ length: 8 }, (_, i) => String(i + 1).padStart(2, "0"))) {
			await session.prompt(`seed-${seed}`);
		}
		await settle(terminal);

		const follow = session.prompt("stream final");
		await waitFor(
			() =>
				harness!.events.some(
					event => event.type === "message_update" && JSON.stringify(event).includes("STREAM-ALPHA-"),
				),
			"stream start",
		);
		await terminal.waitForRender();
		await resize(100, 30, true);
		await resize(148, 41, true);
		await resize(100, 41, true);
		await resize(148, 30, true);
		await resize(148, 41, true);
		streamGate.resolve();
		await follow;
		await settle(terminal);
		verify(false);

		await resize(100, 30, false);
		await resize(148, 41, false);
		await Bun.sleep(1100);
		await settle(terminal);
		verify(false);
	});
});
