/**
 * Host-supplied session-transcript storage for broker-launched session hosts.
 *
 * An SDK host that launches the broker (and so the session hosts it spawns) cannot hand a
 * JavaScript object across the process boundary. It names a module instead: when the
 * launching shell exports `GJC_SESSION_STORAGE_MODULE` (an absolute path or a `file:` URL
 * without query or fragment components),
 * the session host imports that module and uses the {@link SessionStorage} it builds for every
 * transcript it creates or resumes, so the host can, for example, seal transcripts at rest.
 *
 * The module exports `createSessionStorage` (or a default export), a {@link HostSessionStorageFactory}
 * returning a {@link HostSessionStorage} or a promise of one. A configured module that cannot be
 * loaded, or that returns something that is not a `HostSessionStorage`, is an error: the host never
 * falls back to plaintext file storage when a store was asked for.
 */
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { HOST_SESSION_STORAGE_MODULE_REJECTED_ENV, startupProjectEnvSnapshot } from "@gajae-code/utils/env";
import { canonicalEnvKey, type ProjectEnvSnapshot, projectEnvSnapshot } from "@gajae-code/utils/env-file";
import { trustedCoordinatorEnv } from "../gjc-runtime/sidecar-bootstrap-env";
import type { SessionStorageSnapshot, SessionStorageStat } from "../sdk/session-readonly/storage";
import type {
	SessionArtifactsDeletionAuthority,
	SessionStorage,
	SessionStorageExclusiveLock,
	SessionStorageSecurityContext,
	VerifiedSessionDeleteResult,
	VerifiedSessionDeleteTarget,
} from "./session-storage";

export const HOST_SESSION_STORAGE_MODULE_ENV = "GJC_SESSION_STORAGE_MODULE";

/** Broker-issued nonce proving the session host resolved the same store as the broker. */
export const HOST_STORAGE_PROBE_TOKEN_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export function isValidHostStorageProbeToken(value: unknown): value is string {
	return typeof value === "string" && HOST_STORAGE_PROBE_TOKEN_PATTERN.test(value);
}

/**
 * Logical path of the broker-written provider probe inside the shared sessions root. Both the
 * broker and the session host derive this from the same launch id and broker-issued token, so a
 * host whose factory points at another backend cannot read the broker's token.
 */
export function hostStorageProbePath(agentDir: string, sessionId: string, token: string): string {
	return path.join(path.resolve(agentDir, "sessions"), `.gjc-host-store-probe-${sessionId}-${token}`);
}

const HOST_STORAGE_IDENTITY_FILE = ".gjc-host-store-identity";

/**
 * Stable effective-store identity marker written through the configured host store. Two
 * processes bound to the same backend read the same marker; a restarted broker whose module
 * path now resolves to another backend reads a different marker (or none). The marker bytes
 * alone can be copied with a cloned store, so the effective identity also binds the marker's
 * provider-reported file identity (device, inode, and change time): a content clone creates a
 * different file identity while processes sharing one backend observe the same one.
 */
export function hostStorageIdentityPath(agentDir: string): string {
	return hostStorageIdentityPathForSessionsDir(path.join(path.resolve(agentDir), "sessions"));
}

export function hostStorageIdentityPathForSessionsDir(sessionsDir: string): string {
	return path.join(path.resolve(sessionsDir), HOST_STORAGE_IDENTITY_FILE);
}

function normalizeHostStorageIdentity(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed !== undefined && isValidHostStorageProbeToken(trimmed) ? trimmed : undefined;
}

type HostStorageIdentityReader = Pick<SessionStorage, "readTextSync" | "statSync">;

function readHostSessionStorageIdentityMarkerForPath(
	storage: Pick<SessionStorage, "readTextSync">,
	identityPath: string,
): string | undefined {
	try {
		return normalizeHostStorageIdentity(storage.readTextSync(identityPath));
	} catch {
		return undefined;
	}
}

function attestedHostSessionStorageIdentityForPath(
	storage: HostStorageIdentityReader,
	identityPath: string,
	marker: string,
): string | undefined {
	let stat: SessionStorageStat;
	try {
		stat = storage.statSync(identityPath);
	} catch {
		return undefined;
	}
	if (!stat.isFile) return undefined;
	// Bind the store marker to the physical file the configured provider reports. A copied
	// store carries the marker text but not the original file identity, while every process
	// that resolves the same backend reads the same file stat.
	return createHash("sha256")
		.update(`${marker}\0${stat.dev.toString()}\0${stat.ino.toString()}\0${stat.ctimeNs.toString()}`)
		.digest("hex");
}

