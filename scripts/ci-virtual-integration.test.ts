import { afterEach, describe, expect, test } from "bun:test";
import { $ } from "bun";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	assertVirtualIntegrationInputs,
	buildVirtualIntegrationEvidence,
	canonicalVirtualIntegrationEvidence,
	canonicalVirtualIntegrationEvidence as canonical,
	createVirtualMergeWorktree,
	materializeVirtualMerge,
	removeVirtualMergeWorktree,
	parseCanonicalVirtualIntegrationEvidence,
	parseGreenDevRuns,
	runCanaries,
	selectAuthorityBase,
	selectAuthorityBasePaged,
	validateVirtualIntegration,
	type GreenDevRun,
	type VirtualIntegrationInputs,
} from "./ci-virtual-integration";

const HEAD_SHA = "a".repeat(40);
const BASE_SHA = "b".repeat(40);
const MERGE_TREE_SHA = "c".repeat(40);

function validInputs(overrides: Partial<VirtualIntegrationInputs> = {}): VirtualIntegrationInputs {
	return {
		headSha: HEAD_SHA,
		baseSha: BASE_SHA,
		mergeBaseSha: BASE_SHA,
		planBases: [BASE_SHA],
		baseRunId: "12345",
		baseConclusion: "success",
		checkedOutHead: HEAD_SHA,
		baseReachable: true,
		...overrides,
	};
}

describe("virtual integration inputs", () => {
	test("rejects a stale head", () => {
		expect(() => assertVirtualIntegrationInputs(validInputs({ checkedOutHead: "d".repeat(40) }))).toThrow(/stale head/);
	});

	test("rejects a stale base", () => {
		expect(() => assertVirtualIntegrationInputs(validInputs({ baseReachable: false }))).toThrow(/stale base/);
	});

	test.each(["failure", "cancelled", ""])("rejects a non-green base run: %s", baseConclusion => {
		expect(() => assertVirtualIntegrationInputs(validInputs({ baseConclusion }))).toThrow(/base run not terminal-green/);
	});

	test("rejects a disagreeing base override and accepts a matching override", () => {
		expect(() => assertVirtualIntegrationInputs(validInputs({ baseShaOverride: HEAD_SHA }))).toThrow(/base override mismatch/);
		expect(() => assertVirtualIntegrationInputs(validInputs({ baseShaOverride: BASE_SHA }))).not.toThrow();
	});

	test("rejects malformed head SHAs", () => {
		for (const headSha of ["a".repeat(39), "g".repeat(40), ""]) {
			expect(() => assertVirtualIntegrationInputs(validInputs({ headSha, checkedOutHead: headSha }))).toThrow(/malformed head SHA/);
		}
	});

	test("rejects malformed base SHAs", () => {
		for (const baseSha of ["b".repeat(39), "g".repeat(40), ""]) {
			expect(() => assertVirtualIntegrationInputs(validInputs({ baseSha }))).toThrow(/malformed base SHA/);
		}
	});

	test("accepts a fully valid input set", () => {
		expect(() => assertVirtualIntegrationInputs(validInputs())).not.toThrow();
	});
});

