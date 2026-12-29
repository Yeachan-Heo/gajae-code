import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { generateSummary } from "@gajae-code/agent-core/compaction";
import type { AssistantMessage, Context, Model, Usage } from "@gajae-code/ai";
import * as ai from "@gajae-code/ai";
import * as native from "@gajae-code/natives";
import { getAgentDir, setAgentDir } from "@gajae-code/utils";
import {
	EphemeralBlobStore,
	openVerifiedResidentCacheInstanceDir,
	ResidentCacheTrustError,
} from "../src/session/blob-store";
import { inspectTranscriptHeaderBounded, SessionManager } from "../src/session/session-manager";
import { claimSessionOwner, SessionOwnershipTestHooks } from "../src/session/session-ownership";
import { FileSessionStorage, prepareRuntimeLockDirectory } from "../src/session/session-storage";

const originalAgentDir = getAgentDir();
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

function makeUsage(): Usage {
	return {
		input: 10,
		output: 5,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 15,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function makeAssistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		stopReason: "stop",
		usage: makeUsage(),
		timestamp: Date.now(),
	};
}

afterEach(async () => {
	vi.restoreAllMocks();
	setAgentDir(originalAgentDir);
	for (const dir of tempDirs.splice(0)) {
		try {
			fs.chmodSync(dir, 0o700);
		} catch {
			// Best effort permission restore before removal.
		}
		await fs.promises.rm(dir, { recursive: true, force: true });
	}
});

