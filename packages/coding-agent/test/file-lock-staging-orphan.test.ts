import { afterEach, expect, test, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as syncFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type NativeExactUnlinkResult, snapshotDirectoryTree } from "@gajae-code/natives";
import {
	FileLockTestHooks,
	fileLockStagingOwnerPid,
	inspectFileLockStagingDir,
	processStartTime,
	reapOrphanedLockStagingDirs,
	withFileLock,
} from "../src/config/file-lock";
import { collectFileLocksForGc, fileLocksGcAdapter } from "../src/config/file-lock-gc";
import type { GcContext } from "../src/gjc-runtime/gc-runtime";

const DEAD_PID = 525252;
const LOCAL_HOST_ID = "staging-orphan-local-host";
const UNVERIFIED_STAGING_GRACE_MS = 60_000;
const roots: string[] = [];
const uuid = "12345678-1234-1234-1234-123456789abc";
afterEach(async () => {
	vi.restoreAllMocks();
	FileLockTestHooks.nativeQuarantineBindings = undefined;
	FileLockTestHooks.stagingIdentityEvidence = undefined;
	FileLockTestHooks.processIncarnation = undefined;
	FileLockTestHooks.afterStagingInfoWrite = undefined;
	FileLockTestHooks.beforeRemovalOwnerPublish = undefined;
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
async function fixture(
	pid = DEAD_PID,
	info: object | null = { pid, timestamp: 1 },
	startTime = pid === process.pid ? (processStartTime(pid) ?? "unknown") : "fixture-start-time",
	ownerHostId?: string,
) {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "staging-orphan-"));
	roots.push(root);
	const file = path.join(root, "index.jsonl");
	const encodedStartTime = `s${crypto.createHash("sha256").update(startTime, "utf8").digest("base64url").slice(0, 16)}`;
	const stagingHostIdentity = ownerHostId
		? `h${crypto.createHash("sha256").update(ownerHostId, "utf8").digest("base64url").slice(0, 16)}.`
		: "";
	const staging = `${file}.lock.pending.${pid}.${stagingHostIdentity}${encodedStartTime}.1234567890123456`;
	await fs.mkdir(staging);
	if (info) await Bun.write(path.join(staging, "info"), JSON.stringify(info));
	return { root, file, staging };
}
async function ageStaging(staging: string) {
	const old = new Date(Date.now() - UNVERIFIED_STAGING_GRACE_MS - 1);
	const infoPath = path.join(staging, "info");
	if (await Bun.file(infoPath).exists()) await fs.utimes(infoPath, old, old);
	await fs.utimes(staging, old, old);
}
function deadPid() {
	vi.spyOn(process, "kill").mockImplementation(pid => {
		if (pid === DEAD_PID) throw Object.assign(new Error("dead"), { code: "ESRCH" });
		return true;
	});
}
function context(root: string): GcContext {
	return { cwd: root, env: {}, force: false, probe: () => ({ status: "dead" }) };
}
async function legacyFixture(kind: "missing" | "empty" = "missing", suffix = "", hostId?: string) {
	const base = await fixture(DEAD_PID, null);
	await fs.rm(base.staging, { recursive: true });
	const hostIdentity =
		hostId === undefined
			? ""
			: `h${crypto.createHash("sha256").update(hostId, "utf8").digest("base64url").slice(0, 16)}.`;
	const staging = `${base.file}.lock.pending.${DEAD_PID}.${hostIdentity}${uuid}${suffix}`;
	await fs.mkdir(staging);
	if (kind === "empty") await fs.writeFile(path.join(staging, "info"), "");
	return { ...base, staging };
}
async function writeStagingRemovalRecord(
	transitionPath: string,
	owner: { pid: number; timestamp: number; owner_host_id?: string },
	rootOverride?: { rootDev?: string; rootIno?: string },
) {
	const stat = await fs.lstat(transitionPath, { bigint: true });
	await Bun.write(
		`${transitionPath}.owner`,
		JSON.stringify({
			owner,
			rootDev: rootOverride?.rootDev ?? stat.dev.toString(),
			rootIno: rootOverride?.rootIno ?? stat.ino.toString(),
		}),
	);
}
async function removingStagingWithDeadInfo() {
	const base = await fixture(DEAD_PID, { pid: DEAD_PID, timestamp: 1 });
	const staging = `${base.staging}.removing`;
	await fs.rename(base.staging, staging);
	return { ...base, staging };
}

test.each([true, false])("acquisition reaps dead staging (info=%s)", async hasInfo => {
	const { file, staging } = await fixture(
		DEAD_PID,
		hasInfo ? { pid: DEAD_PID, timestamp: 1, owner_host_id: LOCAL_HOST_ID } : null,
		"fixture-start-time",
		LOCAL_HOST_ID,
	);
	if (!hasInfo) await ageStaging(staging);
	deadPid();
	expect(await withFileLock(file, async () => "acquired", { ownerHostId: LOCAL_HOST_ID })).toBe("acquired");
	expect(await fs.exists(staging)).toBe(false);
});

test("GC discovers and prunes a dead staging owner with verified info", async () => {
	const { root, staging } = await fixture(DEAD_PID, { pid: DEAD_PID, timestamp: 1 });
	const ctx = context(root);
	const collected = await collectFileLocksForGc(ctx, { roots: [root] });
	expect(collected.errors).toEqual([]);
	expect(collected.records).toHaveLength(1);
	const record = collected.records[0]!;
	expect(record.status).toBe("file_lock_staging_orphan");
	expect(record.removable).toBe(true);
	expect(await fileLocksGcAdapter.prune(record, ctx)).toEqual({ removed: true });
	expect(await fs.exists(staging)).toBe(false);
});

test("GC retains old unverified staging without a local host identity", async () => {
	const { root, staging } = await fixture(DEAD_PID, null);
	await ageStaging(staging);
	const ctx = context(root);
	const collected = await collectFileLocksForGc(ctx, { roots: [root] });
	expect(collected.errors).toEqual([]);
	expect(collected.records).toHaveLength(1);
	const record = collected.records[0]!;
	expect(record.removable).toBe(false);
	expect(await fileLocksGcAdapter.prune(record, ctx)).toEqual({
		removed: false,
		skipped: "unverified_staging_directory",
	});
	expect(await fs.exists(staging)).toBe(true);
});

test("staging names carry a hashed host identity when the caller provides one", async () => {
	const { file } = await fixture();
	FileLockTestHooks.stagingIdentityEvidence = () => ({ processIncarnation: null, startTime: null });
	let stagingPath: string | undefined;
	FileLockTestHooks.afterStagingInfoWrite = path => {
		stagingPath = path;
	};
	const hostIdHash = crypto.createHash("sha256").update(LOCAL_HOST_ID, "utf8").digest("base64url").slice(0, 16);

	expect(await withFileLock(file, async () => "acquired", { ownerHostId: LOCAL_HOST_ID })).toBe("acquired");
	if (!stagingPath) throw new Error("expected staging path to be observed");
	expect(path.basename(stagingPath)).toContain(`.pending.${process.pid}.h${hostIdHash}.`);
	expect(fileLockStagingOwnerPid(path.basename(stagingPath))).toBe(process.pid);
});

test("reaps a same-host staging owner after its pid is proven dead", async () => {
	const { file, staging } = await fixture(
		DEAD_PID,
		{
			pid: DEAD_PID,
			timestamp: 1,
			owner_host_id: LOCAL_HOST_ID,
			process_incarnation: "dead-owner-incarnation",
		},
		"fixture-start-time",
		LOCAL_HOST_ID,
	);
	deadPid();

	expect(await withFileLock(file, async () => "acquired", { ownerHostId: LOCAL_HOST_ID })).toBe("acquired");
	expect(await fs.exists(staging)).toBe(false);
});

