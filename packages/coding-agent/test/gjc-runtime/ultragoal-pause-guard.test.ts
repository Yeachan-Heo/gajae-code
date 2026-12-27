import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	assertUltragoalPauseAllowed,
	isUltragoalPauseBlocked,
} from "@gajae-code/coding-agent/gjc-runtime/ultragoal-guard";
import {
	createUltragoalPlan,
	recordUltragoalBlockerClassification,
	recordUltragoalCriticVerdict,
} from "@gajae-code/coding-agent/gjc-runtime/ultragoal-runtime";

const TEST_SESSION_ID = "ultragoal-pause-guard-test-session";
const ORIGINAL_GJC_SESSION_ID = process.env.GJC_SESSION_ID;
const tempRoots: string[] = [];

async function tempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(process.cwd(), ".tmp-ultragoal-pause-guard-"));
	tempRoots.push(dir);
	return dir;
}

async function createActiveRunNoNudge(): Promise<string> {
	const cwd = await tempDir();
	process.env.GJC_SESSION_ID = TEST_SESSION_ID;
	await fs.mkdir(path.join(cwd, ".gjc"), { recursive: true });
	await fs.writeFile(path.join(cwd, ".gjc", "settings.json"), JSON.stringify({ "gjc.ultragoal.nudgeBudget": 0 }));
	await createUltragoalPlan({ cwd, brief: "Implement the story" });
	return cwd;
}

function ultragoalPath(cwd: string, file: "goals.json" | "ledger.jsonl"): string {
	return path.join(cwd, ".gjc", `_session-${TEST_SESSION_ID}`, "ultragoal", file);
}

