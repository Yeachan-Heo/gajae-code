import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@gajae-code/agent-core";
import { type AssistantMessage, getBundledModel } from "@gajae-code/ai";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { loadAgentsMd } from "../src/discovery/agents-md";
import { createAgentSession } from "../src/sdk/session";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { convertToLlm } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";

/** Prompt a scripted session once and return everything its model request carried. */
async function promptedContext(cwd: string, confined: boolean, prompt: string): Promise<string> {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
	const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-confine-prompt-state-"));
	const authStorage = await AuthStorage.create(path.join(stateDir, "auth.db"));
	authStorage.setRuntimeApiKey("anthropic", "test-key");
	const sessionManager = SessionManager.inMemory(cwd);
	if (confined) sessionManager.confineToCwd();
	const requests: AgentMessage[][] = [];
	const response: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: "done" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test system prompt"], tools: [], messages: [] },
		convertToLlm,
		streamFn: (_model, context) => {
			requests.push(structuredClone(context.messages));
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({ type: "start", partial: response });
				stream.push({ type: "done", reason: "stop", message: response });
			});
			return stream;
		},
	});
	const session = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: new ModelRegistry(authStorage, path.join(stateDir, "models.yml")),
		toolRegistry: new Map(),
	});
	try {
		await session.prompt(prompt);
	} finally {
		await session.dispose();
		await sessionManager.close();
		authStorage.close();
		await fs.rm(stateDir, { recursive: true, force: true });
	}
	return JSON.stringify(requests);
}

describe("confined startup context", () => {
	for (const confined of [false, true]) {
		it(`${confined ? "disables" : "preserves"} automatic project instructions`, async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-confine-context-"));
			const cwd = path.join(root, "project");
			await fs.mkdir(cwd);
			await fs.mkdir(path.join(cwd, ".git"));
			const marker = "PROJECT_CONTEXT_REGRESSION_MARKER";
			await Bun.write(path.join(cwd, "AGENTS.md"), marker);
			const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
			const manager = SessionManager.create(
				cwd,
				SessionManager.explicitDestination(path.join(root, "sessions")),
				undefined,
				undefined,
				confined,
			);
			try {
				const { session } = await createAgentSession({
					cwd,
					agentDir: root,
					authStorage,
					modelRegistry: new ModelRegistry(authStorage),
					settings: Settings.isolated({ "async.enabled": false, "bash.autoBackground.enabled": false }),
					sessionManager: manager,
					disableExtensionDiscovery: true,
					extensions: [],
					toolNames: [],
					workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
					skills: [],
					rules: [],
					promptTemplates: [],
					slashCommands: [],
					enableMCP: false,
					enableLsp: false,
					skipPythonPreflight: true,
					loadGjcPlugins: false,
					parentTaskPrefix: "test",
				});
				try {
					expect(session.systemPrompt.join("\n").includes(marker)).toBe(!confined);
				} finally {
					await session.dispose();
				}
			} finally {
				await manager.close();
				authStorage.close();
				await fs.rm(root, { recursive: true, force: true });
			}
		});
	}

	it("neither scans the workspace tree nor inlines @mentions on the host when confined", async () => {
		const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-confine-prompt-")));
		try {
			await Bun.write(path.join(cwd, "TREE_LISTED_FILE.txt"), "tree");
			await Bun.write(path.join(cwd, "note.txt"), "MENTION_BODY_MARKER");
			const markers = ["TREE_LISTED_FILE", "MENTION_BODY_MARKER"];
			const carried = (context: string) => markers.filter(marker => context.includes(marker));

			expect(carried(await promptedContext(cwd, false, "please look at @note.txt"))).toEqual(markers);
			const confined = await promptedContext(cwd, true, "please look at @note.txt");
			expect(carried(confined)).toEqual([]);
			expect(confined).toContain("@note.txt");
		} finally {
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it("keeps ordinary ancestor discovery ordered from child to repository root", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-ordinary-context-"));
		const cwd = path.join(root, "child");
		try {
			await fs.mkdir(cwd);
			await Bun.write(path.join(root, "AGENTS.md"), "repository instructions");
			await Bun.write(path.join(cwd, "AGENTS.md"), "child instructions");
			const result = await loadAgentsMd({ cwd, home: root, repoRoot: root });
			expect(result.items.map(item => item.content)).toEqual(["child instructions", "repository instructions"]);
			expect(result.warnings).toEqual([]);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});
