import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	getAgentDir,
	getAgentProfileAuthority,
	getTrustedHomeDir,
	normalizePathForComparison,
} from "@gajae-code/utils";
import { findRepoRoot } from "../capability/fs";
import type { Skill as CapabilitySkill } from "../capability/skill";
import type { SkillsSettings } from "../config/settings-schema";
import { resolveGlobalUserSkillLinkTrust, resolveSkillScopeTrust } from "../config/skill-settings-defaults";
import { BUNDLED_GJC_SKILL_CATALOG } from "../defaults/gjc-skills.generated";
import { scanClaudeProjectSkills, scanClaudeUserSkills } from "../discovery/claude";
import { loadMarketplaceSkills } from "../discovery/claude-plugins";
import { scanCodexProjectSkills, scanCodexUserSkills } from "../discovery/codex";
import {
	compareSkillOrder,
	createSkillInstallLoaderScanBudget,
	getAncestorDirs,
	getUserSkillScanDirs,
	type SkillInstallLoaderScanBudget,
	SOURCE_PATHS,
	scanSkillsFromDir,
} from "../discovery/helpers";
import {
	getSkillFilesystemIdentity,
	isCanonicalGjcWorkflowSkillFilesystemAlias,
} from "../skill-state/canonical-skills";
import { loadSkills, SKILL_CUSTOM_DIRECTORY_LIMIT, type Skill, selectCustomSkillDirectories } from "./skills";

export type RuntimeSkillDiscoverySource = "project" | "user" | "bundled";
/** Search requests cover filesystem scopes; bundled is only a candidate source. */
type RuntimeSkillDiscoveryScope = Exclude<RuntimeSkillDiscoverySource, "bundled">;

export interface RuntimeSkillDiscoveryCandidate {
	name: string;
	description: string;
	source: RuntimeSkillDiscoverySource;
	path: string;
	useWhen?: string[];
}

/**
 * Human-readable diagnostics collected while scanning, so an empty or partial
 * result is explainable: protected-name collisions with bundled workflow
 * skills, skills filtered by include/ignore/disable policy, invalid frontmatter,
 * and scan warnings. Bounded to avoid flooding tool output.
 */
export interface RuntimeSkillDiscoveryDiagnostics {
	messages: string[];
}

export interface RuntimeSkillDiscoveryResult {
	candidates: RuntimeSkillDiscoveryCandidate[];
	/** Deduped skill metadata the query filter ran against, including bundled entries; candidates.length <= scanned. */
	scanned: number;
	/**
	 * Skills left after the query filter, before the page slice: the denominator
	 * a page is a page *of*. `scanned` counts everything the filter ran against,
	 * so it cannot serve this role.
	 */
	matching: number;
	/** Normalized zero-based offset the returned page starts at. */
	offset: number;
	/** Offset of the next page, present only while one exists; omitted on the final page. */
	nextOffset?: number;
	diagnostics: RuntimeSkillDiscoveryDiagnostics;
}

export interface DiscoverRuntimeSkillsOptions {
	cwd: string;
	home?: string;
	agentDir?: string;
	/** Resolver-owned profile classification; unlike path comparison, this survives HOME refreshes. */
	profileAuthority?: "default" | "custom";
	query?: string;
	limit?: number;
	/** Zero-based index into the matching set the returned page starts at; defaults to 0. */
	offset?: number;
	source?: RuntimeSkillDiscoveryScope | "all";
	policy?: SkillsSettings;
	/** User-owned permission to read external user skill symlinks; defaults to the direct policy value. */
	allowExternalUserSkillSymlinks?: boolean;
}

function getRuntimeHome(): string {
	return getTrustedHomeDir();
}

const DEFAULT_LIMIT = 20;
/**
 * Upper bound every caller's `limit` clamps to. Exported so `gjc skills discover`
 * can default a human to the widest page the library will serve instead of the
 * model-context-sized `DEFAULT_LIMIT`.
 */
export const SKILL_DISCOVERY_MAX_LIMIT = 50;
const MAX_DIAGNOSTICS = 10;
function normalizeLimit(limit: number | undefined): number {
	if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT;
	return Math.max(1, Math.min(SKILL_DISCOVERY_MAX_LIMIT, Math.trunc(limit)));
}

