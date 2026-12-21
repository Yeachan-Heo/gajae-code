import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	AUTORESEARCH_LEDGER_EVENT_KINDS,
	type AutoresearchClearReceipt,
	type AutoresearchLedgerEvent,
	type AutoresearchMode,
	autoresearchClear,
	autoresearchDashboardText,
	autoresearchIntake,
	autoresearchIssueVerdict,
	autoresearchLogRun,
	autoresearchRead,
	autoresearchRecordCritic,
	autoresearchRetireConclusiveMissionAfterHandoff,
	autoresearchRunsStore,
	autoresearchWrite,
	getAutoresearchPaths,
	prepareAutoresearchHandoffState,
	readAutoresearchHandoffState,
	recordAutoresearchHandoffChoice,
	runNativeAutoresearchCommand,
} from "@gajae-code/coding-agent/gjc-runtime/autoresearch-runtime";
import {
	activeSnapshotPath,
	autoresearchRlmArtifactRoot,
	sessionAutoresearchDir,
	sessionAutoresearchRunsDir,
} from "@gajae-code/coding-agent/gjc-runtime/session-layout";
import {
	recoverInterruptedAutoresearchRetirement,
	retireAutoresearchMissionArtifacts,
} from "../../src/autoresearch/retirement";
import { FileLockAcquireError } from "../../src/config/file-lock";
import { withWorkflowStateLock } from "../../src/gjc-runtime/state-writer";

const TEST_SESSION_ID = "test-session";
const tempRoots: string[] = [];
let previousGjcSessionId: string | undefined;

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

afterEach(async () => {
	await Promise.all(tempRoots.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-autoresearch-runtime-"));
	tempRoots.push(dir);
	return dir;
}

function baseMission(root: string, overrides: Partial<Parameters<typeof autoresearchWrite>[0]> = {}) {
	return {
		cwd: root,
		objective: "Optimize the tokenizer hot path",
		mode: "web" as AutoresearchMode,
		deliverables: ["Benchmark report", "Patch series"],
		constraints: ["No public API change", "Memory under 512 MB"],
		slug: "tokenizer-mission",
		...overrides,
	};
}

async function writeSpec(root: string, content: string): Promise<string> {
	const specPath = path.join(root, "deep-interview-spec.md");
	await fs.writeFile(specPath, content, "utf-8");
	return specPath;
}

async function writeLegacyConclusiveMission(root: string, slug = "tokenizer-mission") {
	const paths = getAutoresearchPaths(root, TEST_SESSION_ID);
	await fs.mkdir(paths.dir, { recursive: true });
	const createdAt = "2026-01-01T00:00:00.000Z";
	const updatedAt = "2026-01-01T00:00:30.000Z";
	await Bun.write(
		paths.missionPath,
		JSON.stringify({
			objective: "Legacy mission",
			mode: "web",
			deliverables: [],
			constraints: [],
			assumptions: [],
			slug,
			intake: "cold",
			createdAt,
			updatedAt,
		}),
	);
	const legacyVerdict = {
		eventId: "legacy-verdict",
		event: "verdict_issued",
		timestamp: "2026-01-01T00:01:00.000Z",
		slug,
		verdictReceipt: {
			receiptId: "legacy-receipt",
			status: { disposition: "conclusive" },
			evidence: ["legacy verdict"],
			caveats: [],
			evaluator: "mission-agent",
			issuedAt: "2026-01-01T00:01:00.000Z",
		},
	};
	await Bun.write(paths.ledgerPath, `${JSON.stringify(legacyVerdict)}\n`);
	return paths;
}

async function interruptRetirementMidMove(root: string): Promise<void> {
	const paths = getAutoresearchPaths(root, TEST_SESSION_ID);
	const rename = fs.rename;
	let missionMoved = false;
	const probe = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
		if (String(from) === paths.missionPath && String(to).includes(paths.retiredRoot)) {
			missionMoved = true;
		}
		if (missionMoved && String(from) === paths.ledgerPath) {
			throw Object.assign(new Error("simulated interrupted retirement"), { code: "EACCES" });
		}
		await rename(from, to);
	});
	try {
		await expect(autoresearchClear(root)).rejects.toThrow("simulated interrupted retirement");
	} finally {
		probe.mockRestore();
	}
	expect(missionMoved).toBe(true);
	expect(await Bun.file(path.join(paths.dir, ".retirement.json")).exists()).toBe(true);
}

const HANDBOFF_SPEC = `# Optimize the tokenizer hot path

## Metadata
- Interview ID: tokenizer-mission
- Type: brownfield

autoresearch-mode: mixed

## Goal
Improve the tokenizer hot path without changing the public API.

## Constraints
- No public API change
- Memory under 512 MB

## Assumptions
- The tokenizer input corpus is representative of production usage.

## Deliverables
- Benchmark report
- Patch series
`;

