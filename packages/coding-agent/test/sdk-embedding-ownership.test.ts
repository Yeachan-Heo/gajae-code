import { afterEach, expect, test, vi } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getTrustedHomeDir } from "@gajae-code/utils";
import {
	deleteEmbeddedSession,
	readEmbeddedSessionMetadata,
	resumeMissingExplicitSessionDeletion,
	resumeMissingManagedSessionDeletion,
} from "../src/sdk";
import { CURRENT_SESSION_VERSION } from "../src/sdk/session-readonly/format";
import {
	bindManagedCandidateDigest,
	listManagedCandidates,
	resolveManagedScope,
	stableOperationName,
} from "../src/sdk/session-readonly/scope";
import { ArtifactManager } from "../src/session/artifacts";
import { prepareManagedSessionScopeForWrite } from "../src/session/internal/managed-session-scope";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";
import * as appendLocks from "../src/session/internal/windows-append-locks";
import { SessionManager } from "../src/session/session-manager";
import { probeSessionOwners, type SessionOwnerProbe } from "../src/session/session-ownership";
import {
	FileSessionStorage,
	prepareRuntimeLockDirectory,
	SessionDeleteVerificationError,
	type SessionDerivedTranscriptIdentity,
	type SessionStorageFileIdentity,
	type SessionStorageSecurityContext,
} from "../src/session/session-storage";

const MKFIFO = process.platform === "win32" ? null : Bun.which("mkfifo");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()?.();
});

const exists = (target: string) =>
	fs.stat(target).then(
		() => true,
		() => false,
	);

async function transcriptIdentity(file: string): Promise<SessionStorageFileIdentity> {
	const [stat, bytes] = await Promise.all([fs.stat(file, { bigint: true }), fs.readFile(file)]);
	return {
		dev: stat.dev,
		ino: stat.ino,
		mtimeNs: stat.mtimeNs,
		size: Number(stat.size),
		sha256: createHash("sha256").update(bytes).digest("hex"),
	};
}

const republishedTranscript = `${JSON.stringify({ type: "session", id: "republished-session", cwd: "/republished" })}\n`;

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

async function writeRepublished(file: string, artifactsDir: string) {
	await Bun.write(file, republishedTranscript);
	await fs.mkdir(artifactsDir, { recursive: true });
	await fs.writeFile(path.join(artifactsDir, "republished.txt"), "republished artifact");
	await fs.writeFile(`${file}.spill.capture-republished`, "republished sidecar");
}

async function expectRepublished(file: string, artifactsDir: string) {
	expect(await Bun.file(file).text()).toBe(republishedTranscript);
	expect(await Bun.file(path.join(artifactsDir, "republished.txt")).text()).toBe("republished artifact");
	expect(await Bun.file(`${file}.spill.capture-republished`).text()).toBe("republished sidecar");
}

const openManaged = (file: string, cwd: string, agentDir: string, storage?: FileSessionStorage) =>
	SessionManager.open(
		file,
		SessionManager.managedDestination(cwd, agentDir),
		storage,
		"copy-retain",
		"shadow",
		{ surface: "app" },
		"none",
		cwd,
	);

function crashManagedDeletionAfterTranscriptUnlink(
	file: string,
	sessionId: string,
	afterSpills = false,
	beforeTranscript = false,
	home = getTrustedHomeDir(),
) {
	const storageUrl = new URL("../src/session/session-storage.ts", import.meta.url).href;
	const sdkUrl = new URL("../src/sdk/index.ts", import.meta.url).href;
	const script = `
import { FileSessionStorage } from ${JSON.stringify(storageUrl)};
import { deleteEmbeddedSession } from ${JSON.stringify(sdkUrl)};
(async () => {
	// Leave a genuinely abandoned, expired managed lease without waiting a minute.
	const now = Date.now;
	Date.now = () => now() - 120_000;
	const method = ${JSON.stringify(afterSpills ? "deleteSessionDerivedArtifacts" : "deleteSessionVerified")};
	const original = FileSessionStorage.prototype[method];
	FileSessionStorage.prototype[method] = async function (...args) {
		if(${JSON.stringify(beforeTranscript)}) process.exit(86);
		const result = await original.apply(this, args);
		if (result?.kind === ${JSON.stringify(afterSpills ? "cleaned" : "deleted")}) {
			if(args[0].plannedTranscriptPath) process.stdout.write(args[0].plannedTranscriptPath);
			process.exit(86);
		}
		return result;
	};
	await deleteEmbeddedSession(${JSON.stringify(file)}, {
		managed: true,
		owner: { surface: "app" },
		expectedSessionId: ${JSON.stringify(sessionId)},
	});
	process.exit(2);
})().catch(error => {
	process.stderr.write(String(error));
	process.exit(1);
});
`;
	return Bun.spawnSync({
		cmd: [process.execPath, "-e", script],
		env: { ...process.env, HOME: home, USERPROFILE: home },
		cwd: path.join(import.meta.dir, ".."),
		stdout: "pipe",
		stderr: "pipe",
	});
}

function crashManagedDeletionAtTranscriptExchange(file: string, sessionId: string, afterExchange: boolean) {
	const storageUrl = new URL("../src/session/session-storage.ts", import.meta.url).href;
	const sdkUrl = new URL("../src/sdk/index.ts", import.meta.url).href;
	const script = `
import { renameSync } from "node:fs";
import { FileSessionStorage } from ${JSON.stringify(storageUrl)};
import { deleteEmbeddedSession } from ${JSON.stringify(sdkUrl)};
(async () => {
	const now = Date.now;
	Date.now = () => now() - 120_000;
	const original = FileSessionStorage.prototype.deleteSessionVerified;
	FileSessionStorage.prototype.deleteSessionVerified = async function (target, ...rest) {
		if (!target?.plannedTranscriptPath) return original.call(this, target, ...rest);
		if(${JSON.stringify(afterExchange)}) renameSync(target.transcriptPath, target.plannedTranscriptPath);
		process.exit(86);
	};
	await deleteEmbeddedSession(${JSON.stringify(file)}, {
		managed: true,
		owner: { surface: "app" },
		expectedSessionId: ${JSON.stringify(sessionId)},
	});
	process.exit(2);
})().catch(error => {
	process.stderr.write(String(error));
	process.exit(1);
});
`;
	return Bun.spawnSync({
		cmd: [process.execPath, "-e", script],
		env: { ...process.env, HOME: getTrustedHomeDir(), USERPROFILE: getTrustedHomeDir() },
		cwd: path.join(import.meta.dir, ".."),
		stdout: "pipe",
		stderr: "pipe",
	});
}

async function recoverManagedScope(file: string, cwd: string, agentDir: string) {
	const resolved = resolveManagedScope({
		cwd,
		agentDir,
		sessionsRoot: path.resolve(file, "../.."),
	});
	if (resolved.kind !== "resolved") throw new Error(resolved.message);
	return {
		scope: resolved.scope,
		result: await prepareManagedSessionScopeForWrite(resolved.scope),
	};
}

