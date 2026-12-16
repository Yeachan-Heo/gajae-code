// Opt-in event-loop stall diagnostic for Bun tests (issue #8411).
//
// Invocation:
//   bun test --preload ./scripts/test-stall-preload.ts --timeout 30000 \
//     ./packages/coding-agent/test/agent-session-resilient-retry.test.ts
//
// For each test this samples `performance.now()` from an unref'd 25ms interval
// timer and writes one stderr line: `[test-stall] {json}` with the test's
// ordinal, start/end timestamps, duration, and `maxDelayMs` — the largest
// excess of an observed gap over the 25ms interval. If teardown skips the
// final sample, the fallback reports only `ordinal` and `incomplete: true`.
//
// Limitations:
// - Serial only. The window is beforeEach..afterEach in a single process, so
//   concurrent tests (`test.concurrent`, `--concurrent`) overlap and their
//   samples cannot be separated.
// - A late timer can also reflect OS scheduling delays. Do not
//   attribute a stall to GC (or to any specific cause) from this signal alone.
import { afterAll, afterEach, beforeEach } from "bun:test";

const SAMPLE_INTERVAL_MS = 25;

let ordinal = 0;
let startMs = 0;
let lastSampleMs = 0;
let maxDelayMs = 0;
let timer: NodeJS.Timeout | undefined;

function sample(): void {
	const now = performance.now();
	const excess = now - lastSampleMs - SAMPLE_INTERVAL_MS;
	if (excess > maxDelayMs) maxDelayMs = excess;
	lastSampleMs = now;
}

beforeEach(() => {
	finish(true);
	ordinal += 1;
	startMs = performance.now();
	lastSampleMs = startMs;
	maxDelayMs = 0;
	timer = setInterval(sample, SAMPLE_INTERVAL_MS);
	timer.unref();
});

// Bun skips the preload's afterEach if a local teardown throws. Discard that
// window instead of counting time between tests as a stall.
function finish(incomplete: boolean): void {
	if (!timer) return;
	// Final sample covers the gap since the last tick before stopping the timer.
	sample();
	clearInterval(timer);
	timer = undefined;
	if (incomplete) {
		process.stderr.write(`[test-stall] ${JSON.stringify({ ordinal, incomplete })}\n`);
		return;
	}
	const endMs = lastSampleMs;
	process.stderr.write(
		`[test-stall] ${JSON.stringify({
			ordinal,
			startMs: Math.round(startMs),
			endMs: Math.round(endMs),
			durationMs: Math.round(endMs - startMs),
			maxDelayMs: Math.round(maxDelayMs),
		})}\n`,
	);
}

afterEach(() => finish(false));
afterAll(() => finish(true));
