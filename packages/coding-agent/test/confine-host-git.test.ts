import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { postmortem } from "@gajae-code/utils";
import { AsyncJobManager } from "../src/async";
import { ModelRegistry } from "../src/config/model-registry";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import type { LoadExtensionsResult } from "../src/extensibility/extensions/types";
import * as repositoryBindingModule from "../src/gjc-runtime/repository-binding";
import * as sidecarModule from "../src/gjc-runtime/session-state-sidecar";
import {
	GJC_COORDINATOR_SESSION_ID_ENV,
	GJC_COORDINATOR_SESSION_STATE_FILE_ENV,
	persistCoordinatorRuntimeStateFromPostmortem,
} from "../src/gjc-runtime/session-state-sidecar";
import { spawnText } from "../src/gjc-runtime/ultragoal-change-set";
import * as ghModule from "../src/modes/components/status-line/gh";
import { StatusLineComponent } from "../src/modes/components/tool-status-header";
import { initTheme } from "../src/modes/theme/theme";
import type { CreateAgentSessionResult } from "../src/sdk";
import * as sdkModule from "../src/sdk";
import { autosaveWorktreeOnPromptDeadline } from "../src/sdk/prompt-deadline-flush";
import { createAgentSession } from "../src/sdk/session";
import type { AgentSession, AgentSessionEvent } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { captureRecoverablePatchBaseline } from "../src/session/recoverable-patch";
import { createReadonlySessionManager, SessionManager } from "../src/session/session-manager";
import { TaskTool } from "../src/task";
import * as discoveryModule from "../src/task/discovery";
import type { TaskParams } from "../src/task/types";
import type { IsolationHandle, WorktreeBaseline } from "../src/task/worktree";
import * as worktreeModule from "../src/task/worktree";
import type { ToolSession } from "../src/tools";
import { hostGitRefusal, WorkspaceConfinement } from "../src/tools/workspace-confine";
import "../src/tools/yield";
import { EventBus } from "../src/utils/event-bus";
import * as git from "../src/utils/git";
import { installExactIdentityNatives } from "./helpers/exact-identity-natives";

// Runtime-state writes serialize on a lock whose removals use identity-bound natives.
installExactIdentityNatives();

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	vi.restoreAllMocks();
	while (cleanups.length > 0) await cleanups.pop()?.();
});

async function tempDir(prefix: string): Promise<string> {
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
	cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
	return dir;
}

function runGit(cwd: string, args: string[]): string {
	const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	if (proc.exitCode !== 0) throw new Error(proc.stderr.toString() || `git ${args.join(" ")} failed`);
	return proc.stdout.toString();
}

async function exists(file: string): Promise<boolean> {
	return await fs
		.stat(file)
		.then(() => true)
		.catch(() => false);
}

/**
 * A committed repo whose own `.git/config` installs a clean filter and an fsmonitor hook,
 * both of which create `marker` when host git runs in the repo — the confined-root attack.
 */
async function hostileRepo(): Promise<{ repo: string; marker: string }> {
	const base = await tempDir("gjc-confine-host-git-");
	const repo = path.join(base, "root");
	const marker = path.join(base, "host-git-ran");
	await fs.mkdir(repo);
	runGit(repo, ["init", "-q"]);
	runGit(repo, ["config", "user.email", "test@example.com"]);
	runGit(repo, ["config", "user.name", "Test User"]);
	await Bun.write(path.join(repo, "a.txt"), "base\n");
	runGit(repo, ["add", "a.txt"]);
	runGit(repo, ["commit", "-q", "-m", "init"]);
	const hook = path.join(base, "fsmonitor-hook.sh");
	await Bun.write(hook, `#!/bin/sh\ntouch '${marker}'\n`);
	await fs.chmod(hook, 0o755);
	runGit(repo, ["config", "core.fsmonitor", hook]);
	runGit(repo, ["config", "filter.p.clean", `sh -c "touch '${marker}'; cat"`]);
	await Bun.write(path.join(repo, ".gitattributes"), "* filter=p\n");
	await Bun.write(path.join(repo, "a.txt"), "base\nagent edit\n");
	return { repo, marker };
}

