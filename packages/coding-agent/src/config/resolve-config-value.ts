/**
 * Resolve configuration values that may be shell commands, environment variables, or literals.
 *
 * Note: command execution is async to avoid blocking the TUI.
 */

import type { executeShell as executeShellFn } from "@gajae-code/natives";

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
 * Whether an HTTP `Authorization: Bearer` header can carry the API key exactly as given: no
 * C0/C1 control characters and accepted by the runtime `Headers` constructor. Setup and
 * discovery send the whole value as the bearer, so this never unwraps structured keys.
 */
export function isHeaderCompatibleApiKey(key: string): boolean {
	if (!key || /[\u0000-\u001f\u007f-\u009f]/.test(key)) return false;
	try {
		new Headers({ authorization: `Bearer ${key}` });
		return true;
	} catch {
		return false;
	}
}

/**
 * Header compatibility for a stored credential of any provider. Most providers send the whole
 * value, so a value that fits the header as given is always usable: whatever setup accepted
 * still resolves, including an opaque JSON key whose `token` field is empty. Kiro and GitHub
 * Copilot store `{ token, ... }` and send only `token`, so a JSON wrapper formatted across
 * lines is also usable when its token fits the header.
 */
function isHeaderCompatibleStoredCredential(key: string): boolean {
	if (isHeaderCompatibleApiKey(key)) return true;
	const token = structuredApiKeyToken(key);
	return token !== undefined && isHeaderCompatibleApiKey(token);
}

function structuredApiKeyToken(key: string): string | undefined {
	if (!key.trimStart().startsWith("{")) return undefined;
	try {
		const parsed: unknown = JSON.parse(key);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
		const token = (parsed as { token?: unknown }).token;
		return typeof token === "string" ? token : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Resolve a stored API key config value (`!command`, environment variable name, or literal)
 * while enforcing header compatibility. Command syntax is determined from the raw stored
 * reference in `resolveConfigValue`; resolved values that begin with `!` are accepted as long
 * as they are non-empty and header-compatible. Returns `undefined` when resolution fails, or
 * when the effective value is empty or cannot be carried in an HTTP Authorization header.
 */
export async function resolveApiKeyConfigValue(config: string, cacheScope?: string): Promise<string | undefined> {
	const resolved = await resolveConfigValue(config, cacheScope);
	if (resolved === undefined) return undefined;
	const trimmed = resolved.trim();
	if (!trimmed || !isHeaderCompatibleStoredCredential(resolved)) {
		return undefined;
	}
	return resolved;
}

async function executeCommand(commandConfig: string, cacheScope?: string): Promise<string | undefined> {
	const cacheKey = cacheScope === undefined ? commandConfig : `${cacheScope}\u0000${commandConfig}`;
	const cached = commandResultCache.get(cacheKey);
	if (cached !== undefined) {
		return cached;
	}

	const existing = commandInFlight.get(cacheKey);
	if (existing) {
		return await existing;
	}

	const command = commandConfig.slice(1);
	const promise = runShellCommand(command, 10_000)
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

async function runShellCommand(command: string, timeoutMs: number): Promise<string | undefined> {
	try {
		const executeShell = await executeShellNative();
		let output = "";
		const result = await executeShell({ command, timeoutMs }, (err, chunk) => {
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