afterEach(async () => {
	if (ORIGINAL_GJC_SESSION_ID === undefined) delete process.env.GJC_SESSION_ID;
	else process.env.GJC_SESSION_ID = ORIGINAL_GJC_SESSION_ID;
	await Promise.all(tempRoots.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe("ultragoal pause guard", () => {
	it("does not block pause when no durable ultragoal state exists", async () => {
		const cwd = await tempDir();
		delete process.env.GJC_SESSION_ID;
		const diagnostic = await isUltragoalPauseBlocked(cwd);
		expect(diagnostic.blocked).toBe(false);
	});

	it("blocks pause when an ultragoal run is active and no blocker is classified", async () => {
		const cwd = await tempDir();
		process.env.GJC_SESSION_ID = TEST_SESSION_ID;
		await createUltragoalPlan({ cwd, brief: "Implement the story" });
		const diagnostic = await isUltragoalPauseBlocked(cwd);
		expect(diagnostic.blocked).toBe(true);
		expect(diagnostic.reason).toContain("human_blocked");
	});

	it("allows pause after a human_blocked classification has a bound clean critic verdict", async () => {
		const cwd = await tempDir();
		process.env.GJC_SESSION_ID = TEST_SESSION_ID;
		await createUltragoalPlan({ cwd, brief: "Implement the story" });
		const classification = await recordUltragoalBlockerClassification({
			cwd,
			classification: "human_blocked",
			evidence: "User must provide production API credentials",
		});
		await recordUltragoalCriticVerdict({
			cwd,
			terminus: "pause",
			verdict: "OKAY",
			evidence: "critic confirms human-only blocker",
			classificationEventId: classification.eventId,
		});
		const diagnostic = await isUltragoalPauseBlocked(cwd);
		expect(diagnostic.blocked).toBe(false);
	});

	it("blocks pause when human_blocked has no critic verdict", async () => {
		const cwd = await tempDir();
		process.env.GJC_SESSION_ID = TEST_SESSION_ID;
		await createUltragoalPlan({ cwd, brief: "Implement the story" });
		await recordUltragoalBlockerClassification({
			cwd,
			classification: "human_blocked",
			evidence: "User must provide production API credentials",
		});
		const diagnostic = await isUltragoalPauseBlocked(cwd);
		expect(diagnostic.blocked).toBe(true);
		expect(diagnostic.reason).toContain("fresh clean pause terminal critic OKAY verdict");
	});

	it("blocks pause when the bound critic verdict is REJECT", async () => {
		const cwd = await tempDir();
		process.env.GJC_SESSION_ID = TEST_SESSION_ID;
		await createUltragoalPlan({ cwd, brief: "Implement the story" });
		const classification = await recordUltragoalBlockerClassification({
			cwd,
			classification: "human_blocked",
			evidence: "User must provide production API credentials",
		});
		await recordUltragoalCriticVerdict({
			cwd,
			terminus: "pause",
			verdict: "REJECT",
			evidence: "critic found unresolved risk",
			blockers: ["Resolve the risk"],
			classificationEventId: classification.eventId,
		});
		const diagnostic = await isUltragoalPauseBlocked(cwd);
		expect(diagnostic.blocked).toBe(true);
		expect(diagnostic.reason).toContain("fresh clean pause terminal critic OKAY verdict");
	});

	it("still blocks pause when the latest classification is resolvable", async () => {
		const cwd = await tempDir();
		process.env.GJC_SESSION_ID = TEST_SESSION_ID;
		await createUltragoalPlan({ cwd, brief: "Implement the story" });
		await recordUltragoalBlockerClassification({
			cwd,
			classification: "resolvable",
			evidence: "Failing unit test the agent can fix",
		});
		const diagnostic = await isUltragoalPauseBlocked(cwd);
		expect(diagnostic.blocked).toBe(true);
	});

	it("rejects an empty evidence classification", async () => {
		const cwd = await tempDir();
		process.env.GJC_SESSION_ID = TEST_SESSION_ID;
		await createUltragoalPlan({ cwd, brief: "Implement the story" });
		await expect(
			recordUltragoalBlockerClassification({ cwd, classification: "human_blocked", evidence: "   " }),
		).rejects.toThrow(/evidence is required/);
	});

	it("treats a human_blocked classification as stale after a later resolvable classification", async () => {
		const cwd = await createActiveRunNoNudge();
		const classification = await recordUltragoalBlockerClassification({
			cwd,
			classification: "human_blocked",
			evidence: "User must provide production credentials",
		});
		await recordUltragoalCriticVerdict({
			cwd,
			terminus: "pause",
			verdict: "OKAY",
			evidence: "critic confirms the blocker requires human action",
			classificationEventId: classification.eventId,
		});
		expect((await isUltragoalPauseBlocked(cwd)).blocked).toBe(false);

		await recordUltragoalBlockerClassification({
			cwd,
			classification: "resolvable",
			evidence: "Agent can add a missing focused regression test",
		});

		const diagnostic = await isUltragoalPauseBlocked(cwd);
		expect(diagnostic.blocked).toBe(true);
		expect(diagnostic.reason).toContain("latest blocker_classified event");
	});

	it("assertUltragoalPauseAllowed throws while blocked, resolves when bound or inactive", async () => {
		const inactiveCwd = await tempDir();
		delete process.env.GJC_SESSION_ID;
		await expect(assertUltragoalPauseAllowed(inactiveCwd)).resolves.toBeUndefined();

		const cwd = await createActiveRunNoNudge();
		await expect(assertUltragoalPauseAllowed(cwd)).rejects.toThrow(/Pausing requires/);

		const classification = await recordUltragoalBlockerClassification({
			cwd,
			classification: "human_blocked",
			evidence: "User must perform manual production approval",
		});
		await recordUltragoalCriticVerdict({
			cwd,
			terminus: "pause",
			verdict: "OKAY",
			evidence: "critic confirms the blocker requires human action",
			classificationEventId: classification.eventId,
		});
		await expect(assertUltragoalPauseAllowed(cwd)).resolves.toBeUndefined();
	});

	it("rejects an invalid blocker classification value", async () => {
		const cwd = await createActiveRunNoNudge();
		await expect(
			recordUltragoalBlockerClassification({
				cwd,
				classification: "waiting_on_human" as "human_blocked",
				evidence: "User must provide a required secret",
			}),
		).rejects.toThrow(/classification must be/);
	});

	it("fails closed when goals.json is missing/corrupt or ledger.jsonl is corrupt", async () => {
		for (const mode of ["missing-goals", "corrupt-goals", "corrupt-ledger"] as const) {
			const cwd = await createActiveRunNoNudge();
			await recordUltragoalBlockerClassification({
				cwd,
				classification: "human_blocked",
				evidence: "User must provide production credentials",
			});
			if (mode === "missing-goals") await fs.rm(ultragoalPath(cwd, "goals.json"));
			else if (mode === "corrupt-goals") await Bun.write(ultragoalPath(cwd, "goals.json"), "{not-json");
			else await fs.appendFile(ultragoalPath(cwd, "ledger.jsonl"), "{not-json\n");

			const diagnostic = await isUltragoalPauseBlocked(cwd);
			expect(diagnostic.blocked).toBe(true);
			expect(diagnostic.reason).toContain("Unable to verify current durable Ultragoal state");
			if (mode === "missing-goals") expect(diagnostic.reason).toContain("goals.json is missing");
		}
	});
});
