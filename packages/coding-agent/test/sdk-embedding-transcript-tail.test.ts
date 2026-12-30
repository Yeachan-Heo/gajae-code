import { afterEach, expect, test, vi } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isEmbeddedAppendRefused, isEmbeddedWriteUncertain, readEmbeddedTranscriptTail } from "../src/sdk/embedding";
import { STRICT_SESSION_MAX_EMPTY_LINES, STRICT_SESSION_MAX_RECORDS } from "../src/sdk/session-readonly/format";
import { captureManagedFileNoFollow } from "../src/sdk/session-readonly/inspection";
import {
	ManagedAppendIdentityMismatchError,
	ManagedAppendNoSpaceError,
	ManagedAppendRepairUnavailableError,
	ManagedCommittedMutationError,
	ManagedReplaceError,
	ManagedSessionDescendantStore,
} from "../src/session/internal/managed-session-storage";
import {
	RESUME_TRANSCRIPT_MAX_BYTES,
	SessionManager,
	SessionManagerTestHooks,
	SessionTranscriptRepairUnavailableError,
} from "../src/session/session-manager";
import { SessionStorageExactReplacementCommittedError } from "../src/session/session-storage";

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
	cleanups.push(async () => {
		await expect(app.close()).rejects.toThrow("managed_append_identity_mismatch");
	});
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
	expect(isEmbeddedWriteUncertain({ sessionManager: app })).toBe(false);
});

test.each([
	"relocation",
	"serialization",
	"plain serialization",
	"queued rewrite",
])("does not report a latched %s failure before storage handoff as a possible write", async phase => {
	const { cwd, destination } = await store();
	const serializing = phase.endsWith("serialization");
	const sessionManager = SessionManager.create(
		cwd,
		phase === "plain serialization" ? path.join(cwd, "sessions") : destination,
	);
	const session = { sessionManager };
	const leaf = sessionManager.appendMessage(user("first"));
	await sessionManager.ensureOnDisk();
	await sessionManager.flush();
	const file = Bun.file(sessionManager.getSessionFile()!);
	const before = await file.text();
	const failure = new Error("preparation failed");
	const artifacts = sessionManager.getArtifactManager()!;
	let relocating = false;
	const unregister = serializing
		? undefined
		: sessionManager.registerManagedTranscriptRelocationResolver(() => {
				if (relocating) throw failure;
				return artifacts;
			});
	const append = vi.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedIdentitySync");
	const replace = vi.spyOn(ManagedSessionDescendantStore.prototype, "replaceExpectedIdentitySync");
	try {
		relocating = true;
		if (phase === "queued rewrite") {
			await expect(sessionManager.rewriteEntries()).rejects.toBe(failure);
		} else if (serializing) {
			expect(() =>
				sessionManager.appendMessage({
					role: "toolResult",
					toolCallId: "call",
					toolName: "example",
					content: [],
					details: { count: 1n },
					isError: false,
					timestamp: 2,
				}),
			).toThrow(/BigInt/i);
		} else {
			expect(() => sessionManager.appendMessage(user("not written"))).toThrow(failure.message);
		}
		const latched = sessionManager.getLatchedPersistenceFailure();
		if (serializing) expect(latched).toBeInstanceOf(TypeError);
		else expect(latched).toBe(failure);
		unregister?.();
		await expect(sessionManager.flush()).rejects.toBe(latched);
		expect(append).not.toHaveBeenCalled();
		expect(replace).not.toHaveBeenCalled();
		expect(sessionManager.getLeafId()).toBe(leaf);
		expect(await file.text()).toBe(before);
		expect(isEmbeddedAppendRefused(session)).toBe(false);
		expect(isEmbeddedWriteUncertain(session)).toBe(false);
	} finally {
		append.mockRestore();
		replace.mockRestore();
		unregister?.();
		const latched = sessionManager.getLatchedPersistenceFailure();
		if (latched) await expect(sessionManager.close()).rejects.toBe(latched);
		else await sessionManager.close();
	}
});

test("a refused append followed by failed recovery preparation never reaches replacement", async () => {
	const { cwd, destination } = await store();
	const sessionManager = SessionManager.create(cwd, destination);
	sessionManager.appendMessage(user("first"));
	await sessionManager.ensureOnDisk();
	await sessionManager.flush();
	const file = sessionManager.getSessionFile()!;
	const artifacts = sessionManager.getArtifactManager()!;
	await fs.unlink(file);
	const failure = new Error("recovery relocation failed");
	const prototype = ManagedSessionDescendantStore.prototype;
	const append = prototype.appendExpectedIdentitySync;
	let unregister: (() => void) | undefined;
	const spy = vi.spyOn(prototype, "appendExpectedIdentitySync").mockImplementationOnce(function (
		this: ManagedSessionDescendantStore,
		...args
	) {
		unregister = sessionManager.registerManagedTranscriptRelocationResolver(() => {
			if (unregister) throw failure;
			return artifacts;
		});
		return append.apply(this, args);
	});
	const replace = vi.spyOn(prototype, "replaceSync");
	try {
		expect(() => sessionManager.appendMessage(user("not published"))).toThrow(failure.message);
		expect(replace).not.toHaveBeenCalled();
		expect(await Bun.file(file).exists()).toBe(false);
		await expect(sessionManager.flush()).rejects.toBe(failure);
		expect(isEmbeddedAppendRefused({ sessionManager })).toBe(false);
		expect(isEmbeddedWriteUncertain({ sessionManager })).toBe(false);
	} finally {
		spy.mockRestore();
		replace.mockRestore();
		unregister?.();
		await expect(sessionManager.close()).rejects.toBe(failure);
	}
});