/**
 * Offsets are clamped from below only. An offset past the end is a legitimate
 * empty final page (the catalog shrank between pages), not an error, so it is
 * reported rather than silently snapped back onto the last populated page.
 */
function normalizeOffset(offset: number | undefined): number {
	if (offset === undefined || !Number.isFinite(offset) || offset < 0) return 0;
	return Math.trunc(offset);
}

interface ProjectScanDir {
	dir: string;
	/** Precedence label used in diagnostics, e.g. "project .gjc/skills". */
	label: string;
}

/**
 * Project skill scan directories in deterministic precedence order: `.gjc/skills`
 * in every ancestor from `cwd` up to the repo root (closest first). Claude/Codex
 * convention layouts are explicit import sources into `.gjc` (see
 * extensibility/skill-management.ts) and are intentionally not scanned here.
 *
 * The walk never enters the home directory, so `~/.gjc/skills` stays a
 * user-scope path and cannot be reclassified as project content.
 */
async function getProjectSkillDirs(
	cwd: string,
	home: string,
): Promise<{ scans: ProjectScanDir[]; repoRoot: string | null }> {
	const scans: ProjectScanDir[] = [];
	const repoRoot = await findRepoRoot(cwd);
	const walkDirs = getAncestorDirs(cwd, path.resolve(repoRoot ?? cwd), home);
	for (const { dir } of walkDirs) {
		scans.push({ dir: path.join(dir, ".gjc", "skills"), label: "project .gjc/skills" });
	}
	return { scans, repoRoot };
}

function getUserSkillDirs(home: string, agentDir = getAgentDir(), profileAuthority?: "default" | "custom"): string[] {
	return getUserSkillScanDirs(home, agentDir, profileAuthority);
}

function resolveRuntimeAgentDir(home: string, agentDir: string | undefined, homeWasInjected: boolean): string {
	return agentDir ?? (homeWasInjected ? path.join(home, SOURCE_PATHS.native.userAgent) : getAgentDir());
}

function getUseWhen(skill: CapabilitySkill): string[] | undefined {
	const frontmatter = skill.frontmatter as Record<string, unknown> | undefined;
	const values: string[] = [];
	const globs = frontmatter?.globs;
	if (Array.isArray(globs)) {
		values.push(...globs.filter((value): value is string => typeof value === "string"));
	} else if (typeof globs === "string") {
		values.push(globs);
	}
	for (const key of ["use_when", "useWhen", "conditions"]) {
		const raw = frontmatter?.[key];
		if (typeof raw === "string") values.push(raw);
		if (Array.isArray(raw)) values.push(...raw.filter((value): value is string => typeof value === "string"));
	}
	return values.length > 0 ? values : undefined;
}

function sourceEnabled(source: RuntimeSkillDiscoveryScope, policy: SkillsSettings | undefined): boolean {
	if (policy?.enabled !== true) return false;
	return resolveSkillScopeTrust(policy, source);
}

function matchesIncludePatterns(name: string, includeSkills: string[] | undefined): boolean {
	if (!includeSkills || includeSkills.length === 0) return true;
	return includeSkills.some(pattern => new Bun.Glob(pattern).match(name));
}

function matchesIgnorePatterns(name: string, ignoredSkills: string[] | undefined): boolean {
	if (!ignoredSkills || ignoredSkills.length === 0) return false;
	return ignoredSkills.some(pattern => new Bun.Glob(pattern).match(name));
}

function isDisabledSkill(name: string, disabledExtensions: string[] | undefined): boolean {
	return (disabledExtensions ?? []).some(id => id === `skill:${name}`);
}

function matchesQuery(candidate: RuntimeSkillDiscoveryCandidate, query: string): boolean {
	const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (terms.length === 0) return true;
	if (terms.includes(candidate.name.toLowerCase())) return true;
	const haystack = [candidate.name, candidate.description, candidate.source, ...(candidate.useWhen ?? [])]
		.join("\n")
		.toLowerCase();
	return terms.every(term => haystack.includes(term));
}

async function realPathOrSelf(filePath: string): Promise<string> {
	try {
		return await fs.realpath(filePath);
	} catch {
		return filePath;
	}
}

