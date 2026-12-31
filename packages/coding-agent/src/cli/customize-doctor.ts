/**
 * `gjc customize doctor` — provenance-aware customization inspection.
 *
 * Answers, for one project: what did GJC discover, which source convention won,
 * what is disabled/shadowed/rejected/quarantined, and why is a tool, skill,
 * hook, extension, command, MCP server, or plugin bundle absent.
 *
 * The command is read-only and reuses the canonical discovery registry
 * (`loadCapability`) and the exact session-startup consumers (`loadSkills`,
 * `loadSlashCommands`, `loadAllMCPConfigs`, plugin-bundle registry). It never
 * re-implements discovery, never executes hooks, never connects MCP servers,
 * and never prints credentials, endpoint tokens, auth headers, env values, or
 * raw config dumps.
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	getAgentDir,
	getMCPConfigPath,
	getPluginsLockfile,
	getPluginsNodeModules,
	getPluginsPackageJson,
	getProjectDir,
	normalizePathForComparison,
	sanitizeDisplayLine,
} from "@gajae-code/utils";
import { type ExtensionModule, extensionModuleCapability } from "../capability/extension-module";
import { findRepoRoot } from "../capability/fs";
import { type Hook, hookCapability } from "../capability/hook";
import { type MCPServer, mcpCapability } from "../capability/mcp";
import { type Skill, skillCapability } from "../capability/skill";
import { type SlashCommand, slashCommandCapability } from "../capability/slash-command";
import { type CustomTool, toolCapability } from "../capability/tool";
import type { Capability, LoadContext, LoadResult, LoadResultRefusal, SourceMeta } from "../capability/types";
import { Settings, type Settings as SettingsInstance } from "../config/settings";
import { resolveGlobalUserSkillLinkTrust, resolveSkillScopeTrust } from "../config/skill-settings-defaults";
import { getEmbeddedDefaultGjcSkills } from "../defaults/gjc-defaults";
import { initializeWithSettings, loadCapability } from "../discovery";
import { inspectClaudeConvention } from "../discovery/claude";
import { inspectCodexConvention } from "../discovery/codex";
import { createSkillInstallLoaderScanBudget, getExtensionNameFromPath, scanSkillsFromDir } from "../discovery/helpers";
import { functionHookGrantHash, normalizeFunctionHookGrant } from "../extensibility/extensions/function-hooks";
import { compileGjcPluginBundle } from "../extensibility/gjc-plugins/compiler";
import { summarizeGjcPluginObservability } from "../extensibility/gjc-plugins/observability";
import { loadEffectiveGjcPluginRegistry, projectPluginsDisabled } from "../extensibility/gjc-plugins/registry";
import { installedPluginNames } from "../extensibility/plugins/installed-names";
import { getEnabledPlugins, resolvePluginExtensionPaths } from "../extensibility/plugins/loader";
import {
	isLoadableSkillProvider,
	loadSkills,
	SKILL_CUSTOM_DIRECTORY_LIMIT,
	selectCustomSkillDirectories,
} from "../extensibility/skills";
import { loadSlashCommands } from "../extensibility/slash-commands";
import { resolvePath } from "../extensibility/utils";
import { loadAllMCPConfigs } from "../runtime-mcp/config";
import { readDisabledServers } from "../runtime-mcp/config-writer";
import { omitUnapprovedProjectStdio } from "../runtime-mcp/manager";
import { canonicalizeMCPEndpoint } from "../runtime-mcp/pool-key";
import { redactMCPEndpoint } from "../runtime-mcp/redaction";
import { resolveNativeProjectMcpAutoload } from "../runtime-mcp/startup-policy";
import {
	getSkillFilesystemIdentity,
	isCanonicalGjcWorkflowSkillFilesystemAlias,
} from "../skill-state/canonical-skills";
import { resolveDiscoveryPrecedence } from "./customize-doctor-precedence";

// =============================================================================
// Public types (stable JSON contract)
// =============================================================================

export type CustomizeSurfaceKind = "mcp" | "skill" | "hook" | "tool" | "extension" | "command" | "plugin-bundle";

/**
 * Provenance class of a discovered item — the reusable read model for the
 * `/extensions` surface (#4291) and CI/setup tooling.
 *
 * - `canonical`: project/global `.gjc` entries and GJC bundled defaults — the
 *   primary load path and the persisted authority for sessions.
 * - `convention`: items exposed by registered non-native discovery providers
 *   (claude-plugins, claude/codex hooks, agents, cursor, gemini, opencode,
 *   windsurf, cline, github, mcp-json, ssh). The item status identifies whether
 *   a discovered item is active, stored-only, or otherwise excluded at runtime.
 * - `import-candidate`: Claude Code / Codex project (+ global) files on
 *   surfaces GJC deliberately never loads. Reported for provenance only; never
 *   active runtime authority. Candidates for a future import flow (#4291).
 * - `imported`: items carrying explicit import provenance (reserved; no import
 *   command exists yet, so nothing emits this today).
 * - `plugin`: plugin bundles (npm plugin packages + GJC plugin bundles).
 */
export type CustomizeSourceClass = "canonical" | "convention" | "import-candidate" | "imported" | "plugin";

export type CustomizeItemStatus =
	| "loaded"
	| "disabled"
	| "shadowed"
	| "rejected"
	| "quarantined"
	| "stored-only"
	| "ignored";

/**
 * Bounded, documented reason codes. One reason per item; distinct examples
 * (malformed, disabled, shadowed, quarantined, policy-blocked) are always
 * distinguishable by `reason` alone.
 */
export type CustomizeReasonCode =
	| "loaded"
	| "managed"
	| "storage-only"
	| "disabled-extension"
	| "disabled-provider"
	| "disabled-server"
	| "disabled-bundle"
	| "shadowed-by-precedence"
	| "invalid-config"
	| "load-error"
	| "quarantined"
	| "policy-blocked"
	| "source-ignored";

export interface CustomizePrecedenceEntry {
	provider: string;
	displayName: string;
	priority: number;
	enabled: boolean;
}

export interface McpSafeSummary {
	transport?: "stdio" | "http" | "sse";
	/** Executable path for stdio servers (safe: no credential values). */
	command?: string;
	/** Arguments with secret-looking values replaced by "<redacted>". */
	args?: string[];
	/** Endpoint with userinfo/path/query redacted via redactMCPEndpoint. */
	url?: string;
	/** Environment variable names only — values are never emitted. */
	envKeys?: string[];
	hasHeaders: boolean;
	hasAuth: boolean;
	hasOauth: boolean;
	enabled?: boolean;
	autoload?: boolean;
	/** True when session startup would include this server in its connect set. */
	connectable: boolean;
}

export interface CustomizeDoctorItem {
	name: string;
	kind: CustomizeSurfaceKind;
	/** Provenance class (see CustomizeSourceClass). */
	sourceClass: CustomizeSourceClass;
	convention: string;
	provider: string;
	providerName: string;
	scope: "user" | "project" | "native";
	path: string;
	status: CustomizeItemStatus;
	severity: "info" | "warning";
	reason: CustomizeReasonCode;
	detail: string;
	remediation: string[];
	trust: string;
	restartRequired: boolean;
	precedence: {
		priority: number;
		shadowedBy?: WinnerIdentity;
	};
	effectiveWinner?: WinnerIdentity;
	/** Present only for MCP servers. */
	mcp?: McpSafeSummary;
	/** Present only for quarantined plugin-bundle surfaces. */
	quarantineCode?: string;
	/** Metadata-only Function Hook policy projection; hook code is never executed. */
	functionHooks?: CustomizeFunctionHookSummary[];
}

export interface WinnerIdentity {
	name: string;
	provider: string;
	scope: "user" | "project" | "native";
	path?: string;
}

export interface CustomizeFunctionHookSummary {
	extensionId: string;
	order: number;
	event: string;
	target?: string;
	phase?: "before" | "after";
	scope: "user" | "project";
	plugin: string;
	relativePath: string;
	status: "disabled" | "quarantined" | "blocked-isolate" | "legacy-active";
	requestedCapabilities: string[];
	effectiveCapabilities: string[];
	attenuateDownstream: string[];
	networkDestinations: string[];
	filesystemRoots: string[];
	capabilityHash?: string;
	implementationHash?: string;
	quarantineCode?: string;
	remediation: string;
}

export interface CustomizeDoctorSurface {
	kind: CustomizeSurfaceKind;
	displayName: string;
	description: string;
	precedence: CustomizePrecedenceEntry[];
	items: CustomizeDoctorItem[];
	/** Skill-surface policy notes (why discovery is off or scoped). */
	skillScopeNotes?: string[];
	/** Surface-level warnings (for example a failed startup projection). */
	warnings?: string[];
}

export interface CustomizeDoctorReport {
	schemaVersion: 2;
	command: "customize doctor";
	cwd: string;
	generatedAt: string;
	policy: {
		skillsEnabled: boolean;
		skillScopeNotes: string[];
		disabledProviders: string[];
		mcpNote: string;
		/** Conventions present on disk but deliberately not in the load path. */
		conventionsNotLoaded: string[];
		/** User-home convention directories present (global import candidates). */
		globalImportCandidateDirs: string[];
		/** Stable descriptor table for the sourceClass taxonomy (CI contract). */
		sourceClasses: Array<{ sourceClass: CustomizeSourceClass; description: string }>;
	};
	surfaces: CustomizeDoctorSurface[];
	summary: Record<string, number>;
	warnings: string[];
}

export interface CustomizeDoctorCommandOptions {
	json: boolean;
	cwd?: string;
}

// =============================================================================
// Constants
// =============================================================================

const REDACTED = "<redacted>";

const SENSITIVE_KEY_PATTERN =
	/(?:token|secret|key|credential|password|passwd|pwd|authorization|auth|bearer|cookie|session|apikey)/i;

const SURFACE_ORDER: CustomizeSurfaceKind[] = ["mcp", "skill", "hook", "tool", "extension", "command", "plugin-bundle"];

const SURFACE_DISPLAY: Record<CustomizeSurfaceKind, string> = {
	mcp: "MCP Servers",
	skill: "Skills",
	hook: "Hooks",
	tool: "Custom Tools",
	extension: "Extension Modules",
	command: "Slash Commands",
	"plugin-bundle": "Plugin Bundles",
};

const SURFACE_DESCRIPTION: Record<CustomizeSurfaceKind, string> = {
	mcp: "Model Context Protocol server configurations discovered from GJC and other registered conventions",
	skill: "Skill definitions discovered from GJC and other registered conventions",
	hook: "Hook files discovered from GJC and other registered conventions",
	tool: "Custom tool modules discovered from GJC and other registered conventions",
	extension: "Extension modules discovered from GJC and other registered conventions",
	command: "Slash command templates discovered from GJC and other registered conventions",
	"plugin-bundle": "Installed GJC plugin bundles and npm plugin packages",
};

/**
 * Stable descriptor table for the sourceClass taxonomy. Serves as the read
 * model contract for `/extensions` (#4291): consumers can rely on the class
 * names and descriptions without parsing item internals.
 */
