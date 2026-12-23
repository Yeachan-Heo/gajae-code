import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TempDir } from "@gajae-code/utils";
import type { Args } from "../src/cli/args";
import { parseArgs } from "../src/cli/args";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import type { SettingPath } from "../src/config/settings-schema";
import {
	BARE_RESUME_CONFLICT_ERROR,
	BARE_RESUME_INTERACTIVE_ERROR,
	BARE_RESUME_OPEN_ERROR,
	CONFINE_UNSUPPORTED_PLATFORM_ERROR,
	createSessionManager,
	operatorFacingSessionOpenMessage,
	runInteractiveMode,
	runRootCommand,
	SessionForkDeclinedError,
	SessionNotFoundError,
	StartupUpdateOrchestrator,
} from "../src/main";
import type { InteractiveMode } from "../src/modes/interactive-mode";
import type { ResumeSessionIdentity } from "../src/sdk/session-readonly/storage";
import type { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionMigrationBusyError } from "../src/session/internal/session-open-errors";
import {
	SESSION_OVERSIZED_RECOVERY_MESSAGE,
	SessionArtifactCapacityError,
	type SessionDestination,
	type SessionInfo,
	SessionManager,
	SessionTranscriptOversizedError,
} from "../src/session/session-manager";

const SESSION_FORK_DECLINED_MESSAGE =
	'Session "selected" is in another project (/worktree). Re-run from that directory, or accept the fork when prompted.';

const SESSION_ARTIFACT_CAPACITY_RECOVERY_MESSAGE =
	"The selected legacy session's artifacts exceed the supported migration capacity. Archive or remove only that legacy session's artifacts after confirming they are no longer needed, then retry.";
const SESSION_MIGRATION_BUSY_MESSAGE = "Another session migration is still active. Wait for it to finish, then retry.";

const identity: ResumeSessionIdentity = {
	canonicalPath: "/sessions/selected.jsonl",
	sessionId: "selected",
	dev: 1n,
	ino: 1n,
	size: 1,
	mtimeMs: 1,
	mtimeNs: 1_000_000n,
	sha256: "hash",
};

const sessionInfo: SessionInfo = {
	path: identity.canonicalPath,
	id: identity.sessionId,
	cwd: "/worktree",
	starred: false,
	created: new Date(0),
	modified: new Date(0),
	messageCount: 1,
	size: 1,
	firstMessage: "resume",
	allMessagesText: "resume",
};

afterEach(() => {
	resetSettingsForTest();
	process.exitCode = undefined;
	vi.restoreAllMocks();
});

function bareArgs(overrides: Partial<Args> = {}): Args {
	return { messages: [], fileArgs: [], unknownFlags: new Map(), resume: true, ...overrides };
}

function resumeStartup(): StartupUpdateOrchestrator {
	return new StartupUpdateOrchestrator(
		"interactive",
		() => false,
		async () => undefined,
	);
}

async function captureStderr(operation: () => Promise<void>): Promise<string> {
	const originalWrite = process.stderr.write;
	let stderr = "";
	process.stderr.write = ((chunk: string | Uint8Array) => {
		stderr += chunk.toString();
		return true;
	}) as typeof process.stderr.write;
	try {
		await operation();
	} finally {
		process.stderr.write = originalWrite;
	}
	return stderr;
}

/** Bare resume opens into the managed scope selected from the initialized settings singleton. */
async function initializeBareResumeManagedScope(): Promise<void> {
	await Settings.init({ inMemory: true, cwd: process.cwd() });
}

