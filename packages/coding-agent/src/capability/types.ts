/**
 * Core types for the capability-based config discovery system.
 *
 * This architecture inverts control: instead of callers knowing provider-specific
 * paths like `.gjc`, `.gemini`, or `.vscode`, they simply ask for `load("mcps")`
 * and get back a unified array of MCP servers.
 */

import type { Settings } from "../config/settings";
import type { FileIdentity } from "./fs";
/**
 * Context passed to every provider loader.
 */
export interface LoadContext {
	/** Current working directory (project root) */
	cwd: string;
	/** User home directory */
	home: string;
	/**
	 * GJC's user-scope config directory: the resolved agent directory
	 * (`getAgentDir()`), which `--agent-dir`, `GJC_CODING_AGENT_DIR` and
	 * `setAgentDir()` redirect away from `<home>/.gjc/agent`. `loadCapability`
	 * always sets it; ad-hoc contexts built for path scanning may omit it, and
	 * native providers then fall back to the home-relative default
	 * `<home>/<configDirName>/agent` (see `resolveUserAgentDir` in
	 * `discovery/builtin.ts`).
	 *
	 * A native surface whose write path targets the agent directory resolves its
	 * user scope from here, or discovery reads a different file than the writer
	 * produced. This includes MCP registrations and user-installed skills.
	 */
	userAgentDir?: string;
	/** Resolver-owned classification for the selected user agent directory. */
	profileAuthority?: "default" | "custom";
	/** Device/inode identity captured for the explicit home root. */
	homeIdentity?: FileIdentity;
	/** Device/inode identity captured for the isolated native agent root. */
	userAgentIdentity?: FileIdentity | null;
	/** Git repository root (directory containing .git), or null if not in a repo */
	repoRoot: string | null;
	/** Whether discovery must remain isolated to the supplied home boundary. */
	isolatedHome?: boolean;
	/** Bypass lexical filesystem caches for this discovery operation. */
	bypassCache?: boolean;
	/**
	 * Native MCP discovery skips project files entirely when this is set.
	 * Non-native providers may still read and parse project files; their
	 * project-level items are dropped after loading.
	 */
	excludeProjectScope?: boolean;
	/** Owning session settings for provider policy decisions. */
	settings?: Settings;
	/**
	 * Resolved global skills.refuseInstallLoaders policy for callers without a
	 * Settings instance (loadSkills). When unset, skill scans read
	 * settings.getGlobal("skills.refuseInstallLoaders") and fail closed without
	 * settings.
	 */
	refuseInstallLoaders?: boolean;
	/** User-owned permission to follow skill links outside a user scan root. */
	allowExternalUserSkillSymlinks?: boolean;
}

/**
 * A discovered item that a provider refused before loading it.
 */
export interface LoadResultRefusal {
	/** Absolute path to the refused item file. */
	path: string;
	/** Item name when known before the refusal. */
	name?: string;
	/** Human-readable refusal reason. */
	reason: string;
	/** Stable machine-readable refusal code. */
	code: string;
	/** Provider that refused the item. */
	provider?: string;
	/** Scope where the refused item was discovered. */
	level?: "user" | "project" | "native";
}

/**
 * Result from a provider's load function.
 */
export interface LoadResult<T> {
	items: T[];
	/** Warnings encountered during loading (parse errors, etc.) */
	warnings?: string[];
	/** Discovered items refused by load-time policy (never loaded). */
	refusals?: LoadResultRefusal[];
}

/**
 * A provider that can load items for a capability.
 */
export interface Provider<T> {
	/** Unique provider ID (e.g., "Anthropic model", "gjc", "mcp-json", "agents-md") */
	id: string;

	/** Human-readable name for UI display (e.g., "Anthropic Code", "OpenAI code provider") */
	displayName: string;

	/** Short description for settings UI (e.g., "Load config from .gjc/") */
	description: string;

	/**
	 * Priority (higher = checked first, wins on conflicts).
	 * Suggested ranges:
	 *   100+ : Primary providers (gjc, pi)
	 *   50-99: Tool-specific providers (Anthropic model, OpenAI code backend, gemini)
	 *   1-49 : Shared standards (mcp-json, agents-md)
	 */
	priority: number;

	/**
	 * Load items for this capability.
	 * Returns items in provider's preferred order (usually project before user).
	 */
	load(ctx: LoadContext): Promise<LoadResult<T>>;
}

/**
 * Options for loading a capability.
 */