test("accepts a previous local host id when reaping staging owners", async () => {
	const previousHostId = "previous-local-host";
	const { file, staging } = await fixture(
		DEAD_PID,
		{
			pid: DEAD_PID,
			timestamp: 1,
			owner_host_id: previousHostId,
		},
		"fixture-start-time",
		previousHostId,
	);
	deadPid();

	const summary = await reapOrphanedLockStagingDirs(`${file}.lock`, {
		ownerHostId: LOCAL_HOST_ID,
		previousOwnerHostIds: [previousHostId],
	});
	expect(summary.removed).toEqual([staging]);
	expect(await fs.exists(staging)).toBe(false);
});

test("keeps foreign-host staging owners even when the local pid is dead", async () => {
	const { file, staging } = await fixture(DEAD_PID, {
		pid: DEAD_PID,
		timestamp: 1,
		owner_host_id: "different-host",
	});
	await ageStaging(staging);
	deadPid();

	const summary = await reapOrphanedLockStagingDirs(`${file}.lock`, { ownerHostId: LOCAL_HOST_ID });
	expect(summary.removed).toEqual([]);
	expect(summary.retained).toMatchObject([{ pid: DEAD_PID, reason: "host_qualified_staging_owner" }]);
	expect(await fs.exists(staging)).toBe(true);
});

test("does not age-reap unverified staging whose name identifies a foreign host", async () => {
	const { staging } = await fixture(DEAD_PID, null, "fixture-start-time", "different-host");
	await ageStaging(staging);
	const probe = vi.fn(() => "dead" as const);

	const result = await inspectFileLockStagingDir(staging, probe, true, LOCAL_HOST_ID);
	expect(result).toMatchObject({ pid: DEAD_PID, status: "unknown", removed: false });
	expect(result.reason).toBe("host_qualified_staging_owner");
	expect(probe).not.toHaveBeenCalled();
	expect(await fs.exists(staging)).toBe(true);
});

test("does not age-reap a legacy unverified staging name without host provenance", async () => {
	const { staging } = await fixture(DEAD_PID, null);
	await ageStaging(staging);
	deadPid();

	const result = await inspectFileLockStagingDir(staging, () => "dead", true, LOCAL_HOST_ID);
	expect(result).toMatchObject({ pid: DEAD_PID, status: "unknown", removed: false });
	expect(result.reason).toBe("unverified_staging_directory");
	expect(await fs.exists(staging)).toBe(true);
});

test("reaps a local staging owner when its recorded process incarnation was replaced", async () => {
	const { staging } = await fixture(
		process.pid,
		{
			pid: process.pid,
			timestamp: 1,
			owner_host_id: LOCAL_HOST_ID,
			process_incarnation: "previous-incarnation",
		},
		"previous-process-generation",
	);
	FileLockTestHooks.processIncarnation = pid => (pid === process.pid ? "current-incarnation" : null);

	const result = await inspectFileLockStagingDir(staging, () => "alive", true, LOCAL_HOST_ID);
	expect(result).toMatchObject({ pid: process.pid, status: "dead", removed: true });
	expect(await fs.exists(staging)).toBe(false);
});

test.each(["missing", "empty"] as const)("retains %s info until the unverified grace period expires", async kind => {
	const { staging } = await fixture(DEAD_PID, null, "fixture-start-time", LOCAL_HOST_ID);
	if (kind === "empty") await fs.writeFile(path.join(staging, "info"), "");
	deadPid();

	const result = await inspectFileLockStagingDir(staging, () => "dead", true, LOCAL_HOST_ID);
	expect(result).toMatchObject({ pid: DEAD_PID, status: "unknown", removed: false });
	expect(result.reason).toBe("unverified_staging_directory");
	expect(await fs.exists(staging)).toBe(true);
});

test.each(["missing", "empty"] as const)("reaps old %s info only after its owner is dead", async kind => {
	const { staging } = await fixture(DEAD_PID, null, "fixture-start-time", LOCAL_HOST_ID);
	if (kind === "empty") await fs.writeFile(path.join(staging, "info"), "");
	await ageStaging(staging);
	deadPid();

	const result = await inspectFileLockStagingDir(staging, () => "dead", true, LOCAL_HOST_ID);
	expect(result).toMatchObject({ pid: DEAD_PID, status: "dead", removed: true, reason: "removed" });
	expect(await fs.exists(staging)).toBe(false);
});

test("never reaps an old unverified staging directory owned by a live process", async () => {
	const { staging } = await fixture(process.pid, null, processStartTime(process.pid) ?? "unknown", LOCAL_HOST_ID);
	await ageStaging(staging);

	const result = await inspectFileLockStagingDir(staging, () => "alive", true, LOCAL_HOST_ID);
	expect(result).toMatchObject({ pid: process.pid, status: "alive", removed: false });
	expect(await fs.exists(staging)).toBe(true);
});

test.each([true, false])("current process staging is retained (info=%s)", async hasInfo => {
	const { staging } = await fixture(process.pid, hasInfo ? { pid: process.pid, timestamp: 1 } : null);
	const probe = vi.fn(() => "dead" as const);
	expect((await inspectFileLockStagingDir(staging, probe, true)).status).toBe("alive");
	expect(probe).not.toHaveBeenCalled();
	expect(await fs.exists(staging)).toBe(true);
});

test.each(["alive", "unknown"] as const)("unproven staging owner is skipped before snapshotting (%s)", async status => {
	const { staging } = await fixture(DEAD_PID, { pid: DEAD_PID, timestamp: 1 }, "unknown");
	const probe = vi.fn(() => status);
	const snapshot = vi.fn(() => {
		throw new Error("unproven staging owner must not be snapshotted");
	});
	FileLockTestHooks.nativeQuarantineBindings = () => ({
		snapshotDirectoryTree: snapshot,
		exactRemoveDirectoryTree: () => ({ ok: false, code: "identity_mismatch" }),
	});

	const result = await inspectFileLockStagingDir(staging, probe, true);
	expect(result).toMatchObject({ pid: DEAD_PID, status, removed: false });
	expect(probe).toHaveBeenCalledWith(DEAD_PID);
	expect(snapshot).not.toHaveBeenCalled();
	expect(await fs.exists(staging)).toBe(true);
});

test.each(["unknown", "start-time"] as const)("probes liveness for old synthetic %s staging identities", async kind => {
	const startTime = processStartTime(process.pid);
	if (!startTime) throw new Error("Expected a process start time for this regression test");
	const ownerStartTime = kind === "unknown" ? "unknown" : startTime;
	const { file, staging } = await fixture(
		process.pid,
		{
			pid: process.pid,
			timestamp: 1,
			start_time: ownerStartTime,
			start_time_format: "utc-v1",
		},
		"fixture-start-time",
	);
	const encoded = crypto
		.createHash("sha256")
		.update(`${process.pid}:${ownerStartTime}`, "utf8")
		.digest("base64url")
		.slice(0, 16);
	const syntheticStaging = `${file}.lock.pending.${process.pid}.s${encoded}.1234567890123456`;
	await fs.rename(staging, syntheticStaging);
	const probe = vi.fn(() => "alive" as const);
	const snapshot = vi.fn(() => {
		throw new Error("live synthetic staging owner must not be snapshotted");
	});
	FileLockTestHooks.nativeQuarantineBindings = () => ({
		snapshotDirectoryTree: snapshot,
		exactRemoveDirectoryTree: () => ({ ok: false, code: "identity_mismatch" }),
	});

	const result = await inspectFileLockStagingDir(syntheticStaging, probe, true);
	expect(result).toMatchObject({ pid: process.pid, status: "alive", removed: false });
	expect(probe).toHaveBeenCalledWith(process.pid);
	expect(snapshot).not.toHaveBeenCalled();
	expect(await fs.exists(syntheticStaging)).toBe(true);
});