describe("virtual integration evidence", () => {
	test("keeps virtual merge identity stable in canonical bytes", () => {
		const inputs = validInputs();
		const first = canonicalVirtualIntegrationEvidence(buildVirtualIntegrationEvidence(inputs, MERGE_TREE_SHA, ["test:one"]));
		const second = canonicalVirtualIntegrationEvidence(buildVirtualIntegrationEvidence(inputs, MERGE_TREE_SHA, ["test:one"]));
		const differentMerge = canonicalVirtualIntegrationEvidence(buildVirtualIntegrationEvidence(inputs, "d".repeat(40), ["test:one"]));
		expect(first).toBe(second);
		expect(first).not.toBe(differentMerge);
	});

	test("round-trips canonical evidence and rejects reordered or extra fields", () => {
		const evidence = buildVirtualIntegrationEvidence(validInputs(), MERGE_TREE_SHA, ["test:one", "test:two"]);
		const canonical = canonicalVirtualIntegrationEvidence(evidence);
		expect(canonical.endsWith("\n")).toBe(true);
		expect(parseCanonicalVirtualIntegrationEvidence(canonical)).toEqual(evidence);

		const reordered = `${JSON.stringify({
			subject: evidence.subject,
			schemaVersion: evidence.schemaVersion,
			headSha: evidence.headSha,
			baseSha: evidence.baseSha,
			mergeBaseSha: evidence.mergeBaseSha,
			baseRunId: evidence.baseRunId,
			mergeTreeSha: evidence.mergeTreeSha,
			canaryTasks: evidence.canaryTasks,
		})}\n`;
		expect(() => parseCanonicalVirtualIntegrationEvidence(reordered)).toThrow(/non-canonical evidence bytes/);

		const extra = `${JSON.stringify({ ...evidence, extra: true })}\n`;
		expect(() => parseCanonicalVirtualIntegrationEvidence(extra)).toThrow(/malformed evidence/);
	});
});

describe("authority base selection", () => {
	const GREEN_A = "a".repeat(40);
	const GREEN_B = "b".repeat(40);
	const GREEN_UNREACHABLE = "e".repeat(40);

	function greenRun(headSha: string, databaseId: number): GreenDevRun {
		return { headSha, databaseId, conclusion: "success" };
	}

	test("parses the GitHub workflow-runs API shape", () => {
		expect(
			parseGreenDevRuns({
				workflow_runs: [{ head_sha: GREEN_A, id: 100, conclusion: "success" }],
			}),
		).toEqual([greenRun(GREEN_A, 100)]);
	});

	test("selects the newest reachable terminal-green dev push", () => {
		// newest-first: GREEN_A is newer and reachable
		const runs = [greenRun(GREEN_A, 100), greenRun(GREEN_B, 99)];
		const ancestors = new Set([GREEN_A, GREEN_B]);
		const selected = selectAuthorityBase(runs, ancestors);
		expect(selected.baseSha).toBe(GREEN_A);
		expect(selected.baseRunId).toBe("100");
		expect(selected.baseConclusion).toBe("success");
	});

	test("skips a newer green run that is not an ancestor of the head", () => {
		// GREEN_A is newer but NOT reachable; GREEN_B is the next reachable one
		const runs = [greenRun(GREEN_UNREACHABLE, 100), greenRun(GREEN_B, 99)];
		const ancestors = new Set([GREEN_B]);
		const selected = selectAuthorityBase(runs, ancestors);
		expect(selected.baseSha).toBe(GREEN_B);
	});

	test("fails closed when no green run is a reachable ancestor", () => {
		const runs = [greenRun(GREEN_UNREACHABLE, 100)];
		const ancestors = new Set([GREEN_A]);
		expect(() => selectAuthorityBase(runs, ancestors)).toThrow(/no reachable terminal-green/);
	});

	test("fails closed when the green run list is empty", () => {
		expect(() => selectAuthorityBase([], new Set([GREEN_A]))).toThrow(/no reachable terminal-green/);
	});

	test("rejects a red current event base in favor of a reachable green one", () => {
		// Simulates the PR #4071 scenario: the event base d62b7a4 had a failed
		// Dev CI run, but an older reachable green push exists. The selector
		// must pick the green push, not fail on the red event base.
		const runs = [greenRun(GREEN_A, 200), greenRun(GREEN_B, 100)];
		const ancestors = new Set([GREEN_A, GREEN_B]);
		const selected = selectAuthorityBase(runs, ancestors);
		expect(selected.baseSha).toBe(GREEN_A);
		expect(selected.baseConclusion).toBe("success");
	});

	test("ignores non-success conclusions even when reachable", () => {
		const failedRun: GreenDevRun = { headSha: GREEN_A, databaseId: 50, conclusion: "failure" };
		const goodRun = greenRun(GREEN_B, 49);
		const ancestors = new Set([GREEN_A, GREEN_B]);
		const selected = selectAuthorityBase([failedRun, goodRun], ancestors);
		expect(selected.baseSha).toBe(GREEN_B);
	});

	test("ignores malformed SHAs and non-integer run ids in the green list", () => {
		const malformed: GreenDevRun = { headSha: "short", databaseId: 200, conclusion: "success" };
		const valid = greenRun(GREEN_B, 49);
		const ancestors = new Set([GREEN_B]);
		const selected = selectAuthorityBase([malformed, valid], ancestors);
		expect(selected.baseSha).toBe(GREEN_B);
	});
});

