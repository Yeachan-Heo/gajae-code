import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as native from "@gajae-code/natives";
import { captureTranscriptDeleteIdentity, deleteSessionTranscript, probeSessionOwners } from "../src/sdk";
import { resolveManagedScope, scopeDigest } from "../src/sdk/session-readonly/scope";
import { SessionManager } from "../src/session/session-manager";
import {
	resetSessionOwnershipForTests,
	SessionHeldError,
	type SessionOwnerLockBackend,
	SessionOwnershipTestHooks,
} from "../src/session/session-ownership";
import {
	FileSessionStorage,
	SessionDeleteVerificationError,
	type SessionStorageFileIdentity,
} from "../src/session/session-storage";

const roots: string[] = [];
let root: string;

beforeEach(async () => {
	root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-sdk-transcript-delete-")));
	roots.push(root);
	SessionOwnershipTestHooks.mode = "off";
});

afterEach(async () => {
	try {
		delete SessionOwnershipTestHooks.mode;
		delete SessionOwnershipTestHooks.lockBackend;
		vi.restoreAllMocks();
	} finally {
		for (const directory of roots.splice(0)) await fs.rm(directory, { recursive: true, force: true });
		resetSessionOwnershipForTests();
	}
});

function messageLine(content: string): string {
	return `${JSON.stringify({
		type: "message",
		timestamp: "2025-01-01T00:00:01Z",
		message: { role: "user", content },
	})}\n`;
}

async function replaceFile(file: string, content: string): Promise<void> {
	const temp = `${file}.replace-${Math.random().toString(16).slice(2)}`;
	await Bun.write(temp, content);
	await fs.rename(temp, file);
}

function identityOf(file: string): SessionStorageFileIdentity {
	const snapshot = new FileSessionStorage().readSnapshotSync(file);
	return {
		dev: snapshot.stat.dev,
		ino: snapshot.stat.ino,
		nlink: snapshot.stat.nlink,
		size: snapshot.stat.size,
		mtimeNs: snapshot.stat.mtimeNs,
		sha256: createHash("sha256").update(snapshot.bytes).digest("hex"),
	};
}

function managedOptions(expectedSessionId: string, expectedIdentity: SessionStorageFileIdentity) {
	return { expectedSessionId, expectedIdentity, managed: true as const, owner: { surface: "sdk" as const } };
}

async function expectRejected(
	file: string,
	options: Parameters<typeof deleteSessionTranscript>[1],
	kind: SessionDeleteVerificationError["kind"] = "identity",
): Promise<void> {
	const error = await deleteSessionTranscript(file, options).catch(value => value);
	expect(error).toBeInstanceOf(SessionDeleteVerificationError);
	expect((error as SessionDeleteVerificationError).kind).toBe(kind);
}