function tombstoneNames(scope: { readonly directoryPath: string }): string[] {
	return readdirSync(path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones"));
}

function spyPathLocks(locks: string[]) {
	let active = 0;
	const acquire = FileSessionStorage.prototype.acquireExclusiveLockSync;
	const spy = vi.spyOn(FileSessionStorage.prototype, "acquireExclusiveLockSync").mockImplementation(function (
		this: FileSessionStorage,
		lockPath: string,
		options?: { securityContext?: SessionStorageSecurityContext },
	) {
		locks.push(lockPath);
		const lock = acquire.call(this, lockPath, options);
		if (!lock) return lock;
		active++;
		return {
			releaseSync() {
				active--;
				lock.releaseSync();
			},
		};
	});
	return { active: () => active, spy };
}

test.each([
	true,
	undefined,
] as const)("a mismatched catalog id preserves the transcript and artifacts (managed=%s)", async managed => {
	const { file } = await transcript();
	const bytes = await Bun.file(file).text();
	const artifact = path.join(file.slice(0, -6), "keep.txt");
	await Bun.write(artifact, "keep");
	await expect(deleteEmbeddedSession(file, { managed, expectedSessionId: "wrong-id" })).rejects.toThrow(
		"does not match authorization",
	);
	expect(await Bun.file(file).text()).toBe(bytes);
	expect(await Bun.file(artifact).text()).toBe("keep");
});

test.each([
	true,
	undefined,
] as const)("expected identity refuses a same-ID append and current evidence permits deletion (managed=%s)", async managed => {
	const { file, sessionId } = await transcript();
	const artifactsDir = file.slice(0, -6);
	const artifact = path.join(artifactsDir, "keep.txt");
	const sidecar = `${file}.spill.capture-stale`;
	await fs.mkdir(artifactsDir, { recursive: true });
	await Promise.all([fs.writeFile(artifact, "keep"), fs.writeFile(sidecar, "keep sidecar")]);
	const originalIdentity = await transcriptIdentity(file);
	const appended = `${JSON.stringify({
		type: "message",
		id: "appended-turn",
		message: { role: "user", content: "later turn", timestamp: 2 },
	})}\n`;
	await fs.appendFile(file, appended);
	const changedBytes = await fs.readFile(file);
	expect(JSON.parse(changedBytes.toString("utf8").split("\n", 1)[0]!).id).toBe(sessionId);
	await expect(
		deleteEmbeddedSession(file, {
			managed,
			expectedSessionId: sessionId,
			expectedIdentity: originalIdentity,
		}),
	).rejects.toMatchObject({ kind: "identity" });
	expect((await fs.readFile(file)).equals(changedBytes)).toBe(true);
	expect(await fs.readFile(artifact, "utf8")).toBe("keep");
	expect(await fs.readFile(sidecar, "utf8")).toBe("keep sidecar");
	const currentIdentity = await transcriptIdentity(file);
	expect(currentIdentity.sha256).not.toBe(originalIdentity.sha256);
	await deleteEmbeddedSession(file, {
		managed,
		expectedSessionId: sessionId,
		expectedIdentity: currentIdentity,
	});
	expect(await exists(file)).toBe(false);
	expect(await exists(artifactsDir)).toBe(false);
	expect(await exists(sidecar)).toBe(false);
});

test.each([
	false,
	true,
])("managed cleanup does not adopt a staged payload added after capture (existing=%s)", async existing => {
	const { file, sessionId } = await transcript();
	const tree = file.slice(0, -6);
	if (existing) await Bun.write(path.join(tree, "original.txt"), "old");
	const payload = path.join(tree, ".staging", "successor", "payload.txt");
	const capture = FileSessionStorage.prototype.captureSessionDerivedArtifacts;
	using _capture = vi
		.spyOn(FileSessionStorage.prototype, "captureSessionDerivedArtifacts")
		.mockImplementation(async function (this: FileSessionStorage, ...args: Parameters<typeof capture>) {
			const approval = await capture.apply(this, args);
			await Bun.write(payload, "new");
			return approval;
		});
	const before = await Bun.file(file).text();
	await expect(deleteEmbeddedSession(file, { expectedSessionId: sessionId, managed: true })).rejects.toMatchObject({
		kind: "identity",
	});
	expect(await Bun.file(file).text()).toBe(before);
	expect(await Bun.file(payload).text()).toBe("new");
});

test("managed deletion never unlinks a transcript reopened at the deleted path after the claim is released", async () => {
	const { agentDir, cwd, file, sessionId } = await transcript();
	const original = SessionManager.deleteManagedCandidate.bind(SessionManager);
	let replacement: SessionManager | undefined;
	const spy = vi.spyOn(SessionManager, "deleteManagedCandidate").mockImplementation(async (...args) => {
		await original(...args);
		// A concurrent opener reopens the now-missing path and publishes a fresh transcript
		// before deletion cleanup can run.
		replacement = await openManaged(file, cwd, agentDir);
	});
	try {
		await deleteEmbeddedSession(file, { managed: true, owner: { surface: "app" }, expectedSessionId: sessionId });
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

test("a completed managed deletion cannot consume a lifecycle successor with the same path and ID", async () => {
	const { agentDir, cwd, file, sessionId } = await transcript();
	const remove = () => deleteEmbeddedSession(file, { managed: true, expectedSessionId: sessionId });
	await remove();
	const script = `
import { SessionManager } from ${JSON.stringify(new URL("../src/session/session-manager.ts", import.meta.url).href)};
const cwd = ${JSON.stringify(cwd)};
const manager = await SessionManager.open(${JSON.stringify(file)}, SessionManager.managedDestination(cwd, ${JSON.stringify(agentDir)}));
try {
	if (manager.getSessionId() !== process.env.GJC_SESSION_ID) throw new Error("Expected lifecycle ID");
	manager.appendMessage({ role: "user", content: "successor generation", timestamp: 2 });
	await manager.flush();
} finally {
	await manager.close();
}`;
	const child = Bun.spawnSync({
		cmd: [process.execPath, "-e", script],
		env: {
			...process.env,
			HOME: getTrustedHomeDir(),
			USERPROFILE: getTrustedHomeDir(),
			GJC_LIFECYCLE_REQUEST_ID: "reopen",
			GJC_SESSION_ID: sessionId,
		},
		cwd: path.join(import.meta.dir, ".."),
		stdout: "pipe",
		stderr: "pipe",
	});
	expect(child.exitCode, child.stderr.toString()).toBe(0);
	const successor = await Bun.file(file).text();
	expect(successor).toContain("successor generation");
	const payload = path.join(file.slice(0, -6), "next");
	const spill = `${file}.spill.capture-next`;
	await Bun.write(payload, "new artifact");
	await Bun.write(spill, "new spill");
	await expect(remove()).rejects.toThrow("Managed transcript path is occupied after retirement");
	expect(await Bun.file(file).text()).toBe(successor);
	expect(await Bun.file(payload).text()).toBe("new artifact");
	expect(await Bun.file(spill).text()).toBe("new spill");
}, 30_000);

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
	await deleteEmbeddedSession(file, { managed: true, owner: { surface: "app" }, expectedSessionId: sessionId });
	expect(await exists(file)).toBe(false);
	expect(await exists(sidecar)).toBe(false);
	expect(await exists(index)).toBe(false);
	expect(await fs.readFile(unrelated, "utf8")).toBe("keep");
});

test.each([
	["Session", "session"],
	// Final sigma and ordinary sigma stay distinct under JS lowercase.
	["Ος", "οσ"],
])("managed deletion recognizes a live Windows ordinal spill alias (%s, %s)", async (owner, spelling) => {
	const { file: original, sessionId } = await transcript();
	const directory = path.dirname(original);
	const file = path.join(directory, `${owner}.jsonl`);
	await fs.rename(original, file);
	const listed = path.join(directory, `${spelling}.jsonl.spill.capture-alias`);
	const requested = `${file}.spill.capture-alias`;
	await Bun.write(listed, "listed");
	const alias = await exists(requested);
	if (!alias) await Bun.write(requested, "owned");
	const remove = () => deleteEmbeddedSession(file, { expectedSessionId: sessionId, managed: true });
	await remove();
	expect(await exists(file)).toBe(false);
	if (!alias) expect(await exists(requested)).toBe(false);
	if (process.platform === "win32" && alias) expect(await exists(listed)).toBe(false);
	else expect(await Bun.file(listed).text()).toBe("listed");
	await Bun.write(listed, "successor");
	await remove();
	expect(await Bun.file(listed).text()).toBe("successor");
});

test.each([false, true])("rejects a dangling transcript link without cleaning siblings (managed=%s)", async managed => {
	const { file, sessionId } = await transcript();
	await fs.unlink(file);
	await fs.symlink(`${file}.missing`, file, "file");
	const spill = `${file}.spill.still-owned`;
	await fs.writeFile(spill, "preserve");
	await expect(
		deleteEmbeddedSession(file, { expectedSessionId: sessionId, managed: managed ? true : undefined }),
	).rejects.toThrow("regular file");
	expect((await fs.lstat(file)).isSymbolicLink()).toBe(true);
	expect(await fs.readFile(spill, "utf8")).toBe("preserve");
});

test("managed replay accepts canonical retained evidence without granting replacement cleanup", async () => {
	const { agentDir, cwd, file, sessionId } = await transcript();
	const spill = `${file}.spill.capture-original`;
	await fs.writeFile(spill, "original");
	const crashed = crashManagedDeletionAfterTranscriptUnlink(file, sessionId);
	expect(crashed.exitCode, crashed.stderr.toString()).toBe(86);
	const cleanup = vi.spyOn(FileSessionStorage.prototype, "deleteSessionDerivedArtifacts");
	try {
		cleanup.mockImplementationOnce(async (_, authorization) => ({
			kind: "pending" as const,
			spillPath: spill,
			plannedQuarantinePath: authorization.spillFiles[0]!.plannedQuarantinePath,
			retainedUnknownPath: spill,
			error: new SessionDeleteVerificationError("identity", "retained successor"),
		}));
		const first = await recoverManagedScope(file, cwd, agentDir);
		expect(first.result.kind).toBe("error");
		const replay = await recoverManagedScope(file, cwd, agentDir);
		expect(replay.result.kind).toBe("error");
		expect(cleanup).toHaveBeenCalledTimes(2);
		expect(cleanup.mock.calls[1]?.[2]?.retainedUnknownPath).toBe(spill);
		expect(await fs.readFile(spill, "utf8")).toBe("original");
	} finally {
		cleanup.mockRestore();
	}
}, 30_000);

test("absence-only replay refuses a same-ID transcript and unapproved payload without a tombstone", async () => {
	const { file, sessionId } = await transcript();
	const bytes = await Bun.file(file).text();
	const spill = `${file}.spill.capture-later`;
	await fs.unlink(file);
	await fs.writeFile(spill, "unapproved");
	const resume = () => resumeMissingManagedSessionDeletion(file, sessionId);
	await expect(resume()).rejects.toMatchObject({ kind: "artifacts" });
	await fs.writeFile(file, bytes);
	await expect(resume()).rejects.toMatchObject({ kind: "identity" });
	expect(await Bun.file(file).text()).toBe(bytes);
	expect(await Bun.file(spill).text()).toBe("unapproved");
	await fs.unlink(file);
	await fs.unlink(spill);
	await expect(resume()).resolves.toBeUndefined();
});

test.each([
	"delete",
	"absence-only",
] as const)("SDK retries a managed spill journal without needing a separate scope open (%s)", async mode => {
	const { file, sessionId } = await transcript();
	const retry = (expectedSessionId: string) =>
		mode === "absence-only"
			? resumeMissingManagedSessionDeletion(file, expectedSessionId)
			: deleteEmbeddedSession(file, { managed: true, expectedSessionId });
	const spill = `${file}.spill.capture-original`;
	await fs.writeFile(spill, "original");
	const child = crashManagedDeletionAfterTranscriptUnlink(file, sessionId);
	expect(child.exitCode, child.stderr.toString()).toBe(86);
	await expect(retry("another-session")).rejects.toMatchObject({
		kind: "artifacts",
		message: "Managed session cleanup is pending",
	});
	expect(await fs.readFile(spill, "utf8")).toBe("original");
	await retry(sessionId);
	expect(await exists(spill)).toBe(false);
	await fs.writeFile(spill, "replacement");
	await retry(sessionId);
	expect(await fs.readFile(spill, "utf8")).toBe("replacement");
}, 30000);

test.each([
	false,
	true,
])("SDK resumes the same managed tombstone before transcript removal (spill=%s)", async hasSpill => {
	const { file, sessionId } = await transcript();
	const spill = `${file}.spill.capture-first`;
	if (hasSpill) await fs.writeFile(spill, "first");
	const child = crashManagedDeletionAfterTranscriptUnlink(file, sessionId, false, true);
	expect(child.exitCode, child.stderr.toString()).toBe(86);
	expect(await exists(file)).toBe(true);
	await fs.writeFile(`${file}.spill.capture-new`, "keep");
	await deleteEmbeddedSession(file, { managed: true, expectedSessionId: sessionId });
	expect(await exists(file)).toBe(false);
	expect(await exists(spill)).toBe(false);
	expect(await fs.readFile(`${file}.spill.capture-new`, "utf8")).toBe("keep");
}, 30000);

test("an interrupted managed deletion refuses a different expected identity", async () => {
	const { file, sessionId } = await transcript();
	const child = crashManagedDeletionAfterTranscriptUnlink(file, sessionId, false, true);
	expect(child.exitCode, child.stderr.toString()).toBe(86);
	expect(await exists(file)).toBe(true);
	const wrong = { ...(await transcriptIdentity(file)), sha256: "0".repeat(64) };
	await expect(
		deleteEmbeddedSession(file, { managed: true, expectedSessionId: sessionId, expectedIdentity: wrong }),
	).rejects.toThrow();
	expect(await exists(file)).toBe(true);
}, 30000);

test("an interrupted managed deletion resumes with the matching expected identity", async () => {
	const { file, sessionId } = await transcript();
	const child = crashManagedDeletionAfterTranscriptUnlink(file, sessionId, false, true);
	expect(child.exitCode, child.stderr.toString()).toBe(86);
	const expectedIdentity = await transcriptIdentity(file);
	await deleteEmbeddedSession(file, { managed: true, expectedSessionId: sessionId, expectedIdentity });
	expect(await exists(file)).toBe(false);
}, 30000);

test("a displaced managed transcript cannot be certified by absence", async () => {
	const { file, sessionId } = await transcript();
	const original = await fs.readFile(file, "utf8");
	const spill = `${file}.spill.capture-first`;
	await fs.writeFile(spill, "keep");
	const child = crashManagedDeletionAfterTranscriptUnlink(file, sessionId, false, true);
	expect(child.exitCode, child.stderr.toString()).toBe(86);
	await fs.rename(file, `${file}.moved`);
	await expect(deleteEmbeddedSession(file, { managed: true, expectedSessionId: sessionId })).rejects.toThrow();
	expect(await fs.readFile(`${file}.moved`, "utf8")).toBe(original);
	expect(await fs.readFile(spill, "utf8")).toBe("keep");
}, 30000);

test("an unrelated empty quarantine cannot prove managed transcript deletion", async () => {
	const { file, sessionId } = await transcript();
	const spill = `${file}.spill.capture-first`;
	await fs.writeFile(spill, "keep");
	const child = crashManagedDeletionAfterTranscriptUnlink(file, sessionId);
	expect(child.exitCode, child.stderr.toString()).toBe(86);
	const quarantine = child.stdout.toString();
	expect(path.dirname(quarantine)).toBe(path.dirname(file));
	if (await exists(quarantine)) await fs.rename(quarantine, `${quarantine}.original`);
	await fs.writeFile(quarantine, "", { flag: "wx" });
	await expect(deleteEmbeddedSession(file, { managed: true, expectedSessionId: sessionId })).rejects.toThrow();
	expect(await fs.readFile(spill, "utf8")).toBe("keep");
	expect(await exists(quarantine)).toBe(true);
}, 30000);

test("managed recovery proves both scrubbed spill generations before terminal publication", async () => {
	const { file, sessionId } = await transcript();
	const first = `${file}.spill.capture-first`;
	const second = `${file}.spill.capture-second`;
	await Promise.all([fs.writeFile(first, "one"), fs.writeFile(second, "two")]);
	const child = crashManagedDeletionAfterTranscriptUnlink(file, sessionId, true);
	expect(child.exitCode, child.stderr.toString()).toBe(86);
	expect(await exists(first)).toBe(false);
	expect(await exists(second)).toBe(false);
	await deleteEmbeddedSession(file, { managed: true, expectedSessionId: sessionId });
	await fs.writeFile(first, "replacement");
	await deleteEmbeddedSession(file, { managed: true, expectedSessionId: sessionId });
	expect(await fs.readFile(first, "utf8")).toBe("replacement");
}, 30000);

test("managed deletion recovers captured spill after transcript unlink and preserves unapproved files", async () => {
	const { agentDir, cwd, file, sessionId } = await transcript();
	const originalSpill = `${file}.spill.capture-original`;
	const addedSpill = `${file}.spill.capture-added`;
	await fs.writeFile(originalSpill, "original spill");
	const crashed = crashManagedDeletionAfterTranscriptUnlink(file, sessionId);
	expect(crashed.exitCode, crashed.stderr.toString()).toBe(86);
	expect(await exists(file)).toBe(false);
	expect(await fs.readFile(originalSpill, "utf8")).toBe("original spill");
	await fs.writeFile(addedSpill, "added spill");
	const recovered = await recoverManagedScope(file, cwd, agentDir);
	expect(recovered.result.kind, recovered.result.kind === "error" ? recovered.result.message : undefined).toBe(
		"resolved",
	);
	expect(await exists(file)).toBe(false);
	expect(await exists(originalSpill)).toBe(false);
	expect(await fs.readFile(addedSpill, "utf8")).toBe("added spill");
	expect(tombstoneNames(recovered.scope).some(name => name.includes(".cleanup-completed-"))).toBe(true);
	const recoveredAgain = await recoverManagedScope(file, cwd, agentDir);
	expect(recoveredAgain.result.kind).toBe("resolved");
	expect(await exists(originalSpill)).toBe(false);
	expect(await fs.readFile(addedSpill, "utf8")).toBe("added spill");
}, 30_000);

test("managed deletion recovery preserves the captured spill set when one is replaced after the crash", async () => {
	const { agentDir, cwd, file, sessionId } = await transcript();
	const untouchedSpill = `${file}.spill.capture-untouched`;
	const replacedSpill = `${file}.spill.capture-replaced`;
	const addedSpill = `${file}.spill.capture-added`;
	await Promise.all([
		fs.writeFile(untouchedSpill, "untouched original spill"),
		fs.writeFile(replacedSpill, "replaced original spill"),
	]);
	const crashed = crashManagedDeletionAfterTranscriptUnlink(file, sessionId);
	expect(crashed.exitCode, crashed.stderr.toString()).toBe(86);
	expect(await exists(file)).toBe(false);
	const replacement = path.join(path.dirname(file), "replacement.tmp");
	await fs.writeFile(replacement, "replacement spill");
	await fs.rename(replacement, replacedSpill);
	await fs.writeFile(addedSpill, "added spill");
	const recovered = await recoverManagedScope(file, cwd, agentDir);
	expect(recovered.result.kind).toBe("error");
	if (recovered.result.kind === "error") expect(recovered.result.code).not.toBe("migration_busy");
	expect(await fs.readFile(untouchedSpill, "utf8")).toBe("untouched original spill");
	expect(await fs.readFile(replacedSpill, "utf8")).toBe("replacement spill");
	expect(await fs.readFile(addedSpill, "utf8")).toBe("added spill");
	expect(tombstoneNames(recovered.scope).some(name => name.includes(".cleanup-completed-"))).toBe(false);
	const recoveredAgain = await recoverManagedScope(file, cwd, agentDir);
	expect(recoveredAgain.result.kind).toBe("error");
	expect(await fs.readFile(untouchedSpill, "utf8")).toBe("untouched original spill");
	expect(await fs.readFile(replacedSpill, "utf8")).toBe("replacement spill");
	expect(await fs.readFile(addedSpill, "utf8")).toBe("added spill");
	expect(tombstoneNames(recoveredAgain.scope).some(name => name.includes(".cleanup-completed-"))).toBe(false);
}, 30_000);

test.each([
	false,
	true,
])("SDK resumes after a pointer-only crash and same-id append (second HOME=%s)", async secondHome => {
	const { agentDir, cwd, file, sessionId } = await transcript();
	const spill = `${file}.spill.capture-first`;
	await fs.writeFile(spill, "keep");
	const resolved = resolveManagedScope({ cwd, agentDir, sessionsRoot: path.resolve(file, "../..") });
	if (resolved.kind !== "resolved") throw new Error(resolved.message);
	const listing = listManagedCandidates(resolved.scope);
	if (listing.kind !== "complete") throw new Error(listing.message);
	const listed = listing.owned.find(item => path.resolve(item.path) === path.resolve(file));
	const candidate = listed ? bindManagedCandidateDigest(listed, resolved.scope) : undefined;
	if (!candidate) throw new Error("Missing managed candidate");
	const stat = await fs.lstat(file, { bigint: true });
	const parent = await fs.lstat(path.dirname(file), { bigint: true });
	const runtime = prepareRuntimeLockDirectory("managed-spill-retries");
	const store = new ManagedSessionDescendantStore(managedDirectoryRoot(runtime.path), runtime.path);
	try {
		const key = createHash("sha256")
			.update(JSON.stringify([path.resolve(file), sessionId]))
			.digest("hex");
		store.publishNoReplaceSync(
			key,
			Buffer.from(
				JSON.stringify({
					cwd: resolved.scope.canonicalCwd,
					operation: stableOperationName(candidate),
					birth: String(stat.birthtimeNs),
					parentDev: String(parent.dev),
					parentIno: String(parent.ino),
				}),
			),
		);
	} finally {
		store.close();
	}
	const reopened = await openManaged(file, cwd, agentDir);
	try {
		reopened.appendMessage({ role: "user", content: [{ type: "text", text: "appended turn" }], timestamp: 2 });
		await reopened.ensureOnDisk();
		await reopened.flush();
	} finally {
		await reopened.close();
	}
	for (let attempt = 0; (await probe(sessionId))?.state !== "free"; attempt++) {
		if (attempt > 200) throw new Error("The reopened writer's claim was never released");
		await Bun.sleep(10);
	}
	if (secondHome) {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-second-home-"));
		cleanups.push(() => fs.rm(home, { recursive: true, force: true }));
		const crash = crashManagedDeletionAfterTranscriptUnlink(file, sessionId, false, false, home);
		expect(crash.exitCode, crash.stderr.toString()).toBe(86);
		expect(await exists(file)).toBe(false);
		expect(await fs.readFile(spill, "utf8")).toBe("keep");
	}
	await deleteEmbeddedSession(file, { managed: true, owner: { surface: "app" }, expectedSessionId: sessionId });
	expect(await exists(file)).toBe(false);
	expect(await exists(spill)).toBe(false);
}, 30_000);

test("a missing managed session cannot authorize cleanup or hide unproven payloads", async () => {
	const { file, sessionId } = await transcript();
	await fs.unlink(file);
	const deletion = () => deleteEmbeddedSession(file, { managed: true, expectedSessionId: sessionId });
	for (const payload of [
		path.join(file.slice(0, -6), "output"),
		`${file}.spill.capture-first`,
		path.join(path.dirname(file), ".gjc-delete-spill-unknown"),
	]) {
		await Bun.write(payload, "keep");
		await expect(deletion()).rejects.toThrow("Managed session cleanup is pending");
		expect(await Bun.file(payload).text()).toBe("keep");
		await fs.unlink(payload);
	}
	const proof = path.join(path.dirname(file), ".gjc-delete-spill-other");
	await fs.writeFile(proof, "");
	await deletion();
	expect(await exists(proof)).toBe(true);
	const caseVariedQuarantine = path.join(path.dirname(file), ".GJC-DELETE-spill-case");
	await Bun.write(caseVariedQuarantine, "keep");
	if (process.platform === "win32") {
		await expect(deletion()).rejects.toThrow("Managed session cleanup is pending");
	} else {
		await deletion();
	}
	expect(await Bun.file(caseVariedQuarantine).text()).toBe("keep");
	await fs.unlink(caseVariedQuarantine);
	if (process.platform === "win32") {
		for (const entry of [file.slice(0, -6), proof]) {
			const stream = `${entry}:retained`;
			await fs.writeFile(stream, "keep");
			await expect(deletion()).rejects.toThrow("Managed session cleanup is pending");
			expect(await fs.readFile(stream, "utf8")).toBe("keep");
			await fs.unlink(stream);
		}
	}
	const directory = path.dirname(file);
	await fs.rename(directory, `${directory}.gone`);
	try {
		await deletion();
	} finally {
		await fs.rename(`${directory}.gone`, directory);
	}
});

test("SDK resumes managed spill cleanup from the tombstone when HOME changes", async () => {
	const { file, sessionId } = await transcript();
	const spill = `${file}.spill.capture-original`;
	await fs.writeFile(spill, "original");
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-lost-home-"));
	cleanups.push(() => fs.rm(home, { recursive: true, force: true }));
	const crashed = crashManagedDeletionAfterTranscriptUnlink(file, sessionId, false, false, home);
	expect(crashed.exitCode, crashed.stderr.toString()).toBe(86);
	expect(path.resolve(home)).not.toBe(path.resolve(getTrustedHomeDir()));
	expect(await exists(file)).toBe(false);
	await deleteEmbeddedSession(file, { managed: true, owner: { surface: "app" }, expectedSessionId: sessionId });
	expect(await exists(spill)).toBe(false);
}, 30_000);

test.each([
	false,
	true,
])("SDK resumes an interrupted managed transcript move (afterExchange=%s)", async afterExchange => {
	const { file, sessionId } = await transcript();
	const spill = `${file}.spill.capture-first`;
	await fs.writeFile(spill, "keep");
	const crashed = crashManagedDeletionAtTranscriptExchange(file, sessionId, afterExchange);
	expect(crashed.exitCode, crashed.stderr.toString()).toBe(86);
	if (afterExchange) expect(await exists(file)).toBe(false);
	else expect(await fs.readFile(file, "utf8")).toContain("earlier turn");
	await deleteEmbeddedSession(file, { managed: true, owner: { surface: "app" }, expectedSessionId: sessionId });
	expect(await exists(file)).toBe(false);
	expect(await exists(spill)).toBe(false);
	for (const name of (await fs.readdir(path.dirname(file))).filter(entry => entry.startsWith(".gjc-delete-"))) {
		const retainedPath = path.join(path.dirname(file), name);
		const stat = await fs.lstat(retainedPath);
		if (stat.isDirectory()) expect(await fs.readdir(retainedPath)).toEqual([]);
		else expect(stat.size).toBe(0);
	}
}, 30_000);

test("managed replay never adopts an empty replacement at the original transcript name", async () => {
	const { file, sessionId } = await transcript();
	const spill = `${file}.spill.capture-first`;
	await fs.writeFile(spill, "keep");
	const crashed = crashManagedDeletionAtTranscriptExchange(file, sessionId, true);
	expect(crashed.exitCode, crashed.stderr.toString()).toBe(86);
	await fs.writeFile(file, "", { flag: "wx" });
	const replacement = await fs.lstat(file, { bigint: true });
	await expect(deleteEmbeddedSession(file, { managed: true, expectedSessionId: sessionId })).rejects.toThrow();
	expect((await fs.lstat(file, { bigint: true })).ino).toBe(replacement.ino);
	expect(await fs.readFile(spill, "utf8")).toBe("keep");
}, 30000);

test.skipIf(process.platform !== "win32").each(["", "nested"])(
	"explicit deletion refuses untracked directory streams before retirement (%s)",
	async relative => {
		const { file, sessionId } = await transcript();
		const root = file.slice(0, -6);
		const directory = path.join(root, relative);
		await fs.mkdir(directory, { recursive: true });
		const stream = `${directory}:retained`;
		await fs.writeFile(stream, "keep");
		const original = await Bun.file(file).text();
		const remove = () => deleteEmbeddedSession(file, { expectedSessionId: sessionId });
		await expect(remove()).rejects.toThrow("named_stream_unsupported");
		expect(await fs.readFile(stream, "utf8")).toBe("keep");
		expect(await Bun.file(file).text()).toBe(original);
		await fs.unlink(stream);
		await remove();
		expect(await exists(file)).toBe(false);
	},
);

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
	expect(await exists(file)).toBe(false);
	expect(await exists(artifactsDir)).toBe(false);
	expect(await exists(sidecar)).toBe(false);
	expect(await fs.readFile(unrelated, "utf8")).toBe("keep");
});

