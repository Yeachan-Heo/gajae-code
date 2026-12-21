import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	captureRecoverablePatchBaseline,
	collectRecoverablePatch,
	disposeRecoverablePatchBaseline,
} from "../src/session/recoverable-patch";

const dirs: string[] = [];

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

function tempDir(prefix: string): string {
	const dir = mkdtempSync(path.join(os.tmpdir(), `gjc-recoverable-${prefix}-`));
	dirs.push(dir);
	return dir;
}

function initRepo(): string {
	const repo = tempDir("repo");
	git(repo, ["init", "-q"]);
	git(repo, ["config", "user.email", "test@example.com"]);
	git(repo, ["config", "user.name", "test"]);
	writeFileSync(path.join(repo, "tracked.txt"), "line-1\n");
	git(repo, ["add", "."]);
	git(repo, ["commit", "-qm", "init"]);
	return repo;
}

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("recoverable patch after an exhausted rate-limit exit", () => {
	test("captures this run's edits and a new file without pre-existing user changes", () => {
		const repo = initRepo();
		// Pre-existing user work that must never appear in the recovered patch.
		writeFileSync(path.join(repo, "tracked.txt"), "line-1\npre-existing\n");
		writeFileSync(path.join(repo, "scratch.txt"), "pre-existing scratch\n");

		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			// The run's own edits.
			writeFileSync(path.join(repo, "tracked.txt"), "line-1\npre-existing\nrun-edit\n");
			writeFileSync(path.join(repo, "new-file.txt"), "created by the run\n");

			const result = collectRecoverablePatch(baseline);
			expect(result.status).toBe("patch");
			if (result.status !== "patch") return;
			expect(result.files.sort()).toEqual(["new-file.txt", "tracked.txt"]);
			expect(result.patch).toContain("+run-edit");
			expect(result.patch).toContain("+created by the run");
			expect(result.patch).not.toContain("+pre-existing");
			expect(result.patch).not.toContain("scratch.txt");

			// Apply the recovered patch to a copy of the run's starting baseline.
			const replay = tempDir("replay");
			git(path.dirname(repo), ["clone", "-q", repo, replay]);
			writeFileSync(path.join(replay, "tracked.txt"), "line-1\npre-existing\n");
			const patchFile = path.join(tempDir("patch"), "run.patch");
			writeFileSync(patchFile, result.patch);
			git(replay, ["apply", patchFile]);

			expect(readFileSync(path.join(replay, "tracked.txt"), "utf8")).toBe("line-1\npre-existing\nrun-edit\n");
			expect(readFileSync(path.join(replay, "new-file.txt"), "utf8")).toBe("created by the run\n");
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test("reports no net change when the run reverts to its baseline", () => {
		const repo = initRepo();
		writeFileSync(path.join(repo, "tracked.txt"), "line-1\npre-existing\n");
		const baseline = captureRecoverablePatchBaseline(repo);
		try {
			writeFileSync(path.join(repo, "tracked.txt"), "line-1\npre-existing\nrun-edit\n");
			// A deliberate reversion to the starting state is not a change.
			writeFileSync(path.join(repo, "tracked.txt"), "line-1\npre-existing\n");
			expect(collectRecoverablePatch(baseline)).toEqual({ status: "empty" });
		} finally {
			disposeRecoverablePatchBaseline(baseline);
		}
	});

	test("distinguishes collection failure from an empty diff", () => {
		const repo = initRepo();
		writeFileSync(path.join(repo, "tracked.txt"), "line-1\nrun-edit\n");
		const baseline = captureRecoverablePatchBaseline(repo);
		const broken = { ...baseline, baselineRef: "0000000000000000000000000000000000000000" };
		const result = collectRecoverablePatch(broken);
		expect(result.status).toBe("collection-failed");
		if (result.status === "collection-failed") expect(result.error.length).toBeGreaterThan(0);
		disposeRecoverablePatchBaseline(baseline);
	});

	test("reports unavailable outside a git work tree instead of an empty patch", () => {
		const workspace = tempDir("plain");
		const baseline = captureRecoverablePatchBaseline(workspace);
		expect(collectRecoverablePatch(baseline)).toEqual({
			status: "unavailable",
			reason: "workspace is not a git work tree with a baseline commit",
		});
	});
});

test("a clean baseline does not require stash objects and still captures tracked edits", () => {
	const repo = initRepo();
	const baseline = captureRecoverablePatchBaseline(repo);
	try {
		mkdirSync(path.join(repo, "nested"));
		writeFileSync(path.join(repo, "nested", "added.txt"), "added\n");
		const result = collectRecoverablePatch(baseline);
		expect(result.status).toBe("patch");
		if (result.status === "patch") expect(result.files).toEqual(["nested/added.txt"]);
	} finally {
		disposeRecoverablePatchBaseline(baseline);
	}
});
