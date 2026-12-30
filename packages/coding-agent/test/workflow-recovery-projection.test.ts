import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	isHighRiskChangePath,
	isMigrationChangePath,
	resolveUltragoalValidationApplicability,
} from "@gajae-code/coding-agent/gjc-runtime/ultragoal-validation-policy";
import {
	hashWorkflowRecoveryProjection,
	isWorkflowRecoveryStalled,
	projectLatestRalplanRun,
	projectRalplanFinalRun,
	projectUltragoalRun,
	trackWorkflowRecoveryZeroProgress,
	ZERO_PROGRESS_STALL_THRESHOLD,
} from "@gajae-code/coding-agent/gjc-runtime/workflow-recovery-projection";
import { TempDir } from "@gajae-code/utils";

const SESSION_ID = "sess-4560";

function ralplanRunDir(cwd: string, runId: string): string {
	return path.join(cwd, ".gjc", `_session-${SESSION_ID}`, "plans", "ralplan", runId);
}

function plannerBinding(stage: "planner" | "revision", stageN: number, plannerPath: string, sha256: string) {
	return { stage, stage_n: stageN, path: plannerPath, sha256 };
}

const FINAL_PLAN = `Fix widget parser performance regression.

## Decision
Use bounded lookahead instead of full-buffer regex.

## Accepted Scope
- parser/lookahead.ts
- parser/bench fixture

## Non-Goals
- Rewriting the tokenizer
- CLI flag changes

## Acceptance Criteria
- bun test parser suite passes
- P95 parse latency improves
`;

function ultragoalDir(cwd: string): string {
	return path.join(cwd, ".gjc", `_session-${SESSION_ID}`, "ultragoal");
}