const SOURCE_CLASS_DESCRIPTIONS: Array<{ sourceClass: CustomizeSourceClass; description: string }> = [
	{
		sourceClass: "canonical",
		description:
			"Project/global .gjc entries and GJC bundled defaults — the primary, authoritative load path for sessions.",
	},
	{
		sourceClass: "convention",
		description:
			"Items exposed by registered convention providers (claude-plugins, claude/codex hooks, agents, cursor, gemini, opencode, windsurf, cline, github, mcp-json, ssh); item status identifies runtime eligibility.",
	},
	{
		sourceClass: "import-candidate",
		description:
			"Claude Code / Codex project (and global) files on surfaces GJC deliberately never loads. Reported for provenance as import candidates; never active runtime authority.",
	},
	{
		sourceClass: "imported",
		description:
			"Items carrying explicit import provenance from another host. Reserved: no import command exists today, so nothing emits this class yet.",
	},
	{
		sourceClass: "plugin",
		description: "Plugin bundles (npm plugin packages and GJC plugin bundles) contributed by the plugin runtime.",
	},
];

const TRUST_BY_KIND: Record<CustomizeSurfaceKind, string> = {
	mcp: "MCP servers run arbitrary local commands and may reach the network and filesystem. Only connect servers you trust.",
	skill: "Skills are markdown prompts; they do not execute code by themselves.",
	hook: "Hook files execute arbitrary code when a session runs them.",
	tool: "Custom tool modules execute arbitrary code.",
	extension: "Extension modules execute arbitrary code.",
	command: "Slash commands expand to prompt text; they do not execute code.",
	"plugin-bundle":
		"Plugin bundles execute code and may add tools, hooks, MCP servers, and appendices. Only install bundles you trust.",
};

/** Whether a restart/new session is required for changes to take effect. */
function restartRequiredFor(_kind: CustomizeSurfaceKind): boolean {
	// Every customization projection describes startup-owned state. MCP is not
	// an in-session public reload surface, so it follows the same contract as
	// every other customization kind.
	return true;
}

function sourceClassFor(provider: string): CustomizeSourceClass {
	switch (provider) {
		case "native":
		case "bundled":
			return "canonical";
		case "plugin":
		case "gjc-bundle":
			return "plugin";
		// "claude"/"codex" items arriving through the registry (hooks) are load-path
		// participants, so they classify as "convention"; the import-candidate class
		// is only assigned by the direct foreign-convention inspection below.
		default:
			return "convention";
	}
}

function conventionForProvider(provider: string): string {
	switch (provider) {
		case "native":
		case "bundled":
			return "gjc";
		case "claude":
			return "claude-project";
		case "claude-plugins":
			return "claude-plugin";
		case "codex":
			return "codex-project";
		case "cursor":
			return "cursor-project";
		case "gemini":
			return "gemini-project";
		case "opencode":
			return "opencode-project";
		case "windsurf":
			return "windsurf-project";
		case "cline":
			return "cline-project";
		case "agents":
			return "agents-md";
		case "mcp-json":
			return "mcp-json";
		case "github":
			return "github";
		case "ssh":
			return "ssh-config";
		case "plugin":
			return "plugin";
		case "custom":
			return "explicit-config";
		default:
			return provider;
	}
}

function scopeOf(meta: SourceMeta): "user" | "project" | "native" {
	return meta.level;
}

// =============================================================================
// Discovery helper (canonical `loadCapability` projection, no re-implementation)
// =============================================================================

interface DiscoveredEntry<T> {
	item: T;
	name: string;
	path: string;
	provider: string;
	providerName: string;
	scope: "user" | "project" | "native";
	priority: number;
	shadowed: boolean;
	shadowedBy?: WinnerIdentity;
	invalidReason?: string;
	/** Canonical dashboard id (`capability.toExtensionId`), when defined. */
	extensionId?: string;
}

interface DiscoveredSet<T> {
	entries: DiscoveredEntry<T>[];
	precedence: CustomizePrecedenceEntry[];
	refusals: LoadResultRefusal[];
}

async function discoverCapability<T extends { _source: SourceMeta }>(
	capability: Capability<T>,
	cwd: string,
	activeSettings: SettingsInstance,
	options: {
		nameOf: (item: T) => string;
		pathOf: (item: T) => string;
		extensionIdOf?: (item: T) => string | undefined;
		precedenceEligible?: (item: T) => boolean;
		respectDisabledProviders?: boolean;
		sortEntries?: boolean;
	},
): Promise<DiscoveredSet<T>> {
	const disabledProviders = new Set(activeSettings.get("disabledProviders"));
	const result = await loadCapability<T>(capability.id, {
		cwd,
		settings: activeSettings,
		includeDisabled: true,
		includeInvalid: true,
		includeDisabledProviders: true,
	});

	// Resolve provider-order winners only after applying surface eligibility and
	// the configured provider-disabled policy.
	const resolvedPrecedence = resolveDiscoveryPrecedence(
		result.all.map(item => ({
			key: capability.key(item),
			name: options.nameOf(item),
			provider: item._source.provider,
			scope: scopeOf(item._source),
			path: options.pathOf(item),
			eligible: options.precedenceEligible?.(item) ?? true,
			enabled: options.respectDisabledProviders === false || !disabledProviders.has(item._source.provider),
		})),
	);
	const entries: DiscoveredEntry<T>[] = result.all.map((item, index) => {
		const precedence = resolvedPrecedence[index];
		if (!precedence) throw new Error("discovery precedence result is missing an item");
		return {
			item,
			name: options.nameOf(item),
			path: options.pathOf(item),
			provider: item._source.provider,
			providerName: item._source.providerName,
			scope: scopeOf(item._source),
			priority: capability.providers.find(p => p.id === item._source.provider)?.priority ?? 0,
			shadowed: precedence.shadowed,
			shadowedBy: precedence.shadowedBy,
			invalidReason: capability.validate?.(item),
			extensionId: options.extensionIdOf?.(item),
		};
	});

	if (options.sortEntries !== false) {
		entries.sort((a, b) => a.name.localeCompare(b.name) || a.provider.localeCompare(b.provider));
	}

	const precedence: CustomizePrecedenceEntry[] = capability.providers.map(p => ({
		provider: p.id,
		displayName: p.displayName,
		priority: p.priority,
		enabled: options.respectDisabledProviders === false || !disabledProviders.has(p.id),
	}));

	return { entries, precedence, refusals: result.refusals ?? [] };
}

function disabledExtensionIds(activeSettings: SettingsInstance): Set<string> {
	return new Set(activeSettings.get("disabledExtensions"));
}

// =============================================================================
// MCP safe summary / redaction
// =============================================================================

function redactArgs(args: string[] | undefined): string[] | undefined {
	if (!args || args.length === 0) return undefined;
	const redacted: string[] = [];
	let redactNext = false;
	for (const arg of args) {
		if (redactNext) {
			redacted.push(REDACTED);
			redactNext = false;
			continue;
		}
		const equalsIndex = arg.indexOf("=");
		if (equalsIndex > 0) {
			const key = arg.slice(0, equalsIndex);
			redacted.push(SENSITIVE_KEY_PATTERN.test(key) ? `${key}=${REDACTED}` : arg);
			continue;
		}
		if (arg.startsWith("-") && SENSITIVE_KEY_PATTERN.test(arg)) {
			redacted.push(arg);
			redactNext = true;
			continue;
		}
		redacted.push(SENSITIVE_KEY_PATTERN.test(arg) ? REDACTED : arg);
	}
	return redacted;
}

function safeMcpSummary(server: MCPServer, connectable: boolean): McpSafeSummary {
	const envKeys = server.env ? Object.keys(server.env).sort() : undefined;
	return {
		transport: server.transport ?? (server.command ? "stdio" : server.url ? "http" : undefined),
		command: server.command,
		args: redactArgs(server.args),
		// The canonical redactor runs values through the URL API, which
		// percent-encodes the "<redacted>" placeholder; decode it for display.
		url: redactMCPEndpoint(server.url)?.replaceAll("%3Credacted%3E", REDACTED),
		envKeys,
		hasHeaders: server.headers !== undefined && Object.keys(server.headers).length > 0,
		hasAuth: server.auth !== undefined,
		hasOauth: server.oauth !== undefined,
		enabled: server.enabled,
		autoload: server.autoload,
		connectable,
	};
}

// =============================================================================
// Item builders
// =============================================================================

function baseItem<T extends { _source: SourceMeta }>(
	kind: CustomizeSurfaceKind,
	entry: DiscoveredEntry<T>,
): Omit<CustomizeDoctorItem, "status" | "severity" | "reason" | "detail" | "remediation"> {
	return {
		name: entry.name,
		kind,
		sourceClass: sourceClassFor(entry.provider),
		convention: conventionForProvider(entry.provider),
		provider: entry.provider,
		providerName: entry.providerName,
		scope: entry.scope,
		path: entry.path,
		trust: TRUST_BY_KIND[kind],
		restartRequired: restartRequiredFor(kind),
		precedence: {
			priority: entry.priority,
			shadowedBy: entry.shadowedBy,
		},
	};
}

function finalizeItem(
	base: Omit<CustomizeDoctorItem, "status" | "severity" | "reason" | "detail" | "remediation">,
	status: CustomizeItemStatus,
	reason: CustomizeReasonCode,
	detail: string,
	remediation: string[],
	extra?: Partial<CustomizeDoctorItem>,
): CustomizeDoctorItem {
	const item: CustomizeDoctorItem = {
		...base,
		status,
		severity: status === "rejected" || status === "quarantined" ? "warning" : "info",
		reason,
		detail,
		remediation,
		...extra,
	};
	if (status !== "shadowed") delete item.precedence.shadowedBy;
	return item;
}

interface RefusedSkillOverrides {
	provider?: string;
	providerName?: string;
	sourceClass?: CustomizeSourceClass;
	convention?: string;
	scope?: "user" | "project" | "native";
	priority?: number;
}

function refusedSkillBase(
	refusal: LoadResultRefusal,
	overrides: RefusedSkillOverrides = {},
): Omit<CustomizeDoctorItem, "status" | "severity" | "reason" | "detail" | "remediation"> {
	const provider = overrides.provider ?? refusal.provider ?? "custom";
	const providerMeta = skillCapability.providers.find(providerInfo => providerInfo.id === provider);
	return {
		name: refusal.name ?? (path.basename(path.dirname(refusal.path)) || path.basename(refusal.path) || refusal.path),
		kind: "skill",
		sourceClass: overrides.sourceClass ?? sourceClassFor(provider),
		convention: overrides.convention ?? conventionForProvider(provider),
		provider,
		providerName: overrides.providerName ?? providerMeta?.displayName ?? provider,
		scope: overrides.scope ?? refusal.level ?? "user",
		path: refusal.path,
		trust: TRUST_BY_KIND.skill,
		restartRequired: restartRequiredFor("skill"),
		precedence: { priority: overrides.priority ?? providerMeta?.priority ?? 0 },
	};
}

