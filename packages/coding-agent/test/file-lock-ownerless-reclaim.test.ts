import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { acquireFileLock, FileLockTestHooks } from "@gajae-code/coding-agent/config/file-lock";
import { linkNoReplacePathAsync, type NativeNoReplaceResult } from "@gajae-code/natives";
import { registerOwnedDeletionRoot } from "../../../scripts/safe-cleanup";

const tempDirs: { path: string; forget: () => void }[] = [];
const origEnv = process.env.GJC_CODING_AGENT_DIR;

beforeEach(() => {
	FileLockTestHooks.cleanupPendingStaging = async stagingPath => fs.rm(stagingPath, { recursive: true, force: true });
});

afterEach(async () => {
	FileLockTestHooks.cleanupPendingStaging = undefined;
	FileLockTestHooks.nativePublicationBindings = undefined;
	FileLockTestHooks.beforeFencedOwnerTempOpen = undefined;
	FileLockTestHooks.stagingInfoIdentity = undefined;
	FileLockTestHooks.stagingInfoCleanup = undefined;
	if (origEnv) process.env.GJC_CODING_AGENT_DIR = origEnv;
	else delete process.env.GJC_CODING_AGENT_DIR;

	for (const { path: dir, forget } of tempDirs.splice(0)) {
		try {
			await fs.rm(dir, { recursive: true, force: true });
		} finally {
			forget();
		}
	}
});

async function createTempDir(): Promise<string> {
	const canonicalTempRoot = await fs.realpath(os.tmpdir());
	const dir = path.join(canonicalTempRoot, `file-lock-ownerless-${crypto.randomUUID()}`);
	const forgetRoots: (() => void)[] = [];
	const forget = () => {
		for (const forgetRoot of forgetRoots) forgetRoot();
	};
	try {
		forgetRoots.push(registerOwnedDeletionRoot(dir));
		await fs.mkdir(dir, { mode: 0o700 });
	} catch (error) {
		forget();
		throw error;
	}
	tempDirs.push({ path: dir, forget });
	return dir;
}

async function withClockAdvanced<T>(milliseconds: number, operation: () => Promise<T>): Promise<T> {
	const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + milliseconds);
	try {
		return await operation();
	} finally {
		clock.mockRestore();
	}
}

test("does not reclaim an ownerless empty lock directory, even if aged", async () => {
	const tempRoot = await createTempDir();
	const filePath = path.join(tempRoot, "1-aged-empty", "index.jsonl");
	const lockPath = `${filePath}.lock`;

	// Create an empty lock directory and let it age beyond the grace period
	await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
	await fs.mkdir(lockPath, { mode: 0o700 });

	// Attempt to acquire the lock after simulating time passing
	// Without age-based reclamation, this should fail because the lock is ambiguously owned
	await withClockAdvanced(120_000, async () => {
		try {
			await acquireFileLock(filePath, { retries: 1, retryDelayMs: 10 });
			expect.unreachable("Should have failed to acquire ownerless lock");
		} catch (error) {
			// Expected: should fail because the lock is ownerless and we don't assume the owner is dead
			expect(String(error)).toContain("Failed to acquire lock");
		}
	});

	// The lock directory should still exist (not reclaimed)
	const stat = await fs.lstat(lockPath);
	expect(stat.isDirectory()).toBe(true);
});

test("does not reclaim an ownerless empty lock (fresh or aged)", async () => {
	const tempRoot = await createTempDir();
	const filePath = path.join(tempRoot, "2-fresh", "index.jsonl");
	const lockPath = `${filePath}.lock`;

	// Create the empty lock directory structure
	await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
	await fs.mkdir(lockPath, { mode: 0o700 });

	// Attempt to acquire the lock - should fail with timeout
	try {
		await acquireFileLock(filePath, { retries: 1, retryDelayMs: 10 });
		expect.unreachable("Should have failed to acquire fresh ownerless lock");
	} catch (error) {
		// Expected: should fail because lock is held by ownerless empty dir
		expect(String(error)).toContain("Failed to acquire lock");
	}

	// The lock directory should still exist
	const stat = await fs.lstat(lockPath);
	expect(stat.isDirectory()).toBe(true);
});

