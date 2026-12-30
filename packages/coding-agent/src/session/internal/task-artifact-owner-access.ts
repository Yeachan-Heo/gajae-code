import * as fs from "node:fs";
import * as path from "node:path";
import type { NativeDirectoryTreeSnapshot } from "@gajae-code/natives";
import {
	canonicalDeviceId,
	canonicalPersistedDeviceId,
	captureManagedDirectoryIdentity,
	type DirectoryIdentityResolver,
	isRefsFileSystem,
	normalizeWindowsFileId,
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
	rebindLegacyTaskArtifactOwnerDeletionEvidence,
	sameOwnerParentIdentity,
	sameTaskArtifactOwnerDeletionEvidence,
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

export function ownerPlatform(): NodeJS.Platform {
	return TaskArtifactOwnerAccessTestHooks.platform ?? process.platform;
}

export interface OwnerManifest extends TaskArtifactOwnerLocator {
	readonly sessionId: string;
	readonly directoryVolumeGuid?: string;
	readonly directoryFileId?: string;
}

interface OwnerVolumeObservation {
	readonly dev: bigint;
	readonly ino: bigint;
	readonly volumeGuid: string;
	readonly fileId?: string;
	readonly fileSystem?: string;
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
	const hasFileId = Object.hasOwn(record, "directoryFileId");
	const required = ["schemaVersion", "ownerId", "directoryDev", "directoryIno", "sessionId"];
	const allowed = new Set([...required, "directoryVolumeGuid", "directoryFileId"]);
	const keys = Object.keys(record);
	if (
		!required.every(key => Object.hasOwn(record, key)) ||
		keys.some(key => !allowed.has(key)) ||
		keys.length !== required.length + (hasVolumeGuid ? 1 : 0) + (hasFileId ? 1 : 0) ||
		(hasFileId && !hasVolumeGuid)
	)
		throw new Error("task_artifact_owner_manifest_invalid");
	if (typeof record.sessionId !== "string" || record.sessionId.length === 0)
		throw new Error("task_artifact_owner_manifest_invalid");
	const directoryVolumeGuid = hasVolumeGuid ? parseManifestVolumeGuid(record.directoryVolumeGuid) : undefined;
	if (hasVolumeGuid && directoryVolumeGuid === undefined) throw new Error("task_artifact_owner_manifest_invalid");
	const directoryFileId = hasFileId ? parseManifestFileId(record.directoryFileId) : undefined;
	if (hasFileId && directoryFileId === undefined) throw new Error("task_artifact_owner_manifest_invalid");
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
	return {
		...locator,
		sessionId: record.sessionId,
		...(directoryVolumeGuid === undefined ? {} : { directoryVolumeGuid }),
		...(directoryFileId === undefined ? {} : { directoryFileId }),
	};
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

function parseManifestFileId(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = normalizeWindowsFileId(value);
	return normalized !== undefined && normalized.length === value.length ? normalized : undefined;
}

export function captureOwnerVolumeIdentity(
	ownerPath: string,
): { readonly volumeGuid?: string; readonly fileId?: string } | undefined {
	const platform = ownerPlatform();
	if (platform !== "win32") return undefined;
	const ownerStat = fs.lstatSync(ownerPath, { bigint: true });
	const identity = captureManagedDirectoryIdentity(
		ownerPath,
		ownerStat,
		platform,
		TaskArtifactOwnerAccessTestHooks.resolveDirectoryIdentity,
	);
	return {
		...(identity.volumeGuid === undefined ? {} : { volumeGuid: identity.volumeGuid }),
		...(identity.fileId === undefined ? {} : { fileId: identity.fileId }),
	};
}

export function captureOwnerVolumeGuid(ownerPath: string): string | undefined {
	return captureOwnerVolumeIdentity(ownerPath)?.volumeGuid;
}

function observeOwnerVolumeIdentity(
	context: TaskArtifactOwnerStorageContext,
	ownerPath: string,
): OwnerVolumeObservation | undefined {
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
	return {
		dev: ownerIdentity.dev,
		ino: ownerIdentity.ino,
		volumeGuid: ownerIdentity.volumeGuid,
		...(ownerIdentity.fileId === undefined ? {} : { fileId: ownerIdentity.fileId }),
		...(ownerIdentity.fileSystem === undefined ? {} : { fileSystem: ownerIdentity.fileSystem }),
	};
}

function ownerDirectoryFileIdentityMatches(
	persistedFileId: string | undefined,
	observed: { readonly fileId?: string; readonly fileSystem?: string },
): boolean {
	if (persistedFileId !== undefined) return observed.fileId === persistedFileId;
	return !isRefsFileSystem(observed.fileSystem);
}

function ownerParentIdentity(captured: {
	readonly dev: string;
	readonly ino: string;
	readonly fileId?: string;
}): TaskArtifactOwnerParentIdentity {
	return Object.freeze({
		dev: captured.dev,
		ino: captured.ino,
		...(captured.fileId === undefined ? {} : { fileId: captured.fileId }),
	});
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

type ResolvedOwnerLocatorManifest = {
	readonly locator: TaskArtifactOwnerLocator;
	readonly manifest: OwnerManifest;
};

/** Restore options available only while the caller holds the owner lock. */
export interface OwnerStoreOpenOptions {
	readonly assertLockOwned?: () => void;
	readonly skipLegacyVolumeGuidEnrollment?: boolean;
}

/**
 * Validate a persisted locator against the owner manifest and live owner directory.
 * On Windows, a different device serial is accepted only when the manifest's stable
 * volume GUID matches one live observation of both the owner directory and sessions root.
 */
function resolveOwnerLocatorManifest(
	context: TaskArtifactOwnerStorageContext,
	rootStore: ManagedSessionDescendantStore,
	locator: TaskArtifactOwnerLocator,
	ownerPath: string,
): ResolvedOwnerLocatorManifest {
	const manifest = readOwnerManifestUnchecked(rootStore, locator.ownerId);
	if (manifest.ownerId !== locator.ownerId || manifest.directoryIno !== locator.directoryIno)
		throw new Error("task_artifact_owner_manifest_mismatch");
	const captured = rootStore.captureDirectoryIdentity(ownerRelativePath(locator.ownerId));
	if (captured.ino !== locator.directoryIno) throw new Error("task_artifact_owner_identity_mismatch");
	const platform = ownerPlatform();
	const locatorMatchesLive = persistedOwnerDeviceMatchesSerial(captured.dev, locator.directoryDev, platform);
	const manifestMatchesLive = persistedOwnerDeviceMatchesSerial(captured.dev, manifest.directoryDev, platform);
	if (platform === "win32" && manifest.directoryVolumeGuid !== undefined) {
		// A persisted volume GUID is authoritative even when the numeric serial and
		// file ID still match: a restored or cloned volume can collide numerically.
		const observed = observeOwnerVolumeIdentity(context, ownerPath);
		if (
			!observed ||
			observed.dev.toString() !== captured.dev ||
			observed.ino.toString() !== captured.ino ||
			manifest.directoryVolumeGuid !== observed.volumeGuid ||
			!ownerDirectoryFileIdentityMatches(manifest.directoryFileId, observed) ||
			(captured.fileId !== undefined && observed.fileId !== captured.fileId)
		)
			throw new Error("task_artifact_owner_identity_mismatch");
	} else if (!locatorMatchesLive || !manifestMatchesLive) {
		if (platform !== "win32") throw new Error("task_artifact_owner_manifest_mismatch");
		// Legacy manifests without a persisted volume GUID may only be read when the
		// live numeric identity still matches; serial rebinding requires provenance.
		throw new Error("task_artifact_owner_identity_mismatch");
	} else if (platform === "win32" && isRefsFileSystem(captured.fileSystem)) {
		// Legacy persisted identities lack the full ReFS file identifier and cannot
		// be trusted against a colliding legacy 64-bit index.
		throw new Error("task_artifact_owner_identity_mismatch");
	}
	return {
		locator: { ...locator, directoryDev: captured.dev },
		manifest,
	};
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

/**
 * Enroll a legacy manifest with the live Windows volume GUID only while the owner lock is held
 * and only when the persisted owner identity still matches the live owner on the shared volume.
 */
function enrollLegacyOwnerVolumeGuid(
	context: TaskArtifactOwnerStorageContext,
	rootStore: ManagedSessionDescendantStore,
	sessionId: string,
	locator: TaskArtifactOwnerLocator,
	manifest: OwnerManifest,
	assertLockOwned: () => void,
): OwnerManifest {
	const platform = ownerPlatform();
	if (platform !== "win32" || manifest.directoryVolumeGuid !== undefined) return manifest;
	if (manifest.sessionId !== sessionId) throw new Error("task_artifact_owner_session_mismatch");
	const ownerPath = path.join(context.sessionsRoot, ownerRelativePath(locator.ownerId));
	const observed = observeOwnerVolumeIdentity(context, ownerPath);
	if (!observed) return manifest;
	if (isRefsFileSystem(observed.fileSystem)) throw new Error("task_artifact_owner_identity_mismatch");
	if (
		observed.dev.toString() !== locator.directoryDev ||
		observed.ino.toString() !== locator.directoryIno ||
		!persistedOwnerDeviceMatchesSerial(observed.dev.toString(), manifest.directoryDev, platform)
	)
		throw new Error("task_artifact_owner_identity_mismatch");
	const manifestRelative = manifestRelativePath(locator.ownerId);
	const snapshot = rootStore.readExpected(manifestRelative);
	if (!snapshot) throw new Error("task_artifact_owner_manifest_missing");
	const currentManifest = parseOwnerManifest(snapshot.bytes);
	if (JSON.stringify(currentManifest) !== JSON.stringify(manifest))
		throw new Error("task_artifact_owner_manifest_mismatch");
	const upgradedManifest: OwnerManifest = {
		schemaVersion: currentManifest.schemaVersion,
		ownerId: currentManifest.ownerId,
		directoryDev: currentManifest.directoryDev,
		directoryIno: currentManifest.directoryIno,
		sessionId: currentManifest.sessionId,
		directoryVolumeGuid: observed.volumeGuid,
		...(observed.fileId === undefined ? {} : { directoryFileId: observed.fileId }),
	};
	assertLockOwned();
	rootStore.replaceExpectedIdentitySync(
		manifestRelative,
		Buffer.from(`${JSON.stringify(upgradedManifest)}\n`, "utf8"),
		snapshot.identity,
	);
	assertLockOwned();
	const verified = readOwnerManifestUnchecked(rootStore, locator.ownerId);
	if (JSON.stringify(verified) !== JSON.stringify(upgradedManifest))
		throw new Error("task_artifact_owner_manifest_mismatch");
	return verified;
}

export function openOwnerStoreWithLocator(
	context: TaskArtifactOwnerStorageContext,
	rootStore: ManagedSessionDescendantStore,
	locator: TaskArtifactOwnerLocator,
	sessionId: string,
	options?: OwnerStoreOpenOptions,
): { readonly store: ManagedSessionDescendantStore; readonly locator: TaskArtifactOwnerLocator } {
	if (locator.ownerId !== ownerIdForSession(sessionId)) throw new Error("task_artifact_owner_session_mismatch");
	assertOwnerDirectoryExists(context, locator.ownerId);
	const ownerPath = path.join(context.sessionsRoot, ownerRelativePath(locator.ownerId));
	const resolved = resolveOwnerLocatorManifest(context, rootStore, locator, ownerPath);
	const reboundLocator = resolved.locator;
	let manifest = resolved.manifest;
	if (manifest.sessionId !== sessionId) throw new Error("task_artifact_owner_session_mismatch");
	if (options?.assertLockOwned && !options.skipLegacyVolumeGuidEnrollment) {
		manifest = enrollLegacyOwnerVolumeGuid(
			context,
			rootStore,
			sessionId,
			reboundLocator,
			manifest,
			options.assertLockOwned,
		);
	}
	const identity = rootStore.captureDirectoryIdentity(ownerRelativePath(reboundLocator.ownerId));
	if (
		identity.dev !== reboundLocator.directoryDev ||
		identity.ino !== reboundLocator.directoryIno ||
		(manifest.directoryFileId !== undefined && identity.fileId !== manifest.directoryFileId) ||
		(manifest.directoryFileId === undefined && isRefsFileSystem(identity.fileSystem))
	)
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
		const finalManifestBytes = ownerStore.readExpected(OWNER_MANIFEST);
		if (!finalManifestBytes) throw new Error("task_artifact_owner_manifest_missing");
		const finalManifest = parseOwnerManifest(finalManifestBytes.bytes);
		if (finalManifest.sessionId !== sessionId) throw new Error("task_artifact_owner_session_mismatch");
		if (JSON.stringify(finalManifest) !== JSON.stringify(manifest))
			throw new Error("task_artifact_owner_manifest_mismatch");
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
	options?: OwnerStoreOpenOptions,
): ManagedSessionDescendantStore {
	return openOwnerStoreWithLocator(context, rootStore, locator, sessionId, options).store;
}

/** Reconcile an existing owner directory with its manifest across an accepted Windows serial change. */
export function reconcileOwnerLocatorManifest(
	context: TaskArtifactOwnerStorageContext,
	rootStore: ManagedSessionDescendantStore,
	ownerId: string,
): ResolvedOwnerLocatorManifest {
	const ownerPath = path.join(context.sessionsRoot, ownerRelativePath(ownerId));
	const manifest = readOwnerManifestUnchecked(rootStore, ownerId);
	if (manifest.ownerId !== ownerId) throw new Error("task_artifact_owner_manifest_mismatch");
	const locator: TaskArtifactOwnerLocator = {
		schemaVersion: manifest.schemaVersion,
		ownerId: manifest.ownerId,
		directoryDev: manifest.directoryDev,
		directoryIno: manifest.directoryIno,
	};
	return resolveOwnerLocatorManifest(context, rootStore, locator, ownerPath);
}

export function reconcileOwnerLocator(
	context: TaskArtifactOwnerStorageContext,
	rootStore: ManagedSessionDescendantStore,
	ownerId: string,
): TaskArtifactOwnerLocator {
	return reconcileOwnerLocatorManifest(context, rootStore, ownerId).locator;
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
	const ownerPath = path.join(context.sessionsRoot, ownerRelativePath(locator.ownerId));
	const resolved = resolveOwnerLocatorManifest(context, rootStore, locator, ownerPath);
	if (resolved.manifest.sessionId !== sessionId) throw new Error("task_artifact_owner_session_mismatch");
	const tree = rootStore.captureTree(ownerRelativePath(resolved.locator.ownerId));
	if (tree.rootDev !== resolved.locator.directoryDev || tree.rootIno !== resolved.locator.directoryIno)
		throw new Error("task_artifact_owner_identity_mismatch");
	return tree;
}

/**
 * Recognize a transcript's persisted locator after a verified same-volume Windows serial change.
 * The live owner directory, sessions root, and evidence must all bind to the same stable volume GUID.
 */
export function verifiedWindowsOwnerLocatorRebind(
	context: TaskArtifactOwnerStorageContext,
	sessionId: string,
	transcriptPath: string,
	persistedLocator: TaskArtifactOwnerLocator,
	evidence: TaskArtifactOwnerDeletionEvidence,
): boolean {
	const platform = ownerPlatform();
	if (platform !== "win32") return false;
	if (evidence.sessionId !== sessionId || evidence.locator.ownerId !== ownerIdForSession(sessionId)) return false;
	if (
		persistedLocator.schemaVersion !== evidence.locator.schemaVersion ||
		persistedLocator.ownerId !== evidence.locator.ownerId ||
		persistedLocator.directoryIno !== evidence.locator.directoryIno ||
		persistedLocator.directoryDev === evidence.locator.directoryDev
	)
		return false;
	const evidenceVolumeGuid =
		evidence.volumeGuid === undefined ? undefined : windowsVolumeGuidFromCanonicalPath(evidence.volumeGuid);
	if (evidenceVolumeGuid === undefined) return false;
	const transcriptPathname = path.dirname(transcriptPath);
	try {
		const transcriptStat = fs.lstatSync(transcriptPathname, { bigint: true });
		const transcriptIdentity = captureManagedDirectoryIdentity(
			transcriptPathname,
			transcriptStat,
			platform,
			TaskArtifactOwnerAccessTestHooks.resolveDirectoryIdentity,
		);
		const sessionsStat = fs.lstatSync(context.sessionsRoot, { bigint: true });
		const sessionsIdentity = captureManagedDirectoryIdentity(
			context.sessionsRoot,
			sessionsStat,
			platform,
			TaskArtifactOwnerAccessTestHooks.resolveDirectoryIdentity,
		);
		const evidenceDev = canonicalPersistedDeviceId(BigInt(evidence.locator.directoryDev), platform);
		if (
			transcriptIdentity.volumeGuid !== evidenceVolumeGuid ||
			sessionsIdentity.volumeGuid !== evidenceVolumeGuid ||
			transcriptIdentity.dev !== evidenceDev
		)
			return false;
		let observedOwner: { readonly fileId?: string; readonly fileSystem?: string } | undefined;
		try {
			const ownerPath = path.join(context.sessionsRoot, ownerRelativePath(persistedLocator.ownerId));
			observedOwner = observeOwnerVolumeIdentity(context, ownerPath);
		} catch {
			observedOwner = undefined;
		}
		if (evidence.fileId !== undefined) return observedOwner?.fileId === evidence.fileId;
		return !isRefsFileSystem(observedOwner?.fileSystem);
	} catch {
		return false;
	}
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
/** Revalidate persisted owner evidence volume provenance before native retirement. */
export function validateWindowsOwnerDeletionEvidenceVolume(
	context: TaskArtifactOwnerStorageContext,
	evidence: Pick<TaskArtifactOwnerDeletionEvidence, "locator" | "volumeGuid" | "fileId" | "parentIdentity">,
): boolean {
	if (ownerPlatform() !== "win32") return true;
	const normalizedEvidence =
		evidence.volumeGuid === undefined ? undefined : windowsVolumeGuidFromCanonicalPath(evidence.volumeGuid);
	if (
		evidence.volumeGuid !== undefined &&
		(normalizedEvidence === undefined || normalizedEvidence.length !== evidence.volumeGuid.length)
	)
		return false;
	const ownerPath = path.join(context.sessionsRoot, ownerRelativePath(evidence.locator.ownerId));
	const ownerExists = fs.existsSync(ownerPath);
	const targetPath = ownerExists ? ownerPath : path.dirname(ownerPath);
	let observed: OwnerVolumeObservation | undefined;
	try {
		observed = observeOwnerVolumeIdentity(context, targetPath);
	} catch {
		return false;
	}
	if (normalizedEvidence === undefined && evidence.fileId === undefined && observed === undefined) return true;
	if (observed === undefined) return false;
	if (normalizedEvidence !== undefined && observed.volumeGuid !== normalizedEvidence) return false;
	if (ownerExists) {
		if (evidence.fileId !== undefined) return observed.fileId === evidence.fileId;
		return !isRefsFileSystem(observed.fileSystem);
	}
	if (evidence.parentIdentity.fileId !== undefined) return observed.fileId === evidence.parentIdentity.fileId;
	return !isRefsFileSystem(observed.fileSystem);
}

/**
 * Reauthorize a legacy (GUID-less) Windows owner deletion evidence record across
 * a verified serial renumber. The persisted manifest GUID and the unchanged live
 * owner tree must bind the old evidence to the current volume before a
 * GUID-bearing rebound record is produced.
 */
export function verifiedLegacyWindowsOwnerEvidenceRebind(
	context: TaskArtifactOwnerStorageContext,
	sessionId: string,
	evidence: TaskArtifactOwnerDeletionEvidence,
	oldDevice: bigint,
	newDevice: bigint,
	verifiedVolumeGuid: string,
): TaskArtifactOwnerDeletionEvidence | undefined {
	const platform = ownerPlatform();
	if (platform !== "win32" || evidence.volumeGuid !== undefined) return undefined;
	if (evidence.sessionId !== sessionId || evidence.locator.ownerId !== ownerIdForSession(sessionId)) return undefined;
	const normalizedGuid = windowsVolumeGuidFromCanonicalPath(verifiedVolumeGuid);
	if (normalizedGuid === undefined || normalizedGuid.length !== verifiedVolumeGuid.length) return undefined;
	let oldCanonical: bigint;
	let newCanonical: bigint;
	try {
		oldCanonical = canonicalPersistedDeviceId(oldDevice, platform);
		newCanonical = canonicalPersistedDeviceId(newDevice, platform);
	} catch {
		return undefined;
	}
	if (oldCanonical === newCanonical) return undefined;
	const ownerPath = path.join(context.sessionsRoot, ownerRelativePath(evidence.locator.ownerId));
	let rootStore: ManagedSessionDescendantStore | undefined;
	try {
		rootStore = newSessionRootReaderStore(context);
		rootStore.verifyRootSecurity();
		const manifest = readOwnerManifestUnchecked(rootStore, evidence.locator.ownerId);
		if (
			manifest.ownerId !== evidence.locator.ownerId ||
			manifest.sessionId !== sessionId ||
			manifest.directoryIno !== evidence.locator.directoryIno ||
			manifest.directoryVolumeGuid === undefined ||
			manifest.directoryVolumeGuid !== normalizedGuid
		)
			return undefined;
		let manifestDev: bigint;
		try {
			manifestDev = canonicalPersistedDeviceId(BigInt(manifest.directoryDev), platform);
		} catch {
			return undefined;
		}
		if (manifestDev !== oldCanonical) return undefined;
		const observed = observeOwnerVolumeIdentity(context, ownerPath);
		if (
			!observed ||
			observed.volumeGuid !== normalizedGuid ||
			observed.dev !== newCanonical ||
			observed.ino !== BigInt(evidence.locator.directoryIno) ||
			isRefsFileSystem(observed.fileSystem) ||
			(manifest.directoryFileId !== undefined && observed.fileId !== manifest.directoryFileId)
		)
			return undefined;
		const rebound = rebindLegacyTaskArtifactOwnerDeletionEvidence(
			evidence,
			oldCanonical,
			newCanonical,
			platform,
			normalizedGuid,
		);
		if (rebound.parentIdentity.dev !== newCanonical.toString()) return undefined;
		const liveEvidence = captureTaskArtifactOwnerDeletionEvidence(context, sessionId, rebound.locator);
		if (!liveEvidence || !sameTaskArtifactOwnerDeletionEvidence(rebound, liveEvidence)) return undefined;
		return rebound;
	} catch {
		return undefined;
	} finally {
		rootStore?.close();
	}
}

export function captureTaskArtifactOwnerDeletionEvidence(
	context: TaskArtifactOwnerStorageContext,
	sessionId: string,
	locatorValue: unknown,
): TaskArtifactOwnerDeletionEvidence | undefined {
	const locator = parseTaskArtifactOwnerLocator(locatorValue);
	if (!locator) return undefined;
	if (locator.ownerId !== ownerIdForSession(sessionId)) throw new Error("task_artifact_owner_session_mismatch");
	const rootStore = newSessionRootReaderStore(context);
	try {
		rootStore.verifyRootSecurity();
		const parentIdentity: TaskArtifactOwnerParentIdentity = ownerParentIdentity(
			rootStore.captureDirectoryIdentity(OWNER_DIRECTORY),
		);
		assertOwnerDirectoryExists(context, locator.ownerId);
		const ownerPath = path.join(context.sessionsRoot, ownerRelativePath(locator.ownerId));
		const resolved = resolveOwnerLocatorManifest(context, rootStore, locator, ownerPath);
		if (resolved.manifest.sessionId !== sessionId) throw new Error("task_artifact_owner_session_mismatch");
		const treeSnapshot = rootStore.captureTree(ownerRelativePath(resolved.locator.ownerId));
		if (
			treeSnapshot.rootDev !== resolved.locator.directoryDev ||
			treeSnapshot.rootIno !== resolved.locator.directoryIno
		)
			throw new Error("task_artifact_owner_identity_mismatch");
		// This refuses to capture during publication; it does not revoke independent open descriptors.
		if (ownerTreeHasPendingManagedPublication(treeSnapshot))
			throw new Error("task_artifact_owner_writer_not_quiescent");
		const finalResolved = resolveOwnerLocatorManifest(context, rootStore, resolved.locator, ownerPath);
		if (finalResolved.manifest.sessionId !== sessionId) throw new Error("task_artifact_owner_session_mismatch");
		if (
			finalResolved.locator.directoryDev !== resolved.locator.directoryDev ||
			finalResolved.locator.directoryIno !== resolved.locator.directoryIno
		)
			throw new Error("task_artifact_owner_identity_mismatch");
		const parentAfter = ownerParentIdentity(rootStore.captureDirectoryIdentity(OWNER_DIRECTORY));
		if (!sameOwnerParentIdentity(parentIdentity, parentAfter))
			throw new Error("task_artifact_owner_parent_changed_during_capture");
		const ownerVolumeIdentity = ownerPlatform() === "win32" ? captureOwnerVolumeIdentity(ownerPath) : undefined;
		return immutableDeletionEvidence(
			sessionId,
			resolved.locator,
			parentIdentity,
			treeSnapshot,
			ownerVolumeIdentity?.volumeGuid,
			ownerVolumeIdentity?.fileId,
		);
	} finally {
		rootStore.close();
	}
}
