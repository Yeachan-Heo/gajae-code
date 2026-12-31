/**
 * Spotlight settings resolution and outbound scorer creation.
 */
import type { Settings } from "../config/settings";
import {
	collectEnvSecrets,
	createLinePreservingSecretRedactor,
	loadSecretsWithStatus,
	type SecretEntry,
} from "../secrets";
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

/** Secrets captured before a tool runs so later file removal cannot drop redaction. */
export interface OutboundSecretSnapshot {
	readonly entries: readonly SecretEntry[];
}

function mergeSecretEntries(...groups: readonly (readonly SecretEntry[])[]): SecretEntry[] {
	const seen = new Set<string>();
	const merged: SecretEntry[] = [];
	for (const group of groups) {
		for (const entry of group) {
			const key = `${entry.type}\0${entry.content}\0${entry.flags ?? ""}`;
			if (seen.has(key)) continue;
			seen.add(key);
			merged.push(entry);
		}
	}
	return merged;
}

/**
 * Capture the stable secret set at tool admission. A load failure throws so the
 * caller refuses Spotlight shaping for that call instead of proceeding without
 * a redaction baseline.
 */
export async function loadOutboundSecretSnapshot(settings: Settings): Promise<OutboundSecretSnapshot | undefined> {
	if (settings.get("secrets.enabled") !== true) return undefined;
	const loaded = await loadSecretsWithStatus(settings.getCwd(), settings.getAgentDir());
	if (loaded.failed) throw new Error("secrets load failed");
	return { entries: mergeSecretEntries(loaded.entries, collectEnvSecrets()) };
}

/** Build the outgoing redactor from an already-captured snapshot. */
export function createOutboundRedactorFromSnapshot(
	snapshot: OutboundSecretSnapshot | undefined,
): OutboundRedactor | undefined {
	if (!snapshot || snapshot.entries.length === 0) return undefined;
	const redactor = createLinePreservingSecretRedactor(snapshot.entries);
	return redactor.hasSecrets()
		? { redact: (text: string) => redactor.redact(text), hasRegex: redactor.hasRegex() }
		: undefined;
}

/**
 * Build the outgoing redactor from the repo's existing secrets machinery, or undefined when disabled.
 * When a tool-start snapshot is supplied, its entries are unioned with the current load so a
 * disappearing or rewritten secrets file cannot drop secrets that were active when the tool ran.
 * A secrets-file read/parse/validation failure throws so the caller refuses the scorer request
 * instead of sending unredacted output. An absent file remains a valid empty configuration.
 */
export async function createOutboundRedactor(
	settings: Settings,
	snapshot?: OutboundSecretSnapshot,
): Promise<OutboundRedactor | undefined> {
	if (settings.get("secrets.enabled") !== true) return undefined;
	const loaded = await loadSecretsWithStatus(settings.getCwd(), settings.getAgentDir());
	if (loaded.failed) throw new Error("secrets load failed");
	const entries = mergeSecretEntries(snapshot?.entries ?? [], loaded.entries, collectEnvSecrets());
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
	secretSnapshot?: OutboundSecretSnapshot,
): Promise<HttpSpotlightScorer | undefined> {
	try {
		const redactor = await createOutboundRedactor(settings, secretSnapshot);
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
