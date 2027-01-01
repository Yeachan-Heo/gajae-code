/**
 * Spotlight settings resolution and outbound scorer creation.
 */
import type { DecisionBackend, DecisionCredentialStore } from "@gajae-code/ai/decision-client";
import type { Settings } from "../config/settings";
import {
	collectEnvSecrets,
	createLinePreservingSecretRedactor,
	loadSecretsWithStatus,
	type SecretEntry,
	secretEntryKey,
} from "../secrets";
import { Bm25SpotlightScorer } from "./bm25";
import { HttpSpotlightScorer } from "./client";
import {
	Bm25DecisionFallbackScorer,
	SPOTLIGHT_DECISION_TIMEOUT_DEFAULT_MS,
	SPOTLIGHT_DECISION_TIMEOUT_MAX_MS,
} from "./decision-scorer";
import type { SpotlightDecisionMeta, SpotlightScorer } from "./types";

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
	/** Configured HTTP scorer endpoint. Undefined selects the built-in local BM25 scorer. */
	readonly url?: string;
	readonly timeoutMs: number;
	readonly minBytes: number;
	/** Exact reversible bare-`.log` read preview switch. */
	readonly previewEnabled: boolean;
	/** Experimental lossy high-variation log preview switch (off by default). */
	readonly lossyPreviewEnabled: boolean;
	/** Narrowed HTTP/exit status guard switch (ablation switch; error lines stay protected). */
	readonly guardsEnabled: boolean;
	/** Exhaustive count/complete-projection handling switch. */
	readonly exhaustiveEnabled: boolean;
}

export interface SpotlightDecisionConfig {
	readonly enabled: true;
	readonly backend: DecisionBackend;
	readonly model?: string;
	readonly baseUrl?: string;
	readonly timeoutMs: number;
}

/**
 * Resolve the opt-in decision fallback settings; undefined unless explicitly
 * enabled with a valid backend and base URL. Malformed settings fail closed so
 * an invalid value can never trigger remote egress.
 */
export function resolveSpotlightDecisionConfig(settings: Settings | undefined): SpotlightDecisionConfig | undefined {
	if (settings?.get("spotlight.decision.enabled") !== true) return undefined;
	const rawBackend = settings.get("spotlight.decision.backend");
	let backend: DecisionBackend;
	if (rawBackend === undefined || rawBackend === "openai") backend = "openai";
	else if (rawBackend === "typesafe") backend = "typesafe";
	else if (rawBackend === "opengateway") backend = "opengateway";
	else return undefined;
	const rawModel = settings.get("spotlight.decision.model");
	let model: string | undefined;
	if (rawModel !== undefined && rawModel !== null) {
		if (typeof rawModel !== "string") return undefined;
		const trimmedModel = rawModel.trim();
		if (trimmedModel.length > 0) model = trimmedModel;
	}
	const rawBaseUrl = settings.get("spotlight.decision.baseUrl");
	let baseUrl: string | undefined;
	if (rawBaseUrl !== undefined && rawBaseUrl !== null) {
		if (typeof rawBaseUrl !== "string") return undefined;
		const configuredBaseUrl = rawBaseUrl.trim();
		if (configuredBaseUrl) {
			try {
				const parsed = new URL(configuredBaseUrl);
				if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
			} catch {
				return undefined;
			}
			baseUrl = configuredBaseUrl;
		}
	}
	const rawTimeout = settings.get("spotlight.decision.timeoutMs");
	let timeoutMs = SPOTLIGHT_DECISION_TIMEOUT_DEFAULT_MS;
	if (rawTimeout !== undefined && rawTimeout !== null) {
		if (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout)) return undefined;
		const configuredTimeout = Math.trunc(rawTimeout);
		if (configuredTimeout < 1) return undefined;
		timeoutMs = Math.min(SPOTLIGHT_DECISION_TIMEOUT_MAX_MS, configuredTimeout);
	}
	return {
		enabled: true,
		backend,
		...(model === undefined ? {} : { model }),
		...(baseUrl === undefined ? {} : { baseUrl }),
		timeoutMs,
	};
}

/** Local proof fields stamped on every decision produced under a resolved Spotlight config. */
export function spotlightConfigProof(config: SpotlightConfig): Pick<SpotlightDecisionMeta, "scorer" | "urlConfigured"> {
	return { scorer: config.url === undefined ? "bm25" : "http", urlConfigured: config.url !== undefined };
}

/** Effective shaping trigger: the configured floor raised to the tool's own trigger. */
export function spotlightTriggerBytes(config: Pick<SpotlightConfig, "minBytes">, kind: SpotlightToolKind): number {
	return Math.max(config.minBytes, kind === "search" ? SPOTLIGHT_SEARCH_TRIGGER_BYTES : SPOTLIGHT_BASH_TRIGGER_BYTES);
}