export function readHostSessionStorageIdentity(
	storage: HostStorageIdentityReader,
	agentDir: string,
): string | undefined {
	return readHostSessionStorageIdentityForPath(storage, hostStorageIdentityPath(agentDir));
}

export function readHostSessionStorageIdentityForSessionsDir(
	storage: HostStorageIdentityReader,
	sessionsDir: string,
): string | undefined {
	return readHostSessionStorageIdentityForPath(storage, hostStorageIdentityPathForSessionsDir(sessionsDir));
}

function readHostSessionStorageIdentityForPath(
	storage: HostStorageIdentityReader,
	identityPath: string,
): string | undefined {
	const marker = readHostSessionStorageIdentityMarkerForPath(storage, identityPath);
	if (marker === undefined) return undefined;
	return attestedHostSessionStorageIdentityForPath(storage, identityPath, marker);
}

type HostStorageIdentityStorage = Pick<
	SessionStorage,
	"readTextSync" | "statSync" | "writeTextSync" | "ensureDirSync" | "acquireExclusiveLockSync"
>;

const HOST_STORAGE_IDENTITY_LOCK_TIMEOUT_MS = 5_000;

export function ensureHostSessionStorageIdentity(
	storage: HostStorageIdentityStorage,
	agentDir: string,
): string | undefined {
	return ensureHostSessionStorageIdentityForPath(storage, hostStorageIdentityPath(agentDir));
}

export function ensureHostSessionStorageIdentityForSessionsDir(
	storage: HostStorageIdentityStorage,
	sessionsDir: string,
): string | undefined {
	return ensureHostSessionStorageIdentityForPath(storage, hostStorageIdentityPathForSessionsDir(sessionsDir));
}

function ensureHostSessionStorageIdentityForPath(
	storage: HostStorageIdentityStorage,
	identityPath: string,
): string | undefined {
	const existingMarker = readHostSessionStorageIdentityMarkerForPath(storage, identityPath);
	if (existingMarker !== undefined)
		return attestedHostSessionStorageIdentityForPath(storage, identityPath, existingMarker);
	if (typeof storage.acquireExclusiveLockSync !== "function") return undefined;
	try {
		storage.ensureDirSync(path.dirname(identityPath));
	} catch {
		return undefined;
	}
	const waitCell = new Int32Array(new SharedArrayBuffer(4));
	const deadline = Date.now() + HOST_STORAGE_IDENTITY_LOCK_TIMEOUT_MS;
	let handle: SessionStorageExclusiveLock | undefined;
	for (;;) {
		try {
			handle = storage.acquireExclusiveLockSync(`${identityPath}.lock`);
		} catch {
			return readHostSessionStorageIdentityForPath(storage, identityPath);
		}
		if (handle) break;
		if (Date.now() >= deadline) return readHostSessionStorageIdentityForPath(storage, identityPath);
		Atomics.wait(waitCell, 0, 0, 1);
	}
	try {
		const racedMarker = readHostSessionStorageIdentityMarkerForPath(storage, identityPath);
		if (racedMarker !== undefined)
			return attestedHostSessionStorageIdentityForPath(storage, identityPath, racedMarker);
		try {
			storage.writeTextSync(identityPath, randomUUID());
		} catch {
			return undefined;
		}
		const writtenMarker = readHostSessionStorageIdentityMarkerForPath(storage, identityPath);
		return writtenMarker === undefined
			? undefined
			: attestedHostSessionStorageIdentityForPath(storage, identityPath, writtenMarker);
	} finally {
		try {
			handle.releaseSync();
		} catch {
			// Best-effort release; a retained lock is reclaimed by its storage backend.
		}
	}
}

/**
 * Host-supplied session store contract. `SessionStorageReader.readSnapshotSync` is optional for
 * general readers, but host stores are used for broker admission, resume inspection, offline
 * session metadata and verified deletion, all of which bind to exact descriptor snapshots. The
 * host-storage module factory must therefore return a store that implements it plus the verified
 * deletion capabilities the broker requires; accepting a store without them would leave a
 * requested session deletion incomplete inside the configured store.
 */
