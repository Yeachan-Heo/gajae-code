import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent, ThinkingLevel } from "@gajae-code/agent-core";
import type { AssistantMessage } from "@gajae-code/ai";
import { getBundledModel } from "@gajae-code/ai/models";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { loadExtensions } from "@gajae-code/coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@gajae-code/coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { convertToLlm } from "@gajae-code/coding-agent/session/messages";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { getProjectAgentDir, TempDir } from "@gajae-code/utils";

const SUMMARY = "KEPT-TAIL-TEST-SUMMARY";

type WireBlock = { type: string; signature?: string; text?: string };
type WireMessage = { role: string; content: string | WireBlock[] };
type RecordedRequest = { status: number; roles: string[]; signatures: string[]; firstUserText: string };

function userText(message: WireMessage | undefined): string {
	if (!message) return "";
	if (typeof message.content === "string") return message.content;
	return message.content.map(block => block.text ?? "").join("");
}

/**
 * Local stand-in for the Messages API. Thinking signed before the compaction (prefix
 * `old-`) is bound to the conversation that existed then, so any request that starts with
 * the compaction summary and still replays such a block is rejected the way the provider
 * rejects it. Every successful answer is signed with a fresh `new-N` signature.
 */
function startProvider(requests: RecordedRequest[]): { url: string; stop: () => void } {
	let answers = 0;
	const sse = (events: Array<Record<string, unknown>>): string =>
		events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (!new URL(request.url).pathname.endsWith("/v1/messages")) return new Response("not found", { status: 404 });
			const body = (await request.json()) as { messages: WireMessage[] };
			const signatures = body.messages.flatMap(message =>
				typeof message.content === "string"
					? []
					: message.content.flatMap(block =>
							block.type === "thinking" && block.signature ? [block.signature] : [],
						),
			);
			const firstUserText = userText(body.messages[0]);
			const recorded: RecordedRequest = {
				status: 200,
				roles: body.messages.map(message => message.role),
				signatures,
				firstUserText,
			};
			requests.push(recorded);
			if (firstUserText.includes(SUMMARY) && signatures.some(signature => signature.startsWith("old-"))) {
				recorded.status = 400;
				return Response.json(
					{
						type: "error",
						error: {
							type: "invalid_request_error",
							message:
								"messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.",
						},
					},
					{ status: 400 },
				);
			}
			answers += 1;
			const signature = answers <= 3 ? `old-${answers}` : `new-${answers}`;
			const stream = sse([
				{
					type: "message_start",
					message: {
						id: `msg_${answers}`,
						type: "message",
						role: "assistant",
						model: "claude-sonnet-4-5",
						content: [],
						stop_reason: null,
						stop_sequence: null,
						usage: { input_tokens: 10, output_tokens: 0 },
					},
				},
				{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
				{
					type: "content_block_delta",
					index: 0,
					delta: { type: "thinking_delta", thinking: `reasoning ${answers}` },
				},
				{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature } },
				{ type: "content_block_stop", index: 0 },
				{ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: `answer ${answers}` } },
				{ type: "content_block_stop", index: 1 },
				{
					type: "message_delta",
					delta: { stop_reason: "end_turn", stop_sequence: null },
					usage: { output_tokens: 5 },
				},
				{ type: "message_stop" },
			]);
			return new Response(stream, { headers: { "content-type": "text/event-stream" } });
		},
	});
	return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

function signedThinkingSignatures(session: AgentSession): string[] {
	return session.messages.flatMap(message =>
		message.role === "assistant"
			? message.content.flatMap(block =>
					block.type === "thinking" && block.thinkingSignature ? [block.thinkingSignature] : [],
				)
			: [],
	);
}