test.each([
	"confirmation failure",
	"receipt mismatch",
	"peer append",
])("keeps a queued replacement uncertain after %s", async cause => {
	const { cwd, destination } = await store();
	const sessionManager = SessionManager.create(cwd, destination);
	sessionManager.appendMessage(user("first"));
	await sessionManager.ensureOnDisk();
	await sessionManager.flush();
	const failure =
		cause === "receipt mismatch"
			? new ManagedReplaceError({ ok: false, code: "identity_mismatch" }, "receipt", "receipt_cleanup")
			: new Error("replacement confirmation failed");
	const prototype = ManagedSessionDescendantStore.prototype;
	const replace = prototype.replaceExpectedIdentitySync;
	const spy = vi.spyOn(prototype, "replaceExpectedIdentitySync").mockImplementationOnce(function (
		this: ManagedSessionDescendantStore,
		...args
	) {
		const terminal = replace.apply(this, args);
		if (cause !== "peer append") throw failure;
		fsSync.appendFileSync(
			sessionManager.getSessionFile()!,
			`${JSON.stringify({ type: "custom", id: "foreign", parentId: null, timestamp: "0", customType: "peer" })}\n`,
		);
		return terminal;
	});
	try {
		const message = cause === "peer append" ? "managed_append_identity_mismatch" : failure.message;
		await expect(sessionManager.rewriteEntries()).rejects.toThrow(message);
		expect(isEmbeddedAppendRefused({ sessionManager })).toBe(false);
		expect(isEmbeddedWriteUncertain({ sessionManager })).toBe(true);
		await expect(sessionManager.flush()).rejects.toThrow(message);
		expect(isEmbeddedAppendRefused({ sessionManager })).toBe(false);
		expect(isEmbeddedWriteUncertain({ sessionManager })).toBe(true);
		expect(spy).toHaveBeenCalledTimes(1);
		if (cause === "peer append")
			expect(await Bun.file(sessionManager.getSessionFile()!).text()).toContain('"id":"foreign"');
		else expect(sessionManager.getLatchedPersistenceFailure()).toBe(failure);
	} finally {
		spy.mockRestore();
		await expect(sessionManager.close()).rejects.toBe(sessionManager.getLatchedPersistenceFailure());
	}
});

test.each([
	"repair",
	"rollback",
	"rollback failure",
])("settles an uncertain managed append only after a successful relocation rewrite: %s", async outcome => {
	const { directory, cwd, destination } = await store();
	const target = path.join(directory, "target");
	await fs.mkdir(target);
	const sessionManager = SessionManager.create(cwd, destination);
	const session = { sessionManager };
	sessionManager.appendMessage(user("first"));
	await sessionManager.ensureOnDisk();
	await sessionManager.flush();
	const source = sessionManager.getSessionFile()!;
	const original = await Bun.file(source).text();
	const prototype = ManagedSessionDescendantStore.prototype;
	const failure = new ManagedCommittedMutationError("append", new Error("io_error"));
	using _append = vi.spyOn(prototype, "appendExpectedIdentitySync").mockImplementationOnce(() => {
		throw failure;
	});
	expect((await sessionManager.appendMessageDurably(user("owed entry"))).kind).toBe("unknown");
	expect(sessionManager.getLatchedPersistenceFailure()).toBe(failure);
	expect(isEmbeddedWriteUncertain(session)).toBe(true);
	expect(await Bun.file(source).text()).toBe(original);

	if (outcome === "repair") {
		await sessionManager.moveTo(target);
		expect(sessionManager.getLatchedPersistenceFailure()).toBeUndefined();
		expect(isEmbeddedWriteUncertain(session)).toBe(false);
		expect(await Bun.file(sessionManager.getSessionFile()!).text()).toContain("owed entry");
		await sessionManager.close();
		return;
	}

	using publish = vi.spyOn(prototype, "publishNoReplace");
	using replace = vi.spyOn(prototype, "replaceExpectedIdentitySync").mockImplementationOnce(() => {
		if (outcome === "rollback failure") publish.mockRejectedValueOnce(new Error("restore failed"));
		throw new ManagedAppendIdentityMismatchError(path.basename(source));
	});
	await expect(sessionManager.moveTo(target)).rejects.toThrow(
		outcome === "rollback failure"
			? "Failed to rollback managed move: restore failed"
			: "managed_append_identity_mismatch",
	);
	expect(replace).toHaveBeenCalledTimes(1);
	if (outcome === "rollback") {
		expect(sessionManager.getSessionFile()).toBe(source);
		expect(await Bun.file(source).text()).toBe(original);
	}
	expect(isEmbeddedWriteUncertain(session)).toBe(true);
	expect(sessionManager.getLatchedPersistenceFailure()).toBe(failure);
	await expect(sessionManager.flush()).rejects.toBe(failure);
	await expect(sessionManager.close()).rejects.toBe(failure);
});

test("a failed second relocation rewrite never binds source repair debt to a peer transcript", async () => {
	const { cwd, directory, destination } = await store();
	const target = path.join(directory, "target");
	await fs.mkdir(target);
	const sessionManager = SessionManager.create(cwd, destination);
	sessionManager.appendMessage(user("first"));
	await sessionManager.ensureOnDisk();
	await sessionManager.flush();
	const source = sessionManager.getSessionFile()!;
	const prototype = ManagedSessionDescendantStore.prototype;
	const append = prototype.appendExpectedIdentitySync;
	using _append = vi.spyOn(prototype, "appendExpectedIdentitySync").mockImplementationOnce(function (
		this: ManagedSessionDescendantStore,
		...args
	) {
		append.apply(this, args);
		throw new ManagedCommittedMutationError(
			"append",
			new ManagedAppendNoSpaceError(captureManagedFileNoFollow(source).identity),
		);
	});
	expect((await sessionManager.appendMessageDurably(user("second"))).kind).toBe("unknown");
	expect(sessionManager.getLatchedPersistenceFailure()).toBeUndefined();
	expect(isEmbeddedWriteUncertain({ sessionManager })).toBe(true);
	const peer = `${await Bun.file(source).text()}{"type":"custom","id":"peer","parentId":null,"timestamp":"0","customType":"peer"}\n`;
	const replace = prototype.replaceExpectedIdentitySync;
	using replacements = vi
		.spyOn(prototype, "replaceExpectedIdentitySync")
		.mockImplementationOnce(replace)
		.mockImplementationOnce(() => {
			fsSync.appendFileSync(source, peer, { flag: "wx", mode: 0o600 });
			throw new ManagedAppendIdentityMismatchError(path.basename(source));
		});
	await expect(sessionManager.moveTo(target)).rejects.toThrow("Failed to rollback managed move");
	expect(sessionManager.getSessionFile()).not.toBe(source);
	expect(isEmbeddedWriteUncertain({ sessionManager })).toBe(true);
	await expect(sessionManager.flush()).rejects.toThrow("managed_append_identity_mismatch");
	expect(await Bun.file(source).text()).toBe(peer);
	expect(await sessionManager.closeStrict()).toMatchObject({ kind: "close_unknown" });
	expect(replacements).toHaveBeenCalledTimes(2);
	expect(await Bun.file(source).text()).toBe(peer);
});

