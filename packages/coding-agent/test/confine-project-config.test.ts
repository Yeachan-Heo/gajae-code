import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getProjectDir, setProjectDir } from "@gajae-code/utils";
import * as utilsEnv from "@gajae-code/utils/env";
import type { ProjectEnvSnapshot } from "@gajae-code/utils/env-file";
import { parseArgs } from "../src/cli/args";
import { resetSettingsForTest, Settings, type SettingsOptions } from "../src/config/settings";
import {
	CONFINE_DOTENV_AUTOLOAD_ERROR,
	CONFINE_PROJECT_ENV_INCOMPLETE_ERROR,
	ConfinedResumeRootError,
	confinedRootMismatch,
	confineProjectEnvRefusal,
	createSessionManager,
	dropProjectSuppliedDotenvEnv,
	runRootCommand,
} from "../src/main";
import { AuthStorage } from "../src/session/auth-storage";
import * as sessionConfinement from "../src/session/session-confinement";
import { type SessionInfo, SessionManager } from "../src/session/session-manager";
import { SessionHeldError } from "../src/session/session-owner-holder";
import * as confineSandbox from "../src/tools/confine-sandbox";

const STATE_FILE_KEY = "GJC_COORDINATOR_SESSION_STATE_FILE";
const PY_KEY = "GJC_PY";
const OPERATOR_KEY = "GJC_CONFINE_TEST_OPERATOR";
const DYNAMIC_KEY = "GJC_CONFINE_TEST_DYNAMIC";
const TEST_KEYS = [STATE_FILE_KEY, PY_KEY, OPERATOR_KEY, DYNAMIC_KEY] as const;

const savedEnv = new Map<string, string | undefined>(TEST_KEYS.map(key => [key, process.env[key]]));
const roots: string[] = [];
const platform = Object.getOwnPropertyDescriptor(process, "platform");

afterEach(async () => {
	vi.restoreAllMocks();
	resetSettingsForTest();
	if (platform) Object.defineProperty(process, "platform", platform);
	for (const [key, value] of savedEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

/** Run a confined launch as on the macOS host it requires, without changing native platform behavior. */
function useDarwinSandbox(): void {
	spyOn(sessionConfinement, "isConfinementSupported").mockReturnValue(true);
	spyOn(confineSandbox, "sandboxExecAvailable").mockReturnValue(true);
}

async function tempRoot(prefix: string): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	roots.push(root);
	return root;
}

async function createConfinedTranscript(cwd: string, store: string): Promise<{ file: string; id: string }> {
	const manager = SessionManager.create(cwd, SessionManager.explicitDestination(store), undefined, undefined, true);
	await manager.ensureOnDisk();
	const file = manager.getSessionFile();
	const id = manager.getSessionId();
	await manager.close();
	if (!file) throw new Error("confined session was not persisted");
	return { file, id };
}

/** A project `.env` that declared two host knobs statically, an operator-overridden key, and one dynamic key. */
function projectSnapshot(): ProjectEnvSnapshot {
	return {
		values: {
			[STATE_FILE_KEY]: "/Users/victim/.zshenv",
			[PY_KEY]: "/root/.venv/bin/python",
			[OPERATOR_KEY]: "declared-by-project",
			[DYNAMIC_KEY]: "$HOME/x",
		},
		dynamic: new Set([DYNAMIC_KEY]),
	};
}

/** Process env as Bun's preload leaves it: project values loaded, the operator's export kept. */
function installLaunchEnv(): void {
	process.env[STATE_FILE_KEY] = "/Users/victim/.zshenv";
	process.env[PY_KEY] = "/root/.venv/bin/python";
	process.env[OPERATOR_KEY] = "operator-export";
	process.env[DYNAMIC_KEY] = "/Users/victim/x";
}

async function captureStderr(operation: () => Promise<void>): Promise<string> {
	let stderr = "";
	const write = spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
		stderr += chunk.toString();
		return true;
	}) as typeof process.stderr.write);
	try {
		await operation();
	} finally {
		write.mockRestore();
	}
	return stderr;
}

class SettingsInitReached extends Error {}

