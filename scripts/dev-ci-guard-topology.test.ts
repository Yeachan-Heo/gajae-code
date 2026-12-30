import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { parse } from "yaml";
import { collectChangedPaths, planTargetedTasks } from "./ci-dev-affected";
import { changedFiles as stateGateChangedFiles } from "./ci-gjc-state-gates";

// The dev-ci workflow wires the Telegram daemon generation guard into the sharded
// aggregate. These assertions pin the exact-revision + fail-closed topology so a
// future edit cannot (a) resurrect the removed Windows notification atomicity
// gate, (b) let a manual workflow_dispatch validate a different commit in the
// guard than the planner/shards test, or (c) drop the guard from the required
// aggregate.
interface WorkflowStep {
	name?: string;
	if?: string;
	shell?: string;
	uses?: string;
	run?: string;
	"continue-on-error"?: string | boolean;
	env?: Record<string, string>;
	with?: Record<string, string | number>;
}

interface WorkflowJob {
	name: string;
	"runs-on"?: string | string[];
	needs?: string[];
	if?: string;
	"continue-on-error"?: string | boolean;
	"timeout-minutes"?: string | number;
	permissions?: Record<string, "read" | "write" | "none">;
	env?: Record<string, string>;
	concurrency?: { group: string; "cancel-in-progress"?: string | boolean; queue?: string };
	strategy?: { matrix?: string; "fail-fast"?: boolean; "max-parallel"?: number };
	steps: WorkflowStep[];
}

interface WorkflowDocument {
	on: { workflow_dispatch: { inputs: Record<string, unknown> } };
	concurrency?: { group: string; "cancel-in-progress": string };
	jobs: Record<string, WorkflowJob>;
}

async function workflow(): Promise<WorkflowDocument> {
	return parse(await Bun.file(".github/workflows/dev-ci.yml").text()) as WorkflowDocument;
}

function namedStep(job: WorkflowJob, name: string): WorkflowStep {
	const step = job.steps.find(candidate => candidate.name === name);
	if (!step) throw new Error(`Missing workflow step: ${name}`);
	return step;
}

function checkoutRef(steps: WorkflowStep[]): string | number | undefined {
	return steps.find(step => typeof step.uses === "string" && step.uses.includes("actions/checkout"))?.with?.ref;
}

function checkoutStep(steps: WorkflowStep[]): WorkflowStep {
	const step = steps.find(candidate => typeof candidate.uses === "string" && candidate.uses.includes("actions/checkout"));
	if (!step) throw new Error("Missing checkout step");
	return step;
}
function requiredJob(document: WorkflowDocument, name: string): WorkflowJob {
	const job = document.jobs[name];
	if (!job) throw new Error(`Missing workflow job: ${name}`);
	return job;
}

function defaultShellForRunner(runsOn: WorkflowJob["runs-on"]): "bash" | "pwsh" | undefined {
	const labels = typeof runsOn === "string" ? [runsOn] : (runsOn ?? []);
	if (labels.some(label => label.toLowerCase().includes("windows"))) return "pwsh";
	if (labels.some(label => /ubuntu|macos/i.test(label))) return "bash";
	return undefined;
}

function requiredEnv(value: WorkflowJob | WorkflowStep): Record<string, string> {
	if (!value.env) throw new Error("Missing workflow environment");
	return value.env;
}
function requiredEnvValue(value: WorkflowJob | WorkflowStep, key: string): string {
	const result = requiredEnv(value)[key];
	if (result === undefined) throw new Error(`Missing workflow environment value: ${key}`);
	return result;
}



