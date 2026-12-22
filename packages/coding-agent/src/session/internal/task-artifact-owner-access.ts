import * as fs from "node:fs";
import * as path from "node:path";
import type { NativeDirectoryTreeSnapshot } from "@gajae-code/natives";
import {
	canonicalDeviceId,
	canonicalPersistedDeviceId,
	captureManagedDirectoryIdentity,
	type DirectoryIdentityResolver,
	windowsVolumeGuidFromCanonicalPath,
} from "../../sdk/session-readonly/inspection";
import {
	assertSafeRelativePath,
	assertSessionRoot,
	freezeTreeSnapshot,
	immutableDeletionEvidence,
	isOwnerRetainedRoot,
	manifestRelativePath,
	OWNER_DIRECTORY,
	OWNER_MANIFEST,
	OWNER_SCHEMA_VERSION,
	ownerIdForSession,
	ownerRelativePath,
	parseTaskArtifactOwnerLocator,
	sameOwnerParentIdentity,
	type TaskArtifactOwnerDeletionEvidence,
	type TaskArtifactOwnerLocator,
	type TaskArtifactOwnerParentIdentity,
	type TaskArtifactOwnerStorageContext,
} from "../task-artifact-owner-codec";
import { ManagedSessionDescendantStore } from "./managed-session-storage";

export const TaskArtifactOwnerAccessTestHooks: {
	platform?: NodeJS.Platform;
	resolveDirectoryIdentity?: DirectoryIdentityResolver;
} = {};

function ownerPlatform(): NodeJS.Platform {
	return TaskArtifactOwnerAccessTestHooks.platform ?? process.platform;
}

export interface OwnerManifest extends TaskArtifactOwnerLocator {
	readonly sessionId: string;
	readonly directoryVolumeGuid?: string;
}

function sessionRootStore(
	context: TaskArtifactOwnerStorageContext,
	access: "read-only" | "read-write",
): ManagedSessionDescendantStore {
	assertSessionRoot(context);
	if (path.resolve(context.profileAgentDir) !== context.profileAgentDir)
		throw new Error("task_artifact_owner_profile_invalid");
	const profile = fs.lstatSync(context.profileAgentDir, { bigint: true });
	if (!profile.isDirectory() || profile.isSymbolicLink()) throw new Error("task_artifact_owner_profile_invalid");
	const stat = fs.lstatSync(context.sessionsRoot, { bigint: true });
	if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("task_artifact_owner_root_invalid");
	return new ManagedSessionDescendantStore(
		context.rootAuthority,
		context.sessionsRoot,
		undefined,
		context.securityPolicy,
		context.profileAgentDir,
		{
			canonicalPath: context.sessionsRoot,
			dev: canonicalDeviceId(stat.dev, ownerPlatform()),
			ino: BigInt.asUintN(64, stat.ino),
		},
		access,
	);
}

export function newSessionRootStore(context: TaskArtifactOwnerStorageContext): ManagedSessionDescendantStore {
	return sessionRootStore(context, "read-write");
}

/** Path-backed reader with no retained or recovery-mutable native authority. */
export function newSessionRootReaderStore(context: TaskArtifactOwnerStorageContext): ManagedSessionDescendantStore {
	return sessionRootStore(context, "read-only");
}