interface ScanJobResult {
	items: Array<{ skill: CapabilitySkill; source: RuntimeSkillDiscoveryScope; providerPriority: number }>;
	warnings: string[];
	label: string;
}

function isAllowedByPolicy(skill: CapabilitySkill, policy: SkillsSettings | undefined, diagnostics: string[]): boolean {
	if (isCanonicalGjcWorkflowSkillFilesystemAlias(skill.name)) {
		pushDiagnostic(
			diagnostics,
			`skill "${skill.name}" is a bundled GJC workflow skill and always resolves to the bundled definition; the filesystem copy at ${skill.path} is shadowed`,
		);
		return false;
	}
	if (isDisabledSkill(skill.name, policy?.disabledExtensions)) {
		pushDiagnostic(diagnostics, `skill "${skill.name}" is disabled via disabledExtensions; ignoring ${skill.path}`);
		return false;
	}
	if (matchesIgnorePatterns(skill.name, policy?.ignoredSkills)) {
		pushDiagnostic(diagnostics, `skill "${skill.name}" is filtered by skills.ignoredSkills; ignoring ${skill.path}`);
		return false;
	}
	if (!matchesIncludePatterns(skill.name, policy?.includeSkills)) {
		pushDiagnostic(diagnostics, `skill "${skill.name}" does not match skills.includeSkills; ignoring ${skill.path}`);
		return false;
	}
	return true;
}

function pushDiagnostic(diagnostics: string[], message: string): void {
	if (diagnostics.length < MAX_DIAGNOSTICS) diagnostics.push(message);
}

async function collectPluginSkills(
	home: string,
	cwd: string,
	allowedLevels: ReadonlySet<"user" | "project">,
	refuseInstallLoaders: boolean,
): Promise<{ items: CapabilitySkill[]; warnings: string[] }> {
	try {
		const result = await loadMarketplaceSkills(
			{ cwd, home, repoRoot: await findRepoRoot(cwd), refuseInstallLoaders },
			allowedLevels,
		);
		return { items: result.items, warnings: result.warnings ?? [] };
	} catch (error) {
		return { items: [], warnings: [`marketplace skill scan failed: ${String(error)}`] };
	}
}

async function diagnoseCustomDir(expandedDir: string, diagnostics: string[]): Promise<boolean> {
	try {
		const stat = await fs.lstat(expandedDir);
		if (stat.isSymbolicLink()) {
			try {
				await fs.stat(expandedDir);
			} catch {
				pushDiagnostic(
					diagnostics,
					`skills.customDirectories entry "${expandedDir}" is a dangling symlink (target missing, likely a purged plugin cache dir); fix or remove it`,
				);
				return true;
			}
		}
		return false;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			pushDiagnostic(
				diagnostics,
				`skills.customDirectories entry "${expandedDir}" does not exist (missing directory, likely a purged plugin cache dir); fix or remove it`,
			);
			return true;
		}
		return false;
	}
}

async function scanProjectOrUserDir(
	ctx: { cwd: string; home: string; repoRoot: string | null; refuseInstallLoaders?: boolean },
	dir: string,
	level: "project" | "user",
	label: string,
	source: RuntimeSkillDiscoveryScope,
	providerPriority: number,
	authorityRoot?: string,
	allowExternalUserSkillSymlinks?: boolean,
	loaderScanBudget?: SkillInstallLoaderScanBudget,
): Promise<ScanJobResult> {
	const result = await scanSkillsFromDir(ctx, {
		dir,
		linkContainmentRoot: level === "project" ? (ctx.repoRoot ?? undefined) : undefined,
		authorityRoot,
		providerId: "runtime",
		level,
		requireDescription: true,
		allowExternalUserSkillSymlinks,
		loaderScanBudget,
	});
	return {
		items: result.items.map(skill => ({ skill, source, providerPriority })),
		warnings: result.warnings ?? [],
		label,
	};
}

interface ConventionImportScan {
	host: "Claude Code" | "Codex";
	dir: string;
	scope: RuntimeSkillDiscoveryScope;
	skills: CapabilitySkill[];
	warnings: string[];
}

