import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import * as ai from "@gajae-code/ai";
import type { Model } from "@gajae-code/ai/types";
import { hookFetch } from "@gajae-code/utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

function codexModel(): Model {
	const base = ai.getBundledModel("openai", "gpt-5.1");
	if (!base) throw new Error("Expected openai/gpt-5.1 model to exist");
	return {
		...base,
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: "https://chatgpt.com/backend-api",
	};
}

function compactionSseBody(): string {
	return [
		{ type: "response.created", response: { id: "resp_1" } },
		{ type: "response.output_item.done", item: { type: "compaction", encrypted_content: "new_encrypted" } },
		{ type: "response.completed", response: { id: "resp_1" } },
	]
		.map(event => `data: ${JSON.stringify(event)}\n\n`)
		.join("");
}

describe("compaction provider context provenance", () => {
	let tempDir: string;
	let session: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-compaction-provenance-"));
	});

	afterEach(async () => {
		await session?.dispose();
		await session?.modelRegistry.dispose();
		session = undefined;
		authStorage?.close();
		authStorage = undefined;
		vi.restoreAllMocks();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it("keeps source entry identity when a context transform clones and rewrites a user turn", async () => {
		const model = codexModel();
		const sessionManager = SessionManager.inMemory();
		const userEntryId = sessionManager.appendMessage({
			role: "user",
			content: "raw secret",
			timestamp: Date.now() - 2,
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "answer" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 10,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 20,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now() - 1,
		});

		authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"));
		authStorage.setRuntimeApiKey("openai-codex", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const context = sessionManager.buildSessionContext();
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model,
				systemPrompt: ["system"],
				tools: [],
				messages: context.messages,
			},
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.keepRecentTokens": 1 }),
			modelRegistry,
			transformContext: messages =>
				messages.map(message =>
					message.role === "user" ? { ...message, content: "[rewritten secret]" } : message,
				),
		});

		using _hook = hookFetch(
			async () =>
				new Response(compactionSseBody(), {
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				}),
		);

		await session.compact();

		const compactionEntry = sessionManager.getEntries().find(entry => entry.type === "compaction");
		expect(compactionEntry?.type).toBe("compaction");
		const remote = (
			compactionEntry?.preserveData as {
				openaiRemoteCompaction?: { retainedUserEntryIds?: Array<string | null> };
			}
		)?.openaiRemoteCompaction;
		expect(remote?.retainedUserEntryIds).toEqual([userEntryId, null]);

		const replay = JSON.stringify(sessionManager.buildSessionContext().messages);
		expect(replay).toContain("[rewritten secret]");
		expect(replay).not.toContain("raw secret");
	});

	it("keeps a distinct openai-codex fallback candidate on the summary-only path", async () => {
		const baseModel = ai.getBundledModel("openai", "gpt-5.1");
		if (!baseModel) throw new Error("Expected openai/gpt-5.1 model to exist");
		const codex = codexModel();
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage({ role: "user", content: "please compact", timestamp: Date.now() - 2 });
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "answer" }],
			api: baseModel.api,
			provider: baseModel.provider,
			model: baseModel.id,
			stopReason: "stop",
			usage: {
				input: 10,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 20,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now() - 1,
		});

		authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"));
		authStorage.setRuntimeApiKey("openai-codex", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const context = sessionManager.buildSessionContext();
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model: baseModel,
				systemPrompt: ["ACTIVE_SESSION_SYSTEM_PROMPT"],
				tools: [
					{
						name: "active_session_tool",
						label: "Active session tool",
						description: "ACTIVE_SESSION_TOOL_MARKER",
						parameters: { type: "object", properties: {} },
						execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
					},
				],
				messages: context.messages,
			},
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.keepRecentTokens": 1,
				modelRoles: { default: `${codex.provider}/${codex.id}` },
			}),
			modelRegistry,
		});

		let requestBody = "";
		using _hook = hookFetch(async (_input, init) => {
			requestBody = String(init?.body ?? "");
			return new Response(compactionSseBody(), {
				status: 200,
				headers: { "Content-Type": "text/event-stream" },
			});
		});

		await session.compact();

		const parsed = JSON.parse(requestBody) as { instructions?: unknown; input?: unknown };
		const serialized = JSON.stringify(parsed);
		expect(requestBody).not.toContain("ACTIVE_SESSION_SYSTEM_PROMPT");
		expect(requestBody).not.toContain("ACTIVE_SESSION_TOOL_MARKER");
		expect(serialized).toContain("please compact");
	});
});
