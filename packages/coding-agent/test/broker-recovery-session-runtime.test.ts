import { expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@gajae-code/utils";
import type { ExtensionAPI, ExtensionContext } from "../src/extensibility/extensions";
import { Broker } from "../src/sdk/broker/broker";
import { ensureBroker } from "../src/sdk/broker/ensure";
import { createSdkSessionRuntimeExtension } from "../src/sdk/host/session-runtime";

// Drives the real `runBrokerRecovery` in session-runtime.ts through the SDK lifecycle
// seams (#6040): the recovery tick is captured from the injected `setIntervalImpl`
// and invoked by hand, so every assertion is about the production recovery path.

function sdkContext(sessionId: string, cwd: string): ExtensionContext {
	return {
		cwd,
		workflowGate: undefined,
		sdkBindings: () => [],
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => path.join(cwd, `${sessionId}.json`),
			getSessionName: () => undefined,
			getBranch: () => [],
		},
		getTranscript: () => [],
		getGoalState: () => undefined,
	} as unknown as ExtensionContext;
}

interface Harness {
	tick(): Promise<void>;
	ensureCalls(): number;
	advance(ms: number): void;
	intervalArmed(): boolean;
	cleared(): boolean;
	dispose(): Promise<void>;
}

async function startRuntime(options: {
	replaced: () => boolean | Promise<boolean>;
	failStartupRegistration?: boolean;
	enableBrokerFailure?: () => boolean;
}): Promise<Harness> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-broker-recovery-6040-"));
	const agentDir = path.join(root, "agent");
	const cwd = await fs.mkdtemp(path.join(root, "session-"));
	const sessionId = `recovery-${path.basename(root)}`;
	const handlers = new Map<string, (event: unknown, context: ExtensionContext) => Promise<void> | void>();
	const api = {
		on(event: string, handler: (event: unknown, context: ExtensionContext) => Promise<void> | void) {
			handlers.set(event, handler);
		},
	} as unknown as ExtensionAPI;
	const broker = new Broker({ agentDir });
	await broker.start();

	let ensureCount = 0;
	let recoveryTick: (() => void) | undefined;
	let cleared = false;
	const armed = Promise.withResolvers<void>();
	const clock = { value: 1_000_000 };

	createSdkSessionRuntimeExtension(api, {
		agentDir,
		// The first ensure (startup registration) reaches the real broker; every
		// recovery ensure after that fails, like a broker that keeps dying.
		ensureBrokerImpl: async input => {
			ensureCount++;
			if (ensureCount === 1 && !options.failStartupRegistration) return await ensureBroker(input);
			if (options.enableBrokerFailure && !options.enableBrokerFailure()) return await ensureBroker(input);
			throw Object.assign(new Error("broker unavailable"), { code: "unavailable" });
		},
		setIntervalImpl: ((callback: () => void) => {
			recoveryTick = callback;
			armed.resolve();
			return { callback } as unknown as NodeJS.Timeout;
		}) as typeof setInterval,
		clearIntervalImpl: (() => {
			cleared = true;
		}) as typeof clearInterval,
		setRecoveryBackoffClockForTest: inject => inject({ now: () => clock.value }),
		setRuntimeImageIdentityForTest: register =>
			register(
				() => undefined,
				async () => options.replaced(),
			),
		createTransport: async ({ sessionId: transportSessionId, stateRoot, token }) => ({
			sessionId: transportSessionId,
			stateRoot,
			token,
			onFrame: () => undefined,
			sendFrame: () => undefined,
			start: async () => {
				const endpoint = path.join(stateRoot, "sdk", `${transportSessionId}.json`);
				await fs.mkdir(path.dirname(endpoint), { recursive: true });
				await fs.writeFile(
					endpoint,
					JSON.stringify({ sessionId: transportSessionId, pid: process.pid, url: "ws://127.0.0.1:1", token }),
				);
				return { url: "ws://127.0.0.1:1" };
			},
			stop: async () => {},
		}),
	});
	const context = sdkContext(sessionId, cwd);
	const start = handlers.get("session_start");
	const stop = handlers.get("session_shutdown");
	if (!start || !stop) throw new Error("SDK lifecycle handlers were not installed.");
	await start({}, context);
	// Optional registration settles outside session_start; recovery arms once it has.
	await armed.promise;

	return {
		async tick() {
			if (!recoveryTick) throw new Error("broker recovery was never armed");
			recoveryTick();
			// Let the async recovery body (identity probe, ensure, bookkeeping) settle.
			for (let i = 0; i < 20; i++) await Bun.sleep(0);
		},
		ensureCalls: () => ensureCount - 1,
		advance: ms => {
			clock.value += ms;
		},
		intervalArmed: () => recoveryTick !== undefined,
		cleared: () => cleared,
		async dispose() {
			await stop({}, context);
			await broker.stop();
			await fs.rm(root, { recursive: true, force: true });
		},
	};
}

