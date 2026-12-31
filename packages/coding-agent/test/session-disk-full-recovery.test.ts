import { afterEach, describe, expect, it, vi } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import * as native from "@gajae-code/natives";
import { logger } from "@gajae-code/utils";
import {
	ManagedSessionDescendantStore,
	ManagedSessionStorageTestHooks,
} from "../src/session/internal/managed-session-storage";
import * as appendLocks from "../src/session/internal/windows-append-locks";
import { SessionManager, SessionManagerTestHooks } from "../src/session/session-manager";
import { FileSessionStorage, prepareRuntimeLockDirectory } from "../src/session/session-storage";

const tempDirs: string[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const dir of tempDirs.splice(0)) await fsp.rm(dir, { recursive: true, force: true });
});

async function tempRoot(): Promise<string> {
	const root = await fsp.mkdtemp(path.join(import.meta.dirname, ".tmp-disk-full-recovery-"));
	tempDirs.push(root);
	return root;
}

async function managedSession(): Promise<SessionManager> {
	const root = await tempRoot();
	const cwd = path.join(root, "workspace");
	await fsp.mkdir(cwd, { recursive: true });
	const destination = SessionManager.managedDestination(cwd, path.join(root, "agent"));
	if (destination.kind !== "managed") throw new Error("Expected managed destination");
	return SessionManager.create(cwd, destination);
}

async function fileSession(): Promise<SessionManager> {
	const root = await tempRoot();
	return SessionManager.create(root, path.join(root, "sessions"));
}

function diskFullError(code: "ENOSPC" | "EDQUOT"): NodeJS.ErrnoException {
	const error = new Error(`${code}: no space left on device, write`) as NodeJS.ErrnoException;
	error.code = code;
	return error;
}

async function onDisk(manager: SessionManager): Promise<string> {
	manager.appendMessage({ role: "user", content: "before", timestamp: 1 });
	await manager.ensureOnDisk();
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("Expected session file");
	return sessionFile;
}

/** Message contents of the transcript, or `torn` when its last line is incomplete. */
async function persistedContents(sessionFile: string): Promise<string[] | "torn"> {
	const parsed = Bun.JSONL.parseChunk(await Bun.file(sessionFile).text());
	if (!parsed.done || parsed.error) return "torn";
	return (parsed.values as Array<{ message?: { content?: unknown } }>).flatMap(record =>
		typeof record.message?.content === "string" ? [record.message.content] : [],
	);
}

function rawMessageRecord(content: string, timestamp = 10): string {
	return `${JSON.stringify({
		type: "message",
		id: `raw-${content}`,
		timestamp: new Date(timestamp * 1000).toISOString(),
		message: { role: "user", content, timestamp: new Date(timestamp * 1000).toISOString() },
	})}\n`;
}

/** Fail the plain writer's line containing `marker` after the kernel took its first bytes. */
function tearLineOnFullDisk(marker: string): { mockRestore(): void } {
	const realWriteSync = fs.writeSync;
	return vi.spyOn(fs, "writeSync").mockImplementation(((
		fd: number,
		buffer: string | NodeJS.ArrayBufferView,
		...rest: unknown[]
	) => {
		const bytes =
			typeof buffer === "string"
				? Buffer.from(buffer)
				: Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
		if (!bytes.includes(marker)) return (realWriteSync as (...args: unknown[]) => number)(fd, buffer, ...rest);
		realWriteSync(fd, bytes.subarray(0, 7));
		throw diskFullError("ENOSPC");
	}) as typeof fs.writeSync);
}

