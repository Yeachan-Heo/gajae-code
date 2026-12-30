/**
 * Spotlight settings resolution and outbound scorer creation.
 */
import type { Settings } from "../config/settings";
import { collectEnvSecrets, createLinePreservingSecretRedactor, loadSecretsWithStatus } from "../secrets";
import { HttpSpotlightScorer } from "./client";

/** Built-in search-type tools whose large text results Spotlight may shape. */
export const SPOTLIGHT_SEARCH_TOOLS: ReadonlySet<string> = new Set(["search", "find", "ast_grep"]);

/** Per-tool value triggers (bytes) and the default `spotlight.minBytes` floor. */
export const SPOTLIGHT_BASH_TRIGGER_BYTES = 3_900;
export const SPOTLIGHT_SEARCH_TRIGGER_BYTES = 2_600;
export const SPOTLIGHT_MIN_BYTES_DEFAULT = SPOTLIGHT_SEARCH_TRIGGER_BYTES;
/** Maximum scorer timeout exposed by the settings UI. */
export const SPOTLIGHT_TIMEOUT_MAX_MS = 10_000;

export type SpotlightToolKind = "bash" | "search";
export interface SpotlightConfig {
	readonly url: string;
	readonly timeoutMs: number;
	readonly minBytes: number;
}

/** Effective shaping trigger: the configured floor raised to the tool's own trigger. */
export function spotlightTriggerBytes(config: Pick<SpotlightConfig, "minBytes">, kind: SpotlightToolKind): number {
	return Math.max(config.minBytes, kind === "search" ? SPOTLIGHT_SEARCH_TRIGGER_BYTES : SPOTLIGHT_BASH_TRIGGER_BYTES);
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
	const configuredTimeoutMs = Math.trunc(settings.get("spotlight.timeoutMs") ?? 2_000);
	const timeoutMs = Math.min(
		SPOTLIGHT_TIMEOUT_MAX_MS,
		Math.max(1, Number.isFinite(configuredTimeoutMs) ? configuredTimeoutMs : 2_000),
	);
	const minBytes = Math.max(1, Math.trunc(settings.get("spotlight.minBytes") ?? SPOTLIGHT_MIN_BYTES_DEFAULT));
	return { url, timeoutMs, minBytes };
}

export interface OutboundRedactor {
	redact(text: string): string;
	hasRegex: boolean;
}

/**
 * Build the outgoing redactor from the repo's existing secrets machinery, or undefined when disabled.
 * A secrets-file read/parse/validation failure throws so the caller refuses the scorer request
 * instead of sending unredacted output. An absent file remains a valid empty configuration.
 */
export async function createOutboundRedactor(settings: Settings): Promise<OutboundRedactor | undefined> {
	if (settings.get("secrets.enabled") !== true) return undefined;
	const loaded = await loadSecretsWithStatus(settings.getCwd(), settings.getAgentDir());
	if (loaded.failed) throw new Error("secrets load failed");
	const entries = [...loaded.entries, ...collectEnvSecrets()];
	if (entries.length === 0) return undefined;
	const redactor = createLinePreservingSecretRedactor(entries);
	return redactor.hasSecrets()
		? { redact: (text: string) => redactor.redact(text), hasRegex: redactor.hasRegex() }
		: undefined;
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
		const redactor = await createOutboundRedactor(settings);
		return new HttpSpotlightScorer({
			url: config.url,
			timeoutMs: config.timeoutMs,
			redact: redactor?.redact,
			hasRegexRedaction: redactor?.hasRegex ?? false,
		});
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