test.each([
	["Session", "session"],
	// Final sigma and ordinary sigma stay distinct under JS lowercase.
	["Ος", "οσ"],
])("absent-path deletion accepts a folded spill only for a Windows file alias (%s, %s)", async (requested, stored) => {
	const { cwd, sessionId } = await transcript();
	const file = path.join(cwd, `${requested}.jsonl`);
	const spill = path.join(cwd, `${stored}.jsonl.spill.capture-alias`);
	await fs.writeFile(spill, "sidecar");
	const requestedSpill = `${file}.spill.capture-alias`;
	const sameFile = await exists(requestedSpill);
	const alias = process.platform === "win32" && sameFile;
	if (!sameFile) await fs.writeFile(requestedSpill, "owned");
	const remove = () => deleteEmbeddedSession(file, { expectedSessionId: sessionId, owner: { surface: "app" } });
	await remove();
	if (!sameFile) expect(await exists(requestedSpill)).toBe(false);
	if (alias) expect(await exists(spill)).toBe(false);
	else expect(await fs.readFile(spill, "utf8")).toBe("sidecar");
	await fs.writeFile(spill, "successor");
	await remove();
	expect(await fs.readFile(spill, "utf8")).toBe("successor");
});

test("explicit absent-path deletion preserves a transcript republished after the absence check", async () => {
	const { file, sessionId } = await transcript();
	const artifactsDir = file.slice(0, -6);
	await fs.rm(file);
	const originalExists = FileSessionStorage.prototype.exists;
	const spy = vi.spyOn(FileSessionStorage.prototype, "exists").mockImplementation(async target => {
		const present = await originalExists(target);
		if (target !== file || present) return present;
		// A concurrent opener publishes a fresh transcript and derived files after deletion saw absence.
		await writeRepublished(file, artifactsDir);
		return false;
	});
	try {
		await deleteEmbeddedSession(file, { expectedSessionId: sessionId, owner: { surface: "app" } });
	} finally {
		spy.mockRestore();
	}
	await expectRepublished(file, artifactsDir);
});

