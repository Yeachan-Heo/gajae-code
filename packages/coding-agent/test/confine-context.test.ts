import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { loadAgentsMd } from "../src/discovery/agents-md";
import { createAgentSession } from "../src/sdk/session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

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
				SessionManager.explicitDestination(cwd),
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
