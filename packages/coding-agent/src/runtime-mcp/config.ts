/**
 * MCP configuration loader.
 *
 * Uses the capability system to load MCP servers from multiple sources.
 */

import { getMCPConfigPath, logger } from "@gajae-code/utils";
import { mcpCapability } from "../capability/mcp";
import type { SourceMeta } from "../capability/types";
import type { Settings } from "../config/settings";
import type { MCPServer } from "../discovery";
import { loadCapability } from "../discovery";
import { loadMCPJsonFile } from "../discovery/mcp-json";
import { readDisabledServers } from "./config-writer";
import { canonicalizeMCPEndpoint } from "./pool-key";
import { isMCPProtocolPreference } from "./protocol";
import type { MCPServerConfig } from "./types";

function logSkippedServer(name: string, reason: string): void {
	logger.warn("Skipping MCP autoload registration", {
		path: `mcp:${name}`,
		serverName: name,
		reason,
	});
}

/** Options for loading MCP configs */
export interface LoadMCPConfigsOptions {
	/** Owning session settings for capability filtering. */
	settings?: Settings;
	/** Whether to load project-level config (default: true) */
	enableProjectConfig?: boolean;
	/**
	 * Strictly exclude the project scope (default: false): project registrations
	 * are dropped before name deduplication, so they cannot shadow a user
	 * registration, and the project `disabledServers` list is ignored. Implies
	 * `enableProjectConfig: false`. Used for unapproved repositories under the
	 * deny-by-default project MCP policy. Ignored when `configPath` is set: an
	 * explicit config file is always loaded as given.
	 *
	 * Only GJC's native `.gjc` project files are skipped before reading/parsing.
	 * Non-native providers may still discover and parse project files; their
	 * project-level items are discarded after loading.
	 */
	excludeProjectScope?: boolean;
	/** Whether to filter out Exa MCP servers (default: true) */
	filterExa?: boolean;
	/** Whether to filter out browser MCP servers when builtin browser tool is enabled (default: false) */
	filterBrowser?: boolean;
	/** Only include startup-eligible servers; exact-config sessions always enforce autoload !== false. */
	autoloadOnly?: boolean;
	/**
	 * A filesystem-confined session: native autoload (both `.gjc/` project and
	 * `~/.gjc/agent/` user scope) is skipped entirely. Neither file is a grant
	 * named for this launch, and a server it declares would run, and its tools be
	 * called, outside the sandbox. An explicit `configPath` is unaffected (it is
	 * the operator's own `--mcp-config` grant for this launch). Default: false.
	 */
	confined?: boolean;
	/** Include disabled native declarations for session-local status and controls. */
	includeDisabled?: boolean;
	/**
	 * Restrict discovery to GJC's own native config (`.gjc/` project and
	 * `~/.gjc/agent/` user scopes). Conventional standalone sessions use this
	 * mode: Claude Code/Codex project/global MCP files are explicit import
	 * sources into `.gjc`, not implicit competing runtime authorities.
	 */
	nativeOnly?: boolean;
	/**
	 * Load only this explicit MCP config file. Takes precedence over scope
	 * discovery options such as `excludeProjectScope`.
	 */
	configPath?: string;
	/** This exact file was written by the lifecycle host. Skips sensitive `${VAR}` expansion. */
	lifecycleOrigin?: boolean;
	/**
	 * Agent directory that holds the user scope (`<agentDir>/mcp.json`).
	 * Default: `getAgentDir()`. Sessions created with their own `agentDir` pass it
	 * so discovery and `gjc mcp add --scope user` read and write the same file.
	 */
	agentDir?: string;
}

/** Result of loading MCP configs */
export interface LoadMCPConfigsResult {
	/** Loaded server configs */
	configs: Record<string, MCPServerConfig>;
	/** Extracted Exa API keys (if any were filtered) */
	exaApiKeys: string[];
	/** Source metadata for each server */
	sources: Record<string, SourceMeta>;
	/** Whether the explicit configuration was unavailable or contained invalid entries. */
	configurationWarning: boolean;
	/** Provider warnings surfaced during discovery (parse/skip diagnostics). */
	warnings: string[];
	/** Native declarations skipped because they cannot be connected. */
	disabled?: Record<string, { source: SourceMeta; reason: "enabled-false" | "disabled-servers"; autoload: boolean }>;
}

/**
 * Convert canonical MCPServer to legacy MCPServerConfig.
 */
