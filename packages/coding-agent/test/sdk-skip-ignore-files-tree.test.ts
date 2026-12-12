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
	 * Workspace tree scans of a session started with `skipIgnoreFiles` that then
	 * runs turns, each past the tree refresh interval.
	 */
	async function scansOver(skipIgnoreFiles: boolean, turns: number): Promise<number> {
		const temp = TempDir.createSync("@gjc-sdk-skip-ignore-");
		fs.writeFileSync(path.join(temp.path(), "a.txt"), "a\n");
		const scans = spyOn(workspaceTreeModule, "buildWorkspaceTree");
		const realNow = Date.now;
		let offset = 0;
		const now = spyOn(Date, "now").mockImplementation(() => realNow() + offset);
		const auth = await AuthStorage.create(path.join(temp.path(), "auth.db"));
		auth.setRuntimeApiKey("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(auth, path.join(temp.path(), "models.yml"), undefined, {
			automaticRefresh: false,
		});
		try {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
			const result = await createAgentSession({
				cwd: temp.path(),
				agentDir: temp.path(),
				authStorage: auth,
				modelRegistry,
				model,
				settings: Settings.isolated({ "workspaceTree.mode": "eager", "compaction.enabled": false }),
				agentRegistry: new AgentRegistry(),
				sessionManager: SessionManager.inMemory(temp.path()),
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

	it("scans no workspace tree at startup", async () => {
		// Control: an eager session scans at startup.
		expect(await scansOver(false, 0)).toBeGreaterThan(0);
		expect(await scansOver(true, 0)).toBe(0);
	}, 30_000);

	it("never scans the workspace tree on later turns, since a scan opens the ignore files", async () => {
		const control = await scansOver(false, 3);
		expect(control).toBeGreaterThan(await scansOver(false, 0));
		expect(await scansOver(true, 3)).toBe(0);
	}, 30_000);
});
