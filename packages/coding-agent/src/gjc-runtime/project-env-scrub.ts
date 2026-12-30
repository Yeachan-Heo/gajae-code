import { startupProjectEnvSnapshot } from "@gajae-code/utils/env";
import { canonicalEnvKey, type ProjectEnvSnapshot } from "@gajae-code/utils/env-file";

export function isProjectSuppliedEnvValue(
	runtime: string | undefined,
	declared: string | undefined,
	dynamic: boolean,
): boolean {
	if (runtime === undefined) return false;
	if (dynamic) return true;
	if (declared === undefined) return false;
	return runtime === declared || runtime.trim() === declared;
}

export function rejectProjectHerdrBinPath(
	runtime: string | undefined,
	declared: string | undefined,
	dynamic: boolean,
): boolean {
	return isProjectSuppliedEnvValue(runtime, declared, dynamic);
}

export const CONFINE_PROJECT_ENV_INCOMPLETE_ERROR =
	"--confine refused: the project .env files could not be read in full, so the values they supply to this process cannot be identified and removed.";

/**
 * Remove every live value the project dotenv files supplied. A confined root is
 * model-writable, so its dotenv must not configure the unsandboxed host. An
 * incomplete snapshot cannot decide provenance: `env` is left unchanged and
 * `false` is returned so the caller refuses the launch.
 */
export function dropProjectSuppliedDotenvEnv(env: NodeJS.ProcessEnv, snapshot: ProjectEnvSnapshot): boolean {
	if (snapshot.incomplete) return false;
	for (const key of new Set([...Object.keys(snapshot.values), ...snapshot.dynamic])) {
		if (isProjectSuppliedEnvValue(env[key], snapshot.values[key], snapshot.dynamic.has(key))) delete env[key];
	}
	return true;
}

/** Drop a project-supplied Herdr executable before this command spawns anything. */
export function dropProjectSuppliedHerdrBinPath(env: NodeJS.ProcessEnv): void {
	const snapshot = startupProjectEnvSnapshot();
	const key = canonicalEnvKey("HERDR_BIN_PATH");
	if (!rejectProjectHerdrBinPath(env.HERDR_BIN_PATH, snapshot.values[key], snapshot.dynamic.has(key))) return;
	delete env.HERDR_BIN_PATH;
}