describe("dev-ci Telegram daemon generation guard topology", () => {
	test("PR preflight publishes code evidence only for direct dev PRs excluding metadata edits", async () => {
		const job = requiredJob(await workflow(), "pr-preflight");
		expect(job.needs).toEqual(["affected-plan", "ci-meta-tests", "affected-fast-shards"]);
		expect(job.if).toContain("always()");
		expect(job["continue-on-error"]).toBeUndefined();
		const evaluate = (expression: string) => {
			const source = expression.trim().replace(/^\$\{\{\s*|\s*\}\}$/g, "");
			return new Function("github", "always", `return (${source});`);
		};
		const enabled = evaluate(job.if ?? "false");
		const context = evaluate(job.name);
		for (const [event_name, base_ref, action, changes, expected] of [
			["pull_request", "dev", "opened", {}, true],
			["pull_request", "dev", "synchronize", {}, true],
			["pull_request", "dev", "edited", { body: {} }, false],
			["pull_request", "dev", "edited", { title: {} }, false],
			["pull_request", "dev", "edited", { title: {}, base: {} }, true],
			["pull_request", "dev", "edited", {}, true],
			["pull_request", "lower", "synchronize", {}, false],
			["pull_request", "", "opened", {}, false],
			["push", "dev", "", {}, false],
			["workflow_dispatch", "", "", {}, false],
		] as const) {
			const github = { event_name, base_ref, event: { action, changes } };
			expect({ github, enabled: enabled(github, () => true), name: context(github) }).toEqual({
				github,
				enabled: expected,
				name: expected ? "Dev PR preflight" : "Not code evidence - preflight skipped",
			});
		}
	});

	test("PR preflight requires exact plan identity, successful meta tests and consistent fast shard results", async () => {
		const check = namedStep(requiredJob(await workflow(), "pr-preflight"), "Check PR preflight");
		expect(check.shell).toBe("bash");
		expect(check.if).toBeUndefined();
		expect(check["continue-on-error"]).toBeUndefined();
		expect(requiredEnv(check)).toMatchObject({
			PLAN_RESULT: "${{ needs.affected-plan.result }}",
			META_RESULT: "${{ needs.ci-meta-tests.result }}",
			FAST_RESULT: "${{ needs.affected-fast-shards.result }}",
			HAS_FAST: "${{ needs.affected-plan.outputs.has_fast_tasks }}",
			FAST_MATRIX: "${{ needs.affected-plan.outputs.matrix_fast }}",
			PLAN_SHA: "${{ needs.affected-plan.outputs.plan_source_sha }}",
			HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
			PLAN_DIGEST: "${{ needs.affected-plan.outputs.plan_digest }}",
		});
		const run = check.run;
		if (!run) throw new Error("Missing PR preflight script");
		const sha = "a".repeat(40);
		const fast = JSON.stringify({ include: [{ key: "fast-0" }] });
		const empty = JSON.stringify({ include: [] });
		const valid = {
			PLAN_RESULT: "success", META_RESULT: "success", FAST_RESULT: "success", HAS_FAST: "true",
			FAST_MATRIX: fast, PLAN_SHA: sha, HEAD_SHA: sha, PLAN_DIGEST: "b".repeat(64),
		};
		const assertResult = async (changes: Partial<typeof valid>, passed: boolean) => {
			const execution = await $`bash -eo pipefail -c ${run}`.env({ ...process.env, ...valid, ...changes }).quiet().nothrow();
			expect({ changes, passed: execution.exitCode === 0 }).toEqual({ changes, passed });
		};
		for (const key of ["PLAN_RESULT", "META_RESULT"]) {
			for (const result of ["failure", "cancelled", "skipped", ""]) await assertResult({ [key]: result }, false);
		}
		for (const invalid of ["", sha.slice(1), `${sha}a`, "z".repeat(40)]) {
			await assertResult({ PLAN_SHA: invalid, HEAD_SHA: invalid }, false);
		}
		await assertResult({ PLAN_SHA: "" }, false);
		await assertResult({ HEAD_SHA: "" }, false);
		await assertResult({ PLAN_SHA: "c".repeat(40) }, false);
		for (const PLAN_DIGEST of ["", "b".repeat(63), "b".repeat(65), "z".repeat(64)]) await assertResult({ PLAN_DIGEST }, false);
		for (const HAS_FAST of ["true", "false"]) {
			const expected = HAS_FAST === "true" ? "success" : "skipped";
			const FAST_MATRIX = HAS_FAST === "true" ? fast : empty;
			for (const FAST_RESULT of ["success", "skipped", "cancelled", "failure", ""]) {
				await assertResult({ HAS_FAST, FAST_MATRIX, FAST_RESULT }, FAST_RESULT === expected);
			}
			for (const invalid of ["", "{", "{}", '{"include":"x"}', HAS_FAST === "true" ? empty : fast]) {
				await assertResult({ HAS_FAST, FAST_MATRIX: invalid, FAST_RESULT: expected }, false);
			}
			for (const invalid of ["", "unknown"]) await assertResult({ HAS_FAST: invalid, FAST_MATRIX, FAST_RESULT: expected }, false);
		}
	});

	test("integration gate rejects every non-success dependency and separates stack evidence", async () => {
		const gate = requiredJob(await workflow(), "integration-gate");
		expect(gate.needs).toEqual(["resolve-effective-base", "affected", "gjc-state-gates", "virtual-integration"]);
		expect(gate.if).toContain("always()");
		expect(gate["continue-on-error"]).toBeUndefined();
		const check = namedStep(gate, "Require successful exact-candidate validation");
		expect(check.if).toBeUndefined();
		expect(check["continue-on-error"]).toBeUndefined();
		const run = check.run;
		if (!run) throw new Error("Missing integration gate script");
		for (const dependency of gate.needs ?? []) {
			for (const result of ["success", "failure", "cancelled", "skipped", ""]) {
				const script = run.replace(/\$\{\{ needs\.([a-z-]+)\.result \}\}/g, (_, name: string) => name === dependency ? result : "success");
				const execution = await $`bash -c ${script}`.quiet().nothrow();
				expect({ dependency, result, passed: execution.exitCode === 0 }).toEqual({ dependency, result, passed: result === "success" });
			}
		}
		const source = gate.name.replace(/^\$\{\{\s*|\s*\}\}$/g, "");
		for (const [base, metadata, expected] of [
			["dev", false, "Dev integration gate"],
			["lower", false, "Advisory stack snapshot"],
			["dev", true, "Not code evidence - integration gate skipped"],
			["lower", true, "Not code evidence - integration gate skipped"],
		] as const) {
			const github = { event_name: "pull_request", base_ref: base, event: { action: metadata ? "edited" : "synchronize", changes: metadata ? { body: {} } : {} } };
			expect(new Function("github", `return (${source});`)(github)).toBe(expected);
		}
		const summary = namedStep(gate, "Record validation snapshot");
		expect(summary.env?.PLAN_BASE).toBe("${{ needs.resolve-effective-base.outputs.effective_base_sha }}");
		expect(summary.env?.DEV_SHA).toBe("${{ needs.virtual-integration.outputs.merge_base_sha }}");
		expect(summary.env?.MERGE_TREE).toBe("${{ needs.virtual-integration.outputs.merge_tree_sha }}");
		expect(summary.env?.TARGET_SHA).toBe("${{ github.event.pull_request.base.sha }}");
		expect(summary.env?.HEAD_SHA).toBe("${{ github.event.pull_request.head.sha }}");
		expect(summary.run).toContain("not a current-dev guarantee");
	});

	test("native stacked PRs run Dev CI and are validated against the dev integration base", async () => {
		const d = await workflow();
		const on = d.on as unknown as { pull_request: { branches?: string[]; "branches-ignore"?: string[] } };
		expect(on.pull_request.branches).toBeUndefined();
		expect(on.pull_request["branches-ignore"]).toEqual(["main"]);
		const resolve = requiredJob(d, "resolve-effective-base");
		// Must not be PR-only: downstream jobs need it, and a skipped need skips the push DAG.
		expect(resolve.if).toBe(requiredJob(d, "affected-plan").if);
		const run = namedStep(resolve, "Resolve effective base").run;
		expect(run).toContain('if [ "$PR_BASE_REF" = "dev" ]; then\n  echo "effective_base_sha=$PR_BASE_SHA"');
		expect(run).toContain('refs/heads/dev:refs/remotes/origin/dev');
		// Pin complete stack diffs to the common ancestor and prove clean dev integration
		expect(run).toContain('base_sha="$(git merge-base "$dev_sha" "$PR_HEAD_SHA"');
		expect(run).toContain('git merge-base --all "$dev_sha" "$PR_HEAD_SHA"');
		expect(run).toContain('if [ "${#merge_bases[@]}" -gt 20 ]; then');
		expect(run).toContain('merge-recursive "${merge_bases[@]}" -- "$dev_sha" "$PR_HEAD_SHA"');
		expect(run).toContain('echo "effective_base_sha=$base_sha"');
		// Validate that target branch commits are included in the head
		expect(run).toContain('git merge-base --is-ancestor "$PR_BASE_SHA" "$PR_HEAD_SHA"');
		expect(run).not.toContain("${{");
		for (const name of ["affected-plan", "telegram-daemon-generation", "affected-shards", "gjc-state-gates-relevance", "gjc-state-gates-matrix"])
			expect(requiredJob(d, name).needs).toContain("resolve-effective-base");
	});

	test("metadata event matrix isolates concurrency and skips the entire code DAG, not the contract", async () => {
		const document = await workflow();
		if (!document.concurrency) throw new Error("Missing workflow concurrency");
		const body = { from: "old verdict" };
		const title = { from: "old title" };
		const base = { ref: { from: "main" }, sha: { from: "a".repeat(40) } };
		for (const scenario of [
			{ name: "body only", event: "pull_request", action: "edited", changes: { body }, skip: true },
			{ name: "title only", event: "pull_request", action: "edited", changes: { title }, skip: true },
			{ name: "body and title", event: "pull_request", action: "edited", changes: { body, title }, skip: true },
			{ name: "base only", event: "pull_request", action: "edited", changes: { base }, skip: false },
			{ name: "base and body", event: "pull_request", action: "edited", changes: { base, body }, skip: false },
			{ name: "base and title", event: "pull_request", action: "edited", changes: { base, title }, skip: false },
			{ name: "base and both", event: "pull_request", action: "edited", changes: { base, body, title }, skip: false },
			{ name: "unknown edit", event: "pull_request", action: "edited", changes: {}, skip: false },
			{ name: "source push", event: "pull_request", action: "synchronize", changes: {}, skip: false },
			{ name: "source push from a fork", event: "pull_request", action: "synchronize", changes: {}, skip: false, fork: true },
			{ name: "stacked PR target edit", event: "pull_request", action: "edited", changes: { base }, skip: false },
			{ name: "validation rerun of a superseded head", event: "pull_request", action: "synchronize", changes: {}, skip: false, runAttempt: 2 },
			{ name: "branch push", event: "push", action: "", changes: {}, skip: false },
			{ name: "old push rerun", event: "push", action: "", changes: {}, skip: false, runAttempt: 2 },
			{ name: "head-only dispatch", event: "workflow_dispatch", action: "", changes: {}, skip: false, headSha: "b".repeat(40) },
			{ name: "ordinary dispatch", event: "workflow_dispatch", action: "", changes: {}, skip: false, headSha: "" },
		]) {
			const github = {
				event_name: scenario.event,
				event: {
					action: scenario.action,
					changes: scenario.changes,
					pull_request: { number: 5367, head: { repo: { fork: "fork" in scenario } } },
				},
				workflow: "Dev CI",
				ref: "refs/pull/5367/merge",
				run_id: 34300623114,
				run_attempt: "runAttempt" in scenario ? (scenario.runAttempt ?? 1) : 1,
			};
			const headOnlyDispatch = "headSha" in scenario && scenario.headSha !== "";
			const needs: Record<string, { result: string; outputs: Record<string, string> }> = {};
			// Evaluate the actual checked-in boolean expressions, not a duplicate
			// metadata predicate. This fixture uses only their JS-compatible subset.
			const evaluate = (expression: string): unknown => {
				const source = expression.trim().replace(/^\$\{\{\s*|\s*\}\}$/g, "")
					.replace(/needs\.([a-z][a-z0-9-]*)/g, 'needs["$1"]');
				return new Function("github", "inputs", "needs", "always", "contains", "format", `return (${source});`)(
					github, { head_sha: "headSha" in scenario ? scenario.headSha : "" }, needs, () => true,
					(value: string = "", part: string) => value.includes(part),
					(template: string, ...values: unknown[]) => template.replace(/\{(\d+)\}/g, (_, index: string) => String(values[Number(index)])),
				);
			};
			const runAttempt = "runAttempt" in scenario ? (scenario.runAttempt ?? 1) : 1;
			const expectedGroup = scenario.event === "workflow_dispatch"
				? "dev-ci-dispatch-34300623114"
				: scenario.event === "push"
					? runAttempt > 1 ? "dev-ci-push-rerun-34300623114" : "dev-ci-push-cumulative"
					: runAttempt > 1
						? `dev-ci-pr-5367-rerun-34300623114-${runAttempt}`
						: scenario.skip
							? "dev-ci-pr-5367-metadata-edit"
							: "dev-ci-pr-5367";
			expect({ scenario: scenario.name, group: evaluate(document.concurrency.group) }).toEqual({
				scenario: scenario.name, group: expectedGroup,
			});
			// Only a superseding pull_request run may cancel its predecessor: a new
			// push to the same PR head supersedes the previous validation of that
			// head. A `push` to `dev` is a distinct integration state, not a
			// superseded one, and `dev` has a single ref, so cancelling there meant
			// every push run killed its predecessor and `dev` was never verified as
			// a whole (#5709). An ordinary `workflow_dispatch` is likewise removed
			// from the cancelling set so a manual validation cannot kill the
			// integration run already in flight.
			expect({ scenario: scenario.name, cancel: Boolean(evaluate(document.concurrency["cancel-in-progress"])) }).toEqual({
				scenario: scenario.name,
				cancel: scenario.event === "pull_request" && !scenario.skip && runAttempt === 1,
			});
			// GitHub publishes contexts even for skipped jobs: evaluate their names
			// independently of scheduling so metadata cannot forge code evidence.
			for (const [id, canonical, nonCode] of [
				["affected", "Affected path validation", "Not code evidence - affected validation skipped"],
				["gjc-state-gates", "gjc-state-gates", "Not code evidence - state gates skipped"],
				["virtual-integration", "Virtual integration validation", "Not code evidence - virtual integration skipped"],
			]) {
				const expected = scenario.skip || (headOnlyDispatch && id !== "virtual-integration") ? nonCode : canonical;
				expect({ scenario: scenario.name, id, context: evaluate(requiredJob(document, id!).name) }).toEqual({ scenario: scenario.name, id, context: expected });
			}
			const scheduled: string[] = [];
			for (const [name, job] of Object.entries(document.jobs)) {
				for (const dependency of job.needs ?? []) expect(needs[dependency]).toBeDefined();
				const implicitSuccess = job.if?.includes("always()") || (job.needs ?? []).every(dependency => needs[dependency].result === "success");
				const enabled = implicitSuccess && Boolean(evaluate(job.if ?? "true"));
				if (enabled) scheduled.push(name);
				needs[name] = { result: enabled ? "success" : "skipped", outputs: enabled ? { relevant: "true", has_native: "true", has_tasks: "true", has_fast_tasks: "true", has_native_tasks: "true", has_native_build: "true", native_build_matrix: JSON.stringify({ include: [] }) } : {} };
			}
			// Metadata-only edits skip the DAG entirely (no code changes).
			if (scenario.skip) expect({ scenario: scenario.name, scheduled }).toEqual({ scenario: scenario.name, scheduled: [] });
			else if (headOnlyDispatch) expect(scheduled).toEqual(["virtual-integration"]);
			else {
				expect(scheduled).toContain("affected-plan");
				expect(scheduled).toContain("affected-shards");
				expect(scheduled).toContain("affected-fast-shards");
				expect(scheduled).toContain("native-build");
				expect(scheduled).toContain("gjc-state-gates-matrix");
			}
		}
		// PR concurrency is keyed by PR number (stable for forks and stacked PRs),
		// reruns never cancel the latest validation, and dispatch/push stay non-cancelling.
		expect(document.concurrency.group).toContain("github.event.pull_request.number");
		expect(document.concurrency.group).toContain("github.run_attempt");
		expect(document.concurrency["cancel-in-progress"]).toContain("github.run_attempt == 1");
	});
	test("guards heavy PR jobs against superseded pull request heads", async () => {
		const d = await workflow();
		for (const id of [
			"affected-plan",
			"affected-evidence-producer",
			"affected",
			"affected-shards",
			"affected-fast-shards",
			"ci-meta-tests",
			"virtual-integration",
			"native-build",
			"gjc-state-gates-relevance",
			"gjc-state-gates-matrix",
		]) {
			const guard = namedStep(requiredJob(d, id), "Reject superseded pull request heads");
			expect(guard.if).toBe("${{ github.event_name == 'pull_request' }}");
			expect(requiredEnvValue(guard, "PR_NUMBER")).toBe("${{ github.event.pull_request.number }}");
			expect(requiredEnvValue(guard, "CI_DEV_SOURCE_SHA")).toBe("${{ github.event.pull_request.head.sha || github.sha }}");
			expect(guard.run).toContain("scripts/ci-pr-supersession-guard.ts");
		}
	});
	test("Linux shards build node-pty with setup-node headers and propagate install failures", async () => {
		const d = await workflow();
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "ci headers-"));
		tempDirs.push(root);
		const env = { ...process.env, NODE_ROOT: root };
		const probe = `
node() { printf '%s\\n' "$NODE_ROOT"; }
bun() { printf '%s\\n' "$npm_package_config_node_gyp_nodedir" "$*"; return 42; }
`;
		const header = path.join(root, "include/node/node.h");
		for (const id of ["affected-shards", "affected-fast-shards", "gjc-state-gates-matrix"]) {
			const job = requiredJob(d, id);
			const install = namedStep(job, "Install with setup-node headers");
			const prior = job.steps.slice(0, job.steps.indexOf(install));
			expect(prior.some(step => step.uses?.startsWith("actions/setup-node@"))).toBe(true);
			if (!install.run) throw new Error(`Missing install command in ${id}`);
			const execute = () => $`bash -e -c ${probe + install.run}`.env(env).quiet().nothrow();
			const missing = await execute();
			expect(missing.exitCode).not.toBe(0);
			expect(missing.text()).toBe("");
			await Bun.write(header, "");
			const result = await execute();
			expect(result.text()).toBe(`${root}\ninstall --frozen-lockfile\n`);
			expect(result.exitCode).toBe(42);
			await fs.unlink(header);
		}
	});
	test("affected shard jobs run deterministic batches and upload exact key receipts", async () => {
		const d = await workflow();
		for (const [id, matrixOutput] of [
			["affected-shards", "matrix_native_shards"],
			["affected-fast-shards", "matrix_fast"],
		] as const) {
			const job = requiredJob(d, id);
			expect(job.strategy?.matrix).toContain(`needs.affected-plan.outputs.${matrixOutput}`);
			expect(job.strategy?.matrix).toContain("fromJSON(");
			expect(job["timeout-minutes"]).toBe("${{ matrix.timeout_minutes }}");
			expect(requiredEnvValue(job, "CI_DEV_MATRIX_TASKS")).toBe("${{ matrix.tasks }}");
			const run = namedStep(job, "Run affected task shard");
			expect(requiredEnvValue(run, "AFFECTED_TASK_KEYS")).toBe("${{ matrix.keys }}");
			expect(run.run).toContain('--batch="$AFFECTED_TASK_KEYS"');
			const receipt = namedStep(job, "Write shard completion receipts");
			expect(receipt.run).toContain("--write-shard-receipts");
			const upload = namedStep(job, "Upload shard completion receipt");
			expect(upload.with?.path).toBe(".ci-dev-shard-receipts");
			expect(upload.with?.name).toBe("dev-affected-shard-${{ github.run_id }}-${{ matrix.slot }}");
		}
	});
	test("does not resurrect the removed Windows notification atomicity gate", async () => {
		const raw = await Bun.file(".github/workflows/dev-ci.yml").text();
		expect(raw).not.toMatch(/notification-atomic-windows/);
		expect(raw).not.toMatch(/windows_atomic/);
		expect(raw).not.toMatch(/atomicity/i);
		const d = await workflow();
		expect(Object.keys(d.jobs)).not.toContain("notification-atomic-windows");
		expect(requiredJob(d, "affected").needs).not.toContain("notification-atomic-windows");
	});

	test("keeps the guard in the required aggregate with a fail-closed scoped check", async () => {
		const d = await workflow();
		const guard = requiredJob(d, "telegram-daemon-generation");
		const guardCondition = String(guard.if);
		expect(guardCondition).toContain("needs.affected-plan.outputs.has_protected_daemon_decl == 'true'");
		expect(guardCondition).not.toContain("needs.affected-plan.outputs.changed_paths");
		const affected = requiredJob(d, "affected");
		expect(affected.needs).toContain("telegram-daemon-generation");
		const aggregateStep = namedStep(affected, "Validate live affected aggregate");
		expect(requiredEnvValue(affected, "CI_DEV_TELEGRAM_GUARD_RESULT")).toBe("${{ needs.telegram-daemon-generation.result }}");
		expect(requiredEnvValue(affected, "CI_DEV_TELEGRAM_GUARD_REQUIRED")).toBe("${{ needs.affected-plan.outputs.has_protected_daemon_decl }}");
		expect(aggregateStep.run).toContain("--validate-aggregate");
		expect(requiredEnvValue(aggregateStep, "CI_DEV_AFFECTED_PLAN")).toBe(
			"${{ runner.temp }}/ci-dev-affected-evidence/.ci-dev-affected-plan.json",
		);
	});

	test("requires Windows daemon safety for chat control and Telegram daemon paths, and never accepts a required skip", async () => {
		const d = await workflow();
		const safety = requiredJob(d, "windows-telegram-daemon-safety");
		const condition = String(safety.if);
		expect(condition).toContain("chat-daemon-control.ts");
		expect(condition).toContain("daemon-control.test.ts");
		expect(condition).toContain("notifications-telegram-daemon.test.ts");
		expect(condition).toContain("telegram-daemon");
		expect(condition).toContain("packages/coding-agent/src/sdk/broker/process-incarnation.ts");
		const affected = requiredJob(d, "affected");
		const aggregateStep = namedStep(affected, "Validate live affected aggregate");
		expect(requiredEnvValue(affected, "CI_DEV_TELEGRAM_WINDOWS_RESULT")).toBe("${{ needs.windows-telegram-daemon-safety.result }}");
		expect(requiredEnvValue(affected, "CI_DEV_TELEGRAM_WINDOWS_REQUIRED")).toContain("chat-daemon-control.ts");
		expect(requiredEnvValue(affected, "CI_DEV_TELEGRAM_WINDOWS_REQUIRED")).toContain("daemon-control.test.ts");
		expect(requiredEnvValue(affected, "CI_DEV_TELEGRAM_WINDOWS_REQUIRED")).toContain("notifications-telegram-daemon.test.ts");
		expect(requiredEnvValue(affected, "CI_DEV_TELEGRAM_WINDOWS_REQUIRED")).toContain(
			"packages/coding-agent/src/sdk/broker/process-incarnation.ts",
		);
		const evidenceProducer = requiredJob(d, "affected-evidence-producer");
		const evidenceStep = namedStep(evidenceProducer, "Produce affected evidence");
		expect(requiredEnvValue(evidenceStep, "CI_DEV_TELEGRAM_WINDOWS_REQUIRED")).toContain(
			"packages/coding-agent/src/sdk/broker/process-incarnation.ts",
		);
		expect(aggregateStep.run).toContain("--validate-aggregate");
		const windowsContract = namedStep(safety, "Run Windows daemon provenance safety contract");
		expect(windowsContract.run).toContain("--test-name-pattern");
		expect(windowsContract.run).toContain("incarnation|captured-owner|owner-lock");
		expect(windowsContract.run).toContain("provider owner state contains transport authority");
		expect(windowsContract.run).toContain("constructing or restarting provider transport cannot mutate session lifecycle");
	});

	test("keeps Windows dev-doctor requiredness aligned with its explicit-home eligibility paths", async () => {
		const d = await workflow();
		const eligibility = String(requiredJob(d, "windows-dev-doctor").if);
		const affected = requiredJob(d, "affected");
		const producer = requiredJob(d, "affected-evidence-producer");
		const producerRequired = requiredEnvValue(namedStep(producer, "Produce affected evidence"), "CI_DEV_WINDOWS_DOCTOR_REQUIRED");
		const affectedRequired = requiredEnvValue(affected, "CI_DEV_WINDOWS_DOCTOR_REQUIRED");
		for (const changedPath of [
			"packages/coding-agent/src/capability/fs.ts",
			"packages/coding-agent/test/pr-4834-home-isolation.test.ts",
			// Doctor's journal-backed repair refusal is a win32-only contract (the Rust
			// journal authority is #[cfg(unix)]), so every doctor implementation change
			// must both run and require this job rather than only the Ubuntu shards.
			"packages/coding-agent/src/cli/doctor",
			"packages/coding-agent/test/doctor-windows-repair-gate.test.ts",
			"packages/coding-agent/src/cli/install-activation.ts",
			"packages/coding-agent/test/acl-diagnostic.test.ts",
		]) {
			expect(eligibility).toContain(changedPath);
			expect(producerRequired).toContain(changedPath);
			expect(affectedRequired).toContain(changedPath);
		}
		expect(namedStep(requiredJob(d, "windows-dev-doctor"), "Verify Windows workspace shim and doctor").run).toContain(
			"bun test ./packages/coding-agent/test/doctor-windows-repair-gate.test.ts",
		);
		expect(namedStep(requiredJob(d, "windows-dev-doctor"), "Verify PowerShell ACL remediation").run).toContain(
			"bun test ./packages/coding-agent/test/acl-diagnostic.test.ts",
		);
	});

	test("keeps real DrvFS qualification manual, default-off, and independently source-bound", async () => {
		const d = await workflow();
		expect(d.on.workflow_dispatch.inputs.wsl_drvfs).toMatchObject({ type: "boolean", default: false, required: false });
		const qualification = requiredJob(d, "wsl-drvfs-qualification");
		expect(qualification.if).toBe("${{ github.event_name == 'workflow_dispatch' && inputs.wsl_drvfs == true }}");
		expect(qualification.permissions).toEqual({ contents: "read" });
		expect(requiredEnvValue(qualification, "QUALIFY_HEAD_SHA")).toBe("${{ inputs.head_sha }}");
		const harness = namedStep(qualification, "Checkout workflow harness independently");
		const source = namedStep(qualification, "Checkout exact qualification source");
		expect(harness.with).toMatchObject({ ref: "${{ github.workflow_sha }}", "persist-credentials": false });
		expect(source.with).toMatchObject({ ref: "${{ inputs.head_sha }}", repository: "${{ github.repository }}", "persist-credentials": false });
		const upload = namedStep(qualification, "Upload qualification evidence even on failure");
		expect(upload.if).toBe("${{ always() }}");
		expect(upload.with).toMatchObject({ name: "wsl-drvfs-${{ github.run_id }}", "if-no-files-found": "error" });
	});

	test("keeps affected validation pinned while reserving an explicit virtual-integration dispatch head", async () => {
		const d = await workflow();
		const dispatchInputs = Object.keys(d.on.workflow_dispatch.inputs);
		expect(dispatchInputs).toEqual(["base_ref", "base_sha", "base_repository", "head_sha", "base_sha_override", "wsl_drvfs"]);
		expect(dispatchInputs).not.toContain("head_ref");
		expect(dispatchInputs).not.toContain("head_repository");

		const guard = requiredJob(d, "telegram-daemon-generation");
		// The guard head SHA never reads inputs.head_sha; for push/dispatch it is
		// github.sha — exactly the source the planner checks out.
		expect(requiredEnvValue(guard, "GITHUB_HEAD_SHA")).not.toContain("inputs.head_sha");
		expect(requiredEnvValue(guard, "GITHUB_HEAD_SHA")).toContain("github.sha");
		expect(requiredEnvValue(guard, "HEAD_REF")).not.toContain("inputs.head_ref");
		expect(requiredEnvValue(guard, "HEAD_REPOSITORY")).not.toContain("inputs.head_repository");

		const guardRef = checkoutRef(guard.steps);
		const plan = requiredJob(d, "affected-plan");
		const planRef = checkoutRef(plan.steps);
		// The guard checks out the exact same source expression as the planner, so a
		// push/workflow_dispatch validates github.sha in both, and a PR validates the PR
		// head in both — never divergent revisions.
		expect(guardRef).toBe("${{ github.event.pull_request.head.sha || github.sha }}");
		expect(guardRef).toBe(planRef);
		// The guard's authority head SHA tracks that same source.
		expect(requiredEnvValue(guard, "GITHUB_HEAD_SHA")).toContain("github.event.pull_request.head.sha");
		expect(requiredEnvValue(guard, "GITHUB_HEAD_SHA")).toContain("github.sha");

		const baseExpression = "${{ (github.event_name == 'workflow_dispatch' && inputs.base_sha) || needs.resolve-effective-base.outputs.effective_base_sha }}";
		// All consumers of the affected plan use the identical event-specific base
		// expression. In particular, dispatch cannot plan/shard one range while the
		// daemon guard validates another.
		expect(requiredEnvValue(guard, "GITHUB_BASE_SHA")).toBe(baseExpression);
		expect(requiredEnvValue(plan, "GITHUB_BASE_SHA")).toBe(baseExpression);
		for (const name of ["affected-plan", "gjc-state-gates-relevance", "gjc-state-gates-matrix"]) {
			const job = requiredJob(d, name);
			expect(requiredEnvValue(job, "GITHUB_BASE_SHA")).toBe(baseExpression);
			expect(requiredEnvValue(job, "CI_DEV_TARGET_BASE_SHA")).toBe("${{ github.event.pull_request.base.sha || github.event.before }}");
		}
		for (const name of ["affected-shards", "affected-fast-shards"]) {
			const shardRun = namedStep(requiredJob(d, name), "Run affected task shard");
			expect(requiredEnvValue(shardRun, "GITHUB_BASE_SHA")).toBe(baseExpression);
		}

		const authorityFetch = namedStep(guard, "Fetch and prove authoritative guard revisions").run;
		expect(authorityFetch).toContain('workflow_dispatch)');
		expect(authorityFetch).toContain('refs/heads/${BASE_REF}:refs/remotes/guard-base/${BASE_REF}');
		expect(authorityFetch).toContain('[[ "${base_ref_sha}" == "${GITHUB_BASE_SHA}" ]]');
		expect(authorityFetch).toContain('GUARD_BASE_REF_SHA=${base_ref_sha}');
		// PR authority remains pinned to the immutable queued event object, not a
		// mutable base branch ref.
		expect(authorityFetch).toContain('pull_request)');
		expect(authorityFetch).toContain('git fetch --no-tags --depth=1 guard-base "${GITHUB_BASE_SHA}"');
		expect(authorityFetch).toContain(
			'git fetch --no-tags --depth=1 guard-base "refs/heads/${BASE_REF}:refs/remotes/guard-base/${BASE_REF}"',
		);
		expect(authorityFetch).toContain(
			'git fetch --no-tags --depth=1 guard-head "refs/heads/${HEAD_REF}:refs/remotes/guard-head/${HEAD_REF}"',
		);
		// A push keeps the shallow event-head boundary so fetching the live head ref
		// transfers only the descendant delta needed for its ancestry proof.
		expect(authorityFetch).toContain(
			'git fetch --no-tags guard-head "refs/heads/${HEAD_REF}:refs/remotes/guard-head/${HEAD_REF}"',
		);
		expect(authorityFetch).not.toContain("+refs/heads/*");
		expect(authorityFetch).not.toContain("+refs/tags/*");
		expect(checkoutStep(guard.steps).with?.["fetch-depth"]).toBe(1);
	});
	test("binds stable virtual integration admission to an authoritative terminal-green base", async () => {
		const d = await workflow();
		const virtual = requiredJob(d, "virtual-integration");
		expect(virtual.needs).toEqual(["resolve-effective-base", "affected-plan", "affected", "native-build"]);
		expect(virtual.if).toBe("${{ always() && ((github.event_name == 'pull_request' && needs.affected.result == 'success') || (github.event_name == 'workflow_dispatch' && inputs.head_sha != '')) }}");
		expect(requiredEnvValue(virtual, "CI_VI_HEAD_SHA")).toBe("${{ github.event_name == 'pull_request' && github.event.pull_request.head.sha || inputs.head_sha }}");
		expect(requiredEnvValue(virtual, "CI_VI_PLAN_BASE_SHA")).toBe("${{ needs.resolve-effective-base.outputs.effective_base_sha }}");
		expect(requiredEnvValue(virtual, "CI_VI_TARGET_BASE_SHA")).toBe("${{ github.event.pull_request.base.sha }}");
		expect(namedStep(virtual, "Validate virtual integration evidence").if).toBeUndefined();
		expect(namedStep(virtual, "Run risk-selected canaries in the materialized merge").if).toBe("${{ steps.validate.outputs.has_canaries == 'true' }}");
		expect(virtual.env).not.toHaveProperty("CI_VI_BASE_SHA");
		const source = await Bun.file(".github/workflows/dev-ci.yml").text();
		// Only the workflow's PR-specific supersession group should serialize snapshots.
		expect(virtual.concurrency).toBeUndefined();
		expect(d.concurrency?.group).not.toContain("'dev-ci-virtual-integration'");
		expect(source).toContain("format('dev-ci-dispatch-{0}', github.run_id)");
		expect(d.concurrency).not.toHaveProperty("queue");
		expect(source).toContain("Select authoritative terminal-green dev base");
		expect(namedStep(virtual, "Select authoritative terminal-green dev base").run).toContain('bun "$CI_VI_VALIDATOR" --select-base');
		expect(source).toContain("CI_VI_BASE_SHA: ${{ steps.green-dev.outputs.base_sha }}");
		expect(source).toContain("No authoritative terminal-green dev base selected");
		expect(source).toContain("Provision pinned Rust toolchain for canary native build");
		expect(source).toContain("toolchain: nightly-2026-08-12");
		expect(source).toContain("Run risk-selected canaries in the materialized merge");
	});

	// Regression for the shared Windows CI blocker seen on PRs #3423/#3422/#3325 and
	// the #3424/#3425/#3426/#3428 burst: `bun test <path>` only treats the argument as
	// a path when it resolves; otherwise Bun silently degrades it to a *name filter*,
	// matches zero files, and exits 1 with
	//   note: To treat the "<path>" filter as a path, run "bun test ./<path>"
	// On Windows runners the bare relative form failed to resolve, so
	// `resident-cache-win32-gate.windows.test.ts` (added by #3344, 1439fd109) turned
	// every affected PR red for a reason unrelated to its own diff. The `./` prefix
	// forces unambiguous path interpretation on every platform.
	//
	// This pins the invariant for all workflow test invocations, not just the one that
	// broke, so the next added Windows step cannot reintroduce the same class of
	// failure. A bare-path invocation is also silently *wrong* rather than loud: a
	// filter that matches nothing can pass locally on Linux and fail only on Windows.
	test("every workflow bun test invocation addresses files by explicit relative path", async () => {
		const source = await Bun.file(".github/workflows/dev-ci.yml").text();
		const offenders: string[] = [];
		for (const rawLine of source.split(/\r?\n/)) {
			const line = rawLine.trim();
			if (!line.startsWith("bun test ")) continue;
			const [firstArg] = line.slice("bun test ".length).trim().split(/\s+/);
			if (!firstArg || firstArg.startsWith("-")) continue; // whole-suite or flag-only run
			if (firstArg.startsWith("./") || firstArg.startsWith("$")) continue;
			offenders.push(line);
		}
		expect(offenders).toEqual([]);
	});
	test("workflow bun test failures cannot be masked by later PowerShell commands", async () => {
		const document = await workflow();
		const offenders: string[] = [];
		for (const [jobName, job] of Object.entries(document.jobs)) {
			const defaultShell = defaultShellForRunner(job["runs-on"]);
			for (const [stepIndex, step] of job.steps.entries()) {
				if (!step.run) continue;
				const shell = step.shell ?? defaultShell;
				const lines = step.run.split(/\r?\n/).map(line => line.trim());
				if (shell === "bash") continue; // GitHub's Bash runner starts with `-e -o pipefail`.
				if (shell !== "pwsh") {
					if (lines.some(line => line.startsWith("bun test "))) {
						offenders.push(`${jobName}/${step.name ?? stepIndex}: shell is not statically known`);
					}
					continue;
				}
				for (let index = 0; index < lines.length; index++) {
					if (!lines[index]!.startsWith("bun test ")) continue;
					const hasFollowingCommand = lines
						.slice(index + 1)
						.some(line => line !== "" && !line.startsWith("#"));
					if (!hasFollowingCommand) continue; // The final command's exit code is returned by the runner.
					const next = lines[index + 1] ?? "";
					// A `pwsh` run block must check $LASTEXITCODE right after each bun test;
					// otherwise a failure is masked by the next invocation overwriting it.
					if (next !== "if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }") {
						offenders.push(`${jobName}/${step.name ?? stepIndex}: ${lines[index]}`);
					}
				}
			}
		}
		expect(offenders).toEqual([]);
	});
	test("builds and restores Linux native addons before GJC state-gate shards", async () => {
		const d = await workflow();
		const native = requiredJob(d, "native-build");
		const matrix = requiredJob(d, "gjc-state-gates-matrix");
		expect(native.needs).toEqual(["affected-plan"]);
		expect(native.if).toBe("${{ needs.affected-plan.outputs.has_native_build == 'true' }}");
		const nativeStrategy = (d.jobs["native-build"] as unknown as { strategy?: { matrix?: string } }).strategy;
		expect(nativeStrategy?.matrix).toContain("needs.affected-plan.outputs.native_build_matrix");
		expect(native.steps.some(step => step.uses?.includes("actions/checkout"))).toBe(true);
		expect(native.steps.some(step => step.uses?.includes("dtolnay/rust-toolchain"))).toBe(true);
		const restore = namedStep(native, "Restore validated native addon cache");
		expect(restore.uses).toContain("actions/cache/restore");
		const restoreKey = String(restore.with?.key);
		expect(restoreKey).toContain("native-addon-v1-${{ matrix.target }}-${{ hashFiles(");
		const cacheInputs = restoreKey.match(/hashFiles\(([^)]*)\)/)?.[1] ?? "";
		for (const input of [
			"package.json",
			"bun.lock",
			"bunfig.toml",
			".github/darwin-arm64/.bun-version",
			"crates/**",
			"Cargo.toml",
			"Cargo.lock",
			"rust-toolchain.toml",
			".cargo/**",
			"packages/natives/package.json",
			"packages/natives/scripts/**",
			"packages/natives/native/index.d.ts",
			"scripts/ci-build-native.ts",
		]) {
			expect(cacheInputs).toContain(`'${input}'`);
		}
		const build = namedStep(native, "Build required native addon variant");
		expect(build.run).toBe("bun run ci:build:native");
		expect(requiredEnvValue(build, "TARGET_PLATFORM")).toBe("${{ matrix.platform }}");
		expect(requiredEnvValue(build, "TARGET_ARCH")).toBe("${{ matrix.arch }}");
		expect(requiredEnvValue(build, "TARGET_VARIANTS")).toBe("${{ matrix.variant }}");
		const verify = namedStep(native, "Verify required native addon variant");
		expect(verify.run).toContain("matrix.addon");
		expect(verify.run).toContain("--rebuild-from-sidecars packages/natives/native");
		expect(verify.run).toContain("--verify packages/natives/native");
		const save = namedStep(native, "Save validated native addon cache");
		expect(String(save.if)).toContain("github.ref == 'refs/heads/dev'");
		expect(String(save.with?.key)).toBe(restoreKey);
		const upload = namedStep(native, "Upload native addon");
		expect(upload.with?.name).toBe("dev-native-${{ github.run_id }}-${{ matrix.target }}");
		expect(matrix.needs).toEqual(["gjc-state-gates-relevance", "native-build", "resolve-effective-base"]);
		const download = namedStep(matrix, "Download state-gate native addon(s)");
		expect(download.with?.pattern).toBe("dev-native-${{ github.run_id }}-linux-x64-*");
		expect(download.with?.path).toBe("packages/natives/native");
		const matrixVerify = namedStep(matrix, "Verify state-gate native addon variants");
		expect(matrixVerify.run).toContain("pi_natives.linux-x64-baseline.node");
		expect(matrixVerify.run).toContain("pi_natives.linux-x64-modern.node");
	});
	test("dispatch validates a head without a validator using the pinned workflow revision", async () => {
		const virtual = requiredJob(await workflow(), "virtual-integration");
		const policy = namedStep(virtual, "Pin dispatch validator to workflow revision");
		expect(policy.if).toBe("${{ github.event_name == 'workflow_dispatch' }}");
		expect(policy.env?.POLICY_SHA).toBe("${{ github.workflow_sha }}");
		const { root, served, shas } = await stackedRepository();
		const work = path.join(root, "work");
		for (const name of ["ci-virtual-integration.ts", "ci-risk-canary-manifest.ts"]) {
			await Bun.write(path.join(work, "scripts", name), Bun.file(path.join(import.meta.dir, name)));
		}
		await $`git add scripts`.cwd(work).quiet();
		await $`git -c user.name=ci -c user.email=ci@example.invalid -c commit.gpgsign=false commit -qm policy`.cwd(work).quiet();
		const policySha = (await $`git rev-parse HEAD`.cwd(work).quiet()).text().trim();
		await $`git push -q ${served} HEAD:refs/heads/policy`.cwd(work).quiet();
		await $`git remote add origin ${served}`.cwd(work).quiet();
		await $`git checkout -q --detach ${shas.devTip}`.cwd(work).quiet();
		await $`git update-ref refs/remotes/origin/ci-virtual-base ${shas.base}`.cwd(work).quiet();
		const env = {
			...process.env, GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_ENV: path.join(root, "env"),
			GITHUB_OUTPUT: path.join(root, "output"), RUNNER_TEMP: root, POLICY_SHA: policySha,
			CI_VI_HEAD_SHA: shas.devTip, CI_VI_BASE_SHA: shas.base, CI_VI_MERGE_BASE_SHA: shas.base,
			CI_VI_BASE_RUN_ID: "42", CI_VI_BASE_CONCLUSION: "success", CI_VI_BASE_SHA_OVERRIDE: shas.base,
		};
		if (!policy.run) throw new Error("Missing dispatch policy step");
		await $`bash -c ${policy.run}`.cwd(work).env(env).quiet();
		const validator = (await Bun.file(env.GITHUB_ENV).text()).trim().replace(/^CI_VI_VALIDATOR=/, "");
		const validate = namedStep(virtual, "Validate virtual integration evidence").run;
		if (!validate) throw new Error("Missing validation step");
		await $`bash -c ${validate}`.cwd(work).env({ ...env, CI_VI_VALIDATOR: validator }).quiet();
		const tree = (await $`git rev-parse 'HEAD^{tree}'`.cwd(work).quiet()).text().trim();
		expect(await Bun.file(env.GITHUB_OUTPUT).text()).toBe(`has_canaries=false\nmerge_tree_sha=${tree}\nreuse_native=true\n`);
		expect(await Bun.file(path.join(work, ".ci-virtual-integration.json")).json()).toMatchObject({ headSha: shas.devTip, baseSha: shas.base });
	});

	test("snapshot selection rejects missing outputs and reuses only compatible Linux builds", async () => {
		const job = requiredJob(await workflow(), "virtual-integration");
		const run = namedStep(job, "Check merge evidence and select native inputs").run;
		if (!run) throw new Error("Missing snapshot output guard");
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vi-native-"));
		tempDirs.push(dir);
		const file = path.join(dir, "env");
		for (const [reuse, linux, hasCanaries, success, prebuilt] of [
			["true", "true", "true", true, true],
			["false", "true", "true", true, false],
			["true", "false", "true", true, false],
			["false", "false", "false", true, false],
			["", "true", "true", false, false],
			["true", "true", "", false, false],
		] as const) {
			await Bun.write(file, "");
			const result = await $`bash -c ${run}`.env({
				...process.env, GITHUB_ENV: file, MERGE_TREE: "a".repeat(40), HAS_CANARIES: hasCanaries,
				REUSE_NATIVE: reuse, HAS_LINUX_BUILD: linux,
			}).quiet().nothrow();
			expect(result.exitCode === 0).toBe(success);
			expect(await Bun.file(file).text()).toBe(prebuilt ? "CI_VI_PREBUILT_NATIVE_DIR=packages/natives/native\n" : "");
		}
	});
	test("dispatch workflow admission cannot deadlock its virtual integration job", async () => {
		const source = await Bun.file(".github/workflows/dev-ci.yml").text();
		const workflowConcurrency = source.match(/group:\s*>-\s*\n\s*\$\{\{[\s\S]*?cancel-in-progress:/)?.[0] ?? "";
		expect(workflowConcurrency).toContain("format('dev-ci-dispatch-{0}', github.run_id)");
		expect(workflowConcurrency).not.toContain("'dev-ci-virtual-integration'");
	});

	// The affected planner selects its own `ci-selftest`/`affected-selftest` task for
	// CI-harness changes, so a planner regression that stops emitting that task also
	// stops the tests that would catch it. This fixed job is the independent rail:
	// it has no planner dependency, so neither relevance nor task emission can hide
	// these tests, and the required affected aggregate fails closed on its result.
	test("runs the CI meta-script unit tests independently of the affected plan", async () => {
		const d = await workflow();
		const meta = requiredJob(d, "ci-meta-tests");
		// No `needs` on purpose: the tests must not be gated by the plan they validate.
		expect(meta.needs ?? []).toEqual([]);
		expect(meta["runs-on"]).toBe("ubuntu-22.04");
		// Non-code events validate nothing in any other job, so this rail shares the
		// planner's metadata-edit / head-only-dispatch skip predicate exactly.
		expect(meta.if).toBe(requiredJob(d, "affected-plan").if);
		expect(checkoutRef(meta.steps)).toBe("${{ github.event.pull_request.head.sha || github.sha }}");
		// A fixed workflow step is only meaningful if it runs installed tests; the
		// tarball order also keeps the invocation unambiguous on every platform.
		const installIndex = meta.steps.findIndex(step => step.run?.trim() === "bun install --frozen-lockfile");
		const testIndex = meta.steps.findIndex(step => step.name === "Run CI meta-script unit tests");
		expect(installIndex).toBeGreaterThan(-1);
		expect(testIndex).toBeGreaterThan(installIndex);
		// `ci-dev-affected.test.ts` drives the live planner, which shells out to
		// `cargo metadata`; the repo-pinned toolchain must be provisioned before the
		// tests, or a cold rustup download can blow the test's 30s budget.
		const rustIndex = meta.steps.findIndex(step => step.uses?.startsWith("dtolnay/rust-toolchain@"));
		expect(rustIndex).toBeGreaterThan(-1);
		expect(meta.steps[rustIndex]!.with).toMatchObject({ toolchain: "nightly-2026-08-12" });
		expect(testIndex).toBeGreaterThan(rustIndex);
		const invocation = namedStep(meta, "Run CI meta-script unit tests").run ?? "";
		expect(invocation.trim().split(/\s+/)).toEqual([
			"bun",
			"test",
			"./scripts/ci-dev-affected.test.ts",
			"./scripts/run-bun-test-files.test.ts",
			"./scripts/dev-ci-guard-topology.test.ts",
			"./scripts/ci-risk-canary-manifest.test.ts",
			"./scripts/ci-virtual-integration.test.ts",
			"./scripts/ci-gjc-state-gates.test.ts",
		]);
		// The planner's own `ci-selftest` command is the definition this fixed rail
		// mirrors, so compare against it: a seventh meta test added to the planner
		// must not leave the independent rail running yesterday's six.
		const plannerSelftest = (await planTargetedTasks(["scripts/dev-ci-guard-topology.test.ts"], [], [])).find(task => task.key === "ci-selftest");
		expect(plannerSelftest?.command.slice(2)).toEqual(
			invocation
				.trim()
				.split(/\s+/)
				.slice(2)
				.map(file => file.replace(/^\.\//, "")),
		);
		const affected = requiredJob(d, "affected");
		expect(affected.needs).toContain("ci-meta-tests");
		// Match the executable comparison, not just the interpolation: echoing the same
		// expression satisfies a substring check while dropping the gate.
		const failClosedRun = namedStep(affected, "Fail closed on producer and live dependency results").run ?? "";
		expect(failClosedRun.split("\n").map(line => line.trim())).toContain("test '${{ needs.ci-meta-tests.result }}' = success");
		expect(failClosedRun).not.toContain("|| true");
		// A skipped or continue-on-error step reports success without running the fixed
		// invocation, so the rail only holds while neither escape hatch is present.
		const testStep = namedStep(meta, "Run CI meta-script unit tests");
		expect(testStep.if).toBeUndefined();
		expect(testStep["continue-on-error"]).toBeUndefined();
		expect(meta["continue-on-error"]).toBeUndefined();
	});

});


describe("dev-ci pull request supersession guard", () => {
	const scriptPath = path.join(import.meta.dir, "ci-pr-supersession-guard.ts");
	const repoRoot = path.join(import.meta.dir, "..");

	async function servedPullRequestRepo(): Promise<{ remote: string; current: string; stale: string }> {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "ci-pr-guard-"));
		tempDirs.push(root);
		const work = path.join(root, "work");
		await fs.mkdir(work);
		const git = (...args: string[]) =>
			$`git -c user.name=ci -c user.email=ci@example.invalid -c commit.gpgsign=false ${args}`.cwd(work).quiet();
		await git("init", "-q", "-b", "main");
		const commit = async (file: string): Promise<string> => {
			await Bun.write(path.join(work, file), file);
			await git("add", file);
			await git("commit", "-q", "-m", file);
			return (await git("rev-parse", "HEAD")).text().trim();
		};
		const stale = await commit("stale");
		const current = await commit("current");
		const served = path.join(root, "repo.git");
		await $`git clone -q --bare ${work} ${served}`.quiet();
		await $`git -C ${served} update-ref refs/pull/7/head ${current}`.quiet();
		return { remote: `file://${served}`, current, stale };
	}

	async function runGuard(env: Record<string, string>) {
		const proc = Bun.spawn(["bun", scriptPath], {
			cwd: repoRoot,
			env: { ...process.env, GITHUB_EVENT_NAME: "pull_request", GUARD_REMOTE: "origin", ...env },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		return { stdout, stderr, exitCode };
	}

	test("accepts only the current PR head and fails closed for superseded or missing refs", async () => {
		const { remote, current, stale } = await servedPullRequestRepo();
		const currentRun = await runGuard({ PR_NUMBER: "7", CI_DEV_SOURCE_SHA: current, GUARD_REMOTE: remote });
		expect(currentRun.exitCode).toBe(0);
		expect(currentRun.stdout).toContain("validation continues");

		const staleRun = await runGuard({ PR_NUMBER: "7", CI_DEV_SOURCE_SHA: stale, GUARD_REMOTE: remote });
		expect(staleRun.exitCode).toBe(1);
		expect(staleRun.stderr).toContain("superseded");

		const missingRun = await runGuard({ PR_NUMBER: "8", CI_DEV_SOURCE_SHA: current, GUARD_REMOTE: remote });
		expect(missingRun.exitCode).toBe(1);
		expect(missingRun.stderr).toContain("could not resolve");

		const invalidRun = await runGuard({ PR_NUMBER: "7", CI_DEV_SOURCE_SHA: "not-a-sha", GUARD_REMOTE: remote });
		expect(invalidRun.exitCode).toBe(1);

		const nonPrRun = await runGuard({ GITHUB_EVENT_NAME: "push", PR_NUMBER: "7", CI_DEV_SOURCE_SHA: stale, GUARD_REMOTE: remote });
		expect(nonPrRun.exitCode).toBe(0);
		expect(nonPrRun.stdout).toContain("skipped");
	});

	test("times out a stalled PR-head lookup, kills git, and fails closed", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "ci-pr-guard-stall-"));
		tempDirs.push(root);
		const bin = path.join(root, "bin");
		await fs.mkdir(bin);
		const pidFile = path.join(root, "git.pid");
		const fakeGit = path.join(bin, "git");
		await Bun.write(fakeGit, `#!/bin/sh\necho $$ > "$GUARD_TEST_PID_FILE"\nexec sleep 30\n`);
		await fs.chmod(fakeGit, 0o755);
		const startedAt = performance.now();
		const stalled = await runGuard({
			PR_NUMBER: "7",
			CI_DEV_SOURCE_SHA: "a".repeat(40),
			GUARD_REMOTE: "origin",
			GUARD_LOOKUP_TIMEOUT_MS: "250",
			GUARD_TEST_PID_FILE: pidFile,
			PATH: `${bin}:${process.env.PATH ?? ""}`,
		});
		expect(stalled.exitCode).toBe(1);
		expect(stalled.stderr).toContain("timed out resolving");
		expect(performance.now() - startedAt).toBeLessThan(5_000);
		const pid = Number.parseInt((await Bun.file(pidFile).text()).trim(), 10);
		expect(Number.isInteger(pid) && pid > 0).toBe(true);
		let alive = true;
		for (let attempt = 0; attempt < 50; attempt += 1) {
			try {
				process.kill(pid, 0);
				await Bun.sleep(20);
			} catch {
				alive = false;
				break;
			}
		}
		expect(alive).toBe(false);
	});
});

