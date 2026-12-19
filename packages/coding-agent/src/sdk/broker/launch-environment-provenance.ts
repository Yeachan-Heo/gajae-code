import * as path from "node:path";
import type * as stream from "node:stream";
import type {
	ProjectDotenvMode,
	ProjectEnvDeclarations,
	ProjectEnvLaunchProvenance,
} from "@gajae-code/utils/shell-config";

export type { ProjectEnvDeclarations, ProjectEnvLaunchProvenance } from "@gajae-code/utils/shell-config";

export const UNVERIFIED_EMBEDDED_LAUNCH_ENV_REFUSAL =
	"SDK broker cannot launch session hosts until its embedded launch environment provenance is verified.";
/** Non-secret argv marker telling broker-internal to read the provenance frame from stdin. */
export const BROKER_LAUNCH_ENV_PROVENANCE_STDIN_FLAG = "--launch-env-provenance-stdin";

/**
 * Upper bound for the encoded provenance carried over the broker's private stdin channel.
 * The startup capture accepts at most 256 KiB of dotenv text. Even if every declaration
 * character needs a six-byte JSON escape and appears in both `values` and `dynamic`, then
 * base64url-encodes, the frame stays well below this bound (with room for bounded dirs,
 * modes, and JSON structure). Keep this aligned with PROJECT_STARTUP_CAPTURE_TOTAL_MAX_BYTES.
 */
export const MAX_BROKER_LAUNCH_ENV_PROVENANCE_BYTES = 8 * 1024 * 1024;
const FRAME_PREFIX = "GJC_LAUNCH_ENV_PROVENANCE ";
const NONE_PAYLOAD = "-";
const ENCODED_PROVENANCE = /^[A-Za-z0-9_-]+$/;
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
	const encoded = Buffer.from(JSON.stringify(provenance), "utf8").toString("base64url");
	if (encoded.length > MAX_BROKER_LAUNCH_ENV_PROVENANCE_BYTES) {
		throw new RangeError(
			`Broker launch environment provenance exceeds the ${MAX_BROKER_LAUNCH_ENV_PROVENANCE_BYTES}-byte transport limit.`,
		);
	}
	return encoded;
}

function decodeBrokerLaunchEnvProvenance(encoded: string): ProjectEnvLaunchProvenance | undefined {
	if (!encoded || encoded.length > MAX_BROKER_LAUNCH_ENV_PROVENANCE_BYTES || !ENCODED_PROVENANCE.test(encoded))
		return undefined;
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

/** One line carrying the launch provenance on a private pipe from launcher to broker. */
export function brokerLaunchEnvProvenanceFrame(provenance: ProjectEnvLaunchProvenance | undefined): string {
	const payload = provenance === undefined ? NONE_PAYLOAD : encodeBrokerLaunchEnvProvenance(provenance);
	return `${FRAME_PREFIX}${payload}\n`;
}

export function writeBrokerLaunchEnvProvenanceFrame(
	input: stream.Writable | null | undefined,
	frame: string,
	options: { end?: boolean } = {},
): void {
	if (!input || input.destroyed || input.writableEnded) return;
	try {
		if (options.end) input.end(frame);
		else input.write(frame);
	} catch {
		// A closed launcher pipe is reported by its exit status; the broker never sees provenance.
	}
}

export interface BrokerLaunchEnvProvenanceFrameRead {
	provenance: ProjectEnvLaunchProvenance | undefined;
	/** Canonical frame line, including the trailing newline, for forwarding to the broker. */
	frame: string;
	/** Bytes that arrived after the frame line and belong to the caller's control protocol. */
	remainder: string;
}

function parseBrokerLaunchEnvProvenanceFrameLine(line: string): {
	provenance: ProjectEnvLaunchProvenance | undefined;
	frame: string;
} {
	if (!line.startsWith(FRAME_PREFIX)) throw new Error("Invalid broker launch environment provenance frame.");
	const payload = line.slice(FRAME_PREFIX.length);
	if (payload === NONE_PAYLOAD) {
		return { provenance: undefined, frame: `${FRAME_PREFIX}${NONE_PAYLOAD}\n` };
	}
	if (!payload || payload.length > MAX_BROKER_LAUNCH_ENV_PROVENANCE_BYTES || !ENCODED_PROVENANCE.test(payload))
		throw new Error("Invalid broker launch environment provenance frame.");
	const provenance = decodeBrokerLaunchEnvProvenance(payload);
	if (provenance === undefined) throw new Error("Invalid broker launch environment provenance frame.");
	return { provenance, frame: `${FRAME_PREFIX}${payload}\n` };
}

/**
 * Reads the launch provenance frame from a private launch pipe. A stream that closes without
 * sending any bytes belongs to a legacy direct invocation and carries no provenance.
 */
export function readBrokerLaunchEnvProvenanceFrame(
	input: stream.Readable,
): Promise<BrokerLaunchEnvProvenanceFrameRead> {
	return new Promise((resolve, reject) => {
		let received = "";
		let settled = false;
		const maxLineLength = FRAME_PREFIX.length + MAX_BROKER_LAUNCH_ENV_PROVENANCE_BYTES;
		const cleanup = (): void => {
			input.removeListener("data", onData);
			input.removeListener("end", onEnd);
			input.removeListener("close", onEnd);
			input.removeListener("error", onError);
			input.pause();
		};
		const fail = (error: Error): void => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(error);
		};
		const succeed = (result: BrokerLaunchEnvProvenanceFrameRead): void => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(result);
		};
		const onData = (chunk: Buffer | string): void => {
			if (settled) return;
			received += chunk.toString();
			const newlineIndex = received.indexOf("\n");
			if (newlineIndex < 0) {
				if (received.length > maxLineLength)
					fail(new Error("Broker launch environment provenance frame exceeds its size limit."));
				return;
			}
			const line = received.slice(0, newlineIndex);
			const remainder = received.slice(newlineIndex + 1);
			try {
				const parsed = parseBrokerLaunchEnvProvenanceFrameLine(line);
				succeed({ ...parsed, remainder });
			} catch (error) {
				fail(error instanceof Error ? error : new Error(String(error)));
			}
		};
		const onEnd = (): void => {
			if (settled) return;
			if (received.length === 0) {
				succeed({
					provenance: undefined,
					frame: brokerLaunchEnvProvenanceFrame(undefined),
					remainder: "",
				});
				return;
			}
			fail(new Error("Incomplete broker launch environment provenance frame."));
		};
		const onError = (error: Error): void => fail(error);
		if (input.readableEnded) {
			onEnd();
			return;
		}
		input.on("data", onData);
		input.once("end", onEnd);
		input.once("close", onEnd);
		input.once("error", onError);
		input.resume();
	});
}
