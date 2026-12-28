import { afterEach, expect, test, vi } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	createEmbeddedAgentSession,
	deleteEmbeddedFork,
	deleteEmbeddedSession,
	findSessionOwnershipError,
	forkEmbeddedSession,
	isTranscriptBusy,
	SessionOwnershipError,
} from "../src/sdk";
import { ManagedCommittedMutationError } from "../src/session/internal/managed-session-storage";
import { primaryControlSurfaceFor } from "../src/session/primary-control-surface";
import { SessionManager } from "../src/session/session-manager";
import { probeSessionOwners, type SessionOwnerProbe } from "../src/session/session-ownership";
import {
	FileSessionStorage,
	type SessionDerivedTranscriptIdentity,
	type SessionStorageSecurityContext,
} from "../src/session/session-storage";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()?.();
});

/** A persisted managed transcript that no process holds. */
async function transcript() {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-embedding-owner-")));
	cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "project");
	await Promise.all([agentDir, cwd].map(directory => fs.mkdir(directory, { recursive: true })));
	const manager = SessionManager.create(cwd, SessionManager.managedDestination(cwd, agentDir));
	manager.appendMessage({ role: "user", content: [{ type: "text", text: "earlier turn" }], timestamp: 1 });
	await manager.ensureOnDisk();
	await manager.flush();
	const file = manager.getSessionFile();
	const sessionId = manager.getSessionId();
	if (!file) throw new Error("Missing transcript");
	await manager.close();
	// `create` claims its fresh id in the background, so that claim can land just after the close
	// and is released when it does.
	for (let attempt = 0; (await probe(sessionId))?.state !== "free"; attempt++) {
		if (attempt > 200) throw new Error("The writer's claim was never released");
		await Bun.sleep(10);
	}
	return { agentDir, cwd, file, sessionId };
}

const probe = async (sessionId: string): Promise<SessionOwnerProbe | undefined> =>
	(await probeSessionOwners([sessionId])).get(sessionId);

/** Construction is stubbed: it records who holds the session the factory opened, then stops. */
const stop = new Error("stopped after the open");
function recordingCreateSession(sessionId: string, seen: Array<SessionOwnerProbe | undefined>) {
	return async (): Promise<never> => {
		seen.push(await probe(sessionId));
		throw stop;
	};
}

test("an embedding opens a session claimed under the surface it names, and lets it go when the open fails", async () => {
	const { agentDir, cwd, file, sessionId } = await transcript();
	const seen: Array<SessionOwnerProbe | undefined> = [];
	await expect(
		createEmbeddedAgentSession({
			cwd,
			agentDir,
			storage: { managed: true, file },
			owner: { surface: "app" },
			createSession: recordingCreateSession(sessionId, seen),
		}),
	).rejects.toBe(stop);
	expect(seen).toEqual([
		{ state: "held", self: true, holder: expect.objectContaining({ surface: "app", pid: process.pid }) },
	]);
	expect(await probe(sessionId)).toEqual({ state: "free" });
});

test("an embedding's primary control surface reaches the factory that builds the session's endpoint", async () => {
	const { agentDir, cwd, file } = await transcript();
	const surfaces: string[] = [];
	const capture = async (options: object): Promise<never> => {
		surfaces.push(primaryControlSurfaceFor(options));
		throw stop;
	};
	for (const primaryControlSurface of ["cli", undefined] as const)
		await expect(
			createEmbeddedAgentSession({
				cwd,
				agentDir,
				storage: { managed: true, file },
				...(primaryControlSurface ? { primaryControlSurface } : {}),
				createSession: capture,
			}),
		).rejects.toBe(stop);
	// The embedding's own UI controls it first; an embedding that says nothing stays SDK-owned.
	expect(surfaces).toEqual(["cli", "sdk"]);
});

test("without an owner, an embedding claims as an application using the SDK", async () => {
	const { agentDir, cwd, file, sessionId } = await transcript();
	const seen: Array<SessionOwnerProbe | undefined> = [];
	await expect(
		createEmbeddedAgentSession({
			cwd,
			agentDir,
			storage: { managed: true, file },
			createSession: recordingCreateSession(sessionId, seen),
		}),
	).rejects.toBe(stop);
	expect(seen).toEqual([{ state: "held", self: true, holder: expect.objectContaining({ surface: "sdk" }) }]);
});

