import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { isEmbeddedAppendRefused, isEmbeddedWriteUncertain } from "../src/sdk/embedding";
import { MANAGED_ARTIFACT_MAX_FILE_BYTES } from "../src/sdk/session-readonly/inspection";
import { ManagedReplaceError, ManagedSessionDescendantStore } from "../src/session/internal/managed-session-storage";
import {
	SessionAppendPersistenceError,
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
	it("shrinks a capped transcript even when the compaction summary itself cannot fit (#8006)", async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "workspace");
		await fs.promises.mkdir(cwd);
		const destination = SessionManager.managedDestination(cwd, path.join(root, "agent"));
		if (destination.kind !== "managed") throw new Error("Expected managed destination");
		const manager = SessionManager.create(cwd, destination);
		try {
			manager.appendMessage({ role: "user", content: [{ type: "text", text: "x".repeat(8192) }], timestamp: 1 });
			const kept = manager.appendMessage({ role: "user", content: "keep me", timestamp: 2 });
			await manager.ensureOnDisk();
			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected managed session file");
			const before = Bun.file(file).size;
			vi.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedSync").mockImplementationOnce(() => {
				throw new Error("content_too_large");
			});
			vi.spyOn(ManagedSessionDescendantStore.prototype, "replaceExpectedIdentitySync").mockImplementationOnce(() => {
				throw new Error("content_too_large");
			});
			const id = manager.appendCompaction("summary", undefined, kept, 2000);
			expect(Bun.file(file).size).toBeLessThan(before);
			manager.appendMessage({ role: "user", content: "after compaction", timestamp: 3 });
			await manager.flush();
			const transcript = await Bun.file(file).text();
			expect(transcript).toContain(id);
			expect(transcript).toContain("keep me");
			expect(transcript).toContain("after compaction");
		} finally {
			await manager.close();
		}
	});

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
	it("terminates strict disposal without claiming a refused first publication was durable", async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "workspace");
		await fs.promises.mkdir(cwd);
		const manager = SessionManager.create(cwd, SessionManager.managedDestination(cwd, path.join(root, "agent")));
		manager.appendMessage({ role: "user", content: "resident only", timestamp: 1 });
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected managed session file");
		const replace = vi.spyOn(ManagedSessionDescendantStore.prototype, "replaceSync").mockImplementation(() => {
			throw new Error("content_too_large");
		});
		try {
			await expect(manager.ensureOnDisk()).rejects.toBeInstanceOf(SessionNearLimitRewriteError);
			const outcome = await manager.closeStrict();
			expect(outcome.kind).toBe("close_unknown");
			if (outcome.kind !== "close_unknown") throw new Error("Expected terminal refusal");
			expect(outcome.error.cause).toBeInstanceOf(SessionNearLimitRewriteError);
			expect(outcome.error.message).toContain("closed without saving pending changes");
			expect(manager.getEntries()).toHaveLength(0);
			const attempts = replace.mock.calls.length;
			expect(await manager.closeStrict()).toEqual(outcome);
			expect(replace.mock.calls).toHaveLength(attempts);
			expect(await Bun.file(file).exists()).toBe(false);
		} finally {
			replace.mockRestore();
		}
		expect((await manager.flushAndCloseStrict()).kind).toBe("close_unknown");
		expect(await Bun.file(file).exists()).toBe(false);
	});

	it("retains a refused first publication through flush and close until retry succeeds", async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "workspace");
		await fs.promises.mkdir(cwd);
		const manager = SessionManager.create(cwd, SessionManager.managedDestination(cwd, path.join(root, "agent")));
		manager.appendMessage({ role: "user", content: "resident only", timestamp: 1 });
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected managed session file");
		const replace = vi.spyOn(ManagedSessionDescendantStore.prototype, "replaceSync").mockImplementation(() => {
			throw new Error("content_too_large");
		});
		try {
			await expect(manager.ensureOnDisk()).rejects.toBeInstanceOf(SessionNearLimitRewriteError);
			await expect(manager.flush()).rejects.toBeInstanceOf(SessionNearLimitRewriteError);
			await expect(manager.close()).rejects.toBeInstanceOf(SessionNearLimitRewriteError);
			expect(await Bun.file(sessionFile).exists()).toBe(false);
		} finally {
			replace.mockRestore();
			await manager.close();
		}
		expect(await Bun.file(sessionFile).text()).toContain("resident only");
	});

	it("surfaces SessionNearLimitRewriteError without blocking subsequent writes", async () => {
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
			await expect(manager.flush()).rejects.toBeInstanceOf(SessionNearLimitRewriteError);

			vi.restoreAllMocks();
			manager.appendMessage({ role: "user", content: "after rejection", timestamp: 2 });
			await manager.flush();
			const transcript = await Bun.file(sessionFile).text();
			expect(transcript).toContain("original");
			expect(transcript).toContain("after rejection");
		} finally {
			await manager.close();
		}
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
			await expect(manager.flush()).rejects.toBeInstanceOf(SessionNearLimitRewriteError);
			vi.restoreAllMocks();
			await manager.flush();
			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected managed session file");
			expect(await Bun.file(file).text()).toContain("after-overflow");
		} finally {
			try {
				await manager.close();
			} catch {}
		}
	});

	it("publishes compaction and eviction together under a still-enforced rewrite cap", async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "workspace");
		await fs.promises.mkdir(cwd);
		const manager = SessionManager.create(cwd, SessionManager.managedDestination(cwd, path.join(root, "agent")));
		try {
			const cap = 16_384;
			const text = "history".repeat(2000);
			manager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
			await manager.ensureOnDisk();
			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected managed session file");
			const before = await Bun.file(file).text();
			expect(Buffer.byteLength(before)).toBeLessThan(cap);
			const store = ManagedSessionDescendantStore.prototype;
			const replace = store.replaceExpectedIdentitySync;
			vi.spyOn(store, "replaceExpectedIdentitySync").mockImplementation(function (
				this: ManagedSessionDescendantStore,
				...args
			) {
				if (args[1].byteLength > cap) throw new Error("content_too_large");
				return replace.apply(this, args);
			});
			vi.spyOn(store, "appendExpectedSync").mockImplementationOnce(() => {
				throw new Error("content_too_large");
			});
			const receipt = "receipt".repeat(600);
			expect(() => manager.appendMessage({ role: "user", content: receipt, timestamp: 2 })).toThrow(
				SessionNearLimitAppendError,
			);
			const kept = manager.getLeafId();
			if (!kept) throw new Error("Expected retained receipt");
			expect(() => manager.appendCompaction("x".repeat(cap), undefined, kept, 5000)).toThrow(
				SessionAppendPersistenceError,
			);
			expect(manager.getLeafId()).toBe(kept);
			expect(await Bun.file(file).text()).toBe(before);
			await expect(manager.flush()).rejects.toBeInstanceOf(SessionNearLimitRewriteError);

			const id = manager.appendCompaction("summary", undefined, kept, 5000);
			expect(manager.evictCompactedContent(kept, id).alreadyEvictedEntries).toBe(1);
			await manager.flush();
			const transcript = await Bun.file(file).text();
			expect(transcript).toContain(`"compactionEntryId":"${id}"`);
			expect(transcript).toContain(receipt);
			expect(transcript).not.toContain(text);
		} finally {
			vi.restoreAllMocks();
			await manager.close();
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
			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected managed session file");

			// Second chain into the same near-limit condition: the append lane reports
			// the transcript missing (ENOENT), so #appendManagedRecordsSync falls back
			// to recreating the file from the resident entries — and that rewrite
			// overflows the cap as well.
			vi.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedSync").mockImplementation(() => {
				// Lose the predecessor after the identity check but before the append.
				fs.unlinkSync(file);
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

	it("publishes a first compaction after a refused first publication without an explicit flush", async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "workspace");
		await fs.promises.mkdir(cwd);
		const destination = SessionManager.managedDestination(cwd, path.join(root, "agent"));
		const manager = SessionManager.create(cwd, destination);
		try {
			const text = "history".repeat(2000);
			manager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
			manager.appendMessage({ role: "user", content: "kept", timestamp: 2 });
			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected managed session file");
			const replace = vi.spyOn(ManagedSessionDescendantStore.prototype, "replaceSync").mockImplementation(() => {
				throw new Error("content_too_large");
			});
			await expect(manager.ensureOnDisk()).rejects.toBeInstanceOf(SessionNearLimitRewriteError);
			replace.mockRestore();

			const kept = manager.getLeafId();
			if (!kept) throw new Error("Expected retained entry id");
			const id = manager.appendCompaction("summary", undefined, kept, 5000);
			expect(manager.getLeafId()).toBe(id);
			const transcript = await Bun.file(file).text();
			expect(transcript).toContain(id);
			expect(transcript).toContain("kept");
			expect(transcript).not.toContain(text);
		} finally {
			vi.restoreAllMocks();
			await manager.close();
		}
	});

	it("leaves the original transcript intact when strict resume cannot publish before disposal", async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "workspace");
		await fs.promises.mkdir(cwd);
		const destination = SessionManager.managedDestination(cwd, path.join(root, "agent"));
		const initial = SessionManager.create(cwd, destination);
		initial.appendMessage({ role: "user", content: "original", timestamp: 1 });
		await initial.ensureOnDisk();
		const file = initial.getSessionFile();
		if (!file) throw new Error("Expected managed session file");
		await initial.close();
		const original = await Bun.file(file).text();
		const inspection = await SessionManager.inspectSessionTailReadOnly(file);
		if (inspection.kind === "error") throw new Error("Expected resumable inspection");
		const opened = await SessionManager.openExistingStrict(inspection.identity, destination);
		if (opened.kind !== "opened") throw new Error("Expected strict open success");
		const resumed = opened.manager;
		const store = ManagedSessionDescendantStore.prototype;
		const refuse = (): never => {
			throw new Error("content_too_large");
		};
		const append = vi.spyOn(store, "appendExpectedSync").mockImplementation(refuse);
		const replace = vi.spyOn(store, "replaceExpectedIdentitySync").mockImplementation(refuse);
		try {
			expect(() => resumed.appendMessage({ role: "user", content: "resident only", timestamp: 2 })).toThrow(
				SessionNearLimitAppendError,
			);
			const beforeClose = replace.mock.calls.length;
			const closing = resumed.closeStrict();
			const concurrent = resumed.closeStrict();
			const joining = Promise.allSettled([resumed.flush(), resumed.close()]);
			const outcome = await closing;
			expect(await concurrent).toEqual(outcome);
			expect(replace.mock.calls).toHaveLength(beforeClose + 1);
			expect((await joining).map(result => result.status)).toEqual(["rejected", "rejected"]);
			expect(outcome.kind).toBe("close_unknown");
			if (outcome.kind !== "close_unknown") throw new Error("Expected terminal refusal");
			expect(outcome.error.cause).toBeInstanceOf(SessionNearLimitRewriteError);
			expect(outcome.error.message).toContain("closed without saving pending changes");
		} finally {
			append.mockRestore();
			replace.mockRestore();
		}
		expect(await Bun.file(file).text()).toBe(original);
		const successor = await SessionManager.openExistingStrict(inspection.identity, destination);
		if (successor.kind !== "opened") throw new Error("Expected ownership handoff");
		try {
			successor.manager.appendMessage({ role: "user", content: "successor", timestamp: 3 });
			await successor.manager.flush();
			const published = await Bun.file(file).text();
			expect(published).toContain("successor");
			expect((await resumed.flushAndCloseStrict()).kind).toBe("close_unknown");
			expect(await Bun.file(file).text()).toBe(published);
		} finally {
			await successor.manager.close();
		}
	});

	it("surfaces publication debt after refused append and compaction on strict resume", async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "workspace");
		await fs.promises.mkdir(cwd);
		const destination = SessionManager.managedDestination(cwd, path.join(root, "agent"));
		const initial = SessionManager.create(cwd, destination);
		initial.appendMessage({ role: "user", content: "original", timestamp: 1 });
		await initial.ensureOnDisk();
		const file = initial.getSessionFile();
		if (!file) throw new Error("Expected managed session file");
		await initial.close();
		const inspection = await SessionManager.inspectSessionTailReadOnly(file);
		if (inspection.kind === "error") throw new Error("Expected resumable inspection");
		const opened = await SessionManager.openExistingStrict(inspection.identity, destination);
		if (opened.kind !== "opened") throw new Error("Expected strict open success");
		const resumed = opened.manager;
		const store = ManagedSessionDescendantStore.prototype;
		const append = vi.spyOn(store, "appendExpectedSync").mockImplementation(() => {
			throw new Error("content_too_large");
		});
		const replace = vi.spyOn(store, "replaceExpectedIdentitySync").mockImplementation(() => {
			throw new Error("content_too_large");
		});
		try {
			expect(() => resumed.appendMessage({ role: "user", content: "resident only", timestamp: 2 })).toThrow(
				SessionNearLimitAppendError,
			);
			const kept = resumed.getLeafId();
			if (!kept) throw new Error("Expected retained entry id");
			expect(() =>
				resumed.appendCompaction("x".repeat(MANAGED_ARTIFACT_MAX_FILE_BYTES), undefined, kept, 5000),
			).toThrow(SessionAppendPersistenceError);
			await expect(resumed.flush()).rejects.toBeInstanceOf(SessionNearLimitRewriteError);
			await expect(resumed.close()).rejects.toBeInstanceOf(SessionNearLimitRewriteError);
			expect(
				resumed
					.getEntries()
					.some(
						entry =>
							entry.type === "message" &&
							"content" in entry.message &&
							entry.message.content === "resident only",
					),
			).toBe(true);
		} finally {
			append.mockRestore();
			replace.mockRestore();
		}
		await resumed.flush();
		expect(await Bun.file(file).text()).toContain("resident only");
		await resumed.close();
	});

	it("keeps Windows access denial during near-limit recovery uncommitted without blaming another writer", async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "workspace");
		fs.mkdirSync(cwd);
		const manager = SessionManager.create(cwd, SessionManager.managedDestination(cwd, path.join(root, "agent")));
		const session = { sessionManager: manager };
		const first = manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
		await manager.ensureOnDisk();
		await manager.flush();
		const file = manager.getSessionFile()!;
		const before = await Bun.file(file).text();
		const failure = new ManagedReplaceError(
			{ ok: false, code: "access_denied", windowsErrorCode: "0xC0000022" },
			"receipt",
			"replacement",
		);
		const store = ManagedSessionDescendantStore.prototype;
		const append = vi.spyOn(store, "appendExpectedSync").mockImplementationOnce(() => {
			throw new Error("content_too_large");
		});
		const replace = vi.spyOn(store, "replaceExpectedIdentitySync").mockImplementationOnce(() => {
			throw failure;
		});
		try {
			const outcome = await manager.appendMessageDurably({ role: "user", content: "second", timestamp: 2 });
			expect(outcome.kind).toBe("not_committed");
			if (outcome.kind === "not_committed") expect(outcome.error).toBeInstanceOf(SessionAppendPersistenceError);
			expect(manager.getLatchedPersistenceFailure()).toBe(failure);
			expect(manager.getLeafId()).toBe(first);
			expect(await Bun.file(file).text()).toBe(before);
			expect(isEmbeddedWriteUncertain(session)).toBe(false);
			expect(isEmbeddedAppendRefused(session)).toBe(false);
		} finally {
			append.mockRestore();
			replace.mockRestore();
			await expect(manager.close()).rejects.toBe(failure);
		}
	});

	it.each([
		"replacement error after publish",
		"peer append after publish",
	] as const)("records uncertainty when the near-limit recovery rewrite fails after %s", async failureKind => {
		const root = makeTempDir();
		const cwd = path.join(root, "workspace");
		const agentDir = path.join(root, "agent");
		fs.mkdirSync(cwd, { recursive: true });
		const destination = SessionManager.managedDestination(cwd, agentDir);
		if (destination.kind !== "managed") throw new Error("Expected managed destination");
		const manager = SessionManager.create(cwd, destination);
		const session = { sessionManager: manager };
		try {
			manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
			await manager.ensureOnDisk();
			await manager.flush();
			const sessionFile = manager.getSessionFile();
			if (!sessionFile) throw new Error("Expected managed session file");
			const prototype = ManagedSessionDescendantStore.prototype;
			const replace = prototype.replaceExpectedIdentitySync;
			const appendSpy = vi.spyOn(prototype, "appendExpectedSync").mockImplementationOnce(() => {
				throw new Error("content_too_large");
			});
			const replaceSpy = vi.spyOn(prototype, "replaceExpectedIdentitySync").mockImplementationOnce(function (
				this: ManagedSessionDescendantStore,
				...args
			) {
				const terminal = replace.apply(this, args);
				if (failureKind === "peer append after publish") {
					fs.appendFileSync(
						sessionFile,
						`${JSON.stringify({ type: "custom", id: "foreign", parentId: null, timestamp: "0", customType: "peer" })}\n`,
					);
					return terminal;
				}
				throw new Error("EIO after publish");
			});
			let latched: unknown;
			try {
				const outcome = await manager.appendMessageDurably({ role: "user", content: "second", timestamp: 2 });
				latched = manager.getLatchedPersistenceFailure();
				expect(latched).toBeInstanceOf(Error);
				expect(isEmbeddedWriteUncertain(session)).toBe(true);
				expect(isEmbeddedAppendRefused(session)).toBe(false);
				const published = await Bun.file(sessionFile).text();
				expect(published).toContain("second");
				expect(outcome.kind).toBe("unknown");
				if (outcome.kind === "unknown") {
					expect(typeof outcome.id).toBe("string");
					expect(published).toContain(`"id":"${outcome.id}"`);
				}
				if (failureKind === "peer append after publish") {
					expect(published).toContain('"id":"foreign"');
					const leaf = manager.getLeafId();
					const later = await manager.appendMessageDurably({ role: "user", content: "third", timestamp: 3 });
					expect(later.kind).toBe("not_committed");
					expect(manager.getLeafId()).toBe(leaf);
					expect(await manager.flushAndCloseStrict()).toMatchObject({ kind: "close_unknown", error: latched });
					expect(replaceSpy).toHaveBeenCalledTimes(1);
					expect(await Bun.file(sessionFile).text()).toBe(published);
					return;
				}
			} finally {
				appendSpy.mockRestore();
				replaceSpy.mockRestore();
			}
			await expect(manager.close()).rejects.toBe(latched);
		} catch (error) {
			await manager.close().catch(() => {});
			throw error;
		}
	});
});
