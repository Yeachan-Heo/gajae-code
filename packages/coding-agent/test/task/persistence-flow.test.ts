import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@gajae-code/utils";
import { AsyncJobManager } from "../../src/async";
import { prepareAsyncDeliveryText } from "../../src/async/result-formatting";
import type { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import * as repositoryBindingModule from "../../src/gjc-runtime/repository-binding";
import * as internalUrls from "../../src/internal-urls";
import { InternalUrlRouter } from "../../src/internal-urls/router";
import { ArtifactManager } from "../../src/session/artifacts";
import { SessionManager } from "../../src/session/session-manager";
import { TaskTool } from "../../src/task";
import * as discoveryModule from "../../src/task/discovery";
import * as executorModule from "../../src/task/executor";
import { createManagedTaskPersistence } from "../../src/task/executor";
import type { AgentDefinition, SingleResult, TaskParams } from "../../src/task/types";
import type { IsolationHandle, WorktreeBaseline } from "../../src/task/worktree";
import * as worktreeModule from "../../src/task/worktree";
import type { ToolSession } from "../../src/tools";
import * as git from "../../src/utils/git";

const AGENT: AgentDefinition = {
	name: "executor",
	description: "test executor",
	systemPrompt: "test",
	source: "bundled",
};

const BASELINE: WorktreeBaseline = {
	root: {
		repoRoot: "/repo",
		headCommit: "HEAD",
		staged: "",
		unstaged: "",
		untracked: [],
		untrackedPatch: "",
	},
	nested: [],
};

const ISOLATION: IsolationHandle = {
	mergedDir: "/tmp/isolated-persistence-test",
	backend: worktreeModule.parseIsolationMode("rcopy")!,
	fellBack: false,
	fallbackReason: null,
};

function makeResult(id: string, exitCode: number): SingleResult {
	return {
		index: 0,
		id,
		agent: "executor",
		agentSource: "bundled",
		task: "test assignment",
		assignment: "test assignment",
		description: id,
		exitCode,
		output: exitCode === 0 ? "done" : "failed",
		stderr: exitCode === 0 ? "" : "intentional failure",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		...(exitCode === 0 ? {} : { error: "intentional failure" }),
	};
}

function createSession(merge: "patch" | "branch" = "patch"): ToolSession {
	return {
		cwd: "/repo",
		hasUI: false,
		settings: Settings.isolated({
			"async.enabled": true,
			"task.isolation.mode": "auto",
			"task.isolation.merge": merge,
		}),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		modelRegistry: {
			authStorage: undefined,
			refresh: async () => {},
			getAvailable: () => [],
			getApiKey: async () => null,
		} as unknown as ModelRegistry,
	} as unknown as ToolSession;
}

function createOwnedSession(
	owner: SessionManager,
	getArtifactsDir: () => string,
	agentRoot: string,
	merge: "patch" | "branch" = "patch",
): ToolSession {
	const session = createSession(merge);
	session.getArtifactManager = () => owner.getArtifactManager();
	session.isArtifactManagerAuthorized = manager => owner.isArtifactManagerAuthorized(manager);
	session.getArtifactsDir = getArtifactsDir;
	session.getAuthorizedArtifactsDirs = () => {
		const manager = owner.getArtifactManager();
		return manager ? [path.resolve(manager.dir)] : [];
	};
	session.getArtifactOwnerToken = () => owner.getArtifactOwnerToken();
	session.getSessionIdentityGeneration = () => owner.getSessionIdentityGeneration();
	session.getSessionId = () => owner.getSessionId();
	session.getSessionAgentDir = () => agentRoot;
	return session;
}

function mockIsolation(): void {
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [AGENT], projectAgentsDir: null });
	vi.spyOn(worktreeModule, "getRepoRoot").mockResolvedValue("/repo");
	vi.spyOn(worktreeModule, "captureBaseline").mockResolvedValue(BASELINE);
	vi.spyOn(worktreeModule, "ensureIsolation").mockResolvedValue(ISOLATION);
	vi.spyOn(worktreeModule, "cleanupIsolation").mockResolvedValue();
	vi.spyOn(repositoryBindingModule, "resolveTaskRepositoryBinding").mockResolvedValue({
		schema: "gjc.repository_binding.v1",
		worktreeRoot: "/repo",
		commonDir: null,
		displayPath: "/repo",
	});
	vi.spyOn(repositoryBindingModule, "assertExecutionRootMatchesRepositoryBinding").mockResolvedValue({
		schema: "gjc.repository_binding.v1",
		worktreeRoot: "/repo",
		commonDir: null,
		displayPath: "/repo",
	});
}

async function runTask(tool: TaskTool, tasks: TaskParams["tasks"]): Promise<string> {
	const manager = new AsyncJobManager({ onJobComplete: async () => {} });
	AsyncJobManager.setInstance(manager);
	const started = await tool.execute("tool-call", { agent: "executor", tasks, isolated: true });
	if (!started.details?.async?.jobId) throw new Error("Expected detached task job id");
	await manager.waitForAll();
	const resultText = tasks
		.map((item, index) => {
			const job = manager.getJob(`${index}-${item.id}`);
			return job?.resultText ?? job?.errorText ?? "";
		})
		.join("\n");
	await manager.dispose({ timeoutMs: 100 });
	return resultText;
}

function task(id: string): TaskParams["tasks"][number] {
	return { id, description: id, assignment: "Exercise persistence." };
}

describe("generic managed Task persistence authority", () => {
	it("restores genuine child rollback authority without closing the borrowed parent store", async () => {
		using root = TempDir.createSync("gjc-task-generic-rollback-");
		const parent = SessionManager.create(root.path(), SessionManager.managedDestination(root.path(), root.path()));
		try {
			parent.appendMessage({ role: "user", content: "parent transcript", timestamp: 1 });
			await parent.ensureOnDisk();
			await parent.saveArtifact("parent artifact", "task");
			const artifacts = parent.getArtifactManager();
			if (!artifacts) throw new Error("Expected managed parent artifacts");
			const persistence = createManagedTaskPersistence(artifacts, "0-Rollback");
			const child = await persistence.openSession(root.path());
			try {
				child.appendMessage({ role: "user", content: "real Task child transcript", timestamp: 2 });
				await child.ensureOnDisk();
				child.adoptArtifactManager(artifacts);
				const snapshot = await child.captureRollbackState();
				const replacement = new ArtifactManager(artifacts.dir);
				child.adoptArtifactManager(replacement);
				await expect(child.restoreRollbackState({ ...snapshot })).rejects.toThrow("not authentic");
				expect(child.getArtifactManager()).toBe(replacement);
				await child.restoreRollbackState(snapshot);
				expect(child.getArtifactManager()).toBe(artifacts);
				expect(child.getSessionFile()).toBe(path.join(artifacts.dir, "0-Rollback.jsonl"));
				const id = await child.saveArtifact("child artifact after rollback", "task");
				expect(await artifacts.readRange(id!)).toBe("child artifact after rollback");
				child.appendMessage({ role: "user", content: "child persistence still works", timestamp: 3 });
				await child.flush();
				expect(await Bun.file(child.getSessionFile()!).text()).toContain("child persistence still works");
			} finally {
				await child.close();
			}
			artifacts.assertManagedBinding();
			const id = await parent.saveArtifact("parent remains independently writable", "task");
			expect(await artifacts.readRange(id!)).toBe("parent remains independently writable");
			await persistence.publishOutput("real Task output", Buffer.from('{"status":"completed"}', "utf8"));
			expect(await Bun.file(path.join(artifacts.dir, "0-Rollback.md.selector.json")).json()).toMatchObject({
				outputSizeBytes: Buffer.byteLength("real Task output", "utf8"),
			});
		} finally {
			await parent.close();
		}
	});

	it("rejects a child save when its borrowed live manager is replaced after allocation", async () => {
		using root = TempDir.createSync("gjc-task-generic-continuation-");
		const parent = SessionManager.create(root.path(), SessionManager.managedDestination(root.path(), root.path()));
		await parent.saveArtifact("initialize real managed store", "task");
		const artifacts = parent.getArtifactManager();
		if (!artifacts) throw new Error("Expected managed artifacts");
		const child = await createManagedTaskPersistence(artifacts, "0-Continuation").openSession(root.path());
		child.adoptArtifactManager(artifacts);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const allocate = artifacts.allocatePath.bind(artifacts);
		let reservedId: string | undefined;
		const allocation = vi.spyOn(artifacts, "allocatePath").mockImplementation(async toolType => {
			const reserved = await allocate(toolType);
			reservedId = reserved.id;
			entered.resolve();
			await release.promise;
			return reserved;
		});
		const pending = child.saveArtifact("stale Task payload", "task");
		try {
			await entered.promise;
			child.adoptArtifactManager(new ArtifactManager(path.join(root.path(), "replacement")));
			release.resolve();
			await expect(pending).rejects.toThrow("no longer authorized");
			expect(reservedId).toBeDefined();
			expect(await Bun.file(path.join(artifacts.dir, `${reservedId}.task.log`)).exists()).toBe(false);
			allocation.mockRestore();
			await child.close();
			artifacts.assertManagedBinding();
			const id = await parent.saveArtifact("parent unaffected by child rejection", "task");
			expect(await artifacts.readRange(id!)).toBe("parent unaffected by child rejection");
		} finally {
			release.resolve();
			await pending.catch(() => undefined);
			allocation.mockRestore();
			await child.close();
			await parent.close();
		}
	});
});