describe("autoresearch session layout", () => {
	it("resolves every autoresearch path under .gjc/_session-{id}/", () => {
		const root = "/repo";
		const sessionDir = sessionAutoresearchDir(root, TEST_SESSION_ID);
		expect(sessionDir).toBe(path.join(root, ".gjc", `_session-${TEST_SESSION_ID}`, "autoresearch"));
		expect(sessionAutoresearchRunsDir(root, TEST_SESSION_ID)).toBe(path.join(sessionDir, "runs"));
		expect(autoresearchRlmArtifactRoot(root, TEST_SESSION_ID, "run-1")).toBe(path.join(sessionDir, "runs", "run-1"));

		const paths = getAutoresearchPaths(root, TEST_SESSION_ID);
		for (const candidate of [paths.dir, paths.missionPath, paths.ledgerPath]) {
			const relative = path.relative(path.join(root, ".gjc", `_session-${TEST_SESSION_ID}`), candidate);
			expect(relative.startsWith("..")).toBe(false);
			expect(path.isAbsolute(relative)).toBe(false);
		}
		expect(paths.missionPath).toBe(path.join(sessionDir, "mission.json"));
		expect(paths.ledgerPath).toBe(path.join(sessionDir, "ledger.jsonl"));
	});

	it("persists session missions and run events without changing legacy stores", async () => {
		const sandbox = await tempDir();
		const root = path.join(sandbox, "project");
		const home = path.join(sandbox, "home");
		const legacyStores = [root, home].map(dir => path.join(dir, ".gjc", "autoresearch"));
		for (const dir of legacyStores) {
			await Bun.write(path.join(dir, "mission.json"), "legacy mission sentinel\n");
			await Bun.write(path.join(dir, "ledger.jsonl"), "legacy ledger sentinel\n");
		}
		// A fresh process isolates HOME and config resolution from this runner.
		const child = Bun.spawn({
			cmd: [
				process.execPath,
				"--eval",
				`
				const { autoresearchWrite, autoresearchLogRun } = require(process.argv[1]);
				const cwd = process.cwd();
				for (const sessionId of ["left", "right"]) {
					await autoresearchWrite({ cwd, sessionId, mode: "web", slug: sessionId, objective: sessionId });
				}
				await autoresearchLogRun({ cwd, sessionId: "left", runId: "baseline", status: "keep", description: "measured", metric: 42 });
				`,
				path.resolve(import.meta.dir, "../../src/gjc-runtime/autoresearch-runtime.ts"),
			],
			cwd: root,
			env: {
				...process.env,
				HOME: home,
				USERPROFILE: home,
				XDG_CONFIG_HOME: path.join(home, ".config"),
				GJC_CONFIG_DIR: path.join(home, ".config", "gjc"),
				GJC_CODING_AGENT_DIR: path.join(home, ".gjc"),
			},
			stdout: "pipe",
			stderr: "pipe",
			timeout: 10_000,
			killSignal: "SIGKILL",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect({ stdout, stderr, exitCode }).toEqual({ stdout: "", stderr: "", exitCode: 0 });
		for (const sessionId of ["left", "right"]) {
			// Literal paths observe persistence independently of the producer's path helper.
			const dir = path.join(root, ".gjc", `_session-${sessionId}`, "autoresearch");
			expect(await Bun.file(path.join(dir, "mission.json")).json()).toMatchObject({
				objective: sessionId,
				slug: sessionId,
				mode: "web",
			});
			const ledger = (await Bun.file(path.join(dir, "ledger.jsonl")).text())
				.trim()
				.split("\n")
				.map(line => JSON.parse(line) as { event: string; metric?: number });
			expect(ledger.map(row => row.event)).toEqual(
				sessionId === "left" ? ["mission_created", "run_logged"] : ["mission_created"],
			);
			if (sessionId === "left") expect(ledger[1].metric).toBe(42);
		}
		for (const dir of legacyStores) {
			expect((await fs.readdir(dir, { recursive: true })).sort()).toEqual(["ledger.jsonl", "mission.json"]);
			expect(await Bun.file(path.join(dir, "mission.json")).text()).toBe("legacy mission sentinel\n");
			expect(await Bun.file(path.join(dir, "ledger.jsonl")).text()).toBe("legacy ledger sentinel\n");
		}
	}, 20_000);
});

describe("autoresearch mission write boundary (AC-16)", () => {
	it("rejects a missing mode", async () => {
		const root = await tempDir();
		const result = await autoresearchWrite({
			...baseMission(root),
			mode: undefined as unknown as AutoresearchMode,
		}).catch((error: unknown) => error);
		expect(result).toBeInstanceOf(Error);
		expect((result as Error).message).toContain("must be one of web, mixed, or data");
		expect((result as Error).message).toContain("never inferred");
	});

	it("rejects an invalid mode value", async () => {
		const root = await tempDir();
		const result = await autoresearchWrite({
			...baseMission(root),
			mode: "bogus" as AutoresearchMode,
		}).catch((error: unknown) => error);
		expect(result).toBeInstanceOf(Error);
		expect((result as Error).message).toContain("must be one of web, mixed, or data");
	});

	it("rejects a missing mode even when a data file is present (mode is never inferred)", async () => {
		const root = await tempDir();
		// A data file at the exact session root a mode would have been inferred
		// from, if the runtime inferred modes — it must not.
		await fs.mkdir(path.join(root, ".gjc", `_session-${TEST_SESSION_ID}`, "autoresearch"), {
			recursive: true,
		});
		await fs.writeFile(
			path.join(root, ".gjc", `_session-${TEST_SESSION_ID}`, "autoresearch", "DATA.md"),
			"# dataset\n",
			"utf-8",
		);
		const result = await autoresearchWrite({
			...baseMission(root),
			mode: undefined as unknown as AutoresearchMode,
		}).catch((error: unknown) => error);
		expect(result).toBeInstanceOf(Error);
		expect((result as Error).message).toContain("must be one of web, mixed, or data");
		expect((result as Error).message).toContain("never inferred");
	});

	it("persists an explicit mode on the mission artifact", async () => {
		const root = await tempDir();
		const receipt = await autoresearchWrite(baseMission(root, { mode: "data" }));
		expect(receipt.ok).toBe(true);
		expect(receipt.mission.mode).toBe("data");
		const readBack = await autoresearchRead(root, TEST_SESSION_ID);
		expect(readBack.mission?.mode).toBe("data");
	});
});

describe("autoresearch ledger", () => {
	it("appends events in order with the expected kinds", async () => {
		const root = await tempDir();
		await autoresearchWrite(baseMission(root)); // mission_created
		await autoresearchWrite(baseMission(root, { mode: "data" })); // mode_set
		await autoresearchLogRun({
			cwd: root,
			runId: "run-1",
			status: "keep",
			description: "first baseline",
			metric: 42,
			slug: "tokenizer-mission",
		}); // run_logged
		await autoresearchRecordCritic({
			cwd: root,
			status: { verdict: "OKAY", pass: true },
			evidence: ["critic read the report"],
			caveats: [],
			evaluator: "critic-agent",
			slug: "tokenizer-mission",
		}); // critic_recorded
		await autoresearchIssueVerdict({
			cwd: root,
			status: { verdict: "best_effort", confidence: 0.8 },
			evidence: ["benchmark improved 12%"],
			caveats: ["single machine only"],
			evaluator: "mission-agent",
			slug: "tokenizer-mission",
		}); // verdict_issued
		const cleared = await autoresearchClear(root); // mission_cleared

		// `clear` retires the ledger with the mission, so the full ordered trail
		// lives in the retired copy rather than the live (now empty) one.
		const retired = await Bun.file(path.join(cleared.retiredTo!, "ledger.jsonl")).text();
		const ledger = retired
			.split("\n")
			.filter(line => line.trim() !== "")
			.map(line => JSON.parse(line) as { event: string; eventId: string; timestamp: string });
		expect(ledger.map(event => event.event)).toEqual([
			"mission_created",
			"mode_set",
			"run_logged",
			"critic_recorded",
			"verdict_issued",
			"mission_cleared",
		]);
		expect(new Set(ledger.map(event => event.event))).toEqual(new Set(AUTORESEARCH_LEDGER_EVENT_KINDS));
		for (const event of ledger) {
			expect(typeof event.eventId).toBe("string");
			expect(event.eventId.length).toBeGreaterThan(0);
			expect(typeof event.timestamp).toBe("string");
		}
	});

	it("emits mission_created on create and mode_set only on a mode change", async () => {
		const root = await tempDir();
		const created = await autoresearchWrite(baseMission(root));
		expect(created.ledgerEvent?.event).toBe("mission_created");
		expect(created.ledgerEvent?.mode).toBe("web");

		const changed = await autoresearchWrite(baseMission(root, { mode: "mixed" }));
		expect(changed.ledgerEvent?.event).toBe("mode_set");
		expect(changed.ledgerEvent?.mode).toBe("mixed");
		expect(changed.ledgerEvent?.previousMode).toBe("web");

		const unchanged = await autoresearchWrite(baseMission(root, { mode: "mixed" }));
		expect(unchanged.ledgerEvent).toBeUndefined();
	});

	it("clear retires the mission and leaves the successor ledger empty", async () => {
		const root = await tempDir();
		await autoresearchWrite(baseMission(root));
		const clear = await autoresearchClear(root);
		expect(clear.cleared).toBe(true);
		expect(clear.ledgerEvent?.event).toBe("mission_cleared");
		expect(clear.ledgerEvent).toBeDefined();
		const readBack = await autoresearchRead(root, TEST_SESSION_ID);
		expect(readBack.exists).toBe(false);
		// The outgoing ledger is retired with the mission, so a successor starts
		// from genuinely empty state rather than inheriting prior events.
		expect(readBack.ledger).toEqual([]);
	});

	it("retires the outgoing ledger complete with its own mission_cleared row", async () => {
		const root = await tempDir();
		await autoresearchWrite(baseMission(root));
		const clear = await autoresearchClear(root);

		expect(clear.retiredTo).toBeDefined();
		const retiredLedger = await Bun.file(path.join(clear.retiredTo!, "ledger.jsonl")).text();
		const kinds = retiredLedger
			.split("\n")
			.filter(line => line.trim() !== "")
			.map(line => (JSON.parse(line) as { event: string }).event);
		// The audit trail is preserved, not erased: it ends with its own clear.
		expect(kinds).toEqual(["mission_created", "mission_cleared"]);
		expect(await Bun.file(path.join(clear.retiredTo!, "mission.json")).exists()).toBe(true);
	});

	it("a successor mission cannot inherit the retired mission's verdict", async () => {
		const root = await tempDir();
		await autoresearchWrite(baseMission(root));
		await autoresearchIssueVerdict({
			cwd: root,
			sessionId: TEST_SESSION_ID,
			status: { state: "supported" },
			evidence: ["prior-mission evidence"],
			caveats: [],
			evaluator: "mission-agent",
		});
		await autoresearchClear(root);

		// Fresh mission in the SAME session must not see the prior verdict.
		await autoresearchWrite({ ...baseMission(root), slug: "successor-mission" });
		const successor = await autoresearchRead(root, TEST_SESSION_ID);
		expect(successor.mission?.slug).toBe("successor-mission");
		expect(successor.ledger.map(event => event.event)).toEqual(["mission_created"]);
		expect(JSON.stringify(successor.ledger)).not.toContain("prior-mission evidence");
	});

	it("does not attach an earlier mission's critic to a successor verdict", async () => {
		const root = await tempDir();
		const firstMission = baseMission(root);
		await autoresearchWrite(firstMission);
		await autoresearchRecordCritic({
			cwd: root,
			sessionId: TEST_SESSION_ID,
			status: { disposition: "conclusive" },
			evidence: ["critic evidence from the previous mission"],
			caveats: [],
			evaluator: "previous-critic",
			slug: firstMission.slug,
		});

		await autoresearchWrite({
			...firstMission,
			objective: "Investigate a separate follow-up question",
			slug: "successor-mission",
		});
		const verdict = await autoresearchIssueVerdict({
			cwd: root,
			sessionId: TEST_SESSION_ID,
			status: { disposition: "conclusive" },
			evidence: ["successor evidence"],
			caveats: [],
			evaluator: "successor-agent",
		});

		expect(verdict.criticReceipt).toBeUndefined();
		expect((await autoresearchRead(root, TEST_SESSION_ID)).mission?.slug).toBe("successor-mission");
	});

	it("keeps a critic receipt associated across a same-mission rewrite", async () => {
		const root = await tempDir();
		const initial = await autoresearchWrite(baseMission(root));
		const critic = await autoresearchRecordCritic({
			cwd: root,
			sessionId: TEST_SESSION_ID,
			status: { disposition: "conclusive" },
			evidence: ["critic evidence for this mission"],
			caveats: [],
			evaluator: "mission-critic",
		});
		await Bun.sleep(5);
		await autoresearchWrite(baseMission(root, { assumptions: ["Use the production-like corpus"] }));
		const rewritten = await autoresearchRead(root, TEST_SESSION_ID);
		expect(rewritten.mission?.createdAt).toBe(initial.mission.createdAt);
		expect(rewritten.mission?.updatedAt).not.toBe(initial.mission.updatedAt);

		const verdict = await autoresearchIssueVerdict({
			cwd: root,
			sessionId: TEST_SESSION_ID,
			status: { disposition: "conclusive" },
			evidence: ["mission evidence"],
			caveats: [],
			evaluator: "mission-agent",
		});
		expect(verdict.criticReceipt).toEqual(critic);
	});

	it("retires a conclusive mission after its same-mission artifact is rewritten", async () => {
		const root = await tempDir();
		const initial = await autoresearchWrite(baseMission(root));
		await Bun.sleep(5);
		await autoresearchWrite(baseMission(root));
		const rewritten = await autoresearchRead(root, TEST_SESSION_ID);
		expect(rewritten.mission?.createdAt).toBe(initial.mission.createdAt);
		expect(rewritten.mission?.updatedAt).not.toBe(initial.mission.updatedAt);
		await autoresearchIssueVerdict({
			cwd: root,
			sessionId: TEST_SESSION_ID,
			status: { disposition: "conclusive" },
			evidence: ["mission completed"],
			caveats: [],
			evaluator: "mission-agent",
		});

		const retired = await autoresearchRetireConclusiveMissionAfterHandoff(root, TEST_SESSION_ID);
		expect(retired?.cleared).toBe(true);
		expect((await autoresearchRead(root, TEST_SESSION_ID)).exists).toBe(false);
	});

	it("does not retire an inconclusive mission after a handoff", async () => {
		const root = await tempDir();
		await autoresearchWrite(baseMission(root));
		await autoresearchIssueVerdict({
			cwd: root,
			sessionId: TEST_SESSION_ID,
			status: { disposition: "inconclusive" },
			evidence: ["follow-up remains"],
			caveats: [],
			evaluator: "mission-agent",
		});

		const retired = await autoresearchRetireConclusiveMissionAfterHandoff(root, TEST_SESSION_ID);
		const current = await autoresearchRead(root, TEST_SESSION_ID);

		expect(retired).toBeUndefined();
		expect(current.exists).toBe(true);
		expect(current.mission?.slug).toBe("tokenizer-mission");
		expect(await Bun.file(current.paths.missionPath).exists()).toBe(true);
	});

	it("marks an inconclusive verdict as issued for post-verdict handoff enforcement", async () => {
		const root = await tempDir();
		await autoresearchWrite(baseMission(root));
		expect((await readAutoresearchHandoffState(root, TEST_SESSION_ID)).verdictIssued).toBe(false);
		await autoresearchIssueVerdict({
			cwd: root,
			sessionId: TEST_SESSION_ID,
			status: { disposition: "inconclusive" },
			evidence: ["follow-up remains"],
			caveats: [],
			evaluator: "mission-agent",
		});
		const state = await readAutoresearchHandoffState(root, TEST_SESSION_ID);
		expect(state.conclusive).toBe(false);
		expect(state.verdictIssued).toBe(true);
	});

	it("clear on a session with no mission is a safe no-op and creates no retired dir", async () => {
		const root = await tempDir();
		const clear = await autoresearchClear(root);
		expect(clear.cleared).toBe(false);
		expect(clear.retiredTo).toBeUndefined();
		expect(await Bun.file(getAutoresearchPaths(root, TEST_SESSION_ID).retiredRoot).exists()).toBe(false);
	});

	it("refuses a changed mission snapshot before appending or retiring any artifacts", async () => {
		const root = await tempDir();
		const { mission } = await autoresearchWrite(baseMission(root));
		const paths = getAutoresearchPaths(root, TEST_SESSION_ID);
		const changedMission = { ...mission, objective: "A different objective in the same millisecond" };
		await Bun.write(paths.missionPath, JSON.stringify(changedMission));
		const ledgerBefore = await Bun.file(paths.ledgerPath).text();
		await expect(autoresearchClear(root, TEST_SESSION_ID, mission)).rejects.toThrow("modified during handoff");
		expect((await autoresearchRead(root)).mission).toEqual(changedMission);
		expect(await Bun.file(paths.ledgerPath).text()).toBe(ledgerBefore);
		expect(await fs.readdir(paths.dir)).not.toContain("retired");
	});

	it("keeps the mission writer excluded throughout artifact retirement", async () => {
		const root = await tempDir();
		await autoresearchWrite(baseMission(root));
		const paths = getAutoresearchPaths(root, TEST_SESSION_ID);
		const rename = fs.rename;
		let checked = false;
		const probe = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
			if (String(from) === paths.missionPath) {
				checked = true;
				await expect(
					withWorkflowStateLock(
						paths.missionPath,
						async () => {
							throw new Error("successor writer entered during retirement");
						},
						{ cwd: root, lock: { retries: 1 } },
					),
				).rejects.toBeInstanceOf(FileLockAcquireError);
			}
			await rename(from, to);
		});
		try {
			expect((await autoresearchClear(root)).cleared).toBe(true);
			expect(checked).toBe(true);
		} finally {
			probe.mockRestore();
		}
		await autoresearchWrite(baseMission(root, { slug: "successor" }));
		expect((await autoresearchRead(root)).mission?.slug).toBe("successor");
	});

	it("two clears in one session retire to distinct directories", async () => {
		const root = await tempDir();
		await autoresearchWrite(baseMission(root));
		const first = await autoresearchClear(root);
		await autoresearchWrite({ ...baseMission(root), slug: "second-mission" });
		const second = await autoresearchClear(root);

		expect(first.retiredTo).toBeDefined();
		expect(second.retiredTo).toBeDefined();
		expect(second.retiredTo).not.toBe(first.retiredTo);
		expect(await Bun.file(path.join(first.retiredTo!, "mission.json")).exists()).toBe(true);
		expect(await Bun.file(path.join(second.retiredTo!, "mission.json")).exists()).toBe(true);
	});

	it("recovers from partially-interrupted retirement when mission.json is already moved", async () => {
		const root = await tempDir();
		await autoresearchWrite(baseMission(root));
		const paths = getAutoresearchPaths(root, TEST_SESSION_ID);

		// Log a run to create runs.jsonl, simulating a session with run history.
		await autoresearchLogRun({
			cwd: root,
			runId: "run-1",
			status: "keep",
			description: "test run",
			sessionId: TEST_SESSION_ID,
		});

		// Manually simulate a partial retirement: move mission.json and ledger.jsonl,
		// but leave runs.jsonl behind (simulating an interrupted move).
		await fs.mkdir(paths.retiredRoot, { recursive: true });
		const recoveryDir = path.join(paths.retiredRoot, "partial.recovery");
		await fs.mkdir(recoveryDir);
		await fs.rename(path.join(paths.dir, "mission.json"), path.join(recoveryDir, "mission.json"));
		await fs.rename(path.join(paths.dir, "ledger.jsonl"), path.join(recoveryDir, "ledger.jsonl"));
		// runs.jsonl remains in the live directory, simulating interruption.

		// Now call clear again. It should detect remaining artifacts and retire them.
		const recovery = await autoresearchClear(root);
		expect(recovery.cleared).toBe(true); // Should succeed despite mission.json being missing
		expect(recovery.retiredTo).toBeDefined();
		// runs.jsonl should now be in a recovery directory
		expect(await Bun.file(path.join(recovery.retiredTo!, "runs.jsonl")).exists()).toBe(true);
		// Live directory should be clean
		expect(await Bun.file(path.join(paths.dir, "runs.jsonl")).exists()).toBe(false);
	});

	it("does not auto-retire a base-era stale verdict after an A->B->A slug history", async () => {
		const root = await tempDir();
		const paths = getAutoresearchPaths(root, TEST_SESSION_ID);
		await fs.mkdir(paths.dir, { recursive: true });
		const createdAt = "2026-01-01T00:00:00.000Z";
		// Base-era writes preserved createdAt across slug changes, so after A->B->A
		// the mission still has its original createdAt while the old A verdict remains.
		await Bun.write(
			paths.missionPath,
			JSON.stringify({
				objective: "Legacy A mission",
				mode: "web",
				deliverables: [],
				constraints: [],
				assumptions: [],
				slug: "tokenizer-mission",
				intake: "cold",
				createdAt,
				updatedAt: "2026-01-01T00:03:00.000Z",
			}),
		);
		const legacyLedger = [
			{
				eventId: "legacy-created",
				event: "mission_created",
				timestamp: createdAt,
				slug: "tokenizer-mission",
				mode: "web",
				objective: "Legacy A mission",
			},
			{
				eventId: "legacy-verdict",
				event: "verdict_issued",
				timestamp: "2026-01-01T00:01:00.000Z",
				slug: "tokenizer-mission",
				verdictReceipt: {
					receiptId: "legacy-receipt",
					status: { disposition: "conclusive" },
					evidence: ["stale legacy verdict"],
					caveats: [],
					evaluator: "mission-agent",
					issuedAt: "2026-01-01T00:01:00.000Z",
				},
			},
		];
		await Bun.write(paths.ledgerPath, `${legacyLedger.map(row => JSON.stringify(row)).join("\n")}\n`);

		await expect(autoresearchRetireConclusiveMissionAfterHandoff(root, TEST_SESSION_ID)).rejects.toThrow(
			/gjc autoresearch clear/,
		);
		expect((await autoresearchRead(root, TEST_SESSION_ID)).exists).toBe(true);

		// Successor intake is refused until the ambiguous legacy working set is explicitly cleared.
		await expect(autoresearchWrite(baseMission(root))).rejects.toThrow(/gjc autoresearch clear/);
		expect((await autoresearchRead(root, TEST_SESSION_ID)).exists).toBe(true);

		const cleared = await autoresearchClear(root, TEST_SESSION_ID);
		expect(cleared.cleared).toBe(true);
		expect((await autoresearchRead(root, TEST_SESSION_ID)).exists).toBe(false);

		// A fresh head rewrite assigns its own generation rather than adopting the stale verdict.
		const rewritten = await autoresearchWrite(baseMission(root));
		expect(rewritten.mission.missionId).toBeDefined();
		expect(await autoresearchRetireConclusiveMissionAfterHandoff(root, TEST_SESSION_ID)).toBeUndefined();
		expect((await autoresearchRead(root, TEST_SESSION_ID)).exists).toBe(true);
	});

	it("assigns and persists a generation ID before issuing a verdict for a legacy mission", async () => {
		const root = await tempDir();
		const paths = getAutoresearchPaths(root, TEST_SESSION_ID);
		await fs.mkdir(paths.dir, { recursive: true });
		const createdAt = "2026-01-01T00:00:00.000Z";
		await Bun.write(
			paths.missionPath,
			JSON.stringify({
				objective: "Legacy mission",
				mode: "web",
				deliverables: [],
				constraints: [],
				assumptions: [],
				slug: "tokenizer-mission",
				intake: "cold",
				createdAt,
				updatedAt: "2026-01-01T00:03:00.000Z",
			}),
		);
		const legacyLedger: AutoresearchLedgerEvent[] = [
			{
				eventId: "legacy-created",
				event: "mission_created",
				timestamp: createdAt,
				slug: "tokenizer-mission",
				mode: "web",
				objective: "Legacy mission",
			},
			{
				eventId: "legacy-verdict",
				event: "verdict_issued",
				timestamp: "2026-01-01T00:01:00.000Z",
				slug: "tokenizer-mission",
				verdictReceipt: {
					receiptId: "legacy-receipt",
					status: { disposition: "conclusive" },
					evidence: ["stale legacy verdict"],
					caveats: [],
					evaluator: "mission-agent",
					issuedAt: "2026-01-01T00:01:00.000Z",
				},
			},
		];
		await Bun.write(paths.ledgerPath, `${legacyLedger.map(row => JSON.stringify(row)).join("\n")}\n`);

		// Resuming via read preserves the legacy mission's missing identity and keeps
		// historical untagged verdicts unassociated; the ambiguous handoff surfaces cleanup failure.
		expect((await autoresearchRead(root, TEST_SESSION_ID)).mission?.missionId).toBeUndefined();
		await expect(autoresearchRetireConclusiveMissionAfterHandoff(root, TEST_SESSION_ID)).rejects.toThrow(
			/gjc autoresearch clear/,
		);

		const inconclusive = await autoresearchIssueVerdict({
			cwd: root,
			sessionId: TEST_SESSION_ID,
			status: { disposition: "inconclusive" },
			evidence: ["follow-up remains"],
			caveats: [],
			evaluator: "mission-agent",
		});
		const upgraded = await autoresearchRead(root, TEST_SESSION_ID);
		const generationId = upgraded.mission?.missionId;
		expect(generationId).toBeDefined();
		expect(inconclusive.missionId).toBe(generationId);
		expect(upgraded.ledger.slice(0, 2)).toEqual(legacyLedger);
		expect(upgraded.ledger[upgraded.ledger.length - 1]).toMatchObject({
			event: "verdict_issued",
			missionId: generationId,
			verdictReceipt: { missionId: generationId },
		});
		// The newly issued inconclusive verdict does not adopt the stale legacy one.
		expect(await autoresearchRetireConclusiveMissionAfterHandoff(root, TEST_SESSION_ID)).toBeUndefined();

		const conclusive = await autoresearchIssueVerdict({
			cwd: root,
			sessionId: TEST_SESSION_ID,
			status: { disposition: "conclusive" },
			evidence: ["mission completed"],
			caveats: [],
			evaluator: "mission-agent",
		});
		expect(conclusive.missionId).toBe(generationId);
		const retired = await autoresearchRetireConclusiveMissionAfterHandoff(root, TEST_SESSION_ID);
		expect(retired?.cleared).toBe(true);
		expect((await autoresearchRead(root, TEST_SESSION_ID)).exists).toBe(false);
	});

	it("blocks successor intake after an unidentifiable legacy conclusive verdict until explicit clear", async () => {
		const root = await tempDir();
		const paths = getAutoresearchPaths(root, TEST_SESSION_ID);
		await fs.mkdir(paths.dir, { recursive: true });
		const createdAt = "2026-01-01T00:00:00.000Z";
		await Bun.write(
			paths.missionPath,
			JSON.stringify({
				objective: "Legacy mission",
				mode: "web",
				deliverables: [],
				constraints: [],
				assumptions: [],
				slug: "tokenizer-mission",
				intake: "cold",
				createdAt,
				updatedAt: "2026-01-01T00:03:00.000Z",
			}),
		);
		const legacyLedger = [
			{
				eventId: "legacy-created",
				event: "mission_created",
				timestamp: createdAt,
				slug: "tokenizer-mission",
				mode: "web",
				objective: "Legacy mission",
			},
			{
				eventId: "legacy-verdict",
				event: "verdict_issued",
				timestamp: "2026-01-01T00:01:00.000Z",
				slug: "tokenizer-mission",
				verdictReceipt: {
					receiptId: "legacy-receipt",
					status: { disposition: "conclusive" },
					evidence: ["legacy conclusive verdict"],
					caveats: [],
					evaluator: "mission-agent",
					issuedAt: "2026-01-01T00:01:00.000Z",
				},
			},
		];
		await Bun.write(paths.ledgerPath, `${legacyLedger.map(row => JSON.stringify(row)).join("\n")}\n`);
		const legacyStore = await autoresearchRunsStore(root, TEST_SESSION_ID);
		await legacyStore.saveConfig(legacyStore.config!);
		await legacyStore.startRun({ command: "legacy run" });
		expect(legacyStore.runs).toHaveLength(1);

		await expect(autoresearchWrite({ ...baseMission(root), slug: "successor-mission" })).rejects.toThrow(
			/gjc autoresearch clear/,
		);
		const specPath = await writeSpec(root, HANDBOFF_SPEC);
		await expect(autoresearchIntake({ cwd: root, sessionId: TEST_SESSION_ID, specPath })).rejects.toThrow(
			/gjc autoresearch clear/,
		);
		expect((await autoresearchRead(root, TEST_SESSION_ID)).mission?.slug).toBe("tokenizer-mission");
		expect(await Bun.file(path.join(paths.dir, "runs.jsonl")).exists()).toBe(true);

		const cleared = await autoresearchClear(root, TEST_SESSION_ID);
		expect(cleared.cleared).toBe(true);
		const successor = await autoresearchWrite({ ...baseMission(root), slug: "successor-mission" });
		expect(successor.mission.slug).toBe("successor-mission");
		const successorStore = await autoresearchRunsStore(root, TEST_SESSION_ID);
		expect(successorStore.runs).toEqual([]);
		expect(successorStore.config?.name).toBe("successor-mission");
	});

	it("treats a slugless legacy conclusive receipt as ambiguous until explicit clear", async () => {
		const root = await tempDir();
		const paths = getAutoresearchPaths(root, TEST_SESSION_ID);
		await fs.mkdir(paths.dir, { recursive: true });
		const createdAt = "2026-01-01T00:00:00.000Z";
		await Bun.write(
			paths.missionPath,
			JSON.stringify({
				objective: "Legacy mission",
				mode: "web",
				deliverables: [],
				constraints: [],
				assumptions: [],
				slug: "tokenizer-mission",
				intake: "cold",
				createdAt,
				updatedAt: "2026-01-01T00:03:00.000Z",
			}),
		);
		const legacyLedger = [
			{
				eventId: "legacy-created",
				event: "mission_created",
				timestamp: createdAt,
				slug: "tokenizer-mission",
				mode: "web",
				objective: "Legacy mission",
			},
			{
				eventId: "legacy-verdict-without-slug",
				event: "verdict_issued",
				timestamp: "2026-01-01T00:01:00.000Z",
				verdictReceipt: {
					receiptId: "legacy-receipt",
					status: { disposition: "conclusive" },
					evidence: ["legacy conclusive verdict"],
					caveats: [],
					evaluator: "mission-agent",
					issuedAt: "2026-01-01T00:01:00.000Z",
				},
			},
		];
		await Bun.write(paths.ledgerPath, `${legacyLedger.map(row => JSON.stringify(row)).join("\n")}\n`);

		await expect(autoresearchWrite({ ...baseMission(root), slug: "successor-mission" })).rejects.toThrow(
			/gjc autoresearch clear/,
		);
		const specPath = await writeSpec(
			root,
			HANDBOFF_SPEC.replace("Interview ID: tokenizer-mission", "Interview ID: successor-mission"),
		);
		await expect(autoresearchIntake({ cwd: root, sessionId: TEST_SESSION_ID, specPath })).rejects.toThrow(
			/gjc autoresearch clear/,
		);
		await expect(autoresearchRetireConclusiveMissionAfterHandoff(root, TEST_SESSION_ID)).rejects.toThrow(
			/gjc autoresearch clear/,
		);
		expect((await autoresearchRead(root, TEST_SESSION_ID)).mission?.slug).toBe("tokenizer-mission");
		const handoffState = await readAutoresearchHandoffState(root, TEST_SESSION_ID);
		expect(handoffState.missionExists).toBe(true);
		expect(handoffState.conclusive).toBe(false);
		expect(handoffState.ambiguousLegacyConclusive).toBe(true);
		expect(handoffState.selection).toBeUndefined();

		const cleared = await autoresearchClear(root, TEST_SESSION_ID);
		expect(cleared.cleared).toBe(true);
		const successor = await autoresearchWrite({ ...baseMission(root), slug: "successor-mission" });
		expect(successor.mission.slug).toBe("successor-mission");
	});

	it("rejects a handoff choice captured for a previous mission generation", async () => {
		const root = await tempDir();
		const first = await autoresearchWrite(baseMission(root));
		await autoresearchWrite(baseMission(root, { slug: "successor-mission" }));

		await expect(
			recordAutoresearchHandoffChoice({
				cwd: root,
				sessionId: TEST_SESSION_ID,
				expectedMissionId: first.mission.missionId!,
				target: "ralplan",
				executionBoundary: "plan-only",
				selectedOption: "ralplan",
			}),
		).rejects.toThrow(/mission generation changed/);
		const state = await autoresearchRead(root, TEST_SESSION_ID);
		expect(state.mission?.slug).toBe("successor-mission");
		expect(state.mission?.handoffChoice).toBeUndefined();
	});

	it("treats a fresh slugless base-era conclusive verdict as handoff-conclusive through generation upgrade", async () => {
		const root = await tempDir();
		const paths = getAutoresearchPaths(root, TEST_SESSION_ID);
		await fs.mkdir(paths.dir, { recursive: true });
		await Bun.write(
			paths.missionPath,
			JSON.stringify({
				objective: "Legacy mission",
				mode: "web",
				deliverables: [],
				constraints: [],
				assumptions: [],
				slug: "tokenizer-mission",
				intake: "cold",
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:30.000Z",
			}),
		);
		await Bun.write(
			paths.ledgerPath,
			`${JSON.stringify({
				eventId: "legacy-verdict-without-slug",
				event: "verdict_issued",
				timestamp: "2026-01-01T00:01:00.000Z",
				verdictReceipt: {
					receiptId: "legacy-receipt",
					status: { disposition: "conclusive" },
					evidence: ["legacy conclusive verdict"],
					caveats: [],
					evaluator: "mission-agent",
					issuedAt: "2026-01-01T00:01:00.000Z",
				},
			})}\n`,
		);

		const before = await readAutoresearchHandoffState(root, TEST_SESSION_ID);
		expect(before.missionId).toBeUndefined();
		expect(before.conclusive).toBe(true);
		expect(before.selection).toBeUndefined();

		const opened = await prepareAutoresearchHandoffState(root, TEST_SESSION_ID);
		expect(opened.missionId).toBeDefined();
		expect(opened.conclusive).toBe(true);
		await recordAutoresearchHandoffChoice({
			cwd: root,
			sessionId: TEST_SESSION_ID,
			expectedMissionId: opened.missionId!,
			target: "ralplan",
			executionBoundary: "plan-only",
			selectedOption: "ralplan",
		});
		const after = await readAutoresearchHandoffState(root, TEST_SESSION_ID);
		expect(after.missionId).toBe(opened.missionId);
		expect(after.conclusive).toBe(true);
		expect(after.selection).toMatchObject({ target: "ralplan", executionBoundary: "plan-only" });
	});

	it("treats a base-era conclusive verdict without mission identity as conclusive", async () => {
		const root = await tempDir();
		await writeLegacyConclusiveMission(root);
		const state = await readAutoresearchHandoffState(root, TEST_SESSION_ID);
		expect(state.missionExists).toBe(true);
		expect(state.missionId).toBeUndefined();
		expect(state.conclusive).toBe(true);
	});

	it("preserves unresolved legacy conclusive status after a critic-only generation upgrade", async () => {
		const root = await tempDir();
		await writeLegacyConclusiveMission(root);
		expect((await readAutoresearchHandoffState(root, TEST_SESSION_ID)).missionId).toBeUndefined();

		const critic = await autoresearchRecordCritic({
			cwd: root,
			sessionId: TEST_SESSION_ID,
			status: { verdict: "OKAY" },
			evidence: ["critic reviewed the legacy report"],
			caveats: [],
			evaluator: "critic-agent",
			slug: "tokenizer-mission",
		});
		expect(critic.missionId).toBeDefined();

		const state = await readAutoresearchHandoffState(root, TEST_SESSION_ID);
		expect(state.missionId).toBe(critic.missionId);
		expect(state.conclusive).toBe(true);
	});

	it("derives handoff conclusiveness only from the current mission generation", async () => {
		const root = await tempDir();
		const first = await autoresearchWrite(baseMission(root));
		await autoresearchIssueVerdict({
			cwd: root,
			sessionId: TEST_SESSION_ID,
			status: { disposition: "conclusive" },
			evidence: ["predecessor verdict"],
			caveats: [],
			evaluator: "mission-agent",
		});
		expect((await readAutoresearchHandoffState(root, TEST_SESSION_ID)).conclusive).toBe(true);

		const successor = await autoresearchWrite(baseMission(root, { slug: "successor-mission" }));
		const successorState = await readAutoresearchHandoffState(root, TEST_SESSION_ID);
		expect(successorState.missionExists).toBe(true);
		expect(successorState.missionId).toBe(successor.mission.missionId);
		expect(successorState.missionId).not.toBe(first.mission.missionId);
		expect(successorState.conclusive).toBe(false);

		await autoresearchWrite(baseMission(root));
		const recycledState = await readAutoresearchHandoffState(root, TEST_SESSION_ID);
		expect(recycledState.missionId).not.toBe(first.mission.missionId);
		expect(recycledState.conclusive).toBe(false);
	});

	it("does not retire a mission whose generation differs from the captured handoff generation", async () => {
		const root = await tempDir();
		const mission = await autoresearchWrite(baseMission(root));
		await autoresearchIssueVerdict({
			cwd: root,
			sessionId: TEST_SESSION_ID,
			status: { disposition: "conclusive" },
			evidence: ["mission completed"],
			caveats: [],
			evaluator: "mission-agent",
		});

		expect(
			await autoresearchRetireConclusiveMissionAfterHandoff(root, TEST_SESSION_ID, "other-generation"),
		).toBeUndefined();
		expect((await autoresearchRead(root, TEST_SESSION_ID)).exists).toBe(true);
		const retired = await autoresearchRetireConclusiveMissionAfterHandoff(
			root,
			TEST_SESSION_ID,
			mission.mission.missionId!,
		);
		expect(retired?.cleared).toBe(true);
		expect((await autoresearchRead(root, TEST_SESSION_ID)).exists).toBe(false);
	});

	it("does not retire a recycled slug from a previous mission generation", async () => {
		const root = await tempDir();
		await autoresearchWrite(baseMission(root));
		await autoresearchIssueVerdict({
			cwd: root,
			sessionId: TEST_SESSION_ID,
			status: { disposition: "conclusive" },
			evidence: ["old generation verdict"],
			caveats: [],
			evaluator: "mission-agent",
		});
		await autoresearchWrite(baseMission(root, { slug: "second-mission" }));
		await autoresearchWrite(baseMission(root));

		const retired = await autoresearchRetireConclusiveMissionAfterHandoff(root, TEST_SESSION_ID);
		const state = await autoresearchRead(root, TEST_SESSION_ID);

		expect(retired).toBeUndefined();
		expect(state.exists).toBe(true);
		expect(state.mission?.slug).toBe("tokenizer-mission");
	});

	it("refuses same-slug intake after a conclusive verdict until explicit clear", async () => {
		const root = await tempDir();
		const initial = await autoresearchWrite(baseMission(root));
		await autoresearchIssueVerdict({
			cwd: root,
			sessionId: TEST_SESSION_ID,
			status: { disposition: "conclusive" },
			evidence: ["mission completed"],
			caveats: [],
			evaluator: "mission-agent",
		});
		const specPath = await writeSpec(root, HANDBOFF_SPEC);
		await expect(autoresearchIntake({ cwd: root, sessionId: TEST_SESSION_ID, specPath })).rejects.toThrow(
			/gjc autoresearch clear/,
		);
		await expect(
			autoresearchWrite(baseMission(root, { objective: "Changed objective with the same slug" })),
		).rejects.toThrow(/gjc autoresearch clear/);
		const preserved = await autoresearchRead(root, TEST_SESSION_ID);
		expect(preserved.mission?.missionId).toBe(initial.mission.missionId);
		expect(preserved.mission?.objective).toBe(initial.mission.objective);

		const cleared = await autoresearchClear(root, TEST_SESSION_ID);
		expect(cleared.cleared).toBe(true);
		const successor = await autoresearchIntake({ cwd: root, sessionId: TEST_SESSION_ID, specPath });
		expect(successor.mission?.slug).toBe("tokenizer-mission");
		expect(successor.mission?.missionId).not.toBe(initial.mission.missionId);
	});

	it("rechecks the latest verdict under the retirement lock before moving artifacts", async () => {
		const root = await tempDir();
		await autoresearchWrite(baseMission(root));
		await autoresearchIssueVerdict({
			cwd: root,
			sessionId: TEST_SESSION_ID,
			status: { disposition: "conclusive" },
			evidence: ["initially conclusive"],
			caveats: [],
			evaluator: "mission-agent",
		});
		const paths = getAutoresearchPaths(root, TEST_SESSION_ID);
		let retirementPromise: Promise<AutoresearchClearReceipt | undefined> | undefined;

		await withWorkflowStateLock(
			paths.missionPath,
			async () => {
				retirementPromise = autoresearchRetireConclusiveMissionAfterHandoff(root, TEST_SESSION_ID);
				await Bun.sleep(50);
				const mission = (await Bun.file(paths.missionPath).json()) as { slug: string; missionId: string };
				const inconclusive = {
					eventId: "later-inconclusive",
					event: "verdict_issued",
					timestamp: new Date(Date.now() + 1000).toISOString(),
					slug: mission.slug,
					missionId: mission.missionId,
					verdictReceipt: {
						receiptId: "later-receipt",
						status: { disposition: "inconclusive" },
						evidence: ["newer inconclusive verdict"],
						caveats: [],
						evaluator: "mission-agent",
						issuedAt: new Date().toISOString(),
						missionId: mission.missionId,
					},
				};
				await fs.appendFile(paths.ledgerPath, `${JSON.stringify(inconclusive)}\n`, "utf-8");
			},
			{ cwd: root },
		);

		const retired = await retirementPromise!;
		expect(retired).toBeUndefined();
		const state = await autoresearchRead(root, TEST_SESSION_ID);
		expect(state.exists).toBe(true);
		expect(state.mission?.slug).toBe("tokenizer-mission");
	});

	it("recovers an interrupted retirement before successor intake and run-store reads", async () => {
		const root = await tempDir();
		await autoresearchWrite(baseMission(root));
		const oldStore = await autoresearchRunsStore(root, TEST_SESSION_ID);
		await oldStore.saveConfig(oldStore.config!);
		await autoresearchLogRun({
			cwd: root,
			runId: "old-run",
			status: "keep",
			description: "old mission run",
			metric: 5,
			sessionId: TEST_SESSION_ID,
		});

		await interruptRetirementMidMove(root);
		const paths = getAutoresearchPaths(root, TEST_SESSION_ID);
		const liveLedger = (await Bun.file(path.join(paths.dir, "ledger.jsonl")).text())
			.trim()
			.split("\n")
			.map(line => JSON.parse(line) as { event: string });
		expect(liveLedger.filter(event => event.event === "mission_cleared")).toHaveLength(1);
		expect(await Bun.file(path.join(paths.dir, "runs.jsonl")).exists()).toBe(true);

		await autoresearchWrite(baseMission(root, { slug: "successor-mission" }));
		const state = await autoresearchRead(root, TEST_SESSION_ID);
		const store = await autoresearchRunsStore(root, TEST_SESSION_ID);

		expect(state.mission?.slug).toBe("successor-mission");
		expect(state.ledger.map(event => event.event)).toEqual(["mission_created"]);
		expect(JSON.stringify(state.ledger)).not.toContain("old mission run");
		expect(store.runs).toEqual([]);
		expect(store.config?.name).toBe("successor-mission");
		expect(await Bun.file(path.join(paths.dir, ".retirement.json")).exists()).toBe(false);
	});

	it("recovers a base-era clear ledger intent before successor intake", async () => {
		const root = await tempDir();
		const initial = await autoresearchWrite(baseMission(root));
		const oldStore = await autoresearchRunsStore(root, TEST_SESSION_ID);
		await oldStore.saveConfig(oldStore.config!);
		await autoresearchLogRun({
			cwd: root,
			runId: "base-old-run",
			status: "keep",
			description: "base old mission run",
			metric: 7,
			sessionId: TEST_SESSION_ID,
		});
		const paths = getAutoresearchPaths(root, TEST_SESSION_ID);
		await fs.appendFile(
			paths.ledgerPath,
			`${JSON.stringify({
				eventId: "base-clear-intent",
				event: "mission_cleared",
				timestamp: new Date(Date.parse(initial.mission.createdAt) + 1000).toISOString(),
				slug: initial.mission.slug,
			})}\n`,
			"utf-8",
		);
		expect(await Bun.file(path.join(paths.dir, ".retirement.json")).exists()).toBe(false);
		expect(await Bun.file(paths.missionPath).exists()).toBe(true);

		const successor = await autoresearchWrite(baseMission(root, { slug: "successor-mission" }));
		expect(successor.mission.slug).toBe("successor-mission");
		const state = await autoresearchRead(root, TEST_SESSION_ID);
		expect(state.mission?.slug).toBe("successor-mission");
		expect(state.ledger.map(event => event.event)).toEqual(["mission_created"]);
		expect(JSON.stringify(state.ledger)).not.toContain("base old mission run");
		const store = await autoresearchRunsStore(root, TEST_SESSION_ID);
		expect(store.runs).toEqual([]);
		expect(store.config?.name).toBe("successor-mission");
		const retiredDirs = await fs.readdir(paths.retiredRoot);
		expect(retiredDirs).toHaveLength(1);
		expect(await Bun.file(path.join(paths.retiredRoot, retiredDirs[0]!, "mission.json")).exists()).toBe(true);
	});

	it("does not auto-retire a later same-slug rewrite after a base-era clear record", async () => {
		const root = await tempDir();
		const paths = getAutoresearchPaths(root, TEST_SESSION_ID);
		await fs.mkdir(paths.dir, { recursive: true });
		const createdAt = "2026-01-01T00:00:00.000Z";
		const writeMission = (updatedAt: string, objective: string) =>
			Bun.write(
				paths.missionPath,
				JSON.stringify({
					objective,
					mode: "web",
					deliverables: [],
					constraints: [],
					assumptions: [],
					slug: "tokenizer-mission",
					intake: "cold",
					createdAt,
					updatedAt,
				}),
			);
		await writeMission("2026-01-01T00:01:00.000Z", "Legacy mission");
		await Bun.write(
			paths.ledgerPath,
			`${JSON.stringify({
				eventId: "legacy-created",
				event: "mission_created",
				timestamp: createdAt,
				slug: "tokenizer-mission",
				mode: "web",
				objective: "Legacy mission",
			})}
${JSON.stringify({
	eventId: "base-clear-intent",
	event: "mission_cleared",
	timestamp: "2026-01-01T00:02:00.000Z",
	slug: "tokenizer-mission",
})}
`,
		);
		// A base same-slug, same-mode rewrite preserved createdAt and appended no
		// ledger event, so only updatedAt proves it happened after the clear.
		await writeMission("2026-01-01T00:03:00.000Z", "Rewritten live mission");

		const rewritten = await autoresearchWrite({
			...baseMission(root),
			objective: "Head rewrite of the live mission",
			slug: "tokenizer-mission",
		});
		expect(rewritten.mission.objective).toBe("Head rewrite of the live mission");
		const state = await autoresearchRead(root, TEST_SESSION_ID);
		expect(state.mission?.objective).toBe("Head rewrite of the live mission");
		const retiredDirs = await fs.readdir(paths.retiredRoot).catch(error => {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [] as string[];
			throw error;
		});
		expect(retiredDirs).toEqual([]);
	});

	it("requires explicit clear for ambiguous same-timestamp base-era clear state", async () => {
		const root = await tempDir();
		const paths = getAutoresearchPaths(root, TEST_SESSION_ID);
		await fs.mkdir(paths.dir, { recursive: true });
		const createdAt = "2026-01-01T00:00:00.000Z";
		await Bun.write(
			paths.missionPath,
			JSON.stringify({
				objective: "Legacy mission",
				mode: "web",
				deliverables: [],
				constraints: [],
				assumptions: [],
				slug: "tokenizer-mission",
				intake: "cold",
				createdAt,
				updatedAt: "2026-01-01T00:01:00.000Z",
			}),
		);
		await Bun.write(
			paths.ledgerPath,
			`${JSON.stringify({
				eventId: "base-clear-intent",
				event: "mission_cleared",
				timestamp: "2026-01-01T00:01:00.000Z",
				slug: "tokenizer-mission",
			})}
`,
		);

		await expect(autoresearchRunsStore(root, TEST_SESSION_ID)).rejects.toThrow(/gjc autoresearch clear/);
		expect(await Bun.file(paths.missionPath).exists()).toBe(true);

		const cleared = await autoresearchClear(root, TEST_SESSION_ID);
		expect(cleared.cleared).toBe(true);
		expect(await Bun.file(paths.missionPath).exists()).toBe(false);
	});

	it("recovers a base-era clear ledger intent before run-store reads", async () => {
		const root = await tempDir();
		const initial = await autoresearchWrite(baseMission(root));
		const oldStore = await autoresearchRunsStore(root, TEST_SESSION_ID);
		await oldStore.saveConfig(oldStore.config!);
		await autoresearchLogRun({
			cwd: root,
			runId: "base-old-run",
			status: "keep",
			description: "base old mission run",
			metric: 7,
			sessionId: TEST_SESSION_ID,
		});
		const paths = getAutoresearchPaths(root, TEST_SESSION_ID);
		await fs.appendFile(
			paths.ledgerPath,
			`${JSON.stringify({
				eventId: "base-clear-intent",
				event: "mission_cleared",
				timestamp: new Date(Date.parse(initial.mission.createdAt) + 1000).toISOString(),
				slug: initial.mission.slug,
			})}\n`,
			"utf-8",
		);

		const store = await autoresearchRunsStore(root, TEST_SESSION_ID);
		expect(store.runs).toEqual([]);
		expect(store.config).toBeNull();
		expect(await Bun.file(paths.missionPath).exists()).toBe(false);
		expect(await Bun.file(path.join(paths.dir, "runs.jsonl")).exists()).toBe(false);
		const retiredDirs = await fs.readdir(paths.retiredRoot);
		expect(retiredDirs).toHaveLength(1);
		const retiredLedger = (await Bun.file(path.join(paths.retiredRoot, retiredDirs[0]!, "ledger.jsonl")).text())
			.trim()
			.split("\n")
			.map(line => JSON.parse(line) as { event: string });
		expect(retiredLedger[retiredLedger.length - 1]?.event).toBe("mission_cleared");
	});

	it("writes the retirement marker before appending the mission_cleared ledger row", async () => {
		const root = await tempDir();
		await autoresearchWrite(baseMission(root));
		const paths = getAutoresearchPaths(root, TEST_SESSION_ID);
		const originalOpen = fs.open.bind(fs);
		let markerExistedAtLedgerAppend = false;
		const probe = vi.spyOn(fs, "open").mockImplementation((async (...args: Parameters<typeof fs.open>) => {
			if (String(args[0]) === paths.ledgerPath) {
				markerExistedAtLedgerAppend = await Bun.file(path.join(paths.dir, ".retirement.json")).exists();
				throw new Error("simulated ledger append failure after retirement intent");
			}
			return originalOpen(...args);
		}) as typeof fs.open);
		try {
			await expect(autoresearchClear(root)).rejects.toThrow("simulated ledger append failure");
		} finally {
			probe.mockRestore();
		}
		expect(markerExistedAtLedgerAppend).toBe(true);
		expect(await Bun.file(path.join(paths.dir, ".retirement.json")).exists()).toBe(true);
		expect(await Bun.file(paths.missionPath).exists()).toBe(true);

		const recovered = await autoresearchClear(root);
		expect(recovered.cleared).toBe(true);
		expect(await Bun.file(path.join(paths.dir, ".retirement.json")).exists()).toBe(false);
		expect(await Bun.file(paths.missionPath).exists()).toBe(false);
		const retiredLedger = (await Bun.file(path.join(recovered.retiredTo!, "ledger.jsonl")).text())
			.trim()
			.split("\n")
			.map(line => JSON.parse(line) as { event: string });
		expect(retiredLedger.filter(event => event.event === "mission_cleared")).toHaveLength(1);
		expect(retiredLedger[retiredLedger.length - 1]?.event).toBe("mission_cleared");
	});

	it("retains the retirement marker when recovery cannot record mission_cleared", async () => {
		const root = await tempDir();
		await autoresearchWrite(baseMission(root));
		const paths = getAutoresearchPaths(root, TEST_SESSION_ID);
		const originalOpen = fs.open.bind(fs);
		const failAppend = vi.spyOn(fs, "open").mockImplementation((async (...args: Parameters<typeof fs.open>) => {
			if (String(args[0]) === paths.ledgerPath) throw new Error("simulated ledger append failure");
			return originalOpen(...args);
		}) as typeof fs.open);
		try {
			await expect(autoresearchClear(root)).rejects.toThrow("simulated ledger append failure");
			await expect(autoresearchClear(root)).rejects.toThrow("simulated ledger append failure");
		} finally {
			failAppend.mockRestore();
		}
		const marker = await Bun.file(path.join(paths.dir, ".retirement.json")).json();
		expect(marker.slug).toBe("tokenizer-mission");
		expect(await Bun.file(paths.missionPath).exists()).toBe(true);

		const recovered = await autoresearchClear(root);
		expect(recovered.cleared).toBe(true);
		const retiredLedger = (await Bun.file(path.join(recovered.retiredTo!, "ledger.jsonl")).text())
			.trim()
			.split("\n")
			.map(line => JSON.parse(line) as { event: string });
		expect(retiredLedger.filter(event => event.event === "mission_cleared")).toHaveLength(1);
	});

	it("recovers without duplicating mission_cleared when the append already landed", async () => {
		const root = await tempDir();
		await autoresearchWrite(baseMission(root));
		await interruptRetirementMidMove(root);
		const recovered = await autoresearchClear(root);
		expect(recovered.cleared).toBe(true);
		expect(recovered.retiredTo).toBeDefined();
		const retiredLedger = (await Bun.file(path.join(recovered.retiredTo!, "ledger.jsonl")).text())
			.trim()
			.split("\n")
			.map(line => JSON.parse(line) as { event: string });
		expect(retiredLedger.filter(event => event.event === "mission_cleared")).toHaveLength(1);
	});

	it("recovers an interrupted retirement for a slug beginning with two dots", async () => {
		const root = await tempDir();
		const dottedSpec = HANDBOFF_SPEC.replace("Interview ID: tokenizer-mission", "Interview ID: ..tokenizer-mission");
		const specPath = await writeSpec(root, dottedSpec);
		const intake = await autoresearchIntake({ cwd: root, sessionId: TEST_SESSION_ID, specPath });
		expect(intake.mission?.slug).toBe("..tokenizer-mission");

		await interruptRetirementMidMove(root);
		const paths = getAutoresearchPaths(root, TEST_SESSION_ID);
		expect(await Bun.file(path.join(paths.dir, ".retirement.json")).exists()).toBe(true);

		await autoresearchWrite(baseMission(root, { slug: "successor-mission" }));
		const state = await autoresearchRead(root, TEST_SESSION_ID);
		expect(state.mission?.slug).toBe("successor-mission");
		expect(await Bun.file(path.join(paths.dir, ".retirement.json")).exists()).toBe(false);
		expect((await fs.readdir(paths.retiredRoot)).some(name => name.startsWith("..tokenizer-mission"))).toBe(true);
	});

	it("recovers an interrupted retirement before a run-store write", async () => {
		const root = await tempDir();
		await autoresearchWrite(baseMission(root));
		const store = await autoresearchRunsStore(root, TEST_SESSION_ID);
		await store.saveConfig(store.config!);
		await store.startRun({ command: "old command" });

		await interruptRetirementMidMove(root);
		const paths = getAutoresearchPaths(root, TEST_SESSION_ID);
		const started = await store.startRun({ command: "fresh command" });
		const runsOnDisk = (await Bun.file(path.join(paths.dir, "runs.jsonl")).text())
			.trim()
			.split("\n")
			.map(line => JSON.parse(line) as { command: string; runNumber: number });

		expect(started.runNumber).toBe(1);
		expect(store.runs).toHaveLength(1);
		expect(store.runs[0]?.command).toBe("fresh command");
		expect(runsOnDisk).toEqual([expect.objectContaining({ command: "fresh command", runNumber: 1 })]);
	});

	it("recovers legacy orphaned runs before run-store reads", async () => {
		const root = await tempDir();
		await autoresearchWrite(baseMission(root));
		await autoresearchLogRun({
			cwd: root,
			runId: "legacy-old-run",
			status: "keep",
			description: "legacy orphan run",
			sessionId: TEST_SESSION_ID,
		});
		const paths = getAutoresearchPaths(root, TEST_SESSION_ID);
		await fs.mkdir(paths.retiredRoot, { recursive: true });
		const partial = path.join(paths.retiredRoot, "partial.recovery");
		await fs.mkdir(partial);
		await fs.rename(path.join(paths.dir, "mission.json"), path.join(partial, "mission.json"));
		await fs.rename(path.join(paths.dir, "ledger.jsonl"), path.join(partial, "ledger.jsonl"));

		const store = await autoresearchRunsStore(root, TEST_SESSION_ID);
		expect(store.runs).toEqual([]);
		expect(await Bun.file(path.join(paths.dir, "runs.jsonl")).exists()).toBe(false);
	});

	it("persists a declared primary metric contract and feeds it to the experiment config", async () => {
		const root = await tempDir();
		await autoresearchWrite({
			...baseMission(root),
			primaryMetric: "tokens_per_second",
			metricUnit: "tok/s",
			metricDirection: "higher",
		});

		const readBack = await autoresearchRead(root, TEST_SESSION_ID);
		expect(readBack.mission?.primaryMetric).toBe("tokens_per_second");
		expect(readBack.mission?.metricUnit).toBe("tok/s");
		expect(readBack.mission?.metricDirection).toBe("higher");

		// The whole point: the declared contract must reach the experiment config
		// instead of silently defaulting to `metric` / lower-is-better.
		const store = await autoresearchRunsStore(root, TEST_SESSION_ID);
		expect(store.config?.primaryMetric).toBe("tokens_per_second");
		expect(store.config?.direction).toBe("higher");
		expect(store.config?.metricUnit).toBe("tok/s");
	});

	it("keeps the historical default when no metric is declared", async () => {
		const root = await tempDir();
		await autoresearchWrite(baseMission(root));

		const readBack = await autoresearchRead(root, TEST_SESSION_ID);
		expect(readBack.mission?.primaryMetric).toBeUndefined();
		expect(readBack.mission?.metricDirection).toBeUndefined();

		const store = await autoresearchRunsStore(root, TEST_SESSION_ID);
		expect(store.config?.primaryMetric).toBe("metric");
		expect(store.config?.direction).toBe("lower");
	});

	it("rejects an invalid metric direction at the write boundary rather than coercing it", async () => {
		const root = await tempDir();
		await expect(autoresearchWrite({ ...baseMission(root), metricDirection: "ascending" })).rejects.toThrow(
			/metric direction must be "higher" or "lower"/,
		);
		expect((await autoresearchRead(root, TEST_SESSION_ID)).exists).toBe(false);
	});

	it("parses the metric contract from a handoff spec", async () => {
		const root = await tempDir();
		const specPath = path.join(root, "spec.md");
		await fs.writeFile(
			specPath,
			[
				"# Measure decode throughput",
				"",
				"autoresearch-mode: data",
				"autoresearch-metric: decode_tokens_per_second",
				"autoresearch-metric-unit: tok/s",
				"autoresearch-metric-direction: higher",
			].join("\n"),
			"utf-8",
		);

		const receipt = await autoresearchIntake({ cwd: root, specPath });

		expect(receipt.mission.primaryMetric).toBe("decode_tokens_per_second");
		expect(receipt.mission.metricUnit).toBe("tok/s");
		expect(receipt.mission.metricDirection).toBe("higher");
	});

	it("rejects an invalid metric direction declared in a handoff spec", async () => {
		const root = await tempDir();
		const specPath = path.join(root, "spec.md");
		await fs.writeFile(
			specPath,
			["# Goal", "", "autoresearch-mode: web", "autoresearch-metric-direction: sideways"].join("\n"),
			"utf-8",
		);

		await expect(autoresearchIntake({ cwd: root, specPath })).rejects.toThrow(
			/metric direction must be "higher" or "lower"/,
		);
	});
});