test("explicit absent-path deletion preserves a transcript republished after a failed header check", async () => {
	const { file, sessionId } = await transcript();
	const artifactsDir = file.slice(0, -6);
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
		await writeRepublished(file, artifactsDir);
		return false;
	});
	try {
		await deleteEmbeddedSession(file, { expectedSessionId: sessionId, owner: { surface: "app" } });
	} finally {
		spy.mockRestore();
	}
	await expectRepublished(file, artifactsDir);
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
	const { spy: lockSpy } = spyPathLocks(locks);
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
			writeFileSync(file, republishedTranscript);
			throw error;
		}
	});
	try {
		await deleteEmbeddedSession(file, { expectedSessionId: sessionId, owner: { surface: "app" } });
	} finally {
		snapshotSpy.mockRestore();
	}
	await expectRepublished(file, artifactsDir);
});

test("explicit exact deletion cleans only spills captured before unlinking the transcript", async () => {
	const { file, sessionId } = await transcript();
	const original = `${file}.spill.capture-original`;
	const successor = `${file}.spill.capture-successor`;
	const unrelated = `${file}.unrelated.keep`;
	await Promise.all([fs.writeFile(original, "original sidecar"), fs.writeFile(unrelated, "keep")]);
	const locks: string[] = [];
	const lockTracking = spyPathLocks(locks);
	const originalCapture = FileSessionStorage.prototype.captureSessionDerivedArtifacts;
	let activeAtCapture: number | undefined;
	const captureSpy = vi
		.spyOn(FileSessionStorage.prototype, "captureSessionDerivedArtifacts")
		.mockImplementation(async function (
			this: FileSessionStorage,
			transcriptPath: string,
			expectedIdentity?: SessionDerivedTranscriptIdentity,
		) {
			const authorization = await originalCapture.call(this, transcriptPath, expectedIdentity);
			if (transcriptPath === file) {
				activeAtCapture = lockTracking.active();
				// A concurrent writer publishes a fresh spill generation after capture.
				await fs.writeFile(successor, "successor sidecar");
			}
			return authorization;
		});
	try {
		await deleteEmbeddedSession(file, { expectedSessionId: sessionId, owner: { surface: "app" } });
	} finally {
		captureSpy.mockRestore();
		lockTracking.spy.mockRestore();
	}
	// Asynchronous capture cannot suspend a synchronous path-lock holder.
	expect(activeAtCapture).toBe(0);
	expect(lockTracking.active()).toBe(0);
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
		await expect(
			deleteEmbeddedSession(file, { expectedSessionId: sessionId, owner: { surface: "app" } }),
		).rejects.toThrow("Derived artifact identity_mismatch");
	} finally {
		captureSpy.mockRestore();
	}
	expect(await fs.readFile(sidecar, "utf8")).toBe("replacement sidecar");
});