export interface HostSessionStorage extends SessionStorage {
	readSnapshotSync(path: string): SessionStorageSnapshot;
	readSnapshotBoundedSync(path: string, maxBytes: number): SessionStorageSnapshot;
	deleteSessionVerified(target: VerifiedSessionDeleteTarget): Promise<VerifiedSessionDeleteResult>;
	captureVerifiedDeleteArtifactsSync(transcriptPath: string): SessionArtifactsDeletionAuthority;
	/** Required so first-use effective-store identity creation is atomic across processes. */
	acquireExclusiveLockSync(
		path: string,
		options?: { securityContext?: SessionStorageSecurityContext },
	): SessionStorageExclusiveLock | undefined;
}

/** Factory exported by a host session storage module as `createSessionStorage` or its default. */
export type HostSessionStorageFactory = () => HostSessionStorage | Promise<HostSessionStorage>;

const REQUIRED_METHODS = [
	// SessionStorageReader methods.
	"existsSync",
	"readTextSync",
	"statSync",
	"exists",
	"readText",
	"readTextPrefix",
	// Required HostSessionStorage snapshot methods.
	"readSnapshotSync",
	"readSnapshotBoundedSync",
	// SessionStorage methods required for broker verified deletion.
	"deleteSessionVerified",
	"captureVerifiedDeleteArtifactsSync",
	"ensureDirSync",
	"writeTextSync",
	"listFilesSync",
	"writeText",
	"rename",
	"renameSync",
	"unlink",
	"unlinkSync",
	"deleteSessionWithArtifacts",
	"openWriter",
	"acquireExclusiveLockSync",
] as const satisfies readonly (keyof HostSessionStorage)[];

const cache = new Map<string, Promise<HostSessionStorage>>();
const storageModuleIdentities = new WeakMap<object, string>();

/** Test-only: drop built store instances so each test process can isolate its fixture. */
export function resetHostSessionStorageForTests(): void {
	cache.clear();
}

/**
 * Effective host-store module identity for a storage instance built by the loader, or
 * `undefined` when the instance is not a host-supplied store (the default file store).
 */
export function hostSessionStorageModuleIdentityFor(storage: SessionStorage): string | undefined {
	return storageModuleIdentities.get(storage);
}

/**
 * The module path from the operator's environment only. A value the project dotenv supplied,
 * in the current directory or where this process started, is rejected; an unreadable snapshot
 * cannot prove provenance and is reported separately so a configured store fails closed instead
 * of silently falling back to plaintext file storage. The path selects code to import, so a
 * repository `.env` must not choose it.
 */
export type HostStorageModuleResolution =
	| { kind: "unset" }
	| { kind: "trusted"; specifier: string }
	| { kind: "untrusted" }
	| { kind: "unprovable" }
	| { kind: "ambiguous" }
	| { kind: "rejected" };

function trustedHostStorageEnvValue(
	environment: Record<string, string | undefined>,
	name: string,
	snapshots: readonly ProjectEnvSnapshot[],
): string | undefined {
	let trustedValue: string | undefined;
	for (const snapshot of snapshots) {
		const trusted = trustedCoordinatorEnv(name, environment, snapshot);
		if (trusted === undefined || (trustedValue !== undefined && trustedValue !== trusted)) return undefined;
		trustedValue = trusted;
	}
	return trustedValue;
}

export function resolveHostSessionStorageModule(
	env: Record<string, string | undefined>,
	snapshots?: readonly ProjectEnvSnapshot[],
): HostStorageModuleResolution {
	const rejectionMarkers: string[] = [];
	const candidates: Array<{ name: string; value: string }> = [];
	for (const name of Object.keys(env)) {
		const key = canonicalEnvKey(name);
		if (key === HOST_SESSION_STORAGE_MODULE_REJECTED_ENV) {
			if (env[name]) rejectionMarkers.push(name);
			continue;
		}
		if (key !== HOST_SESSION_STORAGE_MODULE_ENV) continue;
		const value = env[name];
		if (value) candidates.push({ name, value });
	}
	if (rejectionMarkers.length === 0 && candidates.length === 0) return { kind: "unset" };
	let environmentSnapshots: readonly ProjectEnvSnapshot[];
	try {
		environmentSnapshots = snapshots ?? [projectEnvSnapshot(process.cwd()), startupProjectEnvSnapshot()];
	} catch {
		return { kind: "unprovable" };
	}
	if (environmentSnapshots.some(snapshot => snapshot.incomplete)) return { kind: "unprovable" };
	if (rejectionMarkers.length > 0) {
		// The current process environment has already been sanitized by the startup env loader;
		// any other environment must prove the marker did not come from a project dotenv.
		const trustedMarker =
			env === process.env ||
			rejectionMarkers.some(name => trustedHostStorageEnvValue(env, name, environmentSnapshots) !== undefined);
		if (trustedMarker) return { kind: "rejected" };
	}
	if (candidates.length === 0) return { kind: "unset" };
	const trustedValues = new Set<string>();
	for (const candidate of candidates) {
		const trustedValue = trustedHostStorageEnvValue(env, candidate.name, environmentSnapshots);
		if (trustedValue !== undefined) trustedValues.add(normalizeHostSessionStorageModuleSpecifier(trustedValue));
	}
	if (trustedValues.size === 0) return { kind: "untrusted" };
	if (trustedValues.size > 1) return { kind: "ambiguous" };
	return { kind: "trusted", specifier: [...trustedValues][0]! };
}

