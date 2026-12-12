import { describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { runNativeRalplanCommand } from "../../src/gjc-runtime/ralplan-runtime";
import { modeStatePath } from "../../src/gjc-runtime/session-layout";
import {
	ABSENT_MODE_STATE_DIGEST,
	modeStateDigest,
	runNativeStateCommand,
	STATE_CLEAR_PRECONDITION_FAILED_STATUS,
} from "../../src/gjc-runtime/state-runtime";
import * as stateWriter from "../../src/gjc-runtime/state-writer";
import { runNativeUltragoalCommand } from "../../src/gjc-runtime/ultragoal-runtime";
import * as activeStateModule from "../../src/skill-state/active-state";
import { listActiveSkills, readVisibleSkillActiveState } from "../../src/skill-state/active-state";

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
	const entry = listActiveSkills(await readVisibleSkillActiveState(cwd, SESSION_ID)).find(
		item => item.skill === "ralplan",
	);
	return entry?.activated_at;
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

describe("gjc state clear --expect-activated-at", () => {
	it("clears the run it names", async () => {
		await withTempCwd(async cwd => {
			const activatedAt = await startRalplan(cwd);
			expect((await clear(cwd, activatedAt)).status).toBe(0);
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

			const result = await clear(cwd, first);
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
				const result = await clear(cwd, first);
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

	it("keeps a delayed ralplan projection from publishing a run cleared after its mode state was written", async () => {
		await withTempCwd(async cwd => {
			const first = await startRalplan(cwd);
			const statePath = modeStatePath(cwd, SESSION_ID, "ralplan");
			const lock = stateWriter.withWorkflowStateLock;
			let ralplanLocks = 0;
			let cleared: { status: number } | undefined;
			const spy = spyOn(stateWriter, "withWorkflowStateLock").mockImplementation(async (file, fn, options) => {
				if (path.basename(file) === path.basename(statePath) && ++ralplanLocks === 2) {
					// `gjc ralplan` wrote the newer run's mode state and released the lock; its active entry
					// still shows the first run. A clear that read this mixed state (the newer digest and the
					// first run's stamp) runs before the projection is published, and both checks pass.
					spy.mockRestore();
					cleared = await clear(cwd, first, await modeStateDigest(statePath));
				}
				return lock(file, fn, options);
			});
			try {
				expect((await runNativeRalplanCommand(["--session-id", SESSION_ID, "a newer plan"], cwd)).status).toBe(0);
			} finally {
				spy.mockRestore();
			}
			expect(ralplanLocks).toBe(2);
			expect(cleared?.status).toBe(0);
			expect(JSON.parse(await fs.readFile(statePath, "utf-8"))).toMatchObject({
				active: false,
				current_phase: "complete",
			});
			// The clear retired the entry and the projection, finding the run cleared, published none.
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
			expect(unbound.stderr).toContain("mode-state is already terminal (failed)");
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
			const result = await clear(cwd, activatedAt);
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

async function snapshotTree(root: string): Promise<Record<string, string>> {
	const out: Record<string, string> = {};
	for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const file = path.join(entry.parentPath, entry.name);
		out[path.relative(root, file)] = await fs.readFile(file, "utf-8");
	}
	return out;
}
