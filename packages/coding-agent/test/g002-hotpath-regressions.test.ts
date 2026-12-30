import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage } from "@gajae-code/ai";
import {
	BlobCorruptError,
	disposeVerifiedResidentCacheInstanceDir,
	EphemeralBlobStore,
	openVerifiedResidentCacheInstanceDir,
	ResidentCacheTrustError,
	resetResidentCacheRootSweepCooldownForTests,
} from "@gajae-code/coding-agent/session/blob-store";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { runBashPreflightBatch } from "@gajae-code/coding-agent/tools/bash-preflight";
import { ToolAbortError, ToolError } from "@gajae-code/coding-agent/tools/tool-errors";
import { getAgentDir, getResidentCacheRootDir, setAgentDir } from "@gajae-code/utils";
import {
	DICTIONARY_PARTITION_COUNT,
	PARENT_CHILDREN_BUCKET_COUNT,
} from "../src/session/internal/session-memory-sidecar";

const originalAgentDir = getAgentDir();
const originalAgentDirOverride = process.env.GJC_CODING_AGENT_DIR;
const temporaryDirectories: string[] = [];
const openedInstanceDirs: string[] = [];

async function makeTempDir(prefix = "gjc-g002-hotpath-"): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	temporaryDirectories.push(dir);
	return dir;
}

function sha256(data: Buffer): string {
	return createHash("sha256").update(data).digest("hex");
}

function assistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		stopReason: "stop",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

function evictEphemeralBufferCache(store: EphemeralBlobStore): void {
	// Buffer cache ceiling is 8 MiB; writing three distinct 3 MiB payloads evicts prior entries.
	for (let i = 0; i < 3; i++) {
		const filler = Buffer.alloc(3 * 1024 * 1024, 0x30 + i);
		filler[0] = i;
		store.putSync(filler);
	}
}

async function waitForCondition(predicate: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return true;
		await Bun.sleep(10);
	}
	return predicate();
}

async function pathExists(target: string): Promise<boolean> {
	try {
		await fs.access(target);
		return true;
	} catch {
		return false;
	}
}

async function plantStaleInstanceDir(cacheRoot: string, nonce: string): Promise<string> {
	await fs.mkdir(cacheRoot, { recursive: true, mode: 0o700 });
	await fs.chmod(cacheRoot, 0o700);
	const staleDir = path.join(cacheRoot, `i-${nonce}`);
	await fs.mkdir(staleDir, { mode: 0o700 });
	await fs.chmod(staleDir, 0o700);
	const ownerPath = path.join(staleDir, "owner.json");
	await Bun.write(
		ownerPath,
		JSON.stringify({
			pid: 999_999_999,
			startTimeMs: null,
			nonce,
			createdAt: Date.now() - 60_000,
		}),
	);
	await fs.chmod(ownerPath, 0o600);
	return staleDir;
}

function pad4(value: number): string {
	return String(value).padStart(4, "0");
}

beforeEach(async () => {
	setAgentDir(path.join(await makeTempDir("gjc-g002-agent-"), "agent"));
	resetResidentCacheRootSweepCooldownForTests();
});