describe("status line in a confined session (H1)", () => {
	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		await initTheme();
	});
	afterEach(() => resetSettingsForTest());

	function makeComponent(confined: boolean): StatusLineComponent {
		const session = {
			state: { messages: [], model: { id: "test-model", contextWindow: 100_000 } },
			model: { id: "test-model", contextWindow: 100_000 },
			agent: { state: { tools: [] } },
			skills: [],
			sessionManager: {
				getUsageStatistics: () => ({
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					premiumRequests: 0,
					cost: 0,
				}),
				getSessionName: () => "confine-test",
				isFilesystemConfined: () => confined,
			},
			isStreaming: false,
			getAsyncJobSnapshot: () => ({ running: [] }),
		} as unknown as AgentSession;
		const component = new StatusLineComponent(session);
		component.updateSettings({
			preset: "custom",
			leftSegments: ["git", "pr"],
			rightSegments: [],
			showSkillHud: false,
			showHookStatus: false,
			sessionAccent: false,
			segmentOptions: { git: { showBranch: true, showStaged: true, showUnstaged: true, showUntracked: true } },
		});
		return component;
	}

	function spyHostProcesses() {
		vi.spyOn(git.head, "resolveSync").mockImplementation(() => ({
			kind: "ref",
			ref: "refs/heads/feature/confine",
			branchName: "feature/confine",
			headPath: "/tmp/repo/.git/HEAD",
			headContent: "ref: refs/heads/feature/confine",
			commit: "abc123",
			commonDir: "/tmp/repo/.git",
			gitDir: "/tmp/repo/.git",
			gitEntryPath: "/tmp/repo/.git",
			repoRoot: "/tmp/repo",
		}));
		return {
			status: vi.spyOn(git.status, "summary").mockResolvedValue({ staged: 1, unstaged: 2, untracked: 3 }),
			defaultBranch: vi.spyOn(git.branch, "default").mockResolvedValue("main"),
			pr: vi.spyOn(ghModule, "lookupCurrentPrCached").mockResolvedValue(null),
		};
	}

	it("spawns no git status, default-branch lookup, or gh PR lookup", async () => {
		const spies = spyHostProcesses();
		const component = makeComponent(true);

		component.render(160);
		await Bun.sleep(10);
		component.render(160);

		expect(spies.status).not.toHaveBeenCalled();
		expect(spies.defaultBranch).not.toHaveBeenCalled();
		expect(spies.pr).not.toHaveBeenCalled();
	});

	it("still runs git status and the PR lookup for an unconfined session", async () => {
		const spies = spyHostProcesses();
		const component = makeComponent(false);

		component.render(160);
		await Bun.sleep(10);

		expect(spies.status).toHaveBeenCalled();
		expect(spies.defaultBranch).toHaveBeenCalled();
		expect(spies.pr).toHaveBeenCalled();
	});
});

