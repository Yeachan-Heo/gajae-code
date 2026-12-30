#!/usr/bin/env bun

import { $ } from "bun";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { selectCanaryTests } from "./ci-risk-canary-manifest";

// A dispatch runs the workflow revision's validator outside the candidate checkout.
const repoRoot = Bun.env.GITHUB_EVENT_NAME === "workflow_dispatch" ? process.cwd() : path.join(import.meta.dir, "..");
const SOURCE_SHA = /^[a-f0-9]{40}$/;

export interface VirtualIntegrationInputs {
	readonly headSha: string;
	readonly baseSha: string;
	readonly mergeBaseSha: string;
	readonly planBases: readonly string[];
	readonly baseShaOverride?: string;
	readonly baseRunId: string;
	readonly baseConclusion: string;
	readonly checkedOutHead: string;
	readonly baseReachable: boolean;
}

export interface GreenDevRun {
	readonly headSha: string;
	readonly databaseId: number;
	readonly conclusion: string;
}

export interface AuthorityBase {
	readonly baseSha: string;
	readonly baseRunId: string;
	readonly baseConclusion: string;
}

export const GREEN_DEV_RUNS_PER_PAGE = 100;
// GitHub caps filtered Actions run searches (branch/event/status/...) at 1,000
// results. Once that window is exhausted, selection queries candidate commits
// directly by head_sha so an older reachable green push is still found.
export const GREEN_DEV_RUNS_SEARCH_LIMIT = 1000;

export interface VirtualIntegrationEvidence {
	readonly schemaVersion: 2;
	readonly mergeBaseSha: string;
	readonly subject: "ci-virtual-integration";
	readonly headSha: string;
	readonly baseSha: string;
	readonly baseRunId: string;
	readonly mergeTreeSha: string;
	readonly canaryTasks: readonly string[];
}

function canonicalEvidence(value: object): string {
	return `${JSON.stringify(value)}\n`;
}