test("explicit exact deletion rejects a replaced artifact root on the first call and retry", async () => {
	const { file, sessionId } = await transcript();
	const before = await Bun.file(file).text();
	const artifactsDir = file.slice(0, -6);
	const originalArtifact = path.join(artifactsDir, "original.txt");
	await fs.mkdir(artifactsDir, { recursive: true });
	await fs.writeFile(originalArtifact, "original artifact");
	const displacedRoots: string[] = [];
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
				const generation = displacedRoots.length;
				const displaced = `${artifactsDir}.displaced-${generation}`;
				await fs.rename(artifactsDir, displaced);
				await fs.mkdir(artifactsDir, { recursive: true });
				await fs.writeFile(
					path.join(artifactsDir, `replacement-${generation}.txt`),
					`replacement artifact ${generation}`,
				);
				displacedRoots.push(displaced);
			}
			return authorization;
		});
	try {
		await expect(
			deleteEmbeddedSession(file, { expectedSessionId: sessionId, owner: { surface: "app" } }),
		).rejects.toThrow();
		await expect(
			deleteEmbeddedSession(file, { expectedSessionId: sessionId, owner: { surface: "app" } }),
		).rejects.toThrow();
	} finally {
		captureSpy.mockRestore();
	}
	expect(displacedRoots).toHaveLength(2);
	expect(await fs.readFile(path.join(displacedRoots[0]!, "original.txt"), "utf8")).toBe("original artifact");
	expect(await fs.readFile(path.join(displacedRoots[1]!, "replacement-0.txt"), "utf8")).toBe("replacement artifact 0");
	expect(await fs.readFile(path.join(artifactsDir, "replacement-1.txt"), "utf8")).toBe("replacement artifact 1");
	expect(await Bun.file(file).text()).toBe(before);
});

test("a reused explicit path permits deletion of a verified new session but not replay against it", async () => {
	const { cwd, file: original, sessionId } = await transcript();
	const file = path.join(cwd, "reused.jsonl");
	await fs.copyFile(original, file);
	await deleteEmbeddedSession(file, { expectedSessionId: sessionId });
	const successor = await SessionManager.open(
		file,
		cwd,
		new FileSessionStorage(),
		"copy-retain",
		"off",
		{ surface: "app" },
		"none",
		cwd,
	);
	const nextId = successor.getSessionId();
	try {
		await successor.ensureOnDisk();
		await successor.flush();
	} finally {
		await successor.close();
	}
	expect(nextId).not.toBe(sessionId);
	const spill = `${file}.spill.capture-next`;
	await Bun.write(spill, "new session");
	await expect(deleteEmbeddedSession(file, { expectedSessionId: sessionId })).rejects.toThrow(
		"does not match authorization",
	);
	expect(await Bun.file(spill).text()).toBe("new session");
	await deleteEmbeddedSession(file, { expectedSessionId: nextId });
	expect(await exists(file)).toBe(false);
	expect(await exists(spill)).toBe(false);
});