function refusedSkillRemediation(refusal: LoadResultRefusal): string[] {
	if (refusal.code.startsWith("install-loader")) {
		return [
			`Remove the flagged install-loader content from ${refusal.path} or replace this skill`,
			"or set skills.refuseInstallLoaders false (user/global setting) to disable the install-loader check",
		];
	}
	return [`Review ${refusal.path} and remove the refused content`];
}

// =============================================================================
// Surface collectors
// =============================================================================

async function collectMcps(cwd: string, activeSettings: SettingsInstance): Promise<CustomizeDoctorSurface> {
	const { entries, precedence } = await discoverCapability(mcpCapability, cwd, activeSettings, {
		nameOf: server => server.name,
		pathOf: server => server._source.path,
		extensionIdOf: server => mcpCapability.toExtensionId?.(server),
	});
	const disabledServers = new Set(await readDisabledServers(getMCPConfigPath("user", cwd)));
	const disabledExts = disabledExtensionIds(activeSettings);
	const disabledProviders = new Set(activeSettings.get("disabledProviders"));
	// The startup projection: `loadAllMCPConfigs` is what a session uses when
	// connecting MCP servers at startup (`--mcp-config` names one exact file). A single
	// policy-violating endpoint (for example userinfo in a URL) fails the whole
	// projection closed at startup, so catch it and report instead of losing
	// the surface.
	let connectableNames = new Set<string>();
	const surfaceWarnings: string[] = [];
	try {
		const projectMcp = resolveNativeProjectMcpAutoload(activeSettings, false);
		const startupProjection = await loadAllMCPConfigs(cwd, {
			agentDir: getAgentDir(),
			nativeOnly: true,
			autoloadOnly: true,
			settings: activeSettings,
			confined: false,
			...projectMcp,
		});
		omitUnapprovedProjectStdio(startupProjection.configs, startupProjection.sources, projectMcp.allowProjectStdio);
		connectableNames = new Set(Object.keys(startupProjection.configs));
	} catch (error) {
		surfaceWarnings.push(
			`Startup MCP projection failed closed: ${error instanceof Error ? error.message : String(error)}. Sessions cannot connect any discovered server until this is fixed.`,
		);
	}

	const items: CustomizeDoctorItem[] = entries.map(entry => {
		const server = entry.item as MCPServer;
		const base = baseItem("mcp", entry);
		if (entry.invalidReason) {
			return finalizeItem(
				base,
				"rejected",
				"invalid-config",
				`Invalid MCP server definition: ${entry.invalidReason}.`,
				[`Fix ${entry.path}`],
			);
		}
		if (entry.extensionId !== undefined && disabledExts.has(entry.extensionId)) {
			return finalizeItem(
				base,
				"disabled",
				"disabled-extension",
				`MCP server "${entry.name}" is disabled via the disabledExtensions setting.`,
				["gjc config set disabledExtensions '[]'", "or re-enable it in the extension dashboard"],
			);
		}
		if (disabledProviders.has(entry.provider)) {
			return finalizeItem(
				base,
				"disabled",
				"disabled-provider",
				`Provider "${entry.providerName}" is disabled via the disabledProviders setting, so startup ignores this config source.`,
				["gjc config set disabledProviders '[]'"],
			);
		}
		if (entry.shadowed && entry.shadowedBy) {
			return finalizeItem(
				base,
				"shadowed",
				"shadowed-by-precedence",
				`"${entry.name}" from ${entry.providerName} loses to ${entry.shadowedBy.name} from ${entry.shadowedBy.provider}/${entry.shadowedBy.scope}${entry.shadowedBy.path ? ` at ${entry.shadowedBy.path}` : ""}.`,
				[
					`Disable the winning source to let this one load: gjc config set disabledProviders '["${entry.shadowedBy.provider}"]'`,
					`or rename "${entry.name}" in ${entry.path}`,
				],
			);
		}
		// Startup endpoint policy: conversion canonicalizes http/sse endpoints
		// before the enabled filter, so a violating endpoint (userinfo, relative
		// URL) rejects the server even when it is disabled. Reuse the canonical
		// validator rather than duplicating the policy.
		if (server.url !== undefined) {
			try {
				canonicalizeMCPEndpoint(server.url);
			} catch (error) {
				return finalizeItem(
					base,
					"rejected",
					"policy-blocked",
					`MCP endpoint rejected by startup policy: ${error instanceof Error ? error.message : String(error)}.`,
					[`Fix the endpoint in ${entry.path} (no userinfo; absolute http(s) URL)`],
					{ mcp: safeMcpSummary(server, false) },
				);
			}
		}
		if (server.enabled === false || disabledServers.has(entry.name)) {
			return finalizeItem(
				base,
				"disabled",
				"disabled-server",
				`MCP server "${entry.name}" is disabled (enabled: false or listed in disabledServers).`,
				[`Set enabled: true or remove "${entry.name}" from disabledServers in ${entry.path}`],
			);
		}
		const connectable = connectableNames.has(entry.name);
		return finalizeItem(
			base,
			"stored-only",
			"storage-only",
			connectable
				? "Eligible for startup auto-connection in new sessions. Doctor does not connect MCP servers."
				: "Not eligible for startup auto-connection in new sessions because autoload or project MCP startup policy excludes this server.",
			[
				`gjc --mcp-config ${entry.path} to load one exact config file (autoload: false servers stay unloaded; flip autoload and start a new session)`,
			],
			{ mcp: safeMcpSummary(server, connectable) },
		);
	});

	return {
		kind: "mcp",
		displayName: SURFACE_DISPLAY.mcp,
		description: SURFACE_DESCRIPTION.mcp,
		precedence,
		items,
		warnings: surfaceWarnings.length > 0 ? surfaceWarnings : undefined,
	};
}

