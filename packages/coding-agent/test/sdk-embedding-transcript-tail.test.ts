import { afterEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isEmbeddedAppendRefused, readEmbeddedTranscriptTail } from "../src/sdk/embedding";
import { RESUME_TRANSCRIPT_MAX_BYTES, SessionManager, SessionManagerTestHooks } from "../src/session/session-manager";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()?.();
});

const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }], timestamp: 1 });

async function store() {
	const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-embedding-tail-")));
	const cwd = path.join(directory, "project");
	const agentDir = path.join(directory, "agent");
	await fs.mkdir(cwd);
	await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
	cleanups.push(() => fs.rm(directory, { recursive: true, force: true }));
	return { directory, cwd, destination: SessionManager.managedDestination(cwd, agentDir) };
}

test("reports the committed tail and the tail this session holds once another process appends", async () => {
	const { cwd, destination } = await store();
	const app = SessionManager.create(cwd, destination);
	// Its last write is refused below, so closing cannot flush that stale entry.
	cleanups.push(() => app.close().catch(() => {}));
	const own = app.appendMessage(user("app turn"));
	await app.ensureOnDisk();
	await app.flush();
	expect(await readEmbeddedTranscriptTail({ sessionManager: app })).toEqual({ committed: own, held: own });

	// Another surface resumes the same transcript and continues it.
	const terminal = await SessionManager.open(app.getSessionFile()!, destination);
	const foreign = terminal.appendMessage(user("terminal turn"));
	await terminal.flush();
	expect(await terminal.closeStrict()).toMatchObject({ kind: "closed" });
	expect(await readEmbeddedTranscriptTail({ sessionManager: app })).toEqual({ committed: foreign, held: own });
	// Reading never changes this session's cursor or entries.
	expect(app.getLeafId()).toBe(own);
	expect(app.getEntry(foreign)).toBeUndefined();
	expect(isEmbeddedAppendRefused({ sessionManager: app })).toBe(false);

	expect(() => app.appendMessage(user("stale app write"))).toThrow("managed_append_identity_mismatch");
	expect(isEmbeddedAppendRefused({ sessionManager: app })).toBe(true);
});

// Managed sessions on Windows cannot activate cold sidecars.
test.skipIf(process.platform === "win32")("a cold session keeps its held tail after another process appends", async () => {
	const { cwd, destination } = await store();
	const app = SessionManager.create(cwd, destination);
	cleanups.push(() => app.close().catch(() => {}));
	const older = app.appendMessage(user("older app turn"));
	const kept = app.appendMessage(user("kept app turn"));
	app.appendCompaction("summary", undefined, kept, 1);
	const own = app.appendMessage(user("app turn"));
	await app.ensureOnDisk();
	await app.flush();
	const file = app.getSessionFile()!;
	await app.close();

	const previousEagerMax = SessionManagerTestHooks.eagerHydrationMaxBytesOverride;
	SessionManagerTestHooks.eagerHydrationMaxBytesOverride = 1;
	cleanups.push(async () => {
		SessionManagerTestHooks.eagerHydrationMaxBytesOverride = previousEagerMax;
	});
	const cold = await SessionManager.open(file, destination, undefined, "copy-retain", "enabled");
	cleanups.push(() => cold.close().catch(() => {}));
	expect(cold.getSessionMemoryStats().coldRetirementActive).toBe(true);
	expect(cold.getLeafId()).toBe(own);

	// Another surface resumes the same transcript and continues it while this session stays cold.
	const terminal = await SessionManager.open(file, destination);
	const foreign = terminal.appendMessage(user("terminal turn"));
	await terminal.flush();
	expect(await terminal.closeStrict()).toMatchObject({ kind: "closed" });

	const before = cold.getSessionMemoryStats();
	expect(cold.lastHeldEntryId([kept, older, foreign])).toBe(older);
	expect(cold.lastHeldEntryId([foreign])).toBeNull();
	expect(await readEmbeddedTranscriptTail({ sessionManager: cold })).toEqual({ committed: foreign, held: own });
	// The cold session still holds its own tail and was not hydrated or advanced by the read.
	expect(cold.getLeafId()).toBe(own);
	expect(cold.getSessionMemoryStats()).toMatchObject({
		coldRetirementActive: true,
		coldEntriesReloaded: before.coldEntriesReloaded,
	});
});

