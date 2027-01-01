import type { Settings } from "../config/settings";
import type { MCPServerConfig } from "./types";

export type AutoloadStatus = "autoload" | "autoload-off" | "disabled";

/** Ordinary standalone sessions stop blocking on MCP startup after this wait. */
export const DEFAULT_MCP_STARTUP_WAIT_MS = 250;
/** Grace added to the largest declared per-server startup window. */
export const MCP_STARTUP_WAIT_GRACE_MS = 500;
/** Ordinary startup never blocks longer than this batch ceiling. */
export const MAX_MCP_STARTUP_WAIT_MS = 1_750;

export interface NativeProjectMcpAutoloadPolicy {
	enableProjectConfig: boolean;
	excludeProjectScope: boolean;
	allowProjectStdio: boolean;
}

/** Resolve the same project-scope consent policy used by native session startup. */
export function resolveNativeProjectMcpAutoload(
	settings: Settings,
	confined: boolean,
	requireOptIn = false,
): NativeProjectMcpAutoloadPolicy {
	if (confined) return { enableProjectConfig: false, excludeProjectScope: true, allowProjectStdio: false };
	const configured = settings.getGlobal("mcp.enableProjectConfig");
	if (configured === true) return { enableProjectConfig: true, excludeProjectScope: false, allowProjectStdio: true };
	if (requireOptIn) return { enableProjectConfig: false, excludeProjectScope: true, allowProjectStdio: false };
	if (configured === false)
		return { enableProjectConfig: false, excludeProjectScope: false, allowProjectStdio: false };
	return { enableProjectConfig: true, excludeProjectScope: false, allowProjectStdio: false };
}

/** Pure startup policy shared by runtime-facing CLI inspection and doctor. */
export function computeAutoloadStatus(
	name: string,
	config: Pick<MCPServerConfig, "enabled" | "autoload">,
	disabledServers: ReadonlySet<string>,
): AutoloadStatus {
	if (config.enabled === false || disabledServers.has(name)) return "disabled";
	if (config.autoload === false) return "autoload-off";
	return "autoload";
}