test.each([
	"live-marker",
	"live-plan",
	"absent-plan",
])("a retired explicit path cannot recapture replacements in another home (%s)", async phase => {
	const { file, sessionId } = await transcript();
	const directory = path.dirname(file);
	const home = path.join(directory, "first-home");
	await fs.mkdir(home);
	const root = file.slice(0, -6);
	const spill = `${file}.spill.capture-original`;
	await fs.mkdir(root);
	await fs.writeFile(path.join(root, "payload"), "original");
	await fs.writeFile(spill, "original");
	if (phase === "absent-plan") await fs.unlink(file);
	const script = `
import * as fs from "node:fs";
import { deleteEmbeddedSession } from ${JSON.stringify(new URL("../src/sdk/index.ts", import.meta.url).href)};
import { ManagedSessionDescendantStore } from ${JSON.stringify(new URL("../src/session/internal/managed-session-storage.ts", import.meta.url).href)};
import { vi } from "bun:test";
const publish=ManagedSessionDescendantStore.prototype.publishNoReplaceSync;
ManagedSessionDescendantStore.prototype.publishNoReplaceSync=function(name,...args){
 const result=publish.call(this,name,...args);
 if(${phase !== "live-marker"} && name.endsWith(".plan")) process.exit(87);
 return result;
};
const original=fs.fsyncSync;
vi.spyOn(fs,"fsyncSync").mockImplementation(fd=>{
 original(fd);
 if(${phase === "live-marker"} && fs.readdirSync(${JSON.stringify(directory)}).some(name=>name.startsWith(".gjc-retired-"))) process.exit(86);
});
await deleteEmbeddedSession(${JSON.stringify(file)},{expectedSessionId:${JSON.stringify(sessionId)}});
`;
	const child = Bun.spawnSync({
		cmd: [process.execPath, "-e", script],
		env: { ...process.env, HOME: home, USERPROFILE: home },
		cwd: path.join(import.meta.dir, ".."),
		stdout: "pipe",
		stderr: "pipe",
	});
	expect(child.exitCode, child.stderr.toString()).toBe(phase === "live-marker" ? 86 : 87);
	await fs.rename(root, `${root}.original`);
	await fs.rename(spill, `${spill}.original`);
	await fs.mkdir(root);
	await fs.writeFile(path.join(root, "payload"), "replacement");
	await fs.writeFile(spill, "replacement");
	await expect(deleteEmbeddedSession(file, { expectedSessionId: sessionId })).rejects.toThrow(
		"Missing original deletion plan",
	);
	expect(await exists(file)).toBe(phase !== "absent-plan");
	expect(await fs.readFile(path.join(root, "payload"), "utf8")).toBe("replacement");
	expect(await fs.readFile(spill, "utf8")).toBe("replacement");
}, 30000);

test("resume-only explicit cleanup never captures unapproved artifacts or deletes a live same-ID replacement", async () => {
	const { cwd, file, sessionId } = await transcript();
	const missing = path.join(cwd, "missing.jsonl");
	const resume = () => resumeMissingExplicitSessionDeletion(missing, sessionId, { surface: "app" });
	await resume();
	const spill = `${missing}.spill.capture-later`;
	await Bun.write(spill, "later payload");
	await expect(resume()).rejects.toThrow("cleanup is pending");
	await fs.copyFile(file, missing);
	await expect(resume()).rejects.toThrow("occupied");
	expect(await Bun.file(missing).text()).toBe(await Bun.file(file).text());
	expect(await Bun.file(spill).text()).toBe("later payload");
});

test.each([
	"resume-only",
	"before-tree-receipt",
	"tree-receipt",
	"detached",
	"partial-tree",
	"missing-entry",
	"before-receipt",
] as const)("explicit deletion resumes the sealed generation after %s", async phase => {
	const { file, sessionId } = await transcript();
	const root = file.slice(0, -6);
	await fs.mkdir(root, { recursive: true });
	await fs.writeFile(path.join(root, "first"), "one");
	await fs.writeFile(path.join(root, "second"), "two");
	const spill = `${file}.spill.capture-original`;
	await fs.writeFile(spill, "spill");
	const script = `
import * as fs from "node:fs";
import * as path from "node:path";
import { ManagedSessionDescendantStore } from ${JSON.stringify(new URL("../src/session/internal/managed-session-storage.ts", import.meta.url).href)};
import { deleteEmbeddedSession } from ${JSON.stringify(new URL("../src/sdk/index.ts", import.meta.url).href)};
const original=ManagedSessionDescendantStore.prototype.publishNoReplaceSync;
const phase=${JSON.stringify(phase)};
ManagedSessionDescendantStore.prototype.publishNoReplaceSync=function(name,bytes,...args){
	if(phase==="before-receipt" && name.endsWith(".complete")) process.exit(86);
	if(phase==="before-tree-receipt" && name.endsWith(".tree-complete")) process.exit(86);
	const result=original.call(this,name,bytes,...args);
	if(phase==="tree-receipt" && name.endsWith(".tree-complete")) process.exit(86);
	if(name.endsWith(".plan") && !phase.endsWith("receipt")) {
		const plan=JSON.parse(Buffer.from(bytes).toString());
		const detached=path.join(path.dirname(plan.path),plan.transcript.quarantine);
		fs.renameSync(plan.path,detached);
		if(phase==="partial-tree" || phase==="missing-entry") {
			fs.truncateSync(detached);
			const root=plan.path.slice(0,-6);
			fs.renameSync(root,root+".removing");
			fs.truncateSync(path.join(root+".removing","first"));
		}
		process.exit(86);
	}
	return result;
};
await deleteEmbeddedSession(${JSON.stringify(file)},{expectedSessionId:${JSON.stringify(sessionId)}});
`;
	const child = Bun.spawnSync({
		cmd: [process.execPath, "-e", script],
		env: { ...process.env, HOME: getTrustedHomeDir(), USERPROFILE: getTrustedHomeDir() },
		cwd: path.join(import.meta.dir, ".."),
		stdout: "pipe",
		stderr: "pipe",
	});
	expect(child.exitCode, child.stderr.toString()).toBe(86);
	expect(await exists(file)).toBe(false);
	const added = `${file}.spill.capture-new`;
	await fs.writeFile(added, "new");
	if (phase === "before-tree-receipt") {
		expect(await exists(root)).toBe(false);
		expect(await fs.readFile(spill, "utf8")).toBe("spill");
		for (const entry of ["first", "second"])
			expect((await fs.stat(path.join(`${root}.removing`, entry))).size).toBe(0);
		await fs.rename(`${root}.removing`, `${root}.displaced`);
		await expect(deleteEmbeddedSession(file, { expectedSessionId: sessionId })).rejects.toThrow(
			"Native artifact snapshot rejected",
		);
		expect(await fs.readFile(spill, "utf8")).toBe("spill");
		await fs.rename(`${root}.displaced`, `${root}.removing`);
	}
	if (phase === "tree-receipt") {
		expect(await fs.readFile(spill, "utf8")).toBe("spill");
		// After a durable completion receipt the scrubbed root is no longer needed.
		await fs.rm(`${root}.removing`, { recursive: true, force: true });
	}
	if (phase === "missing-entry") {
		const second = path.join(`${root}.removing`, "second");
		await fs.rename(second, `${root}.moved`);
		await expect(deleteEmbeddedSession(file, { expectedSessionId: sessionId })).rejects.toThrow(
			"Explicit artifact tree changed",
		);
		expect(await fs.readFile(`${root}.moved`, "utf8")).toBe("two");
		expect(await fs.readFile(spill, "utf8")).toBe("spill");
		await fs.rename(`${root}.moved`, second);
	}
	if (phase === "resume-only") {
		await expect(resumeMissingExplicitSessionDeletion(file, "other-session")).rejects.toThrow("cleanup is pending");
		expect(await fs.readFile(spill, "utf8")).toBe("spill");
		await resumeMissingExplicitSessionDeletion(file, sessionId);
		await resumeMissingExplicitSessionDeletion(file, sessionId);
	} else {
		await deleteEmbeddedSession(file, { expectedSessionId: sessionId });
	}
	expect(await exists(spill)).toBe(false);
	expect(await fs.readFile(added, "utf8")).toBe("new");
	expect(await exists(root)).toBe(false);
	for (const suffix of ["first", "second"]) {
		const entry = path.join(`${root}.removing`, suffix);
		if (await exists(entry)) expect((await fs.stat(entry)).size).toBe(0);
	}
}, 30000);