async function collectSkills(cwd: string, activeSettings: SettingsInstance): Promise<CustomizeDoctorSurface> {
	const {
		entries,
		precedence,
		refusals: capabilityRefusals,
	} = await discoverCapability(skillCapability, cwd, activeSettings, {
		nameOf: skill => skill.name,
		pathOf: skill => skill.path,
		extensionIdOf: skill => skillCapability.toExtensionId?.(skill),
		respectDisabledProviders: false,
	});
	const skillsEnabled = activeSettings.get("skills.enabled") === true;
	const disabledExts = disabledExtensionIds(activeSettings);
	const ignoredPatterns = activeSettings.get("skills.ignoredSkills") ?? [];
	const includePatterns = activeSettings.get("skills.includeSkills") ?? [];

	// Exact session-startup consumer (sdk/session.ts): loadSkills only runs when
	// skills.enabled is true; only providers accepted by loadSkills survive its filters.
	const loadedIdentities = new Set<string>();
	const loadedNames = new Set<string>();
	const effectiveSkillWinners = new Map<string, WinnerIdentity>();
	const startupRefusals: LoadResultRefusal[] = [];
	if (skillsEnabled) {
		const result = await loadSkills({
			...activeSettings.getGroup("skills"),
			cwd,
			disabledExtensions: activeSettings.get("disabledExtensions"),
			allowExternalUserSkillSymlinks: resolveGlobalUserSkillLinkTrust({
				trustUserSkills: activeSettings.getGlobal("skills.trustUserSkills"),
				enablePiUser: activeSettings.getGlobal("skills.enablePiUser"),
			}),
		});
		for (const skill of result.skills) {
			const skillIdentity = getSkillFilesystemIdentity(skill.name);
			loadedNames.add(skillIdentity);
			const source = skill._source;
			if (!source) continue;
			const provider = source.provider;
			if (provider) {
				if (!effectiveSkillWinners.has(skillIdentity)) {
					effectiveSkillWinners.set(skillIdentity, {
						name: skill.name,
						provider,
						scope: source.level,
						path: skill.filePath,
					});
				}
				loadedIdentities.add(
					`${getSkillFilesystemIdentity(skill.name)}\0${provider}\0${normalizePathForComparison(skill.filePath)}`,
				);
			}
		}
		startupRefusals.push(...(result.refusals ?? []));
	}
	const startupRefusalsByPath = new Map(
		startupRefusals.map(refusal => [normalizePathForComparison(refusal.path), refusal]),
	);

	const skillScopeNotes: string[] = [];
	const surfaceWarnings: string[] = [];
	if (!skillsEnabled) {
		skillScopeNotes.push(
			"skills.enabled is false: sessions load only the four bundled workflow skills. Enable discovery with `gjc config set skills.enabled true`.",
		);
	}
	if (skillsEnabled && !resolveSkillScopeTrust(activeSettings.getGroup("skills"), "project")) {
		skillScopeNotes.push(
			"Project skills are not trusted (skills.trustProjectSkills is false, or legacy skills.enablePiProject is false): project .gjc/skills are not loaded even with skills.enabled true.",
		);
	}
	if (skillsEnabled && !resolveSkillScopeTrust(activeSettings.getGroup("skills"), "user")) {
		skillScopeNotes.push(
			"User skills are not trusted (skills.trustUserSkills is false, or legacy skills.enablePiUser is false): user-level skills are not loaded even with skills.enabled true.",
		);
	}

	const items: CustomizeDoctorItem[] = entries.map(entry => {
		const base = baseItem("skill", entry);
		if (entry.invalidReason) {
			return finalizeItem(base, "rejected", "invalid-config", `Invalid skill: ${entry.invalidReason}.`, [
				`Fix ${entry.path}`,
			]);
		}
		if (!isLoadableSkillProvider(entry.provider)) {
			return finalizeItem(
				base,
				"ignored",
				"source-ignored",
				"GJC loads skills only from .gjc (native) locations. Skills discovered from other agent conventions are deliberately not loaded at session startup.",
				[`Move the skill under .gjc/skills/<name>/SKILL.md to make it loadable`],
			);
		}
		if (!skillsEnabled) {
			return finalizeItem(
				base,
				"disabled",
				"policy-blocked",
				"Skill discovery is disabled (skills.enabled is false), so this skill is not loaded by sessions.",
				["gjc config set skills.enabled true"],
			);
		}
		if (entry.extensionId !== undefined && disabledExts.has(entry.extensionId)) {
			return finalizeItem(
				base,
				"disabled",
				"disabled-extension",
				`Skill "${entry.name}" is disabled via the disabledExtensions setting.`,
				["gjc config set disabledExtensions '[]'", "or re-enable it in the extension dashboard"],
			);
		}
		const runtimeWinner = effectiveSkillWinners.get(getSkillFilesystemIdentity(entry.name));
		const isRuntimeWinner =
			runtimeWinner !== undefined &&
			runtimeWinner.provider === entry.provider &&
			runtimeWinner.scope === entry.scope &&
			normalizePathForComparison(runtimeWinner.path ?? "") === normalizePathForComparison(entry.path);
		if (runtimeWinner && !isRuntimeWinner) {
			const winner = runtimeWinner;
			return finalizeItem(
				base,
				"shadowed",
				"shadowed-by-precedence",
				`"${entry.name}" from ${entry.providerName} loses to ${winner.name} from ${winner.provider}/${winner.scope}${winner.path ? ` at ${winner.path}` : ""}.`,
				[
					`Disable the winning source to let this one load: gjc config set disabledProviders '["${winner.provider}"]'`,
					`or rename "${entry.name}" in ${entry.path}`,
				],
				{ precedence: { priority: entry.priority, shadowedBy: winner } },
			);
		}
		if (isCanonicalGjcWorkflowSkillFilesystemAlias(entry.name)) {
			return finalizeItem(
				base,
				"shadowed",
				"shadowed-by-precedence",
				`"${entry.name}" is a bundled GJC workflow skill; the bundled definition takes precedence in sessions and this discovered copy is never used (sdk/session.ts withEmbeddedDefaultGjcSkills).`,
				[`Rename ${entry.path} to make it loadable`],
				{
					precedence: {
						priority: entry.priority,
						shadowedBy: { name: entry.name, provider: "bundled", scope: "native" },
					},
				},
			);
		}
		if (
			loadedIdentities.has(
				`${getSkillFilesystemIdentity(entry.name)}\0${entry.provider}\0${normalizePathForComparison(entry.path)}`,
			)
		) {
			return finalizeItem(base, "loaded", "loaded", "Loaded by session startup.", []);
		}
		const entryRefusal = startupRefusalsByPath.get(normalizePathForComparison(entry.path));
		if (entryRefusal) {
			return finalizeItem(
				base,
				"rejected",
				"policy-blocked",
				`Startup refused this skill: ${entryRefusal.reason}`,
				refusedSkillRemediation(entryRefusal),
			);
		}
		if (ignoredPatterns.length > 0 || includePatterns.length > 0) {
			return finalizeItem(
				base,
				"disabled",
				"policy-blocked",
				"Discovered but not present in the session skill list; check skills.ignoredSkills and skills.includeSkills patterns.",
				["gjc config reset skills.ignoredSkills", "gjc config reset skills.includeSkills"],
			);
		}
		return finalizeItem(
			base,
			"stored-only",
			"policy-blocked",
			"Discovered but not present in the session skill list (name collision, untrusted scope, or include/ignore pattern).",
			["Check skills.ignoredSkills, skills.includeSkills, skills.trustUserSkills, and skills.trustProjectSkills"],
		);
	});

	const pushRefusedSkill = (refusal: LoadResultRefusal, overrides?: RefusedSkillOverrides): void => {
		const base = refusedSkillBase(refusal, overrides);
		if (!skillsEnabled) {
			items.push(
				finalizeItem(
					base,
					"disabled",
					"policy-blocked",
					"Skill discovery is disabled (skills.enabled is false), so this skill is not loaded by sessions.",
					["gjc config set skills.enabled true"],
				),
			);
			return;
		}
		if (disabledExts.has(`skill:${base.name}`)) {
			items.push(
				finalizeItem(
					base,
					"disabled",
					"disabled-extension",
					`Skill "${base.name}" is disabled via the disabledExtensions setting.`,
					["gjc config set disabledExtensions '[]'", "or re-enable it in the extension dashboard"],
				),
			);
			return;
		}
		items.push(
			finalizeItem(
				base,
				"rejected",
				"policy-blocked",
				`Startup refused this skill: ${refusal.reason}`,
				refusedSkillRemediation(refusal),
			),
		);
	};
	for (const refusal of capabilityRefusals) {
		pushRefusedSkill(refusal);
	}

	// Explicit-config skills (skills.customDirectories). Session startup scans
	// these outside the capability registry via loadSkills (providerId "custom");
	// mirror that scan with the same helper and options so the report cannot
	// drift from startup.
	const customDirs = activeSettings.get("skills.customDirectories") ?? [];
	const home = os.homedir();
	const customDirectorySelection = await selectCustomSkillDirectories(customDirs, home);
	if (customDirectorySelection.skippedCount > 0) {
		surfaceWarnings.push(
			`Skipping ${customDirectorySelection.skippedCount} additional custom skill director${customDirectorySelection.skippedCount === 1 ? "y" : "ies"} beyond the ${SKILL_CUSTOM_DIRECTORY_LIMIT} directory limit`,
		);
	}
	const customLoaderScanBudget = createSkillInstallLoaderScanBudget();
	const customScans = await Promise.all(
		customDirectorySelection.directories.map(async dir => ({
			scan: await scanSkillsFromDir(
				{
					cwd,
					home,
					repoRoot: null,
					refuseInstallLoaders: activeSettings.getGlobal("skills.refuseInstallLoaders") !== false,
				},
				{
					dir,
					providerId: "custom",
					level: "user",
					requireDescription: true,
					allowExternalUserSkillSymlinks: resolveGlobalUserSkillLinkTrust({
						trustUserSkills: activeSettings.getGlobal("skills.trustUserSkills"),
						enablePiUser: activeSettings.getGlobal("skills.enablePiUser"),
					}),
					loaderScanBudget: customLoaderScanBudget,
				},
			),
		})),
	);
	for (const { scan } of customScans) {
		for (const skill of scan.items) {
			const base: Omit<CustomizeDoctorItem, "status" | "severity" | "reason" | "detail" | "remediation"> = {
				name: skill.name,
				kind: "skill",
				sourceClass: "canonical",
				convention: "explicit-config",
				provider: "custom",
				providerName: "Custom",
				scope: "user",
				path: skill.path,
				trust: TRUST_BY_KIND.skill,
				restartRequired: restartRequiredFor("skill"),
				precedence: { priority: 0 },
			};
			if (!skillsEnabled) {
				items.push(
					finalizeItem(
						base,
						"disabled",
						"policy-blocked",
						"Skill discovery is disabled (skills.enabled is false), so this skill is not loaded by sessions.",
						["gjc config set skills.enabled true"],
					),
				);
				continue;
			}
			if (disabledExts.has(`skill:${skill.name}`)) {
				items.push(
					finalizeItem(
						base,
						"disabled",
						"disabled-extension",
						`Skill "${skill.name}" is disabled via the disabledExtensions setting.`,
						["gjc config set disabledExtensions '[]'", "or re-enable it in the extension dashboard"],
					),
				);
				continue;
			}
			if (isCanonicalGjcWorkflowSkillFilesystemAlias(skill.name)) {
				items.push(
					finalizeItem(
						base,
						"shadowed",
						"shadowed-by-precedence",
						`"${skill.name}" is a bundled GJC workflow skill; the bundled definition takes precedence in sessions and this custom-directory copy is never used (sdk/session.ts withEmbeddedDefaultGjcSkills).`,
						[`Rename ${skill.path} to make it loadable`],
						{
							precedence: {
								priority: 0,
								shadowedBy: { name: skill.name, provider: "bundled", scope: "native" },
							},
						},
					),
				);
				continue;
			}
			// Check for an already-loaded effective winner (native/convention
			// skill of the same name) BEFORE the loadedNames shortcut: when
			// loadSkills also scans customDirectories, a custom copy can appear
			// in loadedNames even though it loses the name collision to an
			// earlier-priority source. The collision must report shadowed-by-
			// precedence, not a second "loaded" item.
			const skillIdentity = getSkillFilesystemIdentity(skill.name);
			const collisionWinner = items.find(
				i => getSkillFilesystemIdentity(i.name) === skillIdentity && i.status === "loaded",
			);
			if (collisionWinner) {
				items.push(
					finalizeItem(
						base,
						"shadowed",
						"shadowed-by-precedence",
						`Custom-directory skill "${skill.name}" loses the name collision to ${collisionWinner.name} from ${collisionWinner.provider}/${collisionWinner.scope}.`,
						[`Rename ${skill.path} to make it loadable`],
						{
							precedence: {
								priority: 0,
								shadowedBy: {
									name: collisionWinner.name,
									provider: collisionWinner.provider,
									scope: collisionWinner.scope,
									...(collisionWinner.provider === "bundled" ? {} : { path: collisionWinner.path }),
								},
							},
						},
					),
				);
				continue;
			}
			if (loadedNames.has(skillIdentity)) {
				items.push(
					finalizeItem(base, "loaded", "loaded", "Loaded by session startup from skills.customDirectories.", []),
				);
				continue;
			}
			const startupRefusal = startupRefusalsByPath.get(normalizePathForComparison(skill.path));
			if (startupRefusal) {
				items.push(
					finalizeItem(
						base,
						"rejected",
						"policy-blocked",
						`Startup refused this skill: ${startupRefusal.reason}`,
						refusedSkillRemediation(startupRefusal),
					),
				);
				continue;
			}
			items.push(
				finalizeItem(
					base,
					"stored-only",
					"policy-blocked",
					"Discovered in skills.customDirectories but not present in the session skill list (include/ignore pattern or a name collision with another custom directory).",
					["Check skills.ignoredSkills and skills.includeSkills"],
				),
			);
		}
		for (const refusal of scan.refusals ?? []) {
			pushRefusedSkill(refusal, {
				provider: "custom",
				providerName: "Custom",
				sourceClass: "canonical",
				convention: "explicit-config",
				scope: "user",
				priority: 0,
			});
		}
	}

	// Bundled GJC workflow skills are a product invariant: sessions always
	// include them, and the bundled definition always wins over any discovered
	// same-name filesystem skill (sdk/session.ts withEmbeddedDefaultGjcSkills,
	// extensibility/skills.ts collision warning). Discovered same-name copies
	// are marked shadowed by the bundled entry above.
	for (const embedded of getEmbeddedDefaultGjcSkills()) {
		const base: Omit<CustomizeDoctorItem, "status" | "severity" | "reason" | "detail" | "remediation"> = {
			name: embedded.name,
			kind: "skill",
			sourceClass: "canonical",
			convention: "gjc",
			provider: "bundled",
			providerName: "GJC Bundled",
			scope: "native",
			path: embedded.filePath,
			trust: TRUST_BY_KIND.skill,
			restartRequired: restartRequiredFor("skill"),
			precedence: { priority: 0 },
		};
		items.push(
			finalizeItem(
				base,
				"loaded",
				"loaded",
				"Bundled GJC workflow skill — always available to sessions (product invariant), even when skills.enabled is false, and always takes precedence over any discovered same-name filesystem skill.",
				[],
			),
		);
	}

	return {
		kind: "skill",
		displayName: SURFACE_DISPLAY.skill,
		description: SURFACE_DESCRIPTION.skill,
		precedence,
		items,
		skillScopeNotes,
		warnings: surfaceWarnings.length > 0 ? surfaceWarnings : undefined,
	};
}

async function collectHooks(cwd: string, activeSettings: SettingsInstance): Promise<CustomizeDoctorSurface> {
	return collectNotExecutedAtStartup("hook", hookCapability, cwd, activeSettings, {
		nameOf: hook => hook.name,
		pathOf: hook => hook.path,
		precedenceEligible: hook => hook.level !== "project",
		notExecutedDetail:
			"Trusted filesystem hook module discovered for session-start activation. Doctor does not execute the module, so dynamic Function Hook registrations and effective runtime order remain opaque until a session loads it.",
		notExecutedRemediation: [
			"Review the trusted hook source before session startup",
			"Use plugin-bundle Function Hooks for declarative grants, hashes, quarantine, and metadata-only policy inspection",
		],
	});
}