test("a fork is claimed under the embedding's surface; its source is read in place and never claimed", async () => {
	const { agentDir, cwd, file, sessionId } = await transcript();
	const fork = await forkEmbeddedSession({ file, cwd, agentDir, managed: true, owner: { surface: "app" } });
	cleanups.push(() => fork.close());
	expect(fork.getSessionId()).not.toBe(sessionId);
	expect(await probe(fork.getSessionId())).toEqual({
		state: "held",
		self: true,
		holder: expect.objectContaining({ surface: "app" }),
	});
	expect(await probe(sessionId)).toEqual({ state: "free" });
});

test.each([
	true,
	false,
])("fork cleanup rejects identical replacement bytes and preserves artifacts (managed=%s)", async managed => {
	const { agentDir, cwd, file } = await transcript();
	const fork = await forkEmbeddedSession({
		file,
		cwd,
		...(managed ? { agentDir, managed: true as const } : { directory: cwd }),
	});
	const receipt = fork.getForkPublication();
	await fork.close();
	if (!receipt) throw new Error("Missing fork receipt");
	const contents = await Bun.file(receipt.file).text();
	const artifact = path.join(receipt.file.slice(0, -6), "keep");
	await Bun.write(artifact, "replacement");
	await Bun.write(`${receipt.file}.new`, contents);
	await fs.rename(`${receipt.file}.new`, receipt.file);
	await expect(deleteEmbeddedFork(receipt, { surface: "app" })).rejects.toThrow(
		"Fork transcript changed before cleanup",
	);
	expect(await Bun.file(receipt.file).text()).toBe(contents);
	expect(await Bun.file(artifact).text()).toBe("replacement");
});

test.each([
	true,
	false,
])("unpublished branch never adopts a collision at its reserved path (managed=%s)", async managed => {
	const { agentDir, cwd, file } = await transcript();
	const fork = await forkEmbeddedSession({
		file,
		cwd,
		...(managed ? { agentDir, managed: true as const } : { directory: cwd }),
	});
	cleanups.push(() => fork.close());
	const prepared = await fork.prepareNewSession({ parentSession: fork.getSessionFile() });
	if (!prepared.sessionFile) throw new Error("Missing reservation");
	const occupant = `${JSON.stringify({ type: "session", id: prepared.sessionId, cwd })}\n`;
	await Bun.write(prepared.sessionFile, occupant);
	await expect(fork.ensurePreparedNewSessionOnDisk(prepared)).rejects.toThrow("staged_publish_rejected");
	await fork.discardPreparedNewSession(prepared);
	expect(await Bun.file(prepared.sessionFile).text()).toBe(occupant);
});

test.each([
	true,
	false,
])("pre-commit replacement ends discarded fork ownership instead of retrying close (managed=%s)", async managed => {
	const { agentDir, cwd, file } = await transcript();
	const fork = await forkEmbeddedSession({
		file,
		cwd,
		...(managed ? { agentDir, managed: true as const } : { directory: cwd }),
	});
	const stage = await fork.prepareBranchedSession(fork.getLeafId()!);
	const target = stage.sessionFile!;
	const bytes = await Bun.file(target).text();
	await Bun.write(`${target}.new`, bytes);
	await fs.rename(`${target}.new`, target);
	expect(() => fork.commitPreparedNewSession(stage)).toThrow("fork_transcript_changed");
	await expect(fork.discardPreparedNewSession(stage)).rejects.toThrow("fork_transcript_changed");
	expect((await fork.closeStrict()).kind).toBe("closed");
	expect(await Bun.file(target).text()).toBe(bytes);
});