describe("workflow recovery projection (#4560)", () => {
	let tempDir: TempDir;

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-4560-recovery-");
	});

	afterEach(() => {
		tempDir.removeSync();
	});

	it("projects a ralplan final run with scope, non-goals, AC, and digest", async () => {
		const runDir = ralplanRunDir(tempDir.path(), "run-1");
		const digest = crypto.createHash("sha256").update(FINAL_PLAN).digest("hex");
		await Bun.write(
			path.join(runDir, "index.jsonl"),
			`${JSON.stringify({ stage: "planner", stage_n: 1, path: "stage-01-planner.md", sha256: "aa" })}\n${JSON.stringify({ stage: "final", stage_n: 2, path: "stage-02-final.md", sha256: digest })}\n`,
		);
		await Bun.write(path.join(runDir, "stage-02-final.md"), FINAL_PLAN);
		const projection = await projectRalplanFinalRun({ cwd: tempDir.path(), sessionId: SESSION_ID, runId: "run-1" });
		expect(projection).toBeDefined();
		expect(projection?.skill).toBe("ralplan");
		expect(projection?.objective).toContain("widget parser");
		expect(projection?.scope.some(item => item.kind === "non_goal" && item.text.includes("tokenizer"))).toBe(true);
		expect(projection?.acceptanceCriteria.some(text => text.includes("parser suite"))).toBe(true);
		expect(projection?.provenance.sha256).toMatch(/^sha256:/);
		expect(projection?.zeroProgress.fingerprint).toMatch(/^sha256:/);
		expect(projection?.zeroProgress.stalled).toBe(false);
	});

	it("rejects escaped, non-string, and digest-mismatched ralplan artifacts", async () => {
		const outsidePath = path.join(tempDir.path(), "outside.md");
		await Bun.write(outsidePath, "secret outside contract\n");
		for (const [runId, artifactPath, sha256] of [
			["absolute", outsidePath, undefined],
			["relative", "../../../../../outside.md", undefined],
			["typed", 123, undefined],
			["missing-digest", "stage-01-final.md", undefined],
			["digest", "stage-01-final.md", "0".repeat(64)],
		] as const) {
			const runDir = ralplanRunDir(tempDir.path(), runId);
			await Bun.write(path.join(runDir, "stage-01-final.md"), FINAL_PLAN);
			await Bun.write(
				path.join(runDir, "index.jsonl"),
				`${JSON.stringify({ stage: "final", stage_n: 1, path: artifactPath, sha256 })}\n`,
			);
			await expect(
				projectRalplanFinalRun({ cwd: tempDir.path(), sessionId: SESSION_ID, runId }),
			).resolves.toBeUndefined();
		}
	});

	it("rejects a symlinked ralplan run directory", async () => {
		const outsideRunDir = path.join(tempDir.path(), "outside-ralplan-run");
		await fs.mkdir(outsideRunDir, { recursive: true });
		await fs.mkdir(path.dirname(ralplanRunDir(tempDir.path(), "symlinked-run")), { recursive: true });
		await Bun.write(path.join(outsideRunDir, "stage-01-final.md"), FINAL_PLAN);
		const digest = crypto.createHash("sha256").update(FINAL_PLAN).digest("hex");
		await Bun.write(
			path.join(outsideRunDir, "index.jsonl"),
			`${JSON.stringify({ stage: "final", stage_n: 1, path: "stage-01-final.md", sha256: digest })}\n`,
		);
		await fs.symlink(outsideRunDir, ralplanRunDir(tempDir.path(), "symlinked-run"));

		await expect(
			projectRalplanFinalRun({ cwd: tempDir.path(), sessionId: SESSION_ID, runId: "symlinked-run" }),
		).resolves.toBeUndefined();
	});

	it("uses the durable active ralplan run and skips unfinished legacy candidates", async () => {
		const validDir = ralplanRunDir(tempDir.path(), "valid-run");
		await Bun.write(path.join(validDir, "stage-01-final.md"), FINAL_PLAN);
		const validDigest = crypto.createHash("sha256").update(FINAL_PLAN).digest("hex");
		await Bun.write(
			path.join(validDir, "index.jsonl"),
			`${JSON.stringify({ stage: "final", stage_n: 1, path: "stage-01-final.md", sha256: validDigest })}\n`,
		);
		const unfinishedDir = ralplanRunDir(tempDir.path(), "unfinished-run");
		await Bun.write(
			path.join(unfinishedDir, "index.jsonl"),
			`${JSON.stringify({ stage: "planner", stage_n: 1, path: "stage-01-planner.md" })}\n`,
		);
		const discovered = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(discovered?.provenance.runId).toBe("valid-run");

		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			JSON.stringify({ run_id: "unfinished-run" }),
		);
		const activeUnfinished = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(activeUnfinished).toBeUndefined();
	});

	it("keeps planning-stuck recovery terminal instead of reopening review", async () => {
		const runDir = ralplanRunDir(tempDir.path(), "stuck-run");
		await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
		await Bun.write(
			path.join(runDir, "index.jsonl"),
			`${JSON.stringify({
				stage: "planner",
				stage_n: 1,
				path: "stage-01-planner.md",
				sha256: crypto.createHash("sha256").update(FINAL_PLAN).digest("hex"),
			})}\n${JSON.stringify({ event: "planning_stuck", planning_stuck: true })}\n`,
		);
		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			JSON.stringify({ run_id: "stuck-run" }),
		);
		const projection = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(projection?.nextAction).toEqual({ actionClass: "awaiting-approval", detail: "planning-stuck" });
	});

	it("resumes a planner-only run at intent reconciliation, not at consensus review", async () => {
		// Regression for #4560 review P1-1: the manifest requires planner -> intent
		// before Architect/Critic consensus. A compaction in that window previously
		// projected run-plan-review, spending the expensive consensus lanes on a
		// draft whose material intent was never reconciled.
		const runDir = ralplanRunDir(tempDir.path(), "planner-only-run");
		await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
		await Bun.write(
			path.join(runDir, "index.jsonl"),
			`${JSON.stringify({
				stage: "planner",
				stage_n: 1,
				path: "stage-01-planner.md",
				sha256: crypto.createHash("sha256").update(FINAL_PLAN).digest("hex"),
			})}\n`,
		);
		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			JSON.stringify({ run_id: "planner-only-run" }),
		);
		const projection = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(projection?.nextAction.actionClass).toBe("reconcile-intent");
		expect(projection?.nextAction.detail).toBe("planner-without-intent-receipt");
	});

	it("routes Critic recovery only with the verdict bound to the latest stage", async () => {
		const runId = "critic-stage-binding";
		const runDir = ralplanRunDir(tempDir.path(), runId);
		const plannerSha = crypto.createHash("sha256").update(FINAL_PLAN).digest("hex");
		const binding = plannerBinding("planner", 1, "stage-01-planner.md", plannerSha);
		const architectArtifact = "## Architectural Status\n**CLEAR**\n## Code Review Recommendation\n**APPROVE**\n";
		const criticArtifact = "## Verdict\n**OKAY**\n";
		await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
		await Bun.write(path.join(runDir, "stage-02-architect.md"), architectArtifact);
		await Bun.write(path.join(runDir, "stage-03-critic.md"), criticArtifact);
		await Bun.write(
			path.join(runDir, "index.jsonl"),
			[
				{
					stage: "planner",
					stage_n: 1,
					path: "stage-01-planner.md",
					sha256: plannerSha,
				},
				{
					stage: "architect",
					stage_n: 2,
					path: "stage-02-architect.md",
					sha256: crypto.createHash("sha256").update(architectArtifact).digest("hex"),
					planner_receipt: binding,
				},
				{
					stage: "critic",
					stage_n: 3,
					path: "stage-03-critic.md",
					sha256: crypto.createHash("sha256").update(criticArtifact).digest("hex"),
					planner_receipt: binding,
				},
			]
				.map(row => JSON.stringify(row))
				.join("\n"),
		);
		for (const [stageN, lane, verdict, expected] of [
			[2, "critic", "OKAY", "run-plan-review"],
			[2, "critic", "ITERATE", "run-plan-review"],
			[undefined, "critic", "OKAY", "run-plan-review"],
			[3, "architect", "CLEAR", "run-plan-review"],
			[3, "critic", "OKAY", "reconcile-intent"],
			[3, "critic", "ITERATE", "awaiting-approval"],
			[3, "critic", "REJECT", "awaiting-approval"],
		] as const) {
			await Bun.write(
				path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
				JSON.stringify({
					run_id: runId,
					last_review_verdict: verdict,
					last_review_verdict_lane: lane,
					last_review_verdict_stage_n: stageN,
				}),
			);
			const projection = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
			expect(projection?.nextAction.actionClass).toBe(expected);
			if (expected === "run-plan-review") {
				expect(projection?.nextAction.detail).toBe(
					"Recover the existing Critic receipt before any fresh lane spawn: read this run's index.jsonl and latest Critic artifact; verify its path and SHA-256 against the index. Replay gjc ralplan --write with the same run, session, stage and stage_n, unchanged artifact, and --lane-verdict matching its explicit Verdict section. Reload durable state before routing. If provenance or verdict cannot be verified, stop and report a recovery blocker; do not start a fresh review.",
				);
			}
		}
	});

	it("projects exact replay and rebinding instructions for intact base-era indexed review rows before re-projecting", async () => {
		const runId = "legacy-indexed-rebind";
		const runDir = ralplanRunDir(tempDir.path(), runId);
		const criticArtifact = "## Verdict\n**OKAY**\n";
		const architectArtifact = "## Architectural Status\n**CLEAR**\n## Code Review Recommendation\n**APPROVE**\n";
		const plannerSha = crypto.createHash("sha256").update(FINAL_PLAN).digest("hex");
		const architectSha = crypto.createHash("sha256").update(architectArtifact).digest("hex");
		const criticSha = crypto.createHash("sha256").update(criticArtifact).digest("hex");
		await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
		await Bun.write(path.join(runDir, "stage-02-architect.md"), architectArtifact);
		await Bun.write(path.join(runDir, "stage-03-critic.md"), criticArtifact);
		const plannerRow = { stage: "planner", stage_n: 1, path: "stage-01-planner.md", sha256: plannerSha };
		const baseRows = [
			plannerRow,
			{ stage: "architect", stage_n: 2, path: "stage-02-architect.md", sha256: architectSha },
			{ stage: "critic", stage_n: 3, path: "stage-03-critic.md", sha256: criticSha },
		];
		await Bun.write(path.join(runDir, "index.jsonl"), baseRows.map(row => JSON.stringify(row)).join("\n"));
		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			JSON.stringify({
				run_id: runId,
				last_review_verdict: "OKAY",
				last_review_verdict_lane: "critic",
				last_review_verdict_stage_n: 3,
			}),
		);
		const before = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(before?.nextAction.actionClass).toBe("run-plan-review");
		const detail = before?.nextAction.detail ?? "";
		expect(detail).toContain("base-era indexed review receipts");
		expect(detail).toContain("re-project recovery");
		expect(detail).toContain(
			"--stage architect --stage_n 2 --artifact-env GJC_RALPLAN_ARTIFACT --lane-verdict CLEAR --json",
		);
		expect(detail).toContain(
			"--stage critic --stage_n 3 --artifact-env GJC_RALPLAN_ARTIFACT --lane-verdict OKAY --json",
		);
		expect(detail).toContain(path.join(runDir, "stage-02-architect.md"));
		expect(detail).toContain(path.join(runDir, "stage-03-critic.md"));
		expect(detail).toContain(architectSha);
		expect(detail).toContain(criticSha);
		expect(detail).toContain(`session ${SESSION_ID} and run ${runId}`);
		const binding = plannerBinding("planner", 1, "stage-01-planner.md", plannerSha);
		const reboundRows = [
			...baseRows,
			{
				stage: "architect",
				stage_n: 2,
				path: "stage-02-architect.md",
				sha256: architectSha,
				planner_receipt: binding,
			},
			{ stage: "critic", stage_n: 3, path: "stage-03-critic.md", sha256: criticSha, planner_receipt: binding },
		];
		await Bun.write(path.join(runDir, "index.jsonl"), reboundRows.map(row => JSON.stringify(row)).join("\n"));
		const after = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(after?.nextAction.actionClass).toBe("reconcile-intent");
	});

	it("keeps unverifiable and state-mismatched base-era indexed review rows blocked", async () => {
		for (const mode of ["digest", "disagreement"] as const) {
			const runId = `legacy-indexed-blocked-${mode}`;
			const runDir = ralplanRunDir(tempDir.path(), runId);
			const criticArtifact = mode === "disagreement" ? "## Verdict\n**REJECT**\n" : "## Verdict\n**OKAY**\n";
			const architectArtifact = "## Architectural Status\n**CLEAR**\n## Code Review Recommendation\n**APPROVE**\n";
			const plannerSha = crypto.createHash("sha256").update(FINAL_PLAN).digest("hex");
			const architectSha = crypto.createHash("sha256").update(architectArtifact).digest("hex");
			const criticSha =
				mode === "digest" ? "0".repeat(64) : crypto.createHash("sha256").update(criticArtifact).digest("hex");
			await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
			await Bun.write(path.join(runDir, "stage-02-architect.md"), architectArtifact);
			await Bun.write(path.join(runDir, "stage-03-critic.md"), criticArtifact);
			await Bun.write(
				path.join(runDir, "index.jsonl"),
				[
					{ stage: "planner", stage_n: 1, path: "stage-01-planner.md", sha256: plannerSha },
					{ stage: "architect", stage_n: 2, path: "stage-02-architect.md", sha256: architectSha },
					{ stage: "critic", stage_n: 3, path: "stage-03-critic.md", sha256: criticSha },
				]
					.map(row => JSON.stringify(row))
					.join("\n"),
			);
			await Bun.write(
				path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
				JSON.stringify({
					run_id: runId,
					last_review_verdict: "OKAY",
					last_review_verdict_lane: "critic",
					last_review_verdict_stage_n: 3,
				}),
			);
			const projection = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
			expect(projection?.nextAction).toEqual({
				actionClass: "awaiting-approval",
				detail:
					"Critic OKAY requires a matching Architect receipt for the same active run and Planner pass before intent reconciliation. Stop and report the missing Architect lane; do not start a fresh review.",
			});
		}
	});

	it("routes a verified non-OKAY Critic receipt to revision and blocks state/artifact disagreement", async () => {
		for (const [stateVerdict, artifactVerdict, expected] of [
			["OKAY", "ITERATE", "revise-plan"],
			["OKAY", "REJECT", "revise-plan"],
			["ITERATE", "OKAY", "awaiting-approval"],
			["REJECT", "OKAY", "awaiting-approval"],
		] as const) {
			const runId = `critic-verdict-${stateVerdict}-${artifactVerdict}`;
			const runDir = ralplanRunDir(tempDir.path(), runId);
			const criticArtifact = `## Verdict\n**${artifactVerdict}**\n`;
			const architectArtifact = "## Architectural Status\n**CLEAR**\n## Code Review Recommendation\n**APPROVE**\n";
			const plannerSha = crypto.createHash("sha256").update(FINAL_PLAN).digest("hex");
			const binding = plannerBinding("planner", 1, "stage-01-planner.md", plannerSha);
			await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
			await Bun.write(path.join(runDir, "stage-02-architect.md"), architectArtifact);
			await Bun.write(path.join(runDir, "stage-03-critic.md"), criticArtifact);
			await Bun.write(
				path.join(runDir, "index.jsonl"),
				[
					{ stage: "planner", stage_n: 1, path: "stage-01-planner.md", sha256: plannerSha },
					{
						stage: "architect",
						stage_n: 2,
						path: "stage-02-architect.md",
						sha256: crypto.createHash("sha256").update(architectArtifact).digest("hex"),
						planner_receipt: binding,
					},
					{
						stage: "critic",
						stage_n: 3,
						path: "stage-03-critic.md",
						sha256: crypto.createHash("sha256").update(criticArtifact).digest("hex"),
						planner_receipt: binding,
					},
				]
					.map(row => JSON.stringify(row))
					.join("\n"),
			);
			await Bun.write(
				path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
				JSON.stringify({
					run_id: runId,
					last_review_verdict: stateVerdict,
					last_review_verdict_lane: "critic",
					last_review_verdict_stage_n: 3,
				}),
			);
			const projection = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
			expect(projection?.nextAction.actionClass).toBe(expected);
		}
	});

	it("reconciles a clean join when review receipts share the Planner stage_n", async () => {
		const runId = "same-stage-indexed-receipts";
		const runDir = ralplanRunDir(tempDir.path(), runId);
		const criticArtifact = "## Verdict\n**OKAY**\n";
		const architectArtifact = "## Architectural Status\n**CLEAR**\n## Code Review Recommendation\n**APPROVE**\n";
		const plannerSha = crypto.createHash("sha256").update(FINAL_PLAN).digest("hex");
		const binding = plannerBinding("planner", 1, "stage-01-planner.md", plannerSha);
		await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
		await Bun.write(path.join(runDir, "stage-01-critic.md"), criticArtifact);
		await Bun.write(path.join(runDir, "stage-01-architect.md"), architectArtifact);
		await Bun.write(
			path.join(runDir, "index.jsonl"),
			[
				{
					stage: "planner",
					stage_n: 1,
					path: "stage-01-planner.md",
					sha256: plannerSha,
				},
				{
					stage: "architect",
					stage_n: 1,
					path: "stage-01-architect.md",
					sha256: crypto.createHash("sha256").update(architectArtifact).digest("hex"),
					planner_receipt: binding,
				},
				{
					stage: "critic",
					stage_n: 1,
					path: "stage-01-critic.md",
					sha256: crypto.createHash("sha256").update(criticArtifact).digest("hex"),
					planner_receipt: binding,
				},
			]
				.map(row => JSON.stringify(row))
				.join("\n"),
		);
		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			JSON.stringify({
				run_id: runId,
				last_review_verdict: "OKAY",
				last_review_verdict_lane: "critic",
				last_review_verdict_stage_n: 1,
			}),
		);
		const projection = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(projection?.nextAction.actionClass).toBe("reconcile-intent");
	});

	it("projects the same-pass join after a replayed Architect receipt becomes the latest index row", async () => {
		const runId = "architect-latest-replay-join";
		const runDir = ralplanRunDir(tempDir.path(), runId);
		const criticArtifact = "## Verdict\n**OKAY**\n";
		const architectArtifact = "## Architectural Status\n**CLEAR**\n## Code Review Recommendation\n**APPROVE**\n";
		const plannerSha = crypto.createHash("sha256").update(FINAL_PLAN).digest("hex");
		const binding = plannerBinding("planner", 1, "stage-01-planner.md", plannerSha);
		await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
		await Bun.write(path.join(runDir, "stage-01-critic.md"), criticArtifact);
		await Bun.write(path.join(runDir, "stage-01-architect.md"), architectArtifact);
		await Bun.write(
			path.join(runDir, "index.jsonl"),
			[
				{
					stage: "planner",
					stage_n: 1,
					path: "stage-01-planner.md",
					sha256: plannerSha,
				},
				{
					stage: "critic",
					stage_n: 1,
					path: "stage-01-critic.md",
					sha256: crypto.createHash("sha256").update(criticArtifact).digest("hex"),
					planner_receipt: binding,
				},
				{
					stage: "architect",
					stage_n: 1,
					path: "stage-01-architect.md",
					sha256: crypto.createHash("sha256").update(architectArtifact).digest("hex"),
					planner_receipt: binding,
				},
			]
				.map(row => JSON.stringify(row))
				.join("\n"),
		);
		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			JSON.stringify({
				run_id: runId,
				last_review_verdict: "CLEAR",
				last_review_verdict_lane: "architect",
				last_review_verdict_stage_n: 1,
			}),
		);
		const projection = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(projection?.nextAction.actionClass).toBe("reconcile-intent");
	});

	it.each([
		"COMMENT",
		"REQUEST CHANGES",
	])("routes a CLEAR Architect receipt with %s recommendation to planner revision", async recommendation => {
		const runId = `architect-non-approve-${recommendation.replaceAll(" ", "-")}`;
		const runDir = ralplanRunDir(tempDir.path(), runId);
		const criticArtifact = "## Verdict\n**OKAY**\n";
		const architectArtifact = `## Architectural Status\n**CLEAR**\n## Code Review Recommendation\n**${recommendation}**\n`;
		const plannerSha = crypto.createHash("sha256").update(FINAL_PLAN).digest("hex");
		const binding = plannerBinding("planner", 1, "stage-01-planner.md", plannerSha);
		await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
		await Bun.write(path.join(runDir, "stage-01-critic.md"), criticArtifact);
		await Bun.write(path.join(runDir, "stage-01-architect.md"), architectArtifact);
		await Bun.write(
			path.join(runDir, "index.jsonl"),
			[
				{
					stage: "planner",
					stage_n: 1,
					path: "stage-01-planner.md",
					sha256: plannerSha,
				},
				{
					stage: "critic",
					stage_n: 1,
					path: "stage-01-critic.md",
					sha256: crypto.createHash("sha256").update(criticArtifact).digest("hex"),
					planner_receipt: binding,
				},
				{
					stage: "architect",
					stage_n: 1,
					path: "stage-01-architect.md",
					sha256: crypto.createHash("sha256").update(architectArtifact).digest("hex"),
					planner_receipt: binding,
				},
			]
				.map(row => JSON.stringify(row))
				.join("\n"),
		);
		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			JSON.stringify({
				run_id: runId,
				last_review_verdict: "CLEAR",
				last_review_verdict_lane: "architect",
				last_review_verdict_stage_n: 1,
			}),
		);
		const projection = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(projection?.nextAction.actionClass).toBe("revise-plan");
	});

	it("fails closed when an Architect-latest same-pass receipt no longer matches its index digest", async () => {
		const runId = "architect-latest-tampered";
		const runDir = ralplanRunDir(tempDir.path(), runId);
		const criticArtifact = "## Verdict\n**OKAY**\n";
		const architectArtifact = "## Architectural Status\n**CLEAR**\n## Code Review Recommendation\n**APPROVE**\n";
		await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
		await Bun.write(path.join(runDir, "stage-01-critic.md"), criticArtifact);
		await Bun.write(path.join(runDir, "stage-01-architect.md"), "## Architectural Status\n**BLOCK**\n");
		await Bun.write(
			path.join(runDir, "index.jsonl"),
			[
				{
					stage: "planner",
					stage_n: 1,
					path: "stage-01-planner.md",
					sha256: crypto.createHash("sha256").update(FINAL_PLAN).digest("hex"),
				},
				{
					stage: "critic",
					stage_n: 1,
					path: "stage-01-critic.md",
					sha256: crypto.createHash("sha256").update(criticArtifact).digest("hex"),
				},
				{
					stage: "architect",
					stage_n: 1,
					path: "stage-01-architect.md",
					sha256: crypto.createHash("sha256").update(architectArtifact).digest("hex"),
				},
			]
				.map(row => JSON.stringify(row))
				.join("\n"),
		);
		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			JSON.stringify({ run_id: runId }),
		);
		const projection = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(projection?.nextAction).toEqual({
			actionClass: "awaiting-approval",
			detail:
				"Critic artifact recovery blocker: interrupted artifacts are ambiguous or unverifiable. Stop and report; do not start a fresh review.",
		});
	});

	it("does not join an Architect receipt from a superseded Planner pass", async () => {
		const runId = "superseded-pass-architect";
		const runDir = ralplanRunDir(tempDir.path(), runId);
		const criticArtifact = "## Verdict\n**OKAY**\n";
		const architectArtifact = "## Architectural Status\n**CLEAR**\n## Code Review Recommendation\n**APPROVE**\n";
		await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
		await Bun.write(path.join(runDir, "stage-01-architect.md"), architectArtifact);
		await Bun.write(path.join(runDir, "stage-02-revision.md"), FINAL_PLAN);
		await Bun.write(path.join(runDir, "stage-02-critic.md"), criticArtifact);
		const planSha = crypto.createHash("sha256").update(FINAL_PLAN).digest("hex");
		await Bun.write(
			path.join(runDir, "index.jsonl"),
			[
				{ stage: "planner", stage_n: 1, path: "stage-01-planner.md", sha256: planSha },
				{
					stage: "architect",
					stage_n: 1,
					path: "stage-01-architect.md",
					sha256: crypto.createHash("sha256").update(architectArtifact).digest("hex"),
				},
				{ stage: "revision", stage_n: 2, path: "stage-02-revision.md", sha256: planSha },
				{
					stage: "critic",
					stage_n: 2,
					path: "stage-02-critic.md",
					sha256: crypto.createHash("sha256").update(criticArtifact).digest("hex"),
				},
			]
				.map(row => JSON.stringify(row))
				.join("\n"),
		);
		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			JSON.stringify({
				run_id: runId,
				last_review_verdict: "OKAY",
				last_review_verdict_lane: "critic",
				last_review_verdict_stage_n: 2,
			}),
		);
		const projection = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(projection?.nextAction).toEqual({
			actionClass: "awaiting-approval",
			detail:
				"Critic OKAY requires a matching Architect receipt for the same active run and Planner pass before intent reconciliation. Stop and report the missing Architect lane; do not start a fresh review.",
		});
	});

	it("recovers an unindexed Critic receipt sharing the Planner stage_n", async () => {
		const runId = "same-stage-orphan-critic";
		const runDir = ralplanRunDir(tempDir.path(), runId);
		await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
		const criticArtifact = "## Verdict\n**ITERATE**\n";
		await Bun.write(path.join(runDir, "stage-01-critic.md"), criticArtifact);
		await Bun.write(
			path.join(runDir, "index.jsonl"),
			JSON.stringify({
				stage: "planner",
				stage_n: 1,
				path: "stage-01-planner.md",
				sha256: crypto.createHash("sha256").update(FINAL_PLAN).digest("hex"),
			}),
		);
		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			JSON.stringify({ run_id: runId }),
		);
		const projection = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(projection?.nextAction.actionClass).toBe("run-plan-review");
		const detail = projection?.nextAction.detail ?? "";
		expect(detail).toContain("Recover the unindexed Critic receipt");
		expect(detail).toContain("--stage_n 1");
		expect(detail).toContain("The Planner stage_n matches the Critic stage_n 1;");
		expect(detail).toContain(crypto.createHash("sha256").update(criticArtifact).digest("hex"));
	});

	it("recovers an unindexed Architect receipt sharing the Planner and Critic stage_n", async () => {
		const runId = "same-stage-orphan-architect";
		const runDir = ralplanRunDir(tempDir.path(), runId);
		await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
		const criticArtifact = "## Verdict\n**OKAY**\n";
		await Bun.write(path.join(runDir, "stage-01-critic.md"), criticArtifact);
		const architectArtifact = "## Architectural Status\n**CLEAR**\n## Code Review Recommendation\n**APPROVE**\n";
		await Bun.write(path.join(runDir, "stage-01-architect.md"), architectArtifact);
		await Bun.write(
			path.join(runDir, "index.jsonl"),
			[
				{
					stage: "planner",
					stage_n: 1,
					path: "stage-01-planner.md",
					sha256: crypto.createHash("sha256").update(FINAL_PLAN).digest("hex"),
				},
				{
					stage: "critic",
					stage_n: 1,
					path: "stage-01-critic.md",
					sha256: crypto.createHash("sha256").update(criticArtifact).digest("hex"),
				},
			]
				.map(row => JSON.stringify(row))
				.join("\n"),
		);
		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			JSON.stringify({
				run_id: runId,
				last_review_verdict: "OKAY",
				last_review_verdict_lane: "critic",
				last_review_verdict_stage_n: 1,
			}),
		);
		const projection = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(projection?.nextAction.actionClass).toBe("run-plan-review");
		const detail = projection?.nextAction.detail ?? "";
		expect(detail).toContain("Recover the unindexed Architect receipt");
		expect(detail).toContain("--stage_n 1");
		expect(detail).toContain("The Planner stage_n matches the Architect stage_n 1;");
		expect(detail).toContain(crypto.createHash("sha256").update(architectArtifact).digest("hex"));
	});

	it("recovers indexed Critic receipts through the Windows-safe artifact reader", async () => {
		const runId = "windows-indexed-critic";
		const runDir = ralplanRunDir(tempDir.path(), runId);
		await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
		await Bun.write(
			path.join(runDir, "index.jsonl"),
			[
				{
					stage: "planner",
					stage_n: 1,
					path: "stage-01-planner.md",
					sha256: crypto.createHash("sha256").update(FINAL_PLAN).digest("hex"),
				},
				{ stage: "critic", stage_n: 2, path: "stage-02-critic.md" },
			]
				.map(row => JSON.stringify(row))
				.join("\n"),
		);
		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			JSON.stringify({ run_id: runId }),
		);
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		try {
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			const projection = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
			expect(projection?.nextAction.actionClass).toBe("run-plan-review");
			expect(projection?.nextAction.detail).toContain(
				"Recover the existing Critic receipt before any fresh lane spawn",
			);
		} finally {
			if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
		}
	});

	it("recovers artifact-before-index Critic receipts through the Windows-safe artifact reader", async () => {
		const runId = "windows-orphan-critic";
		const runDir = ralplanRunDir(tempDir.path(), runId);
		await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
		await Bun.write(
			path.join(runDir, "index.jsonl"),
			[
				{
					stage: "planner",
					stage_n: 1,
					path: "stage-01-planner.md",
					sha256: crypto.createHash("sha256").update(FINAL_PLAN).digest("hex"),
				},
				{ stage: "architect", stage_n: 2, path: "stage-02-architect.md" },
			]
				.map(row => JSON.stringify(row))
				.join("\n"),
		);
		const artifactPath = path.join(runDir, "stage-02-critic.md");
		const content = "## Verdict\n**ITERATE**\n";
		await Bun.write(artifactPath, content);
		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			JSON.stringify({ run_id: runId }),
		);
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		try {
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			const projection = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
			expect(projection?.nextAction.actionClass).toBe("run-plan-review");
			expect(projection?.nextAction.detail).toContain(artifactPath);
			expect(projection?.nextAction.detail).toContain(crypto.createHash("sha256").update(content).digest("hex"));
			expect(projection?.nextAction.detail).toContain("--stage_n 2 --artifact");
			expect(projection?.nextAction.detail).toContain("--lane-verdict ITERATE");
		} finally {
			if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
		}
	});

	it.each([
		"orphan-critic",
		"orphan ' {{verdict}} & critic",
	])("recovers unindexed Critic %s and blocks unverifiable orphans", async runId => {
		const runDir = ralplanRunDir(tempDir.path(), runId);
		await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
		await Bun.write(
			path.join(runDir, "index.jsonl"),
			[
				{
					stage: "planner",
					stage_n: 1,
					path: "stage-01-planner.md",
					sha256: crypto.createHash("sha256").update(FINAL_PLAN).digest("hex"),
				},
				{ stage: "architect", stage_n: 2, path: "stage-02-architect.md" },
			]
				.map(row => JSON.stringify(row))
				.join("\n"),
		);
		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			JSON.stringify({ run_id: runId }),
		);
		const artifactPath = path.join(runDir, "stage-02-critic.md");
		const content = "## Verdict\n**OKAY**\n";
		await Bun.write(artifactPath, content);
		const projection = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(projection?.nextAction.actionClass).toBe("run-plan-review");
		expect(projection?.nextAction.detail).toContain("gjc ralplan --write");
		expect(projection?.nextAction.detail).toContain("--stage_n 2");
		expect(projection?.nextAction.detail).toContain("--lane-verdict OKAY");
		expect(projection?.nextAction.detail).toContain(artifactPath);
		expect(projection?.nextAction.detail).toContain(crypto.createHash("sha256").update(content).digest("hex"));
		expect(projection?.nextAction.detail).toContain(
			`Before replay, read the original Critic artifact and interrupted assignment and verify that both identify the same Planner receipt: path ${path.join(runDir, "stage-01-planner.md")}, sha256 sha256:${crypto.createHash("sha256").update(FINAL_PLAN).digest("hex")}, stage_n 1.`,
		);
		expect(projection?.nextAction.detail).toContain(
			"The Planner stage_n is distinct from the Critic stage_n 2; verify that the interrupted Critic assignment uses that Critic stage_n too.",
		);
		expect(projection?.nextAction.detail).toContain(
			"If the assignment or reviewed Planner receipt is missing, unverifiable, or mismatched in path, digest, or pass, stop and report a recovery blocker; do not replay or start a fresh review. Only after this provenance check, verify",
		);
		expect(projection?.nextAction.detail).toContain(
			`Verify the current session and active RALPLAN run state identify session ${SESSION_ID} and run ${runId}.`,
		);
		expect(projection?.nextAction.detail).toContain(
			`invoke the Bash tool with only env GJC_RALPLAN_ARTIFACT set to the exact artifact bytes, and run \`gjc ralplan --write --stage critic --stage_n 2 --artifact-env GJC_RALPLAN_ARTIFACT --lane-verdict OKAY --json\`.`,
		);
		expect(projection?.nextAction.detail).not.toContain("GJC_RALPLAN_RUN_ID");
		expect(projection?.nextAction.detail).not.toContain("GJC_SESSION_ID set to");
		expect(projection?.nextAction.detail).not.toContain("'\\''");
		expect(projection?.nextAction.detail).not.toContain(`--artifact ${artifactPath}`);
		await Bun.write(artifactPath, "## Verdict\n**OKAY**\n## Verdict\n**REJECT**\n");
		const blocked = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(blocked?.nextAction.actionClass).toBe("awaiting-approval");
		expect(blocked?.nextAction.detail).toBe(
			"Critic artifact recovery blocker: interrupted artifacts are ambiguous or unverifiable. Stop and report; do not start a fresh review.",
		);
	});

	it.each([
		undefined,
		0,
		1.5,
		1000,
		"1",
	])("blocks orphan replay when the Planner receipt stage_n is %s", async stageN => {
		const runId = "orphan-invalid-planner-receipt";
		const runDir = ralplanRunDir(tempDir.path(), runId);
		await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
		await Bun.write(path.join(runDir, "stage-02-critic.md"), "## Verdict\n**OKAY**\n");
		await Bun.write(
			path.join(runDir, "index.jsonl"),
			JSON.stringify({
				stage: "planner",
				stage_n: stageN,
				path: "stage-01-planner.md",
				sha256: crypto.createHash("sha256").update(FINAL_PLAN).digest("hex"),
			}),
		);
		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			JSON.stringify({ run_id: runId }),
		);
		const projection = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(projection?.nextAction).toEqual({
			actionClass: "awaiting-approval",
			detail:
				"Critic artifact recovery blocker: interrupted artifacts are ambiguous or unverifiable. Stop and report; do not start a fresh review.",
		});
	});

	it("recovers a lower-stage same-pass orphan Critic when a newer Architect sibling receipt is valid", async () => {
		const runId = "orphan-lower-stage-valid-sibling";
		const runDir = ralplanRunDir(tempDir.path(), runId);
		const criticArtifact = "## Verdict\n**OKAY**\n";
		const architectArtifact = "## Architectural Status\n**CLEAR**\n## Code Review Recommendation\n**APPROVE**\n";
		const plannerSha = crypto.createHash("sha256").update(FINAL_PLAN).digest("hex");
		await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
		await Bun.write(path.join(runDir, "stage-02-critic.md"), criticArtifact);
		await Bun.write(path.join(runDir, "stage-03-architect.md"), architectArtifact);
		await Bun.write(
			path.join(runDir, "index.jsonl"),
			[
				{ stage: "planner", stage_n: 1, path: "stage-01-planner.md", sha256: plannerSha },
				{
					stage: "architect",
					stage_n: 3,
					path: "stage-03-architect.md",
					sha256: crypto.createHash("sha256").update(architectArtifact).digest("hex"),
					planner_receipt: plannerBinding("planner", 1, "stage-01-planner.md", plannerSha),
				},
			]
				.map(row => JSON.stringify(row))
				.join("\n"),
		);
		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			JSON.stringify({
				run_id: runId,
				last_review_verdict: "CLEAR",
				last_review_verdict_lane: "architect",
				last_review_verdict_stage_n: 3,
			}),
		);
		const projection = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(projection?.nextAction.actionClass).toBe("run-plan-review");
		const detail = projection?.nextAction.detail ?? "";
		expect(detail).toContain("Recover the unindexed Critic receipt");
		expect(detail).toContain("--stage_n 2");
		expect(detail).toContain(path.join(runDir, "stage-02-critic.md"));
		expect(detail).toContain(crypto.createHash("sha256").update(criticArtifact).digest("hex"));
	});

	it("fails closed when a lower-stage same-pass orphan has an unverifiable newer Architect sibling", async () => {
		const runId = "orphan-lower-stage-invalid-sibling";
		const runDir = ralplanRunDir(tempDir.path(), runId);
		await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
		await Bun.write(path.join(runDir, "stage-02-critic.md"), "## Verdict\n**OKAY**\n");
		await Bun.write(
			path.join(runDir, "index.jsonl"),
			[
				{
					stage: "planner",
					stage_n: 1,
					path: "stage-01-planner.md",
					sha256: crypto.createHash("sha256").update(FINAL_PLAN).digest("hex"),
				},
				{ stage: "architect", stage_n: 3, path: "stage-03-architect.md", sha256: "aa" },
			]
				.map(row => JSON.stringify(row))
				.join("\n"),
		);
		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			JSON.stringify({ run_id: runId }),
		);
		const projection = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(projection?.nextAction).toEqual({
			actionClass: "awaiting-approval",
			detail:
				"Critic artifact recovery blocker: interrupted artifacts are ambiguous or unverifiable. Stop and report; do not start a fresh review.",
		});
	});

	it("fails closed when a lower-stage orphan would rewind a newer same-lane Critic stage", async () => {
		const runId = "orphan-lower-stage-same-lane";
		const runDir = ralplanRunDir(tempDir.path(), runId);
		await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
		await Bun.write(path.join(runDir, "stage-02-critic.md"), "## Verdict\n**OKAY**\n");
		await Bun.write(path.join(runDir, "stage-03-critic.md"), "## Verdict\n**ITERATE**\n");
		await Bun.write(
			path.join(runDir, "index.jsonl"),
			[
				{
					stage: "planner",
					stage_n: 1,
					path: "stage-01-planner.md",
					sha256: crypto.createHash("sha256").update(FINAL_PLAN).digest("hex"),
				},
				{ stage: "critic", stage_n: 3, path: "stage-03-critic.md", sha256: "bb" },
			]
				.map(row => JSON.stringify(row))
				.join("\n"),
		);
		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			JSON.stringify({ run_id: runId }),
		);
		const projection = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(projection?.nextAction).toEqual({
			actionClass: "awaiting-approval",
			detail:
				"Critic artifact recovery blocker: interrupted artifacts are ambiguous or unverifiable. Stop and report; do not start a fresh review.",
		});
	});

	it("derives the join from verified same-pass receipts when a replayed lower-stage Critic follows a newer Architect row", async () => {
		for (const [criticVerdict, expected] of [
			["OKAY", "reconcile-intent"],
			["ITERATE", "revise-plan"],
		] as const) {
			const runId = `replayed-lower-stage-join-${criticVerdict.toLowerCase()}`;
			const runDir = ralplanRunDir(tempDir.path(), runId);
			const criticArtifact = `## Verdict\n**${criticVerdict}**\n`;
			const architectArtifact = "## Architectural Status\n**CLEAR**\n## Code Review Recommendation\n**APPROVE**\n";
			const plannerSha = crypto.createHash("sha256").update(FINAL_PLAN).digest("hex");
			const binding = plannerBinding("planner", 1, "stage-01-planner.md", plannerSha);
			await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
			await Bun.write(path.join(runDir, "stage-02-critic.md"), criticArtifact);
			await Bun.write(path.join(runDir, "stage-03-architect.md"), architectArtifact);
			await Bun.write(
				path.join(runDir, "index.jsonl"),
				[
					{
						stage: "planner",
						stage_n: 1,
						path: "stage-01-planner.md",
						sha256: plannerSha,
					},
					{
						stage: "architect",
						stage_n: 3,
						path: "stage-03-architect.md",
						sha256: crypto.createHash("sha256").update(architectArtifact).digest("hex"),
						planner_receipt: binding,
					},
					{
						stage: "critic",
						stage_n: 2,
						path: "stage-02-critic.md",
						sha256: crypto.createHash("sha256").update(criticArtifact).digest("hex"),
						planner_receipt: binding,
					},
				]
					.map(row => JSON.stringify(row))
					.join("\n"),
			);
			await Bun.write(
				path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
				JSON.stringify({
					run_id: runId,
					last_review_verdict: "CLEAR",
					last_review_verdict_lane: "architect",
					last_review_verdict_stage_n: 3,
				}),
			);
			const projection = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
			expect(projection?.nextAction.actionClass).toBe(expected);
		}
	});

	it("does not join a replayed Critic receipt that was not written against the current Planner/revision pass", async () => {
		for (const [label, staleBinding] of [
			["stale-binding", true],
			["missing-binding", false],
		] as const) {
			const runId = `replayed-prior-pass-critic-${label}`;
			const runDir = ralplanRunDir(tempDir.path(), runId);
			const oldPlanner = "Old plan v1\n";
			const revision = "Revised plan v2\n";
			const oldPlannerSha = crypto.createHash("sha256").update(oldPlanner).digest("hex");
			const revisionSha = crypto.createHash("sha256").update(revision).digest("hex");
			const criticArtifact = "## Verdict\n**OKAY**\n";
			const architectArtifact = "## Architectural Status\n**CLEAR**\n## Code Review Recommendation\n**APPROVE**\n";
			const revisionBinding = plannerBinding("revision", 2, "stage-02-revision.md", revisionSha);
			await Bun.write(path.join(runDir, "stage-01-planner.md"), oldPlanner);
			await Bun.write(path.join(runDir, "stage-02-revision.md"), revision);
			await Bun.write(path.join(runDir, "stage-02-critic.md"), criticArtifact);
			await Bun.write(path.join(runDir, "stage-02-architect.md"), architectArtifact);
			await Bun.write(
				path.join(runDir, "index.jsonl"),
				[
					{ stage: "planner", stage_n: 1, path: "stage-01-planner.md", sha256: oldPlannerSha },
					{ stage: "revision", stage_n: 2, path: "stage-02-revision.md", sha256: revisionSha },
					{
						stage: "architect",
						stage_n: 2,
						path: "stage-02-architect.md",
						sha256: crypto.createHash("sha256").update(architectArtifact).digest("hex"),
						planner_receipt: revisionBinding,
					},
					{
						stage: "critic",
						stage_n: 2,
						path: "stage-02-critic.md",
						sha256: crypto.createHash("sha256").update(criticArtifact).digest("hex"),
						...(staleBinding
							? { planner_receipt: plannerBinding("planner", 1, "stage-01-planner.md", oldPlannerSha) }
							: {}),
					},
				]
					.map(row => JSON.stringify(row))
					.join("\n"),
			);
			await Bun.write(
				path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
				JSON.stringify({
					run_id: runId,
					last_review_verdict: "CLEAR",
					last_review_verdict_lane: "architect",
					last_review_verdict_stage_n: 2,
				}),
			);
			const projection = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
			expect(projection?.nextAction.actionClass).toBe("awaiting-approval");
		}
	});

	it("requires a matching Architect receipt before reconciling a Critic OKAY", async () => {
		const runId = "critic-without-architect";
		const runDir = ralplanRunDir(tempDir.path(), runId);
		await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
		await Bun.write(path.join(runDir, "stage-02-critic.md"), "## Verdict\n**OKAY**\n");
		await Bun.write(
			path.join(runDir, "index.jsonl"),
			[
				{
					stage: "planner",
					stage_n: 1,
					path: "stage-01-planner.md",
					sha256: crypto.createHash("sha256").update(FINAL_PLAN).digest("hex"),
				},
				{ stage: "critic", stage_n: 2, path: "stage-02-critic.md", sha256: "bb" },
			]
				.map(row => JSON.stringify(row))
				.join("\n"),
		);
		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			JSON.stringify({
				run_id: runId,
				last_review_verdict: "OKAY",
				last_review_verdict_lane: "critic",
				last_review_verdict_stage_n: 2,
			}),
		);
		const projection = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(projection?.nextAction).toEqual({
			actionClass: "awaiting-approval",
			detail:
				"Critic OKAY requires a matching Architect receipt for the same active run and Planner pass before intent reconciliation. Stop and report the missing Architect lane; do not start a fresh review.",
		});
	});

	it("recovers an unindexed Architect receipt before emitting the Critic OKAY join blocker", async () => {
		const runId = "critic-okay-orphan-architect";
		const runDir = ralplanRunDir(tempDir.path(), runId);
		const plannerSha = crypto.createHash("sha256").update(FINAL_PLAN).digest("hex");
		await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
		await Bun.write(path.join(runDir, "stage-02-critic.md"), "## Verdict\n**OKAY**\n");
		const architectContent = "## Architectural Status\n**CLEAR**\n## Code Review Recommendation\n**APPROVE**\n";
		const architectPath = path.join(runDir, "stage-02-architect.md");
		await Bun.write(architectPath, architectContent);
		await Bun.write(
			path.join(runDir, "index.jsonl"),
			[
				{ stage: "planner", stage_n: 1, path: "stage-01-planner.md", sha256: plannerSha },
				{ stage: "critic", stage_n: 2, path: "stage-02-critic.md", sha256: "bb" },
			]
				.map(row => JSON.stringify(row))
				.join("\n"),
		);
		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			JSON.stringify({
				run_id: runId,
				last_review_verdict: "OKAY",
				last_review_verdict_lane: "critic",
				last_review_verdict_stage_n: 2,
			}),
		);
		const projection = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(projection?.nextAction.actionClass).toBe("run-plan-review");
		const detail = projection?.nextAction.detail ?? "";
		expect(detail).toContain("Recover the unindexed Architect receipt");
		expect(detail).toContain(architectPath);
		expect(detail).toContain(crypto.createHash("sha256").update(architectContent).digest("hex"));
		expect(detail).toContain(
			`gjc ralplan --write --stage architect --stage_n 2 --artifact-env GJC_RALPLAN_ARTIFACT --lane-verdict CLEAR --json`,
		);
		expect(detail).toContain(
			`path ${path.join(runDir, "stage-01-planner.md")}, sha256 sha256:${plannerSha}, stage_n 1`,
		);
		expect(detail).toContain(
			`Verify the current session and active RALPLAN run state identify session ${SESSION_ID} and run ${runId}.`,
		);
		expect(detail).toContain("invoke the Bash tool with only env GJC_RALPLAN_ARTIFACT");
		expect(detail).not.toContain("GJC_RALPLAN_RUN_ID");
		expect(detail).not.toContain("GJC_SESSION_ID set to");
		expect(detail).not.toContain(`--stage critic`);
		expect(detail).not.toContain(`--artifact ${architectPath}`);
	});

	it("recovers an unindexed Architect receipt from an earlier distinct review stage", async () => {
		const runId = "critic-okay-orphan-architect-stage-2";
		const runDir = ralplanRunDir(tempDir.path(), runId);
		const plannerSha = crypto.createHash("sha256").update(FINAL_PLAN).digest("hex");
		await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
		await Bun.write(path.join(runDir, "stage-03-critic.md"), "## Verdict\n**OKAY**\n");
		const architectContent = "## Architectural Status\n**CLEAR**\n## Code Review Recommendation\n**APPROVE**\n";
		const architectPath = path.join(runDir, "stage-02-architect.md");
		await Bun.write(architectPath, architectContent);
		await Bun.write(
			path.join(runDir, "index.jsonl"),
			[
				{ stage: "planner", stage_n: 1, path: "stage-01-planner.md", sha256: plannerSha },
				{ stage: "critic", stage_n: 3, path: "stage-03-critic.md", sha256: "bb" },
			]
				.map(row => JSON.stringify(row))
				.join("\n"),
		);
		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			JSON.stringify({
				run_id: runId,
				last_review_verdict: "OKAY",
				last_review_verdict_lane: "critic",
				last_review_verdict_stage_n: 3,
			}),
		);
		const projection = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(projection?.nextAction.actionClass).toBe("run-plan-review");
		const detail = projection?.nextAction.detail ?? "";
		expect(detail).toContain("Recover the unindexed Architect receipt");
		expect(detail).toContain(architectPath);
		expect(detail).toContain(crypto.createHash("sha256").update(architectContent).digest("hex"));
		expect(detail).toContain(
			`gjc ralplan --write --stage architect --stage_n 2 --artifact-env GJC_RALPLAN_ARTIFACT --lane-verdict CLEAR --json`,
		);
		expect(detail).toContain("The Planner stage_n is distinct from the Architect stage_n 2;");
	});

	it.each([
		["missing", undefined],
		["critic-heading", "## Verdict\n**CLEAR**\n"],
		["invalid-token", "## Architectural Status\n**OKAY**\n"],
		["duplicate-status", "## Architectural Status\n**CLEAR**\n## Architectural Status\n**BLOCK**\n"],
		["lowercase-token", "## Architectural Status\n**clear**\n"],
		["missing-recommendation", "## Architectural Status\n**CLEAR**\n"],
		["invalid-recommendation", "## Architectural Status\n**CLEAR**\n## Code Review Recommendation\n**OKAY**\n"],
	])("keeps the Critic OKAY join blocker when the Architect artifact is %s", async (_label, content) => {
		const runId = `critic-okay-invalid-architect-${_label}`;
		const runDir = ralplanRunDir(tempDir.path(), runId);
		const plannerSha = crypto.createHash("sha256").update(FINAL_PLAN).digest("hex");
		await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
		await Bun.write(path.join(runDir, "stage-02-critic.md"), "## Verdict\n**OKAY**\n");
		if (content !== undefined) await Bun.write(path.join(runDir, "stage-02-architect.md"), content);
		await Bun.write(
			path.join(runDir, "index.jsonl"),
			[
				{ stage: "planner", stage_n: 1, path: "stage-01-planner.md", sha256: plannerSha },
				{ stage: "critic", stage_n: 2, path: "stage-02-critic.md", sha256: "bb" },
			]
				.map(row => JSON.stringify(row))
				.join("\n"),
		);
		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			JSON.stringify({
				run_id: runId,
				last_review_verdict: "OKAY",
				last_review_verdict_lane: "critic",
				last_review_verdict_stage_n: 2,
			}),
		);
		const projection = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(projection?.nextAction).toEqual({
			actionClass: "awaiting-approval",
			detail:
				"Critic OKAY requires a matching Architect receipt for the same active run and Planner pass before intent reconciliation. Stop and report the missing Architect lane; do not start a fresh review.",
		});
	});

	it("does not replay a valid Architect artifact from another stage as the same-pass receipt", async () => {
		const runId = "critic-okay-architect-other-stage";
		const runDir = ralplanRunDir(tempDir.path(), runId);
		const plannerSha = crypto.createHash("sha256").update(FINAL_PLAN).digest("hex");
		await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
		await Bun.write(path.join(runDir, "stage-02-critic.md"), "## Verdict\n**OKAY**\n");
		await Bun.write(
			path.join(runDir, "stage-03-architect.md"),
			"## Architectural Status\n**CLEAR**\n## Code Review Recommendation\n**APPROVE**\n",
		);
		await Bun.write(
			path.join(runDir, "index.jsonl"),
			[
				{ stage: "planner", stage_n: 1, path: "stage-01-planner.md", sha256: plannerSha },
				{ stage: "critic", stage_n: 2, path: "stage-02-critic.md", sha256: "bb" },
			]
				.map(row => JSON.stringify(row))
				.join("\n"),
		);
		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			JSON.stringify({
				run_id: runId,
				last_review_verdict: "OKAY",
				last_review_verdict_lane: "critic",
				last_review_verdict_stage_n: 2,
			}),
		);
		const projection = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(projection?.nextAction).toEqual({
			actionClass: "awaiting-approval",
			detail:
				"Critic OKAY requires a matching Architect receipt for the same active run and Planner pass before intent reconciliation. Stop and report the missing Architect lane; do not start a fresh review.",
		});
	});

	it("recovers an orphan Critic receipt without letting it reconcile without an Architect receipt", async () => {
		const runId = "orphan-without-architect";
		const runDir = ralplanRunDir(tempDir.path(), runId);
		await Bun.write(path.join(runDir, "stage-01-planner.md"), FINAL_PLAN);
		await Bun.write(path.join(runDir, "stage-02-critic.md"), "## Verdict\n**OKAY**\n");
		const plannerRow = {
			stage: "planner",
			stage_n: 1,
			path: "stage-01-planner.md",
			sha256: crypto.createHash("sha256").update(FINAL_PLAN).digest("hex"),
		};
		await Bun.write(path.join(runDir, "index.jsonl"), `${JSON.stringify(plannerRow)}\n`);
		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			JSON.stringify({ run_id: runId }),
		);
		const before = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(before?.nextAction.actionClass).toBe("run-plan-review");
		expect(before?.nextAction.detail).toContain("Recover the unindexed Critic receipt");
		await Bun.write(
			path.join(runDir, "index.jsonl"),
			[plannerRow, { stage: "critic", stage_n: 2, path: "stage-02-critic.md", sha256: "bb" }]
				.map(row => JSON.stringify(row))
				.join("\n"),
		);
		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			JSON.stringify({
				run_id: runId,
				last_review_verdict: "OKAY",
				last_review_verdict_lane: "critic",
				last_review_verdict_stage_n: 2,
			}),
		);
		const after = await projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(after?.nextAction.actionClass).toBe("awaiting-approval");
		expect(after?.nextAction.detail).toContain("requires a matching Architect receipt");
	});

	it("rejects a ralplan run reached through a symlinked ancestor directory", async () => {
		// Regression for #4560 review P1-6: checking only the leaf run directory
		// let a symlinked ancestor relocate the effective recovery root.
		const outside = path.join(tempDir.path(), "outside", "evil-run");
		await fs.mkdir(outside, { recursive: true });
		await Bun.write(path.join(outside, "stage-01-final.md"), FINAL_PLAN);
		await Bun.write(
			path.join(outside, "index.jsonl"),
			`${JSON.stringify({
				stage: "final",
				stage_n: 1,
				path: "stage-01-final.md",
				sha256: crypto.createHash("sha256").update(FINAL_PLAN).digest("hex"),
			})}\n`,
		);
		const plansRoot = path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "plans");
		await fs.mkdir(plansRoot, { recursive: true });
		// The `ralplan` ancestor component itself is a symlink out of the tree.
		await fs.symlink(path.join(tempDir.path(), "outside"), path.join(plansRoot, "ralplan"));
		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			JSON.stringify({ run_id: "evil-run" }),
		);
		await expect(projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID })).resolves.toBeUndefined();
	});

	it("does not fall back to another run when ralplan mode state is tampered", async () => {
		const runDir = ralplanRunDir(tempDir.path(), "valid-run");
		await Bun.write(path.join(runDir, "stage-01-final.md"), FINAL_PLAN);
		await Bun.write(
			path.join(runDir, "index.jsonl"),
			`${JSON.stringify({
				stage: "final",
				stage_n: 1,
				path: "stage-01-final.md",
				sha256: crypto.createHash("sha256").update(FINAL_PLAN).digest("hex"),
			})}\n`,
		);
		await Bun.write(
			path.join(tempDir.path(), ".gjc", `_session-${SESSION_ID}`, "state", "ralplan-state.json"),
			"{not-json",
		);
		await expect(projectLatestRalplanRun({ cwd: tempDir.path(), sessionId: SESSION_ID })).resolves.toBeUndefined();
	});

	it("degrades safely for malformed ralplan index (no final row)", async () => {
		const runDir = ralplanRunDir(tempDir.path(), "run-2");
		await Bun.write(path.join(runDir, "index.jsonl"), "not-json\n");
		const projection = await projectRalplanFinalRun({ cwd: tempDir.path(), sessionId: SESSION_ID, runId: "run-2" });
		expect(projection).toBeUndefined();
	});

	it("degrades safely when the final artifact is missing", async () => {
		const runDir = ralplanRunDir(tempDir.path(), "run-3");
		await Bun.write(
			path.join(runDir, "index.jsonl"),
			`${JSON.stringify({ stage: "final", stage_n: 1, path: "missing.md" })}\n`,
		);
		const projection = await projectRalplanFinalRun({ cwd: tempDir.path(), sessionId: SESSION_ID, runId: "run-3" });
		expect(projection).toBeUndefined();
	});

	it("projects ultragoal durable plan with current goal, progress, and next action", async () => {
		const dir = ultragoalDir(tempDir.path());
		const now = new Date().toISOString();
		await Bun.write(
			path.join(dir, "goals.json"),
			JSON.stringify({
				version: 1,
				brief: "b",
				gjcGoalMode: "aggregate",
				gjcObjective: "Ship parser fix",
				goals: [
					{
						id: "G001",
						title: "Fix parser",
						objective: "Fix the parser",
						status: "complete",
						createdAt: now,
						updatedAt: now,
						evidence: "tests pass",
					},
					{
						id: "G002",
						title: "Docs",
						objective: "Document it",
						status: "active",
						createdAt: now,
						updatedAt: now,
					},
				],
				createdAt: now,
				updatedAt: now,
			}),
		);
		await Bun.write(
			path.join(dir, "ledger.jsonl"),
			`${JSON.stringify({
				eventId: "e1",
				event: "goal_checkpointed",
				goalId: "G001",
				status: "complete",
				evidence: "parallel executor work joined before boundary review",
				qualityGateJson: {
					iteration: { reviewCohort: { reviewGeneration: 2, sourceHash: "sha256:frozen", joined: true } },
				},
			})}\n`,
		);
		const projection = await projectUltragoalRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(projection?.skill).toBe("ultragoal");
		expect(projection?.currentGoal?.goalId).toBe("G002");
		expect(projection?.progress.totalGoals).toBe(2);
		expect(projection?.progress.completedGoals).toBe(1);
		expect(projection?.progress.outstandingGoals).toBe(1);
		expect(projection?.progress.latestReviewGeneration).toBe(2);
		expect(projection?.progress.latestCohortSourceHash).toBe("sha256:frozen");
		expect(projection?.nextAction.actionClass).toBe("continue-current-goal");
		expect(projection?.nextAction.goalId).toBe("G002");
	});

	it("recovers blocker-fix re-review as the exact next action", async () => {
		const dir = ultragoalDir(tempDir.path());
		const now = new Date().toISOString();
		await Bun.write(
			path.join(dir, "goals.json"),
			JSON.stringify({
				version: 1,
				brief: "b",
				gjcGoalMode: "aggregate",
				gjcObjective: "Ship recovery",
				goals: [
					{
						id: "G001",
						title: "Ship",
						objective: "Ship",
						status: "review_blocked",
						createdAt: now,
						updatedAt: now,
						evidence: "joined cohort found a blocker",
					},
				],
				createdAt: now,
				updatedAt: now,
			}),
		);
		const projection = await projectUltragoalRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(projection?.nextAction).toMatchObject({ actionClass: "resolve-review-blockers", goalId: "G001" });
		expect(projection?.unresolved).toContain("review blockers open on G001");
	});

	it("degrades safely for tampered ultragoal plan", async () => {
		const dir = ultragoalDir(tempDir.path());
		await Bun.write(path.join(dir, "goals.json"), "{not json");
		const projection = await projectUltragoalRun({ cwd: tempDir.path(), sessionId: SESSION_ID });
		expect(projection).toBeUndefined();
	});

	it("degrades safely for a truncated ultragoal ledger", async () => {
		const dir = ultragoalDir(tempDir.path());
		const now = new Date().toISOString();
		await Bun.write(
			path.join(dir, "goals.json"),
			JSON.stringify({
				version: 1,
				brief: "b",
				gjcGoalMode: "aggregate",
				gjcObjective: "Ship parser fix",
				goals: [{ id: "G001", title: "Fix", objective: "Fix", status: "active", createdAt: now, updatedAt: now }],
				createdAt: now,
				updatedAt: now,
			}),
		);
		await Bun.write(path.join(dir, "ledger.jsonl"), '{"event":"goal_started"}\n{"event":');
		await expect(projectUltragoalRun({ cwd: tempDir.path(), sessionId: SESSION_ID })).resolves.toBeUndefined();
	});

	it("bounds zero-progress cycles by durable fingerprint", () => {
		const runDirBasis = {
			objective: "same",
			scope: [],
			acceptanceCriteria: [],
			unresolved: [],
			provenance: {},
			progress: { totalGoals: 2, completedGoals: 1 },
			nextAction: { actionClass: "continue-current-goal" as const },
			skill: "ultragoal" as const,
			source: "ultragoal-plan" as const,
		};
		const progressed = { ...runDirBasis, progress: { totalGoals: 2, completedGoals: 2 } };
		const a = { ...runDirBasis, zeroProgress: { fingerprint: "f1", unchangedObservations: 0, stalled: false } };
		const unchanged = trackWorkflowRecoveryZeroProgress(
			{ lastFingerprint: hashWorkflowRecoveryProjection(a), unchangedObservations: 0 },
			a,
		);
		expect(unchanged.unchangedObservations).toBe(1);
		const stalledMemory = trackWorkflowRecoveryZeroProgress(unchanged, a);
		expect(stalledMemory.unchangedObservations).toBe(ZERO_PROGRESS_STALL_THRESHOLD);
		expect(isWorkflowRecoveryStalled(stalledMemory)).toBe(true);
		const recovered = trackWorkflowRecoveryZeroProgress(stalledMemory, { ...a, ...progressed } as typeof a);
		expect(recovered.unchangedObservations).toBe(0);
		expect(isWorkflowRecoveryStalled(recovered)).toBe(false);
	});
});

