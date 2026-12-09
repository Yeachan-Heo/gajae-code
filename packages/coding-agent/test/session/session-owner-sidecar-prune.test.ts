import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FileLockPruneStatus, pruneFileLock } from "@gajae-code/natives";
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
import { prunesHere } from "./session-owner-prune-environment";

const supported = process.platform === "linux" || process.platform === "darwin";
/** Where a prune can mark and remove; see {@link prunesHere}. */
const removes = prunesHere;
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
		delete SessionOwnershipTestHooks.pruneDelayMs;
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

/** A sidecar's permission bits: 0o640 once a sweep marked it for removal. */
async function mode(sessionId: string): Promise<number> {
	return (await fs.stat(ownersPath(sessionId, ".session-owner"))).mode & 0o777;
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

/** A free sidecar whose session's recorded transcript was deleted 8 days after its last claim. */
async function prunable(sessionId: string): Promise<void> {
	await fs.mkdir(path.join(home, "sessions"), { recursive: true });
	const gone = path.join(home, "sessions", `${sessionId}.jsonl`);
	await fs.writeFile(gone, `${JSON.stringify({ type: "session", id: sessionId })}\n`);
	const claimed = await claim(sessionId);
	recordSessionTranscript(claimed, gone);
	claimed.release();
	await fs.rm(gone);
	await age(sessionId, 8 * DAY_MS);
}

/** A child process environment whose home is this test's temp home. */
function childEnv(extra: Record<string, string>): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { ...process.env, HOME: home };
	for (const key of Object.keys(env))
		if (key.startsWith("XDG_") || /^(GJC|PI)_(CONFIG|CODING_AGENT)_DIR$/.test(key)) delete env[key];
	return { ...env, ...extra };
}

