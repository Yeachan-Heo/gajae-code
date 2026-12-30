import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { createHash } from "node:crypto";
import * as syncFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as native from "@gajae-code/natives";
import { waitForCondition } from "../../utils/test/helpers/wait-for";
import {
	captureTranscriptDeleteIdentity,
	deleteSessionTranscript,
	probeSessionOwners,
	type TranscriptDeleteIdentity,
} from "../src/sdk";
import { deleteEmbeddedSession } from "../src/sdk/embedding";
import * as inspection from "../src/sdk/session-readonly/inspection";
import {
	bindManagedCandidateDigest,
	listManagedCandidates,
	type ManagedScope,
	ManagedSessionScopeTestHooks,
	resolveManagedScope,
	scopeDigest,
	stableOperationName,
} from "../src/sdk/session-readonly/scope";
import {
	acquireManagedSessionDeleteBarrier,
	assertNoManagedSessionDeletionInProgress,
	enterManagedSessionOpenBarrier,
	ManagedSessionDeletionInProgressError,
	managedSessionDeleteBarrierKey,
	withManagedSessionOpenBarrier,
} from "../src/session/internal/managed-session-delete-barrier";
import * as managedSessionScope from "../src/session/internal/managed-session-scope";
import { windowsTranscriptShortName } from "../src/session/internal/managed-session-short-name";
import * as managedSessionStorage from "../src/session/internal/managed-session-storage";
import { SessionMigrationBusyError } from "../src/session/internal/session-open-errors";
import { captureTaskArtifactOwnerDeletionEvidence } from "../src/session/internal/task-artifact-owner-access";
import {
	type DeleteSessionTranscriptResult,
	SessionManager,
	SessionManagerTestHooks,
} from "../src/session/session-manager";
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
import { ensureManagedTaskArtifactOwner } from "../src/session/task-artifact-owner";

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
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
		ManagedSessionScopeTestHooks.beforeManagedLockRelease = undefined;
		ManagedSessionScopeTestHooks.afterCandidatePreflight = undefined;
		ManagedSessionScopeTestHooks.afterMigrationDestinationPublished = undefined;
		ManagedSessionScopeTestHooks.afterMigrationCommitted = undefined;
		SessionManagerTestHooks.beforeManagedSwitchIdentity = undefined;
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

function transcriptOnly({ artifacts: _artifacts, ...identity }: TranscriptDeleteIdentity): SessionStorageFileIdentity {
	return identity;
}

function isCaseInsensitive(directory: string): boolean {
	const probe = path.join(directory, "case-probe");
	syncFs.writeFileSync(probe, "");
	try {
		return syncFs.existsSync(path.join(directory, "CASE-PROBE"));
	} finally {
		syncFs.rmSync(probe);
	}
}

function caseVariantTranscriptPath(file: string): string | undefined {
	const base = path.basename(file);
	if (!base.endsWith(".jsonl")) return undefined;
	const stem = base.slice(0, -6);
	for (let index = 0; index < stem.length; index += 1) {
		const character = stem[index]!;
		const swapped = character === character.toLowerCase() ? character.toUpperCase() : character.toLowerCase();
		if (swapped !== character)
			return path.join(path.dirname(file), `${stem.slice(0, index)}${swapped}${stem.slice(index + 1)}.jsonl`);
	}
	return undefined;
}

function snapshotTree(root: string): string[] {
	const rootStat = syncFs.lstatSync(root, { bigint: true });
	const result = [
		`.:${rootStat.dev}:${rootStat.ino}:${rootStat.mode}:${rootStat.size}:${rootStat.mtimeNs}:${rootStat.ctimeNs}`,
	];
	const walk = (directory: string, relative: string): void => {
		for (const name of syncFs.readdirSync(directory).sort()) {
			const pathname = path.join(directory, name);
			const child = relative ? `${relative}/${name}` : name;
			const stat = syncFs.lstatSync(pathname, { bigint: true });
			result.push(`${child}:${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`);
			if (stat.isDirectory() && !stat.isSymbolicLink()) walk(pathname, child);
		}
	};
	walk(root, "");
	return result;
}

function artifactIdentityOf(directory: string): Record<string, unknown> {
	const stat = syncFs.lstatSync(directory, { bigint: true });
	return {
		dev: String(stat.dev),
		ino: String(stat.ino),
		size: Number(stat.size),
		mtimeNs: String(stat.mtimeNs),
		sha256: "",
	};
}

function artifactTreeOf(directory: string): {
	entries: Array<Record<string, unknown>>;
	[key: string]: unknown;
} {
	const result = native.snapshotDirectoryTree(directory);
	if (!result.ok || !result.snapshot) throw new Error(`Could not snapshot artifacts: ${result.code}`);
	return result.snapshot as unknown as { entries: Array<Record<string, unknown>>; [key: string]: unknown };
}

function expectNoTombstones(scope: ManagedScope): void {
	const directory = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
	expect(syncFs.existsSync(directory) ? syncFs.readdirSync(directory) : []).toEqual([]);
}