test("an explicit captured fork adopts the branch writer baseline for session-only model selection", async () => {
	const { cwd, file } = await transcript();
	const fork = await forkEmbeddedSession({ file, cwd, directory: cwd });
	cleanups.push(() => fork.close());
	const predecessor = fork.getSessionFile()!;
	const before = await Bun.file(predecessor).text();
	const branch = await fork.prepareBranchedSession(fork.getLeafId()!);
	fork.commitPreparedNewSession(branch);
	const target = branch.sessionFile!;
	const select = () =>
		fork.stageDefaultModelSelection("fixture/selected", undefined, {
			appendTemporaryModelChange: false,
			appendThinkingLevel: false,
			configuredDefaultChain: ["fixture/selected"],
			preserveGlobalProfile: true,
		});
	expect(fork.promoteDefaultModelSelection(await select())).toEqual({ kind: "promoted" });
	const bytes = await Bun.file(target).text();
	expect(bytes).toContain('"model":"fixture/selected"');
	await Bun.write(`${target}.new`, bytes);
	await fs.rename(`${target}.new`, target);
	await expect(select()).rejects.toThrow("session_transcript_changed_before_repair");
	expect(await Bun.file(target).text()).toBe(bytes);
	expect(await Bun.file(predecessor).text()).toBe(before);
});

test("discard removes only the empty explicit local root created for the branch", async () => {
	const { cwd, file } = await transcript();
	const fork = await forkEmbeddedSession({ file, cwd, directory: cwd });
	cleanups.push(() => fork.close());
	const stage = await fork.prepareBranchedSession(fork.getLeafId()!);
	const root = stage.sessionFile!.slice(0, -6);
	expect(await fs.readdir(root)).toEqual(["local"]);
	await fork.discardPreparedNewSession(stage);
	await expect(fs.stat(root)).rejects.toMatchObject({ code: "ENOENT" });
});

test("an already removed explicit branch root does not block strict close", async () => {
	const { cwd, file } = await transcript();
	const fork = await forkEmbeddedSession({ file, cwd, directory: cwd });
	const stage = await fork.prepareBranchedSession(fork.getLeafId()!);
	const root = stage.sessionFile!.slice(0, -6);
	await fs.rmdir(path.join(root, "local"));
	await fs.rmdir(root);
	await fork.discardPreparedNewSession(stage);
	expect((await fork.closeStrict()).kind).toBe("closed");
});

test("a regular file replacing a prepared local tree is preserved without blocking strict close", async () => {
	const { cwd, file } = await transcript();
	const fork = await forkEmbeddedSession({ file, cwd, directory: cwd });
	const stage = await fork.prepareBranchedSession(fork.getLeafId()!);
	const root = stage.sessionFile!.slice(0, -6);
	await fs.rename(root, `${root}.previous`);
	await Bun.write(root, "replacement");
	await expect(fork.discardPreparedNewSession(stage)).rejects.toThrow(/not_directory|identity_mismatch|reparse_point/);
	expect((await fork.closeStrict()).kind).toBe("closed");
	expect(await Bun.file(root).text()).toBe("replacement");
});

test("unissued explicit first-turn branches release only their own empty tree after close", async () => {
	const { cwd, file } = await transcript();
	const fork = await forkEmbeddedSession({ file, cwd, directory: cwd });
	const stage = await fork.prepareNewSession({ parentSession: fork.getSessionFile() });
	fork.commitPreparedNewSession(stage);
	const root = stage.sessionFile!.slice(0, -6);
	expect(await fs.readdir(root)).toEqual(["local"]);
	expect((await fork.closeStrict()).kind).toBe("closed");
	fork.discardReservedForkArtifacts();
	await expect(fs.stat(root)).rejects.toMatchObject({ code: "ENOENT" });
});

test("managed cancellation removes the exact published fork, not its source", async () => {
	const { agentDir, cwd, file } = await transcript();
	const fork = await forkEmbeddedSession({ file, cwd, agentDir, managed: true });
	const receipt = fork.getForkPublication();
	await fork.close();
	if (!receipt) throw new Error("Missing fork receipt");
	await deleteEmbeddedFork(receipt, { surface: "app" });
	expect(await Bun.file(receipt.file).exists()).toBe(false);
	expect(await Bun.file(file).exists()).toBe(true);
});