/** The transcript's message entries as `[id, parentId]`, in file order. */
async function messageGraph(file: string) {
	return (await Bun.file(file).text())
		.trimEnd()
		.split("\n")
		.map(line => JSON.parse(line) as { type: string; id?: string; parentId?: string | null })
		.filter(entry => entry.type === "message")
		.map(entry => [entry.id, entry.parentId]);
}

test("a stale write on the plain append path, as a non-interactive run (`gjc -p`) makes, is refused", async () => {
	const { cwd, destination } = await store();
	const app = SessionManager.create(cwd, destination);
	cleanups.push(() => app.close().catch(() => {}));
	const first = app.appendMessage(user("app turn"));
	await app.ensureOnDisk();
	await app.flush();
	// A terminal resumes the transcript, then the embedding writes before the terminal does.
	const terminal = await SessionManager.open(app.getSessionFile()!, destination);
	cleanups.push(() => terminal.close().catch(() => {}));
	const second = app.appendMessage(user("second app turn"));
	await app.flush();
	expect(() => terminal.appendMessage(user("stale terminal write"))).toThrow("managed_append_identity_mismatch");
	expect(await messageGraph(app.getSessionFile()!)).toEqual([
		[first, null],
		[second, first],
	]);
});

test("has no tail to report before the transcript is published", async () => {
	const { cwd, destination } = await store();
	const app = SessionManager.create(cwd, destination);
	cleanups.push(() => app.close());
	expect(await readEmbeddedTranscriptTail({ sessionManager: app })).toBeUndefined();
});

test("has no tail for a v1 transcript whose persisted entries have no stable ids", async () => {
	const { directory } = await store();
	const file = path.join(directory, "legacy-v1.jsonl");
	await Bun.write(
		file,
		`${JSON.stringify({ type: "session", id: "legacy-v1", timestamp: "0", cwd: directory })}\n${JSON.stringify({ type: "message", timestamp: "0", message: user("old") })}\n`,
	);
	const manager = await SessionManager.open(file, SessionManager.explicitDestination(directory));
	cleanups.push(() => manager.close().catch(() => {}));
	expect(await readEmbeddedTranscriptTail({ sessionManager: manager })).toBeUndefined();
});

test("has no tail to report for a transcript beyond the eager-read cap", async () => {
	const { cwd, destination } = await store();
	const app = SessionManager.create(cwd, destination);
	cleanups.push(() => app.close().catch(() => {}));
	app.appendMessage(user("app turn"));
	await app.ensureOnDisk();
	await app.flush();
	await fs.truncate(app.getSessionFile()!, RESUME_TRANSCRIPT_MAX_BYTES + 1);
	const reads = vi.spyOn(SessionManager.prototype, "captureCommittedSnapshot");
	cleanups.push(async () => reads.mockRestore());
	expect(await readEmbeddedTranscriptTail({ sessionManager: app })).toBeUndefined();
	expect(reads).not.toHaveBeenCalled();
});

/**
 * Read with this process's wall clock clearly ahead of the filesystem's timestamps, so the
 * answer is cacheable on both fine and whole-millisecond file clocks.
 */
async function settledTail(session: Parameters<typeof readEmbeddedTranscriptTail>[0]) {
	const realNow = Date.now.bind(Date);
	const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 60_000);
	try {
		return await readEmbeddedTranscriptTail(session);
	} finally {
		clock.mockRestore();
	}
}

