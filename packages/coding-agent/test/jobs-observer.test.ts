import { afterEach, beforeAll, describe, expect, test, vi } from "bun:test";
import { AsyncJobManager } from "../src/async/job-manager";
import { JobsOverlayComponent } from "../src/modes/components/jobs-overlay";
import { buildJobDetailItems, buildJobsListItems, parseJobRef } from "../src/modes/components/jobs-overlay-model";
import { SessionHub } from "../src/modes/components/session-hub";
import { SessionObserverOverlayComponent } from "../src/modes/components/session-observer-overlay";
import { IrcObservationLedger } from "../src/modes/irc-observation-ledger";
import { JobsObserver } from "../src/modes/jobs-observer";
import { SessionObserverRegistry } from "../src/modes/session-observer-registry";
import { initTheme } from "../src/modes/theme/theme";
import { CronTool, calculateCronFireTimeMs, resetCronRegistryForTests } from "../src/tools/cron";
import type { ToolSession } from "../src/tools/index";

const OWNER = "0-Main";

beforeAll(() => initTheme());

function makeManager(): AsyncJobManager {
	return new AsyncJobManager({ onJobComplete: async () => {} });
}

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

/** A run that stays "running" until the job is cancelled (abort-aware, so dispose settles it). */
function abortable(signal: AbortSignal): Promise<string> {
	return new Promise<string>(resolve => {
		if (signal.aborted) return resolve("aborted");
		signal.addEventListener("abort", () => resolve("aborted"), { once: true });
	});
}

function registerMonitor(manager: AsyncJobManager, label: string, ownerId = OWNER): string {
	return manager.register("bash", label, async ({ signal }) => abortable(signal), {
		ownerId,
		metadata: { monitor: true },
	});
}

function createCronSession(ownerId = OWNER, delivery?: () => Promise<void>): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		getSessionId: () => "test-session",
		getAgentId: () => ownerId,
		sendCustomMessage: async () => delivery?.(),
		allocateOutputArtifact: async () => ({}),
	} as unknown as ToolSession;
}

afterEach(() => {
	resetCronRegistryForTests();
	AsyncJobManager.setInstance(undefined);
	vi.useRealTimers();
});