async function resolverScript(): Promise<string> {
	const run = namedStep(requiredJob(await workflow(), "resolve-effective-base"), "Resolve effective base").run;
	if (!run) throw new Error("Missing resolve-effective-base run script");
	return run;
}

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

/**
 * Builds a served repository whose dev branch advanced cleanly beyond a stack.
 * `cleanHead` contains the lower target tip and merges cleanly into dev;
 * `upperWithDev` contains dev but not the advanced lower target;
 * `upperWithBoth` contains both; `conflictHead` contains the target but conflicts
 * with dev on shared.txt; `unrelatedDev` is an unrelated root history.
 */
async function stackedRepository(options: { commitDate?: string } = {}): Promise<{
	root: string;
	served: string;
	shas: Record<string, string>;
}> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "dev-ci-stacked-"));
	tempDirs.push(root);
	const work = path.join(root, "work");
	await fs.mkdir(work);
	const dateEnv = options.commitDate
		? { GIT_AUTHOR_DATE: options.commitDate, GIT_COMMITTER_DATE: options.commitDate }
		: {};
	const git = (...args: string[]) =>
		$`git -c user.name=ci -c user.email=ci@example.invalid -c commit.gpgsign=false ${args}`
			.cwd(work)
			.env({ ...process.env, ...dateEnv })
			.quiet();
	const commit = async (files: Record<string, string>, message: string): Promise<string> => {
		for (const [file, content] of Object.entries(files)) await Bun.write(path.join(work, file), content);
		await git("add", "-A");
		await git("commit", "-q", "-m", message);
		return (await git("rev-parse", "HEAD")).text().trim();
	};
	await git("init", "-q", "-b", "dev");
	const base = await commit({ "root.txt": "base\n", "shared.txt": "base\n" }, "base");
	const devTip = await commit({ "shared.txt": "dev\n", "dev.txt": "dev\n" }, "dev-d");
	await git("checkout", "-q", "-b", "lower", base);
	await commit({ "parent.txt": "parent\n" }, "lower-parent");
	await git("checkout", "-q", "-b", "upper");
	await commit({ "child.txt": "child\n" }, "upper-child");
	await git("checkout", "-q", "lower");
	const lowerTip = await commit({ "parent-tip.txt": "parent-tip\n" }, "lower-tip");
	await git("checkout", "-q", "-b", "clean", "upper");
	await git("merge", "-q", "--no-edit", "lower");
	const cleanHead = (await git("rev-parse", "HEAD")).text().trim();
	await git("checkout", "-q", "-b", "conflict", lowerTip);
	const conflictHead = await commit({ "shared.txt": "pr\n" }, "conflict");
	await git("checkout", "-q", "-b", "upper-with-dev", "upper");
	await git("merge", "-q", "--no-edit", "dev");
	const upperWithDev = (await git("rev-parse", "HEAD")).text().trim();
	await git("merge", "-q", "--no-edit", "lower");
	const upperWithBoth = (await git("rev-parse", "HEAD")).text().trim();
	await git("checkout", "-q", "--orphan", "unrelated-dev");
	await git("rm", "-qrf", ".");
	const unrelatedDev = await commit({ "unrelated.txt": "unrelated\n" }, "unrelated");

	const served = path.join(root, "repo.git");
	await $`git clone -q --bare ${work} ${served}`.quiet();
	await $`git -C ${served} config uploadpack.allowAnySHA1InWant true`.quiet();
	// Keep blobs in the initial fetch so the conflict merge verifies local trees
	// without falling back to a promisor lazy-fetch against a partial clone.
	await $`git -C ${served} config uploadpack.allowFilter false`.quiet();
	return {
		root,
		served,
		shas: { base, lowerTip, devTip, cleanHead, conflictHead, upperWithDev, upperWithBoth, unrelatedDev },
	};
}

