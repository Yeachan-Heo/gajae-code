import { describe, expect, spyOn, test } from "bun:test";
import type { Dirent, PathLike, Stats } from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as native from "@gajae-code/natives";
import { getLocalRootsDir } from "@gajae-code/utils";
import { getDefault } from "../src/config/settings-schema";
import { collectEmptyDeleteReceipts, runEmptyDeleteGc } from "../src/gjc-runtime/empty-delete-gc";
import {
	collectGcDiskReport,
	GC_DISK_POLICY_DEFAULTS,
	type GcDiskPolicy,
	type GcDiskReport,
	type GcDiskSurface,
	type GcPruneOutcome,
	type GcRecord,
	type GcReport,
	type GcStore,
	type GcStoreAdapter,
	resolveGcDiskPolicy,
	runGjcGcCommand,
} from "../src/gjc-runtime/gc-runtime";
import { SessionIndex } from "../src/sdk/broker/session-index";
import { ArtifactManager } from "../src/session/artifacts";
import { listCanonicalBlobs, removeCanonicalBlob } from "../src/session/blob-store";
import { HOST_SESSION_STORAGE_MODULE_ENV, resetHostSessionStorageForTests } from "../src/session/host-session-storage";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Every test runs against a private state root. `GJC_CODING_AGENT_DIR` pins the
 * agent dir, `GJC_HARNESS_ROOT_REGISTRY_DIR` pins the harness registry, and the
 * local-root scan uses that isolated agent dir, so nothing here can reach ~/.gjc.
 */
interface TestRoot {
	root: string;
	agentDir: string;
	sessionsRoot: string;
	blobsDir: string;
	nativesDir: string;
	backupsDir: string;
	env: NodeJS.ProcessEnv;
}

async function makeTestRoot(): Promise<TestRoot> {
	// realpath: the verified-delete authority rejects reparse points anywhere in
	// the sessions root, and macOS temp dirs live behind /var -> /private/var.
	const root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "gjc-gc-disk-")));
	const agentDir = path.join(root, "agent");
	await fsp.mkdir(agentDir, { recursive: true });
	return {
		root,
		agentDir,
		sessionsRoot: path.join(agentDir, "sessions"),
		blobsDir: path.join(agentDir, "blobs"),
		nativesDir: path.join(root, "natives"),
		backupsDir: path.join(root, "backups"),
		env: {
			GJC_CODING_AGENT_DIR: agentDir,
			GJC_HARNESS_ROOT_REGISTRY_DIR: path.join(root, "harness-roots"),
			[process.platform === "win32" ? "TEMP" : "TMPDIR"]: path.join(root, "tmp"),
		},
	};
}

async function backdate(target: string, ageDays: number): Promise<void> {
	const when = new Date(Date.now() - ageDays * DAY_MS);
	await fsp.utimes(target, when, when);
}

/** Restore write permission on every directory so a fixture can always be removed. */
async function unlockTree(root: string): Promise<void> {
	await fsp.chmod(root, 0o700).catch(() => {});
	let entries: string[];
	try {
		entries = await fsp.readdir(root);
	} catch {
		return;
	}
	for (const name of entries) {
		const child = path.join(root, name);
		if ((await fsp.lstat(child)).isDirectory()) await unlockTree(child);
	}
}

async function writeSession(
	fixture: TestRoot,
	project: string,
	id: string,
	options: { ageDays: number; blobRefs?: string[]; brokenHeader?: boolean; header?: Record<string, unknown> },
): Promise<string> {
	const directory = path.join(fixture.sessionsRoot, project);
	await fsp.mkdir(directory, { recursive: true });
	const file = path.join(directory, `${id}.jsonl`);
	const lines = options.brokenHeader
		? [JSON.stringify({ type: "message", role: "user", content: "no session header here" })]
		: [
				JSON.stringify({
					type: "session",
					version: 3,
					id,
					timestamp: "2025-01-01T00:00:00Z",
					cwd: fixture.root,
					...(options.header ?? {}),
				}),
			];
	for (const ref of options.blobRefs ?? []) {
		lines.push(JSON.stringify({ type: "message", role: "user", content: `blob:sha256:${ref}` }));
	}
	await Bun.write(file, `${lines.join("\n")}\n`);
	await backdate(file, options.ageDays);
	return file;
}

/** GJC's own tool artifacts for a session: `<id>.<tool>.log` payloads and ID claims. */
async function writeArtifacts(
	fixture: TestRoot,
	project: string,
	id: string,
	files: Record<string, string>,
	ageDays: number,
): Promise<string> {
	const directory = path.join(fixture.sessionsRoot, project, id);
	await fsp.mkdir(directory, { recursive: true });
	for (const [name, content] of Object.entries(files)) {
		const file = path.join(directory, name);
		await Bun.write(file, content);
		await backdate(file, ageDays);
	}
	return directory;
}

async function writeBlob(fixture: TestRoot, content: string, ageDays: number): Promise<string> {
	await fsp.mkdir(fixture.blobsDir, { recursive: true, mode: 0o700 });
	const hash = new Bun.SHA256().update(content).digest("hex");
	const file = path.join(fixture.blobsDir, hash);
	await Bun.write(file, content);
	await backdate(file, ageDays);
	return hash;
}

async function writeNativesVersion(fixture: TestRoot, version: string): Promise<void> {
	const directory = path.join(fixture.nativesDir, version);
	await fsp.mkdir(directory, { recursive: true });
	await Bun.write(path.join(directory, "pi-natives.node"), `native-${version}`);
}

async function writeHarnessRegistry(fixture: TestRoot, sessionId: string): Promise<void> {
	const dir = fixture.env.GJC_HARNESS_ROOT_REGISTRY_DIR!;
	await fsp.mkdir(dir, { recursive: true });
	await Bun.write(
		path.join(dir, `${sessionId}.json`),
		JSON.stringify({ sessionId, roots: [{ root: path.join(fixture.root, "harness"), updatedAt: "2026-01-01" }] }),
	);
}

async function registerDirectCliSession(fixture: TestRoot, sessionId: string): Promise<void> {
	const index = new SessionIndex(fixture.agentDir);
	await index.append({
		type: "host_registered",
		sessionId,
		locator: { cwd: fixture.root, worktreeRoot: null, stateRoot: fixture.agentDir },
		endpointGeneration: 0,
		pid: process.pid,
	});
}

/** Sorted `relative-path:size` listing, used to prove a dry run mutated nothing. */
async function snapshotTree(root: string): Promise<string[]> {
	const out: string[] = [];
	const stack = [root];
	while (stack.length > 0) {
		const dir = stack.pop()!;
		for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
			const child = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				out.push(`${path.relative(root, child)}/`);
				stack.push(child);
				continue;
			}
			out.push(`${path.relative(root, child)}:${(await fsp.lstat(child)).size}`);
		}
	}
	return out.sort();
}

function policy(overrides: Partial<GcDiskPolicy> = {}): GcDiskPolicy {
	return resolveGcDiskPolicy({
		sessions_max_age_days: 30,
		sessions_max_total_bytes: 0,
		natives_keep_versions: 2,
		backups_max_age_days: 14,
		...overrides,
	});
}

async function runDisk(fixture: TestRoot, argv: string[], overrides: Partial<GcDiskPolicy> = {}): Promise<GcReport> {
	const result = await runGjcGcCommand(argv, fixture.root, fixture.env, [], policy(overrides));
	expect(result.stderr).toBe("");
	return JSON.parse(result.stdout) as GcReport;
}

function requireDisk(report: GcReport): GcDiskReport {
	if (!report.disk) throw new Error("Expected a disk report");
	return report.disk;
}

function reasonById(disk: GcDiskReport, surface: GcDiskSurface): Map<string, string> {
	return new Map(disk.surfaces[surface].records.map(record => [record.id, `${record.action}:${record.reason}`]));
}

function fakeAdapter(store: GcStore, records: GcRecord[], prune?: () => Promise<GcPruneOutcome>): GcStoreAdapter {
	return {
		store,
		collect: async () => ({ records: records.map(record => ({ ...record })), errors: [] }),
		prune: prune ?? (async () => ({ removed: true })),
	};
}