describe("ultragoal validation applicability policy (#4560)", () => {
	const lowRiskChangeSet = {
		source: "checkpoint-git" as const,
		paths: [{ path: "packages/coding-agent/src/widgets/parse.ts", status: "modified" as const }],
		trusted: true as const,
	};

	it("selects low risk for a single-goal trusted low-risk change set", () => {
		const applicability = resolveUltragoalValidationApplicability({
			changeSet: lowRiskChangeSet,
			requiredGoals: 1,
			authoritativeSourceHash: "sha256:current",
		});
		expect(applicability.riskClass).toBe("low");
		expect(applicability.lanes.qa.applicable).toBe(true);
		expect(applicability.lanes.cleaner.applicable).toBe(false);
		expect(applicability.lanes.architect.applicable).toBe(false);
		expect(applicability.lanes["terminal-critic"].applicable).toBe(false);
	});

	it("keeps the full heavyweight cohort for high-risk paths", () => {
		const applicability = resolveUltragoalValidationApplicability({
			changeSet: {
				...lowRiskChangeSet,
				paths: [{ path: "packages/coding-agent/src/sdk/session.ts", status: "modified" as const }],
			},
			requiredGoals: 1,
		});
		expect(applicability.riskClass).toBe("high");
		expect(applicability.heavyweight).toBe(true);
		expect(applicability.lanes.cleaner.applicable).toBe(true);
		expect(applicability.lanes.architect.applicable).toBe(true);
		expect(applicability.lanes.qa.applicable).toBe(true);
	});

	it("keeps heavyweight for computer/shared-registry and migration paths", () => {
		const computer = resolveUltragoalValidationApplicability({
			changeSet: {
				...lowRiskChangeSet,
				paths: [{ path: "packages/coding-agent/src/tools/index.ts", status: "modified" as const }],
			},
			requiredGoals: 1,
		});
		expect(computer.riskClass).toBe("high");
		const migration = resolveUltragoalValidationApplicability({
			changeSet: {
				...lowRiskChangeSet,
				paths: [
					{ path: "packages/coding-agent/src/gjc-runtime/state-migrations/index.ts", status: "modified" as const },
				],
			},
			requiredGoals: 1,
		});
		expect(migration.riskClass).toBe("high");
		expect(
			isHighRiskChangePath({ path: "packages/coding-agent/src/session/auth-storage.ts", status: "modified" }),
		).toBe(true);
		expect(
			isHighRiskChangePath({
				path: "./packages/coding-agent/src/gjc-runtime/ultragoal-runtime.ts",
				status: "modified",
			}),
		).toBe(true);
		expect(
			isMigrationChangePath({
				path: "packages\\coding-agent\\src\\session\\session-manager.ts",
				status: "modified",
			}),
		).toBe(true);
	});

	it("fails closed on missing/untrusted change set and multi-goal runs", () => {
		const missing = resolveUltragoalValidationApplicability({ requiredGoals: 1 });
		expect(missing.riskClass).toBe("high");
		expect(missing.selection.some(line => line.includes("change-set-untrusted-or-missing"))).toBe(true);
		const multi = resolveUltragoalValidationApplicability({
			changeSet: lowRiskChangeSet,
			requiredGoals: 3,
		});
		expect(multi.riskClass).toBe("high");
	});

	it("permits unchanged-basis reuse only when the frozen hash matches and no blockers reopened", () => {
		const unchanged = resolveUltragoalValidationApplicability({
			changeSet: lowRiskChangeSet,
			requiredGoals: 1,
			latestCohortSourceHash: "sha256:abc",
			currentSourceHash: "sha256:abc",
			authoritativeSourceHash: "sha256:abc",
		});
		expect(unchanged.basisUnchanged).toBe(true);
		const changed = resolveUltragoalValidationApplicability({
			changeSet: lowRiskChangeSet,
			requiredGoals: 1,
			latestCohortSourceHash: "sha256:abc",
			currentSourceHash: "sha256:xyz",
			authoritativeSourceHash: "sha256:xyz",
		});
		expect(changed.basisUnchanged).toBe(false);
		const blocked = resolveUltragoalValidationApplicability({
			changeSet: lowRiskChangeSet,
			requiredGoals: 1,
			latestCohortSourceHash: "sha256:abc",
			currentSourceHash: "sha256:abc",
			authoritativeSourceHash: "sha256:abc",
			hasOpenReviewBlockers: true,
		});
		expect(blocked.basisUnchanged).toBe(false);
		expect(blocked.riskClass).toBe("high");
	});

	it("keeps multi-goal runs high risk through the final goal of the aggregate", () => {
		// Regression for #4560 review P1-2: deriving multi-goal from remaining
		// goals made risk vanish at the last goal of a multi-goal run, which is
		// exactly the aggregate boundary where risk is highest.
		const finalGoalOfTwo = resolveUltragoalValidationApplicability({
			changeSet: lowRiskChangeSet,
			requiredGoals: 2,
			authoritativeSourceHash: "sha256:abc",
		});
		expect(finalGoalOfTwo.riskClass).toBe("high");
		expect(finalGoalOfTwo.selection.some(line => line.includes("multiple-outstanding-goals"))).toBe(true);
		expect(finalGoalOfTwo.lanes.architect.applicable).toBe(true);
		expect(finalGoalOfTwo.lanes["terminal-critic"].applicable).toBe(true);
		const genuinelySingleGoal = resolveUltragoalValidationApplicability({
			changeSet: lowRiskChangeSet,
			requiredGoals: 1,
			authoritativeSourceHash: "sha256:abc",
		});
		expect(genuinelySingleGoal.riskClass).toBe("low");
	});

	it("classifies credential and auth surfaces as high risk wherever they live", () => {
		// Regression for #4560 review P1-4: a hand-maintained prefix list let real
		// auth surfaces outside the listed directories grade as low risk.
		for (const authPath of [
			"packages/ai/src/auth-storage.ts",
			"packages/coding-agent/src/runtime-mcp/oauth-flow.ts",
			"packages/coding-agent/src/commands/auth-broker.ts",
		]) {
			expect(isHighRiskChangePath({ path: authPath, status: "modified" })).toBe(true);
			const applicability = resolveUltragoalValidationApplicability({
				changeSet: {
					source: "checkpoint-git",
					trusted: true,
					paths: [{ path: authPath, status: "modified" }],
				},
				requiredGoals: 1,
				authoritativeSourceHash: "sha256:abc",
			});
			expect(applicability.riskClass).toBe("high");
			expect(applicability.selection.some(line => line.includes("high-risk-paths"))).toBe(true);
		}
		// A genuinely unrelated utility file stays low risk.
		expect(isHighRiskChangePath({ path: "packages/utils/src/format.ts", status: "modified" })).toBe(false);
	});

	it("classifies high-risk and migration paths deterministically", () => {
		expect(isHighRiskChangePath({ path: "packages/coding-agent/src/sdk/protocol/x.ts", status: "modified" })).toBe(
			true,
		);
		expect(isHighRiskChangePath({ path: "packages/utils/src/x.ts", status: "modified" })).toBe(false);
		expect(isMigrationChangePath({ path: "scripts/release.ts", status: "modified" })).toBe(true);
		expect(isMigrationChangePath({ path: "packages/utils/src/x.ts", status: "modified" })).toBe(false);
	});
});