test("managed deletion never unlinks a transcript reopened at the deleted path after the claim is released", async () => {
	const { agentDir, cwd, file, sessionId } = await transcript();
	const original = SessionManager.deleteManagedCandidate.bind(SessionManager);
	let replacement: SessionManager | undefined;
	const spy = vi.spyOn(SessionManager, "deleteManagedCandidate").mockImplementation(async (...args) => {
		await original(...args);
		// A concurrent opener reopens the now-missing path and publishes a fresh transcript
		// before deletion cleanup can run.
		replacement = await SessionManager.open(
			file,
			SessionManager.managedDestination(cwd, agentDir),
			undefined,
			"copy-retain",
			"shadow",
			{ surface: "app" },
			"none",
			cwd,
		);
	});
	try {
		await deleteEmbeddedSession(file, {
			managed: true,
			owner: { surface: "app" },
			expectedSessionId: sessionId,
		});
	} finally {
		spy.mockRestore();
	}
	if (!replacement) throw new Error("Expected a reopened transcript");
	const reopened = replacement;
	cleanups.push(() => reopened.close());
	const replacementId = reopened.getSessionId();
	expect(replacementId).not.toBe(sessionId);
	const header = JSON.parse((await fs.readFile(file, "utf8")).split("\n")[0]!) as { id: string };
	expect(header.id).toBe(replacementId);
	reopened.appendMessage({ role: "user", content: [{ type: "text", text: "reopened turn" }], timestamp: 2 });
	await reopened.ensureOnDisk();
	await reopened.flush();
	expect(await fs.readFile(file, "utf8")).toContain("reopened turn");
});

test("managed deletion removes derived spill sidecars without touching unrelated siblings", async () => {
	const { file, sessionId } = await transcript();
	const sidecar = `${file}.spill.capture-test`;
	const index = `${file}.spill.idx`;
	const unrelated = `${file}.unrelated.keep`;
	await Promise.all([
		fs.writeFile(sidecar, "derived capture"),
		fs.writeFile(index, "derived index"),
		fs.writeFile(unrelated, "keep"),
	]);
	await deleteEmbeddedSession(file, {
		managed: true,
		owner: { surface: "app" },
		expectedSessionId: sessionId,
	});
	const exists = (target: string) =>
		fs.stat(target).then(
			() => true,
			() => false,
		);
	expect(await exists(file)).toBe(false);
	expect(await exists(sidecar)).toBe(false);
	expect(await exists(index)).toBe(false);
	expect(await fs.readFile(unrelated, "utf8")).toBe("keep");
});

test("explicit absent-path deletion still removes stale artifacts and sidecars without touching unrelated siblings", async () => {
	const { file, sessionId } = await transcript();
	const artifactsDir = file.slice(0, -6);
	const sidecar = `${file}.spill.capture-stale`;
	const unrelated = `${file}.unrelated.keep`;
	await fs.mkdir(artifactsDir, { recursive: true });
	await Promise.all([
		fs.writeFile(path.join(artifactsDir, "stale.txt"), "stale"),
		fs.writeFile(sidecar, "stale sidecar"),
		fs.writeFile(unrelated, "keep"),
	]);
	await fs.rm(file);
	await deleteEmbeddedSession(file, { expectedSessionId: sessionId, owner: { surface: "app" } });
	const exists = (target: string) =>
		fs.stat(target).then(
			() => true,
			() => false,
		);
	expect(await exists(file)).toBe(false);
	expect(await exists(artifactsDir)).toBe(false);
	expect(await exists(sidecar)).toBe(false);
	expect(await fs.readFile(unrelated, "utf8")).toBe("keep");
});