describe("isolated task persistence recovery", () => {
	afterEach(() => {
		AsyncJobManager.resetForTests();
		InternalUrlRouter.resetForTests();
		vi.restoreAllMocks();
	});

	it("keeps failed branch-mode edits as receipt-bound recovery artifacts", async () => {
		mockIsolation();
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("BranchFailure", 1));
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({
			rootPatch: "branch failure patch",
			nestedPatches: [],
		});
		const mergeBranches = vi.spyOn(worktreeModule, "mergeTaskBranches");

		const resultText = await runTask(await TaskTool.create(createSession("branch")), [task("BranchFailure")]);

		expect(mergeBranches).not.toHaveBeenCalled();
		expect(resultText).toContain("changes were not persisted to the owner worktree");
		expect(resultText).toContain("local://subagents/");
	});

	it("uses a fresh recovery URI for repeated executions of the same task id", async () => {
		mockIsolation();
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("Repeated", 1));
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({
			rootPatch: "repeated recovery patch",
			nestedPatches: [],
		});
		const tool = await TaskTool.create(createSession("branch"));

		const first = await runTask(tool, [task("Repeated")]);
		const second = await runTask(tool, [task("Repeated")]);
		const firstUri = first.match(/local:\/\/subagents\/[^\s<]+\.patch/)?.[0];
		const secondUri = second.match(/local:\/\/subagents\/[^\s<]+\.patch/)?.[0];

		expect(firstUri).toBeTruthy();
		expect(secondUri).toBeTruthy();
		expect(secondUri).not.toBe(firstUri);
	});

	it("reports an exit-zero merge failure as a failed async batch", async () => {
		mockIsolation();
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("AsyncConflict", 0));
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({
			rootPatch: "conflicting patch",
			nestedPatches: [],
		});
		vi.spyOn(git.patch, "canApplyText").mockResolvedValue(false);
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		AsyncJobManager.setInstance(manager);
		const states: string[] = [];
		const tool = await TaskTool.create(createSession());

		await tool.execute(
			"tool-call",
			{ agent: "executor", tasks: [task("AsyncConflict")], isolated: true },
			undefined,
			update => {
				if (update.details?.async?.state) states.push(update.details.async.state);
			},
		);
		await manager.waitForAll();
		const asyncJob = manager.getJob("0-AsyncConflict");
		expect(asyncJob?.status).toBe("failed");
		await manager.dispose({ timeoutMs: 100 });

		expect(states.at(-1)).toBe("failed");
	});

	it("emits a terminal failed batch when cancellation skips later schedules", async () => {
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("AsyncStarted", 0));
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		AsyncJobManager.setInstance(manager);
		const controller = new AbortController();
		const originalRegister = manager.register.bind(manager);
		let firstRegistration = true;
		vi.spyOn(manager, "register").mockImplementation((...args) => {
			const jobId = originalRegister(...args);
			if (firstRegistration) {
				firstRegistration = false;
				controller.abort();
			}
			return jobId;
		});
		const states: string[] = [];
		const tool = await TaskTool.create(createSession());

		await tool.execute(
			"partial-schedule-cancel",
			{ agent: "executor", tasks: [task("AsyncStarted"), task("AsyncSkipped")] },
			controller.signal,
			update => {
				if (update.details?.async?.state) states.push(update.details.async.state);
			},
		);
		await manager.waitForAll();
		await manager.dispose({ timeoutMs: 100 });

		expect(states.at(-1)).toBe("failed");
	});

	it("does not label patch-capture failures as owner-applied no-change", async () => {
		mockIsolation();
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("CaptureFailure", 0));
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockRejectedValue(new Error("nested capture unavailable"));

		const resultText = await runTask(await TaskTool.create(createSession()), [task("CaptureFailure")]);

		expect(resultText).toContain("merge failed");
		expect(resultText).not.toContain("no changes to persist");
		expect(resultText).not.toContain("changes persisted to the owner worktree");
	});

	it("applies only successful root patches and retains failed-task recovery", async () => {
		mockIsolation();
		vi.spyOn(executorModule, "runSubprocess")
			.mockResolvedValueOnce(makeResult("Success", 0))
			.mockResolvedValueOnce(makeResult("Failure", 1));
		vi.spyOn(worktreeModule, "captureDeltaPatch")
			.mockResolvedValueOnce({ rootPatch: "successful patch", nestedPatches: [] })
			.mockResolvedValueOnce({ rootPatch: "failed patch", nestedPatches: [] });
		vi.spyOn(git.patch, "canApplyText").mockResolvedValue(true);
		const applyText = vi.spyOn(git.patch, "applyText").mockResolvedValue();
		vi.spyOn(worktreeModule, "verifyRootPatchesApplied").mockResolvedValue(true);

		const resultText = await runTask(await TaskTool.create(createSession()), [task("Success"), task("Failure")]);

		expect(applyText).toHaveBeenCalledTimes(1);
		expect(applyText.mock.calls[0]?.[1]).toContain("successful patch");
		expect(applyText.mock.calls[0]?.[1]).not.toContain("failed patch");
		expect(resultText).toContain("local://subagents/");
	});

	it("emits durable identity for nested-only edits", async () => {
		mockIsolation();
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("NestedOnly", 0));
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({
			rootPatch: "",
			nestedPatches: [{ relativePath: "vendor/nested", patch: "nested patch" }],
		});
		vi.spyOn(worktreeModule, "applyNestedPatches").mockResolvedValue();
		vi.spyOn(worktreeModule, "verifyNestedPatchesApplied").mockResolvedValue(true);

		const resultText = await runTask(await TaskTool.create(createSession()), [task("NestedOnly")]);

		expect(resultText).toContain("changes persisted to the owner worktree");
	});

	it("applies branch-mode nested-only edits before marking completion", async () => {
		mockIsolation();
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("BranchNested", 0));
		const nestedPatches = [{ relativePath: "vendor/nested", patch: "nested patch" }];
		vi.spyOn(worktreeModule, "commitToBranch").mockResolvedValue({ nestedPatches });
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({ rootPatch: "", nestedPatches });
		const applyNested = vi.spyOn(worktreeModule, "applyNestedPatches").mockResolvedValue();
		vi.spyOn(worktreeModule, "verifyNestedPatchesApplied").mockResolvedValue(true);

		const resultText = await runTask(await TaskTool.create(createSession("branch")), [task("BranchNested")]);

		expect(applyNested).toHaveBeenCalledWith("/repo", nestedPatches, expect.any(Function), expect.any(AbortSignal));
		expect(resultText).toContain("changes persisted to the owner worktree");
		expect(resultText).not.toContain("merge failed");
	});

	it("downgrades branch results when merge setup throws before apply", async () => {
		mockIsolation();
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("BranchThrow", 0));
		const nestedPatches = [{ relativePath: "vendor/nested", patch: "nested recovery patch" }];
		vi.spyOn(worktreeModule, "commitToBranch").mockResolvedValue({
			branchName: "gjc/task/BranchThrow",
			nestedPatches,
		});
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({
			rootPatch: "branch recovery patch",
			nestedPatches,
		});
		vi.spyOn(worktreeModule, "mergeTaskBranches").mockRejectedValue(new Error("stash setup failed"));
		const applyNested = vi.spyOn(worktreeModule, "applyNestedPatches").mockResolvedValue();

		const resultText = await runTask(await TaskTool.create(createSession("branch")), [task("BranchThrow")]);

		expect(applyNested).not.toHaveBeenCalled();
		expect(resultText).toContain("merge failed");
		expect(resultText).toContain("changes were not persisted to the owner worktree");
		expect(resultText).toContain("local://subagents/");
	});

	it("stash custody guard: keeps a restore-only conflict separate from an applied branch commit", async () => {
		mockIsolation();
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("StashConflict", 0));
		const branchName = "gjc/task/StashConflict";
		vi.spyOn(worktreeModule, "commitToBranch").mockResolvedValue({ branchName, nestedPatches: [] });
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({
			rootPatch: "stash conflict recovery patch",
			nestedPatches: [],
		});
		vi.spyOn(worktreeModule, "mergeTaskBranches").mockResolvedValue({
			merged: [branchName],
			failed: [],
			restoreConflict:
				"stash restore: cherry-picked changes conflict with uncommitted edits. Run `git stash apply --index abc` and resolve manually.",
			stashPreserved: { oid: "a".repeat(40), message: "gjc-task-merge" },
		});

		const resultText = await runTask(await TaskTool.create(createSession("branch")), [task("StashConflict")]);

		expect(resultText).toContain("changes persisted to the owner worktree");
		expect(resultText).toContain(`Merged: ${branchName}.`);
		expect(resultText).toContain("Stash restore conflict:");
		expect(resultText).not.toContain("changes were not persisted to the owner worktree");
		expect(resultText).not.toContain("Branch merge failed");
	});

	it("effect receipt: keeps applied branch results separate from remaining branch-ref cleanup", async () => {
		mockIsolation();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => makeResult(options.id, 0));
		vi.spyOn(worktreeModule, "commitToBranch").mockImplementation(async (_dir, _baseline, taskId) => ({
			branchName: `gjc/task/${taskId}`,
			nestedPatches: [],
		}));
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({ rootPatch: "", nestedPatches: [] });
		vi.spyOn(worktreeModule, "mergeTaskBranches").mockResolvedValue({
			merged: ["gjc/task/AppliedTwo"],
			failed: [],
		});
		const cleanup = vi.spyOn(worktreeModule, "cleanupTaskBranches").mockResolvedValue({
			removed: [],
			preserved: [{ branchName: "gjc/task/AppliedTwo", reason: "Operation aborted" }],
		});

		const resultText = await runTask(await TaskTool.create(createSession("branch")), [task("AppliedTwo")]);

		expect(cleanup).toHaveBeenCalledTimes(1);
		expect(resultText).toContain("Merged 1 branch: gjc/task/AppliedTwo");
		expect(resultText).toContain("<status>completed</status>");
		expect(resultText).not.toContain("changes were not persisted to the owner worktree");
		expect(resultText).not.toContain("merge failed");
		expect(resultText).toContain(
			"Applied task branches remain in the repository because cleanup did not remove them: gjc/task/AppliedTwo (Operation aborted).",
		);
	});

	it("nested patch custody guard: keeps merged commit, unapplied nested patches, and stash restore conflict distinct", async () => {
		mockIsolation();
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("NestedRestoreConflict", 0));
		const branchName = "gjc/task/NestedRestoreConflict";
		const nestedPatches = [{ relativePath: "vendor/nested", patch: "nested patch" }];
		vi.spyOn(worktreeModule, "commitToBranch").mockResolvedValue({ branchName, nestedPatches });
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({
			rootPatch: "root patch",
			nestedPatches,
		});
		const applyNested = vi.spyOn(worktreeModule, "applyNestedPatches").mockResolvedValue();
		vi.spyOn(worktreeModule, "verifyNestedPatchesApplied").mockResolvedValue(true);
		vi.spyOn(worktreeModule, "mergeTaskBranches").mockResolvedValue({
			merged: [branchName],
			failed: [],
			restoreConflict:
				"stash restore: cherry-picked changes conflict with uncommitted edits. Run `git stash apply --index abc` and resolve manually.",
			stashPreserved: { oid: "a".repeat(40), message: "gjc-task-merge" },
		});

		const resultText = await runTask(await TaskTool.create(createSession("branch")), [task("NestedRestoreConflict")]);

		expect(applyNested).not.toHaveBeenCalled();
		expect(resultText).toContain(`Merged: ${branchName}.`);
		expect(resultText).toContain("Stash restore conflict:");
		expect(resultText).toContain("Nested repository patches not applied (recovery-only): NestedRestoreConflict.");
		expect(resultText).toContain("changes were not persisted to the owner worktree");
		expect(resultText).not.toContain("changes persisted to the owner worktree");
		expect(resultText).toContain("local://subagents/");
	});

	it("downgrades root and nested recovery after a post-apply proof throws", async () => {
		mockIsolation();
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("ProofThrow", 0));
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({
			rootPatch: "root patch applied before proof",
			nestedPatches: [{ relativePath: "vendor/nested", patch: "nested patch" }],
		});
		vi.spyOn(git.patch, "canApplyText").mockResolvedValue(true);
		const applyText = vi.spyOn(git.patch, "applyText").mockResolvedValue();
		vi.spyOn(worktreeModule, "verifyRootPatchesApplied").mockRejectedValue(new Error("git inspection failed"));
		const applyNested = vi.spyOn(worktreeModule, "applyNestedPatches").mockResolvedValue();

		const resultText = await runTask(await TaskTool.create(createSession()), [task("ProofThrow")]);

		expect(applyText).toHaveBeenCalledTimes(1);
		expect(applyNested).not.toHaveBeenCalled();
		expect(resultText).toContain("merge failed");
		expect(resultText).toContain("changes were not persisted to the owner worktree");
		expect(resultText).toContain("local://subagents/");
	});

	it("preserves root recovery when nested capture is incomplete", async () => {
		mockIsolation();
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("PartialCapture", 0));
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({
			rootPatch: "root patch retained",
			nestedPatches: [],
			captureErrors: ["Nested repository is unavailable during delta capture: vendor/nested"],
		});
		const canApply = vi.spyOn(git.patch, "canApplyText");

		const resultText = await runTask(await TaskTool.create(createSession()), [task("PartialCapture")]);

		expect(canApply).not.toHaveBeenCalled();
		expect(resultText).toContain("merge failed");
		expect(resultText).toContain("local://subagents/");
		expect(resultText).not.toContain("no changes to persist");
	});

	it("keeps a legitimate isolated no-change task completed", async () => {
		mockIsolation();
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("NoChange", 0));
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({ rootPatch: "", nestedPatches: [] });

		const resultText = await runTask(await TaskTool.create(createSession()), [task("NoChange")]);

		expect(resultText).toContain("no changes to persist");
		expect(resultText).not.toContain("merge failed");
	});

	it("downgrades a root patch conflict to recovery", async () => {
		mockIsolation();
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("RootConflict", 0));
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({
			rootPatch: "conflicting root patch",
			nestedPatches: [],
		});
		vi.spyOn(git.patch, "canApplyText").mockResolvedValue(false);
		const applyText = vi.spyOn(git.patch, "applyText");

		const resultText = await runTask(await TaskTool.create(createSession()), [task("RootConflict")]);

		expect(applyText).not.toHaveBeenCalled();
		expect(resultText).toContain("merge failed");
		expect(resultText).toContain("local://subagents/");
	});

	it.each(["paused", "aborted"] as const)("preserves %s branch edits as recovery", async state => {
		mockIsolation();
		const raw = makeResult(`Branch-${state}`, 0);
		if (state === "paused") raw.paused = true;
		else {
			raw.aborted = true;
			raw.abortReason = "test abort";
		}
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(raw);
		const captureDelta = vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({
			rootPatch: `${state} branch patch`,
			nestedPatches: [],
		});
		const mergeBranches = vi.spyOn(worktreeModule, "mergeTaskBranches");

		const resultText = await runTask(await TaskTool.create(createSession("branch")), [task(`Branch-${state}`)]);

		expect(mergeBranches).not.toHaveBeenCalled();
		expect(captureDelta).toHaveBeenCalledTimes(1);
		if (state === "aborted") expect(resultText).toContain("local://subagents/");
	});

	it("downgrades completed tasks when nested patch application fails", async () => {
		mockIsolation();
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("NestedConflict", 0));
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({
			rootPatch: "",
			nestedPatches: [{ relativePath: "vendor/nested", patch: "nested patch" }],
		});
		vi.spyOn(worktreeModule, "applyNestedPatches").mockRejectedValue(new Error("nested conflict"));

		const resultText = await runTask(await TaskTool.create(createSession()), [task("NestedConflict")]);

		expect(resultText).toContain("merge failed");
		expect(resultText).toContain("changes were not persisted to the owner worktree");
		expect(resultText).toContain("local://subagents/");
	});

	it("downgrades nested changes when exact post-apply proof fails", async () => {
		mockIsolation();
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("NestedProof", 0));
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({
			rootPatch: "",
			nestedPatches: [{ relativePath: "vendor/nested", patch: "nested patch" }],
		});
		vi.spyOn(worktreeModule, "applyNestedPatches").mockResolvedValue();
		vi.spyOn(worktreeModule, "verifyNestedPatchesApplied").mockResolvedValue(false);

		const resultText = await runTask(await TaskTool.create(createSession()), [task("NestedProof")]);

		expect(resultText).toContain("merge failed");
		expect(resultText).toContain("changes were not persisted to the owner worktree");
		expect(resultText).toContain("local://subagents/");
	});

	it("keeps portable recovery deliveries reference-free while preserving original and active results", async () => {
		mockIsolation();
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("PortableRecovery", 0));
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({
			rootPatch: "portable recovery patch",
			nestedPatches: [],
		});
		vi.spyOn(git.patch, "canApplyText").mockResolvedValue(false);
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		AsyncJobManager.setInstance(manager);
		const owner = SessionManager.inMemory("/repo");
		try {
			const tool = await TaskTool.create(createSession());
			const started = await tool.execute("tool-call", {
				agent: "executor",
				tasks: [task("PortableRecovery")],
				isolated: true,
			});
			const jobId = started.details?.async?.jobId;
			if (!jobId) throw new Error("Expected detached task job id");
			await manager.waitForAll();
			const job = manager.getJob(jobId);
			const original = job?.errorText ?? "";
			const generated = original.match(
				/Task merge_failed; changes were not persisted to the owner worktree\. Recovery patch: (local:\/\/subagents\/[^\s)]+) \((\d+) bytes\)\./,
			);
			if (!generated) throw new Error("Expected generated recovery synopsis");
			const [generatedSynopsis, uri, sizeBytes] = generated;
			const portableSynopsis = `Task merge_failed; changes were not persisted to the owner worktree. Recovery patch stored in the previous session (${sizeBytes} bytes).`;
			const banner = "Original model text retained.";
			const transcript = `${original}\n${banner}`;

			const active = await prepareAsyncDeliveryText(owner, manager, job, transcript, true);
			const activeDelivery = active();
			expect(activeDelivery.result).toBe(transcript);
			expect(activeDelivery.preview ?? "").toContain(portableSynopsis);
			expect(activeDelivery.preview ?? "").not.toContain(uri);

			const previous = await prepareAsyncDeliveryText(owner, manager, job, transcript, false);
			const previousResult = previous().result;
			expect(previousResult).toContain(portableSynopsis);
			expect(previousResult).toContain(banner);
			expect(previousResult).not.toContain(generatedSynopsis);
			expect(previousResult).not.toContain("local://subagents/");
			expect(job?.errorText).toBe(original);
		} finally {
			await manager.dispose({ timeoutMs: 100 });
			await owner.close();
		}
	});

	it.each([
		"capture",
		"local-root",
		"apply",
		"nested",
	] as const)("blocks isolated patch side effects when the adopted store is replaced at the %s barrier (patch owner)", async barrier => {
		mockIsolation();
		using rootA = TempDir.createSync("gjc-patch-owner-a-");
		using rootB = TempDir.createSync("gjc-patch-owner-b-");
		using agentRoot = TempDir.createSync("gjc-patch-owner-agent-");
		const owner = SessionManager.inMemory("/repo");
		const storeA = new ArtifactManager(rootA.path());
		const storeB = new ArtifactManager(rootB.path());
		owner.adoptArtifactManager(storeA);
		let artifactsDir = rootA.path();
		const session = createSession();
		session.getArtifactManager = () => owner.getArtifactManager();
		session.isArtifactManagerAuthorized = manager => owner.isArtifactManagerAuthorized(manager);
		session.getArtifactsDir = () => artifactsDir;
		session.getAuthorizedArtifactsDirs = () => {
			const manager = owner.getArtifactManager();
			return manager ? [path.resolve(manager.dir)] : [];
		};
		session.getArtifactOwnerToken = () => owner.getArtifactOwnerToken();
		session.getSessionIdentityGeneration = () => owner.getSessionIdentityGeneration();
		session.getSessionId = () => owner.getSessionId();
		session.getSessionAgentDir = () => agentRoot.path();
		if (barrier === "capture" || barrier === "local-root") {
			session.isManagedSessionDestination = () => true;
		}
		const replaceStore = () => {
			artifactsDir = rootB.path();
			owner.adoptArtifactManager(storeB);
		};
		const realInitializeLocalRoot = internalUrls.initializeLocalRoot;
		if (barrier === "capture" || barrier === "local-root") {
			await realInitializeLocalRoot({
				getAgentDir: () => agentRoot.path(),
				getArtifactsDir: () => null,
				isManagedDestination: () => true,
				getSessionId: () => owner.getSessionId(),
			});
		}

		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const pauseAtBarrier = async () => {
			entered.resolve();
			await release.promise;
		};
		const nestedPatches = barrier === "nested" ? [{ relativePath: "vendor/nested", patch: "nested patch" }] : [];
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("PatchOwner", 0));
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockImplementation(async () => {
			if (barrier === "capture") await pauseAtBarrier();
			return { rootPatch: "root patch", nestedPatches };
		});
		const initializeLocalRoot = vi.spyOn(internalUrls, "initializeLocalRoot").mockImplementation(async options => {
			if (barrier === "local-root") await pauseAtBarrier();
			return await realInitializeLocalRoot(options);
		});
		const canApply = vi.spyOn(git.patch, "canApplyText").mockImplementation(async () => {
			if (barrier === "apply") await pauseAtBarrier();
			return true;
		});
		const applyText = vi.spyOn(git.patch, "applyText").mockResolvedValue();
		const verifyRoot = vi.spyOn(worktreeModule, "verifyRootPatchesApplied").mockImplementation(async () => {
			if (barrier === "nested") await pauseAtBarrier();
			return true;
		});
		const applyNested = vi.spyOn(worktreeModule, "applyNestedPatches").mockResolvedValue();
		vi.spyOn(worktreeModule, "verifyNestedPatchesApplied").mockResolvedValue(true);
		const patchWrites = vi.spyOn(Bun, "write");
		try {
			const tool = await TaskTool.create(session);
			const running = runTask(tool, [task("PatchOwner")]);
			await entered.promise;
			replaceStore();
			release.resolve();
			const resultText = await running;

			expect(resultText).toContain("Tool session owner changed");
			expect(applyNested).not.toHaveBeenCalled();
			if (barrier === "capture") {
				expect(initializeLocalRoot).not.toHaveBeenCalled();
				expect(canApply).not.toHaveBeenCalled();
				expect(applyText).not.toHaveBeenCalled();
			} else if (barrier === "local-root") {
				expect(initializeLocalRoot).toHaveBeenCalledTimes(1);
				expect(canApply).not.toHaveBeenCalled();
				expect(applyText).not.toHaveBeenCalled();
			} else if (barrier === "apply") {
				expect(initializeLocalRoot).toHaveBeenCalledTimes(1);
				expect(canApply).toHaveBeenCalledTimes(1);
				expect(applyText).not.toHaveBeenCalled();
				expect(verifyRoot).not.toHaveBeenCalled();
			} else {
				expect(initializeLocalRoot).toHaveBeenCalledTimes(1);
				expect(canApply).toHaveBeenCalledTimes(1);
				expect(applyText).toHaveBeenCalledTimes(1);
				expect(verifyRoot).toHaveBeenCalledTimes(1);
			}
			if (barrier === "capture" || barrier === "local-root") {
				expect(patchWrites.mock.calls.some(call => String(call[0]).endsWith(".patch"))).toBe(false);
			}
		} finally {
			release.resolve();
			owner.releaseArtifactManager(storeB);
			await owner.close();
		}
	});

	it("blocks the nested patch effect when the adopted store is replaced during real applyNestedPatches preflight", async () => {
		mockIsolation();
		using rootA = TempDir.createSync("gjc-nested-effect-a-");
		using rootB = TempDir.createSync("gjc-nested-effect-b-");
		using agentRoot = TempDir.createSync("gjc-nested-effect-agent-");
		const owner = SessionManager.inMemory("/repo");
		const storeA = new ArtifactManager(rootA.path());
		const storeB = new ArtifactManager(rootB.path());
		owner.adoptArtifactManager(storeA);
		let artifactsDir = rootA.path();
		const session = createOwnedSession(owner, () => artifactsDir, agentRoot.path());
		const replaceStore = () => {
			artifactsDir = rootB.path();
			owner.adoptArtifactManager(storeB);
		};
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const nestedPatches = [{ relativePath: "vendor/nested", patch: "nested patch" }];
		vi.spyOn(fs, "access").mockResolvedValue(undefined);
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("NestedPatchEffect", 0));
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({ rootPatch: "", nestedPatches });
		const canApply = vi.spyOn(git.patch, "canApplyText").mockImplementation(async () => {
			entered.resolve();
			await release.promise;
			return true;
		});
		const applyText = vi.spyOn(git.patch, "applyText").mockResolvedValue();
		const verifyNested = vi.spyOn(worktreeModule, "verifyNestedPatchesApplied").mockResolvedValue(true);
		try {
			const tool = await TaskTool.create(session);
			const running = runTask(tool, [task("NestedPatchEffect")]);
			await entered.promise;
			replaceStore();
			release.resolve();
			const resultText = await running;

			expect(resultText).toContain("Tool session owner changed");
			expect(canApply).toHaveBeenCalledTimes(1);
			expect(applyText).not.toHaveBeenCalled();
			expect(verifyNested).not.toHaveBeenCalled();
		} finally {
			release.resolve();
			owner.releaseArtifactManager(storeB);
			await owner.close();
		}
	});

	it.each([
		"stash",
		"cherry-pick",
	] as const)("blocks the cherry-pick patch effect and restores stashed changes at the real merge helper %s barrier", async barrier => {
		mockIsolation();
		using rootA = TempDir.createSync("gjc-merge-effect-a-");
		using rootB = TempDir.createSync("gjc-merge-effect-b-");
		using agentRoot = TempDir.createSync("gjc-merge-effect-agent-");
		const owner = SessionManager.inMemory("/repo");
		const storeA = new ArtifactManager(rootA.path());
		const storeB = new ArtifactManager(rootB.path());
		owner.adoptArtifactManager(storeA);
		let artifactsDir = rootA.path();
		const session = createOwnedSession(owner, () => artifactsDir, agentRoot.path(), "branch");
		const replaceStore = () => {
			artifactsDir = rootB.path();
			owner.adoptArtifactManager(storeB);
		};
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => makeResult(options.id, 0));
		vi.spyOn(worktreeModule, "commitToBranch").mockImplementation(async (_dir, _baseline, taskId) => ({
			branchName: `gjc/task/${taskId}`,
			nestedPatches: [],
		}));
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({ rootPatch: "", nestedPatches: [] });
		vi.spyOn(worktreeModule, "cleanupTaskBranches").mockResolvedValue({ removed: [], preserved: [] });
		const owned = { oid: "a".repeat(40), marker: "owner", message: "gjc-task-merge owner" };
		const stashPush = vi.spyOn(git.stash, "push").mockResolvedValue(owned);
		const restore = vi.spyOn(git.stash, "restoreOwned").mockResolvedValue({ applied: true, dropped: true });
		let cherryPickCalls = 0;
		const abort = git.cherryPick.abort;
		const cherryPick = vi.spyOn(git, "cherryPick").mockImplementation(
			Object.assign(
				async () => {
					cherryPickCalls += 1;
					if (barrier === "cherry-pick" && cherryPickCalls === 1) {
						entered.resolve();
						await release.promise;
					}
				},
				{ abort },
			),
		);
		if (barrier === "stash") {
			stashPush.mockImplementation(async () => {
				entered.resolve();
				await release.promise;
				return owned;
			});
		}
		try {
			const tool = await TaskTool.create(session);
			const running = runTask(tool, [task("EffectOne"), task("EffectTwo")]);
			await entered.promise;
			replaceStore();
			release.resolve();
			const resultText = await running;

			expect(resultText).toContain("Tool session owner changed");
			expect(resultText).toContain("Safe error receipt:");
			if (barrier === "cherry-pick") {
				expect(resultText).toMatch(/Merged: gjc\/task\/(?:0-EffectOne|1-EffectTwo)\./);
				expect(resultText).not.toContain("Failed:");
			} else {
				expect(resultText).toMatch(/Failed: gjc\/task\/(?:0-EffectOne|1-EffectTwo)\./);
				expect(resultText).not.toContain("Merged:");
			}
			expect(resultText).toContain("Stash restore: applied and dropped.");
			expect(resultText).not.toContain("local://");
			expect(stashPush).toHaveBeenCalledTimes(1);
			expect(stashPush).toHaveBeenCalledWith("/repo", "gjc-task-merge", expect.any(Object));
			expect(restore).toHaveBeenCalledTimes(1);
			expect(restore).toHaveBeenCalledWith("/repo", owned, { index: true });
			expect(cherryPick).toHaveBeenCalledTimes(barrier === "stash" ? 0 : 1);
		} finally {
			release.resolve();
			owner.releaseArtifactManager(storeB);
			await owner.close();
		}
	});

	it("dispatch evidence: preserves partial branch apply and stash recovery coordinates after owner loss without exposing output or URLs", async () => {
		mockIsolation();
		using rootA = TempDir.createSync("gjc-dispatch-receipt-a-");
		using rootB = TempDir.createSync("gjc-dispatch-receipt-b-");
		using agentRoot = TempDir.createSync("gjc-dispatch-receipt-agent-");
		const owner = SessionManager.inMemory("/repo");
		const storeA = new ArtifactManager(rootA.path());
		const storeB = new ArtifactManager(rootB.path());
		owner.adoptArtifactManager(storeA);
		let artifactsDir = rootA.path();
		const session = createOwnedSession(owner, () => artifactsDir, agentRoot.path(), "branch");
		const replaceStore = () => {
			artifactsDir = rootB.path();
			owner.adoptArtifactManager(storeB);
		};
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const outputSentinel = "SECRET_CHILD_OUTPUT_NEVER_IN_DISPATCH_RECEIPT";
		const stderrSentinel = "SECRET_CHILD_STDERR_NEVER_IN_DISPATCH_RECEIPT";
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => ({
			...makeResult(options.id, 0),
			output: `${outputSentinel}:${options.id}`,
			stderr: stderrSentinel,
		}));
		vi.spyOn(worktreeModule, "commitToBranch").mockImplementation(async (_dir, _baseline, taskId) => ({
			branchName: `gjc/task/${taskId}`,
			nestedPatches: [],
		}));
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({ rootPatch: "root patch", nestedPatches: [] });
		vi.spyOn(worktreeModule, "cleanupTaskBranches").mockResolvedValue({ removed: [], preserved: [] });
		const owned = {
			oid: "a".repeat(40),
			marker: "gjc-stash-owner:dispatch-marker",
			message: "gjc-task-merge gjc-stash-owner:dispatch-marker",
		};
		const stashPush = vi.spyOn(git.stash, "push").mockResolvedValue(owned);
		const restore = vi
			.spyOn(git.stash, "restoreOwned")
			.mockRejectedValue(new Error("local uncommitted changes conflict with restored stash"));
		let cherryPickCalls = 0;
		const abort = git.cherryPick.abort;
		const cherryPick = vi.spyOn(git, "cherryPick").mockImplementation(
			Object.assign(
				async () => {
					cherryPickCalls += 1;
					if (cherryPickCalls === 1) {
						entered.resolve();
						await release.promise;
					}
				},
				{ abort },
			),
		);
		try {
			const tool = await TaskTool.create(session);
			const running = runTask(tool, [task("EffectOne"), task("EffectTwo")]);
			await entered.promise;
			replaceStore();
			release.resolve();
			const resultText = await running;

			expect(resultText).toContain("Tool session owner changed");
			expect(resultText).toContain("Safe error receipt:");
			expect(resultText).toMatch(/Merged: gjc\/task\/(?:0-EffectOne|1-EffectTwo)\./);
			expect(resultText).not.toContain("Failed:");
			expect(resultText).toContain("Stash restore conflict:");
			expect(resultText).toContain(`Stash entry preserved: ${owned.oid} (${owned.message}).`);
			expect(resultText).not.toContain(outputSentinel);
			expect(resultText).not.toContain(stderrSentinel);
			expect(resultText).not.toContain("agent://");
			expect(resultText).not.toContain("local://");
			expect(resultText).not.toContain("artifact://");
			expect(stashPush).toHaveBeenCalledTimes(1);
			expect(restore).toHaveBeenCalledTimes(1);
			expect(restore).toHaveBeenCalledWith("/repo", owned, { index: true });
			expect(cherryPick).toHaveBeenCalledTimes(1);
		} finally {
			release.resolve();
			owner.releaseArtifactManager(storeB);
			await owner.close();
		}
	});

	it("isolates a renewed Task from the predecessor temporary artifact store (owner renewal)", async () => {
		mockIsolation();
		using rootA = TempDir.createSync("gjc-owner-renewal-a-");
		using rootB = TempDir.createSync("gjc-owner-renewal-b-");
		using agentRoot = TempDir.createSync("gjc-owner-renewal-agent-");
		const owner = SessionManager.inMemory("/repo");
		const boundaryStore = new ArtifactManager(rootB.path());
		let artifactsDir: string | null = rootA.path();
		const cleanups: Array<() => Promise<void> | void> = [];
		const session = createSession();
		session.getArtifactManager = () => owner.getArtifactManager();
		session.isArtifactManagerAuthorized = manager => owner.isArtifactManagerAuthorized(manager);
		session.getArtifactsDir = () => artifactsDir;
		session.getAuthorizedArtifactsDirs = () => {
			const manager = owner.getArtifactManager();
			return manager ? [path.resolve(manager.dir)] : [];
		};
		session.getArtifactOwnerToken = () => owner.getArtifactOwnerToken();
		session.getSessionIdentityGeneration = () => owner.getSessionIdentityGeneration();
		session.getSessionId = () => owner.getSessionId();
		session.getSessionAgentDir = () => agentRoot.path();
		session.registerSessionCleanup = cleanup => {
			cleanups.push(cleanup);
			return () => {};
		};
		const runSubprocess = vi
			.spyOn(executorModule, "runSubprocess")
			.mockImplementation(async options => makeResult(options.id, 0));
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({ rootPatch: "", nestedPatches: [] });
		const taskArtifactsDir = (callIndex: number): string | undefined => {
			const granted = runSubprocess.mock.calls[callIndex]?.[0]?.artifactsDir;
			return granted ? path.resolve(granted) : undefined;
		};
		try {
			await runTask(await TaskTool.create(session), [task("OwnerRenewalFirst")]);
			const first = session.getArtifactManager?.();
			if (!first) throw new Error("Expected a Task-created temporary artifact manager");
			const firstDir = path.resolve(first.dir);
			expect(firstDir).toBe(path.resolve(rootA.path()));
			expect(taskArtifactsDir(0)).toBe(firstDir);
			expect(session.isArtifactManagerAuthorized?.(first)).toBe(true);

			owner.adoptArtifactManager(boundaryStore);
			owner.releaseArtifactManager(boundaryStore);
			artifactsDir = null;

			expect(session.getArtifactManager?.()).toBeNull();
			expect(session.getArtifactsDir?.()).toBeNull();
			expect(session.getAuthorizedArtifactsDirs?.()).toEqual([]);
			expect(session.isArtifactManagerAuthorized?.(first)).toBe(false);

			await runTask(await TaskTool.create(session), [task("OwnerRenewalNext")]);
			const renewed = session.getArtifactManager?.();
			if (!renewed) throw new Error("Expected a renewed temporary artifact manager");
			const renewedDir = path.resolve(renewed.dir);
			expect(renewed).not.toBe(first);
			expect(renewedDir).not.toBe(firstDir);
			expect(taskArtifactsDir(1)).toBe(renewedDir);
			expect(session.isArtifactManagerAuthorized?.(first)).toBe(false);

			owner.adoptArtifactManager(boundaryStore);
			artifactsDir = rootB.path();
			await runTask(await TaskTool.create(session), [task("OwnerRenewalShared")]);
			expect(session.getArtifactManager?.()).toBe(boundaryStore);
			expect(session.isArtifactManagerAuthorized?.(boundaryStore)).toBe(true);
			expect(session.isArtifactManagerAuthorized?.(renewed)).toBe(false);
			expect(taskArtifactsDir(2)).toBe(path.resolve(rootB.path()));
		} finally {
			for (const cleanup of cleanups.reverse()) await cleanup();
			owner.releaseArtifactManager(boundaryStore);
			await owner.close();
		}
	});

	it("blocks the root patch effect when commit authority is cancelled during canApplyText preflight", async () => {
		mockIsolation();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("RootCancel", 0));
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({
			rootPatch: "root patch",
			nestedPatches: [],
		});
		const canApply = vi.spyOn(git.patch, "canApplyText").mockImplementation(async () => {
			entered.resolve();
			await release.promise;
			return true;
		});
		const applyText = vi.spyOn(git.patch, "applyText").mockResolvedValue();
		const verifyRoot = vi.spyOn(worktreeModule, "verifyRootPatchesApplied").mockResolvedValue(true);
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		AsyncJobManager.setInstance(manager);
		try {
			const tool = await TaskTool.create(createSession());
			const started = await tool.execute("tool-call", {
				agent: "executor",
				tasks: [task("RootCancel")],
				isolated: true,
			});
			const jobId = started.details?.async?.jobId;
			if (!jobId) throw new Error("Expected detached task job id");
			const job = manager.getJob(jobId);
			if (!job) throw new Error("Expected owned task job");
			await entered.promise;
			expect(manager.cancel(jobId)).toBe(true);
			release.resolve();
			await manager.waitForAll();
			const resultText = job.resultText ?? job.errorText ?? "";

			expect(canApply).toHaveBeenCalledTimes(1);
			expect(applyText).not.toHaveBeenCalled();
			expect(verifyRoot).not.toHaveBeenCalled();
			expect(resultText).toContain("Operation aborted");
			expect(resultText).toContain("local://subagents/");
		} finally {
			release.resolve();
			await manager.dispose({ timeoutMs: 100 });
		}
	});

	it("blocks the nested patch effect when commit authority is cancelled during real applyNestedPatches preflight", async () => {
		mockIsolation();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const nestedPatches = [{ relativePath: "vendor/nested", patch: "nested patch" }];
		vi.spyOn(fs, "access").mockResolvedValue(undefined);
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("NestedCancel", 0));
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({ rootPatch: "", nestedPatches });
		const canApply = vi.spyOn(git.patch, "canApplyText").mockImplementation(async () => {
			entered.resolve();
			await release.promise;
			return true;
		});
		const applyText = vi.spyOn(git.patch, "applyText").mockResolvedValue();
		const verifyNested = vi.spyOn(worktreeModule, "verifyNestedPatchesApplied").mockResolvedValue(true);
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		AsyncJobManager.setInstance(manager);
		try {
			const tool = await TaskTool.create(createSession());
			const started = await tool.execute("tool-call", {
				agent: "executor",
				tasks: [task("NestedCancel")],
				isolated: true,
			});
			const jobId = started.details?.async?.jobId;
			if (!jobId) throw new Error("Expected detached task job id");
			const job = manager.getJob(jobId);
			if (!job) throw new Error("Expected owned task job");
			await entered.promise;
			expect(manager.cancel(jobId)).toBe(true);
			release.resolve();
			await manager.waitForAll();
			const resultText = job.resultText ?? job.errorText ?? "";

			expect(canApply).toHaveBeenCalledTimes(1);
			expect(applyText).not.toHaveBeenCalled();
			expect(verifyNested).not.toHaveBeenCalled();
			expect(resultText).toContain("Operation aborted");
			expect(resultText).toContain("local://subagents/");
		} finally {
			release.resolve();
			await manager.dispose({ timeoutMs: 100 });
		}
	});

	it("lease boundary: records published branch ref and SHA in the safe receipt before ownership loss", async () => {
		mockIsolation();
		using rootA = TempDir.createSync("gjc-branch-publish-lease-a-");
		using rootB = TempDir.createSync("gjc-branch-publish-lease-b-");
		using agentRoot = TempDir.createSync("gjc-branch-publish-lease-agent-");
		const owner = SessionManager.inMemory("/repo");
		const storeA = new ArtifactManager(rootA.path());
		const storeB = new ArtifactManager(rootB.path());
		owner.adoptArtifactManager(storeA);
		let artifactsDir = rootA.path();
		const session = createOwnedSession(owner, () => artifactsDir, agentRoot.path(), "branch");
		const replaceStore = () => {
			artifactsDir = rootB.path();
			owner.adoptArtifactManager(storeB);
		};
		const branchName = "gjc/task/BranchPublishLease";
		const commitSha = "b".repeat(40);
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("BranchPublishLease", 0));
		vi.spyOn(worktreeModule, "commitToBranch").mockImplementation(async () => {
			replaceStore();
			return { branchName, commitSha, nestedPatches: [] };
		});
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({ rootPatch: "", nestedPatches: [] });
		const mergeBranches = vi.spyOn(worktreeModule, "mergeTaskBranches");
		try {
			const resultText = await runTask(await TaskTool.create(session), [task("BranchPublishLease")]);

			expect(resultText).toContain("Tool session owner changed");
			expect(resultText).toContain("Safe error receipt:");
			expect(resultText).toContain(`refs/heads/${branchName} (${commitSha})`);
			expect(mergeBranches).not.toHaveBeenCalled();
		} finally {
			owner.releaseArtifactManager(storeB);
			await owner.close();
		}
	});

	it.each([
		"preserved_reason",
		"cleanup_throws",
	] as const)("phase proof: strips raw branch cleanup diagnostics from the ownership-loss receipt (%s)", async mode => {
		mockIsolation();
		using rootA = TempDir.createSync("gjc-branch-reason-sanitize-a-");
		using rootB = TempDir.createSync("gjc-branch-reason-sanitize-b-");
		using agentRoot = TempDir.createSync("gjc-branch-reason-sanitize-agent-");
		const owner = SessionManager.inMemory("/repo");
		const storeA = new ArtifactManager(rootA.path());
		const storeB = new ArtifactManager(rootB.path());
		owner.adoptArtifactManager(storeA);
		let artifactsDir = rootA.path();
		const session = createOwnedSession(owner, () => artifactsDir, agentRoot.path(), "branch");
		const replaceStore = () => {
			artifactsDir = rootB.path();
			owner.adoptArtifactManager(storeB);
		};
		const branchName = "gjc/task/CleanupRawSentinel";
		const commitSha = "3".repeat(40);
		const sentinel = "SECRET_BRANCH_REASON /tmp/private/repo artifact://retained";
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("CleanupRawSentinel", 0));
		vi.spyOn(worktreeModule, "commitToBranch").mockResolvedValue({
			branchName,
			commitSha,
			nestedPatches: [],
		});
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({ rootPatch: "", nestedPatches: [] });
		vi.spyOn(worktreeModule, "mergeTaskBranches").mockResolvedValue({ merged: [branchName], failed: [] });
		vi.spyOn(worktreeModule, "cleanupTaskBranches").mockImplementation(async () => {
			replaceStore();
			if (mode === "cleanup_throws") throw new Error(`git branch cleanup failed: ${sentinel}`);
			return {
				removed: [],
				preserved: [{ branchName, reason: `git branch -D failed: ${sentinel}` }],
			};
		});
		try {
			const resultText = await runTask(await TaskTool.create(session), [task("CleanupRawSentinel")]);

			expect(resultText).toContain("Tool session owner changed");
			expect(resultText).toContain("Safe error receipt:");
			expect(resultText).toContain(`refs/heads/${branchName} (${commitSha}; branch ref cleanup failed)`);
			expect(resultText).not.toContain("SECRET_BRANCH_REASON");
			expect(resultText).not.toContain("/tmp/private/repo");
			expect(resultText).not.toContain("artifact://retained");
		} finally {
			owner.releaseArtifactManager(storeB);
			await owner.close();
		}
	});

	it("lease boundary: removes only confirmed branch cleanup from the published ref/SHA receipt", async () => {
		mockIsolation();
		using rootA = TempDir.createSync("gjc-branch-cleanup-lease-a-");
		using rootB = TempDir.createSync("gjc-branch-cleanup-lease-b-");
		using agentRoot = TempDir.createSync("gjc-branch-cleanup-lease-agent-");
		const owner = SessionManager.inMemory("/repo");
		const storeA = new ArtifactManager(rootA.path());
		const storeB = new ArtifactManager(rootB.path());
		owner.adoptArtifactManager(storeA);
		let artifactsDir = rootA.path();
		const session = createOwnedSession(owner, () => artifactsDir, agentRoot.path(), "branch");
		const replaceStore = () => {
			artifactsDir = rootB.path();
			owner.adoptArtifactManager(storeB);
		};
		const removedName = "gjc/task/LeaseConfirmed";
		const preservedName = "gjc/task/LeasePreserved";
		const preservedSha = "2".repeat(40);
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => makeResult(options.id, 0));
		vi.spyOn(worktreeModule, "commitToBranch").mockImplementation(async (_dir, _baseline, taskId) => ({
			branchName: taskId.includes("LeaseConfirmed") ? removedName : preservedName,
			commitSha: taskId.includes("LeaseConfirmed") ? "1".repeat(40) : preservedSha,
			nestedPatches: [],
		}));
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({ rootPatch: "", nestedPatches: [] });
		vi.spyOn(worktreeModule, "mergeTaskBranches")
			.mockResolvedValueOnce({ merged: [removedName], failed: [] })
			.mockResolvedValueOnce({ merged: [preservedName], failed: [] });
		vi.spyOn(worktreeModule, "cleanupTaskBranches")
			.mockResolvedValueOnce({ removed: [removedName], preserved: [] })
			.mockImplementationOnce(async () => {
				replaceStore();
				return {
					removed: [],
					preserved: [{ branchName: preservedName, reason: "branch ref moved or is checked out" }],
				};
			});
		try {
			const tool = await TaskTool.create(session);
			const confirmed = await runTask(tool, [task("LeaseConfirmed")]);
			expect(confirmed).toContain(removedName);
			const resultText = await runTask(tool, [task("LeasePreserved")]);

			expect(resultText).toContain("Tool session owner changed");
			expect(resultText).toContain("Safe error receipt:");
			expect(resultText).toContain(
				`refs/heads/${preservedName} (${preservedSha}; branch ref moved or is checked out)`,
			);
			expect(resultText).not.toContain(`refs/heads/${removedName}`);
		} finally {
			owner.releaseArtifactManager(storeB);
			await owner.close();
		}
	});

	it.each([
		"not_applied",
		"applied_unverified",
		"rollback_failed",
	] as const)("lease boundary: nested patch receipt distinguishes %s after ownership loss", async outcome => {
		mockIsolation();
		using rootA = TempDir.createSync("gjc-nested-lease-a-");
		using rootB = TempDir.createSync("gjc-nested-lease-b-");
		using agentRoot = TempDir.createSync("gjc-nested-lease-agent-");
		const owner = SessionManager.inMemory("/repo");
		const storeA = new ArtifactManager(rootA.path());
		const storeB = new ArtifactManager(rootB.path());
		owner.adoptArtifactManager(storeA);
		let artifactsDir = rootA.path();
		const session = createOwnedSession(owner, () => artifactsDir, agentRoot.path());
		const replaceStore = () => {
			artifactsDir = rootB.path();
			owner.adoptArtifactManager(storeB);
		};
		const nestedPatches = [{ relativePath: "vendor/nested", patch: "nested patch" }];
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("NestedLease", 0));
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({ rootPatch: "", nestedPatches });
		const verifyNested = vi.spyOn(worktreeModule, "verifyNestedPatchesApplied").mockResolvedValue(true);
		vi.spyOn(worktreeModule, "applyNestedPatches").mockImplementation(async () => {
			if (outcome === "not_applied") {
				replaceStore();
				throw new Error("Nested repository is unavailable: vendor/nested");
			}
			if (outcome === "rollback_failed") {
				replaceStore();
				throw new worktreeModule.NestedPatchApplyError(
					"Nested repository patch application failed: Tool session owner changed; rollback failed for: vendor/nested",
					{ appliedRepos: ["vendor/nested"], rollbackFailures: ["vendor/nested"] },
				);
			}
		});
		if (outcome === "applied_unverified") {
			verifyNested.mockImplementation(async () => {
				replaceStore();
				return false;
			});
		}
		try {
			const resultText = await runTask(await TaskTool.create(session), [task("NestedLease")]);

			expect(resultText).toContain("Tool session owner changed");
			expect(resultText).toContain("Safe error receipt:");
			if (outcome === "not_applied") {
				expect(resultText).toContain("Nested repository patches were not applied.");
				expect(resultText).not.toContain("may remain in the owner worktree");
				expect(verifyNested).not.toHaveBeenCalled();
			} else if (outcome === "applied_unverified") {
				expect(resultText).toContain(
					"Nested repository patches were applied but verification failed; changes may remain in the owner worktree.",
				);
				expect(resultText).not.toContain("Nested repository patches were not applied.");
				expect(verifyNested).toHaveBeenCalledTimes(1);
			} else {
				expect(resultText).toContain(
					"Nested repository patch rollback failed for: vendor/nested; changes may remain in the owner worktree.",
				);
				expect(resultText).not.toContain("Nested repository patches were not applied.");
				expect(verifyNested).not.toHaveBeenCalled();
			}
		} finally {
			owner.releaseArtifactManager(storeB);
			await owner.close();
		}
	});

	it("lease boundary: reports applied stash with unconfirmed cleanup warning without re-apply advice", async () => {
		mockIsolation();
		const owned = {
			oid: "a".repeat(40),
			marker: "gjc-stash-owner:summary-lease",
			message: "gjc-task-merge gjc-stash-owner:summary-lease",
		};
		const branchName = "gjc/task/StashSummaryLease";
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("StashSummaryLease", 0));
		vi.spyOn(worktreeModule, "commitToBranch").mockResolvedValue({
			branchName,
			commitSha: "d".repeat(40),
			nestedPatches: [],
		});
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({ rootPatch: "", nestedPatches: [] });
		vi.spyOn(worktreeModule, "cleanupTaskBranches").mockResolvedValue({ removed: [branchName], preserved: [] });
		vi.spyOn(worktreeModule, "mergeTaskBranches").mockResolvedValue({
			merged: [branchName],
			failed: [],
			stashPreserved: { oid: owned.oid, message: owned.message },
			stashRestore: {
				applied: true,
				dropped: false,
				preserved: { oid: owned.oid, message: owned.message },
				cleanupFailure: "stash ref cleanup did not confirm removal",
			},
		});

		const resultText = await runTask(await TaskTool.create(createSession("branch")), [task("StashSummaryLease")]);

		expect(resultText).toContain("Merged 1 branch: gjc/task/StashSummaryLease");
		expect(resultText).toContain("The stash was already applied, but cleanup was not confirmed.");
		expect(resultText).toContain(
			"<untrusted-content>\nStash cleanup diagnostics:\nstash ref cleanup did not confirm removal\n</untrusted-content>",
		);
		expect(resultText).toContain("Do not re-apply this entry");
		expect(resultText).not.toContain("Stash restore conflict");
		expect(resultText).not.toContain("git stash apply");
	});

	it("phase proof: lease boundary distinguishes an applied stash from unconfirmed cleanup without raw git diagnostics", async () => {
		mockIsolation();
		using rootA = TempDir.createSync("gjc-stash-lease-a-");
		using rootB = TempDir.createSync("gjc-stash-lease-b-");
		using agentRoot = TempDir.createSync("gjc-stash-lease-agent-");
		const owner = SessionManager.inMemory("/repo");
		const storeA = new ArtifactManager(rootA.path());
		const storeB = new ArtifactManager(rootB.path());
		owner.adoptArtifactManager(storeA);
		let artifactsDir = rootA.path();
		const session = createOwnedSession(owner, () => artifactsDir, agentRoot.path(), "branch");
		const replaceStore = () => {
			artifactsDir = rootB.path();
			owner.adoptArtifactManager(storeB);
		};
		const owned = {
			oid: "a".repeat(40),
			marker: "gjc-stash-owner:lease",
			message: "gjc-task-merge gjc-stash-owner:lease",
		};
		const branchName = "gjc/task/StashLease";
		const cleanupSentinel = "/tmp/private/repo artifact://SECRET_STASH_CLEANUP";
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("StashLease", 0));
		vi.spyOn(worktreeModule, "commitToBranch").mockResolvedValue({
			branchName,
			commitSha: "c".repeat(40),
			nestedPatches: [],
		});
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({ rootPatch: "", nestedPatches: [] });
		vi.spyOn(worktreeModule, "cleanupTaskBranches").mockResolvedValue({ removed: [branchName], preserved: [] });
		vi.spyOn(worktreeModule, "mergeTaskBranches").mockImplementation(async () => {
			replaceStore();
			return {
				merged: [branchName],
				failed: [],
				stashPreserved: { oid: owned.oid, message: owned.message },
				stashRestore: {
					applied: true,
					dropped: false,
					preserved: { oid: owned.oid, message: owned.message },
					cleanupFailure: `stash list failed after apply: ${cleanupSentinel}`,
				},
			};
		});
		try {
			const resultText = await runTask(await TaskTool.create(session), [task("StashLease")]);

			expect(resultText).toContain("Tool session owner changed");
			expect(resultText).toContain("Safe error receipt:");
			expect(resultText).toContain("Stash restore: applied; cleanup not confirmed");
			expect(resultText).toContain("Do not re-apply the stash.");
			expect(resultText).toContain(`Stash entry preserved: ${owned.oid} (${owned.message}).`);
			expect(resultText).not.toContain("Stash restore conflict");
			expect(resultText).not.toContain("git stash apply");
			expect(resultText).not.toContain("SECRET_STASH_CLEANUP");
			expect(resultText).not.toContain("/tmp/private/repo");
			expect(resultText).not.toContain("artifact://");
			expect(resultText).not.toContain("stash list failed after apply");
		} finally {
			owner.releaseArtifactManager(storeB);
			await owner.close();
		}
	});

	it("phase proof: guides exact-OID stash verification without asserting who owns the shared stack top", async () => {
		mockIsolation();
		const branchName = "gjc/task/StashMultiTop";
		const owned = { oid: "b".repeat(40), message: "gjc-task-merge gjc-stash-owner:multi-top" };
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("StashMultiTop", 0));
		vi.spyOn(worktreeModule, "commitToBranch").mockResolvedValue({
			branchName,
			commitSha: "d".repeat(40),
			nestedPatches: [],
		});
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({ rootPatch: "", nestedPatches: [] });
		vi.spyOn(worktreeModule, "mergeTaskBranches").mockResolvedValue({
			merged: [branchName],
			failed: [],
			stashPreserved: owned,
		});
		vi.spyOn(worktreeModule, "cleanupTaskBranches").mockResolvedValue({ removed: [branchName], preserved: [] });

		const resultText = await runTask(await TaskTool.create(createSession("branch")), [task("StashMultiTop")]);

		expect(resultText).toContain(`Stash entry preserved: ${owned.oid} (${owned.message}).`);
		expect(resultText).toContain("Verify this exact OID in the stash list");
		expect(resultText).not.toContain("Another stash entry owns the shared stack top");
		expect(resultText).not.toContain("shared stack top");
	});

	it("delivery proof: reports applied_unverified root patch when post-apply verification mismatches", async () => {
		mockIsolation();
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("RootUnverified", 0));
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({
			rootPatch: "root patch",
			nestedPatches: [],
		});
		vi.spyOn(git.patch, "canApplyText").mockResolvedValue(true);
		const applyText = vi.spyOn(git.patch, "applyText").mockResolvedValue();
		const verifyRoot = vi.spyOn(worktreeModule, "verifyRootPatchesApplied").mockResolvedValue(false);
		const applyNested = vi.spyOn(worktreeModule, "applyNestedPatches").mockResolvedValue();

		const resultText = await runTask(await TaskTool.create(createSession()), [task("RootUnverified")]);

		expect(applyText).toHaveBeenCalledTimes(1);
		expect(verifyRoot).toHaveBeenCalledTimes(1);
		expect(applyNested).not.toHaveBeenCalled();
		expect(resultText).toContain(
			"Patches were applied but verification failed; check the owner worktree before retrying.",
		);
		expect(resultText).not.toContain("Patches were not applied and must be handled manually.");
	});

	it("delivery proof: reports applied_unverified root patch in safe receipt after ownership loss", async () => {
		mockIsolation();
		using rootA = TempDir.createSync("gjc-root-patch-lease-a-");
		using rootB = TempDir.createSync("gjc-root-patch-lease-b-");
		using agentRoot = TempDir.createSync("gjc-root-patch-lease-agent-");
		const owner = SessionManager.inMemory("/repo");
		const storeA = new ArtifactManager(rootA.path());
		const storeB = new ArtifactManager(rootB.path());
		owner.adoptArtifactManager(storeA);
		let artifactsDir = rootA.path();
		const session = createOwnedSession(owner, () => artifactsDir, agentRoot.path());
		const replaceStore = () => {
			artifactsDir = rootB.path();
			owner.adoptArtifactManager(storeB);
		};
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("RootPatchLease", 0));
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({
			rootPatch: "root patch",
			nestedPatches: [],
		});
		vi.spyOn(git.patch, "canApplyText").mockResolvedValue(true);
		const applyText = vi.spyOn(git.patch, "applyText").mockResolvedValue();
		vi.spyOn(worktreeModule, "verifyRootPatchesApplied").mockImplementation(async () => {
			replaceStore();
			return false;
		});
		try {
			const resultText = await runTask(await TaskTool.create(session), [task("RootPatchLease")]);

			expect(applyText).toHaveBeenCalledTimes(1);
			expect(resultText).toContain("Tool session owner changed");
			expect(resultText).toContain("Safe error receipt:");
			expect(resultText).toContain(
				"Patches were applied but verification failed; changes may remain in the owner worktree.",
			);
			expect(resultText).not.toContain("Patches were not applied.");
			expect(resultText).not.toContain("Applied patches: yes.");
		} finally {
			owner.releaseArtifactManager(storeB);
			await owner.close();
		}
	});

	it.each([
		"before_effect",
		"after_effect",
	] as const)("phase proof: distinguishes root patch rejection before Git execution from uncertain partial apply (%s)", async phase => {
		mockIsolation();
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("RootPatchPhase", 0));
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({
			rootPatch: "root patch",
			nestedPatches: [],
		});
		vi.spyOn(git.patch, "canApplyText").mockResolvedValue(true);
		const applyText = vi.spyOn(git.patch, "applyText").mockImplementation(async (_cwd, _patch, options) => {
			if (phase === "after_effect") {
				expect(options?.onEffectStart).toBeFunction();
				options?.onEffectStart?.();
			}
			throw new Error("simulated git apply failure");
		});
		const verifyRoot = vi.spyOn(worktreeModule, "verifyRootPatchesApplied").mockResolvedValue(true);
		const applyNested = vi.spyOn(worktreeModule, "applyNestedPatches").mockResolvedValue();

		const resultText = await runTask(await TaskTool.create(createSession()), [task("RootPatchPhase")]);

		expect(applyText).toHaveBeenCalledTimes(1);
		expect(verifyRoot).not.toHaveBeenCalled();
		expect(applyNested).not.toHaveBeenCalled();
		if (phase === "before_effect") {
			expect(resultText).toContain("Patches were not applied and must be handled manually.");
			expect(resultText).not.toContain("Patch application did not finish cleanly");
		} else {
			expect(resultText).toContain(
				"Patch application did not finish cleanly; changes may remain in the owner worktree. Inspect the worktree before retrying.",
			);
			expect(resultText).not.toContain("Patches were not applied and must be handled manually.");
		}
	});

	it("phase proof: reports uncertain root patch in safe receipt after post-effect failure and owner loss", async () => {
		mockIsolation();
		using rootA = TempDir.createSync("gjc-root-uncertain-lease-a-");
		using rootB = TempDir.createSync("gjc-root-uncertain-lease-b-");
		using agentRoot = TempDir.createSync("gjc-root-uncertain-lease-agent-");
		const owner = SessionManager.inMemory("/repo");
		const storeA = new ArtifactManager(rootA.path());
		const storeB = new ArtifactManager(rootB.path());
		owner.adoptArtifactManager(storeA);
		let artifactsDir = rootA.path();
		const session = createOwnedSession(owner, () => artifactsDir, agentRoot.path());
		const replaceStore = () => {
			artifactsDir = rootB.path();
			owner.adoptArtifactManager(storeB);
		};
		const sentinel = "SECRET_APPLY_FAILURE /tmp/private/repo artifact://partial-apply";
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("RootUncertainLease", 0));
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({
			rootPatch: "root patch",
			nestedPatches: [],
		});
		vi.spyOn(git.patch, "canApplyText").mockResolvedValue(true);
		const applyText = vi.spyOn(git.patch, "applyText").mockImplementation(async (_cwd, _patch, options) => {
			options?.onEffectStart?.();
			replaceStore();
			throw new Error(`simulated partial write: ${sentinel}`);
		});
		const verifyRoot = vi.spyOn(worktreeModule, "verifyRootPatchesApplied").mockResolvedValue(true);
		try {
			const resultText = await runTask(await TaskTool.create(session), [task("RootUncertainLease")]);

			expect(applyText).toHaveBeenCalledTimes(1);
			expect(verifyRoot).not.toHaveBeenCalled();
			expect(resultText).toContain("Tool session owner changed");
			expect(resultText).toContain("Safe error receipt:");
			expect(resultText).toContain(
				"Patch application did not finish cleanly; changes may remain in the owner worktree. Inspect the worktree before retrying.",
			);
			expect(resultText).not.toContain("Patches were not applied.");
			expect(resultText).not.toContain("SECRET_APPLY_FAILURE");
			expect(resultText).not.toContain("/tmp/private/repo");
			expect(resultText).not.toContain("artifact://partial-apply");
		} finally {
			owner.releaseArtifactManager(storeB);
			await owner.close();
		}
	});

	it("delivery proof: surfaces published branch coordinates despite temporary worktree cleanup failure", async () => {
		mockIsolation();
		const branchName = "gjc/task/BranchWorktreeCleanup";
		const commitSha = "e".repeat(40);
		vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(makeResult("BranchWorktreeCleanup", 0));
		vi.spyOn(worktreeModule, "commitToBranch").mockResolvedValue({
			branchName,
			commitSha,
			nestedPatches: [],
			cleanupFailure: "temporary worktree cleanup failed",
		});
		vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({ rootPatch: "", nestedPatches: [] });
		vi.spyOn(worktreeModule, "mergeTaskBranches").mockResolvedValue({ merged: [branchName], failed: [] });
		vi.spyOn(worktreeModule, "cleanupTaskBranches").mockResolvedValue({ removed: [branchName], preserved: [] });

		const resultText = await runTask(await TaskTool.create(createSession("branch")), [task("BranchWorktreeCleanup")]);

		expect(resultText).toContain("Merged 1 branch: gjc/task/BranchWorktreeCleanup");
		expect(resultText).toContain(
			"Temporary task branch worktree cleanup failed after branch publication for: 0-BranchWorktreeCleanup.",
		);
		expect(resultText).toContain(
			"<untrusted-content>\n0-BranchWorktreeCleanup: temporary worktree cleanup failed\n</untrusted-content>",
		);
		expect(resultText).toContain("changes persisted to the owner worktree");
	});
});