async function createManagedSession(): Promise<{ file: string; id: string; cwd: string }> {
	const cwd = path.join(root, "workspace");
	const agentDir = path.join(root, "agent");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
	const destination = SessionManager.managedDestination(cwd, agentDir);
	if (destination.kind !== "managed") throw new Error("expected a managed destination");
	const manager = SessionManager.create(cwd, destination);
	manager.appendMessage({ role: "user", content: "question", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const file = manager.getSessionFile();
	const id = manager.getSessionId();
	if (!file) throw new Error("expected a managed session file");
	await manager.close();
	return { file, id, cwd };
}

async function writeUnapprovedManagedTombstone(
	file: string,
	id: string,
	cwd: string,
	identity: SessionStorageFileIdentity,
): Promise<string> {
	const sessionsRoot = path.resolve(file, "../..");
	const agentDir = path.resolve(sessionsRoot, "..");
	const resolved = resolveManagedScope({ cwd, agentDir, sessionsRoot });
	if (resolved.kind !== "resolved") throw new Error(`Could not resolve managed scope: ${resolved.message}`);
	const tombstoneDir = path.join(resolved.scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
	await fs.mkdir(tombstoneDir, { recursive: true });
	const tombstonePath = path.join(tombstoneDir, "unapproved-tombstone.json");
	await Bun.write(
		tombstonePath,
		JSON.stringify({
			schemaVersion: 2,
			state: "retired",
			scope: scopeDigest(resolved.scope.platform, resolved.scope.canonicalCwd),
			targets: [
				{
					path: file,
					sessionId: id,
					cwd,
					provenance: "v2",
					identity: {
						canonicalPath: file,
						dev: String(identity.dev),
						ino: String(identity.ino),
						size: identity.size,
						mtimeMs: Number(identity.mtimeNs / 1_000_000n),
						mtimeNs: String(identity.mtimeNs),
						sha256: identity.sha256,
					},
				},
			],
		}),
	);
	return tombstonePath;
}

describe("deleteSessionTranscript managed contract", () => {
	it("deletes a managed transcript only when the request id, stat, and SHA match", async () => {
		const { file, id } = await createManagedSession();
		const identity = captureTranscriptDeleteIdentity(file);
		expect(identity).toEqual(identityOf(file));

		SessionOwnershipTestHooks.mode = "enforce";
		const result = await deleteSessionTranscript(file, managedOptions(id, identity));

		expect(result).toEqual({ kind: "deleted", transcriptCommitted: true });
		expect(await Bun.file(file).exists()).toBe(false);
		expect((await probeSessionOwners([id])).get(id)).toEqual({ state: "free" });
	});

	it("rejects a same-id content change at the unchanged path", async () => {
		const { file, id } = await createManagedSession();
		const identity = captureTranscriptDeleteIdentity(file);
		await fs.appendFile(file, messageLine("same id, appended bytes"));

		await expectRejected(file, managedOptions(id, identity));
		expect(await Bun.file(file).exists()).toBe(true);
	});

	it("rejects an inode replacement at the same path", async () => {
		const { file, id } = await createManagedSession();
		const identity = identityOf(file);
		const header = (await Bun.file(file).text()).split("\n")[0];
		await replaceFile(file, `${header}\n${messageLine("replacement")}`);

		await expectRejected(file, managedOptions(id, identity));
		expect(await Bun.file(file).exists()).toBe(true);
		expect(await Bun.file(file).text()).toContain("replacement");
	});

	it("rejects a stale request SHA even when the current stat matches", async () => {
		const { file, id } = await createManagedSession();
		const identity = identityOf(file);

		await expectRejected(file, managedOptions(id, { ...identity, sha256: "0".repeat(64) }));
		expect(await Bun.file(file).exists()).toBe(true);
	});

	it("returns absent for a missing managed transcript without an existing deletion record", async () => {
		const { file, id } = await createManagedSession();
		const identity = identityOf(file);
		await fs.rm(file);

		SessionOwnershipTestHooks.mode = "enforce";
		const result = await deleteSessionTranscript(file, managedOptions(id, identity));

		expect(result).toEqual({ kind: "absent", transcriptCommitted: false });
	});

	it("refuses to delete a managed transcript another writer holds", async () => {
		const { file, id } = await createManagedSession();
		const identity = identityOf(file);
		const heldBackend: SessionOwnerLockBackend = {
			tryAcquire: () => Promise.resolve({ status: native.FileLockAcquireStatus.Held }),
			probe: () => Promise.resolve({ state: native.FileLockProbeState.Held }),
		};
		SessionOwnershipTestHooks.mode = "enforce";
		SessionOwnershipTestHooks.lockBackend = heldBackend;

		const error = await deleteSessionTranscript(file, managedOptions(id, identity)).catch(value => value);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).cause).toBeInstanceOf(SessionHeldError);
		expect(await Bun.file(file).exists()).toBe(true);
	});

	it("rejects an unapproved existing managed tombstone without deleting the transcript", async () => {
		const { file, id, cwd } = await createManagedSession();
		const identity = identityOf(file);
		const tombstonePath = await writeUnapprovedManagedTombstone(file, id, cwd, identity);

		SessionOwnershipTestHooks.mode = "enforce";
		await expectRejected(file, managedOptions(id, identity));
		expect(await Bun.file(file).exists()).toBe(true);
		expect(await Bun.file(tombstonePath).exists()).toBe(true);
	});
});