/**
 * Builds a real criss-cross history whose two best merge bases are `lowerTip`
 * and `sideTip`: dev merged both cleanly, while `head` merged them with a
 * different resolution. A regular Git merge is clean, but a single-base
 * merge-recursive check conflicts on whichever base is chosen.
 */
async function crissCrossRepository(): Promise<{
	root: string;
	served: string;
	shas: Record<string, string>;
}> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "dev-ci-criss-cross-"));
	tempDirs.push(root);
	const work = path.join(root, "work");
	await fs.mkdir(work);
	const git = (...args: string[]) =>
		$`git -c user.name=ci -c user.email=ci@example.invalid -c commit.gpgsign=false ${args}`.cwd(work).quiet();
	const commit = async (files: Record<string, string>, message: string): Promise<string> => {
		for (const [file, content] of Object.entries(files)) await Bun.write(path.join(work, file), content);
		await git("add", "-A");
		await git("commit", "-q", "-m", message);
		return (await git("rev-parse", "HEAD")).text().trim();
	};
	await git("init", "-q", "-b", "dev");
	const base = await commit({ "f.txt": "base\n", "h.txt": "base\n", "target-only.txt": "base\n" }, "base");
	const lowerTip = await commit({ "f.txt": "b\n", "target-only.txt": "lower\n" }, "lower-b");
	await git("checkout", "-q", "-b", "head", base);
	const sideTip = await commit({ "h.txt": "c\n" }, "head-c");
	await git("merge", "-q", "--no-commit", "--no-ff", lowerTip);
	// Resolve the target-only path back to the alternate best base's value so a
	// single-base diff from sideTip omits it while target-to-head still sees it.
	const head = await commit({ "f.txt": "eb\n", "h.txt": "e\n", "target-only.txt": "base\n" }, "head-criss-cross-merge");
	await git("checkout", "-q", "dev");
	await git("merge", "-q", "--no-edit", sideTip);
	const devTip = (await git("rev-parse", "HEAD")).text().trim();

	const served = path.join(root, "repo.git");
	await $`git clone -q --bare ${work} ${served}`.quiet();
	await $`git -C ${served} config uploadpack.allowAnySHA1InWant true`.quiet();
	await $`git -C ${served} config uploadpack.allowFilter true`.quiet();
	return { root, served, shas: { base, lowerTip, sideTip, devTip, head } };
}