describe("authority base selection pagination", () => {
	const PAGE_SIZE = 100;
	const SEARCH_PAGES = 10;

	function shaFor(n: number): string {
		return n.toString(16).padStart(40, "0");
	}

	function runAt(n: number): Record<string, unknown> {
		return { head_sha: shaFor(n), id: 10000 + n, conclusion: "success" };
	}

	function pagePayload(start: number, count: number): { workflow_runs: Array<Record<string, unknown>>; total_count: number } {
		return {
			total_count: count,
			workflow_runs: Array.from({ length: count }, (_, i) => runAt(start + i)),
		};
	}

	test("finds an eligible reachable green run on page two", async () => {
		const target = shaFor(10000);
		const requested: number[] = [];
		const result = await selectAuthorityBasePaged(async page => {
			requested.push(page);
			if (page === 1) return pagePayload(1, PAGE_SIZE);
			if (page === 2) {
				return {
					total_count: 1,
					workflow_runs: [{ head_sha: target, id: 777, conclusion: "success" }],
				};
			}
			throw new Error(`unexpected page ${page}`);
		}, new Set([target]));
		expect(requested).toEqual([1, 2]);
		expect(result).toEqual({ baseSha: target, baseRunId: "777", baseConclusion: "success" });
	});

	test("stops after one request when page one has a reachable green run", async () => {
		const target = shaFor(42);
		let calls = 0;
		const result = await selectAuthorityBasePaged(async page => {
			calls++;
			if (page !== 1) throw new Error(`unexpected page ${page}`);
			return {
				total_count: PAGE_SIZE,
				workflow_runs: [
					runAt(999),
					{ head_sha: target, id: 2, conclusion: "success" },
					...Array.from({ length: PAGE_SIZE - 2 }, (_, i) => runAt(1000 + i)),
				],
			};
		}, new Set([target]));
		expect(calls).toBe(1);
		expect(result.baseSha).toBe(target);
		expect(result.baseRunId).toBe("2");
	});

	test("fails closed after a short or empty exhausted page", async () => {
		const shortCalls: number[] = [];
		await expect(
			selectAuthorityBasePaged(async page => {
				shortCalls.push(page);
				return pagePayload(1, 3);
			}, new Set([shaFor(5)])),
		).rejects.toThrow(/no reachable terminal-green/);
		expect(shortCalls).toEqual([1]);

		const emptyCalls: number[] = [];
		await expect(
			selectAuthorityBasePaged(async page => {
				emptyCalls.push(page);
				return { workflow_runs: [] };
			}, new Set([shaFor(1)])),
		).rejects.toThrow(/no reachable terminal-green/);
		expect(emptyCalls).toEqual([1]);
	});

	test("pages beyond the 1,000-run filtered search window when needed", async () => {
		const target = shaFor(5000);
		const requested: number[] = [];
		const result = await selectAuthorityBasePaged(async page => {
			requested.push(page);
			if (page <= SEARCH_PAGES) return pagePayload(100000 + (page - 1) * PAGE_SIZE, PAGE_SIZE);
			if (page === SEARCH_PAGES + 1) {
				return { total_count: 1, workflow_runs: [{ head_sha: target, id: 888, conclusion: "success" }] };
			}
			throw new Error(`unexpected page ${page}`);
		}, new Set([target]));
		expect(requested).toEqual(Array.from({ length: SEARCH_PAGES + 1 }, (_, i) => i + 1));
		expect(result).toEqual({ baseSha: target, baseRunId: "888", baseConclusion: "success" });
	});

	test("finds a reachable green run older than 1,000 successful runs by commit lookup", async () => {
		const target = shaFor(5000);
		const requestedPages: number[] = [];
		const requestedCommits: string[] = [];
		const result = await selectAuthorityBasePaged(
			async page => {
				requestedPages.push(page);
				if (page > SEARCH_PAGES) throw new Error(`unexpected page ${page}`);
				return pagePayload(100000 + (page - 1) * PAGE_SIZE, PAGE_SIZE);
			},
			new Set([shaFor(4000), target, shaFor(3000)]),
			{
				candidateCommits: async () => [shaFor(4000), target, shaFor(3000)],
				fetchCommitRuns: async headSha => {
					requestedCommits.push(headSha);
					if (headSha === target) {
						return { workflow_runs: [{ head_sha: target, id: 999, conclusion: "success" }] };
					}
					return { workflow_runs: [] };
				},
			},
		);
		expect(requestedPages).toEqual(Array.from({ length: SEARCH_PAGES }, (_, i) => i + 1));
		// Newest-first candidate order stops once the reachable green commit is found.
		expect(requestedCommits).toEqual([shaFor(4000), target]);
		expect(result).toEqual({ baseSha: target, baseRunId: "999", baseConclusion: "success" });
	});

	test("fails closed when commit-scoped lookup evidence is unavailable or malformed", async () => {
		const target = shaFor(5000);
		const fullPages = async (page: number) => pagePayload(100000 + (page - 1) * PAGE_SIZE, PAGE_SIZE);
		await expect(
			selectAuthorityBasePaged(fullPages, new Set([target]), {
				candidateCommits: async () => [target],
				fetchCommitRuns: async () => {
					throw new Error("virtual-integration-invalid: green dev run list unavailable");
				},
			}),
		).rejects.toThrow(/green dev run list unavailable/);
		await expect(
			selectAuthorityBasePaged(fullPages, new Set([target]), {
				candidateCommits: async () => [target],
				fetchCommitRuns: async () => ({ workflow_runs: "not-an-array" }),
			}),
		).rejects.toThrow(/green dev run list malformed/);
	});

	test("commit-scoped lookup skips non-ancestors and mismatched evidence", async () => {
		const unrelated = shaFor(5000);
		const ancestor = shaFor(6000);
		const requestedCommits: string[] = [];
		await expect(
			selectAuthorityBasePaged(
				async page => pagePayload(100000 + (page - 1) * PAGE_SIZE, PAGE_SIZE),
				new Set([ancestor]),
				{
					candidateCommits: async () => [unrelated, ancestor],
					fetchCommitRuns: async headSha => {
						requestedCommits.push(headSha);
						return { workflow_runs: [{ head_sha: shaFor(7000), id: 10, conclusion: "success" }] };
					},
				},
			),
		).rejects.toThrow(/no reachable terminal-green/);
		expect(requestedCommits).toEqual([ancestor]);
	});

	test("rejects unavailable and malformed run list evidence", async () => {
		await expect(
			selectAuthorityBasePaged(async () => {
				throw new Error("virtual-integration-invalid: green dev run list unavailable");
			}, new Set([shaFor(1)])),
		).rejects.toThrow(/green dev run list unavailable/);

		const requested: number[] = [];
		await expect(
			selectAuthorityBasePaged(async page => {
				requested.push(page);
				return { workflow_runs: "not-an-array" };
			}, new Set([shaFor(1)])),
		).rejects.toThrow(/green dev run list malformed/);
		expect(requested).toEqual([1]);
	});

	test("rejects unrelated green evidence on later pages without falling back", async () => {
		const requested: number[] = [];
		await expect(
			selectAuthorityBasePaged(async page => {
				requested.push(page);
				if (page === 1) return pagePayload(1000, PAGE_SIZE);
				return { workflow_runs: [{ head_sha: shaFor(9999), id: 99, conclusion: "success" }] };
			}, new Set([shaFor(50)])),
		).rejects.toThrow(/no reachable terminal-green/);
		expect(requested).toEqual([1, 2]);
	});
});

