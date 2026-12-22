import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type AssistantMessage, getBundledModel } from "@gajae-code/ai";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { AgentRegistry } from "@gajae-code/coding-agent/registry/agent-registry";
import { createAgentSession, Settings } from "@gajae-code/coding-agent/sdk";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import * as workspaceTreeModule from "@gajae-code/coding-agent/workspace-tree";
import { TempDir } from "@gajae-code/utils";

function reply(): AssistantMessage {
	return {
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
}

describe("createAgentSession with skipIgnoreFiles", () => {
	/**
	 * Workspace tree scans of a session started with `skipIgnoreFiles` (or confined)
	 * that then runs turns, each past the tree refresh interval.
	 */
	async function scansOver(skipIgnoreFiles: boolean, turns: number, confined = false): Promise<number> {
		const temp = TempDir.createSync("@gjc-sdk-skip-ignore-");
		const workspace = path.join(temp.path(), "workspace");
		const agentDir = path.join(temp.path(), "agent");
		fs.mkdirSync(workspace);
		fs.mkdirSync(agentDir);
		fs.writeFileSync(path.join(workspace, "a.txt"), "a\n");
		const scans = spyOn(workspaceTreeModule, "buildWorkspaceTree");
		const realNow = Date.now;
		let offset = 0;
		const now = spyOn(Date, "now").mockImplementation(() => realNow() + offset);
		const auth = await AuthStorage.create(path.join(temp.path(), "auth.db"));
		auth.setRuntimeApiKey("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(auth, path.join(agentDir, "models.yml"), undefined, {
			automaticRefresh: false,
		});
		try {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
			const sessionManager = SessionManager.inMemory(workspace);
			if (confined) sessionManager.confineToCwd();
			const result = await createAgentSession({
				cwd: workspace,
				agentDir,
				authStorage: auth,
				modelRegistry,
				model,
				settings: Settings.isolated({ "workspaceTree.mode": "eager", "compaction.enabled": false }),
				agentRegistry: new AgentRegistry(),
				sessionManager,
				disableExtensionDiscovery: true,
				toolNames: [],
				skills: [],
				rules: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				deferOptionalModelRefresh: true,
				skipIgnoreFiles,
			});
			try {
				result.session.agent.streamFn = () => {
					const response = reply();
					const stream = new AssistantMessageEventStream();
					queueMicrotask(() => {
						stream.push({ type: "start", partial: response });
						stream.push({ type: "done", reason: "stop", message: response });
					});
					return stream;
				};
				for (let turn = 0; turn < turns; turn++) {
					offset += 120_000;
					await result.session.prompt(`turn ${turn}?`);
				}
				return scans.mock.calls.length;
			} finally {
				await result.session.dispose();
			}
		} finally {
			now.mockRestore();
			scans.mockRestore();
			await modelRegistry.dispose();
			auth.close();
			temp.removeSync();
		}
	}

	it("never scans the workspace tree at startup or on later turns, since a scan opens the ignore files", async () => {
		const startupScans = await scansOver(false, 0);
		expect(startupScans).toBeGreaterThan(0);
		expect(await scansOver(false, 3)).toBeGreaterThan(startupScans);
		expect(await scansOver(true, 3)).toBe(0);
	}, 30_000);

	it("never scans a confined session's workspace tree on the host, at startup or on later turns", async () => {
		expect(await scansOver(false, 3, true)).toBe(0);
	}, 30_000);
});
