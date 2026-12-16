import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { userFileEnvValue } from "@gajae-code/utils/env";
import { canonicalEnvKey, projectEnvSnapshot } from "@gajae-code/utils/env-file";
import { projectSafeSpawnEnv } from "@gajae-code/utils/shell-config";
import { tmuxTrustedPathEnvironment, trustedExportedPath } from "./tmux-path-provenance";

/**
 * Windows psmux detection and tmux-binary resolution.
 *
 * Recent psmux releases (see docs/compatibility.md in the psmux repo) close
 * the round-trip gap for set-option / show-options user options and the
 * set-window-option profile values gjc emits, which is what unblocks the
 * native Windows gjc --tmux path. This module detects that capability so gjc
 * can pick psmux when tmux is missing on Windows, and so callers can decide
 * whether to treat a given tmux binary as psmux (affecting e.g. the untagged
 * diagnostic wording and namespace handling).
 *
 * The probe is intentionally lightweight: it runs a single tmux -V (or
 * --version) once per process and caches the verdict. Cache invalidation
 * knobs:
 *   - force: true re-probes on every call (used by tests).
 *   - GJC_PSMUX_FORCE_DETECT=1 re-probes each call.
 *   - GJC_PSMUX_DETECTION=off skips probing entirely.
 */

export const GJC_PSMUX_COMMAND_ENV = "GJC_PSMUX_COMMAND";
export const GJC_PSMUX_DETECTION_ENV = "GJC_PSMUX_DETECTION";
export const GJC_PSMUX_FORCE_DETECT_ENV = "GJC_PSMUX_FORCE_DETECT";

/** Names that psmux installs as the canonical executable / alias. */
export const PSMUX_BINARY_NAMES = ["psmux", "pmux", "tmux"] as const;

/** Substrings that uniquely identify psmux in version/help output. */
const PSMUX_VERSION_MARKERS = ["psmux", "pmux"] as const;

export type PsmuxSpawnRunner = (
	command: string,
	args: string[],
) => { exitCode: number | null; stdout?: string; stderr?: string };

/**
 * Resolves a tmux-class binary name (e.g. "psmux", "tmux") to an absolute
 * filesystem path or returns null when the binary cannot be located. The
 * default implementation uses `Bun.which`; production callers leave it
 * alone and unit tests inject a stub via `__setBinaryResolverForTests`
 * so the version-banner probe can be exercised hermetically.
 */
export type BinaryResolver = (candidate: string) => string | null;

function isAbsoluteExecutablePath(value: string): boolean {
	return path.isAbsolute(value) || path.win32.isAbsolute(value);
}

