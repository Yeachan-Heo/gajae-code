import * as path from "node:path";
import type { ProjectDotenvMode, ProjectEnvLaunchProvenance } from "@gajae-code/utils/shell-config";

export type { ProjectEnvLaunchProvenance } from "@gajae-code/utils/shell-config";

export const BROKER_LAUNCH_ENV_PROVENANCE_ARG = "--launch-env-provenance";
export const UNVERIFIED_EMBEDDED_LAUNCH_ENV_REFUSAL =
	"SDK broker cannot launch session hosts until its embedded launch environment provenance is verified.";

const ENCODED_PROVENANCE = /^[A-Za-z0-9_-]+$/;
const PROVENANCE_ARG = /^--launch-env-provenance=[A-Za-z0-9_-]+$/;
const MAX_PATH_LENGTH = 4096;
const MAX_MODE_LENGTH = 4096;
const MAX_DIRS = 16;
const DOTENV_MODES = new Set<ProjectDotenvMode>(["development", "production", "test"]);

function isSafePath(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= MAX_PATH_LENGTH &&
		path.isAbsolute(value) &&
		!/[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(value)
	);
}

function isSafeModeValue(value: unknown): value is string {
	return typeof value === "string" && value.length <= MAX_MODE_LENGTH && !/[\x00\r\n]/u.test(value);
}

export function encodeBrokerLaunchEnvProvenance(provenance: ProjectEnvLaunchProvenance): string {
	return Buffer.from(JSON.stringify(provenance), "utf8").toString("base64url");
}

/** Parses one `--launch-env-provenance=<base64url>` argument. */
export function parseBrokerLaunchEnvProvenanceArg(arg: string): ProjectEnvLaunchProvenance | undefined {
	const prefix = `${BROKER_LAUNCH_ENV_PROVENANCE_ARG}=`;
	if (!arg.startsWith(prefix)) return undefined;
	const encoded = arg.slice(prefix.length);
	if (!encoded || !ENCODED_PROVENANCE.test(encoded)) return undefined;
	let decoded: unknown;
	try {
		decoded = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
	} catch {
		return undefined;
	}
	if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) return undefined;
	const record = decoded as Record<string, unknown>;
	if (record.kind === "trusted") {
		return Object.keys(record).length === 1 ? { kind: "trusted" } : undefined;
	}
	if (record.kind !== "filtered") return undefined;
	for (const key of Object.keys(record)) {
		if (!["kind", "dirs", "modes", "skippedAutoloadMode"].includes(key)) return undefined;
	}
	const dirs = record.dirs;
	if (!Array.isArray(dirs) || dirs.length === 0 || dirs.length > MAX_DIRS || !dirs.every(isSafePath)) return undefined;
	const modesRecord = record.modes;
	if (modesRecord === null || typeof modesRecord !== "object" || Array.isArray(modesRecord)) return undefined;
	const modes: { BUN_ENV?: string; NODE_ENV?: string } = {};
	for (const [name, value] of Object.entries(modesRecord)) {
		if ((name !== "BUN_ENV" && name !== "NODE_ENV") || !isSafeModeValue(value)) return undefined;
		modes[name] = value;
	}
	let skippedAutoloadMode: ProjectDotenvMode | undefined;
	if (record.skippedAutoloadMode !== undefined) {
		if (!DOTENV_MODES.has(record.skippedAutoloadMode as ProjectDotenvMode)) return undefined;
		skippedAutoloadMode = record.skippedAutoloadMode as ProjectDotenvMode;
	}
	return {
		kind: "filtered",
		dirs: [...dirs],
		modes,
		...(skippedAutoloadMode === undefined ? {} : { skippedAutoloadMode }),
	};
}

export function brokerLaunchEnvProvenanceArgs(provenance: ProjectEnvLaunchProvenance | undefined): string[] {
	if (provenance === undefined) return [];
	return [`${BROKER_LAUNCH_ENV_PROVENANCE_ARG}=${encodeBrokerLaunchEnvProvenance(provenance)}`];
}

export function isBrokerLaunchEnvProvenanceArg(arg: string): boolean {
	return PROVENANCE_ARG.test(arg);
}