async function manyMergeBasesRepository(count: number): Promise<{
	root: string;
	served: string;
	shas: Record<string, string>;
}> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "dev-ci-many-bases-"));
	tempDirs.push(root);
	const work = path.join(root, "work");
	await fs.mkdir(work);
	const git = (...args: string[]) =>
		$`git -c user.name=ci -c user.email=ci@example.invalid -c commit.gpgsign=false ${args}`.cwd(work).quiet();
	const commit = async (files: Record<string, string>, message: string): Promise<string> => {
		for (const [file, content] of Object.entries(files)) await Bun.write(path.join(work, file), content);
		await git("add", "-A");
		await git("commit", "-q", "-m", message);
		return (await git("rev-parse", "HEAD")).text().trim();
	};
	await git("init", "-q", "-b", "dev");
	const base = await commit({ "base.txt": "base\n" }, "base");
	const parents: string[] = [];
	for (let index = 0; index < count; index += 1) {
		await git("checkout", "-q", "-B", `side-${index}`, base);
		parents.push(await commit({ [`side-${index}.txt`]: `${index}\n` }, `side-${index}`));
	}
	const tree = (await git("rev-parse", `${base}^{tree}`)).text().trim();
	const parentArgs = parents.flatMap(parent => ["-p", parent]);
	const devTip = (await git("commit-tree", tree, ...parentArgs, "-m", "dev-octopus")).text().trim();
	const head = (await git("commit-tree", tree, ...parentArgs, "-m", "head-octopus")).text().trim();
	await git("update-ref", "refs/heads/dev", devTip);
	await git("update-ref", "refs/heads/head", head);

	const served = path.join(root, "repo.git");
	await $`git clone -q --bare ${work} ${served}`.quiet();
	await $`git -C ${served} config uploadpack.allowAnySHA1InWant true`.quiet();
	await $`git -C ${served} config uploadpack.allowFilter true`.quiet();
	return { root, served, shas: { base, target: parents[0]!, devTip, head } };
}