test("never steals a lock held by a live owner", async () => {
	const tempRoot = await createTempDir();
	const filePath = path.join(tempRoot, "3-owned", "index.jsonl");
	const lockPath = `${filePath}.lock`;

	// Create the lock directory with an info file (simulating a live owner)
	await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
	await fs.mkdir(lockPath, { mode: 0o700 });
	await fs.writeFile(
		path.join(lockPath, "info"),
		JSON.stringify({
			pid: process.pid,
			owner_host_id: undefined,
			owner_token: crypto.randomUUID(),
			timestamp: new Date().toISOString(),
		}),
		{ mode: 0o600 },
	);

	// Attempt to acquire the lock - should fail because lock is held by live owner
	await withClockAdvanced(120_000, async () => {
		try {
			await acquireFileLock(filePath, { retries: 1, retryDelayMs: 10 });
			expect.unreachable("Should have failed to acquire owned lock");
		} catch (error) {
			expect(String(error)).toContain("Failed to acquire lock");
		}
	});
});

test("fails closed when a legacy writer hasn't yet written to an aged empty lock directory", async () => {
	// This test demonstrates that WITHOUT the fix (age-based reclamation),
	// a race condition exists where a legacy publisher can write to a lock
	// directory after it's been removed by a new acquirer.
	// WITH the fix, age-based reclamation is removed entirely, preventing this race.

	const tempRoot = await createTempDir();
	const filePath = path.join(tempRoot, "4-legacy-race", "index.jsonl");
	const lockPath = `${filePath}.lock`;
	const originalIdentity = { dev: 0n, ino: 0n };

	// Create an empty lock directory
	await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
	await fs.mkdir(lockPath, { mode: 0o700 });

	// Capture the original inode
	const originalStat = await fs.stat(lockPath, { bigint: true });
	originalIdentity.dev = originalStat.dev;
	originalIdentity.ino = originalStat.ino;

	// Attempt to acquire the lock after simulating the aging of the empty directory
	await withClockAdvanced(120_000, async () => {
		try {
			await acquireFileLock(filePath, { retries: 1, retryDelayMs: 10 });
			expect.unreachable("Should have failed to acquire ownerless lock");
		} catch (error) {
			expect(String(error)).toContain("Failed to acquire lock");
		}
	});

	// Verify the lock directory still exists with the same inode (no reclamation occurred)
	const currentStat = await fs.stat(lockPath, { bigint: true });
	expect(currentStat.dev).toBe(originalIdentity.dev);
	expect(currentStat.ino).toBe(originalIdentity.ino);
});

test("fences and claims an aged ownerless lock when reclaimEmptyOwnerlessAfterMs is enabled", async () => {
	const tempRoot = await createTempDir();
	const filePath = path.join(tempRoot, "5-opt-in", "index.jsonl");
	const lockPath = `${filePath}.lock`;
	await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
	await fs.mkdir(lockPath, { mode: 0o700 });
	const past = new Date(Date.now() - 60_000);
	await fs.utimes(lockPath, past, past);
	const originalIdentity = await fs.stat(lockPath, { bigint: true });
	const legacyBytes = JSON.stringify({ pid: process.pid, timestamp: past.getTime() });

	const release = await acquireFileLock(filePath, {
		retries: 2,
		retryDelayMs: 5,
		reclaimEmptyOwnerlessAfterMs: 5_000,
	});
	try {
		const heldIdentity = await fs.stat(lockPath, { bigint: true });
		expect(heldIdentity.dev).toBe(originalIdentity.dev);
		expect(heldIdentity.ino).toBe(originalIdentity.ino);
		const infoStat = await fs.lstat(path.join(lockPath, "info"), { bigint: true });
		expect(infoStat.isDirectory()).toBe(true);
		const ownerPath = path.join(lockPath, "info", "owner");
		const ownerBytes = await fs.readFile(ownerPath, "utf8");
		expect(JSON.parse(ownerBytes)).toMatchObject({ pid: process.pid });
		await expect(fs.writeFile(path.join(lockPath, "info"), legacyBytes)).rejects.toBeInstanceOf(Error);
		expect(await fs.readFile(ownerPath, "utf8")).toBe(ownerBytes);
	} finally {
		await release();
	}
	expect(await fs.exists(lockPath)).toBe(false);

	// A successor publication also uses the fenced layout, so a legacy writer
	// that resumes after the first release still cannot enter this holder.
	const successorRelease = await acquireFileLock(filePath, {
		retries: 2,
		retryDelayMs: 5,
		reclaimEmptyOwnerlessAfterMs: 5_000,
	});
	try {
		const infoStat = await fs.lstat(path.join(lockPath, "info"), { bigint: true });
		expect(infoStat.isDirectory()).toBe(true);
		await expect(fs.writeFile(path.join(lockPath, "info"), legacyBytes)).rejects.toBeInstanceOf(Error);
		expect(JSON.parse(await fs.readFile(path.join(lockPath, "info", "owner"), "utf8"))).toMatchObject({
			pid: process.pid,
		});
	} finally {
		await successorRelease();
	}
});

