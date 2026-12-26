import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ThinkingLevel } from "@gajae-code/agent-core";
import {
	AuthStorage,
	IMAGE_ONLY_CHAT_MESSAGE,
	type ModelCacheSnapshot,
	openModelCacheSnapshot,
	SqliteAuthCredentialStore,
} from "@gajae-code/ai/core";
import { getAgentDbPath, getAgentDir, logger } from "@gajae-code/utils";
import { resolveModelProfileName } from "../config/model-profile-contract";
import { unknownProfileProviders } from "../config/model-profile-prerequisites";
import { resolveProfileBindings } from "../config/model-profiles";
import { ModelRegistry } from "../config/model-registry";
import {
	cliModelAvailability,
	cliModelMatchEvidence,
	cliProfileMayRewriteProvider,
	resolveCliModel,
} from "../config/model-resolver";
import { normalizeModelSelectorValue } from "../config/model-selector-value";
import { Settings } from "../config/settings";

/** Version of the supported read-only sessionless model selector preflight API. */
export const MODEL_SELECTOR_PREFLIGHT_API_VERSION = 1 as const;

export type ModelSelectorPreflightCacheStatus = "available" | "unavailable";
export type ModelSelectorPreflightAvailability = "provider_not_configured" | "auth_unknown";

export type ModelSelectorPreflightUnverifiedReason =
	| "registry_error"
	| "unknown_profile_provider"
	| "missing_profile_default"
	| "profile_default_chain"
	| "profile_depends_on_credential_eligibility"
	| "model_cache_unavailable"
	| "incomplete_model_catalog"
	| "ranking_depends_on_usage_history"
	| "ranking_depends_on_credential_provenance"
	| "startup_pin_mismatch"
	| "image_only_model"
	| "cancelled"
	| "prerequisites_unavailable";

export interface ModelSelectorPreflightCandidate {
	readonly provider: string;
	readonly model: string;
}

export interface ModelSelectorPreflightInput {
	/** Explicit model selector, or omitted to use the profile default. */
	readonly selector?: string;
	/** Model profile/preset name using `session.create` `modelPreset` semantics. */
	readonly profile?: string;
	/** Agent directory to read; defaults to the current agent directory. */
	readonly agentDir?: string;
	/** Working directory for scoped settings; defaults to `process.cwd()`. */
	readonly cwd?: string;
	/** Cancels bounded reads and skips further resolution without writing state. */
	readonly signal?: AbortSignal;
}

interface ModelSelectorPreflightResultBase {
	readonly apiVersion: typeof MODEL_SELECTOR_PREFLIGHT_API_VERSION;
	readonly cacheStatus: ModelSelectorPreflightCacheStatus;
}

export interface ModelSelectorPreflightResolved extends ModelSelectorPreflightResultBase {
	readonly status: "resolved";
	readonly provider: string;
	readonly model: string;
	readonly canonical: string;
	readonly thinkingLevel?: ThinkingLevel;
	readonly profile?: string;
	readonly availability: ModelSelectorPreflightAvailability;
	readonly fuzzy: boolean;
	readonly multiple: boolean;
	readonly candidates: readonly ModelSelectorPreflightCandidate[];
}

export interface ModelSelectorPreflightUnverified extends ModelSelectorPreflightResultBase {
	readonly status: "unverified";
	readonly reason: ModelSelectorPreflightUnverifiedReason;
	readonly message: string;
	readonly availability?: ModelSelectorPreflightAvailability;
	readonly provider?: string;
	readonly model?: string;
	readonly canonical?: string;
	readonly thinkingLevel?: ThinkingLevel;
	readonly profile?: string;
	readonly fuzzy?: boolean;
	readonly multiple?: boolean;
	readonly candidates?: readonly ModelSelectorPreflightCandidate[];
}

export interface ModelSelectorPreflightRejected extends ModelSelectorPreflightResultBase {
	readonly status: "rejected";
	readonly error: {
		readonly code: "unknown_selector" | "unknown_profile" | "invalid_request";
		readonly message: string;
	};
}

