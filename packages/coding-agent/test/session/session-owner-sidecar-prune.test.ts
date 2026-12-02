import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	claimSessionOwner,
	probeSessionOwner,
	pruneSessionOwnerSidecars,
	recordSessionTranscript,
	resetSessionOwnershipForTests,
	type SessionOwnerClaim,
	SessionOwnershipTestHooks,
	sessionOwnerKey,
	sessionOwnersDirectory,
} from "../../src/session/session-ownership";

const supported = process.platform === "linux" || process.platform === "darwin";
const holderScript = path.join(import.meta.dir, "session-ownership-holder-child.ts");
const raceScript = path.join(import.meta.dir, "session-owner-prune-race-child.ts");
const DAY_MS = 24 * 60 * 60 * 1000;

let home: string;
let preloadHome: string | undefined;
let claims: SessionOwnerClaim[];

beforeEach(async () => {
	home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-owner-prune-")));
	preloadHome = SessionOwnershipTestHooks.homeOverride;
	SessionOwnershipTestHooks.homeOverride = home;
	SessionOwnershipTestHooks.statsDbPath = path.join(home, "stats.db");
	claims = [];
	resetSessionOwnershipForTests();
	if (!sessionOwnersDirectory().startsWith(`${home}${path.sep}`)) throw new Error("owners directory escaped");
});

afterEach(async () => {
	try {
		for (const claim of claims.splice(0)) claim.release();
		resetSessionOwnershipForTests();
	} finally {
		SessionOwnershipTestHooks.homeOverride = preloadHome;
		delete SessionOwnershipTestHooks.statsDbPath;
		await fs.rm(home, { recursive: true, force: true });
	}
});

function ownersPath(sessionId: string, suffix: ".session-owner" | ".owner.json"): string {
	return path.join(sessionOwnersDirectory(), `${sessionOwnerKey(sessionId)}${suffix}`);
}

async function exists(file: string): Promise<boolean> {
	return fs.lstat(file).then(
		() => true,
		() => false,
	);
}

/** Backdate a sidecar's last claim. */
async function age(sessionId: string, ms: number): Promise<void> {
	const seconds = (Date.now() - ms) / 1000;
	await fs.utimes(ownersPath(sessionId, ".session-owner"), seconds, seconds);
}

async function claim(sessionId: string): Promise<SessionOwnerClaim> {
	const result = await claimSessionOwner(sessionId, { surface: "terminal" });
	if (result.status !== "claimed") throw new Error(`expected a claim, got ${result.status}`);
	return result.claim;
}

/** A child process environment whose home is this test's temp home. */
function childEnv(extra: Record<string, string>): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { ...process.env, HOME: home };
	for (const key of Object.keys(env))
		if (key.startsWith("XDG_") || /^(GJC|PI)_(CONFIG|CODING_AGENT)_DIR$/.test(key)) delete env[key];
	return { ...env, ...extra };
}