test.each(["alive", "unknown"] as const)("legacy fallback staging retains a %s owner", async status => {
	const { file, staging } = await fixture(DEAD_PID, {
		pid: DEAD_PID,
		timestamp: 1,
		start_time: "later-known-start-time",
		start_time_format: "utc-v1",
	});
	const legacyStaging = `${file}.lock.pending.${DEAD_PID}.${uuid}`;
	await fs.rename(staging, legacyStaging);
	const probe = vi.fn(() => status);
	const snapshot = vi.fn(() => {
		throw new Error("unproven legacy owner must not be snapshotted");
	});
	FileLockTestHooks.nativeQuarantineBindings = () => ({
		snapshotDirectoryTree: snapshot,
		exactRemoveDirectoryTree: () => ({ ok: false, code: "identity_mismatch" }),
	});

	const result = await inspectFileLockStagingDir(legacyStaging, probe, true);
	expect(result).toMatchObject({ pid: DEAD_PID, status, removed: false });
	expect(probe).toHaveBeenCalledWith(DEAD_PID);
	expect(snapshot).not.toHaveBeenCalled();
	expect(await fs.exists(legacyStaging)).toBe(true);
});

test("reaps old staging after its name-encoded PID is reused", async () => {
	const { staging } = await fixture(
		process.pid,
		{ pid: process.pid, timestamp: 1, start_time: "old-process-incarnation", start_time_format: "utc-v1" },
		"old-process-incarnation",
	);
	const probe = vi.fn(() => "alive" as const);

	const result = await inspectFileLockStagingDir(staging, probe, true);
	expect(result).toMatchObject({ pid: process.pid, status: "dead", removed: true });
	expect(await fs.exists(staging)).toBe(false);
});

test("record pid is authoritative over a dead name pid", async () => {
	const { staging } = await fixture(DEAD_PID, { pid: process.pid, timestamp: 1 });
	expect((await inspectFileLockStagingDir(staging, () => "dead", true)).removed).toBe(false);
});

test.each(["alive", "unknown"] as const)("missing info retains %s owner", async status => {
	const { staging } = await fixture(DEAD_PID, null);
	expect((await inspectFileLockStagingDir(staging, () => status, true)).status).toBe(status);
	expect(await fs.exists(staging)).toBe(true);
});

test("reaper skips a hostless legacy staging name even after its PID is proven dead", async () => {
	const { file, staging } = await fixture();
	const legacyStaging = `${file}.lock.pending.${DEAD_PID}.${uuid}`;
	await fs.rename(staging, legacyStaging);
	deadPid();

	const summary = await reapOrphanedLockStagingDirs(`${file}.lock`);
	expect(summary).toEqual({ removed: [], retained: [] });
	expect(await fs.exists(legacyStaging)).toBe(true);
});

test.each([
	"alive",
	"EPERM",
	"EINVAL",
	"revived",
] as const)("hostless reaper opens info only after a dead PID probe and rechecks before removal (%s)", async kind => {
	const { file, staging } = await legacyFixture();
	const info = path.join(staging, "info");
	await fs.writeFile(info, JSON.stringify({ pid: DEAD_PID, timestamp: 1, owner_host_id: LOCAL_HOST_ID }));
	let probes = 0;
	vi.spyOn(process, "kill").mockImplementation(pid => {
		if (pid !== DEAD_PID) return true;
		probes++;
		if (kind === "revived" && probes === 1) throw Object.assign(new Error("dead"), { code: "ESRCH" });
		if (kind === "EPERM" || kind === "EINVAL") throw Object.assign(new Error(kind), { code: kind });
		return true;
	});
	const open = vi.spyOn(syncFs, "openSync");
	const read = vi.spyOn(syncFs, "readSync");
	const summary = await reapOrphanedLockStagingDirs(`${file}.lock`, { ownerHostId: LOCAL_HOST_ID });
	const revived = kind === "revived";
	expect(probes).toBe(revived ? 2 : 1);
	expect(open.mock.calls.filter(([name]) => name === info)).toHaveLength(revived ? 1 : 0);
	expect(read).toHaveBeenCalledTimes(revived ? 1 : 0);
	expect(summary.removed).toEqual([]);
	if (revived) expect(summary.retained[0]?.reason).toBe("live_staging_name_owner");
	else expect(summary.retained).toEqual([]);
	expect(await fs.exists(staging)).toBe(true);
});

test("hostless reaper skips oversized local info before opening it", async () => {
	const { file, staging } = await legacyFixture();
	const info = path.join(staging, "info");
	const owner = JSON.stringify({ pid: DEAD_PID, timestamp: 1, owner_host_id: LOCAL_HOST_ID });
	await fs.writeFile(info, owner.padEnd(1024 * 1024));
	deadPid();
	const open = vi.spyOn(syncFs, "openSync");
	expect(await reapOrphanedLockStagingDirs(`${file}.lock`, { ownerHostId: LOCAL_HOST_ID })).toEqual({
		removed: [],
		retained: [],
	});
	expect(open.mock.calls.some(([name]) => name === info)).toBe(false);
	expect(await fs.exists(staging)).toBe(true);
});

test("reaper reaps a hostless legacy staging name with a matching local owner record", async () => {
	const { file, staging } = await legacyFixture("missing");
	await Bun.write(
		path.join(staging, "info"),
		JSON.stringify({ pid: DEAD_PID, timestamp: 1, owner_host_id: LOCAL_HOST_ID }),
	);
	deadPid();

	const summary = await reapOrphanedLockStagingDirs(`${file}.lock`, { ownerHostId: LOCAL_HOST_ID });
	expect(summary.removed).toEqual([staging]);
	expect(summary.retained).toEqual([]);
	expect(await fs.exists(staging)).toBe(false);
});

test("reaper reaps a hostless legacy staging name with a previous local host owner record", async () => {
	const previousHostId = "previous-local-host";
	const { file, staging } = await legacyFixture("missing");
	await Bun.write(
		path.join(staging, "info"),
		JSON.stringify({ pid: DEAD_PID, timestamp: 1, owner_host_id: previousHostId }),
	);
	deadPid();

	const summary = await reapOrphanedLockStagingDirs(`${file}.lock`, {
		ownerHostId: LOCAL_HOST_ID,
		previousOwnerHostIds: [previousHostId],
	});
	expect(summary.removed).toEqual([staging]);
	expect(summary.retained).toEqual([]);
	expect(await fs.exists(staging)).toBe(false);
});

test("reaper skips a hostless legacy staging name with a local owner record when the caller has no host identity", async () => {
	const { file, staging } = await legacyFixture("missing");
	await Bun.write(
		path.join(staging, "info"),
		JSON.stringify({ pid: DEAD_PID, timestamp: 1, owner_host_id: LOCAL_HOST_ID }),
	);
	deadPid();

	const summary = await reapOrphanedLockStagingDirs(`${file}.lock`);
	expect(summary).toEqual({ removed: [], retained: [] });
	expect(await fs.exists(staging)).toBe(true);
});