describe.if(supported)("session owner sidecar pruning", () => {
	it.if(removes)("removes only free sidecars whose recorded transcript is gone, with their records", async () => {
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

		// The first sweep only marks the deleted session's sidecar; within the day's grace the next one
		// leaves it; past the grace it goes.
		expect(await pruneSessionOwnerSidecars()).toBe(0);
		expect(await mode("deleted")).toBe(0o640);
		for (const kept of ["fresh", "live", "unrecorded", "held"]) expect(await mode(kept)).toBe(0o600);
		expect(await pruneSessionOwnerSidecars()).toBe(0);
		expect(await exists(ownersPath("deleted", ".session-owner"))).toBe(true);
		expect(await pruneSessionOwnerSidecars({ markGraceMs: 0 })).toBe(1);
		expect(await exists(ownersPath("deleted", ".session-owner"))).toBe(false);
		expect(await exists(ownersPath("deleted", ".owner.json"))).toBe(false);
		for (const kept of ["fresh", "live", "unrecorded", "held"]) {
			expect(await exists(ownersPath(kept, ".session-owner"))).toBe(true);
			expect(await mode(kept)).toBe(0o600);
		}
		expect(await fs.readFile(ownersPath("live", ".session-owner"), "utf8")).toBe(transcript("live"));
		expect(await exists(ownersPath("held", ".owner.json"))).toBe(true);
		expect(await probeSessionOwner("held")).toMatchObject({ state: "held", self: true });

		// The next claim of a pruned session creates its sidecar again and holds it.
		claims.push(await claim("deleted"));
		expect(await probeSessionOwner("deleted")).toMatchObject({ state: "held", self: true });
	});

	it.if(removes)("keeps a sidecar whose session is claimed between the two passes", async () => {
		await fs.mkdir(path.join(home, "sessions"));
		const gone = path.join(home, "sessions", "back.jsonl");
		await fs.writeFile(gone, `${JSON.stringify({ type: "session", id: "back" })}\n`);
		const first = await claim("back");
		recordSessionTranscript(first, gone);
		first.release();
		await fs.rm(gone);
		await age("back", 8 * DAY_MS);
		expect(await pruneSessionOwnerSidecars({ markGraceMs: 0 })).toBe(0);
		expect(await mode("back")).toBe(0o640);

		// A claim takes the marked sidecar and clears the mark under its lock.
		const again = await claim("back");
		expect(await mode("back")).toBe(0o600);
		again.release();
		// So the next pass, even with no minimum age and no grace, only marks it again.
		expect(await pruneSessionOwnerSidecars({ minAgeMs: 0, markGraceMs: 0 })).toBe(0);
		expect(await exists(ownersPath("back", ".session-owner"))).toBe(true);
		expect(await mode("back")).toBe(0o640);
	});

	// Inside a container nothing outside it can be ruled out, so a sidecar is marked but never removed.
	it.if(supported && !removes)(
		"neither marks nor removes where it cannot trust what it sees, and says why",
		async () => {
			await prunable("boxed");
			expect(await pruneSessionOwnerSidecars({ markGraceMs: 0 })).toBe(0);
			expect(await mode("boxed")).toBe(0o600);
			expect(await pruneSessionOwnerSidecars({ markGraceMs: 0 })).toBe(0);
			const result = await pruneFileLock(ownersPath("boxed", ".session-owner"), 0, undefined, 2_000, 0);
			expect(result.status).toBe(FileLockPruneStatus.InUse);
			expect([
				"nested_pid_namespace",
				"non_local_filesystem",
				"file_server_running",
				"proc_hides_processes",
			]).toContain(result.code ?? "");
			expect(await mode("boxed")).toBe(0o600);
			expect(await exists(ownersPath("boxed", ".session-owner"))).toBe(true);
		},
	);

	// Where the removal tests run, the native prune must be able to remove; if it cannot, its code says
	// why (on Linux CI this runs whatever the runner is like).
	it.if(removes)("can mark and then remove a free sidecar here", async () => {
		await prunable("probe");
		const sidecar = ownersPath("probe", ".session-owner");
		const pass = async () => {
			const result = await pruneFileLock(sidecar, 0, undefined, 2_000, 0);
			return { status: result.status, code: result.code ?? null };
		};
		expect(await pass()).toEqual({ status: FileLockPruneStatus.Marked, code: null });
		expect(await pass()).toEqual({ status: FileLockPruneStatus.Removed, code: null });
	});

	// An older gjc that opened a sidecar before the mark, and is stopped before its lock, still holds
	// that descriptor: the removal waits for it, and the sweep goes on with the other sidecars.
	it.if(removes)("does not remove a marked sidecar another process holds open, and goes on", async () => {
		await fs.mkdir(path.join(home, "sessions"));
		for (const name of ["opened", "closed"]) {
			const gone = path.join(home, "sessions", `${name}.jsonl`);
			await fs.writeFile(gone, `${JSON.stringify({ type: "session", id: name })}\n`);
			const claimed = await claim(name);
			recordSessionTranscript(claimed, gone);
			claimed.release();
			await fs.rm(gone);
			await age(name, 8 * DAY_MS);
		}
		const fd = await fs.open(ownersPath("opened", ".session-owner"), "r");
		const child = Bun.spawn(["sleep", "30"], { stdin: fd.fd, stdout: "ignore", stderr: "ignore" });
		await fd.close();
		try {
			expect(await pruneSessionOwnerSidecars({ markGraceMs: 0 })).toBe(0);
			expect(await mode("opened")).toBe(0o640);
			expect(await pruneSessionOwnerSidecars({ markGraceMs: 0 })).toBe(1);
			expect(await exists(ownersPath("closed", ".session-owner"))).toBe(false);
			expect(await exists(ownersPath("opened", ".session-owner"))).toBe(true);
			expect(await mode("opened")).toBe(0o640);
			expect(await pruneFileLock(ownersPath("opened", ".session-owner"), 0, undefined, 2_000, 0)).toMatchObject({
				status: FileLockPruneStatus.InUse,
				code: "open_elsewhere",
			});
		} finally {
			child.kill();
			await child.exited;
		}
		// Once that process is gone, the sidecar goes.
		expect(await pruneSessionOwnerSidecars({ markGraceMs: 0 })).toBe(1);
		expect(await exists(ownersPath("opened", ".session-owner"))).toBe(false);
	});

	it.if(removes)("is run by a claiming process on its own, after its first claim", async () => {
		SessionOwnershipTestHooks.pruneDelayMs = 50;
		await fs.mkdir(path.join(home, "sessions"));
		const gone = path.join(home, "sessions", "gone.jsonl");
		await fs.writeFile(gone, `${JSON.stringify({ type: "session", id: "gone" })}\n`);
		const deleted = await claim("gone");
		recordSessionTranscript(deleted, gone);
		deleted.release();
		await fs.rm(gone);
		await age("gone", 8 * DAY_MS);
		// The first claim armed the prune; its sweep marks the sidecar on its own.
		for (let waited = 0; waited < 10_000 && (await mode("gone")) !== 0o640; waited += 50) await Bun.sleep(50);
		expect(await mode("gone")).toBe(0o640);
		// A later sweep, here without the day's grace, removes it (once the scheduled one has let go).
		let removed = 0;
		for (let tries = 0; tries < 100 && removed === 0; tries++) {
			removed = await pruneSessionOwnerSidecars({ markGraceMs: 0 });
			if (removed === 0) await Bun.sleep(20);
		}
		expect(removed).toBe(1);
		expect(await exists(ownersPath("gone", ".session-owner"))).toBe(false);
		expect(await exists(ownersPath("gone", ".owner.json"))).toBe(false);
	});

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
			expect(await pruneSessionOwnerSidecars({ minAgeMs: 0, markGraceMs: 0 })).toBe(0);
			expect(await exists(ownersPath("other", ".session-owner"))).toBe(true);
			expect(await mode("other")).toBe(0o600);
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
	it.if(removes)(
		"never lets two processes hold a session while its sidecar is pruned",
		async () => {
			const marker = path.join(home, "holding");
			const children = [0, 1].map(() =>
				Bun.spawn([process.execPath, raceScript], {
					cwd: import.meta.dir,
					env: childEnv({
						RACE_SESSION_ID: "race",
						RACE_MARKER: marker,
						RACE_ITERATIONS: "400",
						RACE_TRANSCRIPT: path.join(home, "race.jsonl"),
						// A removal scans unlocked and is refused if a claim came meanwhile, so the claimers
						// pause between claims to leave room for removals while they run.
						RACE_PAUSE_MS: "20",
					}),
					stdout: "pipe",
					stderr: "inherit",
				}),
			);
			let running = true;
			const finished = Promise.all(children.map(child => child.exited)).finally(() => {
				running = false;
			});
			// Native prunes keep coming, overlapping, with no mark grace, so marks, removals and the claims
			// that clear marks interleave.
			let removed = 0;
			let marked = 0;
			const prunes: Promise<void>[] = [];
			while (running) {
				prunes.push(
					pruneFileLock(ownersPath("race", ".session-owner"), 0, ownersPath("race", ".owner.json"), 2_000, 0).then(
						result => {
							if (result.status === FileLockPruneStatus.Removed) removed += 1;
							if (result.status === FileLockPruneStatus.Marked) marked += 1;
						},
					),
				);
				await Bun.sleep(2);
			}
			expect(await finished).toEqual([0, 0]);
			await Promise.all(prunes);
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
			expect(marked).toBeGreaterThan(0);
			expect(removed).toBeGreaterThan(0);
		},
		120_000,
	);
});