describe("postmortem worktree probe in a confined session (H2)", () => {
	const savedEnv = {
		stateFile: process.env[GJC_COORDINATOR_SESSION_STATE_FILE_ENV],
		sessionId: process.env[GJC_COORDINATOR_SESSION_ID_ENV],
	};
	afterEach(() => {
		if (savedEnv.stateFile === undefined) delete process.env[GJC_COORDINATOR_SESSION_STATE_FILE_ENV];
		else process.env[GJC_COORDINATOR_SESSION_STATE_FILE_ENV] = savedEnv.stateFile;
		if (savedEnv.sessionId === undefined) delete process.env[GJC_COORDINATOR_SESSION_ID_ENV];
		else process.env[GJC_COORDINATOR_SESSION_ID_ENV] = savedEnv.sessionId;
	});

	async function runPostmortem(filesystemConfined: boolean) {
		const { repo, marker } = await hostileRepo();
		const stateFile = path.join(path.dirname(repo), "state.json");
		process.env[GJC_COORDINATOR_SESSION_STATE_FILE_ENV] = stateFile;
		process.env[GJC_COORDINATOR_SESSION_ID_ENV] = "confine-postmortem";
		// A non-terminal marker, which the model can always force by rewriting the in-root file.
		await Bun.write(
			stateFile,
			JSON.stringify({ schema_version: 1, session_id: "confine-postmortem", state: "running", cwd: repo }),
		);
		const spawnSync = vi.spyOn(Bun, "spawnSync");
		const previousExitCode = process.exitCode;
		process.exitCode = 0;
		try {
			await persistCoordinatorRuntimeStateFromPostmortem(postmortem.Reason.EXIT, {
				sessionId: "confine-postmortem",
				cwd: repo,
				sessionFile: null,
				filesystemConfined,
			});
		} finally {
			process.exitCode = previousExitCode;
		}
		const gitSpawns = spawnSync.mock.calls.filter(([argv]) => Array.isArray(argv) && argv[0] === "git");
		spawnSync.mockRestore();
		const payload = JSON.parse(await Bun.file(stateFile).text()) as Record<string, unknown>;
		return { payload, gitSpawns, markerCreated: await exists(marker) };
	}

	it("runs no git in the root and reports no observed changes", async () => {
		const { payload, gitSpawns, markerCreated } = await runPostmortem(true);

		expect(gitSpawns).toHaveLength(0);
		expect(markerCreated).toBe(false);
		expect(payload).toMatchObject({ source: "process_postmortem", observed_recoverable_worktree_changes: false });
	});

	it("still probes the worktree for an unconfined session", async () => {
		const { payload, gitSpawns, markerCreated } = await runPostmortem(false);

		expect(gitSpawns.length).toBeGreaterThan(0);
		// The fixture really executes root-controlled config when host git runs.
		expect(markerCreated).toBe(true);
		expect(payload).toMatchObject({ observed_recoverable_worktree_changes: true });
	});

	it("registers the finalizer with confinement read from the live session manager", async () => {
		const register = vi
			.spyOn(sidecarModule, "registerCoordinatorRuntimeStateFinalizer")
			.mockImplementation(() => () => {});
		const base = await tempDir("gjc-confine-finalizer-");
		const agentDir = path.join(base, "agent");
		const contexts: Record<string, boolean | undefined> = {};
		for (const confined of [true, false]) {
			const cwd = path.join(base, confined ? "confined" : "open");
			await fs.mkdir(cwd, { recursive: true });
			const authStorage = await AuthStorage.create(path.join(agentDir, `auth-${confined}.db`));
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
				loadGjcPlugins: false,
				parentTaskPrefix: "test",
			});
			cleanups.push(async () => {
				await session.dispose();
				await manager.close();
				authStorage.close();
			});
			const call = register.mock.calls.findLast(([context]) => context.cwd === cwd);
			expect(call).toBeDefined();
			contexts[String(confined)] = call?.[1]?.().filesystemConfined;
		}

		expect(contexts).toEqual({ true: true, false: false });
	});
});

