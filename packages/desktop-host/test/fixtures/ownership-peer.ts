/**
 * A second gjc process for the desktop ownership tests, run with `HOME` at the test's temp home.
 *
 * - `PEER_MODE=hold`: claims `PEER_SESSION_ID` as a terminal, prints `{"status":"claimed","pid":N}`,
 *   then holds it until killed or until a `release` line arrives on stdin.
 * - `PEER_MODE=open`: opens the transcript at `PEER_FILE` (in the managed store of `PEER_CWD` and
 *   `PEER_AGENT_DIR` when given) the way a terminal resumes it and prints
 *   the outcome: `{"status":"opened"}` or `{"status":"held","code":…,"holder":{…}}`.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { SessionManager } from "../../../coding-agent/src/session/session-manager";
import {
	claimSessionOwner,
	SessionHeldError,
	sessionOwnersDirectory,
	setSessionOwnerSurface,
} from "../../../coding-agent/src/session/session-ownership";

const home = process.env.HOME;
if (!home) throw new Error("missing HOME");
// Never claim outside the test's temp home.
if (!sessionOwnersDirectory().startsWith(`${await fs.realpath(home)}${path.sep}`)) {
	process.stdout.write(`${JSON.stringify({ status: "home_escaped" })}\n`);
	process.exit(3);
}
setSessionOwnerSurface("terminal");
const report = (value: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(value)}\n`);

if (process.env.PEER_MODE === "open") {
	const file = process.env.PEER_FILE;
	if (!file) throw new Error("missing PEER_FILE");
	try {
		const cwd = process.env.PEER_CWD;
		const agentDir = process.env.PEER_AGENT_DIR;
		const manager = await SessionManager.open(
			file,
			cwd && agentDir ? SessionManager.managedDestination(cwd, agentDir) : undefined,
		);
		report({ status: "opened", sessionId: manager.getSessionId() });
		// An interactive peer keeps the real writer open across each rename.
		if (process.env.PEER_RENAME) {
			for await (const title of console) {
				await manager.setSessionName(title, "user");
				await manager.flush();
				report({ status: "renamed", title: manager.getSessionName() });
			}
		}
		await manager.close();
	} catch (error) {
		if (!(error instanceof SessionHeldError)) throw error;
		report({ status: "held", code: error.code, holder: error.holder });
	}
	process.exit(0);
}

const sessionId = process.env.PEER_SESSION_ID;
if (!sessionId) throw new Error("missing PEER_SESSION_ID");
const result = await claimSessionOwner(sessionId, { surface: "terminal" });
if (result.status !== "claimed") {
	report({ status: result.status });
	process.exit(3);
}
report({ status: "claimed", pid: process.pid });
for await (const chunk of process.stdin) {
	if (Buffer.from(chunk).toString("utf8").includes("release")) {
		result.claim.release();
		report({ status: "released" });
	}
}