async function resolve(
	root: string,
	env: {
		PR_BASE_REF: string;
		PR_BASE_SHA: string;
		PR_HEAD_SHA: string;
		extraEnv?: Record<string, string>;
	},
): Promise<{ exitCode: number; output: string; log: string }> {
	const cwd = await fs.mkdtemp(path.join(root, "runner-"));
	const outputFile = path.join(cwd, "..", `${path.basename(cwd)}.out`);
	await Bun.write(outputFile, "");
	const { extraEnv, ...prEnv } = env;
	const result = await $`bash -c ${await resolverScript()}`
		.cwd(cwd)
		.env({
			...process.env,
			...prEnv,
			EVENT_NAME: "pull_request",
			GITHUB_OUTPUT: outputFile,
			GITHUB_SERVER_URL: `file://${root}`,
			GITHUB_REPOSITORY: "repo",
			...extraEnv,
		})
		.quiet()
		.nothrow();
	return { exitCode: result.exitCode, output: await Bun.file(outputFile).text(), log: `${result.stdout}${result.stderr}` };
}

describe("dev-ci Telegram daemon generation fetch authority", () => {
	test("shallow exact-revision fetches preserve push ancestry and PR/dispatch authority without all-ref history", async () => {
		const job = requiredJob(await workflow(), "telegram-daemon-generation");
		const authority = namedStep(job, "Fetch and prove authoritative guard revisions").run;
		if (!authority) throw new Error("Missing guard authority fetch script");

		const root = await fs.mkdtemp(path.join(os.tmpdir(), "dev-ci-guard-fetch-"));
		tempDirs.push(root);
		const work = path.join(root, "work");
		await fs.mkdir(work);
		const git = (cwd: string, ...args: string[]) =>
			$`git -c user.name=ci -c user.email=ci@example.invalid -c commit.gpgsign=false ${args}`.cwd(cwd).quiet();
		const commit = async (file: string, message: string) => {
			await Bun.write(path.join(work, file), `${message}\n`);
			await git(work, "add", "-A");
			await git(work, "commit", "-q", "-m", message);
			return (await git(work, "rev-parse", "HEAD")).text().trim();
		};
		await git(work, "init", "-q", "-b", "dev");
		const rootCommit = await commit("root.txt", "root");
		const base = await commit("base.txt", "base");
		const eventHead = await commit("event.txt", "event");
		const descendant = await commit("descendant.txt", "descendant");
		await git(work, "checkout", "-q", "-b", "feature", eventHead);
		await git(work, "checkout", "-q", "-b", "release", base);
		await git(work, "checkout", "-q", "-b", "other", rootCommit);
		const unrelated = await commit("other.txt", "other");
		await git(work, "tag", "unrelated-tag", unrelated);
		await git(work, "checkout", "-q", "dev");

		const githubRoot = path.join(root, "github");
		const servedDir = path.join(githubRoot, "owner");
		await fs.mkdir(servedDir, { recursive: true });
		const served = path.join(servedDir, "repo.git");
		await $`git clone -q --bare ${work} ${served}`.quiet();
		await $`git -C ${served} config uploadpack.allowAnySHA1InWant true`.quiet();

		let clients = 0;
		const checkoutHead = async (head: string) => {
			const client = path.join(root, `client-${++clients}`);
			await fs.mkdir(client);
			await git(client, "init", "-q");
			await git(client, "config", "--local", `url.file://${githubRoot}/.insteadOf`, "https://github.com/");
			await git(client, "fetch", "-q", "--no-tags", "--depth=1", served, head);
			await git(client, "checkout", "-q", "--detach", "FETCH_HEAD");
			return client;
		};
		const runFetch = async (eventName: string, head: string, extraEnv: Record<string, string>) => {
			const client = await checkoutHead(head);
			const envFile = path.join(client, "github-env");
			await Bun.write(envFile, "");
			const result = await $`bash -e -c ${authority}`.cwd(client).env({
				...process.env,
				GITHUB_ENV: envFile,
				GUARD_EVENT_NAME: eventName,
				GITHUB_HEAD_SHA: head,
				GITHUB_BASE_SHA: base,
				BASE_REPOSITORY: "owner/repo",
				HEAD_REPOSITORY: "owner/repo",
				GUARD_REPOSITORY: "owner/repo",
				HEAD_REF: "feature",
				BASE_REF: "release",
				...extraEnv,
			}).quiet().nothrow();
			const lines = (await Bun.file(envFile).text()).split("\n").filter(Boolean);
			const values = Object.fromEntries(
				lines.map(line => {
					const separator = line.indexOf("=");
					return [line.slice(0, separator), line.slice(separator + 1)] as const;
				}),
			);
			return { client, status: result.exitCode, output: `${result.stdout}${result.stderr}`, values };
		};
		const refs = async (client: string) => {
			const output = (await git(client, "for-each-ref", "--format=%(refname)", "refs/remotes/guard-head", "refs/tags"))
				.text()
				.trim();
			return output ? output.split("\n").sort() : [];
		};
		const objectExists = async (client: string, sha: string) =>
			(await git(client, "cat-file", "-e", `${sha}^{commit}`).nothrow()).exitCode === 0;

		const pullRequest = await runFetch("pull_request", eventHead, { HEAD_REF: "feature", BASE_REF: "dev" });
		expect(pullRequest.status).toBe(0);
		expect(pullRequest.values).toMatchObject({
			GUARD_CHECKED_OUT_HEAD: eventHead,
			GUARD_HEAD_REF_SHA: eventHead,
			GUARD_HEAD_REF_DESCENDS_FROM_EVENT_HEAD: "",
			GUARD_BASE_OBJECT_SHA: base,
			GUARD_BASE_REF_SHA: "",
		});
		expect(await refs(pullRequest.client)).toEqual(["refs/remotes/guard-head/feature"]);
		expect((await git(pullRequest.client, "rev-parse", "--is-shallow-repository")).text().trim()).toBe("true");
		expect(await objectExists(pullRequest.client, rootCommit)).toBe(false);
		expect(await objectExists(pullRequest.client, unrelated)).toBe(false);

		const movedPullRequest = await runFetch("pull_request", eventHead, { HEAD_REF: "dev", BASE_REF: "dev" });
		expect(movedPullRequest.status).toBe(0);
		expect(movedPullRequest.values.GUARD_HEAD_REF_SHA).toBe(descendant);
		expect(movedPullRequest.values.GUARD_HEAD_REF_SHA).not.toBe(eventHead);

		const dispatch = await runFetch("workflow_dispatch", eventHead, { HEAD_REF: "feature", BASE_REF: "release" });
		expect(dispatch.status).toBe(0);
		expect(dispatch.values).toMatchObject({
			GUARD_CHECKED_OUT_HEAD: eventHead,
			GUARD_HEAD_REF_SHA: eventHead,
			GUARD_HEAD_REF_DESCENDS_FROM_EVENT_HEAD: "",
			GUARD_BASE_OBJECT_SHA: base,
			GUARD_BASE_REF_SHA: base,
		});

		const movedDispatch = await runFetch("workflow_dispatch", eventHead, { HEAD_REF: "feature", BASE_REF: "dev" });
		expect(movedDispatch.status).not.toBe(0);
		expect(movedDispatch.output).toContain(`Dispatch base ref dev resolves to ${descendant}, not ${base}`);
		expect(movedDispatch.values).toEqual({});

		const push = await runFetch("push", eventHead, { HEAD_REF: "dev", BASE_REF: "dev" });
		expect(push.status).toBe(0);
		expect(push.values).toMatchObject({
			GUARD_CHECKED_OUT_HEAD: eventHead,
			GUARD_HEAD_REF_SHA: descendant,
			GUARD_HEAD_REF_DESCENDS_FROM_EVENT_HEAD: "true",
			GUARD_BASE_OBJECT_SHA: base,
			GUARD_BASE_REF_SHA: "",
		});
		expect(await refs(push.client)).toEqual(["refs/remotes/guard-head/dev"]);
		expect((await git(push.client, "rev-parse", "--is-shallow-repository")).text().trim()).toBe("true");
		expect(await objectExists(push.client, rootCommit)).toBe(false);
		expect(await objectExists(push.client, unrelated)).toBe(false);

		const divergedPush = await runFetch("push", eventHead, { HEAD_REF: "other", BASE_REF: "dev" });
		expect(divergedPush.status).not.toBe(0);
		expect(divergedPush.output).toContain("does not descend from immutable event head");
		expect(divergedPush.values).toEqual({});
	});
});