/**
 * Enumerate Claude Code / Codex skill layouts as explicit import candidates.
 * Convention skills are never advertised as invokable candidates (they become
 * ordinary native skills only after an explicit import into `.gjc/skills`), but
 * they are reported as diagnostics so a skill placed in a documented convention
 * location is visibly discoverable — with the exact enablement action — instead
 * of invisible. Foreign user-home layouts are only enumerated when the user
 * scope is trusted and are still never loaded.
 */
async function collectConventionImportCandidates(
	ctx: { cwd: string; home: string; repoRoot: string | null; refuseInstallLoaders?: boolean },
	source: RuntimeSkillDiscoveryScope | "all",
	policy: SkillsSettings | undefined,
): Promise<ConventionImportScan[]> {
	const scans: ConventionImportScan[] = [];
	const jobs: Array<Promise<void>> = [];
	if ((source === "all" || source === "project") && sourceEnabled("project", policy)) {
		jobs.push(
			scanClaudeProjectSkills(ctx).then(result => {
				scans.push({
					host: "Claude Code",
					dir: ".claude/skills",
					scope: "project",
					skills: result.items,
					warnings: result.warnings ?? [],
				});
			}),
			scanCodexProjectSkills(ctx).then(result => {
				scans.push({
					host: "Codex",
					dir: ".codex/skills",
					scope: "project",
					skills: result.items,
					warnings: result.warnings ?? [],
				});
			}),
		);
	}
	if ((source === "all" || source === "user") && sourceEnabled("user", policy)) {
		jobs.push(
			scanClaudeUserSkills(ctx).then(result => {
				scans.push({
					host: "Claude Code",
					dir: "~/.claude/skills",
					scope: "user",
					skills: result.items,
					warnings: result.warnings ?? [],
				});
			}),
			scanCodexUserSkills(ctx).then(result => {
				scans.push({
					host: "Codex",
					dir: "~/.codex/skills",
					scope: "user",
					skills: result.items,
					warnings: result.warnings ?? [],
				});
			}),
		);
	}
	await Promise.all(jobs);
	return scans;
}

/** Diagnose convention import candidates not already advertised as native candidates. */
function reportConventionImportCandidates(
	scans: ConventionImportScan[],
	seenNames: Set<string>,
	diagnostics: string[],
): void {
	// Project scope is reported first: the bounded diagnostic budget must not be
	// spent on a populated user-home convention directory (hundreds of skills is
	// ordinary) before a project convention skill is ever named.
	const scopeRank = (scan: ConventionImportScan) => (scan.scope === "project" ? 0 : 1);
	for (const scan of scans.sort(
		(a, b) => scopeRank(a) - scopeRank(b) || a.host.localeCompare(b.host) || a.dir.localeCompare(b.dir),
	)) {
		for (const warning of scan.warnings) {
			pushDiagnostic(diagnostics, `${scan.host} convention (${scan.dir}): ${warning}`);
		}
		for (const skill of scan.skills) {
			const normalizedName = getSkillFilesystemIdentity(skill.name);
			if (seenNames.has(normalizedName)) continue;
			seenNames.add(normalizedName);
			pushDiagnostic(
				diagnostics,
				`skill "${skill.name}" found at ${skill.path} (${scan.host} convention): import sources are not loaded directly; copy it into a trusted .gjc/skills directory to enable it, e.g. mkdir -p .gjc/skills/${skill.name} && cp ${skill.path} .gjc/skills/${skill.name}/SKILL.md`,
			);
		}
	}
}

/**
 * Explain an empty result that is caused by disabled discovery config rather
 * than by an actually empty skill catalog. Uses the user-facing trust
 * settings; the legacy `skills.enablePiUser` / `skills.enablePiProject`
 * aliases map onto the same effective values. Shared by the skill_discovery
 * tool and `gjc skills discover`.
 */
export function describeDisabledSkillScopes(
	source: RuntimeSkillDiscoveryScope | "all",
	policy: SkillsSettings | undefined,
): string | undefined {
	if (policy?.enabled !== true) {
		return "Runtime skill discovery is disabled: `skills.enabled` is false, so no skill directories were searched. Enable it with `gjc config set skills.enabled true`.";
	}
	const skipped: string[] = [];
	const commands: string[] = [];
	if ((source === "all" || source === "project") && !resolveSkillScopeTrust(policy, "project")) {
		skipped.push("project (`skills.trustProjectSkills` is false)");
		commands.push("`gjc config set skills.trustProjectSkills true`");
	}
	if ((source === "all" || source === "user") && !resolveSkillScopeTrust(policy, "user")) {
		skipped.push("user (`skills.trustUserSkills` is false)");
		commands.push("`gjc config set skills.trustUserSkills true`");
	}
	if (skipped.length === 0) return undefined;
	return `Skill discovery skipped disabled scope(s): ${skipped.join(", ")}. Enable them with ${commands.join(" and ")}.`;
}

