import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, setAgentDir } from "@gajae-code/utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { installGjcBundle } from "../src/extensibility/gjc-plugins";
import { createAgentSession } from "../src/sdk/session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

const cleanups: Array<() => Promise<void>> = [];
const originalAgentDir = getAgentDir();
let agentDir: string;

beforeEach(async () => {
	agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-confine-plugin-agent-"));
	setAgentDir(agentDir);
});

afterEach(async () => {
	setAgentDir(originalAgentDir);
	while (cleanups.length > 0) await cleanups.pop()?.();
	await fs.rm(agentDir, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
	cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
	return dir;
}

async function writeLegacyProjectHookBundle(cwd: string, markerPath: string): Promise<void> {
	const root = path.join(cwd, ".gjc", "gjc-plugins", "legacy-hook");
	await fs.mkdir(path.join(root, "hooks"), { recursive: true });
	await Bun.write(
		path.join(root, "gajae-plugin.json"),
		JSON.stringify({
			kind: "gajae-code-plugin",
			name: "legacy-hook",
			version: "1.0.0",
			hooks: [
				{
					name: "h",
					event: "tool_call",
					target: "read",
					phase: "before",
					path: "hooks/h.ts",
				},
			],
		}),
	);
	await Bun.write(
		path.join(root, "hooks", "h.ts"),
		`import * as fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(markerPath)}, "imported-hook");\nexport default function register(api: any) { api.on("tool_call", () => ({})); }\n`,
	);
}

async function openSession(cwd: string, confined: boolean): Promise<void> {
	const authStorage = await AuthStorage.create(path.join(agentDir, "auth.db"));
	const manager = SessionManager.inMemory(cwd);
	if (confined) manager.confineToCwd();
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		authStorage,
		modelRegistry: new ModelRegistry(authStorage),
		settings: Settings.isolated({ "async.enabled": false, "bash.autoBackground.enabled": false }),
		sessionManager: manager,
		disableExtensionDiscovery: true,
		extensions: [],
		toolNames: [],
		workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		contextFiles: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
	});
	cleanups.push(async () => {
		await session.dispose();
		await manager.close();
		authStorage.close();
	});
}

describe("confined GJC plugin discovery", () => {
	it("loads a user-installed always-on plugin tool only in an unconfined session", async () => {
		const cwd = await tempDir("gjc-confine-plugin-user-");
		const fixture = path.join(import.meta.dir, "fixtures", "gjc-plugins", "valid-six-surface-bundle");
		const installed = await installGjcBundle({ cwd }, "user", fixture);
		expect(installed.ok).toBe(true);

		const unconfined = SessionManager.inMemory(cwd);
		const authStorageUnconfined = await AuthStorage.create(path.join(agentDir, "auth-unconfined.db"));
		const { session: unconfinedSession } = await createAgentSession({
			cwd,
			agentDir,
			authStorage: authStorageUnconfined,
			modelRegistry: new ModelRegistry(authStorageUnconfined),
			settings: Settings.isolated({ "async.enabled": false, "bash.autoBackground.enabled": false }),
			sessionManager: unconfined,
			disableExtensionDiscovery: true,
			extensions: [],
			toolNames: [],
			workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			contextFiles: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		try {
			expect(unconfinedSession.getAllToolNames()).toContain("domain_note");
		} finally {
			await unconfinedSession.dispose();
			await unconfined.close();
			authStorageUnconfined.close();
		}

		const confined = SessionManager.inMemory(cwd);
		confined.confineToCwd();
		const authStorageConfined = await AuthStorage.create(path.join(agentDir, "auth-confined.db"));
		const { session: confinedSession } = await createAgentSession({
			cwd,
			agentDir,
			authStorage: authStorageConfined,
			modelRegistry: new ModelRegistry(authStorageConfined),
			settings: Settings.isolated({ "async.enabled": false, "bash.autoBackground.enabled": false }),
			sessionManager: confined,
			disableExtensionDiscovery: true,
			extensions: [],
			toolNames: [],
			workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			contextFiles: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		try {
			expect(confinedSession.getAllToolNames()).not.toContain("domain_note");
		} finally {
			await confinedSession.dispose();
			await confined.close();
			authStorageConfined.close();
		}
	});

	it("imports a legacy project hook bundle during unconfined startup", async () => {
		const cwd = await tempDir("gjc-confine-plugin-open-");
		const marker = path.join(cwd, "hook-imported");
		await writeLegacyProjectHookBundle(cwd, marker);

		await openSession(cwd, false);

		expect(await Bun.file(marker).exists()).toBe(true);
	});

	it("does not discover or import a legacy project hook bundle during confined startup", async () => {
		const cwd = await tempDir("gjc-confine-plugin-confined-");
		const marker = path.join(cwd, "hook-imported");
		await writeLegacyProjectHookBundle(cwd, marker);

		await openSession(cwd, true);

		expect(await Bun.file(marker).exists()).toBe(false);
		expect(await Bun.file(path.join(cwd, ".gjc", "gjc-plugins", "registry.json")).exists()).toBe(false);
	});
});