describe("gjc gc --disk (report only)", () => {
	test("mutates nothing and reports reclaimable bytes per surface", async () => {
		const fixture = await makeTestRoot();
		try {
			await writeSession(fixture, "repo-a", "stale-session", { ageDays: 90 });
			await writeSession(fixture, "repo-a", "recent-session", { ageDays: 1 });
			await writeBlob(fixture, "unreferenced blob payload", 5);
			// Both predate any shipped release, so the running version is always newer.
			await writeNativesVersion(fixture, "0.0.1");
			await writeNativesVersion(fixture, "0.0.2");
			await fsp.mkdir(fixture.backupsDir, { recursive: true });
			await Bun.write(path.join(fixture.backupsDir, "gjc-update-old"), "old backup payload");
			await backdate(path.join(fixture.backupsDir, "gjc-update-old"), 40);

			const before = await snapshotTree(fixture.root);
			const report = await runDisk(fixture, ["--disk", "--json"], { natives_keep_versions: 1 });
			const disk = requireDisk(report);

			expect(disk.dry_run).toBe(true);
			expect(await snapshotTree(fixture.root)).toEqual(before);

			expect(disk.surfaces.sessions.reclaimable).toBe(1);
			expect(disk.surfaces.sessions.reclaimable_bytes).toBeGreaterThan(0);
			expect(disk.surfaces.blobs.reclaimable).toBe(1);
			expect(disk.surfaces.blobs.reclaimable_bytes).toBe("unreferenced blob payload".length);
			expect(disk.surfaces.natives.reclaimable).toBe(1);
			expect(disk.surfaces.backups.reclaimable).toBe(1);
			expect(disk.totals.reclaimable_bytes).toBe(
				disk.surfaces.sessions.reclaimable_bytes +
					disk.surfaces.blobs.reclaimable_bytes +
					disk.surfaces.natives.reclaimable_bytes +
					disk.surfaces.backups.reclaimable_bytes,
			);
			expect(reasonById(disk, "sessions").get("recent-session")).toBe("keep:most_recent_resumable_session");
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("report-only blob inventory leaves abandoned installer temp links untouched", async () => {
		const fixture = await makeTestRoot();
		try {
			const hash = await writeBlob(fixture, "blob with abandoned temp link", 5);
			const blobPath = path.join(fixture.blobsDir, hash);
			const tempPath = path.join(fixture.blobsDir, `${hash}.tmp.4242.1700000000000.deadbeef`);
			await fsp.link(blobPath, tempPath);
			const before = await snapshotTree(fixture.root);

			await runDisk(fixture, ["--disk", "--json"]);
			expect(await snapshotTree(fixture.root)).toEqual(before);
			expect(await Bun.file(tempPath).exists()).toBe(true);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("text output names each surface and its reclaimable total", async () => {
		const fixture = await makeTestRoot();
		try {
			await writeSession(fixture, "repo-a", "stale-session", { ageDays: 90 });
			const result = await runGjcGcCommand(["--disk"], fixture.root, fixture.env, [], policy());
			expect(result.status).toBe(0);
			expect(result.stdout).toContain("gjc gc --disk — report only");
			expect(result.stdout).toContain("Session transcripts");
			expect(result.stdout).toContain("Content-addressed blobs");
			expect(result.stdout).toContain("Cached native versions");
			expect(result.stdout).toContain("Update/restore backups");
			expect(result.stdout).toContain("Disk summary:");
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});
});

describe("gjc gc --disk --prune (sessions)", () => {
	test("reclaims only transcripts passing both the age policy and the reference check", async () => {
		const fixture = await makeTestRoot();
		try {
			const stale = await writeSession(fixture, "repo-a", "stale-session", { ageDays: 90 });
			const leased = await writeSession(fixture, "repo-a", "leased-session", { ageDays: 91 });
			const recent = await writeSession(fixture, "repo-a", "recent-session", { ageDays: 1 });
			await writeHarnessRegistry(fixture, "leased-session");

			const report = await runDisk(fixture, ["--disk", "--prune", "--json"]);
			const disk = requireDisk(report);
			const reasons = reasonById(disk, "sessions");

			expect(reasons.get("stale-session")).toBe("reclaimed:older_than_max_age(30d)");
			expect(reasons.get("leased-session")).toBe("keep:referenced_by_live_surface");
			expect(reasons.get("recent-session")).toBe("keep:most_recent_resumable_session");
			expect(await Bun.file(stale).exists()).toBe(false);
			expect(await Bun.file(leased).exists()).toBe(true);
			expect(await Bun.file(recent).exists()).toBe(true);
			expect(disk.dry_run).toBe(false);
			expect(disk.surfaces.sessions.reclaimed).toBe(1);
			expect(report.disk?.totals.failed).toBe(0);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("keeps an aged transcript whose session is registered as an SDK host", async () => {
		const fixture = await makeTestRoot();
		try {
			const hosted = await writeSession(fixture, "repo-a", "hosted-session", { ageDays: 120 });
			await writeSession(fixture, "repo-a", "recent-session", { ageDays: 1 });
			const index = await new SessionIndex(fixture.agentDir).open();
			await index.append({
				type: "host_registered",
				sessionId: "hosted-session",
				locator: { cwd: fixture.root, worktreeRoot: null, stateRoot: fixture.root },
				endpointGeneration: 1,
				pid: process.pid,
				endpointMtimeMs: Date.now(),
			});

			const disk = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"]));
			expect(reasonById(disk, "sessions").get("hosted-session")).toBe("keep:referenced_by_live_surface");
			expect(await Bun.file(hosted).exists()).toBe(true);
			expect(disk.surfaces.sessions.reclaimed).toBe(0);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("keeps an unopened legacy local-root session until its temp root disappears", async () => {
		const fixture = await makeTestRoot();
		try {
			const sessionId = "unopened-legacy-session";
			const stale = await writeSession(fixture, "repo-a", sessionId, { ageDays: 90 });
			await writeSession(fixture, "repo-a", "recent-session", { ageDays: 1 });
			const artifacts = await writeArtifacts(
				fixture,
				"repo-a",
				sessionId,
				{ "1.bash.log": "legacy session artifact" },
				90,
			);
			const temporaryRoot = fixture.env.TMPDIR ?? fixture.env.TEMP ?? fixture.env.TMP ?? os.tmpdir();
			const legacyRoot = path.join(temporaryRoot, "gjc-local", sessionId);
			// The legacy parent must not be group-writable, even under umask 0002.
			await fsp.mkdir(legacyRoot, { recursive: true, mode: 0o700 });
			await Bun.write(path.join(legacyRoot, "handoff.json"), "unmigrated local data");

			const beforeMigration = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"]));
			expect(reasonById(beforeMigration, "sessions").get(sessionId)).toBe("keep:referenced_by_live_surface");
			expect(reasonById(beforeMigration, "artifacts").get(`${sessionId}/1.bash.log`)).toBe(
				"keep:referenced_by_live_surface",
			);
			expect(await Bun.file(stale).exists()).toBe(true);
			expect(await Bun.file(path.join(artifacts, "1.bash.log")).exists()).toBe(true);

			await fsp.rm(legacyRoot, { recursive: true, force: true });
			const afterSourceGone = requireDisk(await runDisk(fixture, ["--disk", "--json"]));
			expect(reasonById(afterSourceGone, "sessions").get(sessionId)).toBe("would_reclaim:older_than_max_age(30d)");
			expect(await Bun.file(stale).exists()).toBe(true);
			expect(await Bun.file(path.join(artifacts, "1.bash.log")).exists()).toBe(true);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("the size axis only retires transcripts that the age axis already cleared for liveness", async () => {
		const fixture = await makeTestRoot();
		try {
			await writeSession(fixture, "repo-a", "older-recent", { ageDays: 5 });
			await writeSession(fixture, "repo-a", "newer-recent", { ageDays: 1 });
			await writeHarnessRegistry(fixture, "older-recent");

			// Budget of 1 byte forces the size axis on, but the only age-eligible
			// candidate is referenced, so nothing may be retired.
			const referenced = requireDisk(await runDisk(fixture, ["--disk", "--json"], { sessions_max_total_bytes: 1 }));
			expect(referenced.surfaces.sessions.reclaimable).toBe(0);

			await fsp.rm(path.join(fixture.env.GJC_HARNESS_ROOT_REGISTRY_DIR!, "older-recent.json"));
			const unreferenced = requireDisk(
				await runDisk(fixture, ["--disk", "--json"], { sessions_max_total_bytes: 1 }),
			);
			expect(reasonById(unreferenced, "sessions").get("older-recent")).toBe("would_reclaim:over_max_total_bytes(1)");
			expect(reasonById(unreferenced, "sessions").get("newer-recent")).toBe("keep:most_recent_resumable_session");
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});
});

describe("gjc gc --disk --prune (blob mark and sweep)", () => {
	test("removes only blobs unreferenced by every surviving session", async () => {
		const fixture = await makeTestRoot();
		try {
			const shared = await writeBlob(fixture, "shared attachment", 5);
			const staleOnly = await writeBlob(fixture, "stale attachment", 5);
			const fresh = await writeBlob(fixture, "just written", 0);
			await writeSession(fixture, "repo-a", "stale-session", { ageDays: 90, blobRefs: [shared, staleOnly] });
			await writeSession(fixture, "repo-a", "keeper-session", { ageDays: 1, blobRefs: [shared] });

			const disk = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"]));
			const reasons = reasonById(disk, "blobs");

			expect(reasons.get(shared)).toBe("keep:referenced_by_surviving_session");
			expect(reasons.get(staleOnly)).toBe("reclaimed:unreferenced_by_any_surviving_session");
			expect(reasons.get(fresh)).toBe("keep:within_write_grace_window");
			expect(await Bun.file(path.join(fixture.blobsDir, shared)).exists()).toBe(true);
			expect(await Bun.file(path.join(fixture.blobsDir, staleOnly)).exists()).toBe(false);
			expect(await Bun.file(path.join(fixture.blobsDir, fresh)).exists()).toBe(true);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("keeps every blob when a surviving transcript could not be read for marking", async () => {
		const fixture = await makeTestRoot();
		try {
			const orphan = await writeBlob(fixture, "orphan attachment", 5);
			const transcript = await writeSession(fixture, "repo-a", "keeper-session", { ageDays: 1 });
			await fsp.chmod(transcript, 0o000);

			const disk = requireDisk(await runDisk(fixture, ["--disk", "--json"]));
			await fsp.chmod(transcript, 0o600);

			expect(reasonById(disk, "blobs").get(orphan)).toBe(
				"keep:withheld_evidence_incomplete: transcript_unreadable_during_mark",
			);
			expect(disk.surfaces.blobs.declined).toEqual({
				reason: "evidence_incomplete: transcript_unreadable_during_mark",
				withheld: 1,
				withheld_bytes: "orphan attachment".length,
			});
			expect(disk.surfaces.blobs.reclaimable).toBe(0);
			expect(disk.errors.some(error => error.surface === "blobs")).toBe(true);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("a session created while the store is being measured keeps its blob", async () => {
		const fixture = await makeTestRoot();
		try {
			// Older than the write grace window, so the only thing that can save it is
			// a reference — and that reference is written after the session walk has
			// already enumerated the store.
			const blob = await writeBlob(fixture, "payload referenced by a session that starts mid-sweep", 10);
			const survivor = await writeSession(fixture, "repo-a", "survivor", { ageDays: 0 });
			// A wide artifact tree keeps the session walk busy long enough for the
			// late session to land after enumeration and before the blob sweep.
			const artifacts = survivor.slice(0, -".jsonl".length);
			await fsp.mkdir(artifacts, { recursive: true });
			for (let index = 0; index < 6000; index++) await Bun.write(path.join(artifacts, `entry-${index}`), "x");

			const run = runGjcGcCommand(["--disk", "--prune", "--json"], fixture.root, fixture.env, [], policy());
			await Bun.sleep(10);
			await writeSession(fixture, "repo-b", "late-session", { ageDays: 0, blobRefs: [blob] });

			const disk = requireDisk(JSON.parse((await run).stdout) as GcReport);
			expect(reasonById(disk, "blobs").get(blob)).toBe("keep:referenced_by_surviving_session");
			expect(await Bun.file(path.join(fixture.blobsDir, blob)).exists()).toBe(true);
			expect(disk.errors).toEqual([]);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	}, 30000);

	test("withholds the sweep when a transcript keeps changing under the mark", async () => {
		const fixture = await makeTestRoot();
		try {
			const orphan = await writeBlob(fixture, "orphan payload under a moving mark", 10);
			const transcript = await writeSession(fixture, "repo-a", "busy-session", { ageDays: 0 });

			let appending = true;
			const appender = (async () => {
				for (let index = 0; appending && index < 20000; index++) {
					await fsp.appendFile(
						transcript,
						`${JSON.stringify({ type: "message", role: "user", content: index })}\n`,
					);
					await Bun.sleep(0);
				}
			})();
			const report = await runGjcGcCommand(["--disk", "--prune", "--json"], fixture.root, fixture.env, [], policy());
			appending = false;
			await appender;

			const disk = requireDisk(JSON.parse(report.stdout) as GcReport);
			expect(reasonById(disk, "blobs").get(orphan)).toBe(
				"keep:withheld_evidence_incomplete: sessions_changed_during_mark",
			);
			expect(disk.surfaces.blobs.declined?.reason).toBe("evidence_incomplete: sessions_changed_during_mark");
			expect(disk.surfaces.blobs.reclaimable).toBe(0);
			expect(await Bun.file(path.join(fixture.blobsDir, orphan)).exists()).toBe(true);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	}, 30000);
	test("keeps every blob when a transcript changes while its references are being read", async () => {
		const fixture = await makeTestRoot();
		try {
			const orphan = await writeBlob(fixture, "orphan payload under a mark that is not atomic", 10);
			const transcript = await writeSession(fixture, "repo-a", "mid-mark-session", { ageDays: 0 });

			// The mark binds its references to a stat taken before AND after the
			// read. The transcript's lstat sequence is: discovery walk, mark
			// pre-stat, mark post-stat, drift walk, quiescence probes, per-removal
			// fence. Appending on the mark's post-stat call makes it disagree with
			// the pre-stat, so the reference set cannot be bound to a stable
			// snapshot and the sweep must withhold.
			const realLstat = fsp.lstat as unknown as (target: PathLike, options?: { bigint?: false }) => Promise<Stats>;
			let transcriptStats = 0;
			const spy = spyOn(fsp, "lstat");
			spy.mockImplementation((async (target: PathLike, options?: { bigint?: false }) => {
				if (path.resolve(String(target)) === transcript && ++transcriptStats === 3) {
					await fsp.appendFile(
						transcript,
						`${JSON.stringify({ type: "message", role: "user", content: "appended mid-mark" })}\n`,
					);
				}
				return await realLstat(target, options);
			}) as unknown as typeof fsp.lstat);
			try {
				const disk = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"]));
				expect(reasonById(disk, "blobs").get(orphan)).toBe(
					"keep:withheld_evidence_incomplete: sessions_changed_during_mark",
				);
				expect(disk.surfaces.blobs.reclaimed).toBe(0);
				expect(disk.surfaces.blobs.declined?.reason).toBe("evidence_incomplete: sessions_changed_during_mark");
				expect(await Bun.file(path.join(fixture.blobsDir, orphan)).exists()).toBe(true);
			} finally {
				spy.mockRestore();
			}
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("withholds the sweep when a transcript is appended to between the mark and the sweep", async () => {
		const fixture = await makeTestRoot();
		try {
			const orphan = await writeBlob(fixture, "orphan payload under a store that wakes up", 10);
			const transcript = await writeSession(fixture, "repo-a", "mid-sweep-session", { ageDays: 0 });

			// The quiescence probe re-walks the store, waits out its window, and
			// re-walks again; the second probe lstat is the sixth lstat of the
			// transcript. An append landing on it proves the store moved while
			// the probe was running, which must withhold the sweep.
			const realLstat = fsp.lstat as unknown as (target: PathLike, options?: { bigint?: false }) => Promise<Stats>;
			let transcriptStats = 0;
			const spy = spyOn(fsp, "lstat");
			spy.mockImplementation((async (target: PathLike, options?: { bigint?: false }) => {
				if (path.resolve(String(target)) === transcript && ++transcriptStats === 6) {
					await fsp.appendFile(
						transcript,
						`${JSON.stringify({ type: "message", role: "user", content: "appended during the quiescence probe" })}\n`,
					);
				}
				return await realLstat(target, options);
			}) as unknown as typeof fsp.lstat);
			try {
				const disk = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"]));
				expect(reasonById(disk, "blobs").get(orphan)).toBe(
					"keep:withheld_evidence_incomplete: sessions_changed_during_mark",
				);
				expect(disk.surfaces.blobs.reclaimed).toBe(0);
				expect(await Bun.file(path.join(fixture.blobsDir, orphan)).exists()).toBe(true);
			} finally {
				spy.mockRestore();
			}
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("withholds the sweep when a transcript is replaced with preserved size and mtime during marking", async () => {
		const fixture = await makeTestRoot();
		try {
			const precious = await writeBlob(fixture, "payload referenced after transcript replacement", 10);
			const replaced = await writeBlob(fixture, "payload replaced in the transcript reference", 10);
			const transcript = await writeSession(fixture, "repo-a", "replaced-mid-mark-session", {
				ageDays: 0,
				blobRefs: [replaced],
			});
			const original = await fsp.lstat(transcript);
			const realLstat = fsp.lstat as unknown as (target: PathLike, options?: { bigint?: false }) => Promise<Stats>;
			let transcriptStats = 0;
			const spy = spyOn(fsp, "lstat");
			spy.mockImplementation((async (target: PathLike, options?: { bigint?: false }) => {
				if (path.resolve(String(target)) === transcript && ++transcriptStats === 3) {
					const replacement = `${transcript}.replacement`;
					const content = (await Bun.file(transcript).text()).replace(replaced, precious);
					await Bun.write(replacement, content);
					await fsp.utimes(replacement, original.atime, original.mtime);
					await fsp.rename(replacement, transcript);
				}
				return await realLstat(target, options);
			}) as unknown as typeof fsp.lstat);
			try {
				const disk = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"]));
				expect(reasonById(disk, "blobs").get(precious)).toBe(
					"keep:withheld_evidence_incomplete: sessions_changed_during_mark",
				);
				expect(disk.surfaces.blobs.reclaimed).toBe(0);
				expect(await Bun.file(path.join(fixture.blobsDir, precious)).exists()).toBe(true);
			} finally {
				spy.mockRestore();
			}
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("withholds the sweep when a transcript is appended to during the sweep", async () => {
		const fixture = await makeTestRoot();
		try {
			const orphan = await writeBlob(fixture, "orphan payload under a sweep in progress", 10);
			const transcript = await writeSession(fixture, "repo-a", "mid-removal-session", { ageDays: 0 });

			// With the mark clean and the store quiet, the fence is re-verified
			// immediately before each removal — the seventh lstat of the
			// transcript. An append landing there invalidates the whole mark, so
			// the removal must not happen.
			const realLstat = fsp.lstat as unknown as (target: PathLike, options?: { bigint?: false }) => Promise<Stats>;
			let transcriptStats = 0;
			const spy = spyOn(fsp, "lstat");
			spy.mockImplementation((async (target: PathLike, options?: { bigint?: false }) => {
				if (path.resolve(String(target)) === transcript && ++transcriptStats === 7) {
					await fsp.appendFile(
						transcript,
						`${JSON.stringify({ type: "message", role: "user", content: "appended mid-removal" })}\n`,
					);
				}
				return await realLstat(target, options);
			}) as unknown as typeof fsp.lstat);
			try {
				const disk = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"]));
				expect(reasonById(disk, "blobs").get(orphan)).toBe(
					"keep:withheld_evidence_incomplete: sessions_changed_during_mark",
				);
				expect(disk.surfaces.blobs.reclaimed).toBe(0);
				expect(await Bun.file(path.join(fixture.blobsDir, orphan)).exists()).toBe(true);
			} finally {
				spy.mockRestore();
			}
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("withholds when a blob reference appears during the blob identity check", async () => {
		const fixture = await makeTestRoot();
		try {
			const precious = await writeBlob(fixture, "payload referenced after blob revalidation", 10);
			const transcript = await writeSession(fixture, "repo-a", "live-state-session", { ageDays: 0 });
			const blobPath = path.join(fixture.blobsDir, precious);
			const realLstat = fsp.lstat as unknown as (target: PathLike, options?: { bigint?: false }) => Promise<Stats>;
			let blobStats = 0;
			const spy = spyOn(fsp, "lstat");
			spy.mockImplementation((async (target: PathLike, options?: { bigint?: false }) => {
				if (path.resolve(String(target)) === blobPath && ++blobStats === 2) {
					await fsp.appendFile(
						transcript,
						`${JSON.stringify({ type: "message", role: "user", content: `blob:sha256:${precious}` })}\n`,
					);
				}
				return await realLstat(target, options);
			}) as unknown as typeof fsp.lstat);
			try {
				const disk = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"]));
				expect(reasonById(disk, "blobs").get(precious)).toBe(
					"keep:withheld_evidence_incomplete: sessions_changed_during_mark",
				);
				expect(disk.surfaces.blobs.reclaimed).toBe(0);
				expect(disk.surfaces.blobs.declined?.reason).toBe("evidence_incomplete: sessions_changed_during_mark");
				expect(await Bun.file(blobPath).exists()).toBe(true);
				expect(await Bun.file(transcript).text()).toContain(`blob:sha256:${precious}`);
			} finally {
				spy.mockRestore();
			}
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("refuses a same-size, same-mtime canonical blob replacement", async () => {
		const fixture = await makeTestRoot();
		try {
			const hash = await writeBlob(fixture, "canonical identity must be stable", 10);
			const blobPath = path.join(fixture.blobsDir, hash);
			const entry = (await listCanonicalBlobs(fixture.blobsDir))[0]!;
			const original = await fsp.lstat(blobPath);
			const replacement = `${blobPath}.replacement`;
			await Bun.write(replacement, "canonical identity must be stable");
			await fsp.utimes(replacement, original.atime, original.mtime);
			await fsp.rename(replacement, blobPath);

			expect(await removeCanonicalBlob(entry)).toEqual({ removed: false, reason: "blob_changed" });
			expect(await Bun.file(blobPath).exists()).toBe(true);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("refuses a canonical blob replacement after the final sweep fence", async () => {
		const fixture = await makeTestRoot();
		try {
			const hash = await writeBlob(fixture, "canonical identity must survive the final fence", 10);
			const blobPath = path.join(fixture.blobsDir, hash);
			const entry = (await listCanonicalBlobs(fixture.blobsDir))[0]!;
			const original = await fsp.lstat(blobPath);
			const replacement = `${blobPath}.replacement`;
			await Bun.write(replacement, "canonical identity must survive the final fence");
			await fsp.utimes(replacement, original.atime, original.mtime);

			expect(
				await removeCanonicalBlob(entry, {
					beforeUnlink: async () => {
						await fsp.rename(replacement, blobPath);
						return true;
					},
				}),
			).toEqual({ removed: false, reason: "blob_unlink_failed: identity_mismatch", failed: true });
			expect(await Bun.file(blobPath).exists()).toBe(true);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("never reclaims a blob a changing transcript can still reference", async () => {
		const fixture = await makeTestRoot();
		try {
			const precious = await writeBlob(fixture, "payload referenced only by appended lines", 10);
			const transcript = await writeSession(fixture, "repo-a", "live-appending-session", { ageDays: 0 });

			let appending = true;
			const appender = (async () => {
				for (let index = 0; appending && index < 20000; index++) {
					await fsp.appendFile(
						transcript,
						`${JSON.stringify({ type: "message", role: "user", content: `blob:sha256:${precious}` })}\n`,
					);
					await Bun.sleep(0);
				}
			})();
			const report = await runGjcGcCommand(["--disk", "--prune", "--json"], fixture.root, fixture.env, [], policy());
			appending = false;
			await appender;

			// The only thing that can keep this blob is the evidence fence: the
			// reference lives in a tail the mark never saw while it was stable.
			// Whether the report names the reference or the withheld evidence,
			// the blob must survive and nothing may be reclaimed.
			const disk = requireDisk(JSON.parse(report.stdout) as GcReport);
			expect(disk.surfaces.blobs.reclaimed).toBe(0);
			expect(await Bun.file(path.join(fixture.blobsDir, precious)).exists()).toBe(true);
			expect(reasonById(disk, "blobs").get(precious)).toMatch(/^keep:/);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	}, 30000);
});

describe("gjc gc --disk --prune (blob sweep on incomplete evidence)", () => {
	test("keeps a blob whose only reference lives in an unreadable project directory", async () => {
		const fixture = await makeTestRoot();
		const projectDir = path.join(fixture.sessionsRoot, "repo-a");
		try {
			// Older than the write grace window, so only the reference held by the
			// live transcript stands between this blob and the sweep.
			const hash = await writeBlob(fixture, "precious user payload", 3);
			const transcript = await writeSession(fixture, "repo-a", "live-session", { ageDays: 0, blobRefs: [hash] });
			await fsp.chmod(projectDir, 0o000);

			const report = await runDisk(fixture, ["--disk", "--prune", "--json"]);
			await fsp.chmod(projectDir, 0o700);
			const disk = requireDisk(report);

			expect(await Bun.file(path.join(fixture.blobsDir, hash)).exists()).toBe(true);
			expect(await Bun.file(transcript).exists()).toBe(true);
			expect(disk.surfaces.blobs.reclaimed).toBe(0);
			expect(reasonById(disk, "blobs").get(hash)).toBe(
				"keep:withheld_evidence_incomplete: session_project_dir_unreadable",
			);
			expect(disk.surfaces.blobs.records.find(record => record.id === hash)?.withheld).toBe(true);
			expect(disk.surfaces.blobs.declined).toEqual({
				reason: "evidence_incomplete: session_project_dir_unreadable",
				withheld: 1,
				withheld_bytes: "precious user payload".length,
			});
		} finally {
			await fsp.chmod(projectDir, 0o700).catch(() => {});
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("reclaims nothing and names the reason when the sessions root cannot be read", async () => {
		const fixture = await makeTestRoot();
		try {
			const hash = await writeBlob(fixture, "payload past the age bound", 3);
			await writeSession(fixture, "repo-a", "live-session", { ageDays: 0, blobRefs: [hash] });
			await fsp.chmod(fixture.sessionsRoot, 0o000);

			const report = await runDisk(fixture, ["--disk", "--prune", "--json"]);
			await fsp.chmod(fixture.sessionsRoot, 0o700);
			const disk = requireDisk(report);

			expect(await Bun.file(path.join(fixture.blobsDir, hash)).exists()).toBe(true);
			expect(disk.surfaces.blobs.reclaimed).toBe(0);
			expect(disk.surfaces.blobs.declined?.reason).toBe("evidence_incomplete: sessions_root_unreadable");
			expect(disk.surfaces.blobs.declined?.withheld).toBe(1);
			expect(disk.errors.some(error => error.surface === "sessions")).toBe(true);
		} finally {
			await fsp.chmod(fixture.sessionsRoot, 0o700).catch(() => {});
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("the text report states that the blob surface declined and what it withheld", async () => {
		const fixture = await makeTestRoot();
		const projectDir = path.join(fixture.sessionsRoot, "repo-a");
		try {
			const hash = await writeBlob(fixture, "withheld payload", 3);
			await writeSession(fixture, "repo-a", "live-session", { ageDays: 0, blobRefs: [hash] });
			await fsp.chmod(projectDir, 0o000);

			const result = await runGjcGcCommand(["--disk", "--prune"], fixture.root, fixture.env, [], policy());
			await fsp.chmod(projectDir, 0o700);

			expect(result.stdout).toContain(
				"declined: reclaimed nothing — evidence_incomplete: session_project_dir_unreadable (withheld=1",
			);
			expect(await Bun.file(path.join(fixture.blobsDir, hash)).exists()).toBe(true);
		} finally {
			await fsp.chmod(projectDir, 0o700).catch(() => {});
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});
});

describe("gjc gc --disk dry-run parity", () => {
	for (const evidence of ["complete", "incomplete"] as const) {
		test(`--disk reports exactly what --disk --prune removes (${evidence} evidence)`, async () => {
			// Two identical state roots: one is only reported on, the other pruned.
			const dry = await makeTestRoot();
			const wet = await makeTestRoot();
			const orphans: string[] = [];
			try {
				for (const fixture of [dry, wet]) {
					const referenced = await writeBlob(fixture, "referenced payload", 10);
					orphans.push(await writeBlob(fixture, "orphan payload", 10));
					await writeSession(fixture, "repo-a", "live-session", { ageDays: 0, blobRefs: [referenced] });
					if (evidence === "incomplete") await fsp.chmod(path.join(fixture.sessionsRoot, "repo-a"), 0o000);
				}

				const dryReport = await runDisk(dry, ["--disk", "--json"]);
				const wetReport = await runDisk(wet, ["--disk", "--prune", "--json"]);
				for (const fixture of [dry, wet]) {
					await fsp.chmod(path.join(fixture.sessionsRoot, "repo-a"), 0o700).catch(() => {});
				}
				const dryDisk = requireDisk(dryReport);
				const wetDisk = requireDisk(wetReport);

				for (const surface of ["sessions", "blobs", "natives", "backups"] as const) {
					expect(wetDisk.surfaces[surface].reclaimed).toBe(dryDisk.surfaces[surface].reclaimable);
					expect(wetDisk.surfaces[surface].reclaimed_bytes).toBe(dryDisk.surfaces[surface].reclaimable_bytes);
					expect(wetDisk.surfaces[surface].declined).toEqual(dryDisk.surfaces[surface].declined);
				}

				// Complete evidence still sweeps; incomplete evidence sweeps nothing.
				expect(dryDisk.surfaces.blobs.reclaimable).toBe(evidence === "complete" ? 1 : 0);
				expect(await Bun.file(path.join(wet.blobsDir, orphans[1]!)).exists()).toBe(evidence !== "complete");
				expect(await Bun.file(path.join(dry.blobsDir, orphans[0]!)).exists()).toBe(true);
			} finally {
				for (const fixture of [dry, wet]) {
					await fsp.chmod(path.join(fixture.sessionsRoot, "repo-a"), 0o700).catch(() => {});
					await fsp.rm(fixture.root, { recursive: true, force: true });
				}
			}
		});
	}

	test("a transcript the delete authority will refuse is never reported as reclaimable", async () => {
		const fixture = await makeTestRoot();
		try {
			const corrupt = await writeSession(fixture, "repo-a", "corrupt-old", { ageDays: 120, brokenHeader: true });
			await writeSession(fixture, "repo-a", "newest", { ageDays: 0 });

			const dryDisk = requireDisk(await runDisk(fixture, ["--disk", "--json"]));
			expect(reasonById(dryDisk, "sessions").get("corrupt-old")).toBe(
				"keep:retention_declined: transcript_header_unusable",
			);
			expect(dryDisk.surfaces.sessions.reclaimable).toBe(0);

			const wetDisk = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"]));
			expect(wetDisk.surfaces.sessions.reclaimed).toBe(dryDisk.surfaces.sessions.reclaimable);
			expect(await Bun.file(corrupt).exists()).toBe(true);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("a hard-linked transcript is neither promised by the dry run nor retired by prune", async () => {
		const fixture = await makeTestRoot();
		try {
			// The verified delete authority refuses anything but a single-link
			// transcript, so the age policy alone must not report it as reclaimable.
			const linked = await writeSession(fixture, "repo-a", "linked-old", { ageDays: 120 });
			const artifacts = linked.slice(0, -".jsonl".length);
			await fsp.mkdir(artifacts, { recursive: true });
			await Bun.write(path.join(artifacts, "attachment"), "artifact bytes");
			await fsp.link(linked, path.join(fixture.sessionsRoot, "repo-a", "linked-old.alias"));
			await writeSession(fixture, "repo-a", "newest", { ageDays: 0 });

			const dryDisk = requireDisk(await runDisk(fixture, ["--disk", "--json"]));
			expect(reasonById(dryDisk, "sessions").get("linked-old")).toBe(
				"keep:retention_declined: transcript_not_single_link",
			);
			expect(dryDisk.surfaces.sessions.reclaimable).toBe(0);

			const wetDisk = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"]));
			expect(wetDisk.surfaces.sessions.reclaimed).toBe(dryDisk.surfaces.sessions.reclaimable);
			expect(wetDisk.surfaces.sessions.reclaimed_bytes).toBe(dryDisk.surfaces.sessions.reclaimable_bytes);
			expect(await Bun.file(linked).exists()).toBe(true);
			// The refusal lands before the artifact phase, so nothing of the session
			// is destroyed on the way to a keep.
			expect(await Bun.file(path.join(artifacts, "attachment")).exists()).toBe(true);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("a blob whose only reference is a retiring transcript stays reclaimable in the dry run", async () => {
		// The dry run leaves the retiring transcript on disk, so the blob sweep must
		// not treat it as live evidence and quietly under-report what prune removes.
		const dry = await makeTestRoot();
		const wet = await makeTestRoot();
		const blobs: string[] = [];
		try {
			for (const fixture of [dry, wet]) {
				const blob = await writeBlob(fixture, "payload referenced only by an aged session", 10);
				blobs.push(blob);
				await writeSession(fixture, "repo-a", "aged-session", { ageDays: 120, blobRefs: [blob] });
				await writeSession(fixture, "repo-a", "newest", { ageDays: 0 });
			}

			const dryDisk = requireDisk(await runDisk(dry, ["--disk", "--json"]));
			const wetDisk = requireDisk(await runDisk(wet, ["--disk", "--prune", "--json"]));

			expect(dryDisk.surfaces.sessions.reclaimable).toBe(1);
			expect(dryDisk.surfaces.blobs.reclaimable).toBe(1);
			expect(wetDisk.surfaces.sessions.reclaimed).toBe(dryDisk.surfaces.sessions.reclaimable);
			expect(wetDisk.surfaces.blobs.reclaimed).toBe(dryDisk.surfaces.blobs.reclaimable);
			expect(await Bun.file(path.join(wet.blobsDir, blobs[1]!)).exists()).toBe(false);
			expect(await Bun.file(path.join(dry.blobsDir, blobs[0]!)).exists()).toBe(true);
		} finally {
			await fsp.rm(dry.root, { recursive: true, force: true });
			await fsp.rm(wet.root, { recursive: true, force: true });
		}
	});
});

describe("gjc gc --disk (session format fence)", () => {
	const artifactPayload = {
		".artifact-id-9": "",
		"3.bash.log": "older payload below the high-water mark",
		"8.edit.log": "another payload below the high-water mark",
	};

	test("keeps unsupported transcript formats with their artifacts and referenced blobs", async () => {
		const fixture = await makeTestRoot();
		try {
			const formatCases: Array<{ id: string; header: Record<string, unknown> }> = [
				{ id: "future-version", header: { version: 7 } },
				{ id: "v6-without-scope", header: { version: 6 } },
				{ id: "v5-with-scope", header: { version: 5, filesystemScope: "cwd" } },
				{ id: "missing-cwd", header: { version: 6, filesystemScope: "cwd", cwd: undefined } },
				{ id: "unknown-scope", header: { version: 5, filesystemScope: "elsewhere" } },
			];
			const targets: Array<{
				id: string;
				blob: string;
				blobContent: string;
				transcript: string;
				directory: string;
			}> = [];
			for (const item of formatCases) {
				const blobContent = `blob referenced only by ${item.id}`;
				const blob = await writeBlob(fixture, blobContent, 90);
				const transcript = await writeSession(fixture, "repo-a", item.id, {
					ageDays: 90,
					blobRefs: [blob],
					header: item.header,
				});
				const directory = await writeArtifacts(fixture, "repo-a", item.id, artifactPayload, 90);
				targets.push({ id: item.id, blob, blobContent, transcript, directory });
			}
			await writeSession(fixture, "repo-a", "newest", { ageDays: 0 });

			const before = await snapshotTree(fixture.root);
			const dry = requireDisk(await runDisk(fixture, ["--disk", "--json"]));
			expect(await snapshotTree(fixture.root)).toEqual(before);
			const pruned = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"]));

			for (const target of targets) {
				for (const report of [dry, pruned]) {
					expect(reasonById(report, "sessions").get(target.id)).toStartWith("keep:");
					expect(reasonById(report, "blobs").get(target.blob)).toStartWith("keep:");
					for (const name of Object.keys(artifactPayload)) {
						expect(reasonById(report, "artifacts").get(`${target.id}/${name}`)).toStartWith("keep:");
					}
				}
				expect(await Bun.file(target.transcript).exists()).toBe(true);
				expect((await fsp.readdir(target.directory)).sort()).toEqual(Object.keys(artifactPayload).sort());
				for (const [name, bytes] of Object.entries(artifactPayload)) {
					expect(await Bun.file(path.join(target.directory, name)).text()).toBe(bytes);
				}
				expect(await Bun.file(path.join(fixture.blobsDir, target.blob)).text()).toBe(target.blobContent);
			}
			expect(dry.surfaces.sessions.reclaimable).toBe(0);
			expect(dry.surfaces.artifacts.reclaimable).toBe(0);
			expect(dry.surfaces.blobs.reclaimable).toBe(0);
			expect(pruned.surfaces.sessions.reclaimed).toBe(0);
			expect(pruned.surfaces.artifacts.reclaimed).toBe(0);
			expect(pruned.surfaces.blobs.reclaimed).toBe(0);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("reclaims legacy v3/v5 and confined v6 transcripts normally", async () => {
		const fixture = await makeTestRoot();
		try {
			const supportedCases: Array<{ id: string; header: Record<string, unknown> }> = [
				{ id: "legacy-v3", header: { version: 3 } },
				{ id: "legacy-v5", header: { version: 5 } },
				{ id: "confined-v6", header: { version: 6, filesystemScope: "cwd" } },
			];
			const targets: Array<{ id: string; blob: string; transcript: string; directory: string }> = [];
			for (const item of supportedCases) {
				const blobContent = `blob referenced only by ${item.id}`;
				const blob = await writeBlob(fixture, blobContent, 90);
				const transcript = await writeSession(fixture, "repo-a", item.id, {
					ageDays: 90,
					blobRefs: [blob],
					header: item.header,
				});
				// Exercise retirement and survivor pruning separately. Exact tree
				// retirement on POSIX can intentionally retain a detached namespace.
				const survivor = `recent-${item.id}`;
				await writeSession(fixture, "repo-a", survivor, { ageDays: 7, header: item.header });
				const directory = await writeArtifacts(fixture, "repo-a", survivor, artifactPayload, 90);
				targets.push({ id: item.id, blob, transcript, directory });
			}
			await writeSession(fixture, "repo-a", "newest", { ageDays: 0 });

			const before = await snapshotTree(fixture.root);
			const dry = requireDisk(await runDisk(fixture, ["--disk", "--json"]));
			expect(await snapshotTree(fixture.root)).toEqual(before);
			expect(dry.surfaces.sessions.reclaimable).toBe(3);
			expect(dry.surfaces.blobs.reclaimable).toBe(3);
			for (const target of targets) {
				expect(reasonById(dry, "sessions").get(target.id)).toStartWith("would_reclaim:");
				expect(reasonById(dry, "blobs").get(target.blob)).toStartWith("would_reclaim:");
			}

			const pruned = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"]));
			expect(pruned.surfaces.sessions.reclaimed).toBe(3);
			expect(pruned.surfaces.blobs.reclaimed).toBe(3);
			for (const target of targets) {
				expect(reasonById(pruned, "sessions").get(target.id)).toStartWith("reclaimed:");
				expect(reasonById(pruned, "blobs").get(target.blob)).toStartWith("reclaimed:");
				expect(await Bun.file(target.transcript).exists()).toBe(false);
				expect(await fsp.readdir(target.directory)).toEqual([".artifact-id-9"]);
				expect(reasonById(pruned, "artifacts").get(`recent-${target.id}/3.bash.log`)).toStartWith("reclaimed:");
				expect(await Bun.file(path.join(fixture.blobsDir, target.blob)).exists()).toBe(false);
			}
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("withholds all old payloads when the transcript becomes an unsupported format just before removal", async () => {
		const fixture = await makeTestRoot();
		try {
			const transcript = await writeSession(fixture, "repo-a", "recent-v5", {
				ageDays: 7,
				header: { version: 5 },
			});
			const directory = await writeArtifacts(fixture, "repo-a", "recent-v5", artifactPayload, 7);
			await writeSession(fixture, "repo-a", "newest", { ageDays: 0 });

			const original = await fsp.lstat(transcript);
			const originalLines = (await Bun.file(transcript).text()).split("\n");
			const originalHeader = JSON.parse(originalLines[0]!) as Record<string, unknown>;
			const v7Text = [JSON.stringify({ ...originalHeader, version: 7 }), ...originalLines.slice(1)].join("\n");
			const oldPayloads = ["3.bash.log", "8.edit.log"] as const;
			const payloadPaths = new Set(oldPayloads.map(name => path.resolve(directory, name)));
			const lstatCounts = new Map<string, number>();
			let replaced = false;

			const realLstat = fsp.lstat as unknown as (target: PathLike, options?: { bigint?: false }) => Promise<Stats>;
			const spy = spyOn(fsp, "lstat");
			spy.mockImplementation((async (target: PathLike, options?: { bigint?: false }) => {
				const resolved = path.resolve(String(target));
				if (payloadPaths.has(resolved)) {
					const count = (lstatCounts.get(resolved) ?? 0) + 1;
					lstatCounts.set(resolved, count);
					// 1: discovery tree walk, 2: artifact classification, 3: the final
					// fence inside removeGcDiskEntry immediately before the unlink.
					if (!replaced && count === 3) {
						replaced = true;
						const replacement = `${transcript}.replacement`;
						await Bun.write(replacement, v7Text);
						await fsp.utimes(replacement, original.atime, original.mtime);
						await fsp.rename(replacement, transcript);
					}
				}
				return await realLstat(target, options);
			}) as unknown as typeof fsp.lstat);
			try {
				const disk = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"]));

				expect(replaced).toBe(true);
				expect(reasonById(disk, "sessions").get("recent-v5")).toStartWith("keep:");
				expect(disk.surfaces.artifacts.reclaimed).toBe(0);
				expect(disk.surfaces.artifacts.failed).toBe(0);
				expect(disk.errors).toEqual([]);
				for (const name of oldPayloads) {
					expect(disk.surfaces.artifacts.records.find(record => record.id === `recent-v5/${name}`)).toMatchObject({
						action: "keep",
						reason: "transcript_changed",
						withheld: true,
					});
				}
				expect(
					disk.surfaces.artifacts.records.find(record => record.id === "recent-v5/.artifact-id-9"),
				).toMatchObject({ action: "keep" });
				const headerAfter = JSON.parse((await Bun.file(transcript).text()).split("\n")[0]!) as Record<
					string,
					unknown
				>;
				expect(headerAfter.version).toBe(7);
				expect((await fsp.readdir(directory)).sort()).toEqual(Object.keys(artifactPayload).sort());
				for (const [name, content] of Object.entries(artifactPayload)) {
					expect(await Bun.file(path.join(directory, name)).text()).toBe(content);
				}
			} finally {
				spy.mockRestore();
			}
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});
});

describe("gjc gc --disk (artifact namespace fence)", () => {
	const fenceCases = [
		{ name: "artifact-generation", directory: false },
		{ name: "artifacts-v2", directory: true },
		{ name: "artifact-issuance", directory: false },
		{ name: "next-id", directory: false },
		{ name: "+0.shards", directory: true },
		{ name: "artifact-checkpoint", directory: false },
		{ name: "artifact-binding", directory: false },
		{ name: "artifact-work", directory: false },
	] as const;
	const payload = {
		"3.bash.log": "older payload below the high-water mark",
		".artifact-id-9": "",
	};
	const actionOf = (report: GcDiskReport, surface: GcDiskSurface, id: string) =>
		report.surfaces[surface].records.find(record => record.id === id)?.action;

	test.each([
		7, 90,
	])("keeps v5 namespace fences, payloads and transcripts across dry-run and prune at age %i", async ageDays => {
		const fixture = await makeTestRoot();
		try {
			const targets: {
				id: string;
				transcript: string;
				directory: string;
				fence: string;
				directoryFence: boolean;
			}[] = [];
			for (const { name, directory: directoryFence } of fenceCases) {
				const id = `session-${targets.length}`;
				const transcript = await writeSession(fixture, "repo-a", id, {
					ageDays,
					header: { version: 5 },
				});
				const directory = await writeArtifacts(fixture, "repo-a", id, payload, 90);
				const marker = path.join(directory, name);
				if (directoryFence) await fsp.mkdir(marker);
				else await Bun.write(marker, `${name} fence`);
				await backdate(marker, 90);
				targets.push({ id, transcript, directory, fence: name, directoryFence });
			}
			const retiring = await writeSession(fixture, "repo-a", "retire-me", { ageDays: 90 });
			await writeSession(fixture, "repo-a", "newest", { ageDays: 0 });

			const before = await snapshotTree(fixture.root);
			const dry = requireDisk(await runDisk(fixture, ["--disk", "--json"]));
			expect(await snapshotTree(fixture.root)).toEqual(before);
			expect(actionOf(dry, "sessions", "retire-me")).toBe("would_reclaim");
			expect(dry.surfaces.artifacts.reclaimable).toBe(0);

			const pruned = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"]));
			expect(actionOf(pruned, "sessions", "retire-me")).toBe("reclaimed");
			expect(await Bun.file(retiring).exists()).toBe(false);
			expect(pruned.surfaces.artifacts.reclaimed).toBe(0);
			for (const report of [dry, pruned]) {
				for (const target of targets) {
					expect(actionOf(report, "sessions", target.id)).toBe("keep");
					expect(actionOf(report, "artifacts", `${target.id}/3.bash.log`)).toBe("keep");
					expect(actionOf(report, "artifacts", `${target.id}/${target.fence}`)).toBe("keep");
				}
			}
			for (const target of targets) {
				expect(await Bun.file(target.transcript).exists()).toBe(true);
				const expected = [...Object.keys(payload), target.fence].sort();
				expect((await fsp.readdir(target.directory)).sort()).toEqual(expected);
				const marker = path.join(target.directory, target.fence);
				if (target.directoryFence) {
					expect((await fsp.lstat(marker)).isDirectory()).toBe(true);
					expect(await fsp.readdir(marker)).toEqual([]);
				} else expect(await Bun.file(marker).text()).toBe(`${target.fence} fence`);
				for (const [name, content] of Object.entries(payload)) {
					expect(await Bun.file(path.join(target.directory, name)).text()).toBe(content);
				}
			}
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test.serial("withholds remaining payloads if issuance begins after listing and before removal", async () => {
		const fixture = await makeTestRoot();
		const stat = fsp.lstat as unknown as (target: PathLike, options?: { bigint?: false }) => Promise<Stats>;
		const spy = spyOn(fsp, "lstat");
		try {
			await writeSession(fixture, "repo-a", "survivor", { ageDays: 7 });
			await writeSession(fixture, "repo-a", "newest", { ageDays: 0 });
			const directory = await writeArtifacts(fixture, "repo-a", "survivor", payload, 90);
			const file = path.join(directory, "3.bash.log");
			const marker = path.join(directory, "artifact-generation");
			let reads = 0;
			spy.mockImplementation((async (target: PathLike, options?: { bigint?: false }) => {
				const observed = await stat(target, options);
				// Discovery, classification, final stat inside removeGcDiskEntry.
				if (target === file && ++reads === 3) await Bun.write(marker, "late issuance");
				return observed;
			}) as unknown as typeof fsp.lstat);
			const report = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"]));
			expect(await Bun.file(marker).text()).toBe("late issuance");
			expect(reasonById(report, "artifacts").get("survivor/3.bash.log")).toBe("keep:artifact_namespace_present");
			expect(await Bun.file(file).text()).toBe(payload["3.bash.log"]);
		} finally {
			spy.mockRestore();
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("still reclaims 3.bash.log when only lookalike marker names are present", async () => {
		const fixture = await makeTestRoot();
		try {
			await writeSession(fixture, "repo-a", "recent-control", { ageDays: 7, header: { version: 5 } });
			const directory = await writeArtifacts(
				fixture,
				"repo-a",
				"recent-control",
				{
					"artifact-generation.log": "not namespace evidence",
					"artifact-checkpoint.log": "not a slot",
					"artifact-binding.log": "not a binding",
					"artifact-work.log": "not a worker slot",
					".artifact-id-9": "",
					"3.bash.log": "older payload",
				},
				90,
			);
			await writeSession(fixture, "repo-a", "newest", { ageDays: 0 });

			const dry = requireDisk(await runDisk(fixture, ["--disk", "--json"]));
			expect(actionOf(dry, "artifacts", "recent-control/3.bash.log")).toBe("would_reclaim");

			const pruned = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"]));
			expect(actionOf(pruned, "artifacts", "recent-control/3.bash.log")).toBe("reclaimed");
			expect(await Bun.file(path.join(directory, "3.bash.log")).exists()).toBe(false);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	async function expectReaddirRace(mode: "initial" | "second" | "retirement", prune: boolean): Promise<void> {
		const fixture = await makeTestRoot();
		const realReaddir = fsp.readdir as unknown as (
			dir: PathLike,
			options?: { withFileTypes?: true },
		) => Promise<Array<string | Dirent>>;
		try {
			const id = "shared-session";
			const transcript = await writeSession(fixture, "repo-a", id, {
				ageDays: mode === "second" ? 7 : 90,
			});
			const directory = await writeArtifacts(fixture, "repo-a", id, payload, 90);
			const marker = path.join(directory, "artifact-generation");
			if (mode === "initial") await Bun.write(marker, "initial issuance");
			await writeSession(fixture, "repo-a", "newest", { ageDays: 0 });
			const otherTranscript = await writeSession(fixture, "repo-b", id, { ageDays: 7 });
			const otherDirectory = await writeArtifacts(fixture, "repo-b", id, payload, 90);
			await writeSession(fixture, "repo-b", "newest", { ageDays: 0 });

			const spy = spyOn(fsp, "readdir");
			try {
				let calls = 0;
				spy.mockImplementation((async (dir: PathLike, options?: { withFileTypes?: true }) => {
					if (path.resolve(String(dir)) !== directory) return await realReaddir(dir, options);
					calls++;
					if (mode === "second" && calls === 2) await Bun.write(marker, "late issuance");
					if (mode === "retirement" && calls === 2) await fsp.rm(marker, { force: true });
					const entries = await realReaddir(dir, options);
					if (mode === "initial" && calls === 1) await fsp.rm(marker, { force: true });
					if (mode === "second" && calls === 2) await fsp.rm(marker, { force: true });
					if (mode === "retirement" && calls === 1) await Bun.write(marker, "late issuance");
					return entries;
				}) as unknown as typeof fsp.readdir);
				const report = requireDisk(
					await runDisk(fixture, prune ? ["--disk", "--prune", "--json"] : ["--disk", "--json"]),
				);
				const artifact = (file: string) => report.surfaces.artifacts.records.find(record => record.path === file);
				const session = (transcriptPath: string) =>
					report.surfaces.sessions.records.find(record => record.path === transcriptPath);

				expect(calls).toBe(2);
				expect(await Bun.file(marker).exists()).toBe(false);
				expect(session(transcript)?.action).toBe("keep");
				expect(artifact(path.join(directory, "3.bash.log"))).toMatchObject({
					action: "keep",
					reason: "artifact_namespace_present",
				});
				expect(await Bun.file(transcript).exists()).toBe(true);
				expect(await Bun.file(path.join(directory, ".artifact-id-9")).exists()).toBe(true);
				expect(await Bun.file(path.join(directory, "3.bash.log")).text()).toBe(payload["3.bash.log"]);

				// A fence observed for one sibling must not protect the same session id in another project.
				expect(session(otherTranscript)?.action).toBe("keep");
				expect(artifact(path.join(otherDirectory, "3.bash.log"))?.action).toBe(
					prune ? "reclaimed" : "would_reclaim",
				);
				expect(await Bun.file(otherTranscript).exists()).toBe(true);
				expect(await Bun.file(path.join(otherDirectory, ".artifact-id-9")).exists()).toBe(true);
				expect(await Bun.file(path.join(otherDirectory, "3.bash.log")).exists()).toBe(!prune);
			} finally {
				spy.mockRestore();
			}
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	}

	test.serial("keeps the session when the marker is only observed in the initial measurement", async () => {
		for (const prune of [false, true]) await expectReaddirRace("initial", prune);
	});

	test.serial("keeps surviving artifacts when the marker is only observed in the second listing", async () => {
		for (const prune of [false, true]) await expectReaddirRace("second", prune);
	});

	test.serial("keeps the session when issuance vanishes before the second listing", async () => {
		for (const prune of [false, true]) await expectReaddirRace("retirement", prune);
	});
});

describe("gjc gc --disk --prune (half-completed retirement)", () => {
	test("a session whose artifacts were destroyed is reported as failed, not kept", async () => {
		const fixture = await makeTestRoot();
		const transcript = await writeSession(fixture, "repo-a", "old-session", { ageDays: 120 });
		const artifactsDir = transcript.slice(0, -".jsonl".length);
		const locked = path.join(artifactsDir, "locked");
		try {
			await fsp.mkdir(locked, { recursive: true });
			await Bun.write(path.join(artifactsDir, "tool-output.txt"), "tool output");
			await Bun.write(path.join(locked, "inner.txt"), "inner payload");
			// Read-only directory: the recursive artifact removal cannot empty it,
			// so retirement stops after the artifact tree has already been detached.
			await fsp.chmod(locked, 0o500);
			await writeSession(fixture, "repo-a", "newest", { ageDays: 0 });

			const result = await runGjcGcCommand(["--disk", "--prune", "--json"], fixture.root, fixture.env, [], policy());
			await fsp.chmod(locked, 0o700).catch(() => {});
			const disk = requireDisk(JSON.parse(result.stdout) as GcReport);
			const record = disk.surfaces.sessions.records.find(entry => entry.id === "old-session");

			expect(await Bun.file(transcript).exists()).toBe(true);
			expect(await Bun.file(path.join(artifactsDir, "tool-output.txt")).exists()).toBe(false);
			expect(record?.action).toBe("reclaim_failed");
			expect(record?.reason.startsWith("retention_incomplete: cleanup_pending_")).toBe(true);
			expect(disk.totals.failed).toBe(1);
			expect(result.status).toBe(1);
		} finally {
			await unlockTree(fixture.root);
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});
});

describe("gjc gc --disk (path containment)", () => {
	test("never follows a symlinked project directory or transcript out of the state root", async () => {
		const fixture = await makeTestRoot();
		try {
			const outside = path.join(fixture.root, "outside");
			await fsp.mkdir(outside, { recursive: true });
			const outsideTranscript = path.join(outside, "escapee.jsonl");
			await Bun.write(
				outsideTranscript,
				`${JSON.stringify({ type: "session", version: 3, id: "escapee", timestamp: "2025-01-01T00:00:00Z", cwd: fixture.root })}\n`,
			);
			await backdate(outsideTranscript, 900);

			await writeSession(fixture, "repo-a", "newest", { ageDays: 0 });
			// A session id that tries to traverse, a symlinked project directory and
			// a symlinked transcript: none of them may reach outside the root.
			const traversal = path.join(fixture.sessionsRoot, "repo-a", "..escape.jsonl");
			await Bun.write(
				traversal,
				`${JSON.stringify({ type: "session", version: 3, id: "../../escape", timestamp: "2025-01-01T00:00:00Z", cwd: fixture.root })}\n`,
			);
			await backdate(traversal, 900);
			await fsp.symlink(outside, path.join(fixture.sessionsRoot, "linked-project"));
			await fsp.symlink(outsideTranscript, path.join(fixture.sessionsRoot, "repo-a", "linked.jsonl"));

			const disk = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"]));

			for (const record of disk.surfaces.sessions.records) {
				expect(record.path.startsWith(`${fixture.sessionsRoot}${path.sep}`)).toBe(true);
			}
			expect(disk.surfaces.sessions.records.map(record => record.id).sort()).toEqual(["..escape", "newest"]);
			expect(await Bun.file(outsideTranscript).exists()).toBe(true);
			expect((await fsp.lstat(path.join(fixture.sessionsRoot, "linked-project"))).isSymbolicLink()).toBe(true);
			expect((await fsp.lstat(path.join(fixture.sessionsRoot, "repo-a", "linked.jsonl"))).isSymbolicLink()).toBe(
				true,
			);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});
});

describe("gjc gc --disk (natives retention)", () => {
	test("keeps the running version plus the configured number of predecessors", async () => {
		const fixture = await makeTestRoot();
		try {
			for (const version of ["0.1.0", "0.2.0", "0.3.0", "0.4.0", "0.5.0"]) {
				await writeNativesVersion(fixture, version);
			}
			await fsp.mkdir(path.join(fixture.nativesDir, "not-a-version"), { recursive: true });

			const disk = await collectGcDiskReport({
				agentDir: fixture.agentDir,
				env: fixture.env,
				policy: policy({ natives_keep_versions: 2 }),
				prune: false,
				runningVersion: "0.4.0",
			});
			const reasons = reasonById(disk, "natives");

			expect(reasons.get("0.5.0")).toBe("keep:retained_version(keepVersions=2)");
			expect(reasons.get("0.4.0")).toBe("keep:running_version");
			expect(reasons.get("0.3.0")).toBe("keep:retained_version(keepVersions=2)");
			expect(reasons.get("0.2.0")).toBe("keep:retained_version(keepVersions=2)");
			expect(reasons.get("0.1.0")).toBe("would_reclaim:beyond_keep_versions(2)");
			expect(reasons.get("not-a-version")).toBe("keep:unrecognized_version_directory");
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("prune removes only the versions beyond the retention window", async () => {
		const fixture = await makeTestRoot();
		try {
			for (const version of ["0.1.0", "0.2.0", "0.3.0"]) await writeNativesVersion(fixture, version);

			await collectGcDiskReport({
				agentDir: fixture.agentDir,
				env: fixture.env,
				policy: policy({ natives_keep_versions: 1 }),
				prune: true,
				runningVersion: "0.3.0",
			});

			expect((await fsp.readdir(fixture.nativesDir)).sort()).toEqual(["0.2.0", "0.3.0"]);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});
	test("withholds a version when exact removal is denied before detach", async () => {
		const fixture = await makeTestRoot();
		const removal = spyOn(native, "exactRemoveDirectoryTree").mockReturnValue({ ok: false, code: "access_denied" });
		try {
			for (const version of ["0.1.0", "0.2.0", "0.3.0"]) await writeNativesVersion(fixture, version);

			const disk = await collectGcDiskReport({
				agentDir: fixture.agentDir,
				env: fixture.env,
				policy: policy({ natives_keep_versions: 1 }),
				prune: true,
				runningVersion: "0.3.0",
			});

			const record = disk.surfaces.natives.records.find(item => item.id === "0.1.0");
			expect(reasonById(disk, "natives").get("0.1.0")).toBe("keep:withheld_evidence_incomplete: tree_unreadable");
			expect(record?.withheld).toBe(true);
			expect(record?.error).toBeUndefined();
			expect(disk.surfaces.natives.failed).toBe(0);
			expect(await Bun.file(path.join(fixture.nativesDir, "0.1.0", "pi-natives.node")).exists()).toBe(true);
			expect((await fsp.readdir(fixture.nativesDir)).sort()).toEqual(["0.1.0", "0.2.0", "0.3.0"]);
		} finally {
			removal.mockRestore();
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});
	test("withholds a version whose tree could not be fully read instead of half-deleting it", async () => {
		const fixture = await makeTestRoot();
		const locked = path.join(fixture.nativesDir, "0.1.0", "locked");
		try {
			for (const version of ["0.1.0", "0.2.0", "0.3.0"]) await writeNativesVersion(fixture, version);
			// An unreadable subdirectory makes the size walk blind, and makes a
			// recursive remove impossible to complete: it can only destroy the
			// readable half.
			await fsp.mkdir(locked, { recursive: true });
			await Bun.write(path.join(locked, "inner.bin"), "z".repeat(2048));
			await fsp.chmod(locked, 0o000);

			const disk = await collectGcDiskReport({
				agentDir: fixture.agentDir,
				env: fixture.env,
				policy: policy({ natives_keep_versions: 1 }),
				prune: true,
				runningVersion: "0.3.0",
			});

			expect(reasonById(disk, "natives").get("0.1.0")).toBe("keep:withheld_evidence_incomplete: tree_unreadable");
			expect(disk.surfaces.natives.records.find(record => record.id === "0.1.0")?.withheld).toBe(true);
			expect(disk.surfaces.natives.reclaimed).toBe(0);
			expect(disk.surfaces.natives.failed).toBe(0);
			// The readable half is what a half-completed remove destroys first.
			expect(await Bun.file(path.join(fixture.nativesDir, "0.1.0", "pi-natives.node")).exists()).toBe(true);
			expect((await fsp.readdir(fixture.nativesDir)).sort()).toEqual(["0.1.0", "0.2.0", "0.3.0"]);
		} finally {
			await fsp.chmod(locked, 0o700).catch(() => {});
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});
});

describe("gjc gc --disk (backups retention)", () => {
	test("ages out backup roots and *.bak siblings, keeping recent ones", async () => {
		const fixture = await makeTestRoot();
		try {
			await fsp.mkdir(fixture.backupsDir, { recursive: true });
			const old = path.join(fixture.backupsDir, "natives-0.1.0-before-update");
			await fsp.mkdir(old, { recursive: true });
			await Bun.write(path.join(old, "payload.bin"), "x".repeat(64));
			await backdate(old, 40);
			const recent = path.join(fixture.backupsDir, "gjc-update-2026-08-01");
			await Bun.write(recent, "recent backup");
			await backdate(recent, 2);
			const agentBak = path.join(fixture.root, "agent.bak");
			await fsp.mkdir(agentBak, { recursive: true });
			await Bun.write(path.join(agentBak, "settings.json"), "{}");
			await backdate(agentBak, 40);

			const disk = await collectGcDiskReport({
				agentDir: fixture.agentDir,
				env: fixture.env,
				policy: policy(),
				prune: true,
			});
			const reasons = reasonById(disk, "backups");

			expect(reasons.get("natives-0.1.0-before-update")).toBe("reclaimed:older_than_max_age(14d)");
			expect(reasons.get("agent.bak")).toBe("reclaimed:older_than_max_age(14d)");
			expect(reasons.get("gjc-update-2026-08-01")).toBe("keep:newer_than_max_age(14d)");
			expect(await fsp.readdir(fixture.backupsDir)).toEqual(["gjc-update-2026-08-01"]);
			expect(await Bun.file(path.join(agentBak, "settings.json")).exists()).toBe(false);
			// The live agent directory is never a backup candidate.
			expect((await fsp.lstat(fixture.agentDir)).isDirectory()).toBe(true);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});
	test("withholds a backup whose tree could not be fully read instead of half-deleting it", async () => {
		const fixture = await makeTestRoot();
		const locked = path.join(fixture.backupsDir, "natives-0.1.0-before-update", "locked");
		try {
			const backup = path.join(fixture.backupsDir, "natives-0.1.0-before-update");
			await fsp.mkdir(locked, { recursive: true });
			await Bun.write(path.join(backup, "payload.bin"), "x".repeat(64));
			await Bun.write(path.join(locked, "inner.bin"), "z".repeat(2048));
			await fsp.chmod(locked, 0o000);
			await backdate(backup, 40);

			const disk = await collectGcDiskReport({
				agentDir: fixture.agentDir,
				env: fixture.env,
				policy: policy(),
				prune: true,
			});

			expect(reasonById(disk, "backups").get("natives-0.1.0-before-update")).toBe(
				"keep:withheld_evidence_incomplete: tree_unreadable",
			);
			expect(
				disk.surfaces.backups.records.find(record => record.id === "natives-0.1.0-before-update")?.withheld,
			).toBe(true);
			expect(disk.surfaces.backups.reclaimed).toBe(0);
			expect(disk.surfaces.backups.failed).toBe(0);
			// A recursive remove destroys the readable entries before it fails on
			// the unreadable one, leaving a backup that is neither intact nor gone.
			expect(await Bun.file(path.join(backup, "payload.bin")).exists()).toBe(true);
		} finally {
			await fsp.chmod(locked, 0o700).catch(() => {});
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("a fully readable backup is still reclaimed when its size walk skipped a symlink", async () => {
		const fixture = await makeTestRoot();
		try {
			const backup = path.join(fixture.backupsDir, "gjc-update-old");
			await fsp.mkdir(backup, { recursive: true });
			await Bun.write(path.join(backup, "payload.bin"), "x".repeat(64));
			// A skipped symlink makes `bytes` a floor, but nothing was unreadable,
			// so the reclaim must still go through.
			await fsp.symlink(path.join(backup, "payload.bin"), path.join(backup, "alias"));
			await backdate(backup, 40);

			const disk = await collectGcDiskReport({
				agentDir: fixture.agentDir,
				env: fixture.env,
				policy: policy(),
				prune: true,
			});

			const record = disk.surfaces.backups.records.find(entry => entry.id === "gjc-update-old");
			expect(record?.partial).toBe(true);
			expect(record?.withheld).toBeUndefined();
			expect(reasonById(disk, "backups").get("gjc-update-old")).toBe("reclaimed:older_than_max_age(14d)");
			expect(await fsp.readdir(fixture.backupsDir)).toEqual([]);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("dry run and prune agree that an unreadable backup tree is withheld", async () => {
		const dry = await makeTestRoot();
		const wet = await makeTestRoot();
		try {
			for (const fixture of [dry, wet]) {
				const backup = path.join(fixture.backupsDir, "gjc-update-old");
				await fsp.mkdir(path.join(backup, "locked"), { recursive: true });
				await Bun.write(path.join(backup, "payload.bin"), "x".repeat(64));
				await fsp.chmod(path.join(backup, "locked"), 0o000);
				await backdate(backup, 40);
			}

			const dryDisk = await collectGcDiskReport({
				agentDir: dry.agentDir,
				env: dry.env,
				policy: policy(),
				prune: false,
			});
			const wetDisk = await collectGcDiskReport({
				agentDir: wet.agentDir,
				env: wet.env,
				policy: policy(),
				prune: true,
			});

			expect(dryDisk.surfaces.backups.reclaimable).toBe(0);
			expect(wetDisk.surfaces.backups.reclaimed).toBe(dryDisk.surfaces.backups.reclaimable);
			expect(wetDisk.surfaces.backups.reclaimed_bytes).toBe(dryDisk.surfaces.backups.reclaimable_bytes);
			expect(await Bun.file(path.join(wet.backupsDir, "gjc-update-old", "payload.bin")).exists()).toBe(true);
		} finally {
			for (const fixture of [dry, wet]) {
				await fsp.chmod(path.join(fixture.backupsDir, "gjc-update-old", "locked"), 0o700).catch(() => {});
				await fsp.rm(fixture.root, { recursive: true, force: true });
			}
		}
	});

	test("withholds a backup that goes unreadable between the size walk and the remove", async () => {
		const fixture = await makeTestRoot();
		const backup = path.join(fixture.backupsDir, "gjc-update-old");
		const locked = path.join(backup, "locked");
		const realLstat = fsp.lstat as unknown as (target: PathLike, options?: { bigint?: false }) => Promise<Stats>;
		// The candidate is lstat'd twice: once to classify it, once to verify it
		// immediately before the remove. Locking the subtree on that second call is
		// a subtree that goes unreadable after the walk, without touching the root's
		// own inode or mtime — exactly the window the measurement-time check misses.
		let candidateStats = 0;
		const spy = spyOn(fsp, "lstat");
		spy.mockImplementation((async (target: PathLike, options?: { bigint?: false }) => {
			if (path.resolve(String(target)) === backup && ++candidateStats === 2) await fsp.chmod(locked, 0o000);
			return await realLstat(target, options);
		}) as unknown as typeof fsp.lstat);
		try {
			// Wide enough that a recursive remove destroys the readable half before
			// it reaches the locked subdirectory and gives up.
			await fsp.mkdir(locked, { recursive: true });
			await fsp.mkdir(path.join(backup, "sibling"), { recursive: true });
			for (let index = 0; index < 200; index++) {
				await Bun.write(path.join(backup, `payload-${index}.bin`), "x".repeat(64));
				await Bun.write(path.join(backup, "sibling", `s-${index}.bin`), "x".repeat(64));
			}
			await Bun.write(path.join(locked, "inner.bin"), "z".repeat(2048));
			await backdate(backup, 40);

			const disk = await collectGcDiskReport({
				agentDir: fixture.agentDir,
				env: fixture.env,
				policy: policy(),
				prune: true,
			});
			spy.mockRestore();

			// The refusal has to land before anything is destroyed, not after.
			expect((await fsp.readdir(backup)).sort()).toEqual(
				["locked", "sibling", ...Array.from({ length: 200 }, (_unused, index) => `payload-${index}.bin`)].sort(),
			);
			expect((await fsp.readdir(path.join(backup, "sibling"))).length).toBe(200);
			expect(reasonById(disk, "backups").get("gjc-update-old")).toBe(
				"keep:withheld_evidence_incomplete: tree_unreadable",
			);
			expect(disk.surfaces.backups.records.find(record => record.id === "gjc-update-old")?.withheld).toBe(true);
			expect(disk.surfaces.backups.reclaimed).toBe(0);
			expect(disk.surfaces.backups.failed).toBe(0);

			// A dry run over the state the prune actually faced withholds it for the
			// same reason, so the two axes never disagree about what is withheld.
			const dryDisk = await collectGcDiskReport({
				agentDir: fixture.agentDir,
				env: fixture.env,
				policy: policy(),
				prune: false,
			});
			expect(reasonById(dryDisk, "backups").get("gjc-update-old")).toBe(
				"keep:withheld_evidence_incomplete: tree_unreadable",
			);
			expect(dryDisk.surfaces.backups.reclaimable).toBe(0);
		} finally {
			spy.mockRestore();
			await fsp.chmod(locked, 0o700).catch(() => {});
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("does not half-delete a backup that goes unreadable inside recursive removal", async () => {
		const fixture = await makeTestRoot();
		const backup = path.join(fixture.backupsDir, "gjc-update-old");
		const locked = path.join(backup, "locked");
		const realLstat = fsp.lstat as unknown as (target: PathLike, options?: { bigint?: boolean }) => Promise<Stats>;
		const realRm = fsp.rm;
		let raceInjected = false;
		const lstatSpy = spyOn(fsp, "lstat");
		lstatSpy.mockImplementation((async (target: PathLike, options?: { bigint?: boolean }) => {
			if (!raceInjected && options?.bigint === true && path.resolve(String(target)) === path.dirname(backup)) {
				raceInjected = true;
				await fsp.chmod(locked, 0o000);
			}
			return await realLstat(target, options);
		}) as unknown as typeof fsp.lstat);
		const rmSpy = spyOn(fsp, "rm");
		rmSpy.mockImplementation((async (target: PathLike, options?: Parameters<typeof fsp.rm>[1]) => {
			if (!raceInjected && path.resolve(String(target)) === backup) {
				raceInjected = true;
				await fsp.chmod(locked, 0o000);
			}
			return await realRm(target, options);
		}) as typeof fsp.rm);
		try {
			await fsp.mkdir(locked, { recursive: true });
			for (let index = 0; index < 200; index++) {
				await Bun.write(path.join(backup, `payload-${index}.bin`), "x".repeat(64));
			}
			await Bun.write(path.join(locked, "inner.bin"), "z".repeat(2048));
			await backdate(backup, 40);

			const disk = await collectGcDiskReport({
				agentDir: fixture.agentDir,
				env: fixture.env,
				policy: policy(),
				prune: true,
			});
			lstatSpy.mockRestore();
			rmSpy.mockRestore();
			expect(raceInjected).toBe(true);

			expect(reasonById(disk, "backups").get("gjc-update-old")).toBe(
				"keep:withheld_evidence_incomplete: tree_unreadable",
			);
			expect(disk.surfaces.backups.records.find(record => record.id === "gjc-update-old")?.withheld).toBe(true);
			expect(disk.surfaces.backups.reclaimed).toBe(0);
			expect(disk.surfaces.backups.failed).toBe(0);
			expect(await Bun.file(path.join(backup, "payload-0.bin")).exists()).toBe(true);
			expect((await fsp.readdir(backup)).length).toBe(201);
		} finally {
			lstatSpy.mockRestore();
			rmSpy.mockRestore();
			await fsp.chmod(locked, 0o700).catch(() => {});
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("withholds a capped walk whose unvisited subtree is unreadable", async () => {
		const dry = await makeTestRoot();
		const wet = await makeTestRoot();
		const syntheticSymlinks = Array.from({ length: 200_000 }, (_unused, index) => {
			return {
				name: `vanished-${index}`,
				isBlockDevice: () => false,
				isCharacterDevice: () => false,
				isDirectory: () => false,
				isFIFO: () => false,
				isFile: () => false,
				isSocket: () => false,
				isSymbolicLink: () => true,
			} as unknown as Dirent;
		});
		const realReaddir = fsp.readdir as unknown as (
			dir: PathLike,
			options?: { withFileTypes?: true },
		) => Promise<Array<string | Dirent>>;
		const roots = new Set<string>();
		const spy = spyOn(fsp, "readdir");
		spy.mockImplementation((async (dir: PathLike, options?: { withFileTypes?: true }) => {
			if (options?.withFileTypes && roots.has(path.resolve(String(dir)))) {
				const entries = await realReaddir(dir, options);
				const locked = entries.find(entry => typeof entry !== "string" && entry.name === "locked");
				if (!locked) throw new Error("Expected locked fixture directory");
				return [...syntheticSymlinks, locked];
			}
			return await realReaddir(dir, options);
		}) as unknown as typeof fsp.readdir);
		try {
			for (const fixture of [dry, wet]) {
				const backup = path.join(fixture.backupsDir, "gjc-update-old");
				roots.add(backup);
				await fsp.mkdir(path.join(backup, "locked"), { recursive: true });
				await Bun.write(path.join(backup, "payload-0.bin"), "x".repeat(64));
				await Bun.write(path.join(backup, "locked", "inner.bin"), "z".repeat(2048));
				await fsp.chmod(path.join(backup, "locked"), 0o000);
				await backdate(backup, 40);
			}

			const dryDisk = await collectGcDiskReport({
				agentDir: dry.agentDir,
				env: dry.env,
				policy: policy(),
				prune: false,
			});
			const wetDisk = await collectGcDiskReport({
				agentDir: wet.agentDir,
				env: wet.env,
				policy: policy(),
				prune: true,
			});
			spy.mockRestore();

			expect(reasonById(dryDisk, "backups").get("gjc-update-old")).toBe(
				"keep:withheld_evidence_incomplete: tree_unreadable",
			);
			expect(reasonById(wetDisk, "backups").get("gjc-update-old")).toBe(
				"keep:withheld_evidence_incomplete: tree_unreadable",
			);
			expect(wetDisk.surfaces.backups.reclaimed).toBe(dryDisk.surfaces.backups.reclaimable);
			expect(wetDisk.surfaces.backups.failed).toBe(0);
			expect(await Bun.file(path.join(wet.backupsDir, "gjc-update-old", "payload-0.bin")).exists()).toBe(true);
			expect((await fsp.readdir(path.join(wet.backupsDir, "gjc-update-old"))).sort()).toEqual([
				"locked",
				"payload-0.bin",
			]);
		} finally {
			spy.mockRestore();
			for (const fixture of [dry, wet]) {
				await fsp.chmod(path.join(fixture.backupsDir, "gjc-update-old", "locked"), 0o700).catch(() => {});
				await fsp.rm(fixture.root, { recursive: true, force: true });
			}
		}
	});

	test("reclaims a capped walk whose unvisited subtree is readable", async () => {
		const dry = await makeTestRoot();
		const wet = await makeTestRoot();
		// The same cap that hides an unreadable subtree also hides a readable one.
		// Running out of sizing budget is not evidence of anything: it must leave
		// `bytes` a floor without ever withholding a tree that can be removed.
		const syntheticSymlinks = Array.from({ length: 200_000 }, (_unused, index) => {
			return {
				name: `skipped-${index}`,
				isBlockDevice: () => false,
				isCharacterDevice: () => false,
				isDirectory: () => false,
				isFIFO: () => false,
				isFile: () => false,
				isSocket: () => false,
				isSymbolicLink: () => true,
			} as unknown as Dirent;
		});
		const realReaddir = fsp.readdir as unknown as (
			dir: PathLike,
			options?: { withFileTypes?: true },
		) => Promise<Array<string | Dirent>>;
		const roots = new Set<string>();
		const spy = spyOn(fsp, "readdir");
		spy.mockImplementation((async (dir: PathLike, options?: { withFileTypes?: true }) => {
			if (options?.withFileTypes && roots.has(path.resolve(String(dir)))) {
				const entries = await realReaddir(dir, options);
				const deep = entries.find(entry => typeof entry !== "string" && entry.name === "deep");
				if (!deep) throw new Error("Expected the deep fixture directory");
				return [...syntheticSymlinks, deep];
			}
			return await realReaddir(dir, options);
		}) as unknown as typeof fsp.readdir);
		try {
			for (const fixture of [dry, wet]) {
				const backup = path.join(fixture.backupsDir, "gjc-update-old");
				roots.add(backup);
				await fsp.mkdir(path.join(backup, "deep"), { recursive: true });
				await Bun.write(path.join(backup, "payload-0.bin"), "x".repeat(64));
				await Bun.write(path.join(backup, "deep", "inner.bin"), "z".repeat(2048));
				await backdate(backup, 40);
			}

			const dryDisk = await collectGcDiskReport({
				agentDir: dry.agentDir,
				env: dry.env,
				policy: policy(),
				prune: false,
			});
			const wetDisk = await collectGcDiskReport({
				agentDir: wet.agentDir,
				env: wet.env,
				policy: policy(),
				prune: true,
			});
			spy.mockRestore();

			expect(reasonById(dryDisk, "backups").get("gjc-update-old")).toBe("would_reclaim:older_than_max_age(14d)");
			expect(reasonById(wetDisk, "backups").get("gjc-update-old")).toBe("reclaimed:older_than_max_age(14d)");
			expect(dryDisk.surfaces.backups.records.find(record => record.id === "gjc-update-old")?.partial).toBe(true);
			expect(wetDisk.surfaces.backups.reclaimed).toBe(dryDisk.surfaces.backups.reclaimable);
			expect(wetDisk.surfaces.backups.failed).toBe(0);
			expect(await fsp.readdir(wet.backupsDir)).toEqual([]);
		} finally {
			spy.mockRestore();
			for (const fixture of [dry, wet]) {
				await fsp.rm(fixture.root, { recursive: true, force: true });
			}
		}
	});

	test("reports a symlinked backup that vanishes under the detach as gone, not failed", async () => {
		const fixture = await makeTestRoot();
		const backup = path.join(fixture.backupsDir, "gjc-update-old");
		const realLstat = fsp.lstat as unknown as (target: PathLike, options?: { bigint?: boolean }) => Promise<Stats>;
		let vanished = false;
		// A tree holding a symlink is detached before it is removed, and the detach
		// re-reads the root's identity. A concurrent cleanup that wins that race
		// must be reported as gone, not crash the whole disk pass.
		const spy = spyOn(fsp, "lstat");
		spy.mockImplementation((async (target: PathLike, options?: { bigint?: boolean }) => {
			if (!vanished && options?.bigint === true && path.resolve(String(target)) === backup) {
				vanished = true;
				await fsp.rm(backup, { recursive: true, force: true });
			}
			return await realLstat(target, options);
		}) as unknown as typeof fsp.lstat);
		try {
			await fsp.mkdir(backup, { recursive: true });
			await Bun.write(path.join(backup, "payload.bin"), "x".repeat(64));
			await fsp.symlink(path.join(backup, "payload.bin"), path.join(backup, "alias"));
			await backdate(backup, 40);

			const disk = await collectGcDiskReport({
				agentDir: fixture.agentDir,
				env: fixture.env,
				policy: policy(),
				prune: true,
			});
			spy.mockRestore();

			expect(vanished).toBe(true);
			expect(reasonById(disk, "backups").get("gjc-update-old")).toBe("keep:entry_disappeared");
			expect(disk.surfaces.backups.records.find(record => record.id === "gjc-update-old")?.withheld).toBeUndefined();
			expect(disk.surfaces.backups.failed).toBe(0);
			expect(disk.surfaces.backups.reclaimed).toBe(0);
		} finally {
			spy.mockRestore();
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});
	test("reclaims a backup whose enumerated files vanished under the walk", async () => {
		const fixture = await makeTestRoot();
		const backup = path.join(fixture.backupsDir, "gjc-update-old");
		const vanishing = path.join(backup, "many");
		const realReaddir = fsp.readdir as unknown as (
			dir: PathLike,
			options?: { withFileTypes?: true },
		) => Promise<Array<string | Dirent>>;
		// Enumerate, then delete: every entry the walk is about to stat answers
		// ENOENT, exactly like a concurrent cleanup of an already-walked tree. Gone
		// is the opposite of unreadable — a vanished file cannot block a remove.
		const spy = spyOn(fsp, "readdir");
		spy.mockImplementation((async (dir: PathLike, options?: { withFileTypes?: true }) => {
			const entries = await realReaddir(dir, options);
			if (path.resolve(String(dir)) === vanishing) {
				for (const entry of entries) {
					const name = typeof entry === "string" ? entry : entry.name;
					await fsp.rm(path.join(vanishing, name), { force: true });
				}
			}
			return entries;
		}) as unknown as typeof fsp.readdir);
		try {
			await fsp.mkdir(vanishing, { recursive: true });
			await Bun.write(path.join(backup, "payload.bin"), "x".repeat(64));
			for (let index = 0; index < 200; index++) {
				await Bun.write(path.join(vanishing, `chunk-${index}.bin`), "y".repeat(32));
			}
			await backdate(backup, 40);

			const disk = await collectGcDiskReport({
				agentDir: fixture.agentDir,
				env: fixture.env,
				policy: policy(),
				prune: true,
			});
			spy.mockRestore();

			const record = disk.surfaces.backups.records.find(entry => entry.id === "gjc-update-old");
			expect(record?.partial).toBe(true);
			expect(record?.withheld).toBeUndefined();
			expect(reasonById(disk, "backups").get("gjc-update-old")).toBe("reclaimed:older_than_max_age(14d)");
			expect(disk.surfaces.backups.reclaimed).toBe(1);
			expect(await fsp.readdir(fixture.backupsDir)).toEqual([]);
		} finally {
			spy.mockRestore();
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});
});

describe("gjc gc --disk (session tool artifacts)", () => {
	const payload = {
		"1.bash.log": "b".repeat(100),
		"2.bash.log": "b".repeat(200),
		"3.edit.log": "e".repeat(50),
		"4.subagent.log": "s".repeat(70),
		"5.search.log": "r".repeat(30),
		"6.tool-output.9f2a.output": "o".repeat(11),
		".artifact-id-7": "",
	};
	const payloadBytes = 100 + 200 + 50 + 70 + 30 + 11;

	test("reports every artifact family with counts and byte totals", async () => {
		const fixture = await makeTestRoot();
		try {
			await writeSession(fixture, "repo-a", "worked-session", { ageDays: 10 });
			await writeSession(fixture, "repo-a", "newest-session", { ageDays: 0 });
			await writeArtifacts(fixture, "repo-a", "worked-session", payload, 10);

			const before = await snapshotTree(fixture.root);
			const disk = requireDisk(await runDisk(fixture, ["--disk", "--json"]));
			expect(await snapshotTree(fixture.root)).toEqual(before);

			// Families are derived from the filename shape, so a tool nobody
			// hardcoded here (`*.output`) is still attributed.
			expect(disk.surfaces.artifacts.families).toEqual([
				{ family: "*.bash.log", count: 2, bytes: 300 },
				{ family: "*.subagent.log", count: 1, bytes: 70 },
				{ family: "*.edit.log", count: 1, bytes: 50 },
				{ family: "*.search.log", count: 1, bytes: 30 },
				{ family: "*.output", count: 1, bytes: 11 },
				{ family: ".artifact-id-*", count: 1, bytes: 0 },
			]);
			expect(disk.surfaces.artifacts.scanned).toBe(7);
			expect(disk.surfaces.artifacts.scanned_bytes).toBe(payloadBytes);
			expect(disk.surfaces.artifacts.reclaimable).toBe(6);
			expect(reasonById(disk, "artifacts").get("worked-session/.artifact-id-7")).toBe(
				"keep:artifact_id_high_water_mark",
			);
			expect(disk.surfaces.artifacts.reclaimable_bytes).toBe(payloadBytes);

			// The sessions surface still keeps this session, which is why nothing
			// used to reclaim these bytes.
			expect(reasonById(disk, "sessions").get("worked-session")).toBe("keep:newer_than_max_age(30d)");

			const text = await runGjcGcCommand(["--disk"], fixture.root, fixture.env, [], policy());
			expect(text.stdout).toContain("Session tool artifacts");
			expect(text.stdout).toContain("family *.bash.log count=2 (300 B)");
			expect(text.stdout).toContain("family .artifact-id-* count=1 (0 B)");
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("--prune removes artifacts and reports what it removed", async () => {
		const fixture = await makeTestRoot();
		try {
			const transcript = await writeSession(fixture, "repo-a", "worked-session", { ageDays: 10 });
			await writeSession(fixture, "repo-a", "newest-session", { ageDays: 0 });
			const directory = await writeArtifacts(fixture, "repo-a", "worked-session", payload, 10);

			const dry = requireDisk(await runDisk(fixture, ["--disk", "--json"]));
			const disk = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"]));

			expect(disk.surfaces.artifacts.reclaimed).toBe(dry.surfaces.artifacts.reclaimable);
			expect(disk.surfaces.artifacts.reclaimed_bytes).toBe(dry.surfaces.artifacts.reclaimable_bytes);
			expect(disk.surfaces.artifacts.reclaimed_bytes).toBe(payloadBytes);
			expect(disk.surfaces.artifacts.failed).toBe(0);
			expect(reasonById(disk, "artifacts").get("worked-session/2.bash.log")).toBe(
				"reclaimed:unreferenced_by_any_live_session",
			);
			expect(reasonById(disk, "artifacts").get("worked-session/.artifact-id-7")).toBe(
				"keep:artifact_id_high_water_mark",
			);
			expect(disk.totals.reclaimed_bytes).toBeGreaterThanOrEqual(payloadBytes);

			expect(await fsp.readdir(directory)).toEqual([".artifact-id-7"]);
			// The transcript itself is user-visible history and is not artifact bytes.
			expect(await Bun.file(transcript).exists()).toBe(true);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("keeps a claim and the highest claimless payload across gc for a reopened manager", async () => {
		const fixture = await makeTestRoot();
		try {
			await writeSession(fixture, "repo-a", "first", { ageDays: 10 });
			await writeSession(fixture, "repo-a", "second", { ageDays: 10 });
			await writeSession(fixture, "repo-a", "newest", { ageDays: 0 });
			const first = await writeArtifacts(
				fixture,
				"repo-a",
				"first",
				{
					".artifact-id-9": "",
					".artifact-id-10": "",
					"10.bash.log": "old",
				},
				10,
			);
			const second = await writeArtifacts(
				fixture,
				"repo-a",
				"second",
				{
					".artifact-id-0": "",
					"20.bash.log": "claimless",
				},
				10,
			);

			const dry = requireDisk(await runDisk(fixture, ["--disk", "--json"]));
			const disk = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"]));
			for (const report of [dry, disk]) {
				const reasons = reasonById(report, "artifacts");
				expect(reasons.get("first/.artifact-id-10")).toBe("keep:artifact_id_high_water_mark");
				expect(reasons.get("second/.artifact-id-0")).toBe("keep:artifact_id_high_water_mark");
				expect(reasons.get("second/20.bash.log")).toBe("keep:artifact_id_high_water_mark");
				expect(report.surfaces.artifacts.families).toContainEqual({ family: ".artifact-id-*", count: 3, bytes: 0 });
				expect(report.surfaces.artifacts.families).toContainEqual({
					family: "*.bash.log",
					count: 2,
					bytes: "old".length + "claimless".length,
				});
			}
			expect(reasonById(dry, "artifacts").get("first/.artifact-id-9")).toBe(
				"would_reclaim:unreferenced_by_any_live_session",
			);
			expect(reasonById(dry, "artifacts").get("first/10.bash.log")).toBe(
				"would_reclaim:unreferenced_by_any_live_session",
			);
			expect(reasonById(disk, "artifacts").get("first/.artifact-id-9")).toBe(
				"reclaimed:unreferenced_by_any_live_session",
			);
			expect(reasonById(disk, "artifacts").get("first/10.bash.log")).toBe(
				"reclaimed:unreferenced_by_any_live_session",
			);
			const reclaimedBytes = "old".length;
			const keptBytes = "claimless".length;
			expect(dry.surfaces.artifacts.scanned).toBe(5);
			expect(dry.surfaces.artifacts.scanned_bytes).toBe(reclaimedBytes + keptBytes);
			expect(dry.surfaces.artifacts.reclaimable).toBe(2);
			expect(dry.surfaces.artifacts.reclaimable_bytes).toBe(reclaimedBytes);
			expect(dry.surfaces.artifacts.kept).toBe(3);
			expect(dry.surfaces.artifacts.kept_bytes).toBe(keptBytes);
			expect(disk.surfaces.artifacts.reclaimed).toBe(dry.surfaces.artifacts.reclaimable);
			expect(disk.surfaces.artifacts.reclaimed_bytes).toBe(dry.surfaces.artifacts.reclaimable_bytes);
			expect(disk.surfaces.artifacts.reclaimed_bytes).toBe(reclaimedBytes);
			expect(disk.surfaces.artifacts.failed).toBe(0);
			expect(disk.surfaces.artifacts.kept).toBe(3);
			expect(disk.surfaces.artifacts.kept_bytes).toBe(keptBytes);
			expect(await fsp.readdir(first)).toEqual([".artifact-id-10"]);
			expect((await fsp.readdir(second)).sort()).toEqual([".artifact-id-0", "20.bash.log"]);
			expect(await Bun.file(path.join(second, "20.bash.log")).text()).toBe("claimless");
			expect(await new ArtifactManager(first).save("new", "bash")).toBe("11");
			const reopened = new ArtifactManager(second);
			expect(await reopened.save("new", "bash")).toBe("21");
			expect(await reopened.readRange("21")).toBe("new");
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("keeps ambiguous, out-of-range and claimless ID evidence across legacy artifact names", async () => {
		const fixture = await makeTestRoot();
		try {
			await writeSession(fixture, "repo-a", "mixed", { ageDays: 10 });
			await writeSession(fixture, "repo-a", "duplicate-payloads", { ageDays: 10 });
			await writeSession(fixture, "repo-a", "leading-zero-claim", { ageDays: 10 });
			await writeSession(fixture, "repo-a", "out-of-range", { ageDays: 10 });
			await writeSession(fixture, "repo-a", "superseded", { ageDays: 10 });
			await writeSession(fixture, "repo-a", "newest", { ageDays: 0 });
			const mixed = await writeArtifacts(
				fixture,
				"repo-a",
				"mixed",
				{
					"3.bash.log": "3b",
					"5.edit.log": "5e",
					"07.tool-output.9f2a.output": "7o",
					"07.tool-output.9f2a.output.meta.json": "7m",
					"99.tool-output.9f2a.output.meta.json": "9m",
				},
				10,
			);
			const duplicatePayloads = await writeArtifacts(
				fixture,
				"repo-a",
				"duplicate-payloads",
				{
					"9.bash.log": "9b",
					"9.edit.log": "9e",
					"7.txt": "separate spelling",
					"07.bash.log": "7b",
					"07.edit.log": "7e",
				},
				10,
			);
			const leadingZeroClaim = await writeArtifacts(
				fixture,
				"repo-a",
				"leading-zero-claim",
				{
					".artifact-id-007": "",
					"7.bash.log": "7b",
				},
				10,
			);
			const outOfRange = await writeArtifacts(
				fixture,
				"repo-a",
				"out-of-range",
				{
					".artifact-id-9007199254740992": "",
					"9007199254740992.bash.log": "big",
					"9007199254740992.edit.log": "peer",
				},
				10,
			);
			const superseded = await writeArtifacts(
				fixture,
				"repo-a",
				"superseded",
				{
					".artifact-id-30": "",
					"20.bash.log": "old",
				},
				10,
			);

			const dry = requireDisk(await runDisk(fixture, ["--disk", "--json"]));
			const disk = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"]));
			for (const report of [dry, disk]) {
				const reasons = reasonById(report, "artifacts");
				expect(reasons.get("mixed/07.tool-output.9f2a.output")).toBe("keep:artifact_id_high_water_mark");
				expect(reasons.get("duplicate-payloads/9.bash.log")).toBe("keep:artifact_id_ambiguous");
				expect(reasons.get("duplicate-payloads/9.edit.log")).toBe("keep:artifact_id_ambiguous");
				expect(reasons.get("duplicate-payloads/07.bash.log")).toBe("keep:artifact_id_ambiguous");
				expect(reasons.get("duplicate-payloads/07.edit.log")).toBe("keep:artifact_id_ambiguous");
				expect(reasons.get("leading-zero-claim/.artifact-id-007")).toBe("keep:artifact_id_high_water_mark");
				expect(reasons.get("out-of-range/.artifact-id-9007199254740992")).toBe("keep:artifact_id_out_of_range");
				expect(reasons.get("out-of-range/9007199254740992.bash.log")).toBe("keep:artifact_id_out_of_range");
				expect(reasons.get("out-of-range/9007199254740992.edit.log")).toBe("keep:artifact_id_out_of_range");
				expect(reasons.get("superseded/.artifact-id-30")).toBe("keep:artifact_id_high_water_mark");
			}
			const reclaimable = [
				"duplicate-payloads/7.txt",
				"mixed/3.bash.log",
				"mixed/5.edit.log",
				"mixed/07.tool-output.9f2a.output.meta.json",
				"mixed/99.tool-output.9f2a.output.meta.json",
				"leading-zero-claim/7.bash.log",
				"superseded/20.bash.log",
			];
			for (const id of reclaimable) {
				expect(reasonById(dry, "artifacts").get(id)).toBe("would_reclaim:unreferenced_by_any_live_session");
				expect(reasonById(disk, "artifacts").get(id)).toBe("reclaimed:unreferenced_by_any_live_session");
			}
			expect(await fsp.readdir(mixed)).toEqual(["07.tool-output.9f2a.output"]);
			expect((await fsp.readdir(duplicatePayloads)).sort()).toEqual([
				"07.bash.log",
				"07.edit.log",
				"9.bash.log",
				"9.edit.log",
			]);
			expect(await fsp.readdir(leadingZeroClaim)).toEqual([".artifact-id-007"]);
			expect((await fsp.readdir(outOfRange)).sort()).toEqual([
				".artifact-id-9007199254740992",
				"9007199254740992.bash.log",
				"9007199254740992.edit.log",
			]);
			expect(await fsp.readdir(superseded)).toEqual([".artifact-id-30"]);
			expect(await new ArtifactManager(mixed).save("new", "bash")).toBe("8");
			await expect(new ArtifactManager(duplicatePayloads).readRange("9")).rejects.toThrow("ambiguous id");
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("refuses a capped artifact directory before removing any member", async () => {
		const fixture = await makeTestRoot();
		try {
			await writeSession(fixture, "repo-a", "worked-session", { ageDays: 10 });
			await writeSession(fixture, "repo-a", "newest-session", { ageDays: 0 });
			const directory = await writeArtifacts(fixture, "repo-a", "worked-session", payload, 10);
			const realReaddir = fsp.readdir as unknown as (
				dir: PathLike,
				options?: { withFileTypes?: true },
			) => Promise<Array<string | Dirent>>;
			const spy = spyOn(fsp, "readdir");
			try {
				spy.mockImplementation((async (dir: PathLike, options?: { withFileTypes?: true }) => {
					const entries = await realReaddir(dir, options);
					if (options?.withFileTypes && path.resolve(String(dir)) === directory) {
						// The session size pass also sees this listing. Fill with skipped
						// symlinks, not 200,000 duplicate lstat calls on the same payload.
						const skipped = { name: "skipped", isSymbolicLink: () => true } as Dirent;
						return entries.concat(Array<Dirent>(200_001 - entries.length).fill(skipped));
					}
					return entries;
				}) as unknown as typeof fsp.readdir);
				const disk = await collectGcDiskReport({
					agentDir: fixture.agentDir,
					env: fixture.env,
					policy: policy(),
					prune: true,
				});
				expect(disk.errors).toContainEqual({
					surface: "artifacts",
					scope: directory,
					message: "artifact_walk_capped",
				});
				expect(disk.surfaces.artifacts.reclaimed).toBe(0);
			} finally {
				spy.mockRestore();
			}
			expect((await fsp.readdir(directory)).sort()).toEqual(Object.keys(payload).sort());
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("--prune skips and reports an entry it cannot verify as an artifact file", async () => {
		const fixture = await makeTestRoot();
		try {
			await writeSession(fixture, "repo-a", "worked-session", { ageDays: 10 });
			await writeSession(fixture, "repo-a", "newest-session", { ageDays: 0 });
			const directory = await writeArtifacts(fixture, "repo-a", "worked-session", payload, 10);

			// A symlink out of the managed scope is the exact way a cleanup could
			// turn into data loss, and a subdirectory is state the walk did not write.
			const outside = path.join(fixture.root, "outside");
			await fsp.mkdir(outside, { recursive: true });
			const userData = path.join(outside, "user-data.txt");
			await Bun.write(userData, "not gc's to delete");
			await fsp.symlink(userData, path.join(directory, "8.bash.log"));
			await fsp.symlink(userData, path.join(directory, ".artifact-id-99"));
			await fsp.mkdir(path.join(directory, "nested"), { recursive: true });
			await Bun.write(path.join(directory, "nested", "inner.bin"), "keep me");

			const disk = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"]));
			const reasons = reasonById(disk, "artifacts");

			expect(reasons.get("worked-session/8.bash.log")).toBe("keep:unverified_entry: symlink");
			expect(reasons.get("worked-session/nested")).toBe("keep:unverified_entry: not_a_regular_file");
			expect(reasons.get("worked-session/.artifact-id-99")).toBe("keep:unverified_entry: symlink");
			expect(reasons.get("worked-session/.artifact-id-7")).toBe("keep:artifact_id_high_water_mark");
			for (const name of ["8.bash.log", ".artifact-id-99", "nested"]) {
				const record = disk.surfaces.artifacts.records.find(entry => entry.id === `worked-session/${name}`);
				expect(record?.withheld).toBe(true);
				expect(record?.bytes).toBe(0);
			}

			// Skipped, not followed and not removed.
			expect(await Bun.file(userData).exists()).toBe(true);
			expect((await fsp.lstat(path.join(directory, "8.bash.log"))).isSymbolicLink()).toBe(true);
			expect(await Bun.file(path.join(directory, "nested", "inner.bin")).exists()).toBe(true);
			// A skipped entry never suppresses the verifiable ones.
			expect(disk.surfaces.artifacts.reclaimed_bytes).toBe(payloadBytes);
			for (const record of disk.surfaces.artifacts.records) {
				expect(record.path.startsWith(`${fixture.sessionsRoot}${path.sep}`)).toBe(true);
			}
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("never removes artifacts of a session a live surface still references", async () => {
		const fixture = await makeTestRoot();
		try {
			await writeSession(fixture, "repo-a", "leased-session", { ageDays: 10 });
			await writeSession(fixture, "repo-a", "newest-session", { ageDays: 0 });
			const directory = await writeArtifacts(fixture, "repo-a", "leased-session", payload, 10);
			await writeHarnessRegistry(fixture, "leased-session");

			const disk = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"]));

			expect(reasonById(disk, "artifacts").get("leased-session/2.bash.log")).toBe("keep:referenced_by_live_surface");
			expect(disk.surfaces.artifacts.reclaimed).toBe(0);
			expect(disk.surfaces.artifacts.kept_bytes).toBe(payloadBytes);
			expect((await fsp.readdir(directory)).sort()).toEqual(Object.keys(payload).sort());
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});
	test("keeps an older directly resumed CLI session's artifacts while idle artifacts still reclaim", async () => {
		const fixture = await makeTestRoot();
		try {
			await writeSession(fixture, "repo-a", "older-resumed-session", { ageDays: 10 });
			await writeSession(fixture, "repo-a", "idle-session", { ageDays: 10 });
			await writeSession(fixture, "repo-a", "newest-session", { ageDays: 0 });
			const liveDirectory = await writeArtifacts(fixture, "repo-a", "older-resumed-session", payload, 10);
			const idleDirectory = await writeArtifacts(fixture, "repo-a", "idle-session", payload, 10);
			await registerDirectCliSession(fixture, "older-resumed-session");

			const disk = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"]));

			expect(reasonById(disk, "artifacts").get("older-resumed-session/2.bash.log")).toBe(
				"keep:referenced_by_live_surface",
			);
			expect((await fsp.readdir(liveDirectory)).sort()).toEqual(Object.keys(payload).sort());
			expect(disk.surfaces.artifacts.reclaimed_bytes).toBe(payloadBytes);
			expect(await fsp.readdir(idleDirectory)).toEqual([".artifact-id-7"]);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("keeps artifacts a session may still be writing, and its resume target", async () => {
		const fixture = await makeTestRoot();
		try {
			await writeSession(fixture, "repo-a", "worked-session", { ageDays: 10 });
			await writeSession(fixture, "repo-a", "newest-session", { ageDays: 0 });
			// Freshly written: an open log of a session gc cannot prove is idle.
			await writeArtifacts(fixture, "repo-a", "worked-session", { "9.bash.log": "still writing" }, 0);
			await writeArtifacts(fixture, "repo-a", "newest-session", { "1.bash.log": "resume target" }, 10);

			const disk = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"]));
			const reasons = reasonById(disk, "artifacts");

			expect(reasons.get("worked-session/9.bash.log")).toBe("keep:within_write_grace_window");
			expect(reasons.get("newest-session/1.bash.log")).toBe("keep:most_recent_resumable_session");
			expect(disk.surfaces.artifacts.reclaimed).toBe(0);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("reclaims nothing and names the reason when the live-surface scan is incomplete", async () => {
		const fixture = await makeTestRoot();
		const localRoots = getLocalRootsDir(fixture.agentDir);
		try {
			await writeSession(fixture, "repo-a", "worked-session", { ageDays: 10 });
			await writeSession(fixture, "repo-a", "newest-session", { ageDays: 0 });
			const directory = await writeArtifacts(fixture, "repo-a", "worked-session", payload, 10);
			// An unreadable `local://` root parent means gc cannot enumerate every
			// live session, so it may not prove any session is idle.
			await fsp.mkdir(localRoots, { recursive: true });
			await fsp.chmod(localRoots, 0o000);

			const disk = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"]));
			await fsp.chmod(localRoots, 0o700);

			expect(reasonById(disk, "artifacts").get("worked-session/2.bash.log")).toBe(
				"keep:reference_scan_incomplete: local_root_parent_unreadable",
			);
			expect(disk.surfaces.artifacts.declined).toEqual({
				reason: "reference_scan_incomplete: local_root_parent_unreadable",
				withheld: 7,
				withheld_bytes: payloadBytes,
			});
			expect(disk.surfaces.artifacts.reclaimed).toBe(0);
			expect((await fsp.readdir(directory)).sort()).toEqual(Object.keys(payload).sort());
		} finally {
			await fsp.chmod(localRoots, 0o700).catch(() => {});
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("leaves the sessions, blobs, natives and backups surfaces reporting as before", async () => {
		const fixture = await makeTestRoot();
		try {
			await writeSession(fixture, "repo-a", "worked-session", { ageDays: 10 });
			await writeSession(fixture, "repo-a", "newest-session", { ageDays: 0 });
			await writeArtifacts(fixture, "repo-a", "worked-session", payload, 10);
			await writeBlob(fixture, "unreferenced blob payload", 5);
			await writeNativesVersion(fixture, "0.0.1");

			const disk = requireDisk(await runDisk(fixture, ["--disk", "--json"], { natives_keep_versions: 0 }));

			// Only the artifacts surface carries a family rollup.
			for (const surface of ["sessions", "blobs", "natives", "backups"] as const) {
				expect(disk.surfaces[surface].families).toBeUndefined();
			}
			// Session bytes still include the artifact tree they would take with them.
			const session = disk.surfaces.sessions.records.find(record => record.id === "worked-session");
			expect(session?.bytes).toBeGreaterThan(payloadBytes);
			// Totals stay the four legacy surfaces, so artifact bytes are not counted twice.
			expect(disk.totals.scanned_bytes).toBe(
				disk.surfaces.sessions.scanned_bytes +
					disk.surfaces.blobs.scanned_bytes +
					disk.surfaces.natives.scanned_bytes +
					disk.surfaces.backups.scanned_bytes,
			);
			expect(disk.totals.kept_bytes).toBe(
				disk.surfaces.sessions.kept_bytes +
					disk.surfaces.blobs.kept_bytes +
					disk.surfaces.natives.kept_bytes +
					disk.surfaces.backups.kept_bytes,
			);
			expect(disk.totals.reclaimable_bytes).toBe(
				disk.surfaces.sessions.reclaimable_bytes +
					disk.surfaces.blobs.reclaimable_bytes +
					disk.surfaces.artifacts.reclaimable_bytes +
					disk.surfaces.natives.reclaimable_bytes +
					disk.surfaces.backups.reclaimable_bytes,
			);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});
});

describe("gjc gc --disk host-stored transcript blob liveness", () => {
	test("keeps a blob referenced only by a configured host-store transcript", async () => {
		const fixture = await makeTestRoot();
		const envNames = [HOST_SESSION_STORAGE_MODULE_ENV, "GJC_TEST_VAULT_DIR", "GJC_TEST_VAULT_LOGICAL_ROOT"] as const;
		const previous = Object.fromEntries(envNames.map(name => [name, process.env[name]]));
		try {
			const vault = path.join(fixture.root, "vault");
			const vaultModule = path.join(import.meta.dir, "fixtures", "host-session-vault-module.ts");
			await fsp.mkdir(vault, { recursive: true });
			process.env.GJC_TEST_VAULT_DIR = vault;
			process.env.GJC_TEST_VAULT_LOGICAL_ROOT = fixture.sessionsRoot;
			resetHostSessionStorageForTests();
			fixture.env[HOST_SESSION_STORAGE_MODULE_ENV] = vaultModule;
			const hash = await writeBlob(fixture, "host-transcript payload", 5);
			const transcript = [
				JSON.stringify({ type: "session", version: 3, id: "hosted-1", cwd: fixture.root }),
				JSON.stringify({ type: "message", role: "user", content: `blob:sha256:${hash}` }),
			].join("\n");
			await fsp.writeFile(path.join(vault, "hosted-1.jsonl"), `${transcript}\n`);
			const report = await runDisk(fixture, ["--disk", "--prune", "--json"]);
			const disk = requireDisk(report);
			expect(reasonById(disk, "blobs").get(hash)).toBe("keep:referenced_by_surviving_session");
			expect(await Bun.file(path.join(fixture.blobsDir, hash)).exists()).toBe(true);
		} finally {
			for (const name of envNames) {
				const value = previous[name];
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
			resetHostSessionStorageForTests();
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("withholds blob prune when the index records host-bound sessions the gc process cannot read", async () => {
		const fixture = await makeTestRoot();
		try {
			const hash = await writeBlob(fixture, "unreadable host-store payload", 5);
			const index = new SessionIndex(fixture.agentDir);
			await index.append({
				type: "host_registered",
				sessionId: "hosted-indexed",
				locator: { cwd: fixture.root, worktreeRoot: null, stateRoot: fixture.agentDir },
				endpointGeneration: 0,
				pid: process.pid,
				hostStorageModule: path.join(fixture.root, "host-store.mjs"),
			});
			const report = await runDisk(fixture, ["--disk", "--prune", "--json"]);
			const disk = requireDisk(report);
			expect(reasonById(disk, "blobs").get(hash)).toBe(
				"keep:withheld_evidence_incomplete: host_store_references_unavailable",
			);
			expect(await Bun.file(path.join(fixture.blobsDir, hash)).exists()).toBe(true);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});
});

describe("liveness axis is unchanged without --disk", () => {
	test("no disk section is produced and the dry-run report is byte-identical", async () => {
		const fixture = await makeTestRoot();
		try {
			await writeSession(fixture, "repo-a", "stale-session", { ageDays: 900 });
			await writeBlob(fixture, "orphan", 30);

			const before = await snapshotTree(fixture.root);
			const result = await runGjcGcCommand(["--json"], fixture.root, fixture.env, []);
			const report = JSON.parse(result.stdout) as GcReport;

			expect(report.disk).toBeUndefined();
			expect(result.status).toBe(0);
			expect(await snapshotTree(fixture.root)).toEqual(before);

			// Even an explicit prune leaves every byte in place without --disk.
			const pruned = await runGjcGcCommand(["--prune", "--json"], fixture.root, fixture.env, []);
			expect((JSON.parse(pruned.stdout) as GcReport).disk).toBeUndefined();
			expect(await snapshotTree(fixture.root)).toEqual(before);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("exit-code policy for the liveness stores is untouched", async () => {
		const fixture = await makeTestRoot();
		try {
			const record: GcRecord = {
				store: "file_locks",
				id: "lock",
				status: "dead",
				stale: true,
				removable: true,
				action: "none",
				reason: "owner pid is dead",
			};
			const failing = fakeAdapter("file_locks", [record], async () => ({ removed: false, error: "EACCES" }));

			const withoutDisk = await runGjcGcCommand(["--prune", "--json"], fixture.root, fixture.env, [failing]);
			expect(withoutDisk.status).toBe(1);
			expect((JSON.parse(withoutDisk.stdout) as GcReport).counts.failed).toBe(1);

			// The disk axis must not mask or change that outcome.
			const withDisk = await runGjcGcCommand(
				["--prune", "--disk", "--json"],
				fixture.root,
				fixture.env,
				[failing],
				policy(),
			);
			expect(withDisk.status).toBe(1);
			expect((JSON.parse(withDisk.stdout) as GcReport).counts.failed).toBe(1);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("--disk is rejected as an unknown flag nowhere and never implies --prune", async () => {
		const fixture = await makeTestRoot();
		try {
			const stale = await writeSession(fixture, "repo-a", "stale-session", { ageDays: 900 });
			await writeSession(fixture, "repo-a", "recent-session", { ageDays: 1 });

			const result = await runGjcGcCommand(["--disk", "--json"], fixture.root, fixture.env, [], policy());
			expect(result.status).toBe(0);
			expect(await Bun.file(stale).exists()).toBe(true);

			const explicitDryRun = await runGjcGcCommand(
				["--disk", "--prune", "--dry-run", "--json"],
				fixture.root,
				fixture.env,
				[],
				policy(),
			);
			expect(requireDisk(JSON.parse(explicitDryRun.stdout) as GcReport).dry_run).toBe(true);
			expect(await Bun.file(stale).exists()).toBe(true);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});
});

describe("gc disk policy defaults", () => {
	test("mirror the gc.* settings schema", () => {
		expect(GC_DISK_POLICY_DEFAULTS).toEqual({
			sessions_max_age_days: getDefault("gc.sessions.maxAgeDays"),
			sessions_max_total_bytes: getDefault("gc.sessions.maxTotalBytes"),
			natives_keep_versions: getDefault("gc.natives.keepVersions"),
			backups_max_age_days: getDefault("gc.backups.maxAgeDays"),
		});
		expect(GC_DISK_POLICY_DEFAULTS).toEqual({
			sessions_max_age_days: 60,
			sessions_max_total_bytes: 0,
			natives_keep_versions: 2,
			backups_max_age_days: 30,
		});
	});

	test("overrides replace only the knobs they supply", () => {
		expect(resolveGcDiskPolicy({ natives_keep_versions: 5 })).toEqual({
			...GC_DISK_POLICY_DEFAULTS,
			natives_keep_versions: 5,
		});
		expect(resolveGcDiskPolicy()).toEqual(GC_DISK_POLICY_DEFAULTS);
	});
});

describe("empty artifact removal roots", () => {
	const gcName = (index: number) =>
		`.gjc-delete-gc-00000000-0000-0000-0000-${index.toString(16).padStart(12, "0")}-artifacts.removing`;
	const managedName = `.gjc-delete-${"a".repeat(64)}-artifacts-1.removing`;

	test("reports and prunes all 72 empty roots even without surviving transcripts", async () => {
		const fixture = await makeTestRoot();
		try {
			const project = path.join(fixture.sessionsRoot, "deleted-project");
			const names = [...Array.from({ length: 71 }, (_, index) => gcName(index)), managedName];
			for (const name of names) await fsp.mkdir(path.join(project, name), { recursive: true });
			const nonEmpty = path.join(project, gcName(100));
			await Bun.write(path.join(nonEmpty, "payload"), "retain me");
			const symlink = path.join(project, gcName(101));
			await fsp.symlink(nonEmpty, symlink);
			const ignored = [
				".gjc-delete-test-artifacts-1.removing",
				".gjc-delete-gc-invalid-artifacts.removing",
				`${managedName}.extra`,
				managedName.replace("-1.removing", ".removing"),
				managedName.replace("-1.removing", "-0.removing"),
				`${gcName(0).slice(0, -".removing".length)}-1.removing`,
			];
			for (const name of ignored) await fsp.mkdir(path.join(project, name));
			const fileReceipt = path.join(
				project,
				".gjc-delete-session-state-lock-00000000-0000-0000-0000-000000000000.json",
			);
			await Bun.write(fileReceipt, "");

			const dry = requireDisk(await runDisk(fixture, ["--disk", "--json"])).surfaces.artifacts;
			expect(dry.records).toHaveLength(74);
			expect(dry.records.filter(record => record.reason === "empty_artifact_removal_root")).toHaveLength(72);
			expect(dry.records.every(record => record.action === "keep")).toBe(true);
			expect(dry.records.find(record => record.path === nonEmpty)).toMatchObject({
				withheld: true,
				reason: "non_empty",
			});
			expect(dry.records.find(record => record.path === symlink)).toMatchObject({
				withheld: true,
				reason: "symlink",
			});
			for (const name of names) expect((await fsp.lstat(path.join(project, name))).isDirectory()).toBe(true);

			const pruned = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"])).surfaces.artifacts;
			expect(pruned.records.filter(record => record.action === "reclaimed")).toHaveLength(72);
			expect(pruned.records.filter(record => record.withheld)).toHaveLength(2);
			expect(await fsp.readdir(project)).toEqual(
				expect.arrayContaining([...ignored, gcName(100), gcName(101), path.basename(fileReceipt)]),
			);
			expect((await fsp.readdir(project)).length).toBe(ignored.length + 3);
			expect(await Bun.file(path.join(nonEmpty, "payload")).text()).toBe("retain me");
			expect((await fsp.lstat(symlink)).isSymbolicLink()).toBe(true);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("empty-delete receipts share directory summaries and fail closed on a late writer", async () => {
		const fixture = await makeTestRoot();
		try {
			const target = path.join(fixture.root, gcName(0));
			await fsp.mkdir(target);
			const dry = await runEmptyDeleteGc({ roots: [fixture.root], prune: false });
			expect(dry.would_remove).toBe(1);
			expect(dry.records[0]).toMatchObject({ observationOnly: true, reason: "empty_artifact_removal_root" });
			const raced = await runEmptyDeleteGc(
				{ roots: [fixture.root], prune: true },
				{
					rmdir: async directory => {
						await Bun.write(path.join(directory, "late"), "new payload");
						await fsp.rmdir(directory);
					},
				},
			);
			expect(raced.removed).toBe(0);
			expect(raced.kept).toBe(1);
			expect(raced.errors).toHaveLength(1);
			expect(raced.records[0].reason).toStartWith("entry_remove_failed:");
			expect(await Bun.file(path.join(target, "late")).text()).toBe("new payload");
			await fsp.unlink(path.join(target, "late"));
			const pruned = await runEmptyDeleteGc({ roots: [fixture.root], prune: true });
			expect(pruned.removed).toBe(1);
			expect(pruned.errors).toEqual([]);
			expect(await fsp.readdir(fixture.root)).not.toContain(gcName(0));
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("revalidates collected directory and parent identities before pruning", async () => {
		const fixture = await makeTestRoot();
		try {
			const target = path.join(fixture.root, managedName);
			await fsp.mkdir(target);
			const report = await runEmptyDeleteGc(
				{ roots: [fixture.root], prune: true },
				{
					collect: async root => {
						const records = await collectEmptyDeleteReceipts(root);
						await fsp.rename(target, `${target}.old`);
						await fsp.mkdir(target);
						return records;
					},
				},
			);
			expect(report.removed).toBe(0);
			expect(report.records[0]).toMatchObject({ action: "kept", reason: "identity_drift" });
			expect((await fsp.lstat(target)).isDirectory()).toBe(true);
			expect((await fsp.lstat(`${target}.old`)).isDirectory()).toBe(true);
		} finally {
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});

	test("disk prune withholds rmdir failures instead of throwing", async () => {
		const fixture = await makeTestRoot();
		const target = path.join(fixture.sessionsRoot, "project", gcName(0));
		await fsp.mkdir(target, { recursive: true });
		const original = fsp.rmdir;
		const removal = spyOn(fsp, "rmdir").mockImplementation(async directory => {
			if (directory === target) await Bun.write(path.join(target, "late"), "late data");
			return original(directory);
		});
		try {
			const disk = requireDisk(await runDisk(fixture, ["--disk", "--prune", "--json"]));
			expect(disk.surfaces.artifacts.records[0]).toMatchObject({ action: "reclaim_failed", withheld: true });
			expect(disk.surfaces.artifacts.records[0].reason).toStartWith("entry_remove_failed:");
			expect(await Bun.file(path.join(target, "late")).text()).toBe("late data");
		} finally {
			removal.mockRestore();
			await fsp.rm(fixture.root, { recursive: true, force: true });
		}
	});
});
