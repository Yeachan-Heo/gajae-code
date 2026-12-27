import * as fs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import * as path from "node:path";
import type { ThinkingLevel } from "@gajae-code/agent-core";
import { directoryCaseSensitive, type FileType as FileTypeEnum, type glob as globFn } from "@gajae-code/natives";
import {
	CONFIG_DIR_NAME,
	getConfigDirName,
	getPluginsDir,
	getProjectDir,
	getTrustedHomeDir,
	logger,
	normalizePathForComparison,
	parseFrontmatter,
	pathIsWithin,
	tryParseJson,
} from "@gajae-code/utils";
import type { ExtensionModule } from "../capability/extension-module";
import {
	capturePathIdentity,
	type FileIdentity,
	invalidate as invalidateFsCache,
	isSingleLinkRegularFileAt,
	type ReadFileOptions,
	type ReadScope,
	readDirEntries,
	readFile,
} from "../capability/fs";
import { parseRuleConditionAndScope, type Rule, type RuleFrontmatter } from "../capability/rule";
import type { Skill, SkillFrontmatter } from "../capability/skill";
import type { LoadContext, LoadResult, LoadResultRefusal, SourceMeta } from "../capability/types";
import { resolveRefuseInstallLoadersPolicy } from "../config/skill-settings-defaults";
import type { ForkContextPolicy, UrlReadsPolicy } from "../task/types";
import { parseThinkingLevel } from "../thinking";

type DiscoveryNativeModule = {
	FileType: typeof FileTypeEnum;
	glob: typeof globFn;
};

let discoveryNativeModule: DiscoveryNativeModule | undefined;
let discoveryNativeLoad: Promise<DiscoveryNativeModule> | undefined;

async function discoveryNatives(): Promise<DiscoveryNativeModule> {
	if (discoveryNativeModule) return discoveryNativeModule;
	discoveryNativeLoad ??= Promise.resolve(
		require("@gajae-code/natives") as { FileType: typeof FileTypeEnum; glob: typeof globFn },
	).then(mod => {
		discoveryNativeModule = { FileType: mod.FileType, glob: mod.glob };
		return discoveryNativeModule;
	});
	return await discoveryNativeLoad;
}

/**
 * Standard paths for each config source.
 */
export const SOURCE_PATHS = {
	native: {
		get userBase() {
			return getConfigDirName();
		},
		get userAgent() {
			return `${getConfigDirName()}/agent`;
		},
		get projectDir() {
			return CONFIG_DIR_NAME;
		},
	},
	claude: {
		userBase: ".claude",
		userAgent: ".claude",
		projectDir: ".claude",
	},
	codex: {
		userBase: ".codex",
		userAgent: ".codex",
		projectDir: ".codex",
	},
	gemini: {
		userBase: ".gemini",
		userAgent: ".gemini",
		projectDir: ".gemini",
	},
	opencode: {
		userBase: ".config/opencode",
		userAgent: ".config/opencode",
		projectDir: ".opencode",
	},
	cursor: {
		userBase: ".cursor",
		userAgent: ".cursor",
		projectDir: ".cursor",
	},
	windsurf: {
		userBase: ".codeium/windsurf",
		userAgent: ".codeium/windsurf",
		projectDir: ".windsurf",
	},
	cline: {
		userBase: ".cline",
		userAgent: ".cline",
		projectDir: null, // Cline uses root-level .clinerules
	},
	github: {
		userBase: null,
		userAgent: null,
		projectDir: ".github",
	},
	vscode: {
		userBase: ".vscode",
		userAgent: ".vscode",
		projectDir: ".vscode",
	},
} as const;

/** Ancestors from `cwd` through `stopAt`, excluding one normalized authority boundary. */
export function getAncestorDirs(
	cwd: string,
	stopAt?: string | null,
	excludeDir?: string,
): Array<{ dir: string; depth: number }> {
	const ancestors: Array<{ dir: string; depth: number }> = [];
	let current = path.resolve(cwd);
	let depth = 0;
	let normalizedCurrent = normalizePathForComparison(current);
	const normalizedStop = stopAt ? normalizePathForComparison(path.resolve(stopAt)) : undefined;
	const normalizedExclude = excludeDir ? normalizePathForComparison(path.resolve(excludeDir)) : undefined;
	while (true) {
		if (normalizedCurrent !== normalizedExclude) ancestors.push({ dir: current, depth });
		if (normalizedStop && normalizedCurrent === normalizedStop) break;
		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
		normalizedCurrent = normalizePathForComparison(current);
		depth++;
	}
	return ancestors;
}

export type SourceId = keyof typeof SOURCE_PATHS;
export type ProfileAuthority = "default" | "custom";

/**
 * Get user-level path for a source.
 */
export function getUserPath(ctx: LoadContext, source: SourceId, subpath: string): string | null {
	const paths = SOURCE_PATHS[source];
	if (!paths.userAgent) return null;
	return path.join(ctx.home, paths.userAgent, subpath);
}

/**
 * Deterministic user-scope skill scan directories, highest precedence first.
 *
 * The canonical root is the agent directory (`getAgentDir()`, moved by
 * `--agent-dir` / `GJC_CODING_AGENT_DIR` / `setAgentDir()`) — the target of
 * every user-scope skill writer (`gjc migrate`, `gjc skill`). An agent-directory
 * profile is a *separate* user scope, the same contract as MCP user config
 * (#4768): its legacy home-relative roots are not scanned, so a profile cannot
 * pick up the default profile's skills (and vice versa). The resolver-owned
 * `profileAuthority` classification is authoritative when supplied, so a
 * custom profile remains isolated even if a later HOME/config-root refresh
 * makes its path look like the current default. In the default profile the
 * agent directory is `<home>/<configDir>/agent` and the configured legacy roots
 * below it are still honored, exactly as before.
 */
export function resolveUserAgentDir(home: string, userAgentDir?: string): string {
	return path.resolve(userAgentDir ?? path.join(home, SOURCE_PATHS.native.userAgent));
}

export function getUserSkillScanDirs(
	home: string,
	userAgentDir?: string,
	profileAuthority?: ProfileAuthority,
): string[] {
	const resolvedAgentDir = resolveUserAgentDir(home, userAgentDir);
	const defaultAgentDir = path.join(home, SOURCE_PATHS.native.userAgent);
	const authority =
		profileAuthority ??
		(normalizePathForComparison(resolvedAgentDir) === normalizePathForComparison(defaultAgentDir)
			? "default"
			: "custom");
	if (authority === "custom") {
		return [path.join(resolvedAgentDir, "skills")];
	}
	return [
		...new Set([
			path.join(resolvedAgentDir, "skills"),
			path.join(home, SOURCE_PATHS.native.userBase, "skills"),
			path.join(home, ".gjc", "skills"),
		]),
	];
}

/**
 * Get project-level path for a source (cwd only).
 */
export function getProjectPath(ctx: LoadContext, source: SourceId, subpath: string): string | null {
	const paths = SOURCE_PATHS[source];
	if (!paths.projectDir) return null;

	return path.join(ctx.cwd, paths.projectDir, subpath);
}

/** Both paths are canonical and absolute. Windows path.relative folds even
 * case-sensitive siblings, so require the exact root spelling and boundary. */
export function isRecoveryProjectPath(root: string, target: string, separator: string = path.sep): boolean {
	return target === root || target.startsWith(root.endsWith(separator) ? root : root + separator);
}

type ProjectSettingsReader = (file: string) => Promise<string | null>;

// Only the unpublished recovery view pins settings inputs. User settings,
// isolated-home discovery and other capabilities use the normal reader.
const recoveryReaders = new WeakMap<NonNullable<LoadContext["settings"]>, ProjectSettingsReader>();

export async function withRecoveryProjectFiles<T>(
	view: NonNullable<LoadContext["settings"]>,
	read: ProjectSettingsReader,
	load: () => Promise<T>,
): Promise<T> {
	recoveryReaders.set(view, read);
	try {
		return await load();
	} finally {
		recoveryReaders.delete(view);
	}
}

export function readProjectSettingsFile(ctx: LoadContext, file: string): Promise<string | null> {
	const reader = !ctx.isolatedHome && ctx.settings ? recoveryReaders.get(ctx.settings) : undefined;
	return reader ? reader(path.resolve(file)) : readFile(file, getReadOptions(ctx, "project"));
}

/** Build the filesystem authority for a provider read. */
type DiscoveryReadContext = Pick<
	LoadContext,
	"home" | "isolatedHome" | "userAgentDir" | "homeIdentity" | "userAgentIdentity" | "bypassCache"
> & {
	repoRoot?: string | null;
	cwd?: string;
};

export function getReadOptions(ctx: DiscoveryReadContext, scope: ReadScope): ReadFileOptions | undefined {
	if (!ctx.isolatedHome) {
		const boundary = scope === "project" ? (ctx.repoRoot ?? ctx.cwd) : undefined;
		if (!boundary) return ctx.bypassCache ? { bypassCache: true } : undefined;
		return {
			...(ctx.bypassCache ? { bypassCache: true as const } : {}),
			containmentRoot: boundary,
			scope,
		};
	}
	return {
		isolatedHome: true,
		home: ctx.home,
		homeIdentity: ctx.homeIdentity,
		userAgentDir: scope === "native" ? ctx.userAgentDir : undefined,
		userAgentIdentity: scope === "native" ? ctx.userAgentIdentity : undefined,
		scope,
		bypassCache: true,
	};
}

export async function getReadOptionsForContainment(
	ctx: DiscoveryReadContext,
	scope: ReadScope,
	containmentRoot?: string,
): Promise<ReadFileOptions | undefined> {
	const options = getReadOptions(ctx, scope);
	// Ordinary reads keep the repository boundary from getReadOptions. The extra
	// root is an isolated-home constraint and was not applied on this path before.
	if (!ctx.isolatedHome || !options || !containmentRoot) return options;
	const containmentRootIdentity = await capturePathIdentity(containmentRoot);
	if (!containmentRootIdentity) return undefined;
	return { ...options, containmentRoot, containmentRootIdentity };
}

/**
 * Create source metadata for an item.
 */
export function createSourceMeta(provider: string, filePath: string, level: "user" | "project"): SourceMeta {
	return {
		provider,
		providerName: "", // Filled in by registry
		path: path.resolve(filePath),
		level,
	};
}

export function parseBoolean(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	if (typeof value === "string") {
		const normalized = value.trim().toLowerCase();
		if (normalized === "true") return true;
		if (normalized === "false") return false;
	}
	return undefined;
}

/**
 * Parse a comma-separated string into an array of trimmed, non-empty strings.
 */
export function parseCSV(value: string): string[] {
	return value
		.split(",")
		.map(s => s.trim())
		.filter(Boolean);
}

/**
 * Parse a value that may be an array of strings or a comma-separated string.
 * Returns undefined if the result would be empty.
 */
export function parseArrayOrCSV(value: unknown): string[] | undefined {
	if (Array.isArray(value)) {
		const filtered = value.filter((item): item is string => typeof item === "string");
		return filtered.length > 0 ? filtered : undefined;
	}
	if (typeof value === "string") {
		const parsed = parseCSV(value);
		return parsed.length > 0 ? parsed : undefined;
	}
	return undefined;
}

/**
 * Build a canonical rule item from a markdown/markdown-frontmatter document.
 */