async function collectTools(cwd: string, activeSettings: SettingsInstance): Promise<CustomizeDoctorSurface> {
	return collectNotExecutedAtStartup("tool", toolCapability, cwd, activeSettings, {
		nameOf: tool => tool.name,
		pathOf: tool => tool.path,
		notExecutedDetail:
			"Discovered and shown in the extension dashboard, but standalone sessions do not execute custom tool modules. Runtime custom tools come from validated GJC plugin bundles and MCP servers.",
		notExecutedRemediation: ["See `gjc plugin list` for plugin bundles that contribute runtime tools"],
	});
}

async function collectExtensions(cwd: string, activeSettings: SettingsInstance): Promise<CustomizeDoctorSurface> {
	const { entries, precedence } = await discoverCapability(extensionModuleCapability, cwd, activeSettings, {
		nameOf: ext => ext.name,
		pathOf: ext => ext.path,
		extensionIdOf: ext => extensionModuleCapability.toExtensionId?.(ext),
		sortEntries: false,
	});
	const disabledExts = disabledExtensionIds(activeSettings);
	const disabledProviders = new Set(activeSettings.get("disabledProviders"));
	const seenDiscoveredNames = new Set<string>();
	const seenStartupPaths = new Set<string>();
	const startupCandidates = new Map<string, WinnerIdentity[]>();

	// Mirror discoverAndLoadExtensions without importing code: filter disabled
	// providers and native project modules, then apply its first-wins native
	// name selection before adding enabled plugin entry points.
	for (const entry of entries) {
		if (disabledProviders.has(entry.provider)) continue;
		if (entry.provider === "native" && entry.scope === "project") continue;
		if (seenDiscoveredNames.has(entry.name)) continue;
		seenDiscoveredNames.add(entry.name);
		if (entry.provider !== "native" || entry.invalidReason) continue;
		if (entry.extensionId !== undefined && disabledExts.has(entry.extensionId)) continue;
		const resolvedPath = path.resolve(entry.path);
		if (seenStartupPaths.has(resolvedPath)) continue;
		seenStartupPaths.add(resolvedPath);
		const identity: WinnerIdentity = {
			name: entry.name,
			provider: entry.provider,
			scope: entry.scope,
			path: entry.path,
		};
		const candidates = startupCandidates.get(entry.name) ?? [];
		candidates.push(identity);
		startupCandidates.set(entry.name, candidates);
	}
	for (const plugin of await getEnabledPlugins(cwd, !projectPluginsDisabled())) {
		for (const pluginPath of resolvePluginExtensionPaths(plugin)) {
			const name = getExtensionNameFromPath(pluginPath);
			if (disabledExts.has(`extension-module:${name}`)) continue;
			const resolvedPath = path.resolve(pluginPath);
			if (seenStartupPaths.has(resolvedPath)) continue;
			seenStartupPaths.add(resolvedPath);
			const candidates = startupCandidates.get(name) ?? [];
			candidates.push({ name, provider: "plugin", scope: "user", path: pluginPath });
			startupCandidates.set(name, candidates);
		}
	}
	const globalExtensionPaths = activeSettings.getGlobal("extensions");
	const hasUnprojectedGlobalExtensionPath =
		Array.isArray(globalExtensionPaths) &&
		globalExtensionPaths.some(extensionPath => {
			if (typeof extensionPath !== "string") return false;
			try {
				return !seenStartupPaths.has(path.resolve(resolvePath(extensionPath, cwd)));
			} catch {
				return false;
			}
		});
	const startupWinners = new Map<string, WinnerIdentity>();
	for (const [name, candidates] of startupCandidates) {
		const [candidate] = candidates;
		if (!hasUnprojectedGlobalExtensionPath && candidates.length === 1 && candidate)
			startupWinners.set(name, candidate);
	}

	const items = entries.map(entry => {
		const base = baseItem("extension", entry);
		if (entry.invalidReason) {
			return finalizeItem(base, "rejected", "invalid-config", `Invalid extension module: ${entry.invalidReason}.`, [
				`Fix ${entry.path}`,
			]);
		}
		if (entry.extensionId !== undefined && disabledExts.has(entry.extensionId)) {
			return finalizeItem(
				base,
				"disabled",
				"disabled-extension",
				`"${entry.name}" is disabled via the disabledExtensions setting (${entry.extensionId}).`,
				["gjc config set disabledExtensions '[]'", "or re-enable it in the extension dashboard"],
			);
		}
		if (disabledProviders.has(entry.provider)) {
			return finalizeItem(
				base,
				"disabled",
				"disabled-provider",
				`Provider "${entry.providerName}" is disabled via the disabledProviders setting, so startup ignores this config source.`,
				["gjc config set disabledProviders '[]'"],
			);
		}
		const candidates = startupCandidates.get(entry.name) ?? [];
		const isSelectedPath = candidates.some(
			candidate =>
				candidate.provider === entry.provider &&
				candidate.scope === entry.scope &&
				normalizePathForComparison(candidate.path ?? "") === normalizePathForComparison(entry.path),
		);
		const winner = startupWinners.get(entry.name);
		if (entry.provider === "native" && winner && !isSelectedPath) {
			return finalizeItem(
				base,
				"shadowed",
				"shadowed-by-precedence",
				`"${entry.name}" from ${entry.providerName} loses to ${winner.name} from ${winner.provider}/${winner.scope} at ${winner.path}.`,
				[`Rename ${entry.path} or disable the selected extension module`],
				{ precedence: { priority: entry.priority, shadowedBy: winner }, effectiveWinner: winner },
			);
		}
		return finalizeItem(
			base,
			"stored-only",
			"managed",
			isSelectedPath && winner
				? "Selected by session startup, but doctor does not execute extension modules; runtime handlers and registrations remain opaque until a session loads it."
				: hasUnprojectedGlobalExtensionPath
					? "A global configured extension path is not represented in this projection, so doctor cannot establish whether it shares this name or report a unique winner. Doctor does not execute extension modules."
					: isSelectedPath
						? "Selected by session startup alongside another same-name module; no unique winner is reported. Doctor does not execute extension modules."
						: "Discovered extension module is not selected by session startup. Doctor does not execute extension modules.",
			[
				"Review the trusted extension source before session startup",
				"Disable one module with gjc config set disabledExtensions '[\"extension-module:<name>\"]', or set disableExtensionDiscovery in the SDK",
			],
		);
	});

	return {
		kind: "extension",
		displayName: SURFACE_DISPLAY.extension,
		description: SURFACE_DESCRIPTION.extension,
		precedence,
		items,
	};
}

interface NotExecutedOptions<T extends { _source: SourceMeta }> {
	nameOf: (item: T) => string;
	pathOf: (item: T) => string;
	precedenceEligible?: (item: T) => boolean;
	notExecutedDetail: string;
	notExecutedRemediation: string[];
}

async function collectNotExecutedAtStartup<T extends { _source: SourceMeta }>(
	kind: "hook" | "tool" | "extension",
	capability: Capability<T>,
	cwd: string,
	activeSettings: SettingsInstance,
	options: NotExecutedOptions<T>,
): Promise<CustomizeDoctorSurface> {
	const { entries, precedence } = await discoverCapability(capability, cwd, activeSettings, {
		nameOf: options.nameOf,
		pathOf: options.pathOf,
		extensionIdOf: item => capability.toExtensionId?.(item),
		precedenceEligible: options.precedenceEligible,
	});
	const disabledExts = disabledExtensionIds(activeSettings);
	const disabledProviders = new Set(activeSettings.get("disabledProviders"));

	const items: CustomizeDoctorItem[] = entries.map(entry => {
		const base = baseItem(kind, entry);
		if (entry.invalidReason) {
			return finalizeItem(
				base,
				"rejected",
				"invalid-config",
				`Invalid ${kind} definition: ${entry.invalidReason}.`,
				[`Fix ${entry.path}`],
			);
		}
		if (kind === "hook" && entry.scope === "project") {
			return finalizeItem(
				base,
				"stored-only",
				"storage-only",
				"Project-scoped hooks are stored for inspection, but ordinary sessions do not load repository hook modules.",
				[
					"Import the hook into Global .gjc to load it for future sessions",
					"or configure an explicit hook path if repository-local activation is intentional",
				],
			);
		}
		if (entry.extensionId !== undefined && disabledExts.has(entry.extensionId)) {
			return finalizeItem(
				base,
				"disabled",
				"disabled-extension",
				`"${entry.name}" is disabled via the disabledExtensions setting (${entry.extensionId}).`,
				["gjc config set disabledExtensions '[]'", "or re-enable it in the extension dashboard"],
			);
		}
		if (disabledProviders.has(entry.provider)) {
			return finalizeItem(
				base,
				"disabled",
				"disabled-provider",
				`Provider "${entry.providerName}" is disabled via the disabledProviders setting, so startup ignores this config source.`,
				["gjc config set disabledProviders '[]'"],
			);
		}
		if (entry.shadowed && entry.shadowedBy) {
			return finalizeItem(
				base,
				"shadowed",
				"shadowed-by-precedence",
				`"${entry.name}" from ${entry.providerName} loses to ${entry.shadowedBy.name} from ${entry.shadowedBy.provider}/${entry.shadowedBy.scope}${entry.shadowedBy.path ? ` at ${entry.shadowedBy.path}` : ""}.`,
				[
					`Disable the winning source to let this one load: gjc config set disabledProviders '["${entry.shadowedBy.provider}"]'`,
					`or rename "${entry.name}" in ${entry.path}`,
				],
			);
		}
		return finalizeItem(base, "stored-only", "managed", options.notExecutedDetail, options.notExecutedRemediation);
	});

	return { kind, displayName: SURFACE_DISPLAY[kind], description: SURFACE_DESCRIPTION[kind], precedence, items };
}