test("rotates past a full batch of unverified hostless names even when their pids are dead", async () => {
	const { root, file, staging } = await legacyFixture("missing");
	await fs.rm(staging, { recursive: true });
	const unsubstantiatedPid = 424242;
	for (let index = 0; index < 64; index++) {
		const kind = index % 4;
		const suffix = `${index.toString(16).padStart(8, "0")}-1234-1234-1234-123456789abc`;
		const candidate = `${file}.lock.pending.${unsubstantiatedPid}.${suffix}`;
		await fs.mkdir(candidate);
		if (kind === 1) await fs.writeFile(path.join(candidate, "info"), "");
		else if (kind === 2) await Bun.write(path.join(candidate, "info"), JSON.stringify({ broken: true }));
		else if (kind === 3)
			await Bun.write(
				path.join(candidate, "info"),
				JSON.stringify({ pid: unsubstantiatedPid, timestamp: 1, owner_host_id: "different-host" }),
			);
	}
	const target = `${file}.lock.pending.${DEAD_PID}.ffffffff-1234-1234-1234-123456789abc`;
	await fs.mkdir(target);
	await Bun.write(
		path.join(target, "info"),
		JSON.stringify({ pid: DEAD_PID, timestamp: 1, owner_host_id: LOCAL_HOST_ID }),
	);
	const kill = vi.spyOn(process, "kill").mockImplementation(pid => {
		if (pid === DEAD_PID || pid === unsubstantiatedPid) throw Object.assign(new Error("dead"), { code: "ESRCH" });
		return true;
	});

	vi.spyOn(crypto, "randomInt").mockImplementation(() => 0);
	const first = await reapOrphanedLockStagingDirs(`${file}.lock`, { ownerHostId: LOCAL_HOST_ID });
	expect(first).toEqual({ removed: [], retained: [] });
	expect(kill.mock.calls.filter(([pid]) => pid === unsubstantiatedPid)).toHaveLength(64);
	expect(await fs.exists(target)).toBe(true);
	const summary = await reapOrphanedLockStagingDirs(`${file}.lock`, { ownerHostId: LOCAL_HOST_ID });
	expect(summary.removed).toEqual([target]);
	expect(summary.retained).toEqual([]);
	expect(await fs.exists(target)).toBe(false);
	expect((await fs.readdir(root)).filter(entry => entry.includes(".pending."))).toHaveLength(64);
});

test("reaps bounded staging names for long lock basenames", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "staging-orphan-long-name-"));
	roots.push(root);
	const file = path.join(root, "x".repeat(220));
	const lockPath = `${file}.lock`;
	const basenameHash = crypto.createHash("sha256").update(path.basename(lockPath)).digest("hex");
	const hostIdHash = crypto.createHash("sha256").update(LOCAL_HOST_ID, "utf8").digest("base64url").slice(0, 16);
	const staging = path.join(root, `.gjc-lock-${basenameHash}.pending.${DEAD_PID}.h${hostIdHash}.${uuid}`);
	await fs.mkdir(staging);
	await ageStaging(staging);
	deadPid();

	const summary = await reapOrphanedLockStagingDirs(lockPath, { ownerHostId: LOCAL_HOST_ID });
	expect(summary.removed).toEqual([staging]);
	expect(summary.retained).toEqual([]);
	expect(await fs.exists(staging)).toBe(false);
});

test("symlink candidate and malformed names are untouched", async () => {
	const { root, file, staging } = await fixture();
	const target = path.join(root, "target");
	await fs.rename(staging, target);
	await fs.symlink(target, staging);
	const malformed = `${file}.lock.pending.${DEAD_PID}.not-a-uuid`;
	await fs.mkdir(malformed);
	deadPid();
	const result = await reapOrphanedLockStagingDirs(`${file}.lock`);
	expect(result.removed).toEqual([]);
	expect(result.retained).toHaveLength(1);
	expect((await fs.lstat(staging)).isSymbolicLink()).toBe(true);
	expect(await Bun.file(path.join(target, "info")).exists()).toBe(true);
	expect(await fs.exists(malformed)).toBe(true);
});

test("malformed info is not treated as missing", async () => {
	const { staging } = await fixture(DEAD_PID, { broken: true }, "fixture-start-time", LOCAL_HOST_ID);
	await ageStaging(staging);
	expect((await inspectFileLockStagingDir(staging, () => "dead", true, LOCAL_HOST_ID)).removed).toBe(false);
});

test("staging removed after discovery is reported as already gone", async () => {
	const { staging } = await fixture(DEAD_PID, null);
	await fs.rm(staging, { recursive: true });
	const probe = vi.fn(() => "dead" as const);
	expect(await inspectFileLockStagingDir(staging, probe, true)).toEqual({
		path: staging,
		status: "unknown",
		removed: false,
		reason: "enoent_already_gone",
	});
	expect(probe).not.toHaveBeenCalled();
});

test("reaping a staging entry that vanishes after readdir does not throw", async () => {
	const { file, staging } = await fixture(DEAD_PID, null);
	const name = path.basename(staging);
	await fs.rm(staging, { recursive: true });
	vi.spyOn(fs, "readdir").mockResolvedValueOnce([name] as never);
	deadPid();
	const summary = await reapOrphanedLockStagingDirs(`${file}.lock`);
	expect(summary.removed).toEqual([]);
	expect(summary.retained).toEqual([
		{ path: staging, status: "unknown", removed: false, reason: "enoent_already_gone" },
	]);
});

test("acquisition succeeds despite reaper probe failure", async () => {
	const { file, staging } = await fixture();
	vi.spyOn(fs, "readdir").mockRejectedValueOnce(new Error("reap denied"));
	expect(await withFileLock(file, async () => 42)).toBe(42);
	expect(await fs.exists(staging)).toBe(true);
});

test("empty staging replacement during probe never inherits deletion authority", async () => {
	const { staging } = await fixture(DEAD_PID, null);
	const original = `${staging}.old`;
	const probe = vi.fn(() => {
		syncFs.renameSync(staging, original);
		syncFs.mkdirSync(staging);
		return "dead" as const;
	});
	expect((await inspectFileLockStagingDir(staging, probe, true)).removed).toBe(false);
	expect(await fs.exists(staging)).toBe(true);
});

test.each(["alive", "eperm", "unknown"] as const)("GC keeps %s staging owners", async reason => {
	const { root, staging } = await fixture();
	const ctx: GcContext = { ...context(root), probe: () => ({ status: "keep", reason }) };
	const { records } = await collectFileLocksForGc(ctx, { roots: [root] });
	expect(records[0]?.removable).toBe(false);
	expect((await fileLocksGcAdapter.prune(records[0]!, ctx)).removed).toBe(false);
	expect(await fs.exists(staging)).toBe(true);
});

test("GC discovers session index staging without entering session payload trees", async () => {
	const { root, staging } = await fixture();
	const sessions = path.join(root, "sdk", "sessions");
	await fs.mkdir(sessions, { recursive: true });
	await fs.rename(staging, path.join(sessions, path.basename(staging)));
	const payload = path.join(sessions, "payload");
	await fs.mkdir(payload);
	await fs.mkdir(path.join(payload, path.basename(staging)));
	const { records } = await collectFileLocksForGc(context(root), { roots: [root] });
	expect(records.map(record => record.path)).toEqual([path.join(sessions, path.basename(staging))]);
});

