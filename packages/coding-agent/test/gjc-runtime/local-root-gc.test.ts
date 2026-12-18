import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsAsync from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getLocalRootsDir } from "@gajae-code/utils";
import type { GcContext } from "../../src/gjc-runtime/gc-runtime";
import { initializeLocalRoot, resolveLocalRoot, resolveLocalUrlToPath } from "../../src/internal-urls/local-protocol";
import { localRootsGcAdapter } from "../../src/internal-urls/local-root-gc";
import { writeFileAtomically } from "../../src/tools/atomic-file-write";

/**
 * `resolveLocalRoot` gives every session its own persistent agent-state
 * `local/<session-id>` directory and seeds it with a migration marker. Marker-only
 * roots are collectible after a grace window; roots with data remain available.
 *
 * Eligibility is deliberately narrow: marker-only **and** past a grace window.
 * A directory holding real content is never touched, and a session that just
 * started is still inside its window, so no liveness oracle is needed.
 */

const MARKER = ".gjc-local-legacy-migrated-v1";
const PAST_GRACE_MS = 25 * 60 * 60 * 1000;

const tempDirs: string[] = [];

function makeTmpRoot(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-local-gc-test-"));
	tempDirs.push(dir);
	fs.mkdirSync(getLocalRootsDir(dir), { recursive: true });
	return dir;
}

function seedRoot(agentDir: string, id: string, opts: { extra?: string; ageMs?: number } = {}): string {
	const dir = path.join(getLocalRootsDir(agentDir), id);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, MARKER), "absent\n");
	if (opts.extra) fs.writeFileSync(path.join(dir, opts.extra), "payload");
	if (opts.ageMs) {
		const when = new Date(Date.now() - opts.ageMs);
		fs.utimesSync(dir, when, when);
	}
	return dir;
}

