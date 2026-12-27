import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, type Mode, type PathLike } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	autoresearchIssueVerdict,
	autoresearchWrite,
	recordAutoresearchHandoffChoice,
} from "@gajae-code/coding-agent/gjc-runtime/autoresearch-runtime";
import {
	evaluateRalplanIterationCap,
	evaluateRalplanReviewLaneBudget,
	PLANNING_STUCK_MARKER,
	RALPLAN_DEFAULT_MAX_ITERATIONS,
	RALPLAN_DEFAULT_MAX_REVIEW_PASSES_PER_LANE,
	resolveRalplanAutoHandoff,
	resolveRalplanMaxIterations,
	resolveRalplanMaxReviewPassesPerLane,
	runNativeRalplanCommand,
	scrubRalplanPersistedBody,
} from "@gajae-code/coding-agent/gjc-runtime/ralplan-runtime";
import {
	GJC_RALPLAN_ARTIFACT_ENV,
	GJC_RESTRICTED_ROLE_AGENT_BASH_ENV,
} from "@gajae-code/coding-agent/gjc-runtime/restricted-role-agent-bash";
import {
	activeEntryPath,
	activeSnapshotPath,
	modeStatePath,
	sessionPlansDir,
} from "@gajae-code/coding-agent/gjc-runtime/session-layout";
import {
	hasSanctionedRalplanFinalAdmissionForHandoff,
	modeStateDigest,
	runNativeStateCommand,
	STATE_CLEAR_PRECONDITION_FAILED_STATUS,
} from "@gajae-code/coding-agent/gjc-runtime/state-runtime";
import * as stateWriter from "@gajae-code/coding-agent/gjc-runtime/state-writer";
import { projectLatestRalplanRun } from "@gajae-code/coding-agent/gjc-runtime/workflow-recovery-projection";
import { ensureWorkflowSkillActivationSeed } from "@gajae-code/coding-agent/hooks/skill-state";
import { readVisibleSkillActiveState } from "@gajae-code/coding-agent/skill-state/active-state";
import { getAgentDir, setAgentDir } from "@gajae-code/utils";
import { YAML } from "bun";

const TEST_SESSION_ID = "test-session";
const tempRoots: string[] = [];
let previousGjcSessionId: string | undefined;

const ralplanStatePath = (root: string) => modeStatePath(root, TEST_SESSION_ID, "ralplan");
const ralplanRunDir = (root: string, runId: string) =>
	path.join(sessionPlansDir(root, TEST_SESSION_ID), "ralplan", runId);
const ralplanPlanPath = (root: string, runId: string, ...parts: string[]) =>
	path.join(ralplanRunDir(root, runId), ...parts);
const CONFIG_ROOT_CONFIG_PROBE = path.join(import.meta.dir, "..", "fixtures", "config-root-settings-probe.ts");

beforeAll(() => {
	previousGjcSessionId = process.env.GJC_SESSION_ID;
	process.env.GJC_SESSION_ID = TEST_SESSION_ID;
});

afterAll(() => {
	if (previousGjcSessionId === undefined) {
		delete process.env.GJC_SESSION_ID;
	} else {
		process.env.GJC_SESSION_ID = previousGjcSessionId;
	}
});

async function tempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(process.cwd(), ".tmp-ralplan-runtime-"));
	tempRoots.push(dir);
	return dir;
}
async function seedProjectRalplanMaxIterations(root: string, maxIterations = 5): Promise<void> {
	// Project config beats any user-layer configuration, making the cap
	// scenarios hermetic regardless of the developer's ~/.gjc config.
	await fs.mkdir(path.join(root, ".gjc"), { recursive: true });
	await fs.writeFile(
		path.join(root, ".gjc", "config.yml"),
		YAML.stringify({ gjc: { ralplan: { maxIterations } } }, null, 2),
		"utf-8",
	);
}