test("serializes concurrent acquirers over an aged ownerless lock when fencing is enabled", async () => {
	const tempRoot = await createTempDir();
	const filePath = path.join(tempRoot, "6-concurrent", "index.jsonl");
	const lockPath = `${filePath}.lock`;
	await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
	await fs.mkdir(lockPath, { mode: 0o700 });
	const past = new Date(Date.now() - 60_000);
	await fs.utimes(lockPath, past, past);

	let active = 0;
	let maxActive = 0;
	const run = async () => {
		const release = await acquireFileLock(filePath, {
			retries: 100,
			retryDelayMs: 5,
			reclaimEmptyOwnerlessAfterMs: 5_000,
		});
		active++;
		maxActive = Math.max(maxActive, active);
		try {
			await Bun.sleep(30);
		} finally {
			active--;
			await release();
		}
	};
	await Promise.all([run(), run()]);
	expect(maxActive).toBe(1);
	expect(await fs.exists(lockPath)).toBe(false);
});

test("uses the regular-file link fallback when fenced owner rename is unsupported", async () => {
	const tempRoot = await createTempDir();
	const filePath = path.join(tempRoot, "8-link-fallback", "index.jsonl");
	const lockPath = `${filePath}.lock`;
	await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
	await fs.mkdir(lockPath, { mode: 0o700 });
	const past = new Date(Date.now() - 60_000);
	await fs.utimes(lockPath, past, past);

	const unsupportedRename: NativeNoReplaceResult = {
		ok: false,
		code: "atomic_unavailable",
		mutationState: "not_committed",
		durabilityState: "not_attempted",
		reason: "atomic_unavailable",
		primitive: "renameat2_noreplace",
		phase: "rename",
		diagnostic: { schemaVersion: 1, collectionState: "unavailable" },
	};
	const destinationExists: NativeNoReplaceResult = {
		...unsupportedRename,
		code: "destination_exists",
		reason: "destination_exists",
	};
	const linkSuccess: NativeNoReplaceResult = {
		ok: true,
		mutationState: "committed",
		durabilityState: "not_attempted",
		reason: "none",
		primitive: "linkat_noreplace",
		phase: "complete",
		diagnostic: { schemaVersion: 1, collectionState: "unavailable" },
	};
	const ownerPath = path.join(lockPath, "info", "owner");
	let linkCalls = 0;
	FileLockTestHooks.nativePublicationBindings = () => ({
		renameNoReplacePathAsync: async (_source, destination) =>
			path.resolve(destination) === path.resolve(ownerPath) ? unsupportedRename : destinationExists,
		renameDirectoryNoReplacePathAsync: async () => {
			throw new Error("directory fallback must not be used for owner records");
		},
		linkNoReplacePathAsync: async (source, destination) => {
			linkCalls += 1;
			if (process.platform !== "win32") {
				return await linkNoReplacePathAsync(source, destination);
			}
			await fs.link(source, destination);
			return linkSuccess;
		},
	});

	const release = await acquireFileLock(filePath, {
		retries: 2,
		retryDelayMs: 5,
		reclaimEmptyOwnerlessAfterMs: 5_000,
	});
	try {
		expect(linkCalls).toBe(1);
		expect(await fs.readdir(path.join(lockPath, "info"))).toEqual(["owner"]);
		expect(JSON.parse(await fs.readFile(ownerPath, "utf8"))).toMatchObject({ pid: process.pid });
	} finally {
		await release();
	}
	expect(await fs.exists(lockPath)).toBe(false);
});

