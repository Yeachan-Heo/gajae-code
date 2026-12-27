/**
 * Update CLI command handler.
 *
 * Handles `gjc update` to check for and install standalone GitHub release
 * binaries. Package-manager installs are migrated to a user binary path
 * rather than overwritten. Source checkouts and dev-links are never replaced.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { exactReplaceRetained, exactUnlink, exactUnlinkDirect } from "@gajae-code/natives";
import { $which, APP_NAME, isCompiledBinary, isEnoent, logger, redactCrashSecrets, VERSION } from "@gajae-code/utils";
import { $ } from "bun";
import chalk from "chalk";
import { acquireFileLock } from "../config/file-lock";
import { Settings } from "../config/settings";
import { isUpdateChannel, UPDATE_CHANNELS, type UpdateChannel } from "../config/update-channel";
import { installDefaultGjcDefinitions } from "../defaults/gjc-defaults";
import { theme } from "../modes/theme/theme";
import { SessionIndex } from "../sdk/broker/session-index";
import { getNotificationConfig, type NotificationProvider, resolveNotificationProvider } from "../sdk/bus/config";
import { daemonPaths } from "../sdk/bus/daemon-paths";
import type { TelemetryDetails, TelemetryEventName } from "../telemetry";
import { recordTelemetryEvent } from "../telemetry";
import { runDaemonCommand } from "./daemon-cli";
import {
	fetchGithubChannelRelease,
	GITHUB_RELEASE_DOWNLOAD_ORIGIN,
	type GithubReleaseLookupOptions,
	isSafeReleaseTag,
	RELEASE_REPO,
	verifyDownloadedBinaryChecksum,
	versionFromTag,
} from "./github-release";
import {
	type ActivationRecordV1,
	buildActivationRecord,
	createActivationRecordFile,
	type DirectoryIdentity,
	type FileIdentity,
	InstallationAclPresentError,
	type ReconcileResult,
	readActivationRecord,
	reconcileActivationRecord,
	sameDirectoryIdentity,
	sameFileIdentity,
	snapshotDirectory,
	snapshotRegularFile,
	toNativeIdentity,
	updateActivationRecordFile,
} from "./install-activation";
import { runNotifyCommand } from "./notify-cli";

const PACKAGE = "@gajae-code/coding-agent";
const NPM_WRAPPER_PACKAGE = "gajae-code";
const NPM_MANAGED_PACKAGES = [NPM_WRAPPER_PACKAGE, PACKAGE] as const;

export interface UpdateCommandOptions {
	force: boolean;
	check: boolean;
	channel?: UpdateChannel;
}

interface ReleaseInfo {
	tag: string;
	version: string;
	/** Registry the version came from. Release binaries still come from GitHub. */
	registry: string;
	/** Config problems that did not stop the lookup but changed its outcome. */
	warnings: string[];
}

/** Result from running the installed binary and parsing its reported version. */
export interface InstalledVersionVerification {
	ok: boolean;
	actual?: string;
	path?: string;
	versionOutput?: string;
	smokeTestFailed?: boolean;
	smokeTestOutput?: string;
	cleanupWarning?: string;
}

export interface PackageManagerUpdateResult {
	exitCode: number | null;
	text: () => string;
}

export type PackageManagerUpdateRunner = (expectedVersion: string) => Promise<PackageManagerUpdateResult>;

export interface PackageManagerUpdateOptions {
	managerName: string;
	expectedVersion: string;
	runInstall: PackageManagerUpdateRunner;
	verifyInstalledRuntime: (expectedVersion: string) => Promise<InstalledVersionVerification>;
	printRecoveredVerification?: (expectedVersion: string) => void;
}

/** Paths and verifier used while replacing a downloaded binary update. */
export interface BinaryReplacementOptions {
	targetPath: string;
	tempPath: string;
	backupPath: string;
	expectedVersion: string;
	originalTarget: FileIdentity | undefined;
	originalParent: DirectoryIdentity;
	candidate?: { readonly channel: string; readonly ref: string; readonly sha256: string };
	verifyStagedVersion?: (stagingPath: string, expectedVersion: string) => Promise<void>;
	verifyInstalledVersion: (expectedVersion: string) => Promise<InstalledVersionVerification>;
}

function formatRetainedActivationPaths(
	paths:
		| Pick<
				ReconcileResult,
				"detachedPath" | "retainedSuccessorPath" | "retainedPlaceholderPath" | "retainedUnknownPath"
		  >
		| undefined,
): string {
	if (!paths) return "";
	const entries = [
		paths.detachedPath !== undefined ? `detached=${paths.detachedPath}` : undefined,
		paths.retainedSuccessorPath !== undefined ? `successor=${paths.retainedSuccessorPath}` : undefined,
		paths.retainedPlaceholderPath !== undefined ? `placeholder=${paths.retainedPlaceholderPath}` : undefined,
		paths.retainedUnknownPath !== undefined ? `unknown=${paths.retainedUnknownPath}` : undefined,
	].filter((entry): entry is string => entry !== undefined);
	return entries.length > 0 ? `; retained paths: ${entries.join("|")}` : "";
}

export class InstallationAccessDeniedError extends Error {
	readonly code = "access_denied";

	constructor(
		readonly targetPath: string,
		readonly windowsErrorCode?: string,
		readonly stagingCleanupWarning?: string,
		readonly retainedPaths?: Pick<
			ReconcileResult,
			"detachedPath" | "retainedSuccessorPath" | "retainedPlaceholderPath" | "retainedUnknownPath"
		>,
	) {
		super(
			`access_denied during exact replacement of ${targetPath}${windowsErrorCode ? ` (${windowsErrorCode})` : ""}${stagingCleanupWarning ? `; ${stagingCleanupWarning}` : ""}${formatRetainedActivationPaths(retainedPaths)}`,
		);
		this.name = "InstallationAccessDeniedError";
	}
}

export class ActivationRetryCandidateRepointError extends Error {
	readonly reasonCode: string;

	constructor(
		readonly candidatePath: string,
		cause: unknown,
	) {
		const reasonCode =
			cause instanceof Error && /^[a-z][a-z0-9_]{0,63}$/.test(cause.message)
				? cause.message
				: "activation_record_repoint_failed";
		super(`${reasonCode}; retained retry candidate: ${candidatePath}`, { cause });
		this.name = "ActivationRetryCandidateRepointError";
		this.reasonCode = reasonCode;
	}
}

/**
 * Parse update subcommand arguments.
 * Returns undefined if not an update command.
 */
export function parseUpdateArgs(args: string[]): UpdateCommandOptions | undefined {
	if (args.length === 0 || args[0] !== "update") {
		return undefined;
	}

	let channel: UpdateChannel | undefined;
	for (let i = 1; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--channel" && i + 1 >= args.length) {
			throw new Error(`Missing value for --channel. Expected one of: ${UPDATE_CHANNELS.join(", ")}.`);
		}
		const value =
			arg === "--channel" ? args[++i] : arg.startsWith("--channel=") ? arg.slice("--channel=".length) : undefined;
		if (value === undefined) continue;
		if (!isUpdateChannel(value)) {
			throw new Error(`Invalid --channel "${value}". Expected one of: ${UPDATE_CHANNELS.join(", ")}.`);
		}
		channel = value;
	}

	return {
		force: args.includes("--force") || args.includes("-f"),
		check: args.includes("--check") || args.includes("-c"),
		...(channel ? { channel } : {}),
	};
}

async function getBunGlobalBinDir(): Promise<string | undefined> {
	if (!$which("bun")) return undefined;
	try {
		const result = await $`bun pm bin -g`.quiet().nothrow();
		if (result.exitCode !== 0) return undefined;
		const output = result.text().trim();
		return output.length > 0 ? output : undefined;
	} catch {
		return undefined;
	}
}

function normalizePathForComparison(filePath: string): string {
	const normalized = path.normalize(filePath);
	if (process.platform === "win32") return normalized.toLowerCase();
	return normalized;
}

function tryRealpath(p: string): string | undefined {
	try {
		return fs.realpathSync.native(p);
	} catch {
		return undefined;
	}
}

function isPathInDirectoryLexical(filePath: string, directoryPath: string): boolean {
	const normalizedPath = normalizePathForComparison(path.resolve(filePath));
	const normalizedDirectory = normalizePathForComparison(path.resolve(directoryPath));
	const relativePath = path.relative(normalizedDirectory, normalizedPath);
	return relativePath === "" || (!relativePath.startsWith("..") && !path.isAbsolute(relativePath));
}

function isPathInDirectory(filePath: string, directoryPath: string): boolean {
	if (isPathInDirectoryLexical(filePath, directoryPath)) return true;
	// Layer realpath resolution on top of the lexical guard. On Windows, ~/.bun
	// is a junction when Bun is installed via Scoop, so `bun pm bin -g` and the
	// PATH-resolved gjc path can refer to the same directory through different
	// strings. path.resolve does not traverse junctions/symlinks; realpath does.
	// Resolve the file's parent directory to tolerate the file itself not yet
	// existing (e.g. a fresh install path) while still catching link-traversed
	// equality once the directory exists.
	const fileDir = tryRealpath(path.dirname(path.resolve(filePath)));
	const dirReal = tryRealpath(path.resolve(directoryPath));
	if (!fileDir || !dirReal) return false;
	const resolvedFile = path.join(fileDir, path.basename(filePath));
	return isPathInDirectoryLexical(resolvedFile, dirReal);
}

export type PackageManagerTarget = { manager: "npm"; packageName: string };
type MigrationUpdateTarget = { method: "migrate"; path: string; previousPath?: string };
export type UpdateTarget =
	| { method: "bun" }
	| { method: "npm"; packageName: string }
	| { method: "binary"; path: string }
	| MigrationUpdateTarget;

type PathPlatform = NodeJS.Platform;
type PackageExists = (packageName: string, packageRoot: string) => boolean;

function pathApiForPlatform(platform: PathPlatform): typeof path.posix | typeof path.win32 {
	return platform === "win32" ? path.win32 : path.posix;
}

function defaultPackageExists(_packageName: string, packageRoot: string): boolean {
	return fs.existsSync(path.join(packageRoot, "package.json"));
}

function npmPackageRootForBinPath(binPath: string, packageName: string, platform: PathPlatform): string {
	const pathApi = pathApiForPlatform(platform);
	const segments = packageName.split("/");
	return pathApi.join(pathApi.dirname(binPath), "node_modules", ...segments);
}

function resolveNpmManagedTarget(
	ompPath: string,
	platform: PathPlatform = process.platform,
	packageExists: PackageExists = defaultPackageExists,
): PackageManagerTarget | undefined {
	if (platform !== "win32") return undefined;
	const pathApi = pathApiForPlatform(platform);
	const extension = pathApi.extname(ompPath).toLowerCase();
	if (extension !== ".cmd" && extension !== ".ps1") return undefined;
	const basename = pathApi.basename(ompPath, extension).toLowerCase();
	if (basename !== APP_NAME.toLowerCase()) return undefined;

	for (const packageName of NPM_MANAGED_PACKAGES) {
		const packageRoot = npmPackageRootForBinPath(ompPath, packageName, platform);
		if (packageExists(packageName, packageRoot)) return { manager: "npm", packageName };
	}
	return undefined;
}

/**
 * Detect a project-local package install: `<...>/node_modules/.bin/<name>` with
 * or without an executable extension.
 *
 * On Windows a dependency-installed CLI is a real `.exe` copied into
 * `node_modules/.bin`, so the `.cmd`/`.ps1` shim rules never match it and
 * `gjc update` used to treat it as a standalone binary and try to replace it
 * (#6842). That file belongs to the package manager and to the project's
 * dependency tree: replacing it breaks the lockfile contract and, on Windows,
 * fails on the file's ACL. The caller must redirect to the package manager
 * instead of downloading a replacement.
 */
function resolveProjectLocalPackageInstall(
	ompPath: string,
	platform: PathPlatform = process.platform,
): { packageRoot: string } | undefined {
	const pathApi = pathApiForPlatform(platform);
	const resolved = pathApi.normalize(ompPath);
	const binDir = pathApi.dirname(resolved);
	if (pathApi.basename(binDir).toLowerCase() !== ".bin") return undefined;
	if (pathApi.basename(pathApi.dirname(binDir)).toLowerCase() !== "node_modules") return undefined;
	const extension = pathApi.extname(resolved).toLowerCase();
	const basename = extension ? pathApi.basename(resolved, extension) : pathApi.basename(resolved);
	if (basename.toLowerCase() !== APP_NAME.toLowerCase()) return undefined;
	return { packageRoot: pathApi.dirname(binDir) };
}

export function resolveProjectLocalPackageInstallForTest(
	ompPath: string,
	platform: PathPlatform,
): { packageRoot: string } | undefined {
	return resolveProjectLocalPackageInstall(ompPath, platform);
}

function resolveUpdateMethod(ompPath: string, bunBinDir: string | undefined): "bun" | "npm" | "binary" {
	if (resolveNpmManagedTarget(ompPath)) return "npm";
	if (!bunBinDir) return "binary";
	return isPathInDirectory(ompPath, bunBinDir) ? "bun" : "binary";
}