afterEach(async () => {
	vi.restoreAllMocks();
	resetResidentCacheRootSweepCooldownForTests();
	for (const instanceDir of openedInstanceDirs.splice(0)) {
		try {
			disposeVerifiedResidentCacheInstanceDir(instanceDir);
		} catch {
			// Best-effort cleanup for already-disposed or mutated test dirs.
		}
	}
	setAgentDir(originalAgentDir);
	if (originalAgentDirOverride === undefined) delete process.env.GJC_CODING_AGENT_DIR;
	else process.env.GJC_CODING_AGENT_DIR = originalAgentDirOverride;
	await Promise.all(temporaryDirectories.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe.skipIf(process.platform === "win32")("EphemeralBlobStore repeat-put trust & durability", () => {
	const payloadSizes = [
		["small (<= 8 MiB)", 64 * 1024],
		["large (> 8 MiB)", 8 * 1024 * 1024 + 1024],
	] as const;

	const putMethods = ["putSync", "putImmutableSync"] as const;

	for (const [sizeLabel, byteLength] of payloadSizes) {
		for (const method of putMethods) {
			it(`recreates externally unlinked ${sizeLabel} blob on repeat ${method} and survives LRU eviction`, async () => {
				const root = await makeTempDir();
				const instanceDir = openVerifiedResidentCacheInstanceDir(path.join(root, "resident-cache"));
				const store = EphemeralBlobStore.adoptVerifiedDir(instanceDir);
				try {
					const payload = Buffer.alloc(byteLength, 0x41);
					payload.write(`unlink-${method}-${byteLength}`, 0, "utf8");
					const first = store[method](payload);
					expect(await Bun.file(first.path).exists()).toBe(true);

					// Externally unlink the blob on disk.
					await fs.unlink(first.path);
					expect(await Bun.file(first.path).exists()).toBe(false);

					// Repeat put MUST NOT skip disk write via stale hash memoization.
					const second = store[method](payload);
					expect(second.hash).toBe(first.hash);
					expect(await Bun.file(second.path).exists()).toBe(true);

					// Evict the 8 MiB in-memory LRU buffer cache; disk read must still succeed.
					evictEphemeralBufferCache(store);
					const readBack = store.getSync(first.hash);
					expect(readBack).not.toBeNull();
					expect(readBack!.byteLength).toBe(payload.byteLength);
					expect(sha256(readBack!)).toBe(first.hash);
				} finally {
					store.dispose();
				}
			});

			it(`fails closed with ResidentCacheTrustError on repeat ${method} after symlink replacement (${sizeLabel})`, async () => {
				const root = await makeTempDir();
				const instanceDir = openVerifiedResidentCacheInstanceDir(path.join(root, "resident-cache"));
				const store = EphemeralBlobStore.adoptVerifiedDir(instanceDir);
				try {
					const payload = Buffer.alloc(byteLength, 0x42);
					payload.write(`symlink-${method}-${byteLength}`, 0, "utf8");
					const first = store[method](payload);

					const attackerFile = path.join(root, "attacker-target.bin");
					await Bun.write(attackerFile, "attacker-original-bytes");
					await fs.unlink(first.path);
					await fs.symlink(attackerFile, first.path);

					expect(() => store[method](payload)).toThrow(ResidentCacheTrustError);
					expect((await fs.lstat(first.path)).isSymbolicLink()).toBe(true);
					expect(await Bun.file(attackerFile).text()).toBe("attacker-original-bytes");
				} finally {
					store.dispose();
				}
			});

			it(`fails closed with ResidentCacheTrustError on repeat ${method} after same-size or different-size corruption (${sizeLabel})`, async () => {
				const root = await makeTempDir();
				const instanceDir = openVerifiedResidentCacheInstanceDir(path.join(root, "resident-cache"));
				const store = EphemeralBlobStore.adoptVerifiedDir(instanceDir);
				try {
					const payload = Buffer.alloc(byteLength, 0x43);
					payload.write(`corrupt-${method}-${byteLength}`, 0, "utf8");
					const first = store[method](payload);

					// Same-size corruption (1-bit flip).
					const sameSizeCorrupt = Buffer.from(payload);
					sameSizeCorrupt[0] ^= 0xff;
					await Bun.write(first.path, sameSizeCorrupt);
					await fs.chmod(first.path, 0o600);
					expect(() => store[method](payload)).toThrow(ResidentCacheTrustError);

					// Different-size corruption.
					await Bun.write(first.path, Buffer.from("truncated"));
					await fs.chmod(first.path, 0o600);
					expect(() => store[method](payload)).toThrow(ResidentCacheTrustError);
				} finally {
					store.dispose();
				}
			});
		}
	}

	it("preserves non-adopted EphemeralBlobStore unlink recreation and putImmutableSync corruption detection", async () => {
		const root = await makeTempDir();
		const store = new EphemeralBlobStore(path.join(root, "ephemeral"));
		try {
			const payload = Buffer.alloc(32 * 1024, 0x55);
			const first = store.putSync(payload);
			await fs.unlink(first.path);
			expect(await Bun.file(first.path).exists()).toBe(false);

			store.putSync(payload);
			expect(await Bun.file(first.path).exists()).toBe(true);
			evictEphemeralBufferCache(store);
			expect(store.getSync(first.hash)?.equals(payload)).toBe(true);

			// Corrupt the file on disk; putImmutableSync must throw BlobCorruptError rather than trusting it.
			await Bun.write(first.path, Buffer.alloc(payload.byteLength, 0x99));
			await fs.chmod(first.path, 0o600);
			expect(() => store.putImmutableSync(payload)).toThrow(BlobCorruptError);
		} finally {
			store.dispose();
		}
	});

	it.each([
		"symlink",
		"corrupt",
	] as const)("demotes SessionManager resident store on repeat identical large text after %s tampering", async mode => {
		const root = await makeTempDir();
		const sm = SessionManager.create(root, path.join(root, "sessions"));
		try {
			const largeText = `repeat-demotion-${mode}-${"x".repeat(16_384)}`;
			const firstId = sm.appendMessage({ role: "user", content: largeText, timestamp: Date.now() });
			const cacheDir = sm.residentTextCacheDirForTests();
			expect(cacheDir).toBeDefined();
			const hash = sha256(Buffer.from(largeText, "utf8"));
			const blobPath = path.join(cacheDir!, hash);
			expect(await Bun.file(blobPath).exists()).toBe(true);

			if (mode === "symlink") {
				const decoy = path.join(root, "decoy.txt");
				await Bun.write(decoy, "decoy-bytes");
				await fs.unlink(blobPath);
				await fs.symlink(decoy, blobPath);
			} else {
				const tampered = Buffer.from(largeText, "utf8");
				tampered[0] ^= 0xff;
				await Bun.write(blobPath, tampered);
				await fs.chmod(blobPath, 0o600);
			}

			// Appending the exact same text must re-verify disk, hit ResidentCacheTrustError,
			// and demote to memory rather than silently masking the tampered cache file.
			const secondId = sm.appendMessage({ role: "user", content: largeText, timestamp: Date.now() });
			expect(sm.getObservabilityStatsForTests().residentCacheTrustRejectCount).toBeGreaterThanOrEqual(1);
			expect(sm.getObservabilityStatsForTests().residentCacheDegradedReason).toBeDefined();
			expect(JSON.stringify(sm.getEntry(firstId))).toContain(largeText);
			expect(JSON.stringify(sm.getEntry(secondId))).toContain(largeText);
		} finally {
			await sm.close().catch(() => {});
		}
	});

	it("throttles scheduled root sweeps with cooldown and honors resetResidentCacheRootSweepCooldownForTests", async () => {
		const cacheRoot = getResidentCacheRootDir(getAgentDir());
		const stale1 = await plantStaleInstanceDir(cacheRoot, "stale-one");

		// First open schedules a sweep immediately and reaps stale-one.
		const inst1 = openVerifiedResidentCacheInstanceDir(cacheRoot);
		openedInstanceDirs.push(inst1);
		expect(await waitForCondition(async () => !(await pathExists(stale1)))).toBe(true);

		// Second open within the cooldown window must NOT reap a newly planted stale directory.
		const stale2 = await plantStaleInstanceDir(cacheRoot, "stale-two");
		const inst2 = openVerifiedResidentCacheInstanceDir(cacheRoot);
		openedInstanceDirs.push(inst2);
		await Bun.sleep(75);
		expect(await pathExists(stale2)).toBe(true);

		// Per-root reset lifts the cooldown for this root.
		resetResidentCacheRootSweepCooldownForTests(cacheRoot);
		const inst3 = openVerifiedResidentCacheInstanceDir(cacheRoot);
		openedInstanceDirs.push(inst3);
		expect(await waitForCondition(async () => !(await pathExists(stale2)))).toBe(true);

		// Global reset (no argument) also lifts cooldown.
		const stale3 = await plantStaleInstanceDir(cacheRoot, "stale-three");
		const inst4 = openVerifiedResidentCacheInstanceDir(cacheRoot);
		openedInstanceDirs.push(inst4);
		await Bun.sleep(75);
		expect(await pathExists(stale3)).toBe(true);

		resetResidentCacheRootSweepCooldownForTests();
		const inst5 = openVerifiedResidentCacheInstanceDir(cacheRoot);
		openedInstanceDirs.push(inst5);
		expect(await waitForCondition(async () => !(await pathExists(stale3)))).toBe(true);
	});
});

describe("SessionManager fast branch queries and disposable sidecar cleanup", () => {
	it("resolves getLatestBranchEntryByType, hasBranchEntryId, and getBranchTail accurately across branches", () => {
		const sm = SessionManager.inMemory();
		const msgA = sm.appendMessage({ role: "user", content: "msg-A", timestamp: Date.now() });
		const think1 = sm.appendThinkingLevelChange("low");
		const msgB = sm.appendMessage(assistantMessage("msg-B"));
		const think2 = sm.appendThinkingLevelChange("high");

		// Branch back to msgA and add a distinct branch.
		sm.branch(msgA);
		const msgC = sm.appendMessage({ role: "user", content: "msg-C", timestamp: Date.now() });
		const model1 = sm.appendModelChange("anthropic/claude-sonnet-4-5", "default");

		// Current leaf is model1 on branch [msgA -> msgC -> model1].
		expect(sm.getLatestBranchEntryByType("thinking_level_change")).toBeNull();
		expect(sm.getLatestBranchEntryByType("model_change")?.id).toBe(model1);
		expect(sm.getLatestBranchEntryByType("message")?.id).toBe(msgC);

		// Explicit fromId on the other branch [msgA -> think1 -> msgB -> think2].
		expect(sm.getLatestBranchEntryByType("thinking_level_change", msgB)?.id).toBe(think1);
		expect(sm.getLatestBranchEntryByType("thinking_level_change", think2)?.id).toBe(think2);
		expect(sm.getLatestBranchEntryByType("model_change", think2)).toBeNull();

		// hasBranchEntryId checks exact ancestry on active and explicit branches.
		expect(sm.hasBranchEntryId(msgA)).toBe(true);
		expect(sm.hasBranchEntryId(msgC)).toBe(true);
		expect(sm.hasBranchEntryId(model1)).toBe(true);
		expect(sm.hasBranchEntryId(msgB)).toBe(false);
		expect(sm.hasBranchEntryId(think1)).toBe(false);
		expect(sm.hasBranchEntryId(msgB, think2)).toBe(true);
		expect(sm.hasBranchEntryId(think1, msgB)).toBe(true);
		expect(sm.hasBranchEntryId("does-not-exist")).toBe(false);

		// getBranchTail returns chronological order and respects limit edge cases.
		expect(sm.getBranchTail(0)).toEqual([]);
		expect(sm.getBranchTail(-5)).toEqual([]);
		expect(sm.getBranchTail(Number.NaN)).toEqual([]);
		expect(sm.getBranchTail(0.9)).toEqual([]);
		expect(sm.getBranchTail(1).map(e => e.id)).toEqual([model1]);
		expect(sm.getBranchTail(2).map(e => e.id)).toEqual([msgC, model1]);
		expect(sm.getBranchTail(2.8).map(e => e.id)).toEqual([msgC, model1]);
		expect(sm.getBranchTail(100).map(e => e.id)).toEqual([msgA, msgC, model1]);
		expect(sm.getBranchTail(Number.POSITIVE_INFINITY).map(e => e.id)).toEqual([msgA, msgC, model1]);
		expect(sm.getBranchTail(2, think2).map(e => e.id)).toEqual([msgB, think2]);
		expect(sm.getBranchTail(10, "nonexistent-leaf")).toEqual([]);
	});

	it("terminates cleanly on cyclic parentId graphs in getLatestBranchEntryByType, hasBranchEntryId, and getBranchTail", async () => {
		const root = await makeTempDir();
		const sessionFile = path.join(root, "cyclic-session.jsonl");
		const header = {
			type: "session",
			version: 3,
			id: "cyclic-test-session",
			timestamp: new Date().toISOString(),
			cwd: root,
		};
		const e1 = {
			type: "message",
			id: "e1",
			parentId: "e2",
			timestamp: new Date().toISOString(),
			message: { role: "user", content: "cycle-1", timestamp: Date.now() },
		};
		const e2 = {
			type: "thinking_level_change",
			id: "e2",
			parentId: "e1",
			timestamp: new Date().toISOString(),
			thinkingLevel: "medium",
		};
		const e3 = {
			type: "message",
			id: "e3",
			parentId: "e2",
			timestamp: new Date().toISOString(),
			message: { role: "user", content: "tail-3", timestamp: Date.now() },
		};
		await Bun.write(sessionFile, `${[header, e1, e2, e3].map(entry => JSON.stringify(entry)).join("\n")}\n`);

		const sm = await SessionManager.open(sessionFile);
		try {
			// Cycle guard must terminate and return null/false for absent targets.
			expect(sm.getLatestBranchEntryByType("compaction", "e3")).toBeNull();
			expect(sm.getLatestBranchEntryByType("thinking_level_change", "e3")?.id).toBe("e2");
			expect(sm.hasBranchEntryId("missing-id", "e3")).toBe(false);
			expect(sm.hasBranchEntryId("e1", "e3")).toBe(true);
			expect(sm.hasBranchEntryId("e2", "e3")).toBe(true);
			// getBranchTail must break on cycle without duplicating nodes.
			expect(sm.getBranchTail(10, "e3").map(e => e.id)).toEqual(["e1", "e2", "e3"]);
			expect(sm.getBranchTail(2, "e3").map(e => e.id)).toEqual(["e2", "e3"]);
		} finally {
			await sm.close();
		}
	});

	it("removes only valid disposable sidecar files and preserves non-sidecar or out-of-range siblings on legacy open", async () => {
		const root = await makeTempDir();
		const sessionsDir = path.join(root, "sessions");
		const created = SessionManager.create(root, sessionsDir);
		created.appendMessage({ role: "user", content: "hello sidecars", timestamp: Date.now() });
		await created.ensureOnDisk();
		await created.flush();
		const sessionFile = created.getSessionFile();
		expect(sessionFile).toBeDefined();
		await created.close();

		const legacyDir = path.dirname(sessionFile!);
		const base = path.basename(sessionFile!);
		const maxParentBucket = pad4(PARENT_CHILDREN_BUCKET_COUNT - 1);
		const overflowParentBucket = pad4(PARENT_CHILDREN_BUCKET_COUNT);
		const maxDictPart = pad4(DICTIONARY_PARTITION_COUNT - 1);
		const overflowDictPart = pad4(DICTIONARY_PARTITION_COUNT);

		const disposableNames = [
			`${base}.spill.idx`,
			`${base}.spill.tail`,
			`${base}.spill.commit`,
			`${base}.spill.dict-meta`,
			`${base}.spill.metadata-delta`,
			`${base}.spill.parent-0000`,
			`${base}.spill.parent-${maxParentBucket}`,
			`${base}.spill.dict-part-0000`,
			`${base}.spill.dict-part-${maxDictPart}`,
		];
		const preservedNames = [
			`${base}.spill.parent-${overflowParentBucket}`,
			`${base}.spill.parent-000`,
			`${base}.spill.parent-abcd`,
			`${base}.spill.dict-part-${overflowDictPart}`,
			`${base}.spill.dict-part-00`,
			`${base}.spill.unknown`,
			`${base}.spill.idx.bak`,
			"other-session.jsonl.spill.idx",
			`${base}.notes.txt`,
		];

		for (const name of [...disposableNames, ...preservedNames]) {
			await Bun.write(path.join(legacyDir, name), "fixture");
		}

		const reopened = await SessionManager.open(sessionFile!);
		try {
			for (const name of disposableNames) {
				expect(
					await Bun.file(path.join(legacyDir, name)).exists(),
					`expected disposable sidecar ${name} to be removed`,
				).toBe(false);
			}
			for (const name of preservedNames) {
				expect(
					await Bun.file(path.join(legacyDir, name)).exists(),
					`expected non-sidecar ${name} to be preserved`,
				).toBe(true);
			}
		} finally {
			await reopened.close();
		}
	});
});

describe("runBashPreflightBatch", () => {
	const baseOptions = {
		cwd: process.cwd(),
		sessionRoot: process.cwd(),
		brushBash: true,
		env: { TARGET: "build" },
	};

	it("returns an empty array immediately for an empty batch", async () => {
		expect(await runBashPreflightBatch([])).toEqual([]);
	});

	it("batches multiple requests in order through a single worker", async () => {
		const results = await runBashPreflightBatch([
			{ command: "echo safe", options: baseOptions, overlay: {} },
			{ command: "bash -c 'echo subshell'", options: baseOptions, overlay: {} },
			{ command: "rm -rf /", options: baseOptions, overlay: {} },
			{ command: 'rm -rf "$TARGET"', options: baseOptions, overlay: { TARGET: baseOptions.cwd } },
		]);

		expect(results).toHaveLength(4);
		expect(results[0]).toEqual({ block: false, requiresFreshShell: false });
		expect(results[1]).toEqual({ block: false, requiresFreshShell: true });
		expect(results[2]).toMatchObject({ block: true });
		expect(results[3]).toMatchObject({ block: true });
	});

	it("fails closed on a partial batch error without returning partial results", async () => {
		const uncloneableOverlay = new Proxy({ TARGET: "build" }, {});
		await expect(
			runBashPreflightBatch([
				{ command: "echo first-ok", options: baseOptions, overlay: {} },
				{ command: "echo second-fails-postMessage", options: baseOptions, overlay: uncloneableOverlay },
				{ command: "echo third-never-run", options: baseOptions, overlay: {} },
			]),
		).rejects.toThrow(ToolError);
	});

	it("rejects with ToolAbortError when aborted before start or mid-batch", async () => {
		const preAborted = new AbortController();
		preAborted.abort();
		await expect(
			runBashPreflightBatch([{ command: "echo ok", options: baseOptions, overlay: {} }], preAborted.signal),
		).rejects.toBeInstanceOf(ToolAbortError);

		const midBatch = new AbortController();
		const heavyCommand = "git status; ".repeat(1_000);
		const pending = runBashPreflightBatch(
			[
				{ command: heavyCommand, options: baseOptions, overlay: {} },
				{ command: heavyCommand, options: baseOptions, overlay: {} },
			],
			midBatch.signal,
		);
		midBatch.abort();
		await expect(pending).rejects.toBeInstanceOf(ToolAbortError);
	});

	it("rejects with a timeout ToolError when a batch exceeds timeoutMs and allows later batches", async () => {
		const heavyCommand = "git status; ".repeat(1_000);
		await expect(
			runBashPreflightBatch(
				[
					{ command: heavyCommand, options: baseOptions, overlay: {} },
					{ command: heavyCommand, options: baseOptions, overlay: {} },
				],
				undefined,
				1,
			),
		).rejects.toThrow(/preflight timed out.*not run/i);

		const recovery = await runBashPreflightBatch([
			{ command: "echo recovered-1", options: baseOptions, overlay: {} },
			{ command: "echo recovered-2", options: baseOptions, overlay: {} },
		]);
		expect(recovery).toEqual([
			{ block: false, requiresFreshShell: false },
			{ block: false, requiresFreshShell: false },
		]);
	});
});
