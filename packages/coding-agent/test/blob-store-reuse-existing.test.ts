import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	BlobCorruptError,
	BlobStore,
	listCanonicalBlobs,
	removeCanonicalBlob,
} from "@gajae-code/coding-agent/session/blob-store";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-blob-reuse-"));
	tempDirs.push(dir);
	return dir;
}

function sha256Hex(data: Buffer): string {
	return new Bun.SHA256().update(data).digest("hex");
}

function ebusyError(): NodeJS.ErrnoException {
	const error = new Error("EBUSY: resource busy or locked") as NodeJS.ErrnoException;
	error.code = "EBUSY";
	error.syscall = "open";
	return error;
}

function precreateBlob(dir: string, data: Buffer): string {
	const hash = sha256Hex(data);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const blobPath = path.join(dir, hash);
	fs.writeFileSync(blobPath, data, { mode: 0o600 });
	// Pin an old mtime so any rewrite is observable even within the same millisecond.
	const oldTime = new Date(1_000_000);
	fs.utimesSync(blobPath, oldTime, oldTime);
	return blobPath;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe("BlobStore reuses an existing valid blob without writing", () => {
	it("putSync skips the write (EBUSY-like failure never occurs) and preserves the existing file", () => {
		const dir = makeTempDir();
		const store = new BlobStore(dir);
		const data = Buffer.from("existing image bytes", "utf8");
		const hash = sha256Hex(data);
		const blobPath = precreateBlob(dir, data);
		const beforeStat = fs.statSync(blobPath);

		const realWriteFileSync = fs.writeFileSync;
		const writeSyncSpy = spyOn(fs, "writeFileSync").mockImplementation(((
			...args: Parameters<typeof fs.writeFileSync>
		) => {
			if (String(args[0]) === blobPath) throw ebusyError();
			return realWriteFileSync(...args);
		}) as typeof fs.writeFileSync);
		try {
			const result = store.putSync(Buffer.from(data));

			expect(result.hash).toBe(hash);
			expect(result.path).toBe(blobPath);
			expect(result.ref).toBe(`blob:sha256:${hash}`);
			expect(writeSyncSpy.mock.calls.some(call => String(call[0]) === blobPath)).toBe(false);
			expect(fs.statSync(blobPath).mtimeMs).toBe(beforeStat.mtimeMs);
			expect(fs.readFileSync(blobPath).equals(data)).toBe(true);
		} finally {
			writeSyncSpy.mockRestore();
		}
	});

	it("async put skips the write (EBUSY-like failure never occurs) and preserves the existing file", async () => {
		const dir = makeTempDir();
		const store = new BlobStore(dir);
		const data = Buffer.from("existing async image bytes", "utf8");
		const hash = sha256Hex(data);
		const blobPath = precreateBlob(dir, data);
		const beforeStat = fs.statSync(blobPath);

		const realWriteFile = fsp.writeFile;
		const writeAsyncSpy = spyOn(fsp, "writeFile").mockImplementation((async (
			...args: Parameters<typeof fsp.writeFile>
		) => {
			if (String(args[0]) === blobPath) throw ebusyError();
			return await realWriteFile(...args);
		}) as typeof fsp.writeFile);
		const realWriteFileSync = fs.writeFileSync;
		const writeSyncSpy = spyOn(fs, "writeFileSync").mockImplementation(((
			...args: Parameters<typeof fs.writeFileSync>
		) => {
			if (String(args[0]) === blobPath) throw ebusyError();
			return realWriteFileSync(...args);
		}) as typeof fs.writeFileSync);
		try {
			const result = await store.put(Buffer.from(data));

			expect(result.hash).toBe(hash);
			expect(result.path).toBe(blobPath);
			expect(result.ref).toBe(`blob:sha256:${hash}`);
			expect(writeAsyncSpy.mock.calls.some(call => String(call[0]) === blobPath)).toBe(false);
			expect(writeSyncSpy.mock.calls.some(call => String(call[0]) === blobPath)).toBe(false);
			expect(fs.statSync(blobPath).mtimeMs).toBe(beforeStat.mtimeMs);
			expect(fs.readFileSync(blobPath).equals(data)).toBe(true);
		} finally {
			writeSyncSpy.mockRestore();
			writeAsyncSpy.mockRestore();
		}
	});

	it("putOwnedSync reuses the existing valid blob too", () => {
		const dir = makeTempDir();
		const store = new BlobStore(dir);
		const data = Buffer.from("owned existing bytes", "utf8");
		const hash = sha256Hex(data);
		const blobPath = precreateBlob(dir, data);
		const beforeStat = fs.statSync(blobPath);

		const realWriteFileSync = fs.writeFileSync;
		const writeSyncSpy = spyOn(fs, "writeFileSync").mockImplementation(((
			...args: Parameters<typeof fs.writeFileSync>
		) => {
			if (String(args[0]) === blobPath) throw ebusyError();
			return realWriteFileSync(...args);
		}) as typeof fs.writeFileSync);
		try {
			const result = store.putOwnedSync(Buffer.from(data));
			expect(result.hash).toBe(hash);
			expect(writeSyncSpy.mock.calls.some(call => String(call[0]) === blobPath)).toBe(false);
			expect(fs.statSync(blobPath).mtimeMs).toBe(beforeStat.mtimeMs);
		} finally {
			writeSyncSpy.mockRestore();
		}
	});
});

describe("BlobStore reports a corrupt existing blob without overwriting it", () => {
	it("putSync throws BlobCorruptError and leaves the corrupt file untouched", () => {
		const dir = makeTempDir();
		const store = new BlobStore(dir);
		const data = Buffer.from("abc", "utf8");
		const hash = sha256Hex(data);
		const blobPath = path.join(dir, hash);
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		fs.writeFileSync(blobPath, Buffer.from("xyz", "utf8"), { mode: 0o600 });
		const corruptBytes = fs.readFileSync(blobPath);
		const beforeStat = fs.statSync(blobPath);

		expect(() => store.putSync(data)).toThrow(BlobCorruptError);
		expect(fs.readFileSync(blobPath).equals(corruptBytes)).toBe(true);
		expect(fs.statSync(blobPath).mtimeMs).toBe(beforeStat.mtimeMs);
	});

	it("async put rejects with BlobCorruptError and leaves the corrupt file untouched", async () => {
		const dir = makeTempDir();
		const store = new BlobStore(dir);
		const data = Buffer.from("abc", "utf8");
		const hash = sha256Hex(data);
		const blobPath = path.join(dir, hash);
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		fs.writeFileSync(blobPath, Buffer.from("xyz", "utf8"), { mode: 0o600 });
		const corruptBytes = fs.readFileSync(blobPath);
		const beforeStat = fs.statSync(blobPath);

		await expect(store.put(data)).rejects.toThrow(BlobCorruptError);
		expect(fs.readFileSync(blobPath).equals(corruptBytes)).toBe(true);
		expect(fs.statSync(blobPath).mtimeMs).toBe(beforeStat.mtimeMs);
	});
});

describe("BlobStore still creates new blobs", () => {
	it("putSync creates the directory, blob, and put result for new data", () => {
		const dir = path.join(makeTempDir(), "blobs");
		const store = new BlobStore(dir);
		const data = Buffer.from("brand new sync bytes", "utf8");
		const hash = sha256Hex(data);

		const result = store.putSync(data);
		const blobPath = path.join(dir, hash);

		expect(result.hash).toBe(hash);
		expect(result.path).toBe(blobPath);
		expect(result.ref).toBe(`blob:sha256:${hash}`);
		expect(fs.readFileSync(blobPath).equals(data)).toBe(true);
		expect(fs.readdirSync(dir)).toEqual([hash]);
		expect(store.getCheckedSync(hash)?.equals(data)).toBe(true);
	});

	it("async put creates the directory, blob, and put result for new data", async () => {
		const dir = path.join(makeTempDir(), "blobs");
		const store = new BlobStore(dir);
		const data = Buffer.from("brand new async bytes", "utf8");
		const hash = sha256Hex(data);

		const result = await store.put(data);
		const blobPath = path.join(dir, hash);

		expect(result.hash).toBe(hash);
		expect(result.path).toBe(blobPath);
		expect(result.ref).toBe(`blob:sha256:${hash}`);
		expect(fs.readFileSync(blobPath).equals(data)).toBe(true);
		expect(fs.readdirSync(dir)).toEqual([hash]);
		expect((await store.getChecked(hash))?.equals(data)).toBe(true);
	});

	it("async put falls back to an exclusive copy when hard links are unsupported", async () => {
		const dir = makeTempDir();
		const store = new BlobStore(dir);
		const data = Buffer.from("fallback async bytes", "utf8");
		const hash = sha256Hex(data);

		const linkSpy = spyOn(fsp, "link").mockImplementation(async () => {
			const error = new Error("operation not supported") as NodeJS.ErrnoException;
			error.code = "ENOTSUP";
			throw error;
		});
		const copySpy = spyOn(fsp, "copyFile");
		try {
			const result = await store.put(data);
			expect(result.hash).toBe(hash);
			expect(fs.readFileSync(path.join(dir, hash)).equals(data)).toBe(true);
			// Publication is atomic: never a partial copy at the canonical name.
			expect(copySpy).not.toHaveBeenCalled();
			expect(fs.readdirSync(dir)).toEqual([hash]);
		} finally {
			copySpy.mockRestore();
			linkSpy.mockRestore();
		}
	});

	it("async put falls back to an atomic no-replace rename for concurrent identical puts", async () => {
		const dir = makeTempDir();
		const store = new BlobStore(dir);
		const data = Buffer.from("concurrent fallback async bytes", "utf8");
		const hash = sha256Hex(data);

		const linkSpy = spyOn(fsp, "link").mockImplementation(async () => {
			const error = new Error("operation not supported") as NodeJS.ErrnoException;
			error.code = "ENOTSUP";
			throw error;
		});
		try {
			const results = await Promise.all([store.put(data), store.put(Buffer.from(data)), store.put(data)]);
			expect(results.map(result => result.hash)).toEqual([hash, hash, hash]);
			expect(fs.readFileSync(path.join(dir, hash)).equals(data)).toBe(true);
			expect(fs.readdirSync(dir)).toEqual([hash]);
		} finally {
			linkSpy.mockRestore();
		}
	});

	it("putSync and put install a new blob when link fails with EISDIR", async () => {
		const sharedError = (): NodeJS.ErrnoException => {
			const error = new Error("illegal operation on a directory") as NodeJS.ErrnoException;
			error.code = "EISDIR";
			return error;
		};
		const linkSyncSpy = spyOn(fs, "linkSync").mockImplementation(() => {
			throw sharedError();
		});
		const linkAsyncSpy = spyOn(fsp, "link").mockImplementation(async () => {
			throw sharedError();
		});
		try {
			const syncDir = makeTempDir();
			const syncStore = new BlobStore(syncDir);
			const syncData = Buffer.from("EISDIR sync new blob", "utf8");
			expect(syncStore.putSync(syncData).hash).toBe(sha256Hex(syncData));
			expect(fs.readFileSync(path.join(syncDir, sha256Hex(syncData))).equals(syncData)).toBe(true);

			const asyncDir = makeTempDir();
			const asyncStore = new BlobStore(asyncDir);
			const asyncData = Buffer.from("EISDIR async new blob", "utf8");
			expect((await asyncStore.put(asyncData)).hash).toBe(sha256Hex(asyncData));
			expect(fs.readFileSync(path.join(asyncDir, sha256Hex(asyncData))).equals(asyncData)).toBe(true);
		} finally {
			linkSyncSpy.mockRestore();
			linkAsyncSpy.mockRestore();
		}
	});

	it("putSync falls through to a fresh install when GC removes the blob during verification", () => {
		const dir = makeTempDir();
		const store = new BlobStore(dir);
		const data = Buffer.from("removed during sync verification", "utf8");
		const hash = sha256Hex(data);
		const blobPath = precreateBlob(dir, data);
		const realReadFileSync = fs.readFileSync;
		let raced = false;
		const readSpy = spyOn(fs, "readFileSync").mockImplementation(((
			target: fs.PathOrFileDescriptor,
			...rest: unknown[]
		) => {
			if (!raced && String(target) === blobPath) {
				raced = true;
				fs.unlinkSync(blobPath);
				const error = new Error("ENOENT: no such file or directory") as NodeJS.ErrnoException;
				error.code = "ENOENT";
				throw error;
			}
			return (realReadFileSync as (...args: unknown[]) => unknown)(target, ...rest);
		}) as typeof fs.readFileSync);
		try {
			const result = store.putSync(Buffer.from(data));
			expect(result.hash).toBe(hash);
			expect(raced).toBe(true);
			expect(fs.readFileSync(blobPath).equals(data)).toBe(true);
		} finally {
			readSpy.mockRestore();
		}
	});

	it("reuse racing with GC after its final fence keeps the blob", async () => {
		const dir = makeTempDir();
		const store = new BlobStore(dir);
		const data = Buffer.from("reused after final GC fence", "utf8");
		const hash = sha256Hex(data);
		const blobPath = precreateBlob(dir, data);
		const entry = (await listCanonicalBlobs(dir)).find(candidate => candidate.hash === hash);
		if (!entry) throw new Error("expected canonical blob entry");

		const removal = await removeCanonicalBlob(entry, {
			beforeUnlink: async () => {
				store.putSync(Buffer.from(data));
				return true;
			},
		});
		expect(removal).toEqual({ removed: false, reason: "blob_reused" });
		expect(fs.readFileSync(blobPath).equals(data)).toBe(true);
		expect(store.getCheckedSync(hash)?.equals(data)).toBe(true);
	});

	it("concurrent readers resolve a reused blob while GC holds it under claim", async () => {
		const dir = makeTempDir();
		const store = new BlobStore(dir);
		const data = Buffer.from("readable during claim bytes", "utf8");
		const hash = sha256Hex(data);
		const blobPath = precreateBlob(dir, data);
		const entry = (await listCanonicalBlobs(dir)).find(candidate => candidate.hash === hash);
		if (!entry) throw new Error("expected canonical blob entry");
		let sawClaim = false;
		const realLstat = fsp.lstat;
		const lstatSpy = spyOn(fsp, "lstat").mockImplementation((async (
			target: Parameters<typeof fsp.lstat>[0],
			...rest: unknown[]
		) => {
			if (!sawClaim && String(target).includes(".gjc-gc-blob-claim-")) {
				sawClaim = true;
				expect(store.getSync(hash)?.equals(data)).toBe(true);
				expect(store.getCheckedSync(hash)?.equals(data)).toBe(true);
				expect((await store.get(hash))?.equals(data)).toBe(true);
				expect(await store.has(hash)).toBe(true);
			}
			return await (realLstat as (...args: unknown[]) => Promise<fs.Stats | fs.BigIntStats>)(target, ...rest);
		}) as typeof fsp.lstat);
		try {
			const removal = await removeCanonicalBlob(entry, {
				beforeUnlink: async () => {
					store.putSync(Buffer.from(data));
					return true;
				},
			});
			expect(sawClaim).toBe(true);
			expect(removal).toEqual({ removed: false, reason: "blob_reused" });
			expect(fs.readFileSync(blobPath).equals(data)).toBe(true);
		} finally {
			lstatSpy.mockRestore();
		}
	});

	it("listCanonicalBlobs recovers an abandoned installer temp hard link before GC inventory", async () => {
		const dir = makeTempDir();
		const store = new BlobStore(dir);
		const data = Buffer.from("stranded temp link bytes", "utf8");
		const hash = sha256Hex(data);
		const blobPath = precreateBlob(dir, data);
		const tempPath = path.join(dir, `${hash}.tmp.4242.1700000000000.deadbeef`);
		fs.linkSync(blobPath, tempPath);
		expect(fs.lstatSync(blobPath).nlink).toBe(2);

		// Inventory is read-only unless a pruning sweep opts into recovery.
		const inventoryOnly = await listCanonicalBlobs(dir);
		expect(inventoryOnly).toEqual([]);
		expect(fs.existsSync(tempPath)).toBe(true);

		const entries = await listCanonicalBlobs(dir, { prune: true });
		expect(entries.map(entry => entry.hash)).toEqual([hash]);
		expect(fs.existsSync(tempPath)).toBe(false);
		expect(fs.lstatSync(blobPath).nlink).toBe(1);
		expect((await removeCanonicalBlob(entries[0]!)).removed).toBe(true);
		expect(fs.existsSync(blobPath)).toBe(false);
		expect(store.getSync(hash)).toBeNull();
	});

	it("refreshing an existing reuse lease never opens it for writing", async () => {
		const dir = makeTempDir();
		const store = new BlobStore(dir);
		const data = Buffer.from("lease refresh bytes", "utf8");
		precreateBlob(dir, data);
		store.putSync(Buffer.from(data));
		const leasePath = path.join(dir, `.gjc-blob-lease-${sha256Hex(data)}`);
		expect(fs.existsSync(leasePath)).toBe(true);

		const realWriteFileSync = fs.writeFileSync;
		const realWriteFile = fsp.writeFile;
		const writeSyncSpy = spyOn(fs, "writeFileSync").mockImplementation(((
			...args: Parameters<typeof fs.writeFileSync>
		) => {
			if (String(args[0]) === leasePath) throw ebusyError();
			return realWriteFileSync(...args);
		}) as typeof fs.writeFileSync);
		const writeAsyncSpy = spyOn(fsp, "writeFile").mockImplementation((async (
			...args: Parameters<typeof fsp.writeFile>
		) => {
			if (String(args[0]) === leasePath) throw ebusyError();
			return await realWriteFile(...args);
		}) as typeof fsp.writeFile);
		try {
			expect(store.putSync(Buffer.from(data)).hash).toBe(sha256Hex(data));
			expect((await store.put(Buffer.from(data))).hash).toBe(sha256Hex(data));
			expect(fs.existsSync(leasePath)).toBe(true);
		} finally {
			writeSyncSpy.mockRestore();
			writeAsyncSpy.mockRestore();
		}
	});

	it("removing a blob restores the canonical name if claim cleanup fails", async () => {
		const dir = makeTempDir();
		const data = Buffer.from("claim cleanup failure bytes", "utf8");
		const hash = sha256Hex(data);
		const blobPath = precreateBlob(dir, data);
		const entry = (await listCanonicalBlobs(dir)).find(candidate => candidate.hash === hash);
		if (!entry) throw new Error("expected canonical blob entry");
		const realUnlink = fsp.unlink;
		const unlinkSpy = spyOn(fsp, "unlink").mockImplementation((async (
			target: Parameters<typeof fsp.unlink>[0],
			...rest: unknown[]
		) => {
			if (String(target).includes(".gjc-gc-blob-claim-")) {
				const error = new Error("EBUSY: resource busy or locked") as NodeJS.ErrnoException;
				error.code = "EBUSY";
				throw error;
			}
			return await (realUnlink as (...args: unknown[]) => Promise<void>)(target, ...rest);
		}) as typeof fsp.unlink);
		try {
			const removal = await removeCanonicalBlob(entry);
			expect(removal).toEqual({
				removed: false,
				reason: "blob_unlink_failed: EBUSY",
				failed: true,
			});
			expect(fs.readFileSync(blobPath).equals(data)).toBe(true);
			expect(fs.readdirSync(dir).filter(name => name.includes(".gjc-gc-blob-claim-"))).toEqual([]);
			const retried = await listCanonicalBlobs(dir);
			expect(retried.map(candidate => candidate.hash)).toEqual([hash]);
		} finally {
			unlinkSpy.mockRestore();
		}
	});

	it("pruning inventory removes expired reuse leases once their blob is gone", async () => {
		const dir = makeTempDir();
		const store = new BlobStore(dir);
		const data = Buffer.from("expired lease bytes", "utf8");
		const hash = sha256Hex(data);
		const blobPath = precreateBlob(dir, data);
		store.putSync(Buffer.from(data));
		const leasePath = path.join(dir, `.gjc-blob-lease-${hash}`);
		const oldTime = new Date(1_000_000);
		fs.utimesSync(leasePath, oldTime, oldTime);

		// An existing canonical blob keeps its expired lease.
		await listCanonicalBlobs(dir, { prune: true });
		expect(fs.existsSync(leasePath)).toBe(true);

		fs.unlinkSync(blobPath);
		await listCanonicalBlobs(dir);
		expect(fs.existsSync(leasePath)).toBe(true);

		const entries = await listCanonicalBlobs(dir, { prune: true });
		expect(entries).toEqual([]);
		expect(fs.existsSync(leasePath)).toBe(false);
	});

	it("putSync and put reuse the same existing blob on repeated calls", async () => {
		const dir = makeTempDir();
		const store = new BlobStore(dir);
		const data = Buffer.from("repeat bytes", "utf8");
		const blobPath = precreateBlob(dir, data);
		const beforeStat = fs.statSync(blobPath);

		expect(store.putSync(data).hash).toBe(sha256Hex(data));
		expect(store.putOwnedSync(data).hash).toBe(sha256Hex(data));
		expect((await store.put(data)).hash).toBe(sha256Hex(data));
		expect(fs.statSync(blobPath).mtimeMs).toBe(beforeStat.mtimeMs);
	});
});