/**
 * Resolve the Spotlight config. Spotlight is off unless `spotlight.enabled` is
 * true. With an empty `spotlight.url` the built-in local BM25 scorer is used;
 * with an http(s) URL the existing HTTP scorer is used. There is no default
 * remote endpoint, and a non-empty invalid URL keeps today's refusal.
 */
function strictBooleanSetting(
	settings: Settings,
	key:
		| "spotlight.preview.enabled"
		| "spotlight.preview.lossy"
		| "spotlight.guards.enabled"
		| "spotlight.exhaustive.enabled",
	defaultValue: boolean,
): boolean {
	const raw = settings.get(key);
	if (raw === undefined) return defaultValue;
	return typeof raw === "boolean" ? raw : false;
}

export function resolveSpotlightConfig(settings: Settings | undefined): SpotlightConfig | undefined {
	if (settings?.get("spotlight.enabled") !== true) return undefined;
	const rawUrl = settings.get("spotlight.url");
	let configuredUrl = "";
	if (rawUrl !== undefined && rawUrl !== null) {
		if (typeof rawUrl !== "string") return undefined;
		configuredUrl = rawUrl.trim();
	}
	let url: string | undefined;
	if (configuredUrl) {
		try {
			const parsed = new URL(configuredUrl);
			if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		} catch {
			return undefined;
		}
		url = configuredUrl;
	}
	const rawTimeoutMs = settings.get("spotlight.timeoutMs");
	const configuredTimeoutMs =
		typeof rawTimeoutMs === "number" && Number.isFinite(rawTimeoutMs) ? Math.trunc(rawTimeoutMs) : 2_000;
	const timeoutMs = Math.min(SPOTLIGHT_TIMEOUT_MAX_MS, Math.max(1, configuredTimeoutMs));
	const rawMinBytes = settings.get("spotlight.minBytes");
	const configuredMinBytes =
		typeof rawMinBytes === "number" && Number.isFinite(rawMinBytes)
			? Math.trunc(rawMinBytes)
			: SPOTLIGHT_MIN_BYTES_DEFAULT;
	const minBytes = Math.max(1, configuredMinBytes);
	return {
		...(url !== undefined ? { url } : {}),
		timeoutMs,
		minBytes,
		previewEnabled: strictBooleanSetting(settings, "spotlight.preview.enabled", true),
		lossyPreviewEnabled: strictBooleanSetting(settings, "spotlight.preview.lossy", false),
		guardsEnabled: strictBooleanSetting(settings, "spotlight.guards.enabled", true),
		exhaustiveEnabled: strictBooleanSetting(settings, "spotlight.exhaustive.enabled", true),
	};
}

export interface OutboundRedactor {
	redact(text: string): string;
	hasRegex: boolean;
}

export interface OutboundRedactionPlan extends OutboundRedactor {
	/** Matching line-carry window for multiline plain secrets in the current union. */
	readonly carryLines: number;
	/** Whether pattern secrets require withholding the entire stream until flush. */
	readonly holdAll: boolean;
}

/** Secrets captured before a tool runs so later file removal cannot drop redaction. */
export interface OutboundSecretSnapshot {
	readonly entries: readonly SecretEntry[];
}

export function mergeOutboundSecretSnapshots(
	...snapshots: readonly (OutboundSecretSnapshot | undefined)[]
): OutboundSecretSnapshot | undefined {
	const present = snapshots.filter((snapshot): snapshot is OutboundSecretSnapshot => snapshot !== undefined);
	if (present.length === 0) return undefined;
	return { entries: mergeSecretEntries(...present.map(snapshot => snapshot.entries)) };
}