export function virtualIntegrationError(reason: string): Error {
	return new Error(`virtual-integration-invalid: ${reason}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): void {
	const actual = Object.keys(value);
	if (actual.length !== keys.length || actual.some(key => !keys.includes(key))) throw virtualIntegrationError("malformed evidence");
}

export function parseGreenDevRuns(value: unknown): GreenDevRun[] {
	if (!isRecord(value) || !Array.isArray(value.workflow_runs) || !value.workflow_runs.every(run => isRecord(run))) {
		throw virtualIntegrationError("green dev run list malformed");
	}
	return value.workflow_runs.map(run => ({
		headSha: String(run.head_sha ?? ""),
		databaseId: Number(run.id),
		conclusion: String(run.conclusion ?? ""),
	}));
}

type Environment = Readonly<Record<string, string | undefined>>;

function requiredEnv(name: string, env: Environment = Bun.env): string {
	const value = env[name]?.trim();
	if (!value) throw virtualIntegrationError(`missing ${name}`);
	return value;
}

function firstReachableGreenRun(
	greenRuns: readonly GreenDevRun[],
	ancestorsOfHead: ReadonlySet<string>,
): GreenDevRun | undefined {
	for (const run of greenRuns) {
		if (
			run?.conclusion === "success" &&
			typeof run.headSha === "string" &&
			SOURCE_SHA.test(run.headSha) &&
			Number.isInteger(run.databaseId) &&
			ancestorsOfHead.has(run.headSha)
		) {
			return run;
		}
	}
	return undefined;
}

function authorityBaseFromRun(run: GreenDevRun): AuthorityBase {
	return {
		baseSha: run.headSha,
		baseRunId: String(run.databaseId),
		baseConclusion: run.conclusion,
	};
}

/**
 * Select the newest terminal-green dev push in the candidate's history.
 * This authority is distinct from the fresh dev snapshot merged for PRs.
 *
 * Fail closed unless at least one green run is a reachable ancestor. This is
 * a pure function so the selection contract is fully unit-testable.
 */
export function selectAuthorityBase(greenRuns: readonly GreenDevRun[], ancestorsOfHead: ReadonlySet<string>): AuthorityBase {
	if (!Array.isArray(greenRuns)) throw virtualIntegrationError("green run list unavailable");
	const run = firstReachableGreenRun(greenRuns, ancestorsOfHead);
	if (!run) throw virtualIntegrationError("no reachable terminal-green dev push for the candidate head");
	return authorityBaseFromRun(run);
}

export interface CommitRunLookup {
	readonly candidateCommits: () => Promise<readonly string[]>;
	readonly fetchCommitRuns: (headSha: string) => Promise<unknown>;
}

/**
 * Resolve the newest terminal-green dev run by querying candidate commits
 * directly with the workflow-runs `head_sha` filter. Candidate commits must be
 * ordered newest-first (for example, the first-parent history of dev filtered
 * to the candidate head's ancestors).
 */
export async function selectAuthorityBaseByCommit(
	fetchCommitRuns: (headSha: string) => Promise<unknown>,
	candidateCommits: readonly string[],
	ancestorsOfHead: ReadonlySet<string>,
): Promise<AuthorityBase> {
	const requested = new Set<string>();
	for (const headSha of candidateCommits) {
		if (!SOURCE_SHA.test(headSha) || !ancestorsOfHead.has(headSha) || requested.has(headSha)) continue;
		requested.add(headSha);
		const runs = parseGreenDevRuns(await fetchCommitRuns(headSha)).filter(run => run.headSha === headSha);
		const run = firstReachableGreenRun(runs, ancestorsOfHead);
		if (run) return authorityBaseFromRun(run);
	}
	throw virtualIntegrationError("no reachable terminal-green dev push for the candidate head");
}

/**
 * Page through newest-first filtered dev run pages until a reachable terminal
 * green push appears. The first page is enough on the normal path; later pages
 * are requested only when no candidate has been found yet. A short or empty
 * page ends the search. When GitHub's 1,000-run filtered search window is
 * exhausted and a commit lookup is supplied, selection continues by querying
 * candidate commits directly so older reachable green pushes remain usable.
 */
export async function selectAuthorityBasePaged(
	fetchPage: (page: number) => Promise<unknown>,
	ancestorsOfHead: ReadonlySet<string>,
	commitLookup?: CommitRunLookup,
): Promise<AuthorityBase> {
	let scanned = 0;
	for (let page = 1; ; page++) {
		const runs = parseGreenDevRuns(await fetchPage(page));
		const run = firstReachableGreenRun(runs, ancestorsOfHead);
		if (run) return authorityBaseFromRun(run);
		scanned += runs.length;
		if (runs.length < GREEN_DEV_RUNS_PER_PAGE) {
			if (commitLookup && runs.length === 0 && scanned >= GREEN_DEV_RUNS_SEARCH_LIMIT) {
				return selectAuthorityBaseByCommit(commitLookup.fetchCommitRuns, await commitLookup.candidateCommits(), ancestorsOfHead);
			}
			break;
		}
		if (commitLookup && scanned >= GREEN_DEV_RUNS_SEARCH_LIMIT) {
			return selectAuthorityBaseByCommit(commitLookup.fetchCommitRuns, await commitLookup.candidateCommits(), ancestorsOfHead);
		}
	}
	throw virtualIntegrationError("no reachable terminal-green dev push for the candidate head");
}

export function assertVirtualIntegrationInputs(inputs: VirtualIntegrationInputs): void {
	if (typeof inputs.headSha !== "string" || !SOURCE_SHA.test(inputs.headSha)) throw virtualIntegrationError("malformed head SHA");
	if (typeof inputs.baseSha !== "string" || !SOURCE_SHA.test(inputs.baseSha)) throw virtualIntegrationError("malformed base SHA");
	if (!SOURCE_SHA.test(inputs.mergeBaseSha)) throw virtualIntegrationError("malformed merge base SHA");
	if (!inputs.planBases.length || inputs.planBases.some(base => !SOURCE_SHA.test(base))) throw virtualIntegrationError("malformed plan base SHA");
	if (inputs.checkedOutHead !== inputs.headSha) throw virtualIntegrationError("stale head");
	if (inputs.baseReachable !== true) throw virtualIntegrationError("stale base");
	if (inputs.baseShaOverride !== undefined && inputs.baseShaOverride !== inputs.baseSha) throw virtualIntegrationError("base override mismatch");
	if (inputs.baseConclusion !== "success") throw virtualIntegrationError("base run not terminal-green");
	if (typeof inputs.baseRunId !== "string" || inputs.baseRunId.trim() === "") throw virtualIntegrationError("missing base run id");
}

export function buildVirtualIntegrationEvidence(inputs: VirtualIntegrationInputs, mergeTreeSha: string, canaryTasks: readonly string[]): VirtualIntegrationEvidence {
	if (typeof mergeTreeSha !== "string" || !SOURCE_SHA.test(mergeTreeSha)) throw virtualIntegrationError("malformed merge identity");
	return {
		schemaVersion: 2,
		subject: "ci-virtual-integration",
		headSha: inputs.headSha,
		baseSha: inputs.baseSha,
		mergeBaseSha: inputs.mergeBaseSha,
		baseRunId: inputs.baseRunId,
		mergeTreeSha,
		canaryTasks: [...canaryTasks],
	};
}

export function canonicalVirtualIntegrationEvidence(evidence: VirtualIntegrationEvidence): string {
	return canonicalEvidence({
		schemaVersion: evidence.schemaVersion,
		subject: evidence.subject,
		headSha: evidence.headSha,
		baseSha: evidence.baseSha,
		mergeBaseSha: evidence.mergeBaseSha,
		baseRunId: evidence.baseRunId,
		mergeTreeSha: evidence.mergeTreeSha,
		canaryTasks: [...evidence.canaryTasks],
	});
}

export function parseCanonicalVirtualIntegrationEvidence(raw: string): VirtualIntegrationEvidence {
	let decoded: unknown;
	try {
		decoded = JSON.parse(raw);
	} catch {
		throw virtualIntegrationError("malformed evidence");
	}
	if (!isRecord(decoded)) throw virtualIntegrationError("malformed evidence");
	exactKeys(decoded, ["schemaVersion", "subject", "headSha", "baseSha", "mergeBaseSha", "baseRunId", "mergeTreeSha", "canaryTasks"]);
	if (
		decoded.schemaVersion !== 2 ||
		typeof decoded.mergeBaseSha !== "string" ||
		!SOURCE_SHA.test(decoded.mergeBaseSha) ||
		decoded.subject !== "ci-virtual-integration" ||
		typeof decoded.headSha !== "string" ||
		!SOURCE_SHA.test(decoded.headSha) ||
		typeof decoded.baseSha !== "string" ||
		!SOURCE_SHA.test(decoded.baseSha) ||
		typeof decoded.baseRunId !== "string" ||
		decoded.baseRunId.trim() === "" ||
		typeof decoded.mergeTreeSha !== "string" ||
		!SOURCE_SHA.test(decoded.mergeTreeSha) ||
		!Array.isArray(decoded.canaryTasks) ||
		!decoded.canaryTasks.every(task => typeof task === "string")
	) throw virtualIntegrationError("malformed evidence");
	const evidence: VirtualIntegrationEvidence = {
		schemaVersion: 2,
		subject: "ci-virtual-integration",
		headSha: decoded.headSha,
		baseSha: decoded.baseSha,
		mergeBaseSha: decoded.mergeBaseSha,
		baseRunId: decoded.baseRunId,
		mergeTreeSha: decoded.mergeTreeSha,
		canaryTasks: [...decoded.canaryTasks],
	};
	if (raw !== canonicalVirtualIntegrationEvidence(evidence)) throw virtualIntegrationError("non-canonical evidence bytes");
	return evidence;
}

async function integrationInputs(repoDir: string, env: Environment): Promise<VirtualIntegrationInputs> {
	const event = requiredEnv("GITHUB_EVENT_NAME", env);
	if (event !== "pull_request" && event !== "workflow_dispatch") throw virtualIntegrationError("unsupported event");
	const baseSha = requiredEnv("CI_VI_BASE_SHA", env);
	const mergeBaseSha = requiredEnv("CI_VI_MERGE_BASE_SHA", env);
	const planBases = event === "pull_request"
		? [requiredEnv("CI_VI_PLAN_BASE_SHA", env), requiredEnv("CI_VI_TARGET_BASE_SHA", env)]
		: [baseSha];
	const baseShaOverride = env.CI_VI_BASE_SHA_OVERRIDE?.trim();
	const head = await gitIn(repoDir, ["rev-parse", "HEAD"]);
	const green = await gitIn(repoDir, ["rev-parse", "--verify", "refs/remotes/origin/ci-virtual-base"]);
	const inputs = {
		headSha: requiredEnv("CI_VI_HEAD_SHA", env),
		baseSha,
		mergeBaseSha,
		planBases,
		...(baseShaOverride ? { baseShaOverride } : {}),
		baseRunId: requiredEnv("CI_VI_BASE_RUN_ID", env),
		baseConclusion: requiredEnv("CI_VI_BASE_CONCLUSION", env),
		checkedOutHead: head.stdout.trim(),
		baseReachable: green.exitCode === 0 && green.stdout.trim() === baseSha,
	};
	assertVirtualIntegrationInputs(inputs);
	if (event === "pull_request") {
		const dev = await gitIn(repoDir, ["rev-parse", "--verify", "refs/remotes/origin/ci-virtual-dev"]);
		if (dev.exitCode !== 0 || dev.stdout.trim() !== mergeBaseSha) throw virtualIntegrationError("stale dev snapshot");
	} else if (mergeBaseSha !== baseSha) {
		throw virtualIntegrationError("dispatch must merge against terminal-green base");
	}
	for (const tip of new Set([inputs.headSha, mergeBaseSha])) {
		const ancestor = await gitIn(repoDir, ["merge-base", "--is-ancestor", baseSha, tip]);
		if (ancestor.exitCode !== 0) throw virtualIntegrationError("terminal-green base is not an ancestor");
	}
	return inputs;
}

// Git helpers accept an explicit cwd so tests can drive real fixture repos
// instead of asserting against a synthetic tree id the runner never uses.
async function gitIn(cwd: string, args: readonly string[]): Promise<{ exitCode: number; stdout: string }> {
	const result = await $`git ${args}`.cwd(cwd).quiet().nothrow();
	return { exitCode: result.exitCode, stdout: result.stdout.toString() };
}

/**
 * Produce the virtual merge by actually merging base and head in a disposable
 * detached worktree, then reading back the resulting tree id. This is the one
 * source of the merge identity: the same worktree is what canaries run in, so
 * the recorded id can never describe a state nothing executed against.
 *
 * `git merge-tree --write-tree` would be terser but needs git >= 2.38; CI and
 * developer machines still ship 2.34, where that flag is parsed as a revision
 * and fails. A real merge is portable and additionally surfaces conflicts.
 */
export async function createVirtualMergeWorktree(
	baseSha: string,
	headSha: string,
	targetDir: string,
	repoDir = repoRoot,
): Promise<string> {
	const add = await gitIn(repoDir, ["worktree", "add", "--detach", targetDir, baseSha]);
	if (add.exitCode !== 0) throw virtualIntegrationError("merge materialization failed");
	const merge = await gitIn(targetDir, [
		"-c",
		"user.email=ci@gajae.dev",
		"-c",
		"user.name=gajae-ci",
		"merge",
		"--no-ff",
		"--no-edit",
		headSha,
	]);
	if (merge.exitCode !== 0) throw virtualIntegrationError("merge conflicts with the integration snapshot");
	const tree = await gitIn(targetDir, ["rev-parse", "HEAD^{tree}"]);
	if (tree.exitCode !== 0) throw virtualIntegrationError("merge identity unavailable");
	const mergeTreeSha = tree.stdout.trim();
	if (!SOURCE_SHA.test(mergeTreeSha)) throw virtualIntegrationError("merge identity unavailable");
	return mergeTreeSha;
}

// Mirror dev-ci.yml's native-addon hashFiles inputs. A head artifact is safe
// only if none changed in the merge; --no-renames exposes moves out of scope.
const NATIVE_INPUTS = [
	"package.json", "bun.lock", "bunfig.toml", ".github/darwin-arm64/.bun-version",
	"crates", "Cargo.toml", "Cargo.lock", "rust-toolchain.toml", ".cargo",
	"packages/natives/package.json", "packages/natives/scripts", "packages/natives/native/index.d.ts", "scripts/ci-build-native.ts",
];

async function mergePlan(repoDir: string, inputs: VirtualIntegrationInputs, mergeTreeSha: string) {
	const paths = new Set<string>();
	const ranges = [[inputs.mergeBaseSha, mergeTreeSha], ...Array.from(new Set(inputs.planBases), base => [base, inputs.headSha])];
	for (const range of ranges) {
		const diff = await gitIn(repoDir, ["diff", "--name-only", "--no-renames", "-z", ...range, "--"]);
		if (diff.exitCode !== 0) throw virtualIntegrationError("changed paths unavailable");
		for (const name of diff.stdout.split("\0")) if (name) paths.add(name);
	}
	const native = await gitIn(repoDir, ["diff", "--quiet", "--no-renames", inputs.headSha, mergeTreeSha, "--", ...NATIVE_INPUTS]);
	if (native.exitCode > 1) throw virtualIntegrationError("native inputs unavailable");
	return { canaryTasks: selectCanaryTests([...paths]), reuseNative: native.exitCode === 0 };
}

async function writeVirtualIntegrationEvidence(repoDir: string, evidence: VirtualIntegrationEvidence): Promise<void> {
	const target = path.join(repoDir, ".ci-virtual-integration.json");
	try {
		await fs.writeFile(target, canonicalVirtualIntegrationEvidence(evidence), { flag: "wx" });
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "EEXIST") throw virtualIntegrationError("evidence target already exists");
		throw virtualIntegrationError("cannot write evidence");
	}
}

/**
 * Recreate the recorded merge in a disposable worktree and fail closed unless
 * its tree id matches the evidence. Re-merging (rather than trusting a stored
 * id) is what makes tampered evidence detectable at run time.
 */
export async function materializeVirtualMerge(
	mergeTreeSha: string,
	targetDir: string,
	options: { baseSha: string; headSha: string; repoDir?: string },
): Promise<void> {
	if (!SOURCE_SHA.test(mergeTreeSha)) throw virtualIntegrationError("malformed merge identity");
	const actual = await createVirtualMergeWorktree(
		options.baseSha,
		options.headSha,
		targetDir,
		options.repoDir ?? repoRoot,
	);
	if (actual !== mergeTreeSha) throw virtualIntegrationError("merge materialization mismatch");
}

/** Remove a worktree created by `materializeVirtualMerge`. Best effort. */
export async function removeVirtualMergeWorktree(targetDir: string, repoDir = repoRoot): Promise<void> {
	await gitIn(repoDir, ["worktree", "remove", "--force", targetDir]);
}

/**
 * `--run-canaries`: re-validate the emitted evidence against live git state and
 * run the recorded canaries inside the materialized merge. The workflow already
 * executed the candidate head before this point, so a bare `JSON.parse` of the
 * evidence would let source-controlled code hand itself an empty task list.
 * Everything here is re-derived and compared; nothing is trusted as written.
 */
export async function runCanaries(options: {
	repoDir?: string;
	env?: Environment;
	runner?: (testPath: string, cwd: string) => Promise<number>;
	prepare?: (cwd: string) => Promise<void>;
} = {}): Promise<void> {
	const repoDir = options.repoDir ?? repoRoot;
	const env = options.env ?? Bun.env;
	const inputs = await integrationInputs(repoDir, env);
	const raw = await Bun.file(path.join(repoDir, ".ci-virtual-integration.json")).text();
	const evidence = parseCanonicalVirtualIntegrationEvidence(raw);

	if (
		inputs.headSha !== evidence.headSha || inputs.baseSha !== evidence.baseSha ||
		inputs.mergeBaseSha !== evidence.mergeBaseSha || inputs.baseRunId !== evidence.baseRunId
	) throw virtualIntegrationError("evidence binding mismatch");

	const worktree = await fs.mkdtemp(path.join(os.tmpdir(), "ci-virtual-merge-"));
	try {
		await materializeVirtualMerge(evidence.mergeTreeSha, path.join(worktree, "merged"), {
			baseSha: evidence.mergeBaseSha,
			headSha: evidence.headSha,
			repoDir,
		});
		const { canaryTasks: expected, reuseNative } = await mergePlan(repoDir, inputs, evidence.mergeTreeSha);
		if (JSON.stringify(expected) !== JSON.stringify(evidence.canaryTasks)) throw virtualIntegrationError("canary task set mismatch");
		if (expected.length === 0) return;
		const mergedDir = path.join(worktree, "merged");
		const prepare = options.prepare ?? (async (cwd: string) => {
			const install = await $`bun install --frozen-lockfile`.cwd(cwd).quiet().nothrow();
			if (install.exitCode !== 0) throw virtualIntegrationError("cannot install merged worktree dependencies");
			const prebuilt = env.CI_VI_PREBUILT_NATIVE_DIR?.trim();
			if (reuseNative && prebuilt) {
				const prebuiltNativeDir = path.resolve(repoDir, prebuilt);
				const entries = await fs.readdir(prebuiltNativeDir);
				const addons = entries.filter(entry => entry.endsWith(".node"));
				if (addons.length === 0) throw virtualIntegrationError("prebuilt native addon directory contains no addons");
				const nativeDir = path.join(cwd, "packages/natives/native");
				await fs.mkdir(nativeDir, { recursive: true });
				for (const entry of entries) {
					if (!entry.endsWith(".node") && !entry.endsWith(".node.provenance.json") && !entry.endsWith(".node.build.json")) continue;
					await fs.copyFile(path.join(prebuiltNativeDir, entry), path.join(nativeDir, entry));
				}
				const rebuild = await $`bun scripts/verify-diagnostic-artifact-provenance.ts --rebuild-from-sidecars packages/natives/native`.cwd(cwd).quiet().nothrow();
				if (rebuild.exitCode !== 0) throw virtualIntegrationError("prebuilt native addon provenance rebuild failed");
				const verify = await $`bun scripts/verify-diagnostic-artifact-provenance.ts --verify packages/natives/native`.cwd(cwd).quiet().nothrow();
				if (verify.exitCode !== 0) throw virtualIntegrationError("prebuilt native addon provenance verification failed");
				return;
			}
			const native = await $`bun run ci:build:native`.cwd(cwd).quiet().nothrow();
			if (native.exitCode !== 0) throw virtualIntegrationError("cannot build merged worktree native addon");
		});
		await prepare(mergedDir);
		const runner = options.runner ?? (async (testPath, cwd) => (await $`bun test ${testPath}`.cwd(cwd).nothrow()).exitCode);
		for (const testPath of expected) {
			console.log(`virtual integration canary: ${testPath}`);
			const exitCode = await runner(`./${testPath}`, mergedDir);
			if (exitCode !== 0) throw virtualIntegrationError(`canary failed: ${testPath}`);
		}
		console.log(`virtual integration: ${expected.length} canary task(s) passed against the merged tree.`);
	} finally {
		await removeVirtualMergeWorktree(path.join(worktree, "merged"), repoDir);
		await fs.rm(worktree, { recursive: true, force: true });
	}
}

async function devFirstParentCommits(ancestorsOfHead: ReadonlySet<string>): Promise<string[]> {
	let stdout: string | undefined;
	for (const ref of ["refs/remotes/origin/dev", "refs/heads/dev"]) {
		const listed = await $`git rev-list --first-parent ${ref}`.cwd(repoRoot).quiet().nothrow();
		if (listed.exitCode === 0) {
			stdout = listed.stdout.toString();
			break;
		}
	}
	if (stdout === undefined) {
		const fetched = await $`git fetch --no-tags origin +refs/heads/dev:refs/remotes/origin/dev`.cwd(repoRoot).quiet().nothrow();
		if (fetched.exitCode !== 0) throw virtualIntegrationError("dev history unavailable");
		const listed = await $`git rev-list --first-parent refs/remotes/origin/dev`.cwd(repoRoot).quiet().nothrow();
		if (listed.exitCode !== 0) throw virtualIntegrationError("dev history unavailable");
		stdout = listed.stdout.toString();
	}
	return stdout
		.split(/\r?\n/)
		.map(sha => sha.trim())
		.filter(sha => SOURCE_SHA.test(sha) && ancestorsOfHead.has(sha));
}

async function selectAuthorityBaseFromEnv(): Promise<AuthorityBase> {
	const headSha = requiredEnv("CI_VI_HEAD_SHA");
	const repository = requiredEnv("GITHUB_REPOSITORY");
	// Build the ancestor set of the candidate head once, then let the selector
	// choose the newest reachable green dev push. rev-list is exact and bounded
	// by the commit graph, so an unrelated green SHA can never be selected as a
	// base for history it is not part of.
	const revListResult = await $`git rev-list ${headSha}`.cwd(repoRoot).quiet().nothrow();
	if (revListResult.exitCode !== 0) throw virtualIntegrationError("ancestor set unavailable");
	const ancestorsOfHead = new Set(
		revListResult.stdout
			.toString()
			.split(/\r?\n/)
			.map(sha => sha.trim())
			.filter(Boolean),
	);
	const fetchRunList = async (query: string): Promise<unknown> => {
		const url = `repos/${repository}/actions/workflows/dev-ci.yml/runs?${query}`;
		const listResult = await $`gh api --method GET ${url}`.cwd(repoRoot).quiet().nothrow();
		if (listResult.exitCode !== 0) throw virtualIntegrationError("green dev run list unavailable");
		try {
			return JSON.parse(listResult.stdout.toString());
		} catch {
			throw virtualIntegrationError("green dev run list malformed");
		}
	};
	const authority = await selectAuthorityBasePaged(
		page =>
			fetchRunList(`branch=dev&event=push&status=success&per_page=${GREEN_DEV_RUNS_PER_PAGE}&page=${page}`),
		ancestorsOfHead,
		{
			candidateCommits: () => devFirstParentCommits(ancestorsOfHead),
			fetchCommitRuns: headSha =>
				fetchRunList(`head_sha=${headSha}&branch=dev&event=push&status=success&per_page=${GREEN_DEV_RUNS_PER_PAGE}&page=1`),
		},
	);
	console.log(`authority_base_sha=${authority.baseSha}`);
	console.log(`authority_base_run_id=${authority.baseRunId}`);
	console.log(`authority_base_conclusion=${authority.baseConclusion}`);
	return authority;
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	if (args.length === 1 && args[0] === "--run-canaries") {
		await runCanaries();
		return;
	}
	if (args.length === 1 && args[0] === "--select-base") {
		await selectAuthorityBaseFromEnv();
		return;
	}
	if (args.length !== 1 || args[0] !== "--validate") throw virtualIntegrationError("expected --validate, --select-base, or --run-canaries");
	await validateVirtualIntegration(repoRoot, Bun.env);
}

export async function validateVirtualIntegration(repoDir: string, env: Environment): Promise<void> {
	const inputs = await integrationInputs(repoDir, env);
	const { headSha, mergeBaseSha } = inputs;
	const mergeScratch = await fs.mkdtemp(path.join(os.tmpdir(), "ci-virtual-merge-"));
	const mergeDir = path.join(mergeScratch, "merged");
	let mergeTreeSha: string;
	try {
		mergeTreeSha = await createVirtualMergeWorktree(mergeBaseSha, headSha, mergeDir, repoDir);
	} finally {
		await removeVirtualMergeWorktree(mergeDir, repoDir);
		await fs.rm(mergeScratch, { recursive: true, force: true });
	}
	const { canaryTasks, reuseNative } = await mergePlan(repoDir, inputs, mergeTreeSha);
	const evidence = buildVirtualIntegrationEvidence(inputs, mergeTreeSha, canaryTasks);
	await writeVirtualIntegrationEvidence(repoDir, evidence);
	if (env.GITHUB_OUTPUT) {
		await fs.appendFile(env.GITHUB_OUTPUT, `has_canaries=${canaryTasks.length > 0}\nmerge_tree_sha=${mergeTreeSha}\nreuse_native=${reuseNative}\n`);
	}
	console.log(`virtual integration evidence: head ${headSha}; green ${inputs.baseSha}; snapshot ${mergeBaseSha}; merge tree ${mergeTreeSha}; ${canaryTasks.length} canary task(s)`);
}

if (import.meta.main) {
	await main();
}
