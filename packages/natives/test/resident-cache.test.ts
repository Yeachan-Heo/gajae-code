import { describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Process, putResidentCacheBlob, removeTreeNoFollow, sweepResidentCacheRoot } from "../native/index.js";

describe.if(process.platform !== "win32")("native resident-cache operations", () => {
	test("writes, deduplicates, rejects corrupted EEXIST, and removes trees without following symlinks", () => {
		const base = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-native-resident-cache-"));
		const dir = path.join(base, "instance");
		fs.mkdirSync(dir, { mode: 0o700 });
		const uid = process.getuid?.() ?? 0;

		try {
			const payload = Buffer.from(`resident-cache-payload-${"x".repeat(4096)}`, "utf8");
			const expectedHash = crypto.createHash("sha256").update(payload).digest("hex");

			const first = putResidentCacheBlob(dir, payload, uid);
			expect(first.ok).toBe(true);
			expect(first.hash).toBe(expectedHash);

			const blobPath = path.join(dir, expectedHash);
			const stat = fs.lstatSync(blobPath);
			expect(stat.mode & 0o777).toBe(0o600);
			expect(fs.readFileSync(blobPath).equals(payload)).toBe(true);

			// EEXIST deduplication verifies content and identity in Rust.
			const second = putResidentCacheBlob(dir, payload, uid);
			expect(second.ok).toBe(true);
			expect(second.hash).toBe(expectedHash);

			// Corrupted existing file fails closed.
			fs.writeFileSync(blobPath, Buffer.alloc(payload.byteLength, 0x5a), { mode: 0o600 });
			const corrupted = putResidentCacheBlob(dir, payload, uid);
			expect(corrupted.ok).toBe(false);
			expect(corrupted.code).toBe("blob_content_unverifiable");

			// Pre-planted symlink at EEXIST fails closed without modifying target.
			const outside = path.join(base, "outside.txt");
			fs.writeFileSync(outside, "keep-me", "utf8");
			const symlinkPayload = Buffer.from("symlink-collision-payload", "utf8");
			const symlinkHash = crypto.createHash("sha256").update(symlinkPayload).digest("hex");
			fs.symlinkSync(outside, path.join(dir, symlinkHash));
			const symlinkPut = putResidentCacheBlob(dir, symlinkPayload, uid);
			expect(symlinkPut.ok).toBe(false);
			expect(symlinkPut.code).toBe("blob_untrusted");

			// Tree removal deletes nested files and symlinks without touching symlink targets.
			const nested = path.join(dir, "nested");
			fs.mkdirSync(nested, { mode: 0o700 });
			fs.writeFileSync(path.join(nested, "leaf.txt"), "leaf", { mode: 0o600 });
			const removed = removeTreeNoFollow(dir);
			expect(removed.ok).toBe(true);
			expect(fs.existsSync(dir)).toBe(false);
			expect(fs.readFileSync(outside, "utf8")).toBe("keep-me");
		} finally {
			fs.rmSync(base, { recursive: true, force: true });
		}
	});

	test("sweeps dead-PID and ABA stale instances while keeping live/owned instances and respecting symlink safety", () => {
		const base = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-native-resident-sweep-"));
		const root = path.join(base, "cache-root");
		fs.mkdirSync(root, { mode: 0o700 });
		const uid = process.getuid?.() ?? 0;

		try {
			const outside = path.join(base, "outside-keep.txt");
			fs.writeFileSync(outside, "untouched", "utf8");

			// 1. Dead PID instance -> should be reaped without following planted symlink
			const deadDir = path.join(root, "i-deadbeef");
			fs.mkdirSync(deadDir, { mode: 0o700 });
			fs.writeFileSync(
				path.join(deadDir, "owner.json"),
				JSON.stringify({ pid: 99999999, startTimeMs: 1234567890000, startTimeBasis: "utc", nonce: "deadbeef" }),
				{ mode: 0o600 },
			);
			fs.symlinkSync(outside, path.join(deadDir, "planted-link"));

			// 2. Live current PID with matching startTimeMs -> should be kept
			const ownStartMs = process.platform === "darwin" ? Process.startTimeUtcMs(process.pid) : null;
			const liveDir = path.join(root, "i-live0001");
			fs.mkdirSync(liveDir, { mode: 0o700 });
			fs.writeFileSync(
				path.join(liveDir, "owner.json"),
				JSON.stringify({
					pid: process.pid,
					startTimeMs: ownStartMs,
					startTimeBasis: "utc",
					nonce: "live0001",
				}),
				{ mode: 0o600 },
			);

			// 3. Owned instance name -> skipped even with dead PID
			const ownedName = "i-owned001";
			const ownedDir = path.join(root, ownedName);
			fs.mkdirSync(ownedDir, { mode: 0o700 });
			fs.writeFileSync(
				path.join(ownedDir, "owner.json"),
				JSON.stringify({ pid: 99999998, startTimeMs: 1234567890000, startTimeBasis: "utc", nonce: "owned001" }),
				{ mode: 0o600 },
			);

			// 4. ABA reused PID (live PID, mismatched UTC start time) -> reaped on darwin
			const abaDir = path.join(root, "i-aba00001");
			if (process.platform === "darwin" && ownStartMs !== null) {
				fs.mkdirSync(abaDir, { mode: 0o700 });
				fs.writeFileSync(
					path.join(abaDir, "owner.json"),
					JSON.stringify({
						pid: process.pid,
						startTimeMs: ownStartMs - 60_000,
						startTimeBasis: "utc",
						nonce: "aba00001",
					}),
					{ mode: 0o600 },
				);
			}

			const result = sweepResidentCacheRoot(root, uid, [ownedName], 64, 5_000);
			expect(result.ok).toBe(true);
			expect(fs.existsSync(deadDir)).toBe(false);
			expect(fs.readFileSync(outside, "utf8")).toBe("untouched");
			expect(fs.existsSync(liveDir)).toBe(true);
			expect(fs.existsSync(ownedDir)).toBe(true);
			if (process.platform === "darwin" && ownStartMs !== null) {
				expect(fs.existsSync(abaDir)).toBe(false);
			}
		} finally {
			fs.rmSync(base, { recursive: true, force: true });
		}
	});
});
