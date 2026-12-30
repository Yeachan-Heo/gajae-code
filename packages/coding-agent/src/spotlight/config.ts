/**
 * Spotlight settings resolution and outbound scorer creation.
 */
import type { Settings } from "../config/settings";
import { collectEnvSecrets, createSecretObfuscator, loadSecrets } from "../secrets";
import { HttpSpotlightScorer } from "./client";

/** Built-in search-type tools whose large text results Spotlight may shape. */
export const SPOTLIGHT_SEARCH_TOOLS: ReadonlySet<string> = new Set(["search", "find", "ast_grep"]);

export interface SpotlightConfig {
	readonly url: string;
	readonly timeoutMs: number;
	readonly minBytes: number;
}

/**
 * Resolve the user-configured Spotlight endpoint. Spotlight is off unless
 * `spotlight.enabled` is true and `spotlight.url` is an http(s) URL; there is
 * no default remote endpoint.
 */
export function resolveSpotlightConfig(settings: Settings | undefined): SpotlightConfig | undefined {
	if (!settings?.get("spotlight.enabled")) return undefined;
	const rawUrl = settings.get("spotlight.url");
	const url = typeof rawUrl === "string" ? rawUrl.trim() : "";
	if (!url) return undefined;
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
	} catch {
		return undefined;
	}
	const timeoutMs = Math.max(1, Math.trunc(settings.get("spotlight.timeoutMs") ?? 2_000));
	const minBytes = Math.max(1, Math.trunc(settings.get("spotlight.minBytes") ?? 4_096));
	return { url, timeoutMs, minBytes };
}

/** Build the outgoing redactor from the repo's existing secrets machinery, or undefined when disabled. */
async function createOutboundRedactor(settings: Settings): Promise<((text: string) => string) | undefined> {
	if (settings.get("secrets.enabled") !== true) return undefined;
	const entries = [...(await loadSecrets(settings.getCwd(), settings.getAgentDir())), ...collectEnvSecrets()];
	if (entries.length === 0) return undefined;
	const obfuscator = createSecretObfuscator(entries);
	return obfuscator.hasSecrets() ? (text: string) => obfuscator.obfuscate(text) : undefined;
}

/**
 * Create the HTTP scorer for a resolved config. Returns undefined when secret
 * redaction cannot be prepared, so unredacted tool output is never sent.
 */
export async function createSpotlightScorer(
	settings: Settings,
	config: SpotlightConfig,
): Promise<HttpSpotlightScorer | undefined> {
	try {
		const redact = await createOutboundRedactor(settings);
		return new HttpSpotlightScorer({ url: config.url, timeoutMs: config.timeoutMs, redact });
	} catch {
		return undefined;
	}
}

/** True for a JSON object/array protocol payload; those results are left untouched. */
export function isJsonProtocolText(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return false;
	try {
		const parsed = JSON.parse(trimmed);
		return typeof parsed === "object" && parsed !== null;
	} catch {
		return false;
	}
}