function convertToLegacyConfig(server: MCPServer): MCPServerConfig {
	// Determine transport type
	const transport = server.transport ?? (server.command ? "stdio" : server.url ? "http" : "stdio");
	const shared = {
		enabled: server.enabled,
		autoload: server.autoload,
		timeout: server.timeout,
		sharing: server.sharing,
		protocol: server.protocol,
		auth: server.auth,
		oauth: server.oauth,
	};

	if (transport === "stdio") {
		const config: MCPServerConfig = {
			...shared,
			type: "stdio" as const,
			command: server.command ?? "",
		};
		if (server.args) config.args = server.args;
		if (server.env) config.env = server.env;
		if (server.noInheritEnv !== undefined) config.noInheritEnv = server.noInheritEnv;
		if (server.cwd) config.cwd = server.cwd;
		return config;
	}

	if (transport === "http") {
		const config: MCPServerConfig = {
			...shared,
			type: "http" as const,
			url: server.url ?? "",
		};
		if (server.headers) config.headers = server.headers;
		if (server.publicNetwork === true) config.publicNetwork = true;
		canonicalizeMCPEndpoint(config.url);
		return config;
	}

	if (transport === "sse") {
		const config: MCPServerConfig = {
			...shared,
			type: "sse" as const,
			url: server.url ?? "",
		};
		if (server.headers) config.headers = server.headers;
		canonicalizeMCPEndpoint(config.url);
		return config;
	}

	// Fallback to stdio
	return {
		...shared,
		type: "stdio" as const,
		command: server.command ?? "",
	};
}

/**
 * Load all MCP server configs from standard locations.
 * Uses the capability system for multi-source discovery.
 *
 * @param cwd Working directory (project root)
 * @param options Load options
 */
export async function loadAllMCPConfigs(cwd: string, options?: LoadMCPConfigsOptions): Promise<LoadMCPConfigsResult> {
	const exactConfig = options?.configPath !== undefined;
	const excludeProjectScope = options?.excludeProjectScope === true;
	const confined = !exactConfig && options?.confined === true;
	const enableProjectConfig = !excludeProjectScope && (options?.enableProjectConfig ?? true);
	const filterExa = exactConfig ? false : (options?.filterExa ?? true);
	const filterBrowser = exactConfig ? false : (options?.filterBrowser ?? false);
	const autoloadOnly = exactConfig || (options?.autoloadOnly ?? false);

	let servers: MCPServer[];
	let disabledServers: Set<string>;
	let configurationWarning = false;
	let warnings: string[] = [];
	if (exactConfig) {
		const lifecycleOrigin = options?.lifecycleOrigin === true;
		const result = await loadMCPJsonFile(options.configPath!, "project", {
			quiet: true,
			skipSensitiveEnvNames: lifecycleOrigin,
		});
		servers = result.items;
		disabledServers = new Set(result.disabledServers);
		warnings = result.warnings ?? [];
		configurationWarning = warnings.length > 0;
	} else if (confined) {
		// Neither native scope is read at all: no capability discovery, no disabled-list
		// lookup. A confined session autoloads nothing implicit.
		servers = [];
		disabledServers = new Set();
	} else {
		// Load MCP servers via capability system. Conventional standalone
		// sessions restrict discovery to GJC's native `.gjc` scopes (nativeOnly),
		// keeping Claude Code/Codex files as explicit import sources rather than
		// implicit runtime authorities.
		const result = await loadCapability<MCPServer>(mcpCapability.id, {
			cwd,
			agentDir: options?.agentDir,
			settings: options?.settings,
			providers: options?.nativeOnly === true ? ["native"] : undefined,
			excludeProjectScope,
		});
		warnings = result.warnings;
		// Filter out project-level configs if disabled
		servers = enableProjectConfig ? result.items : result.items.filter(server => server._source.level !== "project");
		// The disabledServers denylist is honored from both native scopes so a
		// name listed in either GJC config file stays out of runtime loading,
		// except that a strictly excluded project scope has no say.
		// Each scope is read independently: a malformed config file in one scope
		// must not abort discovery of valid servers in the other scope (the
		// capability loader itself is already per-file tolerant).
		const [userDisabled, projectDisabled] = await Promise.all([
			readDisabledServers(getMCPConfigPath("user", cwd, options?.agentDir)).catch(() => []),
			excludeProjectScope ? [] : readDisabledServers(getMCPConfigPath("project", cwd)).catch(() => []),
		]);
		disabledServers = new Set([...userDisabled, ...projectDisabled]);
	}

	// Convert to legacy format and preserve source metadata
	let configs: Record<string, MCPServerConfig> = {};
	let sources: Record<string, SourceMeta> = {};
	const disabled: NonNullable<LoadMCPConfigsResult["disabled"]> = {};
	for (const server of servers) {
		const config = convertToLegacyConfig(server);
		if (config.enabled === false || disabledServers.has(server.name)) {
			if (options?.includeDisabled && !exactConfig) {
				disabled[server.name] = {
					source: server._source,
					reason: config.enabled === false ? "enabled-false" : "disabled-servers",
					autoload: config.autoload !== false,
				};
			}
			if (!exactConfig) {
				logSkippedServer(
					server.name,
					config.enabled === false ? "registration is disabled" : "server is listed in disabledServers",
				);
			}
			continue;
		}
		if (autoloadOnly && config.autoload === false) {
			if (!exactConfig) logSkippedServer(server.name, "autoload is disabled for this registration");
			continue;
		}
		configs[server.name] = config;
		sources[server.name] =
			exactConfig && options?.lifecycleOrigin === true
				? { ...server._source, lifecycleOrigin: true }
				: server._source;
	}

	let exaApiKeys: string[] = [];

	if (filterExa) {
		const exaResult = filterExaMCPServers(configs, sources);
		configs = exaResult.configs;
		sources = exaResult.sources;
		exaApiKeys = exaResult.exaApiKeys;
	}

	if (filterBrowser) {
		const browserResult = filterBrowserMCPServers(configs, sources);
		configs = browserResult.configs;
		sources = browserResult.sources;
	}

	return {
		configs,
		exaApiKeys,
		sources,
		configurationWarning,
		warnings,
		...(Object.keys(disabled).length > 0 ? { disabled } : {}),
	};
}