test("a post-publication destination conflict stays uncertain when restoring a clean source fails", async () => {
	const { cwd, directory, destination } = await store();
	const target = path.join(directory, "target");
	await fs.mkdir(target);
	const sessionManager = SessionManager.create(cwd, destination);
	sessionManager.appendMessage(user("first"));
	await sessionManager.ensureOnDisk();
	await sessionManager.flush();
	const source = sessionManager.getSessionFile()!;
	expect(isEmbeddedWriteUncertain({ sessionManager })).toBe(false);
	const prototype = ManagedSessionDescendantStore.prototype;
	const replace = prototype.replaceExpectedIdentitySync;
	using publish = vi.spyOn(prototype, "publishNoReplace");
	using replacements = vi.spyOn(prototype, "replaceExpectedIdentitySync").mockImplementationOnce(function (
		this: ManagedSessionDescendantStore,
		...args
	) {
		const terminal = replace.apply(this, args);
		fsSync.appendFileSync(sessionManager.getSessionFile()!, '{"type":"custom","id":"foreign"}\n');
		publish.mockRejectedValueOnce(new Error("restore failed"));
		return terminal;
	});
	await expect(sessionManager.moveTo(target)).rejects.toThrow("Failed to rollback managed move: restore failed");
	const retained = sessionManager.getSessionFile()!;
	expect(retained).not.toBe(source);
	expect(isEmbeddedWriteUncertain({ sessionManager })).toBe(true);
	const failure = sessionManager.getLatchedPersistenceFailure();
	expect(failure).toBeDefined();
	await expect(sessionManager.flush()).rejects.toBe(failure);
	expect(await sessionManager.closeStrict()).toMatchObject({ kind: "close_unknown", error: failure });
	expect(replacements).toHaveBeenCalledTimes(1);
	expect(await Bun.file(retained).text()).toContain('"id":"foreign"');
});

test("reports a disk-full managed append handed to storage as uncertain until a repaired rewrite succeeds", async () => {
	const { cwd, destination } = await store();
	const sessionManager = SessionManager.create(cwd, destination);
	const session = { sessionManager };
	sessionManager.appendMessage(user("first"));
	await sessionManager.ensureOnDisk();
	await sessionManager.flush();
	const file = sessionManager.getSessionFile()!;
	const prototype = ManagedSessionDescendantStore.prototype;
	const append = prototype.appendExpectedIdentitySync;
	const spy = vi.spyOn(prototype, "appendExpectedIdentitySync").mockImplementationOnce(function (
		this: ManagedSessionDescendantStore,
		...args
	) {
		append.apply(this, args);
		throw new ManagedCommittedMutationError(
			"append",
			new ManagedAppendNoSpaceError(captureManagedFileNoFollow(file).identity),
		);
	});
	try {
		expect(() => sessionManager.appendMessage(user("second"))).toThrow();
		expect(sessionManager.getLatchedPersistenceFailure()).toBeUndefined();
		expect(isEmbeddedWriteUncertain(session)).toBe(true);
		expect(isEmbeddedAppendRefused(session)).toBe(false);
		expect(await Bun.file(file).text()).toContain("second");
	} finally {
		spy.mockRestore();
	}
	sessionManager.appendMessage(user("after-free"));
	await sessionManager.flush();
	expect(sessionManager.getLatchedPersistenceFailure()).toBeUndefined();
	expect(isEmbeddedWriteUncertain(session)).toBe(false);
	expect(isEmbeddedAppendRefused(session)).toBe(false);
	const repaired = await Bun.file(file).text();
	expect(repaired).toContain("second");
	expect(repaired).toContain("after-free");
	await sessionManager.close();
});

test.each(["identity_mismatch", "source_changed"])("staged %s cannot recreate its predecessor", async code => {
	const { cwd, destination } = await store();
	if (destination.kind !== "managed") throw new Error("Expected managed destination");
	const parent = new ManagedSessionDescendantStore(
		destination.securityContext.rootAuthority,
		destination.directory,
		undefined,
		undefined,
		destination.securityContext.profileAgentDir,
	);
	cleanups.push(async () => parent.close());
	const sessionManager = await SessionManager.stagedNestedManaged(
		path.join(parent.dir, "candidate.jsonl"),
		destination,
		parent,
		undefined,
		undefined,
		undefined,
		cwd,
	);
	const file = sessionManager.getSessionFile()!;
	const leaf = sessionManager.getLeafId();
	const prototype = ManagedSessionDescendantStore.prototype;
	using append = vi.spyOn(prototype, "appendExpectedIdentitySync").mockImplementationOnce(() => {
		fsSync.unlinkSync(file);
		throw new Error(code);
	});
	using replace = vi.spyOn(prototype, "replaceSync");
	const outcome = await sessionManager.appendMessageDurably(user("refused"));
	const failure = sessionManager.getAppendIdentityMismatch();
	expect(failure).toBeInstanceOf(ManagedAppendIdentityMismatchError);
	expect(outcome).toEqual({ kind: "not_committed", error: failure });
	expect(append).toHaveBeenCalledTimes(1);
	expect(sessionManager.getLeafId()).toBe(leaf);
	expect(isEmbeddedAppendRefused({ sessionManager })).toBe(true);
	expect(isEmbeddedWriteUncertain({ sessionManager })).toBe(false);
	expect(await sessionManager.closeStrict()).toMatchObject({ kind: "closed" });
	expect(replace).not.toHaveBeenCalled();
	expect(fsSync.existsSync(file)).toBe(false);
});