describe("dev-ci Telegram generation on coalesced pushes", () => {
	test("a bump since green cannot cover a second protected change since the previous dev tip", async () => {
		const job = requiredJob(await workflow(), "telegram-daemon-generation");
		const step = namedStep(job, "Verify generation against previous dev tip");
		expect(step.if).toBe("${{ github.event_name == 'push' && github.event.before != needs.resolve-effective-base.outputs.effective_base_sha }}");
		expect(step.env?.PREVIOUS_TIP).toBe("${{ github.event.before }}");
		expect(step["continue-on-error"]).toBeUndefined();
		if (!step.run) throw new Error("Missing previous dev tip generation check");
		expect(step.run).toContain('git fetch --no-tags --depth=1 guard-base "$PREVIOUS_TIP"');

		const root = await fs.mkdtemp(path.join(os.tmpdir(), "dev-ci-generation-"));
		tempDirs.push(root);
		const git = (...args: string[]) =>
			$`git -c user.name=ci -c user.email=ci@example.invalid -c commit.gpgsign=false ${args}`.cwd(root).quiet();
		await git("init", "-q", "-b", "dev");
		const protectedFile = "packages/coding-agent/src/sdk/bus/telegram-daemon.ts";
		const commit = async (revision: string, generation: number) => {
			await Bun.write(path.join(root, protectedFile), `export const behavior = "${revision}";\n`);
			await Bun.write(path.join(root, "generation"), `${generation}\n`);
			await git("add", "-A");
			await git("commit", "-q", "-m", revision);
			return (await git("rev-parse", "HEAD")).text().trim();
		};
		const green = await commit("G", 10);
		const previous = await commit("P", 11);
		const head = await commit("H", 11);
		const served = path.join(root, "served.git");
		await $`git clone -q --bare ${root} ${served}`.quiet();
		await $`git -C ${served} config uploadpack.allowAnySHA1InWant true`.quiet();
		const client = path.join(root, "shallow");
		await $`git clone -q --no-local --depth=1 --no-tags --origin guard-base ${served} ${client}`.quiet();
		await $`git -C ${client} fetch -q --depth=1 --no-tags guard-base ${green}`.quiet();
		expect((await $`git -C ${client} cat-file -e ${previous}`.quiet().nothrow()).exitCode).not.toBe(0);

		const bun = path.join(root, "bun");
		await Bun.write(
			bun,
			`#!/bin/bash
set -eu
[[ "$GITHUB_BASE_SHA" == "$EXPECTED_BASE" && "$GUARD_BASE_OBJECT_SHA" == "$EXPECTED_BASE" ]]
[[ "$GITHUB_HEAD_SHA" == "$(git rev-parse HEAD)" ]]
echo "$*" >> calls
if [[ "\${2:-}" == --check-authority ]]; then exit "$AUTHORITY_STATUS"; fi
[[ "$(git diff --name-only "$GITHUB_BASE_SHA" "$GITHUB_HEAD_SHA" -- ${protectedFile})" == "${protectedFile}" ]]
base=$(git show "$GITHUB_BASE_SHA:generation")
head=$(git show "$GITHUB_HEAD_SHA:generation")
[[ "$head" -gt "$base" ]] || exit 42
`,
		);
		await fs.chmod(bun, 0o755);
		const check = async (script: string, expectedBase: string, authorityStatus = 0) => {
			const calls = path.join(client, "calls");
			await Bun.write(calls, "");
			const result = await $`bash -e -c ${script}`
				.cwd(client)
				.env({
					...process.env,
					PATH: `${root}:${process.env.PATH}`,
					GITHUB_HEAD_SHA: head,
					GITHUB_BASE_SHA: green,
					GUARD_BASE_OBJECT_SHA: green,
					PREVIOUS_TIP: previous,
					EXPECTED_BASE: expectedBase,
					AUTHORITY_STATUS: String(authorityStatus),
				})
				.quiet()
				.nothrow();
			return { status: result.exitCode, calls: (await Bun.file(calls).text()).trim().split("\n") };
		};
		const guard = "scripts/telegram-daemon-generation-guard.ts";
		const authority = `${guard} --check-authority`;
		const baseline = job.steps
			.filter(candidate => candidate.run?.startsWith(`bun ${guard}`))
			.map(candidate => candidate.run);
		expect(await check(baseline.join("\n"), green)).toEqual({ status: 0, calls: [authority, guard] });
		expect(await check(step.run, previous)).toEqual({ status: 42, calls: [authority, guard] });
		expect(await check(step.run, previous, 43)).toEqual({ status: 43, calls: [authority] });
	});
});

