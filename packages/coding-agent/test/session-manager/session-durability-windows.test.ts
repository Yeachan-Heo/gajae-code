import { afterEach, describe, expect, it, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as syncFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type {
	NativeDirectoryTreeSnapshot,
	NativeExactUnlinkResult,
	NativeOwnerOnlySecurityResult,
} from "@gajae-code/natives";
import * as native from "@gajae-code/natives";
import { captureManagedFileNoFollow } from "../../src/sdk/session-readonly/inspection";
import {
	artifactTreeSnapshot,
	bindManagedCandidateDigest,
	cleanupAuthorityMatches,
	inspectCandidate,
	isRetiredIn,
	legacyStableOperationName,
	listManagedCandidates,
	MANAGED_SESSION_BINDING_FILE,
	MANAGED_TOMBSTONES_DIRECTORY,
	ManagedSessionScopeTestHooks,
	managedInternalDirectory,
	mayBeRetiredIn,
	receiptMatches,
	receiptMatchStatus,
	receiptPathFor,
	recordVerifiedWindowsSerialRenumbering,
	resolveManagedScope,
	retiredTargetKeys,
	scopeDigest,
	stableOperationName,
} from "../../src/sdk/session-readonly/scope";
import type { ResumeSessionIdentity } from "../../src/sdk/session-readonly/storage";
import {
	artifactTreeReplayCompatible,
	canonicalBindingOpenFlags,
	captureTranscriptArtifactApproval,
	deleteManagedSessionCandidate,
	detachArtifactRootForMigration,
	fsyncCanonicalBinding,
	managedGcProtocolScopeInspectorForScope,
	matchesMigrationArtifactRoot,
	openManagedCandidateForWrite,
	prepareManagedSessionScopeForWrite,
	prepareManagedSessionScopeForWriteSync,
	rebindArtifactTreeDevices,
	restorePreparedArtifactRoot,
} from "../../src/session/internal/managed-session-scope";
import {
	ManagedSessionDescendantStore,
	ManagedSessionStorageTestHooks,
	managedDirectoryRoot,
} from "../../src/session/internal/managed-session-storage";
import {
	fsyncResumeSessionIdentity,
	resumeSessionFsyncOpenFlags,
	SessionManager,
} from "../../src/session/session-manager";
import { makeAssistantMessage } from "./helpers";

const temporaryDirectories: string[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	ManagedSessionScopeTestHooks.platform = undefined;
	ManagedSessionScopeTestHooks.resolveDirectoryIdentity = undefined;
	ManagedSessionStorageTestHooks.forcePathBacked = undefined;
	await Promise.all(
		temporaryDirectories.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true })),
	);
});

function temporaryDirectory(prefix: string): string {
	return syncFs.mkdtempSync(path.join(syncFs.realpathSync(os.tmpdir()), prefix));
}

function legacyDirectory(sessionsRoot: string, cwd: string): string {
	return path.join(
		sessionsRoot,
		`--${path
			.resolve(cwd)
			.replace(/^[/\\]/, "")
			.replace(/[/\\:]/g, "-")}--`,
	);
}

function transcript(id: string, cwd: string): string {
	return `${JSON.stringify({ type: "session", id, timestamp: "2026-01-01T00:00:00.000Z", cwd })}\n`;
}

async function fixture() {
	const root = temporaryDirectory("gjc-session-durability-");
	temporaryDirectories.push(root);
	const cwd = path.join(root, "workspace");
	const agentDir = path.join(root, "agent");
	const sessionsRoot = path.join(agentDir, "sessions");
	await fs.mkdir(cwd, { recursive: true });
	const resolved = resolveManagedScope({ cwd, agentDir, sessionsRoot });
	if (resolved.kind !== "resolved") throw new Error(resolved.message);
	return { cwd, agentDir, sessionsRoot, scope: resolved.scope };
}

async function interruptedArtifactMigration(
	id: string,
	detachOutcome: "clean" | "cleanup_pending" = "cleanup_pending",
) {
	const { cwd, agentDir, sessionsRoot, scope } = await fixture();
	const legacy = legacyDirectory(sessionsRoot, cwd);
	const source = path.join(legacy, `${id}.jsonl`);
	const artifacts = source.slice(0, -6);
	await fs.mkdir(artifacts, { recursive: true });
	await Bun.write(path.join(artifacts, "payload.txt"), "authoritative");
	await Bun.write(source, transcript(id, cwd));
	const listed = listManagedCandidates(scope);
	if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing legacy candidate");
	const artifactSnapshot = native.snapshotDirectoryTree(artifacts);
	if (!artifactSnapshot.ok || !artifactSnapshot.snapshot) throw new Error("Native snapshot unavailable");
	let detachedPath: string | undefined;
	const snapshotDirectoryTree = native.snapshotDirectoryTree;
	vi.spyOn(native, "snapshotDirectoryTree").mockImplementation(pathname =>
		pathname === detachedPath ? { ok: true, snapshot: artifactSnapshot.snapshot } : snapshotDirectoryTree(pathname),
	);
	const exactUnlink = native.exactUnlink;
	vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
		if (pathname !== artifacts || !identity.directory || !identity.detachOnly || !identity.quarantineName)
			return exactUnlink(pathname, identity);
		detachedPath = path.join(path.dirname(pathname), identity.quarantineName);
		syncFs.renameSync(pathname, detachedPath);
		if (detachOutcome === "clean") return { ok: true, detachedPath };
		syncFs.mkdirSync(pathname);
		return { ok: false, code: "cleanup_pending", detachedPath, retainedPlaceholderPath: pathname };
	});
	vi.spyOn(native, "exactRestore").mockReturnValue({ ok: false, code: "io_error" });
	expect(await openManagedCandidateForWrite(scope, listed.owned[0])).toMatchObject({
		kind: "error",
		code: "durability_failed",
	});
	const receipts = path.join(scope.directoryPath, ".gjc-managed-session-internal", "receipts");
	const name = (await fs.readdir(receipts)).find(entry => entry.endsWith(".detached.json"));
	if (!name) throw new Error("Missing detached receipt");
	return {
		cwd,
		agentDir,
		sessionsRoot,
		source,
		artifacts,
		candidate: listed.owned[0],
		receipt: path.join(receipts, name),
	};
}

async function restartedLegacy(interrupted: Awaited<ReturnType<typeof interruptedArtifactMigration>>) {
	const resolved = resolveManagedScope({
		cwd: interrupted.cwd,
		agentDir: interrupted.agentDir,
		sessionsRoot: interrupted.sessionsRoot,
	});
	if (resolved.kind !== "resolved") throw new Error(resolved.message);
	const restarted = listManagedCandidates(resolved.scope);
	if (restarted.kind !== "complete") throw new Error("Could not list restarted candidates");
	const listed = restarted.owned.find(candidate => candidate.provenance === "legacy");
	const legacy = listed && bindManagedCandidateDigest(listed);
	if (!legacy) throw new Error("Missing restarted legacy candidate");
	return { scope: resolved.scope, legacy };
}

