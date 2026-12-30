import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import * as path from "node:path";
import { AsyncJobManager } from "@gajae-code/coding-agent/async/job-manager";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@gajae-code/coding-agent/config/settings";
import { EventController } from "@gajae-code/coding-agent/modes/controllers/event-controller";
import { InteractiveMode } from "@gajae-code/coding-agent/modes/interactive-mode";
import { initTheme } from "@gajae-code/coding-agent/modes/theme/theme";
import { rememberSettledTask } from "@gajae-code/coding-agent/modes/utils/ui-helpers";
import { createAgentSession } from "@gajae-code/coding-agent/sdk";
import type { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import type { Component } from "@gajae-code/tui";
import { TempDir } from "@gajae-code/utils";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";

setDefaultTimeout(30_000);

type Completion = {
	content?: string;
	toolCalls?: Array<{ id: string; name: string; arguments: string }>;
	httpError?: number;
};

type ModelRequest = {
	msgs: Array<{ role?: string; content?: unknown }>;
	last: { role?: string; content?: unknown } | undefined;
	lastText: string;
	allText: string;
};

type ModelHandler = (request: ModelRequest) => Completion | Promise<Completion>;

const plain = (lines: string[]): string[] => lines.map(line => Bun.stripANSI(line).trimEnd());

function sseResponse(model: string, completion: Completion): Response {
	const chunk = (delta: object, finish: string | null) =>
		`data: ${JSON.stringify({
			id: "chunk",
			object: "chat.completion.chunk",
			created: 1,
			model,
			choices: [{ index: 0, delta, finish_reason: finish }],
		})}\n\n`;
	let streamBody = "";
	if (completion.content) streamBody += chunk({ role: "assistant", content: completion.content }, null);
	for (let i = 0; i < (completion.toolCalls?.length ?? 0); i++) {
		const tc = completion.toolCalls![i]!;
		streamBody += chunk(
			{
				role: "assistant",
				tool_calls: [{ index: i, id: tc.id, type: "function", function: { name: tc.name, arguments: "" } }],
			},
			null,
		);
		streamBody += chunk({ tool_calls: [{ index: i, function: { arguments: tc.arguments } }] }, null);
	}
	streamBody += chunk({}, completion.toolCalls?.length ? "tool_calls" : "stop");
	streamBody += "data: [DONE]\n\n";
	return new Response(streamBody, { headers: { "content-type": "text/event-stream" } });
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

async function createHarness(handler: ModelHandler, size: { columns: number; rows: number }): Promise<Harness> {
	const tempDir = TempDir.createSync("@gjc-bg-task-cards-");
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
			const completion = await handler({ msgs, last, lastText, allText });
			if (completion.httpError !== undefined) {
				return new Response("model failure", { status: completion.httpError });
			}
			return sseResponse(body.model ?? "fake-model", completion);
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
	const created = await createAgentSession({
		cwd: agentDir,
		agentDir,
		sessionManager: SessionManager.inMemory(agentDir),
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
		enableLsp: false,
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

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 15000): Promise<void> {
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

describe("background Task cards in InteractiveMode", () => {
	let harness: Harness | undefined;

	afterEach(async () => {
		await harness?.close();
		harness = undefined;
	});

	it("renders distinct completion batches from the same millisecond once each", async () => {
		harness = await createHarness(async () => ({ content: "ok" }), { columns: 100, rows: 30 });
		const { mode } = harness;
		const controller = new EventController(mode);
		for (const jobId of ["job-a", "job-b", "job-a"]) {
			await controller.handleEvent({
				type: "message_start",
				message: {
					role: "custom",
					customType: "async-result",
					content: jobId,
					display: true,
					timestamp: 123,
					details: { jobs: [{ type: "task", jobId }] },
				},
			});
		}
		const text = plain(mode.chatContainer.render(100)).join("\n");
		expect(text.match(/job-[ab]/g)).toEqual(["job-a", "job-b"]);
	});

	it("settles background Task cards after the launching turn ended for success, failure, cancel, and partial completion", async () => {
		const childNames = ["ReceiptE767", "ConflictE767", "FrozenReviewE767", "BriefReviewE767", "CancelMe"];
		const gates = new Map(childNames.map(name => [name, Promise.withResolvers<void>()]));
		const arrived = new Map(childNames.map(name => [name, Promise.withResolvers<void>()]));
		const errors = new Set(["FrozenReviewE767"]);
		harness = await createHarness(
			async ({ last, lastText, allText }) => {
				const child = childNames.find(name => last?.role === "user" && lastText.includes(`Do child ${name} only`));
				if (child) {
					arrived.get(child)!.resolve();
					await gates.get(child)!.promise;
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
				if (
					last?.role === "tool" &&
					allText.includes("ReceiptE767") &&
					allText.includes("FrozenReviewE767") &&
					allText.includes("CancelMe")
				) {
					return { content: "LAUNCHED-LATE" };
				}
				return { content: "OTHER-REPLY" };
			},
			{ columns: 100, rows: 30 },
		);
		const { session, mode, events, terminal } = harness;

		mode.renderInitialMessages();
		await session.prompt("launch late cards");
		expect(session.messages.some(m => JSON.stringify(m).includes("LAUNCHED-LATE"))).toBe(true);
		expect(events.some(event => event.type === "agent_end")).toBe(true);
		await waitFor(
			() =>
				mode.pendingTools.has("task-call-a") &&
				mode.pendingTools.has("task-call-b") &&
				mode.pendingTools.has("task-call-c"),
			"three pending background task cards",
		);
		await Promise.all(childNames.map(name => arrived.get(name)!.promise));
		const originalCard = mode.pendingTools.get("task-call-a");
		mode.rebuildChatFromMessages("reconcile-same-transcript");
		expect(mode.pendingTools.get("task-call-a")).not.toBe(originalCard);
		await terminal.waitForRender();
		expect(mode.pendingTools.size).toBe(3);
		const context = session.buildDisplaySessionContext();
		for (let i = 0; i < 410; i++) {
			context.messages.push({
				role: "custom",
				customType: "notice",
				display: true,
				content: `notice ${i}`,
				timestamp: i,
			});
		}
		mode.rebuildInitialMessages("reconcile-same-transcript", context);
		expect(mode.pendingTools.size).toBe(3);
		const cardA = mode.pendingTools.get("task-call-a") as unknown as Component;
		const cardB = mode.pendingTools.get("task-call-b") as unknown as Component;
		const cardC = mode.pendingTools.get("task-call-c") as unknown as Component;

		expect(mode.chatContainer.children.includes(cardA)).toBe(true);
		// Multi-agent partial completion: one child succeeds while the sibling is still running.
		gates.get("ReceiptE767")!.resolve();
		await waitFor(
			() =>
				events.some(
					event =>
						event.type === "tool_execution_update" &&
						event.toolCallId === "task-call-a" &&
						JSON.stringify(event).includes("ReceiptE767") &&
						JSON.stringify(event).includes('"status":"completed"'),
				),
			"late partial completion update",
		);
		expect(mode.pendingTools.has("task-call-a")).toBe(true);
		expect(plain(cardA.render(100)).join("\n")).toContain("✔ ReceiptE767");
		expect(plain(cardA.render(100)).join("\n")).toContain("ConflictE767");
		expect(plain(cardA.render(100)).join("\n")).toContain("⏳ Task: executor");

		gates.get("ConflictE767")!.resolve();
		await waitFor(() => !mode.pendingTools.has("task-call-a"), "card A settled");
		expect(plain(cardA.render(100)).join("\n")).toContain("✔ ConflictE767");
		expect(plain(cardA.render(100)).join("\n")).toContain("✔ Task: executor");
		expect(
			events.some(
				event =>
					event.type === "tool_execution_update" &&
					event.toolCallId === "task-call-a" &&
					JSON.stringify(event).includes('"state":"completed"'),
			),
		).toBe(true);

		gates.get("FrozenReviewE767")!.resolve();
		await waitFor(
			() =>
				events.some(
					event =>
						event.type === "tool_execution_update" &&
						event.toolCallId === "task-call-b" &&
						JSON.stringify(event).includes("FrozenReviewE767") &&
						/"status":"(?:aborted|failed)"/.test(JSON.stringify(event)),
				),
			"late failure progress update",
		);
		gates.get("BriefReviewE767")!.resolve();
		await waitFor(() => !mode.pendingTools.has("task-call-b"), "card B settled");
		expect(
			events.some(
				event =>
					event.type === "tool_execution_update" &&
					event.toolCallId === "task-call-b" &&
					JSON.stringify(event).includes('"state":"failed"'),
			),
		).toBe(true);
		expect(plain(cardB.render(100)).join("\n")).toContain("FrozenReviewE767");
		expect(plain(cardB.render(100)).join("\n")).toContain("BriefReviewE767");
		expect(plain(cardB.render(100)).join("\n")).not.toContain("⏳");

		const manager = session.getAsyncJobManager();
		expect(manager).toBeDefined();
		const cancelJob = manager
			?.getJobsSnapshot()
			?.jobs.find(job => job.label.includes("CancelMe") && job.status === "running");
		expect(cancelJob).toBeDefined();
		expect(manager?.cancel(cancelJob!.id)).toBe(true);
		await waitFor(() => !mode.pendingTools.has("task-call-c"), "card C cancelled");
		expect(plain(cardC.render(100)).join("\n")).toContain("CancelMe");
		expect(plain(cardC.render(100)).join("\n")).not.toContain("⏳");
		expect(
			events.some(
				event =>
					event.type === "tool_execution_update" &&
					event.toolCallId === "task-call-c" &&
					JSON.stringify(event).includes('"state":"failed"'),
			),
		).toBe(true);

		const allRows = plain(terminal.getScrollBuffer());
		expect(allRows.filter(line => line.includes("Task: executor"))).toHaveLength(2);
		expect(allRows.filter(line => line.includes("Task: critic"))).toHaveLength(1);

		// The persisted tool results still describe launch. Rebuilds must prefer
		// observed terminal snapshots without reopening their subscriptions.
		const finalCards = [cardA, cardB, cardC].map(card => plain(card.render(100)).join("\n"));
		const checkRebuild = () => {
			const cards = mode.chatContainer.children.map(child => plain(child.render(100)).join("\n"));
			for (const snapshot of finalCards) expect(cards.filter(text => text === snapshot)).toHaveLength(1);
			expect(mode.pendingTools.size).toBe(0);
		};
		mode.rebuildInitialMessages("reconcile-same-transcript", context);
		expect(plain(mode.chatContainer.render(100)).join("\n")).not.toContain("Task: executor");
		// Rewinding can bring back a task older than the live renderer cap.
		for (let i = 0; i < 410; i++) {
			rememberSettledTask(mode.ui, `later-call-${i}`, {
				content: [],
				details: { async: { jobId: `later-${i}`, state: "completed" } },
			});
		}
		const hidden = mode.hideThinkingBlock;
		mode.toggleThinkingBlockVisibility();
		expect(mode.hideThinkingBlock).toBe(!hidden);
		checkRebuild();
		mode.rebuildInitialMessages("reconcile-same-transcript");
		checkRebuild();
		mode.rebuildChatFromMessages("replace-identity");
		const replay = plain(mode.chatContainer.render(100)).join("\n");
		expect(replay).not.toContain("✔ Task: executor");
		expect(replay).toContain("Task: executor");
		expect(mode.pendingTools.size).toBe(0);
	});

	it("keeps a steered user message and assistant reply reachable while detached Task cards and a live subagent await share the transcript", async () => {
		const childNames = ["ReceiptE767", "ConflictE767", "FrozenReviewE767", "BriefReviewE767"];
		const gates = new Map(childNames.map(name => [name, Promise.withResolvers<void>()]));
		const arrived = new Map(childNames.map(name => [name, Promise.withResolvers<void>()]));
		harness = await createHarness(
			async ({ last, lastText, allText }) => {
				const child = childNames.find(name => last?.role === "user" && lastText.includes(`Do child ${name} only`));
				if (child) {
					arrived.get(child)!.resolve();
					await gates.get(child)!.promise;
					const index = childNames.indexOf(child);
					return {
						toolCalls: [
							{
								id: `yield-${index}`,
								name: "yield",
								arguments: JSON.stringify({ result: { data: `child ${child} done` } }),
							},
						],
					};
				}
				if (last?.role === "user" && lastText.includes("start order")) {
					return {
						toolCalls: [
							TASK_A,
							TASK_B,
							{ id: "bash-work", name: "bash", arguments: JSON.stringify({ command: "sleep 0.5" }) },
						],
					};
				}
				if (last?.role === "user" && lastText.includes("8830 was meant")) {
					const frozenId = allText.match(/(\d+-FrozenReviewE767)/)?.[1] ?? "";
					const briefId = allText.match(/(\d+-BriefReviewE767)/)?.[1] ?? "";
					return {
						content:
							"8830 is excluded, continuing Parang v0.6.0 ... two independent reviewers are checking the same commit",
						toolCalls: [
							{
								id: "subagent-await-c",
								name: "subagent",
								arguments: JSON.stringify({
									action: "await",
									ids: [frozenId, briefId].filter(Boolean),
									timeout_ms: 60000,
									heartbeat_ms: 100,
									verbosity: "preview",
								}),
							},
						],
					};
				}
				return { content: "OTHER-REPLY" };
			},
			{ columns: 100, rows: 24 },
		);
		const { session, mode, events, terminal } = harness;

		const launch = session.prompt("start order");
		launch.catch(() => {});
		await waitFor(
			() => mode.pendingTools.has("task-call-a") && mode.pendingTools.has("task-call-b"),
			"task cards launched",
		);
		await waitFor(
			() => events.some(event => event.type === "tool_execution_start" && event.toolName === "bash"),
			"bash running",
		);
		await session.prompt("8830 was meant for another session, keep going on parang 0.6.0", {
			streamingBehavior: "steer",
		});
		gates.get("ReceiptE767")!.resolve();
		await waitFor(
			() =>
				session.messages.some(m => m.role === "assistant" && JSON.stringify(m).includes("reviewers are checking")),
			"assistant reply",
		);
		await waitFor(() => mode.pendingTools.has("subagent-await-c"), "live subagent await");
		await waitFor(
			() =>
				plain(mode.chatContainer.children.flatMap(child => child.render(100)))
					.join("\n")
					.includes("Subagent: awaiting 2 of 2"),
			"live subagent await rendered",
		);
		await waitFor(
			() => plain(terminal.getScrollBuffer()).some(line => line.includes("Subagent: awaiting 2 of 2")),
			"live subagent await shown",
		);

		const childDescriptions = mode.chatContainer.children.map(child => plain(child.render(100)).join("\n"));
		const indexOf = (needle: string) => childDescriptions.findIndex(text => text.includes(needle));
		const executorIndex = indexOf("Task: executor");
		const criticIndex = indexOf("Task: critic");
		const steerIndex = indexOf("8830 was meant for another session");
		const replyIndex = indexOf("8830 is excluded, continuing Parang v0.6.0");
		const awaitIndex = indexOf("Subagent: awaiting 2 of 2");
		expect(executorIndex).toBeGreaterThanOrEqual(0);
		expect(criticIndex).toBeGreaterThan(executorIndex);
		expect(steerIndex).toBeGreaterThan(criticIndex);
		expect(replyIndex).toBeGreaterThan(steerIndex);
		expect(awaitIndex).toBeGreaterThan(replyIndex);

		const liveRows = plain(terminal.getScrollBuffer());
		expect(liveRows.filter(line => line.includes("8830 was meant for another session"))).toHaveLength(1);
		expect(liveRows.filter(line => line.includes("8830 is excluded, continuing Parang v0.6.0"))).toHaveLength(1);
		expect(liveRows.some(line => line.includes("Subagent: awaiting 2 of 2"))).toBe(true);

		gates.get("ConflictE767")!.resolve();
		gates.get("FrozenReviewE767")!.resolve();
		gates.get("BriefReviewE767")!.resolve();
		await waitFor(
			() =>
				!mode.pendingTools.has("task-call-a") &&
				!mode.pendingTools.has("task-call-b") &&
				!mode.pendingTools.has("subagent-await-c"),
			"all background cards settled",
			20000,
		);
		const finalRows = plain(terminal.getScrollBuffer());
		expect(finalRows.filter(line => line.includes("Task: executor"))).toHaveLength(1);
		expect(finalRows.filter(line => line.includes("Task: critic"))).toHaveLength(1);
		expect(finalRows.filter(line => line.includes("8830 was meant for another session"))).toHaveLength(1);
		expect(finalRows.filter(line => line.includes("8830 is excluded, continuing Parang v0.6.0"))).toHaveLength(1);
	});
});
