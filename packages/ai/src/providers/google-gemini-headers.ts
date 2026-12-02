/**
 * Build a User-Agent string that identifies as Gemini CLI to unlock higher rate limits.
 * Uses the same format as the official Gemini CLI (v0.35+):
 * GeminiCLI/VERSION/MODEL (PLATFORM; ARCH; SURFACE)
 */
export const GEMINI_CLI_VERSION_ENV = "GJC_AI_GEMINI_CLI_VERSION";
export const LEGACY_GEMINI_CLI_VERSION_ENV = "PI_AI_GEMINI_CLI_VERSION";
export const DEFAULT_GEMINI_CLI_VERSION = "0.61.0";

export function getGeminiCliUserAgent(modelId = "gemini-3.1-pro-preview"): string {
	const version =
		process.env[GEMINI_CLI_VERSION_ENV] || process.env[LEGACY_GEMINI_CLI_VERSION_ENV] || DEFAULT_GEMINI_CLI_VERSION;
	const platform = process.platform === "win32" ? "win32" : process.platform;
	const arch = process.arch === "x64" ? "x64" : process.arch;
	return `GeminiCLI/${version}/${modelId} (${platform}; ${arch}; terminal)`;
}

export const getGeminiCliHeaders = (modelId?: string) => ({
	"User-Agent": getGeminiCliUserAgent(modelId),
	"Client-Metadata": "ideType=IDE_UNSPECIFIED,platform=PLATFORM_UNSPECIFIED,pluginType=GEMINI",
});

/**
 * Antigravity / Cloud Code Assist user agent.
 *
 * Field-evidence-based default: A/B/A test on Windows+Ultra (subscriber) confirmed that
 * 'antigravity/cli/1.3.4 (os_type=darwin; arch=arm64; aidev_client; auth_method=oauth)'
 * unlocks Gemini 4 Argon (low/medium/high) and Gemini 3.8 Flash (low/medium/high) models,
 * plus Opus 5.5. Reverting to 'antigravity-ide' hides Argon models again. Pro accounts
 * receive 'gemini-4-argon-disabled' with disabled:true, confirming the UA gates model
 * visibility by account tier. The darwin/arm64 values were tested on Windows and worked,
 * suggesting this is not platform-specific but rather a client identity string.
 *
 * Historical note: Disassembly (0x5ecb1dd) showed the IDE binary loads 'antigravity-ide';
 * this appears to be outdated or a fallback for older clients.
 *
 * Overridable via PI_AI_ANTIGRAVITY_USER_AGENT environment variable.
 */
export function getAntigravityUserAgent(): string {
	return (
		process.env.PI_AI_ANTIGRAVITY_USER_AGENT ||
		"antigravity/cli/1.3.4 (os_type=darwin; arch=arm64; aidev_client; auth_method=oauth)"
	);
}

export const getAntigravityRequestHeaders = () => ({
	"User-Agent": getAntigravityUserAgent(),
});