test("retries when a competing claim removes the lock before fenced owner staging", async () => {
	const tempRoot = await createTempDir();
	const filePath = path.join(tempRoot, "9-claim-race", "index.jsonl");
	const lockPath = `${filePath}.lock`;
	await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
	await fs.mkdir(lockPath, { mode: 0o700 });
	const past = new Date(Date.now() - 60_000);
	await fs.utimes(lockPath, past, past);

	let raced = 0;
	FileLockTestHooks.beforeFencedOwnerTempOpen = async lock => {
		if (raced++ > 0) return;
		await fs.rm(lock, { recursive: true, force: true });
	};
	const release = await acquireFileLock(filePath, {
		retries: 3,
		retryDelayMs: 5,
		reclaimEmptyOwnerlessAfterMs: 5_000,
	});
	try {
		expect(raced).toBe(1);
		expect(await fs.exists(lockPath)).toBe(true);
	} finally {
		await release();
	}
	expect(await fs.exists(lockPath)).toBe(false);
});

test("releases a fenced claim when onAcquired throws", async () => {
	const tempRoot = await createTempDir();
	const filePath = path.join(tempRoot, "10-on-acquired", "index.jsonl");
	const lockPath = `${filePath}.lock`;
	await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
	await fs.mkdir(lockPath, { mode: 0o700 });
	const past = new Date(Date.now() - 60_000);
	await fs.utimes(lockPath, past, past);

	const failure = new Error("claim callback failed");
	await expect(
		acquireFileLock(filePath, {
			retries: 2,
			retryDelayMs: 5,
			reclaimEmptyOwnerlessAfterMs: 5_000,
			onAcquired: () => {
				throw failure;
			},
		}),
	).rejects.toBe(failure);
	const release = await acquireFileLock(filePath, {
		retries: 5,
		retryDelayMs: 5,
		reclaimEmptyOwnerlessAfterMs: 5_000,
	});
	await release();
	expect(await fs.exists(lockPath)).toBe(false);
});

test("reconciles an ambiguous fenced owner link that committed", async () => {
	const tempRoot = await createTempDir();
	const filePath = path.join(tempRoot, "11-ambiguous-committed", "index.jsonl");
	const lockPath = `${filePath}.lock`;
	await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
	await fs.mkdir(lockPath, { mode: 0o700 });
	const past = new Date(Date.now() - 60_000);
	await fs.utimes(lockPath, past, past);

	const unsupportedRename: NativeNoReplaceResult = {
		ok: false,
		code: "atomic_unavailable",
		mutationState: "not_committed",
		durabilityState: "not_attempted",
		reason: "atomic_unavailable",
		primitive: "renameat2_noreplace",
		phase: "rename",
		diagnostic: { schemaVersion: 1, collectionState: "unavailable" },
	};
	const destinationExists: NativeNoReplaceResult = {
		...unsupportedRename,
		code: "destination_exists",
		reason: "destination_exists",
	};
	const ambiguousLink: NativeNoReplaceResult = {
		ok: false,
		code: "io_failure",
		mutationState: "unknown",
		durabilityState: "not_provable",
		reason: "io_failure",
		primitive: "linkat_noreplace",
		phase: "unknown",
		diagnostic: { schemaVersion: 1, collectionState: "unavailable" },
	};
	const ownerPath = path.join(lockPath, "info", "owner");
	let linkCalls = 0;
	FileLockTestHooks.nativePublicationBindings = () => ({
		renameNoReplacePathAsync: async (_source, destination) =>
			path.resolve(destination) === path.resolve(ownerPath) ? unsupportedRename : destinationExists,
		renameDirectoryNoReplacePathAsync: async () => {
			throw new Error("directory fallback must not be used for owner records");
		},
		linkNoReplacePathAsync: async (source, destination) => {
			linkCalls += 1;
			await fs.link(source, destination);
			return ambiguousLink;
		},
	});

	const release = await acquireFileLock(filePath, {
		retries: 2,
		retryDelayMs: 5,
		reclaimEmptyOwnerlessAfterMs: 5_000,
	});
	try {
		expect(linkCalls).toBe(1);
		expect(JSON.parse(await fs.readFile(ownerPath, "utf8"))).toMatchObject({ pid: process.pid });
	} finally {
		await release();
	}
	expect(await fs.exists(lockPath)).toBe(false);
});