export interface LoadOptions {
	/** Only use these providers (by ID). Default: all registered */
	providers?: string[];
	/** Exclude these providers (by ID). Default: none */
	excludeProviders?: string[];
	/**
	 * Drop project items before resolving name collisions with user registrations.
	 * Native MCP discovery also skips project files before reading/parsing;
	 * non-native providers may still parse project files and only have their
	 * project-level items discarded afterwards.
	 */
	excludeProjectScope?: boolean;
	/** Custom cwd. Default: getProjectDir() */
	cwd?: string;
	/**
	 * Agent directory backing `LoadContext.userAgentDir`. Default: getAgentDir().
	 * Set it when loading for a session whose agent directory differs from the
	 * process-wide one (`createAgentSession({ agentDir })`).
	 */
	agentDir?: string;
	/** Resolver-owned classification for `agentDir`; preserve it across HOME/config refreshes. */
	profileAuthority?: "default" | "custom";
	/** Include items even if they fail validation. Default: false */
	includeInvalid?: boolean;
	/** Include items disabled via settings. Default: false */
	includeDisabled?: boolean;
	/**
	 * Drop project-level items before deduplication, so they neither load nor shadow
	 * a user item with the same key. A confined session sets this: its root is
	 * model-writable and its ancestors are outside the confinement. Default: false
	 */
	excludeProjectLevel?: boolean;
	/**
	 * Include providers disabled via settings (for diagnostics). Default: false.
	 * Items loaded from a disabled provider are not marked by the registry; callers
	 * compare `_source.provider` against the disabled-provider set themselves.
	 */
	includeDisabledProviders?: boolean;
	/** Explicit disabled extension IDs to apply instead of settings. */
	disabledExtensions?: string[];
	/** Bypass lexical filesystem caches for this discovery operation. */
	bypassCache?: boolean;
	/** Session settings whose provider policy applies to this load. */
	settings?: Settings;
	/** Internal: prevent explicit-home loads from consulting process-global policy. */
	isolatedHome?: boolean;
}

/**
 * Source metadata attached to every loaded item.
 */
export interface SourceMeta {
	/** Provider ID that loaded this item */
	provider: string;
	/** Provider display name (for UI) */
	providerName: string;
	/** Absolute path to the source file */
	path: string;
	/** Whether this came from user-level, project-level, or native config */
	level: "user" | "project" | "native";
	/** Lifecycle host wrote this file. Caller-selected exact configs omit it. */
	lifecycleOrigin?: boolean;
}

/**
 * Merged result from loading a capability across all providers.
 */
export interface CapabilityResult<T> {
	/** Deduplicated items in priority order */
	items: Array<T & { _source: SourceMeta }>;
	/** All items including shadowed duplicates (for diagnostics) */
	all: Array<T & { _source: SourceMeta; _shadowed?: boolean }>;
	/** Warnings from all providers */
	warnings: string[];
	/** Refused items reported by providers */
	refusals?: LoadResultRefusal[];
	/** Which providers contributed items (IDs) */
	providers: string[];
}

/**
 * Definition of a capability.
 */
export interface Capability<T> {
	/** Capability ID (e.g., "mcps", "skills", "context-files") */
	id: string;

	/** Human-readable name for UI display (e.g., "MCP Servers", "Skills") */
	displayName: string;

	/** Short description for settings/status UI */
	description: string;

	/**
	 * Extract a unique key from an item for deduplication.
	 * Items with the same key: first one wins (highest priority provider).
	 * Return undefined to never deduplicate (all items kept).
	 */
	key(item: T): string | undefined;

	/**
	 * Optional validation. Return error message if invalid, undefined if valid.
	 */
	validate?(item: T): string | undefined;

	/**
	 * Optional disabledExtensions ID for this item.
	 * When present, loadCapability() can hide items disabled via settings.
	 */
	toExtensionId?(item: T): string | undefined;

	/** Registered providers, sorted by priority (highest first) */
	providers: Provider<T>[];
}

/**
 * Metadata about a capability (for introspection/UI).
 */
export interface CapabilityInfo {
	id: string;
	displayName: string;
	description: string;
	providers: Array<{
		id: string;
		displayName: string;
		description: string;
		priority: number;
		enabled: boolean;
	}>;
}

/**
 * Metadata about a provider (for introspection/UI).
 */
export interface ProviderInfo {
	id: string;
	displayName: string;
	description: string;
	priority: number;
	/** Which capabilities this provider is registered for */
	capabilities: string[];
	/** Whether this provider is currently enabled */
	enabled: boolean;
}
