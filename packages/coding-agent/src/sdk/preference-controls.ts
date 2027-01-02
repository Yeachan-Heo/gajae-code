import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as util from "node:util";
import type { Model } from "@gajae-code/ai/core";
import { invalidate } from "../capability";
import {
	type AtomicYamlPatch,
	AtomicYamlReplaceError,
	applyAtomicYamlPatchesWithCurrent,
} from "../config/atomic-yaml-patch";
import { isImageRoleCapableModel } from "../config/image-model-capability";
import {
	collectModelProfileAuthentication,
	createPassiveModelProfileCredentials,
	isModelProfileSelectable,
	type ModelProfileAvailabilityContext,
} from "../config/model-profile-availability";
import {
	type ModelProfileCatalogItem,
	projectModelProfileCatalog,
	validateModelProfileName,
} from "../config/model-profile-contract";
import {
	buildDurableModelProfileRoleWritePatch,
	ModelProfileApplyCommittedError,
	readDurableModelProfileOwnership,
} from "../config/model-profile-ownership";
import {
	createRegistrySelectorIndex,
	GJC_MODEL_ASSIGNMENT_TARGET_IDS,
	GJC_MODEL_ASSIGNMENT_TARGETS,
	getKnownRoleIds,
	type ModelRegistry,
	registrySelectorResolvesToModel,
} from "../config/model-registry";
import { resolveAllowedModelsSync } from "../config/model-resolver";
import { type ModelSelectorValue, normalizeModelSelectorValue } from "../config/model-selector-value";
import type { Settings, SettingsAtomicPatch, SettingsPathResolution } from "../config/settings";
import {
	getUi,
	SETTINGS_SCHEMA,
	type SettingPath,
	type SettingValue,
	validateSettingPatch,
} from "../config/settings-schema";
import type {
	AgentSession,
	AgentSessionProfileInstalledOverrideState,
	SessionAgentModelRole,
} from "../session/agent-session";
import {
	type DefaultModelSelectionRecovery,
	DefaultModelSelectionRecoveryError,
} from "../session/default-model-selection";
import type { SessionManager } from "../session/session-manager";
import { getSelectableThinkingLevels, parseThinkingLevel } from "../thinking";
import { isSecretConfigKey } from "./protocol/adapter-validation";
import type { SdkPreferenceOperation } from "./protocol/client-control-contracts";
import { getSettingsCatalog, type SettingCatalogItem } from "./settings-catalog";

export {
	isSdkPreferenceControlOperation,
	isSdkPreferenceOperation,
	isSdkPreferenceQueryOperation,
	SDK_PREFERENCE_CONTROL_OPERATIONS,
	SDK_PREFERENCE_OPERATIONS,
	SDK_PREFERENCE_QUERY_OPERATIONS,
	type SdkPreferenceControlOperation,
	type SdkPreferenceOperation,
	type SdkPreferenceQueryOperation,
} from "./protocol/client-control-contracts";
export type SdkPreferenceSelectionScope = "session" | "global";
export type SdkPreferenceConfigScope = SdkPreferenceSelectionScope | "project";

export interface SdkRoleModelPreference {
	role: SessionAgentModelRole;
	/** The effective configured selector, including the session-owned role layer. */
	configured: ModelSelectorValue | null;
	effective: { provider: string; modelId: string; name: string; thinkingLevel: string | null } | null;
	source: "session" | "profile" | "runtime" | "global" | "default";
	configurationResolution: SettingsPathResolution;
	canClear: boolean;
}
export interface SdkProfileCatalogEntry extends ModelProfileCatalogItem {
	available: boolean;
	roles: Array<{ role: "default" | "image" | SessionAgentModelRole; model: string | null }>;
}
export type SdkModelRoleTarget = "modelRoles" | "task.agentModelOverrides";
export interface SdkModelRoleDefault {
	role: string;
	target: SdkModelRoleTarget;
	global: string[];
	configured: ModelSelectorValue | null;
	effective: { provider: string; modelId: string; name: string; thinkingLevel: string | null } | null;
	source: "session" | "profile" | "runtime" | "global" | "default";
}
export interface SdkModelDefaultsSnapshot {
	roles: SdkModelRoleDefault[];
	cycleOrder: string[];
	/** `compaction.thresholdTokens`: -1 uses the percentage default, 0 is unlimited. */
	compactionThreshold: number;
}
export interface SdkRoleModelPreferences {
	roles: SdkRoleModelPreference[];
	defaults: SdkModelDefaultsSnapshot;
}
export interface SdkModelRoleDefaultWrite {
	target: SdkModelRoleTarget;
	role: string;
	chain: string[] | null;
}
export interface SdkWriteModelDefaultsInput {
	roles?: SdkModelRoleDefaultWrite[];
	cycleOrder?: string[];
	compactionThreshold?: number;
}
export interface SdkSetRoleModelInput {
	role: SessionAgentModelRole;
	/** Exact provider/model identity, or null to resume current inheritance. */
	modelId: string | null;
}
export interface SdkSelectModelInput {
	provider: string;
	modelId: string;
	scope: SdkPreferenceSelectionScope;
	/** Keep durable global profile ownership and shared Settings/registry roles while recording a session-local default. */
	preserveGlobalProfile?: boolean;
}
export interface SdkSelectProfileInput {
	name: string;
	scope: SdkPreferenceSelectionScope;
}
export interface SdkWriteConfigInput {
	scope: SdkPreferenceConfigScope;
	patch: Record<string, unknown>;
}