function managedOptions(expectedSessionId: string, expectedIdentity: TranscriptDeleteIdentity) {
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

async function createLiveManagedSession(): Promise<{
	file: string;
	id: string;
	cwd: string;
	manager: SessionManager;
}> {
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
	return { file, id, cwd, manager };
}

async function createManagedSession(): Promise<{ file: string; id: string; cwd: string }> {
	const { file, id, cwd, manager } = await createLiveManagedSession();
	await manager.close();
	return { file, id, cwd };
}

async function createOwnerJournalSession(withJournal: boolean): Promise<{
	file: string;
	id: string;
	cwd: string;
	scope: ManagedScope;
	ownerDirectory: string;
	transcriptBytes: Buffer;
}> {
	const cwd = path.join(root, "owner-workspace");
	const agentDir = path.join(root, "owner-agent");
	const sessionsRoot = path.join(agentDir, "sessions");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
	const resolved = managedSessionScope.resolveManagedScopeForWrite({ cwd, agentDir, sessionsRoot });
	if (resolved.kind !== "resolved") throw new Error(`Could not resolve managed scope: ${resolved.code}`);
	const prepared = managedSessionScope.prepareManagedSessionScopeForWriteSync(resolved.scope);
	if (prepared.kind !== "resolved") throw new Error(`Could not prepare managed scope: ${prepared.code}`);
	const scope = prepared.scope;
	const context = managedSessionScope.taskArtifactOwnerStorageContextForScope(scope);
	const id = "owner-journal-session";
	const owner = await ensureManagedTaskArtifactOwner(context, id, undefined);
	try {
		await owner.manager.save("owner journal payload", "probe");
	} finally {
		owner.manager.getManagedStore()?.close();
	}
	const file = path.join(scope.directoryPath, `${id}.jsonl`);
	const header = {
		type: "session",
		version: 3,
		id,
		timestamp: "2025-01-01T00:00:00Z",
		cwd,
		taskArtifactOwner: owner.locator,
	};
	await fs.writeFile(file, `${JSON.stringify(header)}\n`, { mode: 0o600 });
	if (withJournal) {
		const target = managedSessionScope.bindManagedGcSessionRetirementTarget(scope, file);
		const evidence = captureTaskArtifactOwnerDeletionEvidence(context, id, target.taskArtifactOwnerLocator);
		if (!evidence) throw new Error("Expected task artifact owner deletion evidence");
		await managedSessionScope.publishManagedGcSessionRetirementReceipt(scope, {
			...target,
			state: "prepared",
			taskArtifactOwnerDeletionEvidence: evidence,
		});
		await managedSessionScope.publishManagedGcSessionRetirementReceipt(scope, {
			...target,
			state: "artifacts_removed",
			taskArtifactOwnerDeletionEvidence: evidence,
			artifactsRemoved: true,
		});
	}
	return {
		file,
		id,
		cwd,
		scope,
		ownerDirectory: owner.manager.dir,
		transcriptBytes: await fs.readFile(file),
	};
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

function managedScopeFor(file: string, cwd: string): ManagedScope {
	const sessionsRoot = path.resolve(file, "../..");
	const agentDir = path.resolve(sessionsRoot, "..");
	const resolved = resolveManagedScope({ cwd, agentDir, sessionsRoot });
	if (resolved.kind !== "resolved") throw new Error(`Could not resolve managed scope: ${resolved.message}`);
	return resolved.scope;
}

function legacyDirectoryFor(sessionsRoot: string, cwd: string): string {
	return path.join(
		sessionsRoot,
		`--${path
			.resolve(cwd)
			.replace(/^[/\\]/, "")
			.replace(/[/\\:]/g, "-")}--`,
	);
}

function legacyTranscript(id: string, cwd: string): string {
	return `${JSON.stringify({ type: "session", id, timestamp: "2025-01-01T00:00:00Z", cwd })}\n${messageLine("legacy")}`;
}

function retiredTargetEntry(
	file: string,
	id: string,
	cwd: string,
	identity: SessionStorageFileIdentity,
	provenance: "v2" | "legacy" = "v2",
) {
	return {
		path: file,
		sessionId: id,
		cwd,
		provenance,
		identity: {
			canonicalPath: file,
			dev: String(identity.dev),
			ino: String(identity.ino),
			size: identity.size,
			mtimeMs: Number(identity.mtimeNs / 1_000_000n),
			mtimeNs: String(identity.mtimeNs),
			sha256: identity.sha256,
		},
	};
}

function retiredTombstoneRecord(scope: ManagedScope, targets: readonly Record<string, unknown>[], schemaVersion = 3) {
	return {
		schemaVersion,
		state: "retired",
		scope: scopeDigest(scope.platform, scope.canonicalCwd),
		targets,
	};
}

// Pin the v2 listing/open reader independently of the current recovery parser.
// retiredTargetKeys and isRetiredIn match the full stat tuple plus the digest.
function expectHiddenFromV2Reader(record: unknown, scope: ManagedScope, file: string, id: string, cwd: string): void {
	const listing = listManagedCandidates(scope);
	expect(listing.kind).toBe("complete");
	if (listing.kind === "complete")
		expect(listing.owned.some(item => path.resolve(item.path) === path.resolve(file))).toBe(false);
	const { identity } = retiredTargetEntry(file, id, cwd, identityOf(file));
	const { canonicalPath, dev, ino, size, mtimeNs, sha256 } = identity;
	expect(record).toMatchObject({
		schemaVersion: 2,
		state: "retired",
		scope: scopeDigest(scope.platform, scope.canonicalCwd),
		// The old cleanup parser accepts only omitted, v2 or legacy provenance. It
		// must skip this target rather than deriving authority from the current tree.
		targets: [
			{
				path: file,
				sessionId: id,
				cwd,
				provenance: "verified-v2",
				identity: { canonicalPath, dev, ino, size, mtimeNs, sha256 },
			},
		],
	});
}

function operationForManagedFile(scope: ManagedScope, file: string): string {
	const listing = listManagedCandidates(scope);
	if (listing.kind !== "complete") throw new Error(listing.message);
	const candidate = listing.owned.find(item => path.resolve(item.path) === path.resolve(file));
	if (!candidate) throw new Error(`Missing managed candidate for ${file}`);
	const bound = bindManagedCandidateDigest(candidate);
	if (!bound) throw new Error(`Could not bind managed candidate digest for ${file}`);
	return stableOperationName(bound);
}

function expectedTombstonePath(scope: ManagedScope, file: string): string {
	return path.join(
		scope.directoryPath,
		".gjc-managed-session-internal",
		"tombstones",
		`${operationForManagedFile(scope, file)}.json`,
	);
}

async function writeLegacyVerifiedPendingCleanup(
	scope: ManagedScope,
	file: string,
	id: string,
	cwd: string,
	identity: SessionStorageFileIdentity,
) {
	const operation = operationForManagedFile(scope, file);
	const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
	const tombstonePath = path.join(tombstones, `${operation}.json`);
	const plannedArtifactsPath = path.join(path.dirname(file), `.gjc-delete-${operation}-artifacts-1`);
	const plannedTranscriptPath = path.join(path.dirname(file), `.gjc-delete-${operation}-transcript-1`);
	const completedPath = path.join(tombstones, `${operation}.${operation}.cleanup-completed-1.json`);
	const entry = retiredTargetEntry(file, id, cwd, identity);
	const target = { path: file, sessionId: id, cwd, identity: { ...entry.identity, sessionId: id } };
	const receipt = {
		schemaVersion: 3,
		scope: scopeDigest(scope.platform, scope.canonicalCwd),
		tombstone: tombstonePath,
		attempt: 1,
		target,
		artifactsAbsentAtAuthorization: true,
		plannedArtifactsPath,
		plannedTranscriptPath,
	};
	await fs.mkdir(tombstones, { recursive: true, mode: 0o700 });
	const retired = { ...entry, provenance: "verified-v2", artifactsAbsentAtAuthorization: true };
	await fs.writeFile(tombstonePath, `${JSON.stringify(retiredTombstoneRecord(scope, [retired], 2))}\n`, {
		mode: 0o600,
	});
	await fs.writeFile(
		path.join(tombstones, `${operation}.${operation}.cleanup-pending-1.json`),
		`${JSON.stringify({ ...receipt, state: "cleanup_pending" })}\n`,
		{ mode: 0o600 },
	);
	await fs.writeFile(
		path.join(tombstones, `${operation}.${operation}.cleanup-artifacts_removed-1.json`),
		`${JSON.stringify({ ...receipt, state: "artifacts_removed" })}\n`,
		{ mode: 0o600 },
	);
	return { tombstones, tombstonePath, plannedTranscriptPath, completedPath };
}

async function writeLegacyCompletedCleanup(
	scope: ManagedScope,
	file: string,
	id: string,
	cwd: string,
	identity: SessionStorageFileIdentity,
) {
	const fixture = await writeLegacyVerifiedPendingCleanup(scope, file, id, cwd, identity);
	const entry = retiredTargetEntry(file, id, cwd, identity);
	const target = { path: file, sessionId: id, cwd, identity: { ...entry.identity, sessionId: id } };
	await fs.unlink(file);
	await fs.writeFile(
		fixture.completedPath,
		`${JSON.stringify({
			schemaVersion: 1,
			state: "cleanup_completed",
			scope: scopeDigest(scope.platform, scope.canonicalCwd),
			tombstone: fixture.tombstonePath,
			attempt: 1,
			target,
		})}\n`,
		{ mode: 0o600 },
	);
	return { ...fixture, target };
}

async function createMigrationSource() {
	const cwd = path.join(root, "paired-workspace");
	const agentDir = path.join(root, "paired-agent");
	const sessionsRoot = path.join(agentDir, "sessions");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
	const legacyFile = path.join(legacyDirectoryFor(sessionsRoot, cwd), "paired-session.jsonl");
	await fs.mkdir(path.dirname(legacyFile), { recursive: true });
	const id = "paired-session";
	await fs.writeFile(legacyFile, legacyTranscript(id, cwd));
	const resolved = resolveManagedScope({ cwd, agentDir, sessionsRoot });
	if (resolved.kind !== "resolved") throw new Error(`Could not resolve managed scope: ${resolved.message}`);
	const scope = resolved.scope;
	const listing = listManagedCandidates(scope);
	if (listing.kind !== "complete") throw new Error(listing.message);
	const legacy = listing.owned.find(item => path.resolve(item.path) === path.resolve(legacyFile));
	if (!legacy) throw new Error("Missing legacy managed candidate");
	return { legacyFile, legacy, id, cwd, scope };
}

async function createPairedManagedSession() {
	const { legacyFile, legacy, id, cwd, scope } = await createMigrationSource();
	const opened = await managedSessionScope.openManagedCandidateForWrite(scope, legacy);
	if (opened.kind !== "opened") throw new Error(`Could not migrate legacy session: ${opened.message}`);
	return { legacyFile, managedFile: opened.path, id, cwd, scope };
}

describe("deleteSessionTranscript managed contract", () => {
	it("deletes a managed transcript only when the request id, stat, and SHA match", async () => {
		const { file, id } = await createManagedSession();
		const identity = captureTranscriptDeleteIdentity(file);
		expect(identityOf(file)).toEqual(transcriptOnly(identity));

		SessionOwnershipTestHooks.mode = "enforce";
		const result = await deleteSessionTranscript(file, managedOptions(id, identity));

		expect(result).toEqual({ kind: "deleted", transcriptCommitted: true });
		expect(await Bun.file(file).exists()).toBe(false);
		expect((await probeSessionOwners([id])).get(id)).toEqual({ state: "free" });
	});

	it.each([
		"created",
		"replaced",
		"edited in place",
		"approval rewritten after dispatch",
	] as const)("rejects a first delete with changed artifacts: %s", async change => {
		const { file, id, cwd } = await createManagedSession();
		const scope = managedScopeFor(file, cwd);
		const transcript = identityOf(file);
		const bytes = await Bun.file(file).text();
		const directory = file.slice(0, -6);
		const payload = path.join(directory, "nested", "payload.txt");
		if (change !== "created") await Bun.write(payload, "A");
		const approval = { ...captureTranscriptDeleteIdentity(file) };
		if (change === "created") expect(approval.artifacts).toBeNull();
		else expect(typeof approval.artifacts).toBe("string");
		const original = path.join(root, "original");
		if (change === "replaced") await fs.rename(directory, original);
		await fs.mkdir(path.dirname(payload), { recursive: true });
		await fs.writeFile(payload, "new payload B");
		const tree = snapshotTree(directory);
		const current = captureTranscriptDeleteIdentity(file);
		expect(current.artifacts).not.toBe(approval.artifacts);
		expect(identityOf(file)).toEqual(transcript);

		const rejected = expectRejected(file, managedOptions(id, approval));
		if (change === "approval rewritten after dispatch") approval.artifacts = current.artifacts;
		await rejected;
		expectNoTombstones(scope);
		expect(identityOf(file)).toEqual(transcript);
		expect(await Bun.file(file).text()).toBe(bytes);
		expect(snapshotTree(directory)).toEqual(tree);
		expect(await Bun.file(payload).text()).toBe("new payload B");
		if (change === "replaced") expect(await Bun.file(path.join(original, "nested", "payload.txt")).text()).toBe("A");
	});

	it.each(["missing", "forged"] as const)("rejects %s artifact evidence before retirement", async mode => {
		const { file, id, cwd } = await createManagedSession();
		const scope = managedScopeFor(file, cwd);
		const directory = file.slice(0, -6);
		const payload = path.join(directory, "payload.txt");
		await Bun.write(payload, "owned artifact");
		const tree = snapshotTree(directory);
		const transcript = identityOf(file);
		const approval = { ...captureTranscriptDeleteIdentity(file) };
		if (mode === "missing") Reflect.deleteProperty(approval, "artifacts");
		else approval.artifacts = "0".repeat(64);
		await expectRejected(file, managedOptions(id, approval));
		expectNoTombstones(scope);
		expect(identityOf(file)).toEqual(transcript);
		expect(snapshotTree(directory)).toEqual(tree);
		expect(await Bun.file(payload).text()).toBe("owned artifact");
	});

	it("persists the initial cleanup plan for a transcript with artifacts", async () => {
		const { file, id } = await createManagedSession();
		const artifact = path.join(file.slice(0, -6), "payload.txt");
		await Bun.write(artifact, "owned artifact");
		const result = await deleteSessionTranscript(file, managedOptions(id, captureTranscriptDeleteIdentity(file)));
		expect(result).toEqual({ kind: "deleted", transcriptCommitted: true });
		expect(await fs.exists(file)).toBe(false);
		expect(await fs.exists(artifact)).toBe(false);
	});

	it("does not report the transcript committed while artifact cleanup is pending before unlink", async () => {
		const { file, id } = await createManagedSession();
		const artifact = path.join(file.slice(0, -6), "payload.txt");
		await Bun.write(artifact, "owned artifact");
		const identity = captureTranscriptDeleteIdentity(file);
		const transcriptBytes = await Bun.file(file).text();
		const removeTree = vi.spyOn(native, "exactRemoveDirectoryTree").mockReturnValue({
			ok: false,
			code: "access_denied",
		});
		let result: DeleteSessionTranscriptResult;
		try {
			result = await deleteSessionTranscript(file, managedOptions(id, identity));
		} finally {
			removeTree.mockRestore();
		}
		expect(result.kind).toBe("cleanup_pending");
		if (result.kind !== "cleanup_pending") throw new Error("expected cleanup_pending");
		expect(result.phase).toBe("artifacts");
		expect(result.transcriptCommitted).toBe(false);
		expect(result.managedDelete).toMatchObject({ kind: "cleanup_pending", transcriptUnlinked: false });
		expect(await Bun.file(file).text()).toBe(transcriptBytes);
	});

	it("refuses a late artifact directory after the SDK initial plan and preserves both trees on recovery", async () => {
		const { file, id, cwd } = await createManagedSession();
		const identity = captureTranscriptDeleteIdentity(file);
		const transcriptBytes = await Bun.file(file).text();
		const artifactsDir = file.slice(0, -6);
		const scope = managedScopeFor(file, cwd);
		const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
		const latePayload = path.join(artifactsDir, "late", "payload.txt");
		let artifactRootBefore: string[] | undefined;
		let artifactBytesBefore: string | undefined;
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = async event => {
			if (artifactRootBefore || event.flow !== "direct" || event.stage !== "initial") return;
			await fs.mkdir(path.join(artifactsDir, "late"), { recursive: true });
			await Bun.write(latePayload, "late artifact");
			artifactRootBefore = snapshotTree(artifactsDir);
			artifactBytesBefore = await Bun.file(latePayload).text();
		};
		let sdkError: unknown;
		try {
			sdkError = await deleteSessionTranscript(file, managedOptions(id, identity)).catch(error => error);
		} finally {
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
		}
		if (!artifactRootBefore || artifactBytesBefore === undefined) throw new Error("Late artifact was not injected");
		expect(artifactBytesBefore).toBe("late artifact");
		expect(snapshotTree(artifactsDir)).toEqual(artifactRootBefore);
		expect(await Bun.file(latePayload).text()).toBe(artifactBytesBefore);
		expect(sdkError).toBeInstanceOf(Error);
		expect((sdkError as Error).message).toContain("Artifact directory appeared after absence authorization");
		const pendingNames = (await fs.readdir(tombstones)).filter(name => name.includes(".cleanup-pending-"));
		expect(pendingNames.length).toBeGreaterThan(0);
		const pendingRecords = await Promise.all(
			pendingNames.map(
				async name => JSON.parse(await fs.readFile(path.join(tombstones, name), "utf8")) as Record<string, unknown>,
			),
		);
		for (const record of pendingRecords) expect(record.artifactsAbsentAtAuthorization).toBe(true);
		expect(identityOf(file)).toEqual(transcriptOnly(identity));
		expect(await Bun.file(file).text()).toBe(transcriptBytes);
		expect((await fs.readdir(tombstones)).some(name => name.includes(".cleanup-completed-"))).toBe(false);

		const recovered = await managedSessionScope.prepareManagedSessionScopeForWrite(scope);
		expect(recovered.kind).toBe("error");
		expect(identityOf(file)).toEqual(transcriptOnly(identity));
		expect(await Bun.file(file).text()).toBe(transcriptBytes);
		expect(snapshotTree(artifactsDir)).toEqual(artifactRootBefore);
		expect(await Bun.file(latePayload).text()).toBe(artifactBytesBefore);
		const afterRecoveryNames = (await fs.readdir(tombstones)).filter(name => name.includes(".cleanup-pending-"));
		expect(afterRecoveryNames).toEqual(pendingNames);
		const afterRecoveryRecords = await Promise.all(
			afterRecoveryNames.map(
				async name => JSON.parse(await fs.readFile(path.join(tombstones, name), "utf8")) as Record<string, unknown>,
			),
		);
		for (const record of afterRecoveryRecords) expect(record.artifactsAbsentAtAuthorization).toBe(true);
		expect((await fs.readdir(tombstones)).some(name => name.includes(".cleanup-completed-"))).toBe(false);
	});

	it("refuses to delete while a same-process SessionManager holds the transcript", async () => {
		const { file, id, manager } = await createLiveManagedSession();
		try {
			const identity = captureTranscriptDeleteIdentity(file);
			const leaf = manager.getLeafId();
			let refusal: unknown;
			ManagedSessionScopeTestHooks.beforeManagedLockRelease = async () => {
				if (refusal) return;
				try {
					manager.appendMessage({ role: "user", content: "blocked write", timestamp: Date.now() });
				} catch (error) {
					refusal = error;
				}
			};
			const error = await deleteSessionTranscript(file, managedOptions(id, identity)).catch(value => value);
			expect(error).toBeInstanceOf(SessionDeleteVerificationError);
			expect((error as Error).message).toContain("live session manager");
			expect(refusal).toBeInstanceOf(ManagedSessionDeletionInProgressError);
			expect(manager.getLeafId()).toBe(leaf);
			expect(manager.getLatchedPersistenceFailure()).toBeUndefined();
			expect(captureTranscriptDeleteIdentity(file)).toEqual(identity);

			manager.appendMessage({ role: "user", content: "after refused delete", timestamp: Date.now() });
			await manager.flush();
			expect(await Bun.file(file).exists()).toBe(true);
			const transcript = await Bun.file(file).text();
			expect(transcript).not.toContain("blocked write");
			expect(transcript).toContain("after refused delete");
		} finally {
			ManagedSessionScopeTestHooks.beforeManagedLockRelease = undefined;
			await manager.close();
		}
	});

	it("refuses a same-process managed open while verified deletion is in progress", async () => {
		const { file, id, cwd } = await createManagedSession();
		const identity = captureTranscriptDeleteIdentity(file);
		const sessionsRoot = path.resolve(file, "../..");
		const agentDir = path.resolve(sessionsRoot, "..");
		const destination = SessionManager.managedDestination(cwd, agentDir);
		if (destination.kind !== "managed") throw new Error("expected a managed destination");
		let attempted = false;
		let opened: SessionManager | undefined;
		let openError: unknown;
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = async event => {
			if (attempted || event.flow !== "direct" || event.stage !== "initial") return;
			attempted = true;
			try {
				opened = await SessionManager.open(file, destination, new FileSessionStorage(), "copy-retain", "shadow", {
					surface: "sdk",
					mode: "off",
				});
			} catch (error) {
				openError = error;
			}
		};
		let result: DeleteSessionTranscriptResult;
		try {
			result = await deleteSessionTranscript(file, managedOptions(id, identity));
		} finally {
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
			if (opened) await opened.close();
		}
		expect(attempted).toBe(true);
		expect(opened).toBeUndefined();
		expect(openError).toBeInstanceOf(Error);
		expect((openError as Error).message).toContain("deletion is in progress");
		expect(result).toEqual({ kind: "deleted", transcriptCommitted: true });
		expect(await fs.exists(file)).toBe(false);
	});

	it("refuses setSessionFile while verified deletion holds the transcript barrier", async () => {
		const target = await createManagedSession();
		const live = await createLiveManagedSession();
		const identity = captureTranscriptDeleteIdentity(target.file);
		let switchError: unknown;
		let attempted = false;
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = async event => {
			if (attempted || event.flow !== "direct" || event.stage !== "initial") return;
			attempted = true;
			switchError = await live.manager.setSessionFile(target.file).catch(error => error);
		};
		try {
			const result = await deleteSessionTranscript(target.file, managedOptions(target.id, identity));
			expect(attempted).toBe(true);
			expect(switchError).toBeInstanceOf(Error);
			expect((switchError as Error).message).toContain("deletion is in progress");
			expect(result).toEqual({ kind: "deleted", transcriptCommitted: true });
			expect(await fs.exists(target.file)).toBe(false);
			expect(live.manager.getSessionId()).toBe(live.id);
			expect(live.manager.getSessionFile()).toBe(live.file);

			live.manager.appendMessage({ role: "user", content: "after refused switch", timestamp: Date.now() });
			await live.manager.flush();
			expect(await fs.exists(target.file)).toBe(false);
			expect(await Bun.file(live.file).text()).toContain("after refused switch");
		} finally {
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
			await live.manager.close();
		}
	});

	it("waits for an in-flight setSessionFile before refusing deletion for the live owner", async () => {
		const target = await createManagedSession();
		const live = await createLiveManagedSession();
		const identity = captureTranscriptDeleteIdentity(target.file);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const samePath = (left: string, right: string) => path.resolve(left) === path.resolve(right);
		let paused = false;
		SessionManagerTestHooks.beforeManagedSwitchIdentity = async file => {
			if (paused || !samePath(file, target.file)) return;
			paused = true;
			entered.resolve();
			await release.promise;
		};
		const switching = live.manager.setSessionFile(target.file);
		try {
			await entered.promise;
			const deletion = deleteSessionTranscript(target.file, managedOptions(target.id, identity));
			const first = await Promise.race([
				deletion.then(() => "settled" as const),
				Bun.sleep(25).then(() => "waiting" as const),
			]);
			expect(first).toBe("waiting");
			expect(await fs.exists(target.file)).toBe(true);
			release.resolve();
			await switching;
			const deleteError = await deletion.catch(error => error);
			expect(deleteError).toBeInstanceOf(SessionDeleteVerificationError);
			expect((deleteError as Error).message).toContain("live session manager");
			expect(await fs.exists(target.file)).toBe(true);
			expect(live.manager.getSessionId()).toBe(target.id);
			live.manager.appendMessage({ role: "user", content: "after refused delete", timestamp: Date.now() });
			await live.manager.flush();
			expect(await Bun.file(target.file).text()).toContain("after refused delete");
		} finally {
			release.resolve();
			await switching.catch(() => {});
			SessionManagerTestHooks.beforeManagedSwitchIdentity = undefined;
			await live.manager.close();
		}
	});

	it("deletes a managed transcript requested through a case-variant leaf spelling", async () => {
		const { file, id } = await createManagedSession();
		const variant = caseVariantTranscriptPath(file);
		if (!variant || !isCaseInsensitive(path.dirname(file))) return;
		const identity = captureTranscriptDeleteIdentity(file);
		const result = await deleteSessionTranscript(variant, managedOptions(id, identity));
		expect(result).toEqual({ kind: "deleted", transcriptCommitted: true });
		expect(await fs.exists(file)).toBe(false);
	});

	it("deletes a managed transcript requested through an uppercase .JSONL spelling", async () => {
		const { file, id } = await createManagedSession();
		const directory = path.dirname(file);
		if (!isCaseInsensitive(directory)) return;
		const alias = path.join(directory, `${path.basename(file, ".jsonl")}.JSONL`);
		expect(await Bun.file(alias).exists()).toBe(true);
		const identity = captureTranscriptDeleteIdentity(file);
		const result = await deleteSessionTranscript(alias, managedOptions(id, identity));
		expect(result).toEqual({ kind: "deleted", transcriptCommitted: true });
		expect(await fs.exists(file)).toBe(false);
	});

	it("returns absent for a missing uppercase .JSONL retry", async () => {
		const { file, id, cwd } = await createManagedSession();
		const scope = managedScopeFor(file, cwd);
		const identity = captureTranscriptDeleteIdentity(file);
		await fs.rm(file);
		const alias = `${file.slice(0, -6)}.JSONL`;
		expect(await deleteSessionTranscript(alias, managedOptions(id, identity))).toEqual({
			kind: "absent",
			transcriptCommitted: false,
		});
		expectNoTombstones(scope);
	});

	it("does not authorize a real uppercase-only .JSONL entry", async () => {
		const { file, id, cwd } = await createManagedSession();
		const scope = managedScopeFor(file, cwd);
		const identity = captureTranscriptDeleteIdentity(file);
		const uppercase = `${file.slice(0, -6)}.JSONL`;
		const temporary = `${file}.tmp`;
		await fs.rename(file, temporary);
		await fs.rename(temporary, uppercase);
		expect(await fs.readdir(path.dirname(file))).toContain(path.basename(uppercase));
		await expectRejected(uppercase, managedOptions(id, identity), "containment");
		expect(identityOf(uppercase)).toEqual(transcriptOnly(identity));
		expectNoTombstones(scope);
	});

	it.each([
		"source",
		"destination",
		"renamed source",
		"renamed destination",
	] as const)("keeps the published migration %s busy after interruption", async endpoint => {
		const { legacyFile, legacy, id, cwd, scope } = await createMigrationSource();
		const bytes = legacyTranscript(id, cwd);
		const realPublish = managedSessionStorage.publishManagedFileNoReplace;
		let published: string | undefined;
		const publish = vi
			.spyOn(managedSessionStorage, "publishManagedFileNoReplace")
			.mockImplementation(async (...args) => {
				const result = await realPublish(...args);
				// Stop after the durable publication, not the earlier destination-copy hook.
				if (new TextDecoder().decode(args[1]).includes('"state":"published"')) {
					published = args[0];
					throw new Error("interrupted_after_publication");
				}
				return result;
			});
		try {
			const opened = await managedSessionScope.openManagedCandidateForWrite(scope, legacy);
			expect(opened).toMatchObject({ kind: "error", message: "interrupted_after_publication" });
		} finally {
			publish.mockRestore();
		}
		if (!published) throw new Error("Missing published migration receipt");
		const receipt = await Bun.file(published).text();
		const { destination } = JSON.parse(receipt) as { destination: { path: string } };
		const sourceIdentity = identityOf(legacyFile);
		const destinationIdentity = identityOf(destination.path);
		const source = endpoint.endsWith("source");
		const original = source ? legacyFile : destination.path;
		let file = original;
		if (endpoint.startsWith("renamed")) {
			file = caseVariantTranscriptPath(original) ?? path.join(path.dirname(original), "renamed.jsonl");
			await fs.rename(original, `${original}.tmp`);
			await fs.rename(`${original}.tmp`, file);
		}
		const error = await deleteSessionTranscript(
			file,
			managedOptions(id, captureTranscriptDeleteIdentity(file)),
		).catch(value => value);
		expect(error).toBeInstanceOf(SessionMigrationBusyError);
		expect(error).toMatchObject({ code: "migration_busy" });
		expectNoTombstones(scope);
		expect(await Bun.file(published).text()).toBe(receipt);
		const sourceFile = source ? file : legacyFile;
		const destinationFile = source ? destination.path : file;
		expect(identityOf(sourceFile)).toEqual(sourceIdentity);
		expect(identityOf(destinationFile)).toEqual(destinationIdentity);
		expect(await Bun.file(sourceFile).text()).toBe(bytes);
		expect(await Bun.file(destinationFile).text()).toBe(bytes);
	});

	it.each(["unreadable receipt", "renamed copy"])("protects the prepared-only migration: %s", async change => {
		const { legacyFile, legacy, id, scope } = await createMigrationSource();
		let copy: string | undefined;
		ManagedSessionScopeTestHooks.afterMigrationDestinationPublished = async event => {
			copy = event.destinationPath;
			throw new Error("interrupted_before_publication");
		};
		const opened = await managedSessionScope.openManagedCandidateForWrite(scope, legacy);
		expect(opened).toMatchObject({ kind: "error", message: "interrupted_before_publication" });
		if (!copy) throw new Error("Missing migration copy");
		const source = identityOf(legacyFile);
		if (change === "renamed copy") {
			const alias = caseVariantTranscriptPath(copy) ?? path.join(path.dirname(copy), "renamed.jsonl");
			await fs.rename(copy, `${copy}.tmp`);
			await fs.rename(`${copy}.tmp`, alias);
			copy = alias;
		}
		const approval = captureTranscriptDeleteIdentity(copy);
		const read = inspection.captureManagedFileNoFollow;
		let refused = false;
		const spy = vi.spyOn(inspection, "captureManagedFileNoFollow").mockImplementation((file, ...args) => {
			if (change === "unreadable receipt" && file.endsWith(".prepared.json")) {
				refused = true;
				throw Object.assign(new Error("receipt unavailable"), { code: "EIO" });
			}
			return read(file, ...args);
		});
		try {
			await expect(deleteSessionTranscript(copy, managedOptions(id, approval))).rejects.toBeInstanceOf(
				SessionMigrationBusyError,
			);
		} finally {
			spy.mockRestore();
		}
		expect(refused).toBe(change === "unreadable receipt");
		expectNoTombstones(scope);
		expect(identityOf(legacyFile)).toEqual(source);
		expect(identityOf(copy)).toEqual(transcriptOnly(approval));
	});

	it("refuses verified deletion across legacy migration publication and commit", async () => {
		const cwd = path.join(root, "migration-race-workspace");
		const agentDir = path.join(root, "migration-race-agent");
		const sessionsRoot = path.join(agentDir, "sessions");
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
		const legacyFile = path.join(legacyDirectoryFor(sessionsRoot, cwd), "race-session.jsonl");
		await fs.mkdir(path.dirname(legacyFile), { recursive: true });
		const id = "migration-race-session";
		const legacyBytes = legacyTranscript(id, cwd);
		await fs.writeFile(legacyFile, legacyBytes);
		const resolved = resolveManagedScope({ cwd, agentDir, sessionsRoot });
		if (resolved.kind !== "resolved") throw new Error(`Could not resolve managed scope: ${resolved.message}`);
		const scope = resolved.scope;
		const listing = listManagedCandidates(scope);
		if (listing.kind !== "complete") throw new Error(listing.message);
		const legacy = listing.owned.find(item => path.resolve(item.path) === path.resolve(legacyFile));
		if (!legacy) throw new Error("Missing legacy managed candidate");
		let destination: string | undefined;
		const deletions: unknown[] = [];
		const attemptDeletion = async (destinationPath: string) => {
			destination = destinationPath;
			try {
				await deleteSessionTranscript(
					destinationPath,
					managedOptions(id, captureTranscriptDeleteIdentity(destinationPath)),
				);
			} catch (error) {
				deletions.push(error);
			}
		};
		ManagedSessionScopeTestHooks.afterMigrationDestinationPublished = async event => {
			await attemptDeletion(event.destinationPath);
		};
		ManagedSessionScopeTestHooks.afterMigrationCommitted = async event => {
			await attemptDeletion(event.destinationPath);
		};
		const opened = await managedSessionScope.openManagedCandidateForWrite(scope, legacy);
		expect(deletions).toHaveLength(2);
		for (const deletion of deletions) expect(deletion).toBeInstanceOf(SessionMigrationBusyError);
		expect(opened.kind).toBe("opened");
		if (opened.kind !== "opened" || !destination) throw new Error("Migration did not complete");
		expect(opened.path).toBe(destination);
		expect(await Bun.file(destination).text()).toBe(legacyBytes);
		expect(await Bun.file(legacyFile).text()).toBe(legacyBytes);
		const tombstones = await fs
			.readdir(path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones"))
			.catch(() => []);
		expect(tombstones).toEqual([]);
	});

	it("refuses concurrent case-alias opens while verified deletion is in progress", async () => {
		const { file, id, cwd } = await createManagedSession();
		const variant = caseVariantTranscriptPath(file);
		if (!variant || !isCaseInsensitive(path.dirname(file))) return;
		const identity = captureTranscriptDeleteIdentity(file);
		const sessionsRoot = path.resolve(file, "../..");
		const agentDir = path.resolve(sessionsRoot, "..");
		const destination = SessionManager.managedDestination(cwd, agentDir);
		if (destination.kind !== "managed") throw new Error("expected a managed destination");
		let attempted = false;
		const opened: SessionManager[] = [];
		const openErrors: unknown[] = [];
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = async event => {
			if (attempted || event.flow !== "direct" || event.stage !== "initial") return;
			attempted = true;
			for (const alias of [file, variant]) {
				try {
					opened.push(
						await SessionManager.open(alias, destination, new FileSessionStorage(), "copy-retain", "shadow", {
							surface: "sdk",
							mode: "off",
						}),
					);
				} catch (error) {
					openErrors.push(error);
				}
			}
		};
		let result: DeleteSessionTranscriptResult;
		try {
			result = await deleteSessionTranscript(variant, managedOptions(id, identity));
		} finally {
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
			for (const manager of opened) await manager.close();
		}
		expect(attempted).toBe(true);
		expect(opened).toEqual([]);
		expect(openErrors).toHaveLength(2);
		for (const error of openErrors) {
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toContain("deletion is in progress");
		}
		expect(result).toEqual({ kind: "deleted", transcriptCommitted: true });
		expect(await fs.exists(file)).toBe(false);
	});

	it.each([
		["σ.jsonl", "ς.jsonl"],
		["ab.jsonl", `a${String.fromCodePoint(0x200d)}b.jsonl`],
		["ß.jsonl", "ẞ.jsonl"],
		["É.jsonl", "é.jsonl"],
	])("keeps the barrier stable without an existing leaf: %s and %s", async (leaf, alias) => {
		const release = await acquireManagedSessionDeleteBarrier(leaf);
		try {
			expect(() => enterManagedSessionOpenBarrier(alias)()).toThrow(ManagedSessionDeletionInProgressError);
			enterManagedSessionOpenBarrier("other.jsonl")();
		} finally {
			release();
		}
		enterManagedSessionOpenBarrier(alias)();
	});

	it("keeps an actual case-sensitive sibling transcript usable during deletion before and after the first unlink", async () => {
		const directory = path.join(root, "case-sensitive-sibling");
		await fs.mkdir(directory, { recursive: true });
		const deleted = path.join(directory, "A.jsonl");
		const survivor = path.join(directory, "a.jsonl");
		await Bun.write(deleted, messageLine("deleted transcript"));
		await Bun.write(survivor, messageLine("survivor transcript"));
		const entries = await fs.readdir(directory);
		if (!entries.includes("A.jsonl") || !entries.includes("a.jsonl")) return;
		const deletedStat = syncFs.lstatSync(deleted, { bigint: true });
		const survivorStat = syncFs.lstatSync(survivor, { bigint: true });
		expect([deletedStat.dev, deletedStat.ino]).not.toEqual([survivorStat.dev, survivorStat.ino]);
		const survivorBytes = await Bun.file(survivor).text();
		const assertSurvivorUsable = () => {
			assertNoManagedSessionDeletionInProgress(survivor);
			enterManagedSessionOpenBarrier(survivor)();
		};
		const release = await acquireManagedSessionDeleteBarrier(deleted);
		try {
			expect(() => assertNoManagedSessionDeletionInProgress(deleted)).toThrow(ManagedSessionDeletionInProgressError);
			assertSurvivorUsable();
			await fs.unlink(deleted);
			expect(() => assertNoManagedSessionDeletionInProgress(deleted)).toThrow(ManagedSessionDeletionInProgressError);
			assertSurvivorUsable();
		} finally {
			release();
		}
		expect(await fs.exists(survivor)).toBe(true);
		expect(await Bun.file(survivor).text()).toBe(survivorBytes);
		assertNoManagedSessionDeletionInProgress(survivor);
	});

	it("keeps a live short sibling usable when the deletion has no captured alias", async () => {
		const directory = path.join(root, "short-sibling");
		await fs.mkdir(directory, { recursive: true });
		const missing = path.join(directory, "missing-managed-target.jsonl");
		const sibling = path.join(directory, "unrelated-managed-sibling.jsonl");
		await Bun.write(sibling, messageLine("surviving sibling"));
		// Exercise a real alias on NTFS when available. A regular short leaf
		// supplies the same fallback inputs on volumes without 8.3 support.
		const alternate = windowsTranscriptShortName(sibling);
		const key = alternate ?? path.join(directory, "UNRELA~1.JSO");
		if (!alternate) await Bun.write(key, messageLine("short sibling"));
		const unknown = path.join(directory, "MISSIN~1.JSO");
		const release = await acquireManagedSessionDeleteBarrier(missing);
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		try {
			// Only the synchronous fallback is platform-specific; never run Win32
			// alias discovery on another OS or yield with the platform overridden.
			if (process.platform !== "win32") Object.defineProperty(process, "platform", { value: "win32" });
			expect(() => enterManagedSessionOpenBarrier(unknown)()).toThrow(ManagedSessionDeletionInProgressError);
			expect(() => assertNoManagedSessionDeletionInProgress(missing)).toThrow(ManagedSessionDeletionInProgressError);
			assertNoManagedSessionDeletionInProgress(key);
			enterManagedSessionOpenBarrier(key)();
		} finally {
			Object.defineProperty(process, "platform", platform);
			release();
		}
		enterManagedSessionOpenBarrier(unknown)();
	});

	it.skipIf(process.platform !== "win32")(
		"blocks the real Windows 8.3 short alias before and after unlink until the delete barrier releases",
		async () => {
			const directory = path.join(root, "windows-short-name");
			await fs.mkdir(directory, { recursive: true });
			const longPath = path.join(directory, "managed-transcript-long-name.jsonl");
			await Bun.write(longPath, messageLine("short alias transcript"));
			const shortPath = windowsTranscriptShortName(longPath);
			// A volume without 8.3 aliases has no distinct short name to exercise.
			if (shortPath === undefined) return;
			expect(shortPath).not.toBe(longPath);
			expect(await fs.exists(shortPath)).toBe(true);
			// Insert an unrelated open first. A missing short leaf must still select
			// the captured deletion, not the first possible alias in insertion order.
			const sibling = path.join(directory, "B.jsonl");
			await Bun.write(sibling, messageLine("other transcript"));
			const closeSibling = enterManagedSessionOpenBarrier(sibling);
			const release = await acquireManagedSessionDeleteBarrier(longPath);
			try {
				expect(() => enterManagedSessionOpenBarrier(shortPath)()).toThrow(ManagedSessionDeletionInProgressError);
				expect(() => assertNoManagedSessionDeletionInProgress(shortPath)).toThrow(
					ManagedSessionDeletionInProgressError,
				);
				await fs.unlink(longPath);
				expect(await fs.exists(shortPath)).toBe(false);
				expect(() => enterManagedSessionOpenBarrier(shortPath)()).toThrow(ManagedSessionDeletionInProgressError);
				expect(() => assertNoManagedSessionDeletionInProgress(shortPath)).toThrow(
					ManagedSessionDeletionInProgressError,
				);
				assertNoManagedSessionDeletionInProgress(sibling);
			} finally {
				release();
				closeSibling();
			}
			assertNoManagedSessionDeletionInProgress(shortPath);
			enterManagedSessionOpenBarrier(shortPath)();
		},
	);

	it("rejects a verified Unicode filesystem alias before and after unlink", async () => {
		const { file: original, id, cwd } = await createManagedSession();
		const directory = path.dirname(original);
		const file = path.join(directory, `É-${path.basename(original)}`);
		const alias = path.join(directory, `É-${path.basename(original)}`);
		await fs.rename(original, file);
		const actual = await fs.stat(file, { bigint: true });
		if (!(await fs.exists(alias))) return;
		const alternate = await fs.stat(alias, { bigint: true });
		expect([actual.dev, actual.ino]).toEqual([alternate.dev, alternate.ino]);
		const destination = SessionManager.managedDestination(cwd, path.resolve(directory, "../.."));
		const attempts: boolean[] = [];
		const verify = async () => {
			attempts.push(await fs.exists(file));
			await expect(
				SessionManager.open(alias, destination, new FileSessionStorage(), "copy-retain", "shadow", {
					surface: "sdk",
					mode: "off",
				}),
			).rejects.toBeInstanceOf(ManagedSessionDeletionInProgressError);
		};
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = async event => {
			if (event.flow === "direct" && event.stage === "initial" && !attempts.length) await verify();
		};
		ManagedSessionScopeTestHooks.beforeManagedLockRelease = async () => {
			if (attempts.length === 1 && !(await fs.exists(file))) await verify();
		};
		try {
			expect(
				await deleteSessionTranscript(file, managedOptions(id, captureTranscriptDeleteIdentity(file))),
			).toMatchObject({ kind: "deleted" });
		} finally {
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
			ManagedSessionScopeTestHooks.beforeManagedLockRelease = undefined;
		}
		expect(attempts).toEqual([true, false]);
		expect(await fs.exists(alias)).toBe(false);
	});

	it("keeps refusing case-alias opens after the verified transcript is unlinked", async () => {
		const { file, id, cwd } = await createManagedSession();
		const variant = caseVariantTranscriptPath(file);
		if (!variant || !isCaseInsensitive(path.dirname(file))) return;
		const identity = captureTranscriptDeleteIdentity(file);
		const sessionsRoot = path.resolve(file, "../..");
		const agentDir = path.resolve(sessionsRoot, "..");
		const destination = SessionManager.managedDestination(cwd, agentDir);
		if (destination.kind !== "managed") throw new Error("expected a managed destination");
		let attempted = false;
		let opened: SessionManager | undefined;
		let openError: unknown;
		ManagedSessionScopeTestHooks.beforeManagedLockRelease = async () => {
			if (attempted || (await fs.exists(file))) return;
			attempted = true;
			try {
				opened = await SessionManager.open(
					variant,
					destination,
					new FileSessionStorage(),
					"copy-retain",
					"shadow",
					{
						surface: "sdk",
						mode: "off",
					},
				);
			} catch (error) {
				openError = error;
			}
		};
		let result: DeleteSessionTranscriptResult;
		try {
			result = await deleteSessionTranscript(file, managedOptions(id, identity));
		} finally {
			ManagedSessionScopeTestHooks.beforeManagedLockRelease = undefined;
			if (opened) await opened.close();
		}
		expect(attempted).toBe(true);
		expect(opened).toBeUndefined();
		expect(openError).toBeInstanceOf(Error);
		expect((openError as Error).message).toContain("deletion is in progress");
		expect(result).toEqual({ kind: "deleted", transcriptCommitted: true });
		expect(await fs.exists(file)).toBe(false);
	});

	it("refuses a case-variant switch while verified deletion holds the transcript barrier", async () => {
		const target = await createManagedSession();
		const variant = caseVariantTranscriptPath(target.file);
		if (!variant || !isCaseInsensitive(path.dirname(target.file))) return;
		const live = await createLiveManagedSession();
		const identity = captureTranscriptDeleteIdentity(target.file);
		let switchError: unknown;
		let attempted = false;
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = async event => {
			if (attempted || event.flow !== "direct" || event.stage !== "initial") return;
			attempted = true;
			switchError = await live.manager.setSessionFile(variant).catch(error => error);
		};
		try {
			const result = await deleteSessionTranscript(target.file, managedOptions(target.id, identity));
			expect(attempted).toBe(true);
			expect(switchError).toBeInstanceOf(Error);
			expect((switchError as Error).message).toContain("deletion is in progress");
			expect(result).toEqual({ kind: "deleted", transcriptCommitted: true });
			expect(await fs.exists(target.file)).toBe(false);
			expect(live.manager.getSessionId()).toBe(live.id);
			expect(live.manager.getSessionFile()).toBe(live.file);
			live.manager.appendMessage({ role: "user", content: "after refused case switch", timestamp: Date.now() });
			await live.manager.flush();
			expect(await fs.exists(target.file)).toBe(false);
			expect(await Bun.file(live.file).text()).toContain("after refused case switch");
		} finally {
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
			await live.manager.close();
		}
	});

	it("refuses deletion for a live manager switched through a case-variant leaf spelling", async () => {
		const target = await createManagedSession();
		const variant = caseVariantTranscriptPath(target.file);
		if (!variant || !isCaseInsensitive(path.dirname(target.file))) return;
		const live = await createLiveManagedSession();
		try {
			await live.manager.setSessionFile(variant);
			expect(live.manager.getSessionId()).toBe(target.id);
			const identity = captureTranscriptDeleteIdentity(target.file);
			const error = await deleteSessionTranscript(target.file, managedOptions(target.id, identity)).catch(
				value => value,
			);
			expect(error).toBeInstanceOf(SessionDeleteVerificationError);
			expect((error as Error).message).toContain("live session manager");
			expect(await fs.exists(target.file)).toBe(true);
			live.manager.appendMessage({
				role: "user",
				content: "after refused case switch delete",
				timestamp: Date.now(),
			});
			await live.manager.flush();
			expect(await Bun.file(target.file).text()).toContain("after refused case switch delete");
		} finally {
			await live.manager.close();
		}
	});

	it("rolls back queued title writes during deletion and resumes after barrier release", async () => {
		const { file, manager } = await createLiveManagedSession();
		try {
			const title = manager.getSessionName();
			const headerTitle = manager.getHeader()?.title;
			const release = await acquireManagedSessionDeleteBarrier(file);
			try {
				await expect(manager.setSessionName("blocked title")).rejects.toBeInstanceOf(
					ManagedSessionDeletionInProgressError,
				);
				expect(manager.getSessionName()).toBe(title);
				expect(manager.getHeader()?.title).toBe(headerTitle);
				expect(manager.getLatchedPersistenceFailure()).toBeUndefined();
			} finally {
				release();
			}
			expect(await manager.setSessionName("retry title")).toBe(true);
			await manager.flush();
			const transcript = await Bun.file(file).text();
			expect(transcript).not.toContain("blocked title");
			expect(transcript).toContain("retry title");
		} finally {
			await manager.close();
		}
	});

	it("keeps a manual title committed by an earlier rewrite when deletion blocks its queued patch", async () => {
		const { file, manager } = await createLiveManagedSession();
		let release: (() => void) | undefined;
		const expectCommittedTitle = async () => {
			const expected = { title: "manual title", titleSource: "user" } as const;
			expect(manager.getSessionName()).toBe(expected.title);
			expect(manager.titleSource).toBe(expected.titleSource);
			expect(manager.getHeader()).toMatchObject(expected);
			const [header] = (await Bun.file(file).text()).split("\n", 1);
			expect(JSON.parse(header!)).toMatchObject(expected);
		};
		try {
			await manager.setSessionName("original title", "auto");
			SessionManagerTestHooks.beforeTitlePatchPersistence = async () => {
				release = await acquireManagedSessionDeleteBarrier(file);
			};
			// The title is applied in memory while the preceding rewrite is still preparing its input.
			await Promise.all([
				manager.rewriteEntries(),
				expect(manager.setSessionName("manual title", "user")).rejects.toBeInstanceOf(
					ManagedSessionDeletionInProgressError,
				),
			]);
			await expectCommittedTitle();
			expect(manager.getLatchedPersistenceFailure()).toBeUndefined();
			release?.();
			release = undefined;
			SessionManagerTestHooks.beforeTitlePatchPersistence = undefined;
			expect(await manager.setSessionName("automatic replacement", "auto")).toBe(false);
			await manager.rewriteEntries();
			await expectCommittedTitle();
		} finally {
			SessionManagerTestHooks.beforeTitlePatchPersistence = undefined;
			release?.();
			await manager.close();
		}
	});

	it("deletes a default global managed transcript whose header cwd is HOME", async () => {
		const home = path.join(root, "home");
		const agentDir = path.join(home, ".gjc", "agent");
		await fs.mkdir(home, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
		const destination = SessionManager.managedDestination(home, agentDir);
		if (destination.kind !== "managed") throw new Error("expected a managed destination");
		const manager = SessionManager.create(home, destination);
		manager.appendMessage({ role: "user", content: "question", timestamp: Date.now() });
		await manager.ensureOnDisk();
		await manager.flush();
		const file = manager.getSessionFile();
		const id = manager.getSessionId();
		if (!file) throw new Error("expected a managed session file");
		await manager.close();
		const identity = captureTranscriptDeleteIdentity(file);
		expect(path.resolve(file).startsWith(path.join(home, ".gjc", "agent", "sessions"))).toBe(true);

		SessionOwnershipTestHooks.mode = "enforce";
		const result = await deleteSessionTranscript(file, managedOptions(id, identity));
		expect(result).toEqual({ kind: "deleted", transcriptCommitted: true });
		expect(await fs.exists(file)).toBe(false);
	});

	it("deletes a managed transcript under a verified custom agentDir nested in the workspace .gjc", async () => {
		const workspace = path.join(root, "custom-agent-workspace");
		const agentDir = path.join(workspace, ".gjc", "custom-agent");
		await fs.mkdir(workspace, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
		const destination = SessionManager.managedDestination(workspace, agentDir);
		if (destination.kind !== "managed") throw new Error("expected a managed destination");
		const manager = SessionManager.create(workspace, destination);
		manager.appendMessage({ role: "user", content: "question", timestamp: Date.now() });
		await manager.ensureOnDisk();
		await manager.flush();
		const file = manager.getSessionFile();
		const id = manager.getSessionId();
		if (!file) throw new Error("expected a managed session file");
		await manager.close();
		const identity = captureTranscriptDeleteIdentity(file);
		expect(path.resolve(file).startsWith(path.join(workspace, ".gjc", "custom-agent", "sessions"))).toBe(true);

		SessionOwnershipTestHooks.mode = "enforce";
		const result = await deleteSessionTranscript(file, managedOptions(id, identity));
		expect(result).toEqual({ kind: "deleted", transcriptCommitted: true });
		expect(await fs.exists(file)).toBe(false);
	});

	it("refuses identity-bound deletion of a genuinely project-local transcript", async () => {
		const workspace = path.join(root, "project-local");
		const sessionsDir = path.join(workspace, ".gjc", "sessions");
		await fs.mkdir(sessionsDir, { recursive: true });
		const id = "project-local-session";
		const file = path.join(sessionsDir, `${id}.jsonl`);
		await Bun.write(
			file,
			`${JSON.stringify({ type: "session", version: 3, id, timestamp: "2025-01-01T00:00:00Z", cwd: workspace })}\n${messageLine("project")}`,
		);
		const identity = captureTranscriptDeleteIdentity(file);

		await expectRejected(file, managedOptions(id, identity), "containment");
		expect(await Bun.file(file).exists()).toBe(true);
	});

	it("refuses an unowned transcript in a custom agentDir-shaped project path without a prepared scope", async () => {
		const workspace = path.join(root, "unowned-custom-workspace");
		const agentDir = path.join(workspace, ".gjc", "custom-agent");
		const sessionsRoot = path.join(agentDir, "sessions");
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
		await fs.mkdir(sessionsRoot, { recursive: true, mode: 0o700 });
		const resolved = resolveManagedScope({ cwd: workspace, agentDir, sessionsRoot });
		if (resolved.kind !== "resolved") throw new Error(`Could not resolve managed scope: ${resolved.message}`);
		const id = "unowned-custom-session";
		const file = path.join(resolved.scope.directoryPath, `${id}.jsonl`);
		await fs.mkdir(resolved.scope.directoryPath, { recursive: true, mode: 0o700 });
		await fs.writeFile(
			file,
			`${JSON.stringify({ type: "session", version: 3, id, timestamp: "2025-01-01T00:00:00Z", cwd: workspace })}\n${messageLine("unowned")}`,
			{ mode: 0o600 },
		);
		const identity = captureTranscriptDeleteIdentity(file);

		await expectRejected(file, managedOptions(id, identity), "containment");
		expect(await Bun.file(file).exists()).toBe(true);
	});

	it("hides the transcript from v2 readers and records artifact absence before the first receipt", async () => {
		const { file, id, cwd } = await createManagedSession();
		const identity = captureTranscriptDeleteIdentity(file);
		const transcriptBytes = await Bun.file(file).text();
		const artifactsDir = file.slice(0, -6);
		const scope = managedScopeFor(file, cwd);
		const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
		const latePayload = path.join(artifactsDir, "late", "payload.txt");
		const realPublish = managedSessionStorage.publishManagedTombstone;
		let interrupted = false;
		const publish = vi
			.spyOn(managedSessionStorage, "publishManagedTombstone")
			.mockImplementation(async (destination, record, assertOwned) => {
				if (!interrupted && record.state === "cleanup_pending") {
					interrupted = true;
					throw new Error("interrupted_between_tombstone_and_receipt");
				}
				return realPublish(destination, record, assertOwned);
			});
		let sdkError: unknown;
		try {
			sdkError = await deleteSessionTranscript(file, managedOptions(id, identity)).catch(error => error);
		} finally {
			publish.mockRestore();
		}
		expect(interrupted).toBe(true);
		expect(sdkError).toBeInstanceOf(Error);
		const tombstoneNames = (await fs.readdir(tombstones)).filter(
			name => name.endsWith(".json") && !name.includes(".cleanup-"),
		);
		expect(tombstoneNames.length).toBe(1);
		const tombstoneRecord = JSON.parse(await fs.readFile(path.join(tombstones, tombstoneNames[0]!), "utf8")) as {
			targets: Array<Record<string, unknown>>;
		};
		expectHiddenFromV2Reader(tombstoneRecord, scope, file, id, cwd);
		expect(tombstoneRecord.targets[0]?.artifactsAbsentAtAuthorization).toBe(true);
		expect((await fs.readdir(tombstones)).some(name => name.includes(".cleanup-pending-"))).toBe(false);

		await fs.mkdir(path.join(artifactsDir, "late"), { recursive: true });
		await Bun.write(latePayload, "late artifact after tombstone");
		const artifactRootBefore = snapshotTree(artifactsDir);
		const recovered = await managedSessionScope.prepareManagedSessionScopeForWrite(scope);
		expect(recovered.kind).toBe("error");
		expect(identityOf(file)).toEqual(transcriptOnly(identity));
		expect(await Bun.file(file).text()).toBe(transcriptBytes);
		expect(snapshotTree(artifactsDir)).toEqual(artifactRootBefore);
		expect(await Bun.file(latePayload).text()).toBe("late artifact after tombstone");
		const pendingNames = (await fs.readdir(tombstones)).filter(name => name.includes(".cleanup-pending-"));
		expect(pendingNames.length).toBeGreaterThan(0);
		for (const name of pendingNames) {
			const record = JSON.parse(await fs.readFile(path.join(tombstones, name), "utf8")) as Record<string, unknown>;
			expect(record.schemaVersion).toBe(3);
			expect(record.artifactsAbsentAtAuthorization).toBe(true);
		}
		expect((await fs.readdir(tombstones)).some(name => name.includes(".cleanup-completed-"))).toBe(false);
	});

	it("rejects a first pending receipt that drops tombstone artifact-absence authority before deleting a new tree", async () => {
		const { file, id, cwd } = await createManagedSession();
		const identity = captureTranscriptDeleteIdentity(file);
		const transcriptBytes = await Bun.file(file).text();
		const artifactsDir = file.slice(0, -6);
		const scope = managedScopeFor(file, cwd);
		const operation = operationForManagedFile(scope, file);
		const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
		const tombstonePath = path.join(tombstones, `${operation}.json`);
		const pendingPath = path.join(tombstones, `${operation}.${operation}.cleanup-pending-1.json`);
		await fs.mkdir(tombstones, { recursive: true, mode: 0o700 });
		await fs.writeFile(
			tombstonePath,
			`${JSON.stringify(
				retiredTombstoneRecord(scope, [
					{ ...retiredTargetEntry(file, id, cwd, identity), artifactsAbsentAtAuthorization: true },
				]),
			)}\n`,
			{ mode: 0o600 },
		);
		const pendingRecord = `${JSON.stringify({
			schemaVersion: 3,
			state: "cleanup_pending",
			scope: scopeDigest(scope.platform, scope.canonicalCwd),
			tombstone: tombstonePath,
			attempt: 1,
			target: {
				path: file,
				sessionId: id,
				cwd,
				identity: {
					dev: String(identity.dev),
					ino: String(identity.ino),
					size: identity.size,
					mtimeNs: String(identity.mtimeNs),
					sha256: identity.sha256,
				},
			},
			plannedArtifactsPath: path.join(path.dirname(file), `.gjc-delete-${operation}-artifacts-1`),
			plannedTranscriptPath: path.join(path.dirname(file), `.gjc-delete-${operation}-transcript-1`),
		})}\n`;
		await fs.writeFile(pendingPath, pendingRecord, { mode: 0o600 });
		const latePayload = path.join(artifactsDir, "late", "payload.txt");
		await fs.mkdir(path.join(artifactsDir, "late"), { recursive: true });
		await Bun.write(latePayload, "late artifact");
		const artifactRootBefore = snapshotTree(artifactsDir);

		const recovered = await managedSessionScope.prepareManagedSessionScopeForWrite(scope);
		expect(recovered).toMatchObject({ kind: "error", code: "durability_failed" });
		expect(identityOf(file)).toEqual(transcriptOnly(identity));
		expect(await Bun.file(file).text()).toBe(transcriptBytes);
		expect(snapshotTree(artifactsDir)).toEqual(artifactRootBefore);
		expect(await Bun.file(latePayload).text()).toBe("late artifact");
		expect(await Bun.file(pendingPath).text()).toBe(pendingRecord);
		expect((await fs.readdir(tombstones)).some(name => name.includes(".cleanup-completed-"))).toBe(false);
	});

	it.skipIf(process.platform === "win32")(
		"completes legacy verified transcript cleanup after POSIX exactUnlink but before the completion receipt",
		async () => {
			const { file, id, cwd } = await createManagedSession();
			// A restored transcript can retain an mtime older than the inode.
			await fs.utimes(file, 1_700_000_000, 1_700_000_000);
			const identity = captureTranscriptDeleteIdentity(file);
			const scope = managedScopeFor(file, cwd);
			const fixture = await writeLegacyVerifiedPendingCleanup(scope, file, id, cwd, identity);
			const parent = await fs.lstat(path.dirname(file), { bigint: true });
			const result = native.exactUnlink(file, {
				dev: identity.dev,
				ino: identity.ino,
				size: BigInt(identity.size),
				nlink: 1n,
				mtimeNs: identity.mtimeNs,
				sha256: identity.sha256,
				parentDev: parent.dev,
				parentIno: parent.ino,
				quarantineName: path.basename(fixture.plannedTranscriptPath),
			});
			expect(result.ok).toBe(true);
			expect(await fs.exists(file)).toBe(false);
			const quarantine = syncFs.lstatSync(fixture.plannedTranscriptPath, { bigint: true });
			expect(quarantine.isFile()).toBe(true);
			expect(quarantine.dev).toBe(identity.dev);
			expect(quarantine.ino).toBe(identity.ino);
			expect(quarantine.nlink).toBe(1n);
			expect(quarantine.size).toBe(0n);

			await managedSessionScope.reconcileManagedTombstones(scope);
			expect(JSON.parse(await fs.readFile(fixture.completedPath, "utf8"))).toMatchObject({
				schemaVersion: 1,
				state: "cleanup_completed",
				tombstone: fixture.tombstonePath,
				target: { path: file, sessionId: id, cwd },
			});
			const namesBefore = (await fs.readdir(fixture.tombstones)).sort();
			const completedBefore = await fs.readFile(fixture.completedPath, "utf8");
			expect(namesBefore.filter(name => name.includes(".cleanup-completed-"))).toEqual([
				path.basename(fixture.completedPath),
			]);

			await managedSessionScope.reconcileManagedTombstones(scope);
			expect((await fs.readdir(fixture.tombstones)).sort()).toEqual(namesBefore);
			expect(await fs.readFile(fixture.completedPath, "utf8")).toBe(completedBefore);
		},
	);

	it("keeps a legacy schema-2 completed cleanup pending when an untracked spill remains", async () => {
		const { file, id, cwd } = await createManagedSession();
		const identity = captureTranscriptDeleteIdentity(file);
		const scope = managedScopeFor(file, cwd);
		const fixture = await writeLegacyCompletedCleanup(scope, file, id, cwd, identity);
		const spill = `${file}.spill.idx`;
		await Bun.write(spill, "untracked spill payload");
		const completedBefore = await fs.readFile(fixture.completedPath, "utf8");
		const tombstoneBefore = await fs.readFile(fixture.tombstonePath, "utf8");

		const error = await managedSessionScope.resumeManagedSpillDeletion(file, id).catch(value => value);
		expect(error).toBeInstanceOf(SessionDeleteVerificationError);
		expect((error as SessionDeleteVerificationError).kind).toBe("artifacts");
		expect((error as Error).message).toContain("pending");
		expect(await fs.exists(file)).toBe(false);
		expect(await Bun.file(spill).text()).toBe("untracked spill payload");
		expect(await fs.readFile(fixture.tombstonePath, "utf8")).toBe(tombstoneBefore);
		expect(await fs.readFile(fixture.completedPath, "utf8")).toBe(completedBefore);
	});

	it.each([true, false])("checks for spills despite a foreign schema-2 tombstone (spill: %s)", async hasSpill => {
		const { file, id, cwd } = await createManagedSession();
		const identity = captureTranscriptDeleteIdentity(file);
		const scope = managedScopeFor(file, cwd);
		const fixture = await writeLegacyCompletedCleanup(scope, file, id, cwd, identity);
		const completedBefore = await fs.readFile(fixture.completedPath, "utf8");
		const tombstoneBefore = await fs.readFile(fixture.tombstonePath, "utf8");
		const spill = `${file}.spill.idx`;
		if (hasSpill) await Bun.write(spill, "untracked spill payload");

		const deletion = deleteEmbeddedSession(file, { managed: true, expectedSessionId: `${id}-other` });
		if (hasSpill) {
			const error = await deletion.catch(value => value);
			expect(error).toBeInstanceOf(SessionDeleteVerificationError);
			expect((error as SessionDeleteVerificationError).kind).toBe("artifacts");
			expect(await Bun.file(spill).text()).toBe("untracked spill payload");
		} else {
			await deletion;
			expect(await fs.exists(spill)).toBe(false);
		}
		expect(await fs.exists(file)).toBe(false);
		expect(await fs.readFile(fixture.tombstonePath, "utf8")).toBe(tombstoneBefore);
		expect(await fs.readFile(fixture.completedPath, "utf8")).toBe(completedBefore);
	});

	it("accepts a legacy schema-2 completed cleanup once no managed payload remains", async () => {
		const { file, id, cwd } = await createManagedSession();
		const identity = captureTranscriptDeleteIdentity(file);
		const scope = managedScopeFor(file, cwd);
		const fixture = await writeLegacyCompletedCleanup(scope, file, id, cwd, identity);
		const completedBefore = await fs.readFile(fixture.completedPath, "utf8");

		expect(await managedSessionScope.resumeManagedSpillDeletion(file, id)).toBe(true);
		expect(await fs.exists(file)).toBe(false);
		expect(await fs.readFile(fixture.completedPath, "utf8")).toBe(completedBefore);
	});

	it.each([
		"same ID",
		"case variant",
	])("keeps overlapping legacy cleanup failures visible to ordinary deletion (%s)", async overlap => {
		const original = await createManagedSession();
		const successor = await createManagedSession();
		const directory = path.dirname(original.file);
		const file = path.join(directory, "Retired.jsonl");
		await fs.rename(original.file, file);
		const scope = managedScopeFor(file, original.cwd);
		const fixture = await writeLegacyVerifiedPendingCleanup(
			scope,
			file,
			original.id,
			original.cwd,
			captureTranscriptDeleteIdentity(file),
		);
		const replacement = path.join(directory, overlap === "same ID" ? "other.jsonl" : "retired.jsonl");
		const bytes = await Bun.file(overlap === "same ID" ? file : successor.file).text();
		await fs.unlink(file);
		await fs.unlink(successor.file);
		await Bun.write(replacement, bytes);
		const listing = listManagedCandidates(scope);
		if (listing.kind !== "complete") throw new Error(listing.message);
		const candidate = listing.owned.find(item => item.path === replacement);
		if (!candidate) throw new Error("Missing replacement candidate");
		const overlaps = overlap === "same ID" || (await fs.exists(file));
		const result = await managedSessionScope.deleteManagedSessionCandidate(scope, candidate);
		if (overlaps) {
			// A replacement can be refused at the owner boundary before replay.
			expect(result.kind).toBe("error");
			if (overlap === "same ID") expect(result).toMatchObject({ code: "durability_failed" });
			else expect(result).toMatchObject({ code: expect.stringMatching(/^(binding_invalid|durability_failed)$/) });
			expect(await Bun.file(replacement).text()).toBe(bytes);
		} else {
			expect(result.kind).toBe("deleted");
			expect(await fs.exists(replacement)).toBe(false);
		}
		expect(await fs.exists(fixture.completedPath)).toBe(false);
	});

	it("deletes an unrelated ordinary managed candidate without completing a legacy verified pending cleanup", async () => {
		const original = await createManagedSession();
		const unrelated = await createManagedSession();
		expect(original.id).not.toBe(unrelated.id);
		const scope = managedScopeFor(original.file, original.cwd);
		const listing = listManagedCandidates(scope);
		if (listing.kind !== "complete") throw new Error(listing.message);
		const unrelatedCandidate = listing.owned.find(
			candidate => path.resolve(candidate.path) === path.resolve(unrelated.file),
		);
		if (!unrelatedCandidate) throw new Error("Missing unrelated managed candidate");
		const originalCandidate = listing.owned.find(
			candidate => path.resolve(candidate.path) === path.resolve(original.file),
		);
		if (!originalCandidate) throw new Error("Missing original managed candidate");
		const originalBound = bindManagedCandidateDigest(originalCandidate);
		if (!originalBound) throw new Error("Could not bind original managed candidate digest");
		const unrelatedBound = bindManagedCandidateDigest(unrelatedCandidate);
		if (!unrelatedBound) throw new Error("Could not bind unrelated managed candidate digest");
		const identity = captureTranscriptDeleteIdentity(original.file);
		const fixture = await writeLegacyVerifiedPendingCleanup(
			scope,
			original.file,
			original.id,
			original.cwd,
			identity,
		);
		const operation = path.basename(fixture.tombstonePath, ".json");
		const pendingPath = path.join(fixture.tombstones, `${operation}.${operation}.cleanup-pending-1.json`);
		const artifactsRemovedPath = path.join(
			fixture.tombstones,
			`${operation}.${operation}.cleanup-artifacts_removed-1.json`,
		);
		const tombstoneBefore = await fs.readFile(fixture.tombstonePath, "utf8");
		const pendingBefore = await fs.readFile(pendingPath, "utf8");
		const artifactsRemovedBefore = await fs.readFile(artifactsRemovedPath, "utf8");
		// Base Windows schema-2 verified deletion unlinked directly, then crashed before
		// completion: it leaves pending and artifacts_removed without transcript or quarantine.
		await fs.unlink(original.file);
		await expect(managedSessionScope.reconcileManagedTombstones(scope)).rejects.toThrow("durability_failed");
		await expect(managedSessionScope.reconcileManagedTombstones(scope, originalBound)).rejects.toThrow(
			"durability_failed",
		);
		await expect(
			managedSessionScope.reconcileManagedTombstones(scope, { ...unrelatedBound, path: original.file }),
		).rejects.toThrow("durability_failed");

		const result = await managedSessionScope.deleteManagedSessionCandidate(scope, unrelatedBound);

		expect(result.kind).toBe("deleted");
		expect(await fs.exists(unrelated.file)).toBe(false);
		expect(await fs.exists(original.file)).toBe(false);
		expect(await fs.readFile(fixture.tombstonePath, "utf8")).toBe(tombstoneBefore);
		expect(await fs.readFile(pendingPath, "utf8")).toBe(pendingBefore);
		expect(await fs.readFile(artifactsRemovedPath, "utf8")).toBe(artifactsRemovedBefore);
		expect(await fs.exists(fixture.completedPath)).toBe(false);

		const recovered = await managedSessionScope.prepareManagedSessionScopeForWrite(scope);
		expect(recovered).toMatchObject({ kind: "error", code: "durability_failed" });
		expect(await fs.readFile(pendingPath, "utf8")).toBe(pendingBefore);
		expect(await fs.exists(fixture.completedPath)).toBe(false);
	});

	it.skipIf(process.platform === "win32")(
		"refuses a different zero-length inode at the planned transcript quarantine",
		async () => {
			const { file, id, cwd } = await createManagedSession();
			const identity = captureTranscriptDeleteIdentity(file);
			const transcriptBytes = await Bun.file(file).text();
			const scope = managedScopeFor(file, cwd);
			const fixture = await writeLegacyVerifiedPendingCleanup(scope, file, id, cwd, identity);
			const preserved = path.join(root, "preserved-transcript.jsonl");
			await fs.rename(file, preserved);
			await fs.writeFile(fixture.plannedTranscriptPath, "");
			const replacement = syncFs.lstatSync(fixture.plannedTranscriptPath, { bigint: true });
			expect(replacement.size).toBe(0n);
			expect(replacement.ino).not.toBe(identity.ino);

			await expect(managedSessionScope.reconcileManagedTombstones(scope)).rejects.toThrow("durability_failed");
			expect((await fs.readdir(fixture.tombstones)).some(name => name.includes(".cleanup-completed-"))).toBe(false);
			expect(identityOf(preserved)).toEqual(transcriptOnly(identity));
			expect(await Bun.file(preserved).text()).toBe(transcriptBytes);
			expect(syncFs.lstatSync(fixture.plannedTranscriptPath, { bigint: true }).ino).toBe(replacement.ino);
		},
	);

	it.each([
		"replaced",
		"expanded",
		"missing",
	] as const)("rejects a later pending receipt with %s artifact evidence and preserves the transcript and current tree", async mode => {
		const { file, id, cwd } = await createManagedSession();
		const transcriptBytes = await Bun.file(file).text();
		const artifactsDir = file.slice(0, -6);
		const scope = managedScopeFor(file, cwd);
		const operation = operationForManagedFile(scope, file);
		const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
		const tombstonePath = path.join(tombstones, `${operation}.json`);
		await fs.mkdir(tombstones, { recursive: true, mode: 0o700 });
		await fs.mkdir(artifactsDir, { recursive: true });
		await Bun.write(path.join(artifactsDir, "payload.txt"), "approved artifact");
		const identity = captureTranscriptDeleteIdentity(file);
		const approvedIdentity = artifactIdentityOf(artifactsDir);
		const approvedTree = artifactTreeOf(artifactsDir);
		await fs.writeFile(
			tombstonePath,
			`${JSON.stringify(
				retiredTombstoneRecord(scope, [
					{
						...retiredTargetEntry(file, id, cwd, identity),
						expectedArtifactsIdentity: approvedIdentity,
						expectedArtifactsTree: approvedTree,
					},
				]),
			)}\n`,
			{ mode: 0o600 },
		);
		const writePending = async (
			attempt: number,
			authorization:
				| { expectedArtifactsIdentity: Record<string, unknown>; expectedArtifactsTree: unknown }
				| undefined,
		) => {
			const record = {
				schemaVersion: 3,
				state: "cleanup_pending",
				scope: scopeDigest(scope.platform, scope.canonicalCwd),
				tombstone: tombstonePath,
				attempt,
				target: {
					path: file,
					sessionId: id,
					cwd,
					identity: {
						dev: String(identity.dev),
						ino: String(identity.ino),
						size: identity.size,
						mtimeNs: String(identity.mtimeNs),
						sha256: identity.sha256,
					},
				},
				...(authorization ?? {}),
				plannedArtifactsPath: path.join(path.dirname(file), `.gjc-delete-${operation}-artifacts-${attempt}`),
				plannedTranscriptPath: path.join(path.dirname(file), `.gjc-delete-${operation}-transcript-${attempt}`),
			};
			await fs.writeFile(
				path.join(tombstones, `${operation}.${operation}.cleanup-pending-${attempt}.json`),
				`${JSON.stringify(record)}\n`,
				{ mode: 0o600 },
			);
		};
		await writePending(1, {
			expectedArtifactsIdentity: approvedIdentity,
			expectedArtifactsTree: approvedTree,
		});
		let currentIdentity = approvedIdentity;
		let currentTree: unknown = approvedTree;
		if (mode === "replaced") {
			await fs.rm(artifactsDir, { recursive: true, force: true });
			await fs.mkdir(artifactsDir, { recursive: true });
			await Bun.write(path.join(artifactsDir, "replacement.txt"), "replacement artifact");
			currentIdentity = artifactIdentityOf(artifactsDir);
			currentTree = artifactTreeOf(artifactsDir);
		} else if (mode === "expanded") {
			currentTree = {
				...approvedTree,
				entries: [
					...approvedTree.entries,
					{
						relativePath: "late.txt",
						kind: "file",
						dev: "999",
						ino: "999",
						size: "5",
						mtimeNs: "1",
						ctimeNs: "1",
						sha256: "a".repeat(64),
					},
				],
			};
		}
		await writePending(
			2,
			mode === "missing"
				? undefined
				: { expectedArtifactsIdentity: currentIdentity, expectedArtifactsTree: currentTree },
		);
		const treeBefore = snapshotTree(artifactsDir);
		const currentPayload = path.join(artifactsDir, mode === "replaced" ? "replacement.txt" : "payload.txt");
		const currentBytes = await Bun.file(currentPayload).text();

		const recovered = await managedSessionScope.prepareManagedSessionScopeForWrite(scope);
		expect(recovered).toMatchObject({ kind: "error", code: "durability_failed" });
		expect(identityOf(file)).toEqual(transcriptOnly(identity));
		expect(await Bun.file(file).text()).toBe(transcriptBytes);
		expect(snapshotTree(artifactsDir)).toEqual(treeBefore);
		expect(await Bun.file(currentPayload).text()).toBe(currentBytes);
		expect((await fs.readdir(tombstones)).some(name => name.includes(".cleanup-completed-"))).toBe(false);
	});

	it("hides an interrupted deletion from v2 readers while preserving verified artifact authority", async () => {
		const { file, id, cwd } = await createManagedSession();
		const artifactsDir = file.slice(0, -6);
		await fs.mkdir(artifactsDir, { recursive: true });
		await Bun.write(path.join(artifactsDir, "payload.txt"), "owned artifact");
		const identity = captureTranscriptDeleteIdentity(file);
		const transcriptBytes = await Bun.file(file).text();
		const scope = managedScopeFor(file, cwd);
		const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
		const realPublish = managedSessionStorage.publishManagedTombstone;
		let interrupted = false;
		const publish = vi
			.spyOn(managedSessionStorage, "publishManagedTombstone")
			.mockImplementation(async (destination, record, assertOwned) => {
				if (!interrupted && record.state === "cleanup_pending") {
					interrupted = true;
					throw new Error("interrupted_between_tombstone_and_receipt");
				}
				return realPublish(destination, record, assertOwned);
			});
		let sdkError: unknown;
		try {
			sdkError = await deleteSessionTranscript(file, managedOptions(id, identity)).catch(error => error);
		} finally {
			publish.mockRestore();
		}
		expect(interrupted).toBe(true);
		expect(sdkError).toBeInstanceOf(Error);
		const tombstoneNames = (await fs.readdir(tombstones)).filter(
			name => name.endsWith(".json") && !name.includes(".cleanup-"),
		);
		expect(tombstoneNames).toHaveLength(1);
		const tombstoneRecord = JSON.parse(await fs.readFile(path.join(tombstones, tombstoneNames[0]!), "utf8")) as {
			targets: Array<Record<string, unknown>>;
		};
		expectHiddenFromV2Reader(tombstoneRecord, scope, file, id, cwd);
		const target = tombstoneRecord.targets[0]!;
		expect(target.artifactsAbsentAtAuthorization).toBeUndefined();
		expect(target.expectedArtifactsIdentity).toBeDefined();
		expect(target.expectedArtifactsTree).toBeDefined();
		expect((await fs.readdir(tombstones)).some(name => name.includes(".cleanup-pending-"))).toBe(false);

		const latePayload = path.join(artifactsDir, "late.txt");
		await Bun.write(latePayload, "late artifact after tombstone");
		const artifactRootBefore = snapshotTree(artifactsDir);
		const sessionsRoot = path.resolve(file, "../..");
		const agentDir = path.resolve(sessionsRoot, "..");
		const restarted = resolveManagedScope({ cwd, agentDir, sessionsRoot });
		if (restarted.kind !== "resolved") throw new Error(`Could not resolve managed scope: ${restarted.message}`);
		const recovered = await managedSessionScope.prepareManagedSessionScopeForWrite(restarted.scope);
		expect(recovered.kind).toBe("error");
		expect(identityOf(file)).toEqual(transcriptOnly(identity));
		expect(await Bun.file(file).text()).toBe(transcriptBytes);
		expect(snapshotTree(artifactsDir)).toEqual(artifactRootBefore);
		expect(await Bun.file(latePayload).text()).toBe("late artifact after tombstone");
		const pendingNames = (await fs.readdir(tombstones)).filter(name => name.includes(".cleanup-pending-"));
		expect(pendingNames.length).toBeGreaterThan(0);
		for (const name of pendingNames) {
			const record = JSON.parse(await fs.readFile(path.join(tombstones, name), "utf8")) as Record<string, unknown>;
			expect(record.schemaVersion).toBe(3);
			expect(record.artifactsAbsentAtAuthorization).toBeUndefined();
			expect(record.expectedArtifactsIdentity).toEqual(target.expectedArtifactsIdentity);
			expect(record.expectedArtifactsTree).toEqual(target.expectedArtifactsTree);
		}
		expect((await fs.readdir(tombstones)).some(name => name.includes(".cleanup-completed-"))).toBe(false);
	});

	it.each([
		["schema-v2 verified authorization", 2],
		["newer unknown schema", 4],
	] as const)("rejects a retired tombstone with %s instead of reauthorizing artifacts", async (_label, schemaVersion) => {
		const { file, id, cwd } = await createManagedSession();
		const identity = captureTranscriptDeleteIdentity(file);
		const transcriptBytes = await Bun.file(file).text();
		const artifactsDir = file.slice(0, -6);
		await fs.mkdir(artifactsDir, { recursive: true });
		const latePayload = path.join(artifactsDir, "late.txt");
		await Bun.write(latePayload, "late artifact");
		const artifactRootBefore = snapshotTree(artifactsDir);
		const scope = managedScopeFor(file, cwd);
		const tombstonePath = expectedTombstonePath(scope, file);
		const record = retiredTombstoneRecord(
			scope,
			[
				{
					...retiredTargetEntry(file, id, cwd, identity),
					artifactsAbsentAtAuthorization: true,
				},
			],
			schemaVersion,
		);
		await fs.mkdir(path.dirname(tombstonePath), { recursive: true, mode: 0o700 });
		await fs.writeFile(tombstonePath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
		const recovered = await managedSessionScope.prepareManagedSessionScopeForWrite(scope);
		expect(recovered).toMatchObject({ kind: "error", code: "durability_failed" });
		expect(identityOf(file)).toEqual(transcriptOnly(identity));
		expect(await Bun.file(file).text()).toBe(transcriptBytes);
		expect(snapshotTree(artifactsDir)).toEqual(artifactRootBefore);
		expect(await Bun.file(latePayload).text()).toBe("late artifact");
		expect((await fs.readdir(path.dirname(tombstonePath))).filter(name => name.includes(".cleanup-"))).toEqual([]);
		expect(await Bun.file(tombstonePath).text()).toBe(`${JSON.stringify(record)}\n`);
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
		const identity = captureTranscriptDeleteIdentity(file);
		const header = (await Bun.file(file).text()).split("\n")[0];
		await replaceFile(file, `${header}\n${messageLine("replacement")}`);

		await expectRejected(file, managedOptions(id, identity));
		expect(await Bun.file(file).exists()).toBe(true);
		expect(await Bun.file(file).text()).toContain("replacement");
	});

	it("rejects a stale request SHA even when the current stat matches", async () => {
		const { file, id } = await createManagedSession();
		const identity = captureTranscriptDeleteIdentity(file);

		await expectRejected(file, managedOptions(id, { ...identity, sha256: "0".repeat(64) }));
		expect(await Bun.file(file).exists()).toBe(true);
	});

	it("returns absent for a missing managed transcript without an existing deletion record", async () => {
		const { file, id } = await createManagedSession();
		const identity = captureTranscriptDeleteIdentity(file);
		await fs.rm(file);

		SessionOwnershipTestHooks.mode = "enforce";
		const result = await deleteSessionTranscript(file, managedOptions(id, identity));

		expect(result).toEqual({ kind: "absent", transcriptCommitted: false });
	});

	it("refuses to delete a managed transcript another writer holds", async () => {
		const { file, id } = await createManagedSession();
		const identity = captureTranscriptDeleteIdentity(file);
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
		const identity = captureTranscriptDeleteIdentity(file);
		const tombstonePath = await writeUnapprovedManagedTombstone(file, id, cwd, identity);

		SessionOwnershipTestHooks.mode = "enforce";
		await expectRejected(file, managedOptions(id, identity));
		expect(await Bun.file(file).exists()).toBe(true);
		expect(await Bun.file(tombstonePath).exists()).toBe(true);
	});

	it("rejects a retirement inserted after listing without deleting the transcript", async () => {
		const { file, id, cwd } = await createManagedSession();
		const identity = captureTranscriptDeleteIdentity(file);
		const scope = managedScopeFor(file, cwd);
		const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
		const tombstonePath = path.join(tombstones, "late-retirement.json");
		let inserted = false;
		const realDelete = managedSessionScope.deleteManagedSessionCandidate;
		const deleteCandidate = vi
			.spyOn(managedSessionScope, "deleteManagedSessionCandidate")
			.mockImplementation(async (...args) => {
				if (!inserted) {
					inserted = true;
					syncFs.mkdirSync(tombstones, { recursive: true, mode: 0o700 });
					syncFs.writeFileSync(
						tombstonePath,
						`${JSON.stringify(retiredTombstoneRecord(scope, [retiredTargetEntry(file, id, cwd, identity)]))}\n`,
						{ mode: 0o600 },
					);
				}
				return realDelete(...args);
			});
		try {
			SessionOwnershipTestHooks.mode = "enforce";
			await expectRejected(file, managedOptions(id, identity));
		} finally {
			deleteCandidate.mockRestore();
		}
		expect(inserted).toBe(true);
		expect(await Bun.file(file).exists()).toBe(true);
		expect(await Bun.file(tombstonePath).exists()).toBe(true);
	});

	it("deletes only the approved transcript when another target has pending cleanup in the same scope", async () => {
		const approved = await createManagedSession();
		const pending = await createManagedSession();
		expect(approved.id).not.toBe(pending.id);
		const identity = captureTranscriptDeleteIdentity(approved.file);
		const pendingBytes = await Bun.file(pending.file).text();
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
			if (event.flow === "direct" && event.stage === "initial") throw new Error("interrupted_pending_delete");
		};
		const interrupted = await SessionManager.deleteManagedCandidate(pending.file).catch(error => error);
		expect(interrupted).toBeInstanceOf(Error);
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
		expect(await Bun.file(pending.file).exists()).toBe(true);

		const scope = managedScopeFor(approved.file, approved.cwd);
		const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
		const beforeNames = await fs.readdir(tombstones);
		expect(beforeNames.some(name => name.includes(".cleanup-pending-"))).toBe(true);
		const beforeFiles = await Promise.all(
			beforeNames.map(async name => [name, await fs.readFile(path.join(tombstones, name), "utf8")] as const),
		);
		const approvedOperation = operationForManagedFile(scope, approved.file);
		const expectedRemnants = process.platform === "win32" ? [] : [`.gjc-delete-${approvedOperation}-transcript-1`];
		const directoryNamesBefore = (await fs.readdir(scope.directoryPath)).sort();
		const pendingLinksBefore = syncFs.lstatSync(pending.file, { bigint: true }).nlink;
		expect(pendingLinksBefore).toBe(1n);

		SessionOwnershipTestHooks.mode = "enforce";
		const result = await deleteSessionTranscript(approved.file, managedOptions(approved.id, identity));
		expect(result).toEqual({ kind: "deleted", transcriptCommitted: true });
		expect(await Bun.file(approved.file).exists()).toBe(false);
		expect(await Bun.file(pending.file).exists()).toBe(true);
		expect(await Bun.file(pending.file).text()).toBe(pendingBytes);
		expect(syncFs.lstatSync(pending.file, { bigint: true }).nlink).toBe(pendingLinksBefore);
		const afterDirectoryNames = (await fs.readdir(scope.directoryPath)).sort();
		expect(afterDirectoryNames).toEqual(
			[...directoryNamesBefore.filter(name => name !== path.basename(approved.file)), ...expectedRemnants].sort(),
		);
		const remnantNames = afterDirectoryNames.filter(name => name.startsWith(".gjc-delete-"));
		expect(remnantNames).toEqual(expectedRemnants);
		for (const name of remnantNames) {
			const stat = syncFs.lstatSync(path.join(scope.directoryPath, name), { bigint: true });
			expect(stat.isFile()).toBe(true);
			expect(stat.size).toBe(0n);
			expect(stat.nlink).toBe(1n);
		}
		const afterNames = await fs.readdir(tombstones);
		for (const [name, content] of beforeFiles) {
			expect(afterNames).toContain(name);
			expect(await fs.readFile(path.join(tombstones, name), "utf8")).toBe(content);
		}
	});

	it("rejects a valid paired migration receipt without deleting either transcript", async () => {
		const { legacyFile, managedFile, id } = await createPairedManagedSession();
		const identity = captureTranscriptDeleteIdentity(managedFile);
		const legacyBytes = await Bun.file(legacyFile).text();
		const managedBytes = await Bun.file(managedFile).text();

		SessionOwnershipTestHooks.mode = "enforce";
		await expectRejected(managedFile, managedOptions(id, identity));
		expect(await Bun.file(legacyFile).text()).toBe(legacyBytes);
		expect(await Bun.file(managedFile).text()).toBe(managedBytes);
	});

	it.each(["source", "destination"])("protects a rediscovered committed migration %s after rename", async endpoint => {
		const { legacyFile, managedFile, id, scope } = await createPairedManagedSession();
		const original = endpoint === "source" ? legacyFile : managedFile;
		const other = endpoint === "source" ? managedFile : legacyFile;
		const originalIdentity = identityOf(original);
		const otherIdentity = identityOf(other);
		const renamed = path.join(path.dirname(original), "renamed.jsonl");
		await fs.rename(original, renamed);
		const listing = listManagedCandidates(scope);
		if (listing.kind !== "complete") throw new Error(listing.message);
		expect(listing.owned.map(item => item.path)).toContain(renamed);

		for (const file of [renamed, other]) {
			const approval = captureTranscriptDeleteIdentity(file);
			await expect(deleteSessionTranscript(file, managedOptions(id, approval))).rejects.toBeInstanceOf(
				SessionMigrationBusyError,
			);
		}
		expectNoTombstones(scope);
		expect(identityOf(renamed)).toEqual(originalIdentity);
		expect(identityOf(other)).toEqual(otherIdentity);
	});

	it("allows verified deletion of an independent copy beside a committed migration", async () => {
		const { legacyFile, managedFile, id } = await createPairedManagedSession();
		const source = identityOf(legacyFile);
		const destination = identityOf(managedFile);
		const copy = path.join(path.dirname(managedFile), "independent.jsonl");
		await fs.copyFile(managedFile, copy);
		const result = await deleteSessionTranscript(copy, managedOptions(id, captureTranscriptDeleteIdentity(copy)));
		expect(result).toEqual({ kind: "deleted", transcriptCommitted: true });
		expect(await fs.exists(copy)).toBe(false);
		expect(identityOf(legacyFile)).toEqual(source);
		expect(identityOf(managedFile)).toEqual(destination);
	});

	it("keeps existing CLI paired deletion behavior", async () => {
		const { legacyFile, managedFile } = await createPairedManagedSession();

		await SessionManager.deleteManagedCandidate(managedFile);
		expect(await Bun.file(legacyFile).exists()).toBe(false);
		expect(await Bun.file(managedFile).exists()).toBe(false);
	});

	it("keeps existing CLI automatic tombstone recovery", async () => {
		const { file, cwd } = await createManagedSession();
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
			if (event.flow === "direct" && event.stage === "initial") throw new Error("interrupted_cli_delete");
		};
		const interrupted = await SessionManager.deleteManagedCandidate(file).catch(error => error);
		expect(interrupted).toBeInstanceOf(Error);
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
		expect(await Bun.file(file).exists()).toBe(true);

		const scope = managedScopeFor(file, cwd);
		expect((await managedSessionScope.prepareManagedSessionScopeForWrite(scope)).kind).toBe("resolved");
		expect(await Bun.file(file).exists()).toBe(false);
	});

	it("defers tombstone replay when an unchanged transcript is reopened through the explicit-path API", async () => {
		const { file, id, cwd } = await createManagedSession();
		const identity = captureTranscriptDeleteIdentity(file);
		const originalBytes = await Bun.file(file).text();
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
			if (event.flow === "direct" && event.stage === "initial") throw new Error("interrupted_explicit_reopen");
		};
		const interrupted = await deleteSessionTranscript(file, managedOptions(id, identity)).catch(error => error);
		expect(interrupted).toBeInstanceOf(Error);
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
		expect(await Bun.file(file).exists()).toBe(true);
		expect(await Bun.file(file).text()).toBe(originalBytes);

		const reopened = await SessionManager.open(file, undefined, new FileSessionStorage(), "copy-retain", "shadow", {
			surface: "sdk",
			mode: "off",
		});
		try {
			const scope = managedScopeFor(file, cwd);
			expect(await managedSessionScope.prepareManagedSessionScopeForWrite(scope)).toMatchObject({
				kind: "resolved",
			});
			expect(await Bun.file(file).exists()).toBe(true);
			expect(await Bun.file(file).text()).toBe(originalBytes);

			reopened.appendMessage({ role: "user", content: "after interrupted tombstone", timestamp: Date.now() });
			await reopened.flush();
			const persisted = await Bun.file(file).text();
			expect(persisted).toContain("question");
			expect(persisted).toContain("after interrupted tombstone");
		} finally {
			await reopened.close();
		}
	});

	it("preserves an interrupted transcript while another process holds the enforce claim", async () => {
		const { file, id, cwd } = await createManagedSession();
		const identity = captureTranscriptDeleteIdentity(file);
		const originalBytes = await Bun.file(file).text();
		const scope = managedScopeFor(file, cwd);
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
			if (event.flow === "direct" && event.stage === "initial") throw new Error("interrupted_held_claim");
		};
		try {
			const interrupted = await deleteSessionTranscript(file, managedOptions(id, identity)).catch(error => error);
			expect(interrupted).toBeInstanceOf(Error);
		} finally {
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
		}
		expect(await Bun.file(file).exists()).toBe(true);
		const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
		const beforeTombstones = (await fs.readdir(tombstones)).sort();
		expect(beforeTombstones.length).toBeGreaterThan(0);

		const heldBackend: SessionOwnerLockBackend = {
			tryAcquire: () => Promise.resolve({ status: native.FileLockAcquireStatus.Held }),
			probe: () => Promise.resolve({ state: native.FileLockProbeState.Held }),
		};
		SessionOwnershipTestHooks.mode = "enforce";
		SessionOwnershipTestHooks.lockBackend = heldBackend;
		try {
			const recovered = await managedSessionScope.prepareManagedSessionScopeForWrite(scope);
			expect(recovered.kind).toBe("resolved");
			expect(identityOf(file)).toEqual(transcriptOnly(identity));
			expect(await Bun.file(file).text()).toBe(originalBytes);
			expect((await fs.readdir(tombstones)).sort()).toEqual(beforeTombstones);
		} finally {
			delete SessionOwnershipTestHooks.lockBackend;
			SessionOwnershipTestHooks.mode = "off";
		}
	});

	it("defers recovery without waiting while another async context holds the open barrier", async () => {
		const { file, id, cwd } = await createManagedSession();
		const identity = captureTranscriptDeleteIdentity(file);
		const originalBytes = await Bun.file(file).text();
		const scope = managedScopeFor(file, cwd);
		const barrierKey = managedSessionDeleteBarrierKey(file);
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
			if (event.flow === "direct" && event.stage === "initial") throw new Error("interrupted_open_barrier");
		};
		try {
			const interrupted = await deleteSessionTranscript(file, managedOptions(id, identity)).catch(error => error);
			expect(interrupted).toBeInstanceOf(Error);
		} finally {
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
		}
		expect(await Bun.file(file).exists()).toBe(true);
		const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
		const entered = Promise.withResolvers<void>();
		const releaseOpen = Promise.withResolvers<void>();
		const holding = withManagedSessionOpenBarrier(barrierKey, async () => {
			entered.resolve();
			await releaseOpen.promise;
		});
		let recovery: Promise<unknown> | undefined;
		try {
			await entered.promise;
			let outcome: Awaited<ReturnType<typeof managedSessionScope.prepareManagedSessionScopeForWrite>> | undefined;
			let failure: unknown;
			let settled = false;
			let failed = false;
			recovery = managedSessionScope.prepareManagedSessionScopeForWrite(scope).then(
				value => {
					outcome = value;
					settled = true;
				},
				error => {
					failure = error;
					failed = true;
					settled = true;
				},
			);
			await waitForCondition(() => settled, 5_000, {
				intervalMs: 5,
				label: "recovery without waiting for the open barrier held by another async context",
			});
			if (failed) throw failure;
			if (!outcome) throw new Error("Recovery settled without an outcome");
			expect(outcome.kind).toBe("resolved");
			expect(identityOf(file)).toEqual(transcriptOnly(identity));
			expect(await Bun.file(file).text()).toBe(originalBytes);
			const names = await fs.readdir(tombstones);
			expect(names.some(name => name.includes(".cleanup-pending-"))).toBe(true);
			expect(names.some(name => name.includes(".cleanup-completed-"))).toBe(false);
		} finally {
			releaseOpen.resolve();
			await holding;
			if (recovery) await recovery.catch(() => {});
		}
		const recovered = await managedSessionScope.prepareManagedSessionScopeForWrite(scope);
		expect(recovered.kind).toBe("resolved");
		expect(await Bun.file(file).exists()).toBe(false);
	});

	it("surfaces a recovery lock release failure and allows barrier re-entry and re-recovery", async () => {
		const { file, id, cwd } = await createManagedSession();
		const identity = captureTranscriptDeleteIdentity(file);
		const scope = managedScopeFor(file, cwd);
		const barrierKey = managedSessionDeleteBarrierKey(file);
		const tombstoneLockPath = path.join(
			scope.directoryPath,
			".gjc-managed-session-internal",
			"locks",
			`${path.basename(expectedTombstonePath(scope, file), ".json")}.lock`,
		);
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
			if (event.flow === "direct" && event.stage === "initial") throw new Error("interrupted_release_failure");
		};
		try {
			const interrupted = await deleteSessionTranscript(file, managedOptions(id, identity)).catch(error => error);
			expect(interrupted).toBeInstanceOf(Error);
		} finally {
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
		}
		expect(await Bun.file(file).exists()).toBe(true);
		let releasedLockPath: string | undefined;
		managedSessionStorage.ManagedLockTestHooks.afterReleaseDurable = lockPath => {
			if (lockPath !== tombstoneLockPath) return;
			releasedLockPath = lockPath;
			throw new Error("durability_failed");
		};
		let recovered: Awaited<ReturnType<typeof managedSessionScope.prepareManagedSessionScopeForWrite>> | undefined;
		try {
			recovered = await managedSessionScope.prepareManagedSessionScopeForWrite(scope);
		} finally {
			managedSessionStorage.ManagedLockTestHooks.afterReleaseDurable = undefined;
		}
		expect(releasedLockPath).toBe(tombstoneLockPath);
		expect(recovered).toMatchObject({ kind: "error", code: "durability_failed" });
		expect(await Bun.file(file).exists()).toBe(false);
		const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
		expect((await fs.readdir(tombstones)).some(name => name.includes(".cleanup-completed-"))).toBe(true);
		expect(() => assertNoManagedSessionDeletionInProgress(barrierKey)).not.toThrow();
		const releaseOpen = enterManagedSessionOpenBarrier(barrierKey);
		releaseOpen();
		const recoveredAgain = await managedSessionScope.prepareManagedSessionScopeForWrite(scope);
		expect(recoveredAgain.kind).toBe("resolved");
		expect(await Bun.file(file).exists()).toBe(false);
	});

	it("preserves the verified unlink state when completion receipt publication fails", async () => {
		const { file, id, cwd } = await createManagedSession();
		const artifactsDir = file.slice(0, -6);
		await fs.mkdir(artifactsDir, { recursive: true });
		await Bun.write(path.join(artifactsDir, "payload.txt"), "owned artifact");
		const identity = captureTranscriptDeleteIdentity(file);
		const scope = managedScopeFor(file, cwd);
		const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
		const realPublish = managedSessionStorage.publishManagedTombstone;
		const publish = vi
			.spyOn(managedSessionStorage, "publishManagedTombstone")
			.mockImplementation(async (destination, record, assertOwned) => {
				if (record.state === "cleanup_completed") throw new Error("interrupted_completion_receipt");
				return realPublish(destination, record, assertOwned);
			});
		let result: DeleteSessionTranscriptResult;
		try {
			result = await deleteSessionTranscript(file, managedOptions(id, identity));
		} finally {
			publish.mockRestore();
		}
		expect(result.kind).toBe("cleanup_pending");
		if (result.kind !== "cleanup_pending") throw new Error("expected cleanup_pending");
		expect(result.transcriptCommitted).toBe(true);
		expect(result.phase).toBe("transcript");
		expect(result.managedDelete).toMatchObject({
			kind: "cleanup_pending",
			phase: "transcript",
			transcriptUnlinked: true,
		});
		expect(await fs.exists(file)).toBe(false);
		expect((await fs.readdir(tombstones)).some(name => name.includes(".cleanup-completed-"))).toBe(false);

		const recovered = await managedSessionScope.prepareManagedSessionScopeForWrite(scope);
		expect(recovered.kind).toBe("resolved");
		expect((await fs.readdir(tombstones)).some(name => name.includes(".cleanup-completed-"))).toBe(true);
	});

	it("preserves the verified unlink state when managed lock release fails", async () => {
		const { file, id, cwd } = await createManagedSession();
		const identity = captureTranscriptDeleteIdentity(file);
		const scope = managedScopeFor(file, cwd);
		ManagedSessionScopeTestHooks.beforeManagedLockRelease = async () => {
			throw new Error("lock_release_failed_after_unlink");
		};
		let result: DeleteSessionTranscriptResult;
		try {
			result = await deleteSessionTranscript(file, managedOptions(id, identity));
		} finally {
			ManagedSessionScopeTestHooks.beforeManagedLockRelease = undefined;
		}
		expect(result.kind).toBe("cleanup_pending");
		if (result.kind !== "cleanup_pending") throw new Error("expected cleanup_pending");
		expect(result.transcriptCommitted).toBe(true);
		expect(result.phase).toBe("transcript");
		expect(result.managedDelete).toMatchObject({
			kind: "cleanup_pending",
			phase: "transcript",
			transcriptUnlinked: true,
			message: "lock_release_failed_after_unlink",
		});
		expect(await fs.exists(file)).toBe(false);
		const recovered = await managedSessionScope.prepareManagedSessionScopeForWrite(scope);
		expect(recovered.kind).toBe("resolved");
	});

	it.each([
		"missing",
		"replacement",
	] as const)("refuses a transient %s during owner inspection before publishing retirement", async mode => {
		const { file, id, cwd, scope, ownerDirectory } = await createOwnerJournalSession(false);
		const identity = captureTranscriptDeleteIdentity(file);
		const originalOwner = snapshotTree(ownerDirectory);
		const alternate = path.join(root, "ownerless.jsonl");
		await Bun.write(alternate, legacyTranscript(id, cwd));
		const held = path.join(root, "original.jsonl");
		const read = FileSessionStorage.prototype.readSnapshotSync;
		let swapped = false;
		const probe = vi.spyOn(FileSessionStorage.prototype, "readSnapshotSync").mockImplementation(function (
			this: FileSessionStorage,
			pathname,
			...args
		) {
			if (pathname !== file || swapped) return read.call(this, pathname, ...args);
			swapped = true;
			syncFs.renameSync(file, held);
			try {
				if (mode === "replacement") syncFs.renameSync(alternate, file);
				return read.call(this, pathname, ...args);
			} finally {
				if (mode === "replacement") syncFs.renameSync(file, alternate);
				syncFs.renameSync(held, file);
			}
		});
		try {
			await expectRejected(file, managedOptions(id, identity));
		} finally {
			probe.mockRestore();
		}
		expect(swapped).toBe(true);
		const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
		expect(await fs.readdir(tombstones)).toEqual([]);
		expect((await managedSessionScope.prepareManagedSessionScopeForWrite(scope)).kind).toBe("resolved");
		expect(await managedSessionScope.readManagedGcSessionRetirementReceipt(scope, file)).toBeUndefined();
		expect(identityOf(file)).toEqual(transcriptOnly(identity));
		expect(snapshotTree(ownerDirectory)).toEqual(originalOwner);
	});

	it.each([true, false])("refuses separate task owner retirement with preexisting journal: %s", async withJournal => {
		const fixture = await createOwnerJournalSession(withJournal);
		const identity = captureTranscriptDeleteIdentity(fixture.file);
		const receipts = path.join(fixture.scope.directoryPath, ".gjc-managed-session-internal", "receipts");
		const tombstones = path.join(fixture.scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
		const before = await managedSessionScope.readManagedGcSessionRetirementReceipt(fixture.scope, fixture.file);
		expect(before?.state).toBe(withJournal ? "artifacts_removed" : undefined);
		const ownerBefore = snapshotTree(fixture.ownerDirectory);
		const receiptFiles = async () =>
			Promise.all(
				(await fs.readdir(receipts))
					.sort()
					.map(async name => [name, await fs.readFile(path.join(receipts, name), "utf8")] as const),
			);
		const receiptsBefore = await receiptFiles();

		SessionOwnershipTestHooks.mode = "enforce";
		await expectRejected(fixture.file, managedOptions(fixture.id, identity));

		expect((await fs.readFile(fixture.file)).equals(fixture.transcriptBytes)).toBe(true);
		expect(snapshotTree(fixture.ownerDirectory)).toEqual(ownerBefore);
		expect(await receiptFiles()).toEqual(receiptsBefore);
		expect(await fs.readdir(tombstones)).toEqual([]);
		const after = await managedSessionScope.readManagedGcSessionRetirementReceipt(fixture.scope, fixture.file);
		expect(after?.state).toBe(withJournal ? "artifacts_removed" : undefined);
		expect(after?.taskArtifactOwnerDeletionEvidence).toEqual(before?.taskArtifactOwnerDeletionEvidence);
	});

	it("rejects an orphan cleanup receipt keyed under another tombstone for the approved target", async () => {
		const { file, id, cwd } = await createManagedSession();
		const identity = captureTranscriptDeleteIdentity(file);
		const scope = managedScopeFor(file, cwd);
		const sessionsRoot = path.resolve(file, "../..");
		const legacyFile = path.join(legacyDirectoryFor(sessionsRoot, cwd), "legacy-orphan.jsonl");
		await fs.mkdir(path.dirname(legacyFile), { recursive: true });
		await fs.writeFile(legacyFile, legacyTranscript("legacy-orphan", cwd));
		const legacyOperation = operationForManagedFile(scope, legacyFile);
		const approvedOperation = operationForManagedFile(scope, file);
		const tombstones = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
		await fs.mkdir(tombstones, { recursive: true, mode: 0o700 });
		const orphan = path.join(tombstones, `${legacyOperation}.${approvedOperation}.cleanup-pending-1.json`);
		await fs.writeFile(orphan, `${JSON.stringify({ schemaVersion: 2, state: "cleanup_pending" })}\n`, {
			mode: 0o600,
		});

		SessionOwnershipTestHooks.mode = "enforce";
		await expectRejected(file, managedOptions(id, identity));
		expect(await Bun.file(file).exists()).toBe(true);
		expect(await Bun.file(orphan).exists()).toBe(true);
	});

	it.each([
		"conflict",
		"artifacts_removed",
	] as const)("refuses %s during initial cleanup publication", async scenario => {
		const { file, id } = await createManagedSession();
		const artifact = path.join(file.slice(0, -6), "payload.txt");
		await Bun.write(artifact, "owned artifact");
		const identity = captureTranscriptDeleteIdentity(file);
		const transcriptBytes = await Bun.file(file).text();
		const artifactBytes = await Bun.file(artifact).text();
		const realPublish = managedSessionStorage.publishManagedTombstone;
		let injected = false;
		let injectedReceipt: string | undefined;
		const publish = vi
			.spyOn(managedSessionStorage, "publishManagedTombstone")
			.mockImplementation(async (destination, record, assertOwned) => {
				if (!injected && record.state === "cleanup_pending") {
					injected = true;
					if (scenario === "conflict") await realPublish(destination, record, assertOwned);
					else {
						injectedReceipt = destination.replace(".cleanup-pending-", ".cleanup-artifacts_removed-");
						await realPublish(injectedReceipt, { ...record, state: "artifacts_removed" }, assertOwned);
					}
				}
				return realPublish(destination, record, assertOwned);
			});
		try {
			await expectRejected(file, managedOptions(id, identity));
		} finally {
			publish.mockRestore();
		}
		expect(injected).toBe(true);
		if (injectedReceipt) {
			expect(JSON.parse(await Bun.file(injectedReceipt).text())).toMatchObject({
				schemaVersion: 3,
				state: "artifacts_removed",
			});
		}
		expect(identityOf(file)).toEqual(transcriptOnly(identity));
		expect(await Bun.file(file).text()).toBe(transcriptBytes);
		expect(await Bun.file(artifact).text()).toBe(artifactBytes);
	});

	it("rejects a tombstone publication conflict without adopting its targets", async () => {
		const approved = await createManagedSession();
		const other = await createManagedSession();
		const identity = captureTranscriptDeleteIdentity(approved.file);
		const otherIdentity = identityOf(other.file);
		const scope = managedScopeFor(approved.file, approved.cwd);
		const tombstonePath = expectedTombstonePath(scope, approved.file);
		const conflict = `${JSON.stringify(
			retiredTombstoneRecord(scope, [retiredTargetEntry(other.file, other.id, other.cwd, otherIdentity)]),
		)}\n`;
		const realPublish = managedSessionStorage.publishManagedTombstone;
		const publish = vi
			.spyOn(managedSessionStorage, "publishManagedTombstone")
			.mockImplementation(async (destination, record, assertOwned) => {
				if (destination === tombstonePath && record.state === "retired") {
					await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
					await fs.writeFile(destination, conflict, { mode: 0o600 });
				}
				return realPublish(destination, record, assertOwned);
			});
		try {
			SessionOwnershipTestHooks.mode = "enforce";
			await expectRejected(approved.file, managedOptions(approved.id, identity));
		} finally {
			publish.mockRestore();
		}
		expect(await Bun.file(approved.file).exists()).toBe(true);
		expect(await Bun.file(other.file).exists()).toBe(true);
		expect(await Bun.file(tombstonePath).text()).toBe(conflict);
	});

	it.each([
		"extra target",
		"changed digest",
		"late receipt",
	] as const)("rejects a post-publication %s before cleanup", async change => {
		const approved = await createManagedSession();
		const other = await createManagedSession();
		const identity = captureTranscriptDeleteIdentity(approved.file);
		const otherIdentity = identityOf(other.file);
		const scope = managedScopeFor(approved.file, approved.cwd);
		const tombstonePath = expectedTombstonePath(scope, approved.file);
		const replacement = `${JSON.stringify(
			retiredTombstoneRecord(scope, [
				...(change === "extra target" ? [retiredTargetEntry(other.file, other.id, other.cwd, otherIdentity)] : []),
				retiredTargetEntry(approved.file, approved.id, approved.cwd, {
					...identity,
					sha256: change === "changed digest" ? "f".repeat(64) : identity.sha256,
				}),
			]),
		)}\n`;
		let replaced = false;
		const realPublish = managedSessionStorage.publishManagedTombstone;
		const publish = vi
			.spyOn(managedSessionStorage, "publishManagedTombstone")
			.mockImplementation(async (destination, record, assertOwned) => {
				await realPublish(destination, record, assertOwned);
				if (!replaced && destination === tombstonePath && record.state === "retired") {
					replaced = true;
					if (change === "late receipt") {
						const key = path.basename(tombstonePath, ".json");
						await Bun.write(path.join(path.dirname(destination), `${key}.${key}.cleanup-completed.json`), "{}");
					} else await replaceFile(destination, replacement);
				}
			});
		try {
			SessionOwnershipTestHooks.mode = "enforce";
			await expectRejected(approved.file, managedOptions(approved.id, identity));
		} finally {
			publish.mockRestore();
		}
		expect(replaced).toBe(true);
		expect(await Bun.file(approved.file).exists()).toBe(true);
		expect(await Bun.file(other.file).exists()).toBe(true);
		if (change !== "late receipt") expect(await Bun.file(tombstonePath).text()).toBe(replacement);
		expect((await fs.readdir(path.dirname(tombstonePath))).some(name => name.includes("cleanup-pending"))).toBe(
			false,
		);
	});
});