describe("autoresearch verdict receipts", () => {
	it("round-trips a verdict receipt with an optional critic receipt of a distinct evaluator", async () => {
		const root = await tempDir();
		await autoresearchWrite(baseMission(root));
		const criticReceipt = await autoresearchRecordCritic({
			cwd: root,
			status: { verdict: "OKAY", pass: true },
			evidence: ["critic reviewed the report and notebook"],
			caveats: ["notebook cells not re-run"],
			evaluator: "critic-agent-42",
			slug: "tokenizer-mission",
		});
		const verdict = await autoresearchIssueVerdict({
			cwd: root,
			status: { verdict: "best_effort", terminal: false, confidence: 0.8 },
			evidence: ["benchmark improved 12%"],
			caveats: ["single machine only"],
			evaluator: "mission-agent",
			criticReceipt,
			slug: "tokenizer-mission",
		});

		expect(verdict.receiptId.length).toBeGreaterThan(0);
		expect(verdict.status).toEqual({ verdict: "best_effort", terminal: false, confidence: 0.8 });
		expect(verdict.evidence).toEqual(["benchmark improved 12%"]);
		expect(verdict.caveats).toEqual(["single machine only"]);
		expect(verdict.evaluator).toBe("mission-agent");
		expect(verdict.criticReceipt).toBeDefined();
		expect(verdict.criticReceipt!.criticId.length).toBeGreaterThan(0);
		expect(verdict.criticReceipt!.status).toEqual({ verdict: "OKAY", pass: true });
		expect(verdict.criticReceipt!.evaluator).toBe("critic-agent-42");
		expect(verdict.criticReceipt!.evaluator).not.toBe(verdict.evaluator);

		// The ledger row persists the full receipt; re-read round-trips it.
		const ledger = (await autoresearchRead(root, TEST_SESSION_ID)).ledger;
		const issued = ledger.find(event => event.event === "verdict_issued");
		expect(issued).toBeDefined();
		const persisted = issued!.verdictReceipt as AutoresearchVerdictReceiptLike;
		expect(persisted.receiptId).toBe(verdict.receiptId);
		expect(persisted.status).toEqual(verdict.status);
		expect(persisted.evidence).toEqual(verdict.evidence);
		expect(persisted.caveats).toEqual(verdict.caveats);
		expect(persisted.evaluator).toBe("mission-agent");
		expect(persisted.criticReceipt).toEqual(verdict.criticReceipt);

		const criticRecorded = ledger.find(event => event.event === "critic_recorded");
		expect(criticRecorded).toBeDefined();
		expect((criticRecorded!.criticReceipt as AutoresearchCriticReceiptLike).evaluator).toBe("critic-agent-42");
	});

	it("records a critic pass without a mission verdict (critic_recorded is its own kind)", async () => {
		const root = await tempDir();
		await autoresearchWrite(baseMission(root));
		const critic = await autoresearchRecordCritic({
			cwd: root,
			status: { verdict: "ITERATE", pass: false },
			evidence: ["report misses the cold-start numbers"],
			caveats: [],
			evaluator: "critic-agent-7",
		});
		const ledger = (await autoresearchRead(root, TEST_SESSION_ID)).ledger;
		expect(ledger.map(event => event.event)).toEqual(["mission_created", "critic_recorded"]);
		expect(critic.evaluator).toBe("critic-agent-7");
	});
});