export interface SdkPreferenceOutcome {
	scope: SdkPreferenceConfigScope;
	/** Includes canonical profile-ownership commits caused by a session model pick. */
	durability: "session" | "persisted" | "unknown";
	applied: boolean;
	/** Settings publication is not a claim that every engine consumer has reloaded. */
	application: "session" | "settings" | "next-session" | "committed-unapplied" | "recovery-required";
	committedVersion?: number;
	recovery?: DefaultModelSelectionRecovery;
	failure?: { code: "preference_failed"; message: string };
}
export interface SdkSetRoleModelResult extends SdkPreferenceOutcome, SdkRoleModelPreferences {
	role: SessionAgentModelRole;
}
export interface SdkSelectModelResult extends SdkPreferenceOutcome {
	provider: string;
	modelId: string;
}
export interface SdkSelectProfileResult extends SdkPreferenceOutcome {
	profileId: string;
}
export interface SdkWriteConfigResult extends SdkPreferenceOutcome {
	paths: SettingPath[];
	/** Empty if the requesting identity retired after durable commitment. No raw values are returned. */
	settings: SettingCatalogItem[];
}
export interface SdkWriteModelDefaultsResult extends SdkPreferenceOutcome {
	paths: SettingPath[];
	defaults?: SdkModelDefaultsSnapshot;
}
export type SdkPreferenceResult =
	| SdkRoleModelPreferences
	| SdkSetRoleModelResult
	| SdkSelectModelResult
	| SdkSelectProfileResult
	| SdkWriteConfigResult
	| SdkWriteModelDefaultsResult;

export class SdkPreferenceError extends Error {
	constructor(
		readonly code:
			| "invalid_input"
			| "secret_field_forbidden"
			| "stale_preferences"
			| "preference_busy"
			| "persistence_unavailable"
			| "preference_failed",
		message: string,
	) {
		super(message);
		this.name = "SdkPreferenceError";
	}
}

const ROLES: readonly SessionAgentModelRole[] = ["executor", "planner", "critic", "architect"];
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SECRET_VALUE =
	/(?:-----BEGIN (?:[A-Z ]*PRIVATE KEY|OPENSSH)|\bBearer\s+\S+|\b(?:sk|ghp|github_pat)[-_][A-Za-z0-9_-]{16,}|https?:\/\/[^\s/]+:[^\s/]+@)/i;

function invalid(): never {
	throw new SdkPreferenceError("invalid_input", "Invalid preference control input.");
}

/** Snapshot only JSON data, rejecting accessors, prototypes, cycles and credentials before admission. */
function snapshot(value: unknown, depth = 0): unknown {
	if (depth > 16) return invalid();
	if (value === null || typeof value === "boolean") return value;
	if (typeof value === "number") return Number.isFinite(value) ? value : invalid();
	if (typeof value === "string") {
		if (SECRET_VALUE.test(value))
			throw new SdkPreferenceError(
				"secret_field_forbidden",
				"Secret values are not accepted by preference controls.",
			);
		return value;
	}
	if (!value || typeof value !== "object") return invalid();
	if (Object.getOwnPropertySymbols(value).length > 0) return invalid();
	if (Array.isArray(value)) {
		if (value.length > 4096 || Object.keys(value).length !== value.length) return invalid();
		return Array.from({ length: value.length }, (_, index) => {
			const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
			if (!descriptor || !("value" in descriptor)) return invalid();
			return snapshot(descriptor.value, depth + 1);
		});
	}
	if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return invalid();
	const result: Record<string, unknown> = {};
	const keys = Object.getOwnPropertyNames(value);
	if (keys.length > 4096) return invalid();
	for (const key of keys) {
		if (key.split(".").some(part => UNSAFE_KEYS.has(part))) return invalid();
		if (isSecretConfigKey(key))
			throw new SdkPreferenceError(
				"secret_field_forbidden",
				"Secret fields are not accepted by preference controls.",
			);
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (!descriptor?.enumerable || !("value" in descriptor)) return invalid();
		result[key] = snapshot(descriptor.value, depth + 1);
	}
	return result;
}

function record(value: unknown): Record<string, unknown> {
	const result = snapshot(value);
	if (!result || typeof result !== "object" || Array.isArray(result)) return invalid();
	return result as Record<string, unknown>;
}

function exactKeys(input: Record<string, unknown>, keys: readonly string[]): void {
	if (Object.keys(input).length !== keys.length || keys.some(key => !Object.hasOwn(input, key))) invalid();
}

function selectionScope(scope: unknown): SdkPreferenceSelectionScope {
	return scope === "session" || scope === "global" ? scope : invalid();
}

function identity(value: unknown): string {
	return typeof value === "string" && value.length > 0 && value.length <= 4096 ? value : invalid();
}

function roleName(value: unknown): string {
	const role = identity(value);
	if (role.length > 64 || !/^[a-z][a-z0-9_.-]*$/.test(role) || role in Object.prototype) invalid();
	return role;
}

