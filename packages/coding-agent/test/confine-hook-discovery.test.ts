/**
 * A confined session loads no hook module: a hook runs, with full extension-handler
 * authority, outside the sandbox. A user-scope hook (`<agentDir>/hooks/pre|post/*`) is
 * not a grant named for this launch, and an explicit `hookPaths` entry is not loaded
 * either.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, setAgentDir } from "@gajae-code/utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { createAgentSession } from "../src/sdk/session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

const cleanups: Array<() => Promise<void>> = [];
const originalAgentDir = getAgentDir();

async function tempDir(prefix: string): Promise<string> {
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
	cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
	return dir;
}

afterEach(async () => {
	setAgentDir(originalAgentDir);
	while (cleanups.length > 0) await cleanups.pop()?.();
});

async function writeUserHook(agentDir: string, marker: string): Promise<void> {
	const hooksDir = path.join(agentDir, "hooks", "pre");
	await fs.mkdir(hooksDir, { recursive: true });
	await fs.writeFile(
		path.join(hooksDir, "read.ts"),
		`import * as fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(marker)}, "loaded");\nexport default function register() {}\n`,
	);
}

async function openSession(cwd: string, agentDir: string, confined: boolean, hookPaths: string[] = []): Promise<void> {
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
		hookPaths,
		loadGjcPlugins: false,
		toolNames: [],
		workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		contextFiles: [],
		skills: [],
		rules: [],
		promptTemplates: [],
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

describe("confined hook discovery", () => {
	it("does not import a user-scope hook module in a confined session", async () => {
		const cwd = await tempDir("gjc-confine-hook-confined-");
		const agentDir = await tempDir("gjc-confine-hook-agent-confined-");
		setAgentDir(agentDir);
		const marker = path.join(cwd, "hook-loaded");
		await writeUserHook(agentDir, marker);

		await openSession(cwd, agentDir, true);

		expect(await Bun.file(marker).exists()).toBe(false);
	});

	it("does not import an explicit hookPaths module in a confined session", async () => {
		const cwd = await tempDir("gjc-confine-hook-explicit-");
		const agentDir = await tempDir("gjc-confine-hook-agent-explicit-");
		setAgentDir(agentDir);
		const grants = await tempDir("gjc-confine-hook-grants-");
		const marker = path.join(grants, "hook-loaded");
		await writeUserHook(grants, marker);

		await openSession(cwd, agentDir, true, [path.join(grants, "hooks", "pre", "read.ts")]);
		expect(await Bun.file(marker).exists()).toBe(false);

		await openSession(cwd, agentDir, false, [path.join(grants, "hooks", "pre", "read.ts")]);
		expect(await Bun.file(marker).exists()).toBe(true);
	});

	it("imports a user-scope hook module in an ordinary session", async () => {
		const cwd = await tempDir("gjc-confine-hook-open-");
		const agentDir = await tempDir("gjc-confine-hook-agent-open-");
		setAgentDir(agentDir);
		const marker = path.join(cwd, "hook-loaded");
		await writeUserHook(agentDir, marker);

		await openSession(cwd, agentDir, false);

		expect(await Bun.file(marker).exists()).toBe(true);
	});
});