test("an unchanged transcript is read once; later checks only stat it", async () => {
	const { cwd, destination } = await store();
	const app = SessionManager.create(cwd, destination);
	cleanups.push(() => app.close());
	const own = app.appendMessage(user("app turn"));
	await app.ensureOnDisk();
	await app.flush();
	const reads = vi.spyOn(SessionManager.prototype, "captureCommittedSnapshot");
	cleanups.push(async () => reads.mockRestore());
	for (let index = 0; index < 3; index++)
		expect(await settledTail({ sessionManager: app })).toEqual({ committed: own, held: own });
	expect(reads).toHaveBeenCalledTimes(1);

	// The session's own write changes the file, so the next check reads it again.
	const next = app.appendMessage(user("second app turn"));
	await app.flush();
	expect(await settledTail({ sessionManager: app })).toEqual({ committed: next, held: next });
	expect(reads).toHaveBeenCalledTimes(2);
});

test("a cached tail still sees another process's append", async () => {
	const { cwd, destination } = await store();
	const app = SessionManager.create(cwd, destination);
	cleanups.push(() => app.close());
	const own = app.appendMessage(user("app turn"));
	await app.ensureOnDisk();
	await app.flush();
	expect(await settledTail({ sessionManager: app })).toEqual({ committed: own, held: own });
	const terminal = await SessionManager.open(app.getSessionFile()!, destination);
	const foreign = terminal.appendMessage(user("terminal turn"));
	await terminal.flush();
	expect(await terminal.closeStrict()).toMatchObject({ kind: "closed" });
	expect(await settledTail({ sessionManager: app })).toEqual({ committed: foreign, held: own });
});

test("a same-size rewrite is seen even when the rewriter restores the modification time", async () => {
	const { cwd, destination } = await store();
	const app = SessionManager.create(cwd, destination);
	cleanups.push(() => app.close().catch(() => {}));
	const own = app.appendMessage(user("app turn"));
	await app.ensureOnDisk();
	await app.flush();
	const file = app.getSessionFile()!;
	// A whole-second mtime can be restored exactly after the rewrite.
	const mtime = 1_700_000_000;
	await fs.utimes(file, mtime, mtime);
	expect(await settledTail({ sessionManager: app })).toEqual({ committed: own, held: own });
	// Rewrite in place: same inode, same size, a different newest entry id, original mtime.
	const before = await fs.stat(file, { bigint: true });
	const replacement = own.replace(/./, character => (character === "0" ? "1" : "0"));
	const text = await Bun.file(file).text();
	const handle = await fs.open(file, "r+");
	try {
		await handle.write(text.replaceAll(own, replacement), 0, "utf8");
	} finally {
		await handle.close();
	}
	await fs.utimes(file, mtime, mtime);
	let after = await fs.stat(file, { bigint: true });
	// Some filesystems share a timestamp tick between the cached read and this rewrite;
	// touch only metadata until the change time moves.
	for (let attempts = 0; after.ctimeNs === before.ctimeNs && attempts < 250; attempts++) {
		await Bun.sleep(10);
		await fs.utimes(file, mtime, mtime);
		after = await fs.stat(file, { bigint: true });
	}
	expect(after.ctimeNs).not.toBe(before.ctimeNs);
	// Only the change time, which no writer can set, tells the two files apart.
	expect([after.ino, after.size, after.mtimeNs]).toEqual([before.ino, before.size, before.mtimeNs]);
	expect(await settledTail({ sessionManager: app })).toEqual({ committed: replacement, held: null });
});