describe("Wave 2 Slice 3: session load/save/lock & compaction performance regressions", () => {
	it("does not rewrite a legacy migrated session on read-only open + close or closeStrict", async () => {
		const root = makeTempDir("gjc-wave2-migration-close-");
		const legacyFile = path.join(root, "legacy-session.jsonl");
		const initialContent = `${[
			// Legacy v1 header (no version field) + entries without id/parentId forces in-memory migration.
			JSON.stringify({ type: "session", id: "legacy-close-id", timestamp: "2025-01-01T00:00:00Z", cwd: root }),
			JSON.stringify({
				type: "message",
				timestamp: "2025-01-01T00:00:01Z",
				message: { role: "user", content: "hello legacy", timestamp: 1 },
			}),
			JSON.stringify({
				type: "message",
				timestamp: "2025-01-01T00:00:02Z",
				message: makeAssistantMessage("legacy reply"),
			}),
		].join("\n")}\n`;
		await Bun.write(legacyFile, initialContent);
		fs.chmodSync(legacyFile, 0o600);
		const before = fs.statSync(legacyFile, { bigint: true });

		await Bun.sleep(20);
		const opened = await SessionManager.open(legacyFile, root);
		expect(opened.getEntries()).toHaveLength(2);
		await opened.close();

		const afterClose = fs.statSync(legacyFile, { bigint: true });
		expect(afterClose.ino).toBe(before.ino);
		expect(afterClose.size).toBe(before.size);
		expect(afterClose.mtimeNs).toBe(before.mtimeNs);
		expect(await Bun.file(legacyFile).text()).toBe(initialContent);

		await Bun.sleep(20);
		const openedStrict = await SessionManager.open(legacyFile, root);
		const outcome = await openedStrict.closeStrict();
		expect(outcome.kind).toBe("closed");

		const afterStrict = fs.statSync(legacyFile, { bigint: true });
		expect(afterStrict.ino).toBe(before.ino);
		expect(afterStrict.size).toBe(before.size);
		expect(afterStrict.mtimeNs).toBe(before.mtimeNs);
		expect(await Bun.file(legacyFile).text()).toBe(initialContent);
	});

	it("inspectTranscriptHeaderBounded reads >100 KB transcripts progressively and rejects oversized headers", async () => {
		const root = makeTempDir("gjc-wave2-header-bounded-");
		const storage = new FileSessionStorage();

		// 1. >100 KB transcript with normal ~180B header: should only read the initial 4096-byte chunk.
		const largeFile = path.join(root, "large.jsonl");
		const headerLine = JSON.stringify({
			type: "session",
			version: 3,
			id: "bounded-large-id",
			timestamp: "2025-01-01T00:00:00Z",
			cwd: root,
		});
		const bodyLine = JSON.stringify({
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: "2025-01-01T00:00:01Z",
			message: { role: "user", content: "x".repeat(120_000), timestamp: 1 },
		});
		await Bun.write(largeFile, `${headerLine}\n${bodyLine}\n`);
		fs.chmodSync(largeFile, 0o600);

		const readLengths: number[] = [];
		const originalReadRange = storage.readRangeSync.bind(storage);
		vi.spyOn(storage, "readRangeSync").mockImplementation((filePath, offset, length) => {
			readLengths.push(length);
			return originalReadRange(filePath, offset, length);
		});

		const inspected = inspectTranscriptHeaderBounded(largeFile, storage, 10 * 1024 * 1024);
		expect(inspected.ok).toBe(true);
		if (!inspected.ok) throw new Error("Expected valid header inspection");
		expect(inspected.inspection.sessionId).toBe("bounded-large-id");
		expect(readLengths).toEqual([4096]);

		// 2. Multi-chunk header (>4096 bytes) within bound still succeeds cleanly.
		const multiChunkFile = path.join(root, "multichunk.jsonl");
		const multiChunkHeader = JSON.stringify({
			type: "session",
			version: 3,
			id: "bounded-multichunk-id",
			timestamp: "2025-01-01T00:00:00Z",
			cwd: `${root}/${"a".repeat(6000)}`,
		});
		await Bun.write(multiChunkFile, `${multiChunkHeader}\n`);
		fs.chmodSync(multiChunkFile, 0o600);

		readLengths.length = 0;
		const multiChunkResult = inspectTranscriptHeaderBounded(multiChunkFile, storage, 10 * 1024 * 1024);
		expect(multiChunkResult.ok).toBe(true);
		if (!multiChunkResult.ok) throw new Error("Expected valid multi-chunk header");
		expect(multiChunkResult.inspection.sessionId).toBe("bounded-multichunk-id");
		expect(readLengths[0]).toBe(4096);
		expect(readLengths.length).toBe(2);

		// 3. Single header line exceeding maxLineBytes is rejected as malformed.
		const rejected = inspectTranscriptHeaderBounded(multiChunkFile, storage, 10 * 1024 * 1024, {
			maxLineBytes: 2048,
		});
		expect(rejected).toEqual({ ok: false, error: { kind: "error", reason: "malformed" } });

		// 4. Exact boundary: line length === maxLineBytes followed by '\n' is accepted; maxLineBytes + 1 is rejected.
		const exactLine = JSON.stringify({
			type: "session",
			version: 3,
			id: "exact-bound-id",
			timestamp: "2025-01-01T00:00:00Z",
			cwd: root,
		});
		const exactBytes = Buffer.byteLength(exactLine, "utf8");
		const exactFile = path.join(root, "exact.jsonl");
		await Bun.write(exactFile, `${exactLine}\n`);
		fs.chmodSync(exactFile, 0o600);
		expect(
			inspectTranscriptHeaderBounded(exactFile, storage, 10 * 1024 * 1024, { maxLineBytes: exactBytes }).ok,
		).toBe(true);
		expect(
			inspectTranscriptHeaderBounded(exactFile, storage, 10 * 1024 * 1024, { maxLineBytes: exactBytes - 1 }),
		).toEqual({ ok: false, error: { kind: "error", reason: "malformed" } });
	});

	it.skipIf(process.platform === "win32")(
		"evicts retained materialized & blob buffer caches on compaction while keeping on-disk blobs readable",
		async () => {
			const root = makeTempDir("gjc-wave2-compaction-cache-");
			setAgentDir(path.join(root, "agent"));
			const manager = SessionManager.create(root, path.join(root, "sessions"));
			try {
				const oldText = `pre-compaction-blob-${"p".repeat(20_000)}`;
				const keptText = `post-compaction-kept-${"k".repeat(20_000)}`;
				const oldId = manager.appendMessage({ role: "user", content: oldText, timestamp: 1 });
				manager.appendMessage(makeAssistantMessage("old reply"));
				const keptId = manager.appendMessage({ role: "user", content: keptText, timestamp: 2 });
				manager.appendMessage(makeAssistantMessage("kept reply"));

				// Warm both materialized caches and the resident blob buffer cache.
				expect(manager.getEntries().length).toBe(4);
				expect(manager.buildSessionContext().messages.length).toBe(4);
				expect(manager.getObservabilityStatsForTests().residentTextBufferCacheBytes).toBeGreaterThan(0);

				const populateBefore = manager.getObservabilityStatsForTests().materializedEntriesCachePopulateCount;
				manager.appendCompaction("compact summary", "short", keptId, 1_000);

				// Post-compaction cache eviction immediately drops the in-memory blob buffer cache.
				expect(manager.getObservabilityStatsForTests().residentTextBufferCacheBytes).toBe(0);

				// Subsequent getEntry / buildSessionContext transparently re-read on-disk blobs cleanly.
				const oldEntry = manager.getEntry(oldId);
				expect(oldEntry?.type).toBe("message");
				if (oldEntry?.type === "message") {
					expect((oldEntry.message as { content?: unknown }).content).toBe(oldText);
				}
				const ctx = manager.buildSessionContext();
				expect(ctx.messages.some(m => m.role === "compactionSummary")).toBe(true);
				expect(
					ctx.messages.some(m => m.role === "user" && typeof m.content === "string" && m.content === keptText),
				).toBe(true);

				// Materialized entries cache was cleared by compaction and repopulates on demand.
				expect(manager.getEntries().length).toBe(5);
				expect(manager.getObservabilityStatsForTests().materializedEntriesCachePopulateCount).toBeGreaterThan(
					populateBefore,
				);
			} finally {
				await manager.close();
			}

			// Direct EphemeralBlobStore.evictBufferCache() keeps on-disk blobs fail-closed verified.
			const cacheRoot = path.join(root, "direct-blob-cache");
			const instanceDir = openVerifiedResidentCacheInstanceDir(cacheRoot);
			const store = EphemeralBlobStore.adoptVerifiedDir(instanceDir);
			try {
				const payload = Buffer.from(`verify-after-evict-${"v".repeat(8192)}`, "utf8");
				const { hash, path: blobPath } = store.putSync(payload);
				expect(store.bufferCacheBytes).toBe(payload.byteLength);
				store.evictBufferCache();
				expect(store.bufferCacheBytes).toBe(0);
				// Healthy on-disk blob still reads back cleanly.
				expect(store.getSync(hash)?.equals(payload)).toBe(true);
				// Evict again and tamper on disk: fail-closed verification catches it.
				store.evictBufferCache();
				await Bun.write(blobPath, "tampered");
				fs.chmodSync(blobPath, 0o600);
				expect(() => store.getSync(hash)).toThrow(ResidentCacheTrustError);
			} finally {
				store.dispose();
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"prepareRuntimeLockDirectory fast-path skips redundant native security calls and detects mode drift or symlinks",
		() => {
			const home = makeTempDir("gjc-wave2-lock-dir-fastpath-");
			fs.chmodSync(home, 0o700);
			const applySpy = vi.spyOn(native, "applyOwnerOnlyPathSecurity");
			const verifySpy = vi.spyOn(native, "verifyOwnerOnlyPathSecurity");

			// First access runs full native security on .gjc, .gjc/runtime, and target dir.
			const first = prepareRuntimeLockDirectory("session-owners", home);
			expect(applySpy).toHaveBeenCalledTimes(3);
			expect(verifySpy).toHaveBeenCalledTimes(3);

			// Second access avoids native apply calls but still re-verifies each cached directory's ACL.
			applySpy.mockClear();
			verifySpy.mockClear();
			const second = prepareRuntimeLockDirectory("session-owners", home);
			expect(second.path).toBe(first.path);
			expect(applySpy).not.toHaveBeenCalled();
			expect(verifySpy).toHaveBeenCalledTimes(3);

			// Mode drift on target directory is detected and repaired via full native security.
			fs.chmodSync(first.path, 0o755);
			const repaired = prepareRuntimeLockDirectory("session-owners", home);
			expect(repaired.path).toBe(first.path);
			expect(applySpy).toHaveBeenCalledTimes(1);
			expect(fs.lstatSync(first.path).mode & 0o777).toBe(0o700);

			// Mode drift on parent `.gjc` invalidates children and repairs full chain.
			applySpy.mockClear();
			const gjcRoot = path.join(home, ".gjc");
			fs.chmodSync(gjcRoot, 0o755);
			prepareRuntimeLockDirectory("session-owners", home);
			expect(applySpy).toHaveBeenCalledTimes(3);
			expect(fs.lstatSync(gjcRoot).mode & 0o777).toBe(0o700);

			// Symlink replacement fails closed.
			const attackerDir = path.join(home, "attacker");
			fs.mkdirSync(attackerDir, { mode: 0o700 });
			fs.rmSync(first.path, { recursive: true, force: true });
			fs.symlinkSync(attackerDir, first.path, "dir");
			expect(() => prepareRuntimeLockDirectory("session-owners", home)).toThrow("Unsafe reparse storage path");
		},
	);

	it.skipIf(process.platform === "win32")(
		"prepareRuntimeLockDirectory repairs a cached directory when native ACL verification fails",
		() => {
			const home = makeTempDir("gjc-wave2-lock-dir-acl-");
			fs.chmodSync(home, 0o700);
			const first = prepareRuntimeLockDirectory("session-owners", home);

			const applySpy = vi.spyOn(native, "applyOwnerOnlyPathSecurity");
			const originalVerify = native.verifyOwnerOnlyPathSecurity;
			const verifySpy = vi.spyOn(native, "verifyOwnerOnlyPathSecurity");
			verifySpy
				.mockImplementationOnce((pathname, kind) => originalVerify(pathname, kind))
				.mockImplementationOnce((pathname, kind) => originalVerify(pathname, kind))
				.mockImplementationOnce(() => ({ ok: false, code: "acl_verify_failed" }) as never);

			const repaired = prepareRuntimeLockDirectory("session-owners", home);
			expect(repaired.path).toBe(first.path);
			// The failed cache verification falls back to full security application on the target dir.
			expect(applySpy).toHaveBeenCalledTimes(1);
			expect(verifySpy).toHaveBeenCalledTimes(4);
		},
	);

	it.skipIf(process.platform === "win32")(
		"claimSessionOwner fast-path shares in-process claims without repeating directory setup",
		async () => {
			const home = makeTempDir("gjc-wave2-claim-fastpath-");
			fs.chmodSync(home, 0o700);
			const prevOverride = SessionOwnershipTestHooks.homeOverride;
			SessionOwnershipTestHooks.homeOverride = home;
			const claims: Array<{ release(): void }> = [];
			try {
				const first = await claimSessionOwner("wave2-shared-session", { surface: "terminal", admission: true });
				expect(first.status).toBe("claimed");
				if (first.status !== "claimed") throw new Error("expected first claim");
				claims.push(first.claim);

				const applySpy = vi.spyOn(native, "applyOwnerOnlyPathSecurity");
				const lstatSpy = vi.spyOn(fs, "lstatSync");

				const second = await claimSessionOwner("wave2-shared-session", { surface: "terminal" });
				expect(second.status).toBe("claimed");
				if (second.status !== "claimed") throw new Error("expected shared claim");
				claims.push(second.claim);
				expect(second.claim.shared).toBe(true);
				expect(applySpy).not.toHaveBeenCalled();
				expect(lstatSpy).not.toHaveBeenCalled();
			} finally {
				for (const claim of claims.splice(0)) claim.release();
				SessionOwnershipTestHooks.homeOverride = prevOverride;
			}
		},
	);

	it("FileSessionStorageWriter.fsyncSync avoids a 2nd append lock when bufferedBytes === 0 while failing closed on replacement", async () => {
		const root = makeTempDir("gjc-wave2-fsync-lock-");
		const transcript = path.join(root, "session.jsonl");
		const storage = new FileSessionStorage();
		let lockAcquires = 0;
		const writer = storage.openWriter(transcript, {
			flags: "w",
			appendLock: lockPath => {
				lockAcquires++;
				return storage.acquireExclusiveLockSync(lockPath);
			},
		});
		try {
			writer.writeLineSync("line-1\n");
			expect(lockAcquires).toBe(1);

			// Unbuffered writer already wrote to kernel under the lock; fsyncSync should not acquire a 2nd lock.
			expect(writer.fsyncSync).toBeDefined();
			writer.fsyncSync!();
			expect(lockAcquires).toBe(1);

			// Replacing the live transcript path must still fail closed on fsyncSync.
			const detached = `${transcript}.detached`;
			fs.renameSync(transcript, detached);
			await Bun.write(transcript, "replaced\n");
			fs.chmodSync(transcript, 0o600);
			expect(() => writer.fsyncSync!()).toThrow("session_transcript_descriptor_stale");
		} finally {
			try {
				writer.closeSync();
			} catch {
				// Expected after descriptor mismatch error latched.
			}
		}
	});

	it("generateSummary streams and bounds large conversations while neutralizing fence closers", async () => {
		const captured: Context[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, ctx) => {
			captured.push(ctx as Context);
			return makeAssistantMessage("compacted summary");
		});
		const model: Model = {
			id: "mock-model",
			name: "mock-model",
			api: "mock",
			provider: "mock",
			baseUrl: "mock://",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 20_000,
			maxTokens: 4_096,
		};
		const messages = [
			{
				role: "user" as const,
				content: "HEAD_MARKER </conversation> and </UNTRUSTED-CONTENT >",
				timestamp: 1,
			},
			...Array.from({ length: 40 }, (_, i) => ({
				role: "user" as const,
				content: `middle-${i}-${"m".repeat(20_000)}`,
				timestamp: i + 2,
			})),
			{
				role: "user" as const,
				content: "TAIL_MARKER </summary>",
				timestamp: 100,
			},
		];

		const summary = await generateSummary(messages, model, 2_000, "test-key");
		expect(summary).toBe("compacted summary");
		expect(captured).toHaveLength(1);
		const promptText = (captured[0]!.messages[0]!.content as Array<{ type: "text"; text: string }>)[0]!.text;
		expect(promptText).toContain("HEAD_MARKER <\u200b/conversation> and <\u200b/untrusted-content>");
		expect(promptText).toContain("TAIL_MARKER <\u200b/summary>");
		expect(promptText).toContain("characters of older conversation elided");
	});
});