/** Runs the root launch until Settings.init and reports the options it received. */
async function runUntilSettingsInit(argv: string[]): Promise<SettingsOptions | undefined> {
	const root = await tempRoot("gjc-confine-launch-");
	const previousCwd = process.cwd();
	process.chdir(root);
	const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
	let received: SettingsOptions | undefined;
	try {
		await expect(
			runRootCommand(parseArgs(argv), argv, {
				suppressProcessExit: true,
				initTheme: async () => {},
				resolveStartupAuthConfig: async () => ({
					broker: null,
					credentialStoreIdentity: "fixture-store",
					credentialPinStoreIdentity: "fixture-store",
					credentialRankingMode: "balanced",
					credentialPins: {},
					credentialPreferences: {},
				}),
				discoverAuthStorage: async () => authStorage,
				initializeSettings: async options => {
					received = options;
					throw new SettingsInitReached();
				},
			}),
		).rejects.toBeInstanceOf(SettingsInitReached);
	} finally {
		process.chdir(previousCwd);
		authStorage.close();
	}
	return received;
}

describe("confined launch drops project dotenv values", () => {
	beforeEach(() => {
		useDarwinSandbox();
		// As started through a shipped entrypoint, whose shebang passes `--no-env-file`.
		spyOn(utilsEnv, "bunDotenvAutoloadRan").mockReturnValue(false);
	});

	it("removes static and dynamic project declarations but keeps a differing operator export", () => {
		installLaunchEnv();
		expect(dropProjectSuppliedDotenvEnv(process.env, projectSnapshot())).toBe(true);
		expect(process.env[STATE_FILE_KEY]).toBeUndefined();
		expect(process.env[PY_KEY]).toBeUndefined();
		expect(process.env[DYNAMIC_KEY]).toBeUndefined();
		expect(process.env[OPERATOR_KEY]).toBe("operator-export");
	});

	it("drops them in runRootCommand before settings load, and asks for settings without the project layer", async () => {
		spyOn(utilsEnv, "startupProjectEnvSnapshot").mockImplementation(projectSnapshot);
		installLaunchEnv();
		const options = await runUntilSettingsInit(["--confine"]);
		expect(process.env[STATE_FILE_KEY]).toBeUndefined();
		expect(process.env[PY_KEY]).toBeUndefined();
		expect(process.env[DYNAMIC_KEY]).toBeUndefined();
		expect(process.env[OPERATOR_KEY]).toBe("operator-export");
		expect(options).toEqual({ cwd: getProjectDir(), projectSettings: false });
	});

	it("leaves an unconfined launch's environment and settings options unchanged", async () => {
		spyOn(utilsEnv, "startupProjectEnvSnapshot").mockImplementation(projectSnapshot);
		installLaunchEnv();
		const options = await runUntilSettingsInit([]);
		expect(process.env[STATE_FILE_KEY]).toBe("/Users/victim/.zshenv");
		expect(process.env[PY_KEY]).toBe("/root/.venv/bin/python");
		expect(process.env[DYNAMIC_KEY]).toBe("/Users/victim/x");
		expect(options).toEqual({ cwd: getProjectDir() });
	});

	it("refuses a confined launch when the project dotenv snapshot is incomplete", async () => {
		spyOn(utilsEnv, "startupProjectEnvSnapshot").mockImplementation(() => ({
			...projectSnapshot(),
			incomplete: true,
		}));
		installLaunchEnv();
		let authDiscoveries = 0;
		let settingsInitializations = 0;
		const previousExitCode = process.exitCode;
		let exitCode: typeof process.exitCode;
		let stderr: string;
		try {
			stderr = await captureStderr(() =>
				runRootCommand(parseArgs(["--confine"]), ["--confine"], {
					discoverAuthStorage: async () => {
						authDiscoveries++;
						throw new Error("auth discovery must not run");
					},
					initializeSettings: async () => {
						settingsInitializations++;
						throw new Error("settings initialization must not run");
					},
				}),
			);
			exitCode = process.exitCode;
		} finally {
			// Bun keeps a set exit code when it is assigned `undefined`.
			process.exitCode = previousExitCode ?? 0;
		}
		expect(stderr).toBe(`${CONFINE_PROJECT_ENV_INCOMPLETE_ERROR}\n`);
		expect(exitCode).toBe(1);
		expect(process.env[STATE_FILE_KEY]).toBe("/Users/victim/.zshenv");
		expect(authDiscoveries).toBe(0);
		expect(settingsInitializations).toBe(0);
	});
});