async function diskFullRepairWithPeer() {
	const { cwd, destination } = await store();
	const sessionManager = SessionManager.create(cwd, destination);
	sessionManager.appendMessage(user("first"));
	await sessionManager.ensureOnDisk();
	await sessionManager.flush();
	const file = sessionManager.getSessionFile()!;
	const prototype = ManagedSessionDescendantStore.prototype;
	const append = prototype.appendExpectedIdentitySync;
	using _append = vi.spyOn(prototype, "appendExpectedIdentitySync").mockImplementationOnce(function (
		this: ManagedSessionDescendantStore,
		...args
	) {
		append.apply(this, args);
		throw new ManagedCommittedMutationError(
			"append",
			new ManagedAppendNoSpaceError(captureManagedFileNoFollow(file).identity),
		);
	});
	expect((await sessionManager.appendMessageDurably(user("second"))).kind).toBe("unknown");
	const peer = `${await Bun.file(file).text()}{"type":"custom","id":"peer","parentId":null,"timestamp":"0","customType":"peer"}\n`;
	await Bun.write(file, peer);
	return { sessionManager, file, peer };
}

test("direct strict close releases a stale disk-full repair without retrying it", async () => {
	const { sessionManager, file, peer } = await diskFullRepairWithPeer();
	using replace = vi.spyOn(ManagedSessionDescendantStore.prototype, "replaceExpectedIdentitySync");
	const outcome = await sessionManager.closeStrict();
	const failure = sessionManager.getLatchedPersistenceFailure();
	expect(failure).toBeInstanceOf(ManagedAppendIdentityMismatchError);
	expect(outcome).toMatchObject({ kind: "close_unknown", error: failure });
	expect(isEmbeddedWriteUncertain({ sessionManager })).toBe(true);
	expect(sessionManager.getEntries()).toHaveLength(0);
	expect(await sessionManager.closeStrict()).toEqual(outcome);
	expect(replace).toHaveBeenCalledTimes(1);
	expect(await Bun.file(file).text()).toBe(peer);
});

test("strict close preserves an uncertain write when its disk-full repair loses ownership", async () => {
	const { sessionManager, file, peer } = await diskFullRepairWithPeer();
	expect(() => sessionManager.appendMessage(user("retry"))).toThrow("managed_append_identity");
	const failure = sessionManager.getLatchedPersistenceFailure();
	expect(isEmbeddedWriteUncertain({ sessionManager })).toBe(true);
	await expect(sessionManager.flushBeforeLeaving()).rejects.toBe(failure);
	expect(await sessionManager.flushAndCloseStrict()).toMatchObject({ kind: "close_unknown", error: failure });
	expect(await Bun.file(file).text()).toBe(peer);
});

test("keeps publication uncertainty after a preparation failure while a disk-full rewrite is owed", async () => {
	const { cwd, destination } = await store();
	const sessionManager = SessionManager.create(cwd, destination);
	const session = { sessionManager };
	sessionManager.appendMessage(user("first"));
	await sessionManager.ensureOnDisk();
	await sessionManager.flush();
	const file = sessionManager.getSessionFile()!;
	const prototype = ManagedSessionDescendantStore.prototype;
	const append = prototype.appendExpectedIdentitySync;
	const spy = vi.spyOn(prototype, "appendExpectedIdentitySync").mockImplementationOnce(function (
		this: ManagedSessionDescendantStore,
		...args
	) {
		append.apply(this, args);
		throw new ManagedCommittedMutationError(
			"append",
			new ManagedAppendNoSpaceError(captureManagedFileNoFollow(file).identity),
		);
	});
	let latched: unknown;
	try {
		expect(() => sessionManager.appendMessage(user("second"))).toThrow();
		spy.mockRestore();
		expect(isEmbeddedWriteUncertain(session)).toBe(true);
		expect(() =>
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: "call",
				toolName: "example",
				content: [],
				details: { count: 1n },
				isError: false,
				timestamp: 2,
			}),
		).toThrow(/BigInt/i);
		latched = sessionManager.getLatchedPersistenceFailure();
		expect(latched).toBeInstanceOf(TypeError);
		expect(isEmbeddedWriteUncertain(session)).toBe(true);
		expect(isEmbeddedAppendRefused(session)).toBe(false);
		expect(await Bun.file(file).text()).toContain("second");
	} finally {
		spy.mockRestore();
		if (latched === undefined) await sessionManager.close().catch(() => {});
	}
	await expect(sessionManager.close()).rejects.toBe(latched);
});

test.each([
	"acl_present",
	"access_denied",
	"identity_mismatch",
] as const)("classifies pre-mutation replacement evidence for %s", async code => {
	const { cwd, destination } = await store();
	const sessionManager = SessionManager.create(cwd, destination);
	const session = { sessionManager };
	sessionManager.appendMessage(user("first"));
	await sessionManager.ensureOnDisk();
	await sessionManager.flush();
	const file = sessionManager.getSessionFile()!;
	const before = await Bun.file(file).text();
	const failure = new ManagedReplaceError(
		{ ok: false, code, windowsErrorCode: code === "access_denied" ? "0xC0000022" : undefined },
		"receipt",
		"replacement",
	);
	const spy = vi
		.spyOn(ManagedSessionDescendantStore.prototype, "replaceExpectedIdentitySync")
		.mockImplementationOnce(() => {
			throw failure;
		});
	let latched: unknown;
	try {
		const mismatch = code === "identity_mismatch";
		const rewrite = sessionManager.rewriteEntries();
		if (mismatch) await expect(rewrite).rejects.toThrow("managed_append_identity_mismatch");
		else await expect(rewrite).rejects.toBe(failure);
		latched = sessionManager.getLatchedPersistenceFailure();
		if (mismatch) expect(latched).toBeInstanceOf(ManagedAppendIdentityMismatchError);
		else expect(latched).toBe(failure);
		expect(await Bun.file(file).text()).toBe(before);
		expect(isEmbeddedWriteUncertain(session)).toBe(false);
		expect(isEmbeddedAppendRefused(session)).toBe(mismatch);
	} finally {
		spy.mockRestore();
		await expect(sessionManager.close()).rejects.toBe(latched);
	}
});