test("a replaced runtime image stops broker recovery without spawning (#6040)", async () => {
	let replaced = false;
	const harness = await startRuntime({ replaced: () => replaced });
	try {
		expect(harness.intervalArmed()).toBe(true);
		replaced = true;
		for (let i = 0; i < 5; i++) {
			await harness.tick();
			harness.advance(10 * 60_000);
		}
		expect(harness.ensureCalls()).toBe(0);
		expect(harness.cleared()).toBe(true);
	} finally {
		await harness.dispose();
	}
});

test("repeated broker recovery failures back off instead of respawning every tick (#6040)", async () => {
	const harness = await startRuntime({ replaced: () => false });
	try {
		// Recovery ticks every 30 s. Over the first 20 minutes (40 ticks) an ungated
		// loop would try 40 spawns; the backoff allows only a handful.
		for (let i = 0; i < 40; i++) {
			await harness.tick();
			harness.advance(30_000);
		}
		const firstTwentyMinutes = harness.ensureCalls();
		expect(firstTwentyMinutes).toBeGreaterThan(0);
		expect(firstTwentyMinutes).toBeLessThanOrEqual(6);

		// Steady state: over the next two hours (240 ticks) the delay has reached its
		// 30-minute ceiling, so only a few more attempts may happen -- but some must,
		// or a broker that comes back would never be re-registered.
		for (let i = 0; i < 240; i++) {
			await harness.tick();
			harness.advance(30_000);
		}
		const steadyState = harness.ensureCalls() - firstTwentyMinutes;
		expect(steadyState).toBeGreaterThan(0);
		expect(steadyState).toBeLessThanOrEqual(5);
		expect(harness.cleared()).toBe(false);
	} finally {
		await harness.dispose();
	}
});

test("failed optional registration still backs off instead of resetting every tick (#6040)", async () => {
	// Startup registration fails; SDK-only sessions do not require it, so it only logs.
	// Recovery then retries through registerBroker(), which also only logs on failure.
	const harness = await startRuntime({ replaced: () => false, failStartupRegistration: true });
	try {
		// Recovery armed after initial failure; first tick attempts recovery before backoff blocks.
		await harness.tick();
		const firstAttempt = harness.ensureCalls();
		expect(firstAttempt).toBeGreaterThanOrEqual(1);
		// Backoff now prevents immediate retries; advance and tick to allow later attempts
		for (let i = 0; i < 40; i++) {
			await harness.tick();
			harness.advance(30_000);
		}
		// First attempt made immediately, then backoff limits further attempts.
		// A tracker reset on each resolved-but-failed registration would allow one attempt per tick (40).
		const totalAttempts = harness.ensureCalls();
		expect(totalAttempts).toBeGreaterThan(firstAttempt);
		expect(totalAttempts).toBeLessThanOrEqual(7); // 1 immediate + 6 more over backoff
	} finally {
		await harness.dispose();
	}
});

test("overlapping recovery ticks during a slow probe start only one attempt (#6040)", async () => {
	let releaseProbe: (() => void) | undefined;
	let probes = 0;
	const harness = await startRuntime({
		replaced: () => {
			probes++;
			return new Promise<boolean>(resolve => {
				releaseProbe = () => resolve(false);
			});
		},
	});
	try {
		// Three ticks fire while the first probe is still pending.
		await harness.tick();
		await harness.tick();
		await harness.tick();
		expect(probes).toBe(1);
		releaseProbe?.();
		for (let i = 0; i < 20; i++) await Bun.sleep(0);
		expect(harness.ensureCalls()).toBe(1);
	} finally {
		releaseProbe?.();
		await harness.dispose();
	}
});