test("explicit exact deletion retry after success is an idempotent no-op for recreated siblings", async () => {
	const { file, sessionId } = await transcript();
	const artifactsDir = file.slice(0, -6);
	const artifact = path.join(artifactsDir, "original.txt");
	const sidecar = `${file}.spill.capture-original`;
	await fs.mkdir(artifactsDir, { recursive: true });
	await Promise.all([fs.writeFile(artifact, "original artifact"), fs.writeFile(sidecar, "original sidecar")]);
	await deleteEmbeddedSession(file, { expectedSessionId: sessionId, owner: { surface: "app" } });
	expect(await exists(file)).toBe(false);
	expect(await exists(artifactsDir)).toBe(false);
	expect(await exists(sidecar)).toBe(false);
	const reconstructedSpill = `${file}.spill.capture-successor`;
	await fs.mkdir(artifactsDir, { recursive: true });
	await Promise.all([
		fs.writeFile(artifact, "successor artifact"),
		fs.writeFile(sidecar, "successor sidecar"),
		fs.writeFile(reconstructedSpill, "reconstructed sidecar"),
	]);
	await deleteEmbeddedSession(file, { expectedSessionId: sessionId, owner: { surface: "app" } });
	expect(await exists(file)).toBe(false);
	expect(await fs.readFile(artifact, "utf8")).toBe("successor artifact");
	expect(await fs.readFile(sidecar, "utf8")).toBe("successor sidecar");
	expect(await fs.readFile(reconstructedSpill, "utf8")).toBe("reconstructed sidecar");
	await expect(deleteEmbeddedSession(file, { expectedSessionId: "different-session" })).rejects.toThrow(
		"Missing original deletion plan",
	);
	expect(await fs.readFile(artifact, "utf8")).toBe("successor artifact");
	expect(await fs.readFile(sidecar, "utf8")).toBe("successor sidecar");
});

test.each([false, true])("a failed member release cannot authorize another append (buffered=%s)", async buffered => {
	const { cwd } = await transcript();
	const storage = new FileSessionStorage();
	const file = path.join(cwd, "Ος.jsonl");
	let blockRelease = true;
	const acquired: string[] = [];
	const open = buffered ? storage.openBufferedWriter.bind(storage) : storage.openWriter.bind(storage);
	const writer = open(file, {
		appendLock: pathname => {
			const handle = storage.acquireExclusiveLockSync(pathname);
			if (!handle) return undefined;
			acquired.push(pathname);
			return {
				releaseSync() {
					if (pathname === acquired[0] && blockRelease) throw new Error("member release failed");
					handle.releaseSync();
				},
			};
		},
	});
	try {
		writer.writeLineSync("first");
		if (buffered) await writer.fsync();
		expect(acquired).toHaveLength(process.platform === "win32" ? 2 : 1);
		expect(acquired.filter(existsSync)).toEqual([acquired[0]!]);
		expect(() => writer.writeLineSync("second")).toThrow("append_lock_release_pending");
		expect(await Bun.file(file).text()).toBe("first");
	} finally {
		blockRelease = false;
		writer.closeSync();
	}
	expect(acquired.some(existsSync)).toBe(false);
});

test("publication retains the literal append lock while also covering Windows ordinal aliases", async () => {
	const { cwd } = await transcript();
	const storage = new FileSessionStorage();
	const name = "Ος.jsonl";
	const file = path.join(cwd, name);
	const parent = realpathSync.native(cwd);
	const directory = prepareRuntimeLockDirectory("append-locks").path;
	const key = (base: string) =>
		path.join(directory, `gjc-${createHash("sha256").update(path.join(parent, base)).digest("hex")}.append-lock`);
	const literal = key(name.toLowerCase());
	const ordinal = key("οσ.jsonl");
	const lock = storage.acquireTranscriptPublicationLockSync(file);
	try {
		expect(existsSync(literal)).toBe(true);
		expect(existsSync(ordinal)).toBe(process.platform === "win32");
	} finally {
		lock.releaseSync();
	}
	expect(existsSync(literal)).toBe(false);
	expect(existsSync(ordinal)).toBe(false);
});

const ordinalNames = appendLocks.createWindowsAppendLockNames(value =>
	value.replace(/[σς]/g, "Σ").replaceAll("ı", "I").replaceAll("i", "I"),
);

test("legacy lock names cover independent ordinal variants and reject excessive expansion", () => {
	expect(ordinalNames("σς").sort()).toEqual(["ςς", "ςσ", "σς", "σσ"]);
	expect(ordinalNames("i").sort()).toEqual(["i", "ı"]);
	expect(ordinalNames("İ𐐀")).toEqual(["i̇𐐨"]);
	expect(ordinalNames("σ".repeat(6))).toHaveLength(64);
	expect(() => ordinalNames("σ".repeat(7))).toThrow("too_many_windows_append_lock_aliases");
});

test.each([
	0, 1, 2,
])("an interrupted fourth alias acquisition releases all earlier locks (release failures=%d)", async failures => {
	let remaining = failures;
	const { cwd } = await transcript();
	const storage = new FileSessionStorage();
	const acquire = storage.acquireExclusiveLockSync.bind(storage);
	const paths: string[] = [];
	using _names = vi.spyOn(appendLocks, "appendLockBasenames").mockImplementation(ordinalNames);
	using _lock = vi.spyOn(storage, "acquireExclusiveLockSync").mockImplementation(pathname => {
		paths.push(pathname);
		if (paths.length === 4) throw new Error("interrupted lock acquisition");
		const handle = acquire(pathname);
		if (!handle) return undefined;
		return {
			releaseSync() {
				if (pathname === paths[1] && remaining-- > 0) throw new Error("rollback failed");
				handle.releaseSync();
			},
		};
	});
	const lock = () => storage.acquireTranscriptPublicationLockSync(path.join(cwd, "σς.jsonl"));
	expect(lock).toThrow(failures === 2 ? "rollback failed" : "interrupted lock acquisition");
	expect(new Set(paths).size).toBe(4);
	expect(paths).toEqual([...paths].sort());
	expect(paths.filter(existsSync)).toEqual(failures === 2 ? [paths[1]!] : []);
	lock().releaseSync();
	expect(paths.some(existsSync)).toBe(false);
});

test("absent-path artifact cleanup and managed fresh publication serialize on the canonical path lock", async () => {
	const { agentDir, cwd, file, sessionId } = await transcript();
	const artifactsDir = file.slice(0, -6);
	await fs.mkdir(artifactsDir, { recursive: true });
	await fs.writeFile(path.join(artifactsDir, "stale.txt"), "stale");
	await fs.rm(file);
	const locks: string[] = [];
	const { spy } = spyPathLocks(locks);
	try {
		await new FileSessionStorage().deleteSessionArtifacts(file, sessionId);
		expect(locks).toHaveLength(1);
		expect(locks[0]).toMatch(/gjc-[a-f0-9]{64}\.append-lock$/);
		expect(await exists(artifactsDir)).toBe(false);
		const reopened = await openManaged(file, cwd, agentDir, new FileSessionStorage());
		cleanups.push(() => reopened.close());
		expect(locks.slice(1)).toContain(locks[0]);
	} finally {
		spy.mockRestore();
	}
});

test.each([
	false,
	true,
])("a staged writer keeps its artifact tree with and without an old transcript (nested=%s)", async nested => {
	const { cwd, file: original, sessionId } = await transcript();
	const file = path.join(cwd, "new.jsonl");
	const root = path.join(cwd, "new", nested ? "nested" : "");
	await fs.copyFile(original, file);
	const staged = await SessionManager.openStaged(
		file,
		new FileSessionStorage(),
		undefined,
		undefined,
		cwd,
		nested ? new ArtifactManager(root) : undefined,
	);
	const artifacts = staged.getArtifactManager();
	if (!artifacts) throw new Error("Expected staged artifacts");
	await artifacts.save("staged payload", "read");
	const publish = ArtifactManager.prototype.commitAttemptStaging;
	let checked = false;
	using _publish = vi.spyOn(ArtifactManager.prototype, "commitAttemptStaging").mockImplementation(async function (
		this: ArtifactManager,
		...args: Parameters<typeof publish>
	) {
		const result = await publish.apply(this, args);
		await expect(deleteEmbeddedSession(file, { expectedSessionId: sessionId })).rejects.toThrow(
			"Staged artifact ownership",
		);
		expect(await Bun.file(file).text()).toBe(await Bun.file(original).text());
		await fs.unlink(file);
		expect(await exists(file)).toBe(false);
		await expect(deleteEmbeddedSession(file, { expectedSessionId: "retired" })).rejects.toThrow(
			"Staged artifact ownership",
		);
		expect(await exists(path.join(root, ".staging"))).toBe(true);
		const names = await fs.readdir(root, { withFileTypes: true });
		const payloads = await Promise.all(
			names.filter(item => item.isFile()).map(item => Bun.file(path.join(root, item.name)).text()),
		);
		expect(payloads).toContain("staged payload");
		checked = true;
		return result;
	});
	try {
		await staged.commitStaged();
		expect(checked).toBe(true);
		expect(await exists(file)).toBe(true);
	} finally {
		await staged.close();
	}
	await deleteEmbeddedSession(file, { expectedSessionId: staged.getSessionId() });
	expect(await exists(file)).toBe(false);
	expect(await exists(root)).toBe(false);
});

