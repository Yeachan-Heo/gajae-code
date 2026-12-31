import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent, type AgentTool } from "@gajae-code/agent-core";
import type { AssistantMessage, Model } from "@gajae-code/ai";
import { streamOpenAICompletions } from "@gajae-code/ai/providers/openai-completions";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";
import * as z from "zod/v4";

const PROVIDER = "local-test";
const MODEL_ID = "local-model";
const ERROR_MESSAGE =
	"Model output contains an unrecoverable tool call. Previously delivered tool calls must not be executed again on retry.";

/** Error body of oMLX v0.8.9, which sends the same object in the stream and as an HTTP 500 body. */
function errorBody(code = "invalid_tool_call", message = ERROR_MESSAGE) {
	return { error: { message, type: "server_error", param: null, code } };
}

function chunk(delta: Record<string, unknown>, finishReason: string | null = null) {
	return {
		id: "chatcmpl-test",
		object: "chat.completion.chunk",
		created: 1,
		model: MODEL_ID,
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	};
}

function sse(...events: object[]): Response {
	const lines = [chunk({ role: "assistant" }), ...events].map(event => `data: ${JSON.stringify(event)}\n\n`);
	return new Response(`${lines.join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}

const toolCallDelta = {
	tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "probe", arguments: "{}" } }],
};
const refused = () => sse(errorBody());
const calledTool = () => sse(chunk(toolCallDelta), chunk({}, "tool_calls"));
const answered = () => sse(chunk({ content: "recovered" }), chunk({}, "stop"));

describe.serial("AgentSession retry of a tool call the server refused", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;
	let server: Bun.Server<undefined> | undefined;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@gjc-invalid-tool-call-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.setRuntimeApiKey(PROVIDER, "test-key");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
		await server?.stop(true);
		server = undefined;
		authStorage.close();
		tempDir.removeSync();
	});

	/** Serves `replies` in order and repeats the last one. No `retry.*` setting is configured unless given. */
	function start(
		replies: Array<() => Response>,
		settingsOverrides: Record<string, unknown> = {},
		fallbacks: string[] = [],
	) {
		const requests: Array<{ messages: unknown[] }> = [];
		const events: AgentSessionEvent[] = [];
		const counts = { toolRuns: 0 };
		server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch(request) {
				requests.push((await request.json()) as { messages: unknown[] });
				const reply = replies[Math.min(requests.length, replies.length) - 1];
				if (!reply) throw new Error("Expected at least one reply");
				return reply();
			},
		});
		const model: Model<"openai-completions"> = {
			id: MODEL_ID,
			name: MODEL_ID,
			api: "openai-completions",
			provider: PROVIDER,
			baseUrl: `http://127.0.0.1:${server.port}/v1`,
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8192,
		};
		const probe: AgentTool = {
			name: "probe",
			label: "Probe",
			description: "Read a synthetic value",
			parameters: z.object({}),
			async execute() {
				counts.toolRuns++;
				return { content: [{ type: "text", text: "value" }], details: {} };
			},
		};
		const settings = Settings.isolated({ "compaction.enabled": false, ...settingsOverrides });
		const selector = `${PROVIDER}/${MODEL_ID}`;
		settings.set("modelRoles", { default: fallbacks.length > 0 ? [selector, ...fallbacks] : selector });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [probe], messages: [] },
			// The provider's own HTTP retries are off, so each request is one session attempt.
			streamFn: (_model, context, options) =>
				streamOpenAICompletions(model, context, { ...options, apiKey: "test-key", requestMaxRetries: 0 }),
		});
		const created = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry: new ModelRegistry(authStorage),
		});
		session = created;
		created.subscribe(event => events.push(event));
		return {
			session: created,
			requests,
			counts,
			retryStarts: () => events.filter(event => event.type === "auto_retry_start"),
			retryEnds: () => events.filter(event => event.type === "auto_retry_end"),
			lastAssistant: () =>
				created.agent.state.messages.findLast(message => message.role === "assistant") as AssistantMessage,
		};
	}

	function skipBackoff(): void {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
	}

	it("sends the same request again after earlier tool work and runs that tool once", async () => {
		skipBackoff();
		const run = start([calledTool, refused, refused, answered]);

		await run.session.prompt("go");
		await run.session.waitForIdle();

		expect(run.requests).toHaveLength(4);
		expect(run.requests[2]?.messages).toEqual(run.requests[1]?.messages);
		expect(run.requests[3]?.messages).toEqual(run.requests[1]?.messages);
		expect(run.counts.toolRuns).toBe(1);
		expect(run.retryEnds()).toEqual([expect.objectContaining({ success: true })]);
		expect(run.lastAssistant()).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: "recovered" }],
		});
	});

	it("stops at the default retry limit and shows the server's error", async () => {
		skipBackoff();
		const run = start([refused]);

		await run.session.prompt("go");
		await run.session.waitForIdle();

		expect(run.requests).toHaveLength(4);
		expect(run.retryStarts()).toEqual(
			[1, 2, 3].map(attempt => expect.objectContaining({ attempt, maxAttempts: 3, unbounded: false })),
		);
		expect(run.retryEnds()).toEqual([expect.objectContaining({ success: false, finalError: ERROR_MESSAGE })]);
		expect(run.lastAssistant()).toMatchObject({ stopReason: "error", errorMessage: ERROR_MESSAGE });
	});

	it("stops at the default retry limit when the message reads like a transient failure", async () => {
		skipBackoff();
		const message = "Malformed tool call, please retry your request";
		const transient = () => sse(errorBody(undefined, message));
		const run = start([transient, transient, transient, transient, answered]);

		await run.session.prompt("go");
		await run.session.waitForIdle();

		expect(run.requests).toHaveLength(4);
		expect(run.retryStarts()).toEqual(
			[1, 2, 3].map(attempt => expect.objectContaining({ attempt, maxAttempts: 3, unbounded: false })),
		);
		expect(run.lastAssistant()).toMatchObject({ stopReason: "error", errorMessage: message });
	});

	it("keeps the unbounded transient retry of a configured retry.* setting", async () => {
		skipBackoff();
		const transient = () => sse(errorBody(undefined, "Malformed tool call, please retry your request"));
		const run = start([transient, transient, transient, answered], { "retry.maxRetries": 1 });

		await run.session.prompt("go");
		await run.session.waitForIdle();

		expect(run.requests).toHaveLength(4);
		expect(run.lastAssistant().stopReason).toBe("stop");
	});

	it("keeps terminal wording terminal on a managed fallback chain", async () => {
		skipBackoff();
		authStorage.setRuntimeApiKey("openai", "test-key");
		const terminal = () => sse(errorBody(undefined, "Invalid request: invalid schema"));
		const run = start([terminal, answered], {}, ["openai/gpt-4o-mini"]);

		await run.session.prompt("go");
		await run.session.waitForIdle();

		expect(run.requests).toHaveLength(1);
		expect(run.lastAssistant().stopReason).toBe("error");
	});

	it("sends nothing more when the user stops during the wait", async () => {
		const run = start([refused, answered]);
		const waiting = Promise.withResolvers<void>();
		run.session.subscribe(event => {
			if (event.type === "auto_retry_start") waiting.resolve();
		});

		const prompt = run.session.prompt("go");
		await waiting.promise;
		await run.session.abort();
		await prompt;
		await run.session.waitForIdle();

		expect(run.requests).toHaveLength(1);
		expect(run.retryEnds()).toEqual([expect.objectContaining({ success: false })]);
	});

	it("does not retry when retry is disabled", async () => {
		skipBackoff();
		const run = start([refused, answered], { "retry.enabled": false });

		await run.session.prompt("go");
		await run.session.waitForIdle();

		expect(run.requests).toHaveLength(1);
		expect(run.lastAssistant()).toMatchObject({ stopReason: "error", errorMessage: ERROR_MESSAGE });
	});

	it.each([
		["another code in the stream", () => sse(errorBody("incomplete_tool_call"))],
		["a cased code in the stream", () => sse(errorBody("INVALID_TOOL_CALL"))],
		["HTTP 400 with the same code", () => Response.json(errorBody(), { status: 400 })],
		["HTTP 500 with the same code", () => Response.json(errorBody(), { status: 500 })],
	])("leaves %s to the existing policy", async (_label, reply) => {
		skipBackoff();
		const run = start([reply, answered]);

		await run.session.prompt("go");
		await run.session.waitForIdle();

		expect(run.requests).toHaveLength(1);
		expect(run.lastAssistant().stopReason).toBe("error");
	});

	it.each([
		["a tool call", toolCallDelta],
		["text", { content: "partial" }],
		["reasoning", { reasoning_content: "partial" }],
	])("does not retry once the attempt delivered %s", async (_label, delta) => {
		skipBackoff();
		const run = start([() => sse(chunk(delta), errorBody()), answered]);

		await run.session.prompt("go");
		await run.session.waitForIdle();

		expect(run.requests).toHaveLength(1);
		expect(run.counts.toolRuns).toBe(0);
		expect(run.lastAssistant()).toMatchObject({ stopReason: "error", errorMessage: ERROR_MESSAGE });
	});
});