const INVALID_MODULE_SPECIFIER_MESSAGE = `${HOST_SESSION_STORAGE_MODULE_ENV} must be an absolute path or a file: URL without query or fragment.`;

function moduleUrl(specifier: string): string {
	const trimmed = specifier.trim();
	if (path.isAbsolute(trimmed)) return pathToFileURL(trimmed).href;
	let url: URL;
	try {
		url = new URL(trimmed);
	} catch {
		throw new Error(INVALID_MODULE_SPECIFIER_MESSAGE);
	}
	if (url.protocol !== "file:") throw new Error(INVALID_MODULE_SPECIFIER_MESSAGE);
	if (url.search || url.hash) throw new Error(INVALID_MODULE_SPECIFIER_MESSAGE);
	return url.href;
}

/**
 * Windows UNC server and share names identify the same root regardless of case. Lowercase that
 * root while preserving the case of the path below it, so a UNC path and its equivalent file URL
 * (whose hostname the URL parser lowercases) share one identity. Returns undefined when the
 * specifier is not a Windows UNC path.
 */
function canonicalWindowsUncRoot(specifier: string): string | undefined {
	if (process.platform !== "win32") return undefined;
	if (!/^[\\/]{2}(?![?.][\\/])[^\\/]/u.test(specifier)) return undefined;
	const normalized = path.win32.normalize(specifier);
	const match = /^(\\\\[^\\]+\\[^\\]+)(?=\\|$)/u.exec(normalized);
	if (!match) return undefined;
	return `${match[1]!.toLowerCase()}${normalized.slice(match[1]!.length)}`;
}

/**
 * One identity for every spelling of the same module specifier. Absolute paths and their
 * equivalent `file:` URLs (URL schemes are case-insensitive) collapse to the same path when the
 * URL names a local file, so broker discovery, reuse checks, and the module cache compare one
 * value while genuinely different modules keep distinct identities.
 */
export function normalizeHostSessionStorageModuleSpecifier(specifier: string): string {
	const trimmed = specifier.trim();
	if (trimmed.length === 0) return trimmed;
	const unc = canonicalWindowsUncRoot(trimmed);
	if (unc !== undefined) return unc;
	if (path.isAbsolute(trimmed)) return path.resolve(trimmed);
	try {
		const url = new URL(trimmed);
		if (url.protocol === "file:") {
			if (url.search || url.hash) return url.href;
			try {
				const resolved = path.resolve(fileURLToPath(url));
				return canonicalWindowsUncRoot(resolved) ?? resolved;
			} catch {
				return url.href;
			}
		}
	} catch {
		// Not URL syntax; keep the literal spelling so it still fails validation consistently.
	}
	return trimmed;
}

/**
 * Spell an existing file through the on-disk case of every directory entry. A wrong-case
 * component resolves only on a case-insensitive directory; two distinct entries that happen
 * to share an inode (hard links) keep their own directory names and stay distinct.
 */