describe("autoresearch intake (AC-14..AC-15)", () => {
	it("handoff intake via --spec writes the mission and asks zero questions", async () => {
		const root = await tempDir();
		const specPath = await writeSpec(root, HANDBOFF_SPEC);
		const result = await runNativeAutoresearchCommand(
			["--spec", specPath, "--assumption", "Limit measurements to the current runtime", "--json"],
			root,
		);
		expect(result.status).toBe(0);
		expect(result.intake).toBe("handoff");
		expect(result.missionCreated).toBe(true);
		const payload = JSON.parse(result.stdout!) as {
			intake: string;
			mission: {
				objective: string;
				mode: string;
				slug: string;
				deliverables: string[];
				constraints: string[];
				assumptions: string[];
			};
			mission_path: string;
		};
		expect(payload.intake).toBe("handoff");
		expect(payload.mission.mode).toBe("mixed");
		expect(payload.mission.slug).toBe("tokenizer-mission");
		expect(payload.mission.objective).toBe("Optimize the tokenizer hot path");
		expect(payload.mission.deliverables).toEqual(["Benchmark report", "Patch series"]);
		expect(payload.mission.constraints).toEqual(["No public API change", "Memory under 512 MB"]);
		expect(payload.mission.assumptions).toEqual([
			"The tokenizer input corpus is representative of production usage.",
			"Limit measurements to the current runtime",
		]);
		// Zero clarification questions: no clarification signal in the receipt.
		expect(JSON.stringify(payload)).not.toContain("clarification_required");

		const mission = (await autoresearchRead(root, TEST_SESSION_ID)).mission;
		expect(mission?.intake).toBe("handoff");
		expect(mission?.specPath).toBe(specPath);
		expect(mission?.handedOffAt).toBeDefined();
	});

	it("handoff intake hard-fails when the spec declares no explicit mode", async () => {
		const root = await tempDir();
		const specPath = await writeSpec(root, "# A spec without a mode declaration\n\n## Constraints\n- Nothing\n");
		const result = await runNativeAutoresearchCommand(["--spec", specPath], root);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("autoresearch-mode");
		expect(result.stderr).toContain("never inferred");
	});

	it("handoff intake accepts a bulleted mode declaration in the metadata block", async () => {
		const root = await tempDir();
		const specPath = await writeSpec(
			root,
			"# Bulleted metadata\n\n## Metadata\n- Interview ID: bulleted-mission\n- autoresearch-mode: data\n",
		);
		const result = await runNativeAutoresearchCommand(["--spec", specPath, "--json"], root);
		expect(result.status).toBe(0);
		const payload = JSON.parse(result.stdout!) as { mission: { mode: string; slug: string } };
		expect(payload.mission.mode).toBe("data");
		expect(payload.mission.slug).toBe("bulleted-mission");
	});

	it("bare invocation is cold intake and flags clarification", async () => {
		const root = await tempDir();
		const result = await runNativeAutoresearchCommand(["--json"], root);
		expect(result.status).toBe(0);
		expect(result.intake).toBe("cold");
		const payload = JSON.parse(result.stdout!) as {
			intake: string;
			clarification_required: boolean;
			next: string;
		};
		expect(payload.intake).toBe("cold");
		expect(payload.clarification_required).toBe(true);
		expect(payload.next).toContain("success criterion");
		expect(payload.next).toContain("scope");
		// No mission may exist: clarification must happen before research begins.
		expect((await autoresearchRead(root, TEST_SESSION_ID)).exists).toBe(false);
	});

	it("positional goal is cold intake and carries the goal text", async () => {
		const root = await tempDir();
		const result = await runNativeAutoresearchCommand(["Optimize the tokenizer throughput", "--json"], root);
		expect(result.status).toBe(0);
		expect(result.intake).toBe("cold");
		const payload = JSON.parse(result.stdout!) as {
			intake: string;
			goal: string;
			clarification_required: boolean;
			next: string;
		};
		expect(payload.intake).toBe("cold");
		expect(payload.goal).toBe("Optimize the tokenizer throughput");
		expect(payload.clarification_required).toBe(true);
		expect(payload.next).toContain("success criterion");
		expect((await autoresearchRead(root, TEST_SESSION_ID)).exists).toBe(false);
	});

	it("writes a clarified cold mission, reads it through the CLI, and clears it through the CLI", async () => {
		const root = await tempDir();
		const write = await runNativeAutoresearchCommand(
			[
				"write",
				"--goal",
				"Measure parser throughput",
				"--mode",
				"data",
				"--slug",
				"parser-throughput",
				"--deliverable",
				"Verdict",
				"--constraint",
				"No source edits",
				"--assumption",
				"Measure the existing parser workload as representative",
				"--assumption",
				"Treat throughput as the primary success criterion",
				"--json",
			],
			root,
		);
		expect(write.status).toBe(0);
		const written = JSON.parse(write.stdout!) as {
			mission: { slug: string; mode: string; objective: string; assumptions: string[] };
		};
		expect(written.mission.slug).toBe("parser-throughput");
		expect(written.mission.mode).toBe("data");
		expect(written.mission.objective).toBe("Measure parser throughput");
		expect(written.mission.assumptions).toEqual([
			"Measure the existing parser workload as representative",
			"Treat throughput as the primary success criterion",
		]);
		const read = await runNativeAutoresearchCommand(["read", "--json"], root);
		expect(read.status).toBe(0);
		const readPayload = JSON.parse(read.stdout!) as {
			exists: boolean;
			mission: { slug: string; assumptions: string[] };
			ledger: Array<{ event: string }>;
		};
		expect(readPayload.exists).toBe(true);
		expect(readPayload.mission.slug).toBe("parser-throughput");
		expect(readPayload.mission.assumptions).toEqual(written.mission.assumptions);
		expect(readPayload.ledger.map(entry => entry.event)).toEqual(["mission_created"]);
		const cleared = await runNativeAutoresearchCommand(["clear", "--json"], root);
		expect(cleared.status).toBe(0);
		expect(JSON.parse(cleared.stdout!)).toMatchObject({ cleared: true, ledger_event: "mission_cleared" });
		expect((await autoresearchRead(root, TEST_SESSION_ID)).exists).toBe(false);
	});

	it("rejects unsafe cold mission slugs", async () => {
		const root = await tempDir();
		const result = await runNativeAutoresearchCommand(
			["write", "--goal", "Measure parser throughput", "--mode", "data", "--slug", "!!!"],
			root,
		);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("invalid path component");
	});

	it("records run, critic, and verdict through public CLI verbs", async () => {
		const root = await tempDir();
		await runNativeAutoresearchCommand(
			["write", "--goal", "Measure parser throughput", "--mode", "data", "--slug", "parser-throughput"],
			root,
		);
		const run = await runNativeAutoresearchCommand(
			["log-run", "--run-id", "run-1", "--status", "keep", "--description", "baseline", "--metric", "42"],
			root,
		);
		expect(run.status).toBe(0);
		const activeState = JSON.parse(await fs.readFile(activeSnapshotPath(root, TEST_SESSION_ID), "utf-8")) as {
			active_skills?: Array<{ skill?: string; hud?: { chips?: Array<{ label?: string; value?: string }> } }>;
		};
		const autoresearchEntry = activeState.active_skills?.find(entry => entry.skill === "autoresearch");
		expect(autoresearchEntry?.hud?.chips).toEqual(
			expect.arrayContaining([expect.objectContaining({ label: "exp", value: "1/1" })]),
		);
		const critic = await runNativeAutoresearchCommand(
			["critic", "--status-json", '{"verdict":"OKAY"}', "--evidence", "reviewed", "--evaluator", "critic"],
			root,
		);
		expect(critic.status).toBe(0);
		const verdict = await runNativeAutoresearchCommand(
			["verdict", "--status-json", '{"verdict":"best_effort"}', "--evidence", "measured", "--evaluator", "agent"],
			root,
		);
		expect(verdict.status).toBe(0);
		const ledger = (await autoresearchRead(root, TEST_SESSION_ID)).ledger;
		expect(ledger.map(entry => entry.event)).toEqual([
			"mission_created",
			"run_logged",
			"critic_recorded",
			"verdict_issued",
		]);
		const dashboard = await autoresearchDashboardText(root, TEST_SESSION_ID);
		expect(dashboard).toContain("baseline");
		expect(dashboard).toContain("42");
		expect(
			(await Bun.file(path.join(getAutoresearchPaths(root, TEST_SESSION_ID).dir, "runs.jsonl")).text()).trim(),
		).not.toBe("");
	});

	it("rejects unknown flags", async () => {
		const root = await tempDir();
		const result = await runNativeAutoresearchCommand(["--bogus"], root);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("unknown flag");
	});

	it("retires report explicitly instead of treating it as cold intake", async () => {
		const root = await tempDir();

		const bare = await runNativeAutoresearchCommand(["report"], root);
		expect(bare.status).toBe(2);
		expect(bare.stderr).toContain('unknown verb "report"');

		const json = await runNativeAutoresearchCommand(["report", "--json"], root);
		expect(json.status).toBe(2);
		expect(json.stderr).toContain('unknown verb "report"');
		expect(json.stdout).toBeUndefined();
	});

	it("keeps the existing no-mission ledger-verb boundary observable", async () => {
		const root = await tempDir();
		const run = await runNativeAutoresearchCommand(
			["log-run", "--run-id", "run-1", "--status", "keep", "--description", "baseline"],
			root,
		);
		expect(run.status).toBe(2);
		expect(run.stderr).toContain("autoresearch run logging requires an active mission");

		// The current runtime deliberately permits a ledger-only verdict without a mission.
		// This pins the live boundary; the plan's broader no-mission wording needs a production
		// decision rather than a test-only semantic change.
		const verdict = await runNativeAutoresearchCommand(
			["verdict", "--status-json", '{"verdict":"best_effort"}', "--evidence", "measured", "--evaluator", "agent"],
			root,
		);
		expect(verdict.status).toBe(0);
		expect((await autoresearchRead(root, TEST_SESSION_ID)).ledger.map(entry => entry.event)).toEqual([
			"verdict_issued",
		]);
	});

	it("renders help without mentioning the retired report verb or touching session state", async () => {
		const root = await tempDir();
		const result = await runNativeAutoresearchCommand(["--help"], root);
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("--spec");
		expect(result.stdout).toContain("--assumption");
		expect(result.stdout).toContain("$ gjc autoresearch [--spec <path>] [--json] [goal...]");
		expect(result.stdout).not.toContain("$ gjc autoresearch [--spec <path>] [--assumption");
		expect(result.stdout).toContain("Spec intake");
		expect(result.stdout).toContain("intake --spec");
		expect(result.stdout).toContain("Cold intake");
		expect(result.stdout).not.toContain("report");
		expect((await autoresearchRead(root, TEST_SESSION_ID)).exists).toBe(false);
	});

	it("intake verb consumes a spec exactly like the bare --spec flag", async () => {
		const root = await tempDir();
		const specPath = path.join(root, "deep-interview-intake-verb.md");
		await Bun.write(
			specPath,
			"# Deep Interview Spec: Intake Verb\n\nautoresearch-mode: web\n\n## Goal\nProbe the intake verb.\n",
		);
		const result = await runNativeAutoresearchCommand(["intake", "--spec", specPath, "--json"], root);
		expect(result.status).toBe(0);
		expect(result.intake).toBe("handoff");
		const payload = JSON.parse(result.stdout ?? "") as { ok: boolean; intake: string; mission: { slug: string } };
		expect(payload.ok).toBe(true);
		expect(payload.intake).toBe("handoff");
		const receipt = await autoresearchRead(root, TEST_SESSION_ID);
		expect(receipt.exists).toBe(true);
		expect(receipt.mission?.intake).toBe("handoff");
	});

	it("rejects the ambiguous handoff verb with both disambiguation hints", async () => {
		const root = await tempDir();
		for (const args of [["handoff"], ["handoff", "--spec", "x.md"], ["handoff", "--json"]]) {
			const result = await runNativeAutoresearchCommand(args, root);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain('unknown verb "handoff"');
			expect(result.stderr).toContain("gjc autoresearch intake --spec");
			expect(result.stderr).toContain("gjc state autoresearch handoff --to");
		}
		// The rejected verb must never fall through to cold intake or create a mission.
		expect((await autoresearchRead(root, TEST_SESSION_ID)).exists).toBe(false);
	});

	it("handoff intake reads a spec, asks nothing, and still refuses to infer mode", async () => {
		const root = await tempDir();
		const specPath = path.join(root, "deep-interview-demo.md");

		// A spec with no explicit mode declaration must be rejected, even though a
		// data file sits right next to it: mode is never inferred (AC-16).
		await fs.writeFile(path.join(root, "DATA.md"), "# dataset\n", "utf-8");
		await fs.writeFile(specPath, "# Spec\n\n## Goal\n\nMeasure throughput.\n", "utf-8");
		await expect(autoresearchIntake({ cwd: root, specPath })).rejects.toThrow(/mission mode explicitly/);

		// With the mode declared, handoff intake succeeds and asks zero questions.
		await fs.writeFile(specPath, "# Spec\n\nautoresearch-mode: data\n\n## Goal\n\nMeasure throughput.\n", "utf-8");
		const receipt = await autoresearchIntake({ cwd: root, specPath });

		expect(receipt.mission.mode).toBe("data");
		expect(receipt.specPath).toBe(specPath);
		const persisted = await autoresearchRead(root, TEST_SESSION_ID);
		expect(persisted.exists).toBe(true);
		expect(persisted.mission?.mode).toBe("data");
	});

	it("handoff intake fails closed when the spec path does not exist", async () => {
		const root = await tempDir();
		await expect(autoresearchIntake({ cwd: root, specPath: path.join(root, "missing-spec.md") })).rejects.toThrow(
			/could not read spec/,
		);
	});
	it("clear receipts surface the retired artifact location", async () => {
		const root = await tempDir();
		await runNativeAutoresearchCommand(
			["write", "--goal", "Measure parser throughput", "--mode", "data", "--slug", "parser-throughput"],
			root,
		);
		const clear = await runNativeAutoresearchCommand(["clear", "--json"], root);
		expect(clear.status).toBe(0);
		const payload = JSON.parse(clear.stdout!) as { retired_to?: string };
		expect(typeof payload.retired_to).toBe("string");
		expect(payload.retired_to!.length).toBeGreaterThan(0);
		expect(await Bun.file(path.join(payload.retired_to!, "mission.json")).text()).toContain("parser-throughput");
		const humanClear = await runNativeAutoresearchCommand(["clear"], root);
		expect(humanClear.status).toBe(0);
	});

	it("cold intake write accepts the primary metric contract flags", async () => {
		const root = await tempDir();
		const write = await runNativeAutoresearchCommand(
			[
				"write",
				"--goal",
				"Raise parser throughput",
				"--mode",
				"data",
				"--slug",
				"parser-throughput",
				"--primary-metric",
				"throughput",
				"--metric-unit",
				"ops/s",
				"--metric-direction",
				"higher",
			],
			root,
		);
		expect(write.status).toBe(0);
		const read = await autoresearchRead(root, TEST_SESSION_ID);
		expect(read.mission?.primaryMetric).toBe("throughput");
		expect(read.mission?.metricUnit).toBe("ops/s");
		expect(read.mission?.metricDirection).toBe("higher");
	});

	it("binds an explicit headless handoff preference through write and handoff-choice", async () => {
		const root = await tempDir();
		const write = await runNativeAutoresearchCommand(
			[
				"write",
				"--goal",
				"Raise parser throughput",
				"--mode",
				"data",
				"--slug",
				"parser-throughput",
				"--handoff-target",
				"ralplan",
				"--execution-boundary",
				"plan-only",
				"--json",
			],
			root,
		);
		expect(write.status, write.stderr).toBe(0);
		expect((await readAutoresearchHandoffState(root, TEST_SESSION_ID)).selection).toMatchObject({
			target: "ralplan",
			executionBoundary: "plan-only",
		});

		const update = await runNativeAutoresearchCommand(
			["handoff-choice", "--handoff-target", "ralplan", "--execution-boundary", "approval-required", "--json"],
			root,
		);
		expect(update.status, update.stderr).toBe(0);
		expect((await readAutoresearchHandoffState(root, TEST_SESSION_ID)).selection).toMatchObject({
			target: "ralplan",
			executionBoundary: "approval-required",
		});

		const invalid = await runNativeAutoresearchCommand(
			[
				"write",
				"--goal",
				"Raise parser throughput",
				"--mode",
				"data",
				"--slug",
				"invalid-handoff",
				"--handoff-target",
				"ralplan",
			],
			await tempDir(),
		);
		expect(invalid.status).toBe(2);
		expect(invalid.stderr).toContain("requires --execution-boundary");
	});

	it("log-run reuses the supplied pending run identity", async () => {
		const root = await tempDir();
		await runNativeAutoresearchCommand(
			["write", "--goal", "Measure parser throughput", "--mode", "data", "--slug", "parser-throughput"],
			root,
		);
		const paths = getAutoresearchPaths(root, TEST_SESSION_ID);
		const store = await autoresearchRunsStore(root, TEST_SESSION_ID);
		const started = await store.startRun({ command: "research observation" });
		const runsPath = path.join(paths.dir, "runs.jsonl");
		const result = await runNativeAutoresearchCommand(
			["log-run", "--run-id", started.runId, "--status", "crash", "--description", "harness exploded"],
			root,
		);
		expect(result.status).toBe(0);
		const runs = (await Bun.file(runsPath).text())
			.trim()
			.split("\n")
			.map(line => JSON.parse(line) as { runId: string; status: string | null });
		const target = runs.filter(run => run.runId === started.runId);
		expect(target).toHaveLength(1);
		expect(target[0].status).toBe("crash");
		const ledger = (await autoresearchRead(root, TEST_SESSION_ID)).ledger;
		const runLogged = ledger.filter(entry => entry.event === "run_logged");
		expect(runLogged.map(entry => (entry as { run_id?: string }).run_id)).toEqual([started.runId]);
	});
});