test("keeps a post-publication replacement conflict uncertain despite its pre-mutation code name", async () => {
	const { cwd, destination } = await store();
	const sessionManager = SessionManager.create(cwd, destination);
	const session = { sessionManager };
	sessionManager.appendMessage(user("first"));
	await sessionManager.ensureOnDisk();
	await sessionManager.flush();
	const file = sessionManager.getSessionFile()!;
	const failure = new ManagedReplaceError(
		{ ok: false, code: "identity_mismatch", retainedSuccessorPath: file },
		"receipt",
		"replacement",
	);
	const spy = vi
		.spyOn(ManagedSessionDescendantStore.prototype, "replaceExpectedIdentitySync")
		.mockImplementationOnce(() => {
			throw failure;
		});
	try {
		await expect(sessionManager.rewriteEntries()).rejects.toBe(failure);
		expect(sessionManager.getLatchedPersistenceFailure()).toBe(failure);
		expect(isEmbeddedWriteUncertain(session)).toBe(true);
		expect(isEmbeddedAppendRefused(session)).toBe(false);
	} finally {
		spy.mockRestore();
		await expect(sessionManager.close()).rejects.toBe(failure);
	}
});

test("distinguishes a committed write with failed confirmation from a refused append", async () => {
	const { cwd, destination } = await store();
	const sessionManager = SessionManager.create(cwd, destination);
	const session = { sessionManager };
	sessionManager.appendMessage(user("first"));
	await sessionManager.ensureOnDisk();
	await sessionManager.flush();
	expect(isEmbeddedWriteUncertain(session)).toBe(false);
	const failure = new ManagedCommittedMutationError("append", new Error("confirmation failed"));
	const storePrototype = ManagedSessionDescendantStore.prototype;
	const append = storePrototype.appendExpectedIdentitySync;
	const spy = vi.spyOn(storePrototype, "appendExpectedIdentitySync").mockImplementationOnce(function (
		this: ManagedSessionDescendantStore,
		...args
	) {
		append.apply(this, args);
		throw failure;
	});
	try {
		expect(() => sessionManager.appendMessage(user("committed once"))).toThrow();
		expect(sessionManager.getLatchedPersistenceFailure()).toBe(failure);
		expect(isEmbeddedWriteUncertain(session)).toBe(true);
		expect(isEmbeddedAppendRefused(session)).toBe(false);
		expect(await Bun.file(sessionManager.getSessionFile()!).text()).toContain("committed once");
	} finally {
		spy.mockRestore();
		await expect(sessionManager.close()).rejects.toBe(failure);
	}
});

test.each([
	[
		"a committed replacement whose confirmation failed",
		() =>
			new SessionStorageExactReplacementCommittedError(
				"EIO",
				"transcript.jsonl",
				{ dev: 0n, ino: 0n, size: 0, mtimeNs: 0n, ctimeNs: 0n, mtimeMs: 0, mtime: new Date(0), isFile: true },
				"",
				{},
			),
	],
	["a generic write error", () => new Error("EIO: i/o error, fsync")],
] as const)("treats %s as an uncertain write", async (_name, createFailure) => {
	const { cwd, destination } = await store();
	const sessionManager = SessionManager.create(cwd, destination);
	const session = { sessionManager };
	sessionManager.appendMessage(user("first"));
	await sessionManager.ensureOnDisk();
	await sessionManager.flush();
	expect(isEmbeddedWriteUncertain(session)).toBe(false);
	const failure = createFailure();
	const storePrototype = ManagedSessionDescendantStore.prototype;
	const append = storePrototype.appendExpectedIdentitySync;
	const spy = vi.spyOn(storePrototype, "appendExpectedIdentitySync").mockImplementationOnce(function (
		this: ManagedSessionDescendantStore,
		...args
	) {
		append.apply(this, args);
		throw failure;
	});
	try {
		expect(() => sessionManager.appendMessage(user("written once"))).toThrow();
		expect(sessionManager.getLatchedPersistenceFailure()).toBe(failure);
		expect(isEmbeddedWriteUncertain(session)).toBe(true);
		expect(isEmbeddedAppendRefused(session)).toBe(false);
		expect(await Bun.file(sessionManager.getSessionFile()!).text()).toContain("written once");
	} finally {
		spy.mockRestore();
		await expect(sessionManager.close()).rejects.toBe(failure);
	}
});

test.each([
	"managed",
	"explicit",
] as const)("does not call an entry that cannot be serialized an uncertain write on %s storage", async kind => {
	const { cwd, directory, destination } = await store();
	const target =
		kind === "managed" ? destination : SessionManager.explicitDestination(path.join(directory, "sessions"));
	const sessionManager = SessionManager.create(cwd, target);
	const session = { sessionManager };
	sessionManager.appendMessage(user("first"));
	await sessionManager.ensureOnDisk();
	await sessionManager.flush();
	const file = sessionManager.getSessionFile()!;
	const before = await Bun.file(file).text();
	expect(() =>
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call",
			toolName: "tool",
			content: [{ type: "text", text: "result" }],
			details: { size: 1n },
			isError: false,
			timestamp: 2,
		}),
	).toThrow();
	const latched = sessionManager.getLatchedPersistenceFailure();
	expect(latched).toBeInstanceOf(TypeError);
	expect(isEmbeddedWriteUncertain(session)).toBe(false);
	expect(isEmbeddedAppendRefused(session)).toBe(false);
	expect(await Bun.file(file).text()).toBe(before);
	await expect(sessionManager.close()).rejects.toBe(latched!);
});

test("treats a repair-unavailable committed append as an uncertain write", async () => {
	const { cwd, destination } = await store();
	const sessionManager = SessionManager.create(cwd, destination);
	const session = { sessionManager };
	sessionManager.appendMessage(user("first"));
	await sessionManager.ensureOnDisk();
	await sessionManager.flush();
	expect(isEmbeddedWriteUncertain(session)).toBe(false);
	const failure = new ManagedCommittedMutationError("append", new ManagedAppendRepairUnavailableError());
	const storePrototype = ManagedSessionDescendantStore.prototype;
	const append = storePrototype.appendExpectedIdentitySync;
	const spy = vi.spyOn(storePrototype, "appendExpectedIdentitySync").mockImplementationOnce(function (
		this: ManagedSessionDescendantStore,
		...args
	) {
		append.apply(this, args);
		throw failure;
	});
	let latched: unknown;
	try {
		expect(() => sessionManager.appendMessage(user("committed once"))).toThrow();
		latched = sessionManager.getLatchedPersistenceFailure();
		expect(latched).toBeInstanceOf(SessionTranscriptRepairUnavailableError);
		expect(isEmbeddedWriteUncertain(session)).toBe(true);
		expect(isEmbeddedAppendRefused(session)).toBe(false);
		expect(await Bun.file(sessionManager.getSessionFile()!).text()).toContain("committed once");
	} finally {
		spy.mockRestore();
		await expect(sessionManager.close()).rejects.toBe(latched);
	}
});