test("explicit absent-path deletion preserves a transcript republished after the absence check", async () => {
	const { file, sessionId } = await transcript();
	const artifactsDir = file.slice(0, -6);
	const replacement = `${JSON.stringify({ type: "session", id: "republished-session", cwd: "/republished" })}\n`;
	await fs.rm(file);
	const originalExists = FileSessionStorage.prototype.exists;
	const spy = vi.spyOn(FileSessionStorage.prototype, "exists").mockImplementation(async target => {
		const present = await originalExists(target);
		if (target !== file || present) return present;
		// A concurrent opener publishes a fresh transcript and its derived files
		// after deletion observed the path absent, before cleanup runs.
		await Bun.write(file, replacement);
		await fs.mkdir(artifactsDir, { recursive: true });
		await fs.writeFile(path.join(artifactsDir, "republished.txt"), "republished artifact");
		await fs.writeFile(`${file}.spill.capture-republished`, "republished sidecar");
		return false;
	});
	try {
		await deleteEmbeddedSession(file, { expectedSessionId: sessionId, owner: { surface: "app" } });
	} finally {
		spy.mockRestore();
	}
	expect(await Bun.file(file).text()).toBe(replacement);
	expect(await Bun.file(path.join(artifactsDir, "republished.txt")).text()).toBe("republished artifact");
	expect(await Bun.file(`${file}.spill.capture-republished`).text()).toBe("republished sidecar");
});

test("explicit absent-path deletion preserves a transcript republished after a failed header check", async () => {
	const { file, sessionId } = await transcript();
	const artifactsDir = file.slice(0, -6);
	const replacement = `${JSON.stringify({ type: "session", id: "republished-session", cwd: "/republished" })}\n`;
	const originalExists = FileSessionStorage.prototype.exists;
	let checks = 0;
	const spy = vi.spyOn(FileSessionStorage.prototype, "exists").mockImplementation(async target => {
		const present = await originalExists(target);
		if (target !== file) return present;
		if (checks++ === 0) {
			// The transcript disappears before its header can be read.
			await fs.rm(file, { force: true });
			return present;
		}
		await Bun.write(file, replacement);
		await fs.mkdir(artifactsDir, { recursive: true });
		await fs.writeFile(path.join(artifactsDir, "republished.txt"), "republished artifact");
		await fs.writeFile(`${file}.spill.capture-republished`, "republished sidecar");
		return false;
	});
	try {
		await deleteEmbeddedSession(file, { expectedSessionId: sessionId, owner: { surface: "app" } });
	} finally {
		spy.mockRestore();
	}
	expect(await Bun.file(file).text()).toBe(replacement);
	expect(await Bun.file(path.join(artifactsDir, "republished.txt")).text()).toBe("republished artifact");
	expect(await Bun.file(`${file}.spill.capture-republished`).text()).toBe("republished sidecar");
});

test("explicit exact deletion routes a vanished snapshot through locked absent-path cleanup", async () => {
	const { file, sessionId } = await transcript();
	const artifactsDir = file.slice(0, -6);
	const sidecar = `${file}.spill.capture-stale`;
	const unrelated = `${file}.unrelated.keep`;
	await fs.mkdir(artifactsDir, { recursive: true });
	await Promise.all([
		fs.writeFile(path.join(artifactsDir, "stale.txt"), "stale"),
		fs.writeFile(sidecar, "stale sidecar"),
		fs.writeFile(unrelated, "keep"),
	]);
	const originalSnapshot = FileSessionStorage.prototype.readSnapshotSync;
	const snapshotSpy = vi.spyOn(FileSessionStorage.prototype, "readSnapshotSync").mockImplementation(function (
		this: FileSessionStorage,
		target: string,
	) {
		if (target !== file) return originalSnapshot.call(this, target);
		// The transcript disappears after header inspection and before exact cleanup snapshots it.
		rmSync(file, { force: true });
		return originalSnapshot.call(this, target);
	});
	const locks: string[] = [];
	const acquire = FileSessionStorage.prototype.acquireExclusiveLockSync;
	const lockSpy = vi.spyOn(FileSessionStorage.prototype, "acquireExclusiveLockSync").mockImplementation(function (
		this: FileSessionStorage,
		lockPath: string,
		options?: { securityContext?: SessionStorageSecurityContext },
	) {
		locks.push(lockPath);
		return acquire.call(this, lockPath, options);
	});
	try {
		await deleteEmbeddedSession(file, { expectedSessionId: sessionId, owner: { surface: "app" } });
	} finally {
		snapshotSpy.mockRestore();
		lockSpy.mockRestore();
	}
	expect(existsSync(file)).toBe(false);
	expect(existsSync(artifactsDir)).toBe(false);
	expect(existsSync(sidecar)).toBe(false);
	expect(await fs.readFile(unrelated, "utf8")).toBe("keep");
	expect(locks).toHaveLength(1);
	expect(locks[0]).toMatch(/gjc-[a-f0-9]{64}\.append-lock$/);
});