export type ModelSelectorPreflightResult =
	| ModelSelectorPreflightResolved
	| ModelSelectorPreflightUnverified
	| ModelSelectorPreflightRejected;

const UNKNOWN_SELECTOR_MESSAGE =
	"The model selector was not found in the available catalog. Check the selector or refresh the model cache through normal startup.";
const UNKNOWN_PROFILE_MESSAGE =
	"The model profile was not found. Check the profile name in models.yml or the accepted preset registry.";
const CANCELLED_MESSAGE = "Resolution cancelled; retry the read-only command.";
const PREREQUISITES_UNAVAILABLE_MESSAGE =
	"Model prerequisites could not be read. Check agent directory permissions and configuration, then retry.";

async function hasUnobservedAuthSource(agentDir: string, settings: Settings): Promise<boolean> {
	if (process.env.GJC_AUTH_BROKER_URL !== undefined || settings.get("auth.broker.url") !== undefined) return true;
	return hasAgentDatabase(agentDir);
}

async function hasAgentDatabase(agentDir: string): Promise<boolean> {
	try {
		await fs.lstat(getAgentDbPath(agentDir));
		return true;
	} catch (error) {
		// Inaccessible auth state cannot establish credential-independent ranking.
		return (error as NodeJS.ErrnoException).code !== "ENOENT";
	}
}

/** Await a read-only operation while letting cancellation settle the caller immediately. */
async function awaitAbortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	signal.throwIfAborted();
	const { promise: result, resolve, reject } = Promise.withResolvers<T>();
	const onAbort = () => reject(signal.reason);
	signal.addEventListener("abort", onAbort, { once: true });
	promise.then(
		value => {
			signal.removeEventListener("abort", onAbort);
			resolve(value);
		},
		error => {
			signal.removeEventListener("abort", onAbort);
			reject(error);
		},
	);
	return result;
}

/**
 * Resolve a session startup model selector without creating a session, opening
 * credentials, refreshing tokens, contacting a broker or provider, or writing
 * GJC state. `resolved` proves semantic resolvability; `availability` reports
 * only static provider policy and never establishes credential readiness.
 */
export async function resolveModelSelectorPreflight(
	input: ModelSelectorPreflightInput,
): Promise<ModelSelectorPreflightResult> {
	// Config and settings loaders report rejected input through the logger. Route
	// this call's diagnostics to an in-memory sink so direct SDK callers never
	// persist GJC log state; the CLI wrapper disables transports only in its process.
	return logger.withLogSink(
		() => {},
		() => resolveModelSelectorPreflightInternal(input),
	);
}