function existingHostStorageFileCanonicalPath(specifier: string): string | undefined {
	try {
		if (!fs.statSync(specifier).isFile()) return undefined;
	} catch {
		return undefined;
	}
	const { root } = path.parse(specifier);
	let current = /^[a-z]:[\\/]/iu.test(root)
		? root[0].toUpperCase() + root.slice(1)
		: process.platform === "win32" && root.startsWith("\\\\") && !/^\\\\[?.]\\/u.test(root)
			? root.toLowerCase()
			: root;
	for (const segment of specifier.slice(root.length).split(path.sep)) {
		if (segment.length === 0) continue;
		let entries: string[];
		try {
			entries = fs.readdirSync(current);
		} catch {
			return undefined;
		}
		let entry = entries.includes(segment) ? segment : undefined;
		if (entry === undefined) {
			const folded = segment.toLowerCase();
			const matches = entries.filter(name => name.toLowerCase() === folded);
			if (matches.length !== 1) return undefined;
			entry = matches[0];
		}
		current = path.join(current, entry);
	}
	return current;
}

/**
 * Whether two module specifiers name the same configured module. Equivalent spellings collapse
 * through normalization. On Windows and Darwin, a case-only alias can name the same existing
 * entry on a case-insensitive directory; paths are compared by their canonical directory-entry
 * spelling so distinct hard-linked module URLs stay distinct. Unknown case semantics stay
 * conservative through normalized-text equality.
 */
export function hostSessionStorageModuleSpecifiersMatch(left: string, right: string): boolean {
	const normalizedLeft = normalizeHostSessionStorageModuleSpecifier(left);
	const normalizedRight = normalizeHostSessionStorageModuleSpecifier(right);
	if (normalizedLeft === normalizedRight) return true;
	if (process.platform !== "win32" && process.platform !== "darwin") return false;
	if (!path.isAbsolute(normalizedLeft) || !path.isAbsolute(normalizedRight)) return false;
	if (normalizedLeft.toLowerCase() !== normalizedRight.toLowerCase()) return false;
	const leftPath = existingHostStorageFileCanonicalPath(normalizedLeft);
	const rightPath = existingHostStorageFileCanonicalPath(normalizedRight);
	return leftPath !== undefined && rightPath !== undefined && leftPath === rightPath;
}

/**
 * Whether a host's persisted store binding matches the currently configured provider.
 * An unset provider only matches the default file-store binding (absent identity); a
 * configured custom provider requires a proven module identity match.
 */
export function hostSessionStorageProviderBindingMatches(
	bound: string | undefined,
	configured: string | undefined,
): boolean {
	if (configured === undefined) return bound === undefined;
	if (bound === undefined) return false;
	return hostSessionStorageModuleSpecifiersMatch(bound, configured);
}

export interface HostSessionStorageBinding {
	module: string | undefined;
	identity: string | undefined;
}

/**
 * Whether a persisted host binding names the configured provider AND the same effective store.
 * Module equality alone cannot attest that a surviving host writes to the backend this broker
 * currently reads, so both sides must carry the store-embedded identity marker.
 */
export function hostSessionStorageBindingsMatch(
	bound: HostSessionStorageBinding,
	configured: HostSessionStorageBinding,
): boolean {
	if (configured.module === undefined)
		return bound.module === undefined && bound.identity === undefined && configured.identity === undefined;
	if (bound.module === undefined || bound.identity === undefined || configured.identity === undefined) return false;
	if (bound.identity !== configured.identity) return false;
	return hostSessionStorageModuleSpecifiersMatch(bound.module, configured.module);
}

export function isValidHostSessionStorageModuleSpecifier(specifier: unknown): specifier is string {
	if (typeof specifier !== "string" || specifier.length === 0) return false;
	try {
		moduleUrl(specifier.trim());
		return true;
	} catch {
		return false;
	}
}

function assertHostSessionStorage(value: unknown, specifier: string): HostSessionStorage {
	if (typeof value !== "object" || value === null)
		throw new Error(`Host session storage module ${specifier} did not return a HostSessionStorage.`);
	for (const method of REQUIRED_METHODS) {
		if (typeof (value as Record<string, unknown>)[method] !== "function")
			throw new Error(`Host session storage module ${specifier} returned a store without ${method}().`);
	}
	return value as HostSessionStorage;
}

/**
 * The broker launch environment named through `setBrokerLaunchEnvironment`, so in-process readers
 * (ACP history, offline tail) load the same configured store as the broker they configure.
 */
let brokerLaunchEnvironment: NodeJS.ProcessEnv | undefined;
let brokerLaunchHostStorageRejected = false;