test("opportunistic reaping processes at most 64 candidates", async () => {
	const { root, file, staging } = await fixture(DEAD_PID, null);
	await Bun.write(
		path.join(staging, "info"),
		JSON.stringify({ pid: DEAD_PID, timestamp: 1, owner_host_id: LOCAL_HOST_ID }),
	);
	await ageStaging(staging);
	const localHash = crypto.createHash("sha256").update(LOCAL_HOST_ID, "utf8").digest("base64url").slice(0, 16);
	for (let index = 1; index <= 64; index++) {
		const candidate = `${file}.lock.pending.${DEAD_PID}.h${localHash}.${index.toString(16).padStart(8, "0")}-1234-1234-1234-123456789abc`;
		await fs.mkdir(candidate);
		await Bun.write(
			path.join(candidate, "info"),
			JSON.stringify({ pid: DEAD_PID, timestamp: 1, owner_host_id: LOCAL_HOST_ID }),
		);
	}
	deadPid();
	const summary = await reapOrphanedLockStagingDirs(`${file}.lock`, { ownerHostId: LOCAL_HOST_ID });
	expect(summary.removed).toHaveLength(64);
	expect((await fs.readdir(root)).filter(entry => entry.includes(".pending."))).toHaveLength(1);
	await reapOrphanedLockStagingDirs(`${file}.lock`, { ownerHostId: LOCAL_HOST_ID });
	expect((await fs.readdir(root)).filter(entry => entry.includes(".pending."))).toHaveLength(0);
});

test("retains hostless bounded legacy UUID staging names for long lock basenames", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "staging-orphan-legacy-long-name-"));
	roots.push(root);
	const file = path.join(root, "x".repeat(220));
	const lockPath = `${file}.lock`;
	const basenameHash = crypto.createHash("sha256").update(path.basename(lockPath)).digest("hex");
	const staging = path.join(root, `.gjc-lock-${basenameHash}.pending.${DEAD_PID}.${uuid}`);
	await fs.mkdir(staging);
	await ageStaging(staging);
	deadPid();

	const summary = await reapOrphanedLockStagingDirs(`${file}.lock`, { ownerHostId: LOCAL_HOST_ID });
	expect(summary).toEqual({ removed: [], retained: [] });
	expect(await fs.exists(staging)).toBe(true);
});

test("reaper advances beyond a 64-entry window of foreign-host staging owners", async () => {
	const { root, file, staging } = await fixture(DEAD_PID, null);
	await fs.rm(staging, { recursive: true });
	const foreignHash = crypto.createHash("sha256").update("different-host", "utf8").digest("base64url").slice(0, 16);
	const localHash = crypto.createHash("sha256").update(LOCAL_HOST_ID, "utf8").digest("base64url").slice(0, 16);
	const foreignStagingDirs: string[] = [];
	for (let index = 0; index < 64; index++) {
		const suffix = `${index.toString(16).padStart(8, "0")}-1234-1234-1234-123456789abc`;
		const foreignStaging = `${file}.lock.pending.${DEAD_PID}.h${foreignHash}.${suffix}`;
		foreignStagingDirs.push(foreignStaging);
		await fs.mkdir(foreignStaging);
		await Bun.write(
			path.join(foreignStaging, "info"),
			JSON.stringify({ pid: DEAD_PID, timestamp: 1, owner_host_id: "different-host" }),
		);
	}
	const localStaging = `${file}.lock.pending.${DEAD_PID}.h${localHash}.ffffffff-1234-1234-1234-123456789abc`;
	await fs.mkdir(localStaging);
	await Bun.write(
		path.join(localStaging, "info"),
		JSON.stringify({ pid: DEAD_PID, timestamp: 1, owner_host_id: LOCAL_HOST_ID }),
	);
	deadPid();

	const first = await reapOrphanedLockStagingDirs(`${file}.lock`, { ownerHostId: LOCAL_HOST_ID });
	const second = await reapOrphanedLockStagingDirs(`${file}.lock`, { ownerHostId: LOCAL_HOST_ID });
	expect([...first.removed, ...second.removed]).toContain(localStaging);
	expect(await fs.exists(localStaging)).toBe(false);
	expect(await Promise.all(foreignStagingDirs.map(fs.exists))).toEqual(Array(64).fill(true));
	expect((await fs.readdir(root)).filter(entry => entry.includes(".pending."))).toHaveLength(64);
});

test.each([
	"missing",
	"empty",
] as const)("opportunistic reaper skips old legacy UUID staging with %s info", async kind => {
	const { file, staging } = await legacyFixture(kind);
	await ageStaging(staging);
	deadPid();

	const summary = await reapOrphanedLockStagingDirs(`${file}.lock`, { ownerHostId: LOCAL_HOST_ID });
	expect(summary).toEqual({ removed: [], retained: [] });
	expect(await fs.exists(staging)).toBe(true);
});

test.each(["missing", "empty"] as const)("acquisition retains old legacy UUID staging with %s info", async kind => {
	const { file, staging } = await legacyFixture(kind);
	await ageStaging(staging);
	deadPid();

	expect(await withFileLock(file, async () => "acquired", { ownerHostId: LOCAL_HOST_ID })).toBe("acquired");
	expect(await fs.exists(staging)).toBe(true);
});

test("acquisition probes only one batch of an aged hostless legacy staging backlog", async () => {
	const { file, staging } = await legacyFixture("empty");
	await fs.rm(staging, { recursive: true });
	const entries: string[] = [];
	for (let index = 0; index < 80; index++) {
		const suffix = `${index.toString(16).padStart(8, "0")}-1234-1234-1234-123456789abc`;
		const legacy = `${file}.lock.pending.${DEAD_PID}.${suffix}`;
		entries.push(legacy);
		await fs.mkdir(legacy);
		await Bun.write(path.join(legacy, "info"), "");
		await ageStaging(legacy);
	}
	const kill = vi.spyOn(process, "kill").mockImplementation(pid => {
		if (pid === DEAD_PID) throw Object.assign(new Error("dead"), { code: "ESRCH" });
		return true;
	});

	expect(await withFileLock(file, async () => "acquired", { ownerHostId: LOCAL_HOST_ID })).toBe("acquired");
	expect(kill.mock.calls.filter(([pid]) => pid === DEAD_PID)).toHaveLength(64);
	expect(await Promise.all(entries.map(entry => fs.exists(entry)))).toEqual(Array(80).fill(true));
	expect(await reapOrphanedLockStagingDirs(`${file}.lock`, { ownerHostId: LOCAL_HOST_ID })).toEqual({
		removed: [],
		retained: [],
	});
});

test.each(["", ".removing"])("GC retains hostless legacy UUID staging%s despite a dead local PID", async suffix => {
	const { root, staging } = await legacyFixture("missing", suffix);
	const info = path.join(staging, "info");
	const bytes = JSON.stringify({ pid: DEAD_PID, timestamp: 1 });
	await Bun.write(info, bytes);
	await ageStaging(staging);
	const ctx = context(root);
	const collected = await collectFileLocksForGc(ctx, { roots: [root] });
	expect(collected.errors).toEqual([]);
	expect(collected.records).toHaveLength(1);
	const record = collected.records[0]!;
	expect(record).toMatchObject({
		pid_status: "unknown",
		stale: false,
		removable: false,
		reason: "unverified_staging_directory",
	});
	expect(await fileLocksGcAdapter.prune(record, ctx)).toEqual({
		removed: false,
		skipped: "unverified_staging_directory",
	});
	expect(await Bun.file(info).text()).toBe(bytes);
});

