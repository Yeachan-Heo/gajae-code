/**
 * P1 storage contracts for bounded-RAM cold-session offloading: descriptor-validated
 * recorded-length range reads (sync + async, file/memory parity), staged streaming
 * writers for immutable one-shot destinations, and checked commit-marker
 * create/replace with `missing` vs physically `present` raw/hash expectations.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as native from "@gajae-code/natives";
import { safeRm, safeRmSync } from "../../../../scripts/safe-cleanup";
import { SESSION_RANGE_READ_MAX_BYTES } from "../../src/sdk/session-readonly/storage";
import {
	createSessionCommitMarkerCheckedSync,
	FileSessionStorage,
	MemorySessionStorage,
	readSessionCommitMarkerSync,
	replaceSessionCommitMarkerCheckedSync,
	SESSION_STORAGE_BUFFERED_WRITER_MAX_BYTES,
	SESSION_STORAGE_BUFFERED_WRITER_MIN_BYTES,
	type SessionStorageBufferedWriter,
	type SessionStorageExclusiveLock,
	SessionStorageWriterRetryableCloseError,
	STAGED_MEMORY_WRITER_MAX_BYTES,
	STAGED_WRITER_PATCH_LIMIT_BYTES,
	STAGED_WRITER_PATCH_MAX_COUNT,
} from "../../src/session/session-storage";

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(
		temporaryDirectories.splice(0).map(directory => safeRm(directory, { recursive: true, force: true })),
	);
});

async function makeTempDir(prefix: string): Promise<string> {
	const directory = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
	temporaryDirectories.push(directory);
	return directory;
}

const sampleLines = ["alpha", "beta", "gamma-delta", "epsilon"];
const sampleContent = `${sampleLines.join("\n")}\n`;

describe("descriptor-validated bounded range reads", () => {
	it("sync read returns exact bytes and a matching descriptor snapshot", async () => {
		const dir = await makeTempDir("gjc-range-sync-");
		const filePath = path.join(dir, "transcript.jsonl");
		const file = new FileSessionStorage();
		file.writeTextSync(filePath, sampleContent);

		const snapshot = file.readRangeSync(filePath, 0, sampleContent.length);
		expect(Buffer.from(snapshot.bytes).toString("utf8")).toBe(sampleContent);
		expect(snapshot.stat.isFile).toBe(true);
		expect(snapshot.stat.size).toBe(sampleContent.length);

		// Interior range: [start, start + length) exactly, not a prefix.
		const interiorStart = sampleLines[0].length + 1;
		const interior = file.readRangeSync(filePath, interiorStart, sampleLines[1].length);
		expect(Buffer.from(interior.bytes).toString("utf8")).toBe("beta");
	});

	it("sync and async reads agree with the memory backend (parity)", async () => {
		const dir = await makeTempDir("gjc-range-parity-");
		const filePath = path.join(dir, "transcript.jsonl");
		const file = new FileSessionStorage();
		file.writeTextSync(filePath, sampleContent);
		const memory = new MemorySessionStorage();
		memory.writeTextSync(filePath, sampleContent);

		const fileSync = file.readRangeSync(filePath, 0, sampleContent.length);
		const memorySync = memory.readRangeSync(filePath, 0, sampleContent.length);
		expect(Buffer.from(memorySync.bytes)).toEqual(Buffer.from(fileSync.bytes));
		expect(memorySync.stat.size).toBe(fileSync.stat.size);

		const fileAsync = await file.readRange!(filePath, 2, 8);
		const memoryAsync = await memory.readRange!(filePath, 2, 8);
		expect(Buffer.from(memoryAsync.bytes)).toEqual(Buffer.from(fileAsync.bytes));
	});

	it("rejects out-of-bounds ranges", async () => {
		const dir = await makeTempDir("gjc-range-bounds-");
		const filePath = path.join(dir, "transcript.jsonl");
		const file = new FileSessionStorage();
		file.writeTextSync(filePath, sampleContent);

		expect(() => file.readRangeSync(filePath, -1, 4)).toThrow(RangeError);
		expect(() => file.readRangeSync(filePath, 0, -1)).toThrow(RangeError);
		expect(() => file.readRangeSync(filePath, 0, SESSION_RANGE_READ_MAX_BYTES + 1)).toThrow(RangeError);
		// Present-empty range at EOF is legal; a single byte past EOF is not.
		expect(file.readRangeSync(filePath, sampleContent.length, 0).bytes.byteLength).toBe(0);
		expect(() => file.readRangeSync(filePath, sampleContent.length, 1)).toThrow("range_not_present");
		expect(() => file.readRangeSync(filePath, sampleContent.length - 1, 2)).toThrow("range_not_present");
	});

	it("rejects a swapped object: a second hard link (nlink > 1) is not a single-owned descriptor", async () => {
		const dir = await makeTempDir("gjc-range-nlink-");
		const filePath = path.join(dir, "transcript.jsonl");
		const linkPath = path.join(dir, "transcript.jsonl.hardlink");
		const file = new FileSessionStorage();
		file.writeTextSync(filePath, sampleContent);
		fs.linkSync(filePath, linkPath);

		expect(() => file.readRangeSync(filePath, 0, 4)).toThrow("source_changed");
		await expect(file.readRange!(filePath, 0, 4)).rejects.toThrow("source_changed");
	});

	it("never follows a symlink (no path-based Bun Blob reads for managed authority)", async () => {
		const dir = await makeTempDir("gjc-range-symlink-");
		const filePath = path.join(dir, "transcript.jsonl");
		const linkPath = path.join(dir, "transcript.jsonl.link");
		const file = new FileSessionStorage();
		file.writeTextSync(filePath, sampleContent);
		fs.symlinkSync(filePath, linkPath);

		expect(() => file.readRangeSync(linkPath, 0, 4)).toThrow();
		await expect(file.readRange!(linkPath, 0, 4)).rejects.toThrow();
	});
});

describe("buffered sidecar writers", () => {
	const serializedBytes = Buffer.from('{"type":"index","id":"é"}\n{"type":"tail","n":2}\n', "utf8");

	it("keeps exact bytes across file and memory backends and bounds pending bytes", async () => {
		const dir = await makeTempDir("gjc-buffered-parity-");
		const file = new FileSessionStorage();
		const memory = new MemorySessionStorage();
		const filePath = path.join(dir, "index.jsonl");
		const memoryPath = "/sessions/index.jsonl";
		const fileWriter = file.openBufferedWriter!(filePath, {
			flags: "w",
			bufferSize: SESSION_STORAGE_BUFFERED_WRITER_MIN_BYTES,
		});
		const memoryWriter = memory.openBufferedWriter!(memoryPath, {
			flags: "w",
			bufferSize: SESSION_STORAGE_BUFFERED_WRITER_MIN_BYTES,
		});
		for (let offset = 0; offset < serializedBytes.byteLength; offset += 3) {
			const chunk = serializedBytes.subarray(offset, Math.min(offset + 3, serializedBytes.byteLength));
			fileWriter.writeBytesSync(chunk);
			memoryWriter.writeBytesSync(chunk);
			expect(fileWriter.getInstrumentation().bufferedBytes).toBeLessThanOrEqual(
				SESSION_STORAGE_BUFFERED_WRITER_MIN_BYTES,
			);
			expect(memoryWriter.getInstrumentation().bufferedBytes).toBeLessThanOrEqual(
				SESSION_STORAGE_BUFFERED_WRITER_MIN_BYTES,
			);
		}
		fileWriter.fsyncSync();
		memoryWriter.fsyncSync();
		fileWriter.closeSync();
		memoryWriter.closeSync();

		expect(Buffer.from(file.readBytesSync(filePath))).toEqual(Buffer.from(memory.readBytesSync(memoryPath)));
		expect(fileWriter.getInstrumentation()).toMatchObject({
			bytesSubmitted: serializedBytes.byteLength,
			bytesWritten: serializedBytes.byteLength,
		});
		expect(memoryWriter.getInstrumentation()).toMatchObject({
			bytesSubmitted: serializedBytes.byteLength,
			bytesWritten: serializedBytes.byteLength,
		});
	});

	it("reuses memory backing capacity across buffered flushes", () => {
		const memory = new MemorySessionStorage();
		const memoryPath = "/sessions/reused-buffer.jsonl";
		const allocationSpy = vi.spyOn(Buffer, "allocUnsafe");
		const writer = memory.openBufferedWriter!(memoryPath, {
			flags: "w",
			bufferSize: SESSION_STORAGE_BUFFERED_WRITER_MIN_BYTES,
		});
		const chunk = Buffer.alloc(SESSION_STORAGE_BUFFERED_WRITER_MIN_BYTES, 0x61);
		const flushCount = 8;
		try {
			for (let index = 0; index < flushCount; index++) writer.writeBytesSync(chunk);
			writer.fsyncSync();
			writer.closeSync();
			const totalBytes = chunk.byteLength * flushCount;
			expect(memory.readBytesSync(memoryPath).byteLength).toBe(totalBytes);
			const allocations = allocationSpy.mock.calls
				.map(call => call[0])
				.filter((size): size is number => typeof size === "number");
			expect(Math.max(...allocations)).toBeLessThanOrEqual(totalBytes * 2);
		} finally {
			allocationSpy.mockRestore();
		}
	});

	it("flushes pending bytes before fsync and close", async () => {
		const dir = await makeTempDir("gjc-buffered-order-");
		const file = new FileSessionStorage();
		const filePath = path.join(dir, "order.jsonl");
		const events: string[] = [];
		let closeObservedBytes = -1;
		let writer!: SessionStorageBufferedWriter;

		writer = file.openBufferedWriter!(filePath, {
			flags: "w",
			bufferSize: SESSION_STORAGE_BUFFERED_WRITER_MIN_BYTES,
			closeAdapter: {
				close(fd) {
					closeObservedBytes = writer.getInstrumentation().bytesWritten;
					fs.closeSync(fd);
				},
			},
		});
		const realFsync = fs.fsyncSync;
		const fsync = vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
			events.push("fsync");
			expect(writer.getInstrumentation().bytesWritten).toBe(serializedBytes.byteLength);
			return realFsync(fd);
		});
		try {
			writer.writeBytesSync(serializedBytes);
			expect(writer.getInstrumentation().bytesWritten).toBe(0);
			writer.fsyncSync();
			events.push("after_fsync");
			writer.writeBytesSync(Buffer.from("close\n", "utf8"));
			writer.closeSync();
		} finally {
			fsync.mockRestore();
		}
		expect(events).toEqual(["fsync", "after_fsync"]);
		expect(closeObservedBytes).toBe(serializedBytes.byteLength + 6);
		expect(writer.getCloseState()).toBe("closed");
	});

	it("reduces backend write calls while preserving ordinary writer behavior", async () => {
		const dir = await makeTempDir("gjc-buffered-calls-");
		const file = new FileSessionStorage();
		const ordinaryPath = path.join(dir, "ordinary.jsonl");
		const bufferedPath = path.join(dir, "buffered.jsonl");
		const ordinary = file.openWriter(ordinaryPath, { flags: "w" }) as unknown as SessionStorageBufferedWriter;
		const buffered = file.openBufferedWriter!(bufferedPath, {
			flags: "w",
			bufferSize: SESSION_STORAGE_BUFFERED_WRITER_MIN_BYTES,
		});
		for (let index = 0; index < 32; index++) {
			const bytes = Buffer.from(`record-${index}\n`, "utf8");
			ordinary.writeBytesSync(bytes);
			buffered.writeBytesSync(bytes);
		}
		ordinary.closeSync();
		buffered.closeSync();
		expect(buffered.getInstrumentation().writeCalls).toBeLessThan(ordinary.getInstrumentation().writeCalls);
		expect(file.readBytesSync(bufferedPath)).toEqual(file.readBytesSync(ordinaryPath));
	});

	it("records write failures and keeps subsequent operations deterministic", async () => {
		const dir = await makeTempDir("gjc-buffered-write-failure-");
		const file = new FileSessionStorage();
		const writer = file.openBufferedWriter!(path.join(dir, "write-failure.jsonl"), {
			flags: "w",
			bufferSize: SESSION_STORAGE_BUFFERED_WRITER_MIN_BYTES,
		});
		const write = vi.spyOn(fs, "writeSync").mockImplementationOnce(() => {
			throw new Error("injected_buffer_write_failure");
		});
		try {
			writer.writeBytesSync(Buffer.from("pending\n", "utf8"));
			expect(() => writer.flushSync()).toThrow("injected_buffer_write_failure");
			expect(() => writer.flushSync()).toThrow("injected_buffer_write_failure");
			expect(writer.getError()?.message).toBe("injected_buffer_write_failure");
			expect(writer.getInstrumentation().writeCalls).toBe(1);
		} finally {
			write.mockRestore();
		}
		writer.closeSync();
		expect(writer.getCloseState()).toBe("closed");
	});

	it("flushes before and preserves the first fsync failure", async () => {
		const dir = await makeTempDir("gjc-buffered-fsync-failure-");
		const file = new FileSessionStorage();
		const filePath = path.join(dir, "fsync-failure.jsonl");
		const writer = file.openBufferedWriter!(filePath, {
			flags: "w",
			bufferSize: SESSION_STORAGE_BUFFERED_WRITER_MIN_BYTES,
		});
		writer.writeBytesSync(serializedBytes);
		const fsync = vi.spyOn(fs, "fsyncSync").mockImplementationOnce(() => {
			throw new Error("injected_buffer_fsync_failure");
		});
		try {
			expect(() => writer.fsyncSync()).toThrow("injected_buffer_fsync_failure");
			expect(writer.getInstrumentation().bytesWritten).toBe(serializedBytes.byteLength);
			expect(() => writer.fsyncSync()).toThrow("injected_buffer_fsync_failure");
		} finally {
			fsync.mockRestore();
		}
		writer.closeSync();
		expect(Buffer.from(file.readBytesSync(filePath))).toEqual(serializedBytes);
	});

	it("preserves retryable close state after flushing pending bytes", async () => {
		const dir = await makeTempDir("gjc-buffered-close-state-");
		const file = new FileSessionStorage();
		const filePath = path.join(dir, "close-state.jsonl");
		let failFirst = true;
		let closeCalls = 0;
		const writer = file.openBufferedWriter!(filePath, {
			flags: "w",
			bufferSize: SESSION_STORAGE_BUFFERED_WRITER_MIN_BYTES,
			closeAdapter: {
				close(fd) {
					closeCalls++;
					if (failFirst) {
						failFirst = false;
						throw new SessionStorageWriterRetryableCloseError("injected_retryable_close");
					}
					fs.closeSync(fd);
				},
			},
		});
		writer.writeBytesSync(serializedBytes);
		expect(() => writer.closeSync()).toThrow("injected_retryable_close");
		expect(writer.getInstrumentation().bytesWritten).toBe(serializedBytes.byteLength);
		expect(writer.getCloseState()).toBe("close_failed_retryable");
		writer.closeSync();
		expect(closeCalls).toBe(2);
		expect(writer.getCloseState()).toBe("closed");
	});

	it("rejects capacities outside the bounded range", async () => {
		const dir = await makeTempDir("gjc-buffered-capacity-");
		const file = new FileSessionStorage();
		expect(() =>
			file.openBufferedWriter!(path.join(dir, "too-small.jsonl"), {
				bufferSize: SESSION_STORAGE_BUFFERED_WRITER_MIN_BYTES - 1,
			}),
		).toThrow(RangeError);
		expect(() =>
			file.openBufferedWriter!(path.join(dir, "too-large.jsonl"), {
				bufferSize: SESSION_STORAGE_BUFFERED_WRITER_MAX_BYTES + 1,
			}),
		).toThrow(RangeError);
	});
});

describe("exclusive disposable build locks", () => {
	it("serializes file and memory owners and releases only the captured identity", async () => {
		const dir = await makeTempDir("gjc-exclusive-lock-");
		for (const [storage, lockPath] of [
			[new FileSessionStorage(), path.join(dir, "build.lock")],
			[new MemorySessionStorage(), "/sessions/build.lock"],
		] as const) {
			const first = storage.acquireExclusiveLockSync!(lockPath);
			expect(first).toBeDefined();
			expect(storage.acquireExclusiveLockSync!(lockPath)).toBeUndefined();
			first!.releaseSync();
			const next = storage.acquireExclusiveLockSync!(lockPath);
			expect(next).toBeDefined();
			next!.releaseSync();
			expect(storage.existsSync(lockPath)).toBe(false);
		}
	});

	it("reclaims a lock whose recorded owner process is absent", async () => {
		const dir = await makeTempDir("gjc-exclusive-lock-stale-");
		const storage = new FileSessionStorage();
		const lockPath = path.join(dir, "build.lock");
		storage.writeTextSync(
			lockPath,
			`${JSON.stringify({ pid: 2_147_483_647, incarnation: "absent:1", token: "stale" })}\n`,
		);
		const lock = storage.acquireExclusiveLockSync!(lockPath);
		expect(lock).toBeDefined();
		lock!.releaseSync();
		expect(storage.existsSync(lockPath)).toBe(false);
	});

	it("reports the detached canonical append lock after a reclaim-lock hard-link refusal", async () => {
		if (process.platform === "win32") return;
		const home = fs.realpathSync(await makeTempDir("gjc-append-lock-reclaim-home-"));
		const appendLocksDir = path.join(home, ".gjc", "runtime", "append-locks");
		fs.mkdirSync(appendLocksDir, { recursive: true, mode: 0o700 });
		const lockPath = path.join(appendLocksDir, `gjc-${"a".repeat(64)}.append-lock`);
		const aliasPath = `${lockPath}.alias`;
		const record = `${JSON.stringify({ pid: 2_147_483_647, incarnation: "absent:1", token: "stale" })}\n`;
		fs.writeFileSync(lockPath, record, { mode: 0o600 });
		vi.spyOn(os, "homedir").mockReturnValue(home);

		let refused = false;
		let quarantinePath: string | undefined;
		const reclaimFlags: Array<boolean | undefined> = [];
		const realExactUnlink = native.exactUnlink;
		const exactUnlink = vi.spyOn(native, "exactUnlink").mockImplementation((target, identity) => {
			if (target === lockPath && identity.reclaimLock === true) {
				reclaimFlags.push(identity.reclaimLock);
				if (!refused) {
					refused = true;
					if (!identity.quarantineName) throw new Error("expected quarantine name");
					quarantinePath = path.join(appendLocksDir, identity.quarantineName);
					// A late hard link refuses the scrub after the placeholder exchange, and
					// the canonical placeholder is already absent when the refusal is
					// reported (a concurrent same-parent writer removed or replaced it), so
					// the native reports only the detached lock record.
					fs.linkSync(lockPath, aliasPath);
					fs.renameSync(lockPath, quarantinePath);
					fs.writeFileSync(lockPath, "");
					fs.unlinkSync(lockPath);
					return { ok: false, code: "hard_link_unsupported", detachedPath: quarantinePath };
				}
			}
			return realExactUnlink(target, identity);
		});
		try {
			const storage = new FileSessionStorage();
			expect(storage.acquireExclusiveLockSync!(lockPath)).toBeUndefined();
			expect(reclaimFlags).toEqual([true]);
			expect(quarantinePath).toBeDefined();
			expect(fs.existsSync(lockPath)).toBe(false);
			expect(fs.readFileSync(quarantinePath!, "utf8")).toBe(record);
			expect(fs.readFileSync(aliasPath, "utf8")).toBe(record);
			// The cleared canonical path lets a later acquisition recover without
			// manual cleanup of an empty, unprovenanced placeholder.
			const recovered = storage.acquireExclusiveLockSync!(lockPath);
			expect(recovered).toBeDefined();
			recovered!.releaseSync();
			expect(fs.existsSync(lockPath)).toBe(false);
		} finally {
			exactUnlink.mockRestore();
			vi.restoreAllMocks();
		}
	});

	it("does not publish a lock before owner metadata is durable", async () => {
		const dir = await makeTempDir("gjc-exclusive-lock-owner-write-");
		const storage = new FileSessionStorage();
		const lockPath = path.join(dir, "build.lock");
		const write = vi.spyOn(fs, "writeSync").mockImplementationOnce(() => {
			throw new Error("injected_owner_write_failure");
		});
		try {
			expect(() => storage.acquireExclusiveLockSync!(lockPath)).toThrow("injected_owner_write_failure");
		} finally {
			write.mockRestore();
		}
		expect(storage.existsSync(lockPath)).toBe(false);
		expect(fs.readdirSync(dir).some(name => name === path.basename(lockPath) || name.endsWith(".owner.tmp"))).toBe(
			false,
		);
		const lock = storage.acquireExclusiveLockSync!(lockPath);
		expect(lock).toBeDefined();
		lock!.releaseSync();
	});

	it("uses the hard-link fallback without retaining the staged owner name", async () => {
		const dir = await makeTempDir("gjc-exclusive-lock-link-fallback-");
		const storage = new FileSessionStorage();
		const lockPath = path.join(dir, "build.lock");
		const rename = vi.spyOn(native, "renameNoReplacePath").mockReturnValue({
			ok: false,
			code: "atomic_unavailable",
			mutationState: "not_committed",
			durabilityState: "not_attempted",
			reason: "atomic_unavailable",
			primitive: "unsupported",
			phase: "rename",
			diagnostic: { schemaVersion: 1, collectionState: "complete" },
		});
		let lock: SessionStorageExclusiveLock | undefined;
		try {
			lock = storage.acquireExclusiveLockSync!(lockPath);
		} finally {
			rename.mockRestore();
		}
		expect(lock).toBeDefined();
		expect(fs.readdirSync(dir).some(name => name.endsWith(".owner.tmp"))).toBe(false);
		lock!.releaseSync();
	});

	it("reclaims a stale hard-link fallback crash after removing its staged name", async () => {
		const dir = await makeTempDir("gjc-exclusive-lock-stale-link-");
		const storage = new FileSessionStorage();
		const lockPath = path.join(dir, "build.lock");
		const token = "stale-link";
		storage.writeTextSync(lockPath, `${JSON.stringify({ pid: 2_147_483_647, incarnation: "absent:1", token })}\n`);
		const stagedPath = `${lockPath}.${token}.owner.tmp`;
		fs.linkSync(lockPath, stagedPath);
		const lock = storage.acquireExclusiveLockSync!(lockPath);
		expect(lock).toBeDefined();
		expect(fs.existsSync(stagedPath)).toBe(false);
		lock!.releaseSync();
	});

	it("allows release retry when exact cleanup transiently fails", async () => {
		const dir = await makeTempDir("gjc-exclusive-lock-release-retry-");
		const storage = new FileSessionStorage();
		const lockPath = path.join(dir, "build.lock");
		const lock = storage.acquireExclusiveLockSync!(lockPath)!;
		const realExactUnlink = native.exactUnlink;
		let failed = false;
		const exactUnlink = vi.spyOn(native, "exactUnlink").mockImplementation((target, identity) => {
			if (target === lockPath && !failed) {
				failed = true;
				return { ok: false, code: "identity_mismatch" };
			}
			return realExactUnlink(target, identity);
		});
		try {
			expect(() => lock.releaseSync()).toThrow("exclusive_lock_release_failed");
			expect(() => lock.releaseSync()).not.toThrow();
		} finally {
			exactUnlink.mockRestore();
		}
		expect(storage.existsSync(lockPath)).toBe(false);
	});

	it("does not reap a replacement installed during stale-lock cleanup", async () => {
		const dir = await makeTempDir("gjc-exclusive-lock-reap-race-");
		const storage = new FileSessionStorage();
		const lockPath = path.join(dir, "build.lock");
		storage.writeTextSync(
			lockPath,
			`${JSON.stringify({ pid: 2_147_483_647, incarnation: "absent:1", token: "stale-race" })}\n`,
		);
		const realExactUnlink = native.exactUnlink;
		const exactUnlink = vi.spyOn(native, "exactUnlink").mockImplementation((target, identity) => {
			if (target === lockPath) {
				fs.unlinkSync(lockPath);
				fs.writeFileSync(lockPath, "replacement\n");
			}
			return realExactUnlink(target, identity);
		});
		try {
			expect(storage.acquireExclusiveLockSync!(lockPath)).toBeUndefined();
		} finally {
			exactUnlink.mockRestore();
		}
		expect(storage.readTextSync(lockPath)).toBe("replacement\n");
	});

	it("does not unlink a replacement file when releasing the original file lock", async () => {
		const dir = await makeTempDir("gjc-exclusive-lock-replacement-");
		const storage = new FileSessionStorage();
		const lockPath = path.join(dir, "build.lock");
		const lock = storage.acquireExclusiveLockSync!(lockPath)!;
		storage.unlinkSync(lockPath);
		storage.writeTextSync(lockPath, "replacement\n");
		lock.releaseSync();
		expect(storage.readTextSync(lockPath)).toBe("replacement\n");
	});
});

describe("shared append writer", () => {
	it("retains a lock handle after cleanup fails for a completed append", () => {
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-append-lock-retain-")));
		const transcript = path.join(dir, "session.jsonl");
		let releaseCalls = 0;
		const lock: SessionStorageExclusiveLock = {
			releaseSync() {
				releaseCalls++;
				if (releaseCalls < 3) throw new Error("injected_append_lock_cleanup_failure");
			},
		};
		try {
			const writer = new FileSessionStorage().openWriter(transcript, {
				appendLock: () => lock,
			});
			writer.writeLineSync("completed\n");
			writer.closeSync();
			expect(releaseCalls).toBe(3);
			expect(fs.readFileSync(transcript, "utf8")).toBe("completed\n");
		} finally {
			safeRmSync(dir, { recursive: true, force: true });
		}
	});

	it("appends an existing transcript when its directory is not writable", () => {
		if (process.platform === "win32" || typeof process.getuid !== "function" || process.getuid() === 0) return;
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-append-readonly-dir-")));
		const transcript = path.join(dir, "session.jsonl");
		fs.writeFileSync(transcript, "first\n", { mode: 0o600 });
		fs.chmodSync(dir, 0o555);
		try {
			const storage = new FileSessionStorage();
			const writer = storage.openWriter(transcript, {
				appendLock: lockPath => storage.acquireExclusiveLockSync(lockPath),
			});
			writer.writeLineSync("second\n");
			writer.closeSync();
			expect(fs.readFileSync(transcript, "utf8")).toBe("first\nsecond\n");
		} finally {
			fs.chmodSync(dir, 0o700);
			safeRmSync(dir, { recursive: true, force: true });
		}
	});

	it("prepares the lock namespace only for lock-enabled writers, before truncating", () => {
		// The namespace root is resolved from the home directory at module load, so run
		// the writer in a child whose home has a regular file where ~/.gjc/runtime goes.
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-append-lock-setup-")));
		const home = path.join(dir, "home");
		fs.mkdirSync(path.join(home, ".gjc"), { recursive: true });
		fs.writeFileSync(path.join(home, ".gjc", "runtime"), "not a directory\n");
		const plain = path.join(dir, "plain.jsonl");
		const locked = path.join(dir, "locked.jsonl");
		fs.writeFileSync(locked, "keep\n", { mode: 0o600 });
		const storageModule = path.resolve(import.meta.dir, "../../src/session/session-storage.ts");
		const script = `
			const { FileSessionStorage } = await import(${JSON.stringify(storageModule)});
			const plain = new FileSessionStorage().openWriter(${JSON.stringify(plain)}, { flags: "w" });
			plain.writeLineSync("plain\\n");
			plain.closeSync();
			let lockedError = "none";
			try {
				new FileSessionStorage().openWriter(${JSON.stringify(locked)}, { flags: "w", appendLock: () => ({ releaseSync() {} }) });
			} catch (error) {
				lockedError = "threw";
			}
			console.log(lockedError);
		`;
		try {
			const result = Bun.spawnSync([process.execPath, "-e", script], {
				env: { ...process.env, HOME: home, USERPROFILE: home },
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(result.stderr.toString()).toBe("");
			expect(result.stdout.toString().trim()).toBe("threw");
			expect(fs.readFileSync(plain, "utf8")).toBe("plain\n");
			expect(fs.readFileSync(locked, "utf8")).toBe("keep\n");
		} finally {
			safeRmSync(dir, { recursive: true, force: true });
		}
	});

	it("accepts a symlinked home directory for the lock namespace", () => {
		if (process.platform === "win32") return;
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-append-lock-home-link-")));
		const realHome = path.join(dir, "real-home");
		const linkedHome = path.join(dir, "linked-home");
		fs.mkdirSync(realHome, { mode: 0o700 });
		fs.symlinkSync(realHome, linkedHome);
		const transcript = path.join(dir, "session.jsonl");
		const storageModule = path.resolve(import.meta.dir, "../../src/session/session-storage.ts");
		const script = `
			const { FileSessionStorage } = await import(${JSON.stringify(storageModule)});
			const storage = new FileSessionStorage();
			const writer = storage.openWriter(${JSON.stringify(transcript)}, {
				appendLock: lockPath => storage.acquireExclusiveLockSync(lockPath),
			});
			writer.writeLineSync("linked\\n");
			writer.closeSync();
		`;
		try {
			const result = Bun.spawnSync([process.execPath, "-e", script], {
				env: { ...process.env, HOME: linkedHome },
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(result.stderr.toString()).toBe("");
			expect(fs.readFileSync(transcript, "utf8")).toBe("linked\n");
			expect(fs.statSync(path.join(realHome, ".gjc", "runtime", "append-locks")).isDirectory()).toBe(true);
		} finally {
			safeRmSync(dir, { recursive: true, force: true });
		}
	});

	it("uses one lock namespace when temporary roots differ", () => {
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-append-lock-roots-")));
		const transcript = path.join(dir, "session.jsonl");
		const temporaryRootA = path.join(dir, "tmp-a");
		const temporaryRootB = path.join(dir, "tmp-b");
		fs.mkdirSync(temporaryRootA);
		fs.mkdirSync(temporaryRootB);
		const predictableLock = path.join(
			temporaryRootA,
			`gjc-${createHash("sha256").update(path.resolve(transcript)).digest("hex")}.append-lock`,
		);
		fs.writeFileSync(predictableLock, "unknown lock\n", { mode: 0o600 });
		const originalTmpdir = process.env.TMPDIR;
		const originalTemp = process.env.TEMP;
		const lockPaths: string[] = [];
		const lock = { releaseSync: () => {} } satisfies SessionStorageExclusiveLock;
		try {
			process.env.TMPDIR = temporaryRootA;
			process.env.TEMP = temporaryRootA;
			const first = new FileSessionStorage().openWriter(transcript, {
				appendLock: lockPath => {
					lockPaths.push(lockPath);
					return lock;
				},
			});
			first.writeLineSync("first\n");
			first.closeSync();
			process.env.TMPDIR = temporaryRootB;
			process.env.TEMP = temporaryRootB;
			const second = new FileSessionStorage().openWriter(transcript, {
				appendLock: lockPath => {
					lockPaths.push(lockPath);
					return lock;
				},
			});
			second.writeLineSync("second\n");
			second.closeSync();
			expect(lockPaths).toHaveLength(2);
			expect(lockPaths[0]).toBe(lockPaths[1]);
			expect(lockPaths[0]).toContain(`${path.sep}.gjc${path.sep}runtime${path.sep}append-locks${path.sep}`);
			expect(fs.readFileSync(predictableLock, "utf8")).toBe("unknown lock\n");
			expect(fs.readFileSync(transcript, "utf8")).toBe("first\nsecond\n");
		} finally {
			if (originalTmpdir === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = originalTmpdir;
			if (originalTemp === undefined) delete process.env.TEMP;
			else process.env.TEMP = originalTemp;
			safeRmSync(dir, { recursive: true, force: true });
		}
	});

	it("establishes owner-only ACLs on append-lock directories on all platforms", () => {
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-append-lock-acl-")));
		const transcript = path.join(dir, "session.jsonl");
		const lock = { releaseSync: () => {} } satisfies SessionStorageExclusiveLock;

		try {
			const storage = new FileSessionStorage();
			const writer = storage.openWriter(transcript, {
				appendLock: lockPath => {
					// Verify the lock directory path components exist and are secure.
					const parts = lockPath.split(path.sep);
					for (let i = 0; i < parts.length; i++) {
						if (parts[i] === "") continue;
						const dirPath = path.join(...parts.slice(0, i + 1));
						if (!fs.existsSync(dirPath)) continue; // Skip non-existent intermediate paths
						const stat = fs.lstatSync(dirPath, { bigint: true });
						// All directories in the lock path should exist and be directories.
						if (stat.isDirectory() && !stat.isSymbolicLink()) {
							// On POSIX, verify owner-only mode bits.
							if (process.platform !== "win32" && typeof process.getuid === "function") {
								const ownerUid = BigInt(process.getuid());
								expect(stat.uid).toBe(ownerUid);
								// Verify no group or other bits are set (0o077).
								expect(stat.mode & 0o077n).toBe(0n);
							}
						}
					}
					return lock;
				},
			});
			writer.writeLineSync("test\n");
			writer.closeSync();
			expect(fs.readFileSync(transcript, "utf8")).toBe("test\n");
		} finally {
			safeRmSync(dir, { recursive: true, force: true });
		}
	});

	it("verifies pre-existing append-lock directories are secure on Windows", () => {
		if (process.platform !== "win32") return; // Windows-specific test

		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-append-lock-preexist-")));
		const transcript = path.join(dir, "session.jsonl");
		const lock = { releaseSync: () => {} } satisfies SessionStorageExclusiveLock;

		try {
			// Create the append-lock directory structure ahead of time.
			const canonicalHome = fs.realpathSync.native(os.homedir());
			const runtimeDir = path.join(canonicalHome, ".gjc", "runtime");
			const appendLocksDir = path.join(runtimeDir, "append-locks");

			fs.mkdirSync(appendLocksDir, { recursive: true, mode: 0o700 });

			// Now open a writer, which should verify and repair ACLs on pre-existing directories.
			const storage = new FileSessionStorage();
			const writer = storage.openWriter(transcript, {
				appendLock: () => lock,
			});
			writer.writeLineSync("preexist\n");
			writer.closeSync();
			expect(fs.readFileSync(transcript, "utf8")).toBe("preexist\n");
		} finally {
			safeRmSync(dir, { recursive: true, force: true });
		}
	});

	it("secures pre-existing append-lock directories and rejects a symlinked .gjc", () => {
		if (process.platform === "win32" || typeof process.getuid !== "function") return;
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-append-lock-preexisting-")));
		const home = path.join(dir, "home");
		const lockRoot = path.join(home, ".gjc", "runtime", "append-locks");
		fs.mkdirSync(lockRoot, { recursive: true });
		fs.chmodSync(path.join(home, ".gjc", "runtime"), 0o755);
		fs.chmodSync(lockRoot, 0o775);
		const linkedHome = path.join(dir, "linked-home");
		fs.mkdirSync(linkedHome);
		fs.symlinkSync(path.join(home, ".gjc"), path.join(linkedHome, ".gjc"));
		const transcript = path.join(dir, "session.jsonl");
		const storageModule = path.resolve(import.meta.dir, "../../src/session/session-storage.ts");
		const script = `
			const { FileSessionStorage } = await import(${JSON.stringify(storageModule)});
			try {
				const writer = new FileSessionStorage().openWriter(${JSON.stringify(transcript)}, { appendLock: () => ({ releaseSync() {} }) });
				writer.writeLineSync("secured\\n");
				writer.closeSync();
				console.log("ok");
			} catch (error) {
				console.log(error instanceof Error ? error.message : "threw");
			}
		`;
		const run = (homeDir: string): string =>
			Bun.spawnSync([process.execPath, "-e", script], { env: { ...process.env, HOME: homeDir }, stdout: "pipe" })
				.stdout.toString()
				.trim();
		try {
			expect(run(home)).toBe("ok");
			expect(fs.statSync(path.join(home, ".gjc", "runtime")).mode & 0o077).toBe(0);
			expect(fs.statSync(lockRoot).mode & 0o077).toBe(0);
			expect(fs.readFileSync(transcript, "utf8")).toBe("secured\n");
			expect(run(linkedHome)).toMatch(/reparse|symlink|Unsafe/i);
			expect(fs.readFileSync(transcript, "utf8")).toBe("secured\n");
		} finally {
			safeRmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects append-lock setup when a runtime directory component is a symlink", () => {
		if (process.platform === "win32") return; // Windows supports symlinks differently

		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-append-lock-symlink-reject-")));
		const home = path.join(dir, "home");
		const realRuntime = path.join(dir, "real-runtime");
		const linkedRuntime = path.join(home, ".gjc", "runtime");

		fs.mkdirSync(path.join(home, ".gjc"), { recursive: true });
		fs.mkdirSync(realRuntime);
		fs.symlinkSync(realRuntime, linkedRuntime);

		const transcript = path.join(dir, "session.jsonl");
		const storageModule = path.resolve(import.meta.dir, "../../src/session/session-storage.ts");
		const script = `
			const { FileSessionStorage } = await import(${JSON.stringify(storageModule)});
			const storage = new FileSessionStorage();
			let setupError = "none";
			try {
				const writer = storage.openWriter(${JSON.stringify(transcript)}, {
					appendLock: () => ({ releaseSync() {} })
				});
			} catch (error) {
				setupError = error instanceof Error ? error.message : "threw";
			}
			console.log(setupError);
		`;

		try {
			const result = Bun.spawnSync([process.execPath, "-e", script], {
				env: { ...process.env, HOME: home },
				stdout: "pipe",
				stderr: "pipe",
			});
			// The setup should either throw (reparse_point error) or contain reparse-related error.
			const output = result.stdout.toString().trim();
			expect(output).toMatch(/reparse_point|symlink/);
		} finally {
			safeRmSync(dir, { recursive: true, force: true });
		}
	});

	it("resolves the append-lock root at call time, after module load", async () => {
		if (process.platform === "win32") return;
		// The storage module is already loaded here; a home that only becomes visible now
		// must still receive the locks.
		const home = fs.realpathSync(await makeTempDir("gjc-append-lock-late-home-"));
		const transcript = path.join(await makeTempDir("gjc-append-lock-late-session-"), "session.jsonl");
		vi.spyOn(os, "homedir").mockReturnValue(home);
		try {
			const writer = new FileSessionStorage().openWriter(transcript, { appendLock: () => ({ releaseSync() {} }) });
			writer.writeLineSync("entry\n");
			writer.closeSync();
		} finally {
			vi.restoreAllMocks();
		}
		expect(fs.statSync(path.join(home, ".gjc", "runtime", "append-locks")).isDirectory()).toBe(true);
	});

	it.skipIf(process.platform === "win32")("retains scrubbed lookalikes outside the append lock root", async () => {
		const dir = fs.realpathSync(await makeTempDir("gjc-lock-lookalike-"));
		const name = `gjc-${"a".repeat(64)}.append-lock`;
		const lock = new FileSessionStorage().acquireExclusiveLockSync(path.join(dir, name));
		expect(lock).toBeDefined();
		lock!.releaseSync();
		const retained = fs.readdirSync(dir).filter(entry => entry.startsWith(`${name}.reap-`));
		expect(retained).toHaveLength(1);
		expect(fs.statSync(path.join(dir, retained[0]!)).size).toBe(0);
	});

	it.skipIf(process.platform === "win32")("leaves no reap files after repeated buffered appends", async () => {
		const home = fs.realpathSync(await makeTempDir("gjc-append-lock-reap-home-"));
		const sessions = fs.realpathSync(await makeTempDir("gjc-append-lock-reap-session-"));
		const transcript = path.join(sessions, "session.jsonl");
		const lockRoot = path.join(home, ".gjc", "runtime", "append-locks");
		const sentinel = `gjc-${"0".repeat(64)}.append-lock.reap-00000000-0000-4000-8000-000000000000`;
		const sentinelPath = path.join(lockRoot, sentinel);
		const storage = new FileSessionStorage();
		const homedir = vi.spyOn(os, "homedir").mockReturnValue(home);
		try {
			storage.writeTextSync(transcript, "existing\n");
			const writer = storage.openBufferedWriter(transcript, {
				appendLock: lockPath => storage.acquireExclusiveLockSync(lockPath),
			});
			try {
				fs.writeFileSync(sentinelPath, "unrelated\n", { mode: 0o600 });
				for (const line of ["first\n", "second\n", "third\n"]) {
					writer.writeLineSync(line);
					writer.flushSync();
					expect(fs.readdirSync(lockRoot)).toEqual([sentinel]);
				}
				writer.writeLineSync("on close\n");
			} finally {
				writer.closeSync();
			}
			expect(fs.readdirSync(lockRoot)).toEqual([sentinel]);
			expect(fs.readFileSync(sentinelPath, "utf8")).toBe("unrelated\n");
			expect(storage.readTextSync(transcript)).toBe("existing\nfirst\nsecond\nthird\non close\n");
		} finally {
			homedir.mockRestore();
		}
	});

	it.skipIf(process.platform === "win32")(
		"cleans contended owner staging and preserves the live append lock",
		async () => {
			const home = fs.realpathSync(await makeTempDir("gjc-append-lock-contended-home-"));
			const sessions = fs.realpathSync(await makeTempDir("gjc-append-lock-contended-session-"));
			const transcript = path.join(sessions, "session.jsonl");
			const lockRoot = path.join(home, ".gjc", "runtime", "append-locks");
			const storage = new FileSessionStorage();
			const homedir = vi.spyOn(os, "homedir").mockReturnValue(home);
			let contended = false;
			try {
				const writer = storage.openBufferedWriter(transcript, {
					appendLock: lockPath => {
						if (contended) return storage.acquireExclusiveLockSync(lockPath);
						const owner = storage.acquireExclusiveLockSync(lockPath)!;
						try {
							const inode = fs.lstatSync(lockPath, { bigint: true }).ino;
							const ownerText = storage.readTextSync(lockPath);
							const contender = storage.acquireExclusiveLockSync(lockPath);
							expect(contender).toBeUndefined();
							expect(fs.readdirSync(lockRoot)).toEqual([path.basename(lockPath)]);
							expect(fs.lstatSync(lockPath, { bigint: true }).ino).toBe(inode);
							expect(storage.readTextSync(lockPath)).toBe(ownerText);
							contended = true;
							return contender;
						} finally {
							// Release only after observing the failed acquisition, so the writer can retry immediately.
							owner.releaseSync();
						}
					},
				});
				try {
					writer.writeLineSync("after contention\n");
					writer.flushSync();
				} finally {
					writer.closeSync();
				}
				expect(contended).toBe(true);
				expect(fs.readdirSync(lockRoot)).toEqual([]);
				expect(storage.readTextSync(transcript)).toBe("after contention\n");
			} finally {
				homedir.mockRestore();
			}
		},
	);

	it("secures a pre-existing .gjc parent of the lock namespace to owner-only", async () => {
		if (process.platform === "win32") return;
		const home = fs.realpathSync(await makeTempDir("gjc-append-lock-gjc-mode-"));
		const transcript = path.join(await makeTempDir("gjc-append-lock-gjc-mode-session-"), "session.jsonl");
		fs.mkdirSync(path.join(home, ".gjc"));
		fs.chmodSync(path.join(home, ".gjc"), 0o777);
		vi.spyOn(os, "homedir").mockReturnValue(home);
		try {
			new FileSessionStorage().openWriter(transcript, { appendLock: () => ({ releaseSync() {} }) }).closeSync();
		} finally {
			vi.restoreAllMocks();
		}
		expect(fs.statSync(path.join(home, ".gjc")).mode & 0o777).toBe(0o700);
	});

	it("keys case aliases of a not-yet-created transcript to one append lock", async () => {
		if (process.platform === "win32") return;
		const home = fs.realpathSync(await makeTempDir("gjc-append-lock-first-open-home-"));
		const sessions = await makeTempDir("gjc-append-lock-first-open-session-");
		const lockPaths: string[] = [];
		vi.spyOn(os, "homedir").mockReturnValue(home);
		try {
			// Each spelling is opened while no transcript exists yet: concurrent first openers
			// cannot learn the on-disk spelling, so the key itself must agree.
			for (const name of ["Fresh.jsonl", "FRESH.jsonl"]) {
				const transcript = path.join(sessions, name);
				new FileSessionStorage()
					.openWriter(transcript, {
						appendLock: lockPath => {
							lockPaths.push(lockPath);
							return { releaseSync() {} };
						},
					})
					.writeLineSync("entry\n");
				fs.rmSync(transcript);
			}
		} finally {
			vi.restoreAllMocks();
		}
		expect(lockPaths).toHaveLength(2);
		expect(lockPaths[0]).toBe(lockPaths[1]);
	});

	it.each([
		["world-writable", 0o777],
		["group-writable through a foreign group", 0o770],
	] as const)("refuses an append-lock namespace under a %s home", async (_label, mode) => {
		if (process.platform === "win32") return;
		const home = fs.realpathSync(await makeTempDir("gjc-append-lock-shared-home-"));
		const transcript = path.join(await makeTempDir("gjc-append-lock-shared-session-"), "session.jsonl");
		fs.chmodSync(home, mode);
		if (mode === 0o770) {
			const foreignGid = process.getgroups?.().find(gid => gid !== process.getgid?.());
			if (foreignGid === undefined) return;
			fs.chownSync(home, process.getuid?.() ?? -1, foreignGid);
		}
		vi.spyOn(os, "homedir").mockReturnValue(home);
		try {
			expect(() =>
				new FileSessionStorage().openWriter(transcript, { appendLock: () => ({ releaseSync() {} }) }),
			).toThrow(/append_lock_home_shared_writable/);
		} finally {
			vi.restoreAllMocks();
		}
		expect(fs.existsSync(path.join(home, ".gjc"))).toBe(false);
	});

	it("accepts a sticky world-writable home", async () => {
		if (process.platform === "win32") return;
		const home = fs.realpathSync(await makeTempDir("gjc-append-lock-sticky-home-"));
		const transcript = path.join(await makeTempDir("gjc-append-lock-sticky-session-"), "session.jsonl");
		fs.chmodSync(home, 0o1777);
		vi.spyOn(os, "homedir").mockReturnValue(home);
		try {
			new FileSessionStorage().openWriter(transcript, { appendLock: () => ({ releaseSync() {} }) }).closeSync();
		} finally {
			vi.restoreAllMocks();
		}
		expect(fs.statSync(path.join(home, ".gjc", "runtime", "append-locks")).isDirectory()).toBe(true);
	});

	it("refuses to acquire an append lock after the prepared lock directory was replaced", async () => {
		if (process.platform === "win32") return;
		const home = fs.realpathSync(await makeTempDir("gjc-append-lock-swap-home-"));
		const transcript = path.join(await makeTempDir("gjc-append-lock-swap-session-"), "session.jsonl");
		const runtime = path.join(home, ".gjc", "runtime");
		const storage = new FileSessionStorage();
		const lockPaths: string[] = [];
		vi.spyOn(os, "homedir").mockReturnValue(home);
		try {
			const writer = storage.openWriter(transcript, {
				appendLock: lockPath => {
					lockPaths.push(lockPath);
					return storage.acquireExclusiveLockSync(lockPath);
				},
			});
			// Swap in a fresh, real, empty namespace at the same lexical path after setup:
			// a writer that followed it would hold a lock no other writer can see.
			fs.renameSync(runtime, `${runtime}.old`);
			fs.mkdirSync(path.join(runtime, "append-locks"), { recursive: true, mode: 0o700 });
			expect(() => writer.writeLineSync("entry\n")).toThrow(/append_lock_root_changed/);
			expect(lockPaths).toEqual([]);
			expect(fs.readFileSync(transcript, "utf8")).toBe("");
		} finally {
			vi.restoreAllMocks();
		}
	});
});

describe("staged streaming writers (immutable destinations)", () => {
	it("file backend: stream, patch same-length in place, publish no-replace", async () => {
		const dir = await makeTempDir("gjc-staged-file-");
		const destination = path.join(dir, "fork.jsonl");
		const file = new FileSessionStorage();

		const writer = file.openStagedWriter!(destination);
		for (const line of sampleLines) writer.writeLine(Buffer.from(line, "utf8"));
		// Same-length patch applied in place without an overlay pass.
		writer.patchLine(0, Buffer.from("ALPHA", "utf8"));
		writer.seekToLine(3);
		writer.flush();
		writer.fsync();
		writer.closeSync();
		writer.publishNoReplace();

		expect(file.readTextSync(destination)).toBe("ALPHA\nbeta\ngamma-delta\nepsilon\n");
	});

	it("file backend: patches high ordinals without retaining per-line offsets", async () => {
		const dir = await makeTempDir("gjc-staged-many-lines-");
		const destination = path.join(dir, "fork.jsonl");
		const file = new FileSessionStorage();
		const writer = file.openStagedWriter!(destination);
		for (let ordinal = 0; ordinal < 20_000; ordinal++) writer.writeLine(Buffer.from("value", "utf8"));
		writer.patchLine(19_999, Buffer.from("VALUE", "utf8"));
		writer.closeSync();
		writer.publishNoReplace();
		const lines = file.readTextSync(destination).trimEnd().split("\n");
		expect(lines).toHaveLength(20_000);
		expect(lines.at(-1)).toBe("VALUE");
	});

	it("file backend: different-length patches are applied by the bounded publish-time overlay pass", async () => {
		const dir = await makeTempDir("gjc-staged-overlay-");
		const destination = path.join(dir, "fork.jsonl");
		const file = new FileSessionStorage();

		const writer = file.openStagedWriter!(destination);
		for (const line of sampleLines) writer.writeLine(Buffer.from(line, "utf8"));
		writer.patchLine(0, Buffer.from("longer replacement", "utf8"));
		writer.patchLine(2, Buffer.from("x", "utf8"));
		writer.closeSync();
		writer.publishNoReplace();

		expect(file.readTextSync(destination)).toBe("longer replacement\nbeta\nx\nepsilon\n");
	});

	it("no-replace never overwrites an existing destination", async () => {
		const dir = await makeTempDir("gjc-staged-conflict-");
		const destination = path.join(dir, "fork.jsonl");
		const file = new FileSessionStorage();
		file.writeTextSync(destination, "existing\n");
		const writer = file.openStagedWriter!(destination);
		writer.writeLine(Buffer.from("new", "utf8"));
		writer.closeSync();
		expect(() => writer.publishNoReplace()).toThrow("staged_publish_rejected");
		expect(file.readTextSync(destination)).toBe("existing\n");
	});

	it("requires close before publish and rejects unknown ordinals", async () => {
		const dir = await makeTempDir("gjc-staged-close-");
		const destination = path.join(dir, "fork.jsonl");
		const file = new FileSessionStorage();
		const writer = file.openStagedWriter!(destination);
		writer.writeLine(Buffer.from("one", "utf8"));
		expect(() => writer.publishNoReplace()).toThrow("must be closed");
		expect(() => writer.patchLine(5, Buffer.from("x", "utf8"))).toThrow(RangeError);
		expect(() => writer.seekToLine(9)).toThrow(RangeError);
		writer.closeSync();
		writer.publishNoReplace();
		expect(file.readTextSync(destination)).toBe("one\n");
	});

	it("memory backend mirrors the file contract (parity)", async () => {
		const memory = new MemorySessionStorage();
		const destination = "/sessions/fork.jsonl";
		const writer = memory.openStagedWriter!(destination);
		for (const line of sampleLines) writer.writeLine(Buffer.from(line, "utf8"));
		writer.patchLine(0, Buffer.from("ALPHA", "utf8"));
		writer.patchLine(1, Buffer.from("very different length", "utf8"));
		writer.closeSync();
		writer.publishNoReplace();
		expect(memory.readTextSync(destination)).toBe("ALPHA\nvery different length\ngamma-delta\nepsilon\n");

		const conflict = memory.openStagedWriter!(destination);
		conflict.writeLine(Buffer.from("late", "utf8"));
		conflict.closeSync();
		expect(() => conflict.publishNoReplace()).toThrow("destination_conflict");
		expect(memory.readTextSync(destination)).toBe("ALPHA\nvery different length\ngamma-delta\nepsilon\n");
	});

	it("bounded overlay: aggregated different-length patches cannot exceed the limit", async () => {
		const memory = new MemorySessionStorage();
		const destination = "/sessions/overflow.jsonl";
		const writer = memory.openStagedWriter!(destination);
		writer.writeLine(Buffer.from("seed", "utf8"));
		const oversized = Buffer.alloc(STAGED_WRITER_PATCH_LIMIT_BYTES + 1, 0x61);
		expect(() => writer.patchLine(0, oversized)).toThrow("staged_overlay_capacity_exceeded");
	});

	it("bounded overlay: zero-length patches cannot grow the patch map without limit", () => {
		const memory = new MemorySessionStorage();
		const writer = memory.openStagedWriter!("/sessions/patch-count.jsonl");
		for (let ordinal = 0; ordinal <= STAGED_WRITER_PATCH_MAX_COUNT; ordinal++)
			writer.writeLine(Buffer.from("x", "utf8"));
		for (let ordinal = 0; ordinal < STAGED_WRITER_PATCH_MAX_COUNT; ordinal++)
			writer.patchLine(ordinal, Buffer.alloc(0));
		expect(() => writer.patchLine(STAGED_WRITER_PATCH_MAX_COUNT, Buffer.alloc(0))).toThrow(
			"staged_overlay_capacity_exceeded",
		);
	});

	it("memory staging rejects retained line bytes beyond its fixed bound", () => {
		const memory = new MemorySessionStorage();
		const writer = memory.openStagedWriter!("/sessions/memory-cap.jsonl");
		writer.writeLine(Buffer.alloc(STAGED_MEMORY_WRITER_MAX_BYTES - 1));
		expect(() => writer.writeLine(Buffer.alloc(0))).toThrow("staged_memory_capacity_exceeded");
	});
});

describe("exact staged replacement", () => {
	it("rejects a destination changed after staging", async () => {
		const dir = await makeTempDir("gjc-staged-exact-");
		const destination = path.join(dir, "session.jsonl");
		const source = path.join(dir, "selection.tmp");
		const file = new FileSessionStorage();
		file.writeTextSync(destination, "old\n");
		file.writeTextSync(source, "new\n");
		const expected = {
			stat: file.statSync(destination),
			sha256: createHash("sha256").update("old\n").digest("hex"),
		};
		file.writeTextSync(destination, "foreign\n");
		expect(file.replaceExactSync(source, destination, expected)).toBe(false);
		expect(file.readTextSync(destination)).toBe("foreign\n");
		expect(file.readTextSync(source)).toBe("new\n");

		const current = {
			stat: file.statSync(destination),
			sha256: createHash("sha256").update("foreign\n").digest("hex"),
		};
		expect(file.replaceExactSync(source, destination, current)).toBe(true);
		expect(file.readTextSync(destination)).toBe("new\n");
	});
});

describe("commit-marker checked create/replace", () => {
	const markerBytes = (gen: number): Uint8Array => Buffer.from(`{"gen":${gen}}\n`, "utf8");
	const markerHash = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

	it("file backend: create only while missing; a second create aborts", async () => {
		const dir = await makeTempDir("gjc-marker-create-");
		const markerPath = path.join(dir, "session.jsonl.spill.commit");
		const file = new FileSessionStorage();

		expect(readSessionCommitMarkerSync(file, markerPath)).toEqual({ kind: "missing" });
		createSessionCommitMarkerCheckedSync(file, markerPath, markerBytes(0));
		const state = readSessionCommitMarkerSync(file, markerPath);
		expect(state.kind).toBe("present");
		if (state.kind === "present") expect(state.rawBytesSha256).toBe(markerHash(markerBytes(0)));

		expect(() => createSessionCommitMarkerCheckedSync(file, markerPath, markerBytes(1))).toThrow(
			"commit_marker_expected_missing",
		);
		// A failed create leaves the original marker untouched and no temp debris.
		const after = readSessionCommitMarkerSync(file, markerPath);
		expect(after.kind).toBe("present");
		if (after.kind === "present") expect(after.rawBytesSha256).toBe(markerHash(markerBytes(0)));
		expect(fs.readdirSync(dir).filter(name => name.endsWith(".tmp"))).toEqual([]);
	});

	it("file backend: zero-byte marker writes fail closed", async () => {
		const dir = await makeTempDir("gjc-marker-short-write-");
		const markerPath = path.join(dir, "session.jsonl.spill.commit");
		const file = new FileSessionStorage();
		const createWrite = vi.spyOn(fs, "writeSync").mockReturnValueOnce(0);
		try {
			expect(() => createSessionCommitMarkerCheckedSync(file, markerPath, markerBytes(0))).toThrow("Short write");
		} finally {
			createWrite.mockRestore();
		}
		expect(readSessionCommitMarkerSync(file, markerPath)).toEqual({ kind: "missing" });
		createSessionCommitMarkerCheckedSync(file, markerPath, markerBytes(0));
		const current = readSessionCommitMarkerSync(file, markerPath);
		if (current.kind !== "present") throw new Error("Expected a present marker");
		const replaceWrite = vi.spyOn(fs, "writeSync").mockReturnValueOnce(0);
		try {
			expect(() =>
				replaceSessionCommitMarkerCheckedSync(file, markerPath, markerBytes(1), {
					rawBytesSha256: current.rawBytesSha256,
					descriptorIdentity: current.stat,
				}),
			).toThrow("Short write");
		} finally {
			replaceWrite.mockRestore();
		}
		const retained = readSessionCommitMarkerSync(file, markerPath);
		expect(retained.kind).toBe("present");
		if (retained.kind === "present") expect(retained.rawBytesSha256).toBe(current.rawBytesSha256);
	});

	it("file backend: temp fsync failure publishes no marker and leaves no temp debris", async () => {
		const dir = await makeTempDir("gjc-marker-temp-fsync-");
		const markerPath = path.join(dir, "session.jsonl.spill.commit");
		const file = new FileSessionStorage();
		const fsync = vi.spyOn(fs, "fsyncSync").mockImplementationOnce(() => {
			throw new Error("injected_temp_fsync_failure");
		});
		try {
			expect(() => createSessionCommitMarkerCheckedSync(file, markerPath, markerBytes(0))).toThrow(
				"injected_temp_fsync_failure",
			);
			expect(readSessionCommitMarkerSync(file, markerPath)).toEqual({ kind: "missing" });
			expect(fs.readdirSync(dir).filter(name => name.endsWith(".tmp"))).toEqual([]);
		} finally {
			fsync.mockRestore();
		}
		createSessionCommitMarkerCheckedSync(file, markerPath, markerBytes(1));
		const recovered = readSessionCommitMarkerSync(file, markerPath);
		expect(recovered.kind).toBe("present");
		if (recovered.kind === "present") expect(recovered.rawBytesSha256).toBe(markerHash(markerBytes(1)));
	});

	it("file backend: directory fsync failure leaves a valid published marker for exact recovery", async () => {
		if (process.platform === "win32") return;
		const dir = await makeTempDir("gjc-marker-directory-fsync-");
		const markerPath = path.join(dir, "session.jsonl.spill.commit");
		const file = new FileSessionStorage();
		const realFsync = fs.fsyncSync;
		let calls = 0;
		const fsync = vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
			calls++;
			if (calls === 2) throw new Error("injected_directory_fsync_failure");
			return realFsync(fd);
		});
		try {
			expect(() => createSessionCommitMarkerCheckedSync(file, markerPath, markerBytes(0))).toThrow(
				"injected_directory_fsync_failure",
			);
		} finally {
			fsync.mockRestore();
		}
		const published = readSessionCommitMarkerSync(file, markerPath);
		expect(published.kind).toBe("present");
		if (published.kind === "present") expect(published.rawBytesSha256).toBe(markerHash(markerBytes(0)));
		expect(fs.readdirSync(dir).filter(name => name.endsWith(".tmp"))).toEqual([]);
	});
	it("file backend: replacement temp fsync failure preserves the marker and leaves no debris", async () => {
		const dir = await makeTempDir("gjc-marker-replace-temp-fsync-");
		const markerPath = path.join(dir, "session.jsonl.spill.commit");
		const file = new FileSessionStorage();
		createSessionCommitMarkerCheckedSync(file, markerPath, markerBytes(0));
		const current = readSessionCommitMarkerSync(file, markerPath);
		if (current.kind !== "present") throw new Error("Expected a present marker");
		const fsync = vi.spyOn(fs, "fsyncSync").mockImplementationOnce(() => {
			throw new Error("injected_replace_temp_fsync_failure");
		});
		try {
			expect(() =>
				replaceSessionCommitMarkerCheckedSync(file, markerPath, markerBytes(1), {
					rawBytesSha256: current.rawBytesSha256,
					descriptorIdentity: current.stat,
				}),
			).toThrow("injected_replace_temp_fsync_failure");
		} finally {
			fsync.mockRestore();
		}
		const retained = readSessionCommitMarkerSync(file, markerPath);
		expect(retained.kind).toBe("present");
		if (retained.kind === "present") expect(retained.rawBytesSha256).toBe(current.rawBytesSha256);
		expect(fs.readdirSync(dir).filter(name => name.endsWith(".tmp"))).toEqual([]);
	});
	it("file backend: replacement directory fsync failure leaves the exact new marker recoverable", async () => {
		if (process.platform === "win32") return;
		const dir = await makeTempDir("gjc-marker-replace-directory-fsync-");
		const markerPath = path.join(dir, "session.jsonl.spill.commit");
		const file = new FileSessionStorage();
		createSessionCommitMarkerCheckedSync(file, markerPath, markerBytes(0));
		const current = readSessionCommitMarkerSync(file, markerPath);
		if (current.kind !== "present") throw new Error("Expected a present marker");
		const realFsync = fs.fsyncSync;
		let calls = 0;
		const fsync = vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
			calls++;
			if (calls === 2) throw new Error("injected_replace_directory_fsync_failure");
			return realFsync(fd);
		});
		try {
			expect(() =>
				replaceSessionCommitMarkerCheckedSync(file, markerPath, markerBytes(1), {
					rawBytesSha256: current.rawBytesSha256,
					descriptorIdentity: current.stat,
				}),
			).toThrow("injected_replace_directory_fsync_failure");
		} finally {
			fsync.mockRestore();
		}
		const published = readSessionCommitMarkerSync(file, markerPath);
		expect(published.kind).toBe("present");
		if (published.kind === "present") expect(published.rawBytesSha256).toBe(markerHash(markerBytes(1)));
		expect(fs.readdirSync(dir).filter(name => name.endsWith(".tmp"))).toEqual([]);
	});
	it("file backend: replace only on exact present raw/hash + descriptor identity match", async () => {
		const dir = await makeTempDir("gjc-marker-replace-");
		const markerPath = path.join(dir, "session.jsonl.spill.commit");
		const file = new FileSessionStorage();
		createSessionCommitMarkerCheckedSync(file, markerPath, markerBytes(0));
		const state = readSessionCommitMarkerSync(file, markerPath);
		expect(state.kind).toBe("present");
		if (state.kind !== "present") throw new Error("Expected a present marker");

		replaceSessionCommitMarkerCheckedSync(file, markerPath, markerBytes(1), {
			rawBytesSha256: state.rawBytesSha256,
			descriptorIdentity: state.stat,
		});
		const replaced = readSessionCommitMarkerSync(file, markerPath);
		expect(replaced.kind).toBe("present");
		if (replaced.kind === "present") expect(replaced.rawBytesSha256).toBe(markerHash(markerBytes(1)));
	});

	it("file backend: wrong raw hash aborts and never touches the marker", async () => {
		const dir = await makeTempDir("gjc-marker-hash-");
		const markerPath = path.join(dir, "session.jsonl.spill.commit");
		const file = new FileSessionStorage();
		createSessionCommitMarkerCheckedSync(file, markerPath, markerBytes(0));
		const state = readSessionCommitMarkerSync(file, markerPath);
		if (state.kind !== "present") throw new Error("Expected a present marker");

		expect(() =>
			replaceSessionCommitMarkerCheckedSync(file, markerPath, markerBytes(1), {
				rawBytesSha256: markerHash(markerBytes(99)),
				descriptorIdentity: state.stat,
			}),
		).toThrow("commit_marker_raw_hash_mismatch");
		const after = readSessionCommitMarkerSync(file, markerPath);
		if (after.kind !== "present") throw new Error("Expected a present marker");
		expect(after.rawBytesSha256).toBe(state.rawBytesSha256);
	});

	it("file backend: stale descriptor identity aborts", async () => {
		const dir = await makeTempDir("gjc-marker-stale-");
		const markerPath = path.join(dir, "session.jsonl.spill.commit");
		const file = new FileSessionStorage();
		createSessionCommitMarkerCheckedSync(file, markerPath, markerBytes(0));
		const state = readSessionCommitMarkerSync(file, markerPath);
		if (state.kind !== "present") throw new Error("Expected a present marker");

		// Mutate the marker object after capture (longer payload so size must differ).
		file.writeTextSync(markerPath, `${Buffer.from(markerBytes(5)).toString("utf8")}trailing\n`);
		expect(() =>
			replaceSessionCommitMarkerCheckedSync(file, markerPath, markerBytes(1), {
				rawBytesSha256: state.rawBytesSha256,
				descriptorIdentity: state.stat,
			}),
		).toThrow("commit_marker_raw_hash_mismatch");
		expect(file.readTextSync(markerPath)).toBe(`${Buffer.from(markerBytes(5)).toString("utf8")}trailing\n`);
	});

	it("file backend: a stale concurrent publisher cannot overwrite the winning marker", async () => {
		const dir = await makeTempDir("gjc-marker-concurrent-");
		const markerPath = path.join(dir, "session.jsonl.spill.commit");
		const file = new FileSessionStorage();
		createSessionCommitMarkerCheckedSync(file, markerPath, markerBytes(0));
		const sharedExpectation = readSessionCommitMarkerSync(file, markerPath);
		if (sharedExpectation.kind !== "present") throw new Error("Expected a present marker");
		const expected = {
			rawBytesSha256: sharedExpectation.rawBytesSha256,
			descriptorIdentity: sharedExpectation.stat,
		};
		replaceSessionCommitMarkerCheckedSync(file, markerPath, markerBytes(1), expected);
		expect(() => replaceSessionCommitMarkerCheckedSync(file, markerPath, markerBytes(2), expected)).toThrow(
			"commit_marker_raw_hash_mismatch",
		);
		const winner = readSessionCommitMarkerSync(file, markerPath);
		expect(winner.kind).toBe("present");
		if (winner.kind === "present") expect(winner.rawBytesSha256).toBe(markerHash(markerBytes(1)));
	});
	it("file backend: simultaneous publishers admit exactly one checked replacement", async () => {
		const dir = await makeTempDir("gjc-marker-concurrent-process-");
		const markerPath = path.join(dir, "session.spill.commit");
		const file = new FileSessionStorage();
		createSessionCommitMarkerCheckedSync(file, markerPath, markerBytes(0));
		const worker = path.join(import.meta.dir, "fixtures", "session-memory-marker-race-worker.ts");
		const spawnPublisher = (publisher: string, generation: number) =>
			Bun.spawn({
				cmd: [process.execPath, worker],
				env: {
					...process.env,
					GJC_MARKER_RACE_ROOT: dir,
					GJC_MARKER_RACE_PUBLISHER: publisher,
					GJC_MARKER_RACE_GENERATION: String(generation),
				},
				stdout: "pipe",
				stderr: "pipe",
			});
		const left = spawnPublisher("left", 1);
		const right = spawnPublisher("right", 2);
		for (let attempt = 0; attempt < 5_000; attempt++) {
			if (fs.existsSync(path.join(dir, "ready-left")) && fs.existsSync(path.join(dir, "ready-right"))) break;
			await Bun.sleep(1);
		}
		expect(fs.existsSync(path.join(dir, "ready-left"))).toBe(true);
		expect(fs.existsSync(path.join(dir, "ready-right"))).toBe(true);
		fs.writeFileSync(path.join(dir, "go"), "go\n");
		const [leftExit, rightExit] = await Promise.all([left.exited, right.exited]);
		const [leftOutput, rightOutput, leftError, rightError] = await Promise.all([
			new Response(left.stdout).text(),
			new Response(right.stdout).text(),
			new Response(left.stderr).text(),
			new Response(right.stderr).text(),
		]);
		expect(leftExit, leftError).toBe(0);
		expect(rightExit, rightError).toBe(0);
		const results = [leftOutput, rightOutput].map(
			text => JSON.parse(text) as { outcome: "published" | "rejected"; generation: number; error?: string },
		);
		expect(
			results.filter(result => result.outcome === "published"),
			JSON.stringify(results),
		).toHaveLength(1);
		expect(results.filter(result => result.outcome === "rejected")).toHaveLength(1);
		expect(results.find(result => result.outcome === "rejected")?.error).toMatch(/commit_marker_/);
		const winner = results.find(result => result.outcome === "published")!;
		const state = readSessionCommitMarkerSync(file, markerPath);
		expect(state.kind).toBe("present");
		if (state.kind === "present") expect(state.rawBytesSha256).toBe(markerHash(markerBytes(winner.generation)));
		expect(fs.readdirSync(dir).filter(name => name.endsWith(".tmp"))).toEqual([]);
	});
	it("file backend: corrupt-present is present, never missing, and replaceable by exact raw bytes", async () => {
		const dir = await makeTempDir("gjc-marker-corrupt-");
		const markerPath = path.join(dir, "session.jsonl.spill.commit");
		const file = new FileSessionStorage();
		const corrupt = Buffer.from("not-json{{{{", "utf8");
		file.writeTextSync(markerPath, corrupt.toString("utf8"));

		const state = readSessionCommitMarkerSync(file, markerPath);
		expect(state.kind).toBe("present");
		if (state.kind !== "present") throw new Error("Expected a present marker");
		expect(state.rawBytesSha256).toBe(markerHash(corrupt));

		replaceSessionCommitMarkerCheckedSync(file, markerPath, markerBytes(1), {
			rawBytesSha256: state.rawBytesSha256,
			descriptorIdentity: state.stat,
		});
		const after = readSessionCommitMarkerSync(file, markerPath);
		if (after.kind !== "present") throw new Error("Expected a present marker");
		expect(after.rawBytesSha256).toBe(markerHash(markerBytes(1)));
	});

	it("file backend: replace when the marker is missing aborts", async () => {
		const dir = await makeTempDir("gjc-marker-missing-");
		const markerPath = path.join(dir, "session.jsonl.spill.commit");
		const file = new FileSessionStorage();
		expect(() =>
			replaceSessionCommitMarkerCheckedSync(file, markerPath, markerBytes(1), {
				rawBytesSha256: markerHash(markerBytes(1)),
				descriptorIdentity: file.statSync(dir),
			}),
		).toThrow("commit_marker_expected_present");
	});

	it("memory backend mirrors create/replace parity (missing/present/hash/identity aborts)", async () => {
		const memory = new MemorySessionStorage();
		const markerPath = "/sessions/session.jsonl.spill.commit";

		expect(readSessionCommitMarkerSync(memory, markerPath)).toEqual({ kind: "missing" });
		createSessionCommitMarkerCheckedSync(memory, markerPath, markerBytes(0));
		expect(() => createSessionCommitMarkerCheckedSync(memory, markerPath, markerBytes(1))).toThrow(
			"commit_marker_expected_missing",
		);

		const state = readSessionCommitMarkerSync(memory, markerPath);
		if (state.kind !== "present") throw new Error("Expected a present marker");
		expect(state.rawBytesSha256).toBe(markerHash(markerBytes(0)));

		expect(() =>
			replaceSessionCommitMarkerCheckedSync(memory, markerPath, markerBytes(1), {
				rawBytesSha256: markerHash(markerBytes(99)),
				descriptorIdentity: state.stat,
			}),
		).toThrow("commit_marker_raw_hash_mismatch");

		// Stale identity: overwrite with a longer payload after capture.
		memory.writeTextSync(markerPath, `${Buffer.from(markerBytes(5)).toString("utf8")}trailing\n`);
		expect(() =>
			replaceSessionCommitMarkerCheckedSync(memory, markerPath, markerBytes(1), {
				rawBytesSha256: state.rawBytesSha256,
				descriptorIdentity: state.stat,
			}),
		).toThrow("commit_marker_raw_hash_mismatch");

		// Exact present match replaces successfully.
		const current = readSessionCommitMarkerSync(memory, markerPath);
		if (current.kind !== "present") throw new Error("Expected a present marker");
		replaceSessionCommitMarkerCheckedSync(memory, markerPath, markerBytes(1), {
			rawBytesSha256: current.rawBytesSha256,
			descriptorIdentity: current.stat,
		});
		const replaced = readSessionCommitMarkerSync(memory, markerPath);
		if (replaced.kind !== "present") throw new Error("Expected a present marker");
		expect(replaced.rawBytesSha256).toBe(markerHash(markerBytes(1)));

		// Corrupt-present parity on the memory backend.
		const corruptPath = "/sessions/other.jsonl.spill.commit";
		memory.writeTextSync(corruptPath, "corrupt{{");
		const corruptState = readSessionCommitMarkerSync(memory, corruptPath);
		expect(corruptState.kind).toBe("present");
		if (corruptState.kind !== "present") throw new Error("Expected a present marker");
		expect(corruptState.rawBytesSha256).toBe(markerHash(Buffer.from("corrupt{{", "utf8")));
	});
});

describe("derived sidecar lifecycle cleanup", () => {
	it("removes derived siblings for file and memory storage", async () => {
		const dir = await makeTempDir("gjc-sidecar-delete-");
		const sessionPath = path.join(dir, "session.jsonl");
		const file = new FileSessionStorage();
		file.writeTextSync(sessionPath, "{}\n");
		file.writeTextSync(`${sessionPath}.spill.idx`, "index\n");
		file.writeTextSync(`${sessionPath}.spill.tail`, "tail\n");
		await file.deleteSessionWithArtifacts(sessionPath);
		expect(file.existsSync(sessionPath)).toBe(false);
		expect(file.existsSync(`${sessionPath}.spill.idx`)).toBe(false);
		expect(file.existsSync(`${sessionPath}.spill.tail`)).toBe(false);

		const memory = new MemorySessionStorage();
		memory.writeTextSync(sessionPath, "{}\n");
		memory.writeTextSync(`${sessionPath}.spill.idx`, "index\n");
		memory.writeTextSync(`${sessionPath}.spill.commit`, "commit\n");
		const memoryArtifactDir = sessionPath.slice(0, -6);
		const memoryBuildLock = `${memoryArtifactDir}/.session-memory.spill.build-lock`;
		const memoryStagedOwner = `${memoryBuildLock}.owner.owner.tmp`;
		memory.writeTextSync(memoryBuildLock, "lock\n");
		memory.writeTextSync(memoryStagedOwner, "owner\n");
		await memory.deleteSessionWithArtifacts(sessionPath);
		expect(memory.existsSync(sessionPath)).toBe(false);
		expect(memory.existsSync(`${sessionPath}.spill.idx`)).toBe(false);
		expect(memory.existsSync(`${sessionPath}.spill.commit`)).toBe(false);
		expect(memory.existsSync(memoryBuildLock)).toBe(false);
		expect(memory.existsSync(memoryStagedOwner)).toBe(false);
	});

	it("leaves no spill debris across 100 create-delete cycles", async () => {
		const dir = await makeTempDir("gjc-sidecar-cycles-");
		const file = new FileSessionStorage();
		const memory = new MemorySessionStorage();
		for (let cycle = 0; cycle < 100; cycle++) {
			const fileSession = path.join(dir, `session-${cycle}.jsonl`);
			file.writeTextSync(fileSession, "{}\n");
			file.writeTextSync(`${fileSession}.spill.idx`, "index\n");
			file.writeTextSync(`${fileSession}.spill.buckets`, "buckets\n");
			await file.deleteSessionWithArtifacts(fileSession);

			const memorySession = `/sessions/session-${cycle}.jsonl`;
			memory.writeTextSync(memorySession, "{}\n");
			memory.writeTextSync(`${memorySession}.spill.tail`, "tail\n");
			memory.writeTextSync(`${memorySession}.spill.overlay-${cycle}.tmp`, "overlay\n");
			await memory.deleteSessionWithArtifacts(memorySession);
		}
		expect(file.listFilesSync(dir, "*.spill.*")).toEqual([]);
		expect(memory.listFilesSync("/sessions", "*.spill.*")).toEqual([]);
	});
});