describe("SessionManager disk-full recovery", () => {
	for (const code of ["ENOSPC", "EDQUOT"] as const) {
		it(`persists again on a managed transcript once ${code} clears`, async () => {
			const manager = await managedSession();
			try {
				const sessionFile = await onDisk(manager);
				const appendSpy = vi
					.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedSync")
					.mockImplementation(() => {
						throw diskFullError(code);
					});
				// The refused append is rolled back and still reported to its caller.
				expect(() => manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 })).toThrow(code);

				// Space is freed. A latched error would refuse every write from here on and be
				// rethrown later from an unrelated async path as a fatal unhandled rejection.
				appendSpy.mockRestore();
				manager.appendMessage({ role: "user", content: "after-free", timestamp: 3 });
				await manager.flush();
				expect(await persistedContents(sessionFile)).toEqual(["before", "after-free"]);
			} finally {
				await manager.close();
			}
		});
	}

	// Linux routes managed appends through the native store. A full device reports `no_space`
	// with the file as the cut-short append left it; the session must rewrite from that
	// identity, not refuse its own partial bytes as another writer's change.
	it.skipIf(process.platform !== "linux")("repairs a native append a full device cut short", async () => {
		const manager = await managedSession();
		try {
			const sessionFile = await onDisk(manager);
			const realAppend = native.RecoveryFsRoot.prototype.appendManaged;
			const appendSpy = vi.spyOn(native.RecoveryFsRoot.prototype, "appendManaged").mockImplementation(function (
				this: native.RecoveryFsRoot,
				relativePath,
				data,
				...expected
			) {
				// Commit the record's first half, as a device that ran out mid-write leaves it.
				const bytes = data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
				const partial = realAppend.call(this, relativePath, bytes.subarray(0, bytes.length >> 1), ...expected);
				if (!partial.ok || !partial.identity) throw new Error("partial append did not commit");
				return { ok: false, code: "no_space", identity: partial.identity };
			});
			let failure: unknown;
			try {
				manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 });
			} catch (error) {
				failure = error;
			}
			const messages: string[] = [];
			for (let current = failure; current instanceof Error; current = current.cause) messages.push(current.message);
			expect(messages).toContain("no_space");
			expect(await persistedContents(sessionFile)).toBe("torn");

			appendSpy.mockRestore();
			manager.appendMessage({ role: "user", content: "after-free", timestamp: 3 });
			await manager.flush();
			expect(manager.getLatchedPersistenceFailure()).toBeUndefined();
			expect(await persistedContents(sessionFile)).toEqual(["before", "while-full", "after-free"]);
		} finally {
			await manager.close();
		}
	});

	// The cut-short identity is only ever this append's own: a change by another writer
	// after it must still stop the repair.
	it.skipIf(process.platform !== "linux")(
		"still refuses another writer's change after a cut-short native append",
		async () => {
			const manager = await managedSession();
			try {
				const sessionFile = await onDisk(manager);
				const realAppend = native.RecoveryFsRoot.prototype.appendManaged;
				const appendSpy = vi.spyOn(native.RecoveryFsRoot.prototype, "appendManaged").mockImplementation(function (
					this: native.RecoveryFsRoot,
					relativePath,
					data,
					...expected
				) {
					const bytes = data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
					const partial = realAppend.call(this, relativePath, bytes.subarray(0, bytes.length >> 1), ...expected);
					if (!partial.ok || !partial.identity) throw new Error("partial append did not commit");
					return { ok: false, code: "no_space", identity: partial.identity };
				});
				expect(() => manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 })).toThrow();
				appendSpy.mockRestore();
				await fsp.appendFile(sessionFile, '{"foreign":true}\n');

				expect(() => manager.appendMessage({ role: "user", content: "after-free", timestamp: 3 })).toThrow();
				expect((await Bun.file(sessionFile).text()).includes('{"foreign":true}')).toBe(true);
			} finally {
				await manager.close().catch(() => {});
			}
		},
	);

	it.each([
		"Ος.jsonl",
		"οσ.jsonl",
	])("holds the other spelling's legacy lock during append and repair: %s", async name => {
		// Exercise the same acquisition and repair paths on POSIX with just the
		// relevant ordinal mappings. On Windows use the real OS case table.
		if (process.platform !== "win32") {
			const aliases = appendLocks.createWindowsAppendLockNames(value =>
				value.replaceAll("ο", "Ο").replace(/[σς]/g, "Σ"),
			);
			vi.spyOn(appendLocks, "appendLockBasenames").mockImplementation(aliases);
		}
		const creator = await fileSession();
		const initial = await onDisk(creator);
		await creator.close();
		const parent = fs.realpathSync.native(path.dirname(initial));
		const file = path.join(parent, name);
		await fsp.rename(initial, file);
		const peer = name === "Ος.jsonl" ? "οσ.jsonl" : "Ος.jsonl";
		const digest = createHash("sha256").update(path.join(parent, peer.toLowerCase())).digest("hex");
		const legacy = path.join(prepareRuntimeLockDirectory("append-locks").path, `gjc-${digest}.append-lock`);
		const manager = await SessionManager.open(file, parent, undefined, "copy-retain", "off", "exempt");
		try {
			const observations: string[] = [];
			const realWrite = fs.writeSync;
			const writer = vi.spyOn(fs, "writeSync").mockImplementation(((
				fd: number,
				buffer: string | NodeJS.ArrayBufferView,
				...rest: unknown[]
			) => {
				const bytes =
					typeof buffer === "string"
						? Buffer.from(buffer)
						: Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
				if (bytes.includes("append-baseline") && fs.existsSync(legacy)) observations.push("append");
				return (realWrite as (...args: unknown[]) => number)(fd, buffer, ...rest);
			}) as typeof fs.writeSync);
			manager.appendMessage({ role: "user", content: "append-baseline", timestamp: 2 });
			writer.mockRestore();
			expect(fs.existsSync(legacy)).toBe(false);
			const torn = tearLineOnFullDisk("while-full");
			expect(() => manager.appendMessage({ role: "user", content: "while-full", timestamp: 3 })).toThrow("ENOSPC");
			torn.mockRestore();
			const replace = FileSessionStorage.prototype.replaceExactSync;
			vi.spyOn(FileSessionStorage.prototype, "replaceExactSync").mockImplementation(function (
				this: FileSessionStorage,
				...args: Parameters<FileSessionStorage["replaceExactSync"]>
			) {
				if (fs.existsSync(legacy)) observations.push("repair");
				return replace.call(this, ...args);
			});
			manager.appendMessage({ role: "user", content: "after-free", timestamp: 4 });
			await manager.flush();
			expect(observations).toEqual(["append", "repair"]);
			expect(fs.existsSync(legacy)).toBe(false);
			expect(await persistedContents(file)).toEqual(["before", "append-baseline", "after-free"]);
		} finally {
			await manager.close();
		}
	});

	it("rewrites a line a full disk tore, once space clears", async () => {
		const manager = await fileSession();
		try {
			const sessionFile = await onDisk(manager);
			const writeSpy = tearLineOnFullDisk("while-full");
			expect(() => manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 })).toThrow("ENOSPC");
			writeSpy.mockRestore();
			expect(await persistedContents(sessionFile)).toBe("torn");

			manager.appendMessage({ role: "user", content: "after-free", timestamp: 3 });
			await manager.flush();
			// The owed full rewrite replaced the torn tail.
			expect(await persistedContents(sessionFile)).toEqual(["before", "after-free"]);
		} finally {
			await manager.close();
		}
	});

	it("does not let a full-disk repair drop another writer's later append", async () => {
		const manager = await fileSession();
		const sessionFile = await onDisk(manager);
		const other = await SessionManager.open(
			sessionFile,
			path.dirname(sessionFile),
			undefined,
			"copy-retain",
			"off",
			"exempt",
		);
		try {
			const writeSpy = tearLineOnFullDisk("while-full");
			expect(() => manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 })).toThrow("ENOSPC");
			writeSpy.mockRestore();

			// Space returns and another writer appends before this manager repairs.
			other.appendMessage({ role: "user", content: "from-other", timestamp: 3 });
			await other.flush();

			// The repair rewrite would replace the file from this manager's entries alone.
			let failure: unknown;
			try {
				manager.appendMessage({ role: "user", content: "after-free", timestamp: 4 });
				await manager.flush();
			} catch (error) {
				failure = error;
			}
			expect(String(failure)).toContain("session_transcript_changed_before_repair");
			expect(await Bun.file(sessionFile).text()).toContain("from-other");
		} finally {
			await other.close().catch(() => {});
			await manager.close().catch(() => {});
		}
	});

	it("recovers from a disk-full append-lock setup failure once space clears", async () => {
		const manager = await fileSession();
		try {
			const sessionFile = await onDisk(manager);
			const realAcquire = FileSessionStorage.prototype.acquireExclusiveLockSync;
			let failLock = true;
			vi.spyOn(FileSessionStorage.prototype, "acquireExclusiveLockSync").mockImplementation(function (
				this: FileSessionStorage,
				...args: Parameters<FileSessionStorage["acquireExclusiveLockSync"]>
			) {
				if (failLock) {
					failLock = false;
					throw diskFullError("ENOSPC");
				}
				return realAcquire.call(this, ...args);
			});
			expect(() => manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 })).toThrow("ENOSPC");

			manager.appendMessage({ role: "user", content: "after-free", timestamp: 3 });
			await manager.flush();
			expect(await persistedContents(sessionFile)).toEqual(["before", "after-free"]);
		} finally {
			await manager.close();
		}
	});

	it("recovers from a disk-full fsync once space clears", async () => {
		const manager = await fileSession();
		try {
			const sessionFile = await onDisk(manager);
			const sessionIno = fs.statSync(sessionFile, { bigint: true }).ino;
			const realFsyncSync = fs.fsyncSync;
			const fsyncSpy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd: number) => {
				if (fs.fstatSync(fd, { bigint: true }).ino === sessionIno) throw diskFullError("ENOSPC");
				return realFsyncSync(fd);
			});

			manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 });
			await expect(manager.flush()).rejects.toThrow("ENOSPC");
			fsyncSpy.mockRestore();

			manager.appendMessage({ role: "user", content: "after-free", timestamp: 3 });
			await manager.flush();
			expect(await persistedContents(sessionFile)).toEqual(["before", "while-full", "after-free"]);
		} finally {
			await manager.close();
		}
	});

	it("does not let a full-disk repair drop a later append after append-lock setup ran out of space", async () => {
		const manager = await fileSession();
		const sessionFile = await onDisk(manager);
		const other = await SessionManager.open(
			sessionFile,
			path.dirname(sessionFile),
			undefined,
			"copy-retain",
			"off",
			"exempt",
		);
		try {
			const realAcquire = FileSessionStorage.prototype.acquireExclusiveLockSync;
			let failLock = true;
			vi.spyOn(FileSessionStorage.prototype, "acquireExclusiveLockSync").mockImplementation(function (
				this: FileSessionStorage,
				...args: Parameters<FileSessionStorage["acquireExclusiveLockSync"]>
			) {
				if (failLock) {
					failLock = false;
					throw diskFullError("ENOSPC");
				}
				return realAcquire.call(this, ...args);
			});

			// Lock setup fails before the transcript is written. The pre-failure identity must still
			// be recorded so a later repair cannot replace another writer's append.
			expect(() => manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 })).toThrow("ENOSPC");

			other.appendMessage({ role: "user", content: "from-other", timestamp: 3 });
			await other.flush();

			let failure: unknown;
			try {
				manager.appendMessage({ role: "user", content: "after-free", timestamp: 4 });
				await manager.flush();
			} catch (error) {
				failure = error;
			}
			expect(String(failure)).toContain("session_transcript_changed_before_repair");
			expect(await Bun.file(sessionFile).text()).toContain("from-other");
		} finally {
			await other.close().catch(() => {});
			await manager.close().catch(() => {});
		}
	});

	it("does not let a full-disk repair drop a later append after fsync ran out of space", async () => {
		const manager = await fileSession();
		const sessionFile = await onDisk(manager);
		const other = await SessionManager.open(
			sessionFile,
			path.dirname(sessionFile),
			undefined,
			"copy-retain",
			"off",
			"exempt",
		);
		try {
			const sessionIno = fs.statSync(sessionFile, { bigint: true }).ino;
			const realFsyncSync = fs.fsyncSync;
			const fsyncSpy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd: number) => {
				if (fs.fstatSync(fd, { bigint: true }).ino === sessionIno) throw diskFullError("ENOSPC");
				return realFsyncSync(fd);
			});

			manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 });
			await expect(manager.flush()).rejects.toThrow("ENOSPC");
			fsyncSpy.mockRestore();

			other.appendMessage({ role: "user", content: "from-other", timestamp: 3 });
			await other.flush();

			let failure: unknown;
			try {
				manager.appendMessage({ role: "user", content: "after-free", timestamp: 4 });
				await manager.flush();
			} catch (error) {
				failure = error;
			}
			expect(String(failure)).toContain("session_transcript_changed_before_repair");
			expect(await Bun.file(sessionFile).text()).toContain("from-other");
		} finally {
			await other.close().catch(() => {});
			await manager.close().catch(() => {});
		}
	});

	it("does not let a strictly resumed session close over a torn tail", async () => {
		const created = await fileSession();
		const sessionFile = await onDisk(created);
		await created.close();
		const inspection = await SessionManager.inspectSessionTailReadOnly(sessionFile);
		if (inspection.kind === "error") throw new Error(`Expected resumable session, got ${inspection.reason}`);
		const opened = await SessionManager.openExistingStrict(inspection.identity, path.dirname(sessionFile));
		if (opened.kind !== "opened") throw new Error(`Expected strict open, got ${opened.kind}`);
		const manager = opened.manager;

		const writeSpy = tearLineOnFullDisk("while-full");
		expect(() => manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 })).toThrow("ENOSPC");
		writeSpy.mockRestore();

		// With space restored, the first strict close repairs before reporting closed.
		expect((await manager.closeStrict()).kind).toBe("closed");
		expect(await persistedContents(sessionFile)).toEqual(["before"]);
		expect((await SessionManager.inspectSessionTailReadOnly(sessionFile)).kind).not.toBe("error");
	});

	it("repairs a strictly resumed torn tail on the first ordinary close once space is restored", async () => {
		const created = await fileSession();
		const sessionFile = await onDisk(created);
		await created.close();
		const inspection = await SessionManager.inspectSessionTailReadOnly(sessionFile);
		if (inspection.kind === "error") throw new Error(`Expected resumable session, got ${inspection.reason}`);
		const opened = await SessionManager.openExistingStrict(inspection.identity, path.dirname(sessionFile));
		if (opened.kind !== "opened") throw new Error(`Expected strict open, got ${opened.kind}`);
		const manager = opened.manager;

		const writeSpy = tearLineOnFullDisk("while-full");
		expect(() => manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 })).toThrow("ENOSPC");
		writeSpy.mockRestore();

		// The first close repairs the transcript instead of only reporting the stored error.
		await manager.close();
		expect(await persistedContents(sessionFile)).toEqual(["before"]);
		expect((await SessionManager.inspectSessionTailReadOnly(sessionFile)).kind).not.toBe("error");
	});

	it("preserves the disk-full error when close cannot complete the owed repair", async () => {
		const manager = await fileSession();
		const sessionFile = await onDisk(manager);
		const other = await SessionManager.open(
			sessionFile,
			path.dirname(sessionFile),
			undefined,
			"copy-retain",
			"off",
			"exempt",
		);
		try {
			const writeSpy = tearLineOnFullDisk("while-full");
			expect(() => manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 })).toThrow("ENOSPC");
			writeSpy.mockRestore();
			other.appendMessage({ role: "user", content: "from-other", timestamp: 3 });
			await other.flush();

			let failure: unknown;
			try {
				await manager.close();
			} catch (error) {
				failure = error;
			}
			expect(String(failure)).toContain("ENOSPC");
			expect(String((failure as Error).cause)).toContain("session_transcript_changed_before_repair");
			expect(await Bun.file(sessionFile).text()).toContain("from-other");
		} finally {
			await other.close().catch(() => {});
			await manager.close().catch(() => {});
		}
	});

	it("rejects an open plain writer after another manager repairs the transcript", async () => {
		const creator = await fileSession();
		const sessionFile = await onDisk(creator);
		await creator.close();
		const other = await SessionManager.open(
			sessionFile,
			path.dirname(sessionFile),
			undefined,
			"copy-retain",
			"off",
			"exempt",
		);
		try {
			other.appendMessage({ role: "user", content: "from-other", timestamp: 2 });
			await other.flush();
			// Open after the other writer's append so this manager's resident view includes it.
			const manager = await SessionManager.open(
				sessionFile,
				path.dirname(sessionFile),
				undefined,
				"copy-retain",
				"off",
				"exempt",
			);
			try {
				const writeSpy = tearLineOnFullDisk("while-full");
				expect(() => manager.appendMessage({ role: "user", content: "while-full", timestamp: 3 })).toThrow(
					"ENOSPC",
				);
				writeSpy.mockRestore();

				manager.appendMessage({ role: "user", content: "after-free", timestamp: 4 });
				await manager.flush();
				expect(await persistedContents(sessionFile)).toEqual(["before", "from-other", "after-free"]);

				// Repair replaced the transcript by atomic publication, so the other manager's
				// open descriptor no longer names the canonical transcript and its append is
				// refused instead of disappearing into a detached inode.
				let staleFailure: unknown;
				try {
					other.appendMessage({ role: "user", content: "late-other", timestamp: 5 });
					await other.flush();
				} catch (error) {
					staleFailure = error;
				}
				expect(String(staleFailure)).toContain("session_transcript_descriptor_stale");
				expect(await persistedContents(sessionFile)).toEqual(["before", "from-other", "after-free"]);
			} finally {
				await manager.close().catch(() => {});
			}
		} finally {
			await other.close().catch(() => {});
		}
	});

	it("publishes a plain disk-full repair atomically without mutating the canonical transcript while staging", async () => {
		const manager = await fileSession();
		const sessionFile = await onDisk(manager);
		const writeSpy = tearLineOnFullDisk("while-full");
		expect(() => manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 })).toThrow("ENOSPC");
		writeSpy.mockRestore();
		const tornBytes = await Bun.file(sessionFile).text();
		const originalIno = fs.statSync(sessionFile, { bigint: true }).ino;
		const realFsyncSync = fs.fsyncSync;
		let sawStagingSync = false;
		const fsyncSpy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd: number) => {
			const stat = fs.fstatSync(fd, { bigint: true });
			if (stat.isFile() && stat.ino !== originalIno) {
				sawStagingSync = true;
				// The canonical transcript stays byte-for-byte unchanged until publication.
				expect(fs.readFileSync(sessionFile, "utf8")).toBe(tornBytes);
			}
			return realFsyncSync(fd);
		});
		try {
			manager.appendMessage({ role: "user", content: "after-free", timestamp: 3 });
			await manager.flush();
			expect(sawStagingSync).toBe(true);
			expect(fs.statSync(sessionFile, { bigint: true }).ino).not.toBe(originalIno);
			expect(await persistedContents(sessionFile)).toEqual(["before", "after-free"]);
		} finally {
			fsyncSpy.mockRestore();
			await manager.close().catch(() => {});
		}
	});

	it("keeps the canonical transcript intact when plain repair staging runs out of space", async () => {
		const manager = await fileSession();
		const sessionFile = await onDisk(manager);
		const writeSpy = tearLineOnFullDisk("while-full");
		expect(() => manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 })).toThrow("ENOSPC");
		writeSpy.mockRestore();
		const tornBytes = await Bun.file(sessionFile).text();
		const sessionIno = fs.statSync(sessionFile, { bigint: true }).ino;
		const realWriteSync = fs.writeSync;
		const repairWriteSpy = vi.spyOn(fs, "writeSync").mockImplementation(((
			fd: number,
			buffer: string | NodeJS.ArrayBufferView,
			...rest: unknown[]
		) => {
			const bytes =
				typeof buffer === "string"
					? Buffer.from(buffer)
					: Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
			if (fs.fstatSync(fd, { bigint: true }).ino !== sessionIno && bytes.includes("before"))
				throw diskFullError("ENOSPC");
			return (realWriteSync as (...args: unknown[]) => number)(fd, buffer, ...rest);
		}) as typeof fs.writeSync);
		try {
			await expect(manager.rewriteEntries()).rejects.toThrow("ENOSPC");
			repairWriteSpy.mockRestore();
			expect(await Bun.file(sessionFile).text()).toBe(tornBytes);

			await manager.rewriteEntries();
			expect(await persistedContents(sessionFile)).toEqual(["before"]);
		} finally {
			repairWriteSpy.mockRestore();
			await manager.close().catch(() => {});
		}
	});

	it("does not adopt a peer append after the append lock releases as the repair identity", async () => {
		const manager = await fileSession();
		const sessionFile = await onDisk(manager);
		const realAcquire = FileSessionStorage.prototype.acquireExclusiveLockSync;
		let phase: "inject" | "fail" | "normal" = "inject";
		vi.spyOn(FileSessionStorage.prototype, "acquireExclusiveLockSync").mockImplementation(function (
			this: FileSessionStorage,
			...args: Parameters<FileSessionStorage["acquireExclusiveLockSync"]>
		) {
			if (phase === "fail") {
				phase = "normal";
				throw diskFullError("ENOSPC");
			}
			const lock = realAcquire.call(this, ...args);
			if (!lock || phase !== "inject") return lock;
			const release = lock.releaseSync.bind(lock);
			let released = false;
			return {
				releaseSync() {
					release();
					if (released) return;
					released = true;
					phase = "normal";
					// A peer lands in the gap after the lock is released but before the manager
					// would otherwise sample its descriptor stat.
					fs.appendFileSync(sessionFile, rawMessageRecord("peer-after-unlock", 3));
				},
			};
		});
		try {
			manager.appendMessage({ role: "user", content: "own", timestamp: 2 });
			expect(await persistedContents(sessionFile)).toEqual(["before", "own", "peer-after-unlock"]);

			phase = "fail";
			expect(() => manager.appendMessage({ role: "user", content: "while-full", timestamp: 4 })).toThrow("ENOSPC");

			let failure: unknown;
			try {
				manager.appendMessage({ role: "user", content: "after-free", timestamp: 5 });
				await manager.flush();
			} catch (error) {
				failure = error;
			}
			expect(String(failure)).toContain("session_transcript_changed_before_repair");
			expect(await Bun.file(sessionFile).text()).toContain("peer-after-unlock");
		} finally {
			await manager.close().catch(() => {});
		}
	});

	it("transfers the plain repair fence across snapshot restore", async () => {
		const source = await fileSession();
		const sessionFile = await onDisk(source);
		const realAcquire = FileSessionStorage.prototype.acquireExclusiveLockSync;
		let failLock = true;
		vi.spyOn(FileSessionStorage.prototype, "acquireExclusiveLockSync").mockImplementation(function (
			this: FileSessionStorage,
			...args: Parameters<FileSessionStorage["acquireExclusiveLockSync"]>
		) {
			if (failLock) {
				failLock = false;
				throw diskFullError("ENOSPC");
			}
			return realAcquire.call(this, ...args);
		});
		expect(() => source.appendMessage({ role: "user", content: "while-full", timestamp: 2 })).toThrow("ENOSPC");
		const snapshot = source.captureState();
		const target = await SessionManager.open(
			sessionFile,
			path.dirname(sessionFile),
			undefined,
			"copy-retain",
			"off",
			"exempt",
		);
		try {
			target.restoreState(snapshot);
			fs.appendFileSync(sessionFile, rawMessageRecord("peer-after-restore", 3));

			let failure: unknown;
			try {
				target.appendMessage({ role: "user", content: "after-free", timestamp: 4 });
				await target.flush();
			} catch (error) {
				failure = error;
			}
			expect(String(failure)).toContain("session_transcript_changed_before_repair");
			expect(await Bun.file(sessionFile).text()).toContain("peer-after-restore");
			expect(await Bun.file(sessionFile).text()).not.toContain("after-free");
		} finally {
			await target.close().catch(() => {});
			await source.close().catch(() => {});
		}
	});

	it("refuses a plain repair when another runtime appends while staging", async () => {
		const manager = await fileSession();
		const sessionFile = await onDisk(manager);
		const writeSpy = tearLineOnFullDisk("while-full");
		expect(() => manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 })).toThrow("ENOSPC");
		writeSpy.mockRestore();
		const sessionIno = fs.statSync(sessionFile, { bigint: true }).ino;
		const realFsyncSync = fs.fsyncSync;
		let injected = false;
		const fsyncSpy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd: number) => {
			if (!injected && fs.fstatSync(fd, { bigint: true }).ino !== sessionIno) {
				injected = true;
				// A writer using another lock namespace (Windows vs WSL) is not excluded by this
				// process's append lock and lands while the replacement is being staged.
				fs.appendFileSync(sessionFile, rawMessageRecord("foreign-during-staging", 3));
			}
			return realFsyncSync(fd);
		});
		try {
			let failure: unknown;
			try {
				manager.appendMessage({ role: "user", content: "after-free", timestamp: 4 });
				await manager.flush();
			} catch (error) {
				failure = error;
			}
			expect(String(failure)).toContain("session_transcript_changed_before_repair");
			expect(await Bun.file(sessionFile).text()).toContain("foreign-during-staging");
			expect(await Bun.file(sessionFile).text()).not.toContain("after-free");
		} finally {
			fsyncSpy.mockRestore();
			await manager.close().catch(() => {});
		}
	});

	it("does not let a disk-full repair erase an append from before append-lock setup failed", async () => {
		const manager = await fileSession();
		const sessionFile = await onDisk(manager);
		const other = await SessionManager.open(
			sessionFile,
			path.dirname(sessionFile),
			undefined,
			"copy-retain",
			"off",
			"exempt",
		);
		try {
			// The other manager appends before this manager's failing write, so this manager's
			// pre-operation stat already includes a record its resident entries do not.
			other.appendMessage({ role: "user", content: "from-other", timestamp: 2 });
			await other.flush();

			const realAcquire = FileSessionStorage.prototype.acquireExclusiveLockSync;
			let failLock = true;
			vi.spyOn(FileSessionStorage.prototype, "acquireExclusiveLockSync").mockImplementation(function (
				this: FileSessionStorage,
				...args: Parameters<FileSessionStorage["acquireExclusiveLockSync"]>
			) {
				if (failLock) {
					failLock = false;
					throw diskFullError("ENOSPC");
				}
				return realAcquire.call(this, ...args);
			});
			expect(() => manager.appendMessage({ role: "user", content: "while-full", timestamp: 3 })).toThrow("ENOSPC");

			let failure: unknown;
			try {
				manager.appendMessage({ role: "user", content: "after-free", timestamp: 4 });
				await manager.flush();
			} catch (error) {
				failure = error;
			}
			expect(String(failure)).toContain("session_transcript_changed_before_repair");
			expect(await Bun.file(sessionFile).text()).toContain("from-other");
			expect(await Bun.file(sessionFile).text()).not.toContain("after-free");
		} finally {
			await other.close().catch(() => {});
			await manager.close().catch(() => {});
		}
	});

	it("recovers from a disk-full failure while a full rewrite stages its replacement", async () => {
		const manager = await fileSession();
		try {
			const sessionFile = await onDisk(manager);
			manager.appendMessage({ role: "user", content: "resident", timestamp: 2 });
			await manager.flush();
			const sessionIno = fs.statSync(sessionFile, { bigint: true }).ino;
			const realWriteSync = fs.writeSync;
			const writeSpy = vi.spyOn(fs, "writeSync").mockImplementation(((
				fd: number,
				buffer: string | NodeJS.ArrayBufferView,
				...rest: unknown[]
			) => {
				const bytes =
					typeof buffer === "string"
						? Buffer.from(buffer)
						: Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
				if (fs.fstatSync(fd, { bigint: true }).ino !== sessionIno && bytes.includes("resident"))
					throw diskFullError("ENOSPC");
				return (realWriteSync as (...args: unknown[]) => number)(fd, buffer, ...rest);
			}) as typeof fs.writeSync);

			await expect(manager.rewriteEntries()).rejects.toThrow("ENOSPC");
			writeSpy.mockRestore();

			// The source transcript was never torn; after space returns the retry publishes it.
			manager.appendMessage({ role: "user", content: "after-free", timestamp: 3 });
			await manager.flush();
			expect(await persistedContents(sessionFile)).toEqual(["before", "resident", "after-free"]);
			expect(manager.getLatchedPersistenceFailure()).toBeUndefined();
		} finally {
			await manager.close();
		}
	});

	it("keeps the canonical transcript intact when plain repair publication fails", async () => {
		const manager = await fileSession();
		const sessionFile = await onDisk(manager);
		const writeSpy = tearLineOnFullDisk("while-full");
		expect(() => manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 })).toThrow("ENOSPC");
		writeSpy.mockRestore();
		const tornBytes = await Bun.file(sessionFile).text();
		const realReplace = FileSessionStorage.prototype.replaceExactSync;
		let failReplace = true;
		const replaceSpy = vi.spyOn(FileSessionStorage.prototype, "replaceExactSync").mockImplementation(function (
			this: FileSessionStorage,
			...args: Parameters<FileSessionStorage["replaceExactSync"]>
		) {
			if (failReplace) {
				failReplace = false;
				throw diskFullError("ENOSPC");
			}
			return realReplace.call(this, ...args);
		});
		try {
			await expect(manager.rewriteEntries()).rejects.toThrow("ENOSPC");
			expect(await Bun.file(sessionFile).text()).toBe(tornBytes);

			replaceSpy.mockRestore();
			await manager.rewriteEntries();
			expect(await persistedContents(sessionFile)).toEqual(["before"]);
		} finally {
			replaceSpy.mockRestore();
			await manager.close().catch(() => {});
		}
	});

	it("warns once for a single failed plain disk-full append", async () => {
		const manager = await fileSession();
		try {
			await onDisk(manager);
			const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
			const writeSpy = tearLineOnFullDisk("while-full");
			expect(() => manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 })).toThrow("ENOSPC");
			writeSpy.mockRestore();
			const diskFullWarnings = warnSpy.mock.calls.filter(
				([message]) => message === "Session transcript write failed: the disk is full.",
			);
			expect(diskFullWarnings).toHaveLength(1);
		} finally {
			await manager.close().catch(() => {});
		}
	});

	it("retries first plain publication after a staging disk-full failure", async () => {
		const manager = await fileSession();
		try {
			manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
			const sessionFile = manager.getSessionFile();
			if (!sessionFile) throw new Error("Expected session file path");
			const realWriteSync = fs.writeSync;
			const writeSpy = vi.spyOn(fs, "writeSync").mockImplementation(((
				fd: number,
				buffer: string | NodeJS.ArrayBufferView,
				...rest: unknown[]
			) => {
				const bytes =
					typeof buffer === "string"
						? Buffer.from(buffer)
						: Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
				if (bytes.includes("first")) throw diskFullError("ENOSPC");
				return (realWriteSync as (...args: unknown[]) => number)(fd, buffer, ...rest);
			}) as typeof fs.writeSync);

			await expect(manager.ensureOnDisk()).rejects.toThrow("ENOSPC");
			writeSpy.mockRestore();
			expect(fs.existsSync(sessionFile)).toBe(false);

			await manager.ensureOnDisk();
			expect(await persistedContents(sessionFile)).toEqual(["first"]);
		} finally {
			await manager.close().catch(() => {});
		}
	});

	it("does not authorize plain repair from a stat captured after hydration missed a peer append", async () => {
		const manager = await fileSession();
		const sessionFile = await onDisk(manager);
		await manager.close();
		const previousHook = SessionManagerTestHooks.beforeExistingSessionHydration;
		let appended = false;
		SessionManagerTestHooks.beforeExistingSessionHydration = file => {
			if (!appended && path.resolve(file) === path.resolve(sessionFile)) {
				appended = true;
				fs.appendFileSync(sessionFile, rawMessageRecord("peer-during-hydration", 2));
			}
		};
		let reopened: SessionManager | undefined;
		try {
			reopened = await SessionManager.open(
				sessionFile,
				path.dirname(sessionFile),
				undefined,
				"copy-retain",
				"off",
				"exempt",
			);
		} finally {
			SessionManagerTestHooks.beforeExistingSessionHydration = previousHook;
		}
		expect(appended).toBe(true);
		try {
			const writeSpy = tearLineOnFullDisk("while-full");
			expect(() => reopened.appendMessage({ role: "user", content: "while-full", timestamp: 3 })).toThrow("ENOSPC");
			writeSpy.mockRestore();

			let failure: unknown;
			try {
				reopened.appendMessage({ role: "user", content: "after-free", timestamp: 4 });
				await reopened.flush();
			} catch (error) {
				failure = error;
			}
			expect(String(failure)).toContain("session_transcript_changed_before_repair");
			expect(await Bun.file(sessionFile).text()).toContain("peer-during-hydration");
			expect(await Bun.file(sessionFile).text()).not.toContain("after-free");
		} finally {
			await reopened.close().catch(() => {});
		}
	});

	it.skipIf(process.platform === "win32")(
		"refuses a plain append when the inode lock still reports ENOLCK",
		async () => {
			const manager = await fileSession();
			try {
				const sessionFile = await onDisk(manager);
				const before = await Bun.file(sessionFile).text();
				using lock = vi.spyOn(native, "flockExclusiveFd").mockReturnValue("ENOLCK");
				expect(() => manager.appendMessage({ role: "user", content: "without-lock", timestamp: 2 })).toThrow(
					"session_transcript_inode_lock_failed:ENOLCK",
				);
				expect(lock).toHaveBeenCalled();
				expect(await Bun.file(sessionFile).text()).toBe(before);
			} finally {
				await manager.close().catch(() => {});
			}
		},
	);

	it("holds the destination inode lock across a plain append in another lock namespace", async () => {
		const manager = await fileSession();
		const sessionFile = await onDisk(manager);
		const other = new FileSessionStorage().openWriter(sessionFile, {
			appendLock: () => ({ releaseSync() {} }),
		});
		const writeSpy = tearLineOnFullDisk("while-full");
		expect(() => manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 })).toThrow("ENOSPC");
		writeSpy.mockRestore();
		const realWriteSync = fs.writeSync;
		let attemptedRepair = false;
		let repairFailure: unknown;
		const peerSpy = vi.spyOn(fs, "writeSync").mockImplementation(((
			fd: number,
			buffer: string | NodeJS.ArrayBufferView,
			...rest: unknown[]
		) => {
			const bytes =
				typeof buffer === "string"
					? Buffer.from(buffer)
					: Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
			if (!attemptedRepair && bytes.includes("peer-cross-namespace")) {
				attemptedRepair = true;
				try {
					manager.appendMessage({ role: "user", content: "after-free", timestamp: 4 });
				} catch (error) {
					repairFailure = error;
				}
			}
			return (realWriteSync as (...args: unknown[]) => number)(fd, buffer, ...rest);
		}) as typeof fs.writeSync);
		try {
			other.writeLineSync(rawMessageRecord("peer-cross-namespace", 3));
			other.closeSync();
			peerSpy.mockRestore();
			expect(attemptedRepair).toBe(true);
			// The replacement waits on the destination inode lock and reports a retryable refusal
			// rather than mistaking a held lock for a changed transcript.
			expect(String(repairFailure)).toContain("destination_busy");
			expect(manager.getLatchedPersistenceFailure()).toBeUndefined();
			// Once the holder releases and the peer record is visible, the retry fails closed.
			let retryFailure: unknown;
			try {
				manager.appendMessage({ role: "user", content: "after-lock-release", timestamp: 5 });
				await manager.flush();
			} catch (error) {
				retryFailure = error;
			}
			expect(String(retryFailure)).toContain("session_transcript_changed_before_repair");
			expect(await Bun.file(sessionFile).text()).toContain("peer-cross-namespace");
		} finally {
			peerSpy.mockRestore();
			try {
				other.closeSync();
			} catch {
				// Already closed by the test body.
			}
			await manager.close().catch(() => {});
		}
	});

	it.skipIf(process.platform !== "linux")(
		"surfaces repair unavailable for a managed no-space failure without a repair identity",
		async () => {
			const manager = await managedSession();
			try {
				const sessionFile = await onDisk(manager);
				const realAppend = native.RecoveryFsRoot.prototype.appendManaged;
				const appendSpy = vi.spyOn(native.RecoveryFsRoot.prototype, "appendManaged").mockImplementation(function (
					this: native.RecoveryFsRoot,
					relativePath,
					data,
					...expected
				) {
					const bytes = data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
					const partial = realAppend.call(this, relativePath, bytes.subarray(0, bytes.length >> 1), ...expected);
					if (!partial.ok || !partial.identity) throw new Error("partial append did not commit");
					return { ok: false, code: "no_space" };
				});
				let failure: unknown;
				try {
					manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 });
				} catch (error) {
					failure = error;
				}
				expect(String(failure)).toContain("session_transcript_repair_unavailable:identity_unavailable");
				expect(manager.getLatchedPersistenceFailure()?.message).toContain(
					"session_transcript_repair_unavailable:identity_unavailable",
				);
				appendSpy.mockRestore();
				expect(await persistedContents(sessionFile)).toBe("torn");
			} finally {
				await manager.close().catch(() => {});
			}
		},
	);

	it("retains plain repair debt when the exact replacement destination is busy", async () => {
		const manager = await fileSession();
		const sessionFile = await onDisk(manager);
		const writeSpy = tearLineOnFullDisk("while-full");
		expect(() => manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 })).toThrow("ENOSPC");
		writeSpy.mockRestore();
		const realExactReplace = native.exactReplacePath;
		let busyOnce = true;
		const replaceSpy = vi.spyOn(native, "exactReplacePath").mockImplementation((...args) => {
			if (busyOnce && args[1] === sessionFile) {
				busyOnce = false;
				return { ok: false, code: "destination_busy" };
			}
			return realExactReplace(...args);
		});
		try {
			let failure: unknown;
			try {
				manager.appendMessage({ role: "user", content: "after-free", timestamp: 3 });
				await manager.flush();
			} catch (error) {
				failure = error;
			}
			expect(String(failure)).toContain("destination_busy");
			expect(manager.getLatchedPersistenceFailure()).toBeUndefined();
			expect(await persistedContents(sessionFile)).toBe("torn");

			// Once the holder releases its lock, the debt remains and the repair retries.
			replaceSpy.mockRestore();
			manager.appendMessage({ role: "user", content: "after-busy", timestamp: 4 });
			await manager.flush();
			expect(manager.getLatchedPersistenceFailure()).toBeUndefined();
			expect(await persistedContents(sessionFile)).toEqual(["before", "after-busy"]);
		} finally {
			replaceSpy.mockRestore();
			await manager.close().catch(() => {});
		}
	});

	it("fails closed when a cross-namespace peer appends to the repair successor before baseline binding", async () => {
		const manager = await fileSession();
		const sessionFile = await onDisk(manager);
		const writeSpy = tearLineOnFullDisk("while-full");
		expect(() => manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 })).toThrow("ENOSPC");
		writeSpy.mockRestore();
		const realExactReplace = native.exactReplacePath;
		let peerInjected = false;
		const replaceSpy = vi.spyOn(native, "exactReplacePath").mockImplementation((...args) => {
			const outcome = realExactReplace(...args);
			if (!peerInjected && outcome.ok && args[1] === sessionFile) {
				peerInjected = true;
				// A writer using another lock namespace appends after native validation but
				// before this manager binds its repair baseline.
				fs.appendFileSync(sessionFile, rawMessageRecord("peer-after-exchange", 3));
			}
			return outcome;
		});
		try {
			let failure: unknown;
			try {
				manager.appendMessage({ role: "user", content: "after-free", timestamp: 4 });
				await manager.flush();
			} catch (error) {
				failure = error;
			}
			expect(peerInjected).toBe(true);
			expect(String(failure)).toContain("session_transcript_changed_before_repair");
			const text = await Bun.file(sessionFile).text();
			expect(text).toContain("peer-after-exchange");
		} finally {
			replaceSpy.mockRestore();
			await manager.close().catch(() => {});
		}
	});

	it("fails closed when a path-backed managed append cannot prove its published successor", async () => {
		ManagedSessionStorageTestHooks.forcePathBacked = true;
		const manager = await managedSession();
		const sessionFile = await onDisk(manager);
		const realExactReplace = native.exactReplacePath;
		let exchanged = false;
		const replaceSpy = vi.spyOn(native, "exactReplacePath").mockImplementation((...args) => {
			const outcome = realExactReplace(...args);
			if (!exchanged && outcome.ok && args[1] === sessionFile) exchanged = true;
			return outcome;
		});
		const realFsyncSync = fs.fsyncSync;
		const realFstatSync = fs.fstatSync;
		let failedDirectoryFsync = false;
		const fsyncSpy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd: number) => {
			if (exchanged && !failedDirectoryFsync && realFstatSync(fd).isDirectory()) {
				failedDirectoryFsync = true;
				// A peer appends after publication, so the successor identity is no
				// longer provable from the canonical path.
				fs.appendFileSync(sessionFile, rawMessageRecord("peer-after-publication", 3));
				throw diskFullError("ENOSPC");
			}
			return realFsyncSync(fd);
		});
		try {
			let failure: unknown;
			try {
				manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 });
			} catch (error) {
				failure = error;
			}
			expect(failedDirectoryFsync).toBe(true);
			expect(String(failure)).toContain("session_transcript_repair_unavailable:identity_unavailable");
			expect(manager.getLatchedPersistenceFailure()?.message).toContain(
				"session_transcript_repair_unavailable:identity_unavailable",
			);
			expect(await Bun.file(sessionFile).text()).toContain("peer-after-publication");
		} finally {
			replaceSpy.mockRestore();
			fsyncSpy.mockRestore();
			await manager.close().catch(() => {});
			ManagedSessionStorageTestHooks.forcePathBacked = undefined;
		}
	});

	it("recovers a path-backed managed append that hits disk full after publication", async () => {
		ManagedSessionStorageTestHooks.forcePathBacked = true;
		const manager = await managedSession();
		const sessionFile = await onDisk(manager);
		const realExactReplace = native.exactReplacePath;
		let exchanged = false;
		const replaceSpy = vi.spyOn(native, "exactReplacePath").mockImplementation((...args) => {
			const outcome = realExactReplace(...args);
			if (!exchanged && outcome.ok && args[1] === sessionFile) exchanged = true;
			return outcome;
		});
		const realFsyncSync = fs.fsyncSync;
		const realFstatSync = fs.fstatSync;
		let failedDirectoryFsync = false;
		const fsyncSpy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd: number) => {
			if (exchanged && !failedDirectoryFsync && realFstatSync(fd).isDirectory()) {
				failedDirectoryFsync = true;
				throw diskFullError("ENOSPC");
			}
			return realFsyncSync(fd);
		});
		try {
			let failure: unknown;
			try {
				manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 });
			} catch (error) {
				failure = error;
			}
			expect(exchanged).toBe(true);
			expect(failedDirectoryFsync).toBe(true);
			const messages: string[] = [];
			for (let current = failure; current instanceof Error; current = current.cause) messages.push(current.message);
			expect(messages).toContain("no_space");
			expect(manager.getLatchedPersistenceFailure()).toBeUndefined();

			// Space returns: the published successor identity lets the repair rewrite fence
			// against the bytes that were actually committed instead of the predecessor.
			fsyncSpy.mockRestore();
			replaceSpy.mockRestore();
			manager.appendMessage({ role: "user", content: "after-free", timestamp: 3 });
			await manager.flush();
			expect(manager.getLatchedPersistenceFailure()).toBeUndefined();
			expect(await persistedContents(sessionFile)).toEqual(["before", "while-full", "after-free"]);
		} finally {
			replaceSpy.mockRestore();
			fsyncSpy.mockRestore();
			await manager.close().catch(() => {});
			ManagedSessionStorageTestHooks.forcePathBacked = undefined;
		}
	});

	it("reconciles a post-publication durability failure and retries the repair fence", async () => {
		const manager = await fileSession();
		const sessionFile = await onDisk(manager);
		const writeSpy = tearLineOnFullDisk("while-full");
		expect(() => manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 })).toThrow("ENOSPC");
		writeSpy.mockRestore();
		const realExactReplace = native.exactReplacePath;
		let failedOutcome = false;
		let allowDirectoryFsyncFailure = false;
		const replaceSpy = vi.spyOn(native, "exactReplacePath").mockImplementation((source, target, from, to) => {
			const outcome = realExactReplace(source, target, from, to);
			if (!failedOutcome && target === sessionFile && outcome.ok) {
				failedOutcome = true;
				allowDirectoryFsyncFailure = true;
				return { ok: false, code: "durability_failed", retainedSuccessorPath: target };
			}
			return outcome;
		});
		const realFsyncSync = fs.fsyncSync;
		const realFstatSync = fs.fstatSync;
		let failedDirectoryFsync = false;
		const fsyncSpy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd: number) => {
			if (allowDirectoryFsyncFailure && !failedDirectoryFsync && realFstatSync(fd).isDirectory()) {
				failedDirectoryFsync = true;
				allowDirectoryFsyncFailure = false;
				throw diskFullError("ENOSPC");
			}
			return realFsyncSync(fd);
		});
		try {
			let failure: unknown;
			try {
				await manager.rewriteEntries();
			} catch (error) {
				failure = error;
			}
			const messages: string[] = [];
			for (let current = failure; current instanceof Error; current = current.cause) messages.push(current.message);
			expect(messages).toContain("session_exact_replacement_committed:durability_failed");
			expect(failedOutcome).toBe(true);
			expect(failedDirectoryFsync).toBe(true);
			expect(fs.existsSync(sessionFile)).toBe(true);
			expect(await persistedContents(sessionFile)).toEqual(["before"]);

			fsyncSpy.mockRestore();
			await manager.rewriteEntries();
			manager.appendMessage({ role: "user", content: "after-free", timestamp: 3 });
			await manager.flush();
			expect(manager.getLatchedPersistenceFailure()).toBeUndefined();
			expect(await persistedContents(sessionFile)).toEqual(["before", "after-free"]);
		} finally {
			replaceSpy.mockRestore();
			fsyncSpy.mockRestore();
			await manager.close().catch(() => {});
		}
	});
});