/**
 * Explain a zero-candidate result caused by the conjunctive query filter rather
 * than by an empty catalog or disabled scopes: every whitespace-separated term
 * must appear in a candidate's name, description, source, or use conditions (or
 * one term must equal the exact skill name), so a single keyword that appears
 * nowhere drops every skill. Shared by the skill_discovery tool.
 */
export function describeNoSkillMatch(query: string | undefined, scanned: number): string | undefined {
	const trimmed = (query ?? "").trim();
	if (trimmed.length === 0 || scanned === 0) return undefined;
	return `No skill matched every query term (${scanned} skill${scanned === 1 ? "" : "s"} scanned). Matching is conjunctive substring: every whitespace-separated term must appear in the skill's name, description, source, or use conditions, unless a term equals the exact skill name. Retry with the exact skill name or fewer terms; a zero-candidate result does not prove no skills exist.`;
}

function getBundledSkillCandidates(): RuntimeSkillDiscoveryCandidate[] {
	// Catalog loaders remain lazy; discovery reads only each entry's metadata.
	return BUNDLED_GJC_SKILL_CATALOG.flatMap(entry => {
		if (entry.kind !== "skill" || entry.name === undefined) return [];
		return [
			{
				name: entry.name,
				description: entry.description ?? "",
				source: "bundled" as const,
				// `embedded:gjc/...` is the stable non-filesystem identifier used by
				// bundled Skill metadata; the relative path comes from the generated catalog.
				path: `embedded:gjc/${entry.relativePath}`,
			},
		];
	});
}

