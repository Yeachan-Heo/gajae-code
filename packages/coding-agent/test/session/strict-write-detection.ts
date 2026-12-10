/**
 * The strict seam for suites that gate on the write-path detector (single-owner design §7.4 G1:
 * zero detected writes, `write_while_held` or `write_without_claim`, in the strict-seam tests).
 *
 * The strict throw is not enough on its own: where the check sits inside a `try` that turns errors
 * into outcomes, the throw becomes a failed outcome and the test can still pass. The counter cannot
 * be swallowed, so each test's counter delta must equal the detections it declared (zero unless it
 * calls `expectStrictDetections`). Register it inside the suite's `describe`, so its `afterEach`
 * reads the counter before a file-level `afterEach` resets ownership state.
 */
import { afterEach, beforeEach, expect, vi } from "bun:test";
import { SessionOwnershipTestHooks, sessionOwnershipCounters } from "../../src/session/session-ownership";

/** Every write the detector caught: `write_while_held` plus `write_without_claim`. */
export function detectedWrites(): number {
	const counters = sessionOwnershipCounters();
	return counters.write_while_held + counters.write_without_claim;
}

let baseline = 0;
let declared = 0;

function detections(): number {
	return detectedWrites() - baseline;
}

/** Declare detections this test causes on purpose; the `afterEach` check then expects exactly that many. */
export function expectStrictDetections(count: number): void {
	declared += count;
}

/** Detections so far in this test that it did not declare. */
export function undeclaredStrictDetections(): number {
	return detections() - declared;
}

/** Build a fixture outside the strict seam; the detections it causes are not counted. */
export async function outsideStrictSeam<T>(setup: () => Promise<T>): Promise<T> {
	const strict = SessionOwnershipTestHooks.strictWriteDetection;
	delete SessionOwnershipTestHooks.strictWriteDetection;
	const before = detectedWrites();
	try {
		return await setup();
	} finally {
		baseline += detectedWrites() - before;
		if (strict === undefined) delete SessionOwnershipTestHooks.strictWriteDetection;
		else SessionOwnershipTestHooks.strictWriteDetection = strict;
	}
}

/**
 * Turn the strict seam on for each test of the enclosing `describe`. `settle` runs before the
 * counter is read, so writes a test leaves for close (rewrite debt) are counted too.
 */
export function useStrictWriteDetection(settle?: () => Promise<void>): void {
	beforeEach(() => {
		SessionOwnershipTestHooks.strictWriteDetection = true;
		baseline = detectedWrites();
		declared = 0;
	});
	afterEach(async () => {
		let failure: unknown;
		try {
			await settle?.();
		} catch (error) {
			failure = error;
		} finally {
			delete SessionOwnershipTestHooks.strictWriteDetection;
		}
		const delta = detections();
		// Once an afterEach throws, Bun skips the file's later afterEach hooks, which restore spies;
		// restore them here, so they cannot stack into the next test.
		if (failure !== undefined || delta !== declared) vi.restoreAllMocks();
		if (failure !== undefined) throw failure;
		expect(delta).toBe(declared);
	});
}