test("a read that cannot be told apart from a write in the same tick is not reused", async () => {
	const { cwd, destination } = await store();
	const app = SessionManager.create(cwd, destination);
	cleanups.push(() => app.close());
	const own = app.appendMessage(user("app turn"));
	await app.ensureOnDisk();
	await app.flush();
	// The file's last change is not clearly before the read: here its modification time is ahead.
	const ahead = new Date(Date.now() + 60_000);
	await fs.utimes(app.getSessionFile()!, ahead, ahead);
	const reads = vi.spyOn(SessionManager.prototype, "captureCommittedSnapshot");
	cleanups.push(async () => reads.mockRestore());
	expect(await readEmbeddedTranscriptTail({ sessionManager: app })).toEqual({ committed: own, held: own });
	expect(await readEmbeddedTranscriptTail({ sessionManager: app })).toEqual({ committed: own, held: own });
	// A write in that tick could leave every stat field equal, so each check reads the file again.
	expect(reads).toHaveBeenCalledTimes(2);
});

test("a read during which another process appended is not reused, even when file times look old", async () => {
	const { cwd, destination } = await store();
	const app = SessionManager.create(cwd, destination);
	cleanups.push(() => app.close());
	const own = app.appendMessage(user("app turn"));
	await app.ensureOnDisk();
	await app.flush();
	// A filesystem whose clock lags this process (a network share, say) makes every change look settled.
	const now = Date.now();
	const lagging = vi.spyOn(Date, "now").mockReturnValue(now + 60_000);
	cleanups.push(async () => lagging.mockRestore());
	const capture = SessionManager.prototype.captureCommittedSnapshot;
	let foreign: string | undefined;
	const reads = vi.spyOn(SessionManager.prototype, "captureCommittedSnapshot").mockImplementation(async function (
		this: SessionManager,
	) {
		const read = await capture.call(this);
		if (foreign === undefined) {
			// Another process appends after the snapshot was read, before this check finishes.
			const terminal = await SessionManager.open(app.getSessionFile()!, destination);
			foreign = terminal.appendMessage(user("terminal turn"));
			await terminal.flush();
			await terminal.closeStrict();
		}
		return read;
	});
	cleanups.push(async () => reads.mockRestore());
	expect(await readEmbeddedTranscriptTail({ sessionManager: app })).toEqual({ committed: own, held: own });
	if (foreign === undefined) throw new Error("The other process did not append during the read");
	// The file changed while it was read, so the next check reads it again and sees the append.
	expect(await readEmbeddedTranscriptTail({ sessionManager: app })).toEqual({ committed: foreign, held: own });
});

test("a read during which another process rewrote the file in place is not reused", async () => {
	const { cwd, destination } = await store();
	const app = SessionManager.create(cwd, destination);
	cleanups.push(() => app.close().catch(() => {}));
	const own = app.appendMessage(user("app turn"));
	await app.ensureOnDisk();
	await app.flush();
	const file = app.getSessionFile()!;
	// A lagging filesystem clock makes the rewrite look settled, and its size is unchanged.
	const now = Date.now();
	const lagging = vi.spyOn(Date, "now").mockReturnValue(now + 60_000);
	cleanups.push(async () => lagging.mockRestore());
	const replacement = own.replace(/./, character => (character === "0" ? "1" : "0"));
	const capture = SessionManager.prototype.captureCommittedSnapshot;
	let rewritten = false;
	const reads = vi.spyOn(SessionManager.prototype, "captureCommittedSnapshot").mockImplementation(async function (
		this: SessionManager,
	) {
		const read = await capture.call(this);
		if (!rewritten) {
			// Same inode, same size, a different newest entry id, after the snapshot was read.
			rewritten = true;
			const text = await Bun.file(file).text();
			const handle = await fs.open(file, "r+");
			try {
				await handle.write(text.replaceAll(own, replacement), 0, "utf8");
			} finally {
				await handle.close();
			}
		}
		return read;
	});
	cleanups.push(async () => reads.mockRestore());
	expect(await readEmbeddedTranscriptTail({ sessionManager: app })).toEqual({ committed: own, held: own });
	expect(rewritten).toBe(true);
	// Only the file's identity before and after the read tells it changed: the next check reads it again.
	expect(await readEmbeddedTranscriptTail({ sessionManager: app })).toEqual({ committed: replacement, held: null });
});