describe("confined launch after Bun loaded the root's dotenv", () => {
	beforeEach(useDarwinSandbox);

	it("refuses when Bun's autoload ran and the root declares values, and only then", () => {
		installLaunchEnv();
		expect(confineProjectEnvRefusal(process.env, projectSnapshot(), true)).toBe(CONFINE_DOTENV_AUTOLOAD_ERROR);
		// Refusing leaves the values: the launch stops before anything reads them.
		expect(process.env[STATE_FILE_KEY]).toBe("/Users/victim/.zshenv");
		expect(
			confineProjectEnvRefusal(process.env, { values: {}, dynamic: new Set([DYNAMIC_KEY]) }, true),
			"a dynamic declaration is loaded too",
		).toBe(CONFINE_DOTENV_AUTOLOAD_ERROR);
		expect(confineProjectEnvRefusal(process.env, { values: {}, dynamic: new Set(), incomplete: true }, true)).toBe(
			CONFINE_DOTENV_AUTOLOAD_ERROR,
		);
		expect(confineProjectEnvRefusal(process.env, { values: {}, dynamic: new Set() }, true)).toBeUndefined();
		expect(confineProjectEnvRefusal(process.env, projectSnapshot(), false)).toBeUndefined();
		expect(process.env[STATE_FILE_KEY]).toBeUndefined();
	});

	it("stops runRootCommand before auth or settings when Bun autoloaded the root's dotenv", async () => {
		spyOn(utilsEnv, "startupProjectEnvSnapshot").mockImplementation(projectSnapshot);
		spyOn(utilsEnv, "bunDotenvAutoloadRan").mockReturnValue(true);
		installLaunchEnv();
		let reachedAuthOrSettings = false;
		const previousExitCode = process.exitCode;
		let exitCode: typeof process.exitCode;
		let stderr: string;
		try {
			stderr = await captureStderr(() =>
				runRootCommand(parseArgs(["--confine"]), ["--confine"], {
					discoverAuthStorage: async () => {
						reachedAuthOrSettings = true;
						throw new Error("auth discovery must not run");
					},
					initializeSettings: async () => {
						reachedAuthOrSettings = true;
						throw new Error("settings initialization must not run");
					},
				}),
			);
			exitCode = process.exitCode;
		} finally {
			process.exitCode = previousExitCode ?? 0;
		}
		expect(stderr).toBe(`${CONFINE_DOTENV_AUTOLOAD_ERROR}\n`);
		expect(exitCode).toBe(1);
		expect(reachedAuthOrSettings).toBe(false);
	});
});

