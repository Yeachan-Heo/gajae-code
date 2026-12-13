import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import Launch, { persistCoordinatorLaunchFailure } from "@gajae-code/coding-agent/commands/launch";
import * as launchWorktree from "@gajae-code/coding-agent/gjc-runtime/launch-worktree";
import {
	GJC_COORDINATOR_SESSION_ID_ENV,
	GJC_COORDINATOR_SESSION_STATE_FILE_ENV,
	GJC_TMUX_OWNER_GENERATION_ENV,
} from "@gajae-code/coding-agent/gjc-runtime/session-state-sidecar";
import { CONFINE_UNSUPPORTED_PLATFORM_ERROR } from "@gajae-code/coding-agent/main";
import { TempDir } from "@gajae-code/utils";
import { $ } from "bun";

describe("persistCoordinatorLaunchFailure", () => {
	it("persists the exact managed owner generation without normalizing it", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-launch-error-"));
		try {
			const stateFile = path.join(root, "runtime.json");
			const generation = "owner-generation-9c5542";
			await persistCoordinatorLaunchFailure(new Error("launch_failed: detail"), root, {
				[GJC_COORDINATOR_SESSION_STATE_FILE_ENV]: stateFile,
				[GJC_COORDINATOR_SESSION_ID_ENV]: "coordinator-123",
				[GJC_TMUX_OWNER_GENERATION_ENV]: generation,
			});
			const state = JSON.parse(await fs.readFile(stateFile, "utf8")) as Record<string, unknown>;
			expect(state.owner_generation).toBe(generation);
			await persistCoordinatorLaunchFailure(new Error("launch_failed"), root, {
				[GJC_COORDINATOR_SESSION_STATE_FILE_ENV]: stateFile,
				[GJC_COORDINATOR_SESSION_ID_ENV]: "coordinator-123",
			});
			const missing = JSON.parse(await fs.readFile(stateFile, "utf8")) as Record<string, unknown>;
			expect(Object.hasOwn(missing, "owner_generation")).toBe(true);
			expect(missing.owner_generation).toBeNull();
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});

describe("launch --confine on Windows", () => {
	it("refuses before planning or creating a launch worktree", async () => {
		await using root = await TempDir.create("@gjc-launch-confine-win32-");
		const repo = root.path();
		const git = (...args: string[]) =>
			$`git ${args}`
				.cwd(repo)
				.env({ ...process.env, GIT_CONFIG_NOSYSTEM: "1" })
				.quiet();
		await git("init", "-q", "-b", "main");
		await Bun.write(path.join(repo, ".gitignore"), "/.worktrees/\n");
		await git("add", ".gitignore");
		await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "init");
		const worktreesBefore = await git("worktree", "list", "--porcelain").text();

		const cwd = process.cwd();
		const exitCode = process.exitCode;
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		const originalWrite = process.stderr.write;
		const plan = vi.spyOn(launchWorktree, "planLaunchWorktree");
		let stderr = "";
		let launchExitCode: typeof process.exitCode;
		let planCalls: number;
		try {
			process.chdir(repo);
			Object.defineProperty(process, "platform", { value: "win32" });
			process.stderr.write = ((chunk: string | Uint8Array) => {
				stderr += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
				return true;
			}) as typeof process.stderr.write;
			await new Launch(["--confine", "--worktree", "demo"], {
				bin: "gjc",
				version: "0.0.0",
				commands: new Map(),
			}).run();
		} finally {
			process.stderr.write = originalWrite;
			if (platform) Object.defineProperty(process, "platform", platform);
			process.chdir(cwd);
			launchExitCode = process.exitCode;
			process.exitCode = exitCode ?? 0;
			planCalls = plan.mock.calls.length;
			plan.mockRestore();
		}
		expect(stderr).toBe(`${CONFINE_UNSUPPORTED_PLATFORM_ERROR}\n`);
		expect(launchExitCode).toBe(1);
		expect(planCalls).toBe(0);
		expect(await git("worktree", "list", "--porcelain").text()).toBe(worktreesBefore);
		expect(await fs.exists(path.join(repo, ".worktrees"))).toBe(false);
	});
});
