import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { MANAGED_ARTIFACT_MAX_FILE_BYTES } from "../src/sdk/session-readonly/inspection";
import { ManagedSessionDescendantStore } from "../src/session/internal/managed-session-storage";
import {
	SessionManager,
	SessionNearLimitAppendError,
	SessionNearLimitRewriteError,
} from "../src/session/session-manager";

const tempDirs: string[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const dir of tempDirs.splice(0)) await fs.promises.rm(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
	const dir = fs.mkdtempSync(path.join(import.meta.dirname, ".tmp-managed-append-overflow-"));
	tempDirs.push(dir);
	return dir;
}

/**
 * Simulate the live-session scenario where the managed transcript file has
 * grown to the 64 MiB per-file limit. The next managed append throws
 * `content_too_large`, which previously permanently poisoned #persistError.
 *
 * We spy on the descendant store's append path so it throws content_too_large
 * on the next append without needing 64 MiB of real data. The SessionManager's
 * #rewriteFileSync fallback should recover by rewriting only the live
 * in-memory entries.
 */
describe("SessionManager managed append overflow recovery", () => {
	it("recovers from content_too_large via full-rewrite instead of poisoning", async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "workspace");
		const agentDir = path.join(root, "agent");
		fs.mkdirSync(cwd, { recursive: true });
		const destination = SessionManager.managedDestination(cwd, agentDir);
		if (destination.kind !== "managed") throw new Error("Expected managed destination");

		const manager = SessionManager.create(cwd, destination);
		try {
			// Create a small valid session on disk first.
			manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
			await manager.ensureOnDisk();
			const sessionFile = manager.getSessionFile();
			if (!sessionFile) throw new Error("Expected managed session file");

			// Mock the store's appendExpectedSync to throw content_too_large,
			// simulating a transcript that has grown to the 64 MiB limit.
			const appendSpy = vi
				.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedSync")
				.mockImplementation(() => {
					throw new Error("content_too_large");
				});

			// This append should hit content_too_large and recover via #rewriteFileSync.
			expect(() => manager.appendMessage({ role: "user", content: "after-overflow", timestamp: 2 })).not.toThrow();

			appendSpy.mockRestore();

			// The session must NOT be poisoned — further appends must work.
			manager.appendMessage({ role: "user", content: "third", timestamp: 3 });
			await manager.flush();

			// The file should contain all live entries after the rewrite.
			const content = fs.readFileSync(sessionFile, "utf8");
			expect(content).toContain("after-overflow");
			expect(content).toContain("third");
		} finally {
			await manager.close();
		}
	});

	it("getTranscriptFileBytes returns the on-disk transcript size", async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "workspace");
		const agentDir = path.join(root, "agent");
		fs.mkdirSync(cwd, { recursive: true });
		const destination = SessionManager.managedDestination(cwd, agentDir);
		if (destination.kind !== "managed") throw new Error("Expected managed destination");

		const manager = SessionManager.create(cwd, destination);
		try {
			expect(manager.getTranscriptFileBytes()).toBe(0);
			manager.appendMessage({ role: "user", content: "hello world", timestamp: 1 });
			await manager.ensureOnDisk();
			const sessionFile = manager.getSessionFile();
			if (!sessionFile) throw new Error("Expected managed session file");
			const statSize = fs.statSync(sessionFile).size;
			expect(manager.getTranscriptFileBytes()).toBe(statSize);
		} finally {
			await manager.close();
		}
	});

	it("does not attempt recovery for non-content_too_large errors", async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "workspace");
		const agentDir = path.join(root, "agent");
		fs.mkdirSync(cwd, { recursive: true });
		const destination = SessionManager.managedDestination(cwd, agentDir);
		if (destination.kind !== "managed") throw new Error("Expected managed destination");

		const manager = SessionManager.create(cwd, destination);
		try {
			manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
			await manager.ensureOnDisk();

			const appendSpy = vi
				.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedSync")
				.mockImplementation(() => {
					throw new Error("some_other_error");
				});

			// A non-content_too_large error should poison the session and throw.
			let threw = false;
			try {
				manager.appendMessage({ role: "user", content: "fail", timestamp: 2 });
			} catch {
				threw = true;
			}
			expect(threw).toBe(true);

			appendSpy.mockRestore();
		} finally {
			// Suppress the poisoned close error.
			try {
				await manager.close();
			} catch {}
		}
	});
	it("surfaces SessionNearLimitRewriteError when the atomic rewrite exceeds the cap", async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "workspace");
		const agentDir = path.join(root, "agent");
		fs.mkdirSync(cwd, { recursive: true });
		const destination = SessionManager.managedDestination(cwd, agentDir);
		if (destination.kind !== "managed") throw new Error("Expected managed destination");

		const manager = SessionManager.create(cwd, destination);
		try {
			manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
			await manager.ensureOnDisk();
			const sessionFile = manager.getSessionFile();
			if (!sessionFile) throw new Error("Expected managed session file");

			// Mock the managed replace path to throw content_too_large, simulating a
			// resident transcript that no longer fits the per-file cap, and capture the
			// rejected bytes so the reported size is asserted exactly: a swapped or
			// unwired field must fail this test. A full rewrite has no appended entry,
			// so it must surface the rewrite-scoped near-limit error instead of leaking
			// a raw `content_too_large` rejection or claiming an append happened.
			let rejectedBytes = -1;
			vi.spyOn(ManagedSessionDescendantStore.prototype, "replaceExpectedIdentitySync").mockImplementation(
				(_relativePath: string, bytes: Uint8Array) => {
					rejectedBytes = bytes.byteLength;
					throw new Error("content_too_large");
				},
			);

			let thrown: unknown;
			try {
				await manager.rewriteEntries();
			} catch (err) {
				thrown = err;
			}
			expect(thrown).toBeInstanceOf(SessionNearLimitRewriteError);
			const rewriteError = thrown as SessionNearLimitRewriteError;
			expect(rewriteError.code).toBe("near_limit_rewrite");
			expect(rejectedBytes).toBeGreaterThan(0);
			expect(rewriteError.transcriptBytes).toBe(rejectedBytes);
			expect(rewriteError.capBytes).toBe(MANAGED_ARTIFACT_MAX_FILE_BYTES);
		} finally {
			// The near-limit failure is recorded on the persist chain; suppress the
			// resulting close error so cleanup does not mask the assertion.
			try {
				await manager.close();
			} catch {}
		}
	});

	it("does not latch a rejected near-limit rewrite, so later writes persist once the transcript fits", async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "workspace");
		const agentDir = path.join(root, "agent");
		fs.mkdirSync(cwd, { recursive: true });
		const destination = SessionManager.managedDestination(cwd, agentDir);
		if (destination.kind !== "managed") throw new Error("Expected managed destination");

		const manager = SessionManager.create(cwd, destination);
		try {
			manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
			await manager.ensureOnDisk();
			const sessionFile = manager.getSessionFile();
			if (!sessionFile) throw new Error("Expected managed session file");

			const replaceSpy = vi
				.spyOn(ManagedSessionDescendantStore.prototype, "replaceExpectedIdentitySync")
				.mockImplementation(() => {
					throw new Error("content_too_large");
				});
			let rewriteError: unknown;
			try {
				await manager.rewriteEntries();
			} catch (err) {
				rewriteError = err;
			}
			expect(rewriteError).toBeInstanceOf(SessionNearLimitRewriteError);

			// The rewrite wrote nothing, so it must not poison the session: a latched error
			// refuses every later write (the compaction the error message points to included)
			// and is rethrown, with its original stack, from unrelated async paths, where an
			// unobserved rejection kills the process. Once the transcript fits again the next
			// write retries the full rewrite and persists.
			replaceSpy.mockRestore();
			manager.appendMessage({ role: "user", content: "after-compaction", timestamp: 2 });
			await manager.flush();
			expect(fs.readFileSync(sessionFile, "utf8")).toContain("after-compaction");
		} finally {
			await manager.close();
		}
	});

	it("keeps a refused initial rewrite owed, so close retries it instead of discarding the entries", async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "workspace");
		const agentDir = path.join(root, "agent");
		fs.mkdirSync(cwd, { recursive: true });
		const destination = SessionManager.managedDestination(cwd, agentDir);
		if (destination.kind !== "managed") throw new Error("Expected managed destination");

		const manager = SessionManager.create(cwd, destination);
		manager.appendMessage({ role: "user", content: "never-written", timestamp: 1 });
		// A fresh session has no persisted identity yet, so its first materialization goes
		// through the plain replace and has no rewrite debt recorded before the refusal.
		const refuse = () => {
			throw new Error("content_too_large");
		};
		const replaceSpy = vi.spyOn(ManagedSessionDescendantStore.prototype, "replaceSync").mockImplementation(refuse);
		const replaceExpectedSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "replaceExpectedIdentitySync")
			.mockImplementation(refuse);
		let initialError: unknown;
		try {
			await manager.ensureOnDisk();
		} catch (err) {
			initialError = err;
		}
		expect(initialError).toBeInstanceOf(SessionNearLimitRewriteError);

		// Still over the cap: close must retry the owed rewrite and report it, not
		// succeed silently and release the only copy of the entries.
		let closeError: unknown;
		try {
			await manager.close();
		} catch (err) {
			closeError = err;
		}
		expect(closeError).toBeInstanceOf(SessionNearLimitRewriteError);
		expect(manager.getEntries().some(entry => entry.type === "message")).toBe(true);

		// Once the transcript fits, the retried close writes it.
		replaceSpy.mockRestore();
		replaceExpectedSpy.mockRestore();
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected managed session file");
		await manager.close();
		expect(fs.readFileSync(sessionFile, "utf8")).toContain("never-written");
	});

	it("fails a leave flush while a refused rewrite still owes the resident entries", async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "workspace");
		fs.mkdirSync(cwd, { recursive: true });
		const destination = SessionManager.managedDestination(cwd, path.join(root, "agent"));
		if (destination.kind !== "managed") throw new Error("Expected managed destination");

		const manager = SessionManager.create(cwd, destination);
		manager.appendMessage({ role: "user", content: "resident-only", timestamp: 1 });
		const refuse = () => {
			throw new Error("content_too_large");
		};
		const replaceSpy = vi.spyOn(ManagedSessionDescendantStore.prototype, "replaceSync").mockImplementation(refuse);
		const replaceExpectedSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "replaceExpectedIdentitySync")
			.mockImplementation(refuse);
		await expect(manager.ensureOnDisk()).rejects.toBeInstanceOf(SessionNearLimitRewriteError);

		// /new, /resume and /fork flush before replacing resident state. With nothing latched,
		// a successful flush would let them drop the only copy of "resident-only".
		await expect(manager.flushBeforeLeaving()).rejects.toBeInstanceOf(SessionNearLimitRewriteError);

		replaceSpy.mockRestore();
		replaceExpectedSpy.mockRestore();
		await manager.flushBeforeLeaving();
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected managed session file");
		expect(fs.readFileSync(sessionFile, "utf8")).toContain("resident-only");
		await manager.close();
	});

	it("admits an over-cap compaction so evicting the compacted history can make the transcript fit", async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "workspace");
		fs.mkdirSync(cwd, { recursive: true });
		const destination = SessionManager.managedDestination(cwd, path.join(root, "agent"));
		if (destination.kind !== "managed") throw new Error("Expected managed destination");

		const manager = SessionManager.create(cwd, destination);
		manager.appendMessage({ role: "user", content: "compacted-away", timestamp: 1 });
		await manager.ensureOnDisk();
		const firstKeptEntryId = manager.appendMessage({ role: "user", content: "kept", timestamp: 2 });
		// The transcript is over the cap until compaction evicts its history.
		const refuse = () => {
			throw new Error("content_too_large");
		};
		const appendSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedSync")
			.mockImplementation(refuse);
		const replaceSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "replaceExpectedIdentitySync")
			.mockImplementation(refuse);
		expect(() => manager.appendMessage({ role: "user", content: "over-cap", timestamp: 3 })).toThrow(
			SessionNearLimitAppendError,
		);

		// A second compaction must not be rolled back before its caller can evict.
		const compactionId = manager.appendCompaction("summary", "short", firstKeptEntryId, 123);
		expect(manager.getEntry(compactionId)?.type).toBe("compaction");
		expect(manager.getLatchedPersistenceFailure()).toBeUndefined();

		// Eviction shrinks the transcript; the post-compaction rewrite then persists it.
		appendSpy.mockRestore();
		replaceSpy.mockRestore();
		manager.evictCompactedContent(firstKeptEntryId, compactionId);
		await manager.rewriteEntries();
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected managed session file");
		expect(fs.readFileSync(sessionFile, "utf8")).toContain(compactionId);
		await manager.close();
	});

	it("fails an over-cap compaction that evicts nothing while its rewrite is still refused", async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "workspace");
		fs.mkdirSync(cwd, { recursive: true });
		const destination = SessionManager.managedDestination(cwd, path.join(root, "agent"));
		if (destination.kind !== "managed") throw new Error("Expected managed destination");

		const manager = SessionManager.create(cwd, destination);
		const firstKeptEntryId = manager.appendMessage({ role: "user", content: "kept", timestamp: 1 });
		await manager.ensureOnDisk();
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected managed session file");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled model");
		const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
		const agentSession = new AgentSession({
			agent: new Agent({ getApiKey: () => "test-key", initialState: { model, systemPrompt: ["test"], tools: [] } }),
			sessionManager: manager,
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage),
		});
		const refuse = () => {
			throw new Error("content_too_large");
		};
		const appendSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedSync")
			.mockImplementation(refuse);
		const replaceSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "replaceExpectedIdentitySync")
			.mockImplementation(refuse);
		try {
			// Admitted resident with the rewrite owed; keeping the first entry evicts nothing.
			const compactionId = manager.appendCompaction("summary", "short", firstKeptEntryId, 123);
			expect(manager.hasRewriteDebt()).toBe(true);

			// Live context must not move to the compaction the transcript does not hold.
			let postAppendError: unknown;
			try {
				await agentSession.applyCompactionPostAppendForTests(compactionId, firstKeptEntryId, false);
			} catch (error) {
				postAppendError = error;
			}
			expect(postAppendError).toBeInstanceOf(SessionNearLimitRewriteError);
			expect(fs.readFileSync(sessionFile, "utf8")).not.toContain(compactionId);

			// Once the rewrite fits, the same compaction lands before live context moves.
			appendSpy.mockRestore();
			replaceSpy.mockRestore();
			await agentSession.applyCompactionPostAppendForTests(compactionId, firstKeptEntryId, false);
			expect(fs.readFileSync(sessionFile, "utf8")).toContain(compactionId);
			expect(manager.hasRewriteDebt()).toBe(false);
		} finally {
			appendSpy.mockRestore();
			replaceSpy.mockRestore();
			await agentSession.dispose();
			authStorage.close();
		}
	});

	it("does not let a strictly resumed session close over a refused over-cap compaction", async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "workspace");
		fs.mkdirSync(cwd, { recursive: true });
		const destination = SessionManager.managedDestination(cwd, path.join(root, "agent"));
		if (destination.kind !== "managed") throw new Error("Expected managed destination");
		const created = SessionManager.create(cwd, destination);
		created.appendMessage({ role: "user", content: "kept", timestamp: 1 });
		created.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "reply" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2,
		});
		await created.ensureOnDisk();
		const sessionFile = created.getSessionFile();
		if (!sessionFile) throw new Error("Expected managed session file");
		await created.close();

		const inspection = await SessionManager.inspectSessionTailReadOnly(sessionFile);
		if (inspection.kind === "error") throw new Error(`Expected resumable session, got ${inspection.reason}`);
		const opened = await SessionManager.openExistingStrict(inspection.identity, destination);
		if (opened.kind !== "opened") throw new Error(`Expected strict open, got ${opened.kind}`);
		const manager = opened.manager;
		const firstKeptEntryId = manager.getEntries().find(entry => entry.type === "message")?.id;
		if (!firstKeptEntryId) throw new Error("Expected a message entry");

		const refuse = () => {
			throw new Error("content_too_large");
		};
		const appendSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedSync")
			.mockImplementation(refuse);
		const replaceSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "replaceExpectedIdentitySync")
			.mockImplementation(refuse);
		const compactionId = manager.appendCompaction("summary", "short", firstKeptEntryId, 123);
		expect(manager.hasRewriteDebt()).toBe(true);

		// Still refused: the strict close must report the unpublished compaction, not release it.
		expect((await manager.closeStrict()).kind).toBe("close_failed_retryable");
		appendSpy.mockRestore();
		replaceSpy.mockRestore();
		expect((await manager.closeStrict()).kind).toBe("closed");
		expect(fs.readFileSync(sessionFile, "utf8")).toContain(compactionId);
	});

	it("refuses a memory-guard checkpoint while a refused rewrite leaves the transcript behind", async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "workspace");
		fs.mkdirSync(cwd, { recursive: true });
		const destination = SessionManager.managedDestination(cwd, path.join(root, "agent"));
		if (destination.kind !== "managed") throw new Error("Expected managed destination");
		const manager = SessionManager.create(cwd, destination);
		const firstKeptEntryId = manager.appendMessage({ role: "user", content: "kept", timestamp: 1 });
		await manager.ensureOnDisk();
		const checkpointRoot = path.join(root, "checkpoint-root");

		const refuse = () => {
			throw new Error("content_too_large");
		};
		const appendSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedSync")
			.mockImplementation(refuse);
		const replaceSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "replaceExpectedIdentitySync")
			.mockImplementation(refuse);
		const compactionId = manager.appendCompaction("summary", "short", firstKeptEntryId, 123);

		// The on-disk transcript lacks the compaction its revisions describe: no checkpoint of it.
		const refusedLease = manager.acquireMemoryGuardParticipantIngressLease();
		try {
			await expect(
				manager.createMemoryGuardCheckpoint({ ingressLease: refusedLease, checkpointRoot }),
			).rejects.toBeInstanceOf(SessionNearLimitRewriteError);
		} finally {
			refusedLease.release();
		}
		expect(fs.existsSync(checkpointRoot)).toBe(false);

		// Once the rewrite fits, the checkpoint captures the transcript with the compaction.
		appendSpy.mockRestore();
		replaceSpy.mockRestore();
		const lease = manager.acquireMemoryGuardParticipantIngressLease();
		try {
			const checkpoint = await manager.createMemoryGuardCheckpoint({ ingressLease: lease, checkpointRoot });
			const captured = await Bun.file(path.join(checkpointRoot, checkpoint.transcript.relative_path)).text();
			expect(captured).toContain(compactionId);
		} finally {
			lease.release();
		}
		await manager.close();
	});

	it("still latches a real I/O failure of the same rewrite", async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "workspace");
		fs.mkdirSync(cwd, { recursive: true });
		const destination = SessionManager.managedDestination(cwd, path.join(root, "agent"));
		if (destination.kind !== "managed") throw new Error("Expected managed destination");

		const manager = SessionManager.create(cwd, destination);
		manager.appendMessage({ role: "user", content: "never-written", timestamp: 1 });
		const ioFailure = () => {
			const error = new Error("EIO: i/o error, write") as NodeJS.ErrnoException;
			error.code = "EIO";
			throw error;
		};
		vi.spyOn(ManagedSessionDescendantStore.prototype, "replaceSync").mockImplementation(ioFailure);
		vi.spyOn(ManagedSessionDescendantStore.prototype, "replaceExpectedIdentitySync").mockImplementation(ioFailure);
		let initialError: unknown;
		try {
			await manager.ensureOnDisk();
		} catch (err) {
			initialError = err;
		}
		expect(initialError).toBeDefined();
		expect(initialError).not.toBeInstanceOf(SessionNearLimitRewriteError);
		// Only the near-limit refusal bypasses the latch; an uncertain write stays latched.
		expect(manager.getLatchedPersistenceFailure()?.message).toContain("EIO");
		vi.restoreAllMocks();
		await manager.close().catch(() => {});
	});

	it("keeps the append near-limit contract when the recovery rewrite also overflows", async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "workspace");
		const agentDir = path.join(root, "agent");
		fs.mkdirSync(cwd, { recursive: true });
		const destination = SessionManager.managedDestination(cwd, agentDir);
		if (destination.kind !== "managed") throw new Error("Expected managed destination");

		const manager = SessionManager.create(cwd, destination);
		try {
			manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
			await manager.ensureOnDisk();
			if (!manager.getSessionFile()) throw new Error("Expected managed session file");

			// Both lanes overflow: the append cannot fit and the recovery rewrite
			// cannot shrink below the cap. The append path must still convert the
			// rewrite-scoped near-limit error into the append contract with fields
			// derived from the appended entry, not the whole rewritten transcript.
			let appendedBytes = -1;
			vi.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedSync").mockImplementation(
				(_relativePath: string, bytes: Uint8Array) => {
					appendedBytes = bytes.byteLength;
					throw new Error("content_too_large");
				},
			);
			vi.spyOn(ManagedSessionDescendantStore.prototype, "replaceExpectedIdentitySync").mockImplementation(() => {
				throw new Error("content_too_large");
			});

			let thrown: unknown;
			try {
				manager.appendMessage({ role: "user", content: "after-overflow", timestamp: 2 });
			} catch (err) {
				thrown = err;
			}
			expect(thrown).toBeInstanceOf(SessionNearLimitAppendError);
			const appendError = thrown as SessionNearLimitAppendError;
			expect(appendError.code).toBe("near_limit_append");
			expect(appendError.entryRetained).toBe(true);
			// `entryBytes` is the appended entry's own serialized size, so it must match
			// the bytes the store rejected, not the whole rewritten transcript.
			expect(appendedBytes).toBeGreaterThan(0);
			expect(appendError.entryBytes).toBe(appendedBytes);
			expect(appendError.entryBytes).toBeLessThan(appendError.capBytes);
			expect(appendError.capBytes).toBe(MANAGED_ARTIFACT_MAX_FILE_BYTES);
		} finally {
			try {
				await manager.close();
			} catch {}
		}
	});

	it("reports the append near-limit outcome when the ENOENT recovery rewrite also overflows", async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "workspace");
		const agentDir = path.join(root, "agent");
		fs.mkdirSync(cwd, { recursive: true });
		const destination = SessionManager.managedDestination(cwd, agentDir);
		if (destination.kind !== "managed") throw new Error("Expected managed destination");

		const manager = SessionManager.create(cwd, destination);
		try {
			manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
			await manager.ensureOnDisk();
			if (!manager.getSessionFile()) throw new Error("Expected managed session file");

			// Second chain into the same near-limit condition: the append lane reports
			// the transcript missing (ENOENT), so #appendManagedRecordsSync falls back
			// to recreating the file from the resident entries — and that rewrite
			// overflows the cap as well.
			vi.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedSync").mockImplementation(() => {
				const missing = new Error("ENOENT: no such file or directory") as NodeJS.ErrnoException;
				missing.code = "ENOENT";
				throw missing;
			});
			let rejectedRewriteBytes = -1;
			vi.spyOn(ManagedSessionDescendantStore.prototype, "replaceSync").mockImplementation(
				(_relativePath: string, bytes: Uint8Array) => {
					rejectedRewriteBytes = bytes.byteLength;
					throw new Error("content_too_large");
				},
			);

			let thrown: unknown;
			try {
				manager.appendMessage({ role: "user", content: "after-enoent", timestamp: 2 });
			} catch (err) {
				thrown = err;
			}
			// Unconverted, this chain surfaces as a generic SessionAppendPersistenceError
			// and the entry is rolled back out of the resident list, losing the receipt
			// for an effect that already committed.
			expect(thrown).toBeInstanceOf(SessionNearLimitAppendError);
			const appendError = thrown as SessionNearLimitAppendError;
			expect(appendError.code).toBe("near_limit_append");
			expect(appendError.entryRetained).toBe(true);
			expect(appendError.capBytes).toBe(MANAGED_ARTIFACT_MAX_FILE_BYTES);
			expect(appendError.entryBytes).toBeGreaterThan(0);
			// The rejected rewrite size is the live-transcript size, not the zero an
			// absent file would report.
			expect(rejectedRewriteBytes).toBeGreaterThan(0);
			expect(appendError.liveBytes).toBe(rejectedRewriteBytes);
			expect(
				manager
					.getEntries()
					.some(
						entry =>
							entry.type === "message" && "content" in entry.message && entry.message.content === "after-enoent",
					),
			).toBe(true);
		} finally {
			try {
				await manager.close();
			} catch {}
		}
	});
});