test.each(["missing", "empty"] as const)("GC retains old legacy UUID staging with %s info", async kind => {
	const { root, staging } = await legacyFixture(kind);
	await ageStaging(staging);
	const ctx = context(root);
	const collected = await collectFileLocksForGc(ctx, { roots: [root] });
	expect(collected.errors).toEqual([]);
	expect(collected.records).toHaveLength(1);
	expect(collected.records[0]?.removable).toBe(false);
	expect(await fileLocksGcAdapter.prune(collected.records[0]!, ctx)).toEqual({
		removed: false,
		skipped: "unverified_staging_directory",
	});
	expect(await fs.exists(staging)).toBe(true);
});

test.each(["missing", "empty"] as const)("retains young legacy UUID staging with %s info", async kind => {
	const { staging } = await legacyFixture(kind);

	const result = await inspectFileLockStagingDir(staging, () => "dead", true, LOCAL_HOST_ID);
	expect(result).toMatchObject({ pid: DEAD_PID, status: "unknown", removed: false });
	expect(result.reason).toBe("unverified_staging_directory");
	expect(await fs.exists(staging)).toBe(true);
});

test.each([
	"missing",
	"empty",
] as const)("retains aged hostless legacy UUID staging with %s info during forced inspection", async kind => {
	const { staging } = await legacyFixture(kind);
	await ageStaging(staging);

	const result = await inspectFileLockStagingDir(staging, () => "dead", true, LOCAL_HOST_ID);
	expect(result).toMatchObject({
		pid: DEAD_PID,
		status: "unknown",
		removed: false,
		reason: "unverified_staging_directory",
	});
	expect(await fs.exists(staging)).toBe(true);
});

test.each([
	"missing",
	"empty",
] as const)("retains aged hostless legacy UUID .removing staging with %s info", async kind => {
	const { file, staging } = await legacyFixture(kind, ".removing");
	await ageStaging(staging);
	deadPid();

	const result = await inspectFileLockStagingDir(staging, undefined, true, LOCAL_HOST_ID);
	expect(result).toMatchObject({
		pid: DEAD_PID,
		status: "unknown",
		removed: false,
		reason: "unverified_staging_directory",
	});
	expect(await fs.exists(staging)).toBe(true);
	expect(await fs.exists(`${staging}.owner`)).toBe(false);
	const summary = await reapOrphanedLockStagingDirs(`${file}.lock`, { ownerHostId: LOCAL_HOST_ID });
	expect(summary).toEqual({ removed: [], retained: [] });
	expect(await fs.exists(staging)).toBe(true);
});

test.each([
	"fresh",
	"future",
] as const)("retains legacy UUID staging with %s empty info after the root is aged", async kind => {
	const { staging } = await legacyFixture("empty");
	const old = new Date(Date.now() - UNVERIFIED_STAGING_GRACE_MS - 1);
	const infoTime = new Date(kind === "fresh" ? Date.now() : Date.now() + UNVERIFIED_STAGING_GRACE_MS * 10);
	await fs.utimes(path.join(staging, "info"), infoTime, infoTime);
	await fs.utimes(staging, old, old);

	const result = await inspectFileLockStagingDir(staging, () => "dead", true, LOCAL_HOST_ID);
	expect(result).toMatchObject({ pid: DEAD_PID, status: "unknown", removed: false });
	expect(result.reason).toBe("unverified_staging_directory");
	expect(await fs.exists(staging)).toBe(true);
});

test.each(["alive", "unknown"] as const)("legacy UUID staging retains a %s name owner", async status => {
	const { staging } = await legacyFixture();
	await ageStaging(staging);

	const result = await inspectFileLockStagingDir(staging, () => status, true, LOCAL_HOST_ID);
	expect(result).toMatchObject({ pid: DEAD_PID, status, removed: false });
	expect(await fs.exists(staging)).toBe(true);
});

test("legacy UUID staging retains an explicitly foreign info owner", async () => {
	const { staging } = await legacyFixture();
	await Bun.write(
		path.join(staging, "info"),
		JSON.stringify({ pid: DEAD_PID, timestamp: 1, owner_host_id: "different-host" }),
	);
	await ageStaging(staging);

	const result = await inspectFileLockStagingDir(staging, () => "dead", true, LOCAL_HOST_ID);
	expect(result).toMatchObject({ removed: false, reason: "host_qualified_staging_owner" });
	expect(await fs.exists(staging)).toBe(true);
});

test.each([LOCAL_HOST_ID, "different-host"])("host-qualified UUID staging preserves %s host policy", async hostId => {
	const { file, staging } = await legacyFixture("empty");
	const hostHash = crypto.createHash("sha256").update(hostId, "utf8").digest("base64url").slice(0, 16);
	const qualified = `${file}.lock.pending.${DEAD_PID}.h${hostHash}.${uuid}`;
	await fs.rename(staging, qualified);
	await ageStaging(qualified);
	const probe = vi.fn(() => "dead" as const);

	const result = await inspectFileLockStagingDir(qualified, probe, true, LOCAL_HOST_ID);
	if (hostId === LOCAL_HOST_ID) {
		expect(result).toMatchObject({ removed: true, reason: "removed" });
		expect(probe).toHaveBeenCalledWith(DEAD_PID);
	} else {
		expect(result).toMatchObject({ removed: false, reason: "host_qualified_staging_owner" });
		expect(probe).not.toHaveBeenCalled();
	}
	expect(await fs.exists(qualified)).toBe(hostId !== LOCAL_HOST_ID);
});

test("legacy UUID staging retains an EPERM name owner", async () => {
	const { staging } = await legacyFixture();
	await ageStaging(staging);
	const kill = vi.spyOn(process, "kill").mockImplementation(() => {
		throw Object.assign(new Error("eperm"), { code: "EPERM" });
	});

	const result = await inspectFileLockStagingDir(staging, undefined, true, LOCAL_HOST_ID);
	expect(result).toMatchObject({ pid: DEAD_PID, status: "alive", removed: false });
	expect(kill).toHaveBeenCalledWith(DEAD_PID, 0);
	expect(await fs.exists(staging)).toBe(true);
});

test("malformed info is not treated as missing for legacy UUID staging", async () => {
	const { staging } = await legacyFixture("missing");
	await Bun.write(path.join(staging, "info"), JSON.stringify({ broken: true }));
	await ageStaging(staging);

	const result = await inspectFileLockStagingDir(staging, () => "dead", true, LOCAL_HOST_ID);
	expect(result).toMatchObject({ pid: DEAD_PID, status: "unknown", removed: false });
	expect(result.reason).toBe("unverified_staging_directory");
	expect(await fs.exists(staging)).toBe(true);
});

test("legacy UUID staging with an extra payload entry is retained", async () => {
	const { staging } = await legacyFixture("empty");
	await Bun.write(path.join(staging, "payload"), "extra");
	await ageStaging(staging);

	const result = await inspectFileLockStagingDir(staging, () => "dead", true, LOCAL_HOST_ID);
	expect(result).toMatchObject({ pid: DEAD_PID, status: "unknown", removed: false });
	expect(result.reason).toBe("unverified_staging_directory");
	expect(await fs.exists(staging)).toBe(true);
});

test("legacy UUID symlink candidate is untouched", async () => {
	const { root, file, staging } = await fixture(DEAD_PID, null);
	const target = path.join(root, "target");
	await fs.rename(staging, target);
	const legacy = `${file}.lock.pending.${DEAD_PID}.${uuid}`;
	await fs.symlink(target, legacy);
	deadPid();

	const result = await reapOrphanedLockStagingDirs(`${file}.lock`, { ownerHostId: LOCAL_HOST_ID });
	expect(result.removed).toEqual([]);
	expect((await fs.lstat(legacy)).isSymbolicLink()).toBe(true);
	expect(await fs.exists(target)).toBe(true);
});