test("does not return the old transcript after the session swaps managers during a read", async () => {
	const { cwd, destination } = await store();
	const first = SessionManager.create(cwd, destination);
	const second = SessionManager.create(cwd, destination);
	cleanups.push(
		() => first.close(),
		() => second.close(),
	);
	first.appendMessage(user("first"));
	await first.ensureOnDisk();
	await first.flush();
	const session = { sessionManager: first };
	const pending = readEmbeddedTranscriptTail(session);
	session.sessionManager = second;
	expect(await pending).toBeUndefined();
});

// Managed sessions on Windows cannot activate cold sidecars.
test.skipIf(process.platform === "win32")(
	"a cold session keeps its held tail after another process appends",
	async () => {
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
	},
);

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

test("has no tail when a later entry has a missing, blank, or duplicate id", async () => {
	const { directory } = await store();
	const sessionId = "malformed-tail";
	const header = { type: "session", version: 5, id: sessionId, timestamp: "0", cwd: directory };
	const first = { type: "message", id: "first", parentId: null, timestamp: "0", message: user("first") };
	const entries = [
		{ type: "custom", parentId: "first", timestamp: "0", customType: "missing-id" },
		{ type: "message", id: "   ", parentId: "first", timestamp: "0", message: user("blank-id") },
		{ type: "message", id: "first", parentId: "first", timestamp: "0", message: user("duplicate-id") },
	];
	const session = (file: string) => ({
		sessionManager: {
			getSessionFile: () => file,
			getSessionId: () => sessionId,
			getSessionIdentityGeneration: () => 0,
			lastHeldEntryId: () => null,
		} as unknown as SessionManager,
	});
	for (const [index, entry] of entries.entries()) {
		const file = path.join(directory, `malformed-tail-${index}.jsonl`);
		await Bun.write(file, `${[header, first, entry].map(record => JSON.stringify(record)).join("\n")}\n`);
		expect(await readEmbeddedTranscriptTail(session(file))).toBeUndefined();
	}
});

const tailForFile = (file: string, sessionId: string) => ({
	sessionManager: {
		getSessionFile: () => file,
		getSessionId: () => sessionId,
		getSessionIdentityGeneration: () => 0,
		lastHeldEntryId: () => null,
	} as unknown as SessionManager,
});

test("has no tail when a record type is not recognized by the strict resume schema", async () => {
	const { directory } = await store();
	const sessionId = "unknown-tail";
	const header = { type: "session", version: 5, id: sessionId, timestamp: "0", cwd: directory };
	const first = { type: "message", id: "first", parentId: null, timestamp: "0", message: user("first") };
	const unknown = { type: "future_entry", id: "future", parentId: "first", timestamp: "0" };
	const file = path.join(directory, "unknown-tail.jsonl");
	await Bun.write(file, `${[header, first, unknown].map(record => JSON.stringify(record)).join("\n")}\n`);
	expect(await readEmbeddedTranscriptTail(tailForFile(file, sessionId))).toBeUndefined();
});

test("a display-only unknown entry at an already held ID never poisons the strict tail cache", async () => {
	const { cwd, destination } = await store();
	const manager = SessionManager.create(cwd, destination);
	cleanups.push(() => manager.close());
	const id = manager.appendMessage(user("held"));
	await manager.ensureOnDisk();
	await manager.flush();
	const file = manager.getSessionFile()!;
	const header = (await Bun.file(file).text()).split("\n")[0];
	const opaque = { type: "future_entry", id, parentId: null, timestamp: "0" };
	const bytes = `${header}\n${JSON.stringify(opaque)}\n`;
	await Bun.write(file, bytes);
	const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5000);
	try {
		const session = { sessionManager: manager };
		expect(await readEmbeddedTranscriptTail(session, { unknownEntries: "topology" })).toEqual({
			committed: id,
			held: id,
			unknownEntries: true,
		});
		expect(await readEmbeddedTranscriptTail(session)).toBeUndefined();
		expect(await Bun.file(file).text()).toBe(bytes);
	} finally {
		clock.mockRestore();
	}
});

test("has no tail for excessive blank lines or record counts", async () => {
	const { directory } = await store();
	const sessionId = "bounded-tail";
	const header = { type: "session", version: 5, id: sessionId, timestamp: "0", cwd: directory };
	const blanks = path.join(directory, "bounded-blanks.jsonl");
	await Bun.write(blanks, `${JSON.stringify(header)}\n${"\n".repeat(STRICT_SESSION_MAX_EMPTY_LINES + 1)}`);
	expect(await readEmbeddedTranscriptTail(tailForFile(blanks, sessionId))).toBeUndefined();
	const records = path.join(directory, "bounded-records.jsonl");
	const patch = `${JSON.stringify({ type: "header_patch", patch: { title: "bounded" } })}\n`;
	const atLimit = `${JSON.stringify(header)}\n${patch.repeat(STRICT_SESSION_MAX_RECORDS - 1)}`;
	await Bun.write(records, atLimit);
	expect(await readEmbeddedTranscriptTail(tailForFile(records, sessionId))).toBeDefined();
	await Bun.write(records, atLimit + patch);
	expect(await readEmbeddedTranscriptTail(tailForFile(records, sessionId))).toBeUndefined();
});