// Real git-fixture coverage for the orchestration itself. The unit tests above
// only exercise serialization; these prove the merge is actually materialized
// and that tampered evidence cannot smuggle an empty canary set past the gate.
describe("virtual integration orchestration (git fixtures)", () => {
	const roots: string[] = [];

	afterEach(async () => {
		for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
	});

	async function git(cwd: string, args: readonly string[]): Promise<string> {
		const result = await $`git -c user.email=ci@example.com -c user.name=CI ${args}`.cwd(cwd).quiet().nothrow();
		if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
		return result.stdout.toString().trim();
	}

	async function fixture(changed = "packages/coding-agent/src/session/session-manager.ts") {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vi-fixture-"));
		roots.push(dir);
		await git(dir, ["init", "-q", "-b", "main"]);
		await fs.writeFile(path.join(dir, "seed.txt"), "seed\n");
		await git(dir, ["add", "-A"]);
		await git(dir, ["commit", "-qm", "base"]);
		const baseSha = await git(dir, ["rev-parse", "HEAD"]);
		await git(dir, ["update-ref", "refs/remotes/origin/ci-virtual-base", baseSha]);
		await git(dir, ["update-ref", "refs/remotes/origin/ci-virtual-dev", baseSha]);
		await Bun.write(path.join(dir, changed), "export const x = 1;\n");
		await git(dir, ["add", "-A"]);
		await git(dir, ["commit", "-qm", "head"]);
		const headSha = await git(dir, ["rev-parse", "HEAD"]);
		const scratch = path.join(dir, ".probe-merge");
		const mergeTreeSha = await createVirtualMergeWorktree(baseSha, headSha, scratch, dir);
		await removeVirtualMergeWorktree(scratch, dir);
		const env = {
			GITHUB_EVENT_NAME: "pull_request",
			GITHUB_OUTPUT: path.join(dir, "outputs"),
			CI_VI_HEAD_SHA: headSha,
			CI_VI_BASE_SHA: baseSha,
			CI_VI_BASE_RUN_ID: "424242",
			CI_VI_BASE_CONCLUSION: "success",
			CI_VI_MERGE_BASE_SHA: baseSha,
			CI_VI_PLAN_BASE_SHA: baseSha,
			CI_VI_TARGET_BASE_SHA: baseSha,
		};
		return { dir, baseSha, headSha, mergeTreeSha, env };
	}

	function evidenceFor(f: { baseSha: string; headSha: string; mergeTreeSha: string }, canaryTasks: readonly string[]) {
		return canonical({
			schemaVersion: 2,
			mergeBaseSha: f.baseSha,
			subject: "ci-virtual-integration",
			headSha: f.headSha,
			baseSha: f.baseSha,
			baseRunId: "424242",
			mergeTreeSha: f.mergeTreeSha,
			canaryTasks: [...canaryTasks],
		});
	}

	async function advanceDev(dir: string, base: string, file: string, content = "dev\n") {
		await git(dir, ["checkout", "--detach", base]);
		await Bun.write(path.join(dir, file), content);
		await git(dir, ["add", "-A"]);
		await git(dir, ["commit", "-qm", "advance dev"]);
		const sha = await git(dir, ["rev-parse", "HEAD"]);
		await git(dir, ["update-ref", "refs/remotes/origin/ci-virtual-dev", sha]);
		await git(dir, ["checkout", "main"]);
		return sha;
	}

	test("blocks non-risk conflicts even though the green ancestor merges cleanly", async () => {
		const { dir, env, baseSha } = await fixture("seed.txt");
		env.CI_VI_MERGE_BASE_SHA = await advanceDev(dir, baseSha, "seed.txt");
		await expect(validateVirtualIntegration(dir, env)).rejects.toThrow(/merge conflicts/);
		expect(await Bun.file(env.GITHUB_OUTPUT).exists()).toBe(false);
	});

	test("dev-only risk changes enter the tree but not the PR canaries", async () => {
		const { dir, env, baseSha, mergeTreeSha } = await fixture("notes.txt");
		env.CI_VI_MERGE_BASE_SHA = await advanceDev(dir, baseSha, "packages/coding-agent/src/session/dev.ts");
		await validateVirtualIntegration(dir, env);
		const evidence = parseCanonicalVirtualIntegrationEvidence(await Bun.file(path.join(dir, ".ci-virtual-integration.json")).text());
		expect(evidence.baseSha).toBe(baseSha);
		expect(evidence.mergeBaseSha).toBe(env.CI_VI_MERGE_BASE_SHA);
		expect(evidence.mergeTreeSha).not.toBe(mergeTreeSha);
		expect(await Bun.file(env.GITHUB_OUTPUT).text()).toBe(`has_canaries=false\nmerge_tree_sha=${evidence.mergeTreeSha}\nreuse_native=true\n`);
		await runCanaries({ repoDir: dir, env });
		await git(dir, ["update-ref", "refs/remotes/origin/ci-virtual-dev", baseSha]);
		await expect(runCanaries({ repoDir: dir, env })).rejects.toThrow(/stale dev snapshot/);
	});

	test("keeps target-only risk when dev independently applied the same change, and rejects changed native inputs", async () => {
		const { dir, env, headSha, baseSha } = await fixture();
		const same = await advanceDev(dir, baseSha, "packages/coding-agent/src/session/session-manager.ts", "export const x = 1;\n");
		env.CI_VI_MERGE_BASE_SHA = await advanceDev(dir, same, "crates/example/src/lib.rs");
		env.CI_VI_PLAN_BASE_SHA = headSha;
		await validateVirtualIntegration(dir, env);
		const outputs = await Bun.file(env.GITHUB_OUTPUT).text();
		expect(outputs).toContain("has_canaries=true\n");
		expect(outputs).toContain("reuse_native=false\n");
		await runCanaries({
			repoDir: dir,
			env,
			prepare: async cwd => { expect(await Bun.file(path.join(cwd, "crates/example/src/lib.rs")).text()).toBe("dev\n"); },
			runner: async () => 0,
		});
		env.CI_VI_TARGET_BASE_SHA = headSha;
		await expect(runCanaries({ repoDir: dir, env })).rejects.toThrow(/canary task set mismatch/);
	});

	test("rejects missing snapshot and plan inputs in both phases", async () => {
		const { dir, env } = await fixture();
		for (const key of ["CI_VI_MERGE_BASE_SHA", "CI_VI_PLAN_BASE_SHA", "CI_VI_TARGET_BASE_SHA"]) {
			const missing = { ...env, [key]: "" };
			await expect(validateVirtualIntegration(dir, missing)).rejects.toThrow(`missing ${key}`);
			await expect(runCanaries({ repoDir: dir, env: missing })).rejects.toThrow(`missing ${key}`);
		}
	});

	test("requires green authority in both histories and dispatch merges only against green", async () => {
		const { dir, env, headSha, baseSha } = await fixture();
		await git(dir, ["update-ref", "refs/remotes/origin/ci-virtual-base", headSha]);
		await expect(validateVirtualIntegration(dir, { ...env, CI_VI_BASE_SHA: headSha })).rejects.toThrow(/not an ancestor/);
		await git(dir, ["update-ref", "refs/remotes/origin/ci-virtual-base", baseSha]);
		env.GITHUB_EVENT_NAME = "workflow_dispatch";
		await expect(validateVirtualIntegration(dir, { ...env, CI_VI_MERGE_BASE_SHA: headSha })).rejects.toThrow(/dispatch must merge/);
		await validateVirtualIntegration(dir, { ...env, CI_VI_BASE_SHA_OVERRIDE: baseSha });
		expect(await Bun.file(env.GITHUB_OUTPUT).text()).toContain("has_canaries=true\n");
	});

	test("materializes a worktree whose tree id equals the recorded merge identity", async () => {
		const f = await fixture();
		const target = path.join(f.dir, "merged-ok");
		await materializeVirtualMerge(f.mergeTreeSha, target, { baseSha: f.baseSha, headSha: f.headSha, repoDir: f.dir });
		const tree = await git(target, ["rev-parse", "HEAD^{tree}"]);
		expect(tree).toBe(f.mergeTreeSha);
	});

	test("rejects a merge identity that does not match the materialized tree", async () => {
		const f = await fixture();
		const bogus = "0".repeat(40);
		await expect(
			materializeVirtualMerge(bogus, path.join(f.dir, "merged-bad"), {
				baseSha: f.baseSha,
				headSha: f.headSha,
				repoDir: f.dir,
			}),
		).rejects.toThrow(/merge materialization/);
	});

	test("fails closed when evidence claims an empty canary set", async () => {
		const f = await fixture();
		await fs.writeFile(path.join(f.dir, ".ci-virtual-integration.json"), evidenceFor(f, []));
		await expect(runCanaries({ repoDir: f.dir, env: f.env, runner: async () => 0 })).rejects.toThrow(/canary task set mismatch/);
	});

	test("fails closed when evidence binds a different head", async () => {
		const f = await fixture();
		const wrongHead = { ...f, headSha: f.baseSha };
		await fs.writeFile(path.join(f.dir, ".ci-virtual-integration.json"), evidenceFor(wrongHead, []));
		await expect(runCanaries({ repoDir: f.dir, env: f.env, runner: async () => 0 })).rejects.toThrow(/evidence binding mismatch/);
	});

	test("runs the re-derived canary set inside the merged worktree", async () => {
		const f = await fixture();
		const expected = ["packages/coding-agent/test/notifications-live-stream.test.ts", "packages/coding-agent/test/session-manager-resident-cache.test.ts"];
		await fs.writeFile(path.join(f.dir, ".ci-virtual-integration.json"), evidenceFor(f, expected));
		const seen: Array<{ testPath: string; cwd: string }> = [];
		await runCanaries({
			repoDir: f.dir,
			env: f.env,
			prepare: async cwd => {
				expect(cwd).not.toBe(f.dir);
			},

			runner: async (testPath, cwd) => {
				seen.push({ testPath, cwd });
				return 0;
			},
		});
		expect(seen.map(entry => entry.testPath)).toEqual(expected.map(name => `./${name}`));
		// Every canary must run against the materialized merge, not the PR head.
		for (const entry of seen) expect(entry.cwd).not.toBe(f.dir);
	});

	test("propagates a failing canary as a non-zero failure", async () => {
		const f = await fixture();
		const expected = ["packages/coding-agent/test/notifications-live-stream.test.ts", "packages/coding-agent/test/session-manager-resident-cache.test.ts"];
		await fs.writeFile(path.join(f.dir, ".ci-virtual-integration.json"), evidenceFor(f, expected));
		await expect(runCanaries({ repoDir: f.dir, env: f.env, prepare: async () => {}, runner: async () => 1 })).rejects.toThrow(/canary failed/);
	});
});
