/**
 * Host-supplied session-transcript storage for broker-launched session hosts.
 *
 * An SDK host that launches the broker (and so the session hosts it spawns) cannot hand a
 * JavaScript object across the process boundary. It names a module instead: when the
 * launching shell exports `GJC_SESSION_STORAGE_MODULE` (an absolute path or a `file:` URL),
 * the session host imports that module and uses the {@link SessionStorage} it builds for every
 * transcript it creates or resumes, so the host can, for example, seal transcripts at rest.
 *
 * The module exports `createSessionStorage` (or a default export), a {@link HostSessionStorageFactory}
 * returning a {@link HostSessionStorage} or a promise of one. A configured module that cannot be
 * loaded, or that returns something that is not a `HostSessionStorage`, is an error: the host never
 * falls back to plaintext file storage when a store was asked for.
 */
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { HOST_SESSION_STORAGE_MODULE_REJECTED_ENV, startupProjectEnvSnapshot } from "@gajae-code/utils/env";
import { type ProjectEnvSnapshot, projectEnvSnapshot } from "@gajae-code/utils/env-file";
import { trustedCoordinatorEnv } from "../gjc-runtime/sidecar-bootstrap-env";
import type { SessionStorageSnapshot } from "../sdk/session-readonly/storage";
import type { SessionStorage } from "./session-storage";

export const HOST_SESSION_STORAGE_MODULE_ENV = "GJC_SESSION_STORAGE_MODULE";

/**
 * Host-supplied session store contract. `SessionStorageReader.readSnapshotSync` is optional for
 * general readers, but host stores are used for broker admission, resume inspection, offline
 * session metadata and verified deletion, all of which bind to exact descriptor snapshots. The
 * host-storage module factory must therefore return a store that implements it.
 */
export interface HostSessionStorage extends SessionStorage {
	readSnapshotSync(path: string): SessionStorageSnapshot;
}

/** Factory exported by a host session storage module as `createSessionStorage` or its default. */
export type HostSessionStorageFactory = () => HostSessionStorage | Promise<HostSessionStorage>;

const REQUIRED_METHODS = [
	"ensureDirSync",
	"writeTextSync",
	"listFilesSync",
	"openWriter",
	"existsSync",
	"statSync",
	"readSnapshotSync",
] as const satisfies readonly (keyof HostSessionStorage)[];

const cache = new Map<string, Promise<HostSessionStorage>>();

/** Test-only: drop built store instances so each test process can isolate its fixture. */
export function resetHostSessionStorageForTests(): void {
	cache.clear();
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

export function resolveHostSessionStorageModule(
	env: Record<string, string | undefined>,
	snapshots?: readonly ProjectEnvSnapshot[],
): HostStorageModuleResolution {
	const candidates: Array<{ name: string; value: string }> = [];
	let rejectedBySanitization = false;
	for (const name of Object.keys(env)) {
		const normalized = name.toUpperCase();
		if (normalized === HOST_SESSION_STORAGE_MODULE_REJECTED_ENV) {
			if (env[name]) rejectedBySanitization = true;
			continue;
		}
		if (normalized !== HOST_SESSION_STORAGE_MODULE_ENV) continue;
		const value = env[name];
		if (value) candidates.push({ name, value });
	}
	if (rejectedBySanitization) return { kind: "rejected" };
	if (candidates.length === 0) return { kind: "unset" };
	let environmentSnapshots: readonly ProjectEnvSnapshot[];
	try {
		environmentSnapshots = snapshots ?? [projectEnvSnapshot(process.cwd()), startupProjectEnvSnapshot()];
	} catch {
		return { kind: "unprovable" };
	}
	if (environmentSnapshots.some(snapshot => snapshot.incomplete)) return { kind: "unprovable" };
	const trustedValues = new Set<string>();
	for (const candidate of candidates) {
		let trustedValue: string | undefined;
		let rejected = false;
		for (const snapshot of environmentSnapshots) {
			const trusted = trustedCoordinatorEnv(candidate.name, env, snapshot);
			if (trusted === undefined || (trustedValue !== undefined && trustedValue !== trusted)) {
				rejected = true;
				break;
			}
			trustedValue = trusted;
		}
		if (!rejected && trustedValue !== undefined)
			trustedValues.add(normalizeHostSessionStorageModuleSpecifier(trustedValue));
	}
	if (trustedValues.size === 0) return { kind: "untrusted" };
	if (trustedValues.size > 1) return { kind: "ambiguous" };
	return { kind: "trusted", specifier: [...trustedValues][0]! };
}

const INVALID_MODULE_SPECIFIER_MESSAGE = `${HOST_SESSION_STORAGE_MODULE_ENV} must be an absolute path or a file: URL.`;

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
	return url.href;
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
	if (path.isAbsolute(trimmed)) return path.resolve(trimmed);
	try {
		const url = new URL(trimmed);
		if (url.protocol === "file:") {
			try {
				return path.resolve(fileURLToPath(url));
			} catch {
				return url.href;
			}
		}
	} catch {
		// Not URL syntax; keep the literal spelling so it still fails validation consistently.
	}
	return trimmed;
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

export function setBrokerLaunchHostSessionStorageEnvironment(environment: NodeJS.ProcessEnv | undefined): void {
	brokerLaunchEnvironment = environment === undefined ? undefined : { ...environment };
}

function hasHostStorageModuleRejection(env: Record<string, string | undefined>): boolean {
	for (const name of Object.keys(env)) {
		if (name.toUpperCase() === HOST_SESSION_STORAGE_MODULE_REJECTED_ENV && env[name]) return true;
	}
	return false;
}

export function resolveConfiguredHostSessionStorageModule(): HostStorageModuleResolution {
	if (brokerLaunchEnvironment && hasHostStorageModuleRejection(process.env)) return { kind: "rejected" };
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
			return assertHostSessionStorage(await (factory as HostSessionStorageFactory)(), specifier);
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
		resolvedEnv !== process.env && hasHostStorageModuleRejection(process.env)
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