test("has no tail when any non-empty line is not valid JSON", async () => {
	const { directory } = await store();
	const sessionId = "damaged-tail";
	const header = { type: "session", version: 5, id: sessionId, timestamp: "0", cwd: directory };
	const first = { type: "message", id: "first", parentId: null, timestamp: "0", message: user("first") };
	const second = { type: "message", id: "second", parentId: "first", timestamp: "0", message: user("second") };
	const lines = [header, first, second].map(record => JSON.stringify(record));
	const cases: Array<{ name: string; content: string }> = [
		{ name: "torn-last-line", content: [lines[0], lines[1], lines[2].slice(0, -1)].join("\n") },
		{ name: "corrupt-middle-line", content: [lines[0], lines[1], "{bad json}", lines[2]].join("\n") },
		{ name: "trailing-junk", content: [lines[0], lines[1], lines[2], "not json"].join("\n") },
		{
			name: "trailing-junk-after-record",
			content: [lines[0], lines[1], `${lines[2]} trailing`].join("\n"),
		},
	];
	for (const { name, content } of cases) {
		const file = path.join(directory, `${name}.jsonl`);
		await Bun.write(file, `${content}\n`);
		const session = {
			sessionManager: {
				getSessionFile: () => file,
				getSessionId: () => sessionId,
				getSessionIdentityGeneration: () => 0,
				lastHeldEntryId: () => null,
			} as unknown as SessionManager,
		};
		expect(await readEmbeddedTranscriptTail(session)).toBeUndefined();
	}
});

test("has no tail to report for a transcript beyond the eager-read cap", async () => {
	const { cwd, destination } = await store();
	const app = SessionManager.create(cwd, destination);
	cleanups.push(() => app.close().catch(() => {}));
	app.appendMessage(user("app turn"));
	await app.ensureOnDisk();
	await app.flush();
	await fs.truncate(app.getSessionFile()!, RESUME_TRANSCRIPT_MAX_BYTES + 1);
	const open = vi.spyOn(fs, "open");
	cleanups.push(async () => open.mockRestore());
	expect(await readEmbeddedTranscriptTail({ sessionManager: app })).toBeUndefined();
	expect(open).not.toHaveBeenCalled();
});

test.skipIf(process.platform === "win32")("has no tail for a FIFO without blocking", async () => {
	const { directory } = await store();
	const fifo = path.join(directory, "pipe.jsonl");
	expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
	const manager = {
		getSessionFile: () => fifo,
		getSessionId: () => "fifo",
		getSessionIdentityGeneration: () => 0,
		lastHeldEntryId: () => null,
	} as unknown as SessionManager;
	expect(await readEmbeddedTranscriptTail({ sessionManager: manager })).toBeUndefined();
});

test("a transcript that grows past the cap after the pre-read stat is refused without reading", async () => {
	const { cwd, destination } = await store();
	const app = SessionManager.create(cwd, destination);
	cleanups.push(() => app.close().catch(() => {}));
	app.appendMessage(user("app turn"));
	await app.ensureOnDisk();
	await app.flush();
	const file = app.getSessionFile()!;
	const counts = { reads: 0, bytes: 0 };
	const realOpen = fs.open;
	const open = vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
		await fs.truncate(file, RESUME_TRANSCRIPT_MAX_BYTES + 1);
		return trackHandleReads(await realOpen(...args), counts);
	});
	cleanups.push(async () => open.mockRestore());
	expect(await readEmbeddedTranscriptTail({ sessionManager: app })).toBeUndefined();
	expect(counts).toEqual({ reads: 0, bytes: 0 });
});

test("a transcript replaced past the cap after the pre-read stat is refused without reading", async () => {
	const { directory } = await store();
	const file = path.join(directory, "target.jsonl");
	await Bun.write(
		file,
		`${JSON.stringify({ type: "session", version: 5, id: "s", timestamp: "0", cwd: directory })}\n`,
	);
	const manager = {
		getSessionFile: () => file,
		getSessionId: () => "s",
		getSessionIdentityGeneration: () => 0,
		lastHeldEntryId: () => null,
	} as unknown as SessionManager;
	const oversized = path.join(directory, "oversized.jsonl");
	await fs.writeFile(oversized, "");
	await fs.truncate(oversized, RESUME_TRANSCRIPT_MAX_BYTES + 1);
	const counts = { reads: 0, bytes: 0 };
	const realOpen = fs.open;
	let replaced = false;
	const open = vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
		if (!replaced) {
			replaced = true;
			await fs.rename(oversized, file);
		}
		return trackHandleReads(await realOpen(...args), counts);
	});
	cleanups.push(async () => open.mockRestore());
	expect(await readEmbeddedTranscriptTail({ sessionManager: manager })).toBeUndefined();
	expect(replaced).toBe(true);
	expect(counts).toEqual({ reads: 0, bytes: 0 });
});

test("a transcript that grows while being read is refused without reading past the checked size", async () => {
	const { cwd, destination } = await store();
	const app = SessionManager.create(cwd, destination);
	cleanups.push(() => app.close().catch(() => {}));
	app.appendMessage(user("app turn"));
	await app.ensureOnDisk();
	await app.flush();
	const file = app.getSessionFile()!;
	const size = (await fs.stat(file)).size;
	const counts = { reads: 0, bytes: 0 };
	let grown = false;
	const realOpen = fs.open;
	const open = vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
		const handle = await realOpen(...args);
		return trackHandleReads(handle, counts, async () => {
			if (grown) return;
			grown = true;
			const append = await realOpen(file, "a");
			try {
				await append.writeFile("x");
			} finally {
				await append.close();
			}
		});
	});
	cleanups.push(async () => open.mockRestore());
	expect(await readEmbeddedTranscriptTail({ sessionManager: app })).toBeUndefined();
	expect(grown).toBe(true);
	expect(counts.bytes).toBe(size);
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

function trackHandleReads(
	handle: fs.FileHandle,
	counts: { reads: number; bytes: number },
	afterRead?: () => Promise<void>,
): fs.FileHandle {
	const realRead = handle.read.bind(handle);
	handle.read = (async (...readArgs: unknown[]) => {
		const result = await (realRead as (...a: unknown[]) => Promise<{ bytesRead: number }>)(...readArgs);
		counts.reads++;
		counts.bytes += result.bytesRead;
		await afterRead?.();
		return result;
	}) as typeof handle.read;
	return handle;
}