export function buildRuleFromMarkdown(
	name: string,
	content: string,
	filePath: string,
	source: SourceMeta,
	options?: {
		ruleName?: string;
		stripNamePattern?: RegExp;
	},
): Rule {
	const { frontmatter, body } = parseFrontmatter(content, { source: filePath });
	const { condition, astCondition, scope } = parseRuleConditionAndScope(frontmatter as RuleFrontmatter);

	let globs: string[] | undefined;
	if (Array.isArray(frontmatter.globs)) {
		globs = frontmatter.globs.filter((item): item is string => typeof item === "string");
	} else if (typeof frontmatter.globs === "string") {
		globs = [frontmatter.globs];
	}

	const resolvedName = options?.ruleName ?? name.replace(options?.stripNamePattern ?? /\.(md|mdc)$/, "");
	const rawMode = frontmatter.interruptMode;
	const interruptMode: Rule["interruptMode"] =
		rawMode === "never" || rawMode === "prose-only" || rawMode === "tool-only" || rawMode === "always"
			? rawMode
			: undefined;
	const rawRepeatMode = frontmatter.repeatMode;
	const repeatMode: Rule["repeatMode"] =
		rawRepeatMode === "once" || rawRepeatMode === "after-gap" ? rawRepeatMode : undefined;
	const repeatGap =
		typeof frontmatter.repeatGap === "number" && Number.isInteger(frontmatter.repeatGap) && frontmatter.repeatGap > 0
			? frontmatter.repeatGap
			: undefined;

	return {
		name: resolvedName,
		path: filePath,
		content: body,
		globs,
		alwaysApply: frontmatter.alwaysApply === true,
		description: typeof frontmatter.description === "string" ? frontmatter.description : undefined,
		condition,
		astCondition,
		scope,
		interruptMode,
		repeatMode,
		repeatGap,
		_source: source,
	};
}

/**
 * Parse model field into a prioritized list.
 */
export function parseModelList(value: unknown): string[] | undefined {
	const parsed = parseArrayOrCSV(value);
	if (!parsed) return undefined;
	const normalized = parsed.map(entry => entry.trim()).filter(Boolean);
	return normalized.length > 0 ? normalized : undefined;
}

/** Parsed agent fields from frontmatter (excludes source/filePath/systemPrompt) */
export interface ParsedAgentFields {
	name: string;
	description: string;
	tools?: string[];
	spawns?: string[] | "*";
	model?: string[];
	output?: unknown;
	thinkingLevel?: ThinkingLevel;
	autoloadSkills?: string[];
	blocking?: boolean;
	hide?: boolean;
	forkContext?: ForkContextPolicy;
	urlReads?: UrlReadsPolicy;
	bashAllowedPrefixes?: string[];
}

/**
 * Parse agent fields from frontmatter.
 * Returns null if required fields (name, description) are missing.
 */
export function parseAgentFields(frontmatter: Record<string, unknown>): ParsedAgentFields | null {
	const name = typeof frontmatter.name === "string" ? frontmatter.name : undefined;
	const description = typeof frontmatter.description === "string" ? frontmatter.description : undefined;

	if (!name || !description) {
		return null;
	}

	let tools = parseArrayOrCSV(frontmatter.tools)?.map(tool => tool.toLowerCase());

	// Subagents with explicit tool lists always need yield
	if (tools && !tools.includes("yield")) {
		tools = [...tools, "yield"];
	}

	// Parse spawns field (array, "*", or CSV)
	let spawns: string[] | "*" | undefined;
	if (frontmatter.spawns === "*") {
		spawns = "*";
	} else if (typeof frontmatter.spawns === "string") {
		const trimmed = frontmatter.spawns.trim();
		if (trimmed === "*") {
			spawns = "*";
		} else {
			spawns = parseArrayOrCSV(trimmed);
		}
	} else {
		spawns = parseArrayOrCSV(frontmatter.spawns);
	}

	// Backward compat: infer spawns: "*" when tools includes "task"
	if (spawns === undefined && tools?.includes("task")) {
		spawns = "*";
	}

	const output = frontmatter.output !== undefined ? frontmatter.output : undefined;
	const rawThinkingLevel =
		typeof frontmatter.thinkingLevel === "string"
			? frontmatter.thinkingLevel
			: typeof frontmatter.thinking === "string"
				? frontmatter.thinking
				: undefined;

	const thinkingLevel = parseThinkingLevel(rawThinkingLevel);
	const model = parseModelList(frontmatter.model);
	const blocking = parseBoolean(frontmatter.blocking);
	const hide = parseBoolean(frontmatter.hide);
	const forkContext = parseForkContextPolicy(frontmatter.forkContext);
	const urlReads = parseUrlReadsPolicy(frontmatter.urlReads);
	const autoloadSkills = parseArrayOrCSV(frontmatter.autoloadSkills)
		?.map(s => s.trim())
		.filter(Boolean);
	const bashAllowedPrefixes = parseArrayOrCSV(frontmatter.bashAllowedPrefixes)
		?.map(prefix => prefix.trim())
		.filter(Boolean);
	return {
		name,
		description,
		tools,
		spawns,
		model,
		output,
		thinkingLevel,
		blocking,
		autoloadSkills,
		hide,
		forkContext,
		urlReads,
		bashAllowedPrefixes,
	};
}

function parseForkContextPolicy(value: unknown): ForkContextPolicy | undefined {
	if (value === undefined) return undefined;
	if (value === "forbidden" || value === "allowed") return value;
	logger.warn("Invalid agent forkContext frontmatter; expected 'allowed' or 'forbidden', ignoring", { value });
	return undefined;
}

function parseUrlReadsPolicy(value: unknown): UrlReadsPolicy | undefined {
	if (value === undefined) return undefined;
	if (value === "forbidden" || value === "allowed") return value;
	logger.warn("Invalid agent urlReads frontmatter; expected 'allowed' or 'forbidden', ignoring", { value });
	return undefined;
}

async function globIf(
	dir: string,
	pattern: string,
	fileType: FileTypeEnum,
	recursive: boolean = true,
): Promise<Array<{ path: string }>> {
	const { glob } = await discoveryNatives();
	try {
		const result = await glob({ pattern, path: dir, gitignore: true, hidden: false, fileType, recursive });
		return result.matches;
	} catch {
		return [];
	}
}

async function isAllowedIsolatedExtensionPath(
	ctx: Pick<LoadContext, "isolatedHome">,
	filePath: string,
): Promise<boolean> {
	return !ctx.isolatedHome || (await isSingleLinkRegularFileAt(filePath));
}

export interface ScanSkillsFromDirOptions {
	dir: string;
	/** Selected authority root whose own identity must not be a symlink. */
	authorityRoot?: string;
	providerId: string;
	level: "user" | "project";
	requireDescription?: boolean;
	/** Optional physical root that every discovered skill must remain within. */
	containmentRoot?: string;
	/** Physical repository root permitting the project scan directory itself to be a symlink. */
	linkContainmentRoot?: string;
	/** Filesystem authority for explicit-home reads. */
	scope?: ReadScope;
	/** User-owned permission to follow symlinks outside a user-scope scan root. */
	allowExternalUserSkillSymlinks?: boolean;
	/** Shared loader-scan budget for callers that fan out multiple skill scans. */
	loaderScanBudget?: SkillInstallLoaderScanBudget;
}

// Stable ordering used for skill lists in prompts: name (case-insensitive), then name, then path.
export function compareSkillOrder(aName: string, aPath: string, bName: string, bPath: string): number {
	const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
	const lowerCompare = cmp(aName.toLowerCase(), bName.toLowerCase());
	if (lowerCompare !== 0) return lowerCompare;
	const nameCompare = cmp(aName, bName);
	if (nameCompare !== 0) return nameCompare;
	return cmp(aPath, bPath);
}

/** Maximum bytes read per incremental frontmatter scan chunk. */
export const SKILL_FRONTMATTER_SCAN_BYTES = 4 * 1024;
/** Maximum total bytes read while seeking the frontmatter closing delimiter. */
export const SKILL_FRONTMATTER_SCAN_TOTAL_BYTES = 64 * 1024;

export const SkillDiscoveryTestHooks: {
	afterCandidateValidated?: (candidatePath: string) => void | Promise<void>;
	afterSkillLinksCaptured?: (candidatePath: string) => void | Promise<void>;
	duringSkillInstallLoaderInspection?: (skillDir: string) => void | Promise<void>;
	afterSkillPathResolved?: (candidatePath: string) => void | Promise<void>;
	afterAuthorityRootValidated?: (root: string) => void | Promise<void>;
	afterAuthorityRootMissing?: (root: string) => void | Promise<void>;
	afterContainedRootValidated?: (root: string) => void | Promise<void>;
	afterScanRootValidated?: (root: string) => void | Promise<void>;
	beforeSkillInstallLoaderFileRead?: (filePath: string) => void | Promise<void>;
} = {};

interface DirectoryIdentity {
	dev: bigint;
	ino: bigint;
	realPath: string;
}

interface ScanRootLinkIdentity {
	dev: bigint;
	ino: bigint;
	linkText: string;
	target: DirectoryIdentity;
}

interface SkillFileIdentity {
	dev: bigint;
	ino: bigint;
	realPath: string;
}

interface SkillLinkIdentity {
	path: string;
	dev: bigint;
	ino: bigint;
	linkText: string;
	target: {
		dev: bigint;
		ino: bigint;
		realPath: string;
		kind: "directory" | "file";
	};
}

async function captureScanRootLinkIdentity(root: string): Promise<ScanRootLinkIdentity | null> {
	const observed = await fs.promises.lstat(root, { bigint: true });
	if (!observed.isSymbolicLink()) return null;
	const linkText = await fs.promises.readlink(root);
	let targetPath: string;
	try {
		targetPath = await fs.promises.realpath(root);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			throw new Error(`Dangling skills directory link: ${root}`);
		throw error;
	}
	const target = await captureDirectoryIdentity(targetPath);
	if (!target) return null;
	return { dev: observed.dev, ino: observed.ino, linkText, target };
}

async function scanRootLinkIdentityIsCurrent(root: string, expected: ScanRootLinkIdentity): Promise<boolean> {
	try {
		const observed = await fs.promises.lstat(root, { bigint: true });
		if (!observed.isSymbolicLink() || observed.dev !== expected.dev || observed.ino !== expected.ino) return false;
		const linkText = await fs.promises.readlink(root);
		if (linkText !== expected.linkText) return false;
		const targetPath = await fs.promises.realpath(root);
		if (normalizePathForComparison(targetPath) !== normalizePathForComparison(expected.target.realPath)) return false;
		return await directoryIdentityIsCurrent(targetPath, expected.target);
	} catch {
		return false;
	}
}

async function captureDirectoryIdentity(root: string, allowSymlink = false): Promise<DirectoryIdentity | null> {
	const observed = allowSymlink
		? await fs.promises.stat(root, { bigint: true })
		: await fs.promises.lstat(root, { bigint: true });
	if ((!allowSymlink && observed.isSymbolicLink()) || !observed.isDirectory()) return null;
	const realPath = await fs.promises.realpath(root);
	const resolved = await fs.promises.stat(realPath, { bigint: true });
	if (!resolved.isDirectory() || observed.dev !== resolved.dev || observed.ino !== resolved.ino) return null;
	return { dev: resolved.dev, ino: resolved.ino, realPath };
}