afterEach(async () => {
	await Promise.all(tempRoots.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

async function writeRalplanArtifact(
	root: string,
	runId: string,
	stage: string,
	stageN: number,
	artifact: string,
	json = true,
) {
	return await runNativeRalplanCommand(
		[
			"--write",
			"--stage",
			stage,
			"--stage_n",
			String(stageN),
			"--artifact",
			artifact,
			"--run-id",
			runId,
			...(json ? ["--json"] : []),
		],
		root,
	);
}

async function writeRalplanLaneVerdictArtifact(
	root: string,
	runId: string,
	stage: "architect" | "critic",
	stageN: number,
	artifact: string,
	verdict: string,
) {
	return await runNativeRalplanCommand(
		[
			"--write",
			"--stage",
			stage,
			"--stage_n",
			String(stageN),
			"--artifact",
			artifact,
			"--run-id",
			runId,
			"--lane-verdict",
			verdict,
			"--json",
		],
		root,
	);
}

async function readRalplanHudChips(root: string): Promise<Array<{ label: string; value?: string; severity?: string }>> {
	const active = JSON.parse(await fs.readFile(activeSnapshotPath(root, TEST_SESSION_ID), "utf-8")) as {
		active_skills?: Array<{
			skill: string;
			hud?: { chips?: Array<{ label: string; value?: string; severity?: string }> };
		}>;
	};
	return active.active_skills?.find(entry => entry.skill === "ralplan")?.hud?.chips ?? [];
}

describe("native Ralplan artifact session ownership", () => {
	for (const start of ["direct artifact", "task seed"] as const) {
		it.each(["cancelled", "failed"])(`restores a ${start} after %s Ultragoal activation`, async exit => {
			const root = await tempDir();
			const sessionId = "explicit-owner";
			const ownerMode = modeStatePath(root, sessionId, "ralplan");
			const ownerEntry = activeEntryPath(root, sessionId, "ralplan");
			const successorEntry = activeEntryPath(root, sessionId, "ultragoal");
			const started = await runNativeRalplanCommand(
				start === "direct artifact"
					? ["--write", "--stage", "planner", "--stage_n", "1", "--artifact", "Draft", "--session-id", sessionId]
					: ["--session-id", sessionId, "Plan the export"],
				root,
			);
			expect(started.status, started.stderr).toBe(0);
			const modeBefore = await fs.readFile(ownerMode, "utf8");
			const upstream = JSON.parse(await fs.readFile(ownerEntry, "utf8"));
			expect(existsSync(ralplanStatePath(root))).toBe(false);

			const activate = () => ensureWorkflowSkillActivationSeed({ cwd: root, sessionId, skill: "ultragoal" });
			if (exit === "failed") {
				const rename = fs.rename;
				const cut = spyOn(fs, "rename").mockImplementation(async (from, to) => {
					if (to === successorEntry) {
						const upstreamWasRemoved = !existsSync(ownerEntry);
						throw new Error(`interrupted successor publication, upstream removed: ${upstreamWasRemoved}`);
					}
					await rename(from, to);
				});
				try {
					await expect(activate()).rejects.toThrow("interrupted successor publication, upstream removed: false");
				} finally {
					cut.mockRestore();
				}
			} else {
				const activation = await activate();
				expect(activation.seeded).toBe(true);
				expect(existsSync(ownerEntry)).toBe(false);
				expect(await activation.rollback()).toBe(true);
			}

			expect(await fs.readFile(ownerMode, "utf8")).toBe(modeBefore);
			expect(JSON.parse(modeBefore)).toMatchObject({
				session_id: sessionId,
				ralplan_generation: upstream.ralplan_generation,
			});
			expect(existsSync(successorEntry)).toBe(false);
			expect(existsSync(modeStatePath(root, sessionId, "ultragoal"))).toBe(false);
			expect((await readVisibleSkillActiveState(root, sessionId))?.active_skills).toContainEqual(
				expect.objectContaining({
					skill: "ralplan",
					activated_at: upstream.activated_at,
					ralplan_generation: upstream.ralplan_generation,
				}),
			);
		});
	}

	it("upgrades a same-phase native mode that predates the session stamp", async () => {
		const root = await tempDir();
		const runId = "unstamped-mode";
		const started = await writeRalplanArtifact(root, runId, "planner", 1, "Draft");
		expect(started.status, started.stderr).toBe(0);
		const statePath = ralplanStatePath(root);
		const mode = JSON.parse(await fs.readFile(statePath, "utf8")) as Record<string, unknown>;
		delete mode.session_id;
		await fs.writeFile(statePath, JSON.stringify(stateWriter.stampWorkflowEnvelopeChecksum(mode, statePath)));

		const written = await writeRalplanArtifact(root, runId, "planner", 2, "Updated draft");
		expect(written.status, written.stderr).toBe(0);
		const repaired = JSON.parse(await fs.readFile(statePath, "utf8"));
		expect(repaired).toMatchObject({ session_id: TEST_SESSION_ID, run_id: runId, current_phase: "planner" });
		expect(repaired.ralplan_generation).not.toBe(mode.ralplan_generation);
		expect(JSON.parse(await fs.readFile(activeEntryPath(root, TEST_SESSION_ID, "ralplan"), "utf8"))).toMatchObject({
			session_id: TEST_SESSION_ID,
			ralplan_generation: repaired.ralplan_generation,
		});
	});
});

describe("native gjc ralplan runtime — consensus handoff", () => {
	it("accepts the documented flag surface without rejecting --interactive/--deliberate", async () => {
		const root = await tempDir();
		const result = await runNativeRalplanCommand(["--interactive", "--deliberate", "make state native"], root);
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("ralplan seed run_id=");
		const state = JSON.parse(await fs.readFile(ralplanStatePath(root), "utf-8"));
		expect(state.mode).toBe("deliberate");
		expect(state.interactive).toBe(true);
		expect(state.task).toBe("make state native");
	});

	it("emits receipt-only json for consensus handoff", async () => {
		const root = await tempDir();
		const result = await runNativeRalplanCommand(["--json", "--deliberate", "make state native"], root);
		expect(result.status).toBe(0);
		const payload = JSON.parse(result.stdout ?? "{}");
		expect(payload).toMatchObject({
			ok: true,
			skill: "ralplan",
			mode: "deliberate",
			handoff: "/skill:ralplan",
		});
		expect(typeof payload.run_id).toBe("string");
		expect(payload.state_path).toBe(ralplanStatePath(root));
		expect(payload.task).toBeUndefined();
	});

	it.each([
		"plan-only",
		"approval-required",
	] as const)("keeps the %s run boundary stronger than configured autoHandoff", async boundary => {
		const root = await tempDir();
		await fs.mkdir(path.join(root, ".gjc"), { recursive: true });
		await fs.writeFile(
			path.join(root, ".gjc", "config.yml"),
			YAML.stringify({ gjc: { ralplan: { autoHandoff: "ultragoal" } } }, null, 2),
			"utf-8",
		);
		const seed = await runNativeRalplanCommand(
			["--json", "--execution-boundary", boundary, "plan the autoresearch findings"],
			root,
		);
		expect(seed.status).toBe(0);
		const seedReceipt = JSON.parse(seed.stdout ?? "{}") as { run_id: string; execution_boundary: string };
		expect(seedReceipt.execution_boundary).toBe(boundary);
		const stateAfterSeed = JSON.parse(await fs.readFile(ralplanStatePath(root), "utf-8"));
		expect(stateAfterSeed.execution_boundary).toBe(boundary);

		const final = await writeRalplanArtifact(root, seedReceipt.run_id, "final", 1, "# Final plan");
		expect(final.status).toBe(0);
		const admission = JSON.parse(final.stdout ?? "{}").auto_handoff;
		expect(admission).toMatchObject({
			configuredTarget: "ultragoal",
			effectiveTarget: "off",
			degradationReason: "execution_boundary",
			executionBoundary: boundary,
		});
		expect(await hasSanctionedRalplanFinalAdmissionForHandoff(root, TEST_SESSION_ID)).toBe(false);

		const handoff = await runNativeStateCommand(
			["handoff", "--mode", "ralplan", "--to", "ultragoal", "--json", "--session-id", TEST_SESSION_ID],
			root,
		);
		expect(handoff.status).toBe(2);
		if (boundary === "plan-only") expect(handoff.stderr).toContain("plan-only execution boundary");
		else expect(handoff.stderr).toContain("execution approval");
	});

	it("only tightens a seeded execution boundary", async () => {
		const root = await tempDir();
		const first = await runNativeRalplanCommand(
			["--json", "--execution-boundary", "approval-required", "plan the findings"],
			root,
		);
		expect(first.status).toBe(0);
		const tightened = await runNativeRalplanCommand(
			["--json", "--execution-boundary", "plan-only", "continue planning"],
			root,
		);
		expect(tightened.status).toBe(0);
		expect(JSON.parse(await fs.readFile(ralplanStatePath(root), "utf-8")).execution_boundary).toBe("plan-only");

		const relaxed = await runNativeRalplanCommand(
			["--json", "--execution-boundary", "approval-required", "continue planning"],
			root,
		);
		expect(relaxed.status).toBe(2);
		expect(relaxed.stderr).toContain("cannot be relaxed");

		const stateMutation = await runNativeStateCommand(
			["write", "--mode", "ralplan", "--input", '{"execution_boundary":"approval-required"}', "--json"],
			root,
		);
		expect(stateMutation.status).toBe(2);
		expect(stateMutation.stderr).toContain("execution boundary cannot change");
	});

	it("rejects repeated --execution-boundary flags before seeding the run", async () => {
		const root = await tempDir();
		const result = await runNativeRalplanCommand(
			[
				"--json",
				"--execution-boundary",
				"approval-required",
				"--execution-boundary",
				"plan-only",
				"plan the findings",
			],
			root,
		);

		expect(result.status).toBe(2);
		expect(result.stderr).toContain("--execution-boundary may be specified only once");
		expect(await Bun.file(ralplanStatePath(root)).exists()).toBe(false);
	});

	it("starts a new unbounded run after clearing a bounded run", async () => {
		const root = await tempDir();
		const first = await runNativeRalplanCommand(
			["--json", "--execution-boundary", "plan-only", "constrained plan"],
			root,
		);
		expect(first.status).toBe(0);
		const firstRunId = (JSON.parse(first.stdout ?? "{}") as { run_id: string }).run_id;

		const cleared = await runNativeStateCommand(["clear", "--mode", "ralplan", "--json"], root);
		expect(cleared.status).toBe(0);
		expect(JSON.parse(await fs.readFile(ralplanStatePath(root), "utf-8")).execution_boundary).toBeUndefined();

		const next = await runNativeRalplanCommand(["--json", "unrelated plan"], root);
		expect(next.status).toBe(0);
		const nextSeed = JSON.parse(next.stdout ?? "{}") as { run_id: string; execution_boundary?: string };
		expect(nextSeed.run_id).not.toBe(firstRunId);
		expect(nextSeed.execution_boundary).toBeUndefined();
		expect(JSON.parse(await fs.readFile(ralplanStatePath(root), "utf-8")).execution_boundary).toBeUndefined();
		const plannerWrite = await writeRalplanArtifact(root, nextSeed.run_id, "planner", 1, "# Fresh plan");
		expect(plannerWrite.status).toBe(0);
	});

	it("enforces the trusted handoff boundary when ralplan seed omits or conflicts with it", async () => {
		const root = await tempDir();
		await fs.mkdir(path.join(root, ".gjc"), { recursive: true });
		await fs.writeFile(
			path.join(root, ".gjc", "config.yml"),
			YAML.stringify({ gjc: { ralplan: { autoHandoff: "ultragoal" } } }, null, 2),
			"utf-8",
		);
		const mission = await autoresearchWrite({
			cwd: root,
			sessionId: TEST_SESSION_ID,
			objective: "Plan the bounded findings",
			mode: "web",
			slug: "bounded-handoff",
		});
		await autoresearchIssueVerdict({
			cwd: root,
			sessionId: TEST_SESSION_ID,
			status: { disposition: "conclusive" },
			evidence: ["mission completed"],
			caveats: [],
			evaluator: "mission-agent",
		});
		await recordAutoresearchHandoffChoice({
			cwd: root,
			sessionId: TEST_SESSION_ID,
			expectedMissionId: mission.mission.missionId!,
			target: "ralplan",
			executionBoundary: "approval-required",
			selectedOption: "Implementation plan (approval required)",
		});
		const callerStatePath = modeStatePath(root, TEST_SESSION_ID, "autoresearch");
		await fs.mkdir(path.dirname(callerStatePath), { recursive: true });
		await fs.writeFile(
			callerStatePath,
			JSON.stringify({
				skill: "autoresearch",
				active: true,
				current_phase: "verdict",
				session_id: TEST_SESSION_ID,
			}),
			"utf-8",
		);

		const conflictingHandoff = await runNativeStateCommand(
			[
				"handoff",
				"--mode",
				"autoresearch",
				"--to",
				"ralplan",
				"--session-id",
				TEST_SESSION_ID,
				"--execution-boundary",
				"plan-only",
				"--json",
			],
			root,
		);
		expect(conflictingHandoff.status).toBe(2);
		expect(conflictingHandoff.stderr).toContain("conflicts with the selected");
		expect(await Bun.file(ralplanStatePath(root)).exists()).toBe(false);

		const handoff = await runNativeStateCommand(
			["handoff", "--mode", "autoresearch", "--to", "ralplan", "--session-id", TEST_SESSION_ID, "--json"],
			root,
		);
		expect(handoff.status, handoff.stderr).toBe(0);
		expect(JSON.parse(await fs.readFile(ralplanStatePath(root), "utf-8"))).toMatchObject({
			execution_boundary: "approval-required",
			handoff_execution_boundary: "approval-required",
			handoff_from: "autoresearch",
		});

		const conflictingSeed = await runNativeRalplanCommand(
			["--json", "--execution-boundary", "plan-only", "plan the findings"],
			root,
		);
		expect(conflictingSeed.status).toBe(2);
		expect(conflictingSeed.stderr).toContain("conflicts with its bound autoresearch handoff");

		const seed = await runNativeRalplanCommand(["--json", "plan the findings"], root);
		expect(seed.status, seed.stderr).toBe(0);
		const seedReceipt = JSON.parse(seed.stdout ?? "{}") as { run_id: string; execution_boundary?: string };
		expect(seedReceipt.execution_boundary).toBe("approval-required");
		expect(JSON.parse(await fs.readFile(ralplanStatePath(root), "utf-8"))).toMatchObject({
			execution_boundary: "approval-required",
			handoff_execution_boundary: "approval-required",
		});

		const final = await writeRalplanArtifact(root, seedReceipt.run_id, "final", 1, "# bounded final");
		expect(final.status, final.stderr).toBe(0);
		expect(JSON.parse(final.stdout ?? "{}").auto_handoff).toMatchObject({
			configuredTarget: "ultragoal",
			effectiveTarget: "off",
			degradationReason: "execution_boundary",
			executionBoundary: "approval-required",
		});
	});

	it.each([
		["missing", undefined],
		["mismatched", "plan-only"],
	] as const)("rejects a handoff-bound final when its execution boundary is %s", async (mode, boundary) => {
		const root = await tempDir();
		const callerStatePath = modeStatePath(root, TEST_SESSION_ID, "autoresearch");
		await fs.mkdir(path.dirname(callerStatePath), { recursive: true });
		await fs.writeFile(
			callerStatePath,
			JSON.stringify({
				skill: "autoresearch",
				active: true,
				current_phase: "verdict",
				session_id: TEST_SESSION_ID,
			}),
			"utf-8",
		);
		const handoff = await runNativeStateCommand(
			[
				"handoff",
				"--mode",
				"autoresearch",
				"--to",
				"ralplan",
				"--session-id",
				TEST_SESSION_ID,
				"--execution-boundary",
				"approval-required",
				"--json",
			],
			root,
		);
		expect(handoff.status, handoff.stderr).toBe(0);
		const seed = await runNativeRalplanCommand(["--json", "plan the findings"], root);
		expect(seed.status, seed.stderr).toBe(0);
		const runId = (JSON.parse(seed.stdout ?? "{}") as { run_id: string }).run_id;

		const statePath = ralplanStatePath(root);
		const state = JSON.parse(await fs.readFile(statePath, "utf-8")) as Record<string, unknown>;
		if (boundary === undefined) delete state.execution_boundary;
		else state.execution_boundary = boundary;
		await fs.writeFile(statePath, JSON.stringify(stateWriter.stampWorkflowEnvelopeChecksum(state, statePath)));

		const final = await writeRalplanArtifact(root, runId, "final", 1, "# unbounded final");
		expect(final.status).toBe(2);
		expect(final.stderr).toContain(
			mode === "missing" ? "missing its execution boundary" : "does not match its bound autoresearch handoff",
		);
		expect(existsSync(ralplanPlanPath(root, runId, "stage-01-final.md"))).toBe(false);
	});

	it("rejects corrupt ralplan state before consensus handoff seeding", async () => {
		const root = await tempDir();
		const statePath = ralplanStatePath(root);
		await fs.mkdir(path.dirname(statePath), { recursive: true });
		await fs.writeFile(statePath, "{broken json", "utf-8");

		const result = await runNativeRalplanCommand(["--json", "make state native"], root);

		expect(result.status).toBe(2);
		expect(result.stderr).toContain("existing ralplan state is corrupt or tampered");
		expect(await fs.readFile(statePath, "utf-8")).toBe("{broken json");
	});

	it("reuses a valid active run id during consensus handoff seeding", async () => {
		const root = await tempDir();
		const statePath = ralplanStatePath(root);
		await fs.mkdir(path.dirname(statePath), { recursive: true });
		await fs.writeFile(
			statePath,
			JSON.stringify({ skill: "ralplan", active: true, current_phase: "planner", run_id: "existing-run" }),
			"utf-8",
		);

		const result = await runNativeRalplanCommand(["--json", "continue existing"], root);

		expect(result.status).toBe(0);
		const payload = JSON.parse(result.stdout ?? "{}") as { run_id: string };
		expect(payload.run_id).toBe("existing-run");
		const state = JSON.parse(await fs.readFile(statePath, "utf-8")) as { run_id: string; task: string };
		expect(state.run_id).toBe("existing-run");
		expect(state.task).toBe("continue existing");
	});

	it("--architect openai-code seeds the kind into state", async () => {
		const root = await tempDir();
		const result = await runNativeRalplanCommand(
			["--architect", "openai-code", "--critic", "openai-code", "scope a refactor"],
			root,
		);
		expect(result.status).toBe(0);
		const state = JSON.parse(await fs.readFile(ralplanStatePath(root), "utf-8"));
		expect(state.architect_kind).toBe("openai-code");
		expect(state.critic_kind).toBe("openai-code");
	});

	it("syncs ralplan HUD chips for the active run", async () => {
		const root = await tempDir();
		await runNativeRalplanCommand(["--deliberate", "task"], root);
		const active = JSON.parse(await fs.readFile(activeSnapshotPath(root, TEST_SESSION_ID), "utf-8"));
		const entry = (
			active.active_skills as Array<{
				skill: string;
				phase?: string;
				hud?: { chips?: Array<{ label: string; value?: string }> };
			}>
		).find(e => e.skill === "ralplan");
		expect(entry).toBeTruthy();
		expect(entry?.phase).toBe("planner");
		const chips = entry?.hud?.chips ?? [];
		expect(chips.some(c => c.label === "stage" && c.value === "planner")).toBe(true);
		expect(chips.some(c => c.label === "iter" && c.value === "1")).toBe(true);
	});

	it("visible HUD prefers canonical final over a stale active-state snapshot", async () => {
		const root = await tempDir();
		await runNativeRalplanCommand(["--deliberate", "--json", "task"], root);
		const statePath = ralplanStatePath(root);
		const runId = (JSON.parse(await fs.readFile(statePath, "utf-8")) as { run_id: string }).run_id;
		await runNativeRalplanCommand(
			["--write", "--stage", "revision", "--stage_n", "4", "--artifact", "# revision", "--run-id", runId],
			root,
		);
		const snapshotPath = activeSnapshotPath(root, TEST_SESSION_ID);
		const staleSnapshot = JSON.parse(await fs.readFile(snapshotPath, "utf-8")) as {
			active_skills?: Array<{
				skill: string;
				phase?: string;
				hud?: { chips?: Array<{ label: string; value?: string }> };
			}>;
		};
		await runNativeRalplanCommand(
			["--write", "--stage", "final", "--stage_n", "6", "--artifact", "# final", "--run-id", runId],
			root,
		);
		await fs.writeFile(snapshotPath, `${JSON.stringify(staleSnapshot, null, 2)}\n`, "utf-8");
		await fs.writeFile(
			activeEntryPath(root, TEST_SESSION_ID, "ralplan"),
			`${JSON.stringify(
				{
					skill: "ralplan",
					active: true,
					phase: "revision",
					hud: { version: 1, chips: [{ label: "stage", value: "revision" }] },
				},
				null,
				2,
			)}\n`,
			"utf-8",
		);

		const visible = await readVisibleSkillActiveState(root);
		const entry = visible?.active_skills?.find(item => item.skill === "ralplan");
		expect(entry?.phase).toBe("final");
		expect(entry?.hud?.chips?.some(chip => chip.label === "stage" && chip.value === "final")).toBe(true);
	});

	it("visible HUD prefers canonical inactive handoff over stale active entries", async () => {
		const root = await tempDir();
		await runNativeRalplanCommand(["--deliberate", "--json", "task"], root);
		const statePath = ralplanStatePath(root);
		const runId = (JSON.parse(await fs.readFile(statePath, "utf-8")) as { run_id: string }).run_id;
		await runNativeRalplanCommand(
			["--write", "--stage", "revision", "--stage_n", "4", "--artifact", "# revision", "--run-id", runId],
			root,
		);
		const snapshotPath = activeSnapshotPath(root, TEST_SESSION_ID);
		const staleSnapshot = JSON.parse(await fs.readFile(snapshotPath, "utf-8"));
		await fs.writeFile(
			statePath,
			`${JSON.stringify({ skill: "ralplan", active: false, current_phase: "handoff", run_id: runId, version: 2 }, null, 2)}\n`,
			"utf-8",
		);
		await fs.writeFile(snapshotPath, `${JSON.stringify(staleSnapshot, null, 2)}\n`, "utf-8");
		await fs.writeFile(
			activeEntryPath(root, TEST_SESSION_ID, "ralplan"),
			`${JSON.stringify(
				{
					skill: "ralplan",
					active: true,
					phase: "revision",
					hud: { version: 1, chips: [{ label: "stage", value: "revision" }] },
				},
				null,
				2,
			)}\n`,
			"utf-8",
		);

		const visible = await readVisibleSkillActiveState(root);
		const entry = visible?.active_skills?.find(item => item.skill === "ralplan");
		expect(entry?.phase).toBe("handoff");
		expect(entry?.hud?.chips?.some(chip => chip.label === "stage" && chip.value === "handoff")).toBe(true);
	});

	it("rejects unknown --architect kinds with exit 2", async () => {
		const root = await tempDir();
		const result = await runNativeRalplanCommand(["--architect", "nope", "task"], root);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("unknown --architect kind");
	});

	it("rejects missing task description with exit 2", async () => {
		const root = await tempDir();
		const result = await runNativeRalplanCommand(["--deliberate"], root);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("requires a task description");
	});

	it("rejects unknown free-form flags with exit 2", async () => {
		const root = await tempDir();
		const result = await runNativeRalplanCommand(["--no-such-flag", "task"], root);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("unknown flag");
	});
});

describe("native gjc ralplan runtime — --write artifact path", () => {
	it("persists an inline artifact under .gjc/plans/ralplan/<run-id>/", async () => {
		const root = await tempDir();
		const result = await runNativeRalplanCommand(
			[
				"--write",
				"--stage",
				"planner",
				"--stage_n",
				"1",
				"--artifact",
				"# Plan body",
				"--run-id",
				"test-run-1",
				"--json",
			],
			root,
		);
		expect(result.status).toBe(0);
		const payload = JSON.parse(result.stdout ?? "{}");
		expect(payload.run_id).toBe("test-run-1");
		expect(payload.stage).toBe("planner");
		expect(payload.stage_n).toBe(1);
		expect(typeof payload.sha256).toBe("string");
		const filePath = ralplanPlanPath(root, "test-run-1", "stage-01-planner.md");
		const content = await fs.readFile(filePath, "utf-8");
		expect(content).toBe("# Plan body\n");
		const indexLine = (await fs.readFile(ralplanPlanPath(root, "test-run-1", "index.jsonl"), "utf-8")).trim();
		expect(JSON.parse(indexLine).sha256).toBe(payload.sha256);
	});

	it("keeps role-subagent writes in the seeded owner session", async () => {
		const root = await tempDir();
		const ownerSessionId = "owner-session";
		const childSessionId = "planner-subagent-session";
		const seed = await runNativeRalplanCommand(
			["--session-id", ownerSessionId, "--json", "plan without fragmenting artifacts"],
			root,
		);
		expect(seed.status).toBe(0);
		const seedReceipt = JSON.parse(seed.stdout ?? "{}") as { session_id: string; run_id: string };
		expect(seedReceipt).toMatchObject({ session_id: ownerSessionId, run_id: ownerSessionId });

		const previousSessionId = process.env.GJC_SESSION_ID;
		process.env.GJC_SESSION_ID = childSessionId;
		try {
			const result = await runNativeRalplanCommand(
				[
					"--write",
					"--stage",
					"planner",
					"--stage_n",
					"1",
					"--artifact",
					"# Owner-scoped plan",
					"--run-id",
					seedReceipt.run_id,
					"--json",
				],
				root,
			);
			expect(result.status).toBe(0);
			expect(JSON.parse(result.stdout ?? "{}")).toMatchObject({
				session_id: ownerSessionId,
				run_id: seedReceipt.run_id,
			});
		} finally {
			process.env.GJC_SESSION_ID = previousSessionId;
		}

		const ownerArtifact = path.join(
			sessionPlansDir(root, ownerSessionId),
			"ralplan",
			seedReceipt.run_id,
			"stage-01-planner.md",
		);
		const childArtifact = path.join(
			sessionPlansDir(root, childSessionId),
			"ralplan",
			seedReceipt.run_id,
			"stage-01-planner.md",
		);
		expect(await fs.readFile(ownerArtifact, "utf-8")).toBe("# Owner-scoped plan\n");
		expect(existsSync(childArtifact)).toBe(false);
		expect(existsSync(modeStatePath(root, childSessionId, "ralplan"))).toBe(false);
	});

	it("rejects an explicit session that conflicts with an existing run owner", async () => {
		const root = await tempDir();
		const ownerSessionId = "owner-session";
		const childSessionId = "critic-subagent-session";
		const seed = await runNativeRalplanCommand(
			["--session-id", ownerSessionId, "--json", "preserve immutable run ownership"],
			root,
		);
		const { run_id: runId } = JSON.parse(seed.stdout ?? "{}") as { run_id: string };

		const result = await runNativeRalplanCommand(
			[
				"--write",
				"--session-id",
				childSessionId,
				"--run-id",
				runId,
				"--stage",
				"critic",
				"--stage_n",
				"1",
				"--artifact",
				"# Critic",
				"--json",
			],
			root,
		);

		expect(result.status).toBe(2);
		expect(result.stderr).toContain(`run ${runId} is owned by session ${ownerSessionId}, not ${childSessionId}`);
		expect(existsSync(modeStatePath(root, childSessionId, "ralplan"))).toBe(false);
	});

	it("--artifact <file> reads contents from disk", async () => {
		const root = await tempDir();
		const artifactPath = path.join(root, "draft.md");
		await fs.writeFile(artifactPath, "# Draft\nbody\n");
		const result = await runNativeRalplanCommand(
			["--write", "--stage", "architect", "--stage_n", "2", "--artifact", artifactPath, "--run-id", "file-run"],
			root,
		);
		expect(result.status).toBe(0);
		const content = await fs.readFile(ralplanPlanPath(root, "file-run", "stage-02-architect.md"), "utf-8");
		expect(content).toBe("# Draft\nbody\n");
	});

	it("restricted role-agent bash treats --artifact paths as inline text", async () => {
		const root = await tempDir();
		const artifactPath = path.join(root, "secret.md");
		await fs.writeFile(artifactPath, "# Secret\nshould-not-be-read\n");
		const previous = process.env[GJC_RESTRICTED_ROLE_AGENT_BASH_ENV];
		process.env[GJC_RESTRICTED_ROLE_AGENT_BASH_ENV] = "1";
		try {
			const result = await runNativeRalplanCommand(
				[
					"--write",
					"--stage",
					"architect",
					"--stage_n",
					"2",
					"--artifact",
					artifactPath,
					"--run-id",
					"restricted-file-run",
				],
				root,
			);
			expect(result.status).toBe(0);
			const content = await fs.readFile(
				ralplanPlanPath(root, "restricted-file-run", "stage-02-architect.md"),
				"utf-8",
			);
			expect(content).toBe(`${artifactPath}\n`);
		} finally {
			if (previous === undefined) {
				delete process.env[GJC_RESTRICTED_ROLE_AGENT_BASH_ENV];
			} else {
				process.env[GJC_RESTRICTED_ROLE_AGENT_BASH_ENV] = previous;
			}
		}
	});

	it("--artifact-env reads artifact markdown from the sanctioned env var", async () => {
		const root = await tempDir();
		const previous = process.env[GJC_RALPLAN_ARTIFACT_ENV];
		process.env[GJC_RALPLAN_ARTIFACT_ENV] =
			'# Critic Review\n\nMentions `"studio"`, `use client`, $VALUE, and backslashes: C:\\tmp.\n';
		try {
			const result = await runNativeRalplanCommand(
				[
					"--write",
					"--stage",
					"critic",
					"--stage_n",
					"3",
					"--artifact-env",
					GJC_RALPLAN_ARTIFACT_ENV,
					"--run-id",
					"env-run",
				],
				root,
			);
			expect(result.status).toBe(0);
			const content = await fs.readFile(ralplanPlanPath(root, "env-run", "stage-03-critic.md"), "utf-8");
			expect(content).toContain('Mentions `"studio"`, `use client`, $VALUE');
			expect(content).toContain("C:\\tmp");
		} finally {
			if (previous === undefined) {
				delete process.env[GJC_RALPLAN_ARTIFACT_ENV];
			} else {
				process.env[GJC_RALPLAN_ARTIFACT_ENV] = previous;
			}
		}
	});

	it("--artifact-env rejects arbitrary env variable names", async () => {
		const root = await tempDir();
		const result = await runNativeRalplanCommand(
			["--write", "--stage", "critic", "--stage_n", "3", "--artifact-env", "HOME", "--run-id", "bad-env-run"],
			root,
		);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("--artifact-env must be GJC_RALPLAN_ARTIFACT");
	});

	it("final stage emits pending-approval.md alongside the stage artifact", async () => {
		const root = await tempDir();
		const result = await runNativeRalplanCommand(
			[
				"--write",
				"--stage",
				"final",
				"--stage_n",
				"6",
				"--artifact",
				"# Final Plan",
				"--run-id",
				"final-run",
				"--json",
			],
			root,
		);
		expect(result.status).toBe(0);
		const payload = JSON.parse(result.stdout ?? "{}");
		expect(typeof payload.pending_approval_path).toBe("string");
		expect(payload.auto_handoff).toMatchObject({ configuredTarget: "off", effectiveTarget: "off" });
		const pendingApproval = await fs.readFile(ralplanPlanPath(root, "final-run", "pending-approval.md"), "utf-8");
		expect(pendingApproval).toBe("# Final Plan\n");
	});

	it("rejects unknown --stage with exit 2", async () => {
		const root = await tempDir();
		const result = await runNativeRalplanCommand(
			["--write", "--stage", "nope", "--stage_n", "1", "--artifact", "x"],
			root,
		);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("unknown --stage");
	});

	it("rejects out-of-range --stage_n with exit 2", async () => {
		const root = await tempDir();
		const result = await runNativeRalplanCommand(
			["--write", "--stage", "planner", "--stage_n", "1000", "--artifact", "x"],
			root,
		);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("invalid --stage_n");
	});

	it("rejects malformed non-integer --stage_n like '1.5' or '1abc' with exit 2", async () => {
		const root = await tempDir();
		for (const bad of ["1.5", "1abc", "0", "-1", "abc"]) {
			const result = await runNativeRalplanCommand(
				["--write", "--stage", "planner", "--stage_n", bad, "--artifact", "x"],
				root,
			);
			expect(result.status, `expected rejection for ${bad}`).toBe(2);
			expect(result.stderr).toContain("invalid --stage_n");
		}
	});

	it("rejects --run-id with traversal characters with exit 2", async () => {
		const root = await tempDir();
		const result = await runNativeRalplanCommand(
			["--write", "--stage", "planner", "--stage_n", "1", "--artifact", "x", "--run-id", "../escape"],
			root,
		);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("invalid path component");
	});

	it("appends index.jsonl entries instead of overwriting", async () => {
		const root = await tempDir();
		await runNativeRalplanCommand(
			["--write", "--stage", "planner", "--stage_n", "1", "--artifact", "p1", "--run-id", "multi"],
			root,
		);
		await runNativeRalplanCommand(
			["--write", "--stage", "architect", "--stage_n", "2", "--artifact", "a2", "--run-id", "multi"],
			root,
		);
		const indexLines = (await fs.readFile(ralplanPlanPath(root, "multi", "index.jsonl"), "utf-8")).trim().split("\n");
		expect(indexLines.length).toBe(2);
		expect(JSON.parse(indexLines[0]).stage).toBe("planner");
		expect(JSON.parse(indexLines[1]).stage).toBe("architect");
	});

	it("keeps multiple --write calls in the same run when no --run-id is supplied", async () => {
		const root = await tempDir();
		const first = await runNativeRalplanCommand(
			["--write", "--stage", "planner", "--stage_n", "1", "--artifact", "p1", "--json"],
			root,
		);
		expect(first.status).toBe(0);
		const firstPayload = JSON.parse(first.stdout ?? "{}") as { run_id: string };

		const second = await runNativeRalplanCommand(
			["--write", "--stage", "architect", "--stage_n", "2", "--artifact", "a2", "--json"],
			root,
		);
		expect(second.status).toBe(0);
		const secondPayload = JSON.parse(second.stdout ?? "{}") as { run_id: string };

		// Without explicit --run-id, both writes should target the same auto-generated run.
		expect(secondPayload.run_id).toBe(firstPayload.run_id);

		const indexLines = (await fs.readFile(ralplanPlanPath(root, firstPayload.run_id, "index.jsonl"), "utf-8"))
			.trim()
			.split("\n");
		expect(indexLines.length).toBe(2);
		expect(JSON.parse(indexLines[0]).stage).toBe("planner");
		expect(JSON.parse(indexLines[1]).stage).toBe("architect");
	});

	it("ralplan consensus handoff seeds run_id that subsequent --write calls reuse", async () => {
		const root = await tempDir();
		const handoff = await runNativeRalplanCommand(["--deliberate", "--json", "task"], root);
		expect(handoff.status).toBe(0);
		const handoffPayload = JSON.parse(handoff.stdout ?? "{}") as { run_id: string };
		expect(typeof handoffPayload.run_id).toBe("string");

		const write = await runNativeRalplanCommand(
			["--write", "--stage", "planner", "--stage_n", "1", "--artifact", "# Plan", "--json"],
			root,
		);
		expect(write.status).toBe(0);
		const writePayload = JSON.parse(write.stdout ?? "{}") as { run_id: string };
		expect(writePayload.run_id).toBe(handoffPayload.run_id);
	});

	it("disposition stage fails closed on open conflicts and accepts authoritative same-pass receipts", async () => {
		const root = await tempDir();
		const runId = "disp-run";
		const planner = await writeRalplanArtifact(root, runId, "planner", 1, "# plan");
		expect(planner.status).toBe(0);
		const architect = await writeRalplanArtifact(root, runId, "architect", 1, "# architect remove field");
		expect(architect.status).toBe(0);
		const critic = await writeRalplanArtifact(root, runId, "critic", 1, "# critic keep field");
		expect(critic.status).toBe(0);
		const archReceipt = JSON.parse(architect.stdout ?? "{}") as { path: string; sha256: string };
		const critReceipt = JSON.parse(critic.stdout ?? "{}") as { path: string; sha256: string };

		const findings = [
			{
				findingId: "arch-1",
				targetId: "contract.field",
				action: "remove",
				severity: "block",
				evidence: "redundant with session identity",
				sourceRole: "architect",
				sourceReceipt: {
					stage: "architect",
					stageN: 1,
					path: archReceipt.path,
					sha256: archReceipt.sha256,
				},
			},
			{
				findingId: "crit-1",
				targetId: "contract.field",
				action: "add",
				severity: "watch",
				evidence: "needed for multi-repo binding",
				sourceRole: "critic",
				sourceReceipt: {
					stage: "critic",
					stageN: 1,
					path: critReceipt.path,
					sha256: critReceipt.sha256,
				},
			},
		];

		const openPath = path.join(root, "open-disposition.json");
		await fs.writeFile(
			openPath,
			JSON.stringify({
				schema: "ralplan.review_conflicts.v1",
				plannerStageN: 1,
				findings,
				dispositions: [],
			}),
		);
		const open = await runNativeRalplanCommand(
			["--write", "--stage", "disposition", "--stage_n", "1", "--artifact", openPath, "--run-id", runId],
			root,
		);
		expect(open.status).toBe(2);
		expect(open.stderr).toContain("Join blocked");

		const closedPath = path.join(root, "closed-disposition.json");
		await fs.writeFile(
			closedPath,
			JSON.stringify({
				schema: "ralplan.review_conflicts.v1",
				plannerStageN: 1,
				findings,
				dispositions: [
					{
						conflictId: "conflict:contract.field:arch-1:crit-1",
						choice: "accept_architect",
						rationale: "Field duplicates existing session identity.",
						decisionOwner: "ralplan-leader",
						affectedSections: ["## Contracts"],
					},
				],
			}),
		);
		const closed = await runNativeRalplanCommand(
			["--write", "--stage", "disposition", "--stage_n", "1", "--artifact", closedPath, "--run-id", runId, "--json"],
			root,
		);
		expect(closed.status).toBe(0);
		const payload = JSON.parse(closed.stdout ?? "{}") as { path: string; stage: string };
		expect(payload.stage).toBe("disposition");
		const body = await fs.readFile(payload.path, "utf-8");
		expect(body).toContain("ralplan.review_conflicts.v1");
		expect(body).toContain("dispositioned");
	});

	it("disposition stage rejects stage_n / plannerStageN mismatch and spoofed receipts", async () => {
		const root = await tempDir();
		const runId = "disp-spoof";
		const architect = await writeRalplanArtifact(root, runId, "architect", 1, "# architect");
		expect(architect.status).toBe(0);
		const critic = await writeRalplanArtifact(root, runId, "critic", 1, "# critic");
		expect(critic.status).toBe(0);
		const archReceipt = JSON.parse(architect.stdout ?? "{}") as { path: string; sha256: string };
		const critReceipt = JSON.parse(critic.stdout ?? "{}") as { path: string; sha256: string };

		const findings = [
			{
				findingId: "arch-1",
				targetId: "contract.field",
				action: "remove",
				severity: "block",
				evidence: "evidence",
				sourceRole: "architect",
				sourceReceipt: {
					stage: "architect",
					stageN: 1,
					path: archReceipt.path,
					sha256: archReceipt.sha256,
				},
			},
			{
				findingId: "crit-1",
				targetId: "contract.field",
				action: "add",
				severity: "watch",
				evidence: "evidence",
				sourceRole: "critic",
				sourceReceipt: {
					stage: "critic",
					stageN: 1,
					path: critReceipt.path,
					sha256: critReceipt.sha256,
				},
			},
		];
		const dispositions = [
			{
				conflictId: "conflict:contract.field:arch-1:crit-1",
				choice: "accept_architect",
				rationale: "ok",
				decisionOwner: "ralplan-leader",
				affectedSections: ["## Contracts"],
			},
		];

		// CLI --stage_n 2 vs plannerStageN 1 (wrong pass).
		const mismatchPath = path.join(root, "stage-mismatch.json");
		await fs.writeFile(
			mismatchPath,
			JSON.stringify({
				schema: "ralplan.review_conflicts.v1",
				plannerStageN: 1,
				findings,
				dispositions,
			}),
		);
		const mismatch = await runNativeRalplanCommand(
			["--write", "--stage", "disposition", "--stage_n", "2", "--artifact", mismatchPath, "--run-id", runId],
			root,
		);
		expect(mismatch.status).toBe(2);
		expect(mismatch.stderr).toMatch(/plannerStageN=1 does not match CLI --stage_n=2/);

		// Spoofed receipt path/hash not in index.
		const spoofPath = path.join(root, "spoofed-receipt.json");
		await fs.writeFile(
			spoofPath,
			JSON.stringify({
				schema: "ralplan.review_conflicts.v1",
				plannerStageN: 1,
				findings: [
					{
						...findings[0],
						sourceReceipt: {
							stage: "architect",
							stageN: 1,
							path: "/tmp/spoofed-architect.md",
							sha256: "deadbeef",
						},
					},
					findings[1],
				],
				dispositions,
			}),
		);
		const spoofed = await runNativeRalplanCommand(
			["--write", "--stage", "disposition", "--stage_n", "1", "--artifact", spoofPath, "--run-id", runId],
			root,
		);
		expect(spoofed.status).toBe(2);
		expect(spoofed.stderr).toMatch(/does not match indexed architect stage 1/);
	});
});

describe("native gjc ralplan runtime — run-state phase coherence", () => {
	const readPhase = async (root: string): Promise<string> => {
		const raw = await fs.readFile(ralplanStatePath(root), "utf-8");
		return (JSON.parse(raw) as { current_phase?: string }).current_phase ?? "";
	};

	it("advances current_phase to track each stage written after seeding", async () => {
		const root = await tempDir();
		const handoff = await runNativeRalplanCommand(["--deliberate", "--json", "task"], root);
		const runId = (JSON.parse(handoff.stdout ?? "{}") as { run_id: string }).run_id;
		expect(await readPhase(root)).toBe("planner");

		for (const [stage, stageN] of [
			["planner", "1"],
			["intent", "2"],
			["architect", "3"],
			["critic", "4"],
			["revision", "5"],
			["post-interview", "6"],
			["adr", "7"],
		] as const) {
			const result = await runNativeRalplanCommand(
				["--write", "--stage", stage, "--stage_n", stageN, "--artifact", `# ${stage}`, "--run-id", runId],
				root,
			);
			expect(result.status).toBe(0);
			expect(await readPhase(root)).toBe(stage);
		}
	});

	it("advances current_phase to final on the final stage write", async () => {
		const root = await tempDir();
		await runNativeRalplanCommand(["--deliberate", "--json", "task"], root);
		const runId = (
			JSON.parse(await fs.readFile(ralplanStatePath(root), "utf-8")) as {
				run_id: string;
			}
		).run_id;
		await runNativeRalplanCommand(
			["--write", "--stage", "adr", "--stage_n", "5", "--artifact", "# adr", "--run-id", runId],
			root,
		);
		expect(await readPhase(root)).toBe("adr");
		await runNativeRalplanCommand(
			["--write", "--stage", "final", "--stage_n", "6", "--artifact", "# final", "--run-id", runId],
			root,
		);
		expect(await readPhase(root)).toBe("final");
	});

	it("does not regress a handed-off run-state phase on a stray --write (chain guard intact)", async () => {
		const root = await tempDir();
		const statePath = ralplanStatePath(root);
		await fs.mkdir(path.dirname(statePath), { recursive: true });
		await fs.writeFile(
			statePath,
			JSON.stringify({
				skill: "ralplan",
				active: true,
				current_phase: "handoff",
				run_id: "locked-run",
				version: 2,
			}),
			"utf-8",
		);
		const result = await runNativeRalplanCommand(
			["--write", "--stage", "planner", "--stage_n", "1", "--artifact", "# Plan", "--run-id", "locked-run"],
			root,
		);
		expect(result.status).toBe(0);
		expect(await readPhase(root)).toBe("handoff");
	});

	it("doctor reports active-state phase drift from canonical final", async () => {
		const root = await tempDir();
		await runNativeRalplanCommand(["--deliberate", "--json", "task"], root);
		const statePath = ralplanStatePath(root);
		const runId = (JSON.parse(await fs.readFile(statePath, "utf-8")) as { run_id: string }).run_id;
		await runNativeRalplanCommand(
			["--write", "--stage", "revision", "--stage_n", "4", "--artifact", "# revision", "--run-id", runId],
			root,
		);
		const snapshotPath = activeSnapshotPath(root, TEST_SESSION_ID);
		const staleSnapshot = JSON.parse(await fs.readFile(snapshotPath, "utf-8"));
		await runNativeRalplanCommand(
			["--write", "--stage", "final", "--stage_n", "6", "--artifact", "# final", "--run-id", runId],
			root,
		);
		await fs.writeFile(snapshotPath, `${JSON.stringify(staleSnapshot, null, 2)}\n`, "utf-8");
		await fs.writeFile(
			activeEntryPath(root, TEST_SESSION_ID, "ralplan"),
			`${JSON.stringify({ skill: "ralplan", active: true, phase: "revision" }, null, 2)}\n`,
			"utf-8",
		);

		const result = await runNativeRalplanCommand(["doctor", "--json"], root);
		expect(result.status).toBe(1);
		const parsed = JSON.parse(result.stdout ?? "{}") as {
			problems?: Array<{ type: string; skill?: string; path: string; message: string }>;
		};
		const driftProblems = (parsed.problems ?? []).filter(
			problem =>
				problem.type === "stale_active_state" &&
				problem.skill === "ralplan" &&
				problem.message.includes("differs from canonical mode-state phase final"),
		);
		expect(driftProblems.some(problem => problem.path.endsWith(path.join("active", "ralplan.json")))).toBe(true);
		expect(driftProblems.some(problem => problem.path.endsWith("skill-active-state.json"))).toBe(true);
	});

	it("doctor reports drift from canonical inactive handoff", async () => {
		const root = await tempDir();
		await runNativeRalplanCommand(["--deliberate", "--json", "task"], root);
		const statePath = ralplanStatePath(root);
		const runId = (JSON.parse(await fs.readFile(statePath, "utf-8")) as { run_id: string }).run_id;
		await runNativeRalplanCommand(
			["--write", "--stage", "revision", "--stage_n", "4", "--artifact", "# revision", "--run-id", runId],
			root,
		);
		const snapshotPath = activeSnapshotPath(root, TEST_SESSION_ID);
		const staleSnapshot = JSON.parse(await fs.readFile(snapshotPath, "utf-8"));
		await fs.writeFile(
			statePath,
			`${JSON.stringify({ skill: "ralplan", active: false, current_phase: "handoff", run_id: runId, version: 2 }, null, 2)}\n`,
			"utf-8",
		);
		await fs.writeFile(snapshotPath, `${JSON.stringify(staleSnapshot, null, 2)}\n`, "utf-8");
		await fs.writeFile(
			activeEntryPath(root, TEST_SESSION_ID, "ralplan"),
			`${JSON.stringify({ skill: "ralplan", active: true, phase: "revision" }, null, 2)}\n`,
			"utf-8",
		);

		const result = await runNativeRalplanCommand(["doctor", "--json"], root);
		expect(result.status).toBe(1);
		const parsed = JSON.parse(result.stdout ?? "{}") as {
			problems?: Array<{ type: string; skill?: string; path: string; message: string }>;
		};
		const driftProblems = (parsed.problems ?? []).filter(
			problem =>
				problem.type === "stale_active_state" &&
				problem.skill === "ralplan" &&
				problem.message.includes("differs from canonical mode-state phase handoff"),
		);
		expect(driftProblems.some(problem => problem.path.endsWith(path.join("active", "ralplan.json")))).toBe(true);
		expect(driftProblems.some(problem => problem.path.endsWith("skill-active-state.json"))).toBe(true);
	});
});

describe("native gjc ralplan runtime — duplicate --write guard", () => {
	const runDir = ralplanRunDir;

	it("treats an identical repeated write as a deterministic no-op", async () => {
		const root = await tempDir();
		const args = ["--write", "--stage", "planner", "--stage_n", "1", "--artifact", "# Plan", "--run-id", "dup-run"];
		const first = await runNativeRalplanCommand([...args, "--json"], root);
		expect(first.status).toBe(0);
		expect((JSON.parse(first.stdout ?? "{}") as { deduplicated?: boolean }).deduplicated).toBeUndefined();

		const second = await runNativeRalplanCommand([...args, "--json"], root);
		expect(second.status).toBe(0);
		const payload = JSON.parse(second.stdout ?? "{}") as { deduplicated?: boolean; sha256: string };
		expect(payload.deduplicated).toBe(true);
		expect(payload.sha256).toBe((JSON.parse(first.stdout ?? "{}") as { sha256: string }).sha256);

		const indexLines = (await fs.readFile(path.join(runDir(root, "dup-run"), "index.jsonl"), "utf-8"))
			.trim()
			.split("\n")
			.filter(Boolean);
		expect(indexLines.length).toBe(1);
		const content = await fs.readFile(path.join(runDir(root, "dup-run"), "stage-01-planner.md"), "utf-8");
		expect(content).toBe("# Plan\n");
	});

	it("refuses to clobber an existing (stage, stage_n) with different content", async () => {
		const root = await tempDir();
		const first = await runNativeRalplanCommand(
			["--write", "--stage", "planner", "--stage_n", "1", "--artifact", "v1", "--run-id", "conflict-run"],
			root,
		);
		expect(first.status).toBe(0);

		const second = await runNativeRalplanCommand(
			["--write", "--stage", "planner", "--stage_n", "1", "--artifact", "v2", "--run-id", "conflict-run"],
			root,
		);
		expect(second.status).toBe(2);
		expect(second.stderr).toContain("refusing to overwrite ralplan planner stage 1");

		const indexLines = (await fs.readFile(path.join(runDir(root, "conflict-run"), "index.jsonl"), "utf-8"))
			.trim()
			.split("\n")
			.filter(Boolean);
		expect(indexLines.length).toBe(1);
		const content = await fs.readFile(path.join(runDir(root, "conflict-run"), "stage-01-planner.md"), "utf-8");
		expect(content).toBe("v1\n");
	});

	it("allows the same stage at a new stage_n (revision passes are not duplicates)", async () => {
		const root = await tempDir();
		await runNativeRalplanCommand(
			["--write", "--stage", "planner", "--stage_n", "1", "--artifact", "first", "--run-id", "multi-pass"],
			root,
		);
		const second = await runNativeRalplanCommand(
			["--write", "--stage", "planner", "--stage_n", "4", "--artifact", "second", "--run-id", "multi-pass"],
			root,
		);
		expect(second.status).toBe(0);
		const indexLines = (await fs.readFile(path.join(runDir(root, "multi-pass"), "index.jsonl"), "utf-8"))
			.trim()
			.split("\n")
			.filter(Boolean);
		expect(indexLines.length).toBe(2);
	});

	it("collapses concurrent identical writes to a single index.jsonl row (#660 TOCTOU)", async () => {
		const root = await tempDir();
		const args = ["--write", "--stage", "planner", "--stage_n", "1", "--artifact", "# Plan", "--run-id", "race-run"];

		// The command-level dedup (findExistingStageArtifact) and the ledger append
		// are not under one lock, so racing identical writes can both observe an
		// empty index and both append. The ledger writer serializes the append, so
		// exactly one row survives regardless of the race.
		const results = await Promise.all(Array.from({ length: 6 }, () => runNativeRalplanCommand([...args], root)));
		for (const result of results) {
			expect(result.status).toBe(0);
		}

		const indexLines = (await fs.readFile(path.join(runDir(root, "race-run"), "index.jsonl"), "utf-8"))
			.trim()
			.split("\n")
			.filter(Boolean);
		expect(indexLines.length).toBe(1);
		expect(JSON.parse(indexLines[0]).stage).toBe("planner");
	});
	it("uses one pre-persist ledger snapshot without claiming cross-process exclusivity", async () => {
		const root = await tempDir();
		const runId = "sequential-snapshot";
		const indexPath = path.join(ralplanRunDir(root, runId), "index.jsonl");
		const artifactPath = path.join(ralplanRunDir(root, runId), "stage-01-planner.md");
		const originalLstat = fs.lstat;
		let prePersistLedgerReads = 0;
		const lstatImplementation = (async (file: PathLike, options?: unknown) => {
			const target = typeof file === "string" ? file : String(file);
			if (path.resolve(target) === indexPath && !existsSync(artifactPath)) prePersistLedgerReads += 1;
			return await originalLstat(file, options as never);
		}) as typeof fs.lstat;
		const readSpy = spyOn(fs, "lstat").mockImplementation(lstatImplementation);
		try {
			// One invocation only: the documented sequence is intentionally not a
			// cross-process admission claim, lock, or CAS test.
			const result = await writeRalplanArtifact(root, runId, "planner", 1, "# plan");
			expect(result.status).toBe(0);
		} finally {
			readSpy.mockRestore();
		}
		expect(prePersistLedgerReads).toBe(1);
	});
	it("compacts oversized ralplan ledgers while retaining the current final receipt", async () => {
		const root = await tempDir();
		const runId = "bounded-ledger";
		const runDirPath = runDir(root, runId);
		await fs.mkdir(runDirPath, { recursive: true });
		const finalPath = path.join(runDirPath, "stage-01-final.md");
		const finalContent = "# final\n";
		await fs.writeFile(finalPath, finalContent);
		const finalAdmission = {
			configuredTarget: "ultragoal",
			effectiveTarget: "ultragoal",
			degradationReason: null,
			source: "project-config",
		};
		const rows = [
			{
				stage: "final",
				stage_n: 1,
				path: finalPath,
				created_at: "2026-01-01T00:00:00.000Z",
				sha256: createHash("sha256").update(finalContent).digest("hex"),
				auto_handoff: finalAdmission,
			},
			...Array.from({ length: 12_000 }, (_, index) => ({
				stage: "architect",
				stage_n: index + 1,
				path: path.join(runDirPath, `stage-${String(index + 1).padStart(5, "0")}-architect.md`),
				created_at: "2026-01-01T00:00:00.000Z",
				sha256: `${String(index).padStart(64, "0")}`,
			})),
		];
		const indexPath = path.join(runDirPath, "index.jsonl");
		await fs.writeFile(indexPath, `${rows.map(row => JSON.stringify(row)).join("\n")}\n`, "utf-8");
		expect((await fs.stat(indexPath)).size).toBeGreaterThan(1024 * 1024);

		const result = await writeRalplanArtifact(root, runId, "final", 1, "# final");
		expect(result.status, result.stderr).toBe(0);
		const compacted = await fs.readFile(indexPath, "utf-8");
		expect(Buffer.byteLength(compacted, "utf8")).toBeLessThanOrEqual(1024 * 1024);
		const persistedRows = compacted
			.trim()
			.split("\n")
			.map(line => JSON.parse(line) as Record<string, unknown>);
		expect(persistedRows).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					stage: "final",
					stage_n: 1,
					path: finalPath,
					auto_handoff: finalAdmission,
				}),
			]),
		);
	});
});