test("explicit exact deletion preserves a transcript republished after snapshot ENOENT", async () => {
	const { file, sessionId } = await transcript();
	const artifactsDir = file.slice(0, -6);
	const replacement = `${JSON.stringify({ type: "session", id: "republished-session", cwd: "/republished" })}\n`;
	const originalSnapshot = FileSessionStorage.prototype.readSnapshotSync;
	const snapshotSpy = vi.spyOn(FileSessionStorage.prototype, "readSnapshotSync").mockImplementation(function (
		this: FileSessionStorage,
		target: string,
	) {
		if (target !== file) return originalSnapshot.call(this, target);
		rmSync(file, { force: true });
		try {
			return originalSnapshot.call(this, target);
		} catch (error) {
			mkdirSync(artifactsDir, { recursive: true });
			writeFileSync(path.join(artifactsDir, "republished.txt"), "republished artifact");
			writeFileSync(`${file}.spill.capture-republished`, "republished sidecar");
			writeFileSync(file, replacement);
			throw error;
		}
	});
	try {
		await deleteEmbeddedSession(file, { expectedSessionId: sessionId, owner: { surface: "app" } });
	} finally {
		snapshotSpy.mockRestore();
	}
	expect(await Bun.file(file).text()).toBe(replacement);
	expect(await Bun.file(path.join(artifactsDir, "republished.txt")).text()).toBe("republished artifact");
	expect(await Bun.file(`${file}.spill.capture-republished`).text()).toBe("republished sidecar");
});

test("explicit exact deletion cleans only spills captured before unlinking the transcript", async () => {
	const { file, sessionId } = await transcript();
	const original = `${file}.spill.capture-original`;
	const successor = `${file}.spill.capture-successor`;
	const unrelated = `${file}.unrelated.keep`;
	await Promise.all([fs.writeFile(original, "original sidecar"), fs.writeFile(unrelated, "keep")]);
	const locks: string[] = [];
	let activeLocks = 0;
	const acquire = FileSessionStorage.prototype.acquireExclusiveLockSync;
	const lockSpy = vi.spyOn(FileSessionStorage.prototype, "acquireExclusiveLockSync").mockImplementation(function (
		this: FileSessionStorage,
		lockPath: string,
		options?: { securityContext?: SessionStorageSecurityContext },
	) {
		locks.push(lockPath);
		const lock = acquire.call(this, lockPath, options);
		if (!lock) return lock;
		activeLocks++;
		return {
			releaseSync() {
				activeLocks--;
				lock.releaseSync();
			},
		};
	});
	const originalCapture = FileSessionStorage.prototype.captureSessionDerivedArtifacts;
	let captured = false;
	let capturedUnderLock = false;
	const captureSpy = vi
		.spyOn(FileSessionStorage.prototype, "captureSessionDerivedArtifacts")
		.mockImplementation(async function (
			this: FileSessionStorage,
			transcriptPath: string,
			expectedIdentity?: SessionDerivedTranscriptIdentity,
		) {
			const authorization = await originalCapture.call(this, transcriptPath, expectedIdentity);
			if (transcriptPath === file) {
				captured = true;
				capturedUnderLock = activeLocks === 1;
				// A concurrent writer publishes a fresh spill generation after capture.
				await fs.writeFile(successor, "successor sidecar");
			}
			return authorization;
		});
	try {
		await deleteEmbeddedSession(file, { expectedSessionId: sessionId, owner: { surface: "app" } });
	} finally {
		captureSpy.mockRestore();
		lockSpy.mockRestore();
	}
	expect(captured).toBe(true);
	expect(capturedUnderLock).toBe(true);
	expect(locks).toHaveLength(1);
	expect(locks[0]).toMatch(/gjc-[a-f0-9]{64}\.append-lock$/);
	expect(existsSync(file)).toBe(false);
	expect(existsSync(original)).toBe(false);
	expect(await fs.readFile(successor, "utf8")).toBe("successor sidecar");
	expect(await fs.readFile(unrelated, "utf8")).toBe("keep");
});

