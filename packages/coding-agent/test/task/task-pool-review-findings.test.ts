import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Snowflake } from "@gajae-code/utils";
import { AsyncJobManager } from "../../src/async";
import { Settings } from "../../src/config/settings";
import { TaskTool } from "../../src/task";
import type { ExecutorOptions } from "../../src/task/executor";
import { SessionTaskPool } from "../../src/task/task-pool";
import type { SingleResult, TaskParams, TaskToolDetails } from "../../src/task/types";
import type { ToolSession } from "../../src/tools";

/** Resolves true when the promise settles before a short grace period. */
async function settlesSoon(promise: Promise<unknown>): Promise<boolean> {
	return Promise.race([promise.then(() => true), Bun.sleep(30).then(() => false)]);
}

function poolWithLimit(limit: number): { pool: SessionTaskPool; settings: Settings } {
	const settings = Settings.isolated({ "task.maxConcurrency": limit });
	return { pool: new SessionTaskPool(settings), settings };
}

const tempDirs: string[] = [];
const managers: AsyncJobManager[] = [];

afterEach(async () => {
	await Promise.all(managers.splice(0).map(manager => manager.dispose({ timeoutMs: 100 })));
	AsyncJobManager.resetForTests();
	await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

class NestedToolSession implements ToolSession {
	hasUI = false;
	readonly taskDepth = 1;
	readonly #sessionFile: string;

	constructor(
		readonly cwd: string,
		readonly settings: Settings,
		readonly pool: SessionTaskPool,
		readonly manager: AsyncJobManager,
		readonly endpointId: string,
	) {
		this.#sessionFile = path.join(cwd, "parent.jsonl");
	}

	getSessionFile(): string {
		return this.#sessionFile;
	}
	getSessionSpawns(): string {
		return "*";
	}
	getSessionId(): string {
		return "nested-session";
	}
	getAsyncEndpointId(): string {
		return this.endpointId;
	}
	getAgentId(): string {
		return "nested-owner";
	}
	getAsyncJobManager(): AsyncJobManager {
		return this.manager;
	}
	getSessionAgentDir(): string {
		return path.join(this.cwd, ".gjc");
	}
	getCompactContext(): string {
		return "";
	}
	getTaskPool(): SessionTaskPool {
		return this.pool;
	}
}

function makeResult(options: ExecutorOptions, paused = false): SingleResult {
	return {
		index: options.index,
		id: options.id,
		agent: options.agent.name,
		agentSource: options.agent.source,
		task: options.task,
		assignment: options.assignment ?? "",
		description: options.description ?? "",
		exitCode: 0,
		output: "done",
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		...(paused ? { paused: true } : {}),
	};
}

/** A depth-1 session whose depth-0 permit is held by its (awaiting) parent at limit 1. */
async function nestedSessionUnderBusyParent(): Promise<NestedToolSession> {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "task-pool-nested-"));
	tempDirs.push(cwd);
	const endpointId = `task-pool-${Snowflake.next()}`;
	const manager = new AsyncJobManager({ maxRunningJobs: 8, onJobComplete: async () => {} });
	if (!AsyncJobManager.registerForEndpoint(endpointId, manager)) throw new Error("Could not register endpoint.");
	managers.push(manager);
	const { pool, settings } = poolWithLimit(1);
	await pool.acquire(0);
	return new NestedToolSession(cwd, settings, pool, manager, endpointId);
}

function tasks(...ids: string[]): TaskParams["tasks"] {
	return ids.map(id => ({ id, description: id, assignment: id }));
}

