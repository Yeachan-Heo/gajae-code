import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@gajae-code/utils";
import { $ } from "bun";
import { parseLaunchWorktreeMode, planLaunchWorktree } from "../src/gjc-runtime/launch-worktree";
import {
	launchWorktreeReservationDirectoryForTest,
	reserveLaunchWorktree,
} from "../src/gjc-runtime/launch-worktree-reservation";

const cli = path.resolve(import.meta.dir, "../src/cli.ts");

function defaultWorktreePath(cwd: string, args: string[]): string {
	const previous = process.env.GJC_WORKTREE_DIR;
	delete process.env.GJC_WORKTREE_DIR;
	try {
		const plan = planLaunchWorktree(cwd, parseLaunchWorktreeMode(args).mode);
		if (!plan.enabled) throw new Error("Expected a worktree launch");
		return plan.worktreePath;
	} finally {
		if (previous !== undefined) process.env.GJC_WORKTREE_DIR = previous;
	}
}

async function launchFixture(root: TempDir, args: string[], bucket?: { ignoreRule: string } | { symlink: string }) {
	const cwd = root.join("repo");
	const agentDir = root.join("agent");
	const env = {
		PATH: process.env.PATH,
		HOME: root.join("home"),
		TMPDIR: root.join("tmp"),
		GJC_CODING_AGENT_DIR: agentDir,
		GIT_CONFIG_NOSYSTEM: "1",
	};
	for (const dir of [cwd, env.HOME, env.TMPDIR]) await fs.mkdir(dir);
	const git = (...args: string[]) => $`git ${args}`.cwd(cwd).env(env).quiet();
	await git("init", "-q", "-b", "main");
	if (bucket && "ignoreRule" in bucket) {
		await Bun.write(path.join(cwd, ".gitignore"), bucket.ignoreRule);
		await git("add", ".gitignore");
	} else if (bucket) {
		await fs.symlink(bucket.symlink, path.join(cwd, ".worktrees"), "dir");
		await git("add", ".worktrees");
	}
	await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "init");
	const worktrees = await git("worktree", "list", "--porcelain").text();
	const worktreePath = defaultWorktreePath(cwd, args);
	const lockDir = launchWorktreeReservationDirectoryForTest(agentDir, worktreePath);
	const crashSizes = () =>
		["gjc-crash.log", "gjc-crash-events.jsonl"].map(name => Bun.file(path.join(agentDir, name)).size);

	async function launch() {
		const stateFile = root.join(`${crypto.randomUUID()}.json`);
		const before = crashSizes();
		const child = Bun.spawnSync([process.execPath, cli, ...args], {
			cwd,
			env: { ...env, GJC_COORDINATOR_SESSION_STATE_FILE: stateFile },
			timeout: 15_000,
		});
		const stderr = child.stderr.toString();
		expect(child.exitCode, stderr).toBe(1);
		expect(child.stdout.toString()).toBe("");
		expect(await git("worktree", "list", "--porcelain").text()).toBe(worktrees);
		expect(await git("status", "--porcelain").text()).toBe("");
		return { stderr, stateFile, before, after: crashSizes() };
	}

	async function expectRefusal(): Promise<string> {
		const { stderr, stateFile, before, after } = await launch();
		expect(after, stderr).toEqual(before);
		expect(stderr).not.toMatch(/Uncaught Exception|crash recorded|^\s+at /m);
		expect(await Bun.file(stateFile).json()).toMatchObject({
			event: "launch_error",
			state: "errored",
			error: { message: stderr.trim() },
		});
		return stderr;
	}
	return { agentDir, worktreePath, lockDir, launch, expectRefusal };
}

describe("worktree launch refusals", () => {
	it("explains the missing ignore rule once and releases its reservation", async () => {
		await using root = await TempDir.create("@gjc-worktree-refusal-");
		const { lockDir, expectRefusal } = await launchFixture(root, ["--worktree", "demo"]);
		const stderr = await expectRefusal();
		expect(stderr).toStartWith("worktree_bucket_not_ignored");
		expect(stderr).toContain(JSON.stringify(root.join("repo", ".worktrees")));
		expect(stderr.match(/add \/\.worktrees.*\.gitignore/g)).toHaveLength(1);
		expect(await fs.exists(lockDir)).toBe(false);
	}, 30_000);

	it.skipIf(process.platform === "win32")(
		"preserves a fatal check-ignore diagnostic after a normal miss",
		async () => {
			await using root = await TempDir.create("@gjc-worktree-refusal-");
			// Git accepts the link itself but rejects the nested probe beyond it.
			const { lockDir, launch } = await launchFixture(root, ["-w", "demo"], { symlink: "." });
			const { stderr } = await launch();
			expect(stderr).toContain("[Uncaught Exception]");
			expect(stderr).toContain("beyond a symbolic link");
			expect(stderr).not.toContain("worktree_bucket_not_ignored");
			expect(await fs.exists(lockDir)).toBe(false);
		},
		30_000,
	);

	it("leaves the holder's reservation intact across repeated refusals", async () => {
		await using root = await TempDir.create("@gjc-worktree-refusal-");
		const { agentDir, worktreePath, lockDir, expectRefusal } = await launchFixture(root, ["-w", "taken"], {
			ignoreRule: "/.worktrees/\n",
		});
		const holder = await reserveLaunchWorktree(agentDir, worktreePath);
		if (!holder) throw new Error("Expected to reserve the test worktree");
		try {
			const info = path.join(lockDir, "info");
			const owner = await Bun.file(info).text();
			for (let attempt = 0; attempt < 2; attempt++) {
				const stderr = await expectRefusal();
				expect(stderr).toStartWith(`worktree_in_use:${worktreePath}`);
				expect(stderr.match(/gjc --worktree <name>.*stop that session/g)).toHaveLength(1);
				expect(await Bun.file(info).text()).toBe(owner);
			}
		} finally {
			await holder.release();
		}
	}, 30_000);

	it("still reports a filesystem failure even when the path contains a refusal code", async () => {
		await using root = await TempDir.create("@gjc-worktree_in_use-");
		const { lockDir, launch } = await launchFixture(root, ["-w", "other"]);
		await Bun.write(path.dirname(lockDir), "file blocking the reservation directory");
		const { stderr, before, after } = await launch();
		expect(stderr).toContain("[Uncaught Exception]");
		expect(stderr).toMatch(/EEXIST|ENOTDIR/);
		expect(after[0]).toBeGreaterThan(before[0]);
		expect(after[1]).toBeGreaterThan(before[1]);
	}, 30_000);
});