function ctxFor(agentDir: string): GcContext {
	return {
		probe: (() => "dead") as unknown as GcContext["probe"],
		force: false,
		env: process.env,
		cwd: process.cwd(),
		agentDir,
	};
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("local root GC", () => {
	it("reports nothing when the parent directory does not exist", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-local-gc-empty-"));
		tempDirs.push(dir);
		const result = await localRootsGcAdapter.collect(ctxFor(dir));
		expect(result.records).toEqual([]);
		expect(result.errors).toEqual([]);
	});

	it("marks a marker-only root past the grace window as removable", async () => {
		const tmpRoot = makeTmpRoot();
		seedRoot(tmpRoot, "stale-session", { ageMs: PAST_GRACE_MS });
		const [record] = (await localRootsGcAdapter.collect(ctxFor(tmpRoot))).records;
		expect(record.status).toBe("marker_only");
		expect(record.stale).toBe(true);
		expect(record.removable).toBe(true);
		expect(record.action).toBe("would_remove");
	});

	it("keeps a marker-only root that is still inside the grace window", async () => {
		const tmpRoot = makeTmpRoot();
		seedRoot(tmpRoot, "fresh-session");
		const [record] = (await localRootsGcAdapter.collect(ctxFor(tmpRoot))).records;
		expect(record.status).toBe("recent");
		expect(record.removable).toBe(false);
	});

	it("keeps a root that holds real content, however old", async () => {
		const tmpRoot = makeTmpRoot();
		seedRoot(tmpRoot, "used-session", { extra: "notes.md", ageMs: PAST_GRACE_MS });
		const [record] = (await localRootsGcAdapter.collect(ctxFor(tmpRoot))).records;
		expect(record.status).toBe("in_use");
		expect(record.removable).toBe(false);
	});

	it("removes an eligible root on prune", async () => {
		const tmpRoot = makeTmpRoot();
		const dir = seedRoot(tmpRoot, "stale-session", { ageMs: PAST_GRACE_MS });
		const [record] = (await localRootsGcAdapter.collect(ctxFor(tmpRoot))).records;
		expect(await localRootsGcAdapter.prune(record, ctxFor(tmpRoot))).toEqual({ removed: true });
		expect(fs.existsSync(dir)).toBe(false);
	});

	it("re-validates at prune time and skips a root that became used", async () => {
		const tmpRoot = makeTmpRoot();
		const dir = seedRoot(tmpRoot, "racy-session", { ageMs: PAST_GRACE_MS });
		const [record] = (await localRootsGcAdapter.collect(ctxFor(tmpRoot))).records;
		expect(record.removable).toBe(true);

		// The session writes a file between collect and prune.
		fs.writeFileSync(path.join(dir, "late.md"), "payload");

		const outcome = await localRootsGcAdapter.prune(record, ctxFor(tmpRoot));
		expect(outcome.removed).toBe(false);
		expect(outcome.skipped).toContain("in_use");
		expect(fs.existsSync(dir)).toBe(true);
	});

	it("classifies a mixed parent directory independently", async () => {
		const tmpRoot = makeTmpRoot();
		seedRoot(tmpRoot, "a-stale", { ageMs: PAST_GRACE_MS });
		seedRoot(tmpRoot, "b-fresh");
		seedRoot(tmpRoot, "c-used", { extra: "data.bin", ageMs: PAST_GRACE_MS });

		const records = (await localRootsGcAdapter.collect(ctxFor(tmpRoot))).records;
		const byId = new Map(records.map(r => [r.id, r]));
		expect(byId.get("a-stale")?.removable).toBe(true);
		expect(byId.get("b-fresh")?.removable).toBe(false);
		expect(byId.get("c-used")?.removable).toBe(false);
	});

	it("rejects a symlinked candidate without removing the linked marker", async () => {
		if (process.platform === "win32") return;
		const tmpRoot = makeTmpRoot();
		const outside = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-local-gc-outside-"));
		tempDirs.push(outside);
		const target = path.join(outside, "target");
		fs.mkdirSync(target);
		fs.writeFileSync(path.join(target, MARKER), "absent\n");
		const when = new Date(Date.now() - PAST_GRACE_MS);
		fs.utimesSync(target, when, when);
		const candidate = path.join(getLocalRootsDir(tmpRoot), "symlink-candidate");
		fs.symlinkSync(target, candidate);

		const collect = await localRootsGcAdapter.collect(ctxFor(tmpRoot));
		expect(collect.errors).toEqual([]);
		const record = collect.records.find(entry => entry.id === "symlink-candidate");
		expect(record?.status).toBe("not_directory");
		expect(record?.stale).toBe(false);
		expect(record?.removable).toBe(false);
		if (record) expect((await localRootsGcAdapter.prune(record, ctxFor(tmpRoot))).removed).toBe(false);
		expect(fs.lstatSync(candidate).isSymbolicLink()).toBe(true);
		expect(fs.readFileSync(path.join(target, MARKER), "utf8")).toBe("absent\n");
	});

	it("rejects a candidate swapped for a symlink between collect and prune", async () => {
		if (process.platform === "win32") return;
		const tmpRoot = makeTmpRoot();
		const outside = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-local-gc-swap-"));
		tempDirs.push(outside);
		const target = path.join(outside, "target");
		fs.mkdirSync(target);
		fs.writeFileSync(path.join(target, MARKER), "absent\n");
		const when = new Date(Date.now() - PAST_GRACE_MS);
		fs.utimesSync(target, when, when);
		const dir = seedRoot(tmpRoot, "swapped-session", { ageMs: PAST_GRACE_MS });
		const [record] = (await localRootsGcAdapter.collect(ctxFor(tmpRoot))).records;
		expect(record.removable).toBe(true);
		fs.rmSync(dir, { recursive: true, force: true });
		fs.symlinkSync(target, dir);

		const outcome = await localRootsGcAdapter.prune(record, ctxFor(tmpRoot));
		expect(outcome.removed).toBe(false);
		expect(outcome.skipped).toContain("not_directory");
		expect(fs.lstatSync(dir).isSymbolicLink()).toBe(true);
		expect(fs.readFileSync(path.join(target, MARKER), "utf8")).toBe("absent\n");
	});

	it("preserves a file published after prune's final classification", async () => {
		const tmpRoot = makeTmpRoot();
		const dir = seedRoot(tmpRoot, "publication-race", { ageMs: PAST_GRACE_MS });
		const [record] = (await localRootsGcAdapter.collect(ctxFor(tmpRoot))).records;
		const originalStat = fsAsync.stat;
		const stat = spyOn(fsAsync, "stat").mockImplementation((async (target: fs.PathLike) => {
			const result = await originalStat(target);
			if (target === dir) {
				// The classifier already observed an empty, aged root. Publish before
				// deletion starts, without changing the stat it will act on.
				fs.writeFileSync(path.join(dir, "published.txt"), "retained payload");
			}
			return result;
		}) as typeof fsAsync.stat);
		try {
			const outcome = await localRootsGcAdapter.prune(record, ctxFor(tmpRoot));
			expect(outcome.removed).toBe(false);
			expect(fs.readFileSync(path.join(dir, "published.txt"), "utf8")).toBe("retained payload");
		} finally {
			stat.mockRestore();
		}
	});

	it("reinitializes and rebinds a managed root pruned before an in-flight write publishes", async () => {
		const agentDir = makeTmpRoot();
		fs.chmodSync(getLocalRootsDir(agentDir), 0o700);
		const sessionId = `pruned-writer-${crypto.randomUUID()}`;
		const options = {
			getAgentDir: () => agentDir,
			getSessionId: () => sessionId,
			isManagedDestination: () => true,
		};
		const localRoot = resolveLocalRoot(options);
		await initializeLocalRoot(options);
		expect(fs.readFileSync(path.join(localRoot, MARKER), "utf8")).toBe("absent\n");
		const when = new Date(Date.now() - PAST_GRACE_MS);
		fs.utimesSync(localRoot, when, when);
		const [record] = (await localRootsGcAdapter.collect(ctxFor(agentDir))).records;
		expect(record.status).toBe("marker_only");
		expect(record.removable).toBe(true);
		expect((await localRootsGcAdapter.prune(record, ctxFor(agentDir))).removed).toBe(true);
		expect(fs.existsSync(localRoot)).toBe(false);

		const destination = path.join(localRoot, "late.txt");
		await writeFileAtomically(destination, "late payload", { localProtocolOptions: options });
		expect(fs.readFileSync(destination, "utf8")).toBe("late payload");
		expect(fs.readFileSync(path.join(localRoot, MARKER), "utf8")).toBe("absent\n");
		expect(resolveLocalUrlToPath("local://late.txt", options)).toBe(destination);
		const after = (await localRootsGcAdapter.collect(ctxFor(agentDir))).records.find(entry => entry.id === sessionId);
		expect(after?.status).toBe("in_use");
	});
});