export function setBrokerLaunchHostSessionStorageEnvironment(
	environment: NodeJS.ProcessEnv | undefined,
	options: { rejected?: boolean } = {},
): void {
	brokerLaunchEnvironment = environment === undefined ? undefined : { ...environment };
	brokerLaunchHostStorageRejected = environment !== undefined && options.rejected === true;
}

function hasHostStorageModuleRejection(env: Record<string, string | undefined>): boolean {
	for (const name of Object.keys(env)) {
		if (canonicalEnvKey(name) === HOST_SESSION_STORAGE_MODULE_REJECTED_ENV && env[name]) return true;
	}
	return false;
}

export function resolveConfiguredHostSessionStorageModule(): HostStorageModuleResolution {
	if (brokerLaunchEnvironment && (brokerLaunchHostStorageRejected || hasHostStorageModuleRejection(process.env)))
		return { kind: "rejected" };
	return resolveHostSessionStorageModule(brokerLaunchEnvironment ?? process.env);
}

function loadHostSessionStorageSpecifier(specifier: string): Promise<HostSessionStorage> {
	const identity = normalizeHostSessionStorageModuleSpecifier(specifier);
	let pending = cache.get(identity);
	if (!pending) {
		pending = (async () => {
			const loaded = (await import(moduleUrl(identity))) as {
				createSessionStorage?: unknown;
				default?: unknown;
			};
			const factory = loaded.createSessionStorage ?? loaded.default;
			if (typeof factory !== "function")
				throw new Error(`Host session storage module ${specifier} must export createSessionStorage().`);
			const storage = assertHostSessionStorage(await (factory as HostSessionStorageFactory)(), specifier);
			storageModuleIdentities.set(storage, identity);
			return storage;
		})();
		cache.set(identity, pending);
		pending.catch(() => cache.delete(identity));
	}
	return pending;
}

export interface LoadHostSessionStorageOptions {
	/** Broker-verified provenance carried across the host launch boundary. */
	brokerVerifiedModule?: string;
	/** A configured but rejected module fails closed instead of selecting file storage. */
	failOnRejected?: boolean;
}

/**
 * The host-supplied storage named by `env`, or `undefined` when none is configured. One
 * instance per module specifier is built and reused for the life of the process.
 */
export function loadHostSessionStorage(
	env?: Record<string, string | undefined>,
	options: LoadHostSessionStorageOptions = {},
): Promise<HostSessionStorage> | undefined {
	if (options.brokerVerifiedModule !== undefined) {
		if (!isValidHostSessionStorageModuleSpecifier(options.brokerVerifiedModule))
			return Promise.reject(new Error(INVALID_MODULE_SPECIFIER_MESSAGE));
		return loadHostSessionStorageSpecifier(options.brokerVerifiedModule);
	}
	const resolvedEnv = env ?? brokerLaunchEnvironment ?? process.env;
	const resolution =
		(resolvedEnv === brokerLaunchEnvironment && brokerLaunchHostStorageRejected) ||
		(resolvedEnv !== process.env && hasHostStorageModuleRejection(process.env))
			? ({ kind: "rejected" } as const)
			: resolveHostSessionStorageModule(resolvedEnv);
	if (resolution.kind === "rejected") {
		return Promise.reject(
			new Error(
				"Host session storage module configuration was rejected during project dotenv sanitization; refusing to fall back to plaintext file storage.",
			),
		);
	}
	if (resolution.kind === "unset") return undefined;
	if (resolution.kind === "unprovable" || resolution.kind === "ambiguous") {
		return Promise.reject(
			new Error(
				"Host session storage module provenance is incomplete; refusing to fall back to plaintext file storage.",
			),
		);
	}
	if (resolution.kind === "untrusted") {
		if (options.failOnRejected) {
			return Promise.reject(
				new Error(
					"Host session storage module provenance is not trusted; refusing to fall back to plaintext file storage.",
				),
			);
		}
		if (resolvedEnv === process.env) delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		return undefined;
	}
	return loadHostSessionStorageSpecifier(resolution.specifier);
}

/**
 * Effective-store identity of the currently configured host store in the broker process, or
 * undefined when no host store is configured or its backend cannot be read.
 */
export async function resolveCurrentHostSessionStorageIdentity(agentDir: string): Promise<string | undefined> {
	const loading = loadHostSessionStorage(undefined, { failOnRejected: true });
	if (!loading) return undefined;
	try {
		return readHostSessionStorageIdentity(await loading, agentDir);
	} catch {
		return undefined;
	}
}