async function resolveModelSelectorPreflightInternal(
	input: ModelSelectorPreflightInput,
): Promise<ModelSelectorPreflightResult> {
	const signal = input.signal;
	const explicit = typeof input.selector === "string" && input.selector.trim().length > 0 ? input.selector : undefined;
	const profileInput = typeof input.profile === "string" && input.profile.length > 0 ? input.profile : undefined;
	if (!explicit && !profileInput) {
		return {
			apiVersion: MODEL_SELECTOR_PREFLIGHT_API_VERSION,
			cacheStatus: "unavailable",
			status: "rejected",
			error: { code: "invalid_request", message: "Supply a model selector or profile." },
		};
	}
	const agentDir = path.resolve(input.agentDir ?? getAgentDir());
	const cwd = path.resolve(input.cwd ?? process.cwd());
	const cancellation = new AbortController();
	const abort = () => cancellation.abort();
	if (signal?.aborted) cancellation.abort();
	else signal?.addEventListener("abort", abort, { once: true });

	let cacheStatus: ModelSelectorPreflightCacheStatus = "unavailable";
	const cancelled = (): ModelSelectorPreflightUnverified => ({
		apiVersion: MODEL_SELECTOR_PREFLIGHT_API_VERSION,
		cacheStatus,
		status: "unverified",
		reason: "cancelled",
		message: CANCELLED_MESSAGE,
	});
	const unverified = (
		reason: ModelSelectorPreflightUnverifiedReason,
		message: string,
		extra: Omit<
			ModelSelectorPreflightUnverified,
			"apiVersion" | "cacheStatus" | "status" | "reason" | "message"
		> = {},
	): ModelSelectorPreflightUnverified => ({
		apiVersion: MODEL_SELECTOR_PREFLIGHT_API_VERSION,
		cacheStatus,
		status: "unverified",
		reason,
		message,
		...extra,
	});
	const rejected = (
		code: ModelSelectorPreflightRejected["error"]["code"],
		message: string,
	): ModelSelectorPreflightRejected => ({
		apiVersion: MODEL_SELECTOR_PREFLIGHT_API_VERSION,
		cacheStatus,
		status: "rejected",
		error: { code, message },
	});

	let snapshot: ModelCacheSnapshot | undefined;
	let auth: AuthStorage | undefined;
	let registry: ModelRegistry | undefined;
	try {
		if (cancellation.signal.aborted) return cancelled();
		snapshot = await openModelCacheSnapshot(path.join(agentDir, "models.db"), cancellation.signal);
		cacheStatus = snapshot.status;
		cancellation.signal.throwIfAborted();
		auth = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		// The shared agent database also stores credentials and is never opened or
		// snapshotted here: loadReadonly stays on config.yml and project settings,
		// relying only on config.yml policy (never the legacy disabledProviders row).
		const settings = await awaitAbortable(Settings.loadReadonly({ agentDir, cwd }), cancellation.signal);
		cancellation.signal.throwIfAborted();
		registry = new ModelRegistry(auth, path.join(agentDir, "models.yml"), settings, {
			agentDir,
			automaticRefresh: false,
			readonlyModelsConfig: true,
			readModelCache: snapshot.status === "available" ? snapshot.read : () => null,
		});
		if (registry.getError()) {
			return unverified(
				"registry_error",
				"Model/profile registry is unavailable or invalid. Repair models.yml or the accepted preset registry and retry.",
			);
		}
		let selector = explicit;
		let profileName: string | undefined;
		if (profileInput) {
			const profiles = registry.getModelProfiles();
			profileName = resolveModelProfileName(profileInput, profiles);
			const definition = profiles.get(profileName);
			if (!definition) {
				if (snapshot.status === "unavailable") {
					return unverified(
						"model_cache_unavailable",
						"Profile catalog may be incomplete because the model cache is unavailable. Check the profile name and refresh the cache through normal startup.",
					);
				}
				return rejected("unknown_profile", UNKNOWN_PROFILE_MESSAGE);
			}
			if (unknownProfileProviders(definition, registry).length > 0) {
				return unverified(
					"unknown_profile_provider",
					"Profile requires an unknown provider. Check required_providers and the provider configuration.",
				);
			}
			if (!selector) {
				const selectors = normalizeModelSelectorValue(resolveProfileBindings(definition).defaultSelector);
				if (selectors.length !== 1) {
					return unverified(
						selectors.length ? "profile_default_chain" : "missing_profile_default",
						"Profile default selection requires credential-dependent fallback or has no default. Supply an explicit model selector, or validate credentials through session startup.",
					);
				}
				selector = selectors[0]!;
				if (cliProfileMayRewriteProvider(definition, selector, settings)) {
					return unverified(
						"profile_depends_on_credential_eligibility",
						"Profile provider routing depends on credentials. Supply an explicit provider/model selector or validate through session startup.",
						{ availability: "auth_unknown" },
					);
				}
			}
		}
		cancellation.signal.throwIfAborted();
		const aliasIntent = profileName && !explicit ? "preset-equivalent" : undefined;
		const resolution = resolveCliModel({ cliModel: selector, modelRegistry: registry, aliasIntent });
		if (!resolution.model) {
			if (resolution.error === IMAGE_ONLY_CHAT_MESSAGE) {
				return unverified("image_only_model", IMAGE_ONLY_CHAT_MESSAGE);
			}
			if (snapshot.status === "unavailable") {
				return unverified(
					"model_cache_unavailable",
					"Selector could not be verified because the model cache is unavailable. Check the selector or refresh the cache through normal startup, then retry.",
				);
			}
			// A readable snapshot can still exclude dynamic models discovered with
			// credentials unavailable to the empty preflight auth store.
			const provider = selector!.includes("/") ? selector!.split("/", 1)[0] : undefined;
			if (registry.mayDiscoverModels(provider) || (await hasUnobservedAuthSource(agentDir, settings))) {
				return unverified(
					"incomplete_model_catalog",
					"Dynamic discovery or credentials may expose models missing from the cache. Verify the selector through session startup.",
				);
			}
			return rejected("unknown_selector", UNKNOWN_SELECTOR_MESSAGE);
		}
		const { pin, ...evidence } = cliModelMatchEvidence(selector!, registry, aliasIntent);
		// Startup ranks raw route IDs as well as fuzzy matches by stored usage.
		if ((evidence.fuzzy || pin === "mismatch") && evidence.multiple && (await hasAgentDatabase(agentDir))) {
			return unverified(
				"ranking_depends_on_usage_history",
				"Stored usage history may affect ranking. Supply an exact provider/model selector.",
				{ availability: "auth_unknown", ...evidence },
			);
		}
		if (explicit && pin === "mismatch") {
			return unverified(
				"startup_pin_mismatch",
				"The matched model does not satisfy the session startup pin. Prefix the full model ID with its provider.",
				{ availability: "auth_unknown", ...evidence },
			);
		}
		const soleMatch = evidence.candidates.length === 1 ? evidence.candidates[0] : undefined;
		// Startup can discover eligible alternatives before matching a profile.
		// Even a single loaded alias cannot rule out credential-backed routes.
		const opaque =
			pin !== "qualified" &&
			((aliasIntent &&
				(soleMatch?.provider !== resolution.model.provider ||
					soleMatch?.model !== resolution.model.id ||
					registry.mayDiscoverModels())) ||
				registry.getConfiguredProviderIds().some(registry.mayDiscoverModels, registry) ||
				(await hasUnobservedAuthSource(agentDir, settings)));
		cancellation.signal.throwIfAborted();
		if (opaque) {
			return unverified(
				aliasIntent ? "profile_depends_on_credential_eligibility" : "ranking_depends_on_credential_provenance",
				aliasIntent
					? "Profile selection depends on credential eligibility. Supply an explicit provider/model selector or validate through session startup."
					: "Discovery or credential provenance may change provider ranking. Supply an explicit provider/model selector or validate through session startup.",
				{ availability: "auth_unknown", ...evidence },
			);
		}
		return {
			apiVersion: MODEL_SELECTOR_PREFLIGHT_API_VERSION,
			cacheStatus,
			status: "resolved",
			provider: resolution.model.provider,
			model: resolution.model.id,
			canonical: registry.getCanonicalId(resolution.model) ?? resolution.selector ?? selector!,
			...(resolution.thinkingLevel !== undefined ? { thinkingLevel: resolution.thinkingLevel } : {}),
			...(profileName !== undefined ? { profile: profileName } : {}),
			...evidence,
			availability: cliModelAvailability(resolution.model.provider, registry, settings),
		};
	} catch {
		return cancellation.signal.aborted
			? cancelled()
			: unverified("prerequisites_unavailable", PREREQUISITES_UNAVAILABLE_MESSAGE);
	} finally {
		signal?.removeEventListener("abort", abort);
		await registry?.dispose();
		auth?.close();
		if (snapshot?.status === "available") snapshot.close();
	}
}