export async function discoverRuntimeSkills(
	options: DiscoverRuntimeSkillsOptions,
): Promise<RuntimeSkillDiscoveryResult> {
	const hasExplicitHome = options.home !== undefined;
	const home = options.home ?? getRuntimeHome();
	const source = options.source ?? "all";
	const policy = options.policy;
	const refuseInstallLoaders = policy?.refuseInstallLoaders !== false;
	const allowExternalUserSkillSymlinks =
		options.allowExternalUserSkillSymlinks ?? resolveGlobalUserSkillLinkTrust(policy ?? {});
	const diagnostics: string[] = [];
	const agentDir = resolveRuntimeAgentDir(home, options.agentDir, hasExplicitHome);
	const profileAuthority =
		options.profileAuthority ??
		(!hasExplicitHome
			? options.agentDir !== undefined &&
				normalizePathForComparison(options.agentDir) !== normalizePathForComparison(getAgentDir())
				? "custom"
				: getAgentProfileAuthority()
			: undefined);
	const scanJobs: Array<Promise<ScanJobResult>> = [];
	const projectDirs = await getProjectSkillDirs(options.cwd, home);
	const projectContext = { cwd: options.cwd, home, repoRoot: projectDirs.repoRoot, refuseInstallLoaders };
	if ((source === "all" || source === "project") && sourceEnabled("project", policy)) {
		for (const { dir, label } of projectDirs.scans) {
			scanJobs.push(scanProjectOrUserDir(projectContext, dir, "project", label, "project", 100));
		}
	}
	if ((source === "all" || source === "user") && sourceEnabled("user", policy)) {
		for (const dir of getUserSkillDirs(home, agentDir, profileAuthority)) {
			scanJobs.push(
				scanProjectOrUserDir(
					{ cwd: options.cwd, home, repoRoot: home, refuseInstallLoaders },
					dir,
					"user",
					`user ${dir}`,
					"user",
					100,
					path.resolve(dir) === path.resolve(agentDir, "skills") ? agentDir : undefined,
					allowExternalUserSkillSymlinks,
				),
			);
		}
	}
	// Directories named by `skills.customDirectories`, which session startup loads
	// through `loadSkills`. Discovery scans them too so a configured skill cannot be
	// invocable and unfindable at the same time. Naming a directory is explicit
	// consent, so these are not gated on scope trust — the same rule `loadSkills`
	// applies. They resolve at user level, so a project-scoped query excludes them.
	const customSkillDirectorySelection =
		policy?.enabled === true && Array.isArray(policy.customDirectories) && policy.customDirectories.length > 0
			? await selectCustomSkillDirectories(policy.customDirectories, home)
			: { directories: [], skippedCount: 0 };
	if (
		(source === "all" || source === "user") &&
		policy?.enabled === true &&
		customSkillDirectorySelection.directories.length > 0
	) {
		const customLoaderScanBudget = createSkillInstallLoaderScanBudget();
		for (const dir of customSkillDirectorySelection.directories) {
			scanJobs.push(
				scanProjectOrUserDir(
					{ cwd: options.cwd, home, repoRoot: home, refuseInstallLoaders },
					dir,
					"user",
					`custom ${dir}`,
					"user",
					0,
					undefined,
					allowExternalUserSkillSymlinks,
					customLoaderScanBudget,
				),
			);
		}
		if (customSkillDirectorySelection.skippedCount > 0) {
			pushDiagnostic(
				diagnostics,
				`Skipping ${customSkillDirectorySelection.skippedCount} additional custom skill director${customSkillDirectorySelection.skippedCount === 1 ? "y" : "ies"} beyond the ${SKILL_CUSTOM_DIRECTORY_LIMIT} directory limit`,
			);
		}
	}

	// Marketplace plugin skills come from the same provider used to populate
	// session.skills, so discovery, slash commands, SDK state, and exact-name
	// invocation cannot drift on manifest paths, namespacing, or enabled roots.
	if (policy?.enabled === true) {
		const allowedLevels = new Set<"user" | "project">();
		if ((source === "all" || source === "project") && sourceEnabled("project", policy)) {
			allowedLevels.add("project");
		}
		if ((source === "all" || source === "user") && sourceEnabled("user", policy)) {
			allowedLevels.add("user");
		}
		scanJobs.push(
			collectPluginSkills(home, options.cwd, allowedLevels, refuseInstallLoaders).then(result => ({
				items: result.items.map(skill => ({
					skill,
					source: skill.level as RuntimeSkillDiscoveryScope,
					providerPriority: 70,
				})),
				warnings: result.warnings,
				label: "marketplace plugin skills",
			})),
		);
	}
	if (policy?.enabled === true && policy.customDirectories && policy.customDirectories.length > 0) {
		for (const dir of customSkillDirectorySelection.directories) {
			await diagnoseCustomDir(dir, diagnostics);
		}
	}

	const settled = await Promise.all(scanJobs.map(job => job.catch(error => ({ error: String(error), label: "" }))));

	const seenNames = new Set<string>();
	const seenPaths = new Set<string>();
	const candidates: RuntimeSkillDiscoveryCandidate[] = [];
	let scanned = 0;
	// Bundled workflow skills are neither project nor user scope, so explicit
	// project/user requests exclude them; source "all" includes them regardless
	// of filesystem trust and include/ignore/disabled policy filters because the
	// bundled definitions cannot be replaced.
	if (source === "all") {
		for (const candidate of getBundledSkillCandidates()) {
			const normalizedName = getSkillFilesystemIdentity(candidate.name);
			seenNames.add(normalizedName);
			seenPaths.add(candidate.path);
			scanned += 1;
			if (matchesQuery(candidate, options.query ?? "")) candidates.push(candidate);
		}
	}
	const orderedItems: ScanJobResult["items"] = [];
	for (const entry of settled) {
		if ("error" in entry) {
			pushDiagnostic(diagnostics, `skill scan failed: ${entry.error}`);
			continue;
		}
		if (entry.label) {
			for (const warning of entry.warnings) {
				pushDiagnostic(diagnostics, `${entry.label}: ${warning}`);
			}
		}
		orderedItems.push(...entry.items);
	}
	orderedItems.sort((a, b) => {
		const levelOrder = { project: 0, user: 1 } as const;
		return levelOrder[a.source] - levelOrder[b.source] || b.providerPriority - a.providerPriority;
	});
	for (const item of orderedItems) {
		if (!isAllowedByPolicy(item.skill, policy, diagnostics)) continue;
		const realPath = await realPathOrSelf(item.skill.path);
		const normalizedName = getSkillFilesystemIdentity(item.skill.name);
		if (seenPaths.has(realPath) || seenNames.has(normalizedName)) {
			pushDiagnostic(
				diagnostics,
				`skill "${item.skill.name}" already resolved from a higher-precedence location; ignoring ${item.skill.path}`,
			);
			continue;
		}
		seenPaths.add(realPath);
		seenNames.add(normalizedName);

		const candidate: RuntimeSkillDiscoveryCandidate = {
			name: item.skill.name,
			description: typeof item.skill.frontmatter?.description === "string" ? item.skill.frontmatter.description : "",
			source: item.source,
			path: item.skill.path,
			useWhen: getUseWhen(item.skill),
		};
		scanned += 1;
		if (matchesQuery(candidate, options.query ?? "")) candidates.push(candidate);
	}
	candidates.sort((a, b) => compareSkillOrder(a.name, a.path, b.name, b.path));
	reportConventionImportCandidates(
		await collectConventionImportCandidates(projectContext, source, policy),
		seenNames,
		diagnostics,
	);
	const limit = normalizeLimit(options.limit);
	const offset = normalizeOffset(options.offset);
	const matching = candidates.length;
	const page = candidates.slice(offset, offset + limit);
	// Continuation is omitted on the final page, so "is there more" is the
	// presence of the field rather than a value the caller has to compare.
	const nextOffset = offset + page.length < matching ? offset + page.length : undefined;
	// Appended directly instead of through pushDiagnostic: these are the only
	// messages that explain why a skill the caller can see on disk is absent
	// from the result, and the reported case (several stale
	// skills.customDirectories entries, one "does not exist" message each)
	// fills the MAX_DIAGNOSTICS budget before the slice is ever reached. A
	// dropped paging notice makes the truncation invisible again.
	if (page.length === 0) {
		if (offset > 0 && matching > 0) {
			diagnostics.push(
				`no skills at offset ${offset}; ${matching} matching skill${matching === 1 ? "" : "s"} total, pass --offset 0 to start over`,
			);
		}
	} else if (nextOffset !== undefined) {
		diagnostics.push(
			`showing ${offset + 1}-${offset + page.length} of ${matching} matching skills; pass --offset ${nextOffset} for the next page, or narrow the query`,
		);
	} else if (offset > 0) {
		// Final page of a multi-page walk: no continuation to offer, but the
		// caller still needs to know this page is not the whole matching set.
		diagnostics.push(`showing ${offset + 1}-${offset + page.length} of ${matching} matching skills`);
	}
	return {
		candidates: page,
		scanned,
		matching,
		offset,
		...(nextOffset === undefined ? {} : { nextOffset }),
		diagnostics: { messages: diagnostics },
	};
}