function mergeSecretEntries(...groups: readonly (readonly SecretEntry[])[]): SecretEntry[] {
	const seen = new Set<string>();
	const merged: SecretEntry[] = [];
	for (const group of groups) {
		for (const entry of group) {
			const key = secretEntryKey(entry);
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

function outboundRedactionPlanFromEntries(entries: readonly SecretEntry[]): OutboundRedactionPlan | undefined {
	if (entries.length === 0) return undefined;
	const redactor = createLinePreservingSecretRedactor(entries);
	if (!redactor.hasSecrets()) return undefined;
	let carryLines = 0;
	let holdAll = false;
	for (const entry of entries) {
		if (entry.type === "regex") {
			holdAll = true;
			continue;
		}
		if (entry.type !== "plain") continue;
		const lines = entry.content.split(/\r\n|\r|\n/).length - 1;
		if (lines > carryLines) carryLines = lines;
	}
	return {
		redact: (text: string) => redactor.redact(text),
		hasRegex: redactor.hasRegex(),
		carryLines,
		holdAll,
	};
}

/** Build the outgoing redaction plan from an already-captured snapshot. */
export function createOutboundRedactionPlanFromSnapshot(
	snapshot: OutboundSecretSnapshot | undefined,
): OutboundRedactionPlan | undefined {
	return snapshot ? outboundRedactionPlanFromEntries(snapshot.entries) : undefined;
}

/** Build the outgoing redactor from an already-captured snapshot. */
export function createOutboundRedactorFromSnapshot(
	snapshot: OutboundSecretSnapshot | undefined,
): OutboundRedactor | undefined {
	const plan = createOutboundRedactionPlanFromSnapshot(snapshot);
	return plan ? { redact: plan.redact, hasRegex: plan.hasRegex } : undefined;
}

/**
 * Build the outgoing redactor from the repo's existing secrets machinery, or undefined when disabled.
 * When a tool-start snapshot is supplied, its entries are unioned with the current load so a
 * disappearing or rewritten secrets file cannot drop secrets that were active when the tool ran.
 * A secrets-file read/parse/validation failure throws so the caller refuses the scorer request
 * instead of sending unredacted output. An absent file remains a valid empty configuration.
 */
export async function createOutboundRedactionPlan(
	settings: Settings,
	snapshot?: OutboundSecretSnapshot,
): Promise<OutboundRedactionPlan | undefined> {
	if (settings.get("secrets.enabled") !== true) {
		return createOutboundRedactionPlanFromSnapshot(snapshot);
	}
	const loaded = await loadSecretsWithStatus(settings.getCwd(), settings.getAgentDir());
	if (loaded.failed) throw new Error("secrets load failed");
	const entries = mergeSecretEntries(snapshot?.entries ?? [], loaded.entries, collectEnvSecrets());
	return outboundRedactionPlanFromEntries(entries);
}

export async function createOutboundRedactor(
	settings: Settings,
	snapshot?: OutboundSecretSnapshot,
): Promise<OutboundRedactor | undefined> {
	const plan = await createOutboundRedactionPlan(settings, snapshot);
	return plan ? { redact: plan.redact, hasRegex: plan.hasRegex } : undefined;
}

/**
 * Create the scorer for a resolved config. Without a URL this returns the
 * built-in local BM25 scorer (no network); secret masking is still prepared
 * when enabled so rendered lines and saved artifacts cannot leak secrets. With
 * a URL it returns the HTTP scorer. A secret-redaction setup failure returns a
 * typed failure so callers can record `redaction-failed` instead of a generic
 * scorer error.
 */
export interface SpotlightDecisionAuthContext {
	readonly authStorage?: DecisionCredentialStore;
	readonly credentialSessionId?: string;
}

export interface SpotlightScorerSetupResult {
	readonly scorer?: SpotlightScorer;
	/** Completion-time line-preserving redactor used for artifacts and final rendering. */
	readonly redact?: (text: string) => string;
	readonly failure?: "redaction-failed" | "scorer-error";
}

export async function createSpotlightScorerDetailed(
	settings: Settings,
	config: SpotlightConfig,
	secretSnapshot?: OutboundSecretSnapshot,
	decisionAuth?: SpotlightDecisionAuthContext,
): Promise<SpotlightScorerSetupResult> {
	let redactor: OutboundRedactor | undefined;
	try {
		redactor = await createOutboundRedactor(settings, secretSnapshot);
	} catch {
		return { failure: "redaction-failed" };
	}
	try {
		if (!config.url) {
			const decisionConfig = resolveSpotlightDecisionConfig(settings);
			if (!decisionConfig) {
				return {
					scorer: new Bm25SpotlightScorer({
						...(redactor === undefined ? {} : { redact: redactor.redact, hasRegexRedaction: redactor.hasRegex }),
					}),
					...(redactor === undefined ? {} : { redact: redactor.redact }),
				};
			}
			return {
				...(redactor === undefined ? {} : { redact: redactor.redact }),
				scorer: new Bm25DecisionFallbackScorer({
					backend: decisionConfig.backend,
					...(decisionConfig.model === undefined ? {} : { model: decisionConfig.model }),
					...(decisionConfig.baseUrl === undefined ? {} : { baseUrl: decisionConfig.baseUrl }),
					...(decisionAuth?.authStorage === undefined ? {} : { authStorage: decisionAuth.authStorage }),
					...(decisionAuth?.credentialSessionId === undefined
						? {}
						: { credentialSessionId: decisionAuth.credentialSessionId }),
					redact: redactor?.redact,
					hasRegexRedaction: redactor?.hasRegex ?? false,
					timeoutMs: decisionConfig.timeoutMs,
				}),
			};
		}
		return {
			...(redactor === undefined ? {} : { redact: redactor.redact }),
			scorer: new HttpSpotlightScorer({
				url: config.url,
				timeoutMs: config.timeoutMs,
				redact: redactor?.redact,
				hasRegexRedaction: redactor?.hasRegex ?? false,
			}),
		};
	} catch {
		return { failure: "scorer-error" };
	}
}

export async function createSpotlightScorer(
	settings: Settings,
	config: SpotlightConfig,
	secretSnapshot?: OutboundSecretSnapshot,
	decisionAuth?: SpotlightDecisionAuthContext,
): Promise<SpotlightScorer | undefined> {
	return (await createSpotlightScorerDetailed(settings, config, secretSnapshot, decisionAuth)).scorer;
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