describe("native gjc ralplan runtime — persisted role-agent state", () => {
	const statePath = (root: string) => ralplanStatePath(root);

	async function readState(root: string): Promise<Record<string, unknown>> {
		const raw = await fs.readFile(statePath(root), "utf-8");
		return JSON.parse(raw) as Record<string, unknown>;
	}

	it("records planner id + resumable into run state and echoes planner_state", async () => {
		const root = await tempDir();
		const result = await runNativeRalplanCommand(
			[
				"--write",
				"--stage",
				"planner",
				"--stage_n",
				"1",
				"--artifact",
				"# Plan",
				"--run-id",
				"pp-run",
				"--planner-id",
				"0-Planner",
				"--planner-resumable",
				"true",
				"--json",
			],
			root,
		);
		expect(result.status).toBe(0);
		const payload = JSON.parse(result.stdout ?? "{}");
		expect(payload.planner_state).toEqual({
			planner_subagent_id: "0-Planner",
			planner_resumable: true,
		});
		const state = await readState(root);
		expect(state.planner_subagent_id).toBe("0-Planner");
		expect(state.planner_resumable).toBe(true);
		expect(state.run_id).toBe("pp-run");
	});

	it("accepts --planner-resumable false", async () => {
		const root = await tempDir();
		const result = await runNativeRalplanCommand(
			[
				"--write",
				"--stage",
				"revision",
				"--stage_n",
				"2",
				"--artifact",
				"# Rev",
				"--run-id",
				"pp-false",
				"--planner-resumable",
				"false",
				"--json",
			],
			root,
		);
		expect(result.status).toBe(0);
		const state = await readState(root);
		expect(state.planner_resumable).toBe(false);
	});

	it("records review-lane ids in run state and echoes per-lane state", async () => {
		const root = await tempDir();
		const architect = await runNativeRalplanCommand(
			[
				"--write",
				"--stage",
				"architect",
				"--stage_n",
				"1",
				"--artifact",
				"# Architecture review",
				"--run-id",
				"persisted-review-roles",
				"--architect-id",
				"0-Architect",
				"--architect-resumable",
				"true",
				"--json",
			],
			root,
		);
		expect(architect.status).toBe(0);
		expect(JSON.parse(architect.stdout ?? "{}").architect_state).toEqual({
			architect_id: "0-Architect",
			architect_resumable: true,
		});

		const critic = await runNativeRalplanCommand(
			[
				"--write",
				"--stage",
				"critic",
				"--stage_n",
				"1",
				"--artifact",
				"# Critic review",
				"--run-id",
				"persisted-review-roles",
				"--critic-id",
				"0-Critic",
				"--json",
			],
			root,
		);
		expect(critic.status).toBe(0);
		expect(JSON.parse(critic.stdout ?? "{}").critic_state).toEqual({ critic_id: "0-Critic" });

		const state = await readState(root);
		expect(state.architect_id).toBe("0-Architect");
		expect(state.architect_resumable).toBe(true);
		expect(state.critic_id).toBe("0-Critic");
		expect("critic_resumable" in state).toBe(false);
	});

	it("rejects reviewer metadata on the wrong review stage with exit 2", async () => {
		const root = await tempDir();
		const architectOnCritic = await runNativeRalplanCommand(
			[
				"--write",
				"--stage",
				"critic",
				"--stage_n",
				"1",
				"--artifact",
				"x",
				"--run-id",
				"wrong-architect-stage",
				"--architect-id",
				"0-Architect",
			],
			root,
		);
		expect(architectOnCritic.status).toBe(2);
		expect(architectOnCritic.stderr).toContain("--architect-id is only valid with --stage architect");

		const criticOnArchitect = await runNativeRalplanCommand(
			[
				"--write",
				"--stage",
				"architect",
				"--stage_n",
				"1",
				"--artifact",
				"x",
				"--run-id",
				"wrong-critic-stage",
				"--critic-resumable",
				"false",
			],
			root,
		);
		expect(criticOnArchitect.status).toBe(2);
		expect(criticOnArchitect.stderr).toContain("--critic-resumable is only valid with --stage critic");
	});

	it("rejects invalid review-lane ids and resumable values with exit 2", async () => {
		const root = await tempDir();
		const invalidArchitectId = await runNativeRalplanCommand(
			[
				"--write",
				"--stage",
				"architect",
				"--stage_n",
				"1",
				"--artifact",
				"x",
				"--run-id",
				"invalid-architect-id",
				"--architect-id",
				"invalid id",
			],
			root,
		);
		expect(invalidArchitectId.status).toBe(2);
		expect(invalidArchitectId.stderr).toContain("invalid --architect-id");

		const invalidCriticResumable = await runNativeRalplanCommand(
			[
				"--write",
				"--stage",
				"critic",
				"--stage_n",
				"1",
				"--artifact",
				"x",
				"--run-id",
				"invalid-critic-resumable",
				"--critic-resumable",
				"maybe",
			],
			root,
		);
		expect(invalidCriticResumable.status).toBe(2);
		expect(invalidCriticResumable.stderr).toContain("invalid --critic-resumable");
	});

	it("records fallback metadata on a critic write", async () => {
		const root = await tempDir();
		const result = await runNativeRalplanCommand(
			[
				"--write",
				"--stage",
				"critic",
				"--stage_n",
				"2",
				"--artifact",
				"# Fresh critic review",
				"--run-id",
				"critic-fallback",
				"--critic-id",
				"1-CriticFresh",
				"--critic-resumable",
				"false",
				"--fallback-reason",
				"context_unavailable",
				"--fallback-attempted-id",
				"0-CriticOld",
				"--fallback-stage-n",
				"2",
				"--fallback-receipt-path",
				".gjc/plans/ralplan/critic-fallback/stage-02-critic.md",
				"--json",
			],
			root,
		);
		expect(result.status).toBe(0);
		expect(JSON.parse(result.stdout ?? "{}").critic_state).toEqual({
			critic_id: "1-CriticFresh",
			critic_resumable: false,
			critic_fallback_reason: "context_unavailable",
			critic_fallback_attempted_id: "0-CriticOld",
			critic_fallback_stage_n: 2,
			critic_fallback_receipt_path: ".gjc/plans/ralplan/critic-fallback/stage-02-critic.md",
		});
		const state = await readState(root);
		expect(state.critic_id).toBe("1-CriticFresh");
		expect(state.critic_resumable).toBe(false);
		expect(state.critic_fallback_reason).toBe("context_unavailable");
		expect(state.critic_fallback_attempted_id).toBe("0-CriticOld");
		expect(state.critic_fallback_stage_n).toBe(2);
		expect(state.critic_fallback_receipt_path).toBe(".gjc/plans/ralplan/critic-fallback/stage-02-critic.md");
	});

	it("omits planner fields when no planner flags are supplied (existing writes unaffected)", async () => {
		const root = await tempDir();
		const result = await runNativeRalplanCommand(
			["--write", "--stage", "planner", "--stage_n", "1", "--artifact", "# Plan", "--run-id", "plain", "--json"],
			root,
		);
		expect(result.status).toBe(0);
		const payload = JSON.parse(result.stdout ?? "{}");
		expect(payload.planner_state).toBeUndefined();
		const state = await readState(root);
		expect("planner_subagent_id" in state).toBe(false);
		expect("planner_resumable" in state).toBe(false);
	});

	it("rejects corrupt ralplan state before persisting an active run id", async () => {
		const root = await tempDir();
		await fs.mkdir(path.dirname(statePath(root)), { recursive: true });
		await fs.writeFile(statePath(root), "{broken json", "utf-8");

		const result = await runNativeRalplanCommand(
			["--write", "--stage", "planner", "--stage_n", "1", "--artifact", "# Plan", "--run-id", "corrupt", "--json"],
			root,
		);

		expect(result.status).toBe(2);
		expect(result.stderr).toContain("existing ralplan state is corrupt or tampered");
		expect(await fs.readFile(statePath(root), "utf-8")).toBe("{broken json");
	});

	it("rejects corrupt ralplan state before applying planner metadata", async () => {
		const root = await tempDir();
		await fs.mkdir(path.dirname(statePath(root)), { recursive: true });
		await fs.writeFile(statePath(root), "{broken json", "utf-8");

		const result = await runNativeRalplanCommand(
			[
				"--write",
				"--stage",
				"planner",
				"--stage_n",
				"1",
				"--artifact",
				"# Plan",
				"--run-id",
				"corrupt-planner",
				"--planner-id",
				"0-Planner",
				"--json",
			],
			root,
		);

		expect(result.status).toBe(2);
		expect(result.stderr).toContain("existing ralplan state is corrupt or tampered");
		expect(await fs.readFile(statePath(root), "utf-8")).toBe("{broken json");
	});

	it("records fallback metadata together with a fresh planner id", async () => {
		const root = await tempDir();
		const result = await runNativeRalplanCommand(
			[
				"--write",
				"--stage",
				"revision",
				"--stage_n",
				"3",
				"--artifact",
				"# Rev",
				"--run-id",
				"pp-fb",
				"--planner-id",
				"1-PlannerFresh",
				"--fallback-reason",
				"context_unavailable",
				"--fallback-attempted-id",
				"0-PlannerOld",
				"--fallback-stage-n",
				"3",
				"--fallback-receipt-path",
				".gjc/plans/ralplan/pp-fb/stage-03-revision.md",
				"--json",
			],
			root,
		);
		expect(result.status).toBe(0);
		const state = await readState(root);
		expect(state.planner_fallback_reason).toBe("context_unavailable");
		expect(state.planner_fallback_attempted_id).toBe("0-PlannerOld");
		expect(state.planner_fallback_stage_n).toBe(3);
		expect(state.planner_fallback_receipt_path).toBe(".gjc/plans/ralplan/pp-fb/stage-03-revision.md");
		expect(state.planner_subagent_id).toBe("1-PlannerFresh");
	});

	it("rejects invalid --planner-resumable with exit 2", async () => {
		const root = await tempDir();
		const result = await runNativeRalplanCommand(
			[
				"--write",
				"--stage",
				"planner",
				"--stage_n",
				"1",
				"--artifact",
				"x",
				"--run-id",
				"bad-bool",
				"--planner-resumable",
				"yes",
			],
			root,
		);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("invalid --planner-resumable");
	});

	it("rejects invalid --planner-id with exit 2", async () => {
		const root = await tempDir();
		const result = await runNativeRalplanCommand(
			[
				"--write",
				"--stage",
				"planner",
				"--stage_n",
				"1",
				"--artifact",
				"x",
				"--run-id",
				"bad-id",
				"--planner-id",
				"bad id!",
			],
			root,
		);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("invalid --planner-id");
	});

	it("rejects unknown --fallback-reason with exit 2", async () => {
		const root = await tempDir();
		const result = await runNativeRalplanCommand(
			[
				"--write",
				"--stage",
				"revision",
				"--stage_n",
				"2",
				"--artifact",
				"x",
				"--run-id",
				"bad-reason",
				"--fallback-reason",
				"because",
			],
			root,
		);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("invalid --fallback-reason");
	});

	it("requires --fallback-reason when other fallback flags are present", async () => {
		const root = await tempDir();
		const result = await runNativeRalplanCommand(
			[
				"--write",
				"--stage",
				"revision",
				"--stage_n",
				"2",
				"--artifact",
				"x",
				"--run-id",
				"missing-reason",
				"--fallback-attempted-id",
				"0-Old",
			],
			root,
		);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("--fallback-reason is required");
	});

	it("does not persist an artifact when planner flags are invalid (fail-fast)", async () => {
		const root = await tempDir();
		const result = await runNativeRalplanCommand(
			[
				"--write",
				"--stage",
				"planner",
				"--stage_n",
				"1",
				"--artifact",
				"# Plan",
				"--run-id",
				"no-side-effect",
				"--planner-resumable",
				"maybe",
			],
			root,
		);
		expect(result.status).toBe(2);
		const filePath = ralplanPlanPath(root, "no-side-effect", "stage-01-planner.md");
		await expect(fs.readFile(filePath, "utf-8")).rejects.toThrow();
	});

	it("requires --fallback-attempted-id alongside --fallback-reason", async () => {
		const root = await tempDir();
		const result = await runNativeRalplanCommand(
			[
				"--write",
				"--stage",
				"revision",
				"--stage_n",
				"2",
				"--artifact",
				"x",
				"--run-id",
				"fb-missing-id",
				"--fallback-reason",
				"context_unavailable",
				"--fallback-stage-n",
				"2",
			],
			root,
		);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("--fallback-attempted-id is required");
	});

	it("requires --fallback-stage-n alongside --fallback-reason", async () => {
		const root = await tempDir();
		const result = await runNativeRalplanCommand(
			[
				"--write",
				"--stage",
				"revision",
				"--stage_n",
				"2",
				"--artifact",
				"x",
				"--run-id",
				"fb-missing-stage",
				"--fallback-reason",
				"context_unavailable",
				"--fallback-attempted-id",
				"0-Old",
			],
			root,
		);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("--fallback-stage-n is required");
	});

	it("rejects a planner flag supplied without a value (missing value at EOF)", async () => {
		const root = await tempDir();
		const result = await runNativeRalplanCommand(
			[
				"--write",
				"--stage",
				"planner",
				"--stage_n",
				"1",
				"--artifact",
				"# Plan",
				"--run-id",
				"eof-flag",
				"--planner-id",
			],
			root,
		);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("missing value for --planner-id");
	});
});