export async function findRuntimeSkillByName(
	cwd: string,
	name: string,
	policy?: SkillsSettings,
	home?: string,
	agentDir?: string,
	profileAuthority?: "default" | "custom",
	allowExternalUserSkillSymlinks?: boolean,
): Promise<Skill | undefined> {
	const normalized = name.trim();
	if (!normalized) return undefined;
	if (isCanonicalGjcWorkflowSkillFilesystemAlias(normalized)) return undefined;
	const hasExplicitHome = home !== undefined;
	const resolvedHome = home ?? getRuntimeHome();
	const resolvedAgentDir = resolveRuntimeAgentDir(resolvedHome, agentDir, hasExplicitHome);
	const resolvedProfileAuthority =
		profileAuthority ??
		(!hasExplicitHome
			? agentDir !== undefined && normalizePathForComparison(agentDir) !== normalizePathForComparison(getAgentDir())
				? "custom"
				: getAgentProfileAuthority()
			: undefined);
	const loaded = await loadSkills({
		...policy,
		cwd,
		home: resolvedHome,
		agentDir: resolvedAgentDir,
		profileAuthority: resolvedProfileAuthority,
		allowExternalUserSkillSymlinks: allowExternalUserSkillSymlinks ?? resolveGlobalUserSkillLinkTrust(policy ?? {}),
	});
	return loaded.skills.find(skill => skill.name === normalized);
}
