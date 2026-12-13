import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import * as native from "@gajae-code/natives";
import { ManagedSessionDescendantStore } from "../src/session/internal/managed-session-storage";
import { SessionManager } from "../src/session/session-manager";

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

	// Linux routes managed appends through the native store, which reports a full disk as the
	// result code `no_space` rather than an errno; the wrapper must carry it to recovery.
	it.skipIf(process.platform !== "linux")("recovers from the native store's no_space result", async () => {
		const manager = await managedSession();
		try {
			const sessionFile = await onDisk(manager);
			const appendSpy = vi
				.spyOn(native.RecoveryFsRoot.prototype, "appendManaged")
				.mockImplementation(
					() => ({ ok: false, code: "no_space" }) as ReturnType<native.RecoveryFsRoot["appendManaged"]>,
				);
			// The wrappers report an uncertain committed append and keep the native code in the cause chain.
			let failure: unknown;
			try {
				manager.appendMessage({ role: "user", content: "while-full", timestamp: 2 });
			} catch (error) {
				failure = error;
			}
			const messages: string[] = [];
			for (let current = failure; current instanceof Error; current = current.cause) messages.push(current.message);
			expect(messages).toContain("no_space");

			appendSpy.mockRestore();
			manager.appendMessage({ role: "user", content: "after-free", timestamp: 3 });
			await manager.flush();
			const contents = await persistedContents(sessionFile);
			expect(contents).not.toBe("torn");
			expect(contents).toContain("after-free");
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

		// The repair is still owed, so closing without another append must not report success.
		expect((await manager.closeStrict()).kind).toBe("close_failed_retryable");
		// The retried close publishes it: the transcript resumes again.
		expect((await manager.closeStrict()).kind).toBe("closed");
		expect(await persistedContents(sessionFile)).toEqual(["before"]);
		expect((await SessionManager.inspectSessionTailReadOnly(sessionFile)).kind).not.toBe("error");
	});

	it("repairs a strictly resumed torn tail on an ordinary close retry", async () => {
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

		// The first close reports the writer's stored error; the retry must repair before releasing.
		await expect(manager.close()).rejects.toThrow("ENOSPC");
		await manager.close();
		expect(await persistedContents(sessionFile)).toEqual(["before"]);
		expect((await SessionManager.inspectSessionTailReadOnly(sessionFile)).kind).not.toBe("error");
	});
});