function splitModelSelector(value: string, models: readonly Model[]): { model: Model; base: string } {
	const colon = value.lastIndexOf(":");
	const direct = models.some(candidate => `${candidate.provider}/${candidate.id}` === value);
	const thinking = colon > 0 && !direct ? parseThinkingLevel(value.slice(colon + 1)) : undefined;
	const base = thinking ? value.slice(0, colon) : value;
	const model = models.find(candidate => `${candidate.provider}/${candidate.id}` === base);
	if (!model || (thinking !== undefined && !getSelectableThinkingLevels(model).includes(thinking))) invalid();
	return { model, base };
}

interface SessionConfigOverride {
	revision: symbol;
	previous: { present: boolean; value: SettingValue<SettingPath> | undefined };
}

// A recreated service inherits the baseline only while the prior SDK write is still owned.
const sessionConfigOverrides = new WeakMap<Settings, Map<SettingPath, SessionConfigOverride>>();

/** SDK-owned behavior. Construct only with the trusted live AgentSession, never caller ownership claims. */
export class SdkPreferenceControls {
	readonly #session: AgentSession;
	readonly #settings: Settings;
	readonly #registry: ModelRegistry;
	readonly #manager: SessionManager;
	readonly #sessionId: string;
	readonly #sessionFile: string | undefined;
	readonly #cwd: string;
	readonly #managerId: string;
	readonly #identityGeneration: number;
	readonly #lifecycleGeneration: number;
	readonly #cleanups: Array<() => void> = [];
	readonly #configOverrides = new Map<SettingPath, SessionConfigOverride>();
	#disposed = false;
	#inFlight = false;

