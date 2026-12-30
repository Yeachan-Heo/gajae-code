import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	BlobCorruptError,
	BlobStore,
	EphemeralBlobStore,
	MemoryBlobStore,
} from "@gajae-code/coding-agent/session/blob-store";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-blob-store-"));
	tempDirs.push(dir);
	return dir;
}

function sha256Hex(data: Buffer): string {
	return new Bun.SHA256().update(data).digest("hex");
}

function symlinkAllowed(): boolean {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-blob-store-symlink-"));
	try {
		fs.symlinkSync(dir, path.join(dir, "link"), "dir");
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "EPERM" || code === "EACCES") return false;
		throw error;
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

const canSymlink = symlinkAllowed();

function expectRehydrationAvailable(store: BlobStore, hash: string): Buffer {
	const data = store.getCheckedSync(hash);
	if (!data) throw new Error(`Blob unavailable: ${hash}`);
	return data;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe("BlobStore immutable checked blobs", () => {
	it("does not rewrite an existing valid target", () => {
		const dir = makeTempDir();
		const store = new BlobStore(dir);
		const data = Buffer.from("stable blob bytes", "utf8");
		const hash = sha256Hex(data);
		const blobPath = path.join(dir, hash);
		fs.writeFileSync(blobPath, data);
		const beforeStat = fs.statSync(blobPath);
		const beforeContent = fs.readFileSync(blobPath);

		const result = store.putImmutableSync(data);

		expect(result.hash).toBe(hash);
		expect(result.path).toBe(blobPath);
		expect(result.ref).toBe(`blob:sha256:${hash}`);
		expect(result.bytes).toBe(data.byteLength);
		expect(fs.readFileSync(blobPath).equals(beforeContent)).toBe(true);
		expect(fs.statSync(blobPath).mtimeMs).toBe(beforeStat.mtimeMs);
	});

	it("detects an existing corrupt same-size target", () => {
		const dir = makeTempDir();
		const store = new BlobStore(dir);
		const data = Buffer.from("abc", "utf8");
		const hash = sha256Hex(data);
		const blobPath = path.join(dir, hash);
		fs.writeFileSync(blobPath, Buffer.from("xyz", "utf8"));

		expect(() => store.putImmutableSync(data)).toThrow(BlobCorruptError);
		expect(fs.readFileSync(blobPath).toString("utf8")).toBe("xyz");
	});

	it("keeps a valid winner and verifies repeated same-hash puts", () => {
		const dir = makeTempDir();
		const store = new BlobStore(dir);
		const data = Buffer.from("race winner bytes", "utf8");
		const hash = sha256Hex(data);
		const blobPath = path.join(dir, hash);

		const first = store.putImmutableSync(data);
		const firstStat = fs.statSync(blobPath);
		const second = store.putImmutableSync(Buffer.from(data));

		expect(first.hash).toBe(hash);
		expect(second.hash).toBe(hash);
		expect(fs.statSync(blobPath).mtimeMs).toBe(firstStat.mtimeMs);
		expect(sha256Hex(fs.readFileSync(blobPath))).toBe(hash);

		const precreatedDir = makeTempDir();
		const precreatedStore = new BlobStore(precreatedDir);
		const precreatedPath = path.join(precreatedDir, hash);
		fs.writeFileSync(precreatedPath, data);
		const precreatedStat = fs.statSync(precreatedPath);
		const precreated = precreatedStore.putImmutableSync(data);

		expect(precreated.hash).toBe(hash);
		expect(fs.readFileSync(precreatedPath).equals(data)).toBe(true);
		expect(fs.statSync(precreatedPath).mtimeMs).toBe(precreatedStat.mtimeMs);
	});

	it("supports parallel callers that install the same bytes", async () => {
		const dir = makeTempDir();
		const store = new BlobStore(dir);
		const data = Buffer.from("parallel immutable blob", "utf8");
		const hash = sha256Hex(data);

		const results = await Promise.all([
			Promise.resolve().then(() => store.putImmutableSync(data)),
			Promise.resolve().then(() => store.putImmutableSync(Buffer.from(data))),
		]);

		expect(results.map(result => result.hash)).toEqual([hash, hash]);
		expect(sha256Hex(fs.readFileSync(path.join(dir, hash)))).toBe(hash);
	});

	it("getCheckedSync returns valid bytes, null for missing, and throws for corrupt blobs", () => {
		const dir = makeTempDir();
		const store = new BlobStore(dir);
		const data = Buffer.from("checked read", "utf8");
		const { hash } = store.putImmutableSync(data);

		expect(store.getCheckedSync(hash)?.equals(data)).toBe(true);
		expect(store.getCheckedSync(sha256Hex(Buffer.from("missing", "utf8")))).toBeNull();

		fs.writeFileSync(path.join(dir, hash), Buffer.from("tampered", "utf8"));
		expect(() => store.getCheckedSync(hash)).toThrow(BlobCorruptError);
	});

	it("getChecked async mirrors checked sync semantics", async () => {
		const dir = makeTempDir();
		const store = new BlobStore(dir);
		const data = Buffer.from("async checked read", "utf8");
		const { hash } = store.putImmutableSync(data);

		expect((await store.getChecked(hash))?.equals(data)).toBe(true);
		expect(await store.getChecked(sha256Hex(Buffer.from("not present", "utf8")))).toBeNull();

		fs.writeFileSync(path.join(dir, hash), Buffer.from("corrupt", "utf8"));
		expect(store.getChecked(hash)).rejects.toThrow(BlobCorruptError);
	});

	it("rehydration-style checked reads never return wrong data", () => {
		const dir = makeTempDir();
		const store = new BlobStore(dir);
		const data = Buffer.from("rehydrate me", "utf8");
		const { hash } = store.putImmutableSync(data);

		expect(expectRehydrationAvailable(store, hash).equals(data)).toBe(true);
		expect(() => expectRehydrationAvailable(store, sha256Hex(Buffer.from("missing", "utf8")))).toThrow(
			"Blob unavailable",
		);

		fs.writeFileSync(path.join(dir, hash), Buffer.from("wrong bytes", "utf8"));
		expect(() => expectRehydrationAvailable(store, hash)).toThrow(BlobCorruptError);
	});
	it("falls back to an atomic no-replace rename when hard links are unsupported", () => {
		const dir = makeTempDir();
		const store = new BlobStore(dir);
		const data = Buffer.from("fallback durable bytes", "utf8");
		const hash = sha256Hex(data);

		// Force the hard-link install to fail so the atomic rename fallback runs.
		const linkSpy = spyOn(fs, "linkSync").mockImplementation(() => {
			const err = new Error("operation not supported") as NodeJS.ErrnoException;
			err.code = "ENOTSUP";
			throw err;
		});
		const copySpy = spyOn(fs, "copyFileSync");

		try {
			const result = store.putImmutableSync(data);
			expect(result.hash).toBe(hash);
			// Destination installed atomically, content correct, rehydrate works.
			expect(fs.readFileSync(path.join(dir, hash))).toEqual(data);
			expect(expectRehydrationAvailable(store, hash)).toEqual(data);
			expect(fs.readdirSync(dir)).toEqual([hash]);
			// Publication is never an in-place partial copy.
			expect(copySpy).not.toHaveBeenCalled();
		} finally {
			copySpy.mockRestore();
			linkSpy.mockRestore();
		}
	});

	it.skipIf(!canSymlink)(
		"publishes a new blob through a symlinked ancestor when hard links are unsupported",
		async () => {
			const base = makeTempDir();
			const realRoot = path.join(base, "real");
			const realBlobDir = path.join(realRoot, "blobs");
			fs.mkdirSync(realRoot);
			const alias = path.join(base, "alias");
			fs.symlinkSync(realRoot, alias, "dir");
			const store = new BlobStore(path.join(alias, "blobs"));

			const syncData = Buffer.from("sync fallback through symlinked ancestor", "utf8");
			const asyncData = Buffer.from("async fallback through symlinked ancestor", "utf8");
			const syncHash = sha256Hex(syncData);
			const asyncHash = sha256Hex(asyncData);

			const linkError = () => {
				const err = new Error("operation not supported") as NodeJS.ErrnoException;
				err.code = "ENOTSUP";
				return err;
			};
			const linkSyncSpy = spyOn(fs, "linkSync").mockImplementation(() => {
				throw linkError();
			});
			const linkAsyncSpy = spyOn(fsp, "link").mockImplementation(async () => {
				throw linkError();
			});

			try {
				const syncResult = store.putImmutableSync(syncData);
				expect(syncResult.hash).toBe(syncHash);
				expect(syncResult.path).toBe(path.join(alias, "blobs", syncHash));
				expect(fs.readFileSync(path.join(realBlobDir, syncHash)).equals(syncData)).toBe(true);

				const asyncResult = await store.put(asyncData);
				expect(asyncResult.hash).toBe(asyncHash);
				expect(asyncResult.path).toBe(path.join(alias, "blobs", asyncHash));
				expect(fs.readFileSync(path.join(realBlobDir, asyncHash)).equals(asyncData)).toBe(true);

				expect(fs.readdirSync(realBlobDir).sort()).toEqual([asyncHash, syncHash].sort());
			} finally {
				linkAsyncSpy.mockRestore();
				linkSyncSpy.mockRestore();
			}
		},
	);

	it("uses an awaited directory sync rather than blocking the event loop on async install", async () => {
		const dir = makeTempDir();
		const store = new BlobStore(dir);
		const data = Buffer.from("async durable finalization", "utf8");
		const fsyncSyncSpy = spyOn(fs, "fsyncSync");

		try {
			const result = await store.put(data);
			expect(result.hash).toBe(sha256Hex(data));
			expect(fs.readFileSync(path.join(dir, result.hash)).equals(data)).toBe(true);
			expect(fsyncSyncSpy).not.toHaveBeenCalled();
		} finally {
			fsyncSyncSpy.mockRestore();
		}
	});
});

describe("checked blob store variants", () => {
	it("MemoryBlobStore supports immutable put and checked read", async () => {
		const store = new MemoryBlobStore();
		const data = Buffer.from("memory checked", "utf8");
		const result = store.putImmutableSync(data);

		expect(result.path).toBe(`memory:${result.hash}`);
		expect(result.bytes).toBe(data.byteLength);
		expect(store.getCheckedSync(result.hash)?.equals(data)).toBe(true);
		expect((await store.getChecked(result.hash))?.equals(data)).toBe(true);
		expect(store.getCheckedSync(sha256Hex(Buffer.from("missing", "utf8")))).toBeNull();
	});

	it("EphemeralBlobStore keeps disk and cache behavior consistent for checked APIs", () => {
		const dir = makeTempDir();
		const store = new EphemeralBlobStore(dir);
		const data = Buffer.from("ephemeral checked", "utf8");
		const result = store.putImmutableSync(data);

		expect(store.getCheckedSync(result.hash)?.equals(data)).toBe(true);
		fs.writeFileSync(result.path, Buffer.from("ephemeral corrupt", "utf8"));
		expect(() => store.getCheckedSync(result.hash)).toThrow(BlobCorruptError);
		store.dispose();
	});
});
