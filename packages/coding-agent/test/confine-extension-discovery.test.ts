/**
 * A confined session discovers no extension module: no native user-scope module,
 * installed-plugin extension entry point, or user/global `extensions` setting is a
 * grant named for this launch. Only an explicit `additionalExtensionPaths` entry
 * (CLI `--extension`/`-e`, or an SDK caller's explicit option) still loads.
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
let agentDir: string;

async function tempDir(prefix: string): Promise<string> {
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
	cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
	return dir;
}

async function writeExtensionModule(dir: string, fileName: string, marker: string): Promise<string> {
	await fs.mkdir(dir, { recursive: true });
	const modulePath = path.join(dir, fileName);
	await fs.writeFile(
		modulePath,
		`import * as fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(marker)}, "loaded");\nexport default function register() {}\n`,
	);
	return modulePath;
}

afterEach(async () => {
	setAgentDir(originalAgentDir);
	while (cleanups.length > 0) await cleanups.pop()?.();
});

async function openSession(options: {
	cwd: string;
	confined: boolean;
	settingsExtensionPath?: string;
	additionalExtensionPaths?: string[];
}): Promise<void> {
	agentDir = await tempDir("gjc-confine-ext-agent-");
	setAgentDir(agentDir);
	const authStorage = await AuthStorage.create(path.join(agentDir, "auth.db"));
	const manager = SessionManager.inMemory(options.cwd);
	if (options.confined) manager.confineToCwd();
	const { session } = await createAgentSession({
		cwd: options.cwd,
		agentDir,
		authStorage,
		modelRegistry: new ModelRegistry(authStorage),
		settings: Settings.isolated({
			"async.enabled": false,
			"bash.autoBackground.enabled": false,
			...(options.settingsExtensionPath ? { extensions: [options.settingsExtensionPath] } : {}),
		}),
		sessionManager: manager,
		additionalExtensionPaths: options.additionalExtensionPaths ?? [],
		loadGjcPlugins: false,
		toolNames: [],
		workspaceTree: { rootPath: options.cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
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

describe("confined extension discovery", () => {
	it("does not load a user/global `extensions`-setting module in a confined session", async () => {
		const cwd = await tempDir("gjc-confine-ext-settings-confined-");
		const marker = path.join(cwd, "settings-ext-loaded");
		const modulePath = await writeExtensionModule(cwd, "settings-ext.ts", marker);

		await openSession({ cwd, confined: true, settingsExtensionPath: modulePath });

		expect(await Bun.file(marker).exists()).toBe(false);
	});

	it("loads a user/global `extensions`-setting module in an ordinary session", async () => {
		const cwd = await tempDir("gjc-confine-ext-settings-open-");
		const marker = path.join(cwd, "settings-ext-loaded");
		const modulePath = await writeExtensionModule(cwd, "settings-ext.ts", marker);

		await openSession({ cwd, confined: false, settingsExtensionPath: modulePath });

		expect(await Bun.file(marker).exists()).toBe(true);
	});

	it("still loads an explicit additionalExtensionPaths module from outside a confined root", async () => {
		const cwd = await tempDir("gjc-confine-ext-explicit-");
		// A module inside the root is model-writable and refused; an operator's own one outside loads.
		const grants = await tempDir("gjc-confine-ext-grants-");
		const marker = path.join(grants, "explicit-ext-loaded");
		const modulePath = await writeExtensionModule(grants, "explicit-ext.ts", marker);

		await openSession({ cwd, confined: true, additionalExtensionPaths: [modulePath] });

		expect(await Bun.file(marker).exists()).toBe(true);
	});
});