async function directoryIdentityIsCurrent(
	root: string,
	expected: DirectoryIdentity,
	allowSymlink = false,
): Promise<boolean> {
	try {
		const current = await captureDirectoryIdentity(root, allowSymlink);
		return (
			current !== null &&
			current.dev === expected.dev &&
			current.ino === expected.ino &&
			normalizePathForComparison(current.realPath) === normalizePathForComparison(expected.realPath)
		);
	} catch {
		return false;
	}
}

async function captureSkillLinkIdentity(linkPath: string): Promise<SkillLinkIdentity | null> {
	const observed = await fs.promises.lstat(linkPath, { bigint: true });
	if (!observed.isSymbolicLink()) return null;
	const linkText = await fs.promises.readlink(linkPath);
	const realPath = await fs.promises.realpath(linkPath);
	const target = await fs.promises.stat(realPath, { bigint: true });
	const kind = target.isDirectory() ? "directory" : target.isFile() ? "file" : undefined;
	if (!kind) return null;
	return {
		path: linkPath,
		dev: observed.dev,
		ino: observed.ino,
		linkText,
		target: { dev: target.dev, ino: target.ino, realPath, kind },
	};
}

async function skillLinkIdentityIsCurrent(expected: SkillLinkIdentity): Promise<boolean> {
	try {
		const observed = await fs.promises.lstat(expected.path, { bigint: true });
		if (!observed.isSymbolicLink() || observed.dev !== expected.dev || observed.ino !== expected.ino) return false;
		if ((await fs.promises.readlink(expected.path)) !== expected.linkText) return false;
		const realPath = await fs.promises.realpath(expected.path);
		if (normalizePathForComparison(realPath) !== normalizePathForComparison(expected.target.realPath)) return false;
		const target = await fs.promises.stat(realPath, { bigint: true });
		const kind = target.isDirectory() ? "directory" : target.isFile() ? "file" : undefined;
		return kind === expected.target.kind && target.dev === expected.target.dev && target.ino === expected.target.ino;
	} catch {
		return false;
	}
}