describe.if(supported)("session owner sidecar pruning", () => {
	it("removes only free sidecars whose recorded transcript is gone, with their records", async () => {
		const transcript = (name: string) => path.join(home, "sessions", `${name}.jsonl`);
		await fs.mkdir(path.join(home, "sessions"));
		for (const name of ["deleted", "fresh", "live", "unrecorded", "held"]) {
			const claimed = await claim(name);
			await fs.writeFile(transcript(name), `${JSON.stringify({ type: "session", id: name })}\n`);
			if (name !== "unrecorded") recordSessionTranscript(claimed, transcript(name));
			if (name !== "live") await fs.rm(transcript(name));
			if (name === "held") claims.push(claimed);
			else claimed.release();
			await age(name, 8 * DAY_MS);
		}
		await age("fresh", 0);
		// Only the live session's transcript still exists.
		await fs.writeFile(ownersPath("deleted", ".owner.json"), "{}", { mode: 0o600 });

		expect(await pruneSessionOwnerSidecars()).toBe(1);
		expect(await exists(ownersPath("deleted", ".session-owner"))).toBe(false);
		expect(await exists(ownersPath("deleted", ".owner.json"))).toBe(false);
		for (const kept of ["fresh", "live", "unrecorded", "held"])
			expect(await exists(ownersPath(kept, ".session-owner"))).toBe(true);
		expect(await fs.readFile(ownersPath("live", ".session-owner"), "utf8")).toBe(transcript("live"));
		expect(await exists(ownersPath("held", ".owner.json"))).toBe(true);
		expect(await probeSessionOwner("held")).toMatchObject({ state: "held", self: true });

		// The next claim of a pruned session creates its sidecar again and holds it.
		claims.push(await claim("deleted"));
		expect(await probeSessionOwner("deleted")).toMatchObject({ state: "held", self: true });
	});

	// gjc versions from before the post-lock recheck lock a sidecar without checking it is still on
	// disk, so nothing calls the sweep while they may run: a process that only claims leaves a
	// prunable sidecar in place.
	it("is never run by a claiming process on its own", async () => {
		await fs.mkdir(path.join(home, "sessions"));
		const gone = path.join(home, "sessions", "gone.jsonl");
		await fs.writeFile(gone, `${JSON.stringify({ type: "session", id: "gone" })}\n`);
		const deleted = await claim("gone");
		recordSessionTranscript(deleted, gone);
		deleted.release();
		await fs.rm(gone);
		await age("gone", 8 * DAY_MS);
		claims.push(await claim("other"));
		await Bun.sleep(6_000);
		expect(await exists(ownersPath("gone", ".session-owner"))).toBe(true);
		// Run explicitly, the same sidecar goes.
		expect(await pruneSessionOwnerSidecars()).toBe(1);
	}, 20_000);

	it("never records a transcript path that is a symlink", async () => {
		await fs.mkdir(path.join(home, "sessions"));
		const real = path.join(home, "sessions", "linked.jsonl");
		const link = path.join(home, "sessions", "link.jsonl");
		await fs.writeFile(real, `${JSON.stringify({ type: "session", id: "linked" })}\n`);
		await fs.symlink(real, link);
		const claimed = await claim("linked");
		claims.push(claimed);
		recordSessionTranscript(claimed, link);
		expect(await fs.readFile(ownersPath("linked", ".session-owner"), "utf8")).toBe("");
		recordSessionTranscript(claimed, real);
		expect(await fs.readFile(ownersPath("linked", ".session-owner"), "utf8")).toBe(real);
	});

	it("never creates the owners directory", async () => {
		expect(await pruneSessionOwnerSidecars()).toBe(0);
		expect(await fs.readdir(home)).toEqual([]);
	});

	it("keeps a sidecar another process holds", async () => {
		const child = Bun.spawn([process.execPath, holderScript], {
			cwd: import.meta.dir,
			env: childEnv({ OWNER_SESSION_ID: "other", OWNER_SURFACE: "terminal" }),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		try {
			const reader = child.stdout.getReader();
			const ready = JSON.parse(new TextDecoder().decode((await reader.read()).value)) as { status: string };
			reader.releaseLock();
			expect(ready.status).toBe("claimed");
			// As if the holder recorded a transcript that is gone: still held, so still kept.
			await fs.writeFile(ownersPath("other", ".session-owner"), path.join(home, "gone.jsonl"));
			await age("other", 8 * DAY_MS);
			expect(await pruneSessionOwnerSidecars({ minAgeMs: 0 })).toBe(0);
			expect(await exists(ownersPath("other", ".session-owner"))).toBe(true);
			expect(await exists(ownersPath("other", ".owner.json"))).toBe(true);
			expect(await probeSessionOwner("other")).toMatchObject({ state: "held", self: false });
		} finally {
			child.stdin.write("release\n");
			await child.stdin.end();
			await child.exited;
		}
	});

	// Two processes claim and release one session as fast as they can while this process prunes its
	// sidecar with no minimum age. A claimer that kept a lock on a pruned file would hold the session
	// beside the other claimer; each claim checks a marker file, so that would show as a violation.
	it("never lets two processes hold a session while its sidecar is pruned", async () => {
		const marker = path.join(home, "holding");
		const children = [0, 1].map(() =>
			Bun.spawn([process.execPath, raceScript], {
				cwd: import.meta.dir,
				env: childEnv({
					RACE_SESSION_ID: "race",
					RACE_MARKER: marker,
					RACE_ITERATIONS: "400",
					RACE_TRANSCRIPT: path.join(home, "race.jsonl"),
				}),
				stdout: "pipe",
				stderr: "inherit",
			}),
		);
		let running = true;
		const finished = Promise.all(children.map(child => child.exited)).finally(() => {
			running = false;
		});
		let removed = 0;
		while (running) {
			removed += await pruneSessionOwnerSidecars({ minAgeMs: 0 });
			await Bun.sleep(0);
		}
		expect(await finished).toEqual([0, 0]);
		const reports = await Promise.all(
			children.map(
				async child =>
					JSON.parse(await new Response(child.stdout).text()) as {
						claimed: number;
						held: number;
						violations: number;
					},
			),
		);
		for (const report of reports) {
			expect(report.violations).toBe(0);
			expect(report.claimed).toBeGreaterThan(0);
		}
		expect(removed).toBeGreaterThan(0);
	}, 120_000);
});