test("explicit exact deletion preserves a spill replaced after its generation was captured", async () => {
	const { file, sessionId } = await transcript();
	const sidecar = `${file}.spill.capture-original`;
	await fs.writeFile(sidecar, "original sidecar");
	const originalCapture = FileSessionStorage.prototype.captureSessionDerivedArtifacts;
	const captureSpy = vi
		.spyOn(FileSessionStorage.prototype, "captureSessionDerivedArtifacts")
		.mockImplementation(async function (
			this: FileSessionStorage,
			transcriptPath: string,
			expectedIdentity?: SessionDerivedTranscriptIdentity,
		) {
			const authorization = await originalCapture.call(this, transcriptPath, expectedIdentity);
			if (transcriptPath === file) {
				await fs.writeFile(`${sidecar}.replacement`, "replacement sidecar");
				await fs.rename(`${sidecar}.replacement`, sidecar);
			}
			return authorization;
		});
	try {
		await expect(
			deleteEmbeddedSession(file, { expectedSessionId: sessionId, owner: { surface: "app" } }),
		).rejects.toThrow("Derived artifact identity_mismatch");
	} finally {
		captureSpy.mockRestore();
	}
	expect(await fs.readFile(sidecar, "utf8")).toBe("replacement sidecar");
});

test("absent-path artifact cleanup and managed fresh publication serialize on the canonical path lock", async () => {
	const { agentDir, cwd, file } = await transcript();
	const artifactsDir = file.slice(0, -6);
	await fs.mkdir(artifactsDir, { recursive: true });
	await fs.writeFile(path.join(artifactsDir, "stale.txt"), "stale");
	await fs.rm(file);
	const cleanupStorage = new FileSessionStorage();
	const locks: string[] = [];
	const acquire = cleanupStorage.acquireExclusiveLockSync!.bind(cleanupStorage);
	const cleanupSpy = vi.spyOn(cleanupStorage, "acquireExclusiveLockSync").mockImplementation((lockPath, options) => {
		locks.push(lockPath);
		return acquire(lockPath, options);
	});
	try {
		await cleanupStorage.deleteSessionArtifacts(file);
	} finally {
		cleanupSpy.mockRestore();
	}
	expect(locks).toHaveLength(1);
	expect(locks[0]).toMatch(/gjc-[a-f0-9]{64}\.append-lock$/);
	expect(
		await fs.stat(artifactsDir).then(
			() => true,
			() => false,
		),
	).toBe(false);
	const publicationStorage = new FileSessionStorage();
	const publicationLocks: string[] = [];
	const publicationAcquire = publicationStorage.acquireExclusiveLockSync!.bind(publicationStorage);
	const publicationSpy = vi
		.spyOn(publicationStorage, "acquireExclusiveLockSync")
		.mockImplementation((lockPath, options) => {
			publicationLocks.push(lockPath);
			return publicationAcquire(lockPath, options);
		});
	try {
		const reopened = await SessionManager.open(
			file,
			SessionManager.managedDestination(cwd, agentDir),
			publicationStorage,
			"copy-retain",
			"shadow",
			{ surface: "app" },
			"none",
			cwd,
		);
		cleanups.push(() => reopened.close());
	} finally {
		publicationSpy.mockRestore();
	}
	expect(publicationLocks).toContain(locks[0]);
});

