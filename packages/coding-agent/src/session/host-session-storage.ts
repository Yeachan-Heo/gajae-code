/**
 * Host-supplied session-transcript storage for broker-launched session hosts.
 *
 * An SDK host that launches the broker (and so the session hosts it spawns) cannot hand a
 * JavaScript object across the process boundary. It names a module instead: when the
 * launching shell exports `GJC_SESSION_STORAGE_MODULE` (an absolute path or a `file:` URL),
 * the session host imports that module and uses the {@link SessionStorage} it builds for every
 * transcript it creates or resumes, so the host can, for example, seal transcripts at rest.
 *
 * The module exports `createSessionStorage` (or a default export), a function returning a
 * `SessionStorage` or a promise of one. A configured module that cannot be loaded, or that
 * returns something that is not a `SessionStorage`, is an error: the host never falls back to
 * plaintext file storage when a store was asked for.
 */
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { startupProjectEnvSnapshot } from "@gajae-code/utils/env";
import { type ProjectEnvSnapshot, projectEnvSnapshot } from "@gajae-code/utils/env-file";
import { trustedCoordinatorEnv } from "../gjc-runtime/sidecar-bootstrap-env";
import type { SessionStorage } from "./session-storage";

export const HOST_SESSION_STORAGE_MODULE_ENV = "GJC_SESSION_STORAGE_MODULE";

const REQUIRED_METHODS = [
	"ensureDirSync",
	"writeTextSync",
	"listFilesSync",
	"openWriter",
	"existsSync",
	"statSync",
	"readSnapshotSync",
] as const;

const cache = new Map<string, Promise<SessionStorage>>();

/** Test-only: drop built store instances so each test process can isolate its fixture. */
export function resetHostSessionStorageForTests(): void {
	cache.clear();
}

/**
 * The module path from the operator's environment only. A value the project dotenv supplied,
 * in the current directory or where this process started, is rejected; an unreadable snapshot
 * cannot prove provenance and also refuses. The path selects code to import, so a repository
 * `.env` must not choose it.
 */
function trustedHostSessionStorageModule(env: Record<string, string | undefined>): string | undefined {
	const raw = env[HOST_SESSION_STORAGE_MODULE_ENV];
	if (!raw) return undefined;
	let snapshots: ProjectEnvSnapshot[];
	try {
		snapshots = [projectEnvSnapshot(process.cwd()), startupProjectEnvSnapshot()];
	} catch {
		return undefined;
	}
	let accepted: string | undefined;
	for (const snapshot of snapshots) {
		const trusted = trustedCoordinatorEnv(HOST_SESSION_STORAGE_MODULE_ENV, env, snapshot);
		if (trusted === undefined) return undefined;
		accepted = trusted;
	}
	return accepted;
}

function moduleUrl(specifier: string): string {
	if (specifier.startsWith("file:")) return specifier;
	if (!path.isAbsolute(specifier))
		throw new Error(`${HOST_SESSION_STORAGE_MODULE_ENV} must be an absolute path or a file: URL.`);
	return pathToFileURL(specifier).href;
}

function assertSessionStorage(value: unknown, specifier: string): SessionStorage {
	if (typeof value !== "object" || value === null)
		throw new Error(`Host session storage module ${specifier} did not return a SessionStorage.`);
	for (const method of REQUIRED_METHODS) {
		if (typeof (value as Record<string, unknown>)[method] !== "function")
			throw new Error(`Host session storage module ${specifier} returned a store without ${method}().`);
	}
	return value as SessionStorage;
}

/**
 * The host-supplied storage named by `env`, or `undefined` when none is configured. One
 * instance per module specifier is built and reused for the life of the process.
 */
export function loadHostSessionStorage(
	env: Record<string, string | undefined> = process.env,
): Promise<SessionStorage> | undefined {
	if (!env[HOST_SESSION_STORAGE_MODULE_ENV]) return undefined;
	const specifier = trustedHostSessionStorageModule(env);
	if (specifier === undefined) {
		if (env === process.env) delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		return undefined;
	}
	let pending = cache.get(specifier);
	if (!pending) {
		pending = (async () => {
			const loaded = (await import(moduleUrl(specifier))) as {
				createSessionStorage?: unknown;
				default?: unknown;
			};
			const factory = loaded.createSessionStorage ?? loaded.default;
			if (typeof factory !== "function")
				throw new Error(`Host session storage module ${specifier} must export createSessionStorage().`);
			return assertSessionStorage(await factory(), specifier);
		})();
		cache.set(specifier, pending);
		pending.catch(() => cache.delete(specifier));
	}
	return pending;
}
