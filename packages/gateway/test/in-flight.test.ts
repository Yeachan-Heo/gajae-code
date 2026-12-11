import { expect, test } from "bun:test";
import { skipWhileInFlight } from "../src/server/in-flight";

test("a tick that fires while the previous run is unsettled is skipped, and the next one runs", async () => {
	const runs: Array<() => void> = [];
	let skipped = 0;
	const tick = skipWhileInFlight(
		() => new Promise<void>((resolve) => runs.push(resolve)),
		() => skipped++,
	);
	const first = tick();
	await tick();
	await tick();
	expect(runs).toHaveLength(1);
	expect(skipped).toBe(2);
	runs[0]!();
	await first;
	const next = tick();
	expect(runs).toHaveLength(2);
	expect(skipped).toBe(2);
	runs[1]!();
	await next;
});

test("a run that rejects or throws releases the guard and reports the failure", async () => {
	let calls = 0;
	let skipped = 0;
	const rejecting = skipWhileInFlight(
		async () => {
			calls++;
			throw new Error("store closed");
		},
		() => skipped++,
	);
	await expect(rejecting()).rejects.toThrow("store closed");
	await expect(rejecting()).rejects.toThrow("store closed");
	const throwing = skipWhileInFlight(
		() => {
			calls++;
			throw new Error("sync failure");
		},
		() => skipped++,
	);
	await expect(throwing()).rejects.toThrow("sync failure");
	await expect(throwing()).rejects.toThrow("sync failure");
	expect(calls).toBe(4);
	expect(skipped).toBe(0);
});

test("a run that never settles holds only its own guard", async () => {
	let laneRuns = 0;
	let personaSkips = 0;
	const persona = skipWhileInFlight(
		() => new Promise<void>(() => {}),
		() => personaSkips++,
	);
	const lanes = skipWhileInFlight(
		async () => void laneRuns++,
		() => {},
	);
	for (let i = 0; i < 3; i++) {
		void persona();
		await lanes();
	}
	expect(personaSkips).toBe(2);
	expect(laneRuns).toBe(3);
});
