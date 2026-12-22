/**
 * Resolve configuration values that may be shell commands, environment variables, or literals.
 *
 * Note: command execution is async to avoid blocking the TUI.
 */

import { isHeaderCompatibleApiKey, isHeaderCompatibleStoredApiKey } from "@gajae-code/ai/utils/api-key-compat";
import type { executeShell as executeShellFn } from "@gajae-code/natives";
import type { hostCommandCwd as hostCommandCwdFn } from "../tools/workspace-confine";

export { isHeaderCompatibleApiKey, isHeaderCompatibleStoredApiKey };

let executeShellLoad: Promise<typeof executeShellFn> | undefined;

async function executeShellNative(): Promise<typeof executeShellFn> {
	executeShellLoad ??= Promise.resolve(
		(require("@gajae-code/natives") as { executeShell: typeof executeShellFn }).executeShell,
	);
	return await executeShellLoad;
}

/** Cache for successful shell command results (persists for process lifetime). */
const commandResultCache = new Map<string, string>();

/** De-duplicates concurrent executions for the same command. */
const commandInFlight = new Map<string, Promise<string | undefined>>();

/**
 * Resolve a config value (API key, header value, etc.) to an actual value.
 * - If starts with "!", executes the rest as a shell command and uses stdout (cached)
 * - Otherwise checks environment variable first, then treats as literal (not cached)
 * - `cacheScope` isolates command-cache entries when a caller rotates its config
 */
export async function resolveConfigValue(config: string, cacheScope?: string): Promise<string | undefined> {
	if (config.startsWith("!")) {
		return await executeCommand(config, cacheScope);
	}
	const envValue = process.env[config];
	return envValue || config;
}

/**
 * {@link resolveConfigValue}, with a `!command` value run in `cwd` instead of the process
 * cwd. A confined session's MCP manager keeps these commands out of the model-writable root.
 */
export async function resolveConfigValueIn(
	cwd: string,
	config: string,
	cacheScope?: string,
): Promise<string | undefined> {
	if (config.startsWith("!")) {
		return await executeCommand(config, cacheScope, cwd);
	}
	return await resolveConfigValue(config, cacheScope);
}

/**
 * Resolve a stored API key config value (`!command`, environment variable name, or literal)
 * while enforcing provider-aware header compatibility. Command syntax is determined from the raw
 * stored reference in `resolveConfigValue`; resolved values that begin with `!` are accepted as
 * long as they are non-empty and header-compatible. Returns `undefined` when resolution fails,
 * or when the effective value is empty or cannot be carried in an HTTP Authorization header by
 * the provider's adapter (structured `{ token, ... }` wrappers are only unwrapped by Kiro and
 * GitHub Copilot; every other provider must resolve to a full header-compatible value).
 */
export async function resolveApiKeyConfigValue(
	config: string,
	cacheScope?: string,
	provider?: string,
): Promise<string | undefined> {
	const resolved = await resolveConfigValue(config, cacheScope);
	if (resolved === undefined) return undefined;
	const trimmed = resolved.trim();
	if (!trimmed || !isHeaderCompatibleStoredApiKey(provider, resolved)) {
		return undefined;
	}
	return resolved;
}

async function executeCommand(commandConfig: string, cacheScope?: string, cwd?: string): Promise<string | undefined> {
	const scope = cwd === undefined ? cacheScope : `${cacheScope ?? ""}\u0000${cwd}`;
	const cacheKey = scope === undefined ? commandConfig : `${scope}\u0000${commandConfig}`;
	const cached = commandResultCache.get(cacheKey);
	if (cached !== undefined) {
		return cached;
	}

	const existing = commandInFlight.get(cacheKey);
	if (existing) {
		return await existing;
	}

	const command = commandConfig.slice(1);
	const promise = runShellCommand(command, 10_000, cwd)
		.then(result => {
			if (result !== undefined) {
				commandResultCache.set(cacheKey, result);
			}
			return result;
		})
		.finally(() => {
			commandInFlight.delete(cacheKey);
		});

	commandInFlight.set(cacheKey, promise);
	return await promise;
}

async function runShellCommand(command: string, timeoutMs: number, cwd?: string): Promise<string | undefined> {
	try {
		const executeShell = await executeShellNative();
		// Loaded here for the same reason as the shell: the module loads the native addon.
		const { hostCommandCwd } = require("../tools/workspace-confine") as { hostCommandCwd: typeof hostCommandCwdFn };
		let output = "";
		const result = await executeShell({ command, timeoutMs, cwd: hostCommandCwd(cwd) }, (err, chunk) => {
			if (!err) {
				output += chunk;
			}
		});
		if (result.timedOut || result.exitCode !== 0) {
			return undefined;
		}
		const trimmed = output.trim();
		return trimmed.length > 0 ? trimmed : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Resolve all header values using the same resolution logic as API keys.
 */
export async function resolveHeaders(
	headers: Record<string, string> | undefined,
): Promise<Record<string, string> | undefined> {
	if (!headers) return undefined;
	const resolved: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		const resolvedValue = await resolveConfigValue(value);
		if (resolvedValue) {
			resolved[key] = resolvedValue;
		}
	}
	return Object.keys(resolved).length > 0 ? resolved : undefined;
}

/** Clear the config value command cache. Exported for testing. */
export function clearConfigValueCache(): void {
	commandResultCache.clear();
	commandInFlight.clear();
}