async function expectEarlyBareResumeRejection(args: Args, isResumePickerTerminal: boolean): Promise<string> {
	const originalExitCode = process.exitCode;
	let authDiscoveries = 0;
	let settingsInitializations = 0;
	let stdinReads = 0;
	let pickerLists = 0;
	const never = Promise.withResolvers<string | undefined>();
	const stderr = await captureStderr(async () => {
		await runRootCommand(args, [], {
			suppressProcessExit: true,
			isResumePickerTerminal: () => isResumePickerTerminal,
			discoverAuthStorage: async () => {
				authDiscoveries++;
				throw new Error("auth discovery must not run");
			},
			initializeSettings: async () => {
				settingsInitializations++;
				throw new Error("settings initialization must not run");
			},
			readPipedInput: async () => {
				stdinReads++;
				return await never.promise;
			},
			listForResumePickerReadOnly: async () => {
				pickerLists++;
				return [sessionInfo];
			},
		});
	});
	expect(authDiscoveries).toBe(0);
	expect(settingsInitializations).toBe(0);
	expect(stdinReads).toBe(0);
	expect(pickerLists).toBe(0);
	expect(process.exitCode).toBe(originalExitCode);
	return stderr;
}

describe("bare resume startup gating", () => {
	it("gives conflicts precedence in both argv orders and combined forms before every startup dependency", async () => {
		for (const args of [
			parseArgs(["--resume", "--continue"]),
			parseArgs(["--continue", "--resume"]),
			parseArgs(["--resume", "-c"]),
			parseArgs(["-c", "--resume"]),
			parseArgs(["--resume", "--fork", "source"]),
			parseArgs(["--fork", "source", "--resume"]),
			parseArgs(["--resume", "--no-session"]),
			parseArgs(["--no-session", "--resume"]),
			parseArgs(["--resume", "--continue", "--fork", "source", "--no-session"]),
			parseArgs(["--no-session", "--fork", "source", "--continue", "--resume"]),
		]) {
			expect(await expectEarlyBareResumeRejection(args, false)).toBe(`${BARE_RESUME_CONFLICT_ERROR}\n`);
		}
	});

	it("rejects --confine off macOS before any startup work or session", async () => {
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		try {
			// Linux runs the pinned file walk but has no sandbox for the confined shell and walks.
			for (const value of ["win32", "linux"] as const) {
				Object.defineProperty(process, "platform", { value });
				for (const args of [parseArgs(["--confine"]), parseArgs(["--confine", "--resume"])]) {
					expect(await expectEarlyBareResumeRejection(args, true)).toBe(`${CONFINE_UNSUPPORTED_PLATFORM_ERROR}\n`);
				}
			}
		} finally {
			if (platform) Object.defineProperty(process, "platform", platform);
		}
	});

	it("rejects the normal local route when stdin or stdout is not a TTY before startup work", async () => {
		expect(await expectEarlyBareResumeRejection(bareArgs(), false)).toBe(`${BARE_RESUME_INTERACTIVE_ERROR}\n`);
	});

	it("rejects the TTY-backed print route before startup work", async () => {
		expect(await expectEarlyBareResumeRejection(bareArgs({ print: true }), true)).toBe(
			`${BARE_RESUME_INTERACTIVE_ERROR}\n`,
		);
	});

	it("preserves undefined, zero, and nonzero exit codes in isolated route probes", async () => {
		for (const exitCode of ["undefined", "0", "7"]) {
			const probe = Bun.spawn(
				[process.execPath, path.join(import.meta.dir, "fixtures/resume-exit-code-probe.ts"), exitCode],
				{
					cwd: path.join(import.meta.dir, ".."),
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			const [status, stderr] = await Promise.all([probe.exited, new Response(probe.stderr).text()]);
			expect(status).toBe(0);
			expect(stderr).toBe(`${BARE_RESUME_INTERACTIVE_ERROR}\n`);
		}
	});

	it("keeps cancellation from loading settings or touching managed settings/config/agent storage", async () => {
		let pickerCalls = 0;
		let opens = 0;
		let listedCwd: string | undefined;
		let listedSessionDir: string | undefined;
		const pickerEvents: string[] = [];
		await runRootCommand(bareArgs({ sessionDir: "/sessions/custom" }), [], {
			suppressProcessExit: true,
			initTheme: async () => {
				pickerEvents.push("theme");
			},
			isResumePickerTerminal: () => true,
			listForResumePickerReadOnly: async (cwd, sessionDir) => {
				pickerEvents.push("list");
				listedCwd = cwd;
				listedSessionDir = sessionDir;
				return [];
			},
			selectResumeSession: async () => {
				pickerCalls++;
				return { kind: "cancelled" };
			},
			openExistingSessionStrict: async () => {
				opens++;
				return { kind: "error", reason: "missing" };
			},
		});
		expect(pickerEvents).toEqual(["theme", "list"]);
		expect(listedCwd).toBe(process.cwd());
		expect(listedSessionDir).toBe("/sessions/custom");
		expect(pickerCalls).toBe(0);
		expect(opens).toBe(0);

		let settingsLoads = 0;
		const stdoutWrite = spyOn(process.stdout, "write").mockImplementation(() => true);
		const stderrWrite = spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			await runRootCommand(bareArgs(), [], {
				suppressProcessExit: true,
				isResumePickerTerminal: () => true,
				listManagedForResumePickerReadOnly: async () => [sessionInfo],
				selectResumeSession: async () => ({ kind: "cancelled" }),
				loadSettingsForScope: async () => {
					settingsLoads++;
					throw new Error("settings must not load before picker consent");
				},
				openExistingSessionStrict: async () => {
					opens++;
					return { kind: "error", reason: "missing" };
				},
			});
		} finally {
			stdoutWrite.mockRestore();
			stderrWrite.mockRestore();
		}
		expect(settingsLoads).toBe(0);
		expect(stdoutWrite).not.toHaveBeenCalled();
		expect(stderrWrite).not.toHaveBeenCalled();
		expect(opens).toBe(0);

		await initializeBareResumeManagedScope();
		await runRootCommand(bareArgs(), [], {
			suppressProcessExit: true,
			isResumePickerTerminal: () => true,
			listManagedForResumePickerReadOnly: async () => [sessionInfo],
			selectResumeSession: async () => ({ kind: "selected", path: sessionInfo.path, identity, action: "open-idle" }),
			openExistingSessionStrict: async selected => {
				opens++;
				expect(selected).toBe(identity);
				return { kind: "error", reason: "identity-mismatch" };
			},
		});
		expect(opens).toBe(1);
		expect(BARE_RESUME_OPEN_ERROR).toBe("Could not open the selected session. Use --resume <id>.");
	});

	it("uses the scoped managed root for default inventory and strict-open authority", async () => {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-resume-managed-root-"));
		let listedAgentDir: string | undefined;
		let openedIdentity: ResumeSessionIdentity | undefined;
		let openedDestination: SessionDestination | undefined;
		await runRootCommand(bareArgs(), [], {
			suppressProcessExit: true,
			isResumePickerTerminal: () => true,
			resolveManagedAgentDirForScope: () => agentDir,
			loadSettingsForScope: async () =>
				({
					getAgentDir: () => agentDir,
					get: () => "copy-retain",
					getGlobal: () => undefined,
				}) as unknown as Settings,
			listManagedForResumePickerReadOnly: async (_cwd, managedAgentDir) => {
				listedAgentDir = managedAgentDir;
				return [sessionInfo];
			},
			selectResumeSession: async () => ({ kind: "selected", path: sessionInfo.path, identity, action: "open-idle" }),
			openExistingSessionStrict: async (selected, destination) => {
				openedIdentity = selected;
				openedDestination = destination;
				return { kind: "error", reason: "identity-mismatch" };
			},
		});
		expect(listedAgentDir).toBe(agentDir);
		expect(openedIdentity).toBe(identity);
		expect(openedDestination).toMatchObject({ kind: "managed" });
		if (openedDestination?.kind !== "managed") throw new Error("Expected managed destination");
		expect(openedDestination.securityContext.agentDir).toBe(agentDir);
	});

	it("keeps explicit picker directories out of managed destination handling", async () => {
		let listedAgentDir: string | undefined;
		let openedDestination: SessionDestination | undefined;
		await runRootCommand(bareArgs({ sessionDir: "/explicit" }), [], {
			suppressProcessExit: true,
			isResumePickerTerminal: () => true,
			resolveManagedAgentDirForScope: () => {
				throw new Error("explicit picker inventory must not resolve a managed root");
			},
			loadSettingsForScope: async () =>
				({
					getAgentDir: () => "/custom-agent",
					get: () => "copy-retain",
					getGlobal: () => undefined,
				}) as unknown as Settings,
			listForResumePickerReadOnly: async () => {
				return [sessionInfo];
			},
			selectResumeSession: async () => ({ kind: "selected", path: sessionInfo.path, identity, action: "open-idle" }),
			openExistingSessionStrict: async (_selected, destination) => {
				openedDestination = destination;
				return { kind: "error", reason: "identity-mismatch" };
			},
		});
		expect(listedAgentDir).toBeUndefined();
		expect(openedDestination).toEqual({ kind: "explicit", directory: "/explicit" });
	});

	describe("metadata-only sessions (#8028)", () => {
		function writeTranscript(dir: string, name: string, records: readonly object[]): SessionInfo {
			const file = path.join(dir, `${name}.jsonl`);
			fs.writeFileSync(file, `${records.map(record => JSON.stringify(record)).join("\n")}\n`);
			return {
				path: file,
				id: name,
				cwd: "/worktree",
				starred: false,
				created: new Date(0),
				modified: new Date(0),
				messageCount: records.filter(record => (record as { type?: string }).type === "message").length,
				size: fs.statSync(file).size,
				firstMessage: "(no messages)",
				allMessagesText: "",
			};
		}

		function startupOnly(dir: string, name: string): SessionInfo {
			return writeTranscript(dir, name, [
				{ type: "session", id: name, version: 5, cwd: "/worktree", timestamp: "2026-11-24T00:00:00.000Z" },
				{ type: "model_change", id: "e1", parentId: null, model: "test/model", role: "default" },
				{ type: "thinking_level_change", id: "e2", parentId: "e1", thinkingLevel: "low", operatorIntent: false },
			]);
		}

		it("leaves startup-only sessions out of the bare --resume picker", async () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-resume-metadata-only-"));
			try {
				const hidden = startupOnly(dir, "startup-only");
				const conversation = writeTranscript(dir, "conversation", [
					{ type: "session", id: "conversation", version: 5, cwd: "/worktree" },
					{ type: "message", id: "m1", parentId: null, message: { role: "user", content: "hi", timestamp: 1 } },
				]);
				let offered: SessionInfo[] | undefined;
				await runRootCommand(bareArgs({ sessionDir: dir }), [], {
					suppressProcessExit: true,
					isResumePickerTerminal: () => true,
					listForResumePickerReadOnly: async () => [hidden, conversation],
					selectResumeSession: async sessions => {
						offered = sessions;
						return { kind: "cancelled" };
					},
				});
				expect(offered).toEqual([conversation]);
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		});

		it("reports no sessions when every listed session is startup-only", async () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-resume-metadata-only-"));
			const stdoutWrite = spyOn(process.stdout, "write").mockImplementation(() => true);
			try {
				let pickerCalls = 0;
				await runRootCommand(bareArgs(), [], {
					suppressProcessExit: true,
					isResumePickerTerminal: () => true,
					resolveManagedAgentDirForScope: () => dir,
					listManagedForResumePickerReadOnly: async () => [startupOnly(dir, "startup-only")],
					selectResumeSession: async () => {
						pickerCalls++;
						return { kind: "cancelled" };
					},
				});
				expect(pickerCalls).toBe(0);
				expect(stdoutWrite.mock.calls.map(([chunk]) => String(chunk)).join("")).toContain("No sessions found");
			} finally {
				stdoutWrite.mockRestore();
				fs.rmSync(dir, { recursive: true, force: true });
			}
		});
	});
});