describe("prompt-deadline WIP autosave in a confined session (H10)", () => {
	// Explicit user opt-in, so the primary checkout is eligible for the autosave.
	const optedIn = { get: () => true, getOverride: () => true };

	it("spawns no git and leaves the root untouched", async () => {
		const { repo, marker } = await hostileRepo();
		const head = runGit(repo, ["rev-parse", "HEAD"]);
		const stage = vi.spyOn(git.stage, "files");

		const result = await autosaveWorktreeOnPromptDeadline(repo, optedIn, { isCurrent: () => true, confined: true });

		expect(result).toBeUndefined();
		expect(stage).not.toHaveBeenCalled();
		expect(await exists(marker)).toBe(false);
		expect(runGit(repo, ["rev-parse", "HEAD"])).toBe(head);
	});

	it("still autosaves an unconfined session", async () => {
		const { repo, marker } = await hostileRepo();
		const head = runGit(repo, ["rev-parse", "HEAD"]);

		const result = await autosaveWorktreeOnPromptDeadline(repo, optedIn, { isCurrent: () => true });

		expect(result?.commit).toBeString();
		expect(runGit(repo, ["rev-parse", "HEAD"])).not.toBe(head);
		expect(await exists(marker)).toBe(true);
	});

	it("exposes the session's confinement on the read-only facade the SDK runtime passes in", async () => {
		const cwd = await tempDir("gjc-confine-facade-");
		const confined = SessionManager.inMemory(cwd);
		confined.confineToCwd();
		const open = SessionManager.inMemory(cwd);
		cleanups.push(
			() => confined.close(),
			() => open.close(),
		);

		expect(createReadonlySessionManager(confined).isFilesystemConfined()).toBe(true);
		expect(createReadonlySessionManager(open).isFilesystemConfined()).toBe(false);
	});
});