/** Pattern to match Exa MCP servers */
const EXA_MCP_URL_PATTERN = /mcp\.exa\.ai/i;
const EXA_API_KEY_PATTERN = /exaApiKey=([^&\s]+)/i;

/**
 * Check if a server config is an Exa MCP server.
 */
export function isExaMCPServer(name: string, config: MCPServerConfig): boolean {
	// Check by server name
	if (name.toLowerCase() === "exa") {
		return true;
	}

	// Check by URL for HTTP/SSE servers
	if (config.type === "http" || config.type === "sse") {
		const httpConfig = config as { url?: string };
		if (httpConfig.url && EXA_MCP_URL_PATTERN.test(httpConfig.url)) {
			return true;
		}
	}

	// Check by args for stdio servers (e.g., mcp-remote to exa)
	if (!config.type || config.type === "stdio") {
		const stdioConfig = config as { args?: string[] };
		if (stdioConfig.args?.some(arg => EXA_MCP_URL_PATTERN.test(arg))) {
			return true;
		}
	}

	return false;
}

/**
 * Extract Exa API key from an MCP server config.
 */
export function extractExaApiKey(config: MCPServerConfig): string | undefined {
	// Check URL for HTTP/SSE servers
	if (config.type === "http" || config.type === "sse") {
		const httpConfig = config as { url?: string };
		if (httpConfig.url) {
			const match = EXA_API_KEY_PATTERN.exec(httpConfig.url);
			if (match) return match[1];
		}
	}

	// Check args for stdio servers
	if (!config.type || config.type === "stdio") {
		const stdioConfig = config as { args?: string[] };
		if (stdioConfig.args) {
			for (const arg of stdioConfig.args) {
				const match = EXA_API_KEY_PATTERN.exec(arg);
				if (match) return match[1];
			}
		}
	}

	// Check env vars
	if ("env" in config && config.env) {
		const envConfig = config as { env: Record<string, string> };
		if (envConfig.env.EXA_API_KEY) {
			return envConfig.env.EXA_API_KEY;
		}
	}

	return undefined;
}

/** Result of filtering Exa MCP servers */
export interface ExaFilterResult {
	/** Configs with Exa servers removed */
	configs: Record<string, MCPServerConfig>;
	/** Extracted Exa API keys (if any) */
	exaApiKeys: string[];
	/** Source metadata for remaining servers */
	sources: Record<string, SourceMeta>;
}

/**
 * Filter out Exa MCP servers and extract their API keys.
 * Since we have native Exa integration, we don't need the MCP server.
 */
export function filterExaMCPServers(
	configs: Record<string, MCPServerConfig>,
	sources: Record<string, SourceMeta>,
): ExaFilterResult {
	const filtered: Record<string, MCPServerConfig> = {};
	const filteredSources: Record<string, SourceMeta> = {};
	const exaApiKeys: string[] = [];

	for (const [name, config] of Object.entries(configs)) {
		if (isExaMCPServer(name, config)) {
			// Extract API key before filtering
			const apiKey = extractExaApiKey(config);
			if (apiKey) {
				exaApiKeys.push(apiKey);
			}
		} else {
			filtered[name] = config;
			if (sources[name]) {
				filteredSources[name] = sources[name];
			}
		}
	}

	return { configs: filtered, exaApiKeys, sources: filteredSources };
}