describe("managed session Windows durability", () => {
	it("selects writable no-follow binding flags only on win32", () => {
		expect(canonicalBindingOpenFlags("win32")).toBe(syncFs.constants.O_RDWR | syncFs.constants.O_NOFOLLOW);
		for (const platform of ["darwin", "linux", "freebsd"] as const)
			expect(canonicalBindingOpenFlags(platform)).toBe(syncFs.constants.O_RDONLY | syncFs.constants.O_NOFOLLOW);
	});

	it("fsyncs a Windows canonical binding through a writable handle without changing its bytes", async () => {
		const root = temporaryDirectory("gjc-binding-fsync-");
		temporaryDirectories.push(root);
		const binding = path.join(root, "binding.json");
		const expected = '{"version":2}\n';
		await Bun.write(binding, expected);
		const openSync = syncFs.openSync.bind(syncFs);
		const fsyncSync = syncFs.fsyncSync.bind(syncFs);
		const flags: number[] = [];
		vi.spyOn(syncFs, "openSync").mockImplementation((pathname, flag, mode) => {
			flags.push(flag as number);
			return openSync(pathname, flag, mode);
		});
		vi.spyOn(syncFs, "fsyncSync").mockImplementation(descriptor => {
			if (flags.at(-1) === (syncFs.constants.O_RDONLY | syncFs.constants.O_NOFOLLOW)) {
				const error = Object.assign(new Error("EPERM"), { code: "EPERM" });
				throw error;
			}
			return fsyncSync(descriptor);
		});
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
		try {
			expect(() => fsyncCanonicalBinding(binding, expected)).not.toThrow();
		} finally {
			if (platform) Object.defineProperty(process, "platform", platform);
		}
		expect(flags).toContain(syncFs.constants.O_RDWR | syncFs.constants.O_NOFOLLOW);
		expect(await Bun.file(binding).text()).toBe(expected);
	});

	it("preserves quarantine naming provenance when rebinding artifact trees across a Windows serial change", () => {
		const namingDev = 0xabcdef01n;
		const liveDev = namingDev + 1n;
		const expected: NativeDirectoryTreeSnapshot = {
			rootDev: namingDev.toString(),
			rootIno: "10",
			entries: [
				{
					relativePath: "",
					kind: "directory",
					dev: namingDev.toString(),
					ino: "10",
					nlink: "1",
					size: "0",
					mtimeNs: "1",
					ctimeNs: "1",
				},
				{
					relativePath: "nested",
					kind: "directory",
					dev: namingDev.toString(),
					ino: "11",
					nlink: "1",
					size: "0",
					mtimeNs: "1",
					ctimeNs: "1",
				},
				{
					relativePath: "nested/a.bin",
					kind: "file",
					dev: namingDev.toString(),
					ino: "12",
					nlink: "1",
					size: "4",
					mtimeNs: "2",
					ctimeNs: "2",
					sha256: "a".repeat(64),
				},
			],
		};
		const quarantineName = (entry: NativeDirectoryTreeSnapshot["entries"][number]): string => {
			const material = `${entry.relativePath}\0${entry.dev}\0${entry.ino}`;
			return `.pi-tree-detached-${crypto.createHash("sha256").update(material, "utf8").digest("hex")}`;
		};
		const rebound = rebindArtifactTreeDevices(expected, namingDev, liveDev, "win32");
		expect(rebound.rootDev).toBe(liveDev.toString());
		expect(rebound.entries.every(entry => entry.dev === liveDev.toString())).toBe(true);
		expect(rebound.entries.every(entry => entry.quarantineDev === namingDev.toString())).toBe(true);
		const [nestedNaming, childNaming] = [expected.entries[1]!, expected.entries[2]!];
		const observedEntries = rebound.entries.map(entry => {
			const { quarantineDev: _quarantineDev, ...observedEntry } = entry;
			return observedEntry;
		});
		const [root, nested, child] = observedEntries;
		if (!root || !nested || !child) throw new Error("Missing rebound entries");
		const observed: NativeDirectoryTreeSnapshot = {
			rootDev: liveDev.toString(),
			rootIno: "10",
			entries: [
				root,
				{ ...nested, relativePath: quarantineName(nestedNaming) },
				{ ...child, relativePath: `${quarantineName(nestedNaming)}/${quarantineName(childNaming)}` },
			],
		};
		expect(artifactTreeReplayCompatible(observed, rebound)).toBe(true);
		const persisted = artifactTreeSnapshot(JSON.parse(JSON.stringify(rebound)));
		expect(persisted?.entries.find(entry => entry.relativePath === "nested/a.bin")).toMatchObject({
			dev: liveDev.toString(),
			quarantineDev: namingDev.toString(),
		});
	});

	it("anchors cleanup receipt devices to original authorization across successive serial changes", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "successive-cleanup-serial.jsonl");
		const artifacts = source.slice(0, -6);
		await fs.mkdir(legacy, { recursive: true });
		await fs.mkdir(artifacts, { recursive: true });
		await Bun.write(path.join(artifacts, "payload.txt"), "payload");
		await Bun.write(source, transcript("successive-cleanup-serial", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing legacy candidate");
		const candidate = listed.owned[0];
		const originalDev = syncFs.lstatSync(path.dirname(source), { bigint: true }).dev;
		const persistedDev = originalDev === 7n ? 8n : 7n;
		const volume = "\\\\?\\Volume{11111111-2222-3333-4444-555555555555}";
		const rawLstat = syncFs.lstatSync.bind(syncFs);
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionStorageTestHooks.forcePathBacked = true;
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
			const stat = rawLstat(pathname, { bigint: true }) as syncFs.BigIntStats;
			return {
				ok: true,
				platform: "win32",
				canonicalPath: `${volume}\\sessions`,
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
			};
		};
		expect(prepareManagedSessionScopeForWriteSync(scope).kind).toBe("resolved");
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
			if (event.flow === "direct" && event.stage === "artifact-finalization") throw new Error("test_crash");
		};
		try {
			await expect(deleteManagedSessionCandidate(scope, candidate)).resolves.toMatchObject({
				kind: "error",
				message: "test_crash",
			});
		} finally {
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
		}
		const tombstones = path.join(managedInternalDirectory(scope), MANAGED_TOMBSTONES_DIRECTORY);
		const tombstoneNames = await fs.readdir(tombstones);
		const tombstoneName = tombstoneNames.find(name => name.endsWith(".json") && !name.includes(".cleanup-"));
		if (!tombstoneName) throw new Error("Missing tombstone");
		const tombstonePath = path.join(tombstones, tombstoneName);
		const tombstone = JSON.parse(await Bun.file(tombstonePath).text()) as {
			targets: Array<{
				path: string;
				sessionId: string;
				cwd: string;
				provenance: "legacy" | "v2";
				identity: {
					canonicalPath: string;
					dev: string;
					ino: string;
					nlink: string;
					size: number;
					mtimeMs: number;
					mtimeNs: string;
					sha256: string;
					sessionId: string;
				};
			}>;
		};
		const firstTarget = tombstone.targets[0];
		if (!firstTarget) throw new Error("Missing tombstone target");
		const originalTargetDev = firstTarget.identity.dev;
		firstTarget.identity.dev = persistedDev.toString();
		await Bun.write(tombstonePath, `${JSON.stringify(tombstone)}\n`);
		const receiptNames = (await fs.readdir(tombstones)).filter(name => name.includes(".cleanup-"));
		const operationCandidate = (dev: string) =>
			({
				path: firstTarget.path,
				sessionId: firstTarget.sessionId,
				cwd: firstTarget.cwd,
				provenance: firstTarget.provenance,
				identity: {
					canonicalPath: firstTarget.identity.canonicalPath,
					sessionId: firstTarget.identity.sessionId,
					dev: BigInt(dev),
					ino: BigInt(firstTarget.identity.ino),
					nlink: BigInt(firstTarget.identity.nlink),
					size: firstTarget.identity.size,
					mtimeMs: firstTarget.identity.mtimeMs,
					mtimeNs: BigInt(firstTarget.identity.mtimeNs),
					sha256: firstTarget.identity.sha256,
				},
			}) as unknown as Parameters<typeof stableOperationName>[0];
		const operation = stableOperationName(operationCandidate(originalTargetDev));
		const anchoredOperation = stableOperationName(operationCandidate(persistedDev.toString()));
		let latestPending:
			| {
					attempt: number;
					plannedArtifactsPath: string;
					plannedTranscriptPath: string;
					detachedArtifactsPath?: string;
					target: { identity: { dev: string } };
					expectedArtifactsIdentity?: { dev: string };
					expectedArtifactsTree?: { rootDev: string; entries: Array<{ dev: string }> };
			  }
			| undefined;
		for (const name of receiptNames) {
			const receiptPath = path.join(tombstones, name);
			const parsed = JSON.parse(await Bun.file(receiptPath).text()) as NonNullable<typeof latestPending>;
			if (parsed.target?.identity?.dev !== undefined) parsed.target.identity.dev = persistedDev.toString();
			if (parsed.expectedArtifactsIdentity) parsed.expectedArtifactsIdentity.dev = persistedDev.toString();
			if (parsed.expectedArtifactsTree) {
				parsed.expectedArtifactsTree.rootDev = persistedDev.toString();
				for (const entry of parsed.expectedArtifactsTree.entries) entry.dev = persistedDev.toString();
			}
			const anchoredName = name.replace(
				`${path.basename(tombstoneName, ".json")}.${operation}.`,
				`${path.basename(tombstoneName, ".json")}.${anchoredOperation}.`,
			);
			await Bun.write(path.join(tombstones, anchoredName), `${JSON.stringify(parsed)}\n`);
			if (anchoredName !== name) await fs.rm(receiptPath);
			if (anchoredName.includes(".cleanup-pending-") && (!latestPending || parsed.attempt > latestPending.attempt)) {
				latestPending = parsed;
			}
		}
		if (!latestPending?.detachedArtifactsPath) throw new Error("Missing cleanup-pending receipt");
		await fs.rename(latestPending.detachedArtifactsPath, latestPending.plannedArtifactsPath);

		ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
			if (event.flow === "reconcile" && event.stage === "initial") throw new Error("test_crash");
		};
		try {
			await expect(prepareManagedSessionScopeForWrite(scope)).resolves.toMatchObject({ kind: "error" });
		} finally {
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
		}
		const locksDirectory = path.join(managedInternalDirectory(scope), "locks");
		const pendingNames = (await fs.readdir(tombstones)).filter(name => name.includes(".cleanup-pending-"));
		const pendingRecords = await Promise.all(
			pendingNames.map(
				async name =>
					JSON.parse(await Bun.file(path.join(tombstones, name)).text()) as {
						attempt: number;
						target: { identity: { dev: string } };
					},
			),
		);
		const pending = pendingRecords.sort((left, right) => right.attempt - left.attempt)[0];
		if (!pending) throw new Error("Missing cleanup-pending receipt");
		expect(pending.attempt).toBe(latestPending.attempt + 1);
		expect(pending.target.identity.dev).toBe(persistedDev.toString());

		const newDev = originalDev + 1n;
		const lockRoot = path.resolve(locksDirectory);
		const underShiftedPath = (target: unknown): boolean => {
			const resolved = path.resolve(String(target));
			if (resolved === lockRoot || resolved.startsWith(`${lockRoot}${path.sep}`)) return false;
			return (
				resolved === path.resolve(scope.directoryPath) ||
				resolved.startsWith(`${path.resolve(scope.directoryPath)}${path.sep}`) ||
				resolved === path.resolve(legacy) ||
				resolved.startsWith(`${path.resolve(legacy)}${path.sep}`)
			);
		};
		const shifted = (stat: syncFs.BigIntStats): syncFs.BigIntStats =>
			Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: newDev }) as syncFs.BigIntStats;
		const openSync = syncFs.openSync.bind(syncFs);
		const descriptors = new Map<number, string>();
		const open = vi.spyOn(syncFs, "openSync").mockImplementation(((
			target: syncFs.PathLike,
			flags: syncFs.OpenMode,
			mode?: syncFs.Mode,
		) => {
			const fd = openSync(target, flags, mode);
			descriptors.set(fd, path.resolve(String(target)));
			return fd;
		}) as typeof syncFs.openSync);
		const lstat = vi.spyOn(syncFs, "lstatSync").mockImplementation(((
			target: syncFs.PathLike,
			options?: syncFs.StatSyncOptions,
		) => {
			const stat = rawLstat(target, options) as syncFs.BigIntStats;
			return typeof stat.dev === "bigint" && underShiftedPath(target) ? shifted(stat) : stat;
		}) as typeof syncFs.lstatSync);
		const rawFstat = syncFs.fstatSync.bind(syncFs);
		const fstat = vi.spyOn(syncFs, "fstatSync").mockImplementation(((
			fd: number,
			options?: syncFs.StatSyncOptions,
		) => {
			const stat = rawFstat(fd, options) as syncFs.BigIntStats;
			return typeof stat.dev === "bigint" && underShiftedPath(descriptors.get(fd) ?? "") ? shifted(stat) : stat;
		}) as typeof syncFs.fstatSync);
		const snapshotDirectoryTree = native.snapshotDirectoryTree;
		const snapshot = vi.spyOn(native, "snapshotDirectoryTree").mockImplementation(pathname => {
			const observed = snapshotDirectoryTree(pathname);
			if (!observed.ok || !observed.snapshot || !underShiftedPath(pathname)) return observed;
			return {
				ok: true,
				snapshot: {
					...observed.snapshot,
					rootDev: newDev.toString(),
					entries: observed.snapshot.entries.map(entry => ({ ...entry, dev: newDev.toString() })),
				},
			};
		});
		const exactUnlink = native.exactUnlink;
		const unlink = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
			if (!underShiftedPath(pathname)) return exactUnlink(pathname, identity);
			const adjusted = {
				...identity,
				...(identity.dev === newDev ? { dev: originalDev } : {}),
				...("parentDev" in identity && identity.parentDev === newDev ? { parentDev: originalDev } : {}),
			};
			return exactUnlink(pathname, adjusted as typeof identity);
		});
		const exactRemoveDirectoryTree = native.exactRemoveDirectoryTree;
		const removeTree = vi
			.spyOn(native, "exactRemoveDirectoryTree")
			.mockImplementation((pathname, snapshot, parentIdentity) => {
				if (!underShiftedPath(pathname)) return exactRemoveDirectoryTree(pathname, snapshot, parentIdentity);
				if (!parentIdentity) throw new Error("Missing parent identity");
				const adjustedSnapshot = {
					...snapshot,
					rootDev: snapshot.rootDev === newDev.toString() ? originalDev.toString() : snapshot.rootDev,
					entries: snapshot.entries.map(entry => ({
						...entry,
						dev: entry.dev === newDev.toString() ? originalDev.toString() : entry.dev,
					})),
				};
				const adjustedParent = {
					...parentIdentity,
					...(parentIdentity.dev === newDev ? { dev: originalDev } : {}),
				};
				return exactRemoveDirectoryTree(pathname, adjustedSnapshot, adjustedParent);
			});
		try {
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
				const stat = lstat(pathname, { bigint: true }) as syncFs.BigIntStats;
				return {
					ok: true,
					platform: "win32",
					canonicalPath: `${volume}\\sessions`,
					dev: stat.dev.toString(),
					ino: stat.ino.toString(),
				};
			};
			expect(prepareManagedSessionScopeForWriteSync(scope).kind).toBe("resolved");
			await expect(prepareManagedSessionScopeForWrite(scope)).resolves.toMatchObject({ kind: "resolved" });
			expect(await fs.stat(source).catch(() => undefined)).toBeUndefined();
			expect(await fs.stat(latestPending.plannedArtifactsPath).catch(() => undefined)).toBeUndefined();
		} finally {
			open.mockRestore();
			lstat.mockRestore();
			fstat.mockRestore();
			snapshot.mockRestore();
			unlink.mockRestore();
			removeTree.mockRestore();
		}
	});

	it("rebinds verified artifact authorization across a Windows serial transition before replay", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "verified-serial-rebind.jsonl");
		const artifacts = source.slice(0, -6);
		await fs.mkdir(legacy, { recursive: true });
		await fs.mkdir(artifacts, { recursive: true });
		await Bun.write(path.join(artifacts, "payload.txt"), "payload");
		await Bun.write(source, transcript("verified-serial-rebind", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing legacy candidate");
		const bound = bindManagedCandidateDigest(listed.owned[0]);
		if (!bound) throw new Error("Missing bound legacy candidate");
		const originalDev = syncFs.lstatSync(path.dirname(source), { bigint: true }).dev;
		const persistedDev = originalDev === 7n ? 8n : 7n;
		const volume = "\\\\?\\Volume{11111111-2222-3333-4444-555555555555}";
		const rawLstat = syncFs.lstatSync.bind(syncFs);
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionStorageTestHooks.forcePathBacked = true;
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
			const stat = rawLstat(pathname, { bigint: true }) as syncFs.BigIntStats;
			return {
				ok: true,
				platform: "win32",
				canonicalPath: `${volume}\\sessions`,
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
			};
		};
		expect(prepareManagedSessionScopeForWriteSync(scope).kind).toBe("resolved");
		const expectedArtifacts = captureTranscriptArtifactApproval(source);
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
			if (event.flow === "direct" && event.stage === "artifact-finalization") throw new Error("test_crash");
		};
		try {
			await expect(
				deleteManagedSessionCandidate(scope, bound, {
					path: bound.path,
					sessionId: bound.sessionId,
					identity: { ...bound.identity, artifacts: expectedArtifacts },
				}),
			).resolves.toMatchObject({ kind: "error", message: "test_crash" });
		} finally {
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
		}
		const tombstones = path.join(managedInternalDirectory(scope), MANAGED_TOMBSTONES_DIRECTORY);
		const tombstoneName = (await fs.readdir(tombstones)).find(
			name => name.endsWith(".json") && !name.includes(".cleanup-"),
		);
		if (!tombstoneName) throw new Error("Missing tombstone");
		const tombstonePath = path.join(tombstones, tombstoneName);
		const tombstone = JSON.parse(await Bun.file(tombstonePath).text()) as {
			targets: Array<{
				path: string;
				sessionId: string;
				cwd: string;
				provenance: "legacy" | "v2" | "verified-legacy" | "verified-v2";
				identity: {
					canonicalPath: string;
					dev: string;
					ino: string;
					nlink: string;
					size: number;
					mtimeMs: number;
					mtimeNs: string;
					sha256: string;
					sessionId: string;
				};
				expectedArtifactsIdentity?: { dev: string };
				expectedArtifactsTree?: { rootDev: string; entries: Array<{ dev: string }> };
			}>;
		};
		const firstTarget = tombstone.targets[0];
		if (!firstTarget?.expectedArtifactsIdentity || !firstTarget.expectedArtifactsTree)
			throw new Error("Missing verified artifact authorization");
		const originalTargetDev = firstTarget.identity.dev;
		firstTarget.identity.dev = persistedDev.toString();
		firstTarget.expectedArtifactsIdentity.dev = persistedDev.toString();
		firstTarget.expectedArtifactsTree.rootDev = persistedDev.toString();
		for (const entry of firstTarget.expectedArtifactsTree.entries) entry.dev = persistedDev.toString();
		await Bun.write(tombstonePath, `${JSON.stringify(tombstone)}\n`);
		const receiptNames = (await fs.readdir(tombstones)).filter(name => name.includes(".cleanup-"));
		const provenance = firstTarget.provenance.replace(/^verified-/, "") as "legacy" | "v2";
		const operationCandidate = (dev: string) =>
			({
				path: firstTarget.path,
				sessionId: firstTarget.sessionId,
				cwd: firstTarget.cwd,
				provenance,
				identity: {
					canonicalPath: firstTarget.identity.canonicalPath,
					sessionId: firstTarget.identity.sessionId,
					dev: BigInt(dev),
					ino: BigInt(firstTarget.identity.ino),
					nlink: BigInt(firstTarget.identity.nlink),
					size: firstTarget.identity.size,
					mtimeMs: firstTarget.identity.mtimeMs,
					mtimeNs: BigInt(firstTarget.identity.mtimeNs),
					sha256: firstTarget.identity.sha256,
				},
			}) as unknown as Parameters<typeof stableOperationName>[0];
		const operation = stableOperationName(operationCandidate(originalTargetDev));
		const anchoredOperation = stableOperationName(operationCandidate(persistedDev.toString()));
		let latestPending:
			| {
					attempt: number;
					plannedArtifactsPath: string;
					detachedArtifactsPath?: string;
					target: { identity: { dev: string } };
					expectedArtifactsIdentity?: { dev: string };
					expectedArtifactsTree?: { rootDev: string; entries: Array<{ dev: string }> };
			  }
			| undefined;
		for (const name of receiptNames) {
			const receiptPath = path.join(tombstones, name);
			const parsed = JSON.parse(await Bun.file(receiptPath).text()) as NonNullable<typeof latestPending>;
			if (parsed.target?.identity?.dev !== undefined) parsed.target.identity.dev = persistedDev.toString();
			if (parsed.expectedArtifactsIdentity) parsed.expectedArtifactsIdentity.dev = persistedDev.toString();
			if (parsed.expectedArtifactsTree) {
				parsed.expectedArtifactsTree.rootDev = persistedDev.toString();
				for (const entry of parsed.expectedArtifactsTree.entries) entry.dev = persistedDev.toString();
			}
			const anchoredName = name.replace(
				`${path.basename(tombstoneName, ".json")}.${operation}.`,
				`${path.basename(tombstoneName, ".json")}.${anchoredOperation}.`,
			);
			await Bun.write(path.join(tombstones, anchoredName), `${JSON.stringify(parsed)}\n`);
			if (anchoredName !== name) await fs.rm(receiptPath);
			if (anchoredName.includes(".cleanup-pending-") && (!latestPending || parsed.attempt > latestPending.attempt)) {
				latestPending = parsed;
			}
		}
		if (!latestPending?.detachedArtifactsPath) throw new Error("Missing cleanup-pending receipt");
		await fs.rename(latestPending.detachedArtifactsPath, latestPending.plannedArtifactsPath);
		await expect(prepareManagedSessionScopeForWrite(scope)).resolves.toMatchObject({ kind: "resolved" });
		expect(await fs.stat(source).catch(() => undefined)).toBeUndefined();
		expect(await fs.stat(latestPending.plannedArtifactsPath).catch(() => undefined)).toBeUndefined();
	});

	it("normalizes legacy tombstone artifact identities during verified cleanup replay", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const source = path.join(legacy, "legacy-artifact-tombstone.jsonl");
		const artifacts = source.slice(0, -6);
		await fs.mkdir(legacy, { recursive: true });
		await fs.mkdir(artifacts, { recursive: true });
		await Bun.write(path.join(artifacts, "payload.txt"), "payload");
		await Bun.write(source, transcript("legacy-artifact-tombstone", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing legacy candidate");
		const bound = bindManagedCandidateDigest(listed.owned[0]);
		if (!bound) throw new Error("Missing bound legacy candidate");
		const volume = "\\\\?\\Volume{11111111-2222-3333-4444-555555555555}";
		const rawLstat = syncFs.lstatSync.bind(syncFs);
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionStorageTestHooks.forcePathBacked = true;
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
			const stat = rawLstat(pathname, { bigint: true }) as syncFs.BigIntStats;
			return {
				ok: true,
				platform: "win32",
				canonicalPath: `${volume}\\sessions`,
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
			};
		};
		expect(prepareManagedSessionScopeForWriteSync(scope).kind).toBe("resolved");
		const expectedArtifacts = captureTranscriptArtifactApproval(source);
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
			if (event.flow === "direct" && event.stage === "artifact-finalization") throw new Error("test_crash");
		};
		try {
			await expect(
				deleteManagedSessionCandidate(scope, bound, {
					path: bound.path,
					sessionId: bound.sessionId,
					identity: { ...bound.identity, artifacts: expectedArtifacts },
				}),
			).resolves.toMatchObject({ kind: "error", message: "test_crash" });
		} finally {
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
		}
		const tombstones = path.join(managedInternalDirectory(scope), MANAGED_TOMBSTONES_DIRECTORY);
		const tombstoneName = (await fs.readdir(tombstones)).find(
			name => name.endsWith(".json") && !name.includes(".cleanup-"),
		);
		if (!tombstoneName) throw new Error("Missing tombstone");
		const tombstonePath = path.join(tombstones, tombstoneName);
		const normalizedRootDev = 4_294_967_295n;
		const tombstone = JSON.parse(await Bun.file(tombstonePath).text()) as {
			targets: Array<{
				volumeGuid?: string;
				expectedArtifactsIdentity?: { dev: string };
				expectedArtifactsTree?: { rootDev: string; entries: Array<{ dev: string }> };
			}>;
		};
		const firstTarget = tombstone.targets[0];
		if (!firstTarget?.expectedArtifactsIdentity || !firstTarget.expectedArtifactsTree)
			throw new Error("Missing verified artifact authorization");
		delete firstTarget.volumeGuid;
		firstTarget.expectedArtifactsIdentity.dev = "-1";
		firstTarget.expectedArtifactsTree.rootDev = normalizedRootDev.toString();
		for (const entry of firstTarget.expectedArtifactsTree.entries) entry.dev = normalizedRootDev.toString();
		await Bun.write(tombstonePath, `${JSON.stringify(tombstone)}\n`);
		let latestPending:
			| {
					attempt: number;
					plannedArtifactsPath: string;
					detachedArtifactsPath?: string;
					expectedArtifactsIdentity?: { dev: string };
					expectedArtifactsTree?: { rootDev: string; entries: Array<{ dev: string }> };
			  }
			| undefined;
		for (const name of (await fs.readdir(tombstones)).filter(name => name.includes(".cleanup-"))) {
			const receiptPath = path.join(tombstones, name);
			const parsed = JSON.parse(await Bun.file(receiptPath).text()) as NonNullable<typeof latestPending>;
			if (parsed.expectedArtifactsIdentity) parsed.expectedArtifactsIdentity.dev = "-1";
			if (parsed.expectedArtifactsTree) {
				parsed.expectedArtifactsTree.rootDev = normalizedRootDev.toString();
				for (const entry of parsed.expectedArtifactsTree.entries) entry.dev = normalizedRootDev.toString();
			}
			await Bun.write(receiptPath, `${JSON.stringify(parsed)}\n`);
			if (name.includes(".cleanup-pending-") && (!latestPending || parsed.attempt > latestPending.attempt)) {
				latestPending = parsed;
			}
		}
		if (!latestPending?.detachedArtifactsPath) throw new Error("Missing cleanup-pending receipt");
		await fs.rename(latestPending.detachedArtifactsPath, latestPending.plannedArtifactsPath);
		const lstat = vi.spyOn(syncFs, "lstatSync").mockImplementation(((
			target: syncFs.PathLike,
			options?: syncFs.StatSyncOptions,
		) => {
			const stat = rawLstat(target, options) as syncFs.BigIntStats;
			if (typeof stat.dev !== "bigint" || !stat.isDirectory()) return stat;
			const resolved = path.resolve(String(target));
			if (resolved !== path.resolve(artifacts) && !path.basename(resolved).startsWith(".gjc-delete-")) return stat;
			return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
				dev: normalizedRootDev,
			}) as syncFs.BigIntStats;
		}) as typeof syncFs.lstatSync);
		const snapshotDirectoryTree = native.snapshotDirectoryTree;
		const snapshot = vi.spyOn(native, "snapshotDirectoryTree").mockImplementation(pathname => {
			const observed = snapshotDirectoryTree(pathname);
			if (!observed.ok || !observed.snapshot) return observed;
			const resolved = path.resolve(String(pathname));
			if (resolved !== path.resolve(artifacts) && !path.basename(resolved).startsWith(".gjc-delete-"))
				return observed;
			return {
				ok: true,
				snapshot: {
					...observed.snapshot,
					rootDev: normalizedRootDev.toString(),
					entries: observed.snapshot.entries.map(entry => ({ ...entry, dev: normalizedRootDev.toString() })),
				},
			};
		});
		try {
			await expect(prepareManagedSessionScopeForWrite(scope)).resolves.toMatchObject({ kind: "resolved" });
		} finally {
			snapshot.mockRestore();
			lstat.mockRestore();
		}
		expect((await fs.readdir(tombstones)).some(name => name.includes(".cleanup-pending-"))).toBe(true);
	});

	it("lists an unchanged candidate when Windows exposes a signed device id", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		await fs.mkdir(legacy, { recursive: true });
		const candidate = path.join(legacy, "signed-windows-dev.jsonl");
		await Bun.write(candidate, transcript("signed-windows-dev", cwd));
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
		const lstatSync = syncFs.lstatSync.bind(syncFs);
		const fstatSync = syncFs.fstatSync.bind(syncFs);
		const signed = (stat: syncFs.BigIntStats) =>
			Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: -1n }) as syncFs.BigIntStats;
		vi.spyOn(syncFs, "lstatSync").mockImplementation(((target: syncFs.PathLike, options?: syncFs.StatSyncOptions) => {
			const stat = lstatSync(target, options) as syncFs.BigIntStats;
			if (typeof stat.dev !== "bigint" || path.resolve(String(target)) !== path.resolve(candidate)) return stat;
			return signed(stat);
		}) as typeof syncFs.lstatSync);
		vi.spyOn(syncFs, "fstatSync").mockImplementation(((fd: number, options?: syncFs.StatSyncOptions) => {
			const stat = fstatSync(fd, options) as syncFs.BigIntStats;
			return typeof stat.dev !== "bigint" || !stat.isFile() ? stat : signed(stat);
		}) as typeof syncFs.fstatSync);
		try {
			const listed = listManagedCandidates(scope);
			expect(listed.kind).toBe("complete");
			if (listed.kind !== "complete") return;
			expect(listed.owned.some(item => item.path === candidate)).toBe(true);
		} finally {
			if (platform) Object.defineProperty(process, "platform", platform);
		}
	});

	it("uses native Windows root metadata, tolerates pi-iso directory metadata drift, and rejects same-size content drift", async () => {
		const root = temporaryDirectory("gjc-native-root-authority-");
		temporaryDirectories.push(root);
		const artifacts = path.join(root, "artifacts");
		const nested = path.join(artifacts, "nested");
		await fs.mkdir(nested, { recursive: true });
		const payload = path.join(nested, "payload.txt");
		await Bun.write(payload, "original");
		const stat = syncFs.lstatSync(artifacts, { bigint: true });
		const snapshot = native.snapshotDirectoryTree(artifacts);
		if (!snapshot.ok || !snapshot.snapshot) throw new Error("Native snapshot unavailable");
		const nativeRoot = snapshot.snapshot.entries.find(
			entry => entry.relativePath === "" && entry.kind === "directory",
		);
		if (!nativeRoot) throw new Error("Native root missing");
		const authoritativeSize = (BigInt(nativeRoot.size) + 1n).toString();
		const expectedTree = {
			...snapshot.snapshot,
			entries: snapshot.snapshot.entries.map(entry =>
				entry.relativePath === "" ? { ...entry, size: authoritativeSize } : entry,
			),
		};
		const snapshotDirectoryTree = native.snapshotDirectoryTree;
		vi.spyOn(native, "snapshotDirectoryTree").mockImplementation(pathname => {
			const observed = snapshotDirectoryTree(pathname);
			if (!observed.ok || !observed.snapshot) return observed;
			return {
				...observed,
				snapshot: {
					...observed.snapshot,
					entries: observed.snapshot.entries.map(entry => {
						if (entry.relativePath === "")
							return { ...entry, size: authoritativeSize, mtimeNs: nativeRoot.mtimeNs };
						if (entry.relativePath === "nested" && entry.kind === "directory")
							return { ...entry, size: "0", mtimeNs: "0", ctimeNs: "0" };
						return entry;
					}),
				},
			};
		});
		const identity = {
			dev: stat.dev,
			ino: stat.ino,
			size: BigInt(authoritativeSize),
			mtimeNs: BigInt(nativeRoot.mtimeNs),
		};
		expect(matchesMigrationArtifactRoot(artifacts, identity, expectedTree, "win32")).toBe(true);
		await Bun.write(payload, "modified");
		expect(matchesMigrationArtifactRoot(artifacts, identity, expectedTree, "win32")).toBe(false);
	});

	it("uses native root metadata for cleanup authority on Windows without changing non-Windows checks", async () => {
		const root = temporaryDirectory("gjc-cleanup-authority-root-");
		temporaryDirectories.push(root);
		const retainedPath = path.join(root, "retained");
		await fs.mkdir(retainedPath);
		const originalSnapshotEmptyDirectory = native.snapshotEmptyDirectory;
		const observed = originalSnapshotEmptyDirectory(retainedPath);
		if (!observed.ok || !observed.snapshot) throw new Error("Native snapshot unavailable");
		const nativeRoot = observed.snapshot.entries.find(
			entry => entry.relativePath === "" && entry.kind === "directory",
		);
		if (!nativeRoot) throw new Error("Native root missing");
		const expectedTree: NativeDirectoryTreeSnapshot = {
			...observed.snapshot,
			entries: observed.snapshot.entries.map(entry =>
				entry.relativePath === "" && entry.kind === "directory" ? { ...entry, size: "4096" } : entry,
			),
		};
		vi.spyOn(native, "snapshotEmptyDirectory").mockImplementation(pathname => {
			const actual = originalSnapshotEmptyDirectory(pathname);
			if (pathname !== retainedPath || !actual.ok || !actual.snapshot) return actual;
			return {
				...actual,
				snapshot: {
					...actual.snapshot,
					entries: actual.snapshot.entries.map(entry =>
						entry.relativePath === "" && entry.kind === "directory" ? { ...entry, size: "4096" } : entry,
					),
				},
			};
		});
		const stat = syncFs.lstatSync(retainedPath, { bigint: true });
		stat.dev = BigInt(nativeRoot.dev);
		stat.ino = BigInt(nativeRoot.ino);
		stat.size = 0n;
		stat.mtimeNs = BigInt(nativeRoot.mtimeNs);
		vi.spyOn(syncFs, "lstatSync").mockReturnValue(stat);
		const parentStat = syncFs.lstatSync(path.dirname(retainedPath), { bigint: true });
		const cleanup = {
			state: "cleanup_pending" as const,
			role: "exchange_placeholder" as const,
			retainedPath,
			identity: {
				dev: BigInt(nativeRoot.dev),
				ino: BigInt(nativeRoot.ino),
				size: 4096n,
				mtimeNs: BigInt(nativeRoot.mtimeNs),
				parentDev: parentStat.dev,
				parentIno: parentStat.ino,
			},
			tree: expectedTree,
		};
		const parent = path.dirname(retainedPath);

		expect(cleanupAuthorityMatches(cleanup, parent, "win32")).toBe(true);
		expect(
			cleanupAuthorityMatches({ ...cleanup, identity: { ...cleanup.identity, size: 4097n } }, parent, "win32"),
		).toBe(false);
		expect(
			cleanupAuthorityMatches(
				{ ...cleanup, identity: { ...cleanup.identity, mtimeNs: cleanup.identity.mtimeNs + 1n } },
				parent,
				"win32",
			),
		).toBe(false);
		expect(
			cleanupAuthorityMatches(
				{ ...cleanup, identity: { ...cleanup.identity, dev: cleanup.identity.dev + 1n } },
				parent,
				"win32",
			),
		).toBe(false);
		expect(cleanupAuthorityMatches(cleanup, path.join(root, "other"), "win32")).toBe(false);
		expect(
			cleanupAuthorityMatches({ ...cleanup, identity: { ...cleanup.identity, size: 0n } }, parent, "darwin"),
		).toBe(true);
	});

	it("forces the win32 producer branch so cleanup identity comes from the native root", async () => {
		const root = temporaryDirectory("gjc-cleanup-producer-");
		temporaryDirectories.push(root);
		const originalPath = path.join(root, "artifacts");
		await fs.mkdir(originalPath);
		await Bun.write(path.join(originalPath, "kept.txt"), "kept");

		const tree = native.snapshotDirectoryTree(originalPath);
		if (!tree.ok || !tree.snapshot) throw new Error("Native snapshot unavailable");
		const treeRoot = tree.snapshot.entries.find(entry => entry.relativePath === "" && entry.kind === "directory");
		if (!treeRoot) throw new Error("Native root missing");
		const stat = syncFs.lstatSync(originalPath, { bigint: true });

		// On this host Bun's directory size and the native root size often agree,
		// so a plain run cannot tell the two authorities apart. Inject a size that
		// is guaranteed to differ from the real native root so the assertion below
		// can only pass if the producer reads the mocked native root. Hardcoding
		// 4096 is not hermetic: Linux directory sizes can already be 4096.
		// Reverting the win32 branch makes this test fail.
		const originalSnapshot = native.snapshotEmptyDirectory;
		const divergentSize = (BigInt(treeRoot.size) + 1n).toString();
		expect(divergentSize).not.toBe(treeRoot.size);
		// Scope the divergence to the retained placeholder only; the detached
		// original is validated by a separate upstream check that must see real
		// values.
		const placeholderPrefix = ".gjc-exact-unlink-placeholder-";
		vi.spyOn(native, "snapshotEmptyDirectory").mockImplementation(pathname => {
			const actual = originalSnapshot(pathname);
			if (!path.basename(String(pathname)).startsWith(placeholderPrefix)) return actual;
			if (!actual.ok || !actual.snapshot) return actual;
			return {
				...actual,
				snapshot: {
					...actual.snapshot,
					entries: actual.snapshot.entries.map(entry =>
						entry.relativePath === "" && entry.kind === "directory" ? { ...entry, size: divergentSize } : entry,
					),
				},
			};
		});

		const detached = detachArtifactRootForMigration(
			{
				originalPath,
				detachedPath: path.join(root, ".gjc-migrate-fork-artifacts"),
				identity: {
					dev: stat.dev,
					ino: stat.ino,
					size: BigInt(treeRoot.size),
					mtimeNs: BigInt(treeRoot.mtimeNs),
					parentDev: syncFs.lstatSync(path.dirname(originalPath), { bigint: true }).dev,
					parentIno: syncFs.lstatSync(path.dirname(originalPath), { bigint: true }).ino,
				},
				tree: tree.snapshot,
			},
			"win32",
		);

		expect(detached.detachOutcome === "clean" || detached.detachOutcome === "cleanup_pending").toBe(true);
		if (detached.detachOutcome === "cleanup_pending") {
			// Only a native-root read yields the injected divergent size; a
			// Bun-sourced capture would carry the real directory size instead.
			expect(detached.cleanup.identity.size).toBe(BigInt(divergentSize));
			expect(detached.cleanup.identity.size).not.toBe(stat.size);
			expect(cleanupAuthorityMatches(detached.cleanup, root, "win32")).toBe(true);
		}
	});

	it("tolerates a POSIX root ctime change caused by detaching artifacts", async () => {
		const root = temporaryDirectory("gjc-posix-root-ctime-");
		temporaryDirectories.push(root);
		const artifacts = path.join(root, "artifacts");
		await fs.mkdir(artifacts);
		const stat = syncFs.lstatSync(artifacts, { bigint: true });
		const snapshot = native.snapshotDirectoryTree(artifacts);
		if (!snapshot.ok || !snapshot.snapshot) throw new Error("Native snapshot unavailable");
		const snapshotDirectoryTree = native.snapshotDirectoryTree;
		vi.spyOn(native, "snapshotDirectoryTree").mockImplementation(pathname => {
			const observed = snapshotDirectoryTree(pathname);
			if (!observed.ok || !observed.snapshot) return observed;
			return {
				...observed,
				snapshot: {
					...observed.snapshot,
					entries: observed.snapshot.entries.map(entry =>
						entry.relativePath === "" && entry.kind === "directory"
							? { ...entry, ctimeNs: (BigInt(entry.ctimeNs) + 1n).toString() }
							: entry,
					),
				},
			};
		});
		expect(
			matchesMigrationArtifactRoot(
				artifacts,
				{ dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs },
				snapshot.snapshot,
				"darwin",
			),
		).toBe(true);
	});
	it("rejects POSIX nested-directory ctime drift", async () => {
		const root = temporaryDirectory("gjc-posix-directory-ctime-");
		temporaryDirectories.push(root);
		const artifacts = path.join(root, "artifacts");
		await fs.mkdir(path.join(artifacts, "nested"), { recursive: true });
		const stat = syncFs.lstatSync(artifacts, { bigint: true });
		const snapshot = native.snapshotDirectoryTree(artifacts);
		if (!snapshot.ok || !snapshot.snapshot) throw new Error("Native snapshot unavailable");
		const snapshotDirectoryTree = native.snapshotDirectoryTree;
		vi.spyOn(native, "snapshotDirectoryTree").mockImplementation(pathname => {
			const observed = snapshotDirectoryTree(pathname);
			if (!observed.ok || !observed.snapshot) return observed;
			return {
				...observed,
				snapshot: {
					...observed.snapshot,
					entries: observed.snapshot.entries.map(entry =>
						entry.relativePath === "nested" && entry.kind === "directory"
							? { ...entry, ctimeNs: (BigInt(entry.ctimeNs) + 1n).toString() }
							: entry,
					),
				},
			};
		});
		expect(
			matchesMigrationArtifactRoot(
				artifacts,
				{ dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs },
				snapshot.snapshot,
				"darwin",
			),
		).toBe(false);
	});

	it("replays a genuinely clean detached receipt", async () => {
		const interrupted = await interruptedArtifactMigration("clean-detached", "clean");
		const record = JSON.parse(await Bun.file(interrupted.receipt).text()) as {
			detachOutcome?: unknown;
			sourceArtifactQuarantine?: { detachedPath?: string; tree?: NativeDirectoryTreeSnapshot };
			sourceArtifactCleanup?: unknown;
		};
		expect(record.detachOutcome).toBe("clean");
		expect(record.sourceArtifactCleanup).toBeUndefined();
		vi.restoreAllMocks();
		const detachedPath = record.sourceArtifactQuarantine?.detachedPath;
		const tree = record.sourceArtifactQuarantine?.tree;
		if (!detachedPath || !tree) throw new Error("Missing detached artifact authority");
		const snapshotDirectoryTree = native.snapshotDirectoryTree;
		vi.spyOn(native, "snapshotDirectoryTree").mockImplementation(pathname =>
			pathname === detachedPath ? { ok: true, snapshot: tree } : snapshotDirectoryTree(pathname),
		);
		const resolved = resolveManagedScope({
			cwd: interrupted.cwd,
			agentDir: interrupted.agentDir,
			sessionsRoot: interrupted.sessionsRoot,
		});
		if (resolved.kind !== "resolved") throw new Error(resolved.message);
		const restarted = listManagedCandidates(resolved.scope);
		if (restarted.kind !== "complete") throw new Error("Could not list restarted candidates");
		const listed = restarted.owned.find(candidate => candidate.provenance === "legacy");
		const legacy = listed && bindManagedCandidateDigest(listed);
		if (!legacy) throw new Error("Missing restarted legacy candidate");
		expect(() => restorePreparedArtifactRoot(resolved.scope, legacy)).not.toThrow();
		expect((await fs.stat(interrupted.artifacts)).isDirectory()).toBe(true);
	});

	it("retains recovery receipts when restoration leaves cleanup pending", async () => {
		const interrupted = await interruptedArtifactMigration("cleanup-pending-receipt", "clean");
		const record = JSON.parse(await Bun.file(interrupted.receipt).text()) as {
			sourceArtifactQuarantine?: { detachedPath?: string; tree?: NativeDirectoryTreeSnapshot };
		};
		const detachedPath = record.sourceArtifactQuarantine?.detachedPath;
		const tree = record.sourceArtifactQuarantine?.tree;
		if (!detachedPath || !tree) throw new Error("Missing detached artifact authority");
		vi.restoreAllMocks();
		const snapshotDirectoryTree = native.snapshotDirectoryTree;
		vi.spyOn(native, "snapshotDirectoryTree").mockImplementation(pathname =>
			pathname === detachedPath ? { ok: true, snapshot: tree } : snapshotDirectoryTree(pathname),
		);
		vi.spyOn(native, "exactRestore").mockImplementation((source, destination) => {
			syncFs.renameSync(source, destination);
			syncFs.mkdirSync(source);
			return { ok: false, code: "cleanup_pending", retainedPlaceholderPath: source } as NativeExactUnlinkResult;
		});
		const resolved = resolveManagedScope({
			cwd: interrupted.cwd,
			agentDir: interrupted.agentDir,
			sessionsRoot: interrupted.sessionsRoot,
		});
		if (resolved.kind !== "resolved") throw new Error(resolved.message);
		const restarted = listManagedCandidates(resolved.scope);
		if (restarted.kind !== "complete") throw new Error("Could not list restarted candidates");
		const listed = restarted.owned.find(candidate => candidate.provenance === "legacy");
		const legacy = listed && bindManagedCandidateDigest(listed);
		if (!legacy) throw new Error("Missing restarted legacy candidate");
		expect(await openManagedCandidateForWrite(resolved.scope, legacy)).toMatchObject({ kind: "error" });
		expect(syncFs.existsSync(interrupted.receipt)).toBe(true);
		expect(syncFs.existsSync(detachedPath)).toBe(true);
	});

	it("reconciles a clean receipt left after restoration before a second restart", async () => {
		const interrupted = await interruptedArtifactMigration("clean-restored-stale-receipt", "clean");
		const record = JSON.parse(await Bun.file(interrupted.receipt).text()) as {
			sourceArtifactQuarantine?: { detachedPath?: string; tree?: NativeDirectoryTreeSnapshot };
		};
		const detachedPath = record.sourceArtifactQuarantine?.detachedPath;
		const tree = record.sourceArtifactQuarantine?.tree;
		if (!detachedPath || !tree) throw new Error("Missing detached artifact authority");
		vi.restoreAllMocks();
		const snapshotDirectoryTree = native.snapshotDirectoryTree;
		vi.spyOn(native, "snapshotDirectoryTree").mockImplementation(pathname =>
			pathname === detachedPath || pathname === interrupted.artifacts
				? { ok: true, snapshot: tree }
				: snapshotDirectoryTree(pathname),
		);
		const first = await restartedLegacy(interrupted);
		let restored = false;
		const exactRestore = native.exactRestore;
		vi.spyOn(native, "exactRestore").mockImplementation((...args) => {
			restored = true;
			return exactRestore(...args);
		});
		const unlinkOriginal = syncFs.unlinkSync.bind(syncFs);
		const unlink = vi.spyOn(syncFs, "unlinkSync").mockImplementation(pathname => {
			if (
				restored &&
				path
					.resolve(String(pathname))
					.startsWith(
						`${path.resolve(first.scope.directoryPath, ".gjc-managed-session-internal", "receipts")}${path.sep}`,
					)
			)
				throw new Error("durability_failed");
			return unlinkOriginal(pathname);
		});
		expect(await openManagedCandidateForWrite(first.scope, first.legacy)).toMatchObject({
			kind: "error",
			code: "durability_failed",
		});
		unlink.mockRestore();
		expect((await fs.stat(interrupted.artifacts)).isDirectory()).toBe(true);
		const stale = JSON.parse(await Bun.file(interrupted.receipt).text()) as {
			detachOutcome?: unknown;
			sourceArtifactQuarantine?: { detachedPath?: string };
		};
		expect(stale.detachOutcome).toBe("clean");
		expect(stale.sourceArtifactQuarantine?.detachedPath).toBeDefined();
		if (stale.sourceArtifactQuarantine?.detachedPath)
			await expect(fs.access(stale.sourceArtifactQuarantine.detachedPath)).rejects.toMatchObject({ code: "ENOENT" });

		const second = await restartedLegacy(interrupted);
		expect(await openManagedCandidateForWrite(second.scope, second.legacy)).toMatchObject({ kind: "opened" });
	});

	it("fails closed when a clean receipt's original artifact root was replaced", async () => {
		const interrupted = await interruptedArtifactMigration("clean-replaced-root", "clean");
		vi.restoreAllMocks();
		await fs.mkdir(interrupted.artifacts);
		await Bun.write(path.join(interrupted.artifacts, "foreign.txt"), "foreign");
		const restarted = await restartedLegacy(interrupted);
		expect(() => restorePreparedArtifactRoot(restarted.scope, restarted.legacy)).toThrow("durability_failed");
	});

	it("fails closed when clean or cleanup-pending receipts omit detachOutcome", async () => {
		for (const detachOutcome of ["clean", "cleanup_pending"] as const) {
			const interrupted = await interruptedArtifactMigration(
				`missing-detach-outcome-${detachOutcome}`,
				detachOutcome,
			);
			const record = JSON.parse(await Bun.file(interrupted.receipt).text()) as Record<string, unknown>;
			delete record.detachOutcome;
			await Bun.write(interrupted.receipt, `${JSON.stringify(record)}\n`);
			vi.restoreAllMocks();
			const restarted = await restartedLegacy(interrupted);
			expect(() => restorePreparedArtifactRoot(restarted.scope, restarted.legacy)).toThrow("durability_failed");
		}
	});

	it("fails closed when cleanup authority is deleted from a cleanup-pending receipt", async () => {
		const interrupted = await interruptedArtifactMigration("deleted-cleanup-authority", "cleanup_pending");
		const record = JSON.parse(await Bun.file(interrupted.receipt).text()) as Record<string, unknown>;
		expect(record.detachOutcome).toBe("cleanup_pending");
		delete record.sourceArtifactCleanup;
		await Bun.write(interrupted.receipt, `${JSON.stringify(record)}\n`);
		vi.restoreAllMocks();
		const resolved = resolveManagedScope({
			cwd: interrupted.cwd,
			agentDir: interrupted.agentDir,
			sessionsRoot: interrupted.sessionsRoot,
		});
		if (resolved.kind !== "resolved") throw new Error(resolved.message);
		const restarted = listManagedCandidates(resolved.scope);
		if (restarted.kind !== "complete") throw new Error("Could not list restarted candidates");
		const listed = restarted.owned.find(candidate => candidate.provenance === "legacy");
		const legacy = listed && bindManagedCandidateDigest(listed);
		if (!legacy) throw new Error("Missing restarted legacy candidate");
		expect(() => restorePreparedArtifactRoot(resolved.scope, legacy)).toThrow("durability_failed");
	});

	it("matches a base-format tombstone against a normalized Windows candidate identity", async () => {
		const { cwd, scope } = await fixture();
		const winScope = { ...scope, platform: "win32" as const };
		const tombstoneDirectory = path.join(managedInternalDirectory(winScope), MANAGED_TOMBSTONES_DIRECTORY);
		await fs.mkdir(tombstoneDirectory, { recursive: true });
		const transcriptPath = path.join(cwd, "pending-windows-serial.jsonl");
		const identity = {
			canonicalPath: transcriptPath,
			sessionId: "pending-windows-serial",
			dev: 4_294_967_295n,
			ino: 7n,
			nlink: 1n,
			size: 10,
			mtimeMs: 1,
			mtimeNs: 5n,
			ctimeNs: 6n,
			sha256: "a".repeat(64),
		};
		const candidate = {
			sessionId: "pending-windows-serial",
			path: transcriptPath,
			cwd,
			provenance: "legacy" as const,
			identity,
			migrationState: "legacy_unmigrated" as const,
		};
		await Bun.write(
			path.join(tombstoneDirectory, "base-tombstone.json"),
			JSON.stringify({
				schemaVersion: 2,
				state: "retired",
				scope: scopeDigest("win32", winScope.canonicalCwd),
				targets: [
					{
						path: candidate.path,
						sessionId: candidate.sessionId,
						cwd,
						identity: {
							canonicalPath: identity.canonicalPath,
							sessionId: identity.sessionId,
							dev: "18446744073709551615",
							ino: identity.ino.toString(),
							size: identity.size,
							mtimeNs: identity.mtimeNs.toString(),
							sha256: identity.sha256,
						},
					},
				],
			}),
		);
		const retired = retiredTargetKeys(winScope);
		expect(mayBeRetiredIn(retired, candidate)).toBe(true);
		expect(isRetiredIn(retired, candidate)).toBe(true);
	});

	it("rejects out-of-range Windows tombstone device IDs instead of narrowing them", async () => {
		const { cwd, scope } = await fixture();
		const winScope = { ...scope, platform: "win32" as const };
		const tombstoneDirectory = path.join(managedInternalDirectory(winScope), MANAGED_TOMBSTONES_DIRECTORY);
		await fs.mkdir(tombstoneDirectory, { recursive: true });
		const transcriptPath = path.join(cwd, "over-range-tombstone.jsonl");
		const identity = {
			canonicalPath: transcriptPath,
			sessionId: "over-range-tombstone",
			dev: 2222n,
			ino: 9n,
			nlink: 1n,
			size: 12,
			mtimeMs: 1,
			mtimeNs: 5n,
			ctimeNs: 6n,
			sha256: "d".repeat(64),
		};
		const candidate = {
			sessionId: "over-range-tombstone",
			path: transcriptPath,
			cwd,
			provenance: "legacy" as const,
			identity,
			migrationState: "legacy_unmigrated" as const,
		};
		await Bun.write(
			path.join(tombstoneDirectory, "over-range-tombstone.json"),
			JSON.stringify({
				schemaVersion: 2,
				state: "retired",
				scope: scopeDigest("win32", winScope.canonicalCwd),
				targets: [
					{
						path: candidate.path,
						sessionId: candidate.sessionId,
						cwd,
						identity: {
							canonicalPath: identity.canonicalPath,
							sessionId: identity.sessionId,
							dev: ((1n << 64n) + 2222n).toString(),
							ino: identity.ino.toString(),
							size: identity.size,
							mtimeNs: identity.mtimeNs.toString(),
							sha256: identity.sha256,
						},
					},
				],
			}),
		);
		const retired = retiredTargetKeys(winScope);
		expect(mayBeRetiredIn(retired, candidate)).toBe(false);
		expect(isRetiredIn(retired, candidate)).toBe(false);
	});

	it("does not hide a colliding candidate from a GUID-mismatched Windows tombstone when listing", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const transcriptPath = path.join(legacy, "guid-mismatched-listing.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await Bun.write(transcriptPath, transcript("guid-mismatched-listing", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete") throw new Error("Missing initial listing");
		const candidate = listed.owned.find(entry => entry.path === transcriptPath);
		if (!candidate) throw new Error("Missing candidate");
		const bound = bindManagedCandidateDigest(candidate);
		if (!bound) throw new Error("Missing bound candidate");
		await fs.mkdir(scope.directoryPath, { recursive: true });
		const tombstoneDirectory = path.join(managedInternalDirectory(scope), MANAGED_TOMBSTONES_DIRECTORY);
		await fs.mkdir(tombstoneDirectory, { recursive: true });
		const volumeA = "\\\\?\\Volume{11111111-2222-3333-4444-555555555555}";
		const volumeB = "\\\\?\\Volume{aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee}";
		await Bun.write(
			path.join(tombstoneDirectory, "guid-mismatched-listing.json"),
			JSON.stringify({
				schemaVersion: 2,
				state: "retired",
				scope: scopeDigest("win32", scope.canonicalCwd),
				targets: [
					{
						path: bound.path,
						sessionId: bound.sessionId,
						cwd,
						volumeGuid: volumeA,
						identity: {
							canonicalPath: bound.identity.canonicalPath,
							sessionId: bound.identity.sessionId,
							dev: bound.identity.dev.toString(),
							ino: bound.identity.ino.toString(),
							size: bound.identity.size,
							mtimeNs: bound.identity.mtimeNs.toString(),
							sha256: bound.identity.sha256,
						},
					},
				],
			}),
		);
		const rawLstat = syncFs.lstatSync.bind(syncFs);
		const resolveVolume = (pathname: string) => {
			const stat = rawLstat(pathname, { bigint: true }) as syncFs.BigIntStats;
			return {
				ok: true as const,
				platform: "win32" as const,
				canonicalPath: `${volumeB}\\sessions`,
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
			};
		};
		const winScope = { ...scope, platform: "win32" as const };
		const canonicalIdentity = native.canonicalExistingDirectoryIdentity;
		const canonical = vi.spyOn(native, "canonicalExistingDirectoryIdentity").mockImplementation(pathname => {
			const identity = canonicalIdentity(pathname);
			return identity.ok ? { ...identity, platform: "win32" } : identity;
		});
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = resolveVolume;
		try {
			const restarted = listManagedCandidates(winScope);
			expect(restarted.kind).toBe("complete");
			if (restarted.kind !== "complete") return;
			expect(restarted.owned.some(entry => entry.path === bound.path)).toBe(true);
			expect(restarted.invalid.some(entry => entry.code === "source_changed")).toBe(false);
		} finally {
			ManagedSessionScopeTestHooks.platform = undefined;
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = undefined;
			canonical.mockRestore();
		}
	});

	it("keeps a base-version Windows tombstone unresolved across a serial renumber", async () => {
		const { cwd, scope } = await fixture();
		const winScope = { ...scope, platform: "win32" as const };
		const tombstoneDirectory = path.join(managedInternalDirectory(winScope), MANAGED_TOMBSTONES_DIRECTORY);
		await fs.mkdir(tombstoneDirectory, { recursive: true });
		const transcriptPath = path.join(cwd, "base-serial-tombstone.jsonl");
		const identity = {
			canonicalPath: transcriptPath,
			sessionId: "base-serial-tombstone",
			dev: 2222n,
			ino: 9n,
			nlink: 1n,
			size: 12,
			mtimeMs: 1,
			mtimeNs: 5n,
			ctimeNs: 6n,
			sha256: "a".repeat(64),
		};
		const candidate = {
			sessionId: "base-serial-tombstone",
			path: transcriptPath,
			cwd,
			provenance: "legacy" as const,
			identity,
			migrationState: "legacy_unmigrated" as const,
		};
		await Bun.write(
			path.join(tombstoneDirectory, "base-serial-tombstone.json"),
			JSON.stringify({
				schemaVersion: 2,
				state: "retired",
				scope: scopeDigest("win32", winScope.canonicalCwd),
				targets: [
					{
						path: candidate.path,
						sessionId: candidate.sessionId,
						cwd,
						identity: {
							canonicalPath: identity.canonicalPath,
							sessionId: identity.sessionId,
							dev: "1111",
							ino: identity.ino.toString(),
							size: identity.size,
							mtimeNs: identity.mtimeNs.toString(),
							sha256: identity.sha256,
						},
					},
				],
			}),
		);
		const retired = retiredTargetKeys(winScope);
		expect(mayBeRetiredIn(retired, candidate)).toBe(true);
		expect(isRetiredIn(retired, candidate)).toBe(true);
		const replacement = {
			...candidate,
			identity: { ...candidate.identity, sha256: "b".repeat(64) },
		};
		expect(mayBeRetiredIn(retired, replacement)).toBe(true);
		expect(isRetiredIn(retired, replacement)).toBe(false);
	});

	it("does not mark a replacement-volume candidate retired from a volume-GUID tombstone", async () => {
		const { cwd, scope } = await fixture();
		const winScope = { ...scope, platform: "win32" as const };
		const tombstoneDirectory = path.join(managedInternalDirectory(winScope), MANAGED_TOMBSTONES_DIRECTORY);
		await fs.mkdir(tombstoneDirectory, { recursive: true });
		const transcriptPath = path.join(cwd, "replacement-volume-tombstone.jsonl");
		const identity = {
			canonicalPath: transcriptPath,
			sessionId: "replacement-volume-tombstone",
			dev: 2222n,
			ino: 10n,
			nlink: 1n,
			size: 12,
			mtimeMs: 1,
			mtimeNs: 7n,
			ctimeNs: 8n,
			sha256: "c".repeat(64),
		};
		const candidate = {
			sessionId: "replacement-volume-tombstone",
			path: transcriptPath,
			cwd,
			provenance: "legacy" as const,
			identity,
			migrationState: "legacy_unmigrated" as const,
		};
		await Bun.write(
			path.join(tombstoneDirectory, "replacement-volume-tombstone.json"),
			JSON.stringify({
				schemaVersion: 2,
				state: "retired",
				scope: scopeDigest("win32", winScope.canonicalCwd),
				targets: [
					{
						path: candidate.path,
						sessionId: candidate.sessionId,
						cwd,
						volumeGuid: "\\\\?\\volume{11111111-2222-3333-4444-555555555555}",
						identity: {
							canonicalPath: identity.canonicalPath,
							sessionId: identity.sessionId,
							dev: "1111",
							ino: identity.ino.toString(),
							size: identity.size,
							mtimeNs: identity.mtimeNs.toString(),
							sha256: identity.sha256,
						},
					},
				],
			}),
		);
		const retired = retiredTargetKeys(winScope);
		expect(mayBeRetiredIn(retired, candidate)).toBe(false);
		expect(isRetiredIn(retired, candidate)).toBe(false);
	});

	it("refuses tombstone replay after a Windows volume GUID mismatch even when numeric identity matches", async () => {
		const { cwd, agentDir, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const transcriptPath = path.join(legacy, "mismatched-volume-tombstone.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await Bun.write(transcriptPath, transcript("mismatched-volume-tombstone", cwd));
		const listed = listManagedCandidates(scope);
		if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing legacy candidate");
		const candidate = listed.owned[0];
		const volumeA = "\\\\?\\Volume{11111111-2222-3333-4444-555555555555}";
		const volumeB = "\\\\?\\Volume{aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee}";
		const rawLstat = syncFs.lstatSync.bind(syncFs);
		const resolveVolume = (volume: string) => (pathname: string) => {
			const stat = rawLstat(pathname, { bigint: true }) as syncFs.BigIntStats;
			return {
				ok: true as const,
				platform: "win32" as const,
				canonicalPath: `${volume}\\sessions`,
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
			};
		};
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionStorageTestHooks.forcePathBacked = true;
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = resolveVolume(volumeA);
		expect(prepareManagedSessionScopeForWriteSync(scope).kind).toBe("resolved");
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
			if (event.flow === "direct" && event.stage === "initial") throw new Error("test_crash");
		};
		try {
			await expect(deleteManagedSessionCandidate(scope, candidate)).resolves.toMatchObject({
				kind: "error",
				message: "test_crash",
			});
		} finally {
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
		}
		expect(syncFs.existsSync(transcriptPath)).toBe(true);
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = resolveVolume(volumeB);
		const restarted = resolveManagedScope({ cwd, agentDir, sessionsRoot });
		if (restarted.kind !== "resolved") throw new Error(restarted.message);
		await expect(prepareManagedSessionScopeForWrite(restarted.scope)).resolves.toMatchObject({ kind: "resolved" });
		expect(syncFs.existsSync(transcriptPath)).toBe(true);
	});

	it("matches a base-version committed receipt after Windows device normalization", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const sourcePath = path.join(legacy, "base-committed-receipt.jsonl");
		const destinationPath = path.join(scope.directoryPath, "base-committed-receipt.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.mkdir(scope.directoryPath, { recursive: true });
		const bytes = transcript("base-committed-receipt", cwd);
		await Bun.write(sourcePath, bytes);
		await Bun.write(destinationPath, bytes);
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		const lstatSync = syncFs.lstatSync.bind(syncFs);
		const fstatSync = syncFs.fstatSync.bind(syncFs);
		const signed = (stat: syncFs.BigIntStats) =>
			Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: -1n }) as syncFs.BigIntStats;
		let receiptFile = "";
		const lstat = vi.spyOn(syncFs, "lstatSync").mockImplementation(((
			target: syncFs.PathLike,
			options?: syncFs.StatSyncOptions,
		) => {
			const stat = lstatSync(target, options) as syncFs.BigIntStats;
			const resolved = path.resolve(String(target));
			if (
				typeof stat.dev !== "bigint" ||
				(resolved !== path.resolve(sourcePath) &&
					resolved !== path.resolve(destinationPath) &&
					(receiptFile === "" || resolved !== path.resolve(receiptFile)))
			)
				return stat;
			return signed(stat);
		}) as typeof syncFs.lstatSync);
		const fstat = vi.spyOn(syncFs, "fstatSync").mockImplementation(((
			fd: number,
			options?: syncFs.StatSyncOptions,
		) => {
			const stat = fstatSync(fd, options) as syncFs.BigIntStats;
			return typeof stat.dev !== "bigint" || !stat.isFile() ? stat : signed(stat);
		}) as typeof syncFs.fstatSync);
		try {
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
			const source = inspectCandidate(sourcePath, "legacy");
			const destination = inspectCandidate(destinationPath, "v2");
			if ("code" in source || "code" in destination) throw new Error("Expected inspected receipt candidates");
			const winScope = { ...scope, platform: "win32" as const };
			const legacyOperation = legacyStableOperationName(source);
			if (!legacyOperation) throw new Error("Missing legacy operation name");
			const receipt = receiptPathFor(winScope, source, "committed", legacyOperation);
			receiptFile = receipt;
			await fs.mkdir(path.dirname(receipt), { recursive: true });
			const legacyDev = "18446744073709551615";
			await Bun.write(
				receipt,
				`${JSON.stringify({
					schemaVersion: 2,
					state: "committed",
					policy: "copy-retain",
					scope: scopeDigest(winScope.platform, winScope.canonicalCwd),
					source: {
						path: source.path,
						sessionId: source.sessionId,
						header: { id: source.sessionId, cwd: source.cwd },
						identity: {
							dev: legacyDev,
							ino: source.identity.ino.toString(),
							size: source.identity.size,
							mtimeNs: source.identity.mtimeNs.toString(),
						},
						sha256: source.identity.sha256,
					},
					destination: {
						path: destination.path,
						sessionId: destination.sessionId,
						header: { id: destination.sessionId, cwd: destination.cwd },
						identity: {
							dev: legacyDev,
							ino: destination.identity.ino.toString(),
							size: destination.identity.size,
							mtimeNs: destination.identity.mtimeNs.toString(),
						},
						sha256: destination.identity.sha256,
					},
					artifactManifest: [],
				})}\n`,
			);
			expect(receiptMatches(receipt, source, destination, winScope)).toBe(true);
			const canonicalIdentity = native.canonicalExistingDirectoryIdentity;
			const canonical = vi.spyOn(native, "canonicalExistingDirectoryIdentity").mockImplementation(pathname => {
				const identity = canonicalIdentity(pathname);
				return identity.ok ? { ...identity, platform: "win32" } : identity;
			});
			try {
				const listed = listManagedCandidates(winScope);
				expect(listed.kind).toBe("complete");
				if (listed.kind !== "complete") return;
				expect(
					listed.owned.map(candidate => [candidate.provenance, candidate.path, candidate.migrationState]),
				).toEqual([["v2", destination.path, "migrated_v2"]]);
			} finally {
				canonical.mockRestore();
			}
		} finally {
			lstat.mockRestore();
			fstat.mockRestore();
			if (platform) Object.defineProperty(process, "platform", platform);
		}
	});

	it("pairs a committed migration across a verified Windows serial change", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const sourcePath = path.join(legacy, "serial-changed-committed.jsonl");
		const destinationPath = path.join(scope.directoryPath, "serial-changed-committed.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.mkdir(scope.directoryPath, { recursive: true });
		const bytes = transcript("serial-changed-committed", cwd);
		await Bun.write(sourcePath, bytes);
		await Bun.write(destinationPath, bytes);
		const volume = "\\\\?\\volume{11111111-2222-3333-4444-555555555555}";
		const rawLstat = syncFs.lstatSync.bind(syncFs);
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
			const stat = rawLstat(pathname, { bigint: true }) as syncFs.BigIntStats;
			return {
				ok: true,
				platform: "win32",
				canonicalPath: `${volume}\\sessions`,
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
			};
		};
		const canonicalIdentity = native.canonicalExistingDirectoryIdentity;
		const canonical = vi.spyOn(native, "canonicalExistingDirectoryIdentity").mockImplementation(pathname => {
			const identity = canonicalIdentity(pathname);
			return identity.ok ? { ...identity, platform: "win32" } : identity;
		});
		try {
			const source = inspectCandidate(sourcePath, "legacy");
			const destination = inspectCandidate(destinationPath, "v2");
			if ("code" in source || "code" in destination) throw new Error("Expected inspected receipt candidates");
			const winScope = { ...scope, platform: "win32" as const };
			const oldDev = source.identity.dev - 1n;
			const oldSource = { ...source, identity: { ...source.identity, dev: oldDev } };
			const receipt = receiptPathFor(winScope, oldSource, "committed");
			await fs.mkdir(path.dirname(receipt), { recursive: true });
			await Bun.write(
				receipt,
				`${JSON.stringify({
					schemaVersion: 2,
					state: "committed",
					policy: "copy-retain",
					scope: scopeDigest("win32", winScope.canonicalCwd),
					sourceVolumeGuid: volume,
					source: {
						path: source.path,
						sessionId: source.sessionId,
						header: { id: source.sessionId, cwd: source.cwd },
						identity: {
							dev: oldDev.toString(),
							ino: source.identity.ino.toString(),
							size: source.identity.size,
							mtimeNs: source.identity.mtimeNs.toString(),
						},
						sha256: source.identity.sha256,
					},
					destination: {
						path: destination.path,
						sessionId: destination.sessionId,
						header: { id: destination.sessionId, cwd: destination.cwd },
						identity: {
							dev: oldDev.toString(),
							ino: destination.identity.ino.toString(),
							size: destination.identity.size,
							mtimeNs: destination.identity.mtimeNs.toString(),
						},
						sha256: destination.identity.sha256,
					},
					artifactManifest: [],
				})}\n`,
			);
			expect(receiptMatches(receipt, source, destination, winScope)).toBe(true);
			const listed = listManagedCandidates(winScope);
			expect(listed.kind).toBe("complete");
			if (listed.kind !== "complete") return;
			expect(
				listed.owned.map(candidate => [candidate.provenance, candidate.path, candidate.migrationState]),
			).toEqual([["v2", destination.path, "migrated_v2"]]);
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
				const stat = rawLstat(pathname, { bigint: true }) as syncFs.BigIntStats;
				return {
					ok: true,
					platform: "win32",
					canonicalPath: "\\\\?\\volume{aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee}\\sessions",
					dev: stat.dev.toString(),
					ino: stat.ino.toString(),
				};
			};
			expect(receiptMatches(receipt, source, destination, winScope)).toBe(false);
			const mismatched = listManagedCandidates(winScope);
			expect(mismatched.kind).toBe("complete");
			if (mismatched.kind !== "complete") return;
			expect(mismatched.owned.map(candidate => candidate.provenance).sort()).toEqual(["legacy", "v2"]);
		} finally {
			canonical.mockRestore();
			ManagedSessionScopeTestHooks.platform = undefined;
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = undefined;
		}
	});

	it("pairs a committed migration across a verified Windows serial change when the receipt index is disabled", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const sourcePath = path.join(legacy, "serial-index-disabled.jsonl");
		const destinationPath = path.join(scope.directoryPath, "serial-index-disabled.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.mkdir(scope.directoryPath, { recursive: true });
		const bytes = transcript("serial-index-disabled", cwd);
		await Bun.write(sourcePath, bytes);
		await Bun.write(destinationPath, bytes);
		const volume = "\\\\?\\volume{11111111-2222-3333-4444-555555555555}";
		const rawLstat = syncFs.lstatSync.bind(syncFs);
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
			const stat = rawLstat(pathname, { bigint: true }) as syncFs.BigIntStats;
			return {
				ok: true,
				platform: "win32",
				canonicalPath: `${volume}\\sessions`,
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
			};
		};
		const canonicalIdentity = native.canonicalExistingDirectoryIdentity;
		const canonical = vi.spyOn(native, "canonicalExistingDirectoryIdentity").mockImplementation(pathname => {
			const identity = canonicalIdentity(pathname);
			return identity.ok ? { ...identity, platform: "win32" } : identity;
		});
		try {
			const source = inspectCandidate(sourcePath, "legacy");
			const destination = inspectCandidate(destinationPath, "v2");
			if ("code" in source || "code" in destination) throw new Error("Expected inspected receipt candidates");
			const winScope = { ...scope, platform: "win32" as const };
			const oldDev = source.identity.dev - 1n;
			const oldSource = { ...source, identity: { ...source.identity, dev: oldDev } };
			const receipt = receiptPathFor(winScope, oldSource, "committed");
			await fs.mkdir(path.dirname(receipt), { recursive: true });
			await Bun.write(
				receipt,
				`${JSON.stringify({
					schemaVersion: 2,
					state: "committed",
					policy: "copy-retain",
					scope: scopeDigest("win32", winScope.canonicalCwd),
					sourceVolumeGuid: volume,
					source: {
						path: source.path,
						sessionId: source.sessionId,
						header: { id: source.sessionId, cwd: source.cwd },
						identity: {
							dev: oldDev.toString(),
							ino: source.identity.ino.toString(),
							size: source.identity.size,
							mtimeNs: source.identity.mtimeNs.toString(),
						},
						sha256: source.identity.sha256,
					},
					destination: {
						path: destination.path,
						sessionId: destination.sessionId,
						header: { id: destination.sessionId, cwd: destination.cwd },
						identity: {
							dev: oldDev.toString(),
							ino: destination.identity.ino.toString(),
							size: destination.identity.size,
							mtimeNs: destination.identity.mtimeNs.toString(),
						},
						sha256: destination.identity.sha256,
					},
					artifactManifest: [],
				})}\n`,
			);
			const filler = path.join(path.dirname(receipt), "oversized-index-filler.bin");
			await Bun.write(filler, "");
			await fs.truncate(filler, 16 * 1024 * 1024 + 1);
			expect(receiptMatches(receipt, source, destination, winScope)).toBe(true);
			const listed = listManagedCandidates(winScope);
			expect(listed.kind).toBe("complete");
			if (listed.kind !== "complete") return;
			expect(
				listed.owned.map(candidate => [candidate.provenance, candidate.path, candidate.migrationState]),
			).toEqual([["v2", destination.path, "migrated_v2"]]);
		} finally {
			canonical.mockRestore();
			ManagedSessionScopeTestHooks.platform = undefined;
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = undefined;
		}
	});

	it("propagates a verified Windows serial transition to pair and delete a base-version committed migration", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const sourcePath = path.join(legacy, "base-serial-verified.jsonl");
		const destinationPath = path.join(scope.directoryPath, "base-serial-verified.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.mkdir(scope.directoryPath, { recursive: true });
		const bytes = transcript("base-serial-verified", cwd);
		await Bun.write(sourcePath, bytes);
		await Bun.write(destinationPath, bytes);
		const volume = "\\\\?\\volume{11111111-2222-3333-4444-555555555555}";
		const newDev = syncFs.lstatSync(scope.directoryPath, { bigint: true }).dev;
		if (newDev <= 0n || newDev >= 1n << 32n) throw new Error("Unsupported test device identity");
		const oldDev = newDev - 1n;
		let currentDev = oldDev;
		const sessionsRootPath = path.resolve(sessionsRoot);
		const underShiftedPath = (target: unknown): boolean => {
			const candidate = path.resolve(String(target));
			return candidate === sessionsRootPath || candidate.startsWith(`${sessionsRootPath}${path.sep}`);
		};
		const shifted = (stat: syncFs.BigIntStats): syncFs.BigIntStats =>
			Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: currentDev }) as syncFs.BigIntStats;
		const rawLstat = syncFs.lstatSync.bind(syncFs);
		const rawFstat = syncFs.fstatSync.bind(syncFs);
		const rawOpen = syncFs.openSync.bind(syncFs);
		const descriptors = new Map<number, string>();
		const open = vi.spyOn(syncFs, "openSync").mockImplementation(((
			target: syncFs.PathLike,
			flags: syncFs.OpenMode,
			mode?: syncFs.Mode,
		) => {
			const descriptor = rawOpen(target, flags, mode);
			descriptors.set(descriptor, path.resolve(String(target)));
			return descriptor;
		}) as typeof syncFs.openSync);
		const lstat = vi.spyOn(syncFs, "lstatSync").mockImplementation(((
			target: syncFs.PathLike,
			options?: syncFs.StatSyncOptions,
		) => {
			const stat = rawLstat(target, options) as syncFs.BigIntStats;
			return typeof stat.dev === "bigint" && underShiftedPath(target) ? shifted(stat) : stat;
		}) as typeof syncFs.lstatSync);
		const fstat = vi.spyOn(syncFs, "fstatSync").mockImplementation(((
			descriptor: number,
			options?: syncFs.StatSyncOptions,
		) => {
			const stat = rawFstat(descriptor, options) as syncFs.BigIntStats;
			return typeof stat.dev === "bigint" && underShiftedPath(descriptors.get(descriptor) ?? "")
				? shifted(stat)
				: stat;
		}) as typeof syncFs.fstatSync);
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionStorageTestHooks.forcePathBacked = true;
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
			const stat = syncFs.lstatSync(pathname, { bigint: true }) as syncFs.BigIntStats;
			return {
				ok: true,
				platform: "win32",
				canonicalPath: `${volume}\\sessions`,
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
			};
		};
		try {
			expect(prepareManagedSessionScopeForWriteSync(scope).kind).toBe("resolved");
			const source = inspectCandidate(sourcePath, "legacy");
			const destination = inspectCandidate(destinationPath, "v2");
			if ("code" in source || "code" in destination) throw new Error("Expected inspected receipt candidates");
			expect(source.identity.dev).toBe(oldDev);
			const receipt = receiptPathFor(scope, source, "committed");
			await fs.mkdir(path.dirname(receipt), { recursive: true });
			await Bun.write(
				receipt,
				`${JSON.stringify({
					schemaVersion: 2,
					state: "committed",
					policy: "copy-retain",
					scope: scopeDigest(scope.platform, scope.canonicalCwd),
					source: {
						path: source.path,
						sessionId: source.sessionId,
						header: { id: source.sessionId, cwd: source.cwd },
						identity: {
							dev: oldDev.toString(),
							ino: source.identity.ino.toString(),
							size: source.identity.size,
							mtimeNs: source.identity.mtimeNs.toString(),
						},
						sha256: source.identity.sha256,
					},
					destination: {
						path: destination.path,
						sessionId: destination.sessionId,
						header: { id: destination.sessionId, cwd: destination.cwd },
						identity: {
							dev: oldDev.toString(),
							ino: destination.identity.ino.toString(),
							size: destination.identity.size,
							mtimeNs: destination.identity.mtimeNs.toString(),
						},
						sha256: destination.identity.sha256,
					},
					artifactManifest: [],
				})}\n`,
			);
			currentDev = newDev;
			expect(prepareManagedSessionScopeForWriteSync(scope).kind).toBe("resolved");
			const liveSource = inspectCandidate(sourcePath, "legacy");
			const liveDestination = inspectCandidate(destinationPath, "v2");
			if ("code" in liveSource || "code" in liveDestination)
				throw new Error("Expected inspected live receipt candidates");
			expect(liveSource.identity.dev).toBe(newDev);
			expect(receiptMatchStatus(receipt, liveSource, liveDestination, scope)).toBe("matched");
			expect(receiptMatches(receipt, liveSource, liveDestination, scope)).toBe(true);
			const listed = listManagedCandidates(scope);
			expect(listed.kind).toBe("complete");
			if (listed.kind !== "complete") return;
			expect(listed.invalid).toEqual([]);
			expect(
				listed.owned.map(candidate => [candidate.provenance, candidate.path, candidate.migrationState]),
			).toEqual([["v2", destinationPath, "migrated_v2"]]);
			fstat.mockRestore();
			lstat.mockRestore();
			open.mockRestore();
			await expect(deleteManagedSessionCandidate(scope, liveSource)).resolves.toMatchObject({ kind: "deleted" });
			expect(syncFs.existsSync(sourcePath)).toBe(false);
			expect(syncFs.existsSync(destinationPath)).toBe(false);
		} finally {
			fstat.mockRestore();
			lstat.mockRestore();
			open.mockRestore();
			ManagedSessionScopeTestHooks.platform = undefined;
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = undefined;
			ManagedSessionStorageTestHooks.forcePathBacked = undefined;
		}
	});

	it("keeps a base-version committed migration unresolved and blocks one-endpoint deletion across an unverified Windows serial change", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const sourcePath = path.join(legacy, "base-serial-unresolved.jsonl");
		const destinationPath = path.join(scope.directoryPath, "base-serial-unresolved.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.mkdir(scope.directoryPath, { recursive: true });
		const bytes = transcript("base-serial-unresolved", cwd);
		await Bun.write(sourcePath, bytes);
		await Bun.write(destinationPath, bytes);
		const volume = "\\\\?\\volume{11111111-2222-3333-4444-555555555555}";
		const oldDev = 1_234_566n;
		const newDev = 1_234_567n;
		const sessionsRootPath = path.resolve(sessionsRoot);
		const underShiftedPath = (target: unknown): boolean => {
			const candidate = path.resolve(String(target));
			return candidate === sessionsRootPath || candidate.startsWith(`${sessionsRootPath}${path.sep}`);
		};
		const shifted = (stat: syncFs.BigIntStats): syncFs.BigIntStats =>
			Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: newDev }) as syncFs.BigIntStats;
		const rawLstat = syncFs.lstatSync.bind(syncFs);
		const rawFstat = syncFs.fstatSync.bind(syncFs);
		const rawOpen = syncFs.openSync.bind(syncFs);
		const descriptors = new Map<number, string>();
		const open = vi.spyOn(syncFs, "openSync").mockImplementation(((
			target: syncFs.PathLike,
			flags: syncFs.OpenMode,
			mode?: syncFs.Mode,
		) => {
			const descriptor = rawOpen(target, flags, mode);
			descriptors.set(descriptor, path.resolve(String(target)));
			return descriptor;
		}) as typeof syncFs.openSync);
		const lstat = vi.spyOn(syncFs, "lstatSync").mockImplementation(((
			target: syncFs.PathLike,
			options?: syncFs.StatSyncOptions,
		) => {
			const stat = rawLstat(target, options) as syncFs.BigIntStats;
			return typeof stat.dev === "bigint" && underShiftedPath(target) ? shifted(stat) : stat;
		}) as typeof syncFs.lstatSync);
		const fstat = vi.spyOn(syncFs, "fstatSync").mockImplementation(((
			descriptor: number,
			options?: syncFs.StatSyncOptions,
		) => {
			const stat = rawFstat(descriptor, options) as syncFs.BigIntStats;
			return typeof stat.dev === "bigint" && underShiftedPath(descriptors.get(descriptor) ?? "")
				? shifted(stat)
				: stat;
		}) as typeof syncFs.fstatSync);
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionStorageTestHooks.forcePathBacked = true;
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
			const stat = syncFs.lstatSync(pathname, { bigint: true }) as syncFs.BigIntStats;
			return {
				ok: true,
				platform: "win32",
				canonicalPath: `${volume}\\sessions`,
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
			};
		};
		try {
			expect(prepareManagedSessionScopeForWriteSync(scope).kind).toBe("resolved");
			const source = inspectCandidate(sourcePath, "legacy");
			const destination = inspectCandidate(destinationPath, "v2");
			if ("code" in source || "code" in destination) throw new Error("Expected inspected receipt candidates");
			expect(source.identity.dev).toBe(newDev);
			const oldSource = { ...source, identity: { ...source.identity, dev: oldDev } };
			const receipt = receiptPathFor(scope, oldSource, "committed");
			await fs.mkdir(path.dirname(receipt), { recursive: true });
			await Bun.write(
				receipt,
				`${JSON.stringify({
					schemaVersion: 2,
					state: "committed",
					policy: "copy-retain",
					scope: scopeDigest(scope.platform, scope.canonicalCwd),
					source: {
						path: source.path,
						sessionId: source.sessionId,
						header: { id: source.sessionId, cwd: source.cwd },
						identity: {
							dev: oldDev.toString(),
							ino: source.identity.ino.toString(),
							size: source.identity.size,
							mtimeNs: source.identity.mtimeNs.toString(),
						},
						sha256: source.identity.sha256,
					},
					destination: {
						path: destination.path,
						sessionId: destination.sessionId,
						header: { id: destination.sessionId, cwd: destination.cwd },
						identity: {
							dev: oldDev.toString(),
							ino: destination.identity.ino.toString(),
							size: destination.identity.size,
							mtimeNs: destination.identity.mtimeNs.toString(),
						},
						sha256: destination.identity.sha256,
					},
					artifactManifest: [],
				})}\n`,
			);
			expect(receiptMatchStatus(receipt, source, destination, scope)).toBe("unresolved_windows_serial_rebind");
			expect(receiptMatches(receipt, source, destination, scope)).toBe(false);
			const listed = listManagedCandidates(scope);
			expect(listed.kind).toBe("complete");
			if (listed.kind !== "complete") return;
			expect(listed.owned.map(candidate => [candidate.provenance, candidate.path])).toEqual([
				["v2", destinationPath],
				["legacy", sourcePath],
			]);
			expect(listed.invalid).toContainEqual({
				code: "unverified_windows_serial_rebind",
				sessionId: source.sessionId,
			});
			await expect(deleteManagedSessionCandidate(scope, source)).resolves.toMatchObject({
				kind: "error",
				code: "durability_not_provable",
			});
			expect(syncFs.existsSync(sourcePath)).toBe(true);
			expect(syncFs.existsSync(destinationPath)).toBe(true);
			await expect(deleteManagedSessionCandidate(scope, destination)).resolves.toMatchObject({
				kind: "error",
				code: "durability_not_provable",
			});
			expect(syncFs.existsSync(sourcePath)).toBe(true);
			expect(syncFs.existsSync(destinationPath)).toBe(true);
		} finally {
			fstat.mockRestore();
			lstat.mockRestore();
			open.mockRestore();
			ManagedSessionScopeTestHooks.platform = undefined;
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = undefined;
			ManagedSessionStorageTestHooks.forcePathBacked = undefined;
		}
	});

	it("searches every reachable verified Windows serial transition path for a base-version committed migration", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const sourcePath = path.join(legacy, "base-serial-alternate.jsonl");
		const destinationPath = path.join(scope.directoryPath, "base-serial-alternate.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.mkdir(scope.directoryPath, { recursive: true });
		const bytes = transcript("base-serial-alternate", cwd);
		await Bun.write(sourcePath, bytes);
		await Bun.write(destinationPath, bytes);
		const volume = "\\\\?\\volume{11111111-2222-3333-4444-555555555555}";
		const oldDev = 7n;
		const liveDev = 9n;
		const sessionsRootPath = path.resolve(sessionsRoot);
		const underShiftedPath = (target: unknown): boolean => {
			const candidate = path.resolve(String(target));
			return candidate === sessionsRootPath || candidate.startsWith(`${sessionsRootPath}${path.sep}`);
		};
		const shifted = (stat: syncFs.BigIntStats): syncFs.BigIntStats =>
			Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: liveDev }) as syncFs.BigIntStats;
		const rawLstat = syncFs.lstatSync.bind(syncFs);
		const rawFstat = syncFs.fstatSync.bind(syncFs);
		const rawOpen = syncFs.openSync.bind(syncFs);
		const descriptors = new Map<number, string>();
		const open = vi.spyOn(syncFs, "openSync").mockImplementation(((
			target: syncFs.PathLike,
			flags: syncFs.OpenMode,
			mode?: syncFs.Mode,
		) => {
			const descriptor = rawOpen(target, flags, mode);
			descriptors.set(descriptor, path.resolve(String(target)));
			return descriptor;
		}) as typeof syncFs.openSync);
		const lstat = vi.spyOn(syncFs, "lstatSync").mockImplementation(((
			target: syncFs.PathLike,
			options?: syncFs.StatSyncOptions,
		) => {
			const stat = rawLstat(target, options) as syncFs.BigIntStats;
			return typeof stat.dev === "bigint" && underShiftedPath(target) ? shifted(stat) : stat;
		}) as typeof syncFs.lstatSync);
		const fstat = vi.spyOn(syncFs, "fstatSync").mockImplementation(((
			descriptor: number,
			options?: syncFs.StatSyncOptions,
		) => {
			const stat = rawFstat(descriptor, options) as syncFs.BigIntStats;
			return typeof stat.dev === "bigint" && underShiftedPath(descriptors.get(descriptor) ?? "")
				? shifted(stat)
				: stat;
		}) as typeof syncFs.fstatSync);
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionStorageTestHooks.forcePathBacked = true;
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
			const stat = syncFs.lstatSync(pathname, { bigint: true }) as syncFs.BigIntStats;
			return {
				ok: true,
				platform: "win32",
				canonicalPath: `${volume}\\sessions`,
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
			};
		};
		try {
			expect(prepareManagedSessionScopeForWriteSync(scope).kind).toBe("resolved");
			recordVerifiedWindowsSerialRenumbering(scope, { volumeGuid: volume, previousDev: 7n, currentDev: 8n });
			recordVerifiedWindowsSerialRenumbering(scope, { volumeGuid: volume, previousDev: 8n, currentDev: 7n });
			recordVerifiedWindowsSerialRenumbering(scope, { volumeGuid: volume, previousDev: 7n, currentDev: 9n });
			const source = inspectCandidate(sourcePath, "legacy");
			const destination = inspectCandidate(destinationPath, "v2");
			if ("code" in source || "code" in destination) throw new Error("Expected inspected receipt candidates");
			expect(source.identity.dev).toBe(liveDev);
			const oldSource = { ...source, identity: { ...source.identity, dev: oldDev } };
			const receipt = receiptPathFor(scope, oldSource, "committed");
			await fs.mkdir(path.dirname(receipt), { recursive: true });
			await Bun.write(
				receipt,
				`${JSON.stringify({
					schemaVersion: 2,
					state: "committed",
					policy: "copy-retain",
					scope: scopeDigest(scope.platform, scope.canonicalCwd),
					source: {
						path: source.path,
						sessionId: source.sessionId,
						header: { id: source.sessionId, cwd: source.cwd },
						identity: {
							dev: oldDev.toString(),
							ino: source.identity.ino.toString(),
							size: source.identity.size,
							mtimeNs: source.identity.mtimeNs.toString(),
						},
						sha256: source.identity.sha256,
					},
					destination: {
						path: destination.path,
						sessionId: destination.sessionId,
						header: { id: destination.sessionId, cwd: destination.cwd },
						identity: {
							dev: oldDev.toString(),
							ino: destination.identity.ino.toString(),
							size: destination.identity.size,
							mtimeNs: destination.identity.mtimeNs.toString(),
						},
						sha256: destination.identity.sha256,
					},
					artifactManifest: [],
				})}\n`,
			);
			expect(receiptMatchStatus(receipt, source, destination, scope)).toBe("matched");
			expect(receiptMatches(receipt, source, destination, scope)).toBe(true);
			const listed = listManagedCandidates(scope);
			expect(listed.kind).toBe("complete");
			if (listed.kind !== "complete") return;
			expect(listed.invalid).toEqual([]);
			expect(
				listed.owned.map(candidate => [candidate.provenance, candidate.path, candidate.migrationState]),
			).toEqual([["v2", destinationPath, "migrated_v2"]]);
		} finally {
			fstat.mockRestore();
			lstat.mockRestore();
			open.mockRestore();
			ManagedSessionScopeTestHooks.platform = undefined;
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = undefined;
			ManagedSessionStorageTestHooks.forcePathBacked = undefined;
		}
	});

	it("keeps a GUID-bearing committed migration paired after the destination appends", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const sourcePath = path.join(legacy, "appended-committed.jsonl");
		const destinationPath = path.join(scope.directoryPath, "appended-committed.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.mkdir(scope.directoryPath, { recursive: true });
		const bytes = transcript("appended-committed", cwd);
		await Bun.write(sourcePath, bytes);
		await Bun.write(destinationPath, bytes);
		const volume = "\\\\?\\volume{11111111-2222-3333-4444-555555555555}";
		const rawLstat = syncFs.lstatSync.bind(syncFs);
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
			const stat = rawLstat(pathname, { bigint: true }) as syncFs.BigIntStats;
			return {
				ok: true,
				platform: "win32",
				canonicalPath: `${volume}\\sessions`,
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
			};
		};
		const canonicalIdentity = native.canonicalExistingDirectoryIdentity;
		const canonical = vi.spyOn(native, "canonicalExistingDirectoryIdentity").mockImplementation(pathname => {
			const identity = canonicalIdentity(pathname);
			return identity.ok ? { ...identity, platform: "win32" } : identity;
		});
		try {
			const source = inspectCandidate(sourcePath, "legacy");
			const destinationAtMigration = inspectCandidate(destinationPath, "v2");
			if ("code" in source || "code" in destinationAtMigration)
				throw new Error("Expected inspected receipt candidates");
			const winScope = { ...scope, platform: "win32" as const };
			const receipt = receiptPathFor(winScope, source, "committed");
			await fs.mkdir(path.dirname(receipt), { recursive: true });
			await Bun.write(
				receipt,
				`${JSON.stringify({
					schemaVersion: 2,
					state: "committed",
					policy: "copy-retain",
					scope: scopeDigest("win32", winScope.canonicalCwd),
					sourceVolumeGuid: volume,
					source: {
						path: source.path,
						sessionId: source.sessionId,
						header: { id: source.sessionId, cwd: source.cwd },
						identity: {
							dev: source.identity.dev.toString(),
							ino: source.identity.ino.toString(),
							size: source.identity.size,
							mtimeNs: source.identity.mtimeNs.toString(),
						},
						sha256: source.identity.sha256,
					},
					destination: {
						path: destinationAtMigration.path,
						sessionId: destinationAtMigration.sessionId,
						header: { id: destinationAtMigration.sessionId, cwd: destinationAtMigration.cwd },
						identity: {
							dev: destinationAtMigration.identity.dev.toString(),
							ino: destinationAtMigration.identity.ino.toString(),
							size: destinationAtMigration.identity.size,
							mtimeNs: destinationAtMigration.identity.mtimeNs.toString(),
						},
						sha256: destinationAtMigration.identity.sha256,
					},
					artifactManifest: [],
				})}\n`,
			);
			await Bun.write(
				destinationPath,
				`${bytes}${JSON.stringify({ type: "message", id: "append-after-migration" })}\n`,
			);
			const destination = inspectCandidate(destinationPath, "v2");
			if ("code" in destination) throw new Error("Expected appended destination candidate");
			expect(destination.identity.size).toBeGreaterThan(destinationAtMigration.identity.size);
			expect(receiptMatches(receipt, source, destination, winScope)).toBe(true);
			const listed = listManagedCandidates(winScope);
			expect(listed.kind).toBe("complete");
			if (listed.kind !== "complete") return;
			expect(
				listed.owned.map(candidate => [candidate.provenance, candidate.path, candidate.migrationState]),
			).toEqual([["v2", destination.path, "migrated_v2"]]);
		} finally {
			canonical.mockRestore();
			ManagedSessionScopeTestHooks.platform = undefined;
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = undefined;
		}
	});

	it("protects a renamed committed migration endpoint with a legacy Windows device", async () => {
		const { cwd, sessionsRoot, scope } = await fixture();
		const legacy = legacyDirectory(sessionsRoot, cwd);
		const sourcePath = path.join(legacy, "legacy-renamed-guard.jsonl");
		const destinationPath = path.join(scope.directoryPath, "legacy-renamed-guard.jsonl");
		const renamedPath = path.join(scope.directoryPath, "legacy-renamed-guard-renamed.jsonl");
		await fs.mkdir(legacy, { recursive: true });
		await fs.mkdir(scope.directoryPath, { recursive: true });
		const bytes = transcript("legacy-renamed-guard", cwd);
		await Bun.write(sourcePath, bytes);
		await Bun.write(destinationPath, bytes);
		const volume = "\\\\?\\Volume{11111111-2222-3333-4444-555555555555}";
		const rawLstat = syncFs.lstatSync.bind(syncFs);
		const rawFstat = syncFs.fstatSync.bind(syncFs);
		const rawOpen = syncFs.openSync.bind(syncFs);
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionStorageTestHooks.forcePathBacked = true;
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
			const stat = rawLstat(pathname, { bigint: true }) as syncFs.BigIntStats;
			return {
				ok: true,
				platform: "win32",
				canonicalPath: `${volume}\\sessions`,
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
			};
		};
		expect(prepareManagedSessionScopeForWriteSync(scope).kind).toBe("resolved");
		const normalizedDev = 4_294_967_295n;
		const normalized = (stat: syncFs.BigIntStats) =>
			Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: normalizedDev }) as syncFs.BigIntStats;
		const normalizedPaths = new Set(
			[sourcePath, destinationPath, renamedPath].map(pathname => path.resolve(pathname)),
		);
		const descriptors = new Map<number, string>();
		const open = vi.spyOn(syncFs, "openSync").mockImplementation(((
			target: syncFs.PathLike,
			flags: syncFs.OpenMode,
			mode?: syncFs.Mode,
		) => {
			const fd = rawOpen(target, flags, mode);
			descriptors.set(fd, path.resolve(String(target)));
			return fd;
		}) as typeof syncFs.openSync);
		const lstat = vi.spyOn(syncFs, "lstatSync").mockImplementation(((
			target: syncFs.PathLike,
			options?: syncFs.StatSyncOptions,
		) => {
			const stat = rawLstat(target, options) as syncFs.BigIntStats;
			return typeof stat.dev === "bigint" && normalizedPaths.has(path.resolve(String(target)))
				? normalized(stat)
				: stat;
		}) as typeof syncFs.lstatSync);
		const fstat = vi.spyOn(syncFs, "fstatSync").mockImplementation(((
			fd: number,
			options?: syncFs.StatSyncOptions,
		) => {
			const stat = rawFstat(fd, options) as syncFs.BigIntStats;
			return typeof stat.dev === "bigint" && normalizedPaths.has(descriptors.get(fd) ?? "")
				? normalized(stat)
				: stat;
		}) as typeof syncFs.fstatSync);
		try {
			const source = inspectCandidate(sourcePath, "legacy");
			const destination = inspectCandidate(destinationPath, "v2");
			if ("code" in source || "code" in destination) throw new Error("Expected inspected receipt candidates");
			const legacyOperation = legacyStableOperationName(source);
			if (!legacyOperation) throw new Error("Missing legacy operation name");
			const receipt = receiptPathFor(scope, source, "committed", legacyOperation);
			await fs.mkdir(path.dirname(receipt), { recursive: true });
			normalizedPaths.add(path.resolve(receipt));
			const legacyDev = "18446744073709551615";
			await Bun.write(
				receipt,
				`${JSON.stringify({
					schemaVersion: 2,
					state: "committed",
					policy: "copy-retain",
					scope: scopeDigest(scope.platform, scope.canonicalCwd),
					source: {
						path: source.path,
						sessionId: source.sessionId,
						header: { id: source.sessionId, cwd: source.cwd },
						identity: {
							dev: legacyDev,
							ino: source.identity.ino.toString(),
							size: source.identity.size,
							mtimeNs: source.identity.mtimeNs.toString(),
						},
						sha256: source.identity.sha256,
					},
					destination: {
						path: destination.path,
						sessionId: destination.sessionId,
						header: { id: destination.sessionId, cwd: destination.cwd },
						identity: {
							dev: legacyDev,
							ino: destination.identity.ino.toString(),
							size: destination.identity.size,
							mtimeNs: destination.identity.mtimeNs.toString(),
						},
						sha256: destination.identity.sha256,
					},
					artifactManifest: [],
				})}\n`,
			);
			await fs.rename(destinationPath, renamedPath);
			const current = inspectCandidate(renamedPath, "v2");
			if ("code" in current) throw new Error("Expected inspected renamed candidate");
			expect(current.identity.dev).toBe(normalizedDev);
			const artifacts = captureTranscriptArtifactApproval(renamedPath);
			await expect(
				deleteManagedSessionCandidate(scope, current, {
					path: current.path,
					sessionId: current.sessionId,
					identity: { ...current.identity, artifacts },
				}),
			).resolves.toMatchObject({ kind: "error", code: "migration_busy", message: "migration_busy" });
			expect(syncFs.existsSync(renamedPath)).toBe(true);
			expect(syncFs.existsSync(sourcePath)).toBe(true);
		} finally {
			open.mockRestore();
			lstat.mockRestore();
			fstat.mockRestore();
		}
	});

	it("recovers a base-version detached receipt after a verified Windows serial change", async () => {
		const interrupted = await interruptedArtifactMigration("base-serial-verified", "clean");
		vi.restoreAllMocks();
		const resolved = resolveManagedScope({
			cwd: interrupted.cwd,
			agentDir: interrupted.agentDir,
			sessionsRoot: interrupted.sessionsRoot,
		});
		if (resolved.kind !== "resolved") throw new Error(resolved.message);
		const scope = resolved.scope;
		const volume = "\\\\?\\Volume{11111111-2222-3333-4444-555555555555}";
		const oldDev = syncFs.lstatSync(scope.directoryPath, { bigint: true }).dev;
		const newDev = oldDev + 1n;
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionStorageTestHooks.forcePathBacked = true;
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
			const stat = syncFs.lstatSync(pathname, { bigint: true });
			return {
				ok: true,
				platform: "win32",
				canonicalPath: `${volume}\\sessions`,
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
			};
		};
		try {
			expect(prepareManagedSessionScopeForWriteSync(scope).kind).toBe("resolved");
			const lstatSync = syncFs.lstatSync.bind(syncFs);
			const fstatSync = syncFs.fstatSync.bind(syncFs);
			const openSync = syncFs.openSync.bind(syncFs);
			const legacyDirectoryPath = path.dirname(interrupted.source);
			const underShiftedPath = (target: unknown): boolean => {
				const resolved = path.resolve(String(target));
				return (
					resolved === path.resolve(scope.directoryPath) ||
					resolved.startsWith(`${path.resolve(scope.directoryPath)}${path.sep}`) ||
					resolved === path.resolve(legacyDirectoryPath) ||
					resolved.startsWith(`${path.resolve(legacyDirectoryPath)}${path.sep}`)
				);
			};
			const shifted = (stat: syncFs.BigIntStats): syncFs.BigIntStats =>
				Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: stat.dev + 1n });
			const descriptors = new Map<number, string>();
			const open = vi.spyOn(syncFs, "openSync").mockImplementation(((
				target: syncFs.PathLike,
				flags: syncFs.OpenMode,
				mode?: syncFs.Mode,
			) => {
				const fd = openSync(target, flags, mode);
				descriptors.set(fd, path.resolve(String(target)));
				return fd;
			}) as typeof syncFs.openSync);
			const lstat = vi.spyOn(syncFs, "lstatSync").mockImplementation(((
				target: syncFs.PathLike,
				options?: syncFs.StatSyncOptions,
			) => {
				const stat = lstatSync(target, options) as syncFs.BigIntStats;
				return typeof stat.dev === "bigint" && underShiftedPath(target) ? shifted(stat) : stat;
			}) as typeof syncFs.lstatSync);
			const fstat = vi.spyOn(syncFs, "fstatSync").mockImplementation(((
				fd: number,
				options?: syncFs.StatSyncOptions,
			) => {
				const stat = fstatSync(fd, options) as syncFs.BigIntStats;
				return typeof stat.dev === "bigint" && underShiftedPath(descriptors.get(fd) ?? "") ? shifted(stat) : stat;
			}) as typeof syncFs.fstatSync);
			const snapshotDirectoryTree = native.snapshotDirectoryTree;
			const snapshot = vi.spyOn(native, "snapshotDirectoryTree").mockImplementation(pathname => {
				const observed = snapshotDirectoryTree(pathname);
				if (!observed.ok || !observed.snapshot) return observed;
				return {
					ok: true,
					snapshot: {
						...observed.snapshot,
						rootDev: newDev.toString(),
						entries: observed.snapshot.entries.map(entry => ({ ...entry, dev: newDev.toString() })),
					},
				};
			});
			const restore = vi.spyOn(native, "exactRestore").mockImplementation((source, destination) => {
				syncFs.renameSync(source, destination);
				return { ok: true } as NativeExactUnlinkResult;
			});
			try {
				expect(prepareManagedSessionScopeForWriteSync(scope).kind).toBe("resolved");
				const current = bindManagedCandidateDigest({
					...interrupted.candidate,
					identity: { ...interrupted.candidate.identity, dev: newDev },
				});
				if (!current) throw new Error("Missing bound legacy candidate");
				restorePreparedArtifactRoot(scope, current);
				expect(syncFs.existsSync(interrupted.artifacts)).toBe(true);
				expect(await Bun.file(path.join(interrupted.artifacts, "payload.txt")).text()).toBe("authoritative");
			} finally {
				open.mockRestore();
				lstat.mockRestore();
				fstat.mockRestore();
				snapshot.mockRestore();
				restore.mockRestore();
			}
		} finally {
			ManagedSessionScopeTestHooks.platform = undefined;
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = undefined;
			ManagedSessionStorageTestHooks.forcePathBacked = undefined;
		}
	});

	it("recovers a base-version detached receipt across a verified Windows serial transition chain", async () => {
		const interrupted = await interruptedArtifactMigration("base-serial-chain", "clean");
		vi.restoreAllMocks();
		const resolved = resolveManagedScope({
			cwd: interrupted.cwd,
			agentDir: interrupted.agentDir,
			sessionsRoot: interrupted.sessionsRoot,
		});
		if (resolved.kind !== "resolved") throw new Error(resolved.message);
		const scope = resolved.scope;
		const volume = "\\\\?\\Volume{11111111-2222-3333-4444-555555555555}";
		const originalDev = syncFs.lstatSync(scope.directoryPath, { bigint: true }).dev;
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionStorageTestHooks.forcePathBacked = true;
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
			const stat = syncFs.lstatSync(pathname, { bigint: true });
			return {
				ok: true,
				platform: "win32",
				canonicalPath: `${volume}\\sessions`,
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
			};
		};
		try {
			expect(prepareManagedSessionScopeForWriteSync(scope).kind).toBe("resolved");
			const lstatSync = syncFs.lstatSync.bind(syncFs);
			const fstatSync = syncFs.fstatSync.bind(syncFs);
			const openSync = syncFs.openSync.bind(syncFs);
			const legacyDirectoryPath = path.dirname(interrupted.source);
			const underShiftedPath = (target: unknown): boolean => {
				const resolvedPath = path.resolve(String(target));
				return (
					resolvedPath === path.resolve(scope.directoryPath) ||
					resolvedPath.startsWith(`${path.resolve(scope.directoryPath)}${path.sep}`) ||
					resolvedPath === path.resolve(legacyDirectoryPath) ||
					resolvedPath.startsWith(`${path.resolve(legacyDirectoryPath)}${path.sep}`)
				);
			};
			let shift = 0n;
			const shifted = (stat: syncFs.BigIntStats): syncFs.BigIntStats =>
				Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
					dev: stat.dev + shift,
				}) as syncFs.BigIntStats;
			const descriptors = new Map<number, string>();
			const open = vi.spyOn(syncFs, "openSync").mockImplementation(((
				target: syncFs.PathLike,
				flags: syncFs.OpenMode,
				mode?: syncFs.Mode,
			) => {
				const fd = openSync(target, flags, mode);
				descriptors.set(fd, path.resolve(String(target)));
				return fd;
			}) as typeof syncFs.openSync);
			const lstat = vi.spyOn(syncFs, "lstatSync").mockImplementation(((
				target: syncFs.PathLike,
				options?: syncFs.StatSyncOptions,
			) => {
				const stat = lstatSync(target, options) as syncFs.BigIntStats;
				return shift !== 0n && typeof stat.dev === "bigint" && underShiftedPath(target) ? shifted(stat) : stat;
			}) as typeof syncFs.lstatSync);
			const fstat = vi.spyOn(syncFs, "fstatSync").mockImplementation(((
				fd: number,
				options?: syncFs.StatSyncOptions,
			) => {
				const stat = fstatSync(fd, options) as syncFs.BigIntStats;
				return shift !== 0n && typeof stat.dev === "bigint" && underShiftedPath(descriptors.get(fd) ?? "")
					? shifted(stat)
					: stat;
			}) as typeof syncFs.fstatSync);
			const snapshotDirectoryTree = native.snapshotDirectoryTree;
			const snapshot = vi.spyOn(native, "snapshotDirectoryTree").mockImplementation(pathname => {
				const observed = snapshotDirectoryTree(pathname);
				if (!observed.ok || !observed.snapshot || shift === 0n) return observed;
				return {
					ok: true,
					snapshot: {
						...observed.snapshot,
						rootDev: (BigInt(observed.snapshot.rootDev) + shift).toString(),
						entries: observed.snapshot.entries.map(entry => ({
							...entry,
							dev: (BigInt(entry.dev) + shift).toString(),
						})),
					},
				};
			});
			const restore = vi.spyOn(native, "exactRestore").mockImplementation((source, destination) => {
				syncFs.renameSync(source, destination);
				return { ok: true } as NativeExactUnlinkResult;
			});
			try {
				shift = 1n;
				expect(prepareManagedSessionScopeForWriteSync(scope).kind).toBe("resolved");
				shift = 2n;
				expect(prepareManagedSessionScopeForWriteSync(scope).kind).toBe("resolved");
				const current = bindManagedCandidateDigest({
					...interrupted.candidate,
					identity: { ...interrupted.candidate.identity, dev: originalDev + 2n },
				});
				if (!current) throw new Error("Missing bound legacy candidate");
				restorePreparedArtifactRoot(scope, current);
				expect(syncFs.existsSync(interrupted.artifacts)).toBe(true);
				expect(await Bun.file(path.join(interrupted.artifacts, "payload.txt")).text()).toBe("authoritative");
			} finally {
				open.mockRestore();
				lstat.mockRestore();
				fstat.mockRestore();
				snapshot.mockRestore();
				restore.mockRestore();
			}
		} finally {
			ManagedSessionScopeTestHooks.platform = undefined;
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = undefined;
			ManagedSessionStorageTestHooks.forcePathBacked = undefined;
		}
	});

	it("fails closed when a base-version detached receipt crosses an unverified serial change", async () => {
		const interrupted = await interruptedArtifactMigration("base-serial-unverified", "clean");
		const resolved = resolveManagedScope({
			cwd: interrupted.cwd,
			agentDir: interrupted.agentDir,
			sessionsRoot: interrupted.sessionsRoot,
		});
		if (resolved.kind !== "resolved") throw new Error(resolved.message);
		const current = bindManagedCandidateDigest(interrupted.candidate);
		if (!current) throw new Error("Missing bound legacy candidate");
		const oldDev = current.identity.dev === 987_654_321n ? 123_456_789n : 987_654_321n;
		const oldReceipt = path.join(
			path.dirname(interrupted.receipt),
			`${stableOperationName({ ...current, identity: { ...current.identity, dev: oldDev } })}.detached.json`,
		);
		await fs.rename(interrupted.receipt, oldReceipt);
		const record = JSON.parse(await Bun.file(oldReceipt).text()) as {
			source: { identity: { dev: string } };
			sourceArtifactQuarantine?: { identity?: { dev?: string; parentDev?: string } };
		};
		record.source.identity.dev = oldDev.toString();
		if (record.sourceArtifactQuarantine?.identity) {
			record.sourceArtifactQuarantine.identity.dev = oldDev.toString();
			record.sourceArtifactQuarantine.identity.parentDev = oldDev.toString();
		}
		await Bun.write(oldReceipt, `${JSON.stringify(record)}\n`);
		const previousPlatform = ManagedSessionScopeTestHooks.platform;
		ManagedSessionScopeTestHooks.platform = "win32";
		try {
			expect(() => restorePreparedArtifactRoot(resolved.scope, current)).toThrow("durability_failed");
		} finally {
			ManagedSessionScopeTestHooks.platform = previousPlatform;
		}
	});

	it("opens the legacy transcript in recovery mode when a base-version detached receipt crosses an unverified serial change", async () => {
		const volume = "\\\\?\\Volume{11111111-2222-3333-4444-555555555555}";
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionStorageTestHooks.forcePathBacked = true;
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
			const stat = syncFs.lstatSync(pathname, { bigint: true });
			return {
				ok: true,
				platform: "win32",
				canonicalPath: `${volume}\\sessions`,
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
			};
		};
		try {
			const interrupted = await interruptedArtifactMigration("base-serial-open-recovery", "clean");
			vi.restoreAllMocks();
			const resolved = resolveManagedScope({
				cwd: interrupted.cwd,
				agentDir: interrupted.agentDir,
				sessionsRoot: interrupted.sessionsRoot,
			});
			if (resolved.kind !== "resolved") throw new Error(resolved.message);
			const current = bindManagedCandidateDigest(interrupted.candidate);
			if (!current) throw new Error("Missing bound legacy candidate");
			const currentU32 = current.identity.dev % (1n << 32n);
			const oldDev = currentU32 === 4_294_967_295n ? 1n : currentU32 + 1n;
			const receiptsDirectory = path.dirname(interrupted.receipt);
			const oldReceiptPaths: string[] = [];
			for (const name of await fs.readdir(receiptsDirectory)) {
				const match = /^[a-f0-9]{64}\.(prepared|detached)\.json$/u.exec(name);
				if (!match) continue;
				const pathname = path.join(receiptsDirectory, name);
				const record = JSON.parse(await Bun.file(pathname).text()) as {
					source?: { path?: string; identity?: { dev?: string } };
					sourceVolumeGuid?: string;
					sourceArtifactQuarantine?: { identity?: { dev?: string; parentDev?: string } };
					sourceArtifactCleanup?: { identity?: { dev?: string; parentDev?: string } };
				};
				if (record.source?.path !== interrupted.source) continue;
				// Base-version receipts had no persisted Windows volume GUID.
				delete record.sourceVolumeGuid;
				if (record.source.identity) record.source.identity.dev = oldDev.toString();
				for (const identity of [
					record.sourceArtifactQuarantine?.identity,
					record.sourceArtifactCleanup?.identity,
				]) {
					if (!identity) continue;
					identity.dev = oldDev.toString();
					identity.parentDev = oldDev.toString();
				}
				const oldPath = path.join(
					receiptsDirectory,
					`${stableOperationName({ ...current, identity: { ...current.identity, dev: oldDev } })}.${match[1] as "prepared" | "detached"}.json`,
				);
				await Bun.write(oldPath, `${JSON.stringify(record)}\n`);
				await fs.rm(pathname);
				oldReceiptPaths.push(oldPath);
			}
			expect(oldReceiptPaths.length).toBeGreaterThan(0);
			const detachedRoot = (await fs.readdir(path.dirname(interrupted.source), { withFileTypes: true })).find(
				entry => entry.isDirectory() && entry.name.startsWith(".gjc-migrate-"),
			);
			if (!detachedRoot) throw new Error("Missing detached artifact root");
			const detachedArtifacts = path.join(path.dirname(interrupted.source), detachedRoot.name);
			// The base version stopped after publishing the detached receipt, before any
			// destination transcript or artifact root was copied.
			const destination = path.join(resolved.scope.directoryPath, path.basename(interrupted.source));
			await fs.rm(destination, { force: true });
			await fs.rm(destination.slice(0, -6), { recursive: true, force: true });

			const opened = await openManagedCandidateForWrite(resolved.scope, current);
			expect(opened).toMatchObject({ kind: "opened", migrated: true });
			if (opened.kind !== "opened") throw new Error(opened.message);
			expect(opened.path).toBe(path.join(resolved.scope.directoryPath, path.basename(interrupted.source)));
			expect(await Bun.file(opened.path).text()).toBe(transcript("base-serial-open-recovery", interrupted.cwd));
			expect(opened.recovery).toMatchObject({
				code: "unverified_windows_serial_rebind",
				receiptPath: expect.any(String),
			});
			expect(opened.recovery?.message).toContain("unresolved");
			expect(syncFs.existsSync(interrupted.artifacts)).toBe(false);
			expect(await Bun.file(path.join(detachedArtifacts, "payload.txt")).text()).toBe("authoritative");
			for (const oldReceipt of oldReceiptPaths) expect(syncFs.existsSync(oldReceipt)).toBe(true);
		} finally {
			ManagedSessionScopeTestHooks.platform = undefined;
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = undefined;
			ManagedSessionStorageTestHooks.forcePathBacked = undefined;
		}
	});

	it("fails closed when a detached artifact root remains without any receipt", async () => {
		const interrupted = await interruptedArtifactMigration("base-serial-orphan", "clean");
		const resolved = resolveManagedScope({
			cwd: interrupted.cwd,
			agentDir: interrupted.agentDir,
			sessionsRoot: interrupted.sessionsRoot,
		});
		if (resolved.kind !== "resolved") throw new Error(resolved.message);
		const current = bindManagedCandidateDigest(interrupted.candidate);
		if (!current) throw new Error("Missing bound legacy candidate");
		await fs.rm(path.dirname(interrupted.receipt), { recursive: true, force: true });
		const previousPlatform = ManagedSessionScopeTestHooks.platform;
		ManagedSessionScopeTestHooks.platform = "win32";
		try {
			expect(() => restorePreparedArtifactRoot(resolved.scope, current)).toThrow("durability_failed");
		} finally {
			ManagedSessionScopeTestHooks.platform = previousPlatform;
		}
	});

	it("derives the base-version receipt key for a high-bit Windows device", async () => {
		const { cwd, scope } = await fixture();
		const candidate = {
			sessionId: "base-receipt-key",
			path: path.join(cwd, "base-receipt-key.jsonl"),
			cwd,
			provenance: "legacy" as const,
			identity: {
				canonicalPath: path.join(cwd, "base-receipt-key.jsonl"),
				sessionId: "base-receipt-key",
				dev: 4_294_967_295n,
				ino: 11n,
				nlink: 1n,
				size: 22,
				mtimeMs: 1,
				mtimeNs: 33n,
				ctimeNs: 44n,
				sha256: "b".repeat(64),
			},
			migrationState: "legacy_unmigrated" as const,
		};
		const legacy = legacyStableOperationName(candidate);
		expect(legacy).toBeDefined();
		expect(legacy).not.toBe(stableOperationName(candidate));
		expect(receiptPathFor(scope, candidate, "detached", legacy)).toEndWith(`${legacy}.detached.json`);
		expect(legacyStableOperationName({ ...candidate, identity: { ...candidate.identity, dev: 3n } })).toBeUndefined();
	});

	it("canonicalizes signed Windows protocol file device ids before ACL verification", async () => {
		const volume = "\\\\?\\Volume{11111111-2222-3333-4444-555555555555}";
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionStorageTestHooks.forcePathBacked = true;
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
			const stat = syncFs.lstatSync(pathname, { bigint: true });
			return {
				ok: true,
				platform: "win32",
				canonicalPath: `${volume}\\sessions`,
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
			};
		};
		try {
			const { scope } = await fixture();
			expect(prepareManagedSessionScopeForWriteSync(scope).kind).toBe("resolved");
			const bindingPath = path.join(scope.directoryPath, MANAGED_SESSION_BINDING_FILE);
			const protocolPath = path.join(scope.directoryPath, ".gjc-managed-session-internal");
			const platform = Object.getOwnPropertyDescriptor(process, "platform");
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
			const rawLstat = syncFs.lstatSync.bind(syncFs);
			const rawFstat = syncFs.fstatSync.bind(syncFs);
			const rawOpen = syncFs.openSync.bind(syncFs);
			const descriptors = new Map<number, string>();
			const signed = (stat: syncFs.BigIntStats): syncFs.BigIntStats =>
				Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: -1n });
			const isBinding = (target: unknown): boolean => path.resolve(String(target)) === path.resolve(bindingPath);
			const open = vi.spyOn(syncFs, "openSync").mockImplementation(((
				target: syncFs.PathLike,
				flags: syncFs.OpenMode,
				mode?: syncFs.Mode,
			) => {
				const descriptor = rawOpen(target, flags, mode);
				descriptors.set(descriptor, path.resolve(String(target)));
				return descriptor;
			}) as typeof syncFs.openSync);
			const lstat = vi.spyOn(syncFs, "lstatSync").mockImplementation(((
				target: syncFs.PathLike,
				options?: syncFs.StatSyncOptions,
			) => {
				const stat = rawLstat(target, options) as syncFs.BigIntStats;
				return typeof stat.dev === "bigint" && isBinding(target) ? signed(stat) : stat;
			}) as typeof syncFs.lstatSync);
			const fstat = vi.spyOn(syncFs, "fstatSync").mockImplementation(((
				descriptor: number,
				options?: syncFs.StatSyncOptions,
			) => {
				const stat = rawFstat(descriptor, options) as syncFs.BigIntStats;
				return typeof stat.dev === "bigint" && descriptors.get(descriptor) === path.resolve(bindingPath)
					? signed(stat)
					: stat;
			}) as typeof syncFs.fstatSync);
			const verifyExpected = vi
				.spyOn(native, "verifyOwnerOnlyPathSecurityExpected")
				.mockReturnValue({ ok: true } as NativeOwnerOnlySecurityResult);
			const verifyPath = vi
				.spyOn(native, "verifyOwnerOnlyPathSecurity")
				.mockReturnValue({ ok: true } as NativeOwnerOnlySecurityResult);
			try {
				const binding = captureManagedFileNoFollow(bindingPath);
				const bindingStat = rawLstat(bindingPath, { bigint: true });
				const scopeStat = rawLstat(scope.directoryPath, { bigint: true });
				const protocolStat = rawLstat(protocolPath, { bigint: true });
				const snapshots = await managedGcProtocolScopeInspectorForScope(scope)([
					{
						scopePath: scope.directoryPath,
						scopeIdentity: {
							path: scope.directoryPath,
							dev: scopeStat.dev.toString(),
							ino: scopeStat.ino.toString(),
						},
						bindingIdentity: {
							name: MANAGED_SESSION_BINDING_FILE,
							dev: binding.identity.dev.toString(),
							ino: binding.identity.ino.toString(),
							nlink: binding.identity.nlink.toString(),
							size: binding.identity.size,
							mtimeNs: binding.identity.mtimeNs.toString(),
							ctimeNs: binding.identity.ctimeNs.toString(),
							mode: Number(bindingStat.mode & 0o777n),
							sha256: binding.identity.sha256,
						},
						protocolIdentity: {
							path: protocolPath,
							dev: protocolStat.dev.toString(),
							ino: protocolStat.ino.toString(),
							mtimeNs: protocolStat.mtimeNs.toString(),
							ctimeNs: protocolStat.ctimeNs.toString(),
							mode: Number(protocolStat.mode & 0o777n),
						},
					},
				]);
				expect(snapshots).toHaveLength(1);
				expect(verifyExpected).toHaveBeenCalledWith(bindingPath, "file", 4_294_967_295n, BigInt(bindingStat.ino));
			} finally {
				verifyPath.mockRestore();
				verifyExpected.mockRestore();
				fstat.mockRestore();
				lstat.mockRestore();
				open.mockRestore();
				if (platform) Object.defineProperty(process, "platform", platform);
			}
		} finally {
			ManagedSessionScopeTestHooks.platform = undefined;
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = undefined;
			ManagedSessionStorageTestHooks.forcePathBacked = undefined;
		}
	});

	it("persists the Windows source volume GUID in migration receipts and recovers after restart", async () => {
		const volume = "\\\\?\\Volume{11111111-2222-3333-4444-555555555555}";
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionStorageTestHooks.forcePathBacked = true;
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
			const stat = syncFs.lstatSync(pathname, { bigint: true });
			return {
				ok: true,
				platform: "win32",
				canonicalPath: `${volume}\\sessions`,
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
			};
		};
		try {
			const interrupted = await interruptedArtifactMigration("persisted-guid", "clean");
			vi.restoreAllMocks();
			const initialRecord = JSON.parse(await Bun.file(interrupted.receipt).text()) as {
				sourceVolumeGuid?: string;
			};
			expect(initialRecord.sourceVolumeGuid).toBe(volume.toLowerCase());
			const resolved = resolveManagedScope({
				cwd: interrupted.cwd,
				agentDir: interrupted.agentDir,
				sessionsRoot: interrupted.sessionsRoot,
			});
			if (resolved.kind !== "resolved") throw new Error(resolved.message);
			const scope = resolved.scope;
			const oldDev = syncFs.lstatSync(scope.directoryPath, { bigint: true }).dev;
			const newDev = oldDev + 1n;
			const lstatSync = syncFs.lstatSync.bind(syncFs);
			const fstatSync = syncFs.fstatSync.bind(syncFs);
			const openSync = syncFs.openSync.bind(syncFs);
			const legacyDirectoryPath = path.dirname(interrupted.source);
			const underShiftedPath = (target: unknown): boolean => {
				const candidate = path.resolve(String(target));
				return (
					candidate === path.resolve(scope.directoryPath) ||
					candidate.startsWith(`${path.resolve(scope.directoryPath)}${path.sep}`) ||
					candidate === path.resolve(legacyDirectoryPath) ||
					candidate.startsWith(`${path.resolve(legacyDirectoryPath)}${path.sep}`)
				);
			};
			const shifted = (stat: syncFs.BigIntStats): syncFs.BigIntStats =>
				Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: stat.dev + 1n });
			const descriptors = new Map<number, string>();
			const open = vi.spyOn(syncFs, "openSync").mockImplementation(((
				target: syncFs.PathLike,
				flags: syncFs.OpenMode,
				mode?: syncFs.Mode,
			) => {
				const descriptor = openSync(target, flags, mode);
				descriptors.set(descriptor, path.resolve(String(target)));
				return descriptor;
			}) as typeof syncFs.openSync);
			const lstat = vi.spyOn(syncFs, "lstatSync").mockImplementation(((
				target: syncFs.PathLike,
				options?: syncFs.StatSyncOptions,
			) => {
				const stat = lstatSync(target, options) as syncFs.BigIntStats;
				return typeof stat.dev === "bigint" && underShiftedPath(target) ? shifted(stat) : stat;
			}) as typeof syncFs.lstatSync);
			const fstat = vi.spyOn(syncFs, "fstatSync").mockImplementation(((
				descriptor: number,
				options?: syncFs.StatSyncOptions,
			) => {
				const stat = fstatSync(descriptor, options) as syncFs.BigIntStats;
				return typeof stat.dev === "bigint" && underShiftedPath(descriptors.get(descriptor) ?? "")
					? shifted(stat)
					: stat;
			}) as typeof syncFs.fstatSync);
			const snapshotDirectoryTree = native.snapshotDirectoryTree;
			const snapshot = vi.spyOn(native, "snapshotDirectoryTree").mockImplementation(pathname => {
				const observed = snapshotDirectoryTree(pathname);
				if (!observed.ok || !observed.snapshot) return observed;
				return {
					ok: true,
					snapshot: {
						...observed.snapshot,
						rootDev: newDev.toString(),
						entries: observed.snapshot.entries.map(entry => ({ ...entry, dev: newDev.toString() })),
					},
				};
			});
			const restore = vi.spyOn(native, "exactRestore").mockImplementation((source, destination) => {
				syncFs.renameSync(source, destination);
				return { ok: true } as NativeExactUnlinkResult;
			});
			try {
				expect(prepareManagedSessionScopeForWriteSync(scope).kind).toBe("resolved");
				const current = bindManagedCandidateDigest({
					...interrupted.candidate,
					identity: { ...interrupted.candidate.identity, dev: newDev },
				});
				if (!current) throw new Error("Missing bound legacy candidate");
				const receiptBytes = await Bun.file(interrupted.receipt).text();
				await Bun.write(
					interrupted.receipt,
					`${JSON.stringify({
						...initialRecord,
						sourceVolumeGuid: "\\\\?\\volume{aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee}",
					})}\n`,
				);
				expect(() => restorePreparedArtifactRoot(scope, current)).toThrow("durability_failed");
				await Bun.write(interrupted.receipt, receiptBytes);
				restorePreparedArtifactRoot(scope, current);
				expect(syncFs.existsSync(interrupted.artifacts)).toBe(true);
				expect(await Bun.file(path.join(interrupted.artifacts, "payload.txt")).text()).toBe("authoritative");
			} finally {
				open.mockRestore();
				lstat.mockRestore();
				fstat.mockRestore();
				snapshot.mockRestore();
				restore.mockRestore();
			}
		} finally {
			ManagedSessionScopeTestHooks.platform = undefined;
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = undefined;
			ManagedSessionStorageTestHooks.forcePathBacked = undefined;
		}
	});

	it("recovers successive verified Windows serial rebinds after restoring historical migration receipts", async () => {
		const volume = "\\\\?\\Volume{11111111-2222-3333-4444-555555555555}";
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionStorageTestHooks.forcePathBacked = true;
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
			const stat = syncFs.lstatSync(pathname, { bigint: true });
			return {
				ok: true,
				platform: "win32",
				canonicalPath: `${volume}\\sessions`,
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
			};
		};
		try {
			const interrupted = await interruptedArtifactMigration("successive-windows-rebind", "clean");
			vi.restoreAllMocks();
			const resolved = resolveManagedScope({
				cwd: interrupted.cwd,
				agentDir: interrupted.agentDir,
				sessionsRoot: interrupted.sessionsRoot,
			});
			if (resolved.kind !== "resolved") throw new Error(resolved.message);
			const scope = resolved.scope;
			const originalDev = syncFs.lstatSync(scope.directoryPath, { bigint: true }).dev;
			const sessionsRoot = path.resolve(interrupted.sessionsRoot);
			const underShiftedPath = (target: unknown): boolean => {
				const candidate = path.resolve(String(target));
				return candidate === sessionsRoot || candidate.startsWith(`${sessionsRoot}${path.sep}`);
			};
			let shift = 0n;
			const shifted = (stat: syncFs.BigIntStats): syncFs.BigIntStats =>
				Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: stat.dev + shift });
			const rawLstat = syncFs.lstatSync.bind(syncFs);
			const rawFstat = syncFs.fstatSync.bind(syncFs);
			const rawOpen = syncFs.openSync.bind(syncFs);
			const descriptors = new Map<number, string>();
			const open = vi.spyOn(syncFs, "openSync").mockImplementation(((
				target: syncFs.PathLike,
				flags: syncFs.OpenMode,
				mode?: syncFs.Mode,
			) => {
				const descriptor = rawOpen(target, flags, mode);
				descriptors.set(descriptor, path.resolve(String(target)));
				return descriptor;
			}) as typeof syncFs.openSync);
			const lstat = vi.spyOn(syncFs, "lstatSync").mockImplementation(((
				target: syncFs.PathLike,
				options?: syncFs.StatSyncOptions,
			) => {
				const stat = rawLstat(target, options) as syncFs.BigIntStats;
				return shift !== 0n && typeof stat.dev === "bigint" && underShiftedPath(target) ? shifted(stat) : stat;
			}) as typeof syncFs.lstatSync);
			const fstat = vi.spyOn(syncFs, "fstatSync").mockImplementation(((
				descriptor: number,
				options?: syncFs.StatSyncOptions,
			) => {
				const stat = rawFstat(descriptor, options) as syncFs.BigIntStats;
				return shift !== 0n && typeof stat.dev === "bigint" && underShiftedPath(descriptors.get(descriptor) ?? "")
					? shifted(stat)
					: stat;
			}) as typeof syncFs.fstatSync);
			const snapshotDirectoryTree = native.snapshotDirectoryTree;
			const snapshot = vi.spyOn(native, "snapshotDirectoryTree").mockImplementation(pathname => {
				const observed = snapshotDirectoryTree(pathname);
				if (!observed.ok || !observed.snapshot || shift === 0n) return observed;
				return {
					ok: true,
					snapshot: {
						...observed.snapshot,
						rootDev: (BigInt(observed.snapshot.rootDev) + shift).toString(),
						entries: observed.snapshot.entries.map(entry => ({
							...entry,
							dev: (BigInt(entry.dev) + shift).toString(),
						})),
					},
				};
			});
			const restore = vi.spyOn(native, "exactRestore").mockImplementation((source, destination) => {
				syncFs.renameSync(source, destination);
				return { ok: true } as NativeExactUnlinkResult;
			});
			const originalUnlink = native.exactUnlink;
			let interruptDetach = true;
			const unlink = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
				if (identity?.detachOnly) {
					if (interruptDetach) {
						interruptDetach = false;
						throw new Error("test_migration_interruption");
					}
					const detachedPath = path.join(path.dirname(String(pathname)), identity.quarantineName!);
					syncFs.renameSync(String(pathname), detachedPath);
					return { ok: true, detachedPath } as NativeExactUnlinkResult;
				}
				if (shift === 0n || !underShiftedPath(pathname)) return originalUnlink(pathname, identity);
				const shiftedDev = originalDev + shift;
				return originalUnlink(pathname, {
					...identity,
					...(identity.dev === shiftedDev ? { dev: originalDev } : {}),
					...("parentDev" in identity && identity.parentDev === shiftedDev ? { parentDev: originalDev } : {}),
				} as typeof identity);
			});
			try {
				shift = 1n;
				expect(prepareManagedSessionScopeForWriteSync(scope).kind).toBe("resolved");
				const device8 = originalDev + 1n;
				const candidate8 = bindManagedCandidateDigest({
					...interrupted.candidate,
					identity: { ...interrupted.candidate.identity, dev: device8 },
				});
				if (!candidate8) throw new Error("Missing device-8 legacy candidate");
				expect(await openManagedCandidateForWrite(scope, candidate8)).toMatchObject({ kind: "error" });
				expect(syncFs.existsSync(interrupted.artifacts)).toBe(true);
				const receiptsDirectory = path.dirname(interrupted.receipt);
				const preparedDevices = await Promise.all(
					(await fs.readdir(receiptsDirectory))
						.filter(name => name.endsWith(".prepared.json"))
						.map(async name => {
							const record = JSON.parse(await Bun.file(path.join(receiptsDirectory, name)).text()) as {
								source?: { identity?: { dev?: unknown } };
							};
							return record.source?.identity?.dev;
						}),
				);
				expect(preparedDevices).toContain(device8.toString());
				shift = 2n;
				expect(prepareManagedSessionScopeForWriteSync(scope).kind).toBe("resolved");
				const device9 = originalDev + 2n;
				const candidate9 = bindManagedCandidateDigest({
					...interrupted.candidate,
					identity: { ...interrupted.candidate.identity, dev: device9 },
				});
				if (!candidate9) throw new Error("Missing device-9 legacy candidate");
				expect(() => restorePreparedArtifactRoot(scope, candidate9)).not.toThrow();
				expect(syncFs.existsSync(interrupted.artifacts)).toBe(true);
				expect(await Bun.file(path.join(interrupted.artifacts, "payload.txt")).text()).toBe("authoritative");
			} finally {
				unlink.mockRestore();
				restore.mockRestore();
				snapshot.mockRestore();
				fstat.mockRestore();
				lstat.mockRestore();
				open.mockRestore();
			}
		} finally {
			ManagedSessionScopeTestHooks.platform = undefined;
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = undefined;
			ManagedSessionStorageTestHooks.forcePathBacked = undefined;
		}
	});

	it("retires superseded artifact-free migration receipts across verified Windows serial rebinds", async () => {
		const volume = "\\\\?\\Volume{11111111-2222-3333-4444-555555555555}";
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionStorageTestHooks.forcePathBacked = true;
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
			const stat = syncFs.lstatSync(pathname, { bigint: true });
			return {
				ok: true,
				platform: "win32",
				canonicalPath: `${volume}\\sessions`,
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
			};
		};
		try {
			const { cwd, sessionsRoot, scope } = await fixture();
			const legacy = legacyDirectory(sessionsRoot, cwd);
			const source = path.join(legacy, "artifact-free-serial.jsonl");
			await fs.mkdir(legacy, { recursive: true });
			await Bun.write(source, transcript("artifact-free-serial", cwd));
			const listed = listManagedCandidates(scope);
			if (listed.kind !== "complete" || !listed.owned[0]) throw new Error("Missing legacy candidate");
			const candidate = listed.owned[0];
			expect(prepareManagedSessionScopeForWriteSync(scope).kind).toBe("resolved");
			const originalDev = syncFs.lstatSync(scope.directoryPath, { bigint: true }).dev;
			const sessionsRootPath = path.resolve(sessionsRoot);
			const underShiftedPath = (target: unknown): boolean => {
				const candidatePath = path.resolve(String(target));
				return candidatePath === sessionsRootPath || candidatePath.startsWith(`${sessionsRootPath}${path.sep}`);
			};
			let shift = 0n;
			const shifted = (stat: syncFs.BigIntStats): syncFs.BigIntStats =>
				Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: stat.dev + shift });
			const rawLstat = syncFs.lstatSync.bind(syncFs);
			const rawFstat = syncFs.fstatSync.bind(syncFs);
			const rawOpen = syncFs.openSync.bind(syncFs);
			const descriptors = new Map<number, string>();
			const open = vi.spyOn(syncFs, "openSync").mockImplementation(((
				target: syncFs.PathLike,
				flags: syncFs.OpenMode,
				mode?: syncFs.Mode,
			) => {
				const descriptor = rawOpen(target, flags, mode);
				descriptors.set(descriptor, path.resolve(String(target)));
				return descriptor;
			}) as typeof syncFs.openSync);
			const lstat = vi.spyOn(syncFs, "lstatSync").mockImplementation(((
				target: syncFs.PathLike,
				options?: syncFs.StatSyncOptions,
			) => {
				const stat = rawLstat(target, options) as syncFs.BigIntStats;
				return shift !== 0n && typeof stat.dev === "bigint" && underShiftedPath(target) ? shifted(stat) : stat;
			}) as typeof syncFs.lstatSync);
			const fstat = vi.spyOn(syncFs, "fstatSync").mockImplementation(((
				descriptor: number,
				options?: syncFs.StatSyncOptions,
			) => {
				const stat = rawFstat(descriptor, options) as syncFs.BigIntStats;
				return shift !== 0n && typeof stat.dev === "bigint" && underShiftedPath(descriptors.get(descriptor) ?? "")
					? shifted(stat)
					: stat;
			}) as typeof syncFs.fstatSync);
			const exactUnlink = native.exactUnlink;
			const unlink = vi.spyOn(native, "exactUnlink").mockImplementation((pathname, identity) => {
				if (shift === 0n || !underShiftedPath(pathname)) return exactUnlink(pathname, identity);
				const shiftedDev = originalDev + shift;
				return exactUnlink(pathname, {
					...identity,
					...(identity.dev === shiftedDev ? { dev: originalDev } : {}),
					...("parentDev" in identity && identity.parentDev === shiftedDev ? { parentDev: originalDev } : {}),
				} as typeof identity);
			});
			const destinationTranscript = path.join(scope.directoryPath, path.basename(source));
			const renameNoReplace = native.renameNoReplacePathAsync;
			let interruptTranscriptCopy = true;
			const rename = vi
				.spyOn(native, "renameNoReplacePathAsync")
				.mockImplementation(async (sourcePath, destinationPath) => {
					if (
						interruptTranscriptCopy &&
						path.resolve(String(destinationPath)) === path.resolve(destinationTranscript)
					) {
						interruptTranscriptCopy = false;
						throw new Error("test_migration_interruption");
					}
					return renameNoReplace(sourcePath, destinationPath);
				});
			const preparedReceiptDevices = async (): Promise<string[]> => {
				const receiptsDirectory = path.join(managedInternalDirectory(scope), "receipts");
				const records = await Promise.all(
					(await fs.readdir(receiptsDirectory))
						.filter(name => name.endsWith(".prepared.json"))
						.map(async name => {
							const record = JSON.parse(await Bun.file(path.join(receiptsDirectory, name)).text()) as {
								source?: { identity?: { dev?: unknown } };
							};
							return String(record.source?.identity?.dev);
						}),
				);
				return records.sort();
			};
			try {
				expect(await openManagedCandidateForWrite(scope, candidate)).toMatchObject({ kind: "error" });
				expect(await preparedReceiptDevices()).toEqual([originalDev.toString()]);

				shift = 1n;
				const device8 = originalDev + 1n;
				const candidate8 = bindManagedCandidateDigest({
					...candidate,
					identity: { ...candidate.identity, dev: device8 },
				});
				if (!candidate8) throw new Error("Missing device-8 legacy candidate");
				expect(prepareManagedSessionScopeForWriteSync(scope).kind).toBe("resolved");
				interruptTranscriptCopy = true;
				expect(await openManagedCandidateForWrite(scope, candidate8)).toMatchObject({ kind: "error" });
				expect(await preparedReceiptDevices()).toEqual([device8.toString()]);

				shift = 2n;
				const device9 = originalDev + 2n;
				const candidate9 = bindManagedCandidateDigest({
					...candidate,
					identity: { ...candidate.identity, dev: device9 },
				});
				if (!candidate9) throw new Error("Missing device-9 legacy candidate");
				expect(prepareManagedSessionScopeForWriteSync(scope).kind).toBe("resolved");
				interruptTranscriptCopy = false;
				await expect(openManagedCandidateForWrite(scope, candidate9)).resolves.toMatchObject({
					kind: "opened",
					migrated: true,
				});
			} finally {
				unlink.mockRestore();
				rename.mockRestore();
				fstat.mockRestore();
				lstat.mockRestore();
				open.mockRestore();
			}
		} finally {
			ManagedSessionScopeTestHooks.platform = undefined;
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = undefined;
			ManagedSessionStorageTestHooks.forcePathBacked = undefined;
		}
	});

	it("keeps an existing managed SessionManager usable after a verified Windows serial renumbering", async () => {
		const root = temporaryDirectory("gjc-session-manager-serial-");
		temporaryDirectories.push(root);
		const cwd = path.join(root, "workspace");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		const volume = "\\\\?\\Volume{11111111-2222-3333-4444-555555555555}";
		let shift = false;
		const rawLstat = syncFs.lstatSync.bind(syncFs);
		const rawFstat = syncFs.fstatSync.bind(syncFs);
		const rawOpen = syncFs.openSync.bind(syncFs);
		const descriptors = new Map<number, string>();
		const underShiftedPath = (target: unknown): boolean => {
			const candidate = path.resolve(String(target));
			return candidate === path.resolve(agentDir) || candidate.startsWith(`${path.resolve(agentDir)}${path.sep}`);
		};
		const shifted = (stat: syncFs.BigIntStats): syncFs.BigIntStats =>
			Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: stat.dev + 1n });
		const open = vi.spyOn(syncFs, "openSync").mockImplementation(((
			target: syncFs.PathLike,
			flags: syncFs.OpenMode,
			mode?: syncFs.Mode,
		) => {
			const descriptor = rawOpen(target, flags, mode);
			descriptors.set(descriptor, path.resolve(String(target)));
			return descriptor;
		}) as typeof syncFs.openSync);
		const lstat = vi.spyOn(syncFs, "lstatSync").mockImplementation(((
			target: syncFs.PathLike,
			options?: syncFs.StatSyncOptions,
		) => {
			const stat = rawLstat(target, options) as syncFs.BigIntStats;
			return shift && typeof stat.dev === "bigint" && underShiftedPath(target) ? shifted(stat) : stat;
		}) as typeof syncFs.lstatSync);
		const fstat = vi.spyOn(syncFs, "fstatSync").mockImplementation(((
			descriptor: number,
			options?: syncFs.StatSyncOptions,
		) => {
			const stat = rawFstat(descriptor, options) as syncFs.BigIntStats;
			return shift && typeof stat.dev === "bigint" && underShiftedPath(descriptors.get(descriptor) ?? "")
				? shifted(stat)
				: stat;
		}) as typeof syncFs.fstatSync);
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionStorageTestHooks.forcePathBacked = true;
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
			const stat = syncFs.lstatSync(pathname, { bigint: true });
			return {
				ok: true,
				platform: "win32",
				canonicalPath: `${volume}\\sessions`,
				dev: stat.dev.toString(),
				ino: stat.ino.toString(),
			};
		};
		// The JS stat spies simulate the Windows serial change; native replacement sees the
		// host filesystem device, so perform the real rename while preserving manager flow.
		const replacePath = vi.spyOn(native, "exactReplacePath").mockImplementation((source, destination) => {
			syncFs.renameSync(String(source), String(destination));
			return { ok: true } as NativeExactUnlinkResult;
		});
		const replaceExpected = vi
			.spyOn(native, "exactReplaceOwnerOnlyPath")
			.mockImplementation((source, destination) => {
				syncFs.renameSync(String(source), String(destination));
				return { ok: true } as NativeExactUnlinkResult;
			});
		const unlink = vi.spyOn(native, "exactUnlink").mockImplementation(pathname => {
			try {
				syncFs.unlinkSync(String(pathname));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT")
					return { ok: false, code: "not_found" } as NativeExactUnlinkResult;
				throw error;
			}
			return { ok: true } as NativeExactUnlinkResult;
		});
		let manager: SessionManager | undefined;
		try {
			manager = SessionManager.create(cwd, SessionManager.managedDestination(cwd, agentDir));
			manager.appendMessage({ role: "user", content: "before-rebind", timestamp: Date.now() });
			manager.appendMessage(makeAssistantMessage());
			await manager.flush();
			const sessionFile = manager.getSessionFile();
			if (!sessionFile) throw new Error("Missing managed session file");
			const before = rawLstat(sessionFile, { bigint: true });
			shift = true;
			manager.assertTranscriptUnchanged();
			manager.appendMessage({ role: "user", content: "after-rebind", timestamp: Date.now() });
			manager.appendMessage(makeAssistantMessage());
			await manager.flush();
			const bytes = await Bun.file(sessionFile).text();
			expect(bytes).toContain("before-rebind");
			expect(bytes).toContain("after-rebind");
			const expected = manager.captureState().managedPersistExpectedIdentity;
			expect(expected?.dev).toBe(before.dev + 1n);
			// The manager's frozen managed destination security context still carries
			// the pre-renumber root identity when the fork's staged writer opens.
			const forked = await manager.fork();
			if (!forked) throw new Error("Missing fork transcript");
			expect(await Bun.file(forked.newSessionFile).text()).toContain("after-rebind");
		} finally {
			shift = false;
			await manager?.close().catch(() => {});
			unlink.mockRestore();
			replaceExpected.mockRestore();
			replacePath.mockRestore();
			fstat.mockRestore();
			lstat.mockRestore();
			open.mockRestore();
			ManagedSessionScopeTestHooks.platform = undefined;
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = undefined;
			ManagedSessionStorageTestHooks.forcePathBacked = undefined;
		}
	});

	it("rejects a Windows subtree identity capture that diverges from the expected root", () => {
		const parent = temporaryDirectory("gjc-managed-store-capture-");
		temporaryDirectories.push(parent);
		const sessionsRoot = path.join(parent, "sessions");
		syncFs.mkdirSync(sessionsRoot, { mode: 0o700 });
		const root = managedDirectoryRoot(parent);
		const raw = syncFs.lstatSync(sessionsRoot, { bigint: true });
		const expected = Object.freeze({
			canonicalPath: sessionsRoot,
			dev: BigInt.asUintN(64, raw.dev),
			ino: BigInt.asUintN(64, raw.ino),
		});
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = () => ({
			ok: true,
			platform: "win32",
			canonicalPath: `\\\\?\\Volume{11111111-2222-3333-4444-555555555555}\\sessions`,
			dev: (raw.dev + 1n).toString(),
			ino: (raw.ino + 1n).toString(),
		});
		const verify = vi
			.spyOn(native, "verifyOwnerOnlyPathSecurityExpected")
			.mockReturnValue({ ok: true } as NativeOwnerOnlySecurityResult);
		try {
			expect(
				() => new ManagedSessionDescendantStore(root, sessionsRoot, undefined, undefined, parent, expected),
			).toThrow("Managed directory identity changed during capture");
		} finally {
			verify.mockRestore();
			Object.defineProperty(process, "platform", platform!);
		}
	});

	it("normalizes a signed Windows root device in root-equals-subtree store construction", () => {
		const parent = temporaryDirectory("gjc-managed-store-signed-");
		temporaryDirectories.push(parent);
		const raw = syncFs.lstatSync(parent, { bigint: true });
		const rawLstat = syncFs.lstatSync.bind(syncFs);
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
		ManagedSessionScopeTestHooks.platform = "win32";
		ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
			const stat = rawLstat(pathname, { bigint: true }) as syncFs.BigIntStats;
			return {
				ok: true,
				platform: "win32",
				canonicalPath: `\\\\?\\Volume{11111111-2222-3333-4444-555555555555}\\root`,
				dev: "-1",
				ino: stat.ino.toString(),
			};
		};
		const lstat = vi.spyOn(syncFs, "lstatSync").mockImplementation(((
			target: syncFs.PathLike,
			options?: syncFs.StatSyncOptions,
		) => {
			const stat = rawLstat(target, options) as syncFs.BigIntStats;
			if (typeof stat.dev !== "bigint" || path.resolve(String(target)) !== path.resolve(parent)) return stat;
			return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: -1n }) as syncFs.BigIntStats;
		}) as typeof syncFs.lstatSync);
		try {
			const root = managedDirectoryRoot(parent);
			expect(root.dev).toBe(4294967295n);
			const store = new ManagedSessionDescendantStore(root, parent);
			expect(store.subtreeRootAuthority.dev).toBe(4294967295n);
			expect(store.subtreeRootAuthority.ino).toBe(BigInt.asUintN(64, raw.ino));
		} finally {
			lstat.mockRestore();
			Object.defineProperty(process, "platform", platform!);
			ManagedSessionScopeTestHooks.platform = undefined;
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = undefined;
		}
	});
});

