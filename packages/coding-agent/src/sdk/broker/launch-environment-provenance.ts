import * as path from "node:path";
import type {
	ProjectDotenvMode,
	ProjectEnvDeclarations,
	ProjectEnvLaunchProvenance,
} from "@gajae-code/utils/shell-config";

export type { ProjectEnvDeclarations, ProjectEnvLaunchProvenance } from "@gajae-code/utils/shell-config";

export const BROKER_LAUNCH_ENV_PROVENANCE_ARG = "--launch-env-provenance";
export const UNVERIFIED_EMBEDDED_LAUNCH_ENV_REFUSAL =
	"SDK broker cannot launch session hosts until its embedded launch environment provenance is verified.";

const ENCODED_PROVENANCE = /^[A-Za-z0-9_-]+$/;
const PROVENANCE_ARG = /^--launch-env-provenance=[A-Za-z0-9_-]+$/;
const MAX_PATH_LENGTH = 4096;
const MAX_MODE_LENGTH = 4096;
const MAX_DIRS = 16;
const MAX_DECLARATION_ENTRIES = 8192;
const MAX_DECLARATION_NAME_LENGTH = 4096;
const MAX_DECLARATION_VALUE_LENGTH = 1024 * 1024;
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

function isSafeDeclarationName(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= MAX_DECLARATION_NAME_LENGTH &&
		!value.includes("\u0000")
	);
}

function parseProjectEnvDeclarations(value: unknown): ProjectEnvDeclarations | undefined {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	for (const key of Object.keys(record)) {
		if (!["values", "dynamic", "incomplete"].includes(key)) return undefined;
	}
	const rawValues = record.values;
	if (rawValues === null || typeof rawValues !== "object" || Array.isArray(rawValues)) return undefined;
	const entries = Object.entries(rawValues as Record<string, unknown>);
	if (entries.length > MAX_DECLARATION_ENTRIES) return undefined;
	const values: Array<[string, string]> = [];
	for (const [name, declaration] of entries) {
		if (
			!isSafeDeclarationName(name) ||
			typeof declaration !== "string" ||
			declaration.length > MAX_DECLARATION_VALUE_LENGTH
		)
			return undefined;
		values.push([name, declaration]);
	}
	const rawDynamic = record.dynamic;
	if (!Array.isArray(rawDynamic) || rawDynamic.length > MAX_DECLARATION_ENTRIES) return undefined;
	const dynamic: string[] = [];
	for (const name of rawDynamic) {
		if (!isSafeDeclarationName(name)) return undefined;
		dynamic.push(name);
	}
	if (record.incomplete !== undefined && typeof record.incomplete !== "boolean") return undefined;
	return {
		values: Object.fromEntries(values),
		dynamic,
		...(record.incomplete === true ? { incomplete: true } : {}),
	};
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
		if (!["kind", "dirs", "modes", "skippedAutoloadMode", "declarations"].includes(key)) return undefined;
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
	const declarations =
		record.declarations === undefined ? undefined : parseProjectEnvDeclarations(record.declarations);
	if (record.declarations !== undefined && declarations === undefined) return undefined;
	return {
		kind: "filtered",
		dirs: [...dirs],
		modes,
		...(skippedAutoloadMode === undefined ? {} : { skippedAutoloadMode }),
		...(declarations === undefined ? {} : { declarations }),
	};
}

export function brokerLaunchEnvProvenanceArgs(provenance: ProjectEnvLaunchProvenance | undefined): string[] {
	if (provenance === undefined) return [];
	return [`${BROKER_LAUNCH_ENV_PROVENANCE_ARG}=${encodeBrokerLaunchEnvProvenance(provenance)}`];
}

export function isBrokerLaunchEnvProvenanceArg(arg: string): boolean {
	return PROVENANCE_ARG.test(arg);
}