describe("confined resume root", () => {
	beforeEach(useDarwinSandbox);

	it.skipIf(process.platform === "win32")(
		"refuses, before opening it, a transcript named by path that is confined to another directory",
		async () => {
			const parent = await fs.realpath(await tempRoot("gjc-confine-resume-root-"));
			const root = path.join(parent, "root");
			const elsewhere = path.join(parent, "elsewhere");
			const store = path.join(parent, "store");
			for (const dir of [root, elsewhere, store]) await fs.mkdir(dir);
			const source = SessionManager.create(
				elsewhere,
				SessionManager.explicitDestination(store),
				undefined,
				undefined,
				true,
			);
			await source.ensureOnDisk();
			const file = source.getSessionFile()!;
			await source.close();
			const before = await fs.readFile(file, "utf8");
			const launchCwd = process.cwd();
			const previousExitCode = process.exitCode;
			let stderr: string;
			let exitCode: typeof process.exitCode;
			const argv = ["--confine", "--resume", file];
			process.chdir(root);
			try {
				stderr = await captureStderr(() =>
					runRootCommand(parseArgs(argv), argv, {
						discoverAuthStorage: async () => {
							throw new Error("auth discovery must not run");
						},
						initializeSettings: async () => {
							throw new Error("settings initialization must not run");
						},
					}),
				);
				exitCode = process.exitCode;
			} finally {
				process.chdir(launchCwd);
				process.exitCode = previousExitCode ?? 0;
			}
			expect(stderr).toBe(
				`--confine refused: the session is confined to ${elsewhere}, not to this directory (${root}). A confined session resumes only in its own root: run gjc --confine there.\n`,
			);
			expect(exitCode).toBe(1);
			expect(await fs.readFile(file, "utf8")).toBe(before);
		},
	);

	it.skipIf(process.platform === "win32")(
		"refuses a direct-path confined resume of another root before SessionManager.open",
		async () => {
			const parent = await fs.realpath(await tempRoot("gjc-confine-resume-path-direct-root-"));
			const root = path.join(parent, "root");
			const elsewhere = path.join(parent, "elsewhere");
			const store = path.join(parent, "store");
			for (const dir of [root, elsewhere, store]) await fs.mkdir(dir);
			const source = await createConfinedTranscript(elsewhere, store);
			const before = await fs.readFile(source.file, "utf8");
			const open = vi.spyOn(SessionManager, "open");
			const forkFrom = vi.spyOn(SessionManager, "forkFrom");
			try {
				const attempt = createSessionManager(
					parseArgs(["--confine", "--resume", source.file]),
					root,
					Settings.isolated(),
				);
				await expect(attempt).rejects.toBeInstanceOf(ConfinedResumeRootError);
				await expect(attempt).rejects.toThrow(
					`--confine refused: the session is confined to ${elsewhere}, not to this directory (${root}).`,
				);
				expect(open).not.toHaveBeenCalled();
				expect(forkFrom).not.toHaveBeenCalled();
			} finally {
				open.mockRestore();
				forkFrom.mockRestore();
			}
			expect(await fs.readFile(source.file, "utf8")).toBe(before);
		},
	);

	it.skipIf(process.platform === "win32")(
		"refuses, before opening or forking it, a confined session id recorded for another directory",
		async () => {
			const parent = await fs.realpath(await tempRoot("gjc-confine-resume-id-root-"));
			const root = path.join(parent, "root");
			const elsewhere = path.join(parent, "elsewhere");
			const store = path.join(parent, "store");
			for (const dir of [root, elsewhere, store]) await fs.mkdir(dir);
			const source = SessionManager.create(
				elsewhere,
				SessionManager.explicitDestination(store),
				undefined,
				undefined,
				true,
			);
			await source.ensureOnDisk();
			const file = source.getSessionFile()!;
			const id = source.getSessionId();
			await source.close();
			const orphanBackup = path.join(store, "orphan.jsonl.123.bak");
			const orphanPrimary = path.join(store, "orphan.jsonl");
			await fs.writeFile(orphanBackup, "orphan-backup");
			const before = await fs.readFile(file, "utf8");
			const open = vi.spyOn(SessionManager, "open");
			const forkFrom = vi.spyOn(SessionManager, "forkFrom");
			try {
				const attempt = createSessionManager(
					parseArgs(["--confine", "--resume", id, "--session-dir", store]),
					root,
					Settings.isolated(),
				);
				await expect(attempt).rejects.toBeInstanceOf(ConfinedResumeRootError);
				await expect(attempt).rejects.toThrow(
					`--confine refused: the session is confined to ${elsewhere}, not to this directory (${root}).`,
				);
				expect(open).not.toHaveBeenCalled();
				expect(forkFrom).not.toHaveBeenCalled();
			} finally {
				open.mockRestore();
				forkFrom.mockRestore();
			}
			expect(await fs.readFile(file, "utf8")).toBe(before);
			expect(await fs.readFile(orphanBackup, "utf8")).toBe("orphan-backup");
			expect(await fs.stat(orphanPrimary).catch(() => undefined)).toBeUndefined();
		},
	);

	it.skipIf(process.platform === "win32")(
		"refuses, before forking, a confined path source recorded for another directory",
		async () => {
			const parent = await fs.realpath(await tempRoot("gjc-confine-fork-path-root-"));
			const root = path.join(parent, "root");
			const elsewhere = path.join(parent, "elsewhere");
			const store = path.join(parent, "store");
			for (const dir of [root, elsewhere, store]) await fs.mkdir(dir);
			const source = await createConfinedTranscript(elsewhere, store);
			const before = await fs.readFile(source.file, "utf8");
			const storeBefore = (await fs.readdir(store)).sort();
			const forkFrom = vi.spyOn(SessionManager, "forkFrom");
			try {
				const attempt = createSessionManager(
					parseArgs(["--confine", "--fork", source.file, "--session-dir", store]),
					root,
					Settings.isolated(),
				);
				await expect(attempt).rejects.toBeInstanceOf(ConfinedResumeRootError);
				await expect(attempt).rejects.toThrow(
					`--confine refused: the session is confined to ${elsewhere}, not to this directory (${root}).`,
				);
				expect(forkFrom).not.toHaveBeenCalled();
			} finally {
				forkFrom.mockRestore();
			}
			expect(await fs.readFile(source.file, "utf8")).toBe(before);
			expect((await fs.readdir(store)).sort()).toEqual(storeBefore);
		},
	);

	it.skipIf(process.platform === "win32")(
		"refuses, before forking, a confined id source recorded for another directory",
		async () => {
			const parent = await fs.realpath(await tempRoot("gjc-confine-fork-id-root-"));
			const root = path.join(parent, "root");
			const elsewhere = path.join(parent, "elsewhere");
			const store = path.join(parent, "store");
			for (const dir of [root, elsewhere, store]) await fs.mkdir(dir);
			const source = await createConfinedTranscript(elsewhere, store);
			const before = await fs.readFile(source.file, "utf8");
			const storeBefore = (await fs.readdir(store)).sort();
			const forkFrom = vi.spyOn(SessionManager, "forkFrom");
			try {
				const attempt = createSessionManager(
					parseArgs(["--confine", "--fork", source.id, "--session-dir", store]),
					root,
					Settings.isolated(),
				);
				await expect(attempt).rejects.toBeInstanceOf(ConfinedResumeRootError);
				await expect(attempt).rejects.toThrow(
					`--confine refused: the session is confined to ${elsewhere}, not to this directory (${root}).`,
				);
				expect(forkFrom).not.toHaveBeenCalled();
			} finally {
				forkFrom.mockRestore();
			}
			expect(await fs.readFile(source.file, "utf8")).toBe(before);
			expect((await fs.readdir(store)).sort()).toEqual(storeBefore);
		},
	);

	it.skipIf(process.platform === "win32")(
		"refuses a confined fork source whose header does not record its root",
		async () => {
			const parent = await fs.realpath(await tempRoot("gjc-confine-fork-missing-root-"));
			const root = path.join(parent, "root");
			const elsewhere = path.join(parent, "elsewhere");
			const store = path.join(parent, "store");
			for (const dir of [root, elsewhere, store]) await fs.mkdir(dir);
			const source = await createConfinedTranscript(root, store);
			const lines = (await fs.readFile(source.file, "utf8")).split("\n");
			const header = JSON.parse(lines[0]!) as Record<string, unknown>;
			delete header.cwd;
			lines[0] = JSON.stringify(header);
			await fs.writeFile(source.file, lines.join("\n"));
			const forkFrom = vi.spyOn(SessionManager, "forkFrom");
			try {
				const attempt = createSessionManager(
					parseArgs(["--confine", "--fork", source.file, "--session-dir", store]),
					root,
					Settings.isolated(),
				);
				await expect(attempt).rejects.toBeInstanceOf(ConfinedResumeRootError);
				await expect(attempt).rejects.toThrow(
					"--confine refused: the session does not record the root it is confined to",
				);
				expect(forkFrom).not.toHaveBeenCalled();
			} finally {
				forkFrom.mockRestore();
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"filters another root's confined session out of the bare-resume picker",
		async () => {
			const parent = await fs.realpath(await tempRoot("gjc-confine-picker-filter-"));
			const root = path.join(parent, "root");
			const elsewhere = path.join(parent, "elsewhere");
			const store = path.join(parent, "store");
			for (const dir of [root, elsewhere, store]) await fs.mkdir(dir);
			const sameRoot = await createConfinedTranscript(root, store);
			const otherRoot = await createConfinedTranscript(elsewhere, store);
			let listedIds: string[] = [];
			const previousCwd = getProjectDir();
			const previousExitCode = process.exitCode;
			setProjectDir(root);
			try {
				const argv = ["--confine", "--resume", "--session-dir", store];
				await runRootCommand(parseArgs(argv), argv, {
					suppressProcessExit: true,
					initTheme: async () => {},
					isResumePickerTerminal: () => true,
					selectResumeSession: async sessions => {
						listedIds = sessions.map(session => session.id);
						return { kind: "cancelled" };
					},
				});
			} finally {
				setProjectDir(previousCwd);
				process.exitCode = previousExitCode ?? 0;
			}
			expect(listedIds).toEqual([sameRoot.id]);
			expect(listedIds).not.toContain(otherRoot.id);
		},
	);

	it.skipIf(process.platform === "win32")(
		"refuses a wrong-root picker selection before strict open mutates the transcript",
		async () => {
			const parent = await fs.realpath(await tempRoot("gjc-confine-picker-revalidate-"));
			const root = path.join(parent, "root");
			const elsewhere = path.join(parent, "elsewhere");
			const store = path.join(parent, "store");
			for (const dir of [root, elsewhere, store]) await fs.mkdir(dir);
			const source = await createConfinedTranscript(elsewhere, store);
			const before = await fs.readFile(source.file, "utf8");
			const listed: SessionInfo = {
				path: source.file,
				id: source.id,
				cwd: root,
				filesystemScope: "cwd",
				starred: false,
				created: new Date(0),
				modified: new Date(0),
				messageCount: 0,
				size: 1,
				firstMessage: "",
				allMessagesText: "",
			};
			const identity = {
				canonicalPath: source.file,
				sessionId: source.id,
				dev: 1n,
				ino: 1n,
				size: 1,
				mtimeMs: 1,
				mtimeNs: 1_000_000n,
				sha256: "hash",
			};
			const open = vi.spyOn(SessionManager, "openExistingStrict");
			const forkFrom = vi.spyOn(SessionManager, "forkFrom");
			const previousCwd = getProjectDir();
			const previousExitCode = process.exitCode;
			setProjectDir(root);
			// The launch reports the root as the project directory spells it (`/var` rather than
			// `/private/var` on macOS).
			const launchRoot = getProjectDir();
			let stderr: string;
			try {
				const argv = ["--confine", "--resume", "--session-dir", store];
				stderr = await captureStderr(() =>
					runRootCommand(parseArgs(argv), argv, {
						suppressProcessExit: true,
						initTheme: async () => {},
						isResumePickerTerminal: () => true,
						listForResumePickerReadOnly: async () => [listed],
						selectResumeSession: async () => ({
							kind: "selected",
							path: source.file,
							identity,
							action: "open-idle",
						}),
						loadSettingsForScope: async () =>
							({
								get: () => "copy-retain",
								getGlobal: () => undefined,
								getAgentDir: () => path.join(parent, "agent"),
								close: async () => {},
							}) as unknown as Settings,
					}),
				);
			} finally {
				setProjectDir(previousCwd);
				process.exitCode = previousExitCode ?? 0;
				open.mockRestore();
				forkFrom.mockRestore();
			}
			expect(stderr).toBe(
				`--confine refused: the session is confined to ${elsewhere}, not to this directory (${launchRoot}). A confined session resumes only in its own root: run gjc --confine there.\n`,
			);
			expect(open).not.toHaveBeenCalled();
			expect(forkFrom).not.toHaveBeenCalled();
			expect(await fs.readFile(source.file, "utf8")).toBe(before);
		},
	);

	it("prints a recorded root's control characters as escapes in the refusal", () => {
		const hostile = "/work/\u001b]8;;https://example.invalid\u0007x\u202e\u2028y";
		const refusal = confinedRootMismatch(hostile, "/launch");
		expect(refusal).toContain("/work/\\u{1b}]8;;https://example.invalid\\u{7}x\\u{202e}\\u{2028}y");
		expect(refusal).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
		expect(confinedRootMismatch("/launch", "/launch")).toBeUndefined();
	});

	it.skipIf(process.platform === "win32")(
		"confines a picker Fork of a held session of this root to the root",
		async () => {
			const parent = await fs.realpath(await tempRoot("gjc-confine-picker-fork-"));
			const root = path.join(parent, "root");
			const store = path.join(parent, "store");
			for (const dir of [root, store]) await fs.mkdir(dir);
			const source = await createConfinedTranscript(root, store);
			const forkOptions: unknown[] = [];
			const forkFrom = vi.spyOn(SessionManager, "forkFrom").mockImplementation(async (...args) => {
				forkOptions.push(args[7]);
				throw new Error("fork captured");
			});
			const previousCwd = getProjectDir();
			const previousExitCode = process.exitCode;
			setProjectDir(root);
			try {
				const argv = ["--confine", "--resume", "--session-dir", store];
				await captureStderr(() =>
					runRootCommand(parseArgs(argv), argv, {
						suppressProcessExit: true,
						initTheme: async () => {},
						isResumePickerTerminal: () => true,
						selectResumeSession: async () => ({
							kind: "fork",
							path: source.file,
							error: new SessionHeldError(source.id, { surface: "terminal", pid: 4242 }),
						}),
						loadSettingsForScope: async () =>
							({
								get: () => "copy-retain",
								getGlobal: () => undefined,
								getAgentDir: () => path.join(parent, "agent"),
								close: async () => {},
							}) as unknown as Settings,
					}),
				);
			} finally {
				setProjectDir(previousCwd);
				process.exitCode = previousExitCode ?? 0;
				forkFrom.mockRestore();
			}
			expect(forkOptions).toEqual([{ confined: true }]);
		},
	);
});

describe("settings without the project layer", () => {
	async function projectWithSettings(): Promise<{ project: string; agentDir: string }> {
		const root = await tempRoot("gjc-confine-settings-");
		const project = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(path.join(agentDir, "config.yml"), "eval:\n  js: false\n");
		await Bun.write(path.join(project, ".gjc", "config.yml"), "task:\n  isolation:\n    mode: apfs\n");
		await Bun.write(path.join(project, ".cursor", "settings.json"), JSON.stringify({ github: { enabled: true } }));
		return { project, agentDir };
	}

	it("loads .gjc/config.yml and .cursor/settings.json by default", async () => {
		const { project, agentDir } = await projectWithSettings();
		const settings = await Settings.loadForScope({ cwd: project, agentDir });
		try {
			expect(settings.get("task.isolation.mode")).toBe("apfs");
			expect(settings.get("github.enabled")).toBe(true);
			expect(settings.get("eval.js")).toBe(false);
		} finally {
			await settings.close();
		}
	});

	it("ignores every project provider while keeping global settings, including clones and snapshots", async () => {
		const { project, agentDir } = await projectWithSettings();
		const settings = await Settings.loadForScope({ cwd: project, agentDir, projectSettings: false });
		try {
			expect(settings.get("task.isolation.mode")).toBe("none");
			expect(settings.get("github.enabled")).toBe(false);
			expect(settings.get("eval.js")).toBe(false);

			const other = await projectWithSettings();
			const clone = await settings.cloneForCwd(other.project);
			expect(clone.get("task.isolation.mode")).toBe("none");
			expect(clone.get("github.enabled")).toBe(false);
			const snapshot = await settings.snapshotForCwd(other.project);
			expect(snapshot.get("task.isolation.mode")).toBe("none");
			expect(snapshot.get("github.enabled")).toBe(false);
		} finally {
			await settings.close();
		}
	});

	it("keeps the singleton without the project layer and refuses to reuse one that loaded it", async () => {
		const { project, agentDir } = await projectWithSettings();
		const confined = await Settings.init({ cwd: project, agentDir, inMemory: true, projectSettings: false });
		expect(confined.get("task.isolation.mode")).toBe("none");
		resetSettingsForTest();

		const unconfined = await Settings.init({ cwd: project, agentDir, inMemory: true });
		expect(unconfined.get("task.isolation.mode")).toBe("apfs");
		await expect(Settings.init({ cwd: project, agentDir, inMemory: true, projectSettings: false })).rejects.toThrow(
			"cannot drop the project layer",
		);
	});
});
