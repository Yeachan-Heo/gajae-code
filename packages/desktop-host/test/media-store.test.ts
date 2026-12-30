import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { DESKTOP_ATTACHMENT_MAX_COUNT, DESKTOP_MEDIA_MAX_BYTES } from "../src/attachment-protocol";
import { DESKTOP_MEDIA_CHUNK_BYTES, DesktopMediaStore } from "../src/media-store";

const isDesktopMediaUploadId = (id: string) =>
	/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id);

const created: string[] = [];

async function directory(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-desktop-media-"));
	created.push(dir);
	return dir;
}

async function mediaRoot(dataDir: string): Promise<string> {
	return path.join(await fs.realpath(dataDir), "media");
}

function b64(value: string | Uint8Array = "abcd"): string {
	return Buffer.from(value).toString("base64");
}

function uploadParams(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		sessionId: "session-1",
		sessionGeneration: 2,
		writerId: "owner-1",
		kind: "video",
		name: "clip.mp4",
		size: 8,
		offset: 0,
		data: b64("abcd"),
		...overrides,
	};
}

afterEach(async () => {
	for (const dir of created.splice(0)) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

describe("DesktopMediaStore uploads", () => {
	test("stores ordered chunks, returns a canonical path, and consumes the upload id", async () => {
		const dir = await directory();
		const store = new DesktopMediaStore(dir, { sweepIntervalMs: 0 });
		const first = await store.upload("owner-1", uploadParams());
		expect(isDesktopMediaUploadId(first.uploadId)).toBe(true);

		const second = await store.upload(
			"owner-1",
			uploadParams({ uploadId: first.uploadId, offset: 4, data: b64("efgh") }),
		);
		expect(second.uploadId).toBe(first.uploadId);

		const root = await mediaRoot(dir);
		const file = await store.take("owner-1", first.uploadId, "video", "clip.mp4", 2);
		expect(file).toBe(path.join(root, first.uploadId, "clip.mp4"));
		expect(path.isAbsolute(file)).toBe(true);
		expect(await fs.readFile(file, "utf8")).toBe("abcdefgh");

		const entries = await fs.readdir(path.join(root, first.uploadId));
		expect(entries).toContain("clip.mp4");
		expect(entries).toEqual(["clip.mp4"]);

		await expect(store.take("owner-1", first.uploadId, "video", "clip.mp4", 2)).rejects.toThrow();
		await expect(
			store.upload("owner-1", uploadParams({ uploadId: first.uploadId, offset: 8, size: 12, data: b64("ijkl") })),
		).rejects.toThrow();
		await store.close();
	});

	test("finalizes a single-chunk upload", async () => {
		const dir = await directory();
		const store = new DesktopMediaStore(dir, { sweepIntervalMs: 0 });
		const { uploadId } = await store.upload("owner-1", uploadParams({ size: 4, data: b64("wxyz") }));
		const file = await store.take("owner-1", uploadId, "video", "clip.mp4", 2);
		expect(await fs.readFile(file, "utf8")).toBe("wxyz");
		await store.close();
	});

	test("binds owner and metadata without consuming on a rejected take", async () => {
		const dir = await directory();
		const store = new DesktopMediaStore(dir, { sweepIntervalMs: 0 });
		const { uploadId } = await store.upload("owner-1", uploadParams({ size: 4, data: b64("data") }));

		await expect(store.take("owner-1", uploadId, "video", "clip.mp4", 3)).rejects.toThrow("not owned");
		await expect(store.take("owner-2", uploadId, "video", "clip.mp4", 2)).rejects.toThrow("not owned");
		await expect(store.take("owner-1", uploadId, "video", "other.mp4", 2)).rejects.toThrow("metadata mismatch");
		await expect(store.take("owner-1", uploadId, "audio", "clip.mp3", 2)).rejects.toThrow("metadata mismatch");

		const file = await store.take("owner-1", uploadId, "video", "clip.mp4", 2);
		expect(await fs.readFile(file, "utf8")).toBe("data");
		await store.close();
	});

	test("rejects owner, metadata, and offset mismatches on continuation", async () => {
		const dir = await directory();
		const store = new DesktopMediaStore(dir, { sweepIntervalMs: 0 });
		const { uploadId } = await store.upload("owner-1", uploadParams());
		const base = { uploadId, offset: 4, data: b64("efgh") };

		await expect(store.upload("owner-2", uploadParams({ ...base, writerId: "owner-2" }))).rejects.toThrow(
			"not owned",
		);
		await expect(store.upload("owner-1", uploadParams({ ...base, sessionId: "session-2" }))).rejects.toThrow(
			"metadata mismatch",
		);
		await expect(store.upload("owner-1", uploadParams({ ...base, name: "other.mp4" }))).rejects.toThrow(
			"metadata mismatch",
		);
		await expect(store.upload("owner-1", uploadParams({ ...base, size: 9 }))).rejects.toThrow("metadata mismatch");
		await expect(store.upload("owner-1", uploadParams({ ...base, offset: 2 }))).rejects.toThrow("offset");

		const final = await store.upload("owner-1", uploadParams(base));
		expect(final.uploadId).toBe(uploadId);
		const file = await store.take("owner-1", uploadId, "video", "clip.mp4", 2);
		expect(await fs.readFile(file, "utf8")).toBe("abcdefgh");
		await store.close();
	});

	test("accepts audio .webm and rejects cross-kind extensions", async () => {
		const dir = await directory();
		const store = new DesktopMediaStore(dir, { sweepIntervalMs: 0 });
		const { uploadId } = await store.upload(
			"owner-1",
			uploadParams({ kind: "audio", name: "voice.webm", size: 4, data: b64("webm") }),
		);
		const file = await store.take("owner-1", uploadId, "audio", "voice.webm", 2);
		expect(await fs.readFile(file, "utf8")).toBe("webm");
		await expect(
			store.upload("owner-1", uploadParams({ kind: "audio", name: "clip.mp4", size: 4, data: b64("abcd") })),
		).rejects.toThrow("extension");
		await store.close();
	});
});

describe("DesktopMediaStore validation", () => {
	test("rejects unsafe basenames, unsupported extensions, and unknown fields", async () => {
		const dir = await directory();
		const store = new DesktopMediaStore(dir, { sweepIntervalMs: 0 });
		const badNames = [
			"../clip.mp4",
			"/tmp/clip.mp4",
			"nested/clip.mp4",
			"nested\\clip.mp4",
			"clip\u0000.mp4",
			"clip.mp4\n",
			"\u202eclip.mp4",
			"...",
			"clip.txt",
			"clip",
			".mp4",
			`${"a".repeat(252)}.mp4`,
		];
		for (const name of badNames) {
			await expect(store.upload("owner-1", uploadParams({ name, size: 4, data: b64("abcd") }))).rejects.toThrow();
		}
		await expect(store.upload("owner-1", uploadParams({ path: "/etc/passwd" }))).rejects.toThrow("Unknown");
		await expect(store.upload("owner-1", uploadParams({ kind: "image" }))).rejects.toThrow("kind");
		await expect(store.upload("owner-1", uploadParams({ writerId: "owner-2" }))).rejects.toThrow("owner");
		await expect(store.upload("owner-1", uploadParams({ sessionGeneration: -1 }))).rejects.toThrow("generation");
		await expect(store.upload("owner-1", uploadParams({ sessionGeneration: 1.5 }))).rejects.toThrow("generation");
		await store.close();
	});

	test("rejects noncanonical base64, oversized chunks, and invalid sizes or offsets", async () => {
		const dir = await directory();
		const store = new DesktopMediaStore(dir, { sweepIntervalMs: 0 });
		for (const data of ["", "abc", "!!!!", "AB==", "AA=A", "aGVs bG8="]) {
			await expect(store.upload("owner-1", uploadParams({ size: 8, data }))).rejects.toThrow();
		}
		const oversized = Buffer.alloc(DESKTOP_MEDIA_CHUNK_BYTES + 1).toString("base64");
		await expect(
			store.upload("owner-1", uploadParams({ size: DESKTOP_MEDIA_CHUNK_BYTES + 2, data: oversized })),
		).rejects.toThrow("512 KiB");

		await expect(store.upload("owner-1", uploadParams({ size: 0, data: b64("abcd") }))).rejects.toThrow("size");
		await expect(
			store.upload("owner-1", uploadParams({ size: DESKTOP_MEDIA_MAX_BYTES + 1, data: b64("a") })),
		).rejects.toThrow("256 MiB");
		await expect(store.upload("owner-1", uploadParams({ size: 8, offset: -1 }))).rejects.toThrow("offset");
		await expect(store.upload("owner-1", uploadParams({ size: 8, offset: 1.5 }))).rejects.toThrow("offset");
		await expect(store.upload("owner-1", uploadParams({ size: 4, offset: 0, data: b64("abcde") }))).rejects.toThrow(
			"declared",
		);
		await expect(store.upload("owner-1", uploadParams({ size: 8, offset: 4 }))).rejects.toThrow("uploadId");
		await expect(
			store.upload("owner-1", uploadParams({ uploadId: "11111111-1111-1111-1111-111111111111" })),
		).rejects.toThrow("must not specify");
		await expect(store.upload("owner-1", uploadParams({ offset: 4, uploadId: "not-a-uuid" }))).rejects.toThrow(
			"Invalid media upload id",
		);
		await expect(
			store.upload("owner-1", uploadParams({ uploadId: "11111111-1111-1111-1111-111111111111", offset: 4 })),
		).rejects.toThrow("not found");

		const exact = Buffer.alloc(DESKTOP_MEDIA_CHUNK_BYTES, 0x61);
		const { uploadId } = await store.upload(
			"owner-1",
			uploadParams({ size: DESKTOP_MEDIA_CHUNK_BYTES, data: exact.toString("base64") }),
		);
		const file = await store.take("owner-1", uploadId, "video", "clip.mp4", 2);
		expect((await fs.stat(file)).size).toBe(DESKTOP_MEDIA_CHUNK_BYTES);
		await store.close();
	});
});

describe("DesktopMediaStore limits", () => {
	test("caps active uploads at 16 and releases a slot after take", async () => {
		const dir = await directory();
		const store = new DesktopMediaStore(dir, { sweepIntervalMs: 0 });
		const ids: string[] = [];
		for (let index = 0; index < DESKTOP_ATTACHMENT_MAX_COUNT; index++) {
			const { uploadId } = await store.upload("owner-1", uploadParams({ size: 4, data: b64("abcd") }));
			ids.push(uploadId);
		}
		await expect(store.upload("owner-1", uploadParams({ size: 4, data: b64("abcd") }))).rejects.toThrow("16");

		const taken = await store.take("owner-1", ids[0], "video", "clip.mp4", 2);
		expect(await fs.readFile(taken, "utf8")).toBe("abcd");
		const next = await store.upload("owner-1", uploadParams({ size: 4, data: b64("efgh") }));
		expect(isDesktopMediaUploadId(next.uploadId)).toBe(true);
		await store.close();
	});

	test("caps each file at 256 MiB and pending declared bytes at 512 MiB", async () => {
		const dir = await directory();
		const store = new DesktopMediaStore(dir, { sweepIntervalMs: 0 });
		await expect(
			store.upload("owner-1", uploadParams({ size: DESKTOP_MEDIA_MAX_BYTES + 1, data: b64("a") })),
		).rejects.toThrow("256 MiB");
		await store.upload("owner-1", uploadParams({ size: DESKTOP_MEDIA_MAX_BYTES, data: b64("a") }));
		await store.upload("owner-1", uploadParams({ size: DESKTOP_MEDIA_MAX_BYTES, data: b64("a") }));
		await expect(store.upload("owner-1", uploadParams({ size: 1, data: b64("a") }))).rejects.toThrow("512 MiB");
		await store.close();
	});
});

describe("DesktopMediaStore concurrency", () => {
	test("serializes overlapping chunk writes and concurrent takes", async () => {
		const dir = await directory();
		const store = new DesktopMediaStore(dir, { sweepIntervalMs: 0 });
		const { uploadId } = await store.upload("owner-1", uploadParams({ size: 12, data: b64("abcd") }));

		const continuation = uploadParams({ uploadId, offset: 4, size: 12, data: b64("efgh") });
		const chunks = await Promise.allSettled([
			store.upload("owner-1", continuation),
			store.upload("owner-1", continuation),
		]);
		expect(chunks.map(result => result.status)).toEqual(["fulfilled", "rejected"]);

		const final = await store.upload("owner-1", uploadParams({ uploadId, offset: 8, size: 12, data: b64("ijkl") }));
		expect(final.uploadId).toBe(uploadId);

		const takes = await Promise.allSettled([
			store.take("owner-1", uploadId, "video", "clip.mp4", 2),
			store.take("owner-1", uploadId, "video", "clip.mp4", 2),
		]);
		expect(takes.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
		const fulfilled = takes[0];
		if (fulfilled?.status !== "fulfilled") throw new Error("expected one successful take");
		expect(await fs.readFile(fulfilled.value, "utf8")).toBe("abcdefghijkl");
		await store.close();
	});

	test("assigns distinct ids to concurrent first chunks", async () => {
		const dir = await directory();
		const store = new DesktopMediaStore(dir, { sweepIntervalMs: 0 });
		const [left, right] = await Promise.all([
			store.upload("owner-1", uploadParams({ size: 4, data: b64("aaaa") })),
			store.upload("owner-1", uploadParams({ size: 4, data: b64("bbbb") })),
		]);
		expect(left.uploadId).not.toBe(right.uploadId);
		await store.close();
	});
});

describe("DesktopMediaStore expiry and close", () => {
	test("expires pending uploads after the short ttl and removes their directories", async () => {
		const dir = await directory();
		let now = 10_000;
		const store = new DesktopMediaStore(dir, {
			pendingTtlMs: 500,
			sweepIntervalMs: 0,
			now: () => now,
		});
		const partial = await store.upload("owner-1", uploadParams());
		const complete = await store.upload("owner-1", uploadParams({ size: 4, data: b64("done") }));
		const root = await mediaRoot(dir);
		expect(await fs.readdir(root)).toContain(partial.uploadId);

		now += 501;
		await expect(store.take("owner-1", complete.uploadId, "video", "clip.mp4", 2)).rejects.toThrow();
		await expect(store.take("owner-1", partial.uploadId, "video", "clip.mp4", 2)).rejects.toThrow();
		await expect(fs.access(path.join(root, complete.uploadId))).rejects.toThrow();
		await expect(fs.access(path.join(root, partial.uploadId))).rejects.toThrow();

		const fresh = await store.upload("owner-1", uploadParams());
		expect(isDesktopMediaUploadId(fresh.uploadId)).toBe(true);
		await store.close();
	});

	test("cleans abandoned pending uploads on close and retains taken sources across restart", async () => {
		const dir = await directory();
		const store = new DesktopMediaStore(dir, { sweepIntervalMs: 0 });
		const partial = await store.upload("owner-1", uploadParams());
		const pendingComplete = await store.upload("owner-1", uploadParams({ size: 4, data: b64("keep") }));
		const takenUpload = await store.upload("owner-1", uploadParams({ size: 4, data: b64("read") }));
		const file = await store.take("owner-1", takenUpload.uploadId, "video", "clip.mp4", 2);
		expect(await fs.readFile(file, "utf8")).toBe("read");
		const root = await mediaRoot(dir);

		await store.close();
		expect(await fs.readdir(root)).toEqual([takenUpload.uploadId]);
		await expect(fs.access(path.join(root, partial.uploadId))).rejects.toThrow();
		await expect(fs.access(path.join(root, pendingComplete.uploadId))).rejects.toThrow();
		expect(await fs.readFile(file, "utf8")).toBe("read");
		await expect(store.upload("owner-1", uploadParams())).rejects.toThrow("closed");
		await expect(store.take("owner-1", takenUpload.uploadId, "video", "clip.mp4", 2)).rejects.toThrow("closed");
		await store.close();

		const restarted = new DesktopMediaStore(dir, { sweepIntervalMs: 0 });
		await expect(restarted.take("owner-1", takenUpload.uploadId, "video", "clip.mp4", 2)).rejects.toThrow();
		await restarted.close();
		expect(await fs.readFile(file, "utf8")).toBe("read");
		expect(await fs.readdir(root)).toEqual([takenUpload.uploadId]);
	});

	test.skipIf(process.platform === "win32")("keeps upload directories and files private", async () => {
		const dir = await directory();
		const store = new DesktopMediaStore(dir, { sweepIntervalMs: 0 });
		const { uploadId } = await store.upload("owner-1", uploadParams());
		const root = await mediaRoot(dir);
		const uploadDir = path.join(root, uploadId);
		expect((await fs.stat(root)).mode & 0o777).toBe(0o700);
		expect((await fs.stat(uploadDir)).mode & 0o777).toBe(0o700);
		expect((await fs.stat(path.join(uploadDir, "clip.mp4"))).mode & 0o777).toBe(0o600);
		await store.close();
	});
});
