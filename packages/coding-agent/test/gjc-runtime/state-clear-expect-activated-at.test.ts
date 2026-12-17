import { describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	captureRestartTargets,
	completeRestartCleanup,
	prepareRestartCleanup,
	readRestartCleanupIntent,
	recoverRestartCleanup,
	renderSupersedeFailure,
	restartCleanupDigest,
	restartCleanupIntentDir,
	restartCleanupIntentPath,
	type SupersedeTargets,
	supersedeActiveWorkflows,
} from "../../src/fresh-audit/restart-cleanup";
import { recordRestartSeedProvenance } from "../../src/fresh-audit/seed-provenance";
import { runNativeRalplanCommand } from "../../src/gjc-runtime/ralplan-runtime";
import {
	activeEntryPath,
	activeSnapshotPath,
	modeStatePath,
	sessionPlansDir,
	sessionStateDir,
} from "../../src/gjc-runtime/session-layout";
import * as stateRuntime from "../../src/gjc-runtime/state-runtime";
import {
	ABSENT_MODE_STATE_DIGEST,
	modeStateDigest,
	ralplanClearSourceDigest,
	reconcileWorkflowSkillState,
	runNativeStateCommand,
	STATE_CLEAR_PRECONDITION_FAILED_STATUS,
} from "../../src/gjc-runtime/state-runtime";
import * as stateWriter from "../../src/gjc-runtime/state-writer";
import { isUltragoalAskBlocked, isUltragoalPauseBlocked } from "../../src/gjc-runtime/ultragoal-guard";
import {
	createUltragoalPlan,
	getUltragoalPaths,
	getUltragoalStatus,
	runNativeUltragoalCommand,
	startNextUltragoalGoal,
} from "../../src/gjc-runtime/ultragoal-runtime";
import {
	adoptUltragoalSuccession,
	offerUltragoalSuccession,
	type UltragoalSuccessionOfferResult,
} from "../../src/gjc-runtime/ultragoal-succession";
import { projectLatestRalplanRun, projectRalplanFinalRun } from "../../src/gjc-runtime/workflow-recovery-projection";
import { ensureWorkflowSkillActivationSeed } from "../../src/hooks/skill-state";
import * as activeStateModule from "../../src/skill-state/active-state";
import {
	listActiveSkills,
	readVisibleSkillActiveState,
	type SkillActiveEntry,
} from "../../src/skill-state/active-state";
import { writeRestartCleanupSeed } from "../helpers/restart-cleanup-seed";

const SESSION_ID = "expect-activated-at-session";