describe("explicit resume destination authority", () => {
	it("binds both direct resume path forms to the supplied explicit session directory", async () => {
		const open = vi
			.spyOn(SessionManager, "open")
			.mockResolvedValue({ isFilesystemConfined: () => false } as unknown as SessionManager);
		const activeSettings = {
			get: (key: SettingPath) => (key === "sessionMemory.mode" ? "enabled" : "copy-retain"),
			getGlobal: (key: SettingPath) => (key === "session.ownership.mode" ? "off" : undefined),
			getAgentDir: () => "/managed-agent",
		} as unknown as Settings;
		for (const resume of ["/source/session.jsonl", "session.jsonl"]) {
			await createSessionManager(
				parseArgs(["--resume", resume, "--session-dir", "/explicit-destination"]),
				"/workspace",
				activeSettings,
			);
		}
		expect(open).toHaveBeenNthCalledWith(
			1,
			"/source/session.jsonl",
			expect.objectContaining({ kind: "explicit", directory: "/explicit-destination" }),
			undefined,
			"copy-retain",
			"enabled",
			{ surface: "sdk", mode: "off" },
			"none",
			undefined,
			undefined,
		);
		expect(open).toHaveBeenNthCalledWith(
			2,
			"session.jsonl",
			expect.objectContaining({ kind: "explicit", directory: "/explicit-destination" }),
			undefined,
			"copy-retain",
			"enabled",
			{ surface: "sdk", mode: "off" },
			"none",
			undefined,
			undefined,
		);
	});

	it("binds a direct resume path without --session-dir to its parent directory", async () => {
		const open = vi
			.spyOn(SessionManager, "open")
			.mockResolvedValue({ isFilesystemConfined: () => false } as unknown as SessionManager);
		const activeSettings = {
			get: (key: SettingPath) => (key === "sessionMemory.mode" ? "off" : "copy-retain"),
			getGlobal: (key: SettingPath) => (key === "session.ownership.mode" ? "off" : undefined),
			getAgentDir: () => "/managed-agent",
		} as unknown as Settings;

		await createSessionManager(parseArgs(["--resume", "/source/session.jsonl"]), "/workspace", activeSettings);

		expect(open).toHaveBeenCalledWith(
			"/source/session.jsonl",
			expect.objectContaining({ kind: "explicit", directory: "/source" }),
			undefined,
			"copy-retain",
			"off",
			{ surface: "sdk", mode: "off" },
			"none",
			undefined,
			undefined,
		);
	});

	it("resolves direct resume ids through the active managed root", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-resume-managed-root-"));
		const cwd = path.join(root, "workspace");
		const agentDir = path.join(root, "custom-agent");
		fs.mkdirSync(cwd, { recursive: true });
		const destination = SessionManager.managedDestination(cwd, agentDir);
		const original = SessionManager.create(cwd, destination);
		original.appendMessage({ role: "user", content: "custom root", timestamp: 1 });
		await original.ensureOnDisk();
		await original.flush();
		const id = original.getSessionId();
		await original.close();
		try {
			const resumed = await createSessionManager(parseArgs(["--resume", id]), cwd, {
				get: () => "copy-retain",
				getGlobal: () => undefined,
				getAgentDir: () => agentDir,
			} as unknown as Settings);
			expect(resumed?.getSessionId()).toBe(id);
			await resumed?.close();
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("direct fork destination authority", () => {
	it("resolves direct fork ids through the active managed root", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-fork-managed-root-"));
		const cwd = path.join(root, "workspace");
		const agentDir = path.join(root, "custom-agent");
		fs.mkdirSync(cwd, { recursive: true });
		const destination = SessionManager.managedDestination(cwd, agentDir);
		const original = SessionManager.create(cwd, destination);
		original.appendMessage({ role: "user", content: "custom root", timestamp: 1 });
		await original.ensureOnDisk();
		await original.flush();
		const id = original.getSessionId();
		await original.close();
		try {
			const fork = await createSessionManager(parseArgs(["--fork", id]), cwd, {
				get: () => "copy-retain",
				getGlobal: () => undefined,
				getAgentDir: () => agentDir,
			} as unknown as Settings);
			expect(fork?.getSessionId()).not.toBe(id);
			expect(fork?.getSessionDir()).toBe(destination.directory);
			await fork?.close();
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("normal session startup open errors", () => {
	it("maps a declined cross-project resume to actionable operator guidance", () => {
		const error = new SessionForkDeclinedError("selected", "/worktree");

		expect(error.code).toBe("session_fork_declined");
		expect(error.sessionId).toBe("selected");
		expect(error.projectDirectory).toBe("/worktree");
		expect(operatorFacingSessionOpenMessage(error)).toBe(
			'Session "selected" is in another project (/worktree). Re-run from that directory, or accept the fork when prompted.',
		);
	});

	it("types missing fork and resume ids with an operator-facing message", async () => {
		using sessionDir = TempDir.createSync("@gjc-session-open-missing-");
		const activeSettings = {
			get: (key: SettingPath) => (key === "sessionMemory.mode" ? "off" : "copy-retain"),
			getGlobal: () => undefined,
			getAgentDir: () => "/managed-agent",
		} as unknown as Settings;

		for (const args of [
			parseArgs(["--fork", "missing", "--session-dir", sessionDir.path()]),
			parseArgs(["--resume", "missing", "--session-dir", sessionDir.path()]),
		]) {
			let error: unknown;
			try {
				await createSessionManager(args, "/workspace", activeSettings);
			} catch (caught) {
				error = caught;
			}

			expect(error).toBeInstanceOf(SessionNotFoundError);
			if (!(error instanceof SessionNotFoundError)) throw new Error("Expected a typed missing-session error");
			expect(error.code).toBe("session_not_found");
			expect(error.sessionId).toBe("missing");
			expect(operatorFacingSessionOpenMessage(error)).toBe('Session "missing" not found.');
		}
	});

	it("leaves unrelated startup errors unrecognized", () => {
		expect(operatorFacingSessionOpenMessage(new Error("unexpected startup failure"))).toBeUndefined();
	});
});

it("bounds a rejected selected strict-open promise to one error before session startup or fallback", async () => {
	let authDiscoveries = 0;
	let sessionCreations = 0;
	let strictOpens = 0;
	const stderr = await captureStderr(async () => {
		await initializeBareResumeManagedScope();
		await runRootCommand(bareArgs(), [], {
			suppressProcessExit: true,
			isResumePickerTerminal: () => true,
			listManagedForResumePickerReadOnly: async () => [sessionInfo],
			selectResumeSession: async () => ({
				kind: "selected",
				path: sessionInfo.path,
				identity,
				action: "open-idle",
			}),
			openExistingSessionStrict: async () => {
				strictOpens++;
				throw new Error("injected strict-open rejection");
			},
			discoverAuthStorage: async () => {
				authDiscoveries++;
				throw new Error("auth discovery must not run");
			},
			createAgentSession: async () => {
				sessionCreations++;
				throw new Error("session creation must not run");
			},
		});
	});
	expect(stderr).toBe(`${BARE_RESUME_OPEN_ERROR}\n`);
	expect(strictOpens).toBe(1);
	expect(authDiscoveries).toBe(0);
	expect(sessionCreations).toBe(0);
});

it("renders fixed redacted operator guidance for bare-resume managed failures", async () => {
	for (const testCase of [
		{
			reason: "artifact_capacity_exceeded" as const,
			message: SESSION_ARTIFACT_CAPACITY_RECOVERY_MESSAGE,
		},
		{
			reason: "oversized" as const,
			message: SESSION_OVERSIZED_RECOVERY_MESSAGE,
		},
		{ reason: "migration_busy" as const, message: SESSION_MIGRATION_BUSY_MESSAGE },
	]) {
		const stderr = await captureStderr(async () => {
			await initializeBareResumeManagedScope();
			await runRootCommand(bareArgs(), [], {
				suppressProcessExit: true,
				isResumePickerTerminal: () => true,
				listManagedForResumePickerReadOnly: async () => [sessionInfo],
				selectResumeSession: async () => ({
					kind: "selected",
					path: sessionInfo.path,
					identity,
					action: "open-idle",
				}),
				openExistingSessionStrict: async () => ({
					kind: "error",
					reason: testCase.reason,
					message: "PRIVATE_PATH PRIVATE_CONTENT",
				}),
			});
		});
		expect(stderr).toBe(`${testCase.message}\n`);
		expect(stderr).not.toContain("PRIVATE_PATH");
		expect(stderr).not.toContain("PRIVATE_CONTENT");
	}
});

it("renders the same fixed guidance for normal startup typed failures", async () => {
	for (const testCase of [
		{
			error: new SessionForkDeclinedError("selected", "/worktree"),
			message: SESSION_FORK_DECLINED_MESSAGE,
		},
		{ error: new SessionNotFoundError("missing"), message: 'Session "missing" not found.' },
		{
			error: new SessionArtifactCapacityError("PRIVATE_PATH PRIVATE_CONTENT"),
			message: SESSION_ARTIFACT_CAPACITY_RECOVERY_MESSAGE,
		},
		{
			error: new SessionTranscriptOversizedError(99_999_999),
			message: SESSION_OVERSIZED_RECOVERY_MESSAGE,
		},
		{ error: new SessionMigrationBusyError(), message: SESSION_MIGRATION_BUSY_MESSAGE },
	]) {
		using tempDir = TempDir.createSync("@gjc-session-startup-error-");
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		const stderr = await captureStderr(async () => {
			await runRootCommand(
				parseArgs(["--mode", "text", "--no-session", "--no-skills", "--no-rules", "--no-tools", "--no-lsp"]),
				[],
				{
					createSessionManager: async () => {
						throw testCase.error;
					},
					discoverAuthStorage: async () => authStorage,
					settings: Settings.isolated({ "marketplace.autoUpdate": "off", "startup.checkUpdate": false }),
					suppressProcessExit: true,
					initTheme: async () => {},
					readPipedInput: async () => undefined,
					runStartupCredentialAutoImportIfNeeded: async () => undefined,
				},
			);
		});
		expect(stderr).toBe(`${testCase.message}\n`);
		expect(stderr).not.toContain("PRIVATE_PATH");
		expect(stderr).not.toContain("PRIVATE_CONTENT");
	}
});

describe("resume continuation after interactive initialization", () => {
	it("continues tail exactly once after render and leaves terminal sessions idle", async () => {
		const events: string[] = [];
		const session = {
			continuePersistedHistory: async () => {
				events.push("continue");
			},
			prompt: async (text: string) => {
				events.push(`prompt:${text}`);
			},
		} as unknown as AgentSession;
		const stop = new Error("stop");
		const createMode = (): InteractiveMode =>
			({
				init: async () => events.push("init"),
				showNewVersionNotification: () => {},
				renderInitialMessages: () => events.push("render"),
				showError: () => {},
				getUserInput: async () => {
					throw stop;
				},
			}) as unknown as InteractiveMode;

		await expect(
			runInteractiveMode(
				session,
				"test",
				undefined,
				[],
				resumeStartup(),
				[],
				() => {},
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				createMode,
				"continue-tail",
			),
		).rejects.toBe(stop);
		expect(events).toEqual(["init", "render", "continue"]);

		events.splice(0);
		await expect(
			runInteractiveMode(
				session,
				"test",
				undefined,
				[],
				resumeStartup(),
				[],
				() => {},
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				createMode,
				"open-idle",
			),
		).rejects.toBe(stop);
		expect(events).toEqual(["init", "render"]);
	});

	it("submits explicit startup input instead of continuing persisted history", async () => {
		const events: string[] = [];
		const session = {
			continuePersistedHistory: async () => events.push("continue"),
			prompt: async (text: string) => events.push(`prompt:${text}`),
		} as unknown as AgentSession;
		const stop = new Error("stop");
		const createMode = (): InteractiveMode =>
			({
				init: async () => events.push("init"),
				showNewVersionNotification: () => {},
				renderInitialMessages: () => events.push("render"),
				showError: () => {},
				getUserInput: async () => {
					throw stop;
				},
			}) as unknown as InteractiveMode;
		await expect(
			runInteractiveMode(
				session,
				"test",
				undefined,
				[],
				resumeStartup(),
				[],
				() => {},
				undefined,
				undefined,
				undefined,
				"startup",
				undefined,
				createMode,
				"continue-tail",
			),
		).rejects.toBe(stop);
		expect(events).toEqual(["init", "render", "prompt:startup"]);
	});
});