describe("JobsObserver", () => {
	test("counts active monitors separately while retaining ordinary owner-scoped jobs", async () => {
		const manager = makeManager();
		const observer = new JobsObserver(manager, OWNER);

		registerMonitor(manager, "tail log");
		manager.register("bash", "plain", async ({ signal }) => abortable(signal), { ownerId: OWNER });
		manager.register("task", "agent", async ({ signal }) => abortable(signal), { ownerId: OWNER });
		manager.register("bash", "foreign", async ({ signal }) => abortable(signal), { ownerId: "other" });

		const snapshot = observer.getSnapshot();
		expect(snapshot.activeMonitorCount).toBe(1);
		expect(snapshot.monitors.map(m => m.label)).toEqual(["tail log"]);
		expect(snapshot.worstState).toBe("running");
		expect(buildJobsListItems(snapshot).map(item => item.label)).toEqual([
			"monitor · tail log",
			"bash · plain",
			"task · agent",
		]);

		observer.dispose();
		await manager.dispose();
	});

	test("ordinary running jobs stay inspectable after successful delivery", async () => {
		const manager = makeManager();
		const observer = new JobsObserver(manager, OWNER);
		const completion = Promise.withResolvers<string>();
		const id = manager.register("bash", "ordinary", () => completion.promise, { ownerId: OWNER });
		try {
			expect(observer.getSnapshot().worstState).toBe("running");
			const running = buildJobsListItems(observer.getSnapshot());
			expect(running).toHaveLength(1);
			const ref = parseJobRef(running[0].value);
			if (!ref) throw new Error("Expected job reference");
			expect(ref.id).toBe(id);
			completion.resolve("done");
			await flush();
			const snapshot = observer.getSnapshot();
			expect(buildJobsListItems(snapshot)[0].value).toBe(running[0].value);
			expect(buildJobsListItems(snapshot)[0].description).toBe("completed · delivered");
			expect(buildJobDetailItems(snapshot, ref)).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ label: "Status", description: "completed" }),
					expect.objectContaining({ label: "Delivery", description: "delivered" }),
				]),
			);
			expect(buildJobDetailItems(snapshot, ref).some(item => item.value.startsWith("action:"))).toBe(false);
			expect(snapshot.worstState).toBe("none");
		} finally {
			completion.resolve("done");
			observer.dispose();
			await manager.dispose();
		}
	});

	test("refresh preserves list and detail selection and valid confirmation, but retires stale actions", async () => {
		const manager = makeManager();
		const observer = new JobsObserver(manager, OWNER);
		const id = registerMonitor(manager, "selected");
		const overlay = new JobsOverlayComponent(observer, { close: () => {}, requestRender: () => {} });
		const off = observer.onChange(() => overlay.refresh());
		try {
			registerMonitor(manager, "new monitor");
			await flush();
			expect(overlay.getFocus().getSelectedItem()?.value).toBe(`monitor:${id}`);
			overlay.handleInput("\r");
			overlay.getFocus().setSelectedIndex(3);
			manager.appendOutput(id, "fresh output\n");
			await flush();
			expect(overlay.getFocus().getSelectedItem()).toEqual(
				expect.objectContaining({
					label: "Output",
					description: "fresh output",
				}),
			);
			overlay.getFocus().setSelectedIndex(4);
			overlay.handleInput("\r");
			overlay.handleInput("j");
			registerMonitor(manager, "unrelated");
			await flush();
			expect(overlay.confirming).toBe(true);
			expect(overlay.getFocus().getSelectedItem()?.value).toBe("yes");
			expect(manager.getJob(id)?.status).toBe("running");
			manager.cancel(id);
			await flush();
			expect(overlay.confirming).toBe(false);
			expect(overlay.inDetail).toBe(true);
			expect(overlay.render(100).join("\n")).not.toContain("Cancel this monitor");
		} finally {
			off();
			overlay.dispose();
			observer.dispose();
			await manager.dispose();
		}
	});

	test("open Hub Jobs refreshes output and terminal rows and unsubscribes on disposal", async () => {
		const manager = makeManager();
		const observer = new JobsObserver(manager, OWNER);
		const sessions = new SessionObserverOverlayComponent(new SessionObserverRegistry(), () => {}, []);
		let renders = 0;
		const hub = new SessionHub(
			sessions,
			new IrcObservationLedger(),
			observer,
			[],
			{
				close: () => {},
				requestRender: () => {
					renders++;
				},
			},
			"Jobs",
		);
		try {
			const id = registerMonitor(manager, "live monitor");
			await flush();
			expect(hub.render(100).join("\n")).toContain("live monitor");
			hub.handleInput("\r");
			manager.appendOutput(id, "live output\n");
			await flush();
			expect(hub.render(100).join("\n")).toContain("live output");
			manager.cancel(id);
			await flush();
			expect(hub.render(100).join("\n")).toContain("cancelled");
			hub.dispose();
			const before = renders;
			registerMonitor(manager, "after close");
			await flush();
			expect(renders).toBe(before);
		} finally {
			hub.dispose();
			observer.dispose();
			await manager.dispose();
		}
	});

	test("does not count a backgrounded monitor that is also surfaced as folded work", async () => {
		const manager = makeManager();
		const observer = new JobsObserver(manager, OWNER);
		const backgroundedId = registerMonitor(manager, "folded monitor");
		const backgrounded = manager.getJob(backgroundedId);
		if (!backgrounded) throw new Error("expected backgrounded monitor job");
		manager.markBackgrounded(backgroundedId, backgrounded.generation, "chord");
		registerMonitor(manager, "active monitor");

		const snapshot = observer.getSnapshot();
		expect(snapshot.activeMonitorCount).toBe(1);
		expect(snapshot.foldedJobs).toEqual(
			expect.arrayContaining([expect.objectContaining({ id: backgroundedId, backgrounded: true })]),
		);

		observer.dispose();
		await manager.dispose();
	});

	test("cancelMonitor rejects a foreign owner's monitor id", async () => {
		const manager = makeManager();
		const observer = new JobsObserver(manager, OWNER);
		const ownedId = registerMonitor(manager, "owned", OWNER);
		const foreignId = registerMonitor(manager, "foreign", "other-owner");

		expect(observer.cancelMonitor(foreignId)).toBe(false);
		expect(manager.getJob(foreignId)?.status).toBe("running");
		expect(observer.cancelMonitor(ownedId)).toBe(true);
		expect(manager.getJob(ownedId)?.status).toBe("cancelled");

		observer.dispose();
		await manager.dispose();
	});

	test("AC2/AC3 failure latches red until acknowledged; completed/failed not counted active", async () => {
		const manager = makeManager();
		const observer = new JobsObserver(manager, OWNER);

		manager.register(
			"bash",
			"bad monitor",
			async () => {
				throw new Error("boom");
			},
			{ ownerId: OWNER, metadata: { monitor: true } },
		);
		await flush();

		let snapshot = observer.getSnapshot();
		expect(snapshot.activeMonitorCount).toBe(0);
		expect(snapshot.worstState).toBe("failed");
		expect(snapshot.failedUnacknowledged).toBe(true);

		observer.acknowledgeFailures();
		snapshot = observer.getSnapshot();
		expect(snapshot.failedUnacknowledged).toBe(false);
		expect(snapshot.worstState).toBe("none");

		observer.dispose();
		await manager.dispose();
	});

	test("failure already present at construction is latched immediately", async () => {
		const manager = makeManager();
		manager.register(
			"bash",
			"bad monitor",
			async () => {
				throw new Error("boom");
			},
			{ ownerId: OWNER, metadata: { monitor: true } },
		);
		await flush();

		// Observer constructed AFTER the monitor already failed.
		const observer = new JobsObserver(manager, OWNER);
		const snapshot = observer.getSnapshot();
		expect(snapshot.worstState).toBe("failed");
		expect(snapshot.failedUnacknowledged).toBe(true);

		observer.dispose();
		await manager.dispose();
	});

	test("handled foreground failures do not latch or surface as folded jobs", async () => {
		const manager = makeManager();
		const observer = new JobsObserver(manager, OWNER);

		const jobId = manager.register(
			"bash",
			"handled foreground failure",
			async () => {
				throw new Error("foreground failure");
			},
			{ ownerId: OWNER },
		);
		await flush();

		const snapshot = observer.getSnapshot();
		expect(manager.getJob(jobId)?.status).toBe("failed");
		expect(manager.getJob(jobId)?.metadata?.backgrounded).not.toBe(true);
		expect(snapshot.failedUnacknowledged).toBe(false);
		expect(snapshot.worstState).toBe("none");
		expect(snapshot.foldedJobs).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: jobId })]));

		observer.dispose();
		await manager.dispose();
	});

	test("AC5/AC13 onChange fires (debounced) when a monitor registers", async () => {
		const manager = makeManager();
		const observer = new JobsObserver(manager, OWNER);
		let fires = 0;
		observer.onChange(() => {
			fires += 1;
		});

		registerMonitor(manager, "m1");
		registerMonitor(manager, "m2");
		await flush();

		expect(fires).toBeGreaterThanOrEqual(1);
		observer.dispose();
		await manager.dispose();
	});

	test("dispose unsubscribes: no notifications after dispose", async () => {
		const manager = makeManager();
		const observer = new JobsObserver(manager, OWNER);
		let fires = 0;
		observer.onChange(() => {
			fires += 1;
		});
		observer.dispose();

		registerMonitor(manager, "after dispose");
		await flush();
		expect(fires).toBe(0);

		await manager.dispose();
	});

	test("AC6 cron jobs counted via the cron change hook + listing accessor", async () => {
		const manager = makeManager();
		AsyncJobManager.setInstance(manager);
		const observer = new JobsObserver(manager, OWNER);
		let fires = 0;
		observer.onChange(() => {
			fires += 1;
		});

		const tool = new CronTool(createCronSession());
		await tool.execute("call-1", {
			op: "create",
			cron_expression: "*/5 * * * *",
			prompt: "/review-pr 1",
			recurring: true,
		});
		await flush();

		const snapshot = observer.getSnapshot();
		expect(snapshot.activeCronCount).toBe(1);
		expect(snapshot.crons[0]?.recurring).toBe(true);
		expect(snapshot.worstState).toBe("running");
		expect(fires).toBeGreaterThanOrEqual(1);

		observer.dispose();
		await manager.dispose();
	});

	test("cron firing state remains visible to observers until delivery settles", async () => {
		const now = new Date("2026-06-02T12:00:10");
		vi.useFakeTimers({ now });
		const manager = makeManager();
		AsyncJobManager.setInstance(manager);
		const observer = new JobsObserver(manager, OWNER);
		const delivery = Promise.withResolvers<void>();
		const tool = new CronTool(createCronSession(OWNER, () => delivery.promise));
		const result = await tool.execute("call", {
			op: "create",
			cron_expression: "1 12 * * *",
			prompt: "pending delivery",
			recurring: true,
		});
		if (!result.details?.id) throw new Error("Expected cron id");
		const fireAt = calculateCronFireTimeMs({
			id: result.details.id,
			cronExpression: "1 12 * * *",
			baseMatchMs: new Date("2026-06-02T12:01:00").getTime(),
			recurring: true,
			nowMs: now.getTime(),
		});
		vi.advanceTimersByTime(fireAt - now.getTime());
		await Promise.resolve();
		expect(observer.getSnapshot().crons[0]?.firing).toBe(true);
		delivery.resolve();
		await Promise.resolve();
		await Promise.resolve();
		expect(observer.getSnapshot().crons[0]?.firing).toBe(false);
		observer.dispose();
		await manager.dispose();
	});

	test("deleteCron only removes jobs owned by the observer", async () => {
		const manager = makeManager();
		AsyncJobManager.setInstance(manager);
		const observer = new JobsObserver(manager, OWNER);
		const ownTool = new CronTool(createCronSession(OWNER));
		const otherTool = new CronTool(createCronSession("0-Other"));

		const own = await ownTool.execute("own", {
			op: "create",
			cron_expression: "*/5 * * * *",
			prompt: "own",
			recurring: true,
		});
		const other = await otherTool.execute("other", {
			op: "create",
			cron_expression: "*/5 * * * *",
			prompt: "other",
			recurring: true,
		});
		if (!own.details || !other.details) throw new Error("Expected cron create details");
		await flush();

		expect(observer.getSnapshot().crons.map(cron => cron.id)).toEqual([own.details.id!]);
		expect(observer.deleteCron(other.details.id!)).toBe(false);
		expect(observer.getSnapshot().crons.map(cron => cron.id)).toEqual([own.details.id!]);
		expect(observer.deleteCron(own.details.id!)).toBe(true);
		await flush();
		expect(observer.getSnapshot().crons).toHaveLength(0);

		const otherObserver = new JobsObserver(manager, "0-Other");
		expect(otherObserver.getSnapshot().crons.map(cron => cron.id)).toEqual([other.details.id!]);
		otherObserver.dispose();
		observer.dispose();
		await manager.dispose();
	});
});
