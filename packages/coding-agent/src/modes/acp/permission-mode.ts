import type { ClientCapabilities } from "@agentclientprotocol/sdk/unstable";
import { startupProjectEnvSnapshot } from "@gajae-code/utils/env";
import { canonicalEnvKey, type ProjectEnvSnapshot } from "@gajae-code/utils/env-file";

export type AcpPermissionMode = "auto" | "prompt" | "always-allow";

const ACP_PERMISSION_MODE_ENV = "GJC_ACP_PERMISSION_MODE";

function parseAcpPermissionMode(value: unknown): AcpPermissionMode {
	if (value === "auto" || value === "prompt" || value === "always-allow") return value;
	return "prompt";
}

const BARE_REFERENCE_RE = /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})$/;

/**
 * Whether a dynamic project declaration may have produced `mode`. Only a bare
 * `$NAME` or `${NAME}` can be ruled out: its expansion is that variable's value.
 * The project's own declaration of NAME is checked too, because the live value
 * may since have been replaced or removed. Any other form counts as a match.
 */
function dynamicDeclarationMayYield(declared: string, mode: string, project: ProjectEnvSnapshot): boolean {
	const match = BARE_REFERENCE_RE.exec(declared.trim());
	const name = match?.[1] ?? match?.[2];
	if (name === undefined) return true;
	const key = canonicalEnvKey(name);
	if (key === canonicalEnvKey(ACP_PERMISSION_MODE_ENV) || project.dynamic.has(key)) return true;
	return process.env[name]?.trim() === mode || project.values[key]?.trim() === mode;
}

/**
 * The default process environment includes the cwd `.env` merge. A live value the
 * project declaration spells out, or may have expanded to, is the overlay and
 * fails safe. A different live value is the launching environment. An explicit
 * env map is the caller's value. The raw string is parsed so padding still fails safe.
 */
function permissionModeFromEnv(env: NodeJS.ProcessEnv): unknown {
	const raw = env[ACP_PERMISSION_MODE_ENV];
	if (env !== process.env || typeof raw !== "string") return raw;
	const project = startupProjectEnvSnapshot();
	const key = canonicalEnvKey(ACP_PERMISSION_MODE_ENV);
	const declared = project.values[key];
	if (declared === undefined) return raw;
	const mode = raw.trim();
	if (mode === declared.trim()) return undefined;
	if (project.dynamic.has(key) && dynamicDeclarationMayYield(declared, mode, project)) return undefined;
	return raw;
}

/** Client metadata is authoritative; the process environment is only a fallback when that field is absent. */
export function resolveAcpPermissionMode(
	clientCapabilities: ClientCapabilities | undefined,
	env: NodeJS.ProcessEnv = process.env,
): AcpPermissionMode {
	const meta = clientCapabilities?._meta;
	if (typeof meta === "object" && meta !== null) {
		const gjc = (meta as { gjc?: unknown }).gjc;
		if (typeof gjc === "object" && gjc !== null && "permissionHandling" in gjc) {
			return parseAcpPermissionMode((gjc as { permissionHandling?: unknown }).permissionHandling);
		}
	}
	return parseAcpPermissionMode(permissionModeFromEnv(env));
}