test("managed rewrite holds the absent-path cleanup lock across republication of a lost transcript", async () => {
	const { agentDir, cwd, file } = await transcript();
	const storage = new FileSessionStorage();
	const manager = await SessionManager.open(
		file,
		SessionManager.managedDestination(cwd, agentDir),
		storage,
		"copy-retain",
		"shadow",
		{ surface: "app" },
		"none",
		cwd,
	);
	cleanups.push(() => manager.close());
	await fs.rm(file);
	const cleanup = new FileSessionStorage();
	const cleanupSpy = vi.spyOn(cleanup, "acquireExclusiveLockSync");
	let cleanupPath: string | undefined;
	try {
		await cleanup.deleteSessionArtifacts(file);
		cleanupPath = cleanupSpy.mock.calls[0]?.[0];
	} finally {
		cleanupSpy.mockRestore();
	}
	expect(cleanupPath).toMatch(/gjc-[a-f0-9]{64}\.append-lock$/);
	const acquire = storage.acquireExclusiveLockSync.bind(storage);
	const present: boolean[] = [];
	const spy = vi.spyOn(storage, "acquireExclusiveLockSync").mockImplementation((lockPath, options) => {
		const lock = acquire(lockPath, options);
		if (!lock || lockPath !== cleanupPath) return lock;
		present.push(existsSync(file));
		return {
			releaseSync() {
				present.push(existsSync(file));
				lock.releaseSync();
			},
		};
	});
	try {
		await manager.rewriteEntries();
	} finally {
		spy.mockRestore();
	}
	expect(present).toEqual([false, true]);
	expect(await fs.readFile(file, "utf8")).toContain("earlier turn");
});

test("isTranscriptBusy finds a busy refusal itself or purely re-raised, never behind a failure of its own", () => {
	const busy = new Error("transcript_busy");
	expect(isTranscriptBusy(busy)).toBe(true);
	expect(isTranscriptBusy(new Error("managed_replace_failed:destination_busy"))).toBe(true);
	// A wrapper that only re-raises it (as a failed append's persistence error does) is the refusal.
	expect(isTranscriptBusy(new Error("transcript_busy", { cause: busy }))).toBe(true);
	expect(isTranscriptBusy(reraisedDeep(busy, 5))).toBe(true);
	// A wrapper with its own failure is that failure: undoing the write lost the session's order.
	expect(isTranscriptBusy(new Error("Session append rollback lost resident ordering.", { cause: busy }))).toBe(false);
	// A tool-output prune whose rollback also failed: the live context no longer matches the transcript.
	expect(isTranscriptBusy(new AggregateError([busy, new Error("rollback failed")]))).toBe(false);
	// A write that may have landed is not a refusal to retry.
	expect(isTranscriptBusy(new ManagedCommittedMutationError("append", busy))).toBe(false);
	expect(isTranscriptBusy(new Error("managed_append_identity_mismatch"))).toBe(false);
});

test("findSessionOwnershipError finds a failed ownership check itself or purely re-raised", () => {
	const failed = new SessionOwnershipError("owners_directory_unsafe");
	expect(findSessionOwnershipError(failed)).toBe(failed);
	expect(findSessionOwnershipError(reraisedDeep(failed, 5))).toBe(failed);
	expect(findSessionOwnershipError(new Error("owners_directory_unsafe", { cause: failed }))).toBe(failed);
	expect(findSessionOwnershipError(new Error("Prompt failed"))).toBeUndefined();
	// Behind a failure of its own, or beside another failure, it is not the whole story.
	expect(findSessionOwnershipError(new Error("rollback failed", { cause: failed }))).toBeUndefined();
	expect(
		findSessionOwnershipError(new AggregateError([new Error("prune failed"), failed], "prune and rollback failed")),
	).toBeUndefined();
	expect(findSessionOwnershipError(new ManagedCommittedMutationError("append", failed))).toBeUndefined();
	expect(findSessionOwnershipError(new Error("prompt failed", { cause: uncertain() }))).toBeUndefined();
	// A failed cleanup beside it, even when the aggregate re-uses the refusal's message and cause.
	expect(
		findSessionOwnershipError(
			new AggregateError([failed, new Error("cleanup failed")], failed.message, { cause: failed }),
		),
	).toBeUndefined();
});

/** A write whose outcome is uncertain: the store found the transcript changed after writing. */
function uncertain(): ManagedCommittedMutationError {
	return new ManagedCommittedMutationError("append", new Error("identity_changed_after_write"));
}

/** `error` re-raised `depth` times, each wrapper keeping its message and naming the next as its `cause`. */
function reraisedDeep(error: Error, depth: number): Error {
	let outer = error;
	for (let level = 0; level < depth; level++) outer = new Error(error.message, { cause: outer });
	return outer;
}