export function resolveUpdateMethodForTest(ompPath: string, bunBinDir: string | undefined): "bun" | "npm" | "binary" {
	return resolveUpdateMethod(ompPath, bunBinDir);
}

export function resolveNpmManagedTargetForTest(
	ompPath: string,
	platform: PathPlatform,
	packageExists: PackageExists,
): PackageManagerTarget | undefined {
	return resolveNpmManagedTarget(ompPath, platform, packageExists);
}
function readPackageName(packageJsonPath: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
		if (typeof parsed !== "object" || parsed === null || !("name" in parsed)) return undefined;
		const name = (parsed as { name?: unknown }).name;
		return typeof name === "string" ? name : undefined;
	} catch {
		return undefined;
	}
}

function findGajaeCodeRepoRoot(startDir: string): string | undefined {
	let current = path.resolve(startDir);
	while (true) {
		if (
			fs.existsSync(path.join(current, ".git")) &&
			readPackageName(path.join(current, "package.json")) === "gajae-code"
		) {
			return current;
		}
		const parent = path.dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

function isProtectedSourcePath(filePath: string): boolean {
	const real = tryRealpath(filePath) ?? path.resolve(filePath);
	return findGajaeCodeRepoRoot(path.dirname(real)) !== undefined;
}

function fileStartsWithShebang(filePath: string): boolean {
	try {
		const fd = fs.openSync(filePath, "r");
		try {
			const buf = Buffer.alloc(2);
			const read = fs.readSync(fd, buf, 0, 2, 0);
			return read >= 2 && buf[0] === 0x23 && buf[1] === 0x21;
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return false;
	}
}

function isShimPath(filePath: string, bunBinDir: string | undefined): boolean {
	const extension = path.extname(filePath).toLowerCase();
	if (extension === ".cmd" || extension === ".ps1" || extension === ".bat" || extension === ".sh") return true;
	if (resolveNpmManagedTarget(filePath)) return true;
	if (bunBinDir && isPathInDirectory(filePath, bunBinDir)) return true;
	return fileStartsWithShebang(filePath);
}

export function defaultUserBinaryPath(
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
): string {
	const pathApi = pathApiForPlatform(platform);
	if (env.GJC_INSTALL_DIR && env.GJC_INSTALL_DIR.length > 0) {
		return pathApi.join(env.GJC_INSTALL_DIR, platform === "win32" ? "gjc.exe" : "gjc");
	}
	if (platform === "win32") {
		const base = env.LOCALAPPDATA || pathApi.join(env.USERPROFILE || os.homedir(), "AppData", "Local");
		return pathApi.join(base, "gjc", "gjc.exe");
	}
	return pathApi.join(env.HOME || os.homedir(), ".local", "bin", "gjc");
}

export function isProtectedSourcePathForTest(filePath: string): boolean {
	return isProtectedSourcePath(filePath);
}

export function isProtectedSourcePathForInstall(filePath: string): boolean {
	return isProtectedSourcePath(filePath);
}

export function defaultUserBinaryPathForTest(
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
): string {
	return defaultUserBinaryPath(platform, env);
}

async function resolveUpdateTarget(): Promise<UpdateTarget> {
	const bunBinDir = await getBunGlobalBinDir();
	const ompPath = resolveGjcPath();
	const userPath = defaultUserBinaryPath();

	if (ompPath && isProtectedSourcePath(ompPath)) {
		throw new Error(
			formatUnsupportedTargetMessage(
				`Refusing to overwrite source checkout or dev-link at ${ompPath}. Update that checkout's original workflow instead`,
			),
		);
	}

	const projectLocalInstall = ompPath ? resolveProjectLocalPackageInstall(ompPath) : undefined;
	if (ompPath && projectLocalInstall) {
		throw new Error(
			formatUnsupportedTargetMessage(
				`${APP_NAME} at ${ompPath} is installed by a package manager in this project's node_modules; update the dependency instead of replacing that file`,
			),
		);
	}

	if (ompPath && isShimPath(ompPath, bunBinDir)) {
		if (isProtectedSourcePath(userPath)) {
			throw new Error(formatUnsupportedTargetMessage(`Refusing to install over a source checkout at ${userPath}`));
		}
		if (path.resolve(userPath) === path.resolve(ompPath)) {
			throw new Error(
				formatUnsupportedTargetMessage(
					`Current install at ${ompPath} is a package-manager shim in the default binary directory. Set GJC_INSTALL_DIR to a different directory, or remove the shim and reinstall with the binary installer`,
				),
			);
		}
		return { method: "migrate", path: userPath, previousPath: ompPath };
	}

	if (ompPath) {
		return { method: "binary", path: ompPath };
	}

	if (isProtectedSourcePath(userPath)) {
		throw new Error(formatUnsupportedTargetMessage(`Refusing to install over a source checkout at ${userPath}`));
	}
	return { method: "migrate", path: userPath };
}

/** Lookup options for the GitHub release check. */
export interface LatestReleaseLookupOptions extends GithubReleaseLookupOptions {
	channel?: UpdateChannel;
	/** When true for stable releases, checks that the release has the binary asset for the current platform. */
	forBinaryUpdate?: boolean;
}

/**
 * Get the latest release info for a channel from GitHub releases.
 * Stable uses `/releases/latest`. Nightly uses the newest published prerelease.
 * When checking for binary assets (stable channel with forBinaryUpdate=true),
 * fetches multiple releases to find one with the binary for the current platform.
 */
async function getLatestRelease(options?: LatestReleaseLookupOptions): Promise<ReleaseInfo> {
	const channel = options?.channel ?? "stable";
	const skippedReleases: Array<{ tag: string; version: string }> = [];
	let requiredBinaryAsset = options?.requiredBinaryAsset;

	const releaseOptions: typeof options & {
		requiredBinaryAsset?: string;
		onSkippedRelease?: (tag: string, version: string) => void;
	} = {
		...options,
		channel,
		useAmbientToken: true,
	};

	// For stable releases when checking for binary updates, require the binary
	// asset to be present and try multiple releases until we find one that has it
	if (channel === "stable" && "forBinaryUpdate" in (options ?? {}) && options?.forBinaryUpdate) {
		const binaryName = getBinaryName();
		releaseOptions.requiredBinaryAsset = binaryName;
		requiredBinaryAsset = binaryName;
	}

	// When checking for binary assets, set up callback to track skipped releases
	// If a callback was already provided in options, we still need to track internally
	if (releaseOptions.requiredBinaryAsset) {
		const userCallback = releaseOptions.onSkippedRelease;
		releaseOptions.onSkippedRelease = (tag, version) => {
			skippedReleases.push({ tag, version });
			if (userCallback) {
				userCallback(tag, version);
			}
		};
	}

	const release = await fetchGithubChannelRelease(releaseOptions);
	if (!isSafeReleaseTag(release.tag)) {
		throw new Error(`Refusing unsafe GitHub release tag: ${release.tag}`);
	}

	const warnings = [...(release.warnings || [])];
	for (const skipped of skippedReleases) {
		warnings.push(`release ${skipped.tag} has no asset for ${requiredBinaryAsset} yet`);
	}

	return {
		tag: release.tag,
		version: release.version || versionFromTag(release.tag),
		registry: `https://github.com/${RELEASE_REPO}`,
		warnings,
	};
}

export function getLatestReleaseForTest(options: LatestReleaseLookupOptions): Promise<ReleaseInfo> {
	return getLatestRelease(options);
}

/**
 * Compare semver versions (including nightly prereleases). Returns:
 * - negative if a < b
 * - 0 if a == b
 * - positive if a > b
 */
function compareVersions(a: string, b: string): number {
	return Bun.semver.order(a, b);
}

export function compareVersionsForTest(a: string, b: string): number {
	return compareVersions(a, b);
}

/**
 * Get the appropriate binary name for this platform.
 */
export function getBinaryNameForPlatform(
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): string {
	let os: string;
	switch (platform) {
		case "linux":
			os = "linux";
			break;
		case "darwin":
			os = "darwin";
			break;
		case "win32":
			os = "windows";
			break;
		default:
			throw new Error(formatUnsupportedTargetMessage(`Unsupported platform: ${platform}`));
	}

	let archName: string;
	switch (arch) {
		case "x64":
			archName = "x64";
			break;
		case "arm64":
			archName = "arm64";
			break;
		default:
			throw new Error(formatUnsupportedTargetMessage(`Unsupported architecture: ${arch}`));
	}

	if (os === "windows") {
		if (archName !== "x64") {
			throw new Error(formatUnsupportedTargetMessage(`Unsupported architecture: ${arch}`));
		}
		return `${APP_NAME}-${os}-${archName}.exe`;
	}
	return `${APP_NAME}-${os}-${archName}`;
}
const getBinaryName = getBinaryNameForPlatform;

/**
 * Resolve the running GJC image. Compiled binaries update themselves via
 * execPath (realpath when available), not whichever `gjc` is first on PATH.
 */
function resolveRunningImagePath(execPath: string): string {
	try {
		return fs.realpathSync(execPath);
	} catch {
		return path.resolve(execPath);
	}
}

function resolveGjcPath(): string | undefined {
	if (isCompiledBinary()) return resolveRunningImagePath(process.execPath);
	return $which(APP_NAME) ?? undefined;
}

export function resolveGjcPathForTest(options: {
	compiled: boolean;
	execPath: string;
	whichPath: string | undefined;
}): string | undefined {
	if (options.compiled) return resolveRunningImagePath(options.execPath);
	return options.whichPath;
}

/**
 * Parse the version reported by `gjc --version` ("gjc/X.Y.Z" or a nightly prerelease variant).
 */
function parseReportedVersion(output: string): string | undefined {
	// Output format: "gjc/X.Y.Z" (stable) or "gjc/X.Y.Z-nightly.<ts>.<run>.g<sha>" (nightly prerelease)
	const match = output.trim().match(/\/(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)/);
	return match?.[1];
}

export function parseReportedVersionForTest(output: string): string | undefined {
	return parseReportedVersion(output);
}

const VERIFICATION_OUTPUT_MAX_LENGTH = 512;
const ANSI_ESCAPE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/gu;
const UNSAFE_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu;

function sanitizeVerificationOutput(...streams: Array<string | undefined>): string | undefined {
	const output = streams
		.map(stream => stream?.replace(ANSI_ESCAPE, "").replace(UNSAFE_CONTROL, " ").replace(/\s+/g, " ").trim() ?? "")
		.filter(Boolean)
		.filter((stream, index, all) => all.indexOf(stream) === index)
		.join(" ");
	if (!output) return undefined;
	const redacted = redactCrashSecrets(output);
	if (redacted.length <= VERIFICATION_OUTPUT_MAX_LENGTH) return redacted;
	return `${redacted.slice(0, VERIFICATION_OUTPUT_MAX_LENGTH - 3)}...`;
}

export function sanitizeVerificationOutputForTest(
	stderr: string | undefined,
	stdout: string | undefined,
): string | undefined {
	return sanitizeVerificationOutput(stderr, stdout);
}

interface InstalledVersionCommandResult {
	exitCode: number | null;
	stdout: string;
	stderr: string;
}

type InstalledVersionCommandRunner = (runtimePath: string) => Promise<InstalledVersionCommandResult>;

async function verifyInstalledVersionWith(
	expectedVersion: string,
	runtimePath: string | undefined,
	runVersion: InstalledVersionCommandRunner,
): Promise<InstalledVersionVerification> {
	if (!runtimePath) return { ok: false };
	try {
		const result = await runVersion(runtimePath);
		if (result.exitCode !== 0) {
			return {
				ok: false,
				path: runtimePath,
				versionOutput: sanitizeVerificationOutput(result.stderr, result.stdout),
			};
		}
		const actual = parseReportedVersion(result.stdout);
		return { ok: actual === expectedVersion, actual, path: runtimePath };
	} catch (error) {
		return {
			ok: false,
			path: runtimePath,
			versionOutput: sanitizeVerificationOutput(error instanceof Error ? error.message : String(error)),
		};
	}
}

export async function verifyInstalledVersionForTest(options: {
	expectedVersion: string;
	runtimePath: string | undefined;
	runVersion: InstalledVersionCommandRunner;
}): Promise<InstalledVersionVerification> {
	return await verifyInstalledVersionWith(options.expectedVersion, options.runtimePath, options.runVersion);
}

/**
 * Run the resolved gjc binary and check if it reports the expected version.
 */
async function verifyInstalledVersion(
	expectedVersion: string,
	runtimePath: string | undefined = resolveGjcPath(),
): Promise<InstalledVersionVerification> {
	return await verifyInstalledVersionWith(expectedVersion, runtimePath, async resolvedPath => {
		const result = await $`${resolvedPath} --version`.quiet().nothrow();
		return {
			exitCode: result.exitCode,
			stdout: result.stdout.toString(),
			stderr: result.stderr.toString(),
		};
	});
}

async function verifyInstalledRuntime(
	expectedVersion: string,
	runtimePath?: string,
): Promise<InstalledVersionVerification> {
	const versionResult = await verifyInstalledVersion(expectedVersion, runtimePath ?? resolveGjcPath());
	if (!versionResult.ok || !versionResult.path) {
		return versionResult;
	}
	try {
		const smokeResult = await $`${versionResult.path} --smoke-test`.quiet().nothrow();
		if (smokeResult.exitCode === 0) {
			return versionResult;
		}
		return {
			...versionResult,
			ok: false,
			smokeTestFailed: true,
			smokeTestOutput: smokeResult.text().trim(),
		};
	} catch (error) {
		return {
			...versionResult,
			ok: false,
			smokeTestFailed: true,
			smokeTestOutput: error instanceof Error ? error.message : String(error),
		};
	}
}

interface MigrationTargetVerificationOptions {
	runtimePath: string;
	verifyChecksum: () => Promise<void>;
	verifyRuntime: () => Promise<InstalledVersionVerification>;
}

interface MigrationChecksumOptions {
	tag: string;
	assetName: string;
	filePath: string;
}

type MigrationChecksumVerifier = (options: MigrationChecksumOptions) => Promise<unknown>;

async function verifyMigrationTargetWith(
	options: MigrationTargetVerificationOptions,
): Promise<InstalledVersionVerification> {
	try {
		await options.verifyChecksum();
	} catch {
		return { ok: false, path: options.runtimePath };
	}
	return await options.verifyRuntime();
}

async function verifyMigrationTarget(
	release: Pick<ReleaseInfo, "tag" | "version">,
	runtimePath: string,
	verifyChecksum: MigrationChecksumVerifier = verifyDownloadedBinaryChecksum,
	verifyRuntime: (
		expectedVersion: string,
		runtimePath: string,
	) => Promise<InstalledVersionVerification> = verifyInstalledRuntime,
): Promise<InstalledVersionVerification> {
	return await verifyMigrationTargetWith({
		runtimePath,
		verifyChecksum: async () => {
			await verifyChecksum({
				tag: release.tag,
				assetName: getBinaryName(),
				filePath: runtimePath,
			});
		},
		verifyRuntime: async () => await verifyRuntime(release.version, runtimePath),
	});
}

export async function verifyMigrationTargetForTest(
	options: MigrationTargetVerificationOptions,
): Promise<InstalledVersionVerification> {
	return await verifyMigrationTargetWith(options);
}

export async function verifyMigrationTargetAdapterForTest(options: {
	release: Pick<ReleaseInfo, "tag" | "version">;
	runtimePath: string;
	verifyChecksum: MigrationChecksumVerifier;
	verifyRuntime: (expectedVersion: string, runtimePath: string) => Promise<InstalledVersionVerification>;
}): Promise<InstalledVersionVerification> {
	return await verifyMigrationTarget(
		options.release,
		options.runtimePath,
		options.verifyChecksum,
		options.verifyRuntime,
	);
}

function printRestartGuidance(): void {
	console.log(chalk.dim(`Restart ${APP_NAME} to use the new version`));
}

function printVerifiedVersion(expectedVersion: string): void {
	console.log(chalk.green(`\n${theme.status.success} Updated to ${expectedVersion}`));
}

function printSuccessfulVerification(expectedVersion: string): void {
	printVerifiedVersion(expectedVersion);
	printRestartGuidance();
}

function formatBinaryInstallInstruction(platform: NodeJS.Platform = process.platform): string {
	if (platform === "win32") {
		return `For a supported binary install, reinstall with PowerShell: irm https://raw.githubusercontent.com/${RELEASE_REPO}/main/scripts/install.ps1 | iex`;
	}
	return `For a supported binary install, reinstall with: curl -fsSL https://raw.githubusercontent.com/${RELEASE_REPO}/main/scripts/install.sh | sh`;
}

function formatManualUpdateInstructions(platform: NodeJS.Platform = process.platform): string {
	return [
		formatBinaryInstallInstruction(platform),
		`Source checkouts and dev-links must be updated through that checkout; they are never overwritten by ${APP_NAME} update.`,
		`Bun is only required for source development/build. Ordinary installs and updates do not use Bun or npm.`,
	].join("\n");
}

function formatUnsupportedTargetMessage(reason: string, platform: NodeJS.Platform = process.platform): string {
	return `${reason}.\n${formatManualUpdateInstructions(platform)}`;
}

function buildReleaseBinaryUrl(
	version: string,
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): string {
	const binaryName = getBinaryName(platform, arch);
	const tag = `v${version}`;
	return `https://github.com/${RELEASE_REPO}/releases/download/${tag}/${binaryName}`;
}

function formatBinaryDownloadFailureMessage(
	binaryName: string,
	url: string,
	status: string | number,
	platform: NodeJS.Platform = process.platform,
	registryNote?: string,
): string {
	const note = registryNote ? `\n${registryNote}` : "";
	return `Download failed for ${binaryName} from ${url}: ${status}.${note}\n${formatManualUpdateInstructions(platform)}`;
}

export function formatBinaryDownloadFailureMessageForTest(
	binaryName: string,
	url: string,
	status: string | number,
	platform: NodeJS.Platform = process.platform,
	registryNote?: string,
): string {
	return formatBinaryDownloadFailureMessage(binaryName, url, status, platform, registryNote);
}

export function buildReleaseBinaryUrlForTest(
	version: string,
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): string {
	return buildReleaseBinaryUrl(version, platform, arch);
}

export function formatManualUpdateInstructionsForTest(platform: NodeJS.Platform = process.platform): string {
	return formatManualUpdateInstructions(platform);
}

function normalizeVerificationOutput(output: string | undefined): string {
	return output?.replace(/\s+/g, " ").trim() ?? "";
}

function formatVerificationFailure(result: InstalledVersionVerification, expectedVersion: string): string {
	if (result.smokeTestFailed) {
		const output = normalizeVerificationOutput(result.smokeTestOutput);
		const outputSuffix = output ? `: ${output}` : "";
		const pathSuffix = result.path ? ` at ${result.path}` : "";
		return `${APP_NAME}${pathSuffix} reports ${result.actual ?? expectedVersion}, but --smoke-test failed${outputSuffix}. Close running ${APP_NAME} sessions and reinstall to repair a stale or partial update.`;
	}
	if (result.actual) {
		return `${APP_NAME} at ${result.path} still reports ${result.actual} (expected ${expectedVersion})`;
	}
	const outputSuffix = result.versionOutput ? `: ${result.versionOutput}` : "";
	return `could not verify updated version${result.path ? ` at ${result.path}` : ""}${outputSuffix}`;
}

class InstallationVerificationError extends Error {
	readonly rollbackMessage: string;

	constructor(result: InstalledVersionVerification, expectedVersion: string) {
		super(formatVerificationFailure(result, expectedVersion));
		this.rollbackMessage = result.smokeTestFailed
			? "installed runtime smoke-test failed"
			: "installed runtime version verification failed";
	}
}

export class InstallationRollbackAclPresentError extends InstallationAclPresentError {}

export function formatVerificationFailureForTest(
	result: InstalledVersionVerification,
	expectedVersion: string,
): string {
	return formatVerificationFailure(result, expectedVersion);
}

export async function recoverWindowsUpdateJournal(journalPath: string): Promise<void> {
	try {
		await fs.promises.lstat(journalPath);
	} catch (error) {
		if (isEnoent(error)) return;
		throw error;
	}
	throw new Error("legacy_update_journal_requires_manual_review");
}

async function removeExactStagingFile(filePath: string, identity: FileIdentity): Promise<void> {
	const quarantineName = `.${path.basename(filePath)}.cleanup.${randomUUID()}`;
	const removed = exactUnlink(filePath, toNativeIdentity(identity, quarantineName));
	let pathStillExists = false;
	let snapshotFailure: string | undefined;
	try {
		pathStillExists = (await snapshotRegularFile(filePath)) !== undefined;
	} catch (error) {
		snapshotFailure = error instanceof Error ? error.message : String(error);
	}
	const recoveryPaths = [
		removed.detachedPath ? `detached=${removed.detachedPath}` : undefined,
		removed.retainedPlaceholderPath ? `placeholder=${removed.retainedPlaceholderPath}` : undefined,
		removed.retainedUnknownPath ? `unknown=${removed.retainedUnknownPath}` : undefined,
		removed.retainedSuccessorPath ? `successor=${removed.retainedSuccessorPath}` : undefined,
	].filter((value): value is string => value !== undefined);
	if (
		(!removed.ok && removed.code !== "not_found") ||
		pathStillExists ||
		snapshotFailure !== undefined ||
		recoveryPaths.length > 0
	) {
		const reason =
			removed.code ?? (pathStillExists ? "path_still_exists" : snapshotFailure ? "snapshot_failed" : "unverified");
		const details = [
			`path=${filePath}`,
			...recoveryPaths,
			...(snapshotFailure !== undefined ? [`snapshot=${snapshotFailure}`] : []),
		].join("|");
		throw new Error(`activation_retry_staging_cleanup_failed:${reason}:${details}`);
	}
}

async function tryRemoveExactStagingFile(filePath: string, identity: FileIdentity): Promise<string | undefined> {
	try {
		await removeExactStagingFile(filePath, identity);
		return undefined;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

async function repointActivationRecordToRetryCandidate(
	record: ActivationRecordV1,
	recordIdentity: FileIdentity,
	candidatePath: string,
): Promise<FileIdentity> {
	try {
		return await updateActivationRecordFile(record, recordIdentity);
	} catch (error) {
		throw new ActivationRetryCandidateRepointError(candidatePath, error);
	}
}

function activationRecordMatchesCandidate(
	record: ActivationRecordV1,
	options: BinaryReplacementOptions,
	staged: { readonly identity: FileIdentity } | undefined,
): boolean {
	const digest = options.candidate?.sha256.toLowerCase() ?? staged?.identity.sha256;
	return (
		(digest === undefined || record.candidate.digest === digest) &&
		record.candidate.version === options.expectedVersion &&
		(!options.candidate ||
			(record.candidate.ref === options.candidate.ref && record.candidate.channel === options.candidate.channel))
	);
}

/**
 * True only for a `staged`/`pending_activation` record whose live target is
 * still byte- and identity-exact to the recorded baseline (or still absent for
 * a fresh install), so no promotion ever reached the installed binary.
 */
function isSupersedablePrePromotionRecord(
	record: ActivationRecordV1,
	targetPath: string,
	current: { readonly identity: FileIdentity } | undefined,
): boolean {
	if (record.phase !== "staged" && record.phase !== "pending_activation") return false;
	if (path.resolve(record.targetPath) !== targetPath) return false;
	if (!record.baseline.exists) return current === undefined;
	return (
		current !== undefined &&
		record.targetIdentity !== undefined &&
		sameFileIdentity(record.targetIdentity, current.identity) &&
		current.identity.sha256 === record.baseline.digest
	);
}

/**
 * True for a `staged`/`pending_activation` record whose live target no longer
 * matches its baseline even though the transaction never started its promotion:
 * the target was replaced outside this transaction, e.g. by the installer
 * reinstall recommended after a failed self-update.
 *
 * A retained replacement occupies `backupName` before it mutates the target or
 * the stage (Windows: retire-rename of the old target; POSIX: hardlink pin of
 * the candidate, then exchange), so an intact recorded stage with nothing at
 * `backupName` proves no promotion step ran.
 */
async function isExternallyReplacedPrePromotionRecord(
	record: ActivationRecordV1,
	targetPath: string,
	current: { readonly identity: FileIdentity } | undefined,
): Promise<boolean> {
	if (record.phase !== "staged" && record.phase !== "pending_activation") return false;
	if (path.resolve(record.targetPath) !== targetPath) return false;
	if (!record.baseline.exists || !record.targetIdentity || !record.stagingIdentity || !current) return false;
	if (sameFileIdentity(record.targetIdentity, current.identity)) return false;
	const stage = await snapshotRegularFile(record.stagingPath);
	if (
		!stage ||
		!sameFileIdentity(record.stagingIdentity, stage.identity) ||
		stage.identity.sha256 !== record.candidate.digest
	)
		return false;
	try {
		await fs.promises.lstat(path.join(path.dirname(targetPath), record.backupName));
		return false;
	} catch (error) {
		return isEnoent(error);
	}
}

/**
 * Atomically replace the installed binary and roll back if version verification fails.
 */
export async function replaceBinaryForUpdate(options: BinaryReplacementOptions): Promise<InstalledVersionVerification> {
	const targetPath = path.resolve(options.targetPath);
	const parentPath = path.dirname(targetPath);
	if (
		path.dirname(path.resolve(options.tempPath)) !== parentPath ||
		path.dirname(path.resolve(options.backupPath)) !== parentPath
	)
		throw new Error("installation_staging_parent_mismatch");
	await recoverWindowsUpdateJournal(`${targetPath}.update-journal`);
	const parent = await snapshotDirectory(parentPath);
	const current = await snapshotRegularFile(targetPath);
	if (
		!sameDirectoryIdentity(options.originalParent, parent) ||
		(options.originalTarget
			? !current || !sameFileIdentity(options.originalTarget, current.identity)
			: current !== undefined)
	)
		throw new Error("installation_original_target_changed");
	const existing = await readActivationRecord(targetPath);
	if (existing.status === "malformed" || existing.status === "foreign") throw new Error("activation_record_untrusted");
	// A pre-promotion record for a different candidate never mutated the install:
	// its live target is still the recorded baseline. Pinning it would refuse every
	// later release with activation_transaction_requires_reconciliation (#6096), so
	// let a fresh transaction supersede it. A record whose target was replaced from
	// outside before any promotion step is equally inert. Anything past promotion
	// stays pinned.
	const supersedable =
		existing.status === "valid" &&
		((!activationRecordMatchesCandidate(existing.record, options, undefined) &&
			isSupersedablePrePromotionRecord(existing.record, targetPath, current)) ||
			(await isExternallyReplacedPrePromotionRecord(existing.record, targetPath, current)));
	const resumePinned =
		existing.status === "valid" &&
		!supersedable &&
		existing.record.phase !== "verified" &&
		existing.record.phase !== "rolled_back" &&
		options.candidate !== undefined;
	const staged = resumePinned ? undefined : await snapshotRegularFile(options.tempPath);
	if (!resumePinned) {
		if (
			!staged ||
			staged.identity.parentDev !== options.originalParent.dev ||
			staged.identity.parentIno !== options.originalParent.ino
		)
			throw new Error("installation_staging_unavailable");
		if (options.candidate && options.candidate.sha256.toLowerCase() !== staged.identity.sha256)
			throw new Error("candidate_digest_mismatch");
		await (options.verifyStagedVersion ?? (async (file, version) => smokeTestPinnedCandidate({ version }, file)))(
			options.tempPath,
			options.expectedVersion,
		);
		const stagedAfter = await snapshotRegularFile(options.tempPath);
		if (!stagedAfter || !sameFileIdentity(staged.identity, stagedAfter.identity))
			throw new Error("installation_candidate_changed");
	}
	let record: ActivationRecordV1;
	let recordIdentity: FileIdentity;
	let redundantStage: { readonly path: string; readonly identity: FileIdentity } | undefined;
	if (
		existing.status === "valid" &&
		!supersedable &&
		existing.record.phase !== "verified" &&
		existing.record.phase !== "rolled_back"
	) {
		if (!activationRecordMatchesCandidate(existing.record, options, staged))
			throw new Error("activation_transaction_requires_reconciliation");
		const currentStagingPath = path.resolve(options.tempPath);
		const recordedStagingPath = path.resolve(existing.record.stagingPath);
		if (currentStagingPath !== recordedStagingPath) {
			const retryCandidate = staged ?? (await snapshotRegularFile(currentStagingPath));
			if (retryCandidate && retryCandidate.identity.sha256 !== existing.record.candidate.digest)
				throw new Error("activation_retry_candidate_digest_mismatch");
			const activationNeedsStagedCandidate =
				existing.record.phase === "staged" || existing.record.phase === "pending_activation";
			const recordedStage = activationNeedsStagedCandidate
				? await snapshotRegularFile(recordedStagingPath)
				: undefined;
			const recordedStageIsValid =
				recordedStage &&
				existing.record.stagingIdentity &&
				sameFileIdentity(existing.record.stagingIdentity, recordedStage.identity) &&
				recordedStage.identity.sha256 === existing.record.candidate.digest;
			if (activationNeedsStagedCandidate && !recordedStageIsValid) {
				if (!retryCandidate) throw new Error("activation_retry_candidate_missing");
				record = {
					...existing.record,
					stagingPath: currentStagingPath,
					stagingIdentity: retryCandidate.identity,
				};
				recordIdentity = await repointActivationRecordToRetryCandidate(
					record,
					existing.identity,
					currentStagingPath,
				);
			} else {
				if (retryCandidate) redundantStage = { path: currentStagingPath, identity: retryCandidate.identity };
				record = existing.record;
				recordIdentity = existing.identity;
			}
		} else {
			record = existing.record;
			recordIdentity = existing.identity;
		}
	} else {
		if (!staged) throw new Error("installation_staging_unavailable");
		record = {
			...buildActivationRecord({
				targetPath,
				targetIdentity: options.originalTarget,
				originalTargetAbsent: options.originalTarget === undefined,
				parentIdentity: options.originalParent,
				baselineDigest: options.originalTarget?.sha256,
				baselineVersion: VERSION,
				stagingPath: path.resolve(options.tempPath),
				stagingIdentity: staged.identity,
				candidate: {
					digest: staged.identity.sha256,
					version: options.expectedVersion,
					ref: options.candidate?.ref ?? `v${options.expectedVersion}`,
					channel: options.candidate?.channel,
					os: process.platform,
					arch: process.arch,
				},
			}),
			backupName: path.basename(options.backupPath),
		};
		recordIdentity =
			existing.status === "valid"
				? await updateActivationRecordFile(record, existing.identity)
				: await createActivationRecordFile(record);
	}
	const promoted = await reconcileActivationRecord(targetPath, {
		allowPromotion: true,
		expectedRecordIdentity: recordIdentity,
	});
	if (promoted.reason === "candidate_changed" && redundantStage) {
		logger.warn("Activation staging path changed during reconciliation; leaving it untouched", {
			changedStagingPath: record.stagingPath,
			retryCandidatePath: redundantStage.path,
		});
		await repointActivationRecordToRetryCandidate(
			{
				...record,
				phase: "pending_activation",
				stagingPath: redundantStage.path,
				stagingIdentity: redundantStage.identity,
			},
			recordIdentity,
			redundantStage.path,
		);
		throw new Error("installation_pending_activation");
	}
	if (promoted.status === "pending_activation") {
		if (promoted.reason === "candidate_missing" && redundantStage) {
			await repointActivationRecordToRetryCandidate(
				{
					...record,
					phase: "pending_activation",
					stagingPath: redundantStage.path,
					stagingIdentity: redundantStage.identity,
				},
				recordIdentity,
				redundantStage.path,
			);
		} else {
			const stagingCleanupWarning = redundantStage
				? await tryRemoveExactStagingFile(redundantStage.path, redundantStage.identity)
				: undefined;
			if (stagingCleanupWarning)
				logger.warn("Update staging cleanup failed while activation is pending", {
					warning: stagingCleanupWarning,
				});
		}
		throw new Error("installation_pending_activation");
	}
	if (
		(promoted.status !== "reconciled" &&
			promoted.status !== "applied_unverified" &&
			promoted.status !== "verified") ||
		!promoted.record ||
		!promoted.recordIdentity
	) {
		const stagingCleanupWarning = redundantStage
			? await tryRemoveExactStagingFile(redundantStage.path, redundantStage.identity)
			: undefined;
		if (promoted.reason === "access_denied")
			throw new InstallationAccessDeniedError(targetPath, promoted.windowsErrorCode, stagingCleanupWarning, {
				detachedPath: promoted.detachedPath,
				retainedSuccessorPath: promoted.retainedSuccessorPath,
				retainedPlaceholderPath: promoted.retainedPlaceholderPath,
				retainedUnknownPath: promoted.retainedUnknownPath,
			});
		if (stagingCleanupWarning)
			logger.warn("Update staging cleanup failed after activation reconciliation failed", {
				reason: promoted.reason ?? promoted.status,
				warning: stagingCleanupWarning,
			});
		if (promoted.reason === "acl_present")
			throw new InstallationAclPresentError(targetPath, record.stagingPath, promoted);
		throw new Error(promoted.reason ?? "installation_publication_unverified");
	}
	record = promoted.record;
	recordIdentity = promoted.recordIdentity;
	const cleanupWarnings: string[] = [];
	try {
		let verification = await options.verifyInstalledVersion(options.expectedVersion);
		if (!verification.ok) throw new InstallationVerificationError(verification, options.expectedVersion);
		const after = await snapshotRegularFile(targetPath);
		if (!after || !record.targetIdentity || !sameFileIdentity(record.targetIdentity, after.identity))
			throw new Error("installation_postcheck_identity_changed");
		if (redundantStage) {
			const cleanupWarning = await tryRemoveExactStagingFile(redundantStage.path, redundantStage.identity);
			if (cleanupWarning) {
				cleanupWarnings.push(cleanupWarning);
				verification = { ...verification, cleanupWarning };
			}
		}
		await updateActivationRecordFile({ ...record, phase: "verified" }, recordIdentity);
		return verification;
	} catch (primary) {
		const rollbackCleanupWarning = redundantStage
			? await tryRemoveExactStagingFile(redundantStage.path, redundantStage.identity)
			: undefined;
		if (rollbackCleanupWarning) cleanupWarnings.push(rollbackCleanupWarning);
		if (cleanupWarnings.length > 0)
			logger.warn("Update staging cleanup failed before activation rollback", {
				warning: cleanupWarnings.join("\n"),
			});
		try {
			const after = await snapshotRegularFile(targetPath);
			if (!after || !record.targetIdentity || !sameFileIdentity(record.targetIdentity, after.identity))
				throw new Error("rollback_conflict_target_changed");
			recordIdentity = await updateActivationRecordFile({ ...record, phase: "uncertain" }, recordIdentity);
			const failedName = `.gjc-update-failed-${record.transactionId}`;
			if (record.baseline.exists) {
				const backupPath = path.join(parentPath, record.backupName);
				const backup = await snapshotRegularFile(backupPath);
				if (!backup || !record.backupIdentity || !sameFileIdentity(record.backupIdentity, backup.identity))
					throw new Error("rollback_backup_changed");
				const restored = exactReplaceRetained(
					backupPath,
					targetPath,
					failedName,
					toNativeIdentity(record.backupIdentity),
					toNativeIdentity(record.targetIdentity),
				);
				if (!restored.ok && restored.code === "acl_present")
					throw new InstallationRollbackAclPresentError(targetPath, backupPath, restored, false);
				const observed = await snapshotRegularFile(targetPath);
				if (!restored.ok || !observed || !sameFileIdentity(record.backupIdentity, observed.identity))
					throw new Error("rollback_unverified");
				await updateActivationRecordFile(
					{ ...record, targetIdentity: observed.identity, phase: "rolled_back" },
					recordIdentity,
				);
			} else {
				const removed = exactUnlink(targetPath, {
					...toNativeIdentity(record.targetIdentity, failedName),
					detachOnly: true,
				});
				const absent = await snapshotRegularFile(targetPath);
				if ((!removed.ok && removed.code !== "cleanup_pending") || absent !== undefined)
					throw new Error("rollback_unverified");
				await updateActivationRecordFile(
					{ ...record, targetIdentity: undefined, phase: "rolled_back" },
					recordIdentity,
				);
			}
		} catch (rollback) {
			throw new AggregateError([primary, rollback], "installation_rollback_unverified");
		}
		throw primary;
	}
}

function describeAclFailure(error: InstallationAclPresentError): string {
	const value = (input: string) => {
		const redacted = redactCrashSecrets(input);
		return `${JSON.stringify(redacted.slice(0, 512))}${redacted.length > 512 ? " [truncated]" : ""}`;
	};
	const { aclFailurePrincipal, aclFailureInherited, aclFailureSide } = error.detail;
	const side = aclFailureSide === "source" || aclFailureSide === "destination" ? aclFailureSide : "unknown";
	const inheritance =
		aclFailureInherited === true ? "inherited" : aclFailureInherited === false ? "explicit" : "unknown";
	return `acl_present (${inheritance}, ${side}, principal ${aclFailurePrincipal ? value(aclFailurePrincipal) : "unknown"}, source ${value(error.sourcePath)}, destination ${value(error.targetPath)})`;
}

export function formatInstallationRollbackAclError(error: unknown): string | undefined {
	if (!(error instanceof AggregateError) || error.message !== "installation_rollback_unverified") return undefined;
	const [primary, rollback] = error.errors;
	if (!(rollback instanceof InstallationRollbackAclPresentError)) return undefined;
	const primaryMessage =
		primary instanceof InstallationAclPresentError
			? describeAclFailure(primary)
			: primary instanceof InstallationVerificationError
				? primary.rollbackMessage
				: primary instanceof Error && primary.message === "installation_postcheck_identity_changed"
					? "installed target identity changed after verification"
					: "unclassified installation failure";
	return `${error}: Inspect the uncertain activation before retrying. Primary failure: ${primaryMessage}; rollback binary restore failed: ${describeAclFailure(rollback)}`;
}

function formatPackageManagerInstallFailure(
	managerName: string,
	result: PackageManagerUpdateResult,
	verification: InstalledVersionVerification,
	expectedVersion: string,
): string {
	const output = normalizeVerificationOutput(result.text());
	const outputSuffix = output ? `: ${output}` : "";
	return `${managerName} install failed with exit code ${result.exitCode ?? "unknown"}${outputSuffix}. ${formatVerificationFailure(verification, expectedVersion)}`;
}

function formatPackageManagerVerificationFailure(
	managerName: string,
	verification: InstalledVersionVerification,
	expectedVersion: string,
): string {
	return `${managerName} install exited successfully, but the selected ${APP_NAME} runtime failed verification: ${formatVerificationFailure(verification, expectedVersion)}`;
}

export async function runPackageManagerUpdateForTest(
	options: PackageManagerUpdateOptions,
): Promise<InstalledVersionVerification> {
	return updateViaPackageManager(options);
}

async function updateViaPackageManager(options: PackageManagerUpdateOptions): Promise<InstalledVersionVerification> {
	const result = await options.runInstall(options.expectedVersion);
	if (result.exitCode === 0) {
		const verification = await options.verifyInstalledRuntime(options.expectedVersion);
		if (!verification.ok) {
			throw new Error(
				formatPackageManagerVerificationFailure(options.managerName, verification, options.expectedVersion),
			);
		}
		printSuccessfulVerification(options.expectedVersion);
		return verification;
	}

	const verification = await options.verifyInstalledRuntime(options.expectedVersion);
	if (verification.ok) {
		console.warn(
			chalk.yellow(
				`${options.managerName} exited with ${result.exitCode ?? "unknown"}, but ${APP_NAME} now verifies as ${options.expectedVersion}. Treating the update as installed.`,
			),
		);
		(options.printRecoveredVerification ?? printSuccessfulVerification)(options.expectedVersion);
		return verification;
	}

	throw new Error(
		formatPackageManagerInstallFailure(options.managerName, result, verification, options.expectedVersion),
	);
}

/**
 * Flush a freshly written file's data to stable storage.
 *
 * Critical on network filesystems (e.g. NFS home directories): `pipeline`
 * resolving does not guarantee the downloaded bytes are durable on the
 * server, so the post-install `gjc --version` check can exec a binary whose
 * pages are not yet consistent. The child then faults, the version check
 * fails, and the update is rolled back with "could not verify updated
 * version" even though the download itself succeeded. Explicitly fsyncing
 * before the rename/exec avoids the race.
 */
async function fsyncFile(filePath: string): Promise<void> {
	const handle = await fs.promises.open(filePath, "r+");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

export async function fsyncFileForTest(filePath: string): Promise<void> {
	return fsyncFile(filePath);
}

/**
 * Download a release binary to a temp path, throwing a friendly error when the
 * release asset cannot be fetched.
 */
async function downloadBinaryTo(
	url: string,
	tempPath: string,
	binaryName: string,
	registryNote?: string,
	expectedVersion?: string,
): Promise<void> {
	const response = await fetch(url, { redirect: "follow" });
	if (!response.ok || !response.body)
		throw new Error(
			formatBinaryDownloadFailureMessage(
				binaryName,
				url,
				response.statusText || response.status,
				process.platform,
				registryNote,
			),
		);
	const limit = 512 * 1024 * 1024;
	const declared = response.headers.get("content-length");
	if (declared && /^\d+$/.test(declared) && Number(declared) > limit) {
		await response.body.cancel();
		throw new Error("candidate_size_limit");
	}
	const handle = await fs.promises.open(
		tempPath,
		fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
		0o600,
	);
	const reader = response.body.getReader();
	try {
		let size = 0;
		for (;;) {
			const next = await reader.read();
			if (next.done) break;
			size += next.value.byteLength;
			if (size > limit) {
				await reader.cancel();
				throw new Error("candidate_size_limit");
			}
			await handle.writeFile(next.value);
		}
		if (size === 0) throw new Error("candidate_empty");
		await handle.sync();
		const beforeVerification = await handle.stat({ bigint: true });
		if (expectedVersion)
			await verifyDownloadedBinaryChecksum({
				tag: expectedVersion.startsWith("v") ? expectedVersion : `v${expectedVersion}`,
				assetName: binaryName,
				filePath: tempPath,
			});
		const current = await fs.promises.lstat(tempPath, { bigint: true });
		if (
			!current.isFile() ||
			current.isSymbolicLink() ||
			current.dev !== beforeVerification.dev ||
			current.ino !== beforeVerification.ino ||
			current.size !== beforeVerification.size ||
			current.mtimeNs !== beforeVerification.mtimeNs
		)
			throw new Error("candidate_changed_during_verification");
		await handle.chmod(0o755);
		await handle.sync();
	} finally {
		reader.releaseLock();
		await handle.close();
	}
}

/** Production adapter used by doctor restore: official release origin, checksum manifest, and runtime smoke. */
export async function fetchAndVerifyOfficialPinnedCandidate(
	candidate: { ref: string; version: string; os: NodeJS.Platform; arch: string; sha256: string },
	stagingPath: string,
): Promise<void> {
	if (candidate.os !== process.platform || candidate.arch !== process.arch)
		throw new Error("candidate_platform_or_arch_mismatch");
	const expectedTag = candidate.ref.startsWith("v") ? candidate.ref : `v${candidate.ref}`;
	const expectedVersion = versionFromTag(expectedTag);
	if (expectedVersion !== candidate.version) throw new Error("candidate_ref_version_mismatch");
	await downloadBinaryTo(
		buildReleaseBinaryUrl(candidate.version, candidate.os, candidate.arch),
		stagingPath,
		getBinaryNameForPlatform(candidate.os, candidate.arch),
		undefined,
		candidate.version,
	);
	const staged = await snapshotRegularFile(stagingPath);
	if (!staged) throw new Error("candidate_missing");
	const digest = staged.identity.sha256;
	if (digest.toLowerCase() !== candidate.sha256.toLowerCase()) {
		throw new Error("candidate_digest_mismatch");
	}
}

export async function smokeTestPinnedCandidate(candidate: { version: string }, stagingPath: string): Promise<void> {
	const verification = await verifyInstalledRuntime(candidate.version, stagingPath);
	if (!verification.ok) throw new InstallationVerificationError(verification, candidate.version);
}

/** Injectable steps of the binary update flow (seams for testing ordering). */
export interface BinaryUpdateFlow {
	download(url: string, tempPath: string): Promise<void>;
	fsync(filePath: string): Promise<void>;
	replace(options: BinaryReplacementOptions): Promise<InstalledVersionVerification>;
	verifyInstalledVersion(expectedVersion: string): Promise<InstalledVersionVerification>;
	/** Called once fsync has succeeded, right before replacement begins. */
	beforeReplace?(tempPath: string): void | Promise<void>;
	/** Restore notification service from the restored old runtime after a failed replacement. */
	recoverAfterFailedReplace?(runtimePath: string): void | Promise<void>;
	/** Existing runtime available for recovery when targetPath did not exist before replacement. */
	recoveryRuntimePath?: string;
}

function binaryStagingPath(targetPath: string, stamp: string): string {
	const extension = path.extname(targetPath);
	if (!extension) return `${targetPath}.new.${stamp}`;
	return `${targetPath.slice(0, -extension.length)}.new.${stamp}${extension}`;
}

const UPDATE_FILE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const EXACT_REPLACE_DESTINATION_NAME = /^\.gjc-exact-replace-destination-([0-9a-f]+)-([0-9a-f]+)$/u;
// Do not race a separate process that is still completing a native replacement in this directory.
const EXACT_REPLACE_CLEANUP_GRACE_MS = 10 * 60 * 1000;

function isUpdateStagingName(targetPath: string, name: string): boolean {
	const extension = path.extname(targetPath);
	const prefix = `${path.basename(targetPath, extension)}.new.`;
	if (!name.startsWith(prefix)) return false;
	const suffix = name.slice(prefix.length);
	if (extension && !suffix.endsWith(extension)) return false;
	const id = extension ? suffix.slice(0, -extension.length) : suffix;
	return UPDATE_FILE_ID.test(id);
}

function isUpdateBackupName(targetPath: string, name: string): boolean {
	const prefix = `${path.basename(targetPath)}.bak.`;
	if (name.startsWith(prefix) && UPDATE_FILE_ID.test(name.slice(prefix.length))) return true;
	const legacyPrefix = `${path.basename(targetPath)}-`;
	if (!name.startsWith(legacyPrefix)) return false;
	const legacyName = name.slice(legacyPrefix.length);
	const marker = legacyName.indexOf(".bak.");
	if (marker < 0) return false;
	const version = legacyName.slice(0, marker);
	const timestamp = legacyName.slice(marker + ".bak.".length);
	return (
		/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(version) && /^[0-9A-Za-z._-]+$/u.test(timestamp)
	);
}

export function isUpdateStagingNameForTest(targetPath: string, name: string): boolean {
	return isUpdateStagingName(targetPath, name);
}

export function isUpdateBackupNameForTest(targetPath: string, name: string): boolean {
	return isUpdateBackupName(targetPath, name);
}

async function removeExactUpdateArtifact(filePath: string, parent: DirectoryIdentity): Promise<string | undefined> {
	try {
		const snapshot = await snapshotRegularFile(filePath);
		if (!snapshot) return undefined;
		if (snapshot.identity.parentDev !== parent.dev || snapshot.identity.parentIno !== parent.ino)
			return `parent_identity_changed:${filePath}`;
		const removed = exactUnlinkDirect(
			filePath,
			toNativeIdentity(snapshot.identity, `.gjc-update-cleanup-${randomUUID()}`),
		);
		if (removed.ok || removed.code === "not_found") return undefined;
		const retained = [
			removed.detachedPath ? `detached=${removed.detachedPath}` : undefined,
			removed.retainedPlaceholderPath ? `placeholder=${removed.retainedPlaceholderPath}` : undefined,
			removed.retainedUnknownPath ? `unknown=${removed.retainedUnknownPath}` : undefined,
			removed.retainedSuccessorPath ? `successor=${removed.retainedSuccessorPath}` : undefined,
		].filter((entry): entry is string => entry !== undefined);
		return `exact_unlink_${removed.code ?? "failed"}:${filePath}${retained.length ? `|${retained.join("|")}` : ""}`;
	} catch (error) {
		return `snapshot_failed:${filePath}:${error instanceof Error ? error.message : String(error)}`;
	}
}

/**
 * Reclaim only generated update artifacts while holding the install lock.
 * Keep a stage only while an active activation record owns it, and retain at
 * most the rollback backup the record can still need.
 */
async function cleanupBinaryUpdateArtifacts(
	targetPath: string,
	originalParent: DirectoryIdentity,
	retainedRetryCandidatePath?: string,
): Promise<string | undefined> {
	const parentPath = path.dirname(path.resolve(targetPath));
	const warnings: string[] = [];
	try {
		const currentParent = await snapshotDirectory(parentPath);
		if (!sameDirectoryIdentity(originalParent, currentParent)) return "installation_parent_changed";
		const entries = await fs.promises.readdir(parentPath, { withFileTypes: true });
		const activation = await readActivationRecord(targetPath);
		if (activation.status === "malformed" || activation.status === "foreign") {
			warnings.push(`activation_record_untrusted:${activation.reason}`);
		} else {
			const record = activation.status === "valid" ? activation.record : undefined;
			const terminal = record?.phase === "verified" || record?.phase === "rolled_back";
			const pinnedStages = new Set<string>();
			if (record && !terminal) pinnedStages.add(path.resolve(record.stagingPath));
			if (retainedRetryCandidatePath) pinnedStages.add(path.resolve(retainedRetryCandidatePath));
			for (const entry of entries) {
				if (!isUpdateStagingName(targetPath, entry.name)) continue;
				const stagingPath = path.join(parentPath, entry.name);
				if (pinnedStages.has(stagingPath)) continue;
				const warning = await removeExactUpdateArtifact(stagingPath, originalParent);
				if (warning) warnings.push(warning);
			}

			const recognizedBackup = record && isUpdateBackupName(targetPath, record.backupName);
			let preserveBackup: string | undefined;
			let mayPruneBackups = activation.status === "missing";
			if (record && recognizedBackup) {
				if (record.phase === "rolled_back" || !record.baseline.exists) {
					mayPruneBackups = true;
				} else if (record.phase === "verified" || record.phase === "published" || record.phase === "uncertain") {
					if (record.backupIdentity) {
						const baseline = await snapshotRegularFile(path.join(parentPath, record.backupName));
						if (baseline && sameFileIdentity(record.backupIdentity, baseline.identity)) {
							preserveBackup = record.backupName;
							mayPruneBackups = true;
						}
					}
				} else if (record.phase === "staged" || record.phase === "pending_activation") {
					const current = await snapshotRegularFile(targetPath);
					const baselineUnchanged = record.baseline.exists
						? !!current && !!record.targetIdentity && sameFileIdentity(record.targetIdentity, current.identity)
						: current === undefined;
					if (baselineUnchanged) {
						const transactionBackup = await snapshotRegularFile(path.join(parentPath, record.backupName));
						if (!transactionBackup) mayPruneBackups = true;
						else if (
							record.backupIdentity &&
							sameFileIdentity(record.backupIdentity, transactionBackup.identity)
						) {
							preserveBackup = record.backupName;
							mayPruneBackups = true;
						}
					}
				}
			}
			if (mayPruneBackups) {
				for (const entry of entries) {
					if (!isUpdateBackupName(targetPath, entry.name) || entry.name === preserveBackup) continue;
					const warning = await removeExactUpdateArtifact(path.join(parentPath, entry.name), originalParent);
					if (warning) warnings.push(warning);
				}
			}
		}

		if (process.platform !== "win32") {
			const staleBefore = BigInt(Date.now() - EXACT_REPLACE_CLEANUP_GRACE_MS) * 1_000_000n;
			for (const entry of entries) {
				const match = EXACT_REPLACE_DESTINATION_NAME.exec(entry.name);
				if (!match) continue;
				const placeholderPath = path.join(parentPath, entry.name);
				const placeholder = await snapshotRegularFile(placeholderPath);
				if (!placeholder) continue;
				const { identity } = placeholder;
				if (
					identity.parentDev !== originalParent.dev ||
					identity.parentIno !== originalParent.ino ||
					identity.size !== "0" ||
					identity.nlink !== "1" ||
					BigInt(identity.ino).toString(16) !== match[1]
				)
					continue;
				// The current flow has returned from its synchronous native calls; older
				// process IDs get the grace window above before their residue is reaped.
				if (match[2] !== process.pid.toString(16) && BigInt(identity.mtimeNs) >= staleBefore) continue;
				const warning = await removeExactUpdateArtifact(placeholderPath, originalParent);
				if (warning) warnings.push(warning);
			}
		}
	} catch (error) {
		warnings.push(error instanceof Error ? error.message : String(error));
	}
	return warnings.length > 0 ? warnings.join("\n") : undefined;
}

/**
 * Orchestrate download → fsync → replace → verify with a strict ordering
 * contract: the downloaded temp binary MUST be flushed to stable storage
 * before it is published (renamed into place) or exec'd for verification.
 *
 * If fsync fails the temp bytes are not durable, so we abort before
 * replacement/verification. Final cleanup removes the exact staging identity
 * only when no activation record still owns it.
 */
export async function runBinaryUpdateFlow(
	targetPath: string,
	url: string,
	expectedVersion: string,
	flow: BinaryUpdateFlow,
): Promise<InstalledVersionVerification> {
	const stamp = randomUUID();
	const tempPath = binaryStagingPath(targetPath, stamp);
	const backupPath = `${targetPath}.bak.${stamp}`;
	const releaseLock = await acquireBinaryUpdateLock(targetPath);
	let originalParent: DirectoryIdentity | undefined;
	let verification: InstalledVersionVerification | undefined;
	let failed = false;
	let failure: unknown;
	let servicesRetired = false;
	let originalTargetExists = false;
	try {
		const originalTarget = await snapshotRegularFile(targetPath);
		originalTargetExists = originalTarget !== undefined;
		originalParent = await snapshotDirectory(path.dirname(targetPath));
		if (!originalParent) throw new Error("installation_parent_unavailable");
		await flow.download(url, tempPath);
		await flow.fsync(tempPath);

		// Retirement may stop providers sequentially before failing, so treat it as
		// side-effecting before awaiting it and allow rollback recovery.
		servicesRetired = flow.beforeReplace !== undefined;
		await flow.beforeReplace?.(tempPath);
		verification = await flow.replace({
			targetPath,
			tempPath,
			backupPath,
			expectedVersion,
			originalTarget: originalTarget?.identity,
			originalParent,
			verifyInstalledVersion: flow.verifyInstalledVersion,
		});
	} catch (error) {
		failed = true;
		failure = error;
	}
	const retainedRetryCandidatePath =
		failure instanceof ActivationRetryCandidateRepointError ? failure.candidatePath : undefined;
	const cleanupWarning = originalParent
		? await cleanupBinaryUpdateArtifacts(targetPath, originalParent, retainedRetryCandidatePath)
		: undefined;
	try {
		await releaseLock();
	} catch (error) {
		if (!failed) {
			failed = true;
			failure = error;
		} else {
			logger.warn("Update install lock cleanup failed", {
				warning: error instanceof Error ? error.message : String(error),
			});
		}
	}
	if (failed) {
		if (cleanupWarning)
			logger.warn("Update artifact cleanup failed after unsuccessful update", { warning: cleanupWarning });
		const recoveryRuntimePath = originalTargetExists ? targetPath : flow.recoveryRuntimePath;
		if (servicesRetired && recoveryRuntimePath && flow.recoverAfterFailedReplace) {
			try {
				await flow.recoverAfterFailedReplace(recoveryRuntimePath);
			} catch (recoveryError) {
				logger.warn("Update rollback recovery failed after restoring the previous binary", {
					error: recoveryError instanceof Error ? recoveryError.message : String(recoveryError),
				});
			}
		}
		throw failure;
	}
	if (!verification) throw new Error("binary_update_verification_missing");
	if (!cleanupWarning) return verification;
	return {
		...verification,
		cleanupWarning: [verification.cleanupWarning, cleanupWarning].filter(Boolean).join("\n"),
	};
}

export async function acquireBinaryUpdateLock(targetPath: string): Promise<() => Promise<void>> {
	const parent = await fs.promises.lstat(path.dirname(path.resolve(targetPath))).catch(() => undefined);
	if (!parent?.isDirectory()) throw new Error("installation_directory_unavailable");
	return await acquireFileLock(path.join(path.dirname(path.resolve(targetPath)), ".gjc-install"), {
		signal: AbortSignal.timeout(10_000),
		retries: 200,
		retryDelayMs: 50,
	});
}

/**
 * Describe the registry a version came from, when it is not the public one.
 *
 * The binary update path downloads from GitHub release tags, so a version that
 * only exists on a private mirror produces a bare 404 with nothing linking it
 * back to the registry that named it.
 */
function formatRegistryProvenance(version: string, registry: string | undefined): string | undefined {
	if (!registry || registry === `https://github.com/${RELEASE_REPO}` || registry === GITHUB_RELEASE_DOWNLOAD_ORIGIN) {
		return undefined;
	}
	return `Version ${version} was resolved from ${registry}; GitHub release assets may not exist for a version that was never published there.`;
}

interface ProcessReportWithLibc {
	header?: {
		glibcVersionRuntime?: unknown;
	};
}

const GLIBC_VERSION_PATTERN = /^\d+\.\d+$/u;

function reportedGlibcVersion(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const version = value.trim();
	return GLIBC_VERSION_PATTERN.test(version) ? version : undefined;
}

function runtimeGlibcVersion(): string | undefined {
	try {
		const report = process.report?.getReport?.() as ProcessReportWithLibc | undefined;
		return reportedGlibcVersion(report?.header?.glibcVersionRuntime);
	} catch {
		return undefined;
	}
}

function hasMuslLoader(): boolean {
	return (
		fs.existsSync("/lib/ld-musl-x86_64.so.1") ||
		fs.existsSync("/lib/ld-musl-aarch64.so.1") ||
		fs.existsSync("/lib/ld-musl-armhf.so.1")
	);
}

type LinuxLibc = "glibc" | "musl" | "unknown";

function detectLinuxLibcFromSignals(glibcVersionRuntime: string | undefined, muslLoaderPresent: boolean): LinuxLibc {
	if (reportedGlibcVersion(glibcVersionRuntime) !== undefined) return "glibc";
	return muslLoaderPresent ? "musl" : "unknown";
}

function detectLinuxLibc(): LinuxLibc {
	return detectLinuxLibcFromSignals(runtimeGlibcVersion(), hasMuslLoader());
}

function unsupportedLinuxLibcReason(libc: LinuxLibc): string | undefined {
	if (libc === "glibc") return undefined;
	return libc === "musl"
		? "Unsupported libc: musl. Prebuilt Linux binaries are glibc-only. See docs/install.md"
		: "Unable to verify an active glibc runtime. Prebuilt Linux binaries are glibc-only. See docs/install.md";
}

function assertSupportedLinuxLibc(libc: LinuxLibc): void {
	const reason = unsupportedLinuxLibcReason(libc);
	if (reason) throw new Error(formatUnsupportedTargetMessage(reason));
}

export function assertSupportedLinuxLibcForTest(
	glibcVersionRuntime: string | undefined,
	muslLoaderPresent: boolean,
): void {
	assertSupportedLinuxLibc(detectLinuxLibcFromSignals(glibcVersionRuntime, muslLoaderPresent));
}

/**
 * Download a release binary to a target path, replacing an existing file.
 */
async function updateViaBinaryAt(
	targetPath: string,
	expectedVersion: string,
	registry?: string,
	retireBeforeReplace: (runtimePath: string) => Promise<void> = runPreReplaceRetirement,
	recoverAfterFailedReplace: (runtimePath: string) => Promise<void> = runPostUpdateRecovery,
	recoveryRuntimePath?: string,
): Promise<InstalledVersionVerification> {
	const linuxLibc = process.platform === "linux" ? detectLinuxLibc() : undefined;
	if (linuxLibc !== undefined) assertSupportedLinuxLibc(linuxLibc);
	const binaryName = getBinaryName();
	const url = buildReleaseBinaryUrl(expectedVersion);
	const registryNote = formatRegistryProvenance(expectedVersion, registry);
	console.log(chalk.dim(`Downloading ${binaryName}…`));
	await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });

	const verification = await runBinaryUpdateFlow(targetPath, url, expectedVersion, {
		download: (downloadUrl, tempPath) =>
			downloadBinaryTo(downloadUrl, tempPath, binaryName, registryNote, expectedVersion),
		fsync: fsyncFile,
		replace: replaceBinaryForUpdate,
		verifyInstalledVersion: version => verifyInstalledRuntime(version, targetPath),
		beforeReplace: async tempPath => {
			console.log(chalk.dim("Installing update..."));
			// Retire old-generation daemons before the replacement rename so an
			// interruption after publication cannot leave an opt-out-blind daemon
			// attached to a resumed opted-out session. Retirement only: never start
			// a staged-candidate daemon before the replacement is verified, or a
			// rollback could leave a newer daemon unmanageable by the restored binary.
			await retireBeforeReplace(tempPath);
		},
		// The replacement failure path has already restored the previous binary.
		// Restart its notification service from that verified old runtime so a
		// rolled-back update does not leave opted-in users without notifications.
		recoverAfterFailedReplace: async runtimePath => await recoverAfterFailedReplace(runtimePath),
		recoveryRuntimePath,
	});

	if (verification.cleanupWarning)
		logger.warn("Update staging cleanup failed", { warning: verification.cleanupWarning });
	return verification;
}

/**
 * Run the update command.
 */
export interface UpdateCommandDependencies {
	/** User-visible migration guidance owned by the standalone update command, not the TUI logger. */
	writeStdout?: (text: string) => void;
	getLatestRelease?: (options?: LatestReleaseLookupOptions) => Promise<ReleaseInfo>;
	resolveUpdateTarget?: () => Promise<UpdateTarget>;
	verifyMigrationTarget?: (release: ReleaseInfo, runtimePath: string) => Promise<InstalledVersionVerification>;
	performUpdate?: (
		target: UpdateTarget,
		expectedVersion: string,
		registry?: string,
	) => Promise<InstalledVersionVerification | undefined>;
	refreshInstalledDefaultSkills?: () => Promise<void>;
	settings?: () => Promise<Settings>;
	stopDaemon?: (settings: Settings) => Promise<void>;
	restartDaemon?: (settings: Settings) => Promise<void>;
	recoverNotifications?: (settings: Settings) => Promise<void>;
	inspectLegacyNotificationHosts?: (settings: Settings) => Promise<LegacyNotificationHost[]>;
	writeRecoveryWarning?: (message: string) => void;
	runPostUpdateRecovery?: (runtimePath: string) => Promise<void>;
	runPreReplaceRetirement?: (runtimePath: string) => Promise<void>;
	platform?: NodeJS.Platform;
	recordTelemetryEvent?: (event: TelemetryEventName, details: TelemetryDetails) => unknown;
	exit?: (code: number) => never;
}

export type PostUpdateRecoverySpawn = (argv: string[]) => Promise<number>;
export type PostUpdateRecoverySupportCheck = (runtimePath: string) => Promise<boolean>;
export type LegacyRecoveryDaemonKinds = () => Promise<NotificationProvider[]>;
export interface LegacyNotificationHost {
	sessionId: string;
	pid: number;
}
export interface PostUpdateRecoveryCommandResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}
export type PreReplaceRetirementSpawn = (argv: string[]) => Promise<number | PostUpdateRecoveryCommandResult>;

/**
 * A complete, non-quarantined provider with provider-level desired intent is a
 * durable managed-notify setup. The global switch is deliberately excluded:
 * disabling delivery must not leave credential-backed daemon locks unrecovered.
 */
export function hasManagedNotifySetup(settings: Settings): boolean {
	return managedNotifyDaemonKinds(settings).length > 0;
}

function managedNotifyDaemonKinds(settings: Settings): NotificationProvider[] {
	const config = getNotificationConfig(settings);
	return (["telegram", "discord", "slack"] as const).filter(provider => {
		const resolution = resolveNotificationProvider(config, provider);
		return resolution.configured && !resolution.quarantined && resolution.desiredEnabled;
	});
}

async function stopManagedDaemon(settings: Settings): Promise<void> {
	// Retire every daemon using its persisted owner identity, independent of the
	// current provider configuration: a live owner started before credentials
	// were removed must still exit before the binary is replaced.
	let failed = false;
	await runDaemonCommand(
		{ action: "stop", kinds: [], all: true, json: false, force: true },
		{
			settings,
			setExitCode: code => {
				if (code !== 0) failed = true;
			},
		},
	);
	if (failed) throw new Error("daemon stop reported failure");
}

async function restartManagedDaemon(settings: Settings): Promise<void> {
	const kinds = managedNotifyDaemonKinds(settings);
	if (kinds.length === 0) return;
	let failed = false;
	await runDaemonCommand(
		{ action: "restart", kinds, all: false, json: false, force: false, allowDisabledNoop: true },
		{
			settings,
			setExitCode: code => {
				if (code !== 0) failed = true;
			},
		},
	);
	if (failed) throw new Error("daemon restart reported failure");
}

async function recoverManagedNotifications(settings: Settings): Promise<void> {
	await runNotifyCommand({ action: "recovery", rawArgs: [], forceDaemonLock: false }, { settings });
}

/**
 * Live session hosts registered by an older build have no persisted
 * notificationsOptOut value. Notification routers fail closed on that unknown
 * consent, so those sessions stay excluded until their host restarts under the
 * installed build; make that consequence visible in the upgrade flow.
 */
export async function inspectLiveLegacyNotificationHosts(settings: Settings): Promise<LegacyNotificationHost[]> {
	try {
		return await new SessionIndex(settings.getAgentDir()).listLiveLegacyNotificationHosts();
	} catch (error) {
		logger.warn("Post-update legacy notification host inspection failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return [];
	}
}

export function formatLiveLegacyNotificationHostWarning(hosts: readonly LegacyNotificationHost[]): string | undefined {
	if (hosts.length === 0) return undefined;
	const listed = hosts.map(host => `${host.sessionId} (pid ${host.pid})`).join(", ");
	return `Warning: ${hosts.length} running session host(s) were started by an older GJC version without persisted notification consent, so notification delivery remains withheld for them: ${listed}. Restart those session hosts under the installed version to refresh consent and restore notifications for eligible sessions.\n`;
}

async function spawnPostUpdateRecovery(argv: string[]): Promise<number> {
	const child = Bun.spawn(argv, { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
	return await child.exited;
}

async function spawnPreReplaceRetirementCommand(argv: string[]): Promise<PostUpdateRecoveryCommandResult> {
	const child = Bun.spawn(argv, { stdin: "inherit", stdout: "pipe", stderr: "pipe" });
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

async function supportsUpdateRecovery(runtimePath: string): Promise<boolean> {
	const child = Bun.spawn([runtimePath, "update", "--help"], { stdout: "pipe", stderr: "pipe" });
	const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
	return exitCode === 0 && stdout.includes("update-recovery");
}

async function runLegacyPostUpdateRecovery(
	runtimePath: string,
	spawn: PostUpdateRecoverySpawn,
	managedKinds: LegacyRecoveryDaemonKinds,
): Promise<void> {
	const kinds = await managedKinds();
	// Legacy installs may have stale daemons with no current managed setup
	// (absent, quarantined, or removed config). Always retire every daemon kind
	// using persisted ownership and clear stale locks instead of returning early.
	const steps: [string, string[]][] = [["daemon stop --force", [runtimePath, "daemon", "stop", "--all", "--force"]]];
	if (kinds.length > 0) steps.push(["daemon reload", [runtimePath, "daemon", "reload", ...kinds]]);
	steps.push(["notify recovery", [runtimePath, "notify", "recovery"]]);
	for (const [name, argv] of steps) {
		const exitCode = await spawn(argv);
		if (exitCode !== 0) throw new Error(`legacy post-update ${name} exited ${exitCode}`);
	}
}

export async function runPostUpdateRecoveryForTest(
	runtimePath: string,
	spawn: PostUpdateRecoverySpawn = spawnPostUpdateRecovery,
	supportsRecovery: PostUpdateRecoverySupportCheck = supportsUpdateRecovery,
	managedKinds: LegacyRecoveryDaemonKinds = async () => managedNotifyDaemonKinds(await Settings.init()),
): Promise<void> {
	if (!(await supportsRecovery(runtimePath))) {
		await runLegacyPostUpdateRecovery(runtimePath, spawn, managedKinds);
		return;
	}
	const exitCode = await spawn([runtimePath, "update", "update-recovery"]);
	if (exitCode !== 0) throw new Error(`the verified installed runtime exited ${exitCode}`);
}

async function runPostUpdateRecovery(runtimePath: string): Promise<void> {
	await runPostUpdateRecoveryForTest(runtimePath);
}

async function supportsUpdateRetireOnly(runtimePath: string): Promise<boolean> {
	const child = Bun.spawn([runtimePath, "update", "--help"], { stdout: "pipe", stderr: "pipe" });
	const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
	return exitCode === 0 && stdout.includes("update-recovery") && stdout.includes("retire-only");
}

/** Retire daemons only; never restart one from a staged candidate before replacement. */
export async function runPreReplaceRetirementForTest(
	runtimePath: string,
	spawn: PreReplaceRetirementSpawn = spawnPreReplaceRetirementCommand,
	supportsRetirement: PostUpdateRecoverySupportCheck = supportsUpdateRetireOnly,
): Promise<void> {
	const normalize = async (argv: string[]): Promise<PostUpdateRecoveryCommandResult> => {
		const result = await spawn(argv);
		return typeof result === "number" ? { exitCode: result, stdout: "", stderr: "" } : result;
	};
	if (await supportsRetirement(runtimePath)) {
		const result = await normalize([runtimePath, "update", "update-recovery", "--retire-only"]);
		if (result.stdout) process.stdout.write(result.stdout);
		if (result.stderr) process.stderr.write(result.stderr);
		if (result.exitCode !== 0) throw new Error(`pre-update daemon retirement exited ${result.exitCode}`);
		return;
	}
	// Older candidates predate --retire-only: stop every persisted daemon owner
	// without invoking full recovery (which could restart from this candidate).
	const result = await normalize([runtimePath, "daemon", "stop", "--all", "--force", "--json"]);
	if (result.exitCode === 0) return;
	if (isVerifiedLegacyStopRetirement(result.stdout)) return;
	throw new Error(`pre-update daemon stop exited ${result.exitCode}`);
}

const LEGACY_DAEMON_KINDS = ["telegram", "discord", "slack"] as const;

/**
 * Legacy candidates with base-era controllers reject `daemon stop --all` for
 * unconfigured providers, even when a configured provider was stopped or had
 * no live owner. Accept only a structured failure proving every selected target
 * has no live owner: unconfigured failures carry no owner, and successful stops
 * report a stopped/unconfigured final state. Any live or uncertain owner stays
 * fail-closed.
 */
function isVerifiedLegacyStopRetirement(stdout: string): boolean {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		return false;
	}
	let results: unknown;
	if (Array.isArray(parsed)) results = parsed;
	else if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
		const envelope = parsed as Record<string, unknown>;
		const error = envelope.error;
		if (envelope.schema !== "gjc.command-error" || envelope.ok !== false || envelope.complete === false) return false;
		if (!error || typeof error !== "object" || Array.isArray(error)) return false;
		results = (error as Record<string, unknown>).partialResults;
	} else return false;
	if (!Array.isArray(results) || results.length !== LEGACY_DAEMON_KINDS.length) return false;
	const seen = new Set<string>();
	for (const raw of results) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
		const result = raw as Record<string, unknown>;
		if (result.action !== "stop") return false;
		if (
			typeof result.kind !== "string" ||
			!(LEGACY_DAEMON_KINDS as readonly string[]).includes(result.kind) ||
			seen.has(result.kind)
		)
			return false;
		seen.add(result.kind);
		if (result.ok === true) {
			const after = result.after;
			if (!after || typeof after !== "object" || Array.isArray(after)) return false;
			const projected = after as Record<string, unknown>;
			if (
				projected.kind !== result.kind ||
				(projected.health !== "stopped" && projected.health !== "not_configured")
			)
				return false;
			continue;
		}
		if (result.ok !== false) return false;
		for (const phase of ["before", "after"] as const) {
			const status = result[phase];
			if (!status || typeof status !== "object" || Array.isArray(status)) return false;
			const projected = status as Record<string, unknown>;
			if (
				projected.kind !== result.kind ||
				projected.configured !== false ||
				projected.health !== "not_configured" ||
				"pid" in projected ||
				"ownerId" in projected
			)
				return false;
		}
	}
	return seen.size === LEGACY_DAEMON_KINDS.length;
}

async function runPreReplaceRetirement(runtimePath: string): Promise<void> {
	await runPreReplaceRetirementForTest(runtimePath);
}

const DAEMON_RECOVERY_INTENT_SCHEMA = "gjc.notification-recovery-intent.v1";

export function daemonRecoveryIntentPath(settings: Pick<Settings, "getAgentDir">): string {
	return daemonPaths(settings.getAgentDir()).recoveryIntent;
}

export async function hasDaemonRecoveryIntent(settings: Pick<Settings, "getAgentDir">): Promise<boolean> {
	try {
		await fs.promises.access(daemonRecoveryIntentPath(settings));
		return true;
	} catch {
		return false;
	}
}

/**
 * Persist the crash-recovery intent before retirement stops any daemon. The
 * marker is idempotent: a normal installed-runtime start or full update
 * recovery consumes it after the stopping runtime has been replaced or proved
 * current, and retire-only never consumes it because that would start daemons
 * from a staged candidate.
 */
export async function writeDaemonRecoveryIntent(settings: Pick<Settings, "getAgentDir">): Promise<void> {
	const intentPath = daemonRecoveryIntentPath(settings);
	const dir = path.dirname(intentPath);
	await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
	const tempPath = `${intentPath}.tmp-${randomUUID()}`;
	try {
		const handle = await fs.promises.open(tempPath, "wx", 0o600);
		try {
			await handle.writeFile(
				JSON.stringify({
					schema: DAEMON_RECOVERY_INTENT_SCHEMA,
					version: VERSION,
					createdAt: new Date().toISOString(),
				}),
				"utf8",
			);
			await handle.sync();
		} finally {
			await handle.close();
		}
		await fs.promises.rename(tempPath, intentPath);
		try {
			const dirHandle = await fs.promises.open(dir, "r");
			try {
				await dirHandle.sync();
			} finally {
				await dirHandle.close();
			}
		} catch {
			// Directory fsync is best-effort; the file itself is already synced.
		}
	} catch (error) {
		await fs.promises.rm(tempPath, { force: true }).catch(() => undefined);
		throw error;
	}
}

export async function clearDaemonRecoveryIntent(settings: Pick<Settings, "getAgentDir">): Promise<void> {
	await fs.promises.rm(daemonRecoveryIntentPath(settings), { force: true });
}

/**
 * Consume a durable daemon-retirement intent from normal startup or recovery.
 * Returns true only when a full recovery completed and cleared the intent;
 * failures keep the marker so the next start retries idempotently.
 */
export async function recoverPendingDaemonRetirement(
	settings: Settings,
	deps: Pick<
		UpdateCommandDependencies,
		| "stopDaemon"
		| "restartDaemon"
		| "recoverNotifications"
		| "inspectLegacyNotificationHosts"
		| "writeRecoveryWarning"
	> = {},
): Promise<boolean> {
	if (!(await hasDaemonRecoveryIntent(settings))) return false;
	try {
		await runManagedNotifyRecovery({ ...deps, settings: async () => settings });
		return true;
	} catch (error) {
		logger.warn("Pending post-update notification recovery failed; will retry on next start", {
			error: error instanceof Error ? error.message : String(error),
		});
		return false;
	}
}

export async function runManagedNotifyRecovery(
	deps: Pick<
		UpdateCommandDependencies,
		| "settings"
		| "stopDaemon"
		| "restartDaemon"
		| "recoverNotifications"
		| "inspectLegacyNotificationHosts"
		| "writeRecoveryWarning"
	>,
	options: { retireOnly?: boolean } = {},
): Promise<void> {
	const settings = await (deps.settings ?? (() => Settings.init()))();
	if (options.retireOnly) await writeDaemonRecoveryIntent(settings);
	if (!options.retireOnly) {
		const legacyHosts = await (deps.inspectLegacyNotificationHosts ?? inspectLiveLegacyNotificationHosts)(settings);
		const warning = formatLiveLegacyNotificationHostWarning(legacyHosts);
		if (warning) (deps.writeRecoveryWarning ?? (message => void process.stderr.write(message)))(warning);
	}
	// Always retire stale daemons and recover dead locks; only restart daemons
	// that still have a complete, unquarantined managed setup.
	const restartManaged = !options.retireOnly && hasManagedNotifySetup(settings);
	const stages: [string, (settings: Settings) => Promise<void>][] = [
		["daemon stop --force", deps.stopDaemon ?? stopManagedDaemon],
	];
	if (restartManaged) stages.push(["daemon restart", deps.restartDaemon ?? restartManagedDaemon]);
	if (!options.retireOnly) stages.push(["notify recovery", deps.recoverNotifications ?? recoverManagedNotifications]);
	for (const [name, run] of stages) {
		try {
			await run(settings);
		} catch (error) {
			throw new Error(`Post-update ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (!options.retireOnly) await clearDaemonRecoveryIntent(settings);
}

async function performUpdate(
	target: UpdateTarget,
	expectedVersion: string,
	registry?: string,
	retireBeforeReplace?: (runtimePath: string) => Promise<void>,
	recoverAfterFailedReplace?: (runtimePath: string) => Promise<void>,
): Promise<InstalledVersionVerification> {
	if (target.method === "migrate") {
		if (target.previousPath) {
			console.log(
				chalk.yellow(
					`Current ${APP_NAME} at ${sanitizeVerificationOutput(target.previousPath)} is a package-manager shim or wrapper; installing a standalone binary at ${sanitizeVerificationOutput(target.path)} without overwriting the shim.`,
				),
			);
		}
		return await updateViaBinaryAt(
			target.path,
			expectedVersion,
			registry,
			retireBeforeReplace,
			recoverAfterFailedReplace,
			target.previousPath,
		);
	}
	if (target.method === "binary") {
		return await updateViaBinaryAt(
			target.path,
			expectedVersion,
			registry,
			retireBeforeReplace,
			recoverAfterFailedReplace,
		);
	}
	const fallbackPath = defaultUserBinaryPath();
	console.log(
		chalk.yellow(
			`Package-manager updates are no longer the default. Installing a standalone binary at ${fallbackPath}.`,
		),
	);
	return await updateViaBinaryAt(
		fallbackPath,
		expectedVersion,
		registry,
		retireBeforeReplace,
		recoverAfterFailedReplace,
	);
}

/** How the update command should proceed after comparing versions. */
export interface UpdateDecision {
	install: boolean;
	kind: "up-to-date" | "new-version" | "switch-back" | "force" | "migrate";
}

/**
 * Decide whether to install after comparing the channel's release with the
 * installed version.
 *
 * A nightly install is semver-newer than every stable release (nightlies
 * version as stable-max-patch+1), so a plain comparison would pin the user on
 * nightly forever: switching back to stable must install even though the
 * target is semver-lower. Only a stable lookup from a nightly build is an
 * intentional switch-back — the reverse (a same-core nightly behind the
 * installed stable) still requires --force.
 */
export function resolveUpdateDecision(options: {
	comparison: number;
	force: boolean;
	channel: UpdateChannel;
	currentVersion: string;
	migrate?: boolean;
}): UpdateDecision {
	const isChannelSwitchBack =
		options.channel === "stable" && options.currentVersion.includes("-nightly.") && options.comparison < 0;
	if (options.migrate && !options.force && !isChannelSwitchBack && options.comparison === 0) {
		return { install: true, kind: "migrate" };
	}
	if (options.comparison <= 0 && !isChannelSwitchBack && !options.force) {
		return { install: false, kind: "up-to-date" };
	}
	if (isChannelSwitchBack) return { install: true, kind: "switch-back" };
	return { install: true, kind: options.comparison > 0 ? "new-version" : "force" };
}

export function formatVerifiedBinaryInvocation(runtimePath: string, platform: NodeJS.Platform): string {
	// PowerShell treats smart single quotes as delimiters too; preserve each by doubling it.
	return platform === "win32"
		? `& '${runtimePath.replace(/['‘’‚‛]/g, quote => quote + quote)}'`
		: `'${runtimePath.replace(/'/g, "'\\''")}'`;
}

function printVerifiedMigrationTarget(
	target: MigrationUpdateTarget,
	version: string,
	writeStdout: (text: string) => void,
	alreadyInstalled = true,
): void {
	const displayPath = sanitizeVerificationOutput(target.path);
	const directory = sanitizeVerificationOutput(path.dirname(target.path));
	const quotedPath = formatVerifiedBinaryInvocation(target.path, process.platform);
	const invocation =
		displayPath === target.path
			? `Run the verified binary directly: ${quotedPath} --version (omit --version to launch).`
			: "Run the verified binary directly using its exact local path (displayed path was sanitized).";
	writeStdout(
		`${chalk.green(
			`${theme.status.success} Standalone ${APP_NAME} ${version} is ${alreadyInstalled ? "already installed" : "installed"} and verified at ${displayPath}.${version === VERSION ? " Version unchanged; this is an installation migration, not a version update." : ""}`,
		)}\n`,
	);
	writeStdout(
		`${chalk.cyan(
			[
				"Shell activation is not verified; package-manager shims were not overwritten or uninstalled.",
				invocation,
				process.platform === "win32"
					? "Check resolution in PowerShell: Get-Command gjc -All; where.exe gjc."
					: "In your current shell, check: type -a gjc; command -v gjc. Clear cached commands with hash -r (Bash) or rehash (zsh), then repeat the checks and run gjc --version.",
				`Only if resolution still selects another install, ensure ${directory} is on PATH before the shim directory; also check shell aliases/functions.`,
			].join("\n"),
		)}\n`,
	);
}

export async function runUpdateCommand(
	opts: UpdateCommandOptions,
	deps: UpdateCommandDependencies = {},
): Promise<void> {
	const channel = opts.channel ?? "stable";
	const lookupRelease = deps.getLatestRelease ?? getLatestRelease;
	const resolveTarget = deps.resolveUpdateTarget ?? resolveUpdateTarget;
	const verifyTarget = deps.verifyMigrationTarget ?? verifyMigrationTarget;
	const loadUpdateSettings = deps.settings ?? (() => Settings.init());
	const baseRecoverPostUpdate = deps.runPostUpdateRecovery ?? runPostUpdateRecovery;
	const recoverPostUpdate = async (runtimePath: string): Promise<void> => {
		await baseRecoverPostUpdate(runtimePath);
		await clearDaemonRecoveryIntent(await loadUpdateSettings());
	};
	const baseRetireBeforeReplace = deps.runPreReplaceRetirement ?? runPreReplaceRetirement;
	const retireBeforeReplace = async (runtimePath: string): Promise<void> => {
		await writeDaemonRecoveryIntent(await loadUpdateSettings());
		await baseRetireBeforeReplace(runtimePath);
	};
	const update =
		deps.performUpdate ??
		((target: UpdateTarget, expectedVersion: string, registry?: string) =>
			performUpdate(target, expectedVersion, registry, retireBeforeReplace, recoverPostUpdate));
	const refreshDefaults = deps.refreshInstalledDefaultSkills ?? refreshInstalledDefaultSkills;
	const exit = deps.exit ?? process.exit;
	const writeStdout = deps.writeStdout ?? (text => process.stdout.write(text));
	const recordEvent = deps.recordTelemetryEvent ?? ((event, details) => recordTelemetryEvent(event, details));
	const pendingTelemetry = new Set<Promise<void>>();
	const record = (event: TelemetryEventName, details: TelemetryDetails): void => {
		const result = recordEvent(event, details);
		if (result !== null && (typeof result === "object" || typeof result === "function") && "then" in result) {
			const pending = Promise.resolve(result as PromiseLike<unknown>).then(
				() => undefined,
				() => undefined,
			);
			pendingTelemetry.add(pending);
			void pending.finally(() => pendingTelemetry.delete(pending));
		}
	};
	const flushTelemetryBeforeExit = async (): Promise<never> => {
		await Promise.race([Promise.allSettled([...pendingTelemetry]), Bun.sleep(2000)]);
		return exit(1);
	};
	record("update_check_started", { channel });

	console.log(chalk.dim(`Current version: ${VERSION}`));
	if (channel !== "stable") {
		console.log(chalk.dim(`Update channel: ${channel} (GitHub ${channel === "nightly" ? "prerelease" : "release"})`));
	}

	let target: UpdateTarget | undefined;
	try {
		target = await resolveTarget();
	} catch (err) {
		record("update_check_completed", { channel, result: "failed" });
		console.error(chalk.red(err instanceof Error ? err.message : String(err)));
		return flushTelemetryBeforeExit();
	}

	// For binary and migration updates, check that the release has the binary asset
	// for the current platform. Otherwise, fall back to the latest stable release
	// without checking for assets (e.g., for npm/bun installations).
	const forBinaryUpdate = target?.method === "binary" || target?.method === "migrate";

	let release: ReleaseInfo;
	try {
		release = await lookupRelease({ channel, forBinaryUpdate });
	} catch (err) {
		record("update_check_completed", { channel, result: "failed" });
		console.error(chalk.red(`Failed to check for updates: ${err}`));
		return flushTelemetryBeforeExit();
	}

	// A config file that exists but could not be read changes which registry
	// answered; saying so beats a version that quietly came from somewhere else.
	// `?? []` because UpdateCommandDependencies is a public seam an untyped
	// consumer can satisfy without the field.
	for (const warning of release.warnings ?? []) console.warn(chalk.yellow(`Warning: ${warning}`));

	let comparison: number;
	try {
		comparison = compareVersions(release.version, VERSION);
	} catch (err) {
		record("update_check_completed", { channel, result: "failed" });
		console.error(
			chalk.red(
				`Failed to check for updates: the ${channel} channel reported an unparseable version "${release.version}": ${err instanceof Error ? err.message : String(err)}`,
			),
		);
		return flushTelemetryBeforeExit();
	}

	const decision = resolveUpdateDecision({
		comparison,
		force: opts.force,
		channel,
		currentVersion: VERSION,
		migrate: target?.method === "migrate",
	});

	if (target.method === "migrate" && decision.install && !opts.force) {
		// Check mode is read-only, including when another installer holds the lock.
		// A first-time migration may intentionally target a path whose parent does
		// not exist yet; the real install creates it before entering the locked
		// replacement flow. There is no existing lock to contend with in that
		// state, so preflight remains read-only and lock-free until installation.
		const targetParent = path.dirname(path.resolve(target.path));
		const parent = await fs.promises.lstat(targetParent).catch(() => undefined);
		const releaseLock = opts.check || !parent?.isDirectory() ? undefined : await acquireBinaryUpdateLock(target.path);
		let verified = false;
		try {
			verified = (await verifyTarget(release, target.path)).ok;
		} finally {
			await releaseLock?.();
		}
		if (verified) {
			record("update_check_completed", { channel, result: "available" });
			printVerifiedMigrationTarget(target, release.version, writeStdout);
			if (opts.check) {
				record("update_install_completed", { channel, result: "skipped" });
				return;
			}
			record("update_install_started", { channel, installMethod: target.method });
			record("update_install_completed", { channel, result: "installed", installMethod: target.method });
			return;
		}
	}

	if (!decision.install) {
		record("update_check_completed", { channel, result: "up_to_date" });
		console.log(chalk.green(`${theme.status.success} Already up to date`));
		return;
	}

	if (decision.kind === "switch-back") {
		console.log(chalk.cyan(`Switching to the stable channel: ${release.version}`));
	} else if (decision.kind === "new-version") {
		console.log(chalk.cyan(`New version available: ${release.version}`));
	} else if (decision.kind === "migrate") {
		console.log(chalk.cyan(`Migrating to a standalone GitHub binary: ${release.version}`));
	} else {
		console.log(chalk.yellow(`Forcing reinstall of ${release.version}`));
	}

	record("update_check_completed", { channel, result: "available" });
	if (opts.check) {
		record("update_install_completed", { channel, result: "skipped" });
		return;
	}

	let installedVersion: string | undefined;
	record("update_install_started", { channel, installMethod: target.method });
	try {
		const resolved = target ?? (await resolveTarget());
		const verification = await update(resolved, release.version, release.registry);
		if (verification?.ok && verification.path) {
			installedVersion = release.version;
			if (resolved.method === "migrate") {
				printVerifiedMigrationTarget({ ...resolved, path: verification.path }, release.version, writeStdout, false);
			} else {
				printSuccessfulVerification(release.version);
			}
			await recoverPostUpdate(verification.path);
		} else if (!deps.performUpdate) throw new Error("verified installed runtime path is unavailable");
	} catch (err) {
		record("update_install_failed", { channel, result: "failed", installMethod: target.method });
		const prefix = installedVersion
			? `${target.method === "migrate" ? "Standalone binary installed and verified at version" : "Updated to"} ${installedVersion}, but post-update recovery failed`
			: "Update failed";
		console.error(chalk.red(`${prefix}: ${formatInstallationRollbackAclError(err) ?? err}`));
		return flushTelemetryBeforeExit();
	}

	// The installed runtime completes recovery before this old updater process
	// refreshes opt-in local definitions, avoiding stale-module daemon control.
	await refreshDefaults();
	record("update_install_completed", { channel, result: "installed", installMethod: target.method });
}

/**
 * Refresh opted-in on-disk default workflow skill copies after a successful
 * update. The four default skills ship embedded in the binary, so most users
 * need nothing here. But users who ran `gjc setup defaults` have on-disk copies
 * under the agent dir that shadow the embedded defaults; those would otherwise
 * go stale after an update. Only rewrite files that already exist and differ —
 * never materialize new copies for users who never opted in.
 */
async function refreshInstalledDefaultSkills(): Promise<void> {
	try {
		const result = await installDefaultGjcDefinitions({ refreshOnly: true });
		if (result.written > 0) {
			console.log(
				chalk.dim(`Refreshed ${result.written} local default workflow skill file(s) at ${result.targetRoot}`),
			);
		}
	} catch (err) {
		console.error(chalk.yellow(`Warning: failed to refresh local default workflow skills: ${err}`));
	}
}