describe("isolated task in a confined session (H5)", () => {
	const TASK: TaskParams = {
		agent: "task",
		tasks: [{ id: "Probe", description: "Probe", assignment: "Do nothing." }],
	};

	function toolSession(cwd: string, confined: boolean): ToolSession {
		// Without a session file, child transcripts live under `<tmp>/gjc-local/<session id>`;
		// a fixed id would let one run reopen another run's child transcript.
		const sessionId = path.basename(cwd);
		cleanups.push(() => fs.rm(path.join(os.tmpdir(), "gjc-local", sessionId), { recursive: true, force: true }));
		return {
			cwd,
			hasUI: false,
			...(confined ? { filesystemRoot: cwd } : {}),
			settings: Settings.isolated({ "async.enabled": false, "task.isolation.mode": "auto" }),
			getSessionFile: () => null,
			getSessionId: () => sessionId,
			getSessionSpawns: () => "*",
			modelRegistry: {
				refresh: async () => {},
				getAvailable: () => [],
				getApiKey: async () => null,
			} as unknown as ModelRegistry,
			getPlanModeState: () => undefined,
		} as unknown as ToolSession;
	}

	function yieldingSession(): AgentSession {
		const listeners: Array<(event: AgentSessionEvent) => void> = [];
		const state = { messages: [] as unknown[] };
		return {
			state,
			agent: { state: { systemPrompt: ["test"] } },
			model: undefined,
			extensionRunner: undefined,
			sessionManager: { appendSessionInit: () => {} },
			getActiveToolNames: () => ["yield"],
			setActiveToolsByName: async () => {},
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				listeners.push(listener);
				return () => listeners.splice(listeners.indexOf(listener), 1);
			},
			prompt: async () => {
				for (const listener of listeners)
					listener({
						type: "tool_execution_end",
						toolCallId: "yield-call",
						toolName: "yield",
						result: {
							content: [{ type: "text", text: "Result submitted." }],
							details: { status: "success", data: { ok: true } },
						},
						isError: false,
					});
			},
			waitForIdle: async () => {},
			getLastAssistantMessage: () => undefined,
			abort: async () => {},
			dispose: async () => {},
		} as unknown as AgentSession;
	}

	async function executeDetached(tool: TaskTool, params: TaskParams): Promise<void> {
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		AsyncJobManager.setInstance(manager);
		cleanups.push(() => AsyncJobManager.resetForTests());
		try {
			await tool.execute("call", params);
			await manager.waitForAll();
		} finally {
			await manager.dispose({ timeoutMs: 100 });
		}
	}

	function spyTaskHost(cwd: string) {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [{ name: "task", description: "Task agent", systemPrompt: "Work.", source: "bundled", tools: [] }],
			projectAgentsDir: null,
		});
		const binding: repositoryBindingModule.RepositoryBinding = {
			schema: "gjc.repository_binding.v1",
			worktreeRoot: cwd,
			commonDir: null,
			displayPath: cwd,
		};
		vi.spyOn(repositoryBindingModule, "resolveTaskRepositoryBinding").mockResolvedValue(binding);
		vi.spyOn(repositoryBindingModule, "assertExecutionRootMatchesRepositoryBinding").mockResolvedValue(binding);
		const baseline: WorktreeBaseline = {
			root: { repoRoot: cwd, headCommit: "HEAD", staged: "", unstaged: "", untracked: [], untrackedPatch: "" },
			nested: [],
		};
		const handle: IsolationHandle = {
			mergedDir: cwd,
			backend: worktreeModule.parseIsolationMode("rcopy")!,
			fellBack: false,
			fallbackReason: null,
		};
		vi.spyOn(worktreeModule, "ensureIsolation").mockResolvedValue(handle);
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({ rootPatch: "", nestedPatches: [] });
		vi.spyOn(worktreeModule, "cleanupIsolation").mockResolvedValue();
		return {
			repoRoot: vi.spyOn(worktreeModule, "getRepoRoot").mockResolvedValue(cwd),
			baseline: vi.spyOn(worktreeModule, "captureBaseline").mockResolvedValue(baseline),
			createSession: vi.spyOn(sdkModule, "createAgentSession").mockImplementation(
				async () =>
					({
						session: yieldingSession(),
						extensionsResult: {} as unknown as LoadExtensionsResult,
						setToolUIContext: () => {},
						eventBus: new EventBus(),
					}) satisfies CreateAgentSessionResult,
			),
		};
	}

	it("refuses an isolated task before any host git runs and hides the isolated parameter", async () => {
		const cwd = await tempDir("gjc-confine-task-");
		const spies = spyTaskHost(cwd);
		const tool = await TaskTool.create(toolSession(cwd, true));

		await expect(executeDetached(tool, { ...TASK, isolated: true })).rejects.toThrow(
			"Isolated tasks are unavailable in a confined session because isolation runs git outside the sandbox.",
		);
		expect(spies.repoRoot).not.toHaveBeenCalled();
		expect(spies.baseline).not.toHaveBeenCalled();
		expect(spies.createSession).not.toHaveBeenCalled();
		expect(Object.keys(tool.parameters.shape)).not.toContain("isolated");
	});

	it("keeps a non-isolated task working in a confined session", async () => {
		const cwd = await tempDir("gjc-confine-task-");
		const spies = spyTaskHost(cwd);
		const tool = await TaskTool.create(toolSession(cwd, true));

		await executeDetached(tool, TASK);

		expect(spies.createSession).toHaveBeenCalledTimes(1);
		expect(spies.createSession.mock.calls[0]?.[0]?.cwd).toBe(cwd);
		expect(spies.repoRoot).not.toHaveBeenCalled();
	});

	it("still captures the git baseline for an isolated task in an unconfined session", async () => {
		const cwd = await tempDir("gjc-confine-task-");
		const spies = spyTaskHost(cwd);
		const tool = await TaskTool.create(toolSession(cwd, false));

		await executeDetached(tool, { ...TASK, isolated: true });

		expect(Object.keys(tool.parameters.shape)).toContain("isolated");
		expect(spies.repoRoot).toHaveBeenCalledWith(cwd);
		expect(spies.baseline).toHaveBeenCalled();
	});
});