describe("Review findings - nested concurrency and admission", () => {
	describe("[Finding 1] Nested task batches bypass configured concurrency budget", () => {
		it("top-level concurrency should be limited by task.maxConcurrency", async () => {
			// REGRESSION TEST: With limit=1, top-level (depth 0) tasks should be limited to 1
			const { pool } = poolWithLimit(1);
			let maxConcurrent = 0;
			let currentActive = 0;

			const trackConcurrency = async () => {
				const slot = await pool.acquire(0); // depth 0 = top-level
				currentActive++;
				maxConcurrent = Math.max(maxConcurrent, currentActive);

				await Bun.sleep(5);

				currentActive--;
				pool.release(slot);
			};

			// Launch multiple top-level tasks
			// With the fix, only 1 should run at a time due to global limit
			await Promise.all([trackConcurrency(), trackConcurrency()]);

			expect(maxConcurrent).toBe(1);
		});

		it("nested batches can proceed when parent holds global permit", async () => {
			// REGRESSION TEST: Nested tasks should not be blocked by parent holding global permit
			const { pool } = poolWithLimit(1);
			let nestedRunning = 0;
			let nestedPeak = 0;

			// Parent acquires the only permit at depth 0
			const parentSlot = await pool.acquire(0);

			try {
				// Nested tasks should still be able to run because they only use per-depth limits
				const nestA = (async () => {
					const slot = await pool.acquire(1);
					nestedRunning++;
					nestedPeak = Math.max(nestedPeak, nestedRunning);
					await Bun.sleep(5);
					nestedRunning--;
					pool.release(slot);
				})();

				const nestB = (async () => {
					const slot = await pool.acquire(1);
					nestedRunning++;
					nestedPeak = Math.max(nestedPeak, nestedRunning);
					await Bun.sleep(5);
					nestedRunning--;
					pool.release(slot);
				})();

				await Promise.all([nestA, nestB]);
				// Nested tasks should be limited by per-depth limit (1 at a time at depth 1)
				expect(nestedPeak).toBe(1);
			} finally {
				pool.release(parentSlot);
			}
		});
	});

	describe("[Finding 2] Nested resume should acquire at correct depth", () => {
		it("resumed nested child should acquire at its original depth, not depth 0", async () => {
			const session = await nestedSessionUnderBusyParent();
			const runs: ExecutorOptions[] = [];
			const runSubprocess = async (options: ExecutorOptions): Promise<SingleResult> => {
				runs.push(options);
				return makeResult(options, runs.length === 1); // First run is paused
			};
			const tool = await TaskTool.create(session, { runSubprocess });

			// First execution (should pause on first run)
			await tool.execute("nested-resume", { agent: "architect", tasks: tasks("Child") } as TaskParams);
			await session.manager.waitForAll();

			const [record] = session.manager.getSubagentRecords({ ownerId: "nested-owner" });
			if (!record) throw new Error("Expected a paused child record.");
			expect(record.status).toBe("paused");

			// Resume the child - should not deadlock even though parent holds the last permit
			expect(session.manager.resumeSubagent(record.subagentId, { ownerId: "nested-owner" }).ok).toBe(true);

			// With the fix, resume should complete successfully
			// Without the fix, it might deadlock or fail to acquire the proper depth
			const resumeCompletedSoon = await settlesSoon(session.manager.waitForAll());
			expect(resumeCompletedSoon).toBe(true);
		});
	});

	describe("[Finding 3] Queued task should publish as aborted when cancelled", () => {
		it("publishes a queued task as aborted when its acquisition is cancelled", async () => {
			const session = await nestedSessionUnderBusyParent();
			const release = Promise.withResolvers<void>();
			const firstEntered = Promise.withResolvers<void>();
			const runSubprocess = async (options: ExecutorOptions): Promise<SingleResult> => {
				firstEntered.resolve();
				await release.promise;
				return makeResult(options);
			};
			const tool = await TaskTool.create(session, { runSubprocess });
			const updates: TaskToolDetails[] = [];

			await tool.execute(
				"nested-cancel",
				{ agent: "architect", tasks: tasks("Running", "Queued") } as TaskParams,
				undefined,
				update => {
					if (update.details) updates.push(update.details);
				},
			);
			await firstEntered.promise;

			const queued = session.manager
				.getSubagentRecords({ ownerId: "nested-owner" })
				.find(record => record.subagentId.endsWith("Queued"));
			if (!queued) throw new Error("Expected the queued task record.");

			// Cancel the queued task
			expect(session.manager.cancelSubagent(queued.subagentId, { ownerId: "nested-owner" })).toBe(true);
			await Bun.sleep(10);

			// With the fix, the latest progress should show the queued task as aborted
			// Without the fix, it might show as "pending" because progress wasn't updated
			const latest = updates.at(-1)?.progress?.find(progress => progress.id.endsWith("Queued"));
			expect(latest?.status).toBe("aborted");

			release.resolve();
			await session.manager.waitForAll();
		});
	});
});