	constructor(session: AgentSession) {
		this.#session = session;
		this.#settings = session.settings;
		this.#registry = session.modelRegistry;
		this.#manager = session.sessionManager;
		this.#sessionId = session.sessionId;
		this.#sessionFile = session.sessionFile;
		this.#cwd = session.sessionManager.getCwd();
		this.#managerId = session.sessionManager.getSessionId();
		this.#identityGeneration = session.sessionManager.getSessionIdentityGeneration();
		this.#lifecycleGeneration = session.sessionLifecycle.generation;
		const observe = (): void => {
			if (!this.#sameIdentity()) this.dispose();
		};
		this.#cleanups.push(session.subscribeSessionIdentityChanges(observe));
		this.#cleanups.push(session.registerToolSessionTransitionCleanup(() => this.dispose()));
		this.#cleanups.push(session.registerToolSessionCleanup(() => this.dispose()));
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		for (const cleanup of this.#cleanups.splice(0)) cleanup();
		const shared = sessionConfigOverrides.get(this.#settings);
		for (const [settingPath, owned] of this.#configOverrides) {
			if (shared?.get(settingPath) !== owned) continue;
			shared.delete(settingPath);
			if (this.#settings.getOverrideRevision(settingPath) !== owned.revision) continue;
			if (owned.previous.present)
				this.#settings.override(settingPath, owned.previous.value as SettingValue<SettingPath>);
			else this.#settings.clearOverride(settingPath);
		}
		this.#configOverrides.clear();
	}

	#overrideConfig(settingPath: SettingPath, value: SettingValue<SettingPath>): void {
		let shared = sessionConfigOverrides.get(this.#settings);
		if (!shared) {
			shared = new Map();
			sessionConfigOverrides.set(this.#settings, shared);
		}
		const prior = shared.get(settingPath);
		const owned: SessionConfigOverride = {
			revision: Symbol(),
			previous:
				prior && this.#settings.getOverrideRevision(settingPath) === prior.revision
					? prior.previous
					: {
							present: this.#settings.hasOverride(settingPath),
							value: structuredClone(this.#settings.getOverride(settingPath)),
						},
		};
		// Register before publication: settings listeners may synchronously retire or replace this service.
		shared.set(settingPath, owned);
		this.#configOverrides.set(settingPath, owned);
		this.#settings.override(settingPath, value, owned.revision);
	}

	#sameIdentity(): boolean {
		const session = this.#session;
		const lifecycle = session.sessionLifecycle;
		return (
			!this.#disposed &&
			!lifecycle.disposed &&
			lifecycle.generation === this.#lifecycleGeneration &&
			session.settings === this.#settings &&
			session.modelRegistry === this.#registry &&
			session.sessionManager === this.#manager &&
			session.sessionId === this.#sessionId &&
			session.sessionFile === this.#sessionFile &&
			this.#manager.getCwd() === this.#cwd &&
			this.#manager.getSessionId() === this.#managerId &&
			this.#manager.getSessionIdentityGeneration() === this.#identityGeneration
		);
	}

	#assertIdentity(): void {
		if (!this.#sameIdentity()) {
			this.dispose();
			throw new SdkPreferenceError("stale_preferences", "The preference session identity has retired.");
		}
		if (this.#session.sessionLifecycle.transitioning)
			throw new SdkPreferenceError("preference_busy", "Preferences are unavailable during a session transition.");
	}

	#assertRevision(revision: number): void {
		this.#assertIdentity();
		if (this.#session.getUserModelSelectionRevision() !== revision)
			throw new SdkPreferenceError("preference_busy", "A newer model selection superseded the request.");
	}

	/**
	 * Canonical read-only profile presentation. Availability is the managed
	 * `models.profiles.list` decision (providers authenticated directly, through an alternative or a
	 * configured proxy, and mapped models resolvable) with two differences. A credential counts when
	 * a usable one exists for the provider's address: the read resolves no key, refreshes no OAuth
	 * token and records no session credential choice, so it never changes which credential a later
	 * request uses. And a credential state that could not be read lists as unavailable, where the
	 * managed list leaves the field out. The read never refreshes the registry's catalogs either.
	 * Like every catalog read, it does re-read the keys that settings take from environment
	 * variables (`apiKeyEnv`).
	 */
	async readProfiles(): Promise<SdkProfileCatalogEntry[]> {
		this.#assertIdentity();
		const definitions = this.#registry.getModelProfiles();
		const catalog = projectModelProfileCatalog(definitions, this.#registry.getError());
		const context: ModelProfileAvailabilityContext = {
			registry: this.#registry,
			settings: this.#settings,
			resolutionSettings: this.#settings,
			credentialSessionId: this.#session.credentialSessionId,
			credentials: createPassiveModelProfileCredentials(this.#registry),
		};
		const authentication = await collectModelProfileAuthentication(context, definitions);
		const result = await Promise.all(
			catalog.map(async profile => {
				const definition = definitions.get(profile.id)!;
				return {
					...profile,
					// A credential state that could not be read lists as unavailable here.
					available: (await isModelProfileSelectable(context, definition, authentication)) ?? false,
					roles: (["default", "image", ...ROLES] as const).map(role => {
						const model = definition.modelMapping[role];
						return { role, model: Array.isArray(model) ? (model[0] ?? null) : (model ?? null) };
					}),
				};
			}),
		);
		this.#assertIdentity();
		return result;
	}

	#requirePersistence(): void {
		if (!this.#settings.canPersistDurableConfig() || !this.#settings.canWriteDurableConfig())
			throw new SdkPreferenceError("persistence_unavailable", "Durable preference storage is unavailable.");
	}

	async #mutate<T>(body: () => Promise<T>): Promise<T> {
		this.#assertIdentity();
		if (this.#inFlight)
			throw new SdkPreferenceError("preference_busy", "A preference operation is already in progress.");
		this.#inFlight = true;
		try {
			return await body();
		} catch (error) {
			if (error instanceof SdkPreferenceError) throw error;
			// Persistence/auth/provider errors can contain paths, endpoints and credentials.
			throw new SdkPreferenceError("preference_failed", "The preference operation could not be completed.");
		} finally {
			this.#inFlight = false;
		}
	}

	readRoles(): SdkRoleModelPreferences {
		this.#assertIdentity();
		const overrides = this.#session.getAgentModelOverrides();
		const installed = this.#session.getProfileInstalledOverrideState();
		const resolution = this.#settings.getResolutionSnapshot()["task.agentModelOverrides"];
		const allowedModels = resolveAllowedModelsSync(
			this.#registry,
			this.#settings,
			{ usageOrder: this.#settings.getStorage()?.getModelUsageOrder() },
			this.#session.credentialSessionId,
		);
		return {
			roles: ROLES.map(role => {
				const owned = this.#session.hasSessionAgentModelOverride(role);
				const runtime = this.#settings.getOverride("task.agentModelOverrides")?.[role] !== undefined;
				const configured = overrides[role];
				const resolved = this.#session.resolveRoleModelWithThinking(role, allowedModels);
				return {
					role,
					configured: configured === undefined ? null : structuredClone(configured),
					effective: resolved.model
						? {
								provider: resolved.model.provider,
								modelId: resolved.model.id,
								name: resolved.model.name,
								thinkingLevel: resolved.thinkingLevel ?? null,
							}
						: null,
					source: owned
						? "session"
						: runtime
							? installed.agentModelOverrides.has(role) && !installed.manualAgentModelOverrides.has(role)
								? "profile"
								: "runtime"
							: this.#settings.getGlobal("task.agentModelOverrides")?.[role] !== undefined
								? "global"
								: "default",
					configurationResolution: structuredClone(resolution),
					canClear: owned,
				};
			}),
			defaults: this.#readDefaults(overrides, installed, allowedModels),
		};
	}

	#readDefaults(
		overrides: Readonly<Record<string, ModelSelectorValue>>,
		installed: AgentSessionProfileInstalledOverrideState,
		allowedModels: Model[],
	): SdkModelDefaultsSnapshot {
		const globalModelRoles = this.#settings.getGlobal("modelRoles") ?? {};
		const cycleOrder = [...(this.#settings.getGlobal("cycleOrder") ?? ["default"])];
		const roles: SdkModelRoleDefault[] = [];
		const seen = new Set<string>();
		const add = (role: string, target: SdkModelRoleTarget): void => {
			const key = `${target}\u0000${role}`;
			if (seen.has(key)) return;
			seen.add(key);
			const global = this.#settings.getGlobal(target)?.[role];
			const owned = target === "task.agentModelOverrides" && this.#session.hasSessionAgentModelOverride(role);
			const runtime = this.#settings.getOverride(target)?.[role] !== undefined;
			const profile =
				target === "task.agentModelOverrides"
					? installed.agentModelOverrides.has(role) && !installed.manualAgentModelOverrides.has(role)
					: installed.modelRoles.has(role) && !installed.manualModelRoles.has(role);
			const configured =
				target === "task.agentModelOverrides" ? overrides[role] : this.#session.getEffectiveModelRole(role);
			const resolved = this.#session.resolveRoleModelWithThinking(role, allowedModels);
			roles.push({
				role,
				target,
				global: normalizeModelSelectorValue(global),
				configured: configured === undefined ? null : structuredClone(configured),
				effective: resolved.model
					? {
							provider: resolved.model.provider,
							modelId: resolved.model.id,
							name: resolved.model.name,
							thinkingLevel: resolved.thinkingLevel ?? null,
						}
					: null,
				source: owned
					? "session"
					: runtime
						? profile
							? "profile"
							: "runtime"
						: global !== undefined
							? "global"
							: "default",
			});
		};
		for (const id of GJC_MODEL_ASSIGNMENT_TARGET_IDS) add(id, GJC_MODEL_ASSIGNMENT_TARGETS[id].settingsPath);
		for (const name of new Set([
			...getKnownRoleIds(this.#settings),
			...cycleOrder,
			...Object.keys(globalModelRoles),
		])) {
			if (name in Object.prototype) continue;
			add(name, "modelRoles");
		}
		return {
			roles,
			cycleOrder,
			compactionThreshold: this.#settings.getGlobal("compaction.thresholdTokens") ?? -1,
		};
	}

	async #availableModel(provider: string, modelId: string, revision: number): Promise<Model> {
		const available = await this.#session.getAvailableModels();
		this.#assertRevision(revision);
		const model = available.find(candidate => candidate.provider === provider && candidate.id === modelId);
		if (!model) return invalid();
		return model;
	}

	async setRole(input: SdkSetRoleModelInput): Promise<SdkSetRoleModelResult> {
		const value = record(input);
		exactKeys(value, ["role", "modelId"]);
		if (!ROLES.some(role => role === value.role) || (value.modelId !== null && typeof value.modelId !== "string"))
			invalid();
		const role = value.role as SessionAgentModelRole;
		const modelId = value.modelId;
		return this.#mutate(async () => {
			const revision = this.#session.getUserModelSelectionRevision();
			let model: Model | null = null;
			if (modelId !== null) {
				const qualified = identity(modelId);
				const separator = qualified.indexOf("/");
				if (separator < 1 || separator === qualified.length - 1) invalid();
				model = await this.#availableModel(qualified.slice(0, separator), qualified.slice(separator + 1), revision);
			}
			// This canonical method owns its own admission; never nest it in another lease.
			await this.#session.setSessionAgentModelSelection(role, model);
			this.#assertIdentity();
			return {
				role,
				scope: "session",
				durability: "session",
				applied: true,
				application: "session",
				...this.readRoles(),
			};
		});
	}

	async selectModel(input: SdkSelectModelInput): Promise<SdkSelectModelResult> {
		const value = record(input);
		for (const key of Object.keys(value)) {
			if (key !== "provider" && key !== "modelId" && key !== "scope" && key !== "preserveGlobalProfile") invalid();
		}
		const provider = identity(value.provider);
		const modelId = identity(value.modelId);
		const scope = selectionScope(value.scope);
		const rawPreserveGlobalProfile = value.preserveGlobalProfile;
		if (rawPreserveGlobalProfile !== undefined && typeof rawPreserveGlobalProfile !== "boolean") invalid();
		if (rawPreserveGlobalProfile !== undefined && scope === "global") invalid();
		const preserveGlobalProfile = rawPreserveGlobalProfile === true;
		return this.#mutate(async () => {
			if (scope === "global") this.#requirePersistence();
			const revision = this.#session.getUserModelSelectionRevision();
			const before = readDurableModelProfileOwnership(this.#settings);
			const model = await this.#availableModel(provider, modelId, revision);
			try {
				if (scope === "global") {
					await this.#session.setDefaultModelSelection(model, undefined, {
						scope: "global",
						onBeforeMutation: () => this.#assertIdentity(),
					});
				} else {
					await this.#session.withSdkControlMutation(async () => {
						this.#assertRevision(revision);
						await this.#session.setModelTemporary(model, undefined, {
							persistAsSessionDefault: true,
							cause: "user-selection",
							...(preserveGlobalProfile ? { preserveGlobalProfile: true } : {}),
							shouldMutate: () => {
								this.#assertRevision(revision);
								return true;
							},
						});
					});
				}
			} catch (error) {
				const committed = this.#selectionFailure(error, scope);
				if (committed) return { provider, modelId, ...committed };
				throw error;
			}
			const after = readDurableModelProfileOwnership(this.#settings);
			const durableSelection = scope === "global" || !preserveGlobalProfile;
			const persisted =
				scope === "global" ||
				(!preserveGlobalProfile && this.#settings.canPersistDurableConfig() && after.version !== before.version);
			const applied =
				this.#sameIdentity() && this.#session.model?.provider === provider && this.#session.model.id === modelId;
			return {
				provider,
				modelId,
				scope,
				durability: persisted ? "persisted" : "session",
				applied,
				application: applied ? "session" : "committed-unapplied",
				...(durableSelection && after.version !== before.version ? { committedVersion: after.version } : {}),
			};
		});
	}

	#selectionFailure(error: unknown, scope: SdkPreferenceSelectionScope): SdkPreferenceOutcome | undefined {
		// Retained atomic recovery state means the exchange may have published even
		// though the canonical transaction never received its ownership receipt.
		if (error instanceof AtomicYamlReplaceError && error.preserveTempPath)
			return {
				scope,
				durability: "unknown",
				applied: false,
				application: "recovery-required",
				failure: { code: "preference_failed", message: "The preference write outcome could not be confirmed." },
			};
		if (error instanceof ModelProfileApplyCommittedError)
			return {
				scope,
				durability:
					error.committedVersion !== undefined && this.#settings.canPersistDurableConfig()
						? "persisted"
						: "session",
				applied: false,
				application: "committed-unapplied",
				...(error.committedVersion !== undefined ? { committedVersion: error.committedVersion } : {}),
			};
		if (error instanceof DefaultModelSelectionRecoveryError)
			return {
				scope,
				durability: "unknown",
				applied: false,
				application: "recovery-required",
				recovery: structuredClone(error.recovery),
			};
		return undefined;
	}

	async selectProfile(
		input: SdkSelectProfileInput,
		options?: { recordSessionScoped?: boolean; projectSourcedDefault?: boolean },
	): Promise<SdkSelectProfileResult> {
		const value = record(input);
		exactKeys(value, ["name", "scope"]);
		const name = identity(value.name);
		const scope = selectionScope(value.scope);
		return this.#mutate(async () => {
			if (scope === "global") this.#requirePersistence();
			let canonical: string;
			try {
				canonical = validateModelProfileName(name, this.#registry.getModelProfiles(), this.#registry.getError());
			} catch {
				return invalid();
			}
			const revision = this.#session.getUserModelSelectionRevision();
			const profile = this.#registry.getModelProfiles().get(canonical);
			const index = createRegistrySelectorIndex(this.#registry.getAll());
			const missing = Object.values(profile?.modelMapping ?? {}).some(selectors =>
				normalizeModelSelectorValue(selectors).some(
					selector => selector.includes("/") && !registrySelectorResolvesToModel(selector, index),
				),
			);
			if (missing) {
				await this.#registry.refresh("online", this.#session.credentialSessionId);
				this.#assertRevision(revision);
			}
			try {
				// The native transaction reserves intent synchronously and owns credentials, CAS and lifecycle fencing.
				const result = await this.#session.setDefaultModelProfileForControl(canonical, {
					persistDefault: scope === "global",
					...(options?.recordSessionScoped === undefined
						? {}
						: { recordSessionScoped: options.recordSessionScoped }),
					...(options?.projectSourcedDefault ? { projectSourcedDefault: true } : {}),
					onBeforeActivation: () => this.#assertIdentity(),
				});
				const applied = this.#sameIdentity() && this.#session.getActiveModelProfile() === result.id;
				return {
					profileId: result.id,
					scope,
					durability: scope === "global" ? "persisted" : "session",
					applied,
					application: applied ? "session" : "committed-unapplied",
				};
			} catch (error) {
				const committed = this.#selectionFailure(error, scope);
				if (committed) return { profileId: canonical, ...committed };
				throw error;
			}
		});
	}

	async patchConfig(input: SdkWriteConfigInput): Promise<SdkWriteConfigResult> {
		const value = record(input);
		exactKeys(value, ["scope", "patch"]);
		const scope = value.scope === "project" ? "project" : selectionScope(value.scope);
		const patch = record(value.patch);
		const paths = Object.keys(patch) as SettingPath[];
		if (paths.length === 0 || validateSettingPatch(patch).length > 0) invalid();
		const resolutions = this.#settings.getResolutionSnapshot();
		for (const settingPath of paths) {
			// Selector/profile edits must go through their canonical ownership transactions, never generic config.
			if (
				!Object.hasOwn(SETTINGS_SCHEMA, settingPath) ||
				settingPath === "modelRoles" ||
				settingPath === "task.agentModelOverrides" ||
				settingPath.startsWith("modelProfile.") ||
				settingPath.startsWith("notifications.") ||
				getUi(settingPath)?.editing === "notification-atomic"
			)
				invalid();
			const layer = scope === "session" ? "runtime" : scope;
			if (!resolutions[settingPath].allowedLayers.includes(layer)) invalid();
		}
		return this.#mutate(async () => {
			if (scope !== "session") this.#requirePersistence();
			return this.#session.withSdkControlMutation(async () => {
				this.#assertIdentity();
				const patches: SettingsAtomicPatch[] = paths.map(settingPath => ({
					path: settingPath,
					op: "set",
					value: patch[settingPath],
				}));
				if (scope === "project") {
					const projectPath = await this.#projectConfigPath();
					try {
						const receipt = await applyAtomicYamlPatchesWithCurrent(projectPath, async () => {
							// The atomic writer owns parent creation. Revalidate after its
							// queue/lock admission, before authorizing any configuration write.
							await this.#projectConfigPath();
							this.#assertIdentity();
							return patches satisfies readonly AtomicYamlPatch[];
						});
						receipt.discard();
					} catch (error) {
						if (error instanceof SdkPreferenceError) throw error;
						// A rejected writer may have renamed before a later durability/publication failure.
						return this.#writeFailure(scope, paths);
					}
					invalidate(projectPath);
					invalidate(path.dirname(projectPath));
					return {
						scope,
						durability: "persisted",
						applied: false,
						application: "next-session",
						paths,
						settings: this.#catalog(paths),
					};
				}
				if (scope === "global") {
					try {
						const receipt = await this.#settings.commitAtomicBatchWithCurrent(() => {
							this.#assertIdentity();
							return patches;
						});
						receipt.discard();
					} catch (error) {
						if (error instanceof SdkPreferenceError) throw error;
						return this.#writeFailure(scope, paths);
					}
				} else {
					let started = false;
					try {
						for (const settingPath of paths) {
							this.#assertIdentity();
							started = true;
							this.#overrideConfig(settingPath, patch[settingPath] as SettingValue<SettingPath>);
						}
					} catch (error) {
						if (!started) throw error;
						return this.#writeFailure(scope, paths);
					}
				}
				const applied =
					this.#sameIdentity() &&
					paths.every(settingPath =>
						util.isDeepStrictEqual(
							scope === "global"
								? this.#settings.getGlobal(settingPath)
								: this.#settings.getOverride(settingPath),
							patch[settingPath],
						),
					);
				return {
					scope,
					durability: scope === "global" ? "persisted" : "session",
					applied,
					application: applied ? "settings" : "committed-unapplied",
					paths,
					settings: this.#catalog(paths),
				};
			});
		});
	}

	async writeModelDefaults(input: SdkWriteModelDefaultsInput): Promise<SdkWriteModelDefaultsResult> {
		const value = record(input);
		for (const key of Object.keys(value)) {
			if (key !== "roles" && key !== "cycleOrder" && key !== "compactionThreshold") invalid();
		}
		const roleWrites: SdkModelRoleDefaultWrite[] = [];
		const rawRoleWrites = value.roles;
		if (rawRoleWrites !== undefined) {
			if (!Array.isArray(rawRoleWrites) || rawRoleWrites.length === 0) invalid();
			const seen = new Set<string>();
			for (const entry of rawRoleWrites) {
				const write = record(entry);
				exactKeys(write, ["target", "role", "chain"]);
				const target: SdkModelRoleTarget =
					write.target === "modelRoles" || write.target === "task.agentModelOverrides" ? write.target : invalid();
				const role = roleName(write.role);
				if (target === "task.agentModelOverrides" && !ROLES.some(candidate => candidate === role)) invalid();
				const key = `${target}\u0000${role}`;
				if (seen.has(key)) invalid();
				seen.add(key);
				let chain: string[] | null;
				const rawChain = write.chain;
				if (rawChain === null) chain = null;
				else {
					if (!Array.isArray(rawChain) || rawChain.length === 0) invalid();
					chain = rawChain.map(selector => identity(selector));
				}
				roleWrites.push({ target, role, chain });
			}
		}
		let cycleOrder: string[] | undefined;
		const rawCycleOrder = value.cycleOrder;
		if (rawCycleOrder !== undefined) {
			if (!Array.isArray(rawCycleOrder)) invalid();
			cycleOrder = rawCycleOrder.map(role => roleName(role));
			const seen = new Set<string>();
			for (const role of cycleOrder) {
				if (role === "image" || seen.has(role)) invalid();
				seen.add(role);
			}
		}
		let compactionThreshold: number | undefined;
		if (value.compactionThreshold !== undefined) {
			if (
				typeof value.compactionThreshold !== "number" ||
				!Number.isInteger(value.compactionThreshold) ||
				value.compactionThreshold < -1
			)
				invalid();
			compactionThreshold = value.compactionThreshold;
		}
		if (roleWrites.length === 0 && cycleOrder === undefined && compactionThreshold === undefined) invalid();
		return this.#mutate(async () => {
			this.#requirePersistence();
			const revision = this.#session.getUserModelSelectionRevision();
			const available = await this.#session.getAvailableModels();
			this.#assertRevision(revision);
			const knownRoles = cycleOrder === undefined ? undefined : new Set(getKnownRoleIds(this.#settings));
			for (const write of roleWrites) {
				if (write.chain === null) continue;
				const models = available.filter(model =>
					write.role === "image" ? isImageRoleCapableModel(model) : !model.output || model.output.includes("text"),
				);
				const seen = new Set<string>();
				for (const selector of write.chain) {
					const { base } = splitModelSelector(selector, models);
					if (seen.has(base)) invalid();
					seen.add(base);
				}
				if (cycleOrder !== undefined && write.target === "modelRoles") knownRoles!.add(write.role);
			}
			if (cycleOrder !== undefined) {
				for (const role of cycleOrder) if (!knownRoles!.has(role)) invalid();
			}
			const paths: SettingPath[] = [];
			for (const write of roleWrites) {
				if (!paths.includes(write.target)) paths.push(write.target);
			}
			if (cycleOrder !== undefined) paths.push("cycleOrder");
			if (compactionThreshold !== undefined) paths.push("compaction.thresholdTokens");
			return this.#session.withSdkControlMutation(async () => {
				this.#assertIdentity();
				try {
					const receipt = await this.#settings.commitAtomicBatchWithCurrent(current => {
						this.#assertIdentity();
						const patches: SettingsAtomicPatch[] = [];
						for (const target of ["modelRoles", "task.agentModelOverrides"] as const) {
							const writes = roleWrites.filter(write => write.target === target);
							if (writes.length === 0) continue;
							const raw =
								target === "modelRoles"
									? current.modelRoles
									: (current.task as Record<string, unknown> | undefined)?.agentModelOverrides;
							if (raw !== undefined && (!raw || typeof raw !== "object" || Array.isArray(raw))) invalid();
							const next: Record<string, ModelSelectorValue> = {
								...(raw as Record<string, ModelSelectorValue> | undefined),
							};
							for (const write of writes) {
								if (write.chain === null) delete next[write.role];
								else next[write.role] = write.chain.length === 1 ? write.chain[0]! : [...write.chain];
							}
							patches.push({ path: target, op: "set", value: next });
						}
						if (cycleOrder !== undefined) patches.push({ path: "cycleOrder", op: "set", value: [...cycleOrder] });
						if (compactionThreshold !== undefined)
							patches.push({
								path: "compaction.thresholdTokens",
								op: "set",
								value: compactionThreshold,
							});
						const roleWritePatch = buildDurableModelProfileRoleWritePatch(
							current,
							roleWrites.map(write => [write.target, write.role] as const),
						);
						if (roleWritePatch) patches.push(roleWritePatch);
						return patches;
					});
					receipt.discard();
				} catch (error) {
					if (error instanceof SdkPreferenceError) throw error;
					return this.#modelDefaultsWriteFailure(paths);
				}
				const applied =
					this.#sameIdentity() &&
					roleWrites.every(write => {
						const current = this.#settings.getGlobal(write.target)?.[write.role];
						if (write.chain === null) return current === undefined;
						const expected: ModelSelectorValue = write.chain.length === 1 ? write.chain[0]! : write.chain;
						return util.isDeepStrictEqual(current, expected);
					}) &&
					(cycleOrder === undefined ||
						util.isDeepStrictEqual(this.#settings.getGlobal("cycleOrder"), cycleOrder)) &&
					(compactionThreshold === undefined ||
						this.#settings.getGlobal("compaction.thresholdTokens") === compactionThreshold);
				return {
					scope: "global",
					durability: "persisted",
					applied,
					application: applied ? "settings" : "committed-unapplied",
					paths,
					...(this.#sameIdentity() ? { defaults: this.readRoles().defaults } : {}),
				};
			});
		});
	}

	#modelDefaultsWriteFailure(paths: SettingPath[]): SdkWriteModelDefaultsResult {
		return {
			scope: "global",
			durability: "unknown",
			applied: false,
			application: "recovery-required",
			paths,
			failure: { code: "preference_failed", message: "The preference write outcome could not be confirmed." },
		};
	}

	#writeFailure(scope: SdkPreferenceConfigScope, paths: SettingPath[]): SdkWriteConfigResult {
		return {
			scope,
			durability: scope === "session" ? "session" : "unknown",
			applied: false,
			application: "recovery-required",
			paths,
			settings: this.#catalog(paths),
			failure: { code: "preference_failed", message: "The preference write outcome could not be confirmed." },
		};
	}

	#catalog(paths: readonly SettingPath[]): SettingCatalogItem[] {
		return this.#sameIdentity()
			? getSettingsCatalog(this.#settings).items.filter(item => paths.includes(item.path))
			: [];
	}

	async #projectConfigPath(): Promise<string> {
		const directory = path.join(this.#cwd, ".gjc");
		// The canonical atomic YAML writer creates an absent parent. Validation
		// remains read-only and must reject unsafe existing entries before admission.
		let canonicalDirectory: string;
		try {
			if (!(await fs.lstat(directory)).isDirectory()) invalid();
			canonicalDirectory = await fs.realpath(directory);
		} catch (error) {
			if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") throw error;
			canonicalDirectory = path.join(await fs.realpath(this.#cwd), ".gjc");
		}
		// Project scope must not escape through a directory/file symlink into user configuration.
		const configPath = path.join(directory, "config.yml");
		try {
			if ((await fs.lstat(configPath)).isSymbolicLink()) invalid();
		} catch (error) {
			if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") throw error;
		}
		const globalPath = this.#settings.getGlobalConfigPath();
		if (
			globalPath &&
			path.join(canonicalDirectory, "config.yml") ===
				path.join(await fs.realpath(path.dirname(globalPath)), path.basename(globalPath))
		)
			invalid();
		this.#assertIdentity();
		return configPath;
	}

	/** Closed dispatch seam for ctx.sdkControl; unknown operations/fields never pass through. */
	async handle(operation: SdkPreferenceOperation, input: Record<string, unknown>): Promise<SdkPreferenceResult> {
		switch (operation) {
			case "model.roles.get":
				exactKeys(record(input), []);
				return this.readRoles();
			case "model.role.set":
				return this.setRole(input as unknown as SdkSetRoleModelInput);
			case "model.defaults.write":
				return this.writeModelDefaults(input as unknown as SdkWriteModelDefaultsInput);
			case "model.select":
				return this.selectModel(input as unknown as SdkSelectModelInput);
			case "model.profile.select":
				return this.selectProfile(input as unknown as SdkSelectProfileInput);
			case "config.write":
				return this.patchConfig(input as unknown as SdkWriteConfigInput);
			default:
				return invalid();
		}
	}
}

export function createSdkPreferenceControls(session: AgentSession): SdkPreferenceControls {
	return new SdkPreferenceControls(session);
}