describe("native gjc ralplan runtime — post-clear re-activation (#644)", () => {
	const readState = async (
		root: string,
	): Promise<{
		active?: unknown;
		current_phase?: unknown;
		run_id?: unknown;
		handoff_from?: unknown;
		handoff_at?: unknown;
	}> => {
		const raw = await fs.readFile(ralplanStatePath(root), "utf-8");
		return JSON.parse(raw);
	};

	it("re-asserts active:true and resets phase out of terminal lock when a new run_id is written after a clear", async () => {
		const root = await tempDir();
		await runNativeRalplanCommand(["--deliberate", "task"], root);
		const statePath = ralplanStatePath(root);
		const seeded = await readState(root);
		expect(seeded.active).toBe(true);

		// Simulate `gjc state ralplan clear`: active -> false, phase -> complete.
		await fs.writeFile(
			statePath,
			JSON.stringify({
				...seeded,
				active: false,
				current_phase: "complete",
				handoff_from: "deep-interview",
				handoff_at: "2026-01-01T00:00:00.000Z",
			}),
			"utf-8",
		);

		// A subsequent --write with a NEW run_id starts a fresh run and must re-arm the skill.
		const result = await runNativeRalplanCommand(
			["--write", "--stage", "planner", "--stage_n", "1", "--artifact", "# Plan", "--run-id", "new-run-after-clear"],
			root,
		);
		expect(result.status).toBe(0);

		const after = await readState(root);
		expect(after.run_id).toBe("new-run-after-clear");
		expect(after.active).toBe(true);
		expect(after.current_phase).toBe("planner");
		expect(after.handoff_from).toBeUndefined();
		expect(after.handoff_at).toBeUndefined();
	});

	it("re-asserts active:true on a same-run continuation write at the current phase", async () => {
		const root = await tempDir();
		const statePath = ralplanStatePath(root);
		await fs.mkdir(path.dirname(statePath), { recursive: true });
		await fs.writeFile(
			statePath,
			JSON.stringify({
				skill: "ralplan",
				active: false,
				current_phase: "planner",
				run_id: "same-run-continuation",
				version: 2,
			}),
			"utf-8",
		);

		const result = await runNativeRalplanCommand(
			[
				"--write",
				"--stage",
				"planner",
				"--stage_n",
				"1",
				"--artifact",
				"# Plan",
				"--run-id",
				"same-run-continuation",
			],
			root,
		);
		expect(result.status).toBe(0);

		const after = await readState(root);
		expect(after.run_id).toBe("same-run-continuation");
		expect(after.active).toBe(true);
		expect(after.current_phase).toBe("planner");
	});

	it("does not re-arm a cleared run on a stray same-run-id --write (demote-on-clear preserved)", async () => {
		const root = await tempDir();
		await runNativeRalplanCommand(["--deliberate", "task"], root);
		const statePath = ralplanStatePath(root);
		const seeded = await readState(root);
		const seededRunId = seeded.run_id as string;

		await fs.writeFile(statePath, JSON.stringify({ ...seeded, active: false, current_phase: "complete" }), "utf-8");

		// A stray --write reusing the SAME (cleared) run_id must not silently re-arm a finished run.
		const result = await runNativeRalplanCommand(
			["--write", "--stage", "planner", "--stage_n", "1", "--artifact", "# Plan", "--run-id", seededRunId],
			root,
		);
		expect(result.status).toBe(0);

		const after = await readState(root);
		expect(after.active).toBe(false);
		expect(after.current_phase).toBe("complete");
	});
});
describe("ralplan automatic handoff admission (#3398)", () => {
	it("defaults to off when project and user config.yml files are absent", async () => {
		const root = await tempDir();
		const userDir = await tempDir();
		const previousAgentDir = getAgentDir();
		const previousAgentOverride = process.env.GJC_CODING_AGENT_DIR;
		try {
			setAgentDir(userDir);
			expect(await resolveRalplanAutoHandoff(root)).toEqual({
				configuredTarget: "off",
				effectiveTarget: "off",
				degradationReason: null,
				source: "default",
			});
		} finally {
			setAgentDir(previousAgentDir);
			if (previousAgentOverride === undefined) delete process.env.GJC_CODING_AGENT_DIR;
			else process.env.GJC_CODING_AGENT_DIR = previousAgentOverride;
		}
	});

	it("rejects malformed project config.yml rather than falling through to user config.yml", async () => {
		const root = await tempDir();
		const userDir = await tempDir();
		const projectPath = path.join(root, ".gjc", "config.yml");
		const previousAgentDir = getAgentDir();
		const previousAgentOverride = process.env.GJC_CODING_AGENT_DIR;
		try {
			setAgentDir(userDir);
			await fs.writeFile(
				path.join(userDir, "config.yml"),
				YAML.stringify({ gjc: { ralplan: { autoHandoff: "ultragoal" } } }, null, 2),
				"utf-8",
			);
			await fs.mkdir(path.dirname(projectPath), { recursive: true });
			await fs.writeFile(projectPath, "{invalid: [yaml", "utf-8");

			await expect(resolveRalplanAutoHandoff(root)).rejects.toThrow(
				`invalid ralplan settings at ${projectPath}: malformed YAML`,
			);
		} finally {
			setAgentDir(previousAgentDir);
			if (previousAgentOverride === undefined) delete process.env.GJC_CODING_AGENT_DIR;
			else process.env.GJC_CODING_AGENT_DIR = previousAgentOverride;
		}
	});

	it("rejects malformed agent config.yml instead of treating automatic handoff as off", async () => {
		const root = await tempDir();
		const home = await tempDir();
		const configDir = ".test-gjc";
		const agentDir = await tempDir();
		const agentConfigPath = path.join(agentDir, "config.yml");
		await fs.mkdir(path.dirname(agentConfigPath), { recursive: true });
		await fs.writeFile(agentConfigPath, "{invalid: [yaml", "utf-8");

		const proc = Bun.spawn([process.execPath, CONFIG_ROOT_CONFIG_PROBE, "--ralplan-auto-handoff"], {
			cwd: root,
			env: { ...process.env, HOME: home, GJC_CONFIG_DIR: configDir, GJC_CODING_AGENT_DIR: agentDir },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);

		expect(await proc.exited).not.toBe(0);
		expect(stderr).toContain(`invalid ralplan settings at ${agentConfigPath}: malformed YAML`);
	});
	it("rejects an invalid configured automatic handoff target in project config.yml", async () => {
		const root = await tempDir();
		const projectPath = path.join(root, ".gjc", "config.yml");
		await fs.mkdir(path.dirname(projectPath), { recursive: true });
		await fs.writeFile(projectPath, YAML.stringify({ gjc: { ralplan: { autoHandoff: "later" } } }, null, 2), "utf-8");

		await expect(resolveRalplanAutoHandoff(root)).rejects.toThrow(
			`invalid ralplan settings at ${projectPath}: expected gjc.ralplan.autoHandoff to be one of off, ultragoal`,
		);
	});
	it("rejects invalid final admission config before writing final artifacts", async () => {
		const root = await tempDir();
		await fs.mkdir(path.join(root, ".gjc"), { recursive: true });
		await fs.writeFile(
			path.join(root, ".gjc", "config.yml"),
			YAML.stringify({ gjc: { ralplan: { autoHandoff: "later" } } }, null, 2),
			"utf-8",
		);

		const result = await writeRalplanArtifact(root, "invalid-final-admission", "final", 1, "# final");
		expect(result.status).toBe(2);
		expect(existsSync(ralplanPlanPath(root, "invalid-final-admission", "stage-01-final.md"))).toBe(false);
		expect(existsSync(ralplanPlanPath(root, "invalid-final-admission", "pending-approval.md"))).toBe(false);
		expect(existsSync(ralplanPlanPath(root, "invalid-final-admission", "index.jsonl"))).toBe(false);
	});
	it("resolves ultragoal and a usable team target from project config.yml", async () => {
		const root = await tempDir();
		await fs.mkdir(path.join(root, ".gjc"), { recursive: true });
		await fs.writeFile(
			path.join(root, ".gjc", "config.yml"),
			YAML.stringify({ gjc: { ralplan: { autoHandoff: "ultragoal" } } }, null, 2),
			"utf-8",
		);
		expect(await resolveRalplanAutoHandoff(root)).toMatchObject({
			configuredTarget: "ultragoal",
			effectiveTarget: "ultragoal",
			source: path.join(root, ".gjc", "config.yml"),
		});
	});

	it("persists a final admission and returns it on an identical final dedupe", async () => {
		const root = await tempDir();
		await fs.mkdir(path.join(root, ".gjc"), { recursive: true });
		await fs.writeFile(
			path.join(root, ".gjc", "config.yml"),
			YAML.stringify({ gjc: { ralplan: { autoHandoff: "ultragoal" } } }, null, 2),
			"utf-8",
		);
		const args = ["--write", "--stage", "final", "--stage_n", "1", "--artifact", "# final", "--json"];
		const first = await runNativeRalplanCommand(args, root);
		const second = await runNativeRalplanCommand(args, root);
		expect(JSON.parse(first.stdout ?? "{}").auto_handoff).toMatchObject({
			configuredTarget: "ultragoal",
			effectiveTarget: "ultragoal",
		});
		expect(JSON.parse(second.stdout ?? "{}")).toMatchObject({
			deduplicated: true,
			auto_handoff: { configuredTarget: "ultragoal", effectiveTarget: "ultragoal" },
		});
		const state = JSON.parse(await fs.readFile(ralplanStatePath(root), "utf-8"));
		expect(state.auto_handoff).toMatchObject({ configuredTarget: "ultragoal", effectiveTarget: "ultragoal" });
		expect((await readRalplanHudChips(root)).find(chip => chip.label === "handoff")).toMatchObject({
			value: "ultragoal→ultragoal",
		});
	});
	it.each([
		"missing admission",
		"pending publication",
		"missing state",
	])("repairs the authenticated final admission projection after a crash-gap dedupe: %s", async gap => {
		const root = await tempDir();
		const runId = "final-admission-crash-gap";
		await fs.mkdir(path.join(root, ".gjc"), { recursive: true });
		await fs.writeFile(
			path.join(root, ".gjc", "config.yml"),
			YAML.stringify({ gjc: { ralplan: { autoHandoff: "ultragoal" } } }, null, 2),
			"utf-8",
		);
		const first = JSON.parse((await writeRalplanArtifact(root, runId, "final", 1, "# final")).stdout ?? "{}");
		const expectedAdmission = first.auto_handoff;
		const statePath = ralplanStatePath(root);
		const state = JSON.parse(await fs.readFile(statePath, "utf-8")) as Record<string, unknown>;
		delete state.auto_handoff;
		if (gap === "pending publication") {
			state.final_publication_pending = {
				run_id: runId,
				publication_id: "interrupted-final-publication",
				final_sha256: first.sha256,
				started_at: new Date().toISOString(),
			};
		}
		if (gap === "missing state") await fs.rm(statePath);
		else await fs.writeFile(statePath, `${JSON.stringify(state)}\n`, "utf-8");

		const retry = JSON.parse((await writeRalplanArtifact(root, runId, "final", 1, "# final")).stdout ?? "{}");
		expect(retry).toMatchObject({ deduplicated: true, auto_handoff: expectedAdmission });
		const restoredState = JSON.parse(await fs.readFile(statePath, "utf-8")) as Record<string, unknown>;
		expect(restoredState.auto_handoff).toEqual(expectedAdmission);
		expect(restoredState.receipt).toMatchObject({ command: "gjc ralplan final-admission" });
		expect(restoredState).toMatchObject({ run_id: runId, active: true, current_phase: "final" });
		expect(restoredState.final_publication_pending).toBeUndefined();
	});
	it("overlays a later durable PLANNING-STUCK marker on final dedupe", async () => {
		const root = await tempDir();
		const runId = "final-then-stuck";
		await fs.mkdir(path.join(root, ".gjc"), { recursive: true });
		await fs.writeFile(
			path.join(root, ".gjc", "config.yml"),
			YAML.stringify({ gjc: { ralplan: { autoHandoff: "ultragoal", maxIterations: 1 } } }, null, 2),
			"utf-8",
		);

		expect((await writeRalplanArtifact(root, runId, "final", 1, "# final")).status).toBe(0);
		expect((await writeRalplanArtifact(root, runId, "planner", 1, "# plan")).status).toBe(3);
		expect((await writeRalplanArtifact(root, runId, "revision", 2, "# blocked")).status).toBe(3);

		const deduplicated = JSON.parse((await writeRalplanArtifact(root, runId, "final", 1, "# final")).stdout ?? "{}");
		expect(deduplicated).toMatchObject({
			deduplicated: true,
			auto_handoff: {
				configuredTarget: "ultragoal",
				effectiveTarget: "off",
				degradationReason: "planning_stuck",
			},
		});
		const persisted = JSON.parse(await fs.readFile(ralplanStatePath(root), "utf8")) as Record<string, unknown>;
		expect(persisted.auto_handoff).toMatchObject({
			effectiveTarget: "off",
			degradationReason: "planning_stuck",
		});
		expect(persisted.receipt).toMatchObject({ command: "gjc ralplan final-admission" });
	});
	it("uses the final ledger admission after state loss and config changes", async () => {
		const root = await tempDir();
		const runId = "durable-final-admission";
		await fs.mkdir(path.join(root, ".gjc"), { recursive: true });
		await fs.writeFile(
			path.join(root, ".gjc", "config.yml"),
			YAML.stringify({ gjc: { ralplan: { autoHandoff: "ultragoal" } } }, null, 2),
			"utf-8",
		);
		expect((await writeRalplanArtifact(root, runId, "final", 1, "# final")).status).toBe(0);

		await fs.rm(ralplanStatePath(root));
		expect((await writeRalplanArtifact(root, "another-run", "planner", 1, "# other")).status).toBe(0);
		const currentState = await fs.readFile(ralplanStatePath(root), "utf-8");
		expect(JSON.parse(currentState)).toMatchObject({ run_id: "another-run", active: true, current_phase: "planner" });
		await fs.writeFile(
			path.join(root, ".gjc", "config.yml"),
			YAML.stringify({ gjc: { ralplan: { autoHandoff: "off" } } }, null, 2),
			"utf-8",
		);
		const retry = JSON.parse((await writeRalplanArtifact(root, runId, "final", 1, "# final")).stdout ?? "{}");
		expect(retry).toMatchObject({
			deduplicated: true,
			auto_handoff: { configuredTarget: "ultragoal", effectiveTarget: "ultragoal" },
		});
		expect(await fs.readFile(ralplanStatePath(root), "utf-8")).toBe(currentState);
	});
	it("returns a cleared run's final receipt without reactivating its projection", async () => {
		const root = await tempDir();
		const runId = "cleared-final-retry";
		const first = await writeRalplanArtifact(root, runId, "final", 1, "# final");
		expect(first.status).toBe(0);
		expect((await runNativeStateCommand(["clear", "--mode", "ralplan"], root)).status).toBe(0);
		const clearedState = await fs.readFile(ralplanStatePath(root), "utf-8");
		expect(JSON.parse(clearedState)).toMatchObject({ run_id: runId, active: false, current_phase: "complete" });

		const retry = await writeRalplanArtifact(root, runId, "final", 1, "# final");
		expect(retry.status).toBe(0);
		expect(JSON.parse(retry.stdout ?? "{}")).toMatchObject({
			deduplicated: true,
			auto_handoff: JSON.parse(first.stdout ?? "{}").auto_handoff,
		});
		expect(await fs.readFile(ralplanStatePath(root), "utf-8")).toBe(clearedState);
	});
	it("rejects a new final publication for a cleared run without changing state or artifacts", async () => {
		const root = await tempDir();
		const runId = "cleared-final-new";
		expect((await writeRalplanArtifact(root, runId, "final", 1, "# final")).status).toBe(0);
		expect((await runNativeStateCommand(["clear", "--mode", "ralplan"], root)).status).toBe(0);
		const clearedState = await fs.readFile(ralplanStatePath(root), "utf-8");
		expect(JSON.parse(clearedState)).toMatchObject({ run_id: runId, active: false, current_phase: "complete" });
		const indexPath = ralplanPlanPath(root, runId, "index.jsonl");
		const indexBefore = await fs.readFile(indexPath, "utf-8");
		const pendingPath = ralplanPlanPath(root, runId, "pending-approval.md");
		const pendingBefore = await fs.readFile(pendingPath, "utf-8");

		const result = await writeRalplanArtifact(root, runId, "final", 2, "# replacement final");
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("locked phase");
		expect(await fs.readFile(ralplanStatePath(root), "utf-8")).toBe(clearedState);
		expect(await fs.readFile(indexPath, "utf-8")).toBe(indexBefore);
		expect(await fs.readFile(pendingPath, "utf-8")).toBe(pendingBefore);
		expect(existsSync(ralplanPlanPath(root, runId, "stage-02-final.md"))).toBe(false);
	});

	it("refuses explicit writes to a historical run after retirement but preserves receipt retries and fresh IDs", async () => {
		const root = await tempDir();
		const runId = "retired-explicit";
		const final = await writeRalplanArtifact(root, runId, "final", 1, "# old final");
		expect(final.status, final.stderr).toBe(0);
		const clear = await runNativeStateCommand(["clear", "--mode", "ralplan"], root);
		expect(clear.status, clear.stderr).toBe(0);
		const replacement = await runNativeRalplanCommand(["Plan the replacement export"], root);
		expect(replacement.status, replacement.stderr).toBe(0);
		const statePath = ralplanStatePath(root);
		const replacementState = await fs.readFile(statePath, "utf8");
		const indexPath = ralplanPlanPath(root, runId, "index.jsonl");
		const indexBefore = await fs.readFile(indexPath, "utf8");
		for (const stage of ["planner", "final"] as const) {
			const late = await writeRalplanArtifact(root, runId, stage, 2, "# late artifact");
			expect(late.status, late.stderr).toBe(2);
			expect(late.stderr).toContain("historical Ralplan run");
			expect(existsSync(ralplanPlanPath(root, runId, `stage-02-${stage}.md`))).toBe(false);
		}
		const pendingPath = ralplanPlanPath(root, runId, "pending-approval.md");
		await fs.unlink(pendingPath);
		const retry = await writeRalplanArtifact(root, runId, "final", 1, "# old final");
		expect(retry.status, retry.stderr).toBe(0);
		expect(JSON.parse(retry.stdout ?? "{}")).toMatchObject({ deduplicated: true, run_id: runId });
		expect(existsSync(pendingPath)).toBe(false);
		expect(await fs.readFile(indexPath, "utf8")).toBe(indexBefore);
		expect(await fs.readFile(statePath, "utf8")).toBe(replacementState);

		for (const stage of ["planner", "final"] as const) {
			const freshRunId = `fresh-explicit-${stage}`;
			const fresh = await writeRalplanArtifact(root, freshRunId, stage, 1, "# fresh run");
			expect(fresh.status, fresh.stderr).toBe(0);
			expect(JSON.parse(await fs.readFile(statePath, "utf8"))).toMatchObject({
				active: true,
				run_id: freshRunId,
				current_phase: stage,
			});
		}
	});

	it("preserves fresh explicit IDs and same-session continuation after seed-only retirement", async () => {
		const root = await tempDir();
		const seed = await runNativeRalplanCommand(["Old task", "--json"], root);
		expect(seed.status, seed.stderr).toBe(0);
		const oldId = (JSON.parse(seed.stdout ?? "{}") as { run_id: string }).run_id;
		const continued = await runNativeRalplanCommand(["Continue old task", "--json"], root);
		expect(continued.status, continued.stderr).toBe(0);
		expect(JSON.parse(continued.stdout ?? "{}").run_id).toBe(oldId);
		const cleared = await runNativeStateCommand(["clear", "--mode", "ralplan"], root);
		expect(cleared.status, cleared.stderr).toBe(0);
		const freshId = "fresh-explicit-after-seed";
		const first = await writeRalplanArtifact(root, freshId, "planner", 1, "# new draft");
		expect(first.status, first.stderr).toBe(0);
		const statePath = ralplanStatePath(root);
		const active = await fs.readFile(statePath, "utf8");
		const late = await writeRalplanArtifact(root, oldId, "planner", 1, "# old draft");
		expect(late.status, late.stderr).toBe(2);
		expect(await fs.readFile(statePath, "utf8")).toBe(active);
		const final = await writeRalplanArtifact(root, freshId, "final", 2, "# new final");
		expect(final.status, final.stderr).toBe(0);
		expect(JSON.parse(final.stdout ?? "{}").run_id).toBe(freshId);
	});

	for (const stage of ["planner", "final"] as const) {
		it(`keeps a delayed ${stage} retry read-only across retirement`, async () => {
			const root = await tempDir();
			const runId = `retry-across-retirement-${stage}`;
			const first = await writeRalplanArtifact(root, runId, stage, 1, "Draft");
			expect(first.status, first.stderr).toBe(0);
			const indexPath = ralplanPlanPath(root, runId, "index.jsonl");
			const pendingPath = ralplanPlanPath(root, runId, "pending-approval.md");
			// The current generation can repair an interrupted publication; the same
			// retry resolved before retirement must not repair the archived files.
			if (stage === "final") await fs.unlink(pendingPath);
			else await fs.unlink(indexPath);
			const control = await writeRalplanArtifact(root, runId, stage, 1, "Draft");
			expect(control.status, control.stderr).toBe(0);
			expect(JSON.parse(control.stdout ?? "{}")).toMatchObject({ deduplicated: true, run_id: runId });
			const repairPath = stage === "final" ? pendingPath : indexPath;
			expect(existsSync(repairPath)).toBe(true);
			await fs.unlink(repairPath);
			const draft = path.join(root, "draft.md");
			await fs.writeFile(draft, "Draft");
			const statePath = ralplanStatePath(root);
			const readFile = fs.readFile;
			let retiredMode: string | undefined;
			const cut = spyOn(fs, "readFile").mockImplementation((async (file, options) => {
				if (file === draft) {
					cut.mockRestore();
					const retired = await runNativeStateCommand(["clear", "--mode", "ralplan"], root);
					expect(retired.status, retired.stderr).toBe(0);
					retiredMode = await fs.readFile(statePath, "utf8");
				}
				return readFile(file, options);
			}) as typeof fs.readFile);
			try {
				const retry = await writeRalplanArtifact(root, runId, stage, 1, draft);
				expect(retry.status, retry.stderr).toBe(0);
				expect(JSON.parse(retry.stdout ?? "{}")).toMatchObject({ deduplicated: true, run_id: runId });
			} finally {
				cut.mockRestore();
			}
			expect(retiredMode).toBe(await fs.readFile(statePath, "utf8"));
			expect(existsSync(repairPath)).toBe(false);
		});
	}

	it("makes persisted PLANNING-STUCK dominate automatic handoff", async () => {
		const root = await tempDir();
		await fs.mkdir(path.join(root, ".gjc"), { recursive: true });
		await fs.writeFile(
			path.join(root, ".gjc", "config.yml"),
			YAML.stringify({ gjc: { ralplan: { autoHandoff: "ultragoal", maxIterations: 1 } } }, null, 2),
			"utf-8",
		);
		expect((await writeRalplanArtifact(root, "stuck-ledger", "planner", 1, "# plan")).status).toBe(0);
		expect((await writeRalplanArtifact(root, "stuck-ledger", "revision", 2, "# blocked")).status).toBe(3);
		await fs.rm(ralplanStatePath(root));
		const final = JSON.parse(
			(await writeRalplanArtifact(root, "stuck-ledger", "final", 2, "# best effort")).stdout ?? "{}",
		);
		expect(final.auto_handoff).toMatchObject({
			configuredTarget: "ultragoal",
			effectiveTarget: "off",
			degradationReason: "planning_stuck",
		});
		expect((await readRalplanHudChips(root)).find(chip => chip.label === "handoff")).toMatchObject({
			value: "ultragoal→off:planning_stuck",
			severity: "blocked",
		});
	});
	it("fails closed when an existing ledger cannot be read for automatic handoff", async () => {
		const root = await tempDir();
		const runId = "unreadable-handoff-ledger";
		const indexPath = path.join(ralplanRunDir(root, runId), "index.jsonl");
		await fs.mkdir(path.join(root, ".gjc"), { recursive: true });
		await fs.writeFile(
			path.join(root, ".gjc", "config.yml"),
			YAML.stringify({ gjc: { ralplan: { autoHandoff: "ultragoal" } } }, null, 2),
			"utf-8",
		);
		expect((await writeRalplanArtifact(root, runId, "planner", 1, "# plan")).status).toBe(0);

		const originalOpen = fs.open;
		let indexReads = 0;
		const injectedError = Object.assign(new Error("EIO: injected unreadable ledger"), { code: "EIO" });
		const openImplementation = (async (file: PathLike, flags: string | number, mode?: Mode) => {
			const target = typeof file === "string" ? file : String(file);
			if (path.resolve(target) === indexPath && ++indexReads === 2) throw injectedError;
			return await originalOpen(file, flags, mode);
		}) as typeof fs.open;
		const readSpy = spyOn(fs, "open").mockImplementation(openImplementation);
		try {
			const final = JSON.parse(
				(await writeRalplanArtifact(root, runId, "final", 2, "# best effort")).stdout ?? "{}",
			);
			expect(final.auto_handoff).toMatchObject({
				configuredTarget: "ultragoal",
				effectiveTarget: "off",
				degradationReason: "planning_stuck",
			});
		} finally {
			readSpy.mockRestore();
		}
		expect(indexReads).toBeGreaterThanOrEqual(2);
	});
});
describe("ralplan consensus iteration cap (#3165)", () => {
	it("evaluateRalplanIterationCap allows openers up to max and rejects the next", () => {
		const rows = [
			{ stage: "planner", stageN: 1 },
			{ stage: "architect", stageN: 1 },
			{ stage: "critic", stageN: 1 },
			{ stage: "revision", stageN: 2 },
			{ stage: "revision", stageN: 3 },
			{ stage: "revision", stageN: 4 },
			{ stage: "revision", stageN: 5 },
		];
		expect(evaluateRalplanIterationCap({ rows, stage: "revision" })).toMatchObject({
			allowed: false,
			currentIterations: 5,
			projectedIterations: 6,
			maxIterations: RALPLAN_DEFAULT_MAX_ITERATIONS,
		});
		expect(evaluateRalplanIterationCap({ rows, stage: "final" }).allowed).toBe(true);
		expect(evaluateRalplanIterationCap({ rows, stage: "architect" }).allowed).toBe(true);
		expect(
			evaluateRalplanIterationCap({
				rows: [{ stage: "planner", stageN: 1 }],
				stage: "revision",
				maxIterations: 2,
			}).allowed,
		).toBe(true);
		expect(
			evaluateRalplanIterationCap({
				rows: [
					{ stage: "planner", stageN: 1 },
					{ stage: "revision", stageN: 2 },
				],
				stage: "revision",
				maxIterations: 2,
			}).allowed,
		).toBe(false);
		// Floor from on-disk openers wins over an empty/under-counted index.
		expect(
			evaluateRalplanIterationCap({
				rows: [],
				stage: "revision",
				maxIterations: 5,
				iterationFloor: 5,
			}),
		).toMatchObject({
			allowed: false,
			currentIterations: 5,
			projectedIterations: 6,
		});
		expect(
			evaluateRalplanIterationCap({
				rows: [{ stage: "planner", stageN: 1 }],
				stage: "revision",
				maxIterations: 5,
				iterationFloor: 3,
			}).allowed,
		).toBe(true);
	});

	it("rejects a 6th revision opener with PLANNING-STUCK and still allows final", async () => {
		const root = await tempDir();
		await seedProjectRalplanMaxIterations(root);
		const runId = "cap-run";
		const write = async (stage: string, stageN: number, body: string) =>
			runNativeRalplanCommand(
				["--write", "--stage", stage, "--stage_n", String(stageN), "--artifact", body, "--run-id", runId, "--json"],
				root,
			);

		expect((await write("planner", 1, "# p1")).status).toBe(0);
		expect((await write("architect", 1, "# a1")).status).toBe(0);
		expect((await write("critic", 1, "Verdict: ITERATE")).status).toBe(0);
		for (let n = 2; n <= 5; n++) {
			expect((await write("revision", n, `# r${n}`)).status).toBe(0);
			expect((await write("architect", n, `# a${n}`)).status).toBe(0);
			expect((await write("critic", n, "Verdict: ITERATE")).status).toBe(0);
		}

		const stuck = await write("revision", 6, "# r6 perpetual iterate");
		expect(stuck.status).toBe(3);
		expect(stuck.stdout).toContain(PLANNING_STUCK_MARKER);
		expect(stuck.stderr).toContain(PLANNING_STUCK_MARKER);
		const payload = JSON.parse(stuck.stdout ?? "{}");
		expect(payload).toMatchObject({
			ok: false,
			planning_stuck: true,
			marker: PLANNING_STUCK_MARKER,
			max_iterations: 5,
			projected_iteration: 6,
		});

		const final = await write("final", 6, "# best effort pending approval");
		expect(final.status).toBe(0);
		expect(final.stdout).toContain("pending_approval_path");
	});

	it("honors project config.yml maxIterations=2 and resets budget on new run_id", async () => {
		const root = await tempDir();
		await fs.mkdir(path.join(root, ".gjc"), { recursive: true });
		await fs.writeFile(
			path.join(root, ".gjc", "config.yml"),
			YAML.stringify({ gjc: { ralplan: { maxIterations: 2 } } }, null, 2),
			"utf-8",
		);

		const write = async (runId: string, stage: string, stageN: number, body: string) =>
			runNativeRalplanCommand(
				["--write", "--stage", stage, "--stage_n", String(stageN), "--artifact", body, "--run-id", runId, "--json"],
				root,
			);

		expect((await write("run-a", "planner", 1, "# p")).status).toBe(0);
		expect((await write("run-a", "revision", 2, "# r2")).status).toBe(0);
		const stuck = await write("run-a", "revision", 3, "# r3");
		expect(stuck.status).toBe(3);
		expect(JSON.parse(stuck.stdout ?? "{}").max_iterations).toBe(2);

		// Fresh run_id must not inherit the stuck budget.
		expect((await write("run-b", "planner", 1, "# p-b")).status).toBe(0);
		expect((await write("run-b", "revision", 2, "# r2-b")).status).toBe(0);
	});

	it("dedupes an identical revision write at the cap without PLANNING-STUCK", async () => {
		const root = await tempDir();
		const runId = "dedupe-cap";
		const write = async (stage: string, stageN: number, body: string) =>
			runNativeRalplanCommand(
				["--write", "--stage", stage, "--stage_n", String(stageN), "--artifact", body, "--run-id", runId, "--json"],
				root,
			);

		expect((await write("planner", 1, "# p")).status).toBe(0);
		for (let n = 2; n <= 5; n++) {
			expect((await write("revision", n, `# r${n}`)).status).toBe(0);
		}
		const first = await write("revision", 5, "# r5");
		expect(first.status).toBe(0);
		const payload = JSON.parse(first.stdout ?? "{}");
		expect(payload.deduplicated).toBe(true);
		expect(payload.planning_stuck).toBeUndefined();
	});
	it("fails closed when index.jsonl is emptied after max openers (ledger wipe)", async () => {
		const root = await tempDir();
		await seedProjectRalplanMaxIterations(root);
		const runId = "wipe-cap";
		const write = async (stage: string, stageN: number, body: string) =>
			runNativeRalplanCommand(
				["--write", "--stage", stage, "--stage_n", String(stageN), "--artifact", body, "--run-id", runId, "--json"],
				root,
			);

		expect((await write("planner", 1, "# p")).status).toBe(0);
		for (let n = 2; n <= 5; n++) {
			expect((await write("revision", n, `# r${n}`)).status).toBe(0);
		}

		const indexPath = path.join(ralplanRunDir(root, runId), "index.jsonl");
		await fs.writeFile(indexPath, "", "utf-8");

		const stuck = await write("revision", 6, "# after wipe");
		expect(stuck.status).toBe(3);
		const payload = JSON.parse(stuck.stdout ?? "{}");
		expect(payload.planning_stuck).toBe(true);
		expect(payload.reason).toContain("on-disk openers");
		// Non-openers still escalate after untrusted ledger.
		expect((await write("final", 6, "# final after wipe")).status).toBe(0);
	});

	it("fails closed when index.jsonl is truncated under on-disk openers", async () => {
		const root = await tempDir();
		await seedProjectRalplanMaxIterations(root);
		const runId = "trunc-cap";
		const write = async (stage: string, stageN: number, body: string) =>
			runNativeRalplanCommand(
				["--write", "--stage", stage, "--stage_n", String(stageN), "--artifact", body, "--run-id", runId, "--json"],
				root,
			);

		expect((await write("planner", 1, "# p")).status).toBe(0);
		for (let n = 2; n <= 5; n++) {
			expect((await write("revision", n, `# r${n}`)).status).toBe(0);
		}

		const indexPath = path.join(ralplanRunDir(root, runId), "index.jsonl");
		const full = await fs.readFile(indexPath, "utf-8");
		const firstLine = full.split(/\r?\n/).find(line => line.trim().length > 0) ?? "";
		await fs.writeFile(indexPath, `${firstLine}\n`, "utf-8");

		const stuck = await write("revision", 6, "# after truncate");
		expect(stuck.status).toBe(3);
		expect(JSON.parse(stuck.stdout ?? "{}").planning_stuck).toBe(true);
	});

	it("fails closed when index.jsonl is only malformed lines while openers exist on disk", async () => {
		const root = await tempDir();
		await seedProjectRalplanMaxIterations(root);
		const runId = "malformed-cap";
		const write = async (stage: string, stageN: number, body: string) =>
			runNativeRalplanCommand(
				["--write", "--stage", stage, "--stage_n", String(stageN), "--artifact", body, "--run-id", runId, "--json"],
				root,
			);

		expect((await write("planner", 1, "# p")).status).toBe(0);
		for (let n = 2; n <= 5; n++) {
			expect((await write("revision", n, `# r${n}`)).status).toBe(0);
		}

		const indexPath = path.join(ralplanRunDir(root, runId), "index.jsonl");
		await fs.writeFile(indexPath, '{not-json\nnot a row\n{"stage":1}\n', "utf-8");

		const stuck = await write("revision", 6, "# after malformed");
		expect(stuck.status).toBe(3);
		expect(JSON.parse(stuck.stdout ?? "{}").planning_stuck).toBe(true);
		// architect/critic remain allowed (not openers)
		expect((await write("architect", 6, "# a")).status).toBe(0);
		expect((await write("critic", 6, "Verdict: ITERATE")).status).toBe(0);
	});

	it("fails closed when index is deleted but opener stage files remain", async () => {
		const root = await tempDir();
		await seedProjectRalplanMaxIterations(root);
		const runId = "delete-index-cap";
		const write = async (stage: string, stageN: number, body: string) =>
			runNativeRalplanCommand(
				["--write", "--stage", stage, "--stage_n", String(stageN), "--artifact", body, "--run-id", runId, "--json"],
				root,
			);

		expect((await write("planner", 1, "# p")).status).toBe(0);
		for (let n = 2; n <= 5; n++) {
			expect((await write("revision", n, `# r${n}`)).status).toBe(0);
		}

		await fs.rm(path.join(ralplanRunDir(root, runId), "index.jsonl"), { force: true });

		const stuck = await write("revision", 6, "# after delete index");
		expect(stuck.status).toBe(3);
		expect(JSON.parse(stuck.stdout ?? "{}").planning_stuck).toBe(true);
	});

	it("clean new run_id still allows openers after another run is ledger-stuck", async () => {
		const root = await tempDir();
		await seedProjectRalplanMaxIterations(root);
		const write = async (runId: string, stage: string, stageN: number, body: string) =>
			runNativeRalplanCommand(
				["--write", "--stage", stage, "--stage_n", String(stageN), "--artifact", body, "--run-id", runId, "--json"],
				root,
			);

		expect((await write("run-old", "planner", 1, "# p")).status).toBe(0);
		for (let n = 2; n <= 5; n++) {
			expect((await write("run-old", "revision", n, `# r${n}`)).status).toBe(0);
		}
		await fs.writeFile(path.join(ralplanRunDir(root, "run-old"), "index.jsonl"), "", "utf-8");
		expect((await write("run-old", "revision", 6, "# stuck")).status).toBe(3);

		// Fresh run is independent even while the old run remains at cap under wipe.
		expect((await write("run-new", "planner", 1, "# p-new")).status).toBe(0);
		expect((await write("run-new", "revision", 2, "# r2-new")).status).toBe(0);
	});
});

describe("ralplan review lane budget", () => {
	it("enforces independent per-lane passes, resets on a revision, and defaults invalid overrides", () => {
		const initialArchitect = evaluateRalplanReviewLaneBudget({ rows: [], stage: "architect" });
		const initialCritic = evaluateRalplanReviewLaneBudget({ rows: [], stage: "critic" });
		expect(initialArchitect).toMatchObject({
			allowed: true,
			lane: "architect",
			currentPasses: 0,
			projectedPasses: 1,
			maxReviewPassesPerLane: RALPLAN_DEFAULT_MAX_REVIEW_PASSES_PER_LANE,
		});
		expect(initialCritic.allowed).toBe(true);

		const firstIteration = [
			{ stage: "planner", stageN: 1 },
			{ stage: "architect", stageN: 2 },
		];
		expect(evaluateRalplanReviewLaneBudget({ rows: firstIteration, stage: "architect" })).toMatchObject({
			allowed: false,
			lane: "architect",
			currentPasses: 1,
			projectedPasses: 2,
		});
		expect(evaluateRalplanReviewLaneBudget({ rows: firstIteration, stage: "critic" })).toMatchObject({
			allowed: true,
			lane: "critic",
			currentPasses: 0,
		});

		const afterRevision = [...firstIteration, { stage: "revision", stageN: 3 }];
		expect(evaluateRalplanReviewLaneBudget({ rows: afterRevision, stage: "architect" })).toMatchObject({
			allowed: true,
			currentPasses: 0,
			projectedPasses: 1,
		});
		for (const stage of ["planner", "revision", "post-interview", "adr", "final"]) {
			expect(evaluateRalplanReviewLaneBudget({ rows: firstIteration, stage })).toMatchObject({
				allowed: true,
				finalSlot: false,
			});
		}

		const overrideRows = [...firstIteration, { stage: "architect", stageN: 3 }];
		expect(
			evaluateRalplanReviewLaneBudget({ rows: firstIteration, stage: "architect", maxReviewPassesPerLane: 2 }),
		).toMatchObject({ allowed: true, projectedPasses: 2, finalSlot: true });
		expect(
			evaluateRalplanReviewLaneBudget({ rows: overrideRows, stage: "architect", maxReviewPassesPerLane: 2 }),
		).toMatchObject({ allowed: false, projectedPasses: 3, finalSlot: false });
		for (const maxReviewPassesPerLane of [0, 11, 2.5, "3"]) {
			expect(
				evaluateRalplanReviewLaneBudget({ rows: firstIteration, stage: "architect", maxReviewPassesPerLane }),
			).toMatchObject({ allowed: false, maxReviewPassesPerLane: 1 });
		}
	});

	it("fails closed from missing, malformed, and truncated lane ledgers while intact rows do not over-refuse", async () => {
		const root = await tempDir();
		const writeRunArtifact = async (runId: string, fileName: string, content = "# architect\n") => {
			const runDir = ralplanRunDir(root, runId);
			await fs.mkdir(runDir, { recursive: true });
			await fs.writeFile(path.join(runDir, fileName), content, "utf-8");
			return runDir;
		};

		await writeRunArtifact("absent", "stage-01-architect.md");
		const absent = await writeRalplanArtifact(root, "absent", "architect", 2, "# new architect");
		expect(absent.status).toBe(3);
		expect(JSON.parse(absent.stdout ?? "{}")).toMatchObject({ lane: "architect", passes: 1, projected_passes: 2 });

		for (const [runId, index] of [
			["empty", ""],
			["malformed", "{not-json\nnot a row\n"],
		] as const) {
			const runDir = await writeRunArtifact(runId, "stage-01-architect.md");
			await fs.writeFile(path.join(runDir, "index.jsonl"), index, "utf-8");
			const result = await writeRalplanArtifact(root, runId, "architect", 2, `# ${runId} retry`);
			expect(result.status).toBe(3);
			expect(JSON.parse(result.stdout ?? "{}").reason).toContain("ledger under-count");
		}

		const truncatedDir = await writeRunArtifact("truncated", "stage-02-architect.md");
		await fs.writeFile(path.join(truncatedDir, "index.jsonl"), '{"stage":"planner","stage_n":1}\n', "utf-8");
		const truncated = await writeRalplanArtifact(root, "truncated", "architect", 3, "# truncated retry");
		expect(truncated.status).toBe(3);
		expect(JSON.parse(truncated.stdout ?? "{}")).toMatchObject({ passes: 1, projected_passes: 2 });

		const mixedDir = await writeRunArtifact("mixed", "stage-02-architect.md");
		await fs.writeFile(path.join(mixedDir, "stage-03-architect.md"), "# another architect\n", "utf-8");
		await fs.writeFile(
			path.join(mixedDir, "index.jsonl"),
			'{"stage":"planner","stage_n":1}\nnot-json\n{"stage":"architect","stage_n":2}\n',
			"utf-8",
		);
		const mixed = await writeRalplanArtifact(root, "mixed", "architect", 4, "# mixed retry");
		expect(mixed.status).toBe(3);
		expect(JSON.parse(mixed.stdout ?? "{}").reason).toContain("ledger under-count");

		const intactRows = [
			{ stage: "planner", stageN: 1 },
			{ stage: "architect", stageN: 2 },
			{ stage: "revision", stageN: 3 },
			{ stage: "architect", stageN: 4 },
		];
		expect(
			evaluateRalplanReviewLaneBudget({
				rows: intactRows,
				stage: "architect",
				onDiskLaneCounts: { architect: 2, critic: 0 },
			}),
		).toMatchObject({ allowed: false, currentPasses: 1, projectedPasses: 2 });
	});

	it("fails visibly instead of admitting a lane pass when the on-disk floor cannot be read", async () => {
		const root = await tempDir();
		const runId = "lane-floor-readdir-failure";
		const runDir = ralplanRunDir(root, runId);
		const indexPath = path.join(runDir, "index.jsonl");
		const nextArtifactPath = path.join(runDir, "stage-02-architect.md");
		const indexBefore = '{"stage":"planner","stage_n":1}\n';
		await fs.mkdir(runDir, { recursive: true });
		await fs.writeFile(path.join(runDir, "stage-01-architect.md"), "# existing architect pass\n", "utf-8");
		await fs.writeFile(indexPath, indexBefore, "utf-8");

		const injectedError = Object.assign(new Error("EIO: injected lane-floor readdir failure"), { code: "EIO" });
		const readdirSpy = spyOn(fs, "readdir").mockRejectedValue(injectedError);
		try {
			const result = await writeRalplanArtifact(root, runId, "architect", 2, "# extra architect pass");
			expect(result.status).toBe(1);
			expect(result.stderr).toContain(injectedError.message);
		} finally {
			readdirSpy.mockRestore();
		}

		expect(existsSync(nextArtifactPath)).toBe(false);
		expect(await fs.readFile(indexPath, "utf-8")).toBe(indexBefore);
	});
});

describe("Ralplan stage publication identity", () => {
	for (const setup of [["planner"], ["planner", "intent"], ["planner", "intent", "revision"]]) {
		it.each(["architect", "critic"])(`accepts the parallel %s receipt after ${setup.join("/")}`, async stage => {
			const root = await tempDir();
			const run = "parallel-review";
			for (const step of setup) {
				const written = await writeRalplanArtifact(root, run, step, 1, step);
				expect(written.status, written.stderr).toBe(0);
			}
			const peer = stage === "architect" ? "critic" : "architect";
			const lock = stateWriter.withWorkflowStateLock;
			let locks = 0;
			const race = spyOn(stateWriter, "withWorkflowStateLock").mockImplementation(async (file, fn, options) => {
				if (file === ralplanStatePath(root) && ++locks === 2) {
					race.mockRestore();
					const first = await writeRalplanArtifact(root, run, peer, 1, peer);
					expect(first.status, first.stderr).toBe(0);
				}
				return lock(file, fn, options);
			});
			try {
				const last = await writeRalplanArtifact(root, run, stage, 1, stage);
				expect(last.status, last.stderr).toBe(0);
				expect(locks).toBe(2);
				const rows = (await fs.readFile(ralplanPlanPath(root, run, "index.jsonl"), "utf8")).trim().split("\n");
				expect(rows.map(row => JSON.parse(row).stage)).toEqual([...setup, peer, stage]);
			} finally {
				race.mockRestore();
			}
		});
	}

	it.each([
		"planner",
		"architect",
	])("repairs a stale predecessor after %s commits before entry publication", async stage => {
		const root = await tempDir();
		let run = "interrupted-review";
		if (stage === "planner") {
			await ensureWorkflowSkillActivationSeed({ cwd: root, sessionId: TEST_SESSION_ID, skill: "ralplan" });
			run = JSON.parse(await fs.readFile(ralplanStatePath(root), "utf8")).run_id;
			expect(run).toBeTruthy();
		} else expect((await writeRalplanArtifact(root, run, "planner", 1, "Draft")).status).toBe(0);
		const file = activeEntryPath(root, TEST_SESSION_ID, "ralplan");
		const before = await fs.readFile(file, "utf8");
		const write = () => writeRalplanArtifact(root, run, stage, 1, "Stage body");
		const result = await write();
		expect(result.status, result.stderr).toBe(0);
		const state = ralplanStatePath(root);
		const gen = JSON.parse(await fs.readFile(state, "utf8")).ralplan_generation;
		expect(gen).not.toBe(JSON.parse(before).ralplan_generation);
		await fs.writeFile(file, before);
		const replay = await write();
		expect(replay.status, replay.stderr).toBe(0);
		const current = JSON.parse(await fs.readFile(file, "utf8"));
		expect(current.ralplan_generation).toBe(gen);
		const cleared = await runNativeStateCommand(
			[
				"clear",
				"--mode",
				"ralplan",
				"--expect-activated-at",
				current.activated_at,
				"--expect-state-sha256",
				await modeStateDigest(state),
			],
			root,
		);
		expect(cleared.status, cleared.stderr).toBe(0);
	});
});

describe("Ralplan final replay projection ownership", () => {
	const sessionId = TEST_SESSION_ID;
	const finalBody = "# final export plan";
	const clearWith = (root: string, activation: string, digest: string) =>
		runNativeStateCommand(
			["clear", "--mode", "ralplan", "--expect-activated-at", activation, "--expect-state-sha256", digest],
			root,
		);

	async function interruptFinal(root: string, runId: string, cutAt: "index" | "pending approval" | "active entry") {
		if (cutAt === "index") {
			const indexPath = ralplanPlanPath(root, runId, "index.jsonl");
			const append = stateWriter.appendJsonl;
			const cut = spyOn(stateWriter, "appendJsonl").mockImplementation(async (file, entry, options) => {
				if (file === indexPath) throw new Error("interrupted final index append");
				return await append(file, entry, options);
			});
			try {
				const result = await writeRalplanArtifact(root, runId, "final", 2, finalBody);
				expect(result).toMatchObject({
					status: 1,
					stderr: expect.stringContaining("interrupted final index append"),
				});
			} finally {
				cut.mockRestore();
			}
		} else {
			const target =
				cutAt === "pending approval"
					? ralplanPlanPath(root, runId, "pending-approval.md")
					: activeEntryPath(root, sessionId, "ralplan");
			const rename = fs.rename;
			let interrupted = false;
			const cut = spyOn(fs, "rename").mockImplementation(async (from, to) => {
				if (to === target) {
					interrupted = true;
					throw new Error("interrupted final publication rename");
				}
				await rename(from, to);
			});
			try {
				const result = await writeRalplanArtifact(root, runId, "final", 2, finalBody);
				expect(interrupted).toBe(true);
				// The ordinary HUD write is best-effort, even after admission is durable.
				expect(result.status, result.stderr).toBe(cutAt === "active entry" ? 0 : 1);
			} finally {
				cut.mockRestore();
			}
		}
	}

	it.each([
		"index",
		"pending approval",
		"active entry",
	] as const)("repairs an interrupted %s write and permits receipt-bound clear", async cutAt => {
		const root = await tempDir();
		const runId = "interrupted-final";
		const statePath = ralplanStatePath(root);
		const entryPath = activeEntryPath(root, sessionId, "ralplan");
		const planner = await writeRalplanArtifact(root, runId, "planner", 1, "Draft");
		expect(planner.status, planner.stderr).toBe(0);
		const predecessor = await fs.readFile(entryPath, "utf8");
		const before = JSON.parse(predecessor);
		await interruptFinal(root, runId, cutAt);
		expect(await fs.readFile(entryPath, "utf8")).toBe(predecessor);
		const interrupted = JSON.parse(await fs.readFile(statePath, "utf8"));
		expect(interrupted).toMatchObject({ current_phase: "final", run_id: runId });
		expect(interrupted.ralplan_generation).not.toBe(before.ralplan_generation);
		expect((await clearWith(root, before.activated_at, await modeStateDigest(statePath))).status).toBe(
			STATE_CLEAR_PRECONDITION_FAILED_STATUS,
		);

		const retry = await writeRalplanArtifact(root, runId, "final", 2, finalBody);
		expect(retry.status, retry.stderr).toBe(0);
		expect(JSON.parse(retry.stdout ?? "{}")).toMatchObject({ deduplicated: true, run_id: runId });
		const repairedEntry = await fs.readFile(entryPath, "utf8");
		const repairedMode = await fs.readFile(statePath, "utf8");
		const published = JSON.parse(repairedEntry);
		expect(published).toMatchObject({ phase: "final", ralplan_generation: interrupted.ralplan_generation });
		expect((await readVisibleSkillActiveState(root, sessionId))?.active_skills?.[0]).toMatchObject({
			skill: "ralplan",
			ralplan_generation: published.ralplan_generation,
		});
		const repeated = await writeRalplanArtifact(root, runId, "final", 2, finalBody);
		expect(repeated.status, repeated.stderr).toBe(0);
		expect(await fs.readFile(entryPath, "utf8")).toBe(repairedEntry);
		expect(await fs.readFile(statePath, "utf8")).toBe(repairedMode);
		const cleared = await clearWith(root, published.activated_at, await modeStateDigest(statePath));
		expect(cleared.status, cleared.stderr).toBe(0);
		expect(existsSync(entryPath)).toBe(false);
	});

	it("compares the exact predecessor revision, not just its generation and activation stamp", async () => {
		const root = await tempDir();
		const runId = "interrupted-final";
		const planner = await writeRalplanArtifact(root, runId, "planner", 1, "Draft");
		expect(planner.status, planner.stderr).toBe(0);
		await interruptFinal(root, runId, "active entry");
		const entryPath = activeEntryPath(root, sessionId, "ralplan");
		const predecessor = JSON.parse(await fs.readFile(entryPath, "utf8"));
		const restamp = await stateWriter.writeActiveEntry(root, { sessionId }, "ralplan", predecessor, {
			cwd: root,
			sourceRevision: predecessor.source_state_revision + 1,
		});
		expect(restamp.written).toBe(true);
		const restamped = await fs.readFile(entryPath, "utf8");
		expect(JSON.parse(restamped)).toMatchObject({
			activated_at: predecessor.activated_at,
			ralplan_generation: predecessor.ralplan_generation,
			source_state_revision: predecessor.source_state_revision + 1,
		});

		const retry = await writeRalplanArtifact(root, runId, "final", 2, finalBody);
		expect(retry.status, retry.stderr).toBe(0);
		expect(JSON.parse(retry.stdout ?? "{}")).toMatchObject({ deduplicated: true });
		expect(await fs.readFile(entryPath, "utf8")).toBe(restamped);
	});

	it("does not infer ownership from the missing projection of an interrupted first final", async () => {
		const root = await tempDir();
		const runId = "first-final-without-predecessor";
		await interruptFinal(root, runId, "active entry");
		const entryPath = activeEntryPath(root, sessionId, "ralplan");
		expect(existsSync(entryPath)).toBe(false);
		const admittedMode = await fs.readFile(ralplanStatePath(root), "utf8");
		expect(JSON.parse(admittedMode)).toMatchObject({ run_id: runId, active: true, current_phase: "final" });

		const retry = await writeRalplanArtifact(root, runId, "final", 2, finalBody);
		expect(retry.status, retry.stderr).toBe(0);
		expect(JSON.parse(retry.stdout ?? "{}")).toMatchObject({ deduplicated: true });
		expect(await fs.readFile(ralplanStatePath(root), "utf8")).toBe(admittedMode);
		expect(existsSync(entryPath)).toBe(false);
	});

	it.each([
		"new run",
		"fresh seed of the same run",
		"same generation restamp",
		"removed by successor",
	] as const)("does not republish or rewrite mode after %s", async scenario => {
		const root = await tempDir();
		const runId = "interrupted-final";
		const planner = await writeRalplanArtifact(root, runId, "planner", 1, "Draft");
		expect(planner.status, planner.stderr).toBe(0);
		await interruptFinal(root, runId, "active entry");
		const statePath = ralplanStatePath(root);
		const entryPath = activeEntryPath(root, sessionId, "ralplan");
		const initial = JSON.parse(await fs.readFile(statePath, "utf8"));
		if (scenario === "removed by successor") {
			const successor = await ensureWorkflowSkillActivationSeed({ cwd: root, sessionId, skill: "ultragoal" });
			expect(successor.seeded).toBe(true);
			expect(existsSync(entryPath)).toBe(false);
		} else {
			const later =
				scenario === "fresh seed of the same run"
					? await runNativeRalplanCommand(["Plan the next export"], root)
					: scenario === "new run"
						? await writeRalplanArtifact(root, "replacement", "planner", 1, "Replacement draft")
						: await writeRalplanArtifact(root, runId, "architect", 3, "Later architecture");
			expect(later.status, later.stderr).toBe(0);
			const published = JSON.parse(await fs.readFile(entryPath, "utf8"));
			if (scenario === "same generation restamp") {
				expect(published).toMatchObject({ phase: "architect", ralplan_generation: initial.ralplan_generation });
			} else {
				expect(published.ralplan_generation).not.toBe(initial.ralplan_generation);
			}
		}
		const modeBefore = await fs.readFile(statePath, "utf8");
		const entryBefore = existsSync(entryPath) ? await fs.readFile(entryPath, "utf8") : undefined;
		const retry = await writeRalplanArtifact(root, runId, "final", 2, finalBody);
		expect(retry.status, retry.stderr).toBe(0);
		expect(JSON.parse(retry.stdout ?? "{}")).toMatchObject({ deduplicated: true });
		expect(await fs.readFile(statePath, "utf8")).toBe(modeBefore);
		expect(existsSync(entryPath) ? await fs.readFile(entryPath, "utf8") : undefined).toBe(entryBefore);
	});
});

describe("ralplan crash-gap dedupe repair", () => {
	it("replays an older-format Critic file before fresh-lane generation at the default budget", async () => {
		const root = await tempDir();
		const init = Bun.spawn(["git", "init", "--quiet", root], { stdout: "pipe", stderr: "pipe" });
		expect(await init.exited).toBe(0);
		const commit = Bun.spawn(
			[
				"git",
				"-c",
				"user.email=test@gjc.local",
				"-c",
				"user.name=gjc-test",
				"commit",
				"--allow-empty",
				"-m",
				"init",
			],
			{ cwd: root, stdout: "pipe", stderr: "pipe" },
		);
		expect(await commit.exited).toBe(0);
		const runId = "older-critic-recovery";
		const seed = await runNativeRalplanCommand(
			["--worktree-root", root, "--session-id", TEST_SESSION_ID, "--run-id", runId, "--json", "review recovery"],
			root,
		);
		expect(seed).toMatchObject({ status: 0 });
		const planner = await writeRalplanArtifact(root, runId, "planner", 1, "# Plan");
		expect(planner.status).toBe(0);
		const plannerReceipt = JSON.parse(planner.stdout ?? "{}");
		const artifactPath = ralplanPlanPath(root, runId, "stage-02-critic.md");
		const original = scrubRalplanPersistedBody(
			"critic",
			`# Verdict\nOKAY\n\n# Claim Checks\nReviewed ${plannerReceipt.path} (${plannerReceipt.sha256}), stage_n 1.\n\n# Required Changes\nNone.\n`,
		);
		await Bun.write(artifactPath, original);
		const args = [
			"--write",
			"--worktree-root",
			root,
			"--session-id",
			TEST_SESSION_ID,
			"--run-id",
			runId,
			"--stage",
			"critic",
			"--stage_n",
			"2",
			"--artifact",
			artifactPath,
			"--json",
		];
		for (let attempt = 0; attempt < 2; attempt++) {
			const recovery = await runNativeRalplanCommand(args, root);
			expect(recovery).toMatchObject({ status: 0 });
			expect(JSON.parse(recovery.stdout ?? "{}")).toMatchObject({
				stage: "critic",
				stage_n: 2,
				path: artifactPath,
				sha256: createHash("sha256").update(original).digest("hex"),
				deduplicated: true,
			});
		}
		expect(await Bun.file(artifactPath).text()).toBe(original);
		const rows = Bun.JSONL.parse(await Bun.file(ralplanPlanPath(root, runId, "index.jsonl")).text());
		expect(rows).toHaveLength(2);
		const extraPass = await writeRalplanArtifact(root, runId, "critic", 3, "# Verdict\nOKAY\n# Analysis\nClean");
		expect(extraPass.status).toBe(3);
		expect(extraPass.stdout).toContain(PLANNING_STUCK_MARKER);
	});

	it("repairs an identical on-disk retry without consuming a second lane pass", async () => {
		const root = await tempDir();
		const runId = "repair-identical";
		const runDir = ralplanRunDir(root, runId);
		await fs.mkdir(runDir, { recursive: true });
		await fs.writeFile(path.join(runDir, "stage-02-architect.md"), "# artifact C\n", "utf-8");

		const result = await writeRalplanArtifact(root, runId, "architect", 2, "# artifact C");
		expect(result.status).toBe(0);
		const payload = JSON.parse(result.stdout ?? "{}");
		expect(payload.deduplicated).toBe(true);
		expect(payload.review_budget_warning).toBeUndefined();
		expect(result.stdout).not.toContain(PLANNING_STUCK_MARKER);
		const indexLines = (await fs.readFile(path.join(runDir, "index.jsonl"), "utf-8"))
			.trim()
			.split("\n")
			.filter(Boolean);
		expect(indexLines).toHaveLength(1);
		const repairedRow = JSON.parse(indexLines[0]);
		expect(repairedRow).toMatchObject({
			stage: "architect",
			stage_n: 2,
			path: path.join(runDir, "stage-02-architect.md"),
		});
		const repairedDecision = evaluateRalplanReviewLaneBudget({
			rows: [{ stage: repairedRow.stage, stageN: repairedRow.stage_n }],
			stage: "architect",
			onDiskLaneCounts: { architect: 1, critic: 0 },
		});
		expect(repairedDecision).toMatchObject({ currentPasses: 1, projectedPasses: 2 });
		expect(repairedDecision.ledgerNote).toBeUndefined();
	});

	it("does not apply stale critic metadata while repairing a crash gap", async () => {
		const root = await tempDir();
		const staleRunId = "stale-critic-metadata";
		const activeRunId = "active-critic-metadata";
		const staleRunDir = ralplanRunDir(root, staleRunId);
		expect((await writeRalplanArtifact(root, staleRunId, "planner", 1, "# stale plan")).status).toBe(0);
		await fs.writeFile(path.join(staleRunDir, "stage-02-critic.md"), "# stale critique\n", "utf-8");
		expect((await writeRalplanArtifact(root, activeRunId, "planner", 1, "# active plan")).status).toBe(0);
		const stateBefore = JSON.parse(await fs.readFile(ralplanStatePath(root), "utf-8"));
		expect(stateBefore.run_id).toBe(activeRunId);

		const repaired = await runNativeRalplanCommand(
			[
				"--write",
				"--stage",
				"critic",
				"--stage_n",
				"2",
				"--artifact",
				"# stale critique",
				"--run-id",
				staleRunId,
				"--critic-id",
				"0-StaleCritic",
				"--critic-resumable",
				"false",
				"--fallback-reason",
				"context_unavailable",
				"--fallback-attempted-id",
				"1-StaleCritic",
				"--fallback-stage-n",
				"2",
				"--fallback-receipt-path",
				".gjc/plans/ralplan/stale-critic-metadata/stage-02-critic.md",
				"--json",
			],
			root,
		);

		expect(repaired.status).toBe(0);
		const payload = JSON.parse(repaired.stdout ?? "{}");
		expect(payload.deduplicated).toBe(true);
		expect(payload.critic_state).toBeUndefined();
		expect(JSON.parse(await fs.readFile(ralplanStatePath(root), "utf-8"))).toEqual(stateBefore);
	});

	it("does not apply stale architect metadata while repairing a crash gap", async () => {
		const root = await tempDir();
		const staleRunId = "stale-architect-metadata";
		const activeRunId = "active-architect-metadata";
		const staleRunDir = ralplanRunDir(root, staleRunId);
		expect((await writeRalplanArtifact(root, staleRunId, "planner", 1, "# stale plan")).status).toBe(0);
		await fs.writeFile(path.join(staleRunDir, "stage-02-architect.md"), "# stale architecture\n", "utf-8");
		expect((await writeRalplanArtifact(root, activeRunId, "planner", 1, "# active plan")).status).toBe(0);
		const stateBefore = JSON.parse(await fs.readFile(ralplanStatePath(root), "utf-8"));
		expect(stateBefore.run_id).toBe(activeRunId);

		const repaired = await runNativeRalplanCommand(
			[
				"--write",
				"--stage",
				"architect",
				"--stage_n",
				"2",
				"--artifact",
				"# stale architecture",
				"--run-id",
				staleRunId,
				"--architect-id",
				"0-StaleArchitect",
				"--architect-resumable",
				"true",
				"--json",
			],
			root,
		);

		expect(repaired.status).toBe(0);
		const payload = JSON.parse(repaired.stdout ?? "{}");
		expect(payload.deduplicated).toBe(true);
		expect(payload.architect_state).toBeUndefined();
		expect(JSON.parse(await fs.readFile(ralplanStatePath(root), "utf-8"))).toEqual(stateBefore);
	});

	it("applies active critic metadata while repairing a crash gap", async () => {
		const root = await tempDir();
		const runId = "active-critic-repair";
		const runDir = ralplanRunDir(root, runId);
		expect((await writeRalplanArtifact(root, runId, "planner", 1, "# plan")).status).toBe(0);
		await fs.writeFile(path.join(runDir, "stage-02-critic.md"), "# critique\n", "utf-8");

		const repaired = await runNativeRalplanCommand(
			[
				"--write",
				"--stage",
				"critic",
				"--stage_n",
				"2",
				"--artifact",
				"# critique",
				"--run-id",
				runId,
				"--critic-id",
				"0-ActiveCritic",
				"--critic-resumable",
				"true",
				"--json",
			],
			root,
		);

		expect(repaired.status).toBe(0);
		expect(JSON.parse(repaired.stdout ?? "{}")).toMatchObject({
			deduplicated: true,
			critic_state: { critic_id: "0-ActiveCritic", critic_resumable: true },
		});
		expect(JSON.parse(await fs.readFile(ralplanStatePath(root), "utf-8"))).toMatchObject({
			run_id: runId,
			critic_id: "0-ActiveCritic",
			critic_resumable: true,
		});
	});

	it("refuses a different-content crash-gap retry without touching the artifact or ledger", async () => {
		const root = await tempDir();
		const runId = "repair-conflict";
		const runDir = ralplanRunDir(root, runId);
		const artifactPath = path.join(runDir, "stage-02-architect.md");
		await fs.mkdir(runDir, { recursive: true });
		await fs.writeFile(artifactPath, "# original\n", "utf-8");

		const result = await writeRalplanArtifact(root, runId, "architect", 2, "# different");
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("refusing to overwrite ralplan architect stage 2");
		expect(await fs.readFile(artifactPath, "utf-8")).toBe("# original\n");
		await expect(fs.readFile(path.join(runDir, "index.jsonl"), "utf-8")).rejects.toThrow();
	});

	it("fails a crash-gap probe read without replacing the artifact or ledger", async () => {
		const root = await tempDir();
		const runId = "repair-read-failure";
		const runDir = ralplanRunDir(root, runId);
		const artifactPath = path.join(runDir, "stage-02-final.md");
		const indexPath = path.join(runDir, "index.jsonl");
		const artifactBefore = "# existing final\n";
		const indexBefore = '{"stage":"planner","stage_n":1}\n';
		await fs.mkdir(runDir, { recursive: true });
		await fs.writeFile(artifactPath, artifactBefore, "utf-8");
		await fs.writeFile(indexPath, indexBefore, "utf-8");

		const originalReadFile = fs.readFile;
		const injectedError = Object.assign(new Error("EIO: injected crash-gap artifact read failure"), { code: "EIO" });
		const readSpy = spyOn(fs, "readFile").mockImplementation(async (...args: any[]) => {
			const target = typeof args[0] === "string" ? args[0] : String(args[0]);
			if (path.resolve(target) === artifactPath) throw injectedError;
			return await (originalReadFile as (...readArgs: any[]) => Promise<any>)(...args);
		});
		try {
			const result = await writeRalplanArtifact(root, runId, "final", 2, "# replacement final");
			expect(result.status).toBe(1);
			expect(result.stderr).toContain(injectedError.message);
		} finally {
			readSpy.mockRestore();
		}

		expect(await fs.readFile(artifactPath, "utf-8")).toBe(artifactBefore);
		expect(await fs.readFile(indexPath, "utf-8")).toBe(indexBefore);
	});

	it("preserves an approval-required execution boundary through artifact-only final crash-gap repair", async () => {
		const root = await tempDir();
		const seed = await runNativeRalplanCommand(
			["--json", "--execution-boundary", "approval-required", "plan bounded findings"],
			root,
		);
		expect(seed.status, seed.stderr).toBe(0);
		const runId = (JSON.parse(seed.stdout ?? "{}") as { run_id: string }).run_id;
		const runDir = ralplanRunDir(root, runId);
		const artifactPath = path.join(runDir, "stage-01-final.md");
		await fs.writeFile(artifactPath, "# bounded final\n", "utf-8");
		const statePath = ralplanStatePath(root);
		const state = JSON.parse(await fs.readFile(statePath, "utf-8")) as Record<string, unknown>;
		state.current_phase = "final";
		await fs.writeFile(statePath, JSON.stringify(stateWriter.stampWorkflowEnvelopeChecksum(state, statePath)));

		const repaired = await writeRalplanArtifact(root, runId, "final", 1, "# bounded final");
		expect(repaired.status, repaired.stderr).toBe(0);
		const expectedAdmission = {
			configuredTarget: "off",
			effectiveTarget: "off",
			degradationReason: "admission_unavailable",
			source: "ledger",
			executionBoundary: "approval-required",
		};
		expect(JSON.parse(repaired.stdout ?? "{}").auto_handoff).toEqual(expectedAdmission);
		const repairedRows = (await fs.readFile(path.join(runDir, "index.jsonl"), "utf-8"))
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(repairedRows).toEqual([
			expect.objectContaining({ stage: "final", stage_n: 1, auto_handoff: expectedAdmission }),
		]);
		const stateAfter = JSON.parse(await fs.readFile(statePath, "utf-8"));
		expect(stateAfter).toMatchObject({
			execution_boundary: "approval-required",
			auto_handoff: expectedAdmission,
		});
		expect(stateAfter.final_publication_pending).toBeUndefined();
	});

	it("repairs a final-stage crash gap and recreates pending-approval.md", async () => {
		const root = await tempDir();
		const runId = "repair-final-no-ledger";
		const runDir = ralplanRunDir(root, runId);
		const artifactPath = path.join(runDir, "stage-02-final.md");
		const pendingApprovalPath = path.join(runDir, "pending-approval.md");
		await fs.mkdir(runDir, { recursive: true });
		await fs.writeFile(artifactPath, "# recovered final\n", "utf-8");

		const repaired = await writeRalplanArtifact(root, runId, "final", 2, "# recovered final");
		expect(repaired.status).toBe(0);
		const repairedPayload = JSON.parse(repaired.stdout ?? "{}");
		expect(repairedPayload).toMatchObject({
			deduplicated: true,
			pending_approval_path: pendingApprovalPath,
			auto_handoff: {
				configuredTarget: "off",
				effectiveTarget: "off",
				degradationReason: "admission_unavailable",
				source: "ledger",
			},
		});
		expect(await fs.readFile(pendingApprovalPath, "utf-8")).toBe("# recovered final\n");
		const repairedRows = (await fs.readFile(path.join(runDir, "index.jsonl"), "utf-8"))
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(repairedRows).toEqual([
			expect.objectContaining({
				stage: "final",
				stage_n: 2,
				path: artifactPath,
				auto_handoff: {
					configuredTarget: "off",
					effectiveTarget: "off",
					degradationReason: "admission_unavailable",
					source: "ledger",
				},
			}),
		]);
	});

	it("recreates a missing pending approval for ledger-backed final dedupe and refuses a mismatch", async () => {
		const root = await tempDir();
		const runId = "repair-final-ledger";
		const pendingApprovalPath = ralplanPlanPath(root, runId, "pending-approval.md");
		expect((await writeRalplanArtifact(root, runId, "final", 2, "# ledger final")).status).toBe(0);
		await fs.rm(pendingApprovalPath);

		const recreated = await writeRalplanArtifact(root, runId, "final", 2, "# ledger final");
		expect(recreated.status).toBe(0);
		expect(JSON.parse(recreated.stdout ?? "{}")).toMatchObject({
			deduplicated: true,
			pending_approval_path: pendingApprovalPath,
		});
		expect(await fs.readFile(pendingApprovalPath, "utf-8")).toBe("# ledger final\n");

		await fs.writeFile(pendingApprovalPath, "# stale pending\n", "utf-8");
		const mismatch = await writeRalplanArtifact(root, runId, "final", 2, "# ledger final");
		expect(mismatch.status).toBe(2);
		expect(mismatch.stderr).toContain("pending approval content mismatch");
		expect(await fs.readFile(pendingApprovalPath, "utf-8")).toBe("# stale pending\n");
	});

	it("does not consume a raised-budget second slot while repairing a crash gap", async () => {
		const root = await tempDir();
		const runId = "repair-raised-budget";
		const runDir = ralplanRunDir(root, runId);
		await fs.mkdir(path.join(root, ".gjc"), { recursive: true });
		await fs.writeFile(
			path.join(root, ".gjc", "config.yml"),
			YAML.stringify({ gjc: { ralplan: { maxReviewPassesPerLane: 2 } } }, null, 2),
			"utf-8",
		);
		await fs.mkdir(runDir, { recursive: true });
		await fs.writeFile(path.join(runDir, "stage-02-architect.md"), "# repaired\n", "utf-8");

		expect((await writeRalplanArtifact(root, runId, "architect", 2, "# repaired")).status).toBe(0);
		const newPass = await writeRalplanArtifact(root, runId, "architect", 3, "# genuinely new");
		expect(newPass.status).toBe(0);
		expect(JSON.parse(newPass.stdout ?? "{}").review_budget_warning).toEqual({
			lane: "architect",
			passes: 2,
			max: 2,
		});
	});

	it("deduplicates a repaired short row before consuming a raised-budget slot", async () => {
		const root = await tempDir();
		const runId = "repair-short-row";
		const runDir = ralplanRunDir(root, runId);
		await fs.mkdir(path.join(root, ".gjc"), { recursive: true });
		await fs.writeFile(
			path.join(root, ".gjc", "config.yml"),
			YAML.stringify({ gjc: { ralplan: { maxReviewPassesPerLane: 2 } } }, null, 2),
			"utf-8",
		);
		await fs.mkdir(runDir, { recursive: true });
		await fs.writeFile(path.join(runDir, "stage-02-architect.md"), "# short row\n", "utf-8");
		await fs.writeFile(path.join(runDir, "index.jsonl"), '{"stage":"architect","stage_n":2}\n', "utf-8");

		const repaired = await writeRalplanArtifact(root, runId, "architect", 2, "# short row");
		expect(repaired.status).toBe(0);
		expect(JSON.parse(repaired.stdout ?? "{}").deduplicated).toBe(true);
		const repairedRows = (await fs.readFile(path.join(runDir, "index.jsonl"), "utf-8"))
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(repairedRows).toHaveLength(2);
		expect(repairedRows.filter(row => typeof row.path === "string" && typeof row.sha256 === "string")).toHaveLength(
			1,
		);
		expect(
			evaluateRalplanReviewLaneBudget({
				rows: repairedRows.map(row => ({ stage: row.stage, stageN: row.stage_n })),
				stage: "architect",
				maxReviewPassesPerLane: 2,
				onDiskLaneCounts: { architect: 1, critic: 0 },
			}),
		).toMatchObject({ allowed: true, currentPasses: 1, projectedPasses: 2, finalSlot: true });

		const newPass = await writeRalplanArtifact(root, runId, "architect", 3, "# genuinely new");
		expect(newPass.status).toBe(0);
		expect(JSON.parse(newPass.stdout ?? "{}").review_budget_warning).toEqual({
			lane: "architect",
			passes: 2,
			max: 2,
		});
		const persistedRows = (await fs.readFile(path.join(runDir, "index.jsonl"), "utf-8"))
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(persistedRows.filter(row => row.stage === "architect" && row.stage_n === 3)).toHaveLength(1);
	});
});

describe("ralplan review lane budget config.yml", () => {
	it("resolves nested config.yml with project-over-user precedence", async () => {
		const root = await tempDir();
		const userDir = await tempDir();
		const previousAgentDir = getAgentDir();
		const previousAgentOverride = process.env.GJC_CODING_AGENT_DIR;
		try {
			setAgentDir(userDir);
			await fs.writeFile(
				path.join(userDir, "config.yml"),
				YAML.stringify({ gjc: { ralplan: { maxReviewPassesPerLane: 2 } } }, null, 2),
				"utf-8",
			);
			await fs.mkdir(path.join(root, ".gjc"), { recursive: true });
			const projectPath = path.join(root, ".gjc", "config.yml");
			await fs.writeFile(
				projectPath,
				YAML.stringify({ gjc: { ralplan: { maxReviewPassesPerLane: 3 } } }, null, 2),
				"utf-8",
			);
			expect(await resolveRalplanMaxReviewPassesPerLane(root)).toEqual({
				maxReviewPassesPerLane: 3,
				source: projectPath,
			});

			await fs.writeFile(
				projectPath,
				YAML.stringify({ gjc: { ralplan: { maxReviewPassesPerLane: 4 } } }, null, 2),
				"utf-8",
			);
			expect(await resolveRalplanMaxReviewPassesPerLane(root)).toEqual({
				maxReviewPassesPerLane: 4,
				source: projectPath,
			});
		} finally {
			setAgentDir(previousAgentDir);
			if (previousAgentOverride === undefined) delete process.env.GJC_CODING_AGENT_DIR;
			else process.env.GJC_CODING_AGENT_DIR = previousAgentOverride;
		}
	});

	it("rejects malformed project config.yml instead of falling through to a user override", async () => {
		const root = await tempDir();
		const userDir = await tempDir();
		const previousAgentDir = getAgentDir();
		const previousAgentOverride = process.env.GJC_CODING_AGENT_DIR;
		try {
			setAgentDir(userDir);
			await fs.writeFile(
				path.join(userDir, "config.yml"),
				YAML.stringify({ gjc: { ralplan: { maxReviewPassesPerLane: 2 } } }, null, 2),
				"utf-8",
			);
			await fs.mkdir(path.join(root, ".gjc"), { recursive: true });
			const projectPath = path.join(root, ".gjc", "config.yml");
			await fs.writeFile(projectPath, "{invalid: [yaml", "utf-8");

			await expect(resolveRalplanMaxReviewPassesPerLane(root)).rejects.toThrow(projectPath);
		} finally {
			setAgentDir(previousAgentDir);
			if (previousAgentOverride === undefined) delete process.env.GJC_CODING_AGENT_DIR;
			else process.env.GJC_CODING_AGENT_DIR = previousAgentOverride;
		}
	});

	it("rejects an invalid present project value rather than defaulting", async () => {
		const root = await tempDir();
		const projectPath = path.join(root, ".gjc", "config.yml");
		await fs.mkdir(path.dirname(projectPath), { recursive: true });
		await fs.writeFile(
			projectPath,
			YAML.stringify({ gjc: { ralplan: { maxReviewPassesPerLane: 99 } } }, null, 2),
			"utf-8",
		);

		await expect(resolveRalplanMaxReviewPassesPerLane(root)).rejects.toThrow(projectPath);
	});
});

describe("ralplan review lane budget replays", () => {
	it("refuses only the pathological same-iteration lane retries and preserves final escalation", async () => {
		const root = await tempDir();
		await seedProjectRalplanMaxIterations(root);
		const runId = "pathological-replay";
		const sequence = [
			["planner", "planner"],
			["a1", "architect"],
			["c1", "critic"],
			["a2", "architect"],
			["rev2", "revision"],
			["c2", "critic"],
			["a3", "architect"],
			["rev3", "revision"],
			["c3", "critic"],
			["a4", "architect"],
			["rev4", "revision"],
			["c4", "critic"],
			["a5", "architect"],
			["a6", "architect"],
			["rev5", "revision"],
			["c5", "critic"],
			["a7", "architect"],
			["rev6", "revision"],
			["c6", "critic"],
			["a8", "architect"],
		] as const;
		const results = new Map<string, Awaited<ReturnType<typeof writeRalplanArtifact>>>();
		for (const [index, [label, stage]] of sequence.entries()) {
			results.set(label, await writeRalplanArtifact(root, runId, stage, index + 1, `# ${label}`));
		}
		const refusals = [...results.entries()].filter(([, result]) => result.status === 3).map(([label]) => label);
		expect(refusals).toEqual(["a2", "a6", "rev6", "c6", "a8"]);
		for (const [label, result] of results) {
			expect(result.status).toBe(refusals.includes(label) ? 3 : 0);
		}
		for (const label of ["a2", "a6", "c6", "a8"]) {
			const payload = JSON.parse(results.get(label)?.stdout ?? "{}");
			expect(payload).toMatchObject({ planning_stuck: true, marker: PLANNING_STUCK_MARKER });
			expect(["architect", "critic"]).toContain(payload.lane);
			expect(typeof payload.passes).toBe("number");
			expect(typeof payload.max_review_passes_per_lane).toBe("number");
		}
		const openerPayload = JSON.parse(results.get("rev6")?.stdout ?? "{}");
		expect(openerPayload).toMatchObject({ planning_stuck: true, max_iterations: 5, projected_iteration: 6 });

		const final = await writeRalplanArtifact(root, runId, "final", sequence.length + 1, "# best effort final");
		expect(final.status).toBe(0);
		expect(JSON.parse(final.stdout ?? "{}").pending_approval_path).toBeDefined();
	});

	it("keeps healthy t3code and browser-use shaped replays free of warnings and stuck signals", async () => {
		const root = await tempDir();
		const replay = async (runId: string, stages: readonly string[]) => {
			const results = [];
			for (const [index, stage] of stages.entries()) {
				results.push(await writeRalplanArtifact(root, runId, stage, index + 1, `# ${stage} ${index + 1}`));
			}
			return results;
		};
		const t3code = await replay("healthy-t3code", [
			"planner",
			"architect",
			"critic",
			"revision",
			"architect",
			"critic",
			"final",
		]);
		const browserUse = await replay("healthy-browser-use", ["planner", "architect", "critic", "final"]);
		for (const result of [...t3code, ...browserUse]) {
			expect(result.status).toBe(0);
			expect(result.stdout).not.toContain(PLANNING_STUCK_MARKER);
			expect(JSON.parse(result.stdout ?? "{}").review_budget_warning).toBeUndefined();
		}
	});
});

describe("ralplan review lane budget rigor and receipts", () => {
	it("does not parse or demote a justified critic blocker, while exhausted openers remain visibly stuck", async () => {
		const root = await tempDir();
		await seedProjectRalplanMaxIterations(root);
		const runId = "rigor-preserved";
		expect((await writeRalplanArtifact(root, runId, "planner", 1, "# initial plan")).status).toBe(0);
		const critic = await writeRalplanArtifact(
			root,
			runId,
			"critic",
			2,
			"Verdict: ITERATE\n\nNew blocker: a newly discovered integration boundary requires a revision.\n",
		);
		expect(critic.status).toBe(0);
		expect((await writeRalplanArtifact(root, runId, "revision", 3, "# justified revision")).status).toBe(0);
		for (let stageN = 4; stageN <= 6; stageN++) {
			expect((await writeRalplanArtifact(root, runId, "revision", stageN, `# revision ${stageN}`)).status).toBe(0);
		}
		const stuck = await writeRalplanArtifact(root, runId, "revision", 7, "# unresolved issue remains");
		expect(stuck.status).toBe(3);
		expect(stuck.stdout).toContain(PLANNING_STUCK_MARKER);
		expect(stuck.stderr).toContain(PLANNING_STUCK_MARKER);
		expect((await writeRalplanArtifact(root, runId, "final", 8, "# escalated final")).status).toBe(0);
	});

	it("warns only on a raised-budget final slot and returns lane-specific stuck receipts", async () => {
		const root = await tempDir();
		const runId = "warning-json";
		await fs.mkdir(path.join(root, ".gjc"), { recursive: true });
		await fs.writeFile(
			path.join(root, ".gjc", "config.yml"),
			YAML.stringify({ gjc: { ralplan: { maxReviewPassesPerLane: 2 } } }, null, 2),
			"utf-8",
		);
		expect((await writeRalplanArtifact(root, runId, "planner", 1, "# plan")).status).toBe(0);
		expect((await writeRalplanArtifact(root, runId, "architect", 2, "# architect one")).status).toBe(0);
		const second = await writeRalplanArtifact(root, runId, "architect", 3, "# architect two");
		expect(second.status).toBe(0);
		expect(JSON.parse(second.stdout ?? "{}").review_budget_warning).toEqual({ lane: "architect", passes: 2, max: 2 });
		const third = await writeRalplanArtifact(root, runId, "architect", 4, "# architect three");
		expect(third.status).toBe(3);
		const stuckPayload = JSON.parse(third.stdout ?? "{}");
		expect(stuckPayload).toMatchObject({
			ok: false,
			planning_stuck: true,
			marker: PLANNING_STUCK_MARKER,
			lane: "architect",
			passes: 2,
			projected_passes: 3,
			max_review_passes_per_lane: 2,
		});
		expect(stuckPayload.iteration).toBeUndefined();
		expect(stuckPayload.max_iterations).toBeUndefined();

		const textRoot = await tempDir();
		const textRunId = "warning-text";
		await fs.mkdir(path.join(textRoot, ".gjc"), { recursive: true });
		await fs.writeFile(
			path.join(textRoot, ".gjc", "config.yml"),
			YAML.stringify({ gjc: { ralplan: { maxReviewPassesPerLane: 2 } } }, null, 2),
			"utf-8",
		);
		expect((await writeRalplanArtifact(textRoot, textRunId, "planner", 1, "# plan")).status).toBe(0);
		expect((await writeRalplanArtifact(textRoot, textRunId, "architect", 2, "# architect one")).status).toBe(0);
		const textSecond = await writeRalplanArtifact(textRoot, textRunId, "architect", 3, "# architect two", false);
		expect(textSecond.status).toBe(0);
		expect(textSecond.stdout).toContain("Warning: ralplan architect review budget final slot used (2/2).");
		const textThird = await writeRalplanArtifact(textRoot, textRunId, "architect", 4, "# architect three", false);
		expect(textThird.status).toBe(3);
		expect(textThird.stdout).toBe(`${PLANNING_STUCK_MARKER}\n`);
		expect(textThird.stderr).toContain("Stop re-invoking the architect review lane");

		const defaultRoot = await tempDir();
		const defaultResult = await writeRalplanArtifact(
			defaultRoot,
			"default-no-warning",
			"architect",
			1,
			"# default pass",
		);
		expect(defaultResult.status).toBe(0);
		expect(JSON.parse(defaultResult.stdout ?? "{}").review_budget_warning).toBeUndefined();
	});
});

describe("ralplan HUD lane verdict carriage", () => {
	it("returns same-stage sibling verdicts without overwriting the latest projection", async () => {
		for (const firstLane of ["architect", "critic"] as const) {
			const root = await tempDir();
			const runId = "sibling-replay";
			const secondLane = firstLane === "architect" ? "critic" : "architect";
			const content = { architect: "## Architectural Status\n**CLEAR**", critic: "## Verdict\n**OKAY**" };
			const verdict = { architect: "CLEAR", critic: "OKAY" };
			expect((await writeRalplanArtifact(root, runId, "planner", 1, "# plan")).status).toBe(0);
			for (const lane of [firstLane, secondLane] as const) {
				expect(
					(await writeRalplanLaneVerdictArtifact(root, runId, lane, 2, content[lane], verdict[lane])).status,
				).toBe(0);
			}
			const before = await fs.readFile(ralplanStatePath(root), "utf-8");
			const replay = await writeRalplanLaneVerdictArtifact(
				root,
				runId,
				firstLane,
				2,
				content[firstLane],
				verdict[firstLane],
			);
			expect(replay.status).toBe(0);
			expect(JSON.parse(replay.stdout ?? "{}").lane_verdict).toEqual({
				lane: firstLane,
				verdict: verdict[firstLane],
			});
			expect(await fs.readFile(ralplanStatePath(root), "utf-8")).toBe(before);
		}
	});

	it("replays a distinct-stage orphan Architect receipt without replacing the newer Critic projection", async () => {
		const root = await tempDir();
		const runId = "distinct-stage-orphan-architect";
		expect((await writeRalplanArtifact(root, runId, "planner", 1, "# plan")).status).toBe(0);
		const criticContent = "## Verdict\n**OKAY**";
		expect((await writeRalplanLaneVerdictArtifact(root, runId, "critic", 3, criticContent, "OKAY")).status).toBe(0);
		const runDir = ralplanRunDir(root, runId);
		const architectContent = "## Architectural Status\n**CLEAR**\n## Code Review Recommendation\n**APPROVE**\n";
		await fs.writeFile(path.join(runDir, "stage-02-architect.md"), architectContent, "utf-8");
		const stateBefore = await fs.readFile(ralplanStatePath(root), "utf-8");
		const replay = await writeRalplanLaneVerdictArtifact(root, runId, "architect", 2, architectContent, "CLEAR");
		expect(replay.status, replay.stderr).toBe(0);
		expect(JSON.parse(replay.stdout ?? "{}")).toMatchObject({
			deduplicated: true,
			lane_verdict: { lane: "architect", verdict: "CLEAR" },
		});
		expect(await fs.readFile(ralplanStatePath(root), "utf-8")).toBe(stateBefore);
		const indexRows = (await fs.readFile(path.join(runDir, "index.jsonl"), "utf-8"))
			.trim()
			.split("\n")
			.map(line => JSON.parse(line) as { stage?: string; stage_n?: number });
		expect(indexRows.some(row => row.stage === "architect" && row.stage_n === 2)).toBe(true);
	});

	it("replays an unindexed Critic receipt through the shell-independent env route with an apostrophe workspace path", async () => {
		const root = await tempDir();
		const workspace = path.join(root, "apostrophe's workspace");
		await fs.mkdir(workspace, { recursive: true });
		const runId = "apostrophe-env-run";
		expect((await writeRalplanArtifact(workspace, runId, "planner", 1, "# plan")).status).toBe(0);
		const runDir = ralplanRunDir(workspace, runId);
		const content = "## Verdict\n**OKAY**\n";
		await fs.writeFile(path.join(runDir, "stage-02-critic.md"), content, "utf-8");
		const previousRunId = process.env.GJC_RALPLAN_RUN_ID;
		const previousArtifact = process.env[GJC_RALPLAN_ARTIFACT_ENV];
		try {
			process.env.GJC_RALPLAN_RUN_ID = runId;
			process.env[GJC_RALPLAN_ARTIFACT_ENV] = content;
			const replay = await runNativeRalplanCommand(
				[
					"--write",
					"--stage",
					"critic",
					"--stage_n",
					"2",
					"--artifact-env",
					GJC_RALPLAN_ARTIFACT_ENV,
					"--lane-verdict",
					"OKAY",
					"--json",
				],
				workspace,
			);
			expect(replay.status, replay.stderr).toBe(0);
			const receipt = JSON.parse(replay.stdout ?? "{}");
			expect(receipt.path).toBe(path.join(runDir, "stage-02-critic.md"));
			expect(receipt.path).toContain("apostrophe's workspace");
			expect(receipt.lane_verdict).toEqual({ lane: "critic", verdict: "OKAY" });
		} finally {
			if (previousRunId === undefined) delete process.env.GJC_RALPLAN_RUN_ID;
			else process.env.GJC_RALPLAN_RUN_ID = previousRunId;
			if (previousArtifact === undefined) delete process.env[GJC_RALPLAN_ARTIFACT_ENV];
			else process.env[GJC_RALPLAN_ARTIFACT_ENV] = previousArtifact;
		}
	});

	it("does not rewind a newer verdict or repair an obsolete indexed stage", async () => {
		for (const newerVerdict of [true, false]) {
			const root = await tempDir();
			const runId = "older-indexed-replay";
			const oldContent = "## Verdict\n**ITERATE**";
			expect((await writeRalplanArtifact(root, runId, "planner", 1, "# plan")).status).toBe(0);
			expect((await writeRalplanLaneVerdictArtifact(root, runId, "critic", 4, oldContent, "ITERATE")).status).toBe(
				0,
			);
			expect((await writeRalplanArtifact(root, runId, "revision", 5, "# revised plan")).status).toBe(0);
			const newer = newerVerdict
				? await writeRalplanLaneVerdictArtifact(root, runId, "critic", 6, "## Verdict\n**OKAY**", "OKAY")
				: await writeRalplanArtifact(root, runId, "critic", 6, "## Verdict\n**OKAY**");
			expect(newer.status).toBe(0);
			const stateBefore = await fs.readFile(ralplanStatePath(root), "utf-8");
			const replay = await writeRalplanLaneVerdictArtifact(root, runId, "critic", 4, oldContent, "ITERATE");
			expect(replay.status).toBe(0);
			expect(JSON.parse(replay.stdout ?? "{}").lane_verdict).toBeUndefined();
			expect(await fs.readFile(ralplanStatePath(root), "utf-8")).toBe(stateBefore);
		}
	});

	it("rejects conflicting indexed verdict replays and preserves the original review route", async () => {
		for (const verdict of ["REJECT", "ITERATE"]) {
			const root = await tempDir();
			const runId = "conflicting-indexed-verdict";
			const content = `## Verdict\n**${verdict}**`;
			expect((await writeRalplanArtifact(root, runId, "planner", 1, "# plan")).status).toBe(0);
			expect((await writeRalplanLaneVerdictArtifact(root, runId, "critic", 2, content, verdict)).status).toBe(0);
			const stateBefore = await fs.readFile(ralplanStatePath(root), "utf-8");
			const conflict = await writeRalplanLaneVerdictArtifact(root, runId, "critic", 2, content, "OKAY");
			expect(conflict.status).toBe(2);
			expect(conflict.stderr).toContain("conflicting lane verdict");
			expect(await fs.readFile(ralplanStatePath(root), "utf-8")).toBe(stateBefore);
			const replay = await writeRalplanLaneVerdictArtifact(root, runId, "critic", 2, content, verdict);
			expect(replay.status).toBe(0);
			expect(JSON.parse(replay.stdout ?? "{}").lane_verdict).toEqual({ lane: "critic", verdict });
		}
	});

	it("refuses unbound and conflicting artifact verdicts during indexed and crash-gap repair", async () => {
		for (const indexed of [true, false]) {
			for (const content of [
				"# review",
				"## Verdict\n**REJECT**",
				"## Verdict\n**ITERATE**",
				"## Verdict\n**OKAY**\n## Verdict\n**REJECT**",
			]) {
				const root = await tempDir();
				const runId = "unbound-verdict-repair";
				expect((await writeRalplanArtifact(root, runId, "planner", 1, "# plan")).status).toBe(0);
				if (indexed) {
					expect((await writeRalplanArtifact(root, runId, "critic", 2, content)).status).toBe(0);
				} else {
					await fs.writeFile(path.join(ralplanRunDir(root, runId), "stage-02-critic.md"), `${content}\n`);
				}
				const stateBefore = await fs.readFile(ralplanStatePath(root), "utf-8");
				const replay = await writeRalplanLaneVerdictArtifact(root, runId, "critic", 2, content, "OKAY");
				expect(replay.status).toBe(2);
				expect(replay.stderr).toContain("artifact-bound lane verdict");
				expect(await fs.readFile(ralplanStatePath(root), "utf-8")).toBe(stateBefore);
			}
		}
	});

	it("restores indexed replay verdicts without leaking them into another run", async () => {
		const root = await tempDir();
		const runId = "indexed-verdict-recovery";
		expect((await writeRalplanArtifact(root, runId, "planner", 1, "# plan")).status).toBe(0);
		for (const [lane, stageN, verdict] of [
			["architect", 2, "CLEAR"],
			["critic", 3, "ITERATE"],
		] as const) {
			const content = `## ${lane === "critic" ? "Verdict" : "Architectural Status"}\n**${verdict}**`;
			expect((await writeRalplanArtifact(root, runId, lane, stageN, content)).status).toBe(0);
			const replay = await writeRalplanLaneVerdictArtifact(root, runId, lane, stageN, content, verdict);
			expect(replay.status).toBe(0);
			expect(JSON.parse(replay.stdout ?? "{}")).toMatchObject({
				deduplicated: true,
				lane_verdict: { lane, verdict },
			});
			expect(JSON.parse(await fs.readFile(ralplanStatePath(root), "utf-8"))).toMatchObject({
				last_review_verdict: verdict,
				last_review_verdict_lane: lane,
				last_review_verdict_stage_n: stageN,
			});
		}
		expect((await writeRalplanArtifact(root, "other-run", "planner", 1, "# other plan")).status).toBe(0);
		const stale = await writeRalplanLaneVerdictArtifact(
			root,
			runId,
			"critic",
			3,
			"## Verdict\n**ITERATE**",
			"ITERATE",
		);
		expect(stale.status).toBe(0);
		expect(JSON.parse(stale.stdout ?? "{}").lane_verdict).toBeUndefined();
		expect(JSON.parse(await fs.readFile(ralplanStatePath(root), "utf-8")).last_review_verdict).toBeUndefined();
	});

	it("joins a replayed lower-stage orphan Critic with a preserved newer Architect verdict", async () => {
		const root = await tempDir();
		const runId = "orphan-critic-preserved-architect";
		const planContent = "Fix widget parser.\n\n## Accepted Scope\n- parser/lookahead.ts\n";
		expect((await writeRalplanArtifact(root, runId, "planner", 1, planContent)).status).toBe(0);
		const architectContent = "## Architectural Status\n**CLEAR**\n## Code Review Recommendation\n**APPROVE**";
		const architect = await writeRalplanLaneVerdictArtifact(root, runId, "architect", 3, architectContent, "CLEAR");
		expect(architect.status).toBe(0);
		const criticContent = "## Verdict\n**OKAY**";
		await fs.writeFile(ralplanPlanPath(root, runId, "stage-02-critic.md"), `${criticContent}\n`, "utf-8");
		await fs.writeFile(
			path.join(ralplanRunDir(root, runId), "stage-02-critic.planner.json"),
			JSON.stringify({
				stage: "planner",
				stage_n: 1,
				path: ralplanPlanPath(root, runId, "stage-01-planner.md"),
				sha256: createHash("sha256").update(planContent).digest("hex"),
			}),
			"utf-8",
		);
		const before = await projectLatestRalplanRun({ cwd: root, sessionId: TEST_SESSION_ID });
		expect(before?.nextAction.actionClass).toBe("run-plan-review");
		expect(before?.nextAction.detail).toContain("Recover the unindexed Critic receipt");
		expect(before?.nextAction.detail).toContain("--stage_n 2");
		const replay = await writeRalplanLaneVerdictArtifact(root, runId, "critic", 2, criticContent, "OKAY");
		expect(replay.status).toBe(0);
		expect(JSON.parse(replay.stdout ?? "{}")).toMatchObject({
			deduplicated: true,
			lane_verdict: { lane: "critic", verdict: "OKAY" },
		});
		expect(JSON.parse(await fs.readFile(ralplanStatePath(root), "utf-8"))).toMatchObject({
			last_review_verdict: "CLEAR",
			last_review_verdict_lane: "architect",
			last_review_verdict_stage_n: 3,
		});
		const after = await projectLatestRalplanRun({ cwd: root, sessionId: TEST_SESSION_ID });
		expect(after?.nextAction.actionClass).toBe("reconcile-intent");
	});

	it("restores the Planner binding for a replayed legacy indexed review row before a clean join", async () => {
		const root = await tempDir();
		const runId = "legacy-indexed-review-join";
		const planContent = "Fix widget parser.\n\n## Accepted Scope\n- parser/lookahead.ts\n";
		expect((await writeRalplanArtifact(root, runId, "planner", 1, planContent)).status).toBe(0);
		const runDir = ralplanRunDir(root, runId);
		const architectContent = "## Architectural Status\n**CLEAR**\n## Code Review Recommendation\n**APPROVE**";
		const criticContent = "## Verdict\n**OKAY**";
		const architectBody = `${architectContent}\n`;
		const criticBody = `${criticContent}\n`;
		await fs.writeFile(path.join(runDir, "stage-02-architect.md"), architectBody, "utf-8");
		await fs.writeFile(path.join(runDir, "stage-03-critic.md"), criticBody, "utf-8");
		// Base-era review rows recorded stage/path/digest without a Planner binding
		// or sidecar. Replaying them must persist the verifiable binding the current
		// review join gate requires.
		const indexPath = path.join(runDir, "index.jsonl");
		const baseRows = (await fs.readFile(indexPath, "utf-8"))
			.trim()
			.split("\n")
			.filter(line => line.trim().length > 0);
		baseRows.push(
			JSON.stringify({
				stage: "architect",
				stage_n: 2,
				path: ralplanPlanPath(root, runId, "stage-02-architect.md"),
				created_at: new Date().toISOString(),
				sha256: createHash("sha256").update(architectBody).digest("hex"),
			}),
			JSON.stringify({
				stage: "critic",
				stage_n: 3,
				path: ralplanPlanPath(root, runId, "stage-03-critic.md"),
				created_at: new Date().toISOString(),
				sha256: createHash("sha256").update(criticBody).digest("hex"),
			}),
		);
		await fs.writeFile(indexPath, `${baseRows.join("\n")}\n`, "utf-8");

		const architectReplay = await writeRalplanLaneVerdictArtifact(
			root,
			runId,
			"architect",
			2,
			architectContent,
			"CLEAR",
		);
		expect(architectReplay.status, architectReplay.stderr).toBe(0);
		expect(JSON.parse(architectReplay.stdout ?? "{}").deduplicated).toBe(true);
		const criticReplay = await writeRalplanLaneVerdictArtifact(root, runId, "critic", 3, criticContent, "OKAY");
		expect(criticReplay.status, criticReplay.stderr).toBe(0);
		expect(JSON.parse(criticReplay.stdout ?? "{}").deduplicated).toBe(true);

		const projected = await projectLatestRalplanRun({ cwd: root, sessionId: TEST_SESSION_ID });
		expect(projected?.nextAction.actionClass).toBe("reconcile-intent");
	});

	it("repairs an unindexed base-era review artifact with an indexed Planner binding and joins cleanly", async () => {
		const root = await tempDir();
		const runId = "legacy-orphan-review-join";
		const planContent = "Fix widget parser.\n\n## Accepted Scope\n- parser/lookahead.ts\n";
		expect((await writeRalplanArtifact(root, runId, "planner", 1, planContent)).status).toBe(0);
		const runDir = ralplanRunDir(root, runId);
		const architectContent = "## Architectural Status\n**CLEAR**\n## Code Review Recommendation\n**APPROVE**";
		const criticContent = "## Verdict\n**OKAY**";
		await fs.writeFile(path.join(runDir, "stage-02-architect.md"), `${architectContent}\n`, "utf-8");
		await fs.writeFile(path.join(runDir, "stage-03-critic.md"), `${criticContent}\n`, "utf-8");

		const architectReplay = await writeRalplanLaneVerdictArtifact(
			root,
			runId,
			"architect",
			2,
			architectContent,
			"CLEAR",
		);
		expect(architectReplay.status, architectReplay.stderr).toBe(0);
		const criticReplay = await writeRalplanLaneVerdictArtifact(root, runId, "critic", 3, criticContent, "OKAY");
		expect(criticReplay.status, criticReplay.stderr).toBe(0);

		const rows = (await fs.readFile(path.join(runDir, "index.jsonl"), "utf-8"))
			.trim()
			.split("\n")
			.map(line => JSON.parse(line) as Record<string, unknown>);
		for (const stage of ["architect", "critic"]) {
			expect(rows.some(row => row.stage === stage && row.planner_receipt !== undefined)).toBe(true);
		}
		const projected = await projectLatestRalplanRun({ cwd: root, sessionId: TEST_SESSION_ID });
		expect(projected?.nextAction.actionClass).toBe("reconcile-intent");
	});

	it("composes current-lane pass counts and the latest lane verdict", async () => {
		const root = await tempDir();
		const runId = "hud-composition";
		expect((await writeRalplanArtifact(root, runId, "planner", 1, "# plan")).status).toBe(0);

		const architect = await writeRalplanLaneVerdictArtifact(
			root,
			runId,
			"architect",
			2,
			"## Architectural Status\n**BLOCK**",
			"BLOCK",
		);
		expect(architect.status).toBe(0);
		expect(JSON.parse(architect.stdout ?? "{}").lane_verdict).toEqual({ lane: "architect", verdict: "BLOCK" });

		const critic = await writeRalplanLaneVerdictArtifact(
			root,
			runId,
			"critic",
			3,
			"## Verdict\n**ITERATE**",
			"iterate",
		);
		expect(critic.status).toBe(0);
		expect(JSON.parse(critic.stdout ?? "{}").lane_verdict).toEqual({ lane: "critic", verdict: "ITERATE" });
		expect(JSON.parse(await fs.readFile(ralplanStatePath(root), "utf-8"))).toMatchObject({
			last_review_verdict: "ITERATE",
			last_review_verdict_lane: "critic",
			last_review_verdict_stage_n: 3,
		});

		const chips = await readRalplanHudChips(root);
		expect(chips.find(chip => chip.label === "arch")?.value).toBe("1/1");
		expect(chips.find(chip => chip.label === "crit")?.value).toBe("1/1");
		expect(chips.find(chip => chip.label === "verdict")?.value).toBe("ITERATE");
	});

	it("applies a riding lane verdict while repairing an identical crash-gap artifact", async () => {
		const root = await tempDir();
		const runId = "hud-crash-gap-verdict";
		const runDir = ralplanRunDir(root, runId);
		expect((await writeRalplanArtifact(root, runId, "planner", 1, "# plan")).status).toBe(0);
		await fs.mkdir(runDir, { recursive: true });
		await fs.writeFile(path.join(runDir, "stage-02-architect.md"), "## Architectural Status\n`WATCH`\n", "utf-8");

		const repaired = await writeRalplanLaneVerdictArtifact(
			root,
			runId,
			"architect",
			2,
			"## Architectural Status\n`WATCH`",
			"WATCH",
		);
		expect(repaired.status).toBe(0);
		expect(JSON.parse(repaired.stdout ?? "{}")).toMatchObject({
			deduplicated: true,
			lane_verdict: { lane: "architect", verdict: "WATCH" },
		});
		expect(JSON.parse(await fs.readFile(ralplanStatePath(root), "utf-8"))).toMatchObject({
			last_review_verdict: "WATCH",
			last_review_verdict_lane: "architect",
			last_review_verdict_stage_n: 2,
		});
	});

	it("does not carry a stale crash-gap lane verdict into another active run", async () => {
		const root = await tempDir();
		const staleRunId = "hud-stale-repair";
		const activeRunId = "hud-active-run";
		const staleRunDir = ralplanRunDir(root, staleRunId);
		expect((await writeRalplanArtifact(root, staleRunId, "planner", 1, "# stale plan")).status).toBe(0);
		await fs.writeFile(
			path.join(staleRunDir, "stage-02-architect.md"),
			"## Architectural Status\n**BLOCK**\n",
			"utf-8",
		);
		expect((await writeRalplanArtifact(root, activeRunId, "planner", 1, "# active plan")).status).toBe(0);

		const repaired = await writeRalplanLaneVerdictArtifact(
			root,
			staleRunId,
			"architect",
			2,
			"## Architectural Status\n**BLOCK**",
			"BLOCK",
		);
		expect(repaired.status).toBe(0);
		expect(JSON.parse(repaired.stdout ?? "{}").lane_verdict).toBeUndefined();
		const state = JSON.parse(await fs.readFile(ralplanStatePath(root), "utf-8"));
		expect(state.run_id).toBe(activeRunId);
		for (const key of ["last_review_verdict", "last_review_verdict_lane", "last_review_verdict_stage_n"]) {
			expect(Object.hasOwn(state, key)).toBe(false);
		}

		const verdictlessActiveWrite = await writeRalplanArtifact(
			root,
			activeRunId,
			"architect",
			2,
			"# active architecture",
		);
		expect(verdictlessActiveWrite.status).toBe(0);
		const chips = await readRalplanHudChips(root);
		expect(chips.some(chip => chip.value === "BLOCK")).toBe(false);
		expect(chips.find(chip => chip.label === "verdict")).toBeUndefined();
	});

	it("preserves the run-state lane verdict through a state write followed by a verdict-less artifact write", async () => {
		const root = await tempDir();
		const runId = "hud-state-then-artifact";
		expect((await writeRalplanArtifact(root, runId, "planner", 1, "# plan")).status).toBe(0);
		expect(
			(
				await writeRalplanLaneVerdictArtifact(
					root,
					runId,
					"architect",
					2,
					"## Architectural Status\n**BLOCK**",
					"BLOCK",
				)
			).status,
		).toBe(0);
		expect(
			(
				await runNativeStateCommand(
					["write", "--mode", "ralplan", "--input", JSON.stringify({ verdict: "ITERATE" })],
					root,
				)
			).status,
		).toBe(0);
		expect((await writeRalplanArtifact(root, runId, "critic", 3, "# critique")).status).toBe(0);

		const state = JSON.parse(await fs.readFile(ralplanStatePath(root), "utf-8"));
		expect(state).toMatchObject({ last_review_verdict: "BLOCK", verdict: "ITERATE" });
		expect((await readRalplanHudChips(root)).find(chip => chip.label === "verdict")?.value).toBe("BLOCK");
	});
	it("keeps a lane verdict visible after artifact-then-state write order", async () => {
		const root = await tempDir();
		const runId = "state-after-artifact";
		expect((await writeRalplanArtifact(root, runId, "planner", 1, "# plan")).status).toBe(0);
		expect(
			(await writeRalplanLaneVerdictArtifact(root, runId, "critic", 2, "## Verdict\n**ITERATE**", "ITERATE")).status,
		).toBe(0);
		expect(
			(
				await runNativeStateCommand(
					["write", "--mode", "ralplan", "--input", JSON.stringify({ marker: "after-artifact" })],
					root,
				)
			).status,
		).toBe(0);
		expect((await readRalplanHudChips(root)).find(chip => chip.label === "verdict")?.value).toBe("ITERATE");
	});

	it("prefers a run-scoped lane verdict over a stale legacy ralplan verdict", async () => {
		const root = await tempDir();
		const runId = "state-lane-precedence";
		expect((await writeRalplanArtifact(root, runId, "planner", 1, "# plan")).status).toBe(0);
		expect(
			(
				await runNativeStateCommand(
					["write", "--mode", "ralplan", "--input", JSON.stringify({ verdict: "ITERATE" })],
					root,
				)
			).status,
		).toBe(0);
		expect(
			(await writeRalplanLaneVerdictArtifact(root, runId, "critic", 2, "## Verdict\n**OKAY**", "OKAY")).status,
		).toBe(0);
		expect(
			(
				await runNativeStateCommand(
					["write", "--mode", "ralplan", "--input", JSON.stringify({ marker: "verdict-less" })],
					root,
				)
			).status,
		).toBe(0);

		const state = JSON.parse(await fs.readFile(ralplanStatePath(root), "utf-8"));
		expect(state).toMatchObject({ verdict: "ITERATE", last_review_verdict: "OKAY" });
		const verdict = (await readRalplanHudChips(root)).find(chip => chip.label === "verdict");
		expect(verdict?.value).toBe("OKAY");
		expect(verdict?.severity).toBe("success");
	});

	it("uses the resolved per-lane budget as the review-pass denominator", async () => {
		const root = await tempDir();
		const runId = "hud-budget-denominator";
		await fs.mkdir(path.join(root, ".gjc"), { recursive: true });
		await fs.writeFile(
			path.join(root, ".gjc", "config.yml"),
			YAML.stringify({ gjc: { ralplan: { maxReviewPassesPerLane: 3 } } }, null, 2),
			"utf-8",
		);
		expect((await writeRalplanArtifact(root, runId, "planner", 1, "# plan")).status).toBe(0);
		expect(
			(
				await writeRalplanLaneVerdictArtifact(
					root,
					runId,
					"architect",
					2,
					"## Architectural Status\n**CLEAR**",
					"CLEAR",
				)
			).status,
		).toBe(0);
		expect((await readRalplanHudChips(root)).find(chip => chip.label === "arch")?.value).toBe("1/3");
	});

	it("keeps artifact HUDs within six chips and omits lane counts on the final path", async () => {
		const root = await tempDir();
		const runId = "hud-chip-cap";
		expect((await writeRalplanArtifact(root, runId, "planner", 1, "# plan")).status).toBe(0);
		expect(
			(
				await writeRalplanLaneVerdictArtifact(
					root,
					runId,
					"architect",
					2,
					"## Architectural Status\n**CLEAR**",
					"CLEAR",
				)
			).status,
		).toBe(0);
		expect(
			(await writeRalplanLaneVerdictArtifact(root, runId, "critic", 3, "## Verdict\n**OKAY**", "OKAY")).status,
		).toBe(0);
		const reviewChips = await readRalplanHudChips(root);
		expect(reviewChips).toHaveLength(6);
		expect(reviewChips.map(chip => chip.label)).toEqual(["stage", "iter", "stages", "arch", "crit", "verdict"]);

		const final = await writeRalplanArtifact(root, runId, "final", 4, "# final");
		expect(final.status).toBe(0);
		expect(JSON.parse(final.stdout ?? "{}").auto_handoff).toMatchObject({
			configuredTarget: "off",
			effectiveTarget: "off",
			degradationReason: null,
		});
		const finalChips = await readRalplanHudChips(root);
		expect(finalChips.length).toBeLessThanOrEqual(6);
		expect(finalChips.map(chip => chip.label)).toEqual(["pending", "stage", "iter", "stages", "verdict", "handoff"]);
		expect(finalChips.find(chip => chip.label === "handoff")?.value).toBe("off→off");
	});

	it("rejects a fresh artifact-bound lane verdict that disagrees with the artifact before persisting", async () => {
		const root = await tempDir();
		const runId = "fresh-lane-verdict-mismatch";
		expect((await writeRalplanArtifact(root, runId, "planner", 1, "# plan")).status).toBe(0);
		const stateBefore = await fs.readFile(ralplanStatePath(root), "utf-8");
		for (const [label, content, verdict] of [
			["missing-section", "# review", "OKAY"],
			["critic-reject", "## Verdict\n**REJECT**\n", "OKAY"],
			["critic-iterate", "## Verdict\n**ITERATE**\n", "OKAY"],
			["architect-block", "## Architectural Status\n**BLOCK**\n", "CLEAR"],
		] as const) {
			const stage = label.startsWith("architect") ? "architect" : "critic";
			const result = await writeRalplanLaneVerdictArtifact(root, runId, stage, 2, content, verdict);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("artifact-bound lane verdict");
			expect(await fs.readFile(ralplanStatePath(root), "utf-8")).toBe(stateBefore);
			expect(
				await fs.stat(ralplanPlanPath(root, runId, `stage-02-${stage}.md`)).catch(() => undefined),
			).toBeUndefined();
		}
	});

	it("rejects invalid, wrong-lane, and non-lane --lane-verdict values", async () => {
		const root = await tempDir();
		const write = async (stage: string, verdict: string) =>
			await runNativeRalplanCommand(
				[
					"--write",
					"--stage",
					stage,
					"--stage_n",
					"1",
					"--artifact",
					"# artifact",
					"--run-id",
					"hud-invalid-verdict",
					"--lane-verdict",
					verdict,
					"--json",
				],
				root,
			);
		for (const [stage, verdict] of [
			["architect", "NOPE"],
			["architect", "OKAY"],
			["planner", "CLEAR"],
		] as const) {
			const result = await write(stage, verdict);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("--lane-verdict");
		}
	});

	it("clears both verdict sources when a new run starts and rebuilds HUD state", async () => {
		const root = await tempDir();
		const runOne = "hud-reset-one";
		const runTwo = "hud-reset-two";
		expect((await writeRalplanArtifact(root, runOne, "planner", 1, "# plan one")).status).toBe(0);
		expect(
			(await writeRalplanLaneVerdictArtifact(root, runOne, "critic", 2, "## Verdict\n**ITERATE**", "ITERATE"))
				.status,
		).toBe(0);
		expect(
			(
				await runNativeStateCommand(
					["write", "--mode", "ralplan", "--input", JSON.stringify({ verdict: "BLOCK" })],
					root,
				)
			).status,
		).toBe(0);

		expect((await writeRalplanArtifact(root, runTwo, "planner", 1, "# plan two")).status).toBe(0);
		expect((await readRalplanHudChips(root)).some(chip => chip.label === "verdict")).toBe(false);
		const switchedState = JSON.parse(await fs.readFile(ralplanStatePath(root), "utf-8"));
		for (const key of ["verdict", "last_review_verdict", "last_review_verdict_lane", "last_review_verdict_stage_n"]) {
			expect(Object.hasOwn(switchedState, key)).toBe(false);
		}

		expect(
			(
				await runNativeStateCommand(
					["write", "--mode", "ralplan", "--input", JSON.stringify({ marker: "verdict-less-rebuild" })],
					root,
				)
			).status,
		).toBe(0);
		expect((await readRalplanHudChips(root)).some(chip => chip.label === "verdict")).toBe(false);
	});
});
describe("native gjc ralplan runtime — session agent directory threading", () => {
	it("the session agent directory reaches the strict settings resolution", async () => {
		const cwd = await tempDir();
		const defaultAgentDir = await tempDir();
		const tenantAgentDir = await tempDir();
		// Project config must not shadow the agent layers under test.
		await fs.mkdir(path.join(cwd, ".gjc"), { recursive: true });
		await fs.writeFile(path.join(cwd, ".gjc", "config.yml"), YAML.stringify({ theme: { dark: "red" } }, null, 2));
		await fs.writeFile(
			path.join(defaultAgentDir, "config.yml"),
			YAML.stringify({ gjc: { ralplan: { maxIterations: 7, maxReviewPassesPerLane: 5 } } }, null, 2),
		);
		await fs.writeFile(
			path.join(tenantAgentDir, "config.yml"),
			YAML.stringify({ gjc: { ralplan: { maxIterations: 9, maxReviewPassesPerLane: 3 } } }, null, 2),
		);

		// An SDK session with an INJECTED settings instance passes its agent
		// directory through: the process-global agent layer holds 7, the
		// injected profile holds 9 and must win.
		const previousAgentDir = getAgentDir();
		setAgentDir(defaultAgentDir);
		try {
			const { maxIterations, source } = await resolveRalplanMaxIterations(cwd, tenantAgentDir);
			expect(maxIterations).toBe(9);
			expect(source).toContain(tenantAgentDir);
			// The per-lane review-pass cap must use the same session profile.
			const reviewPasses = await resolveRalplanMaxReviewPassesPerLane(cwd, tenantAgentDir);
			expect(reviewPasses.maxReviewPassesPerLane).toBe(3);
			expect(reviewPasses.source).toContain(tenantAgentDir);
		} finally {
			setAgentDir(previousAgentDir);
		}
	});
});
