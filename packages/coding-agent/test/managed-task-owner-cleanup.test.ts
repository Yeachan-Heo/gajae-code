import { afterEach, describe, expect, it, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { NativeExactUnlinkResult, NativeOwnerOnlySecurityResult } from "@gajae-code/natives";
import * as native from "@gajae-code/natives";
import { captureManagedFileNoFollow } from "../src/sdk/session-readonly/inspection";
import {
	bindManagedCandidateDigest,
	listManagedCandidates,
	MANAGED_RECEIPTS_DIRECTORY,
	MANAGED_SESSION_BINDING_FILE,
	type ManagedCandidate,
	type ManagedScope,
	ManagedSessionScopeTestHooks,
	managedInternalDirectory,
	resolveManagedScope,
	scopeDigest,
} from "../src/sdk/session-readonly/scope";
import type {
	ManagedGcSessionRetirementReceipt,
	ManagedGcSessionRetirementTarget,
} from "../src/session/internal/managed-gc-retirement-codec";
import {
	bindManagedGcSessionRetirementTarget,
	deleteManagedSessionCandidate,
	type ManagedDeleteCandidateResult,
	managedDirectoryIdentityForScope,
	managedGcProtocolScopeInspectorForScope,
	prepareManagedSessionScopeForWrite,
	prepareManagedSessionScopeForWriteSync,
	publishManagedGcSessionRetirementReceipt,
	readManagedGcSessionRetirementReceipt,
	reconcileManagedTombstones,
	resolveManagedScopeForWrite,
	taskArtifactOwnerStorageContextForScope,
} from "../src/session/internal/managed-session-scope";
import {
	ManagedSessionDescendantStore,
	ManagedSessionStorageTestHooks,
} from "../src/session/internal/managed-session-storage";
import {
	captureTaskArtifactOwnerDeletionEvidence,
	newSessionRootStore,
	TaskArtifactOwnerAccessTestHooks,
} from "../src/session/internal/task-artifact-owner-access";
import { ensureManagedTaskArtifactOwner, restoreManagedTaskArtifactOwner } from "../src/session/task-artifact-owner";
import {
	OWNER_DIRECTORY,
	OWNER_MANIFEST,
	OWNER_SCHEMA_VERSION,
	ownerIdForSession,
	ownerRelativePath,
	parseTaskArtifactOwnerDeletionEvidence,
	parseTaskArtifactOwnerLocator,
	rebindTaskArtifactOwnerDeletionEvidence,
	type TaskArtifactOwnerDeletionEvidence,
	type TaskArtifactOwnerLocator,
} from "../src/session/task-artifact-owner-codec";

interface Fixture {
	readonly root: string;
	readonly agentDir: string;
	readonly sessionsRoot: string;
	readonly cwd: string;
	readonly scope: ManagedScope;
	readonly sessionId: string;
	readonly transcriptPath: string;
	readonly locator: TaskArtifactOwnerLocator;
	readonly ownerPath: string;
	readonly payloadPath: string;
	readonly evidence: TaskArtifactOwnerDeletionEvidence;
	readonly target: ManagedGcSessionRetirementTarget;
}

const roots: string[] = [];

afterEach(() => {
	ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
	ManagedSessionScopeTestHooks.platform = undefined;
	ManagedSessionScopeTestHooks.resolveDirectoryIdentity = undefined;
	TaskArtifactOwnerAccessTestHooks.platform = undefined;
	TaskArtifactOwnerAccessTestHooks.resolveDirectoryIdentity = undefined;
	ManagedSessionStorageTestHooks.forcePathBacked = undefined;
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function makeScope(agentDir: string, sessionsRoot: string, cwd: string): ManagedScope {
	const resolved = resolveManagedScopeForWrite({ agentDir, sessionsRoot, cwd });
	if (resolved.kind !== "resolved") throw new Error(`fixture_scope_resolution_failed:${resolved.code}`);
	const prepared = prepareManagedSessionScopeForWriteSync(resolved.scope);
	if (prepared.kind !== "resolved") throw new Error(`fixture_scope_prepare_failed:${prepared.code}`);
	return prepared.scope;
}

function scopeStore(scope: ManagedScope): ManagedSessionDescendantStore {
	const context = taskArtifactOwnerStorageContextForScope(scope);
	const identity = managedDirectoryIdentityForScope(scope);
	return new ManagedSessionDescendantStore(
		context.rootAuthority,
		scope.directoryPath,
		undefined,
		context.securityPolicy,
		context.profileAgentDir,
		{
			canonicalPath: scope.directoryPath,
			dev: BigInt.asUintN(64, identity.dev),
			ino: BigInt.asUintN(64, identity.ino),
		},
	);
}

function writeTranscript(
	scope: ManagedScope,
	transcriptPath: string,
	sessionId: string,
	cwd: string,
	locator: TaskArtifactOwnerLocator,
): void {
	const store = scopeStore(scope);
	try {
		store.publishNoReplaceSync(
			path.basename(transcriptPath),
			Buffer.from(
				`${JSON.stringify({ type: "session", id: sessionId, cwd, version: 4, taskArtifactOwner: locator })}\n`,
				"utf8",
			),
		);
	} finally {
		store.close();
	}
}

function makeFixture(): Fixture {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "managed-task-owner-cleanup-"));
	roots.push(root);
	const agentDir = path.join(root, "profile");
	const sessionsRoot = path.join(agentDir, "sessions");
	const cwd = path.join(root, "workspace-a");
	fs.mkdirSync(sessionsRoot, { recursive: true, mode: 0o700 });
	fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
	const scope = makeScope(agentDir, sessionsRoot, cwd);
	const context = taskArtifactOwnerStorageContextForScope(scope);
	const sessionId = `managed-owner-cleanup-${crypto.randomUUID()}`;
	const ownerId = ownerIdForSession(sessionId);
	const rootStore = newSessionRootStore(context);
	let locator: TaskArtifactOwnerLocator | undefined;
	let ownerPath: string | undefined;
	try {
		rootStore.ensureDirectory(OWNER_DIRECTORY);
		const directory = rootStore.ensureDirectory(ownerRelativePath(ownerId));
		locator = parseTaskArtifactOwnerLocator({
			schemaVersion: OWNER_SCHEMA_VERSION,
			ownerId,
			directoryDev: directory.dev.toString(),
			directoryIno: directory.ino.toString(),
		});
		if (!locator) throw new Error("fixture_owner_locator_missing");
		ownerPath = path.join(sessionsRoot, ownerRelativePath(ownerId));
		const ownerStore = rootStore.deriveSubtree(ownerRelativePath(ownerId));
		try {
			ownerStore.publishNoReplaceSync(
				OWNER_MANIFEST,
				Buffer.from(`${JSON.stringify({ ...locator, sessionId })}\n`, "utf8"),
			);
			ownerStore.publishNoReplaceSync("payload.bin", Buffer.from("owner-payload", "utf8"));
		} finally {
			ownerStore.close();
		}
	} finally {
		rootStore.close();
	}
	if (!locator || !ownerPath) throw new Error("fixture_owner_locator_missing");
	const transcriptPath = path.join(scope.directoryPath, `${sessionId}.jsonl`);
	writeTranscript(scope, transcriptPath, sessionId, cwd, locator);
	const evidence = captureTaskArtifactOwnerDeletionEvidence(context, sessionId, locator);
	if (!evidence) throw new Error("fixture_owner_evidence_missing");
	return {
		root,
		agentDir,
		sessionsRoot,
		cwd,
		scope,
		sessionId,
		transcriptPath,
		locator,
		ownerPath,
		payloadPath: path.join(ownerPath, "payload.bin"),
		evidence,
		target: bindManagedGcSessionRetirementTarget(scope, transcriptPath),
	};
}

function candidateFor(scope: ManagedScope, transcriptPath: string): ManagedCandidate {
	const listing = listManagedCandidates(scope);
	if (listing.kind !== "complete") throw new Error(`fixture_candidate_listing_failed:${listing.kind}`);
	const listed = listing.owned.find(item => item.path === transcriptPath);
	const candidate = listed && bindManagedCandidateDigest(listed);
	if (!candidate) throw new Error("fixture_candidate_missing");
	return candidate;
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

async function ownerReceipt(fixture: Fixture): Promise<ManagedGcSessionRetirementReceipt | undefined> {
	return readManagedGcSessionRetirementReceipt(fixture.scope, fixture.transcriptPath);
}

function snapshotReadonlyTree(root: string): unknown {
	const entries: unknown[] = [];
	const visit = (pathname: string, relative: string) => {
		const stat = fs.lstatSync(pathname, { bigint: true });
		const base = {
			relative,
			dev: stat.dev.toString(),
			ino: stat.ino.toString(),
			mode: stat.mode.toString(),
			ctimeNs: stat.ctimeNs.toString(),
			kind: stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other",
		};
		if (stat.isDirectory() && !stat.isSymbolicLink()) {
			entries.push(base);
			for (const name of fs.readdirSync(pathname).sort())
				visit(path.join(pathname, name), path.join(relative, name));
		} else entries.push({ ...base, bytes: stat.isFile() ? fs.readFileSync(pathname).toString("base64") : undefined });
	};
	visit(root, ".");
	return entries;
}

async function addSiblingTranscript(
	fixture: Fixture,
): Promise<{ scope: ManagedScope; path: string; candidate: ManagedCandidate }> {
	const siblingCwd = path.join(fixture.root, "workspace-b");
	fs.mkdirSync(siblingCwd, { mode: 0o700 });
	const scope = makeScope(fixture.agentDir, fixture.sessionsRoot, siblingCwd);
	const transcriptPath = path.join(scope.directoryPath, `${fixture.sessionId}-sibling.jsonl`);
	writeTranscript(scope, transcriptPath, fixture.sessionId, siblingCwd, fixture.locator);
	return { scope, path: transcriptPath, candidate: candidateFor(scope, transcriptPath) };
}

const WINDOWS_VOLUME_GUID = "\\\\?\\volume{11111111-2222-3333-4444-555555555555}";

function windowsDirectoryIdentity(pathname: string) {
	const stat = fs.lstatSync(pathname, { bigint: true });
	return {
		ok: true as const,
		platform: "win32" as const,
		canonicalPath: `${WINDOWS_VOLUME_GUID}\\${path.basename(pathname)}`,
		dev: stat.dev.toString(),
		ino: stat.ino.toString(),
	};
}

function installWindowsOwnerHooks(): void {
	ManagedSessionScopeTestHooks.platform = "win32";
	ManagedSessionScopeTestHooks.resolveDirectoryIdentity = windowsDirectoryIdentity;
	TaskArtifactOwnerAccessTestHooks.platform = "win32";
	TaskArtifactOwnerAccessTestHooks.resolveDirectoryIdentity = windowsDirectoryIdentity;
}

async function serialRenumberedFixture(
	mode: "missing" | "prepared" | "legacy" | "legacy-artifacts-removed",
): Promise<Fixture & { readonly oldLocator: TaskArtifactOwnerLocator }> {
	installWindowsOwnerHooks();
	const fixture = makeFixture();
	const liveDev = BigInt(fixture.locator.directoryDev);
	let oldDev = (liveDev + 1n) & 0xffffffffn;
	if (oldDev === liveDev) oldDev = (liveDev + 2n) & 0xffffffffn;
	const oldLocator: TaskArtifactOwnerLocator = { ...fixture.locator, directoryDev: oldDev.toString() };
	await Bun.write(
		path.join(fixture.ownerPath, OWNER_MANIFEST),
		`${JSON.stringify({ ...oldLocator, sessionId: fixture.sessionId, directoryVolumeGuid: WINDOWS_VOLUME_GUID })}\n`,
	);
	await Bun.write(
		fixture.transcriptPath,
		`${JSON.stringify({ type: "session", id: fixture.sessionId, cwd: fixture.cwd, version: 4, taskArtifactOwner: oldLocator })}\n`,
	);
	const liveEvidence = captureTaskArtifactOwnerDeletionEvidence(
		taskArtifactOwnerStorageContextForScope(fixture.scope),
		fixture.sessionId,
		oldLocator,
	);
	if (!liveEvidence) throw new Error("serial_rebind_live_evidence_missing");
	let oldEvidence = rebindTaskArtifactOwnerDeletionEvidence(
		liveEvidence,
		liveDev,
		oldDev,
		"win32",
		WINDOWS_VOLUME_GUID,
	);
	oldEvidence = parseTaskArtifactOwnerDeletionEvidence({
		...oldEvidence,
		treeSnapshot: {
			...oldEvidence.treeSnapshot,
			entries: oldEvidence.treeSnapshot.entries.map(entry => {
				const { quarantineDev: _quarantineDev, ...rest } = entry;
				return rest;
			}),
		},
	});
	if (mode === "legacy" || mode === "legacy-artifacts-removed") {
		const { volumeGuid: _volumeGuid, ...legacyFields } = oldEvidence;
		oldEvidence = parseTaskArtifactOwnerDeletionEvidence(legacyFields);
	}
	if (mode !== "missing") {
		const stat = fs.lstatSync(fixture.transcriptPath, { bigint: true });
		const bytes = Buffer.from(await Bun.file(fixture.transcriptPath).arrayBuffer());
		const common = {
			schemaVersion: 1,
			scope: scopeDigest(fixture.scope.platform, fixture.scope.canonicalCwd),
			transcriptPath: fixture.transcriptPath,
			sessionId: fixture.sessionId,
			cwd: fixture.cwd,
			transcriptIdentity: {
				dev: oldDev.toString(),
				ino: stat.ino.toString(),
				nlink: stat.nlink.toString(),
				size: Number(stat.size),
				mtimeNs: stat.mtimeNs.toString(),
				sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
			},
			taskArtifactOwnerDeletionEvidence: oldEvidence,
		};
		const transcriptKey = crypto
			.createHash("sha256")
			.update(path.resolve(fixture.transcriptPath), "utf8")
			.digest("hex");
		const receiptsDirectory = path.join(
			managedInternalDirectory(fixture.scope),
			MANAGED_RECEIPTS_DIRECTORY,
			MANAGED_SESSION_BINDING_FILE,
		);
		const recordPath = path.join(receiptsDirectory, `gc-retirement-${transcriptKey}-prepared.json`);
		await Bun.write(recordPath, `${JSON.stringify({ ...common, state: "prepared" })}\n`);
		fs.chmodSync(recordPath, 0o600);
		if (mode === "legacy-artifacts-removed") {
			const artifactsRemovedPath = path.join(
				receiptsDirectory,
				`gc-retirement-${transcriptKey}-artifacts_removed.json`,
			);
			await Bun.write(
				artifactsRemovedPath,
				`${JSON.stringify({ ...common, state: "artifacts_removed", artifactsRemoved: true })}\n`,
			);
			fs.chmodSync(artifactsRemovedPath, 0o600);
		}
	}
	return { ...fixture, oldLocator };
}

describe("managed task-artifact owner cleanup", () => {
	it.each([
		"missing",
		"prepared",
	] as const)("retires a Windows owner after verified serial renumbering (receipt=%s)", async mode => {
		const fixture = await serialRenumberedFixture(mode);
		const result = await deleteManagedSessionCandidate(
			fixture.scope,
			candidateFor(fixture.scope, fixture.transcriptPath),
		);
		if (result.kind === "error") throw new Error(JSON.stringify(result));
		expect(result.kind).not.toBe("error");
		expect(["deleted", "already_deleted", "cleanup_pending"]).toContain(result.kind);
		const receipt = await ownerReceipt(fixture);
		if (receipt) {
			expect(receipt.taskArtifactOwnerLocator.directoryDev).toBe(fixture.locator.directoryDev);
			expect(receipt.taskArtifactOwnerDeletionEvidence.locator.directoryDev).toBe(fixture.locator.directoryDev);
		}
	});

	it("reconciles completed cleanup owner evidence after a verified Windows serial renumbering", async () => {
		installWindowsOwnerHooks();
		const fixture = makeFixture();
		const originalRemove = native.exactRemoveDirectoryTree;
		vi.spyOn(native, "exactRemoveDirectoryTree").mockImplementation((pathname, tree, options) => {
			if (pathname === fixture.ownerPath || pathname === `${fixture.ownerPath}.removing`) {
				fs.rmSync(String(pathname), { recursive: true, force: true });
				return { ok: true } as NativeExactUnlinkResult;
			}
			return originalRemove(pathname, tree, options);
		});
		const result = await deleteManagedSessionCandidate(
			fixture.scope,
			candidateFor(fixture.scope, fixture.transcriptPath),
		);
		expect(result.kind).not.toBe("error");
		const receipt = await ownerReceipt(fixture);
		expect(receipt?.state).toBe("owner_retired");
		ManagedSessionStorageTestHooks.forcePathBacked = true;
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
		const verifyExpected = vi
			.spyOn(native, "verifyOwnerOnlyPathSecurityExpected")
			.mockReturnValue({ ok: true } as NativeOwnerOnlySecurityResult);
		const verifyPath = vi
			.spyOn(native, "verifyOwnerOnlyPathSecurity")
			.mockReturnValue({ ok: true } as NativeOwnerOnlySecurityResult);
		const rawLstat = fs.lstatSync.bind(fs);
		const rawFstat = fs.fstatSync.bind(fs);
		const rawOpen = fs.openSync.bind(fs);
		const descriptors = new Map<number, string>();
		const sessionsRoot = path.resolve(fixture.sessionsRoot);
		const underShiftedPath = (target: unknown): boolean => {
			const resolved = path.resolve(String(target));
			return resolved === sessionsRoot || resolved.startsWith(`${sessionsRoot}${path.sep}`);
		};
		const shiftedStat = (stat: fs.BigIntStats): fs.BigIntStats =>
			Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: stat.dev + 1n });
		const open = vi.spyOn(fs, "openSync").mockImplementation(((
			target: fs.PathLike,
			flags: fs.OpenMode,
			mode?: fs.Mode,
		) => {
			const descriptor = rawOpen(target, flags, mode);
			descriptors.set(descriptor, path.resolve(String(target)));
			return descriptor;
		}) as typeof fs.openSync);
		const lstat = vi.spyOn(fs, "lstatSync").mockImplementation(((
			target: fs.PathLike,
			options?: fs.StatSyncOptions,
		) => {
			const stat = rawLstat(target, options) as fs.BigIntStats;
			return typeof stat.dev === "bigint" && underShiftedPath(target) ? shiftedStat(stat) : stat;
		}) as typeof fs.lstatSync);
		const fstat = vi.spyOn(fs, "fstatSync").mockImplementation(((
			descriptor: number,
			options?: fs.StatSyncOptions,
		) => {
			const stat = rawFstat(descriptor, options) as fs.BigIntStats;
			return typeof stat.dev === "bigint" && underShiftedPath(descriptors.get(descriptor) ?? "")
				? shiftedStat(stat)
				: stat;
		}) as typeof fs.fstatSync);
		try {
			const bindingPath = path.join(fixture.scope.directoryPath, MANAGED_SESSION_BINDING_FILE);
			const protocolPath = managedInternalDirectory(fixture.scope);
			const binding = captureManagedFileNoFollow(bindingPath);
			const bindingStat = fs.lstatSync(bindingPath, { bigint: true });
			const scopeStat = fs.lstatSync(fixture.scope.directoryPath, { bigint: true });
			const protocolStat = fs.lstatSync(protocolPath, { bigint: true });
			await expect(
				managedGcProtocolScopeInspectorForScope(fixture.scope)([
					{
						scopePath: fixture.scope.directoryPath,
						scopeIdentity: {
							path: fixture.scope.directoryPath,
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
				]),
			).resolves.toHaveLength(1);
		} finally {
			fstat.mockRestore();
			lstat.mockRestore();
			open.mockRestore();
			verifyPath.mockRestore();
			verifyExpected.mockRestore();
			if (platform) Object.defineProperty(process, "platform", platform);
		}
	});

	it("accepts additive quarantine provenance after returning to the original Windows serial", async () => {
		installWindowsOwnerHooks();
		const fixture = makeFixture();
		const originalRemove = native.exactRemoveDirectoryTree;
		const removeTree = vi.spyOn(native, "exactRemoveDirectoryTree").mockImplementation((pathname, tree, options) => {
			if (pathname === fixture.ownerPath || pathname === `${fixture.ownerPath}.removing`) {
				fs.rmSync(String(pathname), { recursive: true, force: true });
				return { ok: true } as NativeExactUnlinkResult;
			}
			return originalRemove(pathname, tree, options);
		});
		try {
			const result = await deleteManagedSessionCandidate(
				fixture.scope,
				candidateFor(fixture.scope, fixture.transcriptPath),
			);
			if (result.kind === "error") throw new Error(JSON.stringify(result));
			const tombstones = path.join(managedInternalDirectory(fixture.scope), "tombstones");
			const completedName = fs.readdirSync(tombstones).find(name => name.includes(".cleanup-completed-"));
			if (!completedName) throw new Error("Missing completed cleanup receipt");
			const completedPath = path.join(tombstones, completedName);
			const completedRecord = JSON.parse(await Bun.file(completedPath).text()) as {
				taskArtifactOwnerDeletionEvidence: TaskArtifactOwnerDeletionEvidence;
				taskArtifactOwnerRetirementOutcome: { evidence: TaskArtifactOwnerDeletionEvidence };
			};
			// Simulate the anchored completion record retaining naming provenance from an
			// intermediate serial while the unchanged owner journal remains minimal.
			for (const evidence of [
				completedRecord.taskArtifactOwnerDeletionEvidence,
				completedRecord.taskArtifactOwnerRetirementOutcome.evidence,
			]) {
				for (const entry of evidence.treeSnapshot.entries as unknown as Array<{
					dev: string;
					quarantineDev?: string;
				}>) {
					entry.quarantineDev = entry.dev;
				}
			}
			await Bun.write(completedPath, `${JSON.stringify(completedRecord)}\n`);
			const ownerAfterDelete = await ownerReceipt(fixture);
			expect(ownerAfterDelete?.state).toBe("owner_retired");
			expect(
				ownerAfterDelete?.taskArtifactOwnerDeletionEvidence.treeSnapshot.entries.some(
					entry => entry.quarantineDev !== undefined,
				),
			).toBe(false);

			ManagedSessionStorageTestHooks.forcePathBacked = true;
			const platform = Object.getOwnPropertyDescriptor(process, "platform");
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
			const verifyExpected = vi
				.spyOn(native, "verifyOwnerOnlyPathSecurityExpected")
				.mockReturnValue({ ok: true } as NativeOwnerOnlySecurityResult);
			const verifyPath = vi
				.spyOn(native, "verifyOwnerOnlyPathSecurity")
				.mockReturnValue({ ok: true } as NativeOwnerOnlySecurityResult);
			try {
				const bindingPath = path.join(fixture.scope.directoryPath, MANAGED_SESSION_BINDING_FILE);
				const protocolPath = managedInternalDirectory(fixture.scope);
				const binding = captureManagedFileNoFollow(bindingPath);
				const bindingStat = fs.lstatSync(bindingPath, { bigint: true });
				const scopeStat = fs.lstatSync(fixture.scope.directoryPath, { bigint: true });
				const protocolStat = fs.lstatSync(protocolPath, { bigint: true });
				await expect(
					managedGcProtocolScopeInspectorForScope(fixture.scope)([
						{
							scopePath: fixture.scope.directoryPath,
							scopeIdentity: {
								path: fixture.scope.directoryPath,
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
					]),
				).resolves.toHaveLength(1);
			} finally {
				verifyPath.mockRestore();
				verifyExpected.mockRestore();
				if (platform) Object.defineProperty(process, "platform", platform);
			}
		} finally {
			removeTree.mockRestore();
		}
	});

	it("anchors completed cleanup owner evidence across successive verified Windows serial renumbers", async () => {
		const fixture = await serialRenumberedFixture("prepared");
		const receiptsDirectory = path.join(
			managedInternalDirectory(fixture.scope),
			MANAGED_RECEIPTS_DIRECTORY,
			MANAGED_SESSION_BINDING_FILE,
		);
		const preparedName = fs
			.readdirSync(receiptsDirectory)
			.find(name => name.startsWith("gc-retirement-") && name.endsWith("-prepared.json"));
		if (!preparedName) throw new Error("Missing prepared owner receipt");
		const preparedRecord = JSON.parse(await Bun.file(path.join(receiptsDirectory, preparedName)).text()) as {
			taskArtifactOwnerDeletionEvidence: { volumeGuid?: string; locator: { directoryDev: string } };
		};
		const evidence = preparedRecord.taskArtifactOwnerDeletionEvidence;
		const preparedPath = path.join(managedInternalDirectory(fixture.scope), MANAGED_RECEIPTS_DIRECTORY, preparedName);
		await Bun.write(preparedPath, `${JSON.stringify(preparedRecord)}\n`);
		fs.chmodSync(preparedPath, 0o600);
		fs.rmSync(receiptsDirectory, { recursive: true, force: true });
		const originalRemove = native.exactRemoveDirectoryTree;
		const removeTree = vi.spyOn(native, "exactRemoveDirectoryTree").mockImplementation((pathname, tree, options) => {
			if (pathname === fixture.ownerPath || pathname === `${fixture.ownerPath}.removing`) {
				fs.rmSync(String(pathname), { recursive: true, force: true });
				return { ok: true } as NativeExactUnlinkResult;
			}
			return originalRemove(pathname, tree, options);
		});
		const candidate = candidateFor(fixture.scope, fixture.transcriptPath);
		const oldDev = BigInt(fixture.oldLocator.directoryDev);
		const liveDev = BigInt(fixture.locator.directoryDev);
		const transcriptStat = fs.lstatSync(fixture.transcriptPath, { bigint: true });
		expect(liveDev).not.toBe(oldDev);
		const tombstoneName = `${crypto.createHash("sha256").update("windows-old-authorization").digest("hex")}.json`;
		const tombstonePath = path.join(managedInternalDirectory(fixture.scope), "tombstones", tombstoneName);
		await Bun.write(
			tombstonePath,
			`${JSON.stringify({
				schemaVersion: 2,
				state: "retired",
				scope: scopeDigest(fixture.scope.platform, fixture.scope.canonicalCwd),
				targets: [
					{
						path: fixture.transcriptPath,
						sessionId: fixture.sessionId,
						cwd: fixture.cwd,
						provenance: "v2",
						...(evidence.volumeGuid === undefined ? {} : { volumeGuid: evidence.volumeGuid }),
						identity: {
							canonicalPath: candidate.identity.canonicalPath,
							sessionId: candidate.identity.sessionId,
							dev: oldDev.toString(),
							ino: candidate.identity.ino.toString(),
							nlink: transcriptStat.nlink.toString(),
							size: candidate.identity.size,
							mtimeMs: candidate.identity.mtimeMs,
							mtimeNs: candidate.identity.mtimeNs.toString(),
							sha256: candidate.identity.sha256,
						},
						taskArtifactOwnerDeletionEvidence: evidence,
					},
				],
			})}\n`,
		);
		fs.chmodSync(tombstonePath, 0o600);
		await expect(prepareManagedSessionScopeForWrite(fixture.scope)).resolves.toMatchObject({ kind: "resolved" });
		const tombstones = path.join(managedInternalDirectory(fixture.scope), "tombstones");
		const completedName = fs.readdirSync(tombstones).find(name => name.includes(".cleanup-completed-"));
		if (!completedName) throw new Error("Missing completed cleanup receipt");
		const completed = JSON.parse(await Bun.file(path.join(tombstones, completedName)).text()) as {
			target: { identity: { dev: string } };
			taskArtifactOwnerDeletionEvidence: { locator: { directoryDev: string } };
			taskArtifactOwnerRetirementOutcome: { evidence: { locator: { directoryDev: string } } };
		};
		expect(completed.target.identity.dev).toBe(oldDev.toString());
		expect(completed.taskArtifactOwnerDeletionEvidence.locator.directoryDev).toBe(oldDev.toString());
		expect(completed.taskArtifactOwnerRetirementOutcome.evidence.locator.directoryDev).toBe(oldDev.toString());
		const receipt = await ownerReceipt(fixture);
		expect(receipt?.state).toBe("owner_retired");
		expect(receipt?.taskArtifactOwnerDeletionEvidence.locator.directoryDev).toBe(liveDev.toString());

		// A second serial renumber after completion must still validate the anchored receipt.
		ManagedSessionStorageTestHooks.forcePathBacked = true;
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
		const verifyExpected = vi
			.spyOn(native, "verifyOwnerOnlyPathSecurityExpected")
			.mockReturnValue({ ok: true } as NativeOwnerOnlySecurityResult);
		const verifyPath = vi
			.spyOn(native, "verifyOwnerOnlyPathSecurity")
			.mockReturnValue({ ok: true } as NativeOwnerOnlySecurityResult);
		const rawLstat = fs.lstatSync.bind(fs);
		const rawFstat = fs.fstatSync.bind(fs);
		const rawOpen = fs.openSync.bind(fs);
		const descriptors = new Map<number, string>();
		const sessionsRoot = path.resolve(fixture.sessionsRoot);
		const underShiftedPath = (target: unknown): boolean => {
			const resolved = path.resolve(String(target));
			return resolved === sessionsRoot || resolved.startsWith(`${sessionsRoot}${path.sep}`);
		};
		const shiftedStat = (stat: fs.BigIntStats): fs.BigIntStats =>
			Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: liveDev + 2n });
		const open = vi.spyOn(fs, "openSync").mockImplementation(((
			target: fs.PathLike,
			flags: fs.OpenMode,
			mode?: fs.Mode,
		) => {
			const descriptor = rawOpen(target, flags, mode);
			descriptors.set(descriptor, path.resolve(String(target)));
			return descriptor;
		}) as typeof fs.openSync);
		const lstat = vi.spyOn(fs, "lstatSync").mockImplementation(((
			target: fs.PathLike,
			options?: fs.StatSyncOptions,
		) => {
			const stat = rawLstat(target, options) as fs.BigIntStats;
			return typeof stat.dev === "bigint" && underShiftedPath(target) ? shiftedStat(stat) : stat;
		}) as typeof fs.lstatSync);
		const fstat = vi.spyOn(fs, "fstatSync").mockImplementation(((
			descriptor: number,
			options?: fs.StatSyncOptions,
		) => {
			const stat = rawFstat(descriptor, options) as fs.BigIntStats;
			return typeof stat.dev === "bigint" && underShiftedPath(descriptors.get(descriptor) ?? "")
				? shiftedStat(stat)
				: stat;
		}) as typeof fs.fstatSync);
		try {
			const bindingPath = path.join(fixture.scope.directoryPath, MANAGED_SESSION_BINDING_FILE);
			const protocolPath = managedInternalDirectory(fixture.scope);
			const binding = captureManagedFileNoFollow(bindingPath);
			const bindingStat = fs.lstatSync(bindingPath, { bigint: true });
			const scopeStat = fs.lstatSync(fixture.scope.directoryPath, { bigint: true });
			const protocolStat = fs.lstatSync(protocolPath, { bigint: true });
			await expect(
				managedGcProtocolScopeInspectorForScope(fixture.scope)([
					{
						scopePath: fixture.scope.directoryPath,
						scopeIdentity: {
							path: fixture.scope.directoryPath,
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
				]),
			).resolves.toHaveLength(1);
		} finally {
			fstat.mockRestore();
			lstat.mockRestore();
			open.mockRestore();
			verifyPath.mockRestore();
			verifyExpected.mockRestore();
			removeTree.mockRestore();
			if (platform) Object.defineProperty(process, "platform", platform);
		}
	});

	it("keeps an evidence-covered owner manifest intact when restoring before retirement resumes", async () => {
		const fixture = await serialRenumberedFixture("prepared");
		const manifestPath = path.join(fixture.ownerPath, OWNER_MANIFEST);
		const manifestBefore = await Bun.file(manifestPath).bytes();
		const manifestStatBefore = fs.lstatSync(manifestPath, { bigint: true });
		const owner = restoreManagedTaskArtifactOwner(
			taskArtifactOwnerStorageContextForScope(fixture.scope),
			fixture.sessionId,
			fixture.oldLocator,
		);
		try {
			expect(owner.locator.directoryDev).toBe(fixture.locator.directoryDev);
			const manifestStatAfter = fs.lstatSync(manifestPath, { bigint: true });
			expect(await Bun.file(manifestPath).bytes()).toEqual(manifestBefore);
			expect(manifestStatAfter.ino).toBe(manifestStatBefore.ino);
			expect(manifestStatAfter.mtimeNs).toBe(manifestStatBefore.mtimeNs);
		} finally {
			owner.manager.getManagedStore()?.close();
		}
		const result = await deleteManagedSessionCandidate(
			fixture.scope,
			candidateFor(fixture.scope, fixture.transcriptPath),
		);
		if (result.kind === "error") throw new Error(JSON.stringify(result));
		expect(result.kind).not.toBe("error");
	});

	it.each([
		["recorded locator", true],
		["existing owner directory", false],
	] as const)("does not enroll a legacy owner manifest while retirement evidence is pending during %s ensure", async (_label, withLocator) => {
		installWindowsOwnerHooks();
		const fixture = makeFixture();
		const manifestPath = path.join(fixture.ownerPath, OWNER_MANIFEST);
		const manifestBefore = await Bun.file(manifestPath).bytes();
		const manifestStatBefore = fs.lstatSync(manifestPath, { bigint: true });
		const evidence = captureTaskArtifactOwnerDeletionEvidence(
			taskArtifactOwnerStorageContextForScope(fixture.scope),
			fixture.sessionId,
			fixture.locator,
		);
		if (!evidence) throw new Error("pending_retirement_evidence_missing");
		const prepared = await publishManagedGcSessionRetirementReceipt(fixture.scope, {
			...fixture.target,
			state: "prepared",
			taskArtifactOwnerDeletionEvidence: evidence,
		});
		expect(prepared.state).toBe("prepared");

		const owner = await ensureManagedTaskArtifactOwner(
			taskArtifactOwnerStorageContextForScope(fixture.scope),
			fixture.sessionId,
			withLocator ? fixture.locator : undefined,
		);
		try {
			expect(owner.locator).toEqual(fixture.locator);
			expect(await Bun.file(manifestPath).bytes()).toEqual(manifestBefore);
			const manifestStatAfter = fs.lstatSync(manifestPath, { bigint: true });
			expect(manifestStatAfter.ino).toBe(manifestStatBefore.ino);
			expect(manifestStatAfter.mtimeNs).toBe(manifestStatBefore.mtimeNs);
		} finally {
			owner.manager.getManagedStore()?.close();
		}

		const result = await deleteManagedSessionCandidate(
			fixture.scope,
			candidateFor(fixture.scope, fixture.transcriptPath),
		);
		if (result.kind === "error") throw new Error(JSON.stringify(result));
		expect(result.kind).not.toBe("error");
	});

	it.each([
		"legacy",
		"legacy-artifacts-removed",
	] as const)("reauthorizes a legacy Windows receipt with live volume provenance across a serial renumber (receipt=%s)", async mode => {
		const fixture = await serialRenumberedFixture(mode);
		const result = await deleteManagedSessionCandidate(
			fixture.scope,
			candidateFor(fixture.scope, fixture.transcriptPath),
		);
		expect(result.kind).not.toBe("error");
		const receipt = await ownerReceipt(fixture);
		if (!receipt) throw new Error("legacy_receipt_missing");
		expect(receipt.taskArtifactOwnerLocator.directoryDev).toBe(fixture.locator.directoryDev);
		expect(receipt.taskArtifactOwnerDeletionEvidence.locator.directoryDev).toBe(fixture.locator.directoryDev);
		expect(receipt.taskArtifactOwnerDeletionEvidence.volumeGuid).toBe(WINDOWS_VOLUME_GUID.toLowerCase());
	});

	it("reconciles a legacy Windows receipt with the live capture volume GUID on the same volume", async () => {
		const fixture = makeFixture();
		const prepared = await publishManagedGcSessionRetirementReceipt(fixture.scope, {
			...fixture.target,
			state: "prepared",
			taskArtifactOwnerDeletionEvidence: fixture.evidence,
		});
		expect(prepared.state).toBe("prepared");
		expect(prepared.taskArtifactOwnerDeletionEvidence.volumeGuid).toBeUndefined();
		TaskArtifactOwnerAccessTestHooks.platform = "win32";
		TaskArtifactOwnerAccessTestHooks.resolveDirectoryIdentity = windowsDirectoryIdentity;
		const result = await deleteManagedSessionCandidate(
			fixture.scope,
			candidateFor(fixture.scope, fixture.transcriptPath),
		);
		expect(result.kind).not.toBe("error");
		expect(fs.existsSync(fixture.transcriptPath)).toBe(false);
		const receipt = await ownerReceipt(fixture);
		if (!receipt) throw new Error("legacy_windows_receipt_missing");
		expect(["owner_pending", "owner_retired"]).toContain(receipt.state);
	});

	it("establishes async writer authority for an owner-bearing cold scope", async () => {
		const fixture = makeFixture();
		const cold = resolveManagedScope({
			agentDir: fixture.agentDir,
			sessionsRoot: fixture.sessionsRoot,
			cwd: fixture.cwd,
		});
		if (cold.kind !== "resolved") throw new Error("Expected the existing cold scope");
		expect(() => taskArtifactOwnerStorageContextForScope(cold.scope)).toThrow(
			"managed_gc_scope_authority_unavailable",
		);
		const result = await deleteManagedSessionCandidate(cold.scope, candidateFor(cold.scope, fixture.transcriptPath));
		const receipt = await ownerReceipt(fixture);
		if (!receipt) throw new Error(`Expected native owner disposition, received ${JSON.stringify(result)}`);
		expect(receipt.taskArtifactOwnerDeletionEvidence).toEqual(fixture.evidence);
		if (receipt.state === "owner_retired") {
			expect(receipt.taskArtifactOwnerRetirementOutcome?.kind).toBe("completed");
			expect(result.kind).toBe("deleted");
		} else {
			expect(receipt.state).toBe("owner_pending");
			expect(result).toMatchObject({ kind: "cleanup_pending", phase: "artifacts" });
			expect(receipt.taskArtifactOwnerRetirementOutcome?.kind).toBe("payload_retired");
		}
	});

	it("preserves owner-free deletion through a cold async scope", async () => {
		const fixture = makeFixture();
		const sessionId = `${fixture.sessionId}-owner-free`;
		const transcriptPath = path.join(fixture.scope.directoryPath, `${sessionId}.jsonl`);
		const store = scopeStore(fixture.scope);
		try {
			store.publishNoReplaceSync(
				path.basename(transcriptPath),
				Buffer.from(`${JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: fixture.cwd })}\n`),
			);
		} finally {
			store.close();
		}
		const cold = resolveManagedScope({
			agentDir: fixture.agentDir,
			sessionsRoot: fixture.sessionsRoot,
			cwd: fixture.cwd,
		});
		if (cold.kind !== "resolved") throw new Error("Expected the existing cold scope");
		const result = await deleteManagedSessionCandidate(cold.scope, candidateFor(cold.scope, transcriptPath));
		expect(result.kind).toBe("deleted");
		expect(fs.existsSync(transcriptPath)).toBe(false);
		expect(fs.readFileSync(fixture.payloadPath, "utf8")).toBe("owner-payload");
		expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
	});

	it("persists owner disposition before transcript deletion and replays a crash at the transcript fence", async () => {
		const fixture = makeFixture();
		let interrupted = false;
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
			if (event.stage === "transcript-after-artifacts-removed") {
				interrupted = true;
				throw new Error("simulated_transcript_crash");
			}
		};
		let interruptedResult: ManagedDeleteCandidateResult | undefined;
		try {
			interruptedResult = await deleteManagedSessionCandidate(
				fixture.scope,
				candidateFor(fixture.scope, fixture.transcriptPath),
			);
		} finally {
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
		}
		if (interrupted)
			expect(interruptedResult).toMatchObject({ kind: "error", message: "simulated_transcript_crash" });
		else expect(interruptedResult).toMatchObject({ kind: "cleanup_pending", phase: "artifacts" });
		expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
		const beforeReplay = await ownerReceipt(fixture);
		if (!beforeReplay) throw new Error("Expected the persisted owner retirement disposition before replay");
		expect(["owner_pending", "owner_retired"]).toContain(beforeReplay.state);
		expect(beforeReplay?.taskArtifactOwnerDeletionEvidence).toEqual(fixture.evidence);
		const restarted = makeScope(fixture.agentDir, fixture.sessionsRoot, fixture.cwd);
		await reconcileManagedTombstones(restarted);
		const afterReplay = await readManagedGcSessionRetirementReceipt(restarted, fixture.transcriptPath);
		if (!afterReplay) throw new Error("Expected the immutable owner retirement receipt after replay");
		if (afterReplay.state === "owner_retired") {
			expect(fs.existsSync(fixture.transcriptPath)).toBe(false);
			expect(afterReplay.taskArtifactOwnerRetirementOutcome?.kind).toBe("completed");
		} else if (afterReplay?.state === "owner_pending") {
			expect(afterReplay.taskArtifactOwnerDeletionEvidence).toEqual(fixture.evidence);
			const outcome = afterReplay.taskArtifactOwnerRetirementOutcome;
			if (outcome?.kind === "payload_retired") {
				expect(outcome.nativeOutcome.ok).toBe(false);
				expect(outcome.nativeOutcome.code).toBe("cleanup_pending");
				expect(outcome.nativeOutcome.payloadDurable).toBe(true);
				expect(afterReplay.taskArtifactOwnerPayloadRetired).toBe(true);
				expect(afterReplay.taskArtifactOwnerNamespaceRetained).toBe(true);
				expect(fs.existsSync(fixture.transcriptPath)).toBe(false);
				const tombstoneDir = path.join(fixture.scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
				const names = fs.readdirSync(tombstoneDir);
				const tombstoneName = names.find(name => {
					if (name.includes(".cleanup-") || !name.endsWith(".json")) return false;
					const record = JSON.parse(fs.readFileSync(path.join(tombstoneDir, name), "utf8")) as {
						targets?: Array<{ path?: string }>;
					};
					return record.targets?.some(target => target.path === fixture.transcriptPath) ?? false;
				});
				expect(tombstoneName).toBeDefined();
				const pending = names
					.filter(name => name.includes(".cleanup-pending-"))
					.map(
						name =>
							JSON.parse(fs.readFileSync(path.join(tombstoneDir, name), "utf8")) as {
								target?: { path?: string };
								taskArtifactOwnerTranscriptDeleted?: boolean;
							},
					);
				expect(
					pending.some(
						record => record.target?.path === fixture.transcriptPath && record.taskArtifactOwnerTranscriptDeleted,
					),
				).toBe(true);
				const completed = names
					.filter(name => name.includes(".cleanup-completed-"))
					.map(
						name =>
							JSON.parse(fs.readFileSync(path.join(tombstoneDir, name), "utf8")) as {
								target?: { path?: string };
							},
					);
				expect(completed.some(record => record.target?.path === fixture.transcriptPath)).toBe(false);
			} else {
				expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
			}
		} else {
			expect(["prepared", "artifacts_removed"]).toContain(afterReplay.state);
			expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
		}
	});

	it("keeps live same-evidence sibling transcripts pending and rejects forged completion", async () => {
		const fixture = makeFixture();
		const sibling = await addSiblingTranscript(fixture);
		const first = await deleteManagedSessionCandidate(
			fixture.scope,
			candidateFor(fixture.scope, fixture.transcriptPath),
		);
		expect(first).toMatchObject({ kind: "cleanup_pending", phase: "artifacts" });
		expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
		expect(fs.existsSync(sibling.path)).toBe(true);
		expect(fs.readFileSync(fixture.payloadPath, "utf8")).toBe("owner-payload");
		const firstReceipt = await ownerReceipt(fixture);
		expect(firstReceipt?.state).toBe("prepared");
		const second = await deleteManagedSessionCandidate(sibling.scope, sibling.candidate);
		expect(second).toMatchObject({ kind: "cleanup_pending", phase: "artifacts" });
		const secondReceipt = await readManagedGcSessionRetirementReceipt(sibling.scope, sibling.path);
		expect(secondReceipt?.taskArtifactOwnerDeletionEvidence).toEqual(firstReceipt?.taskArtifactOwnerDeletionEvidence);
		expect(secondReceipt?.state).toBe("prepared");
		expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
		expect(fs.existsSync(sibling.path)).toBe(true);
		const siblingTarget = bindManagedGcSessionRetirementTarget(sibling.scope, sibling.path);
		await expect(
			publishManagedGcSessionRetirementReceipt(sibling.scope, {
				...siblingTarget,
				state: "owner_retired",
				taskArtifactOwnerDeletionEvidence: fixture.evidence,
				artifactsRemoved: true,
				taskArtifactOwnerRetirementOutcome: {
					kind: "completed",
					evidence: fixture.evidence,
				},
				taskArtifactOwnerRetired: true,
			}),
		).rejects.toThrow();
		expect(fs.existsSync(fixture.payloadPath)).toBe(true);
		expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
		expect(fs.existsSync(sibling.path)).toBe(true);
	});

	it("leaves owner-bearing legacy transcripts untouched until scope-local authority exists", async () => {
		const fixture = makeFixture();
		const legacyId = `legacy-owner-${crypto.randomUUID()}`;
		const legacy = legacyDirectory(fixture.sessionsRoot, fixture.cwd);
		fs.mkdirSync(legacy, { recursive: true, mode: 0o700 });
		const legacyPath = path.join(legacy, `${legacyId}.jsonl`);
		fs.writeFileSync(
			legacyPath,
			`${JSON.stringify({ type: "session", id: legacyId, cwd: fixture.cwd, version: 4, taskArtifactOwner: fixture.locator })}\n`,
			{ mode: 0o600 },
		);
		const before = snapshotReadonlyTree(fixture.sessionsRoot);
		const candidate = candidateFor(fixture.scope, legacyPath);
		const result = await deleteManagedSessionCandidate(fixture.scope, candidate);
		expect(result).toMatchObject({
			kind: "cleanup_pending",
			phase: "artifacts",
			message: "task_artifact_owner_legacy_scope_unsupported",
		});
		if (result.kind !== "cleanup_pending") throw new Error("legacy_owner_cleanup_not_pending");
		expect(fs.existsSync(result.tombstonePath)).toBe(false);
		expect(fs.readFileSync(legacyPath, "utf8")).toContain(fixture.locator.ownerId);
		expect(fs.readFileSync(fixture.payloadPath, "utf8")).toBe("owner-payload");
		expect(snapshotReadonlyTree(fixture.sessionsRoot)).toEqual(before);
	});

	it("keeps ownerless legacy transcript cleanup on its existing path", async () => {
		const fixture = makeFixture();
		const legacyId = `legacy-plain-${crypto.randomUUID()}`;
		const legacy = legacyDirectory(fixture.sessionsRoot, fixture.cwd);
		fs.mkdirSync(legacy, { recursive: true, mode: 0o700 });
		const legacyPath = path.join(legacy, `${legacyId}.jsonl`);
		fs.writeFileSync(
			legacyPath,
			`${JSON.stringify({ type: "session", id: legacyId, cwd: fixture.cwd, version: 4 })}\n`,
			{ mode: 0o600 },
		);
		const result = await deleteManagedSessionCandidate(fixture.scope, candidateFor(fixture.scope, legacyPath));
		expect(result.kind).toBe("deleted");
		expect(fs.existsSync(legacyPath)).toBe(false);
		expect(fs.readFileSync(fixture.payloadPath, "utf8")).toBe("owner-payload");
	});

	it("fails closed when staging and replacement publication markers appear after capture", async () => {
		const fixture = makeFixture();
		const staging = path.join(fixture.ownerPath, `.payload.bin.${crypto.randomUUID()}.staging`);
		const replacement = path.join(fixture.ownerPath, `.payload.bin.${crypto.randomUUID()}.replacement`);
		let created = false;
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = event => {
			if (event.stage !== "initial" || created) return;
			created = true;
			fs.writeFileSync(staging, "writer");
			fs.writeFileSync(replacement, "writer");
		};
		let deletionResult: ManagedDeleteCandidateResult | undefined;
		try {
			deletionResult = await deleteManagedSessionCandidate(
				fixture.scope,
				candidateFor(fixture.scope, fixture.transcriptPath),
			);
		} finally {
			ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
		}
		expect(deletionResult).toMatchObject({ kind: "error" });
		expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
		expect(fs.readFileSync(fixture.payloadPath, "utf8")).toBe("owner-payload");
		expect(fs.existsSync(staging)).toBe(true);
		expect(fs.existsSync(replacement)).toBe(true);
		const receipt = await ownerReceipt(fixture);
		expect(receipt?.state).toBe("prepared");
	});

	it("rejects profile-root replacement without touching the captured transcript or owner", async () => {
		const fixture = makeFixture();
		const candidate = candidateFor(fixture.scope, fixture.transcriptPath);
		const retainedProfile = `${fixture.agentDir}.retained`;
		fs.renameSync(fixture.agentDir, retainedProfile);
		fs.mkdirSync(path.join(fixture.agentDir, "sessions"), { recursive: true, mode: 0o700 });
		const movedTranscript = path.join(retainedProfile, path.relative(fixture.agentDir, fixture.transcriptPath));
		const result = await deleteManagedSessionCandidate(fixture.scope, candidate);
		expect(result.kind).not.toBe("deleted");
		expect(result.kind).not.toBe("already_deleted");
		expect(fs.readFileSync(movedTranscript, "utf8")).toContain(fixture.locator.ownerId);
		expect(fs.readFileSync(fixture.payloadPath.replace(fixture.agentDir, retainedProfile), "utf8")).toBe(
			"owner-payload",
		);
	});

	it("persists actual native namespace-pending outcomes without accepting DTO-only completion", async () => {
		const fixture = makeFixture();
		const result = await deleteManagedSessionCandidate(
			fixture.scope,
			candidateFor(fixture.scope, fixture.transcriptPath),
		);
		const receipt = await ownerReceipt(fixture);
		expect(receipt).toBeDefined();
		if (receipt?.state === "prepared" || receipt?.state === "artifacts_removed") {
			expect(result).toMatchObject({ kind: "cleanup_pending", phase: "artifacts" });
			expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
		} else if (receipt?.state === "owner_pending") {
			expect(result).toMatchObject({ kind: "cleanup_pending" });
			expect(receipt.taskArtifactOwnerRetired).toBeUndefined();
			expect(receipt.taskArtifactOwnerRetirementOutcome?.kind).not.toBe("completed");
			if (receipt.taskArtifactOwnerRetirementOutcome?.kind === "payload_retired") {
				expect(receipt.taskArtifactOwnerRetirementOutcome.nativeOutcome.ok).toBe(false);
				expect(receipt.taskArtifactOwnerRetirementOutcome.nativeOutcome.code).toBe("cleanup_pending");
			}
			await expect(
				publishManagedGcSessionRetirementReceipt(fixture.scope, {
					...fixture.target,
					state: "owner_retired",
					taskArtifactOwnerDeletionEvidence: fixture.evidence,
					artifactsRemoved: true,
					taskArtifactOwnerRetirementOutcome: {
						kind: "completed",
						evidence: fixture.evidence,
					},
					taskArtifactOwnerRetired: true,
				}),
			).rejects.toThrow();
		} else {
			expect(receipt?.state).toBe("owner_retired");
			expect(["deleted", "cleanup_pending"]).toContain(result.kind);
			if (result.kind === "cleanup_pending") expect(result.phase).toBe("transcript");
		}
	});
});