test("an unchanged transcript is read once; later checks only stat it", async () => {
	const { cwd, destination } = await store();
	const app = SessionManager.create(cwd, destination);
	cleanups.push(() => app.close());
	const own = app.appendMessage(user("app turn"));
	await app.ensureOnDisk();
	await app.flush();
	const open = vi.spyOn(fs, "open");
	cleanups.push(async () => open.mockRestore());
	for (let index = 0; index < 3; index++)
		expect(await settledTail({ sessionManager: app })).toEqual({ committed: own, held: own });
	expect(open).toHaveBeenCalledTimes(1);

	// The session's own write changes the file, so the next check reads it again.
	const next = app.appendMessage(user("second app turn"));
	await app.flush();
	open.mockClear();
	expect(await settledTail({ sessionManager: app })).toEqual({ committed: next, held: next });
	expect(open).toHaveBeenCalledTimes(1);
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
	const open = vi.spyOn(fs, "open");
	cleanups.push(async () => open.mockRestore());
	expect(await readEmbeddedTranscriptTail({ sessionManager: app })).toEqual({ committed: own, held: own });
	expect(await readEmbeddedTranscriptTail({ sessionManager: app })).toEqual({ committed: own, held: own });
	// A write in that tick could leave every stat field equal, so each check reads the file again.
	expect(open).toHaveBeenCalledTimes(2);
});

test("a pre-read stat does not hide another process's append, even when file times look old", async () => {
	const { cwd, destination } = await store();
	const app = SessionManager.create(cwd, destination);
	cleanups.push(() => app.close());
	const own = app.appendMessage(user("app turn"));
	await app.ensureOnDisk();
	await app.flush();
	const file = app.getSessionFile()!;
	// A filesystem whose clock lags this process (a network share, say) makes every change look settled.
	const now = Date.now();
	const lagging = vi.spyOn(Date, "now").mockReturnValue(now + 60_000);
	cleanups.push(async () => lagging.mockRestore());
	const realOpen = fs.open;
	let foreign: string | undefined;
	let mutating = false;
	const open = vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
		if (!mutating && foreign === undefined) {
			mutating = true;
			try {
				const terminal = await SessionManager.open(file, destination);
				foreign = terminal.appendMessage(user("terminal turn"));
				await terminal.flush();
				await terminal.closeStrict();
			} finally {
				mutating = false;
			}
		}
		return realOpen(...args);
	});
	cleanups.push(async () => open.mockRestore());
	const first = await readEmbeddedTranscriptTail({ sessionManager: app });
	if (foreign === undefined) throw new Error("The other process did not append before the read");
	expect(first).toEqual({ committed: foreign, held: own });
	expect(await readEmbeddedTranscriptTail({ sessionManager: app })).toEqual({ committed: foreign, held: own });
});

test("a same-size rewrite after the pre-read stat is seen even when file times look old", async () => {
	const { cwd, destination } = await store();
	const app = SessionManager.create(cwd, destination);
	cleanups.push(() => app.close().catch(() => {}));
	const own = app.appendMessage(user("app turn"));
	await app.ensureOnDisk();
	await app.flush();
	const file = app.getSessionFile()!;
	const replacement = own.replace(/./, character => (character === "0" ? "1" : "0"));
	// A lagging filesystem clock makes the rewrite look settled, and its size is unchanged.
	const now = Date.now();
	const lagging = vi.spyOn(Date, "now").mockReturnValue(now + 60_000);
	cleanups.push(async () => lagging.mockRestore());
	const realOpen = fs.open;
	let rewritten = false;
	const open = vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
		if (!rewritten) {
			rewritten = true;
			const text = await Bun.file(file).text();
			const handle = await realOpen(file, "r+");
			try {
				await handle.write(text.replaceAll(own, replacement), 0, "utf8");
			} finally {
				await handle.close();
			}
		}
		return realOpen(...args);
	});
	cleanups.push(async () => open.mockRestore());
	expect(await readEmbeddedTranscriptTail({ sessionManager: app })).toEqual({ committed: replacement, held: null });
	expect(rewritten).toBe(true);
});

for (const change of ["append", "same-size rewrite"]) {
	test(`a snapshot followed by a concurrent ${change} at close is not reused`, async () => {
		const { cwd, destination } = await store();
		const app = SessionManager.create(cwd, destination);
		cleanups.push(() => app.close().catch(() => {}));
		const own = app.appendMessage(user("app turn"));
		await app.ensureOnDisk();
		await app.flush();
		const file = app.getSessionFile()!;
		if (change === "same-size rewrite") await fs.utimes(file, 1_700_000_000, 1_700_000_000);
		const before = await fs.stat(file, { bigint: true });
		const lagging = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
		cleanups.push(async () => lagging.mockRestore());
		const realOpen = fs.open;
		let committed: string | undefined;
		const open = vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
			const handle = await realOpen(...args);
			if (args[0] !== file) return handle;
			const close = handle.close.bind(handle);
			open.mockRestore();
			handle.close = async () => {
				await close();
				if (change === "append") {
					const terminal = await SessionManager.open(file, destination);
					committed = terminal.appendMessage(user("terminal turn"));
					await terminal.flush();
					await terminal.closeStrict();
				} else {
					const replacement = own.replace(/./, character => (character === "0" ? "1" : "0"));
					const text = await Bun.file(file).text();
					await fs.writeFile(file, text.replaceAll(own, replacement), { flag: "r+" });
					await fs.utimes(file, 1_700_000_010, 1_700_000_010);
					committed = replacement;
				}
			};
			return handle;
		});
		cleanups.push(async () => open.mockRestore());
		expect(await readEmbeddedTranscriptTail({ sessionManager: app })).toEqual({ committed: own, held: own });
		if (committed === undefined) throw new Error("Expected a peer write when the snapshot closed");
		if (change === "same-size rewrite") {
			const after = await fs.stat(file, { bigint: true });
			expect(after.ino).toBe(before.ino);
			expect(after.size).toBe(before.size);
			expect(after.mtimeNs).not.toBe(before.mtimeNs);
		}
		expect(await readEmbeddedTranscriptTail({ sessionManager: app })).toEqual({
			committed,
			held: change === "append" ? own : null,
		});
	});
}
