import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	activeSnapshotPath,
	activeStateDir,
	modeStatePath,
	sessionUltragoalDir,
} from "../../src/gjc-runtime/session-layout";
import { modeStateDigest } from "../../src/gjc-runtime/state-runtime";
import * as stateWriter from "../../src/gjc-runtime/state-writer";
import { retireUltragoalPlan, withExistingUltragoalPlanOwnership } from "../../src/gjc-runtime/ultragoal-runtime";
import { ensureWorkflowSkillActivationSeed } from "../../src/hooks/skill-state";
import { createSdkMcpServer } from "../../src/sdk/mcp";
import { syncSkillActiveState } from "../../src/skill-state/active-state";
import { buildWorkflowStateReceipt, WORKFLOW_STATE_VERSION } from "../../src/skill-state/workflow-state-contract";
import { type AdapterFixture, fixture, runDaemonCli } from "../helpers/sdk-adapter-dispositions-shared";

/**
 * Drives `session.progress` against the real production SDK host (real
 * AgentSession wired through runtime-init) via the MCP and daemon CLI machine
 * adapters, with a real ultragoal plan on disk.
 */
describe("session.progress through production SDK adapters", () => {
	let host: AdapterFixture;

	beforeAll(async () => {
		host = await fixture();
		await Bun.write(
			path.join(host.repo, ".gjc", `_session-${host.sessionId}`, "ultragoal", "goals.json"),
			JSON.stringify({
				version: 1,
				brief: "b",
				gjcObjective: "Ship observable progress",
				goals: [
					{ id: "G001", title: "Model", status: "complete", completionVerification: { receiptId: "r1" } },
					{ id: "G002", title: "Collector", status: "active" },
					{ id: "G003", title: "Query", status: "blocked" },
				],
			}),
		);
	}, 60_000);

	afterAll(async () => {
		await host?.stop();
	});

	const expected = {
		schema: "gjc.project_progress.v1",
		state: "blocked",
		completion: { basis: "ultragoal-stories", done: 1, total: 3, percent: 33, allUnitsDone: false, complete: false },
		activeWork: { story: { id: "G002", title: "Collector" } },
		verification: { storyReceipts: { complete: 1, withReceipt: 1, withoutReceipt: 0 }, reviewVerdicts: [] },
		attention: [{ kind: "blocker", source: "ultragoal", ref: "G003", text: "Story G003 is blocked: Query" }],
		sources: { sessionStateRead: true, unreadable: [] },
	};

	it("returns the durable snapshot over MCP", async () => {
		const mcp = createSdkMcpServer({ agentDir: host.agentDir });
		try {
			const result = (await mcp.callTool("gjc_session_query", {
				sessionId: host.sessionId,
				query: "session.progress",
				input: {},
			})) as { ok?: boolean; result?: { page?: { items?: unknown[] } }; page?: { items?: unknown[] } };
			expect(result.ok).toBe(true);
			const page = result.page ?? result.result?.page;
			expect(page?.items?.[0]).toMatchObject(expected);
		} finally {
			await mcp.close();
		}
	}, 60_000);

	function queryProgress() {
		return runDaemonCli({
			action: "query",
			agentDir: host.agentDir,
			sessionId: host.sessionId,
			query: "session.progress",
			jsonInput: "{}",
		});
	}

	it("returns the same snapshot through the daemon CLI", async () => {
		const { output, exitCode } = await queryProgress();
		expect(exitCode).toBeUndefined();
		expect(output).toMatchObject({ type: "query_response", ok: true, page: { items: [expected], complete: true } });
	}, 60_000);

	it("excludes a partial plan after retirement but still counts an ordinary completed plan", async () => {
		const { repo: cwd, sessionId } = host;
		const goalsPath = path.join(sessionUltragoalDir(cwd, sessionId), "goals.json");
		const prior = await Bun.file(goalsPath).text();
		const plan = JSON.parse(prior);
		try {
			await syncSkillActiveState({ cwd, skill: "ultragoal", phase: "active", active: true, sessionId });
			const before = await queryProgress();
			expect(before.output).toMatchObject({
				ok: true,
				page: { items: [{ activeWork: { workflows: [{ skill: "ultragoal" }] } }] },
			});
			// Stop at the durable marker, before the normal restart clears the workflow projection.
			const digest = await modeStateDigest(goalsPath);
			await withExistingUltragoalPlanOwnership(cwd, sessionId, () => retireUltragoalPlan(cwd, sessionId, digest));
			const retired = await queryProgress();
			expect(retired.output).toMatchObject({
				ok: true,
				page: {
					items: [
						{
							state: "no-tracked-work",
							completion: {
								basis: "none",
								done: 0,
								total: 0,
								percent: null,
								allUnitsDone: false,
								complete: false,
							},
							execution: { ultragoal: null },
							activeWork: { story: null, workflows: [] },
							verification: { storyReceipts: null },
							sources: { unreadable: [] },
						},
					],
				},
			});

			for (const goal of plan.goals) goal.status = "complete";
			await Bun.write(goalsPath, JSON.stringify(plan));
			const complete = await queryProgress();
			expect(complete.output).toMatchObject({
				ok: true,
				page: {
					items: [
						{
							state: "complete",
							completion: { basis: "ultragoal-stories", done: 3, total: 3, percent: 100, complete: true },
						},
					],
				},
			});
		} finally {
			await Bun.write(goalsPath, prior);
			await syncSkillActiveState({ cwd, skill: "ultragoal", active: false, sessionId });
		}
	}, 60_000);

	it.each([
		{ supersededPlanSha256: "x" },
		{ supersededPlanSha256: 42 },
		{ supersededProjectionSha256: null },
		{ supersededProjectionSha256: "b".repeat(64) },
	])("reports a malformed retirement marker as an unreadable SDK progress source (%j)", async marker => {
		const goalsPath = path.join(sessionUltragoalDir(host.repo, host.sessionId), "goals.json");
		const prior = await Bun.file(goalsPath).text();
		try {
			await Bun.write(goalsPath, JSON.stringify({ ...JSON.parse(prior), ...marker }));
			const { output } = await queryProgress();
			expect(output).toMatchObject({
				ok: true,
				page: {
					items: [
						{
							completion: { basis: "none", percent: null, complete: false },
							execution: { ultragoal: null },
							sources: { unreadable: ["ultragoal-plan"] },
							attention: [{ kind: "note", source: "state", ref: "ultragoal-plan" }],
						},
					],
				},
			});
		} finally {
			await Bun.write(goalsPath, prior);
		}
	}, 60_000);

	it("does not report a workflow that only a stale derived snapshot still lists", async () => {
		const cwd = host.repo;
		const sessionId = host.sessionId;
		await syncSkillActiveState({ cwd, skill: "autoresearch", phase: "research", active: true, sessionId });
		const rebuild = vi
			.spyOn(stateWriter, "rebuildActiveSnapshot")
			.mockRejectedValue(new Error("simulated crash before snapshot rebuild"));
		await expect(syncSkillActiveState({ cwd, skill: "autoresearch", active: false, sessionId })).rejects.toThrow(
			"simulated crash before snapshot rebuild",
		);
		rebuild.mockRestore();
		const mcp = createSdkMcpServer({ agentDir: host.agentDir });
		try {
			expect(await Bun.file(activeSnapshotPath(cwd, sessionId)).text()).toContain('"autoresearch"');
			const result = (await mcp.callTool("gjc_session_query", {
				sessionId,
				query: "session.progress",
				input: {},
			})) as { ok?: boolean; result?: { page?: { items?: unknown[] } }; page?: { items?: unknown[] } };
			expect(result.ok).toBe(true);
			const page = result.page ?? result.result?.page;
			expect(page?.items?.[0]).toMatchObject({
				activeWork: { workflows: [] },
				sources: { unreadable: [], recovered: [], discarded: ["workflow-state"], unresolved: [] },
			});
		} finally {
			await mcp.close();
			await fs.rm(activeSnapshotPath(cwd, sessionId), { force: true });
			await fs.rm(activeStateDir(cwd, sessionId), { recursive: true, force: true });
		}
	}, 60_000);

	it("excludes completed history from new planning after retirement", async () => {
		const { repo: cwd, sessionId } = host;
		const goalsPath = path.join(sessionUltragoalDir(cwd, sessionId), "goals.json");
		const prior = await fs.readFile(goalsPath, "utf8");
		const plan = JSON.parse(prior);
		for (const goal of plan.goals) goal.status = "complete";
		await fs.writeFile(goalsPath, JSON.stringify(plan));
		try {
			expect((await queryProgress()).output).toMatchObject({ page: { items: [{ completion: { percent: 100 } }] } });
			const seed = await ensureWorkflowSkillActivationSeed({ cwd, sessionId, skill: "ultragoal" });
			try {
				expect(seed.seeded).toBe(true);
				expect((await queryProgress()).output).toMatchObject({
					page: { items: [{ execution: { ultragoal: null }, completion: { percent: null } }] },
				});
			} finally {
				if (seed.seeded) await seed.rollback();
			}
		} finally {
			await fs.writeFile(goalsPath, prior);
		}
	}, 60_000);

	it("excludes completed stories from progress during an unbound legacy Ultragoal handoff", async () => {
		const { repo: cwd, sessionId } = host;
		const goalsPath = path.join(sessionUltragoalDir(cwd, sessionId), "goals.json");
		const modePath = modeStatePath(cwd, sessionId, "ultragoal");
		const prior = await Bun.file(goalsPath).text();
		const priorMode = (await Bun.file(modePath).exists()) ? await Bun.file(modePath).text() : undefined;
		const plan = JSON.parse(prior);
		for (const goal of plan.goals) goal.status = "complete";
		plan.updatedAt = "2025-01-01T01:00:00.000Z";
		const planText = JSON.stringify(plan);
		const handoffAt = "2025-01-02T01:00:00.000Z";
		const receipt = buildWorkflowStateReceipt({
			cwd,
			sessionId,
			skill: "ultragoal",
			owner: "gjc-state-cli",
			command: "gjc state ralplan handoff --to ultragoal",
			mutationId: `ralplan:handoff:ultragoal:${handoffAt}`,
			nowIso: handoffAt,
		});
		const mode = stateWriter.stampWorkflowEnvelopeChecksum(
			{
				skill: "ultragoal",
				version: WORKFLOW_STATE_VERSION,
				session_id: sessionId,
				active: true,
				current_phase: "goal-planning",
				handoff_from: "ralplan",
				handoff_at: handoffAt,
				updated_at: handoffAt,
				state_revision: 2,
				receipt: { ...receipt, forced: false },
			},
			modePath,
			handoffAt,
		);
		try {
			await Bun.write(goalsPath, planText);
			expect((await queryProgress()).output).toMatchObject({
				ok: true,
				page: { items: [{ completion: { basis: "ultragoal-stories", done: 3, total: 3, percent: 100 } }] },
			});
			await Bun.write(modePath, JSON.stringify(mode));
			await syncSkillActiveState({
				cwd,
				sessionId,
				skill: "ultragoal",
				phase: "goal-planning",
				active: true,
				receipt,
			});
			expect((await queryProgress()).output).toMatchObject({
				ok: true,
				page: {
					items: [
						{
							state: "in-progress",
							completion: { basis: "none", done: 0, total: 0, percent: null, complete: false },
							execution: { ultragoal: null },
							activeWork: { story: null, workflows: [{ skill: "ultragoal", phase: "goal-planning" }] },
							verification: { storyReceipts: null },
							sources: { unreadable: [] },
						},
					],
				},
			});
			expect(await Bun.file(goalsPath).text()).toBe(planText);
			expect(await Bun.file(modePath).text()).toBe(JSON.stringify(mode));
		} finally {
			await Bun.write(goalsPath, prior);
			if (priorMode === undefined) await fs.rm(modePath, { force: true });
			else await Bun.write(modePath, priorMode);
			await syncSkillActiveState({ cwd, sessionId, skill: "ultragoal", active: false });
		}
	}, 60_000);
});