interface AutoresearchVerdictReceiptLike {
	receiptId: string;
	status: Record<string, unknown>;
	evidence: string[];
	caveats: string[];
	evaluator: string;
	criticReceipt?: AutoresearchCriticReceiptLike;
}

interface AutoresearchCriticReceiptLike {
	criticId: string;
	status: Record<string, unknown>;
	evidence: string[];
	caveats: string[];
	evaluator: string;
	recordedAt: string;
}

describe("autoresearch retirement review regressions", () => {
	it("recovers an interrupted retirement before returning a read snapshot", async () => {
		const root = await tempDir();
		await autoresearchWrite(baseMission(root));
		await interruptRetirementMidMove(root);
		const paths = getAutoresearchPaths(root, TEST_SESSION_ID);
		const state = await autoresearchRead(root, TEST_SESSION_ID);
		expect(state.exists).toBe(false);
		expect(await Bun.file(path.join(paths.dir, ".retirement.json")).exists()).toBe(false);
		expect(await Bun.file(paths.ledgerPath).exists()).toBe(false);
	});

	it("deduplicates mission_cleared by retirement transaction identity", async () => {
		const root = await tempDir();
		await autoresearchWrite(baseMission(root));
		const paths = getAutoresearchPaths(root, TEST_SESSION_ID);
		const oldClear = {
			eventId: "old-clear",
			event: "mission_cleared",
			timestamp: "2025-01-01T00:00:00.000Z",
			slug: "tokenizer-mission",
		};
		await fs.appendFile(paths.ledgerPath, `${JSON.stringify(oldClear)}\n`, "utf-8");
		await expect(
			retireAutoresearchMissionArtifacts(paths, "tokenizer-mission", {
				cwd: root,
				beforeMove: async () => {
					throw new Error("stop before append");
				},
			}),
		).rejects.toThrow("stop before append");
		await recoverInterruptedAutoresearchRetirement(paths, { cwd: root });
		const retiredLedgers = await fs.readdir(path.join(paths.retiredRoot));
		expect(retiredLedgers.length).toBeGreaterThan(0);
		const retiredDir = path.join(paths.retiredRoot, retiredLedgers[0]!);
		const ledger = (await Bun.file(path.join(retiredDir, "ledger.jsonl")).text())
			.trim()
			.split("\n")
			.map(line => JSON.parse(line) as { event?: string; transactionId?: string });
		const clears = ledger.filter(event => event.event === "mission_cleared");
		expect(clears).toHaveLength(2);
		expect(clears.some(event => typeof event.transactionId === "string")).toBe(true);
	});
});
