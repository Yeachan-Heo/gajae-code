import { describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { runNativeRalplanCommand } from "../../src/gjc-runtime/ralplan-runtime";
import {
	activeEntryPath,
	activeSnapshotPath,
	modeStatePath,
	sessionPlansDir,
} from "../../src/gjc-runtime/session-layout";
import {
	ABSENT_MODE_STATE_DIGEST,
	modeStateDigest,
	ralplanClearSourceDigest,
	reconcileWorkflowSkillState,
	runNativeStateCommand,
	STATE_CLEAR_PRECONDITION_FAILED_STATUS,
} from "../../src/gjc-runtime/state-runtime";
import * as stateWriter from "../../src/gjc-runtime/state-writer";
import { runNativeUltragoalCommand } from "../../src/gjc-runtime/ultragoal-runtime";
import { projectLatestRalplanRun, projectRalplanFinalRun } from "../../src/gjc-runtime/workflow-recovery-projection";
import type { SkillActiveEntry } from "../../src/skill-state/active-state";
import * as activeState from "../../src/skill-state/active-state";
import { buildWorkflowStateReceipt } from "../../src/skill-state/workflow-state-contract";

const SESSION_ID = "workflow-run-identity";

// Each case runs real workflow state commands under the state lock.
setDefaultTimeout(30_000);

async function withTempCwd(fn: (cwd: string) => Promise<void>): Promise<void> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-workflow-run-identity-"));
	try {
		await fn(await fs.realpath(dir));
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

async function liveEntry(
	cwd: string,
	mode: "ralplan" | "ultragoal" = "ralplan",
): Promise<SkillActiveEntry | undefined> {
	return activeState
		.listActiveSkills(await activeState.readVisibleSkillActiveState(cwd, SESSION_ID))
		.find(item => item.skill === mode);
}

async function liveActivation(cwd: string, mode: "ralplan" | "ultragoal" = "ralplan"): Promise<string> {
	const activatedAt = (await liveEntry(cwd, mode))?.activated_at;
	if (!activatedAt) throw new Error(`expected a live ${mode} run`);
	return activatedAt;
}

function writeRalplanMode(cwd: string, active: boolean, runId?: string, force = false) {
	return runNativeStateCommand(
		[
			"write",
			"--mode",
			"ralplan",
			"--session-id",
			SESSION_ID,
			"--input",
			JSON.stringify({ active, current_phase: active ? "planner" : "complete", run_id: runId }),
			...(force ? ["--force"] : []),
		],
		cwd,
	);
}

async function startRalplan(cwd: string): Promise<string> {
	const result = await writeRalplanMode(cwd, true);
	expect(result.status, result.stderr).toBe(0);
	return await liveActivation(cwd);
}

async function seedRalplan(cwd: string, task: string): Promise<string> {
	const result = await runNativeRalplanCommand(["--session-id", SESSION_ID, task, "--json"], cwd);
	expect(result.status, result.stderr).toBe(0);
	const { run_id: runId } = JSON.parse(result.stdout ?? "{}") as { run_id?: string };
	if (!runId) throw new Error("expected a Ralplan run ID");
	return runId;
}

async function runUltragoal(cwd: string, ...args: string[]): Promise<void> {
	const previousSession = process.env.GJC_SESSION_ID;
	process.env.GJC_SESSION_ID = SESSION_ID;
	try {
		const result = await runNativeUltragoalCommand(args, cwd);
		expect(result.status, result.stderr).toBe(0);
	} finally {
		if (previousSession === undefined) delete process.env.GJC_SESSION_ID;
		else process.env.GJC_SESSION_ID = previousSession;
	}
}

function clear(cwd: string, activatedAt?: string, stateSha256?: string, mode: "ralplan" | "ultragoal" = "ralplan") {
	return runNativeStateCommand(
		[
			"clear",
			"--mode",
			mode,
			"--session-id",
			SESSION_ID,
			...(activatedAt === undefined ? [] : ["--expect-activated-at", activatedAt]),
			...(stateSha256 === undefined ? [] : ["--expect-state-sha256", stateSha256]),
		],
		cwd,
	);
}

async function snapshotTree(root: string): Promise<Record<string, string>> {
	const out: Record<string, string> = {};
	for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const file = path.join(entry.parentPath, entry.name);
		out[path.relative(root, file)] = await fs.readFile(file, "utf-8");
	}
	return out;
}

describe("gjc state guarded clear", () => {
	it("clears a live Ralplan run with only a matching mode digest", async () => {
		await withTempCwd(async cwd => {
			await startRalplan(cwd);
			const modePath = modeStatePath(cwd, SESSION_ID, "ralplan");
			const result = await clear(cwd, undefined, await modeStateDigest(modePath));
			expect(result.status, result.stderr).toBe(0);
			expect(await Bun.file(modePath).json()).toMatchObject({ active: false, current_phase: "complete" });
			expect(await liveEntry(cwd)).toBeUndefined();
		});
	});

	it("requires the matching mode digest when a replacement reuses the activation timestamp", async () => {
		await withTempCwd(async cwd => {
			const activatedAt = await startRalplan(cwd);
			const first = await liveEntry(cwd);
			if (!first?.ralplan_generation) throw new Error("expected a live Ralplan generation");
			const modePath = modeStatePath(cwd, SESSION_ID, "ralplan");
			const firstDigest = await modeStateDigest(modePath);
			const unguarded = await clear(cwd);
			expect(unguarded.status, unguarded.stderr).toBe(0);
			expect(await liveEntry(cwd)).toBeUndefined();

			const sync = activeState.syncSkillActiveState;
			const clock = spyOn(activeState, "syncSkillActiveState").mockImplementationOnce(options =>
				sync({ ...options, nowIso: activatedAt }),
			);
			try {
				expect(await startRalplan(cwd)).toBe(activatedAt);
			} finally {
				clock.mockRestore();
			}
			const replacement = await liveEntry(cwd);
			if (!replacement?.ralplan_generation) throw new Error("expected a replacement Ralplan generation");
			expect(replacement.ralplan_generation).not.toBe(first.ralplan_generation);
			const replacementDigest = await modeStateDigest(modePath);
			expect(replacementDigest).not.toBe(firstDigest);
			const root = path.join(cwd, ".gjc");
			const before = await snapshotTree(root);

			const timestampOnly = await clear(cwd, activatedAt);
			expect(timestampOnly.status, timestampOnly.stderr).toBe(2);
			expect(timestampOnly.stderr).toContain("--expect-activated-at requires --expect-state-sha256");
			expect(await snapshotTree(root)).toEqual(before);

			const stalePair = await clear(cwd, activatedAt, firstDigest);
			expect(stalePair.status, stalePair.stderr).toBe(STATE_CLEAR_PRECONDITION_FAILED_STATUS);
			expect(stalePair.stderr).toContain("mode state changed since it was read");
			expect(await snapshotTree(root)).toEqual(before);

			const bound = await clear(cwd, activatedAt, replacementDigest);
			expect(bound.status, bound.stderr).toBe(0);
			expect(await Bun.file(modePath).json()).toMatchObject({ active: false, current_phase: "complete" });
			expect(await liveEntry(cwd)).toBeUndefined();
			const retry = await clear(cwd, activatedAt, replacementDigest);
			expect(retry.status).toBe(STATE_CLEAR_PRECONDITION_FAILED_STATUS);
			expect(retry.stderr).toContain("no live ralplan run");
		});
	});

	it("leaves a newer run untouched and reports it", async () => {
		await withTempCwd(async cwd => {
			const first = await startRalplan(cwd);
			expect((await clear(cwd)).status).toBe(0);
			await Bun.sleep(5);
			const second = await startRalplan(cwd);
			expect(second).not.toBe(first);
			const root = path.join(cwd, ".gjc");
			const before = await snapshotTree(root);

			const digest = await modeStateDigest(modeStatePath(cwd, SESSION_ID, "ralplan"));
			const result = await clear(cwd, first, digest);
			expect(result.status).toBe(STATE_CLEAR_PRECONDITION_FAILED_STATUS);
			expect(result.stderr).toContain(`activated at ${second}`);
			expect(await liveActivation(cwd)).toBe(second);
			expect(await snapshotTree(root)).toEqual(before);
		});
	});

	it("compares under the state lock, so a newer run that takes the lock first survives", async () => {
		await withTempCwd(async cwd => {
			const first = await startRalplan(cwd);
			const modePath = modeStatePath(cwd, SESSION_ID, "ralplan");
			const digest = await modeStateDigest(modePath);
			const lock = stateWriter.withWorkflowStateLock;
			let raced: string | undefined;
			const spy = spyOn(stateWriter, "withWorkflowStateLock").mockImplementation(async (file, fn, options) => {
				if (file === modePath) {
					spy.mockRestore();
					expect((await clear(cwd)).status).toBe(0);
					await Bun.sleep(5);
					raced = await startRalplan(cwd);
				}
				return lock(file, fn, options);
			});
			try {
				const result = await clear(cwd, first, digest);
				if (raced === undefined) throw new Error("expected the competing Ralplan activation");
				expect(result.status).toBe(STATE_CLEAR_PRECONDITION_FAILED_STATUS);
				expect(await liveActivation(cwd)).toBe(raced);
			} finally {
				spy.mockRestore();
			}
		});
	});

	it("rejects both a stale digest and a mixed-generation pair before a replacement publishes", async () => {
		await withTempCwd(async cwd => {
			await startRalplan(cwd);
			const first = await liveEntry(cwd);
			if (!first?.activated_at || !first.ralplan_generation) throw new Error("expected a live Ralplan generation");
			const modePath = modeStatePath(cwd, SESSION_ID, "ralplan");
			const oldDigest = await modeStateDigest(modePath);
			const lock = stateWriter.withWorkflowStateLock;
			let modeLocks = 0;
			let newerDigest: string | undefined;
			let newerBytes: string | undefined;
			const spy = spyOn(stateWriter, "withWorkflowStateLock").mockImplementation(async (file, fn, options) => {
				if (file === modePath && ++modeLocks === 2) {
					spy.mockRestore();
					newerDigest = await modeStateDigest(modePath);
					newerBytes = await fs.readFile(modePath, "utf-8");
					expect(newerDigest).not.toBe(oldDigest);
					expect(await liveEntry(cwd)).toEqual(first);
					const root = path.join(cwd, ".gjc");
					const before = await snapshotTree(root);

					const stale = await clear(cwd, first.activated_at, oldDigest);
					expect(stale.status).toBe(STATE_CLEAR_PRECONDITION_FAILED_STATUS);
					expect(stale.stderr).toContain("mode state changed since it was read");
					const mixed = await clear(cwd, first.activated_at, newerDigest);
					expect(mixed.status).toBe(STATE_CLEAR_PRECONDITION_FAILED_STATUS);
					expect(mixed.stderr).toContain("does not match the mode state generation");
					expect(await snapshotTree(root)).toEqual(before);
				}
				return lock(file, fn, options);
			});
			try {
				await Bun.sleep(5);
				await seedRalplan(cwd, "Plan the replacement");
			} finally {
				spy.mockRestore();
			}
			expect(modeLocks).toBe(2);
			if (!newerBytes || !newerDigest) throw new Error("expected durable replacement mode state");
			const replacement = await liveEntry(cwd);
			if (!replacement?.activated_at) throw new Error("expected a live replacement");
			expect(replacement.ralplan_generation).toBe(JSON.parse(newerBytes).ralplan_generation);
			expect(replacement.ralplan_generation).not.toBe(first.ralplan_generation);
			const late = await clear(cwd, first.activated_at, newerDigest);
			expect(late.status).toBe(STATE_CLEAR_PRECONDITION_FAILED_STATUS);
			expect(await fs.readFile(modePath, "utf-8")).toBe(newerBytes);
			expect(await liveEntry(cwd)).toEqual(replacement);
			const coherent = await clear(cwd, replacement.activated_at, newerDigest);
			expect(coherent.status, coherent.stderr).toBe(0);
			expect(await liveEntry(cwd)).toBeUndefined();
		});
	});

	it("clears a legacy generationless Ralplan run with matching activation and mode digest", async () => {
		await withTempCwd(async cwd => {
			const activatedAt = await startRalplan(cwd);
			const modePath = modeStatePath(cwd, SESSION_ID, "ralplan");
			const entryPath = activeEntryPath(cwd, SESSION_ID, "ralplan");
			const mode = JSON.parse(await fs.readFile(modePath, "utf-8"));
			delete mode.ralplan_generation;
			await fs.writeFile(
				modePath,
				`${JSON.stringify(stateWriter.stampWorkflowEnvelopeChecksum(mode, modePath), null, 2)}\n`,
			);
			const entry = JSON.parse(await fs.readFile(entryPath, "utf-8"));
			delete entry.ralplan_generation;
			await fs.writeFile(entryPath, `${JSON.stringify(entry, null, 2)}\n`);

			const wrong = await clear(cwd, "1999-01-01T00:00:00.000Z", await modeStateDigest(modePath));
			expect(wrong.status).toBe(STATE_CLEAR_PRECONDITION_FAILED_STATUS);
			expect(await liveActivation(cwd)).toBe(activatedAt);
			const result = await clear(cwd, activatedAt, await modeStateDigest(modePath));
			expect(result.status, result.stderr).toBe(0);
			expect(await liveEntry(cwd)).toBeUndefined();
		});
	});

	it("resumes an interrupted Ralplan clear only with its original digest and matching activation", async () => {
		await withTempCwd(async cwd => {
			const activatedAt = await startRalplan(cwd);
			const modePath = modeStatePath(cwd, SESSION_ID, "ralplan");
			const digest = await modeStateDigest(modePath);
			const sync = spyOn(activeState, "syncSkillActiveState").mockResolvedValueOnce(undefined);
			try {
				const result = await clear(cwd, activatedAt, digest);
				expect(result.status, result.stderr).toBe(1);
				expect(result.stderr).toContain("active workflow entry for ralplan remains after clear");
				expect(sync).toHaveBeenCalledTimes(1);
			} finally {
				sync.mockRestore();
			}
			const interrupted = await fs.readFile(modePath, "utf-8");
			expect(JSON.parse(interrupted)).toMatchObject({
				active: false,
				current_phase: "complete",
				ralplan_clear_from_sha256: digest,
			});
			expect(await modeStateDigest(modePath)).not.toBe(digest);
			expect(await liveActivation(cwd)).toBe(activatedAt);

			const before = await snapshotTree(path.join(cwd, ".gjc"));
			for (const [activation, expected] of [
				[activatedAt, "0".repeat(64)],
				["wrong-activation", digest],
			]) {
				const wrong = await clear(cwd, activation, expected);
				expect(wrong.status).toBe(STATE_CLEAR_PRECONDITION_FAILED_STATUS);
			}
			expect(await snapshotTree(path.join(cwd, ".gjc"))).toEqual(before);
			const retry = await clear(cwd, activatedAt, digest);
			expect(retry.status, retry.stderr).toBe(0);
			expect(await liveEntry(cwd)).toBeUndefined();
		});
	});

	it("retires a native Ralplan projection even when its mode state has no revision", async () => {
		await withTempCwd(async cwd => {
			await seedRalplan(cwd, "Plan the export");
			const activatedAt = await liveActivation(cwd);
			const modePath = modeStatePath(cwd, SESSION_ID, "ralplan");
			expect(JSON.parse(await fs.readFile(modePath, "utf-8")).state_revision).toBeUndefined();
			const result = await clear(cwd, activatedAt, await modeStateDigest(modePath));
			expect(result.status, result.stderr).toBe(0);
			expect(await liveEntry(cwd)).toBeUndefined();
		});
	});

	it("does not let an ordinary inactive projection with a stale mode revision remove the live entry", async () => {
		await withTempCwd(async cwd => {
			await startRalplan(cwd);
			const before = await liveEntry(cwd);
			await activeState.syncSkillActiveState({
				cwd,
				skill: "ralplan",
				active: false,
				phase: "complete",
				sessionId: SESSION_ID,
				sourceRevision: 0,
			});
			expect(await liveEntry(cwd)).toEqual(before);
		});
	});

	it("honors the absent-mode digest as a precondition", async () => {
		await withTempCwd(async cwd => {
			const activatedAt = await startRalplan(cwd);
			const wrong = await clear(cwd, activatedAt, ABSENT_MODE_STATE_DIGEST);
			expect(wrong.status).toBe(STATE_CLEAR_PRECONDITION_FAILED_STATUS);
			expect(await liveActivation(cwd)).toBe(activatedAt);
		});
	});

	it("does not trust a derived snapshot when the authoritative entry is missing", async () => {
		await withTempCwd(async cwd => {
			const activatedAt = await startRalplan(cwd);
			const modePath = modeStatePath(cwd, SESSION_ID, "ralplan");
			const digest = await modeStateDigest(modePath);
			const snapshot = activeSnapshotPath(cwd, SESSION_ID);
			expect(stateWriter.persistedStateRevision(JSON.parse(await fs.readFile(snapshot, "utf-8")))).toBeGreaterThan(
				0,
			);
			await fs.unlink(activeEntryPath(cwd, SESSION_ID, "ralplan"));
			expect((await activeState.readVisibleSkillActiveStateWithStatus(cwd, SESSION_ID)).status).toBe("discarded");
			const root = path.join(cwd, ".gjc");
			const before = await snapshotTree(root);
			const absent = await clear(cwd, activatedAt, digest);
			expect(absent.status).toBe(STATE_CLEAR_PRECONDITION_FAILED_STATUS);
			expect(absent.stderr).toContain("no live ralplan run");
			expect(await snapshotTree(root)).toEqual(before);
		});
	});

	it.each([
		"unsafe run ID",
		"unreadable mode",
		"read-only plans",
	])("preserves explicit force recovery for %s without weakening guards", async scenario => {
		await withTempCwd(async cwd => {
			await startRalplan(cwd);
			const file = modeStatePath(cwd, SESSION_ID, "ralplan");
			const plans = sessionPlansDir(cwd, SESSION_ID);
			await fs.mkdir(plans, { recursive: true });
			const mode = JSON.parse(await fs.readFile(file, "utf8"));
			delete mode.receipt;
			mode.run_id = scenario === "unsafe run ID" ? "unsafe/segment" : "legacy";
			await fs.writeFile(file, JSON.stringify(mode));
			const args = ["clear", "--mode", "ralplan", "--session-id", SESSION_ID, "--force"];
			const denied = scenario === "unreadable mode" ? file : plans;
			const original = (await fs.stat(denied)).mode & 0o777;
			try {
				if (scenario !== "unsafe run ID") await fs.chmod(denied, denied === file ? 0 : 0o555);
				const guarded = await runNativeStateCommand([...args, "--expect-state-sha256", "absent"], cwd);
				expect(guarded.status).not.toBe(0);
				expect(await liveEntry(cwd)).toBeDefined();
				const result = await runNativeStateCommand(args, cwd);
				expect(result.status, result.stderr).toBe(0);
				if (scenario === "unsafe run ID") expect(result.stderr).toContain("could not reserve");
			} finally {
				await fs.chmod(denied, original);
			}
			expect(JSON.parse(await fs.readFile(file, "utf8")).active).toBe(false);
			expect(await liveEntry(cwd)).toBeUndefined();
		});
	});

	it("accepts expectations only on clear and rejects blank values", async () => {
		await withTempCwd(async cwd => {
			for (const flag of ["--expect-activated-at", "--expect-state-sha256"]) {
				const result = await runNativeStateCommand(
					["write", "--mode", "ralplan", "--session-id", SESSION_ID, flag, "x", "--input", '{"active":true}'],
					cwd,
				);
				expect(result.status).toBe(2);
				expect(result.stderr).toContain(`${flag} applies only to gjc state clear`);
			}
			expect(await liveEntry(cwd)).toBeUndefined();
			const activatedAt = await startRalplan(cwd);
			for (const [activation, digest] of [
				[" ", undefined],
				[activatedAt, " "],
			]) {
				const result = await clear(cwd, activation, digest);
				expect(result.status).toBe(2);
			}
			expect(await liveActivation(cwd)).toBe(activatedAt);
		});
	});

	it("clears a live, terminal Ultragoal projection only when both expectations name it", async () => {
		await withTempCwd(async cwd => {
			await runUltragoal(cwd, "create-goals", "--brief", "Render the chart. Then verify the exported image.");
			await runUltragoal(cwd, "complete-goals");
			await runUltragoal(
				cwd,
				"checkpoint",
				"--goal-id",
				"G001",
				"--status",
				"failed",
				"--evidence",
				"The export crashed.",
			);
			expect((await liveEntry(cwd, "ultragoal"))?.phase).toBe("failed");
			const activatedAt = await liveActivation(cwd, "ultragoal");
			const digest = await modeStateDigest(modeStatePath(cwd, SESSION_ID, "ultragoal"));
			const unbound = await clear(cwd, undefined, digest, "ultragoal");
			expect(unbound.status).toBe(2);
			expect(unbound.stderr).toContain("mode-state is already terminal (failed)");
			expect(await liveActivation(cwd, "ultragoal")).toBe(activatedAt);
			const bound = await clear(cwd, activatedAt, digest, "ultragoal");
			expect(bound.status, bound.stderr).toBe(0);
			expect(await liveEntry(cwd, "ultragoal")).toBeUndefined();
		});
	});

	it("does not authorize a clear from an alias shadowing the canonical Ultragoal entry", async () => {
		await withTempCwd(async cwd => {
			await runUltragoal(cwd, "create-goals", "--brief", "Render the chart.");
			const file = activeEntryPath(cwd, SESSION_ID, "ultragoal");
			const original = await fs.readFile(file, "utf8");
			const alias = path.join(path.dirname(file), "z.json");
			const stale = "2000-01-01T00:00:00.000Z";
			await fs.writeFile(alias, JSON.stringify({ ...JSON.parse(original), activated_at: stale }));
			const mode = modeStatePath(cwd, SESSION_ID, "ultragoal");
			const digest = await modeStateDigest(mode);
			expect((await clear(cwd, stale, digest, "ultragoal")).status).toBe(STATE_CLEAR_PRECONDITION_FAILED_STATUS);
			expect(await modeStateDigest(mode)).toBe(digest);
			expect(await fs.readFile(file, "utf8")).toBe(original);
			await fs.unlink(alias);
			expect((await clear(cwd, JSON.parse(original).activated_at, digest, "ultragoal")).status).toBe(0);
		});
	});

	it.each([
		false,
		true,
	])("repairs only the exact pre-publication Ultragoal entry on status (restamped: %s)", async restamped => {
		await withTempCwd(async cwd => {
			await runUltragoal(cwd, "create-goals", "--brief", "Render the chart. Then verify the image.");
			const file = activeEntryPath(cwd, SESSION_ID, "ultragoal");
			const pending = await fs.readFile(file, "utf8");
			await runUltragoal(cwd, "complete-goals");
			const published = JSON.parse(await fs.readFile(file, "utf8"));
			expect(published.receipt.mutation_id).not.toBe(JSON.parse(pending).receipt.mutation_id);
			// Recreate the durable boundary after mode commit but before entry rename.
			const before = restamped ? JSON.stringify({ ...JSON.parse(pending), state_revision: 99 }) : pending;
			await fs.writeFile(file, before);
			await runUltragoal(cwd, "status", "--json");
			const after = await fs.readFile(file, "utf8");
			if (restamped) expect(after).toBe(before);
			else expect(JSON.parse(after).receipt.mutation_id).toBe(published.receipt.mutation_id);
			await runUltragoal(cwd, "status", "--json");
			expect(await fs.readFile(file, "utf8")).toBe(after);
		});
	});

	it.each([
		"interrupted",
		"ledger ahead",
		"mode ahead",
		"restamped",
		"other writer",
		"newer",
	])("replays a base-era Ultragoal publication: %s", async scenario => {
		await withTempCwd(async cwd => {
			await runUltragoal(cwd, "create-goals", "--brief", "Render the chart. Then verify the image.");
			const file = activeEntryPath(cwd, SESSION_ID, "ultragoal");
			const mode = modeStatePath(cwd, SESSION_ID, "ultragoal");
			const pending = JSON.parse(await fs.readFile(file, "utf8"));
			await runUltragoal(cwd, "complete-goals");
			const committed = JSON.parse(await fs.readFile(mode, "utf8"));
			// The legacy writer ordered entries by the plan/ledger, independently of mode writes.
			delete committed.ultragoal_plan_reconcile_from;
			for (const receipt of [pending.receipt, committed.receipt]) {
				receipt.command = "gjc ultragoal (reconcile)";
				receipt.mutation_id = `ultragoal:reconcile:${receipt.mutated_at}`;
			}
			pending.source_state_revision = scenario === "ledger ahead" ? 12 : 1;
			if (scenario === "mode ahead") committed.state_revision = 12;
			if (scenario === "restamped") pending.state_revision = 99;
			if (scenario === "other writer") pending.receipt.owner = "gjc-hook";
			if (scenario === "newer") pending.activated_at = pending.updated_at = "2099-01-01T00:00:00.000Z";
			const original = JSON.stringify(pending);
			const state = JSON.stringify(stateWriter.stampWorkflowEnvelopeChecksum(committed, mode));
			await fs.writeFile(mode, state);
			await fs.writeFile(file, original);
			await runUltragoal(cwd, "status", "--json");
			const after = await fs.readFile(file, "utf8");
			if (scenario === "interrupted" || scenario === "ledger ahead" || scenario === "mode ahead") {
				expect(JSON.parse(after)).toMatchObject({
					phase: "active",
					receipt: { mutation_id: committed.receipt.mutation_id },
				});
				expect((await liveEntry(cwd, "ultragoal"))?.phase).toBe("active");
			} else expect(after).toBe(original);
			await runUltragoal(cwd, "status", "--json");
			expect(await fs.readFile(file, "utf8")).toBe(after);
			expect(await fs.readFile(mode, "utf8")).toBe(state);
		});
	});

	it("serializes an Ultragoal projection-only edit with clear under mode ownership", async () => {
		await withTempCwd(async cwd => {
			await runUltragoal(cwd, "create-goals", "--brief", "Verify the chart export");
			const modePath = modeStatePath(cwd, SESSION_ID, "ultragoal");
			const entryPath = activeEntryPath(cwd, SESSION_ID, "ultragoal");
			const mode = await fs.readFile(modePath, "utf-8");
			const original = await liveEntry(cwd, "ultragoal");
			const attach = () =>
				activeState.syncSkillActiveState({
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
			expect(await liveEntry(cwd, "ultragoal")).toMatchObject({
				activated_at: original?.activated_at,
				receipt: original?.receipt,
				active_subskills: [{ subskillName: "verify" }],
			});
			const activatedAt = await liveActivation(cwd, "ultragoal");
			const digest = await modeStateDigest(modePath);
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
			const clearing = clear(cwd, activatedAt, digest, "ultragoal");
			try {
				await Promise.race([removalPending.promise, clearing]);
				expect(JSON.parse(await fs.readFile(modePath, "utf-8"))).toMatchObject({ active: false });
				expect(await Bun.file(entryPath).exists()).toBe(true);
				const editWaiting = Promise.withResolvers<void>();
				const lock = stateWriter.withWorkflowStateLock;
				const observe = spyOn(stateWriter, "withWorkflowStateLock").mockImplementation((file, fn, options) => {
					if (file === modePath) editWaiting.resolve();
					return lock(file, fn, options);
				});
				const edit = attach();
				try {
					const first = await Promise.race([
						editWaiting.promise.then(() => "waiting for mode lock"),
						edit.then(() => "edit finished"),
					]);
					expect(first).toBe("waiting for mode lock");
				} finally {
					observe.mockRestore();
					resumeRemoval.resolve();
					await edit;
				}
				expect(await edit).toBeUndefined();
				const result = await clearing;
				expect(result.status, result.stderr).toBe(0);
				expect(await attach()).toBeUndefined();
				expect(await Bun.file(entryPath).exists()).toBe(false);
				expect(await liveEntry(cwd, "ultragoal")).toBeUndefined();
			} finally {
				pause.mockRestore();
				resumeRemoval.resolve();
				await clearing;
			}
		});
	});
});

describe("native Ralplan run generation", () => {
	for (const replace of [false, true]) {
		it(`does not publish a delayed native projection after ${replace ? "replacement" : "unconditional clear"}`, async () => {
			await withTempCwd(async cwd => {
				const modePath = modeStatePath(cwd, SESSION_ID, "ralplan");
				const lock = stateWriter.withWorkflowStateLock;
				let modeLocks = 0;
				let expectedMode: string | undefined;
				let expectedEntry: SkillActiveEntry | undefined;
				const cut = spyOn(stateWriter, "withWorkflowStateLock").mockImplementation(async (file, fn, options) => {
					if (file === modePath && ++modeLocks === 2) {
						cut.mockRestore();
						if (replace) {
							const first = JSON.parse(await fs.readFile(modePath, "utf-8"));
							const newRun = await seedRalplan(cwd, "Replacement");
							expect(newRun).toBe(first.run_id);
							expectedEntry = await liveEntry(cwd);
							expect(expectedEntry?.ralplan_generation).toBeDefined();
							expect(expectedEntry?.ralplan_generation).not.toBe(first.ralplan_generation);
						} else {
							const cleared = await clear(cwd);
							expect(cleared.status, cleared.stderr).toBe(0);
						}
						expectedMode = await fs.readFile(modePath, "utf-8");
					}
					return lock(file, fn, options);
				});
				try {
					await seedRalplan(cwd, "First plan");
				} finally {
					cut.mockRestore();
				}
				expect(modeLocks).toBe(2);
				if (expectedMode === undefined) throw new Error("expected mode state from the competing writer");
				expect(await fs.readFile(modePath, "utf-8")).toBe(expectedMode);
				expect(await liveEntry(cwd)).toEqual(expectedEntry);
			});
		});
	}

	it("requires the current activation after a restamp of the same durable generation", async () => {
		await withTempCwd(async cwd => {
			await seedRalplan(cwd, "Plan the export");
			const first = await liveEntry(cwd);
			if (!first?.activated_at || !first.ralplan_generation) throw new Error("expected a live Ralplan generation");
			const modePath = modeStatePath(cwd, SESSION_ID, "ralplan");
			const digest = await modeStateDigest(modePath);
			await Bun.sleep(5);
			await writeArtifact(cwd, "planner", "# Plan");
			const restamped = await liveEntry(cwd);
			if (!restamped?.activated_at) throw new Error("expected a restamped Ralplan entry");
			expect(restamped.activated_at).not.toBe(first.activated_at);
			expect(restamped.ralplan_generation).toBe(first.ralplan_generation);
			expect(await modeStateDigest(modePath)).toBe(digest);

			const stale = await clear(cwd, first.activated_at, digest);
			expect(stale.status).toBe(STATE_CLEAR_PRECONDITION_FAILED_STATUS);
			expect(await liveEntry(cwd)).toEqual(restamped);
			const current = await clear(cwd, restamped.activated_at, digest);
			expect(current.status, current.stderr).toBe(0);
			expect(await liveEntry(cwd)).toBeUndefined();
		});
	});
});

function artifactArgs(stage: "planner" | "final", objective: string, stageNumber = 1): string[] {
	return [
		"--session-id",
		SESSION_ID,
		"--write",
		"--stage",
		stage,
		"--stage_n",
		String(stageNumber),
		"--artifact",
		objective,
	];
}

async function writeArtifact(cwd: string, stage: "planner" | "final", objective: string): Promise<string> {
	const result = await runNativeRalplanCommand([...artifactArgs(stage, objective), "--json"], cwd);
	expect(result.status, result.stderr).toBe(0);
	const { run_id: runId } = JSON.parse(result.stdout ?? "{}") as { run_id?: string };
	if (!runId) throw new Error("expected a Ralplan artifact run ID");
	return runId;
}

async function prepareHandoffCaller(cwd: string): Promise<void> {
	const caller = await runNativeStateCommand(
		[
			"write",
			"--mode",
			"deep-interview",
			"--session-id",
			SESSION_ID,
			"--input",
			'{"active":true,"current_phase":"interviewing"}',
		],
		cwd,
	);
	expect(caller.status, caller.stderr).toBe(0);
}

function handoffToRalplan(cwd: string, force = false) {
	return runNativeStateCommand(
		[
			"handoff",
			"--mode",
			"deep-interview",
			"--to",
			"ralplan",
			"--session-id",
			SESSION_ID,
			...(force ? ["--force"] : []),
		],
		cwd,
	);
}

async function activateFromHandoff(cwd: string): Promise<void> {
	await prepareHandoffCaller(cwd);
	const handedOff = await handoffToRalplan(cwd);
	expect(handedOff.status, handedOff.stderr).toBe(0);
}

function reconcileRalplan(cwd: string, active: boolean, runId?: string) {
	return reconcileWorkflowSkillState({
		cwd,
		sessionId: SESSION_ID,
		mode: "ralplan",
		active,
		phase: "planner",
		payload: runId === undefined ? {} : { run_id: runId },
	});
}

async function clearLiveRalplan(cwd: string): Promise<void> {
	const activatedAt = await liveActivation(cwd);
	const digest = await modeStateDigest(modeStatePath(cwd, SESSION_ID, "ralplan"));
	const result = await clear(cwd, activatedAt, digest);
	expect(result.status, result.stderr).toBe(0);
}

async function clearFinalRalplan(cwd: string): Promise<string> {
	await seedRalplan(cwd, "Plan the old export");
	const oldRunId = await writeArtifact(cwd, "final", "Plan the old export");
	expect(oldRunId).toBe(SESSION_ID);
	expect(await projectLatestRalplanRun({ cwd, sessionId: SESSION_ID })).toMatchObject({
		source: "ralplan-final",
		objective: "Plan the old export",
	});
	await clearLiveRalplan(cwd);
	return oldRunId;
}

async function writeLegacyRalplanClear(cwd: string, objective: string) {
	await seedRalplan(cwd, objective);
	const runId = await writeArtifact(cwd, "final", objective);
	const modePath = modeStatePath(cwd, SESSION_ID, "ralplan");
	const beforeClear = (await Bun.file(modePath).json()) as Record<string, unknown>;
	delete beforeClear.ralplan_generation;
	await clearLiveRalplan(cwd);
	const cleared = (await Bun.file(modePath).json()) as { updated_at: string; state_revision: number };
	// Before clear markers, the CLI kept the pre-clear payload, replacing the receipt and lifecycle fields.
	const state = stateWriter.stampWorkflowEnvelopeChecksum(
		{
			...beforeClear,
			active: false,
			current_phase: "complete",
			updated_at: cleared.updated_at,
			state_revision: cleared.state_revision,
			receipt: buildWorkflowStateReceipt({
				cwd,
				skill: "ralplan",
				owner: "gjc-state-cli",
				command: "gjc state ralplan clear",
				sessionId: SESSION_ID,
				nowIso: cleared.updated_at,
				mutationId: `ralplan:clear:${cleared.updated_at}`,
			}),
		},
		modePath,
	);
	await Bun.write(modePath, JSON.stringify(state));
	return { runId, state };
}

describe("Ralplan artifact ownership after native clear", () => {
	it("does not compact the old final after a handoff over a pre-marker clear", async () => {
		await withTempCwd(async cwd => {
			const objective = "Plan the legacy export";
			const { runId: oldRunId, state } = await writeLegacyRalplanClear(cwd, objective);
			const project = () => projectLatestRalplanRun({ cwd, sessionId: SESSION_ID });
			expect(ralplanClearSourceDigest(state)).toBeUndefined();
			expect(await liveEntry(cwd)).toBeUndefined();
			expect(await project()).toBeUndefined();

			await activateFromHandoff(cwd);
			const modePath = modeStatePath(cwd, SESSION_ID, "ralplan");
			const replacement = (await Bun.file(modePath).json()) as Record<string, unknown>;
			const runId = replacement.run_id;
			if (typeof runId !== "string") throw new Error("expected the handoff to reserve a new run ID");
			expect(runId).not.toBe(oldRunId);
			expect(replacement).toMatchObject({ active: true, current_phase: "planner", ralplan_generation: runId });
			expect(replacement.task).toBeUndefined();
			expect(replacement.auto_handoff).toBeUndefined();
			expect(await liveEntry(cwd)).toMatchObject({ ralplan_generation: runId });
			expect(await project()).toBeUndefined();
			expect(await projectRalplanFinalRun({ cwd, sessionId: SESSION_ID, runId: oldRunId })).toMatchObject({
				objective,
			});

			const newObjective = "Plan the replacement export";
			expect(await writeArtifact(cwd, "planner", newObjective)).toBe(runId);
			expect(await project()).toMatchObject({ objective: newObjective, provenance: { runId } });
		});
	});

	it.each([
		"tampered",
		"wrong path",
	] as const)("refuses to reuse a legacy run with a %s clear receipt", async damage => {
		await withTempCwd(async cwd => {
			const { state } = await writeLegacyRalplanClear(cwd, "Never resume this export");
			const modePath = modeStatePath(cwd, SESSION_ID, "ralplan");
			const invalid =
				damage === "tampered"
					? { ...state, task: "changed without restamping" }
					: stateWriter.stampWorkflowEnvelopeChecksum(state, `${modePath}.other`);
			await Bun.write(modePath, JSON.stringify(invalid));
			await prepareHandoffCaller(cwd);
			const before = await snapshotTree(path.join(cwd, ".gjc"));
			const handedOff = await handoffToRalplan(cwd, true);
			expect(handedOff.status, handedOff.stderr).toBe(2);
			expect(handedOff.stderr).toContain("cannot reuse an inactive complete Ralplan run without a verified clear");
			expect(await snapshotTree(path.join(cwd, ".gjc"))).toEqual(before);
			expect(await liveEntry(cwd)).toBeUndefined();
		});
	});

	it("continues to compact the same run after a handoff over an uncleared final", async () => {
		await withTempCwd(async cwd => {
			const objective = "Continue the current export plan";
			await seedRalplan(cwd, objective);
			const runId = await writeArtifact(cwd, "final", objective);
			const project = () => projectLatestRalplanRun({ cwd, sessionId: SESSION_ID });
			const before = await project();
			expect(before).toMatchObject({
				source: "ralplan-final",
				objective,
				provenance: { runId },
			});
			await activateFromHandoff(cwd);
			expect(await project()).toEqual(before);
		});
	});

	for (const producer of ["native", "generic write", "reconcile", "handoff"] as const) {
		it(`does not let late writers reclaim the cleared ${producer} run ID`, async () => {
			await withTempCwd(async cwd => {
				if (producer === "native") {
					await seedRalplan(cwd, "Old task");
				} else if (producer === "generic write") {
					const seeded = await writeRalplanMode(cwd, true, "seed-only");
					expect(seeded.status, seeded.stderr).toBe(0);
				} else if (producer === "reconcile") {
					await reconcileRalplan(cwd, true, "seed-only");
				} else {
					// A first handoff can be unbound. Re-entry after clear reserves an ID.
					await startRalplan(cwd);
					await clearLiveRalplan(cwd);
					await activateFromHandoff(cwd);
				}
				const modePath = modeStatePath(cwd, SESSION_ID, "ralplan");
				const { run_id: oldRunId } = JSON.parse(await fs.readFile(modePath, "utf-8")) as { run_id?: string };
				if (!oldRunId) throw new Error("expected a claimed Ralplan run ID");
				const runDir = path.join(sessionPlansDir(cwd, SESSION_ID), "ralplan", oldRunId);
				expect(await fs.readdir(runDir)).toEqual([]);
				await clearLiveRalplan(cwd);
				const replacement = await seedRalplan(cwd, "Replacement");
				expect(replacement).not.toBe(oldRunId);
				const mode = await fs.readFile(modePath, "utf-8");
				for (const stage of ["planner", "final"] as const) {
					const late = await runNativeRalplanCommand(
						[...artifactArgs(stage, "Late draft"), "--run-id", oldRunId],
						cwd,
					);
					expect(late.status, late.stderr).toBe(2);
					expect(late.stderr).toContain("historical Ralplan run");
				}
				expect(await fs.readFile(modePath, "utf-8")).toBe(mode);
				expect(await fs.readdir(runDir)).toEqual([]);
				expect(await projectLatestRalplanRun({ cwd, sessionId: SESSION_ID })).toBeUndefined();
			});
		});
	}

	for (const stage of ["planner", "final"] as const) {
		for (const replace of [false, true]) {
			it(`fences a delayed implicit ${stage} write across clear ${replace ? "with" : "without"} replacement`, async () => {
				await withTempCwd(async cwd => {
					const modePath = modeStatePath(cwd, SESSION_ID, "ralplan");
					if (replace) {
						await seedRalplan(cwd, "Plan the old export");
						expect(await writeArtifact(cwd, "final", "Plan the old export")).toBe(SESSION_ID);
					} else {
						await startRalplan(cwd);
						expect(JSON.parse(await fs.readFile(modePath, "utf-8")).run_id).toBeUndefined();
					}
					const plans = path.join(sessionPlansDir(cwd, SESSION_ID), "ralplan", SESSION_ID);
					const indexPath = path.join(plans, "index.jsonl");
					const before = replace ? await fs.readFile(indexPath, "utf-8") : undefined;
					const activatedAt = await liveActivation(cwd);
					const digest = await modeStateDigest(modePath);
					const lock = stateWriter.withWorkflowStateLock;
					let modeLocks = 0;
					let expectedMode: string | undefined;
					const cut = spyOn(stateWriter, "withWorkflowStateLock").mockImplementation(async (file, fn, options) => {
						if (file === modePath && ++modeLocks === 2) {
							cut.mockRestore();
							const cleared = await clear(cwd, activatedAt, digest);
							expect(cleared.status, cleared.stderr).toBe(0);
							if (replace) await seedRalplan(cwd, "Plan the replacement");
							expectedMode = await fs.readFile(modePath, "utf-8");
						}
						return lock(file, fn, options);
					});
					const args = artifactArgs(stage, "Draft", replace ? 2 : 1);
					try {
						const stale = await runNativeRalplanCommand(args, cwd);
						expect(stale.status, stale.stderr).toBe(2);
						expect(stale.stderr).toContain("Ralplan run changed");
					} finally {
						cut.mockRestore();
					}
					expect(modeLocks).toBe(2);
					if (expectedMode === undefined) throw new Error("expected mode state from the competing writer");
					expect(await fs.readFile(modePath, "utf-8")).toBe(expectedMode);
					expect(await projectLatestRalplanRun({ cwd, sessionId: SESSION_ID })).toBeUndefined();
					if (replace) {
						if (before === undefined) throw new Error("expected the historical Ralplan index");
						expect(await fs.readFile(indexPath, "utf-8")).toBe(before);
						expect(await Bun.file(path.join(plans, `stage-02-${stage}.md`)).exists()).toBe(false);
					} else {
						expect(await liveEntry(cwd)).toBeUndefined();
						expect(await Bun.file(indexPath).exists()).toBe(false);
						const newId = `after-clear-${stage}`;
						const fresh = await runNativeRalplanCommand([...args, "--run-id", newId], cwd);
						expect(fresh.status, fresh.stderr).toBe(0);
						expect(await projectLatestRalplanRun({ cwd, sessionId: SESSION_ID })).toMatchObject({
							objective: "Draft",
							provenance: { runId: newId, stage },
						});
					}
				});
			});
		}
	}

	for (const writer of ["generic write", "runtime reconciliation"] as const) {
		it(`keeps clear proof through inactive ${writer} and starts a clean replacement`, async () => {
			await withTempCwd(async cwd => {
				const modePath = modeStatePath(cwd, SESSION_ID, "ralplan");
				const readMode = async () => JSON.parse(await fs.readFile(modePath, "utf-8")) as Record<string, unknown>;
				const oldRunId = await clearFinalRalplan(cwd);
				const retired = await readMode();
				const digest = ralplanClearSourceDigest(retired);
				expect(digest).toBeTypeOf("string");
				const expectRetiredIdRefused = async () => {
					if (writer === "generic write") {
						for (const force of [false, true]) {
							const refused = await writeRalplanMode(cwd, true, oldRunId, force);
							expect(refused.status, refused.stderr).toBe(2);
							expect(refused.stderr).toContain("cannot reuse a retired Ralplan run ID");
						}
					} else {
						await expect(reconcileRalplan(cwd, true, oldRunId)).rejects.toThrow(
							"cannot reuse a retired Ralplan run ID",
						);
					}
				};
				await expectRetiredIdRefused();
				expect(await readMode()).toEqual(retired);
				if (writer === "generic write") {
					const touched = await writeRalplanMode(cwd, false);
					expect(touched.status, touched.stderr).toBe(0);
				} else {
					await reconcileRalplan(cwd, false);
				}
				const touched = await readMode();
				expect(touched.receipt).not.toEqual(retired.receipt);
				expect(ralplanClearSourceDigest(touched)).toBe(digest);
				expect(touched.ralplan_generation).toBe(retired.ralplan_generation);
				expect(touched).toMatchObject({ active: false, run_id: oldRunId });
				expect(await liveEntry(cwd)).toBeUndefined();
				await expectRetiredIdRefused();
				const implicit = await runNativeRalplanCommand(artifactArgs("planner", "New plan"), cwd);
				expect(implicit.status, implicit.stderr).toBe(2);
				expect(implicit.stderr).toContain("retired Ralplan run");
				expect(await readMode()).toEqual(touched);
				if (writer === "generic write") {
					const activated = await writeRalplanMode(cwd, true);
					expect(activated.status, activated.stderr).toBe(0);
				} else {
					await reconcileRalplan(cwd, true);
				}
				const replacement = await readMode();
				const newRunId = replacement.run_id;
				if (typeof newRunId !== "string") throw new Error("expected a replacement Ralplan run ID");
				expect(replacement).toMatchObject({ active: true, current_phase: "planner" });
				expect(newRunId).not.toBe(oldRunId);
				expect(replacement.ralplan_clear_from_sha256).toBeUndefined();
				expect(replacement.auto_handoff).toBeUndefined();
				expect(replacement.task).toBeUndefined();
				if (writer === "runtime reconciliation") {
					await expect(reconcileRalplan(cwd, true, oldRunId)).rejects.toThrow(
						"Ralplan run identity cannot change through runtime reconciliation",
					);
					expect(await readMode()).toEqual(replacement);
				}
				expect(await projectLatestRalplanRun({ cwd, sessionId: SESSION_ID })).toBeUndefined();
				expect(await writeArtifact(cwd, "planner", "Plan the new export")).toBe(newRunId);
				expect(await projectLatestRalplanRun({ cwd, sessionId: SESSION_ID })).toMatchObject({
					source: "ralplan-run",
					objective: "Plan the new export",
					provenance: { runId: newRunId },
				});
			});
		});
	}

	it.each([false, true])("does not recover a cleared final as live work (mode removed: %s)", async removeMode => {
		await withTempCwd(async cwd => {
			const oldId = await clearFinalRalplan(cwd);
			const project = () => projectLatestRalplanRun({ cwd, sessionId: SESSION_ID });
			expect(await project()).toBeUndefined();
			if (removeMode) await fs.unlink(modeStatePath(cwd, SESSION_ID, "ralplan"));
			const newId = await seedRalplan(cwd, "Plan the new export");
			expect(newId).not.toBe(oldId);
			expect(await project()).toBeUndefined();
			expect(await writeArtifact(cwd, "planner", "Plan the new export")).toBe(newId);
			expect(await project()).toMatchObject({
				source: "ralplan-run",
				objective: "Plan the new export",
				provenance: { runId: newId, stage: "planner" },
			});
			expect(await projectRalplanFinalRun({ cwd, sessionId: SESSION_ID, runId: oldId })).toMatchObject({
				source: "ralplan-final",
				objective: "Plan the old export",
			});
		});
	});

	for (const producer of ["generic write", "reconcile", "handoff"] as const) {
		it.each([
			false,
			true,
		])(`binds the first implicit artifact from ${producer} (historical run: %s)`, async historical => {
			await withTempCwd(async cwd => {
				const modePath = modeStatePath(cwd, SESSION_ID, "ralplan");
				const historicalDir = path.join(sessionPlansDir(cwd, SESSION_ID), "ralplan", SESSION_ID);
				let historicalFiles: string[] | undefined;
				if (historical) {
					await clearFinalRalplan(cwd);
					await fs.unlink(modePath);
					historicalFiles = await fs.readdir(historicalDir);
				}
				if (producer === "generic write") await startRalplan(cwd);
				else if (producer === "reconcile") await reconcileRalplan(cwd, true);
				else await activateFromHandoff(cwd);
				const readMode = async () => JSON.parse(await fs.readFile(modePath, "utf-8"));
				const unbound = await readMode();
				expect(unbound).toMatchObject({ active: true, ralplan_generation: expect.any(String) });
				expect(unbound.run_id).toBeUndefined();
				expect(await projectLatestRalplanRun({ cwd, sessionId: SESSION_ID })).toBeUndefined();

				const runId = await writeArtifact(cwd, "planner", "Plan the replacement export");
				if (historical) {
					if (historicalFiles === undefined) throw new Error("expected the historical Ralplan artifacts");
					expect(runId).not.toBe(SESSION_ID);
					expect(await fs.readdir(historicalDir)).toEqual(historicalFiles);
				} else {
					expect(runId).toBe(SESSION_ID);
				}
				expect((await readMode()).run_id).toBe(runId);
				expect(await projectLatestRalplanRun({ cwd, sessionId: SESSION_ID })).toMatchObject({
					source: "ralplan-run",
					objective: "Plan the replacement export",
					provenance: { runId, stage: "planner" },
				});
			});
		});
	}

	it("uses historical projection fallback for a legacy mode, not a modern unbound mode", async () => {
		await withTempCwd(async cwd => {
			const objective = "Recover a historical final export contract";
			const runId = await writeArtifact(cwd, "final", objective);
			const modePath = modeStatePath(cwd, SESSION_ID, "ralplan");
			const legacy = {
				version: 1,
				skill: "ralplan",
				active: true,
				current_phase: "planner",
				session_id: SESSION_ID,
			};
			const project = () => projectLatestRalplanRun({ cwd, sessionId: SESSION_ID });
			await Bun.write(modePath, JSON.stringify(legacy));
			expect(await project()).toMatchObject({ source: "ralplan-final", objective, provenance: { runId } });
			await Bun.write(modePath, JSON.stringify({ ...legacy, ralplan_generation: randomUUID() }));
			expect(await project()).toBeUndefined();
			await Bun.write(modePath, JSON.stringify(legacy));
			expect(await writeArtifact(cwd, "planner", "Continue the legacy export plan")).toBe(runId);
			expect(await project()).toMatchObject({ source: "ralplan-final", objective });
		});
	});
});