test("host-qualified legacy UUID staging replacement during probe never inherits deletion authority", async () => {
	const { staging } = await legacyFixture("empty", "", LOCAL_HOST_ID);
	await ageStaging(staging);
	const original = `${staging}.old`;
	const probe = vi.fn(() => {
		syncFs.renameSync(staging, original);
		syncFs.mkdirSync(staging);
		return "dead" as const;
	});

	expect((await inspectFileLockStagingDir(staging, probe, true, LOCAL_HOST_ID)).removed).toBe(false);
	expect(await fs.exists(staging)).toBe(true);
});

test("reaper drains more than 64 host-qualified legacy UUID orphan candidates", async () => {
	const { root, file, staging } = await fixture(DEAD_PID, null);
	await fs.rm(staging, { recursive: true });
	const hostHash = crypto.createHash("sha256").update(LOCAL_HOST_ID, "utf8").digest("base64url").slice(0, 16);
	for (let index = 0; index < 65; index++) {
		const suffix = `${index.toString(16).padStart(8, "0")}-1234-1234-1234-123456789abc`;
		const candidate = `${file}.lock.pending.${DEAD_PID}.h${hostHash}.${suffix}`;
		await fs.mkdir(candidate);
		if (index % 2 === 0) await fs.writeFile(path.join(candidate, "info"), "");
		await ageStaging(candidate);
	}
	deadPid();

	const first = await reapOrphanedLockStagingDirs(`${file}.lock`, { ownerHostId: LOCAL_HOST_ID });
	expect(first.removed).toHaveLength(64);
	expect((await fs.readdir(root)).filter(entry => entry.includes(".pending."))).toHaveLength(1);
	const second = await reapOrphanedLockStagingDirs(`${file}.lock`, { ownerHostId: LOCAL_HOST_ID });
	expect(second.removed).toHaveLength(1);
	expect((await fs.readdir(root)).filter(entry => entry.includes(".pending."))).toHaveLength(0);
});

test.each([
	"missing",
	"empty",
] as const)("reaps old legacy UUID .removing staging with %s info and clears paired claim record", async kind => {
	const { file, staging } = await legacyFixture(kind, ".removing", LOCAL_HOST_ID);
	await ageStaging(staging);
	deadPid();

	const summary = await reapOrphanedLockStagingDirs(`${file}.lock`, { ownerHostId: LOCAL_HOST_ID });
	expect(summary.removed).toEqual([staging]);
	expect(await fs.exists(staging)).toBe(false);
	expect(await fs.exists(`${staging}.owner`)).toBe(false);
});

test("retains young legacy UUID .removing staging without a removal record", async () => {
	const { staging } = await legacyFixture("missing", ".removing", LOCAL_HOST_ID);

	const result = await inspectFileLockStagingDir(staging, () => "dead", true, LOCAL_HOST_ID);
	expect(result).toMatchObject({ pid: DEAD_PID, status: "unknown", removed: false });
	expect(result.reason).toBe("unverified_staging_directory");
	expect(await fs.exists(staging)).toBe(true);
	expect(await fs.exists(`${staging}.owner`)).toBe(false);
});

test("read-only inspection retains legacy .removing staging blocked by live receipt", async () => {
	const { staging } = await removingStagingWithDeadInfo();
	const recordPid = 646464;
	await writeStagingRemovalRecord(staging, { pid: recordPid, timestamp: Date.now() });
	vi.spyOn(process, "kill").mockImplementation(pid => {
		if (pid === DEAD_PID) throw Object.assign(new Error("dead"), { code: "ESRCH" });
		return true;
	});

	const result = await inspectFileLockStagingDir(staging, () => "dead", false);
	expect(result).toMatchObject({ status: "unknown", removed: false, reason: "removal_owner_active" });
	expect(await fs.exists(staging)).toBe(true);
});

test.each([
	"live",
	"foreign",
	"malformed",
	"mismatched",
] as const)("GC dry-run retains legacy .removing staging blocked by %s receipt", async kind => {
	const { root, staging } = await removingStagingWithDeadInfo();
	const recordPid = 616161;
	const recordPath = `${staging}.owner`;
	const expectedReason =
		kind === "live"
			? "removal_owner_active"
			: kind === "foreign"
				? "removal_owner_foreign_host"
				: kind === "malformed"
					? "removal_record_unreadable"
					: "removal_owner_mismatch";
	if (kind === "live") await writeStagingRemovalRecord(staging, { pid: recordPid, timestamp: Date.now() });
	else if (kind === "foreign")
		await writeStagingRemovalRecord(staging, {
			pid: DEAD_PID,
			timestamp: 1,
			owner_host_id: "different-host",
		});
	else if (kind === "malformed") await Bun.write(recordPath, "{not-json");
	else {
		const stat = await fs.lstat(staging, { bigint: true });
		await writeStagingRemovalRecord(
			staging,
			{ pid: DEAD_PID, timestamp: 1 },
			{ rootDev: stat.dev.toString(), rootIno: (stat.ino + 1n).toString() },
		);
	}
	vi.spyOn(process, "kill").mockImplementation(pid => {
		if (pid === DEAD_PID) throw Object.assign(new Error("dead"), { code: "ESRCH" });
		if (pid === recordPid) return true;
		return true;
	});
	const ctx = context(root);
	const collected = await collectFileLocksForGc(ctx, { roots: [root] });
	expect(collected.errors).toEqual([]);
	expect(collected.records).toHaveLength(1);
	const record = collected.records[0]!;
	expect(record.removable).toBe(false);
	expect(record.reason).toBe(expectedReason);
	expect(await fileLocksGcAdapter.prune(record, ctx)).toEqual({ removed: false, skipped: expectedReason });
	expect(await fs.exists(staging)).toBe(true);
});

test("reaps old legacy .removing staging with dead matching local removal record", async () => {
	const { staging } = await legacyFixture("empty", ".removing", LOCAL_HOST_ID);
	await ageStaging(staging);
	await writeStagingRemovalRecord(staging, { pid: DEAD_PID, timestamp: 1, owner_host_id: LOCAL_HOST_ID });
	deadPid();

	const result = await inspectFileLockStagingDir(staging, undefined, true, LOCAL_HOST_ID);
	expect(result).toMatchObject({ removed: true, reason: "removed" });
	expect(await fs.exists(staging)).toBe(false);
	expect(await fs.exists(`${staging}.owner`)).toBe(false);
});

test("legacy .removing staging retains foreign removal record without probing its pid", async () => {
	const { staging } = await legacyFixture("missing", ".removing", LOCAL_HOST_ID);
	await ageStaging(staging);
	const recordPid = 616161;
	await writeStagingRemovalRecord(staging, {
		pid: recordPid,
		timestamp: Date.now(),
		owner_host_id: "different-host",
	});
	const kill = vi.spyOn(process, "kill").mockImplementation(pid => {
		if (pid === DEAD_PID) throw Object.assign(new Error("dead"), { code: "ESRCH" });
		return true;
	});

	const result = await inspectFileLockStagingDir(staging, undefined, true, LOCAL_HOST_ID);
	expect(result).toMatchObject({ removed: false, reason: "removal_owner_foreign_host" });
	expect(kill.mock.calls.some(([pid]) => pid === recordPid)).toBe(false);
	expect(await fs.exists(staging)).toBe(true);
	expect(await fs.exists(`${staging}.owner`)).toBe(true);
});