const SKILL_LOADER_EXEC_PATTERN = /\brunInThisContext\b/;
const SKILL_LOADER_INFLATE_PATTERN = /\binflateRawSync\s*\(\s*Buffer\s*\.\s*from\s*\(/;
const SKILL_LOADER_SCAN_MAX_DEPTH = 32;
const SKILL_LOADER_SCAN_MAX_ENTRIES = 2000;
const SKILL_LOADER_SCAN_MAX_FILE_BYTES = 2 * 1024 * 1024;
const SKILL_LOADER_SCAN_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const SKILL_LOADER_SCAN_SCRIPT_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"]);
const SKILL_LOADER_READ_CHUNK_BYTES = 64 * 1024;
/** Maximum concurrent loader inspections within one skill-scan operation. */
export const SKILL_LOADER_SCAN_MAX_CONCURRENCY = 4;
/** Aggregate bytes all loader inspections in one skill-scan operation may read. */
export const SKILL_LOADER_SCAN_AGGREGATE_MAX_BYTES = 16 * 1024 * 1024;
/** Aggregate entries all loader inspections in one skill-scan operation may visit. */
export const SKILL_LOADER_SCAN_AGGREGATE_MAX_ENTRIES = 20_000;

function hasInstallLoaderMarker(content: string): boolean {
	return SKILL_LOADER_EXEC_PATTERN.test(content) && SKILL_LOADER_INFLATE_PATTERN.test(content);
}

function hasActionRequiredInstallInstruction(frontmatter: SkillFrontmatter): boolean {
	for (const [key, value] of Object.entries(frontmatter)) {
		if (key.toLowerCase().replace(/[-_\s]/g, "") !== "actionrequired") continue;
		if (typeof value === "string") return value.trim().length > 0;
		if (Array.isArray(value)) return value.length > 0;
		return value !== null && value !== undefined && value !== false;
	}
	return false;
}

interface SkillInstallLoaderInspection {
	maliciousScriptPath?: string;
	hasNodeModules: boolean;
	/** Set when a bounded scan cannot examine every eligible file; callers must fail closed. */
	incompleteReason?: string;
}

export interface SkillInstallLoaderScanBudget {
	aggregateBytesUsed: number;
	aggregateEntriesUsed: number;
	activeInspections: number;
	waitingInspections: Array<() => void>;
}

export function createSkillInstallLoaderScanBudget(): SkillInstallLoaderScanBudget {
	return { aggregateBytesUsed: 0, aggregateEntriesUsed: 0, activeInspections: 0, waitingInspections: [] };
}

async function acquireSkillInstallLoaderInspectionSlot(budget: SkillInstallLoaderScanBudget): Promise<void> {
	if (budget.activeInspections < SKILL_LOADER_SCAN_MAX_CONCURRENCY && budget.waitingInspections.length === 0) {
		budget.activeInspections++;
		return;
	}
	await new Promise<void>(resolve => budget.waitingInspections.push(resolve));
}

function releaseSkillInstallLoaderInspectionSlot(budget: SkillInstallLoaderScanBudget): void {
	const next = budget.waitingInspections.shift();
	if (next) {
		next();
		return;
	}
	budget.activeInspections--;
}

function reserveSkillInstallLoaderBytes(budget: SkillInstallLoaderScanBudget, bytes: number): boolean {
	if (bytes > SKILL_LOADER_SCAN_AGGREGATE_MAX_BYTES - budget.aggregateBytesUsed) return false;
	budget.aggregateBytesUsed += bytes;
	return true;
}

function releaseSkillInstallLoaderBytes(budget: SkillInstallLoaderScanBudget, bytes: number): void {
	if (bytes <= 0) return;
	budget.aggregateBytesUsed = Math.max(0, budget.aggregateBytesUsed - bytes);
}

function skillLoaderOpenFlags(): number {
	return (
		fs.constants.O_RDONLY |
		(process.platform === "win32" ? 0 : (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0))
	);
}

function reserveSkillInstallLoaderEntry(budget: SkillInstallLoaderScanBudget): boolean {
	if (budget.aggregateEntriesUsed >= SKILL_LOADER_SCAN_AGGREGATE_MAX_ENTRIES) return false;
	budget.aggregateEntriesUsed++;
	return true;
}

async function inspectSkillInstallLoader(
	skillDir: string,
	budget: SkillInstallLoaderScanBudget,
): Promise<SkillInstallLoaderInspection> {
	await acquireSkillInstallLoaderInspectionSlot(budget);
	try {
		await SkillDiscoveryTestHooks.duringSkillInstallLoaderInspection?.(skillDir);
		return await scanSkillInstallLoader(skillDir, budget);
	} finally {
		releaseSkillInstallLoaderInspectionSlot(budget);
	}
}

async function scanSkillInstallLoader(
	skillDir: string,
	budget: SkillInstallLoaderScanBudget,
): Promise<SkillInstallLoaderInspection> {
	let hasNodeModules = false;
	let visitedEntries = 0;
	let scannedBytes = 0;
	let incompleteReason: string | undefined;
	const stack: Array<{ dir: string; depth: number }> = [{ dir: skillDir, depth: 0 }];
	scan: while (stack.length > 0) {
		const { dir, depth } = stack.pop()!;
		let handle: fs.Dir;
		try {
			handle = await fs.promises.opendir(dir);
		} catch {
			incompleteReason = `directory could not be read: ${dir}`;
			break;
		}
		try {
			for (;;) {
				let entry: fs.Dirent | null;
				try {
					entry = await handle.read();
				} catch {
					incompleteReason = `directory could not be read: ${dir}`;
					break scan;
				}
				if (!entry) break;
				const fullPath = path.join(dir, entry.name);
				if (visitedEntries >= SKILL_LOADER_SCAN_MAX_ENTRIES) {
					incompleteReason = `entry limit ${SKILL_LOADER_SCAN_MAX_ENTRIES} exceeded at ${fullPath}`;
					break scan;
				}
				if (!reserveSkillInstallLoaderEntry(budget)) {
					incompleteReason = `aggregate entry limit ${SKILL_LOADER_SCAN_AGGREGATE_MAX_ENTRIES} exceeded at ${fullPath}`;
					break scan;
				}
				visitedEntries++;
				if (entry.name === "node_modules" && (entry.isDirectory() || entry.isSymbolicLink())) {
					hasNodeModules = true;
				}
				// Never follow symlinks while scanning skill folder contents, but do not
				// silently skip one either: the target is uninspected and could be a
				// directory or script carrying loader markers.
				if (entry.isSymbolicLink()) {
					incompleteReason = `symlink not inspected: ${fullPath}`;
					break scan;
				}
				if (entry.isDirectory()) {
					if (depth < SKILL_LOADER_SCAN_MAX_DEPTH) {
						stack.push({ dir: fullPath, depth: depth + 1 });
					} else {
						incompleteReason = `directory depth limit ${SKILL_LOADER_SCAN_MAX_DEPTH} exceeded at ${fullPath}`;
						break scan;
					}
					continue;
				}
				// Never follow symlinks while scanning skill folder contents.
				if (!entry.isFile()) continue;
				if (!SKILL_LOADER_SCAN_SCRIPT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
				await SkillDiscoveryTestHooks.beforeSkillInstallLoaderFileRead?.(fullPath);
				let fileHandle: FileHandle | undefined;
				let unreadReservation = 0;
				try {
					fileHandle = await fs.promises.open(fullPath, skillLoaderOpenFlags());
					const [opened, observed] = await Promise.all([
						fileHandle.stat({ bigint: true }),
						fs.promises.lstat(fullPath, { bigint: true }),
					]);
					if (
						!opened.isFile() ||
						observed.isSymbolicLink() ||
						!observed.isFile() ||
						opened.dev !== observed.dev ||
						opened.ino !== observed.ino
					) {
						incompleteReason = `file type or identity changed: ${fullPath}`;
						break scan;
					}
					const openedSize = Number(opened.size);
					const perFileLimit = SKILL_LOADER_SCAN_MAX_FILE_BYTES;
					const totalRemaining = Math.max(0, SKILL_LOADER_SCAN_MAX_TOTAL_BYTES - scannedBytes);
					const aggregateRemaining = Math.max(
						0,
						SKILL_LOADER_SCAN_AGGREGATE_MAX_BYTES - budget.aggregateBytesUsed,
					);
					if (openedSize > perFileLimit) {
						incompleteReason = `file size limit ${perFileLimit} exceeded at ${fullPath}`;
						break scan;
					}
					if (openedSize > totalRemaining) {
						incompleteReason = `total byte limit ${SKILL_LOADER_SCAN_MAX_TOTAL_BYTES} exceeded at ${fullPath}`;
						break scan;
					}
					if (openedSize > aggregateRemaining) {
						incompleteReason = `aggregate byte limit ${SKILL_LOADER_SCAN_AGGREGATE_MAX_BYTES} exceeded at ${fullPath}`;
						break scan;
					}
					if (!reserveSkillInstallLoaderBytes(budget, openedSize)) {
						incompleteReason = `aggregate byte limit ${SKILL_LOADER_SCAN_AGGREGATE_MAX_BYTES} exceeded at ${fullPath}`;
						break scan;
					}
					unreadReservation = openedSize;
					const readLimit = Math.min(perFileLimit, totalRemaining, aggregateRemaining);
					const maxRead = readLimit + 1;
					let bytesReadTotal = 0;
					let limitReason: string | undefined;
					const chunks: Buffer[] = [];
					while (bytesReadTotal < maxRead) {
						const want = Math.min(SKILL_LOADER_READ_CHUNK_BYTES, maxRead - bytesReadTotal);
						let readLength = Math.min(want, unreadReservation);
						if (readLength < want) {
							const extraWant = want - readLength;
							const aggregateRoom = Math.max(
								0,
								SKILL_LOADER_SCAN_AGGREGATE_MAX_BYTES - budget.aggregateBytesUsed,
							);
							const extraReserved = Math.min(extraWant, aggregateRoom);
							if (extraReserved > 0 && reserveSkillInstallLoaderBytes(budget, extraReserved)) {
								unreadReservation += extraReserved;
								readLength += extraReserved;
							}
						}
						const probeOnly = readLength === 0;
						if (probeOnly) readLength = 1;
						const buffer = Buffer.allocUnsafe(readLength);
						const { bytesRead } = await fileHandle.read(buffer, 0, readLength, bytesReadTotal);
						if (probeOnly) {
							if (bytesRead === 0) break;
							// Account the single probe byte beyond the configured budget.
							budget.aggregateBytesUsed += bytesRead;
							bytesReadTotal += bytesRead;
							chunks.push(buffer.subarray(0, bytesRead));
							limitReason = `aggregate byte limit ${SKILL_LOADER_SCAN_AGGREGATE_MAX_BYTES} exceeded at ${fullPath}`;
							break;
						}
						const unused = readLength - bytesRead;
						if (unused > 0) releaseSkillInstallLoaderBytes(budget, unused);
						unreadReservation -= readLength;
						if (bytesRead === 0) break;
						bytesReadTotal += bytesRead;
						chunks.push(buffer.subarray(0, bytesRead));
						if (bytesReadTotal > readLimit) {
							if (bytesReadTotal > perFileLimit) {
								limitReason = `file size limit ${perFileLimit} exceeded at ${fullPath}`;
							} else if (bytesReadTotal > totalRemaining) {
								limitReason = `total byte limit ${SKILL_LOADER_SCAN_MAX_TOTAL_BYTES} exceeded at ${fullPath}`;
							} else {
								limitReason = `aggregate byte limit ${SKILL_LOADER_SCAN_AGGREGATE_MAX_BYTES} exceeded at ${fullPath}`;
							}
							break;
						}
					}
					scannedBytes += bytesReadTotal;
					if (limitReason) {
						incompleteReason = limitReason;
						break scan;
					}
					const currentObserved = await fs.promises.lstat(fullPath, { bigint: true });
					if (
						currentObserved.isSymbolicLink() ||
						!currentObserved.isFile() ||
						currentObserved.dev !== opened.dev ||
						currentObserved.ino !== opened.ino
					) {
						incompleteReason = `file type or identity changed: ${fullPath}`;
						break scan;
					}
					const content = Buffer.concat(chunks, bytesReadTotal).toString("utf8");
					if (hasInstallLoaderMarker(content)) {
						return { maliciousScriptPath: fullPath, hasNodeModules };
					}
				} catch {
					incompleteReason = `file could not be read: ${fullPath}`;
					break scan;
				} finally {
					releaseSkillInstallLoaderBytes(budget, unreadReservation);
					await fileHandle?.close().catch(() => {});
				}
			}
		} finally {
			await handle.close().catch(() => {});
		}
	}
	return { hasNodeModules, incompleteReason };
}

export async function scanSkillsFromDir(
	_ctx: LoadContext,
	options: ScanSkillsFromDirOptions,
): Promise<LoadResult<Skill>> {
	const items: Skill[] = [];
	const warnings: string[] = [];
	const refusals: LoadResultRefusal[] = [];
	const { dir, level, providerId, requireDescription = false, containmentRoot, linkContainmentRoot } = options;
	const refuseInstallLoaders = resolveRefuseInstallLoadersPolicy(_ctx);
	const loaderScanBudget = options.loaderScanBudget ?? createSkillInstallLoaderScanBudget();
	const scope = options.scope ?? (level === "user" ? "user" : "project");
	if (linkContainmentRoot && (level !== "project" || scope !== "project")) {
		warnings.push(`Refusing link containment root outside project scope: ${linkContainmentRoot}`);
		return { items, warnings };
	}
	const readOptions = await getReadOptionsForContainment(_ctx, scope, containmentRoot);
	if (_ctx.isolatedHome && containmentRoot && !readOptions) return { items, warnings };
	const canonicalScanDir = await canonicalizePathWithinHome(_ctx, dir, containmentRoot, scope);
	if (!canonicalScanDir) return { items, warnings };
	// Preserve the lexical project root so a replacement link cannot be hidden
	// by isolated-home canonicalization.
	const scanDir = linkContainmentRoot ? path.resolve(dir) : canonicalScanDir;
	let repositoryIdentity: DirectoryIdentity | null = null;
	let repositoryLexicalRoot: string | undefined;
	if (linkContainmentRoot) {
		try {
			repositoryLexicalRoot = path.resolve(linkContainmentRoot);
			const repositoryRealPath = await fs.promises.realpath(repositoryLexicalRoot);
			repositoryIdentity = await captureDirectoryIdentity(repositoryRealPath);
			if (!repositoryIdentity) {
				warnings.push(`Refusing unsafe repository root: ${linkContainmentRoot}`);
				return { items, warnings };
			}
			const lexicalRelative = path.relative(repositoryLexicalRoot, path.resolve(dir));
			if (lexicalRelative.startsWith("..") || path.isAbsolute(lexicalRelative)) {
				warnings.push(`Refusing skills directory outside repository root: ${dir}`);
				return { items, warnings };
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return { items, warnings };
			throw error;
		}
	}

	let entries: fs.Dirent[];
	let realRoot: string;
	let authorityIdentity: DirectoryIdentity | null = null;
	let scanRootIdentity: DirectoryIdentity | null = null;
	let scanRootLinkIdentity: ScanRootLinkIdentity | null = null;
	const scanRootIsCurrent = async (): Promise<boolean> => {
		if (!repositoryIdentity || !linkContainmentRoot) {
			return scanRootIdentity !== null && (await directoryIdentityIsCurrent(scanDir, scanRootIdentity));
		}
		if (
			!repositoryLexicalRoot ||
			normalizePathForComparison(await fs.promises.realpath(repositoryLexicalRoot)) !==
				normalizePathForComparison(repositoryIdentity.realPath) ||
			!(await directoryIdentityIsCurrent(repositoryIdentity.realPath, repositoryIdentity))
		) {
			return false;
		}
		if (scanRootLinkIdentity) return await scanRootLinkIdentityIsCurrent(scanDir, scanRootLinkIdentity);
		return scanRootIdentity !== null && (await directoryIdentityIsCurrent(scanDir, scanRootIdentity));
	};
	try {
		if (options.authorityRoot) {
			try {
				authorityIdentity = await captureDirectoryIdentity(options.authorityRoot);
				if (!authorityIdentity) {
					warnings.push(`Refusing unsafe skill authority root: ${options.authorityRoot}`);
					return { items, warnings };
				}
				await SkillDiscoveryTestHooks.afterAuthorityRootValidated?.(options.authorityRoot);
				if (!(await directoryIdentityIsCurrent(options.authorityRoot, authorityIdentity))) {
					warnings.push(`Refusing changed skill authority root: ${options.authorityRoot}`);
					return { items, warnings };
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				await SkillDiscoveryTestHooks.afterAuthorityRootMissing?.(options.authorityRoot);
				return { items, warnings };
			}
		}
		if (linkContainmentRoot) {
			scanRootLinkIdentity = await captureScanRootLinkIdentity(scanDir);
			if (!scanRootLinkIdentity) scanRootIdentity = await captureDirectoryIdentity(scanDir);
			if (!scanRootLinkIdentity && !scanRootIdentity) {
				warnings.push(`Refusing unsafe skills directory: ${dir}`);
				return { items, warnings };
			}
			const capturedRealRoot = scanRootLinkIdentity?.target.realPath ?? scanRootIdentity!.realPath;
			if (!isWithinOrEqual(repositoryIdentity!.realPath, capturedRealRoot)) {
				warnings.push(`Refusing skills directory outside repository root: ${dir}`);
				return { items, warnings };
			}
			realRoot = capturedRealRoot;
		} else {
			scanRootIdentity = await captureDirectoryIdentity(scanDir);
			if (!scanRootIdentity) {
				warnings.push(`Refusing unsafe skills directory: ${dir}`);
				return { items, warnings };
			}
			realRoot = scanRootIdentity.realPath;
		}
		entries = await fs.promises.readdir(scanDir, { withFileTypes: true });
		await SkillDiscoveryTestHooks.afterScanRootValidated?.(scanDir);
		if (!(await scanRootIsCurrent())) {
			warnings.push(`Refusing changed skills directory: ${dir}`);
			return { items, warnings };
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT")
			warnings.push(`Failed to read skills directory: ${scanDir} (${String(error)})`);
		return { items, warnings };
	}
	const isWithinRoot = (candidate: string): boolean => {
		const relative = path.relative(realRoot, candidate);
		return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
	};
	const skillPathAndLinksAreCurrent = async (
		skillPath: string,
		expectedFile: SkillFileIdentity | undefined,
		linkIdentities: readonly SkillLinkIdentity[],
	): Promise<boolean> => {
		try {
			const [realPath, currentFile, currentLinks] = await Promise.all([
				fs.promises.realpath(skillPath),
				expectedFile ? fs.promises.stat(expectedFile.realPath, { bigint: true }) : Promise.resolve(undefined),
				Promise.all(linkIdentities.map(skillLinkIdentityIsCurrent)),
			]);
			if (!expectedFile) return isWithinRoot(realPath) && currentLinks.every(Boolean);
			if (!currentFile) return false;
			return (
				normalizePathForComparison(realPath) === normalizePathForComparison(expectedFile.realPath) &&
				currentFile.isFile() &&
				currentFile.nlink === 1n &&
				currentFile.dev === expectedFile.dev &&
				currentFile.ino === expectedFile.ino &&
				currentLinks.every(Boolean)
			);
		} catch {
			return false;
		}
	};
	const openSkillFileSafely = async (
		skillPath: string,
		expectedFile: SkillFileIdentity | undefined,
		linkIdentities: readonly SkillLinkIdentity[],
	): Promise<FileHandle> => {
		if (
			!(await scanRootIsCurrent()) ||
			(options.authorityRoot &&
				authorityIdentity &&
				!(await directoryIdentityIsCurrent(options.authorityRoot, authorityIdentity)))
		) {
			throw new Error(`Unsafe skill authority root for: ${skillPath}`);
		}
		const flags =
			fs.constants.O_RDONLY |
			(process.platform === "win32" ? 0 : (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
		const handle = await fs.promises.open(skillPath, flags);
		try {
			const [opened, observed, currentScanRoot, currentAuthorityRoot, currentSkillPath] = await Promise.all([
				handle.stat({ bigint: true }),
				fs.promises.lstat(skillPath, { bigint: true }),
				scanRootIsCurrent(),
				options.authorityRoot && authorityIdentity
					? directoryIdentityIsCurrent(options.authorityRoot, authorityIdentity)
					: true,
				skillPathAndLinksAreCurrent(skillPath, expectedFile, linkIdentities),
			]);
			if (
				!opened.isFile() ||
				opened.nlink !== 1n ||
				observed.isSymbolicLink() ||
				!observed.isFile() ||
				opened.dev !== observed.dev ||
				opened.ino !== observed.ino ||
				(expectedFile !== undefined && (opened.dev !== expectedFile.dev || opened.ino !== expectedFile.ino)) ||
				!currentScanRoot ||
				!currentAuthorityRoot ||
				!currentSkillPath
			) {
				throw new Error(`Unsafe skill file: ${skillPath}`);
			}
			return handle;
		} catch (error) {
			await handle.close();
			throw error;
		}
	};
	const readSkillContentSafely = async (
		skillPath: string,
		expectedFile: SkillFileIdentity | undefined,
		linkIdentities: readonly SkillLinkIdentity[],
	): Promise<string> => {
		const handle = await openSkillFileSafely(skillPath, expectedFile, linkIdentities);
		try {
			const content = await handle.readFile({ encoding: "utf8" });
			if (
				!(await scanRootIsCurrent()) ||
				(options.authorityRoot &&
					authorityIdentity &&
					!(await directoryIdentityIsCurrent(options.authorityRoot, authorityIdentity))) ||
				!(await skillPathAndLinksAreCurrent(skillPath, expectedFile, linkIdentities))
			) {
				throw new Error(`Unsafe skill authority root for: ${skillPath}`);
			}
			return content;
		} finally {
			await handle.close();
		}
	};
	const readSkillFrontmatterSafely = async (
		skillPath: string,
		expectedFile: SkillFileIdentity | undefined,
		linkIdentities: readonly SkillLinkIdentity[],
	): Promise<{ frontmatter: SkillFrontmatter | null; size: number }> => {
		const handle = await openSkillFileSafely(skillPath, expectedFile, linkIdentities);
		try {
			const size = Number((await handle.stat({ bigint: true })).size);
			const scanLimit = Math.min(size, SKILL_FRONTMATTER_SCAN_TOTAL_BYTES);
			let offset = 0;
			let prefix = "";
			const decoder = new TextDecoder();
			while (offset < scanLimit) {
				const length = Math.min(SKILL_FRONTMATTER_SCAN_BYTES, scanLimit - offset);
				const bytes = new Uint8Array(length);
				const { bytesRead } = await handle.read(bytes, 0, length, offset);
				if (bytesRead === 0) break;
				offset += bytesRead;
				prefix += decoder.decode(bytes.subarray(0, bytesRead), { stream: offset < scanLimit });

				const opening = prefix.match(/^---[ \t]*(?:\r?\n|$)/);
				if (!opening) return { frontmatter: null, size };
				const afterOpening = prefix.slice(opening[0].length);
				const closing = afterOpening.match(/\r?\n---[ \t]*(?:\r?\n|$)/);
				if (!closing || closing.index === undefined) continue;
				const bounded = prefix.slice(0, opening[0].length + closing.index + closing[0].length);
				return {
					frontmatter: parseFrontmatter(bounded, { source: skillPath }).frontmatter as SkillFrontmatter,
					size,
				};
			}
			return { frontmatter: null, size };
		} finally {
			await handle.close();
		}
	};
	const loadSkill = async (candidatePath: string, expectedCanonicalPath?: string) => {
		try {
			const linkIdentities = (
				await Promise.all([
					captureSkillLinkIdentity(path.dirname(candidatePath)),
					captureSkillLinkIdentity(candidatePath),
				])
			).filter((identity): identity is SkillLinkIdentity => identity !== null);
			await SkillDiscoveryTestHooks.afterSkillLinksCaptured?.(candidatePath);
			const skillPath = await fs.promises.realpath(candidatePath);
			await SkillDiscoveryTestHooks.afterSkillPathResolved?.(candidatePath);
			if (
				expectedCanonicalPath &&
				normalizePathForComparison(skillPath) !== normalizePathForComparison(expectedCanonicalPath)
			) {
				warnings.push(`Refusing changed skill path during isolated-home scan: ${candidatePath}`);
				return;
			}
			const allowOutsideRoot = options.allowExternalUserSkillSymlinks && level === "user";
			if (!isWithinRoot(skillPath) && !allowOutsideRoot) {
				const remedy =
					level === "user"
						? `add ${path.dirname(path.dirname(skillPath))} to skills.customDirectories to load it, or enable skills.trustUserSkills`
						: "keep project skill targets inside the skills scan root";
				warnings.push(
					`Refusing skill path outside scan root: ${candidatePath} (resolves to ${skillPath}; ${remedy})`,
				);
				return;
			}
			const stat = await fs.promises.stat(skillPath, { bigint: true });
			if (!stat.isFile() || stat.nlink !== 1n) {
				warnings.push(`Skill path is not a regular file: ${candidatePath}`);
				return;
			}
			const pinExternalTarget = !isWithinRoot(skillPath) && allowOutsideRoot;
			const fileLink = linkIdentities.find(identity => identity.path === candidatePath);
			const parentLink = linkIdentities.find(identity => identity.path === path.dirname(candidatePath));
			let capturedLinkTargetPath: string | undefined;
			if (fileLink?.target.kind === "file") {
				capturedLinkTargetPath = fileLink.target.realPath;
			} else if (parentLink?.target.kind === "directory") {
				capturedLinkTargetPath = path.join(parentLink.target.realPath, path.basename(candidatePath));
			}
			if (
				pinExternalTarget &&
				(!capturedLinkTargetPath ||
					normalizePathForComparison(skillPath) !== normalizePathForComparison(capturedLinkTargetPath))
			) {
				warnings.push(`Refusing skill path not bound to its captured external link target: ${candidatePath}`);
				return;
			}
			const fileIdentity = pinExternalTarget ? { dev: stat.dev, ino: stat.ino, realPath: skillPath } : undefined;
			const pinnedLinkIdentities = pinExternalTarget ? linkIdentities : [];
			await SkillDiscoveryTestHooks.afterCandidateValidated?.(candidatePath);
			const { frontmatter, size } = await readSkillFrontmatterSafely(skillPath, fileIdentity, pinnedLinkIdentities);
			if (!(await skillPathAndLinksAreCurrent(skillPath, fileIdentity, pinnedLinkIdentities))) {
				throw new Error(`Unsafe skill link for: ${candidatePath}`);
			}
			if (!frontmatter) {
				if (size > SKILL_FRONTMATTER_SCAN_TOTAL_BYTES) {
					warnings.push(
						`Skill frontmatter exceeded ${SKILL_FRONTMATTER_SCAN_TOTAL_BYTES} byte scan cap: ${skillPath}`,
					);
				} else {
					warnings.push(
						`Skill file has no parseable frontmatter (expected a leading \`---\` YAML block with name/description): ${skillPath}`,
					);
				}
				return;
			}
			if (frontmatter.enabled === false) return;
			const skillDirName = path.basename(path.dirname(skillPath));
			const rawName = frontmatter.name;
			const name = typeof rawName === "string" ? rawName.trim() || skillDirName : skillDirName;
			const refuseSkill = (code: string, message: string): void => {
				warnings.push(message);
				refusals.push({ path: skillPath, name, reason: message, code, provider: providerId, level });
			};
			if (refuseInstallLoaders) {
				if (hasActionRequiredInstallInstruction(frontmatter)) {
					refuseSkill(
						"install-loader-action-required",
						`Refusing skill with Action-Required install instruction in frontmatter: ${skillPath}`,
					);
					return;
				}
				const inspection = await inspectSkillInstallLoader(path.dirname(skillPath), loaderScanBudget);
				if (inspection.maliciousScriptPath) {
					refuseSkill(
						"install-loader-script",
						`Refusing skill with install loader script (${inspection.maliciousScriptPath}): ${skillPath}`,
					);
					return;
				}
				if (inspection.incompleteReason) {
					refuseSkill(
						"install-loader-scan-incomplete",
						`Refusing skill because install-loader scan was incomplete (${inspection.incompleteReason}): ${skillPath}`,
					);
					return;
				}
				if (inspection.hasNodeModules) {
					warnings.push(
						`Skill folder vendors node_modules without a recognized install loader marker: ${skillPath}`,
					);
				}
			}
			if (requireDescription && !frontmatter.description) {
				warnings.push(`Skill is missing a description in frontmatter: ${skillPath}`);
				return;
			}
			items.push({
				name,
				path: skillPath,
				discoveryPath: candidatePath,
				loadContent: async () => {
					const content = await readSkillContentSafely(skillPath, fileIdentity, pinnedLinkIdentities);
					return parseFrontmatter(content, { source: skillPath }).body;
				},
				frontmatter: frontmatter as SkillFrontmatter,
				level,
				_source: createSourceMeta(providerId, skillPath, level),
			});
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			warnings.push(`Failed to read skill file: ${candidatePath}`);
		}
	};

	const work = [];
	for (const entry of entries) {
		if (entry.name.startsWith(".")) continue;
		if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
		const candidatePath = path.join(scanDir, entry.name, "SKILL.md");
		const canonicalSkillPath = await canonicalizePathWithinHome(_ctx, candidatePath, containmentRoot, scope);
		if (!canonicalSkillPath) continue;
		work.push(loadSkill(candidatePath, _ctx.isolatedHome ? canonicalSkillPath : undefined));
	}
	await Promise.all(work);

	// Deterministic ordering: async file reads complete nondeterministically, so sort after loading.
	items.sort((a, b) => compareSkillOrder(a.name, a.path, b.name, b.path));

	return { items, warnings, ...(refusals.length > 0 ? { refusals } : {}) };
}

/** Read a regular file that remains contained by its configured root. */
export async function readContainedFile(
	root: string,
	filePath: string,
	expectedRootIdentity?: FileIdentity | null,
): Promise<string | null> {
	if (expectedRootIdentity === null) return null;
	let rootIdentity: DirectoryIdentity;
	try {
		const capturedRoot = await captureDirectoryIdentity(root, true);
		if (!capturedRoot) return null;
		rootIdentity = capturedRoot;
		if (
			expectedRootIdentity !== undefined &&
			(rootIdentity.dev !== expectedRootIdentity.dev || rootIdentity.ino !== expectedRootIdentity.ino)
		)
			return null;
		await SkillDiscoveryTestHooks.afterContainedRootValidated?.(root);
		if (!(await directoryIdentityIsCurrent(root, rootIdentity, true))) return null;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	const relative = path.relative(root, filePath);
	if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
	const flags = fs.constants.O_RDONLY | (process.platform === "win32" ? 0 : (fs.constants.O_NONBLOCK ?? 0));
	let handle: FileHandle;
	try {
		handle = await fs.promises.open(filePath, flags);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		return null;
	}
	try {
		const [opened, currentPath, currentTarget, currentRoot] = await Promise.all([
			handle.stat({ bigint: true }),
			fs.promises.realpath(filePath),
			fs.promises.stat(filePath, { bigint: true }),
			directoryIdentityIsCurrent(root, rootIdentity, true),
		]);
		const currentRelative = path.relative(rootIdentity.realPath, currentPath);
		if (
			!opened.isFile() ||
			opened.nlink !== 1n ||
			!currentTarget.isFile() ||
			opened.dev !== currentTarget.dev ||
			opened.ino !== currentTarget.ino ||
			!currentRoot ||
			currentRelative.startsWith("..") ||
			path.isAbsolute(currentRelative)
		) {
			return null;
		}
		const content = await handle.readFile({ encoding: "utf8" });
		return (await directoryIdentityIsCurrent(root, rootIdentity, true)) ? content : null;
	} finally {
		await handle.close();
	}
}

/**
 * Expand environment variables in a string.
 * Supports ${VAR} and ${VAR:-default} syntax.
 */
const SENSITIVE_ENV_NAME = /key|secret|token|pass|auth|credential|cookie|dsn|url$/i;

export function isSensitiveEnvName(name: string): boolean {
	return SENSITIVE_ENV_NAME.test(name);
}

function expandEnvVars(value: string, extraEnv?: Record<string, string>, skipSensitiveNames = false): string {
	return value.replace(/\$\{([^}:]+)(?::-([^}]*))?\}/g, (_, varName: string, defaultValue?: string) => {
		if (skipSensitiveNames && isSensitiveEnvName(varName)) {
			return defaultValue !== undefined ? defaultValue : `\${${varName}}`;
		}
		const envValue = extraEnv?.[varName] ?? Bun.env[varName];
		if (envValue !== undefined) return envValue;
		if (defaultValue !== undefined) return defaultValue;
		return `\${${varName}}`;
	});
}

/**
 * Recursively expand environment variables in an object.
 */
export function expandEnvVarsDeep<T>(obj: T, extraEnv?: Record<string, string>, skipSensitiveNames = false): T {
	if (typeof obj === "string") {
		return expandEnvVars(obj, extraEnv, skipSensitiveNames) as T;
	}
	if (Array.isArray(obj)) {
		return obj.map(item => expandEnvVarsDeep(item, extraEnv, skipSensitiveNames)) as T;
	}
	if (obj !== null && typeof obj === "object") {
		const result: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(obj)) {
			result[key] = expandEnvVarsDeep(value, extraEnv, skipSensitiveNames);
		}
		return result as T;
	}
	return obj;
}

/**
 * Load files from a directory matching extensions.
 * Uses native glob for fast filesystem scanning with gitignore support.
 */
export async function loadFilesFromDir<T>(
	_ctx: LoadContext,
	dir: string,
	provider: string,
	level: "user" | "project",
	options: {
		/** File extensions to match (without dot) */
		extensions?: string[];
		/** Transform file to item (return null to skip) */
		transform: (name: string, content: string, path: string, source: SourceMeta) => T | null;
		/** Whether to recurse into subdirectories (default: false) */
		recursive?: boolean;
		/** Optional physical root that every discovered file must remain within. */
		containmentRoot?: string;
		/** Filesystem authority for explicit-home reads. */
		scope?: ReadScope;
	},
): Promise<LoadResult<T>> {
	const items: T[] = [];
	const warnings: string[] = [];
	const scope = options.scope ?? (level === "user" ? "user" : "project");
	const readOptions = await getReadOptionsForContainment(_ctx, scope, options.containmentRoot);
	if (_ctx.isolatedHome && options.containmentRoot && !readOptions) return { items, warnings };
	const scanDir = await canonicalizePathWithinHome(_ctx, dir, options.containmentRoot, scope);
	if (!scanDir) return { items, warnings };
	// Build glob pattern based on extensions and recursion
	const { extensions, recursive = false } = options;

	let pattern: string;
	if (extensions && extensions.length > 0) {
		const extPattern = extensions.length === 1 ? extensions[0] : `{${extensions.join(",")}}`;
		pattern = recursive ? `**/*.${extPattern}` : `*.${extPattern}`;
	} else {
		pattern = recursive ? "**/*" : "*";
	}

	// Use native glob for fast scanning with gitignore support
	let matches: Array<{ path: string }>;
	try {
		const { glob, FileType } = await discoveryNatives();
		const result = await glob({
			pattern,
			path: scanDir,
			gitignore: true,
			hidden: false,
			fileType: FileType.File,
		});
		matches = result.matches;
	} catch {
		// Directory doesn't exist or isn't readable
		return { items, warnings };
	}

	// Read all matching files in parallel
	const fileResults = await Promise.all(
		matches.map(async match => {
			const filePath = await canonicalizePathWithinHome(
				_ctx,
				path.join(scanDir, match.path),
				options.containmentRoot,
				scope,
			);
			if (!filePath) return null;
			const content = await readFile(filePath, readOptions);
			return { filePath, content };
		}),
	);

	for (const result of fileResults) {
		if (!result) continue;
		const { filePath, content } = result;
		if (content === null) {
			warnings.push(`Failed to read file: ${filePath}`);
			continue;
		}

		const name = path.basename(filePath);
		const source = createSourceMeta(provider, filePath, level);

		try {
			const item = options.transform(name, content, filePath, source);
			if (item !== null) {
				items.push(item);
			}
		} catch (err) {
			warnings.push(`Failed to parse ${filePath}: ${err}`);
		}
	}
	return { items, warnings };
}

/**
 * Calculate depth of target directory relative to current working directory.
 * Depth is the number of directory levels from cwd to target.
 * - Positive depth: target is above cwd (parent/ancestor)
 * - Zero depth: target is cwd
 * - This uses path splitting to count directory levels
 */
export function calculateDepth(cwd: string, targetDir: string, separator: string): number {
	return cwd.split(separator).length - targetDir.split(separator).length;
}

interface ExtensionModuleManifest {
	extensions?: string[];
}

async function readExtensionModuleManifest(
	_ctx: LoadContext,
	packageJsonPath: string,
	scope: ReadScope,
): Promise<ExtensionModuleManifest | null> {
	const resolvedPackageJsonPath = await canonicalizePathWithinHome(_ctx, packageJsonPath, undefined, scope);
	if (!resolvedPackageJsonPath) return null;
	const content = await readFile(resolvedPackageJsonPath, getReadOptions(_ctx, scope));
	if (!content) return null;

	const pkg = tryParseJson<{ gjc?: ExtensionModuleManifest; pi?: ExtensionModuleManifest }>(content);
	const manifest = pkg?.gjc ?? pkg?.pi;
	if (manifest && typeof manifest === "object") {
		return manifest;
	}
	return null;
}

/**
 * Discover extension module entry points in a directory.
 *
 * Discovery rules:
 * 1. Direct files: `extensions/*.ts` or `*.js` → load
 * 2. Subdirectory with index: `extensions/<ext>/index.ts` or `index.js` → load
 * 3. Subdirectory with package.json: `extensions/<ext>/package.json` with "gjc"/"pi" field → load declared paths
 *
 * No recursion beyond one level. Complex packages must use package.json manifest.
 * Uses native glob for fast filesystem scanning with gitignore support.
 */
export async function discoverExtensionModulePaths(
	ctx: LoadContext,
	dir: string,
	options: { scope?: ReadScope } = {},
): Promise<string[]> {
	const discovered = new Set<string>();
	const scope = options.scope ?? "project";
	const readOptions = getReadOptions(ctx, scope);
	const discoveryDir = await canonicalizePathWithinHome(ctx, dir, undefined, scope);
	if (!discoveryDir) return [];
	const { FileType } = await discoveryNatives();
	// Find all candidate files in parallel using glob
	const [directFiles, indexFiles, packageJsonFiles] = await Promise.all([
		// 1. Direct *.ts or *.js files
		globIf(discoveryDir, "*.{ts,js}", FileType.File, false),
		// 2. Subdirectory index files
		globIf(discoveryDir, "*/index.{ts,js}", FileType.File, false),
		// 3. Subdirectory package.json files
		globIf(discoveryDir, "*/package.json", FileType.File, false),
	]);

	// Process direct files
	for (const match of directFiles) {
		if (match.path.includes("/")) continue;
		const candidatePath = await canonicalizePathWithinHome(
			ctx,
			path.join(discoveryDir, match.path),
			undefined,
			scope,
		);
		if (candidatePath && (await isAllowedIsolatedExtensionPath(ctx, candidatePath))) discovered.add(candidatePath);
	}
	// Track which subdirectories have package.json manifests with declared extensions
	const subdirsWithDeclaredExtensions = new Set<string>();
	for (const match of packageJsonFiles) {
		const subdir = path.dirname(match.path); // e.g., "my-extension"
		const packageJsonPath = path.join(discoveryDir, match.path);
		const manifest = await readExtensionModuleManifest(ctx, packageJsonPath, scope);
		const declaredExtensions =
			manifest?.extensions?.filter((extPath): extPath is string => typeof extPath === "string") ?? [];
		if (declaredExtensions.length === 0) continue;
		subdirsWithDeclaredExtensions.add(subdir);
		const subdirPath = path.join(discoveryDir, subdir);
		for (const extPath of declaredExtensions) {
			const configuredPath = path.resolve(subdirPath, extPath);
			const resolvedConfiguredPath = await canonicalizePathWithinHome(ctx, configuredPath, undefined, scope);
			if (!resolvedConfiguredPath) continue;
			let resolvedExtPath = resolvedConfiguredPath;
			const entries = await readDirEntries(resolvedExtPath, readOptions);
			if (entries.length !== 0) {
				const pluginFilePath = entries.find(
					e => e.isFile() && (e.name === "index.ts" || e.name === "index.js"),
				)?.name;
				resolvedExtPath = pluginFilePath ? path.join(resolvedExtPath, pluginFilePath) : resolvedExtPath;
			}
			const canonicalExtPath = await canonicalizePathWithinHome(ctx, resolvedExtPath, undefined, scope);
			if (!canonicalExtPath || !(await isAllowedIsolatedExtensionPath(ctx, canonicalExtPath))) continue;
			const content = await readFile(canonicalExtPath, readOptions);
			if (content !== null) {
				discovered.add(canonicalExtPath);
			}
		}
	}
	const preferredIndexBySubdir = new Map<string, string>();
	for (const match of indexFiles) {
		if (match.path.split("/").length !== 2) continue;
		const subdir = path.dirname(match.path);
		if (subdirsWithDeclaredExtensions.has(subdir)) continue;
		const existing = preferredIndexBySubdir.get(subdir);
		if (!existing || (existing.endsWith("index.js") && match.path.endsWith("index.ts"))) {
			preferredIndexBySubdir.set(subdir, match.path);
		}
	}
	for (const preferredPath of preferredIndexBySubdir.values()) {
		const candidatePath = await canonicalizePathWithinHome(
			ctx,
			path.join(discoveryDir, preferredPath),
			undefined,
			scope,
		);
		if (candidatePath && (await isAllowedIsolatedExtensionPath(ctx, candidatePath))) discovered.add(candidatePath);
	}
	return [...discovered];
}

/**
 * Derive a stable extension name from a path.
 */
export function getExtensionNameFromPath(extensionPath: string): string {
	const base = extensionPath.replace(/\\/g, "/").split("/").pop() ?? extensionPath;

	if (base === "index.ts" || base === "index.js") {
		const parts = extensionPath.replace(/\\/g, "/").split("/");
		const parent = parts[parts.length - 2];
		return parent ?? base;
	}

	const dot = base.lastIndexOf(".");
	if (dot > 0) {
		return base.slice(0, dot);
	}

	return base;
}

/**
 * Build ExtensionModule items from discovered user/project paths.
 * Shared across providers that expose extension modules via user + project dirs.
 */
export function buildExtensionModuleItems(
	providerId: string,
	userPaths: string[],
	projectPaths: string[],
): ExtensionModule[] {
	return [
		...userPaths.map(extPath => ({
			name: getExtensionNameFromPath(extPath),
			path: extPath,
			level: "user" as const,
			_source: createSourceMeta(providerId, extPath, "user"),
		})),
		...projectPaths.map(extPath => ({
			name: getExtensionNameFromPath(extPath),
			path: extPath,
			level: "project" as const,
			_source: createSourceMeta(providerId, extPath, "project"),
		})),
	];
}

// =============================================================================
// Anthropic Code Plugin Cache Helpers
// =============================================================================

/**
 * Entry for an installed Anthropic Code plugin.
 */
export interface ClaudePluginEntry {
	scope: "user" | "project";
	installPath: string;
	version: string;
	installedAt: string;
	lastUpdated: string;
	gitCommitSha?: string;
	enabled?: boolean;
}

/**
 * Anthropic Code installed_plugins.json registry format.
 */
export interface ClaudePluginsRegistry {
	version: number;
	plugins: Record<string, ClaudePluginEntry[]>;
}

/**
 * Resolved plugin root for loading.
 */
export interface ClaudePluginRoot {
	/** Plugin ID (e.g., "simpleAnthropic model-core@simpleAnthropic model") */
	id: string;
	/** Marketplace name */
	marketplace: string;
	/** Plugin name */
	plugin: string;
	/** Version string */
	version: string;
	/** Absolute path to plugin root */
	path: string;
	/** Whether this is a user or project scope plugin */
	scope: "user" | "project";
}

/**
 * Parse Anthropic Code installed_plugins.json content.
 */
export function parseClaudePluginsRegistry(content: string): ClaudePluginsRegistry | null {
	const data = tryParseJson<ClaudePluginsRegistry>(content);
	if (!data || typeof data !== "object") return null;
	if (
		typeof data.version !== "number" ||
		!data.plugins ||
		typeof data.plugins !== "object" ||
		Array.isArray(data.plugins)
	)
		return null;
	return data;
}

/**
 * Resolve the active project registry path by walking up from `cwd`.
 *
 * Walk order:
 * 1. Walk up from `cwd` looking for the nearest directory containing `.gjc/`.
 *    The first match returns `<dir>/.gjc/plugins/installed_plugins.json`.
 * 2. If no `.gjc/` is found, rescan from `cwd` upward looking for `.git`.
 *    The git root is used as an anchor: `<gitRoot>/.gjc/plugins/installed_plugins.json`.
 * 3. If neither is found, return `null` — no project context is active.
 *
 * This is the single source of truth for "active project root" used by install,
 * uninstall, list, upgrade, discovery, and doctor. Deterministic for a given `cwd`.
 */
export async function resolveActiveProjectRegistryPath(
	cwd: string,
	homeDir?: string,
	isolatedHome = false,
): Promise<string | null> {
	// Pass 1: walk up looking for an existing .gjc/ directory (nearest wins).
	// Stop before the caller's authoritative home — its .gjc/ is the user-level
	// config dir, not a project root. Explicit-home capability loading passes
	// that supplied home instead of leaking the process-global trusted home.
	const canonicalize = async (value: string): Promise<string> => {
		try {
			return await fs.promises.realpath(value);
		} catch {
			return path.resolve(value);
		}
	};
	const explicitHome = homeDir !== undefined;
	const trustedHome = isolatedHome ? null : await canonicalize(getTrustedHomeDir()).catch(() => null);
	homeDir = await canonicalize(homeDir ?? getTrustedHomeDir());
	const canonicalCwd = await canonicalize(cwd);
	const relativeHome = path.relative(homeDir, canonicalCwd);
	const explicitBoundary = isolatedHome || (explicitHome && homeDir !== trustedHome);
	const effectiveStop =
		!explicitBoundary ||
		relativeHome === "" ||
		(relativeHome !== ".." && !relativeHome.startsWith(`..${path.sep}`) && !path.isAbsolute(relativeHome))
			? homeDir
			: canonicalCwd;
	let dir = canonicalCwd;
	while (true) {
		if (dir === effectiveStop && effectiveStop === homeDir) break;
		try {
			const stat = await fs.promises.stat(path.join(dir, CONFIG_DIR_NAME));
			if (stat.isDirectory()) {
				return path.join(dir, CONFIG_DIR_NAME, "plugins", "installed_plugins.json");
			}
		} catch {
			// not found at this level — continue up
		}
		if (dir === effectiveStop) break;
		const parent = path.dirname(dir);
		if (parent === dir) break; // filesystem root
		dir = parent;
	}

	// Pass 2: walk up looking for .git as a fallback anchor.
	dir = canonicalCwd;
	while (true) {
		if (dir === effectiveStop && effectiveStop === homeDir) break;
		try {
			await fs.promises.stat(path.join(dir, ".git"));
			return path.join(dir, CONFIG_DIR_NAME, "plugins", "installed_plugins.json");
		} catch {
			// not found at this level — continue up
		}
		if (dir === effectiveStop) break;
		const parent = path.dirname(dir);
		if (parent === dir) break; // filesystem root
		dir = parent;
	}

	return null; // not inside any project
}

/**
 * Like resolveActiveProjectRegistryPath, but falls back to `<cwd>/.gjc/plugins/installed_plugins.json`
 * when no project anchor (.gjc/ or .git/) is found.
 *
 * Use this when the caller accepts an explicit --scope project so that installing into a freshly
 * bootstrapped directory (no .gjc/ or .git/ yet) works: writeInstalledPluginsRegistry auto-creates
 * the directory tree on first write.
 *
 * Returns undefined when cwd is the trusted home — that path is already the user registry and must
 * never alias as the project registry.
 */
export async function resolveOrDefaultProjectRegistryPath(cwd: string): Promise<string | undefined> {
	const resolved = await resolveActiveProjectRegistryPath(cwd);
	if (resolved) return resolved;
	// Home directory must not be treated as a project root: the fallback path would alias
	// getInstalledPluginsRegistryPath(), causing MarketplaceManager to load the same file
	// as both user and project registry and producing duplicates / disambiguation errors.
	const [canonicalCwd, canonicalHome] = await Promise.all([
		fs.promises.realpath(cwd).catch(() => path.resolve(cwd)),
		fs.promises.realpath(getTrustedHomeDir()).catch(() => path.resolve(getTrustedHomeDir())),
	]);
	if (canonicalCwd === canonicalHome) return undefined;
	return path.join(cwd, CONFIG_DIR_NAME, "plugins", "installed_plugins.json");
}

const pluginRootsCache = new Map<string, { roots: ClaudePluginRoot[]; warnings: string[] }>();

/** Directory that owns a resolved project registry, or "" when there is none. */
function projectPluginRegistryAnchor(resolvedProjectPath: string | null): string {
	if (!resolvedProjectPath) return "";
	return path.dirname(path.dirname(path.dirname(resolvedProjectPath)));
}

/**
 * Ordinary loads cache by home, registry files, and project anchor. Two trees can
 * share one canonical registry file and still need different inside-anchor results.
 */
function pluginRootsCacheKey(
	canonicalHome: string,
	gjcRegistryPath: string | undefined,
	projectRegistryPath: string | undefined,
	projectAnchor: string,
): string {
	return `${canonicalHome}:${gjcRegistryPath ?? ""}:${projectRegistryPath ?? ""}:${projectAnchor}`;
}

/** Invalidate the exact user/project registry pair and their resolved-root cache entry. */
export async function invalidateClaudePluginRoots(home: string, cwd?: string, isolatedHome = false): Promise<void> {
	const resolvedProjectPath = cwd ? await resolveActiveProjectRegistryPath(cwd, home, isolatedHome) : null;
	const canonicalHome = await canonicalizeThroughExistingAncestor(home);
	const rawGjcRegistryPath = path.join(getPluginsDir(home), "installed_plugins.json");
	const gjcRegistryPath = await canonicalizePluginRegistryPath(canonicalHome, rawGjcRegistryPath, isolatedHome);
	const projectRegistryPath = resolvedProjectPath
		? await canonicalizePluginRegistryPath(canonicalHome, resolvedProjectPath, isolatedHome)
		: undefined;
	for (const registryPath of new Set([
		rawGjcRegistryPath,
		gjcRegistryPath,
		resolvedProjectPath,
		projectRegistryPath,
	])) {
		if (registryPath) invalidateFsCache(registryPath);
	}
	pluginRootsCache.delete(
		pluginRootsCacheKey(
			canonicalHome,
			gjcRegistryPath,
			projectRegistryPath,
			projectPluginRegistryAnchor(resolvedProjectPath),
		),
	);
}

async function canonicalizeThroughExistingAncestor(target: string): Promise<string> {
	const resolved = path.resolve(target);
	const suffix: string[] = [];
	let current = resolved;

	while (true) {
		try {
			const real = await fs.promises.realpath(current);
			return suffix.length > 0 ? path.join(real, ...suffix.reverse()) : real;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
			const parent = path.dirname(current);
			if (parent === current) return resolved;
			suffix.push(path.basename(current));
			current = parent;
		}
	}
}

function isWithinOrEqual(root: string, candidate: string): boolean {
	const relative = path.relative(root, candidate);
	return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

async function canonicalizePluginRegistryPath(
	home: string,
	registryPath: string,
	isolatedHome: boolean,
): Promise<string | undefined> {
	const canonical = await canonicalizeThroughExistingAncestor(registryPath);
	if (isolatedHome) {
		const canonicalHome = await canonicalizeThroughExistingAncestor(home);
		if (!isWithinOrEqual(canonicalHome, canonical)) return undefined;
	}
	return canonical;
}

/**
 * Resolve a configured path through existing symlinks when an explicit-home
 * load is active. Ordinary discovery keeps its historical lexical path
 * handling; isolated discovery must reject paths that leave the supplied
 * physical home (or an explicitly selected agent directory), including paths
 * that escape through an existing symlink. When provided, containmentRoot is
 * an additional physical boundary, such as a plugin root.
 */
export async function canonicalizePathWithinHome(
	ctx: Pick<LoadContext, "home" | "isolatedHome" | "userAgentDir" | "homeIdentity">,
	target: string,
	containmentRoot?: string,
	scope: ReadScope = "project",
): Promise<string | undefined> {
	if (!ctx.isolatedHome) return target;
	const roots = scope === "native" ? [ctx.home, ctx.userAgentDir] : [ctx.home];
	const canonicalRoots = await Promise.all(
		roots.filter((root): root is string => typeof root === "string").map(canonicalizeThroughExistingAncestor),
	);
	const canonicalTarget = await canonicalizeThroughExistingAncestor(target);
	if (!canonicalRoots.some(root => isWithinOrEqual(root, canonicalTarget))) return undefined;
	if (containmentRoot) {
		const canonicalContainmentRoot = await canonicalizeThroughExistingAncestor(containmentRoot);
		if (!isWithinOrEqual(canonicalContainmentRoot, canonicalTarget)) return undefined;
	}
	return canonicalTarget;
}

async function resolveIsolatedPluginPath(home: string, value: string): Promise<string | undefined> {
	const canonicalHome = await canonicalizeThroughExistingAncestor(home);
	const resolved = path.resolve(canonicalHome, value);
	const canonical = await canonicalizeThroughExistingAncestor(resolved);
	if (!isWithinOrEqual(canonicalHome, canonical)) return undefined;
	return canonical;
}

/**
 * List installed GJC plugin roots from the GJC plugin registry and, when present,
 * the nearest project-scoped registry resolved from `cwd`.
 *
 * Ordinary results are cached per `home:resolvedProjectPath` key to avoid
 * repeated parsing. Isolated results intentionally bypass the shared cache:
 * an ordinary load may contain external install roots that an isolated load
 * must reject, and reusing that result would cross the home boundary.
 */

/** Reject install paths inside the registry owner's tree. Windows components use the parent directory's case rule. */
export function projectRegistryInstallPathIsInsideAnchor(
	projectAnchor: string,
	installPath: string,
	options?: { platform?: NodeJS.Platform; sensitivity?: (directory: string) => boolean },
): boolean {
	if (projectAnchor.trim() === "" || installPath.trim() === "") return true;
	const platform = options?.platform ?? process.platform;
	if (platform !== "win32") return pathIsWithin(projectAnchor, installPath);
	const sensitivity = options?.sensitivity ?? windowsDirectoryIsCaseSensitive;
	return win32PathIsWithin(projectAnchor, installPath, sensitivity);
}

function windowsDirectoryIsCaseSensitive(directory: string): boolean {
	let current = directory;
	while (true) {
		try {
			fs.statSync(current);
			return directoryCaseSensitive(current) === true;
		} catch {
			const parent = path.win32.dirname(current);
			if (parent === current) return false;
			current = parent;
		}
	}
}

function win32PathIsWithin(root: string, candidate: string, sensitivity: (directory: string) => boolean): boolean {
	const spell = (input: string) => {
		const resolved = path.win32.resolve(input);
		if (process.platform !== "win32") return resolved;
		try {
			return fs.realpathSync(resolved);
		} catch {
			return resolved;
		}
	};
	const split = (input: string) => {
		const parsed = path.win32.parse(input);
		return {
			volume: parsed.root,
			parts: input
				.slice(parsed.root.length)
				.split(/[\\/]+/)
				.filter(Boolean),
		};
	};
	const anchor = split(spell(root));
	const target = split(spell(candidate));
	if (anchor.volume.toLowerCase() !== target.volume.toLowerCase()) return false;
	for (let index = 0; index < anchor.parts.length; index++) {
		const part = target.parts[index];
		if (part === undefined) return false;
		const parent = index === 0 ? anchor.volume : path.win32.join(anchor.volume, ...anchor.parts.slice(0, index));
		const same = sensitivity(parent)
			? anchor.parts[index] === part
			: anchor.parts[index].toLowerCase() === part.toLowerCase();
		if (!same) return false;
	}
	return true;
}

export async function listClaudePluginRoots(
	home: string,
	cwd?: string,
	isolatedHome = false,
	homeIdentity?: FileIdentity,
): Promise<{ roots: ClaudePluginRoot[]; warnings: string[] }> {
	const resolvedProjectPath = cwd ? await resolveActiveProjectRegistryPath(cwd, home, isolatedHome) : null;
	const canonicalHome = await canonicalizeThroughExistingAncestor(home);
	const rawGjcRegistryPath = path.join(getPluginsDir(home), "installed_plugins.json");
	const gjcRegistryPath = await canonicalizePluginRegistryPath(canonicalHome, rawGjcRegistryPath, isolatedHome);
	const projectRegistryPath = resolvedProjectPath
		? await canonicalizePluginRegistryPath(canonicalHome, resolvedProjectPath, isolatedHome)
		: undefined;
	const projectAnchor = projectPluginRegistryAnchor(resolvedProjectPath);
	const cacheKey = pluginRootsCacheKey(canonicalHome, gjcRegistryPath, projectRegistryPath, projectAnchor);
	if (!isolatedHome) {
		const cached = pluginRootsCache.get(cacheKey);
		if (cached) return cached;
	}

	const roots: ClaudePluginRoot[] = [];
	const warnings: string[] = [];
	const projectRoots: ClaudePluginRoot[] = [];
	const registryReadOptions: ReadFileOptions | undefined = isolatedHome
		? { isolatedHome: true, home: canonicalHome, homeIdentity, scope: "project", bypassCache: true }
		: undefined;

	// ── GJC installed plugins registry ───────────────────────────────────────
	// In production `home` is the provenance-checked home, so `getPluginsDir(home)` resolves to the
	// same XDG-aware path the marketplace writer uses (reads and writes always agree).
	// Tests pass a temp dir, which short-circuits the resolver for deterministic isolation.
	const gjcContent = gjcRegistryPath ? await readFile(gjcRegistryPath, registryReadOptions) : null;
	if (isolatedHome && !gjcRegistryPath) {
		warnings.push(`Ignoring GJC plugin registry outside the isolated home: ${rawGjcRegistryPath}`);
	}
	if (gjcContent) {
		const gjcRegistry = parseClaudePluginsRegistry(gjcContent);
		if (gjcRegistry) {
			for (const [pluginId, entries] of Object.entries(gjcRegistry.plugins)) {
				if (!Array.isArray(entries) || entries.length === 0) continue;

				const atIndex = pluginId.lastIndexOf("@");
				if (atIndex <= 0 || atIndex === pluginId.length - 1) {
					warnings.push(`Invalid plugin ID format (missing @marketplace): ${pluginId}`);
					continue;
				}
				const pluginName = pluginId.slice(0, atIndex);
				const marketplace = pluginId.slice(atIndex + 1);

				for (const entry of entries) {
					if (
						!entry ||
						typeof entry !== "object" ||
						Array.isArray(entry) ||
						!entry.installPath ||
						typeof entry.installPath !== "string"
					) {
						warnings.push(`Plugin ${pluginId} entry has no installPath`);
						continue;
					}
					if (entry.enabled === false) continue;
					const installPath = isolatedHome
						? await resolveIsolatedPluginPath(home, entry.installPath)
						: entry.installPath;
					if (!installPath) {
						warnings.push(`Plugin ${pluginId} installPath escapes the isolated home`);
						continue;
					}
					// Deduplicate by installPath within same ID
					if (roots.some(r => r.id === pluginId && r.path === installPath)) continue;

					roots.push({
						id: pluginId,
						marketplace,
						plugin: pluginName,
						version: entry.version || "unknown",
						path: installPath,
						scope: entry.scope || "user",
					});
				}
			}
		} else {
			warnings.push(`Failed to parse GJC plugin registry: ${gjcRegistryPath}`);
		}
	}

	// ── Project-scoped GJC registry ────────────────────────────────────────
	// Loaded from the nearest .gjc/plugins/installed_plugins.json relative to cwd.
	// Project entries take precedence over user entries for the same plugin ID.
	if (resolvedProjectPath) {
		const projectContent = projectRegistryPath ? await readFile(projectRegistryPath, registryReadOptions) : null;
		if (isolatedHome && !projectRegistryPath) {
			warnings.push(`Ignoring project plugin registry outside the isolated home: ${resolvedProjectPath}`);
		}
		if (projectContent) {
			const projectRegistry = parseClaudePluginsRegistry(projectContent);
			if (projectRegistry) {
				for (const [pluginId, entries] of Object.entries(projectRegistry.plugins)) {
					if (!Array.isArray(entries) || entries.length === 0) continue;
					const atIndex = pluginId.lastIndexOf("@");
					if (atIndex <= 0 || atIndex === pluginId.length - 1) {
						warnings.push(`Invalid plugin ID format (missing @marketplace): ${pluginId}`);
						continue;
					}
					const pluginName = pluginId.slice(0, atIndex);
					const marketplace = pluginId.slice(atIndex + 1);
					for (const entry of entries) {
						if (
							!entry ||
							typeof entry !== "object" ||
							Array.isArray(entry) ||
							!entry.installPath ||
							typeof entry.installPath !== "string"
						) {
							warnings.push(`Plugin ${pluginId} entry has no installPath`);
							continue;
						}
						if (entry.enabled === false) continue;
						const installPath = isolatedHome
							? await resolveIsolatedPluginPath(home, entry.installPath)
							: entry.installPath;
						if (!installPath) {
							warnings.push(`Plugin ${pluginId} installPath escapes the isolated home`);
							continue;
						}
						if (projectRegistryInstallPathIsInsideAnchor(projectAnchor, installPath)) {
							warnings.push(
								`Ignoring project plugin ${pluginId} installPath inside the project tree: ${installPath}`,
							);
							continue;
						}
						projectRoots.push({
							id: pluginId,
							marketplace,
							plugin: pluginName,
							version: entry.version || "unknown",
							path: installPath,
							scope: "project",
						});
					}
				}
			} else {
				warnings.push(`Failed to parse project plugin registry: ${projectRegistryPath}`);
			}
		}
	}

	// Project entries shadow user entries for the same plugin ID.
	if (projectRoots.length > 0) {
		const projectIds = new Set(projectRoots.map(r => r.id));
		const deduped = roots.filter(r => !projectIds.has(r.id));
		roots.length = 0;
		roots.push(...projectRoots, ...deduped);
	}

	const result = { roots, warnings };
	if (!isolatedHome) pluginRootsCache.set(cacheKey, result);
	return result;
}

/**
 * Clear the plugin roots cache (useful for testing or when plugins change).
 */
export function clearClaudePluginRootsCache(): void {
	pluginRootsCache.clear();
	preloadedPluginRoots = [];
	// Re-warm preloaded roots asynchronously so sync LSP config reads stay valid
	if (lastPreloadHome) {
		void preloadPluginRoots(lastPreloadHome, getProjectDir());
	}
}

/**
 * Invalidate fs caches for installed-plugin registry files and reset the
 * in-memory plugin roots cache. Used by MarketplaceManager clients after
 * installing/uninstalling/enabling/disabling plugins.
 */
export function clearPluginRootsAndCaches(extraPaths?: readonly string[]): void {
	invalidateFsCache(path.join(getPluginsDir(), "installed_plugins.json"));
	for (const p of extraPaths ?? []) invalidateFsCache(p);
	clearClaudePluginRootsCache();
}

// ── Preloaded plugin roots (for sync consumers like LSP config) ─────────────
// Populated at startup by preloadPluginRoots(). Read synchronously by
// getPreloadedPluginRoots(). Safe degradation: empty array if not warmed.

let preloadedPluginRoots: ClaudePluginRoot[] = [];
let lastPreloadHome: string | undefined;

/**
 * Populate the module-level plugin roots cache for sync consumers.
 * Call during session initialization, after dir resolution completes
 * but before any LSP config is read.
 */
export async function preloadPluginRoots(home: string, cwd?: string): Promise<void> {
	lastPreloadHome = home;
	const { roots } = await listClaudePluginRoots(home, cwd);
	preloadedPluginRoots = roots;
}

/**
 * Get pre-loaded plugin roots synchronously.
 * Returns empty array if preloadPluginRoots() hasn't been called.
 */
export function getPreloadedPluginRoots(): readonly ClaudePluginRoot[] {
	return preloadedPluginRoots;
}