async function collectCommands(cwd: string, activeSettings: SettingsInstance): Promise<CustomizeDoctorSurface> {
	const { entries, precedence } = await discoverCapability(slashCommandCapability, cwd, activeSettings, {
		nameOf: cmd => cmd.name,
		pathOf: cmd => cmd.path,
		extensionIdOf: cmd => slashCommandCapability.toExtensionId?.(cmd),
	});
	const disabledExts = disabledExtensionIds(activeSettings);
	const disabledProviders = new Set(activeSettings.get("disabledProviders"));
	// Exact session-startup consumer (interactive/print modes).
	const loadedNames = new Set((await loadSlashCommands({ cwd })).map(cmd => cmd.name));

	const items: CustomizeDoctorItem[] = entries.map(entry => {
		const base = baseItem("command", entry);
		if (entry.invalidReason) {
			return finalizeItem(base, "rejected", "invalid-config", `Invalid slash command: ${entry.invalidReason}.`, [
				`Fix ${entry.path}`,
			]);
		}
		if (entry.extensionId !== undefined && disabledExts.has(entry.extensionId)) {
			return finalizeItem(
				base,
				"disabled",
				"disabled-extension",
				`Slash command "${entry.name}" is disabled via the disabledExtensions setting.`,
				["gjc config set disabledExtensions '[]'", "or re-enable it in the extension dashboard"],
			);
		}
		if (disabledProviders.has(entry.provider)) {
			return finalizeItem(
				base,
				"disabled",
				"disabled-provider",
				`Provider "${entry.providerName}" is disabled via the disabledProviders setting, so startup ignores this config source.`,
				["gjc config set disabledProviders '[]'"],
			);
		}
		if (entry.shadowed && entry.shadowedBy) {
			return finalizeItem(
				base,
				"shadowed",
				"shadowed-by-precedence",
				`"${entry.name}" from ${entry.providerName} loses to ${entry.shadowedBy.name} from ${entry.shadowedBy.provider}/${entry.shadowedBy.scope}${entry.shadowedBy.path ? ` at ${entry.shadowedBy.path}` : ""}.`,
				[
					`Disable the winning source to let this one load: gjc config set disabledProviders '["${entry.shadowedBy.provider}"]'`,
					`or rename "${entry.name}" in ${entry.path}`,
				],
			);
		}
		if (loadedNames.has(entry.name)) {
			return finalizeItem(base, "loaded", "loaded", "Loaded at session startup as a slash command.", []);
		}
		return finalizeItem(
			base,
			"stored-only",
			"managed",
			"Discovered but not present in the session slash-command list.",
			["Check disabledExtensions and provider enablement"],
		);
	});

	return {
		kind: "command",
		displayName: SURFACE_DISPLAY.command,
		description: SURFACE_DESCRIPTION.command,
		precedence,
		items,
	};
}

async function collectPluginBundles(cwd: string): Promise<CustomizeDoctorSurface> {
	// npm plugin packages (convention "plugin") — the startup consumer is
	// getEnabledPlugins(cwd); the lockfile provides the disabled set.
	const enabledNames = new Set((await getEnabledPlugins(cwd)).map(p => p.name));
	const lockNames = new Map<string, { enabled?: boolean; linked?: boolean }>();
	const pkgPath = getPluginsPackageJson();
	let pkgDependencies: Record<string, string> | undefined;
	try {
		const pkg = (await Bun.file(pkgPath).json()) as { dependencies?: Record<string, string> };
		pkgDependencies = pkg.dependencies;
	} catch {
		// No plugin package.json — only linked plugins (if any) are installed.
	}
	let lockPlugins: Record<string, { enabled?: boolean; linked?: boolean }> = {};
	try {
		const lock = (await Bun.file(getPluginsLockfile()).json()) as {
			plugins?: Record<string, { enabled?: boolean; linked?: boolean }>;
		};
		lockPlugins = lock.plugins ?? {};
		for (const [name, state] of Object.entries(lockPlugins)) lockNames.set(name, state);
	} catch {
		// No lockfile — no disabled npm plugins to report.
	}
	const depNames = installedPluginNames(pkgDependencies, { plugins: lockPlugins }).sort();

	const npmItems: CustomizeDoctorItem[] = [];
	for (const name of depNames) {
		const enabled = enabledNames.has(name);
		// The loader skips a linked plugin whose symlink is gone; that is a broken link, not a
		// disabled plugin, and `gjc plugin enable` would not restore it.
		if (
			!enabled &&
			lockNames.get(name)?.linked === true &&
			!(await fs.lstat(path.join(getPluginsNodeModules(), name)).then(
				() => true,
				() => false,
			))
		) {
			npmItems.push(
				finalizeItem(
					{
						name,
						kind: "plugin-bundle",
						sourceClass: "plugin",
						convention: "plugin",
						provider: "plugin",
						providerName: "Plugin",
						scope: "user",
						path: path.join(getPluginsNodeModules(), name),
						trust: TRUST_BY_KIND["plugin-bundle"],
						restartRequired: true,
						precedence: { priority: 0 },
					},
					"rejected",
					"load-error",
					"Linked plugin whose symlink is missing from the plugins node_modules; sessions skip it.",
					["gjc plugin link <path-to-plugin>", "or gjc plugin uninstall <name> to drop the record"],
				),
			);
			continue;
		}
		const disabledByConfig = lockNames.get(name)?.enabled === false || !enabled;
		const base: Omit<CustomizeDoctorItem, "status" | "severity" | "reason" | "detail" | "remediation"> = {
			name,
			kind: "plugin-bundle",
			sourceClass: "plugin",
			convention: "plugin",
			provider: "plugin",
			providerName: "Plugin",
			scope: "user",
			path: path.join(getPluginsNodeModules(), name),
			trust: TRUST_BY_KIND["plugin-bundle"],
			restartRequired: true,
			precedence: { priority: 0 },
		};
		if (enabled) {
			npmItems.push(
				finalizeItem(
					base,
					"loaded",
					"loaded",
					"Enabled npm plugin package; its tools/hooks/commands/extensions load at session startup.",
					[],
				),
			);
		} else if (disabledByConfig) {
			npmItems.push(
				finalizeItem(
					base,
					"disabled",
					"disabled-bundle",
					"Installed npm plugin package that is disabled in plugin runtime config or project overrides.",
					["gjc plugin enable <name>", "or remove it from plugin-overrides.json disabled list"],
				),
			);
		}
	}

	// GJC plugin bundles (convention "gjc-bundle") — canonical registry +
	// observability; never raw locators or config values.
	// Read-only: migrate:false keeps the doctor from persisting registry
	// migrations/legacy discovery (startup activation owns those writes).
	const bundleEntries = await loadEffectiveGjcPluginRegistry(cwd, { migrate: false });
	const observability = await summarizeGjcPluginObservability(cwd, { migrate: false });
	const items: CustomizeDoctorItem[] = [...npmItems];
	let globalFunctionHookOrder = 0;
	for (const entry of bundleEntries) {
		const surfaces = observability.surfaces.filter(s => s.plugin === entry.name && s.scope === entry.scope);
		let compiledHooks = new Map<
			string,
			Awaited<ReturnType<typeof compileGjcPluginBundle>>["surfaces"]["hooks"][number]
		>();
		try {
			const compiled = await compileGjcPluginBundle(entry.pluginRoot);
			compiledHooks = new Map(compiled.surfaces.hooks.map(hook => [hook.extensionId, hook]));
		} catch {
			// Existing observability reports unreadable/hash-drift bundles. Keep
			// declarative rows visible and mark unmatched metadata quarantined.
		}
		const functionHooks: CustomizeFunctionHookSummary[] = entry.surfaces.hooks.map(hook => {
			const observed = surfaces.find(surface => surface.extensionId === hook.extensionId);
			const compiled = compiledHooks.get(hook.extensionId);
			const hasGrantMetadata =
				hook.capabilities !== undefined ||
				hook.networkDestinations !== undefined ||
				hook.filesystemRoots !== undefined ||
				hook.capabilityHash !== undefined;
			let metadataValid =
				compiled !== undefined &&
				((hook.functionHook === true && hasGrantMetadata) ||
					(hook.functionHook !== true && !hasGrantMetadata && compiled.functionHook !== true));
			try {
				const grant = normalizeFunctionHookGrant({
					capabilities: hook.capabilities,
					networkDestinations: hook.networkDestinations,
					filesystemRoots: hook.filesystemRoots,
				});
				metadataValid =
					metadataValid &&
					hook.functionHook === compiled?.functionHook &&
					hook.event === compiled?.event &&
					hook.target === compiled?.target &&
					hook.phase === compiled?.phase &&
					hook.relativePath === compiled?.relativePath &&
					hook.implementationHash === compiled?.implementationHash &&
					(hook.functionHook !== true ||
						(hook.capabilityHash?.toLowerCase() === functionHookGrantHash(grant).toLowerCase() &&
							hook.capabilityHash?.toLowerCase() === compiled?.capabilityHash?.toLowerCase() &&
							JSON.stringify(grant.capabilities) === JSON.stringify(compiled?.capabilities ?? []) &&
							JSON.stringify(grant.networkDestinations) ===
								JSON.stringify(compiled?.networkDestinations ?? []) &&
							JSON.stringify(grant.filesystemRoots) === JSON.stringify(compiled?.filesystemRoots ?? [])));
			} catch {
				metadataValid = false;
			}
			const status: CustomizeFunctionHookSummary["status"] =
				!metadataValid || observed?.status === "quarantined"
					? "quarantined"
					: !entry.enabled || entry.disabledSurfaceIds.includes(hook.extensionId)
						? "disabled"
						: hook.functionHook === true
							? "blocked-isolate"
							: "legacy-active";
			return {
				extensionId: hook.extensionId,
				order: globalFunctionHookOrder++,
				event: hook.event,
				...(hook.target === undefined ? {} : { target: hook.target }),
				...(hook.phase === undefined ? {} : { phase: hook.phase }),
				scope: entry.scope,
				plugin: entry.name,
				relativePath: hook.relativePath,
				status,
				requestedCapabilities: [...(hook.capabilities ?? [])],
				effectiveCapabilities: status === "legacy-active" ? [...(hook.capabilities ?? [])] : [],
				attenuateDownstream: [],
				networkDestinations: (hook.networkDestinations ?? []).map(destination => {
					try {
						const url = new URL(destination);
						return url.protocol === "https:" && !url.username && !url.password ? url.origin : "[redacted]";
					} catch {
						return "[redacted]";
					}
				}),
				filesystemRoots: [...(hook.filesystemRoots ?? [])],
				...(hook.capabilityHash === undefined ? {} : { capabilityHash: hook.capabilityHash }),
				...(hook.implementationHash === undefined ? {} : { implementationHash: hook.implementationHash }),
				...(observed?.quarantineCode === undefined && metadataValid
					? {}
					: { quarantineCode: observed?.quarantineCode ?? "security_policy" }),
				remediation:
					status === "blocked-isolate"
						? "Function Hook remains disabled until a capability-enforcing plugin isolate is available."
						: status === "quarantined"
							? "Reinstall the bundle and verify installed metadata and file hashes."
							: status === "disabled"
								? `Enable surface ${hook.extensionId} only after reviewing its declared policy.`
								: "Legacy constrained hook executes under the existing trusted compatibility policy.",
			};
		});
		const base: Omit<CustomizeDoctorItem, "status" | "severity" | "reason" | "detail" | "remediation"> = {
			name: entry.name,
			kind: "plugin-bundle",
			sourceClass: "plugin",
			convention: "gjc-bundle",
			provider: "gjc-bundle",
			providerName: "GJC Bundle",
			scope: entry.scope,
			path: entry.pluginRoot,
			trust: TRUST_BY_KIND["plugin-bundle"],
			restartRequired: true,
			precedence: { priority: 0 },
			functionHooks,
		};
		if (!entry.enabled) {
			items.push(
				finalizeItem(
					base,
					"disabled",
					"disabled-bundle",
					`GJC plugin bundle "${entry.name}" is disabled in the plugin registry.`,
					[`gjc plugin enable ${entry.name} --${entry.scope}`],
				),
			);
			continue;
		}
		const quarantined = surfaces.filter(s => s.status === "quarantined");
		if (quarantined.length > 0) {
			const codes = Array.from(new Set(quarantined.map(s => s.quarantineCode ?? "unknown"))).join(", ");
			items.push(
				finalizeItem(
					base,
					"quarantined",
					"quarantined",
					`${quarantined.length} surface(s) of bundle "${entry.name}" are quarantined (${codes}); quarantined surfaces are not activated.`,
					[
						`Reinstall the bundle: gjc plugin uninstall ${entry.name} --${entry.scope} && gjc plugin install <source> --${entry.scope}`,
						"Quarantine is triggered by file-hash drift or session collisions; verify the installed files",
					],
					{ quarantineCode: quarantined[0]?.quarantineCode },
				),
			);
			continue;
		}
		const disabledSurfaceIds = entry.disabledSurfaceIds;
		const surfaceDetail =
			disabledSurfaceIds.length > 0
				? ` ${disabledSurfaceIds.length} surface(s) disabled: ${disabledSurfaceIds.join(", ")}.`
				: "";
		items.push(
			finalizeItem(
				base,
				"loaded",
				"loaded",
				`Enabled GJC plugin bundle with ${surfaces.length} surface(s).${surfaceDetail}`,
				disabledSurfaceIds.length > 0 ? ["gjc plugin enable <name> --surface <id> to re-enable a surface"] : [],
			),
		);
	}

	items.sort((a, b) => a.name.localeCompare(b.name));
	return {
		kind: "plugin-bundle",
		displayName: SURFACE_DISPLAY["plugin-bundle"],
		description: SURFACE_DESCRIPTION["plugin-bundle"],
		precedence: [],
		items,
	};
}

