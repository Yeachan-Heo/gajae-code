import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { runNativeStateCommand, STATE_CLEAR_PRECONDITION_FAILED_STATUS } from "../../src/gjc-runtime/state-runtime";
import * as stateWriter from "../../src/gjc-runtime/state-writer";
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

function clear(cwd: string, expected?: string) {
	return runNativeStateCommand(
		[
			"clear",
			"--mode",
			"ralplan",
			"--session-id",
			SESSION_ID,
			...(expected === undefined ? [] : ["--expect-activated-at", expected]),
		],
		cwd,
	);
}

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