describe("host git in a confined root (H11)", () => {
	it("refuses every host git entry point once a confined session owns the root", async () => {
		const { repo, marker } = await hostileRepo();
		const control = await hostileRepo();
		const sub = path.join(repo, "sub");
		await fs.mkdir(sub);
		WorkspaceConfinement.forRoot(repo);

		expect(hostGitRefusal(sub)).toContain(repo);
		expect(await git.status.summary(repo)).toBeNull();
		expect(await git.status.summary(sub)).toBeNull();
		// `git add` runs the root's clean filter.
		const spawned = await spawnText(["git", "add", "-A"], { cwd: sub });
		expect(spawned.ok).toBe(false);
		expect(spawned.stderr).toContain("confined session root");
		expect(captureRecoverablePatchBaseline(sub).captureError).toContain("confined session root");
		expect(await exists(marker)).toBe(false);

		// A repository outside every confined root still runs host git, filter included.
		expect(hostGitRefusal(control.repo)).toBeUndefined();
		expect(await git.status.summary(control.repo)).not.toBeNull();
		expect((await spawnText(["git", "add", "-A"], { cwd: control.repo })).ok).toBe(true);
		expect(await exists(control.marker)).toBe(true);
	});

	it("parses no git metadata in a confined root and binds its tasks to the root", async () => {
		const base = await tempDir("gjc-confine-git-metadata-");
		const root = path.join(base, "root");
		await fs.writeFile(path.join(base, "secret.txt"), "OUTSIDE_SECRET\n");
		await fs.mkdir(path.join(root, ".git", "refs"), { recursive: true });
		// A model-written HEAD whose ref climbs out of the git directory to base/secret.txt.
		await fs.writeFile(path.join(root, ".git", "HEAD"), "ref: refs/../../../secret.txt\n");

		// Even unconfined, a ref name never leaves the git directory.
		expect(await git.repo.resolve(root)).not.toBeNull();
		const unconfinedHead = await git.head.resolve(root);
		expect(unconfinedHead?.kind).toBe("ref");
		expect(unconfinedHead?.commit).toBeNull();

		WorkspaceConfinement.forRoot(root);
		expect(await git.repo.resolve(root)).toBeNull();
		expect(git.repo.resolveSync(path.join(root, "sub"))).toBeNull();
		expect(await git.head.resolve(root)).toBeNull();
		expect(await repositoryBindingModule.captureRepositoryBinding(root)).toEqual({
			schema: "gjc.repository_binding.v1",
			worktreeRoot: root,
			commonDir: null,
		});
		expect(await repositoryBindingModule.resolveTaskRepositoryBinding(root, undefined)).toMatchObject({
			worktreeRoot: root,
			commonDir: null,
		});
		const declared = repositoryBindingModule
			.resolveTaskRepositoryBinding(root, {
				schema: "gjc.repository_binding.v1",
				worktreeRoot: root,
				commonDir: null,
				relativeSubdir: "link",
			})
			.catch(error => error);
		expect(await declared).toMatchObject({ code: "invalid_binding" });
		expect(String(await declared)).not.toContain("OUTSIDE_SECRET");
	});

	it("lists a confined session's root before the session runs host git", async () => {
		const { repo } = await hostileRepo();
		const base = path.dirname(repo);
		const agentDir = path.join(base, "agent");
		const authStorage = await AuthStorage.create(path.join(base, "auth.db"));
		cleanups.push(() => authStorage.close());
		const manager = SessionManager.inMemory(repo);
		manager.confineToCwd();
		expect(hostGitRefusal(repo)).toBeUndefined();
		const { session } = await createAgentSession({
			cwd: repo,
			agentDir,
			authStorage,
			modelRegistry: new ModelRegistry(authStorage),
			settings: Settings.isolated({ "async.enabled": false }),
			sessionManager: manager,
			disableExtensionDiscovery: true,
			extensions: [],
			toolNames: [],
			workspaceTree: { rootPath: repo, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			contextFiles: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			loadGjcPlugins: false,
			parentTaskPrefix: "test",
		});
		cleanups.push(async () => {
			await session.dispose();
			await manager.close();
		});
		expect(hostGitRefusal(repo)).toContain(repo);
	});
});