describe("first request after a local compaction", () => {
	let tempDir: TempDir;
	let session: AgentSession;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let requests: RecordedRequest[];
	let provider: { url: string; stop: () => void };

	beforeEach(async () => {
		tempDir = TempDir.createSync("@kept-thinking-");
		const extensionsDir = path.join(getProjectAgentDir(tempDir.path()), "extensions");
		fs.mkdirSync(extensionsDir, { recursive: true });
		const extensionPath = path.join(extensionsDir, "fixed-summary.ts");
		fs.writeFileSync(
			extensionPath,
			[
				"export default function(pi) {",
				'\tpi.on("session_before_compact", async (event) => {',
				`\t\treturn { compaction: { summary: ${JSON.stringify(SUMMARY)}, shortSummary: undefined, firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore, details: {} } };`,
				"\t});",
				"}",
			].join("\n"),
		);
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		const extensionsResult = await loadExtensions([extensionPath], tempDir.path());
		const extensionRunner = new ExtensionRunner(
			extensionsResult.extensions,
			extensionsResult.runtime,
			tempDir.path(),
			sessionManager,
			modelRegistry,
		);
		requests = [];
		provider = startProvider(requests);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model to exist");
		const agent = new Agent({
			initialState: {
				model: { ...model, baseUrl: provider.url, reasoning: true, contextWindow: 200_000, maxTokens: 64_000 },
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			getApiKey: async () => "test-key",
			convertToLlm,
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"compaction.autoContinue": false,
				"compaction.keepRecentTokens": 1,
				"todo.reminders": false,
			}),
			modelRegistry,
			extensionRunner,
			thinkingLevel: ThinkingLevel.Medium,
		});
		session.setResourceSampler(() => ({ heapUsedBytes: 0, providerBytes: 0, messageCount: 0, imageBytes: 0 }));
	});

	afterEach(async () => {
		await session.dispose();
		await modelRegistry.dispose();
		authStorage.close();
		provider.stop();
		tempDir.removeSync();
	});

	async function buildCompactedSession(): Promise<void> {
		for (const text of ["question one", "question two", "question three"]) {
			await session.prompt(text);
			await session.waitForIdle();
		}
		expect(requests.map(request => request.status)).toEqual([200, 200, 200]);
		await session.compact();
		// The tail kept after the summary still carries thinking signed before the summary existed.
		expect(session.messages[0]?.role).toBe("compactionSummary");
		expect(signedThinkingSignatures(session)).toEqual(["old-3"]);
	}

	it("is not rejected: kept turns reach the provider without the thinking signed over the replaced prefix", async () => {
		await buildCompactedSession();
		requests.length = 0;

		await session.prompt("question four");
		await session.waitForIdle();

		expect(requests).toHaveLength(1);
		expect(requests[0].status).toBe(200);
		expect(requests[0].firstUserText).toContain(SUMMARY);
		expect(requests[0].signatures).toEqual([]);
		// The transcript and the live message keep the kept turn's thinking exactly as it was.
		expect(signedThinkingSignatures(session)).toEqual(["old-3", "new-4"]);
		const persisted = session.sessionManager
			.getEntries()
			.flatMap(entry => (entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : []));
		expect(persisted.flatMap(message => message.content.filter(block => block.type === "thinking")).length).toBe(4);
	});

	it("keeps replaying the thinking of turns produced after the compaction", async () => {
		await buildCompactedSession();
		requests.length = 0;

		await session.prompt("question four");
		await session.waitForIdle();
		await session.prompt("question five");
		await session.waitForIdle();

		expect(requests.map(request => request.status)).toEqual([200, 200]);
		expect(requests[0].signatures).toEqual([]);
		expect(requests[1].signatures).toEqual(["new-4"]);
	});

	it("still recovers through the signature retry when the mark did not reach the request", async () => {
		await buildCompactedSession();
		requests.length = 0;
		// A history rewrite that copies messages drops the in-memory mark; the retry is the safety net.
		session.agent.replaceMessages(structuredClone(session.agent.state.messages));

		await session.prompt("question four");
		await session.waitForIdle();

		expect(requests.map(request => request.status)).toEqual([400, 200]);
		expect(requests[0].signatures).toEqual(["old-3"]);
		expect(requests[1].signatures).toEqual([]);
	});
});

describe("first request after a compaction to another provider", () => {
	const OPENAI_FIXTURE_MODEL = "fixture-model";

	async function firstRequestBody(markKeptTurns: boolean, cwd: string): Promise<string> {
		const bodies: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				bodies.push(await request.text());
				const chunk = (delta: Record<string, string>, finishReason: string | null) => ({
					id: "fixture",
					object: "chat.completion.chunk",
					created: 0,
					model: OPENAI_FIXTURE_MODEL,
					choices: [{ index: 0, delta, finish_reason: finishReason }],
				});
				const data = [chunk({ role: "assistant", content: "ok" }, null), chunk({}, "stop")];
				return new Response(`${data.map(item => `data: ${JSON.stringify(item)}\n\n`).join("")}data: [DONE]\n\n`, {
					headers: { "content-type": "text/event-stream" },
				});
			},
		});
		const dir = TempDir.createSync("@kept-thinking-other-");
		const auth = await AuthStorage.create(path.join(dir.path(), "testauth.db"));
		auth.setRuntimeApiKey("fixture-openai", "fixture-key");
		const registry = new ModelRegistry(auth);
		const manager = SessionManager.inMemory(cwd);
		const keptAssistant: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "kept reasoning", thinkingSignature: "old-1" },
				{ type: "text", text: "kept answer" },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2,
		};
		manager.appendMessage({ role: "user", content: "old question", timestamp: 1 });
		const firstKept = manager.appendMessage(keptAssistant);
		manager.appendCompaction("summary text", undefined, firstKept, 100);
		const agent = new Agent({
			initialState: {
				model: {
					api: "openai-completions",
					provider: "fixture-openai",
					id: OPENAI_FIXTURE_MODEL,
					name: "Fixture",
					baseUrl: `http://127.0.0.1:${server.port}/v1`,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					maxTokens: 4096,
					contextWindow: 32_768,
					reasoning: false,
				},
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			getApiKey: async () => "fixture-key",
			convertToLlm,
		});
		const other = new AgentSession({
			agent,
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false, "todo.reminders": false }),
			modelRegistry: registry,
		});
		other.setResourceSampler(() => ({ heapUsedBytes: 0, providerBytes: 0, messageCount: 0, imageBytes: 0 }));
		try {
			const messages = manager.buildSessionContext().messages;
			other.agent.replaceMessages(markKeptTurns ? messages : structuredClone(messages));
			await other.prompt("next question");
			await other.waitForIdle();
			expect(bodies).toHaveLength(1);
			return bodies[0];
		} finally {
			await other.dispose();
			await registry.dispose();
			auth.close();
			server.stop(true);
			dir.removeSync();
		}
	}

	it("is byte for byte the same whether or not the kept turns are marked", async () => {
		// Freeze the clock and scan an empty workspace so the request body does not
		// pick up minute-level relative ages or local time between the two builds.
		const workspace = TempDir.createSync("@kept-thinking-workspace-");
		const cwd = path.join(workspace.path(), "empty");
		fs.mkdirSync(cwd);
		setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		try {
			const marked = await firstRequestBody(true, cwd);
			const unmarked = await firstRequestBody(false, cwd);

			expect(marked).toBe(unmarked);
			expect(marked).toContain("kept reasoning");
			expect(marked).toContain("kept answer");
		} finally {
			setSystemTime();
			workspace.removeSync();
		}
	});
});