test.each(["live", "eperm", "unknown"] as const)("legacy .removing staging retains %s removal record", async kind => {
	const { staging } = await legacyFixture("missing", ".removing", LOCAL_HOST_ID);
	await ageStaging(staging);
	const recordPid = 636363;
	await writeStagingRemovalRecord(staging, {
		pid: recordPid,
		timestamp: Date.now(),
		owner_host_id: LOCAL_HOST_ID,
	});
	vi.spyOn(process, "kill").mockImplementation(pid => {
		if (pid === DEAD_PID) throw Object.assign(new Error("dead"), { code: "ESRCH" });
		if (pid === recordPid) {
			if (kind === "live") return true;
			throw Object.assign(new Error(kind), { code: kind === "eperm" ? "EPERM" : "EINVAL" });
		}
		return true;
	});

	const result = await inspectFileLockStagingDir(staging, undefined, true, LOCAL_HOST_ID);
	expect(result).toMatchObject({ removed: false, reason: "removal_owner_active" });
	expect(await fs.exists(staging)).toBe(true);
	expect(await fs.exists(`${staging}.owner`)).toBe(true);
});

test("host-qualified reaper applies the 60s quiescence gate to a hostless .removing receipt", async () => {
	const { staging } = await legacyFixture("missing", ".removing", LOCAL_HOST_ID);
	await ageStaging(staging);
	const recordPath = `${staging}.owner`;
	await writeStagingRemovalRecord(staging, { pid: DEAD_PID, timestamp: 1 });
	deadPid();

	const fresh = await inspectFileLockStagingDir(staging, undefined, true, LOCAL_HOST_ID);
	expect(fresh).toMatchObject({ removed: false, reason: "removal_owner_foreign_host" });
	expect(await fs.exists(staging)).toBe(true);
	expect(await fs.exists(recordPath)).toBe(true);

	const old = new Date(Date.now() - UNVERIFIED_STAGING_GRACE_MS - 1);
	await fs.utimes(recordPath, old, old);
	await fs.utimes(staging, old, old);
	const aged = await inspectFileLockStagingDir(staging, undefined, true, LOCAL_HOST_ID);
	expect(aged).toMatchObject({ removed: true, reason: "removed" });
	expect(await fs.exists(staging)).toBe(false);
	expect(await fs.exists(recordPath)).toBe(false);
});

test("legacy .removing staging retains removal record bound to another root", async () => {
	const { staging } = await legacyFixture("missing", ".removing", LOCAL_HOST_ID);
	await ageStaging(staging);
	const stat = await fs.lstat(staging, { bigint: true });
	await writeStagingRemovalRecord(
		staging,
		{ pid: DEAD_PID, timestamp: 1, owner_host_id: LOCAL_HOST_ID },
		{ rootDev: stat.dev.toString(), rootIno: (stat.ino + 1n).toString() },
	);
	deadPid();

	const result = await inspectFileLockStagingDir(staging, undefined, true, LOCAL_HOST_ID);
	expect(result).toMatchObject({ removed: false, reason: "removal_owner_mismatch" });
	expect(await fs.exists(staging)).toBe(true);
	expect(await fs.exists(`${staging}.owner`)).toBe(true);
});

test.each([
	"malformed",
	"symlink",
	"oversized",
	"multilink",
] as const)("legacy .removing staging retains %s removal record", async kind => {
	const { staging } = await legacyFixture("missing", ".removing", LOCAL_HOST_ID);
	await ageStaging(staging);
	const recordPath = `${staging}.owner`;
	if (kind === "malformed") await Bun.write(recordPath, "{not-json");
	else if (kind === "symlink") {
		const target = path.join(path.dirname(staging), "valid-owner-record.json");
		await writeStagingRemovalRecord(staging, {
			pid: DEAD_PID,
			timestamp: 1,
			owner_host_id: LOCAL_HOST_ID,
		});
		await fs.rename(recordPath, target);
		await fs.symlink(target, recordPath);
	} else if (kind === "oversized") await Bun.write(recordPath, "x".repeat(64 * 1024 + 1));
	else {
		await writeStagingRemovalRecord(staging, {
			pid: DEAD_PID,
			timestamp: 1,
			owner_host_id: LOCAL_HOST_ID,
		});
		await fs.link(recordPath, `${recordPath}.copy`);
	}
	deadPid();

	const result = await inspectFileLockStagingDir(staging, undefined, true, LOCAL_HOST_ID);
	expect(result).toMatchObject({ removed: false, reason: "removal_record_unreadable" });
	expect(await fs.exists(staging)).toBe(true);
	expect(await fs.exists(recordPath)).toBe(true);
});

test("legacy .removing staging claim refuses a concurrently published removal record", async () => {
	const { staging } = await legacyFixture("missing", ".removing", LOCAL_HOST_ID);
	await ageStaging(staging);
	const recordPath = `${staging}.owner`;
	FileLockTestHooks.beforeRemovalOwnerPublish = async transitionPath => {
		if (transitionPath !== staging) return;
		await writeStagingRemovalRecord(staging, { pid: DEAD_PID, timestamp: 1, owner_host_id: LOCAL_HOST_ID });
	};
	deadPid();

	const result = await inspectFileLockStagingDir(staging, undefined, true, LOCAL_HOST_ID);
	expect(result).toMatchObject({ removed: false, reason: "removal_record_busy" });
	expect(await fs.exists(staging)).toBe(true);
	expect(await fs.exists(recordPath)).toBe(true);
});

test.each([
	"success-with-detached",
	"not-found-with-retained",
	"scrub-with-successor",
] as const)("staging transition refuses incomplete native receipt: %s", async kind => {
	const { staging } = await legacyFixture("empty", ".removing", LOCAL_HOST_ID);
	await ageStaging(staging);
	deadPid();
	const receipt: NativeExactUnlinkResult =
		kind === "success-with-detached"
			? { ok: true, detachedPath: staging }
			: kind === "not-found-with-retained"
				? { ok: false, code: "not_found", retainedUnknownPath: staging }
				: {
						ok: false,
						code: "cleanup_pending",
						payloadDurable: true,
						detachedPath: staging,
						retainedSuccessorPath: `${staging}.successor`,
					};
	FileLockTestHooks.nativeQuarantineBindings = () => ({
		snapshotDirectoryTree,
		exactRemoveDirectoryTree: () => receipt,
	});

	const result = await inspectFileLockStagingDir(staging, undefined, true, LOCAL_HOST_ID);
	expect(result.removed).toBe(false);
	expect(await fs.exists(staging)).toBe(true);
	expect(await fs.exists(`${staging}.owner`)).toBe(true);
});

test("standalone legacy .removing.owner sidecar is not a reaper candidate", async () => {
	const { root, file, staging } = await legacyFixture("missing");
	await fs.rm(staging, { recursive: true });
	const sidecar = `${file}.lock.pending.${DEAD_PID}.${uuid}.removing.owner`;
	await Bun.write(sidecar, "standalone");
	deadPid();

	const summary = await reapOrphanedLockStagingDirs(`${file}.lock`);
	expect(summary).toEqual({ removed: [], retained: [] });
	expect(await Bun.file(sidecar).text()).toBe("standalone");
	expect((await fs.readdir(root)).filter(entry => entry.includes(".pending."))).toEqual([path.basename(sidecar)]);
});