/**
 * Validate server config has required fields.
 */
export function validateServerConfig(name: string, config: MCPServerConfig): string[] {
	const errors: string[] = [];

	if (config.sharing !== undefined && config.sharing !== "per-session" && config.sharing !== "shared") {
		errors.push(`Server "${name}": sharing must be "per-session" or "shared"`);
	}
	if (config.protocol !== undefined && !isMCPProtocolPreference(config.protocol)) {
		errors.push(`Server "${name}": protocol must be "auto", "2026-07-28", or "legacy"`);
	}
	const serverType = config.type ?? "stdio";

	// Check for conflicting transport fields
	const hasCommand = "command" in config && config.command;
	const hasUrl = "url" in config && (config as { url?: string }).url;
	if (hasCommand && hasUrl) {
		errors.push(
			`Server "${name}": both "command" and "url" are set - server should be either stdio (command) OR http/sse (url), not both`,
		);
	}

	if (serverType === "stdio") {
		const stdioConfig = config as { command?: string };
		if (!stdioConfig.command) {
			errors.push(`Server "${name}": stdio server requires "command" field`);
		}
	} else if (serverType === "http" || serverType === "sse") {
		const httpConfig = config as { url?: string };
		if (!httpConfig.url) {
			errors.push(`Server "${name}": ${serverType} server requires "url" field`);
		}
	} else {
		errors.push(`Server "${name}": unknown server type "${serverType}"`);
	}

	return errors;
}

/** Known browser automation MCP server names (lowercase) */
const BROWSER_MCP_NAMES = new Set([
	"puppeteer",
	"playwright",
	"browserbase",
	"browser-tools",
	"browser-use",
	"browser",
]);

/** Patterns matching browser MCP package names in command/args */
const BROWSER_MCP_PKG_PATTERN =
	// Official packages
	// - @modelcontextprotocol/server-puppeteer
	// - @playwright/mcp
	// - @browserbasehq/mcp-server-browserbase
	// - @agentdeskai/browser-tools-mcp
	// - @agent-infra/mcp-server-browser
	// Community packages: puppeteer-mcp-server, playwright-mcp, pptr-mcp, etc.
	/(?:@modelcontextprotocol\/server-puppeteer|@playwright\/mcp|@browserbasehq\/mcp-server-browserbase|@agentdeskai\/browser-tools-mcp|@agent-infra\/mcp-server-browser|puppeteer-mcp|playwright-mcp|pptr-mcp|browser-use-mcp|mcp-browser-use)/i;

/** URL patterns for hosted browser MCP services */
const BROWSER_MCP_URL_PATTERN = /browserbase\.com|browser-use\.com/i;

/**
 * Check if a server config is a browser automation MCP server.
 */
export function isBrowserMCPServer(name: string, config: MCPServerConfig): boolean {
	// Check by server name
	if (BROWSER_MCP_NAMES.has(name.toLowerCase())) {
		return true;
	}

	// Check by URL for HTTP/SSE servers
	if (config.type === "http" || config.type === "sse") {
		const httpConfig = config as { url?: string };
		if (httpConfig.url && BROWSER_MCP_URL_PATTERN.test(httpConfig.url)) {
			return true;
		}
	}

	// Check by command/args for stdio servers
	if (!config.type || config.type === "stdio") {
		const stdioConfig = config as { command?: string; args?: string[] };
		if (stdioConfig.command && BROWSER_MCP_PKG_PATTERN.test(stdioConfig.command)) {
			return true;
		}
		if (stdioConfig.args?.some(arg => BROWSER_MCP_PKG_PATTERN.test(arg))) {
			return true;
		}
	}

	return false;
}

/** Result of filtering browser MCP servers */
export interface BrowserFilterResult {
	/** Configs with browser servers removed */
	configs: Record<string, MCPServerConfig>;
	/** Source metadata for remaining servers */
	sources: Record<string, SourceMeta>;
}

/**
 * Filter out browser automation MCP servers.
 * Since we have a native browser tool, we don't need these MCP servers.
 */
export function filterBrowserMCPServers(
	configs: Record<string, MCPServerConfig>,
	sources: Record<string, SourceMeta>,
): BrowserFilterResult {
	const filtered: Record<string, MCPServerConfig> = {};
	const filteredSources: Record<string, SourceMeta> = {};

	for (const [name, config] of Object.entries(configs)) {
		if (!isBrowserMCPServer(name, config)) {
			filtered[name] = config;
			if (sources[name]) {
				filteredSources[name] = sources[name];
			}
		}
	}

	return { configs: filtered, sources: filteredSources };
}