// =============================================================================
// Foreign conventions (Claude project / Codex project)
//
// Claude Code / Codex project hooks are discovered by the registered
// claude-hooks/codex-hooks providers (see discovery/index.ts), but like native
// project hooks are stored-only and are not imported by ordinary sessions.
// Every OTHER `.claude`/`.codex` surface (MCP, skills, tools, extensions,
// commands, prompts, settings) is deliberately not part of the load path: the
// doctor reports those files by invoking canonical provider load functions
// directly (without registering the providers) and marks them `ignored`.
// =============================================================================

interface ForeignConventionDescriptor {
	convention: string;
	provider: string;
	providerName: string;
	dirName: string;
	inspect(ctx: LoadContext): Promise<{
		mcps: LoadResult<MCPServer>;
		skills: LoadResult<Skill>;
		hooks: LoadResult<Hook>;
		tools: LoadResult<CustomTool>;
		extensions: LoadResult<ExtensionModule>;
		commands: LoadResult<SlashCommand>;
	}>;
}

const FOREIGN_CONVENTIONS: ForeignConventionDescriptor[] = [
	{
		convention: "claude-project",
		provider: "claude",
		providerName: "Claude Code",
		dirName: ".claude",
		inspect: inspectClaudeConvention,
	},
	{
		convention: "codex-project",
		provider: "codex",
		providerName: "OpenAI Codex",
		dirName: ".codex",
		inspect: inspectCodexConvention,
	},
];

interface ForeignConventionCollection {
	/** Foreign items appended to the matching surface kind. */
	itemsByKind: Map<CustomizeSurfaceKind, CustomizeDoctorItem[]>;
	/** Policy note about conventions that are not part of the load path. */
	policyNote: string;
}

function foreignMcpItem(
	desc: ForeignConventionDescriptor,
	server: MCPServer,
	effectiveWinner?: WinnerIdentity,
): CustomizeDoctorItem {
	const base: Omit<CustomizeDoctorItem, "status" | "severity" | "reason" | "detail" | "remediation"> = {
		name: server.name,
		kind: "mcp",
		sourceClass: "import-candidate",
		convention: desc.convention,
		provider: desc.provider,
		providerName: desc.providerName,
		scope: "project",
		path: server._source.path,
		trust: TRUST_BY_KIND.mcp,
		restartRequired: restartRequiredFor("mcp"),
		precedence: { priority: 0 },
	};
	return {
		...base,
		status: "ignored",
		severity: "info",
		reason: "source-ignored",
		detail: `${desc.providerName} project convention (${desc.dirName}/) is not part of the GJC load path; sessions never discover this MCP server.`,
		remediation: [
			`Move the server definition to .gjc/mcp.json to make it discoverable`,
			"then enable it for startup loading (autoload: false servers stay unloaded; flip autoload and start a new session)",
		],
		mcp: safeMcpSummary(server, false),
		...(effectiveWinner ? { effectiveWinner } : {}),
	};
}

function foreignItem(
	kind: CustomizeSurfaceKind,
	desc: ForeignConventionDescriptor,
	name: string,
	filePath: string,
	effectiveWinner?: WinnerIdentity,
): CustomizeDoctorItem {
	return {
		name,
		kind,
		sourceClass: "import-candidate",
		convention: desc.convention,
		provider: desc.provider,
		providerName: desc.providerName,
		scope: "project",
		path: filePath,
		status: "ignored",
		severity: "info",
		reason: "source-ignored",
		detail: `${desc.providerName} project convention (${desc.dirName}/) is not part of the GJC load path; sessions never discover this file.`,
		remediation: [`Move it to the equivalent .gjc location`, "or install it via a plugin (see `gjc plugin list`)"],
		trust: TRUST_BY_KIND[kind],
		restartRequired: restartRequiredFor(kind),
		precedence: { priority: 0 },
		...(effectiveWinner ? { effectiveWinner } : {}),
	};
}

async function collectForeignConventions(cwd: string): Promise<ForeignConventionCollection> {
	const ctx: LoadContext = { cwd, home: os.homedir(), repoRoot: await findRepoRoot(cwd) };
	const itemsByKind: Map<CustomizeSurfaceKind, CustomizeDoctorItem[]> = new Map();
	const policyNote = `${FOREIGN_CONVENTIONS.map(d => d.dirName).join(" and ")} project hooks are shown as stored-only (see the Hooks surface); ordinary sessions do not load repository hook modules. All other ${FOREIGN_CONVENTIONS.map(d => d.providerName).join(" / ")} project config surfaces (MCP servers, skills, tools, extensions, commands, prompts, settings) are not part of the GJC load path and are reported below as import candidates for provenance.`;

	for (const desc of FOREIGN_CONVENTIONS) {
		const inspection = await desc.inspect(ctx);
		for (const server of inspection.mcps.items) {
			pushForeign(itemsByKind, "mcp", foreignMcpItem(desc, server, undefined));
		}
		for (const skill of inspection.skills.items) {
			pushForeign(itemsByKind, "skill", foreignItem("skill", desc, skill.name, skill.path, undefined));
		}
		// Hooks are intentionally skipped here: the registered claude-hooks and
		// codex-hooks providers already surface .claude/.codex hooks in the Hooks
		// surface, so reporting them again as ignored import candidates would
		// double-count and contradict the load path.
		for (const tool of inspection.tools.items) {
			pushForeign(itemsByKind, "tool", foreignItem("tool", desc, tool.name, tool.path, undefined));
		}
		for (const ext of inspection.extensions.items) {
			pushForeign(itemsByKind, "extension", foreignItem("extension", desc, ext.name, ext.path, undefined));
		}
		for (const cmd of inspection.commands.items) {
			pushForeign(itemsByKind, "command", foreignItem("command", desc, cmd.name, cmd.path, undefined));
		}
	}
	return { itemsByKind, policyNote };
}

function pushForeign(
	itemsByKind: Map<CustomizeSurfaceKind, CustomizeDoctorItem[]>,
	kind: CustomizeSurfaceKind,
	item: CustomizeDoctorItem,
): void {
	const items = itemsByKind.get(kind) ?? [];
	items.push(item);
	itemsByKind.set(kind, items);
}

/**
 * Attach provenance details to foreign items: when a registered source already
 * provides the same name, report it as the effective winner.
 */
function annotateForeignShadowing(
	foreign: ForeignConventionCollection,
	registeredByKind: Map<CustomizeSurfaceKind, CustomizeDoctorItem[]>,
): void {
	for (const [kind, foreignItems] of foreign.itemsByKind) {
		const registered = registeredByKind.get(kind) ?? [];
		for (const item of foreignItems) {
			const candidates = registered.filter(
				r =>
					r.name === item.name &&
					(kind === "mcp" ? r.status === "stored-only" && r.mcp?.connectable === true : r.status === "loaded"),
			);
			const winner = candidates.length === 1 ? candidates[0] : undefined;
			if (winner) {
				const identity: WinnerIdentity = {
					name: winner.name,
					provider: winner.provider,
					scope: winner.scope,
					...(winner.path ? { path: winner.path } : {}),
				};
				item.effectiveWinner = identity;
				item.detail += ` The effective item is ${winner.name} from ${winner.provider}/${winner.scope}.`;
			}
		}
	}
}

function retainEffectivePrecedenceWinners(surfaces: CustomizeDoctorSurface[]): void {
	for (const surface of surfaces) {
		for (const item of surface.items) {
			const winner = item.precedence.shadowedBy;
			if (!winner) continue;
			const projectedExtensionWinner =
				surface.kind === "extension" &&
				item.effectiveWinner?.provider === winner.provider &&
				item.effectiveWinner.scope === winner.scope &&
				item.effectiveWinner.path === winner.path;
			const listedWinner = surface.items.some(candidate => {
				if (candidate.name !== winner.name) return false;
				if (surface.kind === "skill") return candidate.status === "loaded";
				const identityMatches =
					candidate.provider === winner.provider &&
					candidate.scope === winner.scope &&
					(winner.path === undefined ||
						normalizePathForComparison(candidate.path) === normalizePathForComparison(winner.path));
				if (!identityMatches) return false;
				if (candidate.status === "loaded") return true;
				return surface.kind === "mcp" && candidate.status === "stored-only" && candidate.mcp?.connectable === true;
			});
			const effective = item.status === "shadowed" && (projectedExtensionWinner || listedWinner);
			if (!effective) {
				delete item.precedence.shadowedBy;
				item.detail = `A same-name source was selected earlier but did not become effective; no winning item is reported.`;
			}
		}
	}
}

// =============================================================================
// Orchestration
// =============================================================================

/**
 * Build the full doctor report for a project directory.
 *
 * @param cwd Project directory; defaults to getProjectDir().
 * @param activeSettings Session-equivalent settings; when omitted,
 *   Settings.loadReadonly is called for the given cwd (CLI path). The
 *   read-only load never opens the DB, runs migrations, or writes files.
 *   Tests pass an in-memory instance.
 */