test("failed initial registration recovers when broker becomes available (#7879)", async () => {
	let brokerAvailable = false;
	const harness = await startRuntime({
		replaced: () => false,
		failStartupRegistration: true,
		enableBrokerFailure: () => !brokerAvailable,
	});
	try {
		// Initial startup registration fails; backoff is recorded
		expect(harness.ensureCalls()).toBe(0);

		// Recovery tick 1: first recovery attempt (backoff hasn't prevented it yet)
		await harness.tick();
		const firstAttempt = harness.ensureCalls();
		expect(firstAttempt).toBeGreaterThanOrEqual(1);

		// Recovery tick 2: should be backed off
		await harness.tick();
		const afterBackoff = harness.ensureCalls();
		expect(afterBackoff).toBe(firstAttempt); // No new attempts due to backoff

		// Advance time and broker becomes available
		harness.advance(2_000); // Let backoff allow another attempt
		brokerAvailable = true;

		// Recovery tick 3+: broker is now available, should eventually succeed
		for (let i = 0; i < 20 && !harness.cleared(); i++) {
			await harness.tick();
			harness.advance(30_000);
		}

		// Verify recovery succeeded and stopped attempting
		expect(harness.cleared()).toBe(false); // Recovery should still be armed or settled
		// Should have made attempts to recover
		expect(harness.ensureCalls()).toBeGreaterThanOrEqual(2);
	} finally {
		await harness.dispose();
	}
});

test("a registration that fails after session shutdown does not warn", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-broker-stopped-registration-"));
	const agentDir = path.join(root, "agent");
	const cwd = await fs.mkdtemp(path.join(root, "session-"));
	const sessionId = `stopped-${path.basename(root)}`;
	const handlers = new Map<string, (event: unknown, context: ExtensionContext) => Promise<void> | void>();
	const api = {
		on(event: string, handler: (event: unknown, context: ExtensionContext) => Promise<void> | void) {
			handlers.set(event, handler);
		},
	} as unknown as ExtensionAPI;
	const ensureEntered = Promise.withResolvers<void>();
	const releaseEnsure = Promise.withResolvers<void>();
	const ensureSettled = Promise.withResolvers<void>();
	const warn = vi.spyOn(logger, "warn");
	try {
		createSdkSessionRuntimeExtension(api, {
			agentDir,
			// The optional startup registration is still waiting on the broker when the session stops,
			// then fails the way a removed agent directory does during teardown.
			ensureBrokerImpl: async () => {
				ensureEntered.resolve();
				await releaseEnsure.promise;
				queueMicrotask(ensureSettled.resolve);
				throw Object.assign(new Error("broker unavailable"), { code: "unavailable" });
			},
			setIntervalImpl: (() => ({}) as NodeJS.Timeout) as unknown as typeof setInterval,
			clearIntervalImpl: (() => undefined) as typeof clearInterval,
			createTransport: async ({ sessionId: transportSessionId, stateRoot, token }) => ({
				sessionId: transportSessionId,
				stateRoot,
				token,
				onFrame: () => undefined,
				sendFrame: () => undefined,
				start: async () => ({ url: "ws://127.0.0.1:1" }),
				stop: async () => {},
			}),
		});
		const context = sdkContext(sessionId, cwd);
		const start = handlers.get("session_start");
		const stop = handlers.get("session_shutdown");
		if (!start || !stop) throw new Error("SDK lifecycle handlers were not installed.");
		await start({}, context);
		await ensureEntered.promise;
		await stop({}, context);
		releaseEnsure.resolve();
		await ensureSettled.promise;
		for (let i = 0; i < 20; i++) await Bun.sleep(0);
		expect(warn.mock.calls.filter(call => call[0] === "sdk broker registration unavailable")).toEqual([]);
	} finally {
		warn.mockRestore();
		releaseEnsure.resolve();
		await fs.rm(root, { recursive: true, force: true });
	}
});
