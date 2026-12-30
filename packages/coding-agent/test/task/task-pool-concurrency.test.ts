import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Snowflake } from "@gajae-code/utils";
import { AsyncJobManager } from "../../src/async";
import { Settings } from "../../src/config/settings";
import type { HostSessionStorage } from "../../src/session/host-session-storage";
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

describe("SessionTaskPool", () => {
	it("bounds each nesting level by task.maxConcurrency", async () => {
		const { pool } = poolWithLimit(2);
		for (const depth of [0, 1]) {
			const first = await pool.acquire(depth);
			await pool.acquire(depth);
			const third = pool.acquire(depth);
			expect(await settlesSoon(third)).toBe(false);
			pool.release(first);
			expect(await settlesSoon(third)).toBe(true);
		}
	});

	it("never blocks children behind permits held by their ancestors", async () => {
		const { pool } = poolWithLimit(1);
		await pool.acquire(0);
		await pool.acquire(1);
		expect(await settlesSoon(pool.acquire(2))).toBe(true);
	});

	it("applies live limit changes to every level while keeping holders and waiters", async () => {
		const { pool, settings } = poolWithLimit(1);
		const holder = await pool.acquire(1);
		const waiter = pool.acquire(1);
		expect(await settlesSoon(waiter)).toBe(false);

		settings.set("task.maxConcurrency", 2);
		const grown = await pool.acquire(0);
		expect(await settlesSoon(waiter)).toBe(true);
		const blocked = pool.acquire(1);
		expect(await settlesSoon(blocked)).toBe(false);

		pool.release(grown);
		settings.set("task.maxConcurrency", 1);
		pool.release(holder);
		expect(await settlesSoon(blocked)).toBe(false);
		pool.release(await waiter);
		expect(await settlesSoon(blocked)).toBe(true);
	});

	it("treats 0 as unlimited", async () => {
		const { pool } = poolWithLimit(0);
		const slots = await Promise.all(Array.from({ length: 20 }, () => pool.acquire(1)));
		expect(slots).toHaveLength(20);
	});

	it("rejects an already-aborted acquisition without taking a permit", async () => {
		const { pool } = poolWithLimit(1);
		const holder = await pool.acquire(0);
		const controller = new AbortController();
		controller.abort(new Error("cancelled"));
		await expect(pool.acquire(0, controller.signal)).rejects.toThrow("cancelled");
		pool.release(holder);
		expect(await settlesSoon(pool.acquire(0))).toBe(true);
	});

	it("applies live limits even when admission at a new depth is cancelled", async () => {
		const { pool, settings } = poolWithLimit(1);
		const holder = await pool.acquire(0);
		const waiter = pool.acquire(0);
		settings.set("task.maxConcurrency", 2);
		const reason = new Error("cancelled");
		await expect(pool.acquire(1, AbortSignal.abort(reason))).rejects.toBe(reason);
		expect(await settlesSoon(waiter)).toBe(true);
		pool.release(await waiter);
		pool.release(holder);
	});
});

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

	hostSessionStorage?: HostSessionStorage;

	getSessionFile(): string {
		return this.#sessionFile;
	}

	getHostSessionStorage(): HostSessionStorage | undefined {
		return this.hostSessionStorage;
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

describe("TaskTool nested admission through the session task pool", () => {
	it("keeps a nested batch within task.maxConcurrency without waiting on the parent's permit", async () => {
		const session = await nestedSessionUnderBusyParent();
		let running = 0;
		let peak = 0;
		const runSubprocess = async (options: ExecutorOptions): Promise<SingleResult> => {
			running += 1;
			peak = Math.max(peak, running);
			await Bun.sleep(5);
			running -= 1;
			return makeResult(options);
		};
		const tool = await TaskTool.create(session, { runSubprocess });

		await tool.execute("nested-batch", { agent: "architect", tasks: tasks("A", "B", "C", "D") } as TaskParams);
		await session.manager.waitForAll();

		expect(peak).toBe(1);
		expect(session.manager.getSubagentRecords({ ownerId: "nested-owner" }).map(r => r.status)).toEqual([
			"completed",
			"completed",
			"completed",
			"completed",
		]);
	});

	it("resumes a nested child at its own depth while the parent holds the last permit", async () => {
		const session = await nestedSessionUnderBusyParent();
		const runs: ExecutorOptions[] = [];
		const runSubprocess = async (options: ExecutorOptions): Promise<SingleResult> => {
			runs.push(options);
			return makeResult(options, runs.length === 1);
		};
		const tool = await TaskTool.create(session, { runSubprocess });

		await tool.execute("nested-resume", { agent: "architect", tasks: tasks("Child") } as TaskParams);
		await session.manager.waitForAll();
		const [record] = session.manager.getSubagentRecords({ ownerId: "nested-owner" });
		if (!record) throw new Error("Expected a paused child record.");
		expect(record.status).toBe("paused");

		expect(session.manager.resumeSubagent(record.subagentId, { ownerId: "nested-owner" }).ok).toBe(true);
		expect(await settlesSoon(session.manager.waitForAll())).toBe(true);
		expect(runs.map(run => run.runMode)).toEqual([undefined, "resume"]);
	});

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
		expect(session.manager.cancelSubagent(queued.subagentId, { ownerId: "nested-owner" })).toBe(true);
		await Bun.sleep(10);

		const latest = updates.at(-1)?.progress?.find(progress => progress.id.endsWith("Queued"));
		expect(latest?.status).toBe("aborted");
		release.resolve();
		await session.manager.waitForAll();
	});

	it("forwards the parent host session storage to subagent execution", async () => {
		const session = await nestedSessionUnderBusyParent();
		const storage = { sentinel: "host-store" } as unknown as HostSessionStorage;
		session.hostSessionStorage = storage;
		const runs: ExecutorOptions[] = [];
		const runSubprocess = async (options: ExecutorOptions): Promise<SingleResult> => {
			runs.push(options);
			return makeResult(options);
		};
		const tool = await TaskTool.create(session, { runSubprocess });

		await tool.execute("nested-host-storage", { agent: "architect", tasks: tasks("HostStore") } as TaskParams);
		await session.manager.waitForAll();

		expect(runs).toHaveLength(1);
		expect(runs[0]?.hostSessionStorage).toBe(storage);
	});
});