export async function runCustomizeDoctor(
	cwd?: string,
	activeSettings?: SettingsInstance,
): Promise<CustomizeDoctorReport> {
	const projectDir = cwd ?? getProjectDir();
	const settings = activeSettings ?? (await Settings.loadReadonly({ cwd: projectDir }));
	// Mirror session startup: the capability system and the downstream startup
	// consumers (loadAllMCPConfigs, loadSlashCommands) resolve provider policy
	// from the initialized session settings, so the doctor must initialize with
	// the same settings even when a caller supplied them.
	initializeWithSettings(settings);

	const warnings: string[] = [];
	const surfaces: CustomizeDoctorSurface[] = [];

	async function collect(kind: CustomizeSurfaceKind, fn: () => Promise<CustomizeDoctorSurface>): Promise<void> {
		try {
			surfaces.push(await fn());
		} catch (error) {
			warnings.push(`[${kind}] Failed to inspect: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	await collect("mcp", () => collectMcps(projectDir, settings));
	await collect("skill", () => collectSkills(projectDir, settings));
	await collect("hook", () => collectHooks(projectDir, settings));
	await collect("tool", () => collectTools(projectDir, settings));
	await collect("extension", () => collectExtensions(projectDir, settings));
	await collect("command", () => collectCommands(projectDir, settings));
	await collect("plugin-bundle", () => collectPluginBundles(projectDir));
	retainEffectivePrecedenceWinners(surfaces);

	// Foreign conventions (Claude Code / Codex project dirs) are never part of
	// the load path; report them as import candidates for provenance.
	let foreignPolicyNote = "";
	try {
		const foreign = await collectForeignConventions(projectDir);
		foreignPolicyNote = foreign.policyNote;
		const byKind = new Map<CustomizeSurfaceKind, CustomizeDoctorItem[]>();
		for (const surface of surfaces) byKind.set(surface.kind, surface.items);
		annotateForeignShadowing(foreign, byKind);
		for (const [kind, items] of foreign.itemsByKind) {
			const surface = surfaces.find(s => s.kind === kind);
			if (surface) {
				surface.items.push(...items);
			} else {
				warnings.push(`[${kind}] foreign convention items found but the surface failed to inspect`);
			}
		}
	} catch (error) {
		warnings.push(
			`[foreign-conventions] Failed to inspect: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	// Deterministic surface order; deterministic item order inside each surface.
	surfaces.sort((a, b) => SURFACE_ORDER.indexOf(a.kind) - SURFACE_ORDER.indexOf(b.kind));
	for (const surface of surfaces)
		surface.items.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));

	const summary: Record<string, number> = {};
	for (const surface of surfaces) {
		for (const item of surface.items) {
			summary[item.status] = (summary[item.status] ?? 0) + 1;
		}
	}

	const skillScopeNotes = surfaces.find(s => s.kind === "skill")?.skillScopeNotes ?? [];
	const globalImportCandidateDirs = await findGlobalImportCandidateDirs();

	return {
		schemaVersion: 2,
		command: "customize doctor",
		cwd: projectDir,
		generatedAt: new Date().toISOString(),
		policy: {
			skillsEnabled: settings.get("skills.enabled") === true,
			skillScopeNotes,
			disabledProviders: settings.get("disabledProviders"),
			mcpNote:
				"Standalone sessions never auto-connect undiscoverable MCP servers at startup. Discoverable servers load from GJC's own config scopes, or name one exact file with gjc --mcp-config <path> (autoload: false servers stay unloaded; flip autoload and start a new session).",
			conventionsNotLoaded: foreignPolicyNote ? [foreignPolicyNote] : [],
			globalImportCandidateDirs,
			sourceClasses: SOURCE_CLASS_DESCRIPTIONS,
		},
		surfaces,
		summary,
		warnings,
	};
}

/**
 * User-home convention directories that exist (global import candidates).
 * GJC never loads these; they are reported so the read model can distinguish
 * project and global Claude/Codex candidate locations.
 */
async function findGlobalImportCandidateDirs(): Promise<string[]> {
	const home = os.homedir();
	const candidates: string[] = [];
	for (const dirName of [".claude", ".codex"]) {
		const dirPath = path.join(home, dirName);
		try {
			const stat = await fs.stat(dirPath);
			if (stat.isDirectory()) candidates.push(dirPath);
		} catch {
			// Missing or unreadable — not a candidate.
		}
	}
	return candidates.sort();
}

// =============================================================================
// Output rendering
// =============================================================================

function formatShadowedBy(item: CustomizeDoctorItem): string {
	if (!item.precedence.shadowedBy) return "";
	const { name, provider, scope, path: winnerPath } = item.precedence.shadowedBy;
	return ` (shadowed by ${name} from ${provider}/${scope}${winnerPath ? ` at ${winnerPath}` : ""})`;
}

// Discovery text is untrusted. Strip terminal controls at this boundary, with
// no preview cut before it. Surface titles and summary labels use the same
// helper. The structured report keeps the original name so session load
// matching still compares that discovery name.
function doctorDisplay(text: string): string {
	return sanitizeDisplayLine(text);
}

function formatMcpSummary(item: CustomizeDoctorItem): string {
	const mcp = item.mcp;
	if (!mcp) return "";
	const parts: string[] = [`transport: ${doctorDisplay(mcp.transport ?? "unknown")}`];
	if (mcp.command) parts.push(`command: ${doctorDisplay(mcp.command)}`);
	if (mcp.args && mcp.args.length > 0) parts.push(`args: ${mcp.args.map(doctorDisplay).join(" ")}`);
	if (mcp.url) parts.push(`url: ${doctorDisplay(mcp.url)}`);
	if (mcp.envKeys && mcp.envKeys.length > 0) parts.push(`env: ${mcp.envKeys.map(doctorDisplay).join(",")}`);
	if (mcp.hasHeaders) parts.push("headers: present (values redacted)");
	if (mcp.hasAuth) parts.push("auth: present (values redacted)");
	if (mcp.hasOauth) parts.push("oauth: present (values redacted)");
	if (mcp.connectable) parts.push("connectable: yes");
	return `\n      ${parts.join("\n      ")}`;
}

export function renderCustomizeDoctorText(report: CustomizeDoctorReport): string {
	const lines: string[] = [];
	lines.push(`${report.command} — provenance and status for discovered customizations`);
	lines.push(`cwd: ${doctorDisplay(report.cwd)}`);
	lines.push("");

	const policyHints: string[] = [];
	for (const note of report.policy.skillScopeNotes) policyHints.push(note);
	if (report.policy.disabledProviders.length > 0) {
		policyHints.push(
			`Disabled providers: ${report.policy.disabledProviders.join(", ")} — their config sources are ignored at startup. Fix: gjc config set disabledProviders '[]'`,
		);
	}
	for (const note of report.policy.conventionsNotLoaded) policyHints.push(note);
	if (report.policy.globalImportCandidateDirs.length > 0) {
		policyHints.push(
			`Global import candidate dirs present in home: ${report.policy.globalImportCandidateDirs.join(", ")} — never loaded by GJC sessions.`,
		);
	}
	policyHints.push(report.policy.mcpNote);
	if (policyHints.length > 0) {
		lines.push("Policy");
		for (const hint of policyHints) lines.push(`  - ${doctorDisplay(hint)}`);
		lines.push("");
	}

	for (const surface of report.surfaces) {
		lines.push(`${doctorDisplay(surface.displayName)} (${surface.kind}) — ${surface.items.length} discovered`);
		for (const warning of surface.warnings ?? []) lines.push(`  warning: ${doctorDisplay(warning)}`);
		for (const p of surface.precedence) {
			lines.push(
				`  precedence: ${doctorDisplay(p.displayName)} (${doctorDisplay(p.provider)}) priority ${p.priority} ${p.enabled ? "enabled" : "disabled"}`,
			);
		}
		if (surface.items.length === 0) {
			lines.push("  (none discovered)");
			lines.push("");
			continue;
		}
		for (const item of surface.items) {
			lines.push(
				`  ${doctorDisplay(item.name)}  [${item.status}/${item.severity}]  ${doctorDisplay(item.convention)}/${item.scope}  (${item.sourceClass})${doctorDisplay(formatShadowedBy(item))}`,
			);
			lines.push(`    reason: ${item.reason} — ${doctorDisplay(item.detail)}`);
			lines.push(`    source: ${doctorDisplay(item.path)}`);
			if (item.quarantineCode) lines.push(`    quarantine code: ${doctorDisplay(item.quarantineCode)}`);
			for (const hook of item.functionHooks ?? []) {
				const target = hook.target ? ` target=${doctorDisplay(hook.target)}` : "";
				lines.push(
					`    function hook[${hook.order}]: ${doctorDisplay(hook.extensionId)} event=${doctorDisplay(hook.event)}${target} status=${hook.status}`,
				);
				lines.push(
					`      provenance: scope=${hook.scope} plugin=${doctorDisplay(hook.plugin)} path=${doctorDisplay(hook.relativePath)}`,
				);
				lines.push(
					`      grants: requested=${hook.requestedCapabilities.map(doctorDisplay).join(",") || "none"} effective=${hook.effectiveCapabilities.map(doctorDisplay).join(",") || "none"} attenuate=${hook.attenuateDownstream.map(doctorDisplay).join(",") || "none"}`,
				);
				if (hook.networkDestinations.length > 0)
					lines.push(`      network destinations: ${hook.networkDestinations.map(doctorDisplay).join(",")}`);
				if (hook.filesystemRoots.length > 0)
					lines.push(`      filesystem roots: ${hook.filesystemRoots.map(doctorDisplay).join(",")}`);
				if (hook.capabilityHash) lines.push(`      capability hash: ${doctorDisplay(hook.capabilityHash)}`);
				if (hook.implementationHash)
					lines.push(`      implementation hash: ${doctorDisplay(hook.implementationHash)}`);
				if (hook.quarantineCode) lines.push(`      quarantine code: ${doctorDisplay(hook.quarantineCode)}`);
				lines.push(`      remediation: ${doctorDisplay(hook.remediation)}`);
			}
			for (const fix of item.remediation) lines.push(`    fix: ${doctorDisplay(fix)}`);
			lines.push(`    trust: ${doctorDisplay(item.trust)}`);
			lines.push(`    restart required: ${item.restartRequired ? "yes (new session)" : "no"}`);
			if (item.mcp) lines.push(formatMcpSummary(item));
		}
		lines.push("");
	}

	const summaryLine = Object.entries(report.summary)
		.map(([status, count]) => `${doctorDisplay(status)}: ${count}`)
		.join(", ");
	lines.push(`Summary — ${summaryLine || "nothing discovered"}`);
	if (report.warnings.length > 0) {
		lines.push("");
		lines.push("Warnings");
		for (const warning of report.warnings) lines.push(`  - ${doctorDisplay(warning)}`);
	}
	return `${lines.join("\n")}\n`;
}

export function renderCustomizeDoctorJson(report: CustomizeDoctorReport): string {
	return `${JSON.stringify(report, null, 2)}\n`;
}

/** CLI entry: run the doctor and write text or JSON to stdout. */
export async function runCustomizeDoctorCommand(options: CustomizeDoctorCommandOptions): Promise<void> {
	const report = await runCustomizeDoctor(options.cwd);
	process.stdout.write(options.json ? renderCustomizeDoctorJson(report) : renderCustomizeDoctorText(report));
}
