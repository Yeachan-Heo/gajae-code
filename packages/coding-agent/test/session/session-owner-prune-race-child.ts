/**
 * Claims and releases one session in a loop for `session-owner-sidecar-prune.test.ts`, while the test
 * prunes the same sidecar. Runs with `HOME` set to the test's temp home. Each claim creates a marker
 * file exclusively and removes it before releasing, so a second process holding the session at the
 * same time (a lock split by an unlink) finds the marker and counts a violation. Prints one JSON line.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { claimSessionOwner, sessionOwnersDirectory } from "../../src/session/session-ownership";

const home = process.env.HOME;
const sessionId = process.env.RACE_SESSION_ID;
const marker = process.env.RACE_MARKER;
const iterations = Number(process.env.RACE_ITERATIONS ?? "200");
const pauseMs = Number(process.env.RACE_PAUSE_MS ?? "0");
const transcript = process.env.RACE_TRANSCRIPT;
if (!home || !sessionId || !marker || !transcript) throw new Error("missing HOME or a RACE_ variable");
// Never claim outside the test's temp home.
if (!sessionOwnersDirectory().startsWith(`${fs.realpathSync(home)}${path.sep}`)) process.exit(3);

let claimed = 0;
let held = 0;
let violations = 0;
for (let index = 0; index < iterations; index++) {
	const result = await claimSessionOwner(sessionId, { surface: "terminal" });
	if (result.status === "held") {
		held += 1;
		continue;
	}
	if (result.status !== "claimed") throw new Error(`unexpected claim status ${result.status}`);
	claimed += 1;
	// Record, as a claimed write does, a transcript that never exists, so the parent may prune the
	// sidecar whenever it is free. Written directly: a recorded write checks the transcript's header.
	fs.writeFileSync(path.join(sessionOwnersDirectory(), `${sessionId}.session-owner`), transcript);
	let mine = false;
	try {
		fs.writeFileSync(marker, String(process.pid), { flag: "wx" });
		mine = true;
	} catch {
		violations += 1;
	}
	await Bun.sleep(1);
	if (mine) fs.rmSync(marker);
	result.claim.release();
	// Room between claims, so a prune's unlocked scan can finish while neither claimer holds the session.
	if (pauseMs > 0) await Bun.sleep(pauseMs);
}
process.stdout.write(`${JSON.stringify({ claimed, held, violations })}\n`);