test("absent-path artifact cleanup removes a permanent empty artifact staging directory", async () => {
	const { cwd, file: original, sessionId } = await transcript();
	const file = path.join(cwd, "new.jsonl");
	const artifactsDir = file.slice(0, -6);
	await fs.copyFile(original, file);
	await fs.mkdir(path.join(artifactsDir, ".staging"), { recursive: true });
	await fs.writeFile(path.join(artifactsDir, "stale.txt"), "stale");
	await fs.unlink(file);
	await deleteEmbeddedSession(file, { expectedSessionId: sessionId });
	expect(await exists(file)).toBe(false);
	expect(await exists(artifactsDir)).toBe(false);
});

test("absent-path artifact cleanup refuses a caller-chosen attempt id that another artifact root also holds", async () => {
	const { cwd, sessionId } = await transcript();
	const file = path.join(cwd, "new.jsonl");
	const artifactsDir = file.slice(0, -6);
	// The successor retired its own attempt directory but has not moved its transcript yet.
	await fs.mkdir(path.join(artifactsDir, ".staging"), { recursive: true });
	await fs.writeFile(path.join(artifactsDir, "original.txt"), "successor");
	await fs.mkdir(path.join(cwd, ".staging"), { recursive: true });
	const staged = path.join(cwd, ".staging", "a1.jsonl");
	await fs.writeFile(staged, "staged");
	await fs.mkdir(path.join(cwd, "other", ".staging", "a1"), { recursive: true });
	await expect(deleteEmbeddedSession(file, { expectedSessionId: sessionId })).rejects.toThrow(
		"Staged artifact ownership requires explicit cleanup",
	);
	expect(await fs.readFile(path.join(artifactsDir, "original.txt"), "utf8")).toBe("successor");
	expect(await fs.readFile(staged, "utf8")).toBe("staged");
});

test("published artifact cleanup ignores another staged session in the same parent", async () => {
	const { cwd, file: original, sessionId } = await transcript();
	const file = path.join(cwd, "new.jsonl");
	const artifactsDir = file.slice(0, -6);
	await fs.copyFile(original, file);
	await fs.mkdir(path.join(artifactsDir, ".staging"), { recursive: true });
	await fs.writeFile(path.join(artifactsDir, "own.txt"), "own");
	const otherFile = path.join(cwd, "other.jsonl");
	const other = await SessionManager.openStaged(otherFile, new FileSessionStorage(), undefined, undefined, cwd);
	cleanups.push(async () => {
		await other.discardStaged().catch(() => {});
		await other.close();
	});
	const otherArtifacts = other.getArtifactManager();
	if (!otherArtifacts) throw new Error("Expected staged artifacts");
	await otherArtifacts.save("other staged payload", "read");
	const stagingDir = path.join(cwd, ".staging");
	const stagedEntries = await fs.readdir(stagingDir);
	expect(stagedEntries.length).toBeGreaterThan(0);
	await deleteEmbeddedSession(file, { expectedSessionId: sessionId });
	expect(await exists(file)).toBe(false);
	expect(await exists(artifactsDir)).toBe(false);
	expect(await exists(otherFile)).toBe(false);
	expect(await fs.readdir(stagingDir)).toEqual(stagedEntries);
	expect(await exists(otherFile.slice(0, -6))).toBe(true);
});

test("an explicit writer publishes under the cleanup lock and bracketed names are literal", async () => {
	const { cwd } = await transcript();
	const file = path.join(cwd, "chat[1].jsonl");
	const spill = `${file}.spill.capture-abandoned`;
	const unrelated = path.join(cwd, "chat1.jsonl.spill.capture-abandoned");
	await Bun.write(spill, "stale");
	await Bun.write(unrelated, "unrelated");
	const locks: string[] = [];
	const tracking = spyPathLocks(locks);
	const storage = new FileSessionStorage();
	const rename = storage.renameSync.bind(storage);
	let publishing = false;
	using _rename = vi.spyOn(storage, "renameSync").mockImplementation((from, to) => {
		if (to === file) {
			const competing = new FileSessionStorage().acquireExclusiveLockSync(locks[0]!);
			competing?.releaseSync();
			publishing = !competing && tracking.active() === 1 && locks.at(-1) === locks[0];
		}
		return rename(from, to);
	});
	try {
		await storage.deleteSessionArtifacts(file, "retired");
		expect(await exists(spill)).toBe(false);
		expect(await Bun.file(unrelated).text()).toBe("unrelated");
		const reopened = await SessionManager.open(
			file,
			cwd,
			storage,
			"copy-retain",
			"off",
			{ surface: "app" },
			"none",
			cwd,
		);
		cleanups.push(() => reopened.close());
		await reopened.ensureOnDisk();
		await reopened.flush();
		expect(publishing).toBe(true);
	} finally {
		tracking.spy.mockRestore();
	}
});

test("explicit absent-path deletion rejects a non-.jsonl path and preserves the folder and file its suffix names", async () => {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-embedding-owner-")));
	cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
	const folderTarget = path.join(root, "missing-folder");
	const folderTrimmed = folderTarget.slice(0, -6);
	const keptFile = path.join(folderTrimmed, "keep.txt");
	await fs.mkdir(folderTrimmed, { recursive: true });
	await fs.writeFile(keptFile, "keep");
	const fileTarget = path.join(root, "missing-file");
	const fileTrimmed = fileTarget.slice(0, -6);
	await fs.writeFile(fileTrimmed, "keep");
	for (const target of [folderTarget, fileTarget]) {
		await expect(
			deleteEmbeddedSession(target, { expectedSessionId: "expected-session", owner: { surface: "app" } }),
		).rejects.toThrow("Transcript path is not a .jsonl file");
	}
	expect((await fs.stat(folderTrimmed)).isDirectory()).toBe(true);
	expect(await fs.readFile(keptFile, "utf8")).toBe("keep");
	expect(await fs.readFile(fileTrimmed, "utf8")).toBe("keep");
});

test("embedded metadata returns only the patched header identity without writing the transcript", async () => {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-embedding-metadata-")));
	cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
	const file = path.join(root, "metadata.jsonl");
	const records = [
		{
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "metadata-session",
			cwd: "/original/project",
			title: "Original title",
			timestamp: "2026-01-02T03:04:05.000Z",
			starredPatchVersion: 1,
		},
		{ type: "message", id: "first", message: { role: "user", content: "private conversation text" } },
		{ type: "header_patch", patch: { cwd: "/patched/project", title: "Patched title", starred: true } },
	];
	await Bun.write(file, `${records.map(record => JSON.stringify(record)).join("\n")}\n`);
	const before = await fs.stat(file, { bigint: true });
	const metadata = await readEmbeddedSessionMetadata(file);
	expect(metadata).toEqual({ id: "metadata-session", cwd: "/patched/project", title: "Patched title" });
	const after = await fs.stat(file, { bigint: true });
	expect([after.ino, after.size, after.mtimeNs, after.ctimeNs]).toEqual([
		before.ino,
		before.size,
		before.mtimeNs,
		before.ctimeNs,
	]);
});

test("embedded metadata omits unreadable and headerless transcripts without creating directories", async () => {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-embedding-metadata-")));
	cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
	const missing = path.join(root, "missing", "metadata.jsonl");
	expect(await readEmbeddedSessionMetadata(missing)).toBeUndefined();
	await expect(fs.lstat(path.dirname(missing))).rejects.toMatchObject({ code: "ENOENT" });
	const headerless = path.join(root, "headerless.jsonl");
	await Bun.write(
		headerless,
		`${JSON.stringify({ type: "message", id: "first", message: { role: "user", content: "text" } })}\n`,
	);
	expect(await readEmbeddedSessionMetadata(headerless)).toBeUndefined();
});

test.skipIf(MKFIFO === null)(
	"embedded metadata rejects a POSIX FIFO without blocking",
	async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-embedding-metadata-")));
		cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
		const fifo = path.join(root, "metadata.jsonl");
		const made = Bun.spawnSync([MKFIFO as string, fifo]);
		expect(made.exitCode).toBe(0);
		const sdkUrl = new URL("../src/sdk/index.ts", import.meta.url).href;
		const script = `
import { readEmbeddedSessionMetadata } from ${JSON.stringify(sdkUrl)};
const metadata = await readEmbeddedSessionMetadata(process.env.FIFO_PATH);
if (metadata !== undefined) process.exit(3);
process.exit(0);
`;
		const child = Bun.spawn([process.execPath, "-e", script], {
			cwd: path.join(import.meta.dir, ".."),
			env: { ...process.env, FIFO_PATH: fifo },
			stdout: "ignore",
			stderr: "pipe",
		});
		const timer = setTimeout(() => child.kill(9), 15_000);
		try {
			const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
			expect(code, stderr).toBe(0);
		} finally {
			clearTimeout(timer);
		}
	},
	20_000,
);