async function withTempCwd(fn: (cwd: string) => Promise<void>): Promise<void> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-state-expect-activated-"));
	try {
		await fn(dir);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

async function startRalplan(cwd: string): Promise<string> {
	const result = await runNativeStateCommand(
		[
			"write",
			"--mode",
			"ralplan",
			"--session-id",
			SESSION_ID,
			"--input",
			JSON.stringify({ active: true, current_phase: "planner" }),
		],
		cwd,
	);
	expect(result.status).toBe(0);
	const activatedAt = await liveActivatedAt(cwd);
	if (!activatedAt) throw new Error("expected a live ralplan run");
	return activatedAt;
}

async function liveActivatedAt(cwd: string): Promise<string | undefined> {
	return (await liveRalplan(cwd))?.activated_at;
}

async function liveRalplan(cwd: string) {
	return listActiveSkills(await readVisibleSkillActiveState(cwd, SESSION_ID)).find(item => item.skill === "ralplan");
}

async function prepareRetirement(cwd: string, sourceArtifact = "audit") {
	const runs = await captureRestartTargets(cwd, SESSION_ID);
	if (!Array.isArray(runs) || runs.length !== 1) throw new Error("expected one captured workflow");
	const target = runs[0];
	if (!target.activatedAt || !target.stateSha256 || target.unprojected)
		throw new Error("expected a projected workflow with a mode state digest");
	const intent = await prepareRestartCleanup({
		cwd,
		sourceSessionId: SESSION_ID,
		sourceArtifact,
		successorSessionId: "successor",
		seedId: randomUUID(),
		runs,
	});
	return { intent, target, activatedAt: target.activatedAt, stateSha256: target.stateSha256 };
}

async function prepareCommittedRetirement(cwd: string) {
	const activatedAt = await startRalplan(cwd);
	const { intent } = await prepareRetirement(cwd, "artifact://1");
	const agentDir = path.join(cwd, "profile");
	const entry = { id: "restart-seed", parentId: null, timestamp: intent.createdAt };
	const content = "Resume the chart export";
	const sessionFile = await writeRestartCleanupSeed(cwd, intent, entry, content);
	await recordRestartSeedProvenance(agentDir, intent, intent.successorSessionId, entry, content, undefined, {
		intentDigest: restartCleanupDigest(cwd, intent),
		sessionFile,
	});
	return {
		intent,
		agentDir,
		activatedAt,
		intentFile: restartCleanupIntentPath(cwd, SESSION_ID, intent.seedId),
		pointer: path.join(sessionStateDir(cwd, intent.successorSessionId), "fresh-audit-restart-source.json"),
	};
}

async function withUltragoalSession<T>(run: () => Promise<T>): Promise<T> {
	const previous = process.env.GJC_SESSION_ID;
	process.env.GJC_SESSION_ID = SESSION_ID;
	try {
		return await run();
	} finally {
		if (previous === undefined) delete process.env.GJC_SESSION_ID;
		else process.env.GJC_SESSION_ID = previous;
	}
}

async function startUltragoal(cwd: string, brief: string): Promise<void> {
	const result = await withUltragoalSession(() => runNativeUltragoalCommand(["create-goals", "--brief", brief], cwd));
	expect(result.status, result.stderr).toBe(0);
}

function clear(cwd: string, expected?: string, stateSha256?: string) {
	return runNativeStateCommand(
		[
			"clear",
			"--mode",
			"ralplan",
			"--session-id",
			SESSION_ID,
			...(expected === undefined ? [] : ["--expect-activated-at", expected]),
			...(stateSha256 === undefined ? [] : ["--expect-state-sha256", stateSha256]),
		],
		cwd,
	);
}

// Each case runs real workflow state commands under the state lock; a loaded runner needs more than 5s.
setDefaultTimeout(30_000);

describe("restart cleanup recovery input bounds", () => {
	const intentLimit = 64 * 1024;
	const pointerLimit = 4 * 1024;
	const seedFor = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
	const padBytes = (json: string, size: number) => json + " ".repeat(size - Buffer.byteLength(json));

	it("does not publish a pending record that exceeds the reader's byte limit", async () => {
		await withTempCwd(async cwd => {
			await expect(
				prepareRestartCleanup({
					cwd,
					sourceSessionId: SESSION_ID,
					sourceArtifact: "가".repeat(intentLimit / 2),
					successorSessionId: "successor",
					seedId: randomUUID(),
					runs: "unknown",
				}),
			).rejects.toThrow("No restart seed was submitted.");
			expect(await fs.readdir(cwd)).toEqual([]);
		});
	});

	it("leaves an oversized existing pointer untouched during the writer's revision check", async () => {
		await withTempCwd(async cwd => {
			const { intent, pointer } = await prepareCommittedRetirement(cwd);
			const prior = padBytes("{}", pointerLimit + 1);
			await fs.writeFile(pointer, prior);
			const seedId = randomUUID();
			await expect(
				prepareRestartCleanup({
					cwd,
					sourceSessionId: SESSION_ID,
					sourceArtifact: intent.sourceArtifact,
					successorSessionId: intent.successorSessionId,
					seedId,
					runs: "unknown",
				}),
			).rejects.toThrow("No restart seed was submitted.");
			expect(await fs.readFile(pointer, "utf8")).toBe(prior);
			expect(await Bun.file(restartCleanupIntentPath(cwd, SESSION_ID, seedId)).exists()).toBe(false);
		});
	});

	it("recovers a maximum-size intent while isolating malformed, oversized and nonregular neighbors", async () => {
		await withTempCwd(async cwd => {
			const { intent, intentFile, agentDir, pointer } = await prepareCommittedRetirement(cwd);
			await fs.writeFile(intentFile, padBytes(await fs.readFile(intentFile, "utf8"), intentLimit));
			const neighbor = (index: number) => restartCleanupIntentPath(cwd, SESSION_ID, seedFor(index));
			const oversized = padBytes(JSON.stringify({ ...intent, seedId: seedFor(2) }), intentLimit + 1);
			await fs.writeFile(neighbor(1), "{");
			await fs.writeFile(neighbor(2), oversized);
			await fs.mkdir(neighbor(3));
			await fs.writeFile(neighbor(4), Buffer.from([0xff]));

			const results = await recoverRestartCleanup(cwd, SESSION_ID, { agentDir });
			expect(results).toHaveLength(5);
			for (const [index, error] of [
				[1, "malformed"],
				[2, "byte limit"],
				[3, "not a regular file"],
				[4, "malformed"],
			] as const) {
				expect(results).toContainEqual({
					status: "failed",
					location: neighbor(index),
					error: expect.stringContaining(error),
				});
			}
			expect(results).toContainEqual(
				expect.objectContaining({
					status: "completed",
					intent: expect.objectContaining({ seedId: intent.seedId }),
				}),
			);
			expect(await liveActivatedAt(cwd)).toBeUndefined();
			expect(await readRestartCleanupIntent(cwd, SESSION_ID, intent.seedId)).toMatchObject({ status: "complete" });
			expect(await Bun.file(pointer).exists()).toBe(false);
			expect(await fs.readFile(neighbor(1), "utf8")).toBe("{");
			expect(await fs.readFile(neighbor(2), "utf8")).toBe(oversized);
			expect((await fs.lstat(neighbor(3))).isDirectory()).toBe(true);
			expect(await fs.readFile(neighbor(4))).toEqual(Buffer.from([0xff]));
		});
	});

	it.each([
		["pointer", "oversized", "byte limit"],
		["pointer", "malformed", "malformed"],
		["pointer", "symlink", "not a regular file"],
		["intent", "oversized", "byte limit"],
		["intent", "symlink", "not a regular file"],
		["intent directory", "symlink", "not a regular directory"],
	] as const)("rejects a %s that is %s before successor recovery changes state", async (record, problem, error) => {
		await withTempCwd(async cwd => {
			const { intent, intentFile, agentDir, pointer, activatedAt } = await prepareCommittedRetirement(cwd);
			const file = record === "pointer" ? pointer : record === "intent" ? intentFile : path.dirname(intentFile);
			const saved = `${file}.saved`;
			await fs.rename(file, saved);
			if (problem === "symlink") {
				await fs.symlink(saved, file, record === "intent directory" ? "dir" : "file");
			} else {
				const limit = record === "pointer" ? pointerLimit : intentLimit;
				const bytes = problem === "malformed" ? "{" : padBytes(await fs.readFile(saved, "utf8"), limit + 1);
				await fs.writeFile(file, bytes);
			}
			const before = await snapshotTree(path.join(cwd, ".gjc"));
			let notices = 0;
			const results = await recoverRestartCleanup(cwd, intent.successorSessionId, {
				agentDir,
				onUnverified: () => {
					notices++;
				},
			});
			expect(results).toEqual([{ status: "failed", location: pointer, error: expect.stringContaining(error) }]);
			expect(notices).toBe(1);
			if (record === "intent directory") {
				expect(await recoverRestartCleanup(cwd, SESSION_ID, { agentDir })).toEqual([
					{ status: "failed", location: file, error: expect.stringContaining(error) },
				]);
			}
			expect(await liveActivatedAt(cwd)).toBe(activatedAt);
			expect(await snapshotTree(path.join(cwd, ".gjc"))).toEqual(before);
			if (problem === "symlink") expect(await fs.readlink(file)).toBe(saved);

			await fs.unlink(file);
			await fs.rename(saved, file);
			await fs.writeFile(pointer, padBytes(await fs.readFile(pointer, "utf8"), pointerLimit));
			expect(await recoverRestartCleanup(cwd, intent.successorSessionId, { agentDir })).toMatchObject([
				{ status: "completed", intent: { seedId: intent.seedId } },
			]);
			expect(await liveActivatedAt(cwd)).toBeUndefined();
			expect(await Bun.file(pointer).exists()).toBe(false);
		});
	});

	it.each([
		["scan byte", 16],
		["intent file count", 64],
		["directory entry", 256],
	] as const)("fails a source scan over the %s limit and recovers at the boundary", async (limit, count) => {
		await withTempCwd(async cwd => {
			const { intent, intentFile, agentDir, activatedAt } = await prepareCommittedRetirement(cwd);
			const dir = restartCleanupIntentDir(cwd, SESSION_ID);
			const bytes = limit === "scan byte";
			const entries = limit === "directory entry";
			if (bytes) await fs.writeFile(intentFile, padBytes(await fs.readFile(intentFile, "utf8"), intentLimit));
			const extra = (index: number) =>
				entries ? path.join(dir, `writer-${index}.tmp`) : restartCleanupIntentPath(cwd, SESSION_ID, seedFor(index));
			for (let index = 1; index <= count; index++) {
				const json = JSON.stringify({ ...intent, seedId: seedFor(index) });
				await fs.writeFile(extra(index), entries ? "" : bytes ? padBytes(json, intentLimit) : json);
			}
			const before = await snapshotTree(path.join(cwd, ".gjc"));
			expect(await recoverRestartCleanup(cwd, SESSION_ID, { agentDir })).toEqual([
				{ status: "failed", location: dir, error: expect.stringContaining(`${limit} limit exceeded`) },
			]);
			expect(await liveActivatedAt(cwd)).toBe(activatedAt);
			expect(await snapshotTree(path.join(cwd, ".gjc"))).toEqual(before);

			await fs.unlink(extra(count));
			const results = await recoverRestartCleanup(cwd, SESSION_ID, { agentDir });
			expect(results.filter(row => row.status === "completed")).toMatchObject([
				{ intent: { seedId: intent.seedId } },
			]);
			expect(results.filter(row => row.status !== "completed").map(row => row.status)).toEqual(
				entries ? [] : Array(count - 1).fill("uncommitted"),
			);
			expect(await liveActivatedAt(cwd)).toBeUndefined();
		});
	});
});

describe("gjc state clear --expect-activated-at", () => {
	it("clears the run it names", async () => {
		await withTempCwd(async cwd => {
			const activatedAt = await startRalplan(cwd);
			const digest = await modeStateDigest(modeStatePath(cwd, SESSION_ID, "ralplan"));
			expect((await clear(cwd, activatedAt, digest)).status).toBe(0);
			expect(await liveActivatedAt(cwd)).toBeUndefined();
		});
	});

	it("leaves a newer run untouched and reports it", async () => {
		await withTempCwd(async cwd => {
			const first = await startRalplan(cwd);
			expect((await clear(cwd)).status).toBe(0);
			await Bun.sleep(5);
			const second = await startRalplan(cwd);
			expect(second).not.toBe(first);
			const statePath = path.join(cwd, ".gjc");
			const before = await snapshotTree(statePath);

			// Keep the digest current to isolate the activation precondition.
			const digest = await modeStateDigest(modeStatePath(cwd, SESSION_ID, "ralplan"));
			const result = await clear(cwd, first, digest);
			expect(result.status).toBe(STATE_CLEAR_PRECONDITION_FAILED_STATUS);
			expect(result.stderr).toContain(`activated at ${second}`);
			expect(await liveActivatedAt(cwd)).toBe(second);
			// Nothing was written: not the mode state, the active state, or the audit log.
			expect(await snapshotTree(statePath)).toEqual(before);
		});
	});

	it("compares under the state lock, so a run written while the clear waited for it survives", async () => {
		await withTempCwd(async cwd => {
			const first = await startRalplan(cwd);
			const digest = await modeStateDigest(modeStatePath(cwd, SESSION_ID, "ralplan"));
			const lock = stateWriter.withWorkflowStateLock;
			let raced: string | undefined;
			const spy = spyOn(stateWriter, "withWorkflowStateLock").mockImplementation(async (file, fn, options) => {
				if (raced === undefined && path.basename(file).startsWith("ralplan")) {
					// Another writer takes the lock first and starts a newer run.
					spy.mockRestore();
					expect((await clear(cwd)).status).toBe(0);
					await Bun.sleep(5);
					raced = await startRalplan(cwd);
				}
				return lock(file, fn, options);
			});
			try {
				const result = await clear(cwd, first, digest);
				expect(raced).toBeDefined();
				expect(result.status).toBe(STATE_CLEAR_PRECONDITION_FAILED_STATUS);
				expect(await liveActivatedAt(cwd)).toBe(raced);
			} finally {
				spy.mockRestore();
			}
		});
	});

	it("leaves a run whose mode state was rewritten before its active entry was stamped", async () => {
		await withTempCwd(async cwd => {
			const first = await startRalplan(cwd);
			const statePath = modeStatePath(cwd, SESSION_ID, "ralplan");
			const firstDigest = await modeStateDigest(statePath);
			// `gjc ralplan` writes its mode state under the lock and stamps the active entry only after
			// releasing it; hold the stamp back so the clear runs in between.
			const sync = spyOn(activeStateModule, "syncSkillActiveState").mockResolvedValue(undefined);
			try {
				const seeded = await runNativeRalplanCommand(["--session-id", SESSION_ID, "a newer plan"], cwd);
				expect(seeded.status).toBe(0);
			} finally {
				sync.mockRestore();
			}
			const newer = await fs.readFile(statePath, "utf-8");
			expect(await modeStateDigest(statePath)).not.toBe(firstDigest);
			expect(await liveActivatedAt(cwd)).toBe(first);

			const result = await clear(cwd, first, firstDigest);
			expect(result.status).toBe(STATE_CLEAR_PRECONDITION_FAILED_STATUS);
			expect(result.stderr).toContain("mode state changed since it was read");
			expect(await fs.readFile(statePath, "utf-8")).toBe(newer);
			expect(await liveActivatedAt(cwd)).toBe(first);
		});
	});

	it("rejects a mixed-generation clear and never follows the replacement into its eventual projection", async () => {
		await withTempCwd(async cwd => {
			const first = await startRalplan(cwd);
			const statePath = modeStatePath(cwd, SESSION_ID, "ralplan");
			const lock = stateWriter.withWorkflowStateLock;
			let ralplanLocks = 0;
			let mixedTargets: SupersedeTargets | undefined;
			let newerState: string | undefined;
			const spy = spyOn(stateWriter, "withWorkflowStateLock").mockImplementation(async (file, fn, options) => {
				if (path.basename(file) === path.basename(statePath) && ++ralplanLocks === 2) {
					// The replacement is durable but its projection is still waiting for the mode lock.
					spy.mockRestore();
					expect(await liveActivatedAt(cwd)).toBe(first);
					newerState = await fs.readFile(statePath, "utf-8");
					const result = await clear(cwd, first, await modeStateDigest(statePath));
					expect(result.status).toBe(STATE_CLEAR_PRECONDITION_FAILED_STATUS);
					expect(result.stderr).toContain("does not match the mode state generation");
					mixedTargets = await captureRestartTargets(cwd, SESSION_ID);
					expect(mixedTargets).toEqual([{ skill: "ralplan", activatedAt: first }]);
					if (!Array.isArray(mixedTargets)) throw new Error("expected a captured Ralplan target");
					const outcome = await supersedeActiveWorkflows(cwd, SESSION_ID, "audit", mixedTargets);
					expect(outcome.superseded).toEqual([]);
					expect(outcome.failed).toMatchObject([{ skill: "ralplan", kind: "unconfirmed" }]);
					expect(await fs.readFile(statePath, "utf-8")).toBe(newerState);
				}
				return lock(file, fn, options);
			});
			try {
				expect((await runNativeRalplanCommand(["--session-id", SESSION_ID, "a newer plan"], cwd)).status).toBe(0);
			} finally {
				spy.mockRestore();
			}
			expect(ralplanLocks).toBe(2);
			if (!Array.isArray(mixedTargets)) throw new Error("expected a captured Ralplan target");
			const replacement = await liveRalplan(cwd);
			expect(replacement?.activated_at).not.toBe(first);
			if (!newerState) throw new Error("Missing replacement mode state");
			expect(replacement?.ralplan_generation).toBe(JSON.parse(newerState).ralplan_generation);
			const late = await supersedeActiveWorkflows(cwd, SESSION_ID, "audit", mixedTargets);
			expect(late.superseded).toEqual([]);
			expect(late.failed).toMatchObject([{ skill: "ralplan", kind: "unconfirmed" }]);
			// An intent from a reader that did capture the mixed pair still lacks proof.
			const unproven = await supersedeActiveWorkflows(cwd, SESSION_ID, "audit", [
				{ skill: "ralplan", activatedAt: first, stateSha256: await modeStateDigest(statePath) },
			]);
			expect(unproven.superseded).toEqual([]);
			expect(unproven.failed).toMatchObject([{ skill: "ralplan", kind: "unconfirmed" }]);
			expect(await fs.readFile(statePath, "utf-8")).toBe(newerState);
			expect(await liveRalplan(cwd)).toEqual(replacement);

			const coherent = await captureRestartTargets(cwd, SESSION_ID);
			if (!Array.isArray(coherent)) throw new Error("expected a coherent Ralplan target");
			const outcome = await supersedeActiveWorkflows(cwd, SESSION_ID, "audit", coherent);
			expect(outcome.failed).toEqual([]);
			expect(outcome.superseded).toMatchObject([{ skill: "ralplan" }]);
			expect(await liveActivatedAt(cwd)).toBeUndefined();
		});
	});

	it("does not publish after an unconditional clear in the delayed publication window", async () => {
		await withTempCwd(async cwd => {
			await startRalplan(cwd);
			const statePath = modeStatePath(cwd, SESSION_ID, "ralplan");
			const lock = stateWriter.withWorkflowStateLock;
			let ralplanLocks = 0;
			const spy = spyOn(stateWriter, "withWorkflowStateLock").mockImplementation(async (file, fn, options) => {
				if (path.basename(file) === path.basename(statePath) && ++ralplanLocks === 2) {
					spy.mockRestore();
					expect((await clear(cwd)).status).toBe(0);
				}
				return lock(file, fn, options);
			});
			try {
				expect((await runNativeRalplanCommand(["--session-id", SESSION_ID, "a plan"], cwd)).status).toBe(0);
			} finally {
				spy.mockRestore();
			}
			expect(ralplanLocks).toBe(2);
			expect(JSON.parse(await fs.readFile(statePath, "utf-8"))).toMatchObject({
				active: false,
				current_phase: "complete",
			});
			expect(await liveActivatedAt(cwd)).toBeUndefined();
		});
	});

	for (const producer of ["native", "skill hook"] as const) {
		it(`does not let a delayed ${producer} projection overwrite a replacement`, async () => {
			await withTempCwd(async cwd => {
				const statePath = modeStatePath(cwd, SESSION_ID, "ralplan");
				const lock = stateWriter.withWorkflowStateLock;
				let ralplanLocks = 0;
				let newerEntry: SkillActiveEntry | undefined;
				let newerState: string | undefined;
				const spy = spyOn(stateWriter, "withWorkflowStateLock").mockImplementation(async (file, fn, options) => {
					// Both producers take the mode lock to seed, then again to publish the projection.
					if (path.basename(file) === path.basename(statePath) && ++ralplanLocks === 2) {
						spy.mockRestore();
						const initial = JSON.parse(await fs.readFile(statePath, "utf-8"));
						const result = await runNativeRalplanCommand(["--session-id", SESSION_ID, "replacement"], cwd);
						expect(result.status, result.stderr).toBe(0);
						newerEntry = await liveRalplan(cwd);
						newerState = await fs.readFile(statePath, "utf-8");
						if (producer === "native") expect(JSON.parse(newerState).run_id).toBe(initial.run_id);
						expect(newerEntry?.ralplan_generation).not.toBe(initial.ralplan_generation);
					}
					return lock(file, fn, options);
				});
				try {
					if (producer === "native") {
						expect((await runNativeRalplanCommand(["--session-id", SESSION_ID, "first"], cwd)).status).toBe(0);
					} else {
						await expect(
							ensureWorkflowSkillActivationSeed({ cwd, sessionId: SESSION_ID, skill: "ralplan" }),
						).rejects.toThrow("superseded before its projection was published");
					}
				} finally {
					spy.mockRestore();
				}
				expect(newerEntry?.ralplan_generation).toBeDefined();
				if (!newerState) throw new Error("Missing replacement mode state");
				expect(await liveRalplan(cwd)).toEqual(newerEntry);
				expect(await fs.readFile(statePath, "utf-8")).toBe(newerState);
			});
		});
	}

	it("can follow a restamp published by the same durable generation", async () => {
		await withTempCwd(async cwd => {
			const seed = await runNativeRalplanCommand(["--session-id", SESSION_ID, "a plan"], cwd);
			expect(seed.status, seed.stderr).toBe(0);
			const captured = await captureRestartTargets(cwd, SESSION_ID);
			if (!Array.isArray(captured) || !captured[0]?.stateSha256)
				throw new Error("expected a coherent Ralplan target");
			await Bun.sleep(5);
			const write = await runNativeRalplanCommand(
				["--session-id", SESSION_ID, "--write", "--stage", "planner", "--stage_n", "1", "--artifact", "# Plan"],
				cwd,
			);
			expect(write.status, write.stderr).toBe(0);
			const projected = await liveRalplan(cwd);
			expect(projected?.activated_at).not.toBe(captured[0].activatedAt);
			expect(projected?.ralplan_generation).toBe(captured[0].ralplanGeneration);
			expect(await modeStateDigest(modeStatePath(cwd, SESSION_ID, "ralplan"))).toBe(captured[0].stateSha256);
			const outcome = await supersedeActiveWorkflows(cwd, SESSION_ID, "audit", captured);
			expect(outcome.failed).toEqual([]);
			expect(outcome.superseded).toMatchObject([{ skill: "ralplan" }]);
			expect(await liveActivatedAt(cwd)).toBeUndefined();
		});
	});

	it("resumes a clear whose durable receipt records the target's original digest", async () => {
		await withTempCwd(async cwd => {
			const activatedAt = await startRalplan(cwd);
			const target = await captureRestartTargets(cwd, SESSION_ID);
			if (!Array.isArray(target) || !target[0]?.stateSha256) throw new Error("expected a coherent Ralplan target");
			const sync = spyOn(activeStateModule, "syncSkillActiveState").mockResolvedValue(undefined);
			try {
				const partial = await clear(cwd, activatedAt, target[0].stateSha256);
				expect(partial.status).toBe(1);
				expect(partial.stderr).toContain("active workflow entry for ralplan remains after clear");
			} finally {
				sync.mockRestore();
			}
			const statePath = modeStatePath(cwd, SESSION_ID, "ralplan");
			const interrupted = await fs.readFile(statePath, "utf-8");
			expect(JSON.parse(interrupted)).toMatchObject({ active: false, current_phase: "complete" });
			expect(await modeStateDigest(statePath)).not.toBe(target[0].stateSha256);
			expect(await liveActivatedAt(cwd)).toBe(activatedAt);

			const wrong = await clear(cwd, activatedAt, "0".repeat(64));
			expect(wrong.status).toBe(STATE_CLEAR_PRECONDITION_FAILED_STATUS);
			expect(await fs.readFile(statePath, "utf-8")).toBe(interrupted);
			const result = await supersedeActiveWorkflows(cwd, SESSION_ID, "audit", target);
			expect(result.failed).toEqual([]);
			expect(result.superseded).toMatchObject([{ skill: "ralplan" }]);
			expect(await liveActivatedAt(cwd)).toBeUndefined();
		});
	});

	it("retires the active entry of a run `gjc ralplan` started, whose mode state has no revision", async () => {
		await withTempCwd(async cwd => {
			expect((await runNativeRalplanCommand(["--session-id", SESSION_ID, "a plan"], cwd)).status).toBe(0);
			const activatedAt = await liveActivatedAt(cwd);
			if (!activatedAt) throw new Error("expected a live ralplan run");
			const statePath = modeStatePath(cwd, SESSION_ID, "ralplan");
			expect(JSON.parse(await fs.readFile(statePath, "utf-8")).state_revision).toBeUndefined();
			expect((await clear(cwd, activatedAt, await modeStateDigest(statePath))).status).toBe(0);
			expect(await liveActivatedAt(cwd)).toBeUndefined();
		});
	});

	it("keeps the stale-revision check for every other retirement of an active entry", async () => {
		await withTempCwd(async cwd => {
			const activatedAt = await startRalplan(cwd);
			// An inactive projection from an older mode state revision, as any writer other than clear sends it.
			await activeStateModule.syncSkillActiveState({
				cwd,
				skill: "ralplan",
				active: false,
				phase: "complete",
				sessionId: SESSION_ID,
				sourceRevision: 0,
			});
			expect(await liveActivatedAt(cwd)).toBe(activatedAt);
		});
	});

	it("still publishes the active entry of a ralplan run nothing cleared", async () => {
		await withTempCwd(async cwd => {
			expect((await runNativeRalplanCommand(["--session-id", SESSION_ID, "a plan"], cwd)).status).toBe(0);
			expect(await liveActivatedAt(cwd)).toBeDefined();
		});
	});

	it("clears when the mode state is the one the caller read", async () => {
		await withTempCwd(async cwd => {
			const activatedAt = await startRalplan(cwd);
			const digest = await modeStateDigest(modeStatePath(cwd, SESSION_ID, "ralplan"));
			expect((await clear(cwd, activatedAt, digest)).status).toBe(0);
			expect(await liveActivatedAt(cwd)).toBeUndefined();
		});
	});

	it("clears a live run whose phase is terminal only when both expectations name it", async () => {
		await withTempCwd(async cwd => {
			const brief = "Render the chart. Then verify the exported image.";
			const previousSession = process.env.GJC_SESSION_ID;
			process.env.GJC_SESSION_ID = SESSION_ID;
			try {
				for (const args of [
					["create-goals", "--brief", brief],
					["complete-goals"],
					["checkpoint", "--goal-id", "G001", "--status", "failed", "--evidence", "The export crashed."],
				]) {
					const result = await runNativeUltragoalCommand(args, cwd);
					expect(result.status, result.stderr).toBe(0);
				}
			} finally {
				if (previousSession === undefined) delete process.env.GJC_SESSION_ID;
				else process.env.GJC_SESSION_ID = previousSession;
			}
			const live = async () =>
				listActiveSkills(await readVisibleSkillActiveState(cwd, SESSION_ID)).find(
					item => item.skill === "ultragoal",
				);
			const entry = await live();
			expect(entry?.phase).toBe("failed");
			const activatedAt = entry?.activated_at ?? "";
			const digest = await modeStateDigest(modeStatePath(cwd, SESSION_ID, "ultragoal"));
			const clearUltragoal = (...expected: string[]) =>
				runNativeStateCommand(["clear", "--mode", "ultragoal", "--session-id", SESSION_ID, ...expected], cwd);
			const unbound = await clearUltragoal("--expect-activated-at", activatedAt);
			expect(unbound.status).toBe(2);
			expect(unbound.stderr).toContain("--expect-activated-at requires --expect-state-sha256");
			expect((await live())?.activated_at).toBe(activatedAt);
			const bound = await clearUltragoal("--expect-activated-at", activatedAt, "--expect-state-sha256", digest);
			expect(bound.status, bound.stderr).toBe(0);
			expect(await live()).toBeUndefined();
		});
	});

	it("binds an absent mode state too", async () => {
		await withTempCwd(async cwd => {
			const activatedAt = await startRalplan(cwd);
			const result = await clear(cwd, activatedAt, ABSENT_MODE_STATE_DIGEST);
			expect(result.status).toBe(STATE_CLEAR_PRECONDITION_FAILED_STATUS);
			expect(await liveActivatedAt(cwd)).toBe(activatedAt);
		});
	});

	it("accepts the expectations only on clear", async () => {
		await withTempCwd(async cwd => {
			for (const flag of ["--expect-activated-at", "--expect-state-sha256"]) {
				const result = await runNativeStateCommand(
					[
						"write",
						"--mode",
						"ralplan",
						"--session-id",
						SESSION_ID,
						flag,
						"x",
						"--input",
						JSON.stringify({ active: true, current_phase: "planner" }),
					],
					cwd,
				);
				expect(result.status).toBe(2);
				expect(result.stderr).toContain(`${flag} applies only to gjc state clear`);
			}
			expect(await liveActivatedAt(cwd)).toBeUndefined();
		});
	});

	it("reports when no run is live", async () => {
		await withTempCwd(async cwd => {
			const activatedAt = await startRalplan(cwd);
			expect((await clear(cwd)).status).toBe(0);
			const digest = await modeStateDigest(modeStatePath(cwd, SESSION_ID, "ralplan"));
			const result = await clear(cwd, activatedAt, digest);
			expect(result.status).toBe(STATE_CLEAR_PRECONDITION_FAILED_STATUS);
			expect(result.stderr).toContain("no live ralplan run");
		});
	});

	it("rejects an empty expectation instead of clearing unconditionally", async () => {
		await withTempCwd(async cwd => {
			await startRalplan(cwd);
			const result = await clear(cwd, " ");
			expect(result.status).toBe(2);
			expect(await liveActivatedAt(cwd)).toBeDefined();
		});
	});
});

describe("restart cleanup failure clear advice", () => {
	it("binds suggested clear advice to the superseded run so a replacement survives", async () => {
		await withTempCwd(async cwd => {
			const first = await startRalplan(cwd);
			const statePath = modeStatePath(cwd, SESSION_ID, "ralplan");
			const captured = await captureRestartTargets(cwd, SESSION_ID);
			if (!Array.isArray(captured)) throw new Error("expected captured workflow");
			const target = captured.find(item => item.skill === "ralplan");
			if (!target?.activatedAt || !target.stateSha256) throw new Error("missing captured run identity");
			expect(target.activatedAt).toBe(first);
			expect(target.stateSha256).toBe(await modeStateDigest(statePath));

			expect((await clear(cwd)).status).toBe(0);
			await Bun.sleep(5);
			const replacement = await startRalplan(cwd);
			expect(replacement).not.toBe(first);
			const replacementDigest = await modeStateDigest(statePath);

			const outcome = await supersedeActiveWorkflows(cwd, SESSION_ID, "audit", [target]);
			expect(outcome.superseded).toEqual([]);
			expect(outcome.failed).toMatchObject([
				{
					skill: "ralplan",
					kind: "unconfirmed",
					activatedAt: first,
					stateSha256: target.stateSha256,
				},
			]);

			const message = renderSupersedeFailure(outcome.failed[0]);
			const command = message.match(/`([^`]+)`/)?.[1];
			if (!command) throw new Error("expected guarded clear advice");
			const result = await runNativeStateCommand(command.split(" ").slice(2), cwd);
			expect(result.status).toBe(STATE_CLEAR_PRECONDITION_FAILED_STATUS);
			expect(await liveActivatedAt(cwd)).toBe(replacement);
			expect(await modeStateDigest(statePath)).toBe(replacementDigest);
		});
	});
});

describe("visible authority after retirement", () => {
	it("ignores an interrupted snapshot rebuild on recovery and seeds a new invocation", async () => {
		await withTempCwd(async cwd => {
			const survivor = await ensureWorkflowSkillActivationSeed({
				cwd,
				sessionId: SESSION_ID,
				skill: "autoresearch",
			});
			expect(survivor.seeded).toBe(true);
			const seed = await runNativeRalplanCommand(["--session-id", SESSION_ID, "Plan the chart export"], cwd);
			expect(seed.status, seed.stderr).toBe(0);
			const { intent, target, activatedAt, stateSha256 } = await prepareRetirement(cwd);
			const statePath = modeStatePath(cwd, SESSION_ID, "ralplan");
			const entryPath = activeEntryPath(cwd, SESSION_ID, "ralplan");
			const snapshotPath = activeSnapshotPath(cwd, SESSION_ID);
			const snapshot = await fs.readFile(snapshotPath, "utf-8");
			expect(stateWriter.persistedStateRevision(JSON.parse(snapshot))).toBeGreaterThan(0);
			expect(JSON.parse(snapshot).skill).toBe("ralplan");
			const rebuild = spyOn(stateWriter, "rebuildActiveSnapshot").mockRejectedValueOnce(
				new Error("interrupted after active entry removal"),
			);
			try {
				const cleared = await clear(cwd, activatedAt, stateSha256);
				expect(cleared.status).toBe(1);
				expect(cleared.stderr).toContain("interrupted after active entry removal");
				expect(rebuild).toHaveBeenCalledTimes(1);
			} finally {
				rebuild.mockRestore();
			}
			const retired = await fs.readFile(statePath, "utf-8");
			expect(JSON.parse(retired)).toMatchObject({ active: false, ralplan_clear_from_sha256: stateSha256 });
			expect(await Bun.file(entryPath).exists()).toBe(false);
			expect(await fs.readFile(snapshotPath, "utf-8")).toBe(snapshot);

			const reopened = await readRestartCleanupIntent(cwd, SESSION_ID, intent.seedId);
			if (reopened?.status !== "pending") throw new Error("expected pending retirement");
			const recovered = await completeRestartCleanup(cwd, reopened, reopened.successorSessionId, {
				agentDir: path.join(cwd, "profile"),
			});
			expect(recovered.settled).toBe(true);
			expect(recovered.outcome.failed).toEqual([]);
			expect(await fs.readFile(statePath, "utf-8")).toBe(retired);
			expect(await fs.readFile(snapshotPath, "utf-8")).toBe(snapshot);

			const visible = await readVisibleSkillActiveState(cwd, SESSION_ID, { bypassCache: true });
			expect(visible?.skill).toBe("autoresearch");
			expect(listActiveSkills(visible).map(entry => entry.skill)).toEqual(["autoresearch"]);
			const invocation = { cwd, sessionId: SESSION_ID, skill: "ralplan" };
			expect((await ensureWorkflowSkillActivationSeed(invocation)).seeded).toBe(true);
			const newEntry = await liveRalplan(cwd);
			expect(newEntry?.ralplan_generation).toBeDefined();
			expect(newEntry?.ralplan_generation).not.toBe(target.ralplanGeneration);
			const newMode = await fs.readFile(statePath, "utf-8");
			expect(JSON.parse(newMode)).toMatchObject({ active: true, ralplan_generation: newEntry?.ralplan_generation });
			expect((await ensureWorkflowSkillActivationSeed(invocation)).seeded).toBe(false);
			expect(await fs.readFile(statePath, "utf-8")).toBe(newMode);
		});
	});

	it("does not reseed a live mode whose active entry is missing", async () => {
		await withTempCwd(async cwd => {
			const seed = await runNativeRalplanCommand(["--session-id", SESSION_ID, "Plan the chart export"], cwd);
			expect(seed.status, seed.stderr).toBe(0);
			const statePath = modeStatePath(cwd, SESSION_ID, "ralplan");
			const mode = await fs.readFile(statePath, "utf-8");
			expect(JSON.parse(mode)).toMatchObject({ active: true });
			expect(stateWriter.persistedStateRevision(JSON.parse(mode))).toBe(0);
			const entryPath = activeEntryPath(cwd, SESSION_ID, "ralplan");
			await fs.unlink(entryPath);
			expect(await readVisibleSkillActiveState(cwd, SESSION_ID, { bypassCache: true })).toBeNull();
			await expect(
				ensureWorkflowSkillActivationSeed({ cwd, sessionId: SESSION_ID, skill: "ralplan" }),
			).rejects.toThrow("mode state is already active");
			expect(await fs.readFile(statePath, "utf-8")).toBe(mode);
			expect(await Bun.file(entryPath).exists()).toBe(false);
		});
	});

	it("preserves a legacy root-only activation without a per-skill entry", async () => {
		await withTempCwd(async cwd => {
			const snapshotPath = activeSnapshotPath(cwd, SESSION_ID);
			const legacy = { version: 1, active: true, skill: "ralplan", phase: "planner", session_id: SESSION_ID };
			await Bun.write(snapshotPath, JSON.stringify(legacy));
			const visible = await readVisibleSkillActiveState(cwd, SESSION_ID, { bypassCache: true });
			expect(visible).toMatchObject(legacy);
			expect(listActiveSkills(visible)).toMatchObject([{ skill: "ralplan", active: true, phase: "planner" }]);
			const invocation = await ensureWorkflowSkillActivationSeed({ cwd, sessionId: SESSION_ID, skill: "ralplan" });
			expect(invocation.seeded).toBe(false);
			expect(await fs.readFile(snapshotPath, "utf-8")).toBe(JSON.stringify(legacy));
			expect(await Bun.file(modeStatePath(cwd, SESSION_ID, "ralplan")).exists()).toBe(false);
		});
	});
});

describe("Ralplan artifact recovery after retirement", () => {
	async function writeArtifact(cwd: string, stage: "final" | "planner", objective: string): Promise<string> {
		const result = await runNativeRalplanCommand(
			["--session-id", SESSION_ID, "--write", "--stage", stage, "--stage_n", "1", "--artifact", objective, "--json"],
			cwd,
		);
		expect(result.status, result.stderr).toBe(0);
		return (JSON.parse(result.stdout ?? "{}") as { run_id: string }).run_id;
	}

	async function retireFinal(cwd: string): Promise<string> {
		const first = await runNativeRalplanCommand(["--session-id", SESSION_ID, "Plan the old export"], cwd);
		expect(first.status, first.stderr).toBe(0);
		const oldRunId = await writeArtifact(cwd, "final", "Plan the old export");
		expect(oldRunId).toBe(SESSION_ID);
		const { intent } = await prepareRetirement(cwd);
		const retired = await completeRestartCleanup(cwd, intent, intent.successorSessionId, {
			agentDir: path.join(cwd, "profile"),
		});
		expect(retired.settled).toBe(true);
		expect(retired.outcome.failed).toEqual([]);
		return oldRunId;
	}

	it("adopts a provisional Ralplan activation through its first artifact after retirement", async () => {
		await withTempCwd(async root => {
			const cwd = await fs.realpath(root);
			const sessionId = SESSION_ID;
			await retireFinal(cwd);
			const statePath = modeStatePath(cwd, sessionId, "ralplan");
			const entryPath = activeEntryPath(cwd, sessionId, "ralplan");
			const activation = await ensureWorkflowSkillActivationSeed({ cwd, sessionId, skill: "ralplan" });
			expect(activation.seeded).toBe(true);
			const seedMode = JSON.parse(await fs.readFile(statePath, "utf8"));
			const runId = await writeArtifact(cwd, "planner", "Plan a replacement export");
			expect(runId).toBe(seedMode.run_id);
			const adoptedMode = await fs.readFile(statePath, "utf8");
			const adoptedEntry = await fs.readFile(entryPath, "utf8");
			expect(await activation.rollback()).toBe(false);
			expect(await fs.readFile(statePath, "utf8")).toBe(adoptedMode);
			expect(await fs.readFile(entryPath, "utf8")).toBe(adoptedEntry);
			expect(JSON.parse(adoptedMode)).toMatchObject({
				active: true,
				run_id: runId,
				receipt: { owner: "gjc-runtime" },
			});
			expect(await projectLatestRalplanRun({ cwd, sessionId })).toMatchObject({
				objective: "Plan a replacement export",
				provenance: { runId },
			});
		});
	});

	it("does not restore the retirement envelope over an independently restamped provisional entry", async () => {
		await withTempCwd(async root => {
			const cwd = await fs.realpath(root);
			const sessionId = SESSION_ID;
			await retireFinal(cwd);
			const activation = await ensureWorkflowSkillActivationSeed({ cwd, sessionId, skill: "ralplan" });
			expect(activation.seeded).toBe(true);
			const modePath = modeStatePath(cwd, sessionId, "ralplan");
			const entryPath = activeEntryPath(cwd, sessionId, "ralplan");
			const mode = await fs.readFile(modePath, "utf8");
			const before = await fs.readFile(entryPath, "utf8");
			const restamp = await activeStateModule.syncSkillActiveState({
				cwd,
				sessionId,
				skill: "ralplan",
				active: true,
				phase: "planner",
				ralplanGeneration: JSON.parse(mode).ralplan_generation,
			});
			expect(restamp?.written).toBe(true);
			const after = await fs.readFile(entryPath, "utf8");
			expect(after).not.toBe(before);
			expect(await activation.rollback()).toBe(false);
			expect(await fs.readFile(modePath, "utf8")).toBe(mode);
			expect(await fs.readFile(entryPath, "utf8")).toBe(after);
		});
	});

	for (const producer of ["native", "hook", "generic", "reconcile", "handoff"] as const) {
		it(`fences the ${producer} seed-only run ID after retirement in the same session`, async () => {
			await withTempCwd(async root => {
				const cwd = await fs.realpath(root);
				const sessionId = SESSION_ID;
				const statePath = modeStatePath(cwd, sessionId, "ralplan");
				const seedId = "seed-only";
				if (producer === "native") {
					const seed = await runNativeRalplanCommand(["--session-id", sessionId, "Old task"], cwd);
					expect(seed.status, seed.stderr).toBe(0);
				} else if (producer === "hook") {
					const seed = await ensureWorkflowSkillActivationSeed({ cwd, sessionId, skill: "ralplan" });
					expect(seed.seeded).toBe(true);
				} else if (producer === "generic") {
					const seed = await runNativeStateCommand(
						[
							"write",
							"--mode",
							"ralplan",
							"--session-id",
							sessionId,
							"--input",
							JSON.stringify({ active: true, current_phase: "planner", run_id: seedId }),
						],
						cwd,
					);
					expect(seed.status, seed.stderr).toBe(0);
				} else if (producer === "reconcile") {
					await reconcileWorkflowSkillState({
						cwd,
						sessionId,
						mode: "ralplan",
						active: true,
						phase: "planner",
						payload: { run_id: seedId },
					});
				} else {
					// The first handoff may be unbound; only re-entry after clear reserves a new ID.
					await startRalplan(cwd);
					const previous = await clear(cwd);
					expect(previous.status, previous.stderr).toBe(0);
					const caller = await runNativeStateCommand(
						[
							"write",
							"--mode",
							"deep-interview",
							"--session-id",
							sessionId,
							"--input",
							'{"active":true,"current_phase":"interviewing"}',
						],
						cwd,
					);
					expect(caller.status, caller.stderr).toBe(0);
					const seed = await runNativeStateCommand(
						["handoff", "--mode", "deep-interview", "--to", "ralplan", "--session-id", sessionId],
						cwd,
					);
					expect(seed.status, seed.stderr).toBe(0);
				}
				const { run_id: runId } = JSON.parse(await fs.readFile(statePath, "utf8")) as { run_id: string };
				expect(typeof runId).toBe("string");
				const plans = path.join(sessionPlansDir(cwd, sessionId), "ralplan");
				const runDir = path.join(plans, runId);
				const beforeRetirement = await fs.readdir(runDir).catch(() => undefined);
				expect(await projectLatestRalplanRun({ cwd, sessionId })).toBeUndefined();
				const { intent } = await prepareRetirement(cwd);
				const retired = await completeRestartCleanup(cwd, intent, intent.successorSessionId, {
					agentDir: path.join(cwd, "profile"),
				});
				expect(retired.settled).toBe(true);
				expect(retired.outcome.failed).toEqual([]);
				const replacement = await runNativeRalplanCommand(["--session-id", sessionId, "Replacement"], cwd);
				expect(replacement.status, replacement.stderr).toBe(0);
				const mode = await fs.readFile(statePath, "utf8");
				expect(JSON.parse(mode).run_id).not.toBe(runId);
				for (const stage of ["planner", "final"]) {
					const late = await runNativeRalplanCommand(
						[
							"--session-id",
							sessionId,
							"--write",
							"--stage",
							stage,
							"--stage_n",
							"1",
							"--run-id",
							runId,
							"--artifact",
							"Late draft",
						],
						cwd,
					);
					expect(late.status, late.stderr).toBe(2);
					expect(late.stderr).toContain("historical Ralplan run");
				}
				expect(await fs.readFile(statePath, "utf8")).toBe(mode);
				expect(beforeRetirement).toEqual([]);
				expect(await fs.readdir(runDir)).toEqual([]);
				expect(await projectLatestRalplanRun({ cwd, sessionId })).toBeUndefined();
			});
		});
	}

	for (const stage of ["planner", "final"] as const) {
		it(`fences a delayed unbound ${stage} write across retirement without a replacement`, async () => {
			await withTempCwd(async root => {
				const cwd = await fs.realpath(root);
				const statePath = modeStatePath(cwd, SESSION_ID, "ralplan");
				const plans = path.join(sessionPlansDir(cwd, SESSION_ID), "ralplan", SESSION_ID);
				await startRalplan(cwd);
				expect(JSON.parse(await fs.readFile(statePath, "utf8")).run_id).toBeUndefined();
				const { intent } = await prepareRetirement(cwd);
				const lock = stateWriter.withWorkflowStateLock;
				let modeLocks = 0;
				let retiredMode: string | undefined;
				const cut = spyOn(stateWriter, "withWorkflowStateLock").mockImplementation(async (file, run, options) => {
					if (path.resolve(file) === statePath && ++modeLocks === 2) {
						cut.mockRestore();
						const result = await completeRestartCleanup(cwd, intent, intent.successorSessionId, {
							agentDir: path.join(cwd, "profile"),
						});
						expect(result.settled).toBe(true);
						expect(result.outcome.failed).toEqual([]);
						retiredMode = await fs.readFile(statePath, "utf8");
					}
					return lock(file, run, options);
				});
				const args = [
					"--session-id",
					SESSION_ID,
					"--write",
					"--stage",
					stage,
					"--stage_n",
					"1",
					"--artifact",
					"Draft",
				];
				try {
					const stale = await runNativeRalplanCommand(args, cwd);
					expect(stale.status, stale.stderr).toBe(2);
					expect(stale.stderr).toContain("Ralplan run changed");
				} finally {
					cut.mockRestore();
				}
				expect(retiredMode).toBe(await fs.readFile(statePath, "utf8"));
				expect(await liveRalplan(cwd)).toBeUndefined();
				expect(await Bun.file(path.join(plans, "index.jsonl")).exists()).toBe(false);
				expect(await projectLatestRalplanRun({ cwd, sessionId: SESSION_ID })).toBeUndefined();

				const fresh = await runNativeRalplanCommand([...args, "--run-id", `after-retirement-${stage}`], cwd);
				expect(fresh.status, fresh.stderr).toBe(0);
				expect(await projectLatestRalplanRun({ cwd, sessionId: SESSION_ID })).toMatchObject({
					objective: "Draft",
					provenance: { runId: `after-retirement-${stage}`, stage },
				});
			});
		});

		it(`rejects a delayed implicit ${stage} writer after retirement and replacement`, async () => {
			await withTempCwd(async root => {
				const cwd = await fs.realpath(root);
				const sessionId = SESSION_ID;
				const statePath = modeStatePath(cwd, sessionId, "ralplan");
				const seed = await runNativeRalplanCommand(["--session-id", sessionId, "Plan the old export"], cwd);
				expect(seed.status, seed.stderr).toBe(0);
				const runId = await writeArtifact(cwd, "final", "Plan the old export");
				const runDir = path.join(sessionPlansDir(cwd, sessionId), "ralplan", runId);
				const indexPath = path.join(runDir, "index.jsonl");
				const index = await fs.readFile(indexPath, "utf8");
				const { intent } = await prepareRetirement(cwd);
				const lock = stateWriter.withWorkflowStateLock;
				let replacement: string | undefined;
				let modeLocks = 0;
				const cut = spyOn(stateWriter, "withWorkflowStateLock").mockImplementation(async (file, run, options) => {
					if (path.resolve(file) === statePath && ++modeLocks === 2) {
						cut.mockRestore();
						const retired = await completeRestartCleanup(cwd, intent, intent.successorSessionId, {
							agentDir: path.join(cwd, "profile"),
						});
						expect(retired.settled).toBe(true);
						expect(retired.outcome.failed).toEqual([]);
						const newer = await runNativeRalplanCommand(["--session-id", sessionId, "Plan the replacement"], cwd);
						expect(newer.status, newer.stderr).toBe(0);
						replacement = await fs.readFile(statePath, "utf8");
					}
					return lock(file, run, options);
				});
				try {
					const late = await runNativeRalplanCommand(
						["--session-id", sessionId, "--write", "--stage", stage, "--stage_n", "2", "--artifact", "Late plan"],
						cwd,
					);
					expect(late.status, late.stderr).toBe(2);
					expect(late.stderr).toContain("Ralplan run changed");
				} finally {
					cut.mockRestore();
				}
				expect(replacement).toBe(await fs.readFile(statePath, "utf8"));
				expect(await fs.readFile(indexPath, "utf8")).toBe(index);
				expect(await Bun.file(path.join(runDir, `stage-02-${stage}.md`)).exists()).toBe(false);
				expect(await projectLatestRalplanRun({ cwd, sessionId })).toBeUndefined();
			});
		});
	}

	for (const writer of ["generic write", "runtime reconciliation"] as const) {
		it(`keeps the retirement proof through inactive ${writer} and starts a clean replacement`, async () => {
			await withTempCwd(async root => {
				const cwd = await fs.realpath(root);
				const sessionId = SESSION_ID;
				const statePath = modeStatePath(cwd, sessionId, "ralplan");
				const readMode = async () => JSON.parse(await fs.readFile(statePath, "utf8")) as Record<string, unknown>;
				const oldRunId = await retireFinal(cwd);
				const retired = await readMode();
				const digest = ralplanClearSourceDigest(retired);
				expect(digest).toBeTypeOf("string");
				const write = (active: boolean, runId?: string, force = false) =>
					runNativeStateCommand(
						[
							"write",
							"--mode",
							"ralplan",
							"--session-id",
							sessionId,
							"--input",
							JSON.stringify({ active, current_phase: active ? "planner" : "complete", run_id: runId }),
							...(force ? ["--force"] : []),
						],
						cwd,
					);
				const reconcile = (active: boolean, runId?: string) =>
					reconcileWorkflowSkillState({
						cwd,
						sessionId,
						mode: "ralplan",
						active,
						phase: "planner",
						payload: runId === undefined ? {} : { run_id: runId },
					});
				const expectRetiredIdRefused = async () => {
					if (writer === "generic write") {
						for (const force of [false, true]) {
							const refused = await write(true, oldRunId, force);
							expect(refused.status, refused.stderr).toBe(2);
							expect(refused.stderr).toContain("cannot reuse a retired Ralplan run ID");
						}
					} else {
						await expect(reconcile(true, oldRunId)).rejects.toThrow("cannot reuse a retired Ralplan run ID");
					}
				};
				await expectRetiredIdRefused();
				expect(await readMode()).toEqual(retired);
				expect(await projectLatestRalplanRun({ cwd, sessionId })).toBeUndefined();
				if (writer === "generic write") {
					const touched = await write(false);
					expect(touched.status, touched.stderr).toBe(0);
				} else {
					await reconcile(false);
				}
				const touched = await readMode();
				expect(touched.receipt).not.toEqual(retired.receipt);
				expect(ralplanClearSourceDigest(touched)).toBe(digest);
				expect(touched.ralplan_generation).toBe(retired.ralplan_generation);
				expect(touched).toMatchObject({ active: false, run_id: oldRunId });
				expect(touched.auto_handoff).toBeUndefined();
				expect(touched.task).toBeUndefined();
				expect(await liveRalplan(cwd)).toBeUndefined();
				await expectRetiredIdRefused();
				const implicitWrite = await runNativeRalplanCommand(
					["--session-id", sessionId, "--write", "--stage", "planner", "--stage_n", "1", "--artifact", "New plan"],
					cwd,
				);
				expect(implicitWrite.status, implicitWrite.stderr).toBe(2);
				expect(implicitWrite.stderr).toContain("retired Ralplan run");
				expect(await readMode()).toEqual(touched);
				if (writer === "generic write") {
					const activated = await write(true);
					expect(activated.status, activated.stderr).toBe(0);
				} else {
					await reconcile(true);
				}
				const replacement = await readMode();
				expect(replacement).toMatchObject({ active: true, current_phase: "planner" });
				if (typeof replacement.run_id !== "string") throw new Error("Expected a fresh Ralplan run ID");
				expect(replacement.run_id).not.toBe(oldRunId);
				expect(replacement.auto_handoff).toBeUndefined();
				expect(replacement.task).toBeUndefined();
				expect(replacement.ralplan_clear_from_sha256).toBeUndefined();
				expect(await liveRalplan(cwd)).toMatchObject({ active: true, phase: "planner" });
				if (writer === "runtime reconciliation") {
					await expect(
						reconcileWorkflowSkillState({
							cwd,
							sessionId,
							mode: "ralplan",
							active: true,
							phase: "planner",
							payload: { run_id: oldRunId },
						}),
					).rejects.toThrow("Ralplan run identity cannot change through runtime reconciliation");
					expect(await readMode()).toEqual(replacement);
				}
				expect(await projectLatestRalplanRun({ cwd, sessionId })).toBeUndefined();
				const newRunId = await writeArtifact(cwd, "planner", "Plan the new export");
				expect(newRunId).toBe(replacement.run_id);
				expect(await projectLatestRalplanRun({ cwd, sessionId })).toMatchObject({
					source: "ralplan-run",
					objective: "Plan the new export",
					provenance: { runId: newRunId },
				});
			});
		});
	}

	for (const scenario of ["cancelled", "failed", "cancelled with replacement", "failed with replacement"] as const) {
		it(`fences artifact recovery after retirement and ${scenario} hook activation`, async () => {
			await withTempCwd(async root => {
				const cwd = await fs.realpath(root);
				const sessionId = SESSION_ID;
				const statePath = modeStatePath(cwd, sessionId, "ralplan");
				const entryPath = activeEntryPath(cwd, sessionId, "ralplan");
				const oldRunId = await retireFinal(cwd);
				const retiredState = await fs.readFile(statePath, "utf-8");
				const invocation = { cwd, sessionId, skill: "ralplan" };
				const startNative = async () => {
					const result = await runNativeRalplanCommand(["--session-id", sessionId, "Plan the new export"], cwd);
					expect(result.status, result.stderr).toBe(0);
				};
				const readReplacement = async () => [
					await fs.readFile(statePath, "utf-8"),
					await fs.readFile(entryPath, "utf-8"),
				];

				if (scenario === "failed") {
					const sync = spyOn(activeStateModule, "syncSkillActiveState").mockRejectedValueOnce(
						new Error("injected hook projection failure"),
					);
					try {
						await expect(ensureWorkflowSkillActivationSeed(invocation)).rejects.toThrow(
							"injected hook projection failure",
						);
					} finally {
						sync.mockRestore();
					}
				} else if (scenario === "failed with replacement") {
					const lock = stateWriter.withWorkflowStateLock;
					let replacement: string[] | undefined;
					const intercept = spyOn(stateWriter, "withWorkflowStateLock").mockImplementation(
						async (file, run, options) => {
							const result = await lock(file, run, options);
							if (file === statePath) {
								intercept.mockRestore();
								// Replace the provisional mode after the hook commits it but before it can publish its entry.
								await startNative();
								replacement = await readReplacement();
							}
							return result;
						},
					);
					try {
						await expect(ensureWorkflowSkillActivationSeed(invocation)).rejects.toThrow(
							"superseded before its projection",
						);
						expect(replacement).toEqual(await readReplacement());
					} finally {
						intercept.mockRestore();
					}
				} else {
					const seed = await ensureWorkflowSkillActivationSeed(invocation);
					expect(seed.seeded).toBe(true);
					if (scenario === "cancelled with replacement") {
						await startNative();
						const replacement = await readReplacement();
						expect(await seed.rollback()).toBe(false);
						expect(await readReplacement()).toEqual(replacement);
					} else {
						expect(await seed.rollback()).toBe(true);
					}
				}
				if (scenario === "cancelled" || scenario === "failed") {
					expect(await liveRalplan(cwd)).toBeUndefined();
					// Check the real consumer before inspecting the restored predecessor bytes.
					const restored = await fs.readFile(statePath, "utf-8").catch(() => undefined);
					await startNative();
					expect(await projectLatestRalplanRun({ cwd, sessionId })).toBeUndefined();
					expect(restored).toBe(retiredState);
				}
				expect(await projectLatestRalplanRun({ cwd, sessionId })).toBeUndefined();
				const newRunId = await writeArtifact(cwd, "planner", "Plan the new export");
				expect(newRunId).not.toBe(oldRunId);
				expect(await projectLatestRalplanRun({ cwd, sessionId })).toMatchObject({
					source: "ralplan-run",
					objective: "Plan the new export",
					provenance: { runId: newRunId },
				});
			});
		});
	}

	it("does not reuse the session-named artifact run when the mode is missing after retirement", async () => {
		await withTempCwd(async root => {
			const cwd = await fs.realpath(root);
			const sessionId = SESSION_ID;
			const oldRunId = await retireFinal(cwd);
			await fs.unlink(modeStatePath(cwd, sessionId, "ralplan"));
			const seeded = await runNativeRalplanCommand(
				["--session-id", sessionId, "Plan the new export", "--json"],
				cwd,
			);
			expect(seeded.status, seeded.stderr).toBe(0);
			expect(await projectLatestRalplanRun({ cwd, sessionId })).toBeUndefined();
			expect(JSON.parse(seeded.stdout ?? "{}").run_id).not.toBe(oldRunId);
		});
	});

	for (const producer of ["generic write", "reconcile", "initial handoff"] as const) {
		it.each([
			false,
			true,
		])(`binds the first implicit artifact from ${producer} without adopting a retired run (retirement: %s)`, async retired => {
			await withTempCwd(async root => {
				const cwd = await fs.realpath(root);
				const sessionId = SESSION_ID;
				const statePath = modeStatePath(cwd, sessionId, "ralplan");
				const historicalDir = path.join(sessionPlansDir(cwd, sessionId), "ralplan", sessionId);
				let historicalFiles: string[] | undefined;
				if (retired) {
					expect(await retireFinal(cwd)).toBe(sessionId);
					await fs.unlink(statePath);
					historicalFiles = await fs.readdir(historicalDir);
				}
				if (producer === "generic write") {
					await startRalplan(cwd);
				} else if (producer === "reconcile") {
					await reconcileWorkflowSkillState({
						cwd,
						sessionId,
						mode: "ralplan",
						active: true,
						phase: "planner",
						payload: {},
					});
				} else {
					const caller = await runNativeStateCommand(
						[
							"write",
							"--mode",
							"deep-interview",
							"--session-id",
							sessionId,
							"--input",
							'{"active":true,"current_phase":"interviewing"}',
						],
						cwd,
					);
					expect(caller.status, caller.stderr).toBe(0);
					const handedOff = await runNativeStateCommand(
						["handoff", "--mode", "deep-interview", "--to", "ralplan", "--session-id", sessionId],
						cwd,
					);
					expect(handedOff.status, handedOff.stderr).toBe(0);
				}
				const readMode = () => fs.readFile(statePath, "utf8");
				const unbound = await readMode();
				expect(JSON.parse(unbound)).toMatchObject({ active: true, ralplan_generation: expect.any(String) });
				expect(JSON.parse(unbound).run_id).toBeUndefined();
				expect(await projectLatestRalplanRun({ cwd, sessionId })).toBeUndefined();
				const draft = "Plan the replacement export";
				const runId = await writeArtifact(cwd, "planner", draft);
				if (retired) {
					expect(runId).not.toBe(sessionId);
					expect(await fs.readdir(historicalDir)).toEqual(historicalFiles!);
					expect(await projectRalplanFinalRun({ cwd, sessionId, runId: sessionId })).toMatchObject({
						source: "ralplan-final",
					});
				} else {
					expect(runId).toBe(sessionId);
				}
				expect(JSON.parse(await readMode()).run_id).toBe(runId);
				expect(await projectLatestRalplanRun({ cwd, sessionId })).toMatchObject({
					source: "ralplan-run",
					objective: draft,
					provenance: { runId, stage: "planner" },
				});
			});
		});
	}

	for (const activation of ["hook", "native"] as const) {
		it(`does not recover a final contract after retirement and ${activation} activation`, async () => {
			await withTempCwd(async root => {
				const cwd = await fs.realpath(root);
				const sessionId = SESSION_ID;
				const statePath = modeStatePath(cwd, sessionId, "ralplan");
				const project = () => projectLatestRalplanRun({ cwd, sessionId });
				const first = await runNativeRalplanCommand(["--session-id", sessionId, "Plan the old export"], cwd);
				expect(first.status, first.stderr).toBe(0);
				const oldObjective = "Plan the old export";
				const oldRunId = await writeArtifact(cwd, "final", oldObjective);
				expect(oldRunId).toBe(sessionId);
				expect(await project()).toMatchObject({ source: "ralplan-final", objective: oldObjective });

				const { intent, stateSha256 } = await prepareRetirement(cwd);
				const retired = await completeRestartCleanup(cwd, intent, intent.successorSessionId, {
					agentDir: path.join(cwd, "profile"),
				});
				expect(retired.settled).toBe(true);
				expect(retired.outcome.failed).toEqual([]);
				expect(JSON.parse(await fs.readFile(statePath, "utf-8"))).toMatchObject({
					active: false,
					run_id: oldRunId,
					ralplan_clear_from_sha256: stateSha256,
				});
				expect(await project()).toBeUndefined();

				const newObjective = "Plan the replacement export";
				if (activation === "hook") {
					expect((await ensureWorkflowSkillActivationSeed({ cwd, sessionId, skill: "ralplan" })).seeded).toBe(
						true,
					);
				} else {
					const result = await runNativeRalplanCommand(["--session-id", sessionId, newObjective], cwd);
					expect(result.status, result.stderr).toBe(0);
				}
				expect(await liveRalplan(cwd)).toMatchObject({ active: true, phase: "planner" });
				expect(await project()).toBeUndefined();

				const newRunId = await writeArtifact(cwd, "planner", newObjective);
				expect(newRunId).not.toBe(oldRunId);
				expect(await project()).toMatchObject({
					source: "ralplan-run",
					objective: newObjective,
					provenance: { runId: newRunId, stage: "planner" },
					nextAction: { actionClass: "reconcile-intent" },
				});
				expect(await projectRalplanFinalRun({ cwd, sessionId, runId: oldRunId })).toMatchObject({
					source: "ralplan-final",
					objective: oldObjective,
				});
			});
		});
	}

	it("uses legacy projection fallback for the retirement control, not for a modern mode without a run ID", async () => {
		await withTempCwd(async root => {
			const cwd = await fs.realpath(root);
			const sessionId = SESSION_ID;
			const objective = "Recover a historical final export contract";
			const runId = await writeArtifact(cwd, "final", objective);
			const statePath = modeStatePath(cwd, sessionId, "ralplan");
			const legacy = { version: 1, skill: "ralplan", active: true, current_phase: "planner", session_id: sessionId };
			await Bun.write(statePath, JSON.stringify(legacy));
			expect(await projectLatestRalplanRun({ cwd, sessionId })).toMatchObject({
				source: "ralplan-final",
				objective,
				provenance: { runId },
			});

			await Bun.write(statePath, JSON.stringify({ ...legacy, ralplan_generation: randomUUID() }));
			expect(await projectLatestRalplanRun({ cwd, sessionId })).toBeUndefined();

			await Bun.write(statePath, JSON.stringify(legacy));
			expect(await writeArtifact(cwd, "planner", "Continue the legacy export plan")).toBe(runId);
			expect(await projectLatestRalplanRun({ cwd, sessionId })).toMatchObject({
				source: "ralplan-final",
				objective,
				provenance: { runId },
			});
		});
	});
});

describe("Ultragoal activation retirement", () => {
	it.each([
		"skill hook",
		"native handoff",
	])("publishes coherent native goals before retirement after %s", async seed => {
		await withTempCwd(async root => {
			const cwd = await fs.realpath(root);
			const sessionId = SESSION_ID;
			if (seed === "skill hook") {
				expect((await ensureWorkflowSkillActivationSeed({ cwd, sessionId, skill: "ultragoal" })).seeded).toBe(true);
			} else {
				await fs.mkdir(path.join(cwd, ".gjc"), { recursive: true });
				await fs.writeFile(path.join(cwd, ".gjc", "config.yml"), "gjc:\n  ralplan:\n    autoHandoff: ultragoal\n");
				const planned = await runNativeRalplanCommand(
					["--session-id", sessionId, "Plan chart export", "--json"],
					cwd,
				);
				expect(planned.status, planned.stderr).toBe(0);
				const { run_id: runId } = JSON.parse(planned.stdout ?? "{}");
				expect(typeof runId).toBe("string");
				const artifactPath = path.join(cwd, "export-plan.md");
				await fs.writeFile(artifactPath, "# Chart export\n\nImplement and verify the chart export.\n");
				const final = await runNativeRalplanCommand(
					[
						"--session-id",
						sessionId,
						"--write",
						"--stage",
						"final",
						"--stage_n",
						"1",
						"--artifact",
						artifactPath,
						"--run-id",
						runId,
						"--json",
					],
					cwd,
				);
				expect(final.status, final.stderr).toBe(0);
				const handoff = await runNativeStateCommand(
					["handoff", "--mode", "ralplan", "--to", "ultragoal", "--session-id", sessionId, "--json"],
					cwd,
				);
				expect(handoff.status, handoff.stderr).toBe(0);
			}
			const modePath = modeStatePath(cwd, sessionId, "ultragoal");
			const entryPath = activeEntryPath(cwd, sessionId, "ultragoal");
			const readPair = async () => {
				const mode = JSON.parse(await fs.readFile(modePath, "utf-8"));
				const entry = JSON.parse(await fs.readFile(entryPath, "utf-8"));
				return { mode, entry };
			};
			const initial = await readPair();
			expect(initial.entry).toMatchObject({
				phase: "goal-planning",
				receipt: { mutation_id: initial.mode.receipt.mutation_id },
			});
			await startUltragoal(cwd, "Verify the chart export");
			const published = await readPair();
			expect(published.entry).toMatchObject({
				phase: "pending",
				receipt: { mutation_id: published.mode.receipt.mutation_id },
			});
			if (seed === "native handoff") {
				expect(published.entry).toMatchObject({ handoff_from: "ralplan", handoff_at: initial.mode.handoff_at });
			}
			expect(published.entry.receipt.mutation_id).not.toBe(initial.mode.receipt.mutation_id);
			expect(published.entry.source_state_revision).toBeGreaterThan(initial.entry.source_state_revision);
			const status = await withUltragoalSession(() => runNativeUltragoalCommand(["status", "--json"], cwd));
			expect(status.status, status.stderr).toBe(0);
			const refreshed = await readPair();
			expect(refreshed.entry).toMatchObject({
				activated_at: published.entry.activated_at,
				receipt: { mutation_id: published.mode.receipt.mutation_id },
			});
			const stale = await activeStateModule.syncSkillActiveState({
				cwd,
				sessionId,
				skill: "ultragoal",
				active: true,
				phase: "goal-planning",
				sourceRevision: initial.entry.source_state_revision,
				receipt: initial.entry.receipt,
			});
			expect(stale).toMatchObject({ written: false, reason: "stale-skip" });
			expect((await readPair()).entry).toEqual(refreshed.entry);
			const { intent, target } = await prepareRetirement(cwd);
			expect(target.ultragoalProjectionSha256).toMatch(/^[a-f0-9]{64}$/);
			const retired = await completeRestartCleanup(cwd, intent, intent.successorSessionId, {
				agentDir: path.join(cwd, "profile"),
			});
			expect(retired.outcome).toMatchObject({ superseded: [{ skill: "ultragoal" }], failed: [] });
			expect(retired.settled).toBe(true);
			expect(await Bun.file(entryPath).exists()).toBe(false);
			await expect(startNextUltragoalGoal({ cwd, sessionId })).rejects.toThrow(/superseded/);
		});
	});

	for (const scenario of ["without retirement", "after retirement", "after retirement with a replacement"] as const) {
		it(`handles delayed hook projection ${scenario}`, async () => {
			await withTempCwd(async cwd => {
				const modePath = modeStatePath(cwd, SESSION_ID, "ultragoal");
				const entryPath = activeEntryPath(cwd, SESSION_ID, "ultragoal");
				const modeWritten = Promise.withResolvers<void>();
				const resumeHook = Promise.withResolvers<void>();
				const lock = stateWriter.withWorkflowStateLock;
				const pause = spyOn(stateWriter, "withWorkflowStateLock").mockImplementation(async (file, fn, options) => {
					const result = await lock(file, fn, options);
					if (file === modePath) {
						pause.mockRestore();
						// Pause after the hook's actual mode write released its lock, before it can publish.
						modeWritten.resolve();
						await resumeHook.promise;
					}
					return result;
				});
				const activation = ensureWorkflowSkillActivationSeed({ cwd, sessionId: SESSION_ID, skill: "ultragoal" });
				try {
					await Promise.race([modeWritten.promise, activation]);
					const hookMode = await fs.readFile(modePath, "utf-8");
					expect(JSON.parse(hookMode)).toMatchObject({ active: true, receipt: { owner: "gjc-hook" } });
					expect(await Bun.file(entryPath).exists()).toBe(false);
					if (scenario === "without retirement") {
						resumeHook.resolve();
						expect((await activation).seeded).toBe(true);
						expect(await fs.readFile(modePath, "utf-8")).toBe(hookMode);
						expect(listActiveSkills(await readVisibleSkillActiveState(cwd, SESSION_ID))).toMatchObject([
							{ skill: "ultragoal", active: true },
						]);
						return;
					}

					await startUltragoal(cwd, "Verify the chart export");
					const { intent } = await prepareRetirement(cwd);
					const retired = await completeRestartCleanup(cwd, intent, intent.successorSessionId, {
						agentDir: path.join(cwd, "profile"),
					});
					expect(retired.settled).toBe(true);
					expect(retired.outcome.superseded).toMatchObject([{ skill: "ultragoal" }]);
					expect(retired.outcome.failed).toEqual([]);
					if (scenario === "after retirement with a replacement") {
						// A replacement can have a committed active mode while its projection is still missing.
						const skipProjection = spyOn(activeStateModule, "syncSkillActiveState").mockResolvedValueOnce(
							undefined,
						);
						try {
							await startUltragoal(cwd, "Verify a replacement export");
							expect(skipProjection).toHaveBeenCalledTimes(1);
						} finally {
							skipProjection.mockRestore();
						}
						expect(JSON.parse(await fs.readFile(modePath, "utf-8"))).toMatchObject({ active: true });
					}
					expect(await Bun.file(entryPath).exists()).toBe(false);
					const beforeResume = await snapshotTree(path.join(cwd, ".gjc"));
					resumeHook.resolve();
					await expect(activation).rejects.toThrow("Ultragoal activation was superseded");
					expect(await snapshotTree(path.join(cwd, ".gjc"))).toEqual(beforeResume);
					expect(await Bun.file(entryPath).exists()).toBe(false);
					expect(
						listActiveSkills(await readVisibleSkillActiveState(cwd, SESSION_ID, { bypassCache: true })),
					).toEqual([]);
				} finally {
					pause.mockRestore();
					resumeHook.resolve();
					await activation.catch(() => undefined);
				}
			});
		});
	}

	it("serializes a projection-only subskill edit with retirement of its Ultragoal run", async () => {
		await withTempCwd(async cwd => {
			await startUltragoal(cwd, "Verify the chart export");
			const modePath = modeStatePath(cwd, SESSION_ID, "ultragoal");
			const entryPath = activeEntryPath(cwd, SESSION_ID, "ultragoal");
			const mode = await fs.readFile(modePath, "utf-8");
			const original = JSON.parse(await fs.readFile(entryPath, "utf-8"));
			// This is the projection-only edit used when an AgentSession skill prompt binds subskills.
			const attach = () =>
				activeStateModule.syncSkillActiveState({
					cwd,
					skill: "ultragoal",
					active: true,
					phase: "pending",
					sessionId: SESSION_ID,
					active_subskills: [
						{
							plugin: "chart-export",
							subskillName: "verify",
							parent: "ultragoal",
							bindsTo: "executor",
							phase: "pending",
							activationArg: "verify",
							scope: "project",
							extensionId: "skill:chart-export/verify",
							expectedDigest: "a".repeat(64),
						},
					],
				});
			expect(await attach()).toMatchObject({ written: true });
			expect(await fs.readFile(modePath, "utf-8")).toBe(mode);
			const attached = JSON.parse(await fs.readFile(entryPath, "utf-8"));
			expect(listActiveSkills(await readVisibleSkillActiveState(cwd, SESSION_ID))).toMatchObject([
				{ skill: "ultragoal", active_subskills: [{ subskillName: "verify" }] },
			]);
			const { intent } = await prepareRetirement(cwd);
			const removalPending = Promise.withResolvers<void>();
			const resumeRemoval = Promise.withResolvers<void>();
			const remove = stateWriter.removeActiveEntry;
			const pause = spyOn(stateWriter, "removeActiveEntry").mockImplementation(async (...args) => {
				if (args[0] === cwd && args[2] === "ultragoal") {
					removalPending.resolve();
					await resumeRemoval.promise;
				}
				return remove(...args);
			});
			const retiring = completeRestartCleanup(cwd, intent, intent.successorSessionId, {
				agentDir: path.join(cwd, "profile"),
			});
			try {
				await Promise.race([removalPending.promise, retiring]);
				expect(JSON.parse(await fs.readFile(modePath, "utf-8"))).toMatchObject({ active: false });
				expect(await Bun.file(entryPath).exists()).toBe(true);
				const editWaiting = Promise.withResolvers<void>();
				const lock = stateWriter.withWorkflowStateLock;
				const observe = spyOn(stateWriter, "withWorkflowStateLock").mockImplementation((file, fn, options) => {
					if (path.resolve(cwd, file) === modePath) editWaiting.resolve();
					return lock(file, fn, options);
				});
				const edit = attach();
				try {
					// The real clear still holds mode ownership; an unfenced edit would finish here.
					await Promise.race([editWaiting.promise, edit]);
					resumeRemoval.resolve();
					expect(await edit).toBeUndefined();
				} finally {
					observe.mockRestore();
					resumeRemoval.resolve();
					await edit;
				}
				const retired = await retiring;
				expect(retired.settled).toBe(true);
				expect(retired.outcome.superseded).toMatchObject([{ skill: "ultragoal" }]);
				expect(retired.outcome.failed).toEqual([]);
				expect(await attach()).toBeUndefined();
				expect(attached).toMatchObject({ activated_at: original.activated_at, receipt: original.receipt });
				expect(await Bun.file(entryPath).exists()).toBe(false);
				expect(listActiveSkills(await readVisibleSkillActiveState(cwd, SESSION_ID, { bypassCache: true }))).toEqual(
					[],
				);
			} finally {
				pause.mockRestore();
				resumeRemoval.resolve();
				await retiring;
			}
		});
	});
});

describe("Ultragoal status retirement", () => {
	it("does not recreate a projection after concurrent creation and retirement from an absent directory", async () => {
		await withUltragoalSession(() =>
			withTempCwd(async cwd => {
				const { dir, goalsPath } = getUltragoalPaths(cwd, SESSION_ID);
				const missingDirectoryObserved = Promise.withResolvers<void>();
				const releaseMissingDirectory = Promise.withResolvers<void>();
				const unownedPublicationReady = Promise.withResolvers<void>();
				const releasePublication = Promise.withResolvers<void>();
				const lstat = fs.lstat;
				let observedAbsence = false;
				const directory = spyOn(fs, "lstat").mockImplementation((async (file, options) => {
					try {
						return await lstat(file, options);
					} catch (error) {
						if (!observedAbsence && file === dir && (error as NodeJS.ErrnoException).code === "ENOENT") {
							observedAbsence = true;
							missingDirectoryObserved.resolve();
							await releaseMissingDirectory.promise;
						}
						throw error;
					}
				}) as typeof fs.lstat);
				const status = runNativeUltragoalCommand(["status", "--json"], cwd);
				let publication: { mockRestore(): void } | undefined;
				try {
					await Promise.race([missingDirectoryObserved.promise, status]);
					expect(observedAbsence).toBe(true);
					// Run the real producer while status is paused at the stale ENOENT.
					await startUltragoal(cwd, "Verify the chart export");
					const reconcile = stateRuntime.reconcileWorkflowSkillState;
					publication = spyOn(stateRuntime, "reconcileWorkflowSkillState").mockImplementation(async options => {
						if (
							options.cwd === cwd &&
							options.mode === "ultragoal" &&
							options.active &&
							!options.ultragoalPlanSha256
						) {
							unownedPublicationReady.resolve();
							await releasePublication.promise;
						}
						return reconcile(options);
					});
					releaseMissingDirectory.resolve();
					// Let an unlocked status build its active payload, but do not write it yet.
					await Promise.race([unownedPublicationReady.promise, status]);
					const { intent } = await prepareRetirement(cwd);
					const retired = await completeRestartCleanup(cwd, intent, intent.successorSessionId, {
						agentDir: path.join(cwd, "profile"),
					});
					expect(retired.settled).toBe(true);
					expect(retired.outcome.superseded.map(run => run.skill)).toEqual(["ultragoal"]);
					expect(retired.outcome.failed).toEqual([]);
					const modePath = modeStatePath(cwd, SESSION_ID, "ultragoal");
					const entryPath = activeEntryPath(cwd, SESSION_ID, "ultragoal");
					const retiredMode = await fs.readFile(modePath, "utf-8");
					const retiredPlan = await fs.readFile(goalsPath, "utf-8");
					expect(JSON.parse(retiredMode).active).toBe(false);
					expect(await Bun.file(entryPath).exists()).toBe(false);
					releasePublication.resolve();
					const originalStatus = await status;
					expect(originalStatus.status, originalStatus.stderr).toBe(0);
					expect(JSON.parse(originalStatus.stdout ?? "")).toMatchObject({ exists: false, status: "missing" });
					expect(await fs.readFile(modePath, "utf-8")).toBe(retiredMode);
					expect(await fs.readFile(goalsPath, "utf-8")).toBe(retiredPlan);
					expect(await Bun.file(entryPath).exists()).toBe(false);
					expect(
						listActiveSkills(await readVisibleSkillActiveState(cwd, SESSION_ID, { bypassCache: true })),
					).toEqual([]);
					await expect(startNextUltragoalGoal({ cwd, sessionId: SESSION_ID })).rejects.toThrow(/superseded/);
				} finally {
					releaseMissingDirectory.resolve();
					releasePublication.resolve();
					directory.mockRestore();
					publication?.mockRestore();
					await status;
				}
			}),
		);
	});

	it("creates no state when the directory is absent before retirement", async () => {
		await withUltragoalSession(() =>
			withTempCwd(async cwd => {
				const result = await runNativeUltragoalCommand(["status", "--json"], cwd);
				expect(result.status, result.stderr).toBe(0);
				expect(JSON.parse(result.stdout ?? "")).toMatchObject({ exists: false, status: "missing" });
				expect(await fs.readdir(cwd)).toEqual([]);
			}),
		);
	});

	it.each([
		"successful",
		"interrupted",
	] as const)("keeps ask and pause allowed after %s mode-only retirement repair", async repair => {
		await withUltragoalSession(() =>
			withTempCwd(async cwd => {
				const modePath = modeStatePath(cwd, SESSION_ID, "ultragoal");
				const { dir } = getUltragoalPaths(cwd, SESSION_ID);
				const scope = { sessionId: SESSION_ID };
				const seed = await ensureWorkflowSkillActivationSeed({ cwd, ...scope, skill: "ultragoal" });
				expect(seed.seeded).toBe(true);
				const modeBefore = await fs.readFile(modePath, "utf-8");
				expect(JSON.parse(modeBefore).active).toBe(true);
				expect(await isUltragoalAskBlocked(cwd, scope)).toMatchObject({ active: false, source: "absent" });
				expect(await isUltragoalPauseBlocked(cwd, scope)).toMatchObject({ blocked: false });

				const physicalModePath = await fs.realpath(modePath);
				const rename = fs.rename;
				let interrupted = false;
				const publication = spyOn(fs, "rename").mockImplementation(async (from, to) => {
					if (repair === "interrupted" && String(to) === physicalModePath) {
						interrupted = true;
						throw new Error("interrupted mode-only retirement repair");
					}
					await rename(from, to);
				});
				const stderr = spyOn(process.stderr, "write").mockReturnValue(true);
				try {
					const result = await runNativeUltragoalCommand(["status", "--json"], cwd);
					expect(result.status, result.stderr).toBe(0);
					expect(JSON.parse(result.stdout ?? "")).toMatchObject({ exists: false, status: "missing" });
					if (repair === "interrupted") {
						expect(interrupted).toBe(true);
						expect(stderr).toHaveBeenCalledWith(
							expect.stringContaining(
								"ultragoal state reconciliation failed: interrupted mode-only retirement repair",
							),
						);
						expect(await fs.readFile(modePath, "utf-8")).toBe(modeBefore);
					} else {
						expect(JSON.parse(await fs.readFile(modePath, "utf-8"))).toMatchObject({
							active: false,
							current_phase: "missing",
							status: "missing",
						});
						expect(await Bun.file(activeEntryPath(cwd, SESSION_ID, "ultragoal")).exists()).toBe(false);
					}
				} finally {
					stderr.mockRestore();
					publication.mockRestore();
				}

				expect(await isUltragoalAskBlocked(cwd, scope)).toMatchObject({ active: false, source: "absent" });
				expect(await isUltragoalPauseBlocked(cwd, scope)).toMatchObject({ blocked: false });
				await expect(fs.lstat(dir)).rejects.toMatchObject({ code: "ENOENT" });
			}),
		);
	});

	it("publishes a present plan's projection before retirement without modifying its plan or ledger", async () => {
		await withUltragoalSession(() =>
			withTempCwd(async cwd => {
				await createUltragoalPlan({ cwd, sessionId: SESSION_ID, brief: "Verify the chart export" });
				const modePath = modeStatePath(cwd, SESSION_ID, "ultragoal");
				const { goalsPath, ledgerPath } = getUltragoalPaths(cwd, SESSION_ID);
				const plan = await fs.readFile(goalsPath, "utf-8");
				const ledger = await fs.readFile(ledgerPath, "utf-8");
				expect(await Bun.file(modePath).exists()).toBe(false);

				const result = await runNativeUltragoalCommand(["status", "--json"], cwd);
				expect(result.status, result.stderr).toBe(0);
				expect(JSON.parse(result.stdout ?? "")).toMatchObject({ exists: true, status: "pending" });
				expect(JSON.parse(await fs.readFile(modePath, "utf-8"))).toMatchObject({ active: true, status: "pending" });
				expect(
					listActiveSkills(await readVisibleSkillActiveState(cwd, SESSION_ID, { bypassCache: true })),
				).toMatchObject([{ skill: "ultragoal", active: true }]);
				expect(await fs.readFile(goalsPath, "utf-8")).toBe(plan);
				expect(await fs.readFile(ledgerPath, "utf-8")).toBe(ledger);
			}),
		);
	});
});

describe("Ultragoal succession retirement", () => {
	for (const projected of [true, false]) {
		for (const timing of ["before capture", "during cleanup", "unfenced"] as const) {
			it(`handles ${projected ? "projected" : "unprojected"} plan retirement with succession ${timing}`, async () => {
				await withTempCwd(async root => {
					const cwd = await fs.realpath(root);
					const targetRepo = path.join(cwd, "target");
					await fs.mkdir(targetRepo);
					await Bun.$`git init -q`.cwd(cwd).quiet();
					await Bun.$`git init -q`.cwd(targetRepo).quiet();
					const brief = "Verify the chart export";
					if (projected) await startUltragoal(cwd, brief);
					else await createUltragoalPlan({ cwd, sessionId: SESSION_ID, brief });

					const { dir, goalsPath } = getUltragoalPaths(cwd, SESSION_ID);
					const modePath = modeStatePath(cwd, SESSION_ID, "ultragoal");
					const entryPath = activeEntryPath(cwd, SESSION_ID, "ultragoal");
					const offer = () =>
						offerUltragoalSuccession({
							cwd,
							sessionId: SESSION_ID,
							targetRepositoryPath: targetRepo,
							goalIds: ["G001"],
							authorization:
								"The release lead authorized moving the chart export verification to the target repo.",
							authorizedBy: "human:release-lead",
						});
					let offered: UltragoalSuccessionOfferResult | undefined;
					let beforeOfferPreservation: Record<string, string> | undefined;
					const commitOffer = async () => {
						offered = await offer();
						beforeOfferPreservation = await snapshotTree(dir);
					};
					if (timing === "before capture") await commitOffer();
					const runs = await captureRestartTargets(cwd, SESSION_ID);
					if (!Array.isArray(runs) || runs.length !== 1) throw new Error("expected one captured plan");
					expect(runs[0]).toMatchObject({ skill: "ultragoal", planSha256: await modeStateDigest(goalsPath) });
					expect(Boolean(runs[0].unprojected)).toBe(!projected);
					const intent = await prepareRestartCleanup({
						cwd,
						sourceSessionId: SESSION_ID,
						sourceArtifact: "audit",
						successorSessionId: "successor",
						seedId: randomUUID(),
						runs,
					});
					const modeBefore = projected ? await fs.readFile(modePath, "utf-8") : undefined;
					const entryBefore = projected ? await fs.readFile(entryPath, "utf-8") : undefined;
					const lock = stateWriter.withWorkflowStateLock;
					const race =
						timing === "during cleanup"
							? spyOn(stateWriter, "withWorkflowStateLock").mockImplementation(async (file, fn, options) => {
									if (file === goalsPath) {
										race?.mockRestore();
										// The real offer takes plan ownership first, after cleanup has reached the lock.
										await commitOffer();
									}
									return lock(file, fn, options);
								})
							: undefined;
					const notices: unknown[] = [];
					const result = await completeRestartCleanup(cwd, intent, intent.successorSessionId, {
						agentDir: path.join(cwd, "profile"),
						onUnresolved: outcome => {
							notices.push(outcome.failed);
						},
					}).finally(() => race?.mockRestore());

					if (timing === "unfenced") {
						expect(result).toMatchObject({
							settled: true,
							outcome: { superseded: [{ skill: "ultragoal" }], failed: [] },
						});
						expect(JSON.parse(await fs.readFile(goalsPath, "utf-8"))).toMatchObject({
							supersededPlanSha256: runs[0].planSha256,
						});
						expect(await Bun.file(entryPath).exists()).toBe(false);
						await expect(offer()).rejects.toMatchObject({ code: "invalid_selection" });
						return;
					}
					if (!offered) throw new Error("expected a committed succession offer");
					const adopted = await adoptUltragoalSuccession({
						cwd: targetRepo,
						sessionId: "adopting-session",
						offerPath: offered.offerPath,
					});
					expect(adopted).toMatchObject({
						operationId: offered.operationId,
						goalMap: [{ sourceGoalId: "G001", targetGoalId: "G001" }],
						plan: { goals: [{ id: "G001", status: "pending" }] },
					});
					expect(await offer()).toMatchObject({ operationId: offered.operationId, reconciled: true });
					if (!beforeOfferPreservation) throw new Error("Missing succession snapshot");
					expect(await snapshotTree(dir)).toEqual(beforeOfferPreservation);
					if (projected) {
						if (!modeBefore || !entryBefore) throw new Error("Missing projected workflow snapshot");
						expect(await fs.readFile(modePath, "utf-8")).toBe(modeBefore);
						expect(await fs.readFile(entryPath, "utf-8")).toBe(entryBefore);
					} else {
						expect(await Bun.file(modePath).exists()).toBe(false);
						expect(await Bun.file(entryPath).exists()).toBe(false);
					}
					expect(result.settled).toBe(true);
					expect(result.outcome.superseded).toEqual([]);
					expect(result.outcome.failed).toMatchObject([
						{ skill: "ultragoal", kind: "unconfirmed", error: expect.stringContaining("succession offer") },
					]);
					expect(notices).toEqual([result.outcome.failed]);
				});
			});
		}
	}
});

describe("restart retirement", () => {
	for (const replacement of [false, true]) {
		it(
			replacement
				? "preserves the replacement of a Ralplan hidden by Ultragoal at capture"
				: "retires the captured Ralplan hidden by Ultragoal at capture",
			async () => {
				await withTempCwd(async cwd => {
					await startUltragoal(cwd, "Verify the chart export");
					const seedRalplan = async (task: string) => {
						const seed = await runNativeRalplanCommand(["--session-id", SESSION_ID, task], cwd);
						expect(seed.status, seed.stderr).toBe(0);
						const visible = listActiveSkills(await readVisibleSkillActiveState(cwd, SESSION_ID));
						expect(visible.map(entry => entry.skill)).toEqual(["ultragoal"]);
					};
					await seedRalplan("Plan a second chart export");
					const statePath = modeStatePath(cwd, SESSION_ID, "ralplan");
					const entryPath = activeEntryPath(cwd, SESSION_ID, "ralplan");
					const original = JSON.parse(await fs.readFile(entryPath, "utf-8"));
					expect(original).toMatchObject({
						active: true,
						activated_at: expect.any(String),
						ralplan_generation: expect.any(String),
					});
					const originalDigest = await modeStateDigest(statePath);
					const runs = await captureRestartTargets(cwd, SESSION_ID);
					if (!Array.isArray(runs)) throw new Error("expected captured workflows");
					const intent = await prepareRestartCleanup({
						cwd,
						sourceSessionId: SESSION_ID,
						sourceArtifact: "audit",
						successorSessionId: "successor",
						seedId: randomUUID(),
						runs,
					});
					if (replacement) await seedRalplan("Plan a replacement chart export");
					const beforeMode = await fs.readFile(statePath, "utf-8");
					const beforeEntry = await fs.readFile(entryPath, "utf-8");
					const result = await completeRestartCleanup(cwd, intent, intent.successorSessionId, {
						agentDir: path.join(cwd, "profile"),
					});
					expect(result.settled).toBe(true);
					await expect(startNextUltragoalGoal({ cwd, sessionId: SESSION_ID })).rejects.toThrow(/superseded/);
					if (replacement) {
						const newer = JSON.parse(beforeEntry);
						expect(newer.ralplan_generation).not.toBe(original.ralplan_generation);
						expect(result.outcome.superseded.map(entry => entry.skill)).toEqual(["ultragoal"]);
						expect(result.outcome.failed).toMatchObject([{ skill: "ralplan", kind: "unconfirmed" }]);
						expect(await fs.readFile(statePath, "utf-8")).toBe(beforeMode);
						expect(await fs.readFile(entryPath, "utf-8")).toBe(beforeEntry);
						expect(await liveRalplan(cwd)).toMatchObject({ ralplan_generation: newer.ralplan_generation });
					} else {
						expect(await liveRalplan(cwd)).toBeUndefined();
						expect(await Bun.file(entryPath).exists()).toBe(false);
						expect(JSON.parse(await fs.readFile(statePath, "utf-8"))).toMatchObject({
							active: false,
							ralplan_clear_from_sha256: originalDigest,
						});
						expect(result.outcome.superseded.map(entry => entry.skill)).toEqual(["ultragoal", "ralplan"]);
						expect(result.outcome.failed).toEqual([]);
					}
					expect(runs.find(target => target.skill === "ralplan")).toEqual({
						skill: "ralplan",
						activatedAt: original.activated_at,
						ralplanGeneration: original.ralplan_generation,
						stateSha256: originalDigest,
					});
				});
			},
		);
	}

	for (const replacement of [false, true]) {
		it(
			replacement
				? "preserves a replacement after a restamped Ralplan clear was interrupted"
				: "retries an interrupted clear of the restamped Ralplan generation",
			async () => {
				await withTempCwd(async cwd => {
					const seed = await runNativeRalplanCommand(["--session-id", SESSION_ID, "Plan the chart export"], cwd);
					expect(seed.status, seed.stderr).toBe(0);
					const { intent, target, activatedAt, stateSha256 } = await prepareRetirement(cwd);
					const statePath = modeStatePath(cwd, SESSION_ID, "ralplan");
					expect(target.ralplanGeneration).toBeDefined();
					await Bun.sleep(5);
					const write = await runNativeRalplanCommand(
						[
							"--session-id",
							SESSION_ID,
							"--write",
							"--stage",
							"planner",
							"--stage_n",
							"1",
							"--artifact",
							"# Plan",
						],
						cwd,
					);
					expect(write.status, write.stderr).toBe(0);
					const restamped = await liveRalplan(cwd);
					expect(restamped?.activated_at).toBeDefined();
					expect(restamped?.activated_at).not.toBe(activatedAt);
					expect(restamped?.ralplan_generation).toBe(target.ralplanGeneration);
					expect(await modeStateDigest(statePath)).toBe(stateSha256);
					const projectionPath = activeEntryPath(cwd, SESSION_ID, "ralplan");
					const projection = await fs.readFile(projectionPath, "utf-8");

					const sync = spyOn(activeStateModule, "syncSkillActiveState").mockRejectedValue(
						new Error("interrupted projection retirement"),
					);
					try {
						const first = await completeRestartCleanup(cwd, intent, intent.successorSessionId, {
							agentDir: path.join(cwd, "profile"),
						});
						expect(first.settled).toBe(false);
						expect(first.outcome.failed).toMatchObject([{ skill: "ralplan", kind: "close" }]);
					} finally {
						sync.mockRestore();
					}
					const interrupted = await fs.readFile(statePath, "utf-8");
					expect(JSON.parse(interrupted)).toMatchObject({ active: false, ralplan_clear_from_sha256: stateSha256 });
					expect(await fs.readFile(projectionPath, "utf-8")).toBe(projection);
					expect(await liveActivatedAt(cwd)).toBe(restamped?.activated_at);

					const wrong = await supersedeActiveWorkflows(cwd, SESSION_ID, "audit", [
						{ ...target, stateSha256: "0".repeat(64) },
					]);
					expect(wrong.superseded).toEqual([]);
					expect(wrong.failed).toMatchObject([{ skill: "ralplan", kind: "unconfirmed" }]);
					expect(await fs.readFile(statePath, "utf-8")).toBe(interrupted);
					expect(await fs.readFile(projectionPath, "utf-8")).toBe(projection);
					expect(await liveActivatedAt(cwd)).toBe(restamped?.activated_at);

					if (replacement) {
						const newer = await runNativeRalplanCommand(
							["--session-id", SESSION_ID, "Plan a replacement export"],
							cwd,
						);
						expect(newer.status, newer.stderr).toBe(0);
						expect((await liveRalplan(cwd))?.ralplan_generation).not.toBe(target.ralplanGeneration);
					}
					const beforeRetry = await liveRalplan(cwd);
					const beforeRetryMode = await fs.readFile(statePath, "utf-8");
					const pending = await readRestartCleanupIntent(cwd, SESSION_ID, intent.seedId);
					if (pending?.status !== "pending") throw new Error("expected pending retirement");
					const notices: unknown[] = [];
					const retry = await completeRestartCleanup(cwd, pending, intent.successorSessionId, {
						agentDir: path.join(cwd, "profile"),
						onUnresolved: outcome => {
							notices.push(outcome.failed);
						},
					});
					expect(retry.settled).toBe(true);
					if (replacement) {
						expect(retry.outcome.superseded).toEqual([]);
						expect(notices).toMatchObject([[{ skill: "ralplan", kind: "unconfirmed" }]]);
						expect(await liveRalplan(cwd)).toEqual(beforeRetry);
						expect(await fs.readFile(statePath, "utf-8")).toBe(beforeRetryMode);
					} else {
						expect(retry.outcome.superseded).toMatchObject([{ skill: "ralplan" }]);
						expect(notices).toEqual([]);
						expect(await liveRalplan(cwd)).toBeUndefined();
					}
				});
			},
		);
	}

	for (const skill of ["ralplan", "ultragoal"] as const) {
		for (const scenario of ["missing projection", "already cleared", "missing replacement projection"] as const) {
			it(`checks ${skill} mode or plan authority after ${scenario}`, async () => {
				await withTempCwd(async cwd => {
					const start = async (brief: string) => {
						if (skill === "ultragoal") await startUltragoal(cwd, brief);
						else {
							const result = await runNativeRalplanCommand(["--session-id", SESSION_ID, brief], cwd);
							expect(result.status, result.stderr).toBe(0);
						}
					};
					await start("Verify the chart export");
					const { intent, target, activatedAt, stateSha256 } = await prepareRetirement(cwd);
					expect(target.skill).toBe(skill);
					const statePath = modeStatePath(cwd, SESSION_ID, skill);
					const planPath = getUltragoalPaths(cwd, SESSION_ID).goalsPath;
					if (scenario === "already cleared") {
						const result = await runNativeStateCommand(
							[
								"clear",
								"--mode",
								skill,
								"--session-id",
								SESSION_ID,
								"--expect-activated-at",
								activatedAt,
								"--expect-state-sha256",
								stateSha256,
							],
							cwd,
						);
						expect(result.status, result.stderr).toBe(0);
						expect(JSON.parse(await fs.readFile(statePath, "utf-8")).active).toBe(false);
					} else {
						if (scenario === "missing replacement projection") await start("Validate a replacement report");
						const snapshotPath = activeSnapshotPath(cwd, SESSION_ID);
						const snapshot = await fs.readFile(snapshotPath, "utf-8");
						expect(stateWriter.persistedStateRevision(JSON.parse(snapshot))).toBeGreaterThan(0);
						// Lose only the authoritative per-skill entry, leaving the derived snapshot on disk.
						await fs.unlink(activeEntryPath(cwd, SESSION_ID, skill));
						const read = await activeStateModule.readVisibleSkillActiveStateWithStatus(cwd, SESSION_ID);
						expect(read.status).toBe("discarded");
						expect(await fs.readFile(snapshotPath, "utf-8")).toBe(snapshot);
					}
					const modeBefore = await fs.readFile(statePath, "utf-8");
					const planBefore = skill === "ultragoal" ? await fs.readFile(planPath, "utf-8") : undefined;
					if (scenario === "missing replacement projection") {
						expect(await modeStateDigest(statePath)).not.toBe(stateSha256);
						if (skill === "ultragoal") expect(await modeStateDigest(planPath)).not.toBe(target.planSha256);
					}
					const notices: unknown[] = [];
					const result = await completeRestartCleanup(cwd, intent, intent.successorSessionId, {
						agentDir: path.join(cwd, "profile"),
						onUnresolved: outcome => {
							notices.push(outcome.failed);
						},
					});
					const saved = await readRestartCleanupIntent(cwd, SESSION_ID, intent.seedId);
					expect(await fs.readFile(statePath, "utf-8")).toBe(modeBefore);
					if (scenario === "already cleared") {
						expect(result.settled).toBe(true);
						expect(saved?.status).toBe("complete");
						expect(notices).toEqual([]);
						if (skill === "ultragoal") {
							expect(result.outcome.superseded).toMatchObject([{ skill }]);
							await expect(startNextUltragoalGoal({ cwd, sessionId: SESSION_ID })).rejects.toThrow(/superseded/);
						}
					} else {
						const pending = skill === "ultragoal" && scenario === "missing projection";
						expect(result.outcome.superseded).toEqual([]);
						expect(result.outcome.failed).toMatchObject([{ skill, kind: pending ? "close" : "unconfirmed" }]);
						expect(notices).toEqual([result.outcome.failed]);
						expect(result.settled).toBe(!pending);
						expect(saved?.status).toBe(pending ? "pending" : "complete");
						const pointer = path.join(
							sessionStateDir(cwd, intent.successorSessionId),
							"fresh-audit-restart-source.json",
						);
						expect(await Bun.file(pointer).exists()).toBe(pending);
						if (skill === "ultragoal") {
							if (planBefore === undefined) throw new Error("expected Ultragoal plan bytes");
							expect(await fs.readFile(planPath, "utf-8")).toBe(planBefore);
							expect((await getUltragoalStatus(cwd, SESSION_ID)).status).toBe("pending");
						}
					}
				});
			});
		}
	}
});

async function snapshotTree(root: string): Promise<Record<string, string>> {
	const out: Record<string, string> = {};
	for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const file = path.join(entry.parentPath, entry.name);
		out[path.relative(root, file)] = await fs.readFile(file, "utf-8");
	}
	return out;
}