test("retries an ambiguous fenced owner link when no owner record was committed", async () => {
	const tempRoot = await createTempDir();
	const filePath = path.join(tempRoot, "12-ambiguous-absent", "index.jsonl");
	const lockPath = `${filePath}.lock`;
	await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
	await fs.mkdir(lockPath, { mode: 0o700 });
	const past = new Date(Date.now() - 60_000);
	await fs.utimes(lockPath, past, past);

	const unsupportedRename: NativeNoReplaceResult = {
		ok: false,
		code: "atomic_unavailable",
		mutationState: "not_committed",
		durabilityState: "not_attempted",
		reason: "atomic_unavailable",
		primitive: "renameat2_noreplace",
		phase: "rename",
		diagnostic: { schemaVersion: 1, collectionState: "unavailable" },
	};
	const destinationExists: NativeNoReplaceResult = {
		...unsupportedRename,
		code: "destination_exists",
		reason: "destination_exists",
	};
	const ambiguousLink: NativeNoReplaceResult = {
		ok: false,
		code: "io_failure",
		mutationState: "unknown",
		durabilityState: "not_provable",
		reason: "io_failure",
		primitive: "linkat_noreplace",
		phase: "unknown",
		diagnostic: { schemaVersion: 1, collectionState: "unavailable" },
	};
	const linkSuccess: NativeNoReplaceResult = {
		ok: true,
		mutationState: "committed",
		durabilityState: "not_attempted",
		reason: "none",
		primitive: "linkat_noreplace",
		phase: "complete",
		diagnostic: { schemaVersion: 1, collectionState: "unavailable" },
	};
	const ownerPath = path.join(lockPath, "info", "owner");
	let linkCalls = 0;
	FileLockTestHooks.nativePublicationBindings = () => ({
		renameNoReplacePathAsync: async (_source, destination) =>
			path.resolve(destination) === path.resolve(ownerPath) ? unsupportedRename : destinationExists,
		renameDirectoryNoReplacePathAsync: async () => {
			throw new Error("directory fallback must not be used for owner records");
		},
		linkNoReplacePathAsync: async (source, destination) => {
			linkCalls += 1;
			if (linkCalls === 1) return ambiguousLink;
			await fs.link(source, destination);
			return linkSuccess;
		},
	});

	const release = await acquireFileLock(filePath, {
		retries: 3,
		retryDelayMs: 5,
		reclaimEmptyOwnerlessAfterMs: 5_000,
	});
	try {
		expect(linkCalls).toBe(2);
		expect(await fs.readFile(ownerPath, "utf8")).toContain('"owner_token"');
	} finally {
		await release();
	}
	expect(await fs.exists(lockPath)).toBe(false);
});

test("cleans a failed fenced staging setup and allows same-process retry", async () => {
	const tempRoot = await createTempDir();
	const filePath = path.join(tempRoot, "13-fenced-staging-setup", "index.jsonl");
	const parent = path.dirname(filePath);
	await fs.mkdir(parent, { recursive: true, mode: 0o700 });
	FileLockTestHooks.cleanupPendingStaging = undefined;
	let captureAttempts = 0;
	FileLockTestHooks.stagingInfoIdentity = async () => {
		captureAttempts += 1;
		throw Object.assign(new Error("persistent staging info identity denial"), { code: "EIO" });
	};

	await expect(
		acquireFileLock(filePath, { retries: 1, retryDelayMs: 1, reclaimEmptyOwnerlessAfterMs: 5_000 }),
	).rejects.toMatchObject({ message: "persistent staging info identity denial", code: "EIO" });
	expect(captureAttempts).toBe(1);
	expect(await fs.readdir(parent)).toEqual([]);

	FileLockTestHooks.stagingInfoIdentity = undefined;
	const release = await acquireFileLock(filePath, {
		retries: 1,
		retryDelayMs: 1,
		reclaimEmptyOwnerlessAfterMs: 5_000,
	});
	await release();
	expect(await fs.readdir(parent)).toEqual([]);
});

test("rejects invalid reclaimEmptyOwnerlessAfterMs values", async () => {
	const tempRoot = await createTempDir();
	const filePath = path.join(tempRoot, "7-invalid", "index.jsonl");
	for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
		await expect(acquireFileLock(filePath, { reclaimEmptyOwnerlessAfterMs: value })).rejects.toBeInstanceOf(
			RangeError,
		);
	}
});