describe("dev-ci resolve-effective-base", () => {
	test("pins a cleanly advanced dev stack to its common ancestor with full parent and child paths", async () => {
		const { root, shas } = await stackedRepository();
		const result = await resolve(root, {
			PR_BASE_REF: "lower",
			PR_BASE_SHA: shas.lowerTip,
			PR_HEAD_SHA: shas.cleanHead,
		});
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe(`effective_base_sha=${shas.base}\n`);
		const changed = await $`git -C ${path.join(root, "work")} diff --name-only ${shas.base} ${shas.cleanHead}`.quiet();
		const paths = changed.text().trim().split("\n");
		expect(paths).toContain("parent.txt");
		expect(paths).toContain("child.txt");
	});

	test("uses all best merge bases for criss-cross histories and keeps target-only paths covered", async () => {
		const { root, shas } = await crissCrossRepository();
		const work = path.join(root, "work");
		const bases = await $`git -C ${work} merge-base --all ${shas.devTip} ${shas.head}`.quiet();
		expect(bases.text().trim().split("\n").sort()).toEqual([shas.lowerTip, shas.sideTip].sort());
		const result = await resolve(root, {
			PR_BASE_REF: "lower",
			PR_BASE_SHA: shas.lowerTip,
			PR_HEAD_SHA: shas.head,
		});
		expect(result.exitCode).toBe(0);
		const effective = result.output.trim().replace(/^effective_base_sha=/, "");
		expect([shas.lowerTip, shas.sideTip]).toContain(effective);
		// The alternate base cannot see the target-only path because head restored
		// it to that base's value, but the planner's base union must retain it.
		expect(await collectChangedPaths(work, [shas.sideTip], shas.head)).not.toContain("target-only.txt");
		expect(await collectChangedPaths(work, [shas.lowerTip], shas.head)).toContain("target-only.txt");
		expect(await collectChangedPaths(work, [shas.sideTip, shas.lowerTip], shas.head)).toContain("target-only.txt");
		expect(await collectChangedPaths(work, [effective, shas.lowerTip], shas.head)).toContain("target-only.txt");
		await $`git -C ${work} checkout -q ${shas.head}`.quiet();
		expect(await stateGateChangedFiles(work, { GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_SHA: shas.sideTip })).not.toContain("target-only.txt");
		const stateGateFiles = await stateGateChangedFiles(work, {
			GITHUB_EVENT_NAME: "pull_request",
			GITHUB_BASE_SHA: shas.sideTip,
			CI_DEV_TARGET_BASE_SHA: shas.lowerTip,
		});
		expect(stateGateFiles).toContain("target-only.txt");
	});

	test("uses dev as the comparison base when the stacked head contains dev and its target tip", async () => {
		const { root, shas } = await stackedRepository();
		const result = await resolve(root, {
			PR_BASE_REF: "lower",
			PR_BASE_SHA: shas.lowerTip,
			PR_HEAD_SHA: shas.upperWithBoth,
		});
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe(`effective_base_sha=${shas.devTip}\n`);
	});

	test("rejects criss-cross histories with more than 20 best merge bases", async () => {
		const { root, shas } = await manyMergeBasesRepository(21);
		const result = await resolve(root, {
			PR_BASE_REF: "lower",
			PR_BASE_SHA: shas.target,
			PR_HEAD_SHA: shas.head,
		});
		expect(result.exitCode).toBe(1);
		expect(result.output).toBe("");
		expect(result.log).toContain("best common ancestors");
		expect(result.log).toContain("exceeding merge-recursive's 20-base limit");
	});

	test("rejects a stacked head that contains dev but not its advanced target", async () => {
		const { root, shas } = await stackedRepository();
		const result = await resolve(root, {
			PR_BASE_REF: "lower",
			PR_BASE_SHA: shas.lowerTip,
			PR_HEAD_SHA: shas.upperWithDev,
		});
		expect(result.exitCode).toBe(1);
		expect(result.output).toBe("");
		expect(result.log).toContain(`does not contain target lower at ${shas.lowerTip}`);
	});

	test("rejects a stacked head that conflicts with the pinned dev tip", async () => {
		const { root, shas } = await stackedRepository({ commitDate: "2026-12-23T20:38:45Z" });
		const markerBlob = "1b392f6ec5363516f2bf816cf36e11885bf4fa66";
		expect(shas.devTip).toBe("bb60f7c64d90065fad249621e2cf089587a0f853");
		expect(shas.conflictHead).toBe("d28f2f2adc63f96280f1a48de38abc2040181fe7");
		const result = await resolve(root, {
			PR_BASE_REF: "lower",
			PR_BASE_SHA: shas.lowerTip,
			PR_HEAD_SHA: shas.conflictHead,
			extraEnv: { GIT_TRACE_PACKET: "1" },
		});
		expect(result.exitCode).toBe(1);
		expect(result.output).toBe("");
		expect(result.log).toContain(`conflicts with current dev ${shas.devTip} at common ancestor ${shas.base}`);
		expect(result.log).not.toContain(markerBlob);
	});

	test("rejects unrelated histories without a common ancestor", async () => {
		const { root, served, shas } = await stackedRepository();
		await $`git -C ${served} update-ref refs/heads/dev ${shas.unrelatedDev}`.quiet();
		const result = await resolve(root, {
			PR_BASE_REF: "lower",
			PR_BASE_SHA: shas.lowerTip,
			PR_HEAD_SHA: shas.cleanHead,
		});
		expect(result.exitCode).toBe(1);
		expect(result.output).toBe("");
		expect(result.log).toContain(`shares no common ancestor with current dev ${shas.unrelatedDev}`);
	});

	test("fails closed when Git fetch fails", async () => {
		const { root, shas } = await stackedRepository();
		const result = await resolve(root, {
			PR_BASE_REF: "lower",
			PR_BASE_SHA: shas.lowerTip,
			PR_HEAD_SHA: shas.cleanHead,
			extraEnv: { GITHUB_REPOSITORY: "missing" },
		});
		expect(result.exitCode).not.toBe(0);
		expect(result.output).toBe("");
	});

	test("fails closed when Git integration verification returns an error", async () => {
		const { root, shas } = await stackedRepository();
		const realGit = Bun.which("git");
		if (!realGit) throw new Error("git executable not found");
		const bin = path.join(root, "fake-bin");
		await fs.mkdir(bin);
		const fakeGit = path.join(bin, "git");
		await Bun.write(
			fakeGit,
			`#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = "merge-recursive" ]; then\n    echo "fatal: simulated merge failure" >&2\n    exit 2\n  fi\ndone\nexec "${realGit}" "$@"\n`,
		);
		await fs.chmod(fakeGit, 0o755);
		const result = await resolve(root, {
			PR_BASE_REF: "lower",
			PR_BASE_SHA: shas.lowerTip,
			PR_HEAD_SHA: shas.cleanHead,
			extraEnv: { PATH: `${bin}:${process.env.PATH ?? ""}` },
		});
		expect(result.exitCode).toBe(1);
		expect(result.output).toBe("");
		expect(result.log).toContain("Could not verify clean integration");
	});

	test("keeps the event base for PRs that target dev", async () => {
		const { root, shas } = await stackedRepository();
		const result = await resolve(root, {
			PR_BASE_REF: "dev",
			PR_BASE_SHA: shas.devTip,
			PR_HEAD_SHA: shas.upperWithDev,
		});
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe(`effective_base_sha=${shas.devTip}\n`);
	});

	test("a coalesced push selects green through before, never a newer or unrelated successful run", async () => {
		const { root, shas } = await stackedRepository();
		const dir = path.join(root, "work");
		await $`git checkout -q --detach ${shas.upperWithBoth}`.cwd(dir).quiet();
		for (const name of ["ci-virtual-integration.ts", "ci-risk-canary-manifest.ts"]) {
			await Bun.write(path.join(dir, "scripts", name), Bun.file(path.join(import.meta.dir, name)));
		}
		const gh = path.join(root, "gh");
		await Bun.write(gh, '#!/bin/sh\nprintf "%s\\n" "$GREEN_RUNS"\n');
		await fs.chmod(gh, 0o755);
		const step = namedStep(requiredJob(await workflow(), "resolve-effective-base"), "Pin last green dev push through the previous tip");
		expect(step.if).toBe("${{ github.event_name == 'push' }}");
		expect(step.env?.CI_VI_HEAD_SHA).toBe("${{ github.event.before }}");
		const run = step.run;
		if (!run) throw new Error("Missing push base selection");
		const output = path.join(root, "output");
		const select = async (before: string, greens: string[]) => {
			await Bun.write(output, "");
			const result = await $`bash -c ${run}`.cwd(dir).env({
				...process.env, PATH: `${root}:${process.env.PATH}`, GITHUB_REPOSITORY: "test/repo", GITHUB_OUTPUT: output,
				GITHUB_SHA: shas.upperWithBoth, CI_VI_HEAD_SHA: before,
				GREEN_RUNS: JSON.stringify({ workflow_runs: greens.map((head_sha, i) => ({ id: i + 1, conclusion: "success", head_sha })) }),
			}).quiet().nothrow();
			return { passed: result.exitCode === 0, output: await Bun.file(output).text() };
		};
		expect(await select(shas.devTip, [shas.upperWithBoth, shas.unrelatedDev, shas.base])).toEqual({
			passed: true, output: `effective_base_sha=${shas.base}\n`,
		});
		expect(await collectChangedPaths(dir, [shas.base, shas.devTip], shas.upperWithBoth)).toContain("dev.txt");
		expect(await select(shas.devTip, [])).toEqual({ passed: false, output: "" });
		expect(await select(shas.unrelatedDev, [shas.unrelatedDev])).toEqual({ passed: false, output: "" });
	});

	test("only PR events enter the stack resolver", async () => {
		const { root, shas } = await stackedRepository();
		const result = await resolve(root, {
			PR_BASE_REF: "lower",
			PR_BASE_SHA: shas.lowerTip,
			PR_HEAD_SHA: shas.cleanHead,
			extraEnv: { EVENT_NAME: "push" },
		});
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe("");
	});
});