const DEFAULT_BINARY_RESOLVER: BinaryResolver = candidate => {
	if (!candidate) return null;
	const stripped = candidate.trim().replace(/^["']|["']$/g, "");
	if (!stripped) return null;
	// An absolute candidate is an explicit operator pin; it is never discovered through a
	// search path. Bare candidate names are discovered only from the verified exported PATH.
	if (isAbsoluteExecutablePath(stripped)) {
		try {
			return fs.statSync(stripped).isFile() ? stripped : null;
		} catch {
			return null;
		}
	}
	const trustedPath = trustedExportedPath();
	if (typeof trustedPath !== "string" || !trustedPath.trim()) return null;
	return Bun.which(stripped, { PATH: trustedPath });
};

let activeBinaryResolver: BinaryResolver = DEFAULT_BINARY_RESOLVER;

/** @internal Test-only seam; production code never calls this. */
export function __setBinaryResolverForTests(resolver: BinaryResolver | null): void {
	activeBinaryResolver = resolver ?? DEFAULT_BINARY_RESOLVER;
}

export type ExecutableIdentityResolver = (path: string) => string | null;

const DEFAULT_EXECUTABLE_IDENTITY_RESOLVER: ExecutableIdentityResolver = executablePath => {
	try {
		const realPath = fs.realpathSync.native(executablePath);
		const fd = fs.openSync(realPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
		try {
			const before = fs.fstatSync(fd, { bigint: true });
			if (!before.isFile() || before.dev === 0n || before.ino === 0n) return null;
			const bytes = fs.readFileSync(fd);
			const after = fs.fstatSync(fd, { bigint: true });
			const named = fs.lstatSync(realPath, { bigint: true });
			if (
				!named.isFile() ||
				named.isSymbolicLink() ||
				after.dev !== before.dev ||
				after.ino !== before.ino ||
				after.size !== before.size ||
				after.mtimeNs !== before.mtimeNs ||
				after.ctimeNs !== before.ctimeNs ||
				named.dev !== before.dev ||
				named.ino !== before.ino ||
				named.size !== before.size ||
				named.mtimeNs !== before.mtimeNs ||
				named.ctimeNs !== before.ctimeNs
			)
				return null;
			return `${before.dev}:${before.ino}:${before.size}:${before.mtimeNs}:${before.ctimeNs}:${createHash("sha256").update(bytes).digest("hex")}`;
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return null;
	}
};

let activeExecutableIdentityResolver: ExecutableIdentityResolver = DEFAULT_EXECUTABLE_IDENTITY_RESOLVER;

/** @internal Test-only seam; production code never calls this. */
export function __setExecutableIdentityResolverForTests(resolver: ExecutableIdentityResolver | null): void {
	activeExecutableIdentityResolver = resolver ?? DEFAULT_EXECUTABLE_IDENTITY_RESOLVER;
}

interface CacheEntry {
	command: string;
	isPsmux: boolean;
}

const detectionCache = new Map<string, CacheEntry>();

export function envDisabled(value: string | undefined): boolean {
	const normalized = value?.trim().toLowerCase();
	return normalized === "0" || normalized === "false" || normalized === "off" || normalized === "no";
}

/**
 * GJC_PSMUX_FORCE_DETECT opt-in re-probe switch. Any non-empty value other
 * than a "disabled" sentinel forces a fresh probe on every call. The unset
 * (undefined) case must NOT force probing, otherwise the in-process cache
 * never engages.
 */
function envForcesProbe(value: string | undefined): boolean {
	if (value === undefined) return false;
	if (envDisabled(value)) return false;
	return value.trim().length > 0;
}

function readSpawnRunner(): PsmuxSpawnRunner {
	return (command, args) => {
		try {
			const result = Bun.spawnSync({
				cmd: [command, ...args],
				stdout: "pipe",
				stderr: "pipe",
				env: tmuxTrustedPathEnvironment(projectSafeSpawnEnv()),
			});
			return {
				exitCode: result.exitCode,
				stdout: result.stdout.toString(),
				stderr: result.stderr.toString(),
			};
		} catch {
			return { exitCode: -1, stdout: "", stderr: "" };
		}
	};
}

function probeVersionOutput(command: string, runner: PsmuxSpawnRunner): string {
	const flags = ["-V", "--version"];
	for (const flag of flags) {
		const result = runner(command, [flag]);
		const text = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.toLowerCase();
		if (result.exitCode === 0 && text.trim().length > 0) return text;
	}
	return "";
}

function outputMentionsPsmux(output: string): boolean {
	if (!output) return false;
	return PSMUX_VERSION_MARKERS.some(marker => output.includes(marker));
}

function normalizedCommandBaseName(command: string): string {
	const normalized = command
		.trim()
		.replace(/^['"]|['"]$/g, "")
		.replace(/\\/g, "/");
	const basename = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
	return basename.endsWith(".exe") ? basename.slice(0, -4) : basename;
}

function isNamedPsmuxCommand(command: string): boolean {
	const basename = normalizedCommandBaseName(command);
	return basename === "psmux" || basename === "pmux";
}

function resolveBinaryPath(candidate: string): string | null {
	return activeBinaryResolver(candidate);
}
/** Resolve through the same identity-aware seams used by Windows alias detection. */
export function resolveGjcTmuxExecutablePath(command: string): string | null {
	return resolveBinaryPath(command);
}

export function resolveGjcTmuxExecutableIdentity(executablePath: string): string | null {
	return activeExecutableIdentityResolver(executablePath);
}

function detectPsmuxForCommand(command: string, runner: PsmuxSpawnRunner): boolean {
	const resolved = resolveBinaryPath(command);
	if (!resolved) return false;
	const output = probeVersionOutput(resolved, runner);
	return outputMentionsPsmux(output);
}

function classifyWindowsTmuxAlias(command: string, env: NodeJS.ProcessEnv, runner: PsmuxSpawnRunner): boolean {
	if (isNamedPsmuxCommand(command)) return true;
	try {
		if (detectPsmuxForCommand(command, runner)) return true;
	} catch {
		throw new Error("gjc_tmux_provider_ambiguous: selected Windows tmux command resolution failed");
	}
	if (normalizedCommandBaseName(command) !== "tmux" && !env[GJC_PSMUX_COMMAND_ENV]?.trim()) return false;

	let selectedPath: string | null;
	try {
		selectedPath = resolveBinaryPath(command);
	} catch {
		throw new Error("gjc_tmux_provider_ambiguous: selected Windows tmux command resolution failed");
	}
	if (!selectedPath) {
		throw new Error("gjc_tmux_provider_ambiguous: selected Windows tmux command could not be resolved");
	}
	const selectedIdentity = activeExecutableIdentityResolver(selectedPath);
	if (!selectedIdentity) {
		throw new Error("gjc_tmux_provider_ambiguous: selected Windows tmux executable identity is unavailable");
	}

	const explicitCompanion = env[GJC_PSMUX_COMMAND_ENV]?.trim();
	const companions = [
		...new Set([explicitCompanion, "psmux", "pmux"].filter((value): value is string => Boolean(value))),
	];
	let matched = false;
	let distinct = false;
	for (const companion of companions) {
		let companionPath: string | null;
		try {
			companionPath = resolveBinaryPath(companion);
		} catch {
			throw new Error(`gjc_tmux_provider_ambiguous: Windows ${companion} command resolution failed`);
		}
		if (!companionPath) {
			if (companion === explicitCompanion)
				throw new Error("gjc_tmux_provider_ambiguous: GJC_PSMUX_COMMAND could not be resolved");
			continue;
		}
		const companionIdentity = activeExecutableIdentityResolver(companionPath);
		if (!companionIdentity) {
			throw new Error(`gjc_tmux_provider_ambiguous: Windows ${companion} executable identity is unavailable`);
		}
		if (companionIdentity === selectedIdentity) matched = true;
		else {
			distinct = true;
			if (companion === explicitCompanion)
				throw new Error("gjc_tmux_provider_ambiguous: GJC_PSMUX_COMMAND selects a different executable");
		}
	}
	if (matched && distinct) throw new Error("gjc_tmux_provider_ambiguous: Windows psmux companion identities conflict");
	return matched;
}

/**
 * Decide whether command resolves to a psmux binary by probing its version
 * output. The result is cached per process unless force is set or
 * GJC_PSMUX_FORCE_DETECT=1.
 */
export function detectPsmux(
	command: string,
	options: { force?: boolean; env?: NodeJS.ProcessEnv; runner?: PsmuxSpawnRunner } = {},
): boolean {
	const env = options.env ?? process.env;
	const explicit = env[GJC_PSMUX_COMMAND_ENV]?.trim();
	if (explicit) {
		// The override is authoritative on its own — we trust the user's
		// GJC_PSMUX_COMMAND value when they name a psmux-class binary, even
		// when the binary cannot be located on PATH in the current process.
		// This keeps the override usable from CI runners and from test
		// environments where Bun.which would otherwise return null.
		const normalized = explicit.toLowerCase();
		if (
			normalized === "psmux" ||
			normalized === "pmux" ||
			normalized.endsWith("/psmux") ||
			normalized.endsWith("/pmux") ||
			normalized.endsWith("\\psmux") ||
			normalized.endsWith("\\pmux")
		) {
			return true;
		}
		const explicitPath = resolveBinaryPath(explicit);
		if (explicitPath && explicitPath === resolveBinaryPath(command)) return true;
	}
	if (envDisabled(env[GJC_PSMUX_DETECTION_ENV])) return false;
	const force = options.force === true || envForcesProbe(env[GJC_PSMUX_FORCE_DETECT_ENV]);
	const useCache = !force && !options.force;
	if (useCache) {
		const cached = detectionCache.get(command);
		if (cached) return cached.isPsmux;
	}
	const runner = options.runner ?? readSpawnRunner();
	const isPsmux = detectPsmuxForCommand(command, runner);
	if (useCache) detectionCache.set(command, { command, isPsmux });
	return isPsmux;
}

export interface ResolveGjcTmuxBinaryOptions {
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	runner?: PsmuxSpawnRunner;
}

export interface ResolvedTmuxBinary {
	command: string;
	isPsmux: boolean;
	viaExplicitOverride: boolean;
}

const GJC_TMUX_COMMAND_ENV = "GJC_TMUX_COMMAND";
/** Captured when this module loads, before a later `chdir` or dotenv delete. */
const startupTmuxCommandSnapshot = projectEnvSnapshot();

/**
 * Operator override only. Bun has already copied the project dotenv into the
 * environment, so a value that matches `projectEnvSnapshot` — a static hit or
 * a dynamic declaration — must not select the binary. An operator value the
 * project does not declare is kept, and so is one from the operator's own files,
 * whatever the project declares.
 */
function trustedTmuxCommand(env: NodeJS.ProcessEnv): string | undefined {
	const raw = env[GJC_TMUX_COMMAND_ENV];
	if (!raw) return undefined;
	const snapshot = startupTmuxCommandSnapshot;
	const key = canonicalEnvKey(GJC_TMUX_COMMAND_ENV);
	const declared = snapshot.values[key];
	const trimmed = raw.trim();
	if (declared !== undefined && (snapshot.dynamic.has(key) || declared === raw || declared === trimmed)) {
		if (trimmed !== userFileEnvValue(GJC_TMUX_COMMAND_ENV)?.trim()) return undefined;
	}
	return trimmed.length > 0 ? trimmed : undefined;
}

export interface ResolvedGjcTmuxBinary {
	binary: ResolvedTmuxBinary;
	/** Absolute executable resolved from the verified PATH or an explicit operator pin. */
	executablePath: string | null;
	/** True only when the operator supplied an absolute executable path. */
	pinned: boolean;
}

/**
 * Resolve the tmux command and its trusted executable path. Honors an operator
 * GJC_TMUX_COMMAND override; a project dotenv value is ignored. Automatic
 * discovery searches only the verified exported PATH, while an absolute
 * operator pin is returned directly. On Windows when no override is set,
 * psmux (installed as psmux, pmux, or tmux) is picked automatically so the
 * default gjc --tmux flow lands on a real multiplexer.
 */
export function resolveGjcTmuxBinaryWithPath(options: ResolveGjcTmuxBinaryOptions = {}): ResolvedGjcTmuxBinary {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const runner = options.runner ?? readSpawnRunner();
	const explicit = trustedTmuxCommand(env);
	if (explicit) {
		const isPsmux =
			platform === "win32"
				? classifyWindowsTmuxAlias(explicit, env, runner)
				: detectPsmux(explicit, { env, runner });
		const pinned = isAbsoluteExecutablePath(explicit);
		let executablePath: string | null;
		try {
			executablePath = resolveBinaryPath(explicit);
		} catch {
			throw new Error("gjc_tmux_provider_ambiguous: selected tmux command resolution failed");
		}
		return {
			binary: { command: explicit, isPsmux, viaExplicitOverride: true },
			executablePath,
			pinned,
		};
	}
	if (platform === "win32") {
		for (const command of ["psmux", "pmux"] as const) {
			const executablePath = resolveBinaryPath(command);
			if (!executablePath) continue;
			if (!activeExecutableIdentityResolver(executablePath))
				throw new Error(`gjc_tmux_provider_ambiguous: Windows ${command} executable identity is unavailable`);
			return {
				binary: { command, isPsmux: true, viaExplicitOverride: false },
				executablePath,
				pinned: false,
			};
		}
		const tmuxPath = resolveBinaryPath("tmux");
		if (tmuxPath) {
			const isPsmux = outputMentionsPsmux(probeVersionOutput(tmuxPath, runner));
			if (isPsmux && !activeExecutableIdentityResolver(tmuxPath))
				throw new Error("gjc_tmux_provider_ambiguous: Windows tmux executable identity is unavailable");
			return {
				binary: { command: "tmux", isPsmux, viaExplicitOverride: false },
				executablePath: tmuxPath,
				pinned: false,
			};
		}
		return {
			binary: { command: "tmux", isPsmux: false, viaExplicitOverride: false },
			executablePath: null,
			pinned: false,
		};
	}
	const tmuxPath = resolveBinaryPath("tmux");
	if (tmuxPath) {
		const isPsmux = detectPsmux("tmux", { env, runner });
		return {
			binary: { command: "tmux", isPsmux, viaExplicitOverride: false },
			executablePath: tmuxPath,
			pinned: false,
		};
	}
	return {
		binary: { command: "tmux", isPsmux: false, viaExplicitOverride: false },
		executablePath: null,
		pinned: false,
	};
}

export function resolveGjcTmuxBinary(options: ResolveGjcTmuxBinaryOptions = {}): ResolvedTmuxBinary {
	return resolveGjcTmuxBinaryWithPath(options).binary;
}

/** Test-only helper: drop the in-process detection cache. */
export function clearPsmuxDetectionCache(): void {
	detectionCache.clear();
}

export interface PsmuxProbe {
	command: string;
	versionOutput: string;
	isPsmux: boolean;
}

export function probePsmux(
	command: string,
	options: { env?: NodeJS.ProcessEnv; runner?: PsmuxSpawnRunner; force?: boolean } = {},
): PsmuxProbe {
	const env = options.env ?? process.env;
	const runner = options.runner ?? readSpawnRunner();
	const resolved = resolveBinaryPath(command);
	if (!resolved) return { command, versionOutput: "", isPsmux: false };
	if (options.force) clearPsmuxDetectionCache();
	const output = probeVersionOutput(resolved, runner);
	const isPsmux = outputMentionsPsmux(output) || env[GJC_PSMUX_COMMAND_ENV]?.trim() === resolved;
	return { command: resolved, versionOutput: output, isPsmux };
}