function parseOwnerManifest(bytes: Uint8Array): OwnerManifest {
	let parsed: unknown;
	try {
		parsed = JSON.parse(Buffer.from(bytes).toString("utf8"));
	} catch {
		throw new Error("task_artifact_owner_manifest_invalid");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
		throw new Error("task_artifact_owner_manifest_invalid");
	const record = parsed as Record<string, unknown>;
	const hasVolumeGuid = Object.hasOwn(record, "directoryVolumeGuid");
	const keys = Object.keys(record);
	if (keys.length !== (hasVolumeGuid ? 6 : 5)) throw new Error("task_artifact_owner_manifest_invalid");
	if (typeof record.sessionId !== "string" || record.sessionId.length === 0)
		throw new Error("task_artifact_owner_manifest_invalid");
	const directoryVolumeGuid = hasVolumeGuid ? parseManifestVolumeGuid(record.directoryVolumeGuid) : undefined;
	if (hasVolumeGuid && directoryVolumeGuid === undefined) throw new Error("task_artifact_owner_manifest_invalid");
	let locator: TaskArtifactOwnerLocator | undefined;
	try {
		locator = parseTaskArtifactOwnerLocator({
			schemaVersion: record.schemaVersion,
			ownerId: record.ownerId,
			directoryDev: record.directoryDev,
			directoryIno: record.directoryIno,
		});
	} catch {
		throw new Error("task_artifact_owner_manifest_invalid");
	}
	if (!locator) throw new Error("task_artifact_owner_manifest_invalid");
	return directoryVolumeGuid === undefined
		? { ...locator, sessionId: record.sessionId }
		: { ...locator, sessionId: record.sessionId, directoryVolumeGuid };
}

function readOwnerManifestUnchecked(store: ManagedSessionDescendantStore, ownerId: string): OwnerManifest {
	const manifest = store.readExpected(manifestRelativePath(ownerId));
	if (!manifest) throw new Error("task_artifact_owner_manifest_missing");
	return parseOwnerManifest(manifest.bytes);
}

function parseManifestVolumeGuid(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = windowsVolumeGuidFromCanonicalPath(value);
	return normalized !== undefined && normalized.length === value.length ? normalized : undefined;
}

export function captureOwnerVolumeGuid(ownerPath: string): string | undefined {
	const platform = ownerPlatform();
	if (platform !== "win32") return undefined;
	const ownerStat = fs.lstatSync(ownerPath, { bigint: true });
	return captureManagedDirectoryIdentity(
		ownerPath,
		ownerStat,
		platform,
		TaskArtifactOwnerAccessTestHooks.resolveDirectoryIdentity,
	).volumeGuid;
}

function observeOwnerVolumeIdentity(
	context: TaskArtifactOwnerStorageContext,
	ownerPath: string,
): { readonly dev: bigint; readonly ino: bigint; readonly volumeGuid: string } | undefined {
	const platform = ownerPlatform();
	if (platform !== "win32") return undefined;
	const ownerStat = fs.lstatSync(ownerPath, { bigint: true });
	const ownerIdentity = captureManagedDirectoryIdentity(
		ownerPath,
		ownerStat,
		platform,
		TaskArtifactOwnerAccessTestHooks.resolveDirectoryIdentity,
	);
	if (ownerIdentity.volumeGuid === undefined) return undefined;
	const sessionsStat = fs.lstatSync(context.sessionsRoot, { bigint: true });
	const sessionsIdentity = captureManagedDirectoryIdentity(
		context.sessionsRoot,
		sessionsStat,
		platform,
		TaskArtifactOwnerAccessTestHooks.resolveDirectoryIdentity,
	);
	if (ownerIdentity.volumeGuid !== sessionsIdentity.volumeGuid) return undefined;
	return { dev: ownerIdentity.dev, ino: ownerIdentity.ino, volumeGuid: ownerIdentity.volumeGuid };
}

/**
 * A persisted owner device string matches the live serial when it is either the canonical encoding or
 * the legacy sign-extended Windows encoding of that same serial. A genuine serial change never matches.
 */
export function persistedOwnerDeviceMatchesSerial(
	capturedDev: string,
	persistedDev: string,
	platform: NodeJS.Platform,
): boolean {
	if (persistedDev === capturedDev) return true;
	return canonicalPersistedDeviceId(BigInt(persistedDev), platform) === BigInt(capturedDev);
}

function rebindOwnerLocator(
	context: TaskArtifactOwnerStorageContext,
	rootStore: ManagedSessionDescendantStore,
	locator: TaskArtifactOwnerLocator,
	ownerPath: string,
): TaskArtifactOwnerLocator {
	const captured = rootStore.captureDirectoryIdentity(ownerRelativePath(locator.ownerId));
	if (captured.ino !== locator.directoryIno) throw new Error("task_artifact_owner_identity_mismatch");
	if (captured.dev === locator.directoryDev) return locator;
	const platform = ownerPlatform();
	const manifest = readOwnerManifestUnchecked(rootStore, locator.ownerId);
	// A legacy writer persisted a sign-extended Windows i32 serial as a canonical u64. When that
	// persisted value decodes to the current serial, the volume did not change: canonicalize the
	// encoding instead of demanding volume-GUID provenance that the legacy manifest never stored.
	if (persistedOwnerDeviceMatchesSerial(captured.dev, locator.directoryDev, platform)) {
		if (
			manifest.ownerId !== locator.ownerId ||
			manifest.directoryIno !== locator.directoryIno ||
			!persistedOwnerDeviceMatchesSerial(captured.dev, manifest.directoryDev, platform)
		)
			throw new Error("task_artifact_owner_manifest_mismatch");
		const canonical: TaskArtifactOwnerLocator = { ...locator, directoryDev: captured.dev };
		if (manifest.directoryDev !== canonical.directoryDev) {
			const bytes = Buffer.from(
				`${JSON.stringify({
					...canonical,
					sessionId: manifest.sessionId,
					...(manifest.directoryVolumeGuid === undefined
						? {}
						: { directoryVolumeGuid: manifest.directoryVolumeGuid }),
				})}\n`,
				"utf8",
			);
			rootStore.replaceSync(manifestRelativePath(locator.ownerId), bytes);
		}
		const normalized = readOwnerManifest(rootStore, canonical);
		if (normalized.sessionId !== manifest.sessionId) throw new Error("task_artifact_owner_manifest_mismatch");
		return canonical;
	}

	if (
		manifest.ownerId !== locator.ownerId ||
		manifest.directoryIno !== locator.directoryIno ||
		(manifest.directoryDev !== locator.directoryDev && manifest.directoryDev !== captured.dev)
	)
		throw new Error("task_artifact_owner_manifest_mismatch");
	const observed = observeOwnerVolumeIdentity(context, ownerPath);
	if (
		!observed ||
		observed.dev.toString() !== captured.dev ||
		observed.ino.toString() !== captured.ino ||
		manifest.directoryVolumeGuid === undefined ||
		manifest.directoryVolumeGuid !== observed.volumeGuid
	)
		throw new Error("task_artifact_owner_identity_mismatch");
	const rebound: TaskArtifactOwnerLocator = { ...locator, directoryDev: captured.dev };
	if (manifest.directoryDev !== captured.dev) {
		const bytes = Buffer.from(
			`${JSON.stringify({
				...rebound,
				sessionId: manifest.sessionId,
				directoryVolumeGuid: manifest.directoryVolumeGuid,
			})}\n`,
			"utf8",
		);
		rootStore.replaceSync(manifestRelativePath(locator.ownerId), bytes);
	}
	const verified = readOwnerManifest(rootStore, rebound);
	if (verified.sessionId !== manifest.sessionId) throw new Error("task_artifact_owner_manifest_mismatch");
	return rebound;
}

export function readOwnerManifest(
	store: ManagedSessionDescendantStore,
	locator: TaskArtifactOwnerLocator,
	relativePath = manifestRelativePath(locator.ownerId),
): OwnerManifest {
	const manifest = store.readExpected(relativePath);
	if (!manifest) throw new Error("task_artifact_owner_manifest_missing");
	const parsed = parseOwnerManifest(manifest.bytes);
	if (
		parsed.ownerId !== locator.ownerId ||
		parsed.directoryDev !== locator.directoryDev ||
		parsed.directoryIno !== locator.directoryIno
	)
		throw new Error("task_artifact_owner_manifest_mismatch");
	return parsed;
}

export function assertOwnerDirectoryExists(context: TaskArtifactOwnerStorageContext, ownerId: string): void {
	const parent = path.join(context.sessionsRoot, OWNER_DIRECTORY);
	const owner = path.join(parent, ownerId);
	for (const candidate of [parent, owner]) {
		let stat: fs.BigIntStats;
		try {
			stat = fs.lstatSync(candidate, { bigint: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("task_artifact_owner_missing");
			throw error;
		}
		if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("task_artifact_owner_replaced");
	}
}

export function assertOwnerIdentity(store: ManagedSessionDescendantStore, locator: TaskArtifactOwnerLocator): void {
	const identity = store.subtreeRootAuthority;
	if (identity.dev.toString() !== locator.directoryDev || identity.ino.toString() !== locator.directoryIno)
		throw new Error("task_artifact_owner_identity_mismatch");
}

export function openOwnerStoreWithLocator(
	context: TaskArtifactOwnerStorageContext,
	rootStore: ManagedSessionDescendantStore,
	locator: TaskArtifactOwnerLocator,
	sessionId: string,
): { readonly store: ManagedSessionDescendantStore; readonly locator: TaskArtifactOwnerLocator } {
	if (locator.ownerId !== ownerIdForSession(sessionId)) throw new Error("task_artifact_owner_session_mismatch");
	assertOwnerDirectoryExists(context, locator.ownerId);
	const ownerPath = path.join(context.sessionsRoot, ownerRelativePath(locator.ownerId));
	const reboundLocator = rebindOwnerLocator(context, rootStore, locator, ownerPath);
	const manifest = readOwnerManifest(rootStore, reboundLocator);
	if (manifest.sessionId !== sessionId) throw new Error("task_artifact_owner_session_mismatch");
	const identity = rootStore.captureDirectoryIdentity(ownerRelativePath(reboundLocator.ownerId));
	if (identity.dev !== reboundLocator.directoryDev || identity.ino !== reboundLocator.directoryIno)
		throw new Error("task_artifact_owner_identity_mismatch");
	const ownerStore = new ManagedSessionDescendantStore(
		context.rootAuthority,
		ownerPath,
		undefined,
		context.securityPolicy,
		context.profileAgentDir,
		{
			canonicalPath: ownerPath,
			dev: BigInt(reboundLocator.directoryDev),
			ino: BigInt(reboundLocator.directoryIno),
		},
	);
	try {
		assertOwnerIdentity(ownerStore, reboundLocator);
		const finalManifest = readOwnerManifest(ownerStore, reboundLocator, OWNER_MANIFEST);
		if (finalManifest.sessionId !== sessionId) throw new Error("task_artifact_owner_session_mismatch");
		return { store: ownerStore, locator: reboundLocator };
	} catch (error) {
		ownerStore.close();
		throw error;
	}
}

export function openOwnerStore(
	context: TaskArtifactOwnerStorageContext,
	rootStore: ManagedSessionDescendantStore,
	locator: TaskArtifactOwnerLocator,
	sessionId: string,
): ManagedSessionDescendantStore {
	return openOwnerStoreWithLocator(context, rootStore, locator, sessionId).store;
}

/** Reconcile an existing owner directory with its manifest across an accepted Windows serial change. */
export function reconcileOwnerLocator(
	context: TaskArtifactOwnerStorageContext,
	rootStore: ManagedSessionDescendantStore,
	ownerId: string,
): TaskArtifactOwnerLocator {
	const ownerPath = path.join(context.sessionsRoot, ownerRelativePath(ownerId));
	const manifest = readOwnerManifestUnchecked(rootStore, ownerId);
	if (manifest.ownerId !== ownerId) throw new Error("task_artifact_owner_manifest_mismatch");
	const locator: TaskArtifactOwnerLocator = {
		schemaVersion: manifest.schemaVersion,
		ownerId: manifest.ownerId,
		directoryDev: manifest.directoryDev,
		directoryIno: manifest.directoryIno,
	};
	return rebindOwnerLocator(context, rootStore, locator, ownerPath);
}

export function locatorFromManifest(manifest: OwnerManifest): TaskArtifactOwnerLocator {
	return {
		schemaVersion: OWNER_SCHEMA_VERSION,
		ownerId: manifest.ownerId,
		directoryDev: manifest.directoryDev,
		directoryIno: manifest.directoryIno,
	};
}

export function captureValidatedOwnerTree(
	context: TaskArtifactOwnerStorageContext,
	rootStore: ManagedSessionDescendantStore,
	sessionId: string,
	locator: TaskArtifactOwnerLocator,
): NativeDirectoryTreeSnapshot {
	if (locator.ownerId !== ownerIdForSession(sessionId)) throw new Error("task_artifact_owner_session_mismatch");
	assertOwnerDirectoryExists(context, locator.ownerId);
	const manifest = readOwnerManifest(rootStore, locator);
	if (manifest.sessionId !== sessionId) throw new Error("task_artifact_owner_session_mismatch");
	const tree = rootStore.captureTree(ownerRelativePath(locator.ownerId));
	if (tree.rootDev !== locator.directoryDev || tree.rootIno !== locator.directoryIno)
		throw new Error("task_artifact_owner_identity_mismatch");
	return tree;
}

export function captureOwnerTreeIfPresent(
	context: TaskArtifactOwnerStorageContext,
	rootStore: ManagedSessionDescendantStore,
	ownerId: string,
	pathname: string,
): NativeDirectoryTreeSnapshot | undefined {
	if (!isOwnerRetainedRoot(context, ownerId, pathname))
		throw new Error("task_artifact_owner_retained_root_unrecognized");
	let named: fs.BigIntStats;
	try {
		named = fs.lstatSync(pathname, { bigint: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	if (!named.isDirectory() || named.isSymbolicLink()) throw new Error("task_artifact_owner_retained_root_replaced");
	const relative = path.relative(context.sessionsRoot, pathname).split(path.sep).join("/");
	assertSafeRelativePath(relative);
	return freezeTreeSnapshot(rootStore.captureTree(relative));
}

export function ownerTreeHasPendingManagedPublication(snapshot: NativeDirectoryTreeSnapshot): boolean {
	return snapshot.entries.some(entry =>
		/^\..+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:staging|replacement)$/u.test(
			path.posix.basename(entry.relativePath),
		),
	);
}

/** Capture exact owner evidence without repairing its security, timestamps, or namespace. */
export function captureTaskArtifactOwnerDeletionEvidence(
	context: TaskArtifactOwnerStorageContext,
	sessionId: string,
	locatorValue: unknown,
): TaskArtifactOwnerDeletionEvidence | undefined {
	const locator = parseTaskArtifactOwnerLocator(locatorValue);
	if (!locator) return undefined;
	const rootStore = newSessionRootReaderStore(context);
	try {
		rootStore.verifyRootSecurity();
		const parentIdentity: TaskArtifactOwnerParentIdentity = rootStore.captureDirectoryIdentity(OWNER_DIRECTORY);
		const treeSnapshot = captureValidatedOwnerTree(context, rootStore, sessionId, locator);
		// This refuses to capture during publication; it does not revoke independent open descriptors.
		if (ownerTreeHasPendingManagedPublication(treeSnapshot))
			throw new Error("task_artifact_owner_writer_not_quiescent");
		const finalManifest = readOwnerManifest(rootStore, locator);
		if (finalManifest.sessionId !== sessionId) throw new Error("task_artifact_owner_session_mismatch");
		const parentAfter = rootStore.captureDirectoryIdentity(OWNER_DIRECTORY);
		if (!sameOwnerParentIdentity(parentIdentity, parentAfter))
			throw new Error("task_artifact_owner_parent_changed_during_capture");
		const volumeGuid =
			ownerPlatform() === "win32"
				? captureOwnerVolumeGuid(path.join(context.sessionsRoot, ownerRelativePath(locator.ownerId)))
				: undefined;
		return immutableDeletionEvidence(sessionId, locator, parentIdentity, treeSnapshot, volumeGuid);
	} finally {
		rootStore.close();
	}
}