async function sessionRecoveryIdentity() {
	const root = temporaryDirectory("gjc-recovery-fsync-");
	temporaryDirectories.push(root);
	const sessionFile = path.join(root, "session.jsonl");
	await fs.writeFile(
		sessionFile,
		`${JSON.stringify({ type: "session", id: "recovery-fsync", timestamp: "2026-01-01T00:00:00.000Z", cwd: root })}\n`,
	);
	const stat = await fs.lstat(sessionFile, { bigint: true });
	const identity: ResumeSessionIdentity = {
		canonicalPath: sessionFile,
		sessionId: "recovery-fsync",
		dev: stat.dev,
		ino: stat.ino,
		nlink: stat.nlink,
		size: Number(stat.size),
		mtimeMs: Number(stat.mtimeMs),
		mtimeNs: stat.mtimeNs,
		ctimeNs: stat.ctimeNs,
		sha256: "0".repeat(64),
	};
	return { sessionFile, identity };
}

describe("session persistence recovery fsync", () => {
	it("selects writable no-follow transcript flags only on win32", () => {
		const noFollow = syncFs.constants.O_NOFOLLOW ?? 0;
		expect(resumeSessionFsyncOpenFlags("win32")).toBe(syncFs.constants.O_RDWR | noFollow);
		for (const platform of ["darwin", "linux", "freebsd"] as const)
			expect(resumeSessionFsyncOpenFlags(platform)).toBe(syncFs.constants.O_RDONLY | noFollow);
	});

	it("fsyncs a Windows transcript through a writable handle without directory fsync", async () => {
		const { sessionFile, identity } = await sessionRecoveryIdentity();
		const parentDirectory = path.dirname(sessionFile);
		const noFollow = syncFs.constants.O_NOFOLLOW ?? 0;
		const opened: Array<{ pathname: string; flags: number }> = [];
		const descriptors = new Map<number, { pathname: string; flags: number }>();
		const fsyncs: Array<{ pathname: string; flags: number; directory: boolean }> = [];
		const openSync = syncFs.openSync.bind(syncFs);
		const fsyncSync = syncFs.fsyncSync.bind(syncFs);
		vi.spyOn(syncFs, "openSync").mockImplementation((pathname, flag, mode) => {
			const flags = flag as number;
			const fd = openSync(pathname, flags, mode);
			if (typeof pathname === "string" && typeof flags === "number") {
				opened.push({ pathname, flags });
				descriptors.set(fd, { pathname, flags });
			}
			return fd;
		});
		vi.spyOn(syncFs, "fsyncSync").mockImplementation(fd => {
			const info = descriptors.get(fd);
			const directory = syncFs.fstatSync(fd).isDirectory();
			if (info) fsyncs.push({ ...info, directory });
			if (directory || info?.flags === (syncFs.constants.O_RDONLY | noFollow)) {
				throw Object.assign(new Error("EPERM: operation not permitted, fsync"), { code: "EPERM" });
			}
			return fsyncSync(fd);
		});

		expect(() => fsyncResumeSessionIdentity(identity, "win32")).not.toThrow();
		const transcriptOpens = opened.filter(entry => entry.pathname === sessionFile).map(entry => entry.flags);
		expect(transcriptOpens).toContain(syncFs.constants.O_RDWR | noFollow);
		expect(transcriptOpens).not.toContain(syncFs.constants.O_RDONLY | noFollow);
		expect(opened.filter(entry => entry.pathname === parentDirectory)).toEqual([]);
		expect(fsyncs.filter(entry => entry.directory || entry.pathname === parentDirectory)).toEqual([]);
		expect(
			fsyncs.some(entry => entry.pathname === sessionFile && entry.flags === (syncFs.constants.O_RDWR | noFollow)),
		).toBe(true);
	});

	it("rejects a stale transcript identity before flushing on Windows", async () => {
		const { sessionFile, identity } = await sessionRecoveryIdentity();
		await fs.appendFile(sessionFile, "changed size\n");
		const fsyncSync = vi.spyOn(syncFs, "fsyncSync");
		expect(() => fsyncResumeSessionIdentity(identity, "win32")).toThrow(
			"session_persistence_recovery_identity_mismatch",
		);
		expect(fsyncSync).not.toHaveBeenCalled();
	});

	it("keeps read-only transcript and directory fsync behavior on POSIX", async () => {
		const { sessionFile, identity } = await sessionRecoveryIdentity();
		const parentDirectory = path.dirname(sessionFile);
		const noFollow = syncFs.constants.O_NOFOLLOW ?? 0;
		const directoryFlags = (syncFs.constants.O_DIRECTORY ?? 0) | syncFs.constants.O_RDONLY;
		const opened: Array<{ pathname: string; flags: number }> = [];
		const descriptors = new Map<number, { pathname: string; flags: number }>();
		const fsyncs: Array<{ pathname: string; flags: number; directory: boolean }> = [];
		const openSync = syncFs.openSync.bind(syncFs);
		const fsyncSync = syncFs.fsyncSync.bind(syncFs);
		vi.spyOn(syncFs, "openSync").mockImplementation((pathname, flag, mode) => {
			const flags = flag as number;
			const fd = openSync(pathname, flags, mode);
			if (typeof pathname === "string" && typeof flags === "number") {
				opened.push({ pathname, flags });
				descriptors.set(fd, { pathname, flags });
			}
			return fd;
		});
		vi.spyOn(syncFs, "fsyncSync").mockImplementation(fd => {
			const info = descriptors.get(fd);
			const directory = syncFs.fstatSync(fd).isDirectory();
			if (info) fsyncs.push({ ...info, directory });
			// Simulated POSIX behavior must not depend on the host platform supporting read-only fsync.
			if (directory || process.platform === "win32") return;
			return fsyncSync(fd);
		});

		expect(() => fsyncResumeSessionIdentity(identity, "linux")).not.toThrow();
		const transcriptOpens = opened.filter(entry => entry.pathname === sessionFile).map(entry => entry.flags);
		expect(transcriptOpens).toContain(syncFs.constants.O_RDONLY | noFollow);
		expect(opened).toContainEqual({ pathname: parentDirectory, flags: directoryFlags });
		expect(
			fsyncs.some(entry => entry.pathname === sessionFile && entry.flags === (syncFs.constants.O_RDONLY | noFollow)),
		).toBe(true);
		expect(fsyncs.some(entry => entry.directory && entry.pathname === parentDirectory)).toBe(true);
	});
});
