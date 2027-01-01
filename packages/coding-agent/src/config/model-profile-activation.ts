import * as util from "node:util";
import { ThinkingLevel } from "@gajae-code/agent-core";
import { type Api, isImageOnlyModel, type Model } from "@gajae-code/ai/core";
import { logger } from "@gajae-code/utils";
import type {
	AgentSession,
	AgentSessionProfileInstalledOverrideState,
	DefaultFallbackRuntimeState,
	PreparedProfileModelSelection,
	SessionAgentModelOverrideState,
} from "../session/agent-session";
import { clampExplicitThinkingLevelForModel, formatClampedModelSelector } from "../thinking";
import { getFinalSlashSegmentAliasKey } from "./model-equivalence";
import { resolveModelProfileName, validateModelProfileName } from "./model-profile-contract";
import { unknownProfileProviders } from "./model-profile-prerequisites";
import {
	aggregateModelProfileRequiredProviders,
	deriveModelProfileMappedProviders,
	formatModelProfileDisplayLabel,
	type ModelProfileDefinition,
	PROXY_ROUTABLE_PROVIDER_IDS,
	type ResolvedProfileBinding,
	resolveProfileBindings,
} from "./model-profiles";

export { resolveModelProfileName } from "./model-profile-contract";

/** A profile applied as the effective default from the project layer is project-sourced. */
export function isProjectSourcedModelProfileDefault(
	settings: Pick<Settings, "get" | "getGlobal"> & Partial<Pick<Settings, "getResolutionSnapshot">>,
	profileName: string | undefined,
	profiles: ReadonlyMap<string, unknown> = new Map(),
): boolean {
	if (profileName === undefined) return false;
	const effectiveDefault = settings.get("modelProfile.default");
	if (effectiveDefault === undefined) return false;
	const resolvedProfile = resolveModelProfileName(profileName, profiles);
	const matches = (candidate: string | undefined) =>
		candidate !== undefined && resolveModelProfileName(candidate, profiles) === resolvedProfile;
	if (!matches(effectiveDefault)) return false;
	const resolution = settings.getResolutionSnapshot?.()["modelProfile.default"];
	if (resolution) return resolution.origin === "project" && resolution.layers.includes("project");
	return !matches(settings.getGlobal("modelProfile.default"));
}

import { modelProfileMaterializationTranscriptIdentity } from "./model-profile-materialization-evidence";
import {
	attachModelProfileActivationReceipt,
	buildDurableModelProfileRoleWritePatch,
	type ConfiguredModelChainEntryLike,
	commitDurableModelProfileOwnershipWithResult,
	createModelProfileActivationReceiptDigest,
	createModelProfileMaterializationReceiptDigest,
	type DurableModelProfileOwnership,
	ModelProfileApplyCommittedError,
	ModelProfileOwnershipConflictError,
	type ModelProfileRoleWriteSettingsPath,
	modelProfileRoleWriteKey,
	readConfiguredModelChainEntryId,
	readDurableModelProfileOwnership,
	readDurableModelProfileOwnershipFromRaw,
	readDurableModelProfileRoleWrites,
	readDurableModelProfileRoleWritesFromRaw,
	readSettingsConfigFingerprint,
	readSettingsDurableWriteConfigFingerprint,
	readSettingsDurableWriteEpoch,
	withModelProfileMaterializationReceiptDigest,
} from "./model-profile-ownership";
import {
	canonicalizeSessionModelProfileState,
	type ModelProfileSessionStatePatch,
	type SessionModelProfileState,
} from "./model-profile-session-state";
import {
	createRegistrySelectorIndex,
	GJC_MODEL_ASSIGNMENT_TARGETS,
	type GjcModelAssignmentTargetId,
	isAuthenticated,
	kNoAuth,
	type ModelRegistry,
	registrySelectorResolvesToModel,
} from "./model-registry";
import {
	formatModelSelectorValue,
	formatModelString,
	parseModelString,
	resolveAllowedModels,
	resolveConfiguredModelPatterns,
	resolveModelChainWithAuth,
	resolveModelRoleValue,
	splitSelectorThinkingSuffix,
} from "./model-resolver";
import { type ModelSelectorValue, normalizeModelSelectorValue } from "./model-selector-value";
import { publishRoleOverrideMap, type Settings, type SettingsAtomicPatch } from "./settings";

type UserCanonicalVariantSelection = {
	revision: number;
	canonicalVariant: string | undefined;
};

type ModelProfileActivationSession = Pick<
	AgentSession,
	"model" | "thinkingLevel" | "sessionId" | "getConfiguredModelChain" | "setConfiguredModelChain"
> & {
	credentialSessionId?: string;
	sessionManager?: {
		getSessionId?: () => string;
		getSessionFile?: () => string | undefined;
		getBranch?: () => readonly ConfiguredModelChainEntryLike[];
		getModelProfileMaterializationKey?: () => string | undefined;
		getModelProfileMaterializationTranscriptIdentity?: () => string | undefined;
	};
	setModelTemporary?: AgentSession["setModelTemporary"];
	getSessionModelProfileState?: () => SessionModelProfileState | undefined;
	setActiveModelProfile?: (
		name: string | undefined,
		activatedByThisProcess?: boolean,
		projectSourced?: boolean,
	) => void;
	getActiveModelProfile?: () => string | undefined;
	getActivatedModelProfile?: () => string | undefined;
	/** Activated profile authorized to publish role bindings into durable global config. */
	getMaterializableModelProfile?: () => string | undefined;
	/** Record which runtime override keys this activation installed (session-scoped). */
	noteProfileInstalledOverrides?: (
		modelRoles: readonly string[],
		agentModelOverrides: readonly string[],
		preProfileModel: Model<Api> | undefined,
		baseline?: {
			modelRoles: Readonly<Record<string, ModelSelectorValue>>;
			agentModelOverrides: Readonly<Record<string, ModelSelectorValue>>;
		},
		installed?: {
			modelRoles: Readonly<Record<string, ModelSelectorValue>>;
			agentModelOverrides: Readonly<Record<string, ModelSelectorValue>>;
		},
		manual?: { modelRoles: readonly string[]; agentModelOverrides: readonly string[] },
		configuredDefaultChain?: readonly string[],
		ownership?: ProfileInstalledOverrideOwnership,
	) => void;
	/** Drop the recorded profile-installed override keys (e.g. after materialization). */
	clearProfileInstalledOverrides?: () => void;
	/** Current profile-installed override keys, for deriving the activation base. */
	getProfileInstalledOverrideKeys?: () => { modelRoles: readonly string[]; agentModelOverrides: readonly string[] };
	recordActivatedModelProfile?: (profileName: string, sessionScoped?: boolean) => void;
	isSessionScopedModelProfileSelection?: () => boolean;
	setSessionModelRoleAssignments?: (
		assignments: ReadonlyMap<GjcModelAssignmentTargetId, ModelSelectorValue | null>,
	) => boolean;
	/** Profile-installed baselines, preserved when a refreshed profile drops an assignment. */
	getProfileInstalledOverrideState?: () => AgentSessionProfileInstalledOverrideState;
	restoreProfileInstalledOverrideState?: (state: AgentSessionProfileInstalledOverrideState) => void;
	getSessionAgentModelOverrideState?: AgentSession["getSessionAgentModelOverrideState"];
	retireSessionAgentModelOverrides?: AgentSession["retireSessionAgentModelOverrides"];
	restoreSessionAgentModelOverrides?: AgentSession["restoreSessionAgentModelOverrides"];
	getSessionModelRoleOverrideState?: () => ReadonlyMap<string, ModelSelectorValue | null>;
	restoreSessionModelRoleOverrideState?: (state: ReadonlyMap<string, ModelSelectorValue | null>) => void;
	/** Re-apply vendor-separated delegation (task tool + prompt) after the role layer changed. */
	syncEagerDelegation?: () => Promise<void>;
	getSessionDefaultModelSelector?: () => string | undefined;
	recordResumeDefaultModel?: (selector: string | undefined) => void;
	getUserCanonicalVariantSelection?: () => UserCanonicalVariantSelection;
	getUserModelSelectionRevision?: () => number;
	getThinkingLevelMutationRevision?: () => number;
	seedDefaultFallbackResolution?: (activeIndex: number, skips: Array<{ selector: string; reason: string }>) => void;
	getDefaultFallbackRuntimeState?: () => DefaultFallbackRuntimeState;
	restoreDefaultFallbackRuntimeState?: (state: DefaultFallbackRuntimeState) => void;
	restoreModelSelectionForRollback?: AgentSession["restoreModelSelectionForRollback"];
	beginModelSelectionUsage?: AgentSession["beginModelSelectionUsage"];
	recordModelSelectionUsage?: AgentSession["recordModelSelectionUsage"];
	prepareModelSelectionForProfileActivation?: AgentSession["prepareModelSelectionForProfileActivation"];
	commitPreparedProfileModelSelection?: AgentSession["commitPreparedProfileModelSelection"];
	finishPreparedProfileModelSelection?: AgentSession["finishPreparedProfileModelSelection"];
	setThinkingLevel?: AgentSession["setThinkingLevel"];
	dispose?: AgentSession["dispose"];
	sessionLifecycle?: AgentSession["sessionLifecycle"];
	modelRegistry?: Pick<
		ModelRegistry,
		| "getSessionCanonicalVariant"
		| "restoreSessionCanonicalVariant"
		| "clearCanonicalVariant"
		| "getModelProfile"
		| "getAvailable"
		| "lookupAliasExists"
		| "resolveModelByLookupAlias"
		| "authStorage"
		| "isCredentiallessProvider"
	> &
		Partial<Pick<ModelRegistry, "seedCanonicalVariant">>;
	getConfiguredModelChainState?: (role: string) => ConfiguredModelChainState | undefined;
};

type ConfiguredModelChainState = {
	entries: readonly string[];
	origin: string;
	identity?: string;
	explicitHead: boolean;
	preserveGlobalProfile?: true;
};

export type PublishedOverrideSnapshot = {
	override: Readonly<Record<string, ModelSelectorValue>> | undefined;
	revision: symbol;
	previousReplacement: symbol | undefined;
	previousRemovedKeys?: ReadonlySet<string>;
	entryRevisions: ReadonlyMap<string, symbol>;
};

type PublishedModelProfileActivationState = {
	modelRolesPublication: PublishedOverrideSnapshot | undefined;
	agentModelOverridesPublication: PublishedOverrideSnapshot | undefined;
	model: Model<Api> | undefined;
	thinkingLevel: ThinkingLevel | undefined;
	thinkingIntentRevision: number | undefined;
	defaultChainState: ConfiguredModelChainState | undefined;
	defaultFallbackRuntimeState: DefaultFallbackRuntimeState | undefined;
	activeModelProfile: string | undefined;
	activatedModelProfile: string | undefined;
	profileInstalledOverrideState: AgentSessionProfileInstalledOverrideState | undefined;
	sessionDefaultModel: string | undefined;
};

export interface PrepareModelProfileActivationOptions {
	session: ModelProfileActivationSession;
	modelRegistry: Pick<
		ModelRegistry,
		| "getModelProfile"
		| "getModelProfiles"
		| "getAvailableModelProfileNames"
		| "getApiKeyForProvider"
		| "getAll"
		| "resolveCanonicalModel"
		| "getCanonicalVariants"
		| "getCanonicalId"
		| "isSelectorCircuitOpen"
	> &
		Partial<
			Pick<
				ModelRegistry,
				| "getAvailable"
				| "hasUsableAuthForProvider"
				| "isCredentiallessProvider"
				| "isStagedReloadCandidate"
				| "resolveModelByLookupAlias"
				| "lookupAliasExists"
				| "clearCanonicalVariant"
				| "seedCanonicalVariant"
				| "getSessionCanonicalVariant"
				| "restoreSessionCanonicalVariant"
				| "getConfiguredProviderIds"
				| "getConfiguredModelBindings"
				| "isKnownProvider"
			>
		> & {
			getError?: ModelRegistry["getError"];
			authStorage?: ModelRegistry["authStorage"];
		};
	settings: Pick<Settings, "get" | "getGlobal" | "getOverride">;
	/** Live mutation target when `settings` is a validated staged view. */
	settingsForApply?: Settings;
	/** Startup activated a default supplied by a project layer rather than the global config. */
	projectSourcedDefault?: boolean;
	prepareSessionModelSelection?: boolean;
	preserveManualOverrides?: boolean;
	preserveCanonicalVariant?: boolean;
	signal?: AbortSignal;
	profileName: string;
}
export interface ProfileInstalledOverrideOwnership {
	modelRolesOverrideRevision?: symbol;
	agentModelOverridesOverrideRevision?: symbol;
	modelRoleEntryRevisions?: ReadonlyMap<string, symbol>;
	agentModelOverrideEntryRevisions?: ReadonlyMap<string, symbol>;
}

export interface ApplyModelProfileActivationOptions {
	persistDefault?: boolean;
	/** Record this non-durable activation as an explicit session choice, even when it matches the global default. */
	recordSessionScoped?: boolean;
	thinkingLevelOverride?: ThinkingLevel;
	preserveDefaultModelSelection?: boolean;
	preserveLiveModelSelection?: boolean;
	deferRuntimePublication?: boolean;
	signal?: AbortSignal;
	/** Cancels deferred activation if a newer user model selection exists. */
	isCurrent?: () => boolean;
	/** Captured before yielding, or advanced only by an applicable local predecessor receipt. */
	observedOwnership?: DurableModelProfileOwnership;
	/** Recheck request intent under the durable lock, then again before synchronous publication. */
	validateCurrent?: (durableCommitted: boolean) => void;
	/** Snapshot only activation-owned state, before asynchronous finishing can admit unrelated intent. */
	onRuntimePublished?: () => void;
}
export interface PreparedModelProfileActivation {
	profileName: string;
	session: ModelProfileActivationSession & { setModelTemporary: AgentSession["setModelTemporary"] };
	settings: Pick<
		Settings,
		| "clearOverride"
		| "get"
		| "getGlobal"
		| "getOverride"
		| "getOverrideEntryRevisions"
		| "rollbackOverrideReplacement"
		| "getOverrideRevision"
		| "override"
		| "set"
		| "unset"
		| "flush"
		| "flushOrThrow"
		| "commitAtomicBatchWithCurrent"
	>;
	observedOwnership: DurableModelProfileOwnership;
	committedOwnership?: DurableModelProfileOwnership;
	binding: {
		sessionId: string;
		generation: number | undefined;
		userSelectionRevision: number | undefined;
		thinkingRevision?: number;
		settingsIntent: {
			modelRoles: unknown;
			agentOverrides: unknown;
			globalRoles: unknown;
			globalAgentOverrides: unknown;
			globalThinking: unknown;
		};
	};
	previousModel: Model<Api> | undefined;
	previousThinkingLevel: ThinkingLevel | undefined;
	previousAgentModelOverrides: Record<string, ModelSelectorValue>;
	previousModelRoles: Record<string, ModelSelectorValue>;
	previousPersistedModelRoles: Record<string, ModelSelectorValue> | undefined;
	previousPersistedAgentModelOverrides: Record<string, ModelSelectorValue> | undefined;
	previousModelRolesOverride: Record<string, ModelSelectorValue> | undefined;
	previousAgentModelOverridesOverride: Record<string, ModelSelectorValue> | undefined;
	previousModelRolesOverrideRevision: symbol | undefined;
	previousAgentModelOverridesOverrideRevision: symbol | undefined;
	previousModelRoleEntryRevisions: ReadonlyMap<string, symbol>;
	previousAgentModelOverrideEntryRevisions: ReadonlyMap<string, symbol>;
	previousDefaultProfileOverride: string | undefined;
	previousPersistedDefaultProfile: string | undefined;
	baseAgentModelOverrides: Record<string, ModelSelectorValue>;
	baseModelRoles: Record<string, ModelSelectorValue>;
	previousDefaultChain: readonly string[] | undefined;
	previousDefaultChainState: ConfiguredModelChainState | undefined;
	previousSessionModelProfileState: SessionModelProfileState | undefined;
	previousProfileInstalledOverrideState: AgentSessionProfileInstalledOverrideState | undefined;
	previousSessionAgentModelOverrides: SessionAgentModelOverrideState | undefined;
	previousSessionModelRoleOverrides: ReadonlyMap<string, ModelSelectorValue | null> | undefined;
	preserveSessionAgentModelOverrides: boolean;
	retiredSessionAgentModelRevision?: number;
	preparedDefaultModelSelection: PreparedProfileModelSelection | undefined;
	defaultChainPublished: boolean;
	defaultModelPublished: boolean;
	thinkingLevelPublished: boolean;
	/** MRU order slot claimed when the reload publication committed the profile DEFAULT. */
	defaultModelPublishedUsageSequence?: number;
	publishedState: PublishedModelProfileActivationState | undefined;
	previousDefaultFallbackRuntimeState: DefaultFallbackRuntimeState | undefined;
	defaultModel: Model<Api> | undefined;
	defaultThinkingLevel: ThinkingLevel | undefined;
	defaultExplicitThinkingLevel: boolean;
	/** Full configured default fallback chain with resolvable entries clamped. */
	defaultChain: readonly string[];
	/** Index of the authenticated default-chain entry selected for activation. */
	defaultActiveIndex: number | undefined;
	/** Resolution-time skips that occurred before selecting the default entry. */
	defaultResolutionSkips: Array<{ selector: string; reason: string }>;
	modelRoles: Record<string, ModelSelectorValue>;
	agentModelOverrides: Record<string, ModelSelectorValue>;
	manualModelRoleOverrides: ReadonlySet<string>;
	manualAgentModelOverrides: ReadonlySet<string>;
	previousActiveModelProfile: string | undefined;
	previousActivatedModelProfile: string | undefined;
	projectSourcedDefault: boolean;
	/**
	 * The session resume default ("provider/id") captured BEFORE activation —
	 * the model resume would restore prior to this profile. Snapshotted
	 * separately from `previousModel` (the live runtime model, which may be a
	 * transient switch) so a failed-activation rollback restores the correct
	 * resume default without promoting a transient model to it.
	 */
	previousSessionDefaultModel: string | undefined;
	/**
	 * Exact concrete sticky selector ("provider/id") snapshotted from the
	 * registry BEFORE the session sticky canonical variant is invalidated during
	 * prepare. Captured verbatim — never re-derived from the live model — so a
	 * transient live-model switch cannot corrupt the restored sticky. Rollback
	 * restores this exact selector when present; otherwise the sticky is cleared
	 * so a stale provider cannot silently resurrect.
	 */
	previousCanonicalVariant: string | undefined;
	previousUserCanonicalVariantSelection: UserCanonicalVariantSelection | undefined;
	/** Registry used to resolve and restore the session sticky canonical variant. */
	modelRegistry: PrepareModelProfileActivationOptions["modelRegistry"];
}
export interface MaterializationRoleBaseline {
	readonly modelRoles: Readonly<Record<string, ModelSelectorValue>>;
	readonly agentModelOverrides: Readonly<Record<string, ModelSelectorValue>>;
	readonly roleWrites?: Readonly<Record<string, number>>;
	readonly configFingerprint?: string;
	readonly configWriteEpoch?: number;
}

export interface MaterializeModelProfileAssignmentOptions {
	session: Pick<
		ModelProfileActivationSession,
		| "model"
		| "thinkingLevel"
		| "sessionId"
		| "credentialSessionId"
		| "sessionManager"
		| "getConfiguredModelChain"
		| "getConfiguredModelChainState"
		| "setConfiguredModelChain"
		| "setActiveModelProfile"
		| "getActiveModelProfile"
		| "getActivatedModelProfile"
		| "getMaterializableModelProfile"
		| "getProfileInstalledOverrideState"
		| "getDefaultFallbackRuntimeState"
		| "restoreDefaultFallbackRuntimeState"
		| "modelRegistry"
		| "clearProfileInstalledOverrides"
		| "dispose"
		| "sessionLifecycle"
		| "getUserModelSelectionRevision"
	>;
	settings: Pick<
		Settings,
		"clearOverride" | "get" | "getGlobal" | "getOverride" | "override" | "commitAtomicBatchWithCurrent"
	>;
	observedOwnership?: DurableModelProfileOwnership;
	validateCurrent?: (current?: Readonly<Record<string, unknown>>) => void;
	role: GjcModelAssignmentTargetId;
	selector: string;
}

export type MaterializedModelAssignmentValue = ModelSelectorValue | null;

export interface MaterializeModelProfileAssignmentsOptions {
	session: Pick<
		ModelProfileActivationSession,
		| "model"
		| "thinkingLevel"
		| "sessionId"
		| "credentialSessionId"
		| "sessionManager"
		| "getConfiguredModelChain"
		| "getConfiguredModelChainState"
		| "setConfiguredModelChain"
		| "setActiveModelProfile"
		| "getActiveModelProfile"
		| "getActivatedModelProfile"
		| "getMaterializableModelProfile"
		| "getProfileInstalledOverrideState"
		| "getDefaultFallbackRuntimeState"
		| "restoreDefaultFallbackRuntimeState"
		| "modelRegistry"
		| "clearProfileInstalledOverrides"
		| "dispose"
		| "sessionLifecycle"
		| "getUserModelSelectionRevision"
		| "isSessionScopedModelProfileSelection"
		| "setSessionModelRoleAssignments"
		| "syncEagerDelegation"
	>;
	settings: Pick<
		Settings,
		"clearOverride" | "get" | "getGlobal" | "getOverride" | "override" | "commitAtomicBatchWithCurrent"
	>;
	observedOwnership?: DurableModelProfileOwnership;
	validateCurrent?: (current?: Readonly<Record<string, unknown>>) => void;
	assignments:
		| ReadonlyMap<GjcModelAssignmentTargetId, MaterializedModelAssignmentValue>
		| Partial<Record<GjcModelAssignmentTargetId, MaterializedModelAssignmentValue>>;
	clearRoles?: readonly GjcModelAssignmentTargetId[];
}

function isReadonlyAssignmentMap(
	assignments:
		| ReadonlyMap<GjcModelAssignmentTargetId, MaterializedModelAssignmentValue>
		| Partial<Record<GjcModelAssignmentTargetId, MaterializedModelAssignmentValue>>,
): assignments is ReadonlyMap<GjcModelAssignmentTargetId, MaterializedModelAssignmentValue> {
	return typeof (assignments as { entries?: unknown }).entries === "function";
}

function getMaterializedAssignments(
	assignments:
		| ReadonlyMap<GjcModelAssignmentTargetId, MaterializedModelAssignmentValue>
		| Partial<Record<GjcModelAssignmentTargetId, MaterializedModelAssignmentValue>>,
): Array<[GjcModelAssignmentTargetId, MaterializedModelAssignmentValue]> {
	if (isReadonlyAssignmentMap(assignments)) return [...assignments.entries()];
	const assignmentRecord: Partial<Record<GjcModelAssignmentTargetId, MaterializedModelAssignmentValue>> = assignments;
	const result: Array<[GjcModelAssignmentTargetId, MaterializedModelAssignmentValue]> = [];
	for (const role of Object.keys(assignmentRecord) as GjcModelAssignmentTargetId[]) {
		if (!Object.hasOwn(assignmentRecord, role)) continue;
		result.push([role, assignmentRecord[role] ?? null]);
	}
	return result;
}

/**
 * Resolve the profile a materialization may consume.
 *
 * Only a profile this process actually activated owns role-only materialization.
 * A persisted profile whose activation failed or was only restored from history
 * stays in place. An explicit default selection may supersede that durable profile.
 */
export function resolveMaterializationProfileIdentity(
	activatedProfile: string | undefined,
	durableProfile: string | undefined,
	includesDefault: boolean,
): string | undefined {
	if (activatedProfile) return activatedProfile;
	return includesDefault ? durableProfile : undefined;
}

function materializableActivatedProfile(
	session: Pick<ModelProfileActivationSession, "getActivatedModelProfile" | "getMaterializableModelProfile">,
): string | undefined {
	return session.getMaterializableModelProfile
		? session.getMaterializableModelProfile()
		: session.getActivatedModelProfile?.();
}

function resolveMaterializationProfile(
	options: MaterializeModelProfileAssignmentOptions | MaterializeModelProfileAssignmentsOptions,
	includesDefault: boolean,
): string | undefined {
	return resolveMaterializationProfileIdentity(
		materializableActivatedProfile(options.session),
		options.settings.getGlobal("modelProfile.default"),
		includesDefault,
	);
}

/** Resolve startup-override materialization in activated-chain, profile, then global-default order. */
export function resolveMaterializedDefaultSelector(
	activatedDefaultChain: readonly string[] | undefined,
	profileDefault: ModelSelectorValue | undefined,
	globalDefault: ModelSelectorValue | undefined,
): ModelSelectorValue | undefined {
	if (activatedDefaultChain?.length) {
		return activatedDefaultChain.length === 1 ? activatedDefaultChain[0] : [...activatedDefaultChain];
	}
	return profileDefault ?? globalDefault;
}

function asRoleRecord(value: unknown): Record<string, ModelSelectorValue> {
	return value && typeof value === "object" && !Array.isArray(value)
		? { ...(value as Record<string, ModelSelectorValue>) }
		: {};
}

function rawRoleRecord(
	current: Readonly<Record<string, unknown>>,
	path: "modelRoles" | "task.agentModelOverrides",
): Record<string, ModelSelectorValue> {
	if (current[path] !== undefined) return asRoleRecord(current[path]);
	let value: unknown = current;
	for (const segment of path.split(".")) {
		if (!value || typeof value !== "object" || Array.isArray(value)) return {};
		value = (value as Record<string, unknown>)[segment];
	}
	return asRoleRecord(value);
}

/**
 * Read the runtime overrides a profile activation owns. Project layers and
 * runtime keys unrelated to the profile stay out of durable materialization.
 */
function profileOwnedRuntimeRoles(options: Pick<MaterializeModelProfileAssignmentOptions, "session" | "settings">): {
	modelRoles: Record<string, ModelSelectorValue>;
	agentModelOverrides: Record<string, ModelSelectorValue>;
} {
	const runtimeModelRoles = asRoleRecord(options.settings.getOverride("modelRoles"));
	const runtimeAgentOverrides = asRoleRecord(options.settings.getOverride("task.agentModelOverrides"));
	const installed = options.session.getProfileInstalledOverrideState?.();
	// Sessions without installed-key tracking (older/test doubles) treat their
	// runtime role map as profile-owned; project settings never enter it.
	if (!installed) return { modelRoles: runtimeModelRoles, agentModelOverrides: runtimeAgentOverrides };
	const pickOwned = (
		runtime: Record<string, ModelSelectorValue>,
		installedKeys: ReadonlyMap<string, ModelSelectorValue | undefined>,
		installedValues: ReadonlyMap<string, ModelSelectorValue>,
	): Record<string, ModelSelectorValue> => {
		const owned: Record<string, ModelSelectorValue> = {};
		for (const role of new Set([...installedKeys.keys(), ...installedValues.keys()])) {
			if (Object.hasOwn(runtime, role)) owned[role] = runtime[role];
			else {
				const value = installedValues.get(role);
				if (value !== undefined) owned[role] = value;
			}
		}
		return owned;
	};
	return {
		modelRoles: pickOwned(runtimeModelRoles, installed.modelRoles, installed.installedModelRoles),
		agentModelOverrides: pickOwned(
			runtimeAgentOverrides,
			installed.agentModelOverrides,
			installed.installedAgentModelOverrides,
		),
	};
}

function mergeProfileOwnedMaterializedRoles(
	settingsPath: ModelProfileRoleWriteSettingsPath,
	durableRoles: Readonly<Record<string, ModelSelectorValue>>,
	stagingBaseline: Readonly<Record<string, ModelSelectorValue>>,
	stagingRoleWrites: Readonly<Record<string, number>>,
	currentRoleWrites: Readonly<Record<string, number>>,
	activationRoleWrites: Readonly<Record<string, number>> | undefined,
	activationDurableRoles: Readonly<Record<string, ModelSelectorValue>> | undefined,
	untrackedDurableWrite: boolean,
	activationUntrackedDurableWrite: boolean,
	ownedRoles: Readonly<Record<string, ModelSelectorValue>>,
	concretizeRoles: Set<string>,
): Record<string, ModelSelectorValue> {
	const merged = { ...durableRoles };
	for (const [role, value] of Object.entries(ownedRoles)) {
		// Preserve a role-only durable write committed by another writer since
		// staging instead of letting this session's stale runtime overlay win.
		if (!selectorValuesEqual(stagingBaseline[role], durableRoles[role])) continue;
		const writeKey = modelProfileRoleWriteKey(settingsPath, role);
		// Equal-valued explicit selections must also win over a stale profile overlay.
		if ((stagingRoleWrites[writeKey] ?? 0) !== (currentRoleWrites[writeKey] ?? 0)) continue;
		// Preserve a durable role edit made after this profile activation even though
		// the selection baseline was captured after that edit.
		if (
			activationRoleWrites !== undefined &&
			(activationRoleWrites[writeKey] ?? 0) !== (currentRoleWrites[writeKey] ?? 0)
		)
			continue;
		// Preserve a durable role change made after activation and adopted by
		// configuration reload, even when the legacy writer did not advance the
		// generation ledger.
		if (
			activationDurableRoles !== undefined &&
			!selectorValuesEqual(activationDurableRoles[role], durableRoles[role])
		)
			continue;
		// A same-value write by an older client leaves our generation marker
		// unchanged, so a changed config file with an unchanged marker conservatively
		// preserves roles that already had a durable value at staging.
		if (untrackedDurableWrite && Object.hasOwn(stagingBaseline, role)) continue;
		// The staging baseline may already include an untracked rewrite made between
		// profile activation and selection staging, so also compare against the
		// config identity captured at activation.
		if (
			activationUntrackedDurableWrite &&
			(Object.hasOwn(stagingBaseline, role) || Object.hasOwn(activationDurableRoles ?? {}, role))
		)
			continue;
		merged[role] = value;
		concretizeRoles.add(role);
	}
	return merged;
}

interface MaterializationRoleMaps {
	modelRoles: Record<string, ModelSelectorValue>;
	agentModelOverrides: Record<string, ModelSelectorValue>;
	concretizeModelRoles: Set<string>;
	concretizeAgentModelOverrides: Set<string>;
}

function materializationRoleBases(
	options: Pick<MaterializeModelProfileAssignmentOptions, "session" | "settings">,
	current?: Readonly<Record<string, unknown>>,
	durableBaseline?: MaterializationRoleBaseline,
): MaterializationRoleMaps {
	const globalModelRoles = current
		? rawRoleRecord(current, "modelRoles")
		: asRoleRecord(options.settings.getGlobal("modelRoles"));
	const globalAgentModelOverrides = current
		? rawRoleRecord(current, "task.agentModelOverrides")
		: asRoleRecord(options.settings.getGlobal("task.agentModelOverrides"));
	const baselineModelRoles = durableBaseline?.modelRoles ?? asRoleRecord(options.settings.getGlobal("modelRoles"));
	const baselineAgentModelOverrides =
		durableBaseline?.agentModelOverrides ?? asRoleRecord(options.settings.getGlobal("task.agentModelOverrides"));
	const currentRoleWrites = current
		? readDurableModelProfileRoleWritesFromRaw(current)
		: readDurableModelProfileRoleWrites(options.settings.getGlobal("modelProfile.roleWrites"));
	const baselineRoleWrites = durableBaseline?.roleWrites ?? currentRoleWrites;
	const installedState = options.session.getProfileInstalledOverrideState?.();
	const activationRoleWrites = installedState?.activationRoleWrites;
	const activationDurableModelRoles = installedState?.activationDurableModelRoles;
	const activationDurableAgentModelOverrides = installedState?.activationDurableAgentModelOverrides;
	const activationConfigFingerprint = installedState?.activationDurableConfigFingerprint;
	const activationConfigWriteEpoch = installedState?.activationDurableConfigWriteEpoch;
	const currentConfigFingerprint = readSettingsConfigFingerprint(options.settings);
	const currentConfigWriteEpoch = readSettingsDurableWriteEpoch(options.settings);
	const lastDurableWriteConfigFingerprint = readSettingsDurableWriteConfigFingerprint(options.settings);
	// A local save advances our write epoch, but an older external writer can still
	// change the file afterward without moving that epoch. A fingerprint that no
	// longer matches our last acknowledged write reveals that external rewrite.
	const hasExternalConfigChangeAfterLocalWrite =
		lastDurableWriteConfigFingerprint !== undefined && currentConfigFingerprint !== lastDurableWriteConfigFingerprint;
	const untrackedDurableWrite =
		durableBaseline?.configFingerprint !== undefined &&
		currentConfigFingerprint !== durableBaseline.configFingerprint &&
		(durableBaseline.configWriteEpoch === undefined ||
			currentConfigWriteEpoch === durableBaseline.configWriteEpoch ||
			hasExternalConfigChangeAfterLocalWrite) &&
		util.isDeepStrictEqual(baselineRoleWrites, currentRoleWrites);
	const activationUntrackedDurableWrite =
		activationConfigFingerprint !== undefined &&
		currentConfigFingerprint !== activationConfigFingerprint &&
		(activationConfigWriteEpoch === undefined ||
			currentConfigWriteEpoch === activationConfigWriteEpoch ||
			hasExternalConfigChangeAfterLocalWrite) &&
		(activationRoleWrites === undefined || util.isDeepStrictEqual(activationRoleWrites, currentRoleWrites));
	const owned = profileOwnedRuntimeRoles(options);
	const concretizeModelRoles = new Set<string>();
	const concretizeAgentModelOverrides = new Set<string>();
	const modelRoles = mergeProfileOwnedMaterializedRoles(
		"modelRoles",
		globalModelRoles,
		baselineModelRoles,
		baselineRoleWrites,
		currentRoleWrites,
		activationRoleWrites,
		activationDurableModelRoles,
		untrackedDurableWrite,
		activationUntrackedDurableWrite,
		owned.modelRoles,
		concretizeModelRoles,
	);
	const agentModelOverrides = mergeProfileOwnedMaterializedRoles(
		"task.agentModelOverrides",
		globalAgentModelOverrides,
		baselineAgentModelOverrides,
		baselineRoleWrites,
		currentRoleWrites,
		activationRoleWrites,
		activationDurableAgentModelOverrides,
		untrackedDurableWrite,
		activationUntrackedDurableWrite,
		owned.agentModelOverrides,
		concretizeAgentModelOverrides,
	);
	const defaultChain = options.session.getConfiguredModelChainState?.("default");
	const activeProfile = materializableActivatedProfile(options.session);
	if (defaultChain?.origin === "startup-override" && defaultChain.entries[0]) {
		// The runtime roles can still contain the CLI model; materialize the
		// profile's default instead. Profile-derived defaults require an activated
		// profile: a persisted profile that failed activation contributes nothing.
		let configuredDefault: ModelSelectorValue | undefined;
		if (activeProfile) {
			const activatedDefaultChain = options.session.getProfileInstalledOverrideState?.().configuredDefaultChain;
			const profile = options.session.modelRegistry?.getModelProfile?.(activeProfile);
			configuredDefault = resolveMaterializedDefaultSelector(
				activatedDefaultChain,
				profile ? resolveProfileBindings(profile).defaultSelector : undefined,
				globalModelRoles.default,
			);
		} else {
			configuredDefault = globalModelRoles.default;
		}
		if (configuredDefault === undefined) delete modelRoles.default;
		else {
			modelRoles.default = configuredDefault;
			concretizeModelRoles.add("default");
		}
		return { modelRoles, agentModelOverrides, concretizeModelRoles, concretizeAgentModelOverrides };
	}
	if (defaultChain?.origin === "profile-activation" && activeProfile) {
		// The session-activated profile owns the active default in runtime state,
		// not necessarily in the durable role map. Persist its concrete active
		// default when materializing another role so an older persisted default
		// cannot replace the active preset. A temporary model selection does not
		// replace the activation chain or the session default, so preserve the
		// existing default instead of promoting the temporary model.
		const activatedDefaultChain =
			options.session.getProfileInstalledOverrideState?.().configuredDefaultChain ?? defaultChain.entries;
		const profile = options.session.modelRegistry?.getModelProfile?.(activeProfile);
		const activatedDefault = resolveActivatedDefaultSelector(options.session, activatedDefaultChain);
		if (activatedDefault !== undefined) {
			modelRoles.default = activatedDefault;
			concretizeModelRoles.add("default");
		} else if (modelRoles.default === undefined) {
			const configuredDefault = resolveMaterializedDefaultSelector(
				activatedDefaultChain,
				profile ? resolveProfileBindings(profile).defaultSelector : undefined,
				globalModelRoles.default,
			);
			if (configuredDefault !== undefined) {
				modelRoles.default = configuredDefault;
				concretizeModelRoles.add("default");
			}
		}
	}
	return { modelRoles, agentModelOverrides, concretizeModelRoles, concretizeAgentModelOverrides };
}

function materializeConfiguredDefaultChain(
	session: Pick<
		ModelProfileActivationSession,
		"model" | "thinkingLevel" | "getConfiguredModelChain" | "getConfiguredModelChainState"
	>,
): ModelSelectorValue | undefined {
	if (session.getConfiguredModelChainState?.("default")?.origin === "startup-override") return undefined;
	if (!session.model) return undefined;
	return formatModelSelectorValue(`${session.model.provider}/${session.model.id}`, session.thinkingLevel);
}

/**
 * Resolve the durable default selector for role-only materialization. A model
 * that advanced along the activated fallback chain is a concrete active
 * default even when the session resume default still points at the chain head.
 * Preserve the activated chain's explicit selector, including its thinking
 * suffix, rather than formatting a temporary session thinking level into the
 * durable default. Older session doubles without the getter keep the live
 * fallback.
 */
function resolveActivatedDefaultSelector(
	session: Pick<ModelProfileActivationSession, "model" | "thinkingLevel" | "getSessionDefaultModelSelector">,
	activatedDefaultChain: readonly string[],
): ModelSelectorValue | undefined {
	if (!session.model) return undefined;
	const liveModel = session.model;
	const matchesLiveModel = (selector: string): boolean => {
		const parsed = parseModelString(selector);
		return parsed?.provider === liveModel.provider && parsed.id === liveModel.id;
	};
	const chainMatch = activatedDefaultChain.find(matchesLiveModel);
	if (chainMatch !== undefined) return chainMatch;
	if (!session.getSessionDefaultModelSelector) {
		return formatModelSelectorValue(`${liveModel.provider}/${liveModel.id}`, session.thinkingLevel);
	}
	const sessionDefault = session.getSessionDefaultModelSelector();
	if (sessionDefault !== undefined && matchesLiveModel(sessionDefault)) return sessionDefault;
	return undefined;
}

function concretizeMaterializedAssignmentValues(
	options: Pick<MaterializeModelProfileAssignmentOptions, "session" | "settings">,
	assignments: Record<string, ModelSelectorValue>,
	rolesToConcretize: ReadonlySet<string>,
): Record<string, ModelSelectorValue> {
	const modelRegistry = options.session.modelRegistry;
	const sessionId = (options.session as { sessionId?: string }).sessionId;
	const credentialSessionId = options.session.credentialSessionId ?? sessionId;
	if (!modelRegistry || !sessionId || rolesToConcretize.size === 0) return assignments;
	// Materialized assignments are persisted into `modelRoles` and
	// `task.agentModelOverrides` and later consumed by profile execution, so they
	// resolve against the same catalog profile activation uses.
	const availableModels = modelRegistry.getAvailable(credentialSessionId);
	const authenticatedModels = availableModels.filter(model => {
		const isCredentiallessProvider = modelRegistry.isCredentiallessProvider?.bind(modelRegistry);
		const hasUsableAuth = modelRegistry.authStorage?.hasUsableAuth?.bind(modelRegistry.authStorage);
		if (!isCredentiallessProvider || !hasUsableAuth) return true;
		return isCredentiallessProvider(model.provider) || hasUsableAuth(model.provider);
	});
	return Object.fromEntries(
		Object.entries(assignments).map(([role, selectorValue]) => {
			// Unrelated durable roles stay verbatim so a stale selector in another
			// role cannot block materializing the profile-owned or selected roles.
			if (!rolesToConcretize.has(role)) return [role, selectorValue];
			let hasConcreteSelector = false;
			const concrete = normalizeModelSelectorValue(selectorValue).map(selector => {
				if (splitSelectorThinkingSuffix(selector).selector.includes("/")) {
					hasConcreteSelector = true;
					return selector;
				}
				const resolved = resolveModelRoleValue(selector, authenticatedModels, {
					settings: options.settings as Settings,
					modelRegistry,
					sessionId,
					credentialSessionId,
					aliasIntent: "preset-equivalent",
				});
				// Preserve unavailable fallback members so a later credential change can
				// still resolve them instead of permanently truncating the chain.
				if (!resolved.model) return selector;
				hasConcreteSelector = true;
				const concreteSelector = `${resolved.model.provider}/${resolved.model.id}`;
				return resolved.explicitThinkingLevel && resolved.thinkingLevel
					? formatModelSelectorValue(concreteSelector, resolved.thinkingLevel)
					: concreteSelector;
			});
			if (!hasConcreteSelector) {
				throw new Error(
					`Active model profile assignment ${role} could not be concretized: ${normalizeModelSelectorValue(selectorValue).join(", ")}`,
				);
			}
			return [role, concrete.length === 1 && typeof selectorValue === "string" ? concrete[0] : concrete];
		}),
	);
}

function materializationRoleWritePatch(
	options: Pick<MaterializeModelProfileAssignmentOptions, "settings">,
	current: Readonly<Record<string, unknown>> | undefined,
	modelRoles: ReadonlySet<string>,
	agentModelOverrides: ReadonlySet<string>,
): SettingsAtomicPatch | undefined {
	const roleWritesCurrent =
		current ??
		({ modelProfile: { roleWrites: options.settings.getGlobal("modelProfile.roleWrites") } } as Readonly<
			Record<string, unknown>
		>);
	const roles: Array<readonly [ModelProfileRoleWriteSettingsPath, string]> = [
		...[...modelRoles].map(role => ["modelRoles", role] as const),
		...[...agentModelOverrides].map(role => ["task.agentModelOverrides", role] as const),
	];
	return buildDurableModelProfileRoleWritePatch(roleWritesCurrent, roles);
}

function failClosedMaterialization(
	session: Pick<ModelProfileActivationSession, "dispose">,
	profileName: string,
	ownership: DurableModelProfileOwnership,
	error: unknown,
): never {
	try {
		void session.dispose?.().catch(disposalError => {
			logger.warn("Committed profile materialization session teardown failed", { error: String(disposalError) });
		});
	} catch (disposalError) {
		logger.warn("Committed profile materialization session teardown failed", { error: String(disposalError) });
	}
	throw new ModelProfileApplyCommittedError(profileName, ownership.version, error);
}

async function commitMaterializedProfileAssignments(
	options: MaterializeModelProfileAssignmentOptions | MaterializeModelProfileAssignmentsOptions,
	buildRoleMaps: (
		current: Readonly<Record<string, unknown>>,
		durableBaseline: MaterializationRoleBaseline,
	) => MaterializationRoleMaps,
	preserveStartupOverrideChain = false,
	assignedRoles: {
		readonly modelRoles: ReadonlySet<string>;
		readonly agentModelOverrides: ReadonlySet<string>;
	} = { modelRoles: new Set(), agentModelOverrides: new Set() },
): Promise<boolean> {
	const observed = options.observedOwnership ?? readDurableModelProfileOwnership(options.settings);
	const durableBaseline: MaterializationRoleBaseline = {
		modelRoles: asRoleRecord(options.settings.getGlobal("modelRoles")),
		agentModelOverrides: asRoleRecord(options.settings.getGlobal("task.agentModelOverrides")),
		roleWrites: readDurableModelProfileRoleWrites(options.settings.getGlobal("modelProfile.roleWrites")),
		configFingerprint: readSettingsConfigFingerprint(options.settings),
		configWriteEpoch: readSettingsDurableWriteEpoch(options.settings),
	};
	const profileName = resolveMaterializationProfile(options, true)!;
	const previousChain = options.session.getConfiguredModelChainState?.("default");
	const sessionChainEntryId = (
		options.session as { getConfiguredModelChainEntryId?: (role: string) => string | undefined }
	).getConfiguredModelChainEntryId?.("default");
	const previousChainEntryId = previousChain
		? (options.session.sessionManager?.getModelProfileMaterializationKey?.() ??
			sessionChainEntryId ??
			readConfiguredModelChainEntryId(options.session.sessionManager?.getBranch?.() ?? [], "default"))
		: undefined;
	const previousCanonicalVariant = options.session.modelRegistry?.getSessionCanonicalVariant?.(
		options.session.sessionId,
	);
	const sessionId = options.session.sessionId;
	const materializationSessionId = options.session.sessionManager?.getSessionId?.() ?? sessionId;
	const materializationTranscriptIdentity = modelProfileMaterializationTranscriptIdentity(
		options.session.sessionManager?.getSessionFile?.(),
	);
	const previousModel = options.session.model;
	const previousThinking = options.session.thinkingLevel;
	const previousActiveProfile = options.session.getActiveModelProfile?.();
	const installedOverrides = options.session.getProfileInstalledOverrideState?.();
	const generation = options.session.sessionLifecycle?.generation;
	const selectionRevision = options.session.getUserModelSelectionRevision?.();
	const roleOverrides = structuredClone(options.settings.getOverride("modelRoles"));
	const agentOverrides = structuredClone(options.settings.getOverride("task.agentModelOverrides"));
	if (preserveStartupOverrideChain && observed.version > 0 && observed.marker.kind === "profile") {
		const profiles = new Map([[observed.marker.profile, true]]);
		if (
			!previousActiveProfile ||
			resolveModelProfileName(previousActiveProfile, profiles) !== observed.marker.profile
		)
			return false;
	}
	const writesChain = !preserveStartupOverrideChain || previousChain?.origin !== "startup-override";
	const assertCurrent = (current?: Readonly<Record<string, unknown>>) => {
		options.validateCurrent?.(current);
		if (
			options.session.sessionId !== sessionId ||
			options.session.model !== previousModel ||
			options.session.sessionLifecycle?.disposed ||
			options.session.sessionLifecycle?.transitioning ||
			options.session.sessionLifecycle?.generation !== generation ||
			options.session.getUserModelSelectionRevision?.() !== selectionRevision ||
			!util.isDeepStrictEqual(options.settings.getOverride("modelRoles"), roleOverrides) ||
			!util.isDeepStrictEqual(options.settings.getOverride("task.agentModelOverrides"), agentOverrides) ||
			options.session.thinkingLevel !== previousThinking ||
			options.session.getActiveModelProfile?.() !== previousActiveProfile
		)
			throw new Error("Session changed while materializing profile assignments");
	};
	let committed: DurableModelProfileOwnership | undefined;
	let nextModelRoles: Record<string, ModelSelectorValue> | undefined;
	let nextAgentModelOverrides: Record<string, ModelSelectorValue> | undefined;
	try {
		if (!options.session.dispose) throw new Error("Session cannot fail closed after profile materialization");
		assertCurrent();
		committed = (
			await commitDurableModelProfileOwnershipWithResult(
				options.settings,
				{ kind: "cleared" },
				current => {
					const roleMaps = buildRoleMaps(current, durableBaseline);
					nextModelRoles = concretizeMaterializedAssignmentValues(
						options,
						roleMaps.modelRoles,
						roleMaps.concretizeModelRoles,
					);
					nextAgentModelOverrides = concretizeMaterializedAssignmentValues(
						options,
						roleMaps.agentModelOverrides,
						roleMaps.concretizeAgentModelOverrides,
					);
					const patches: SettingsAtomicPatch[] = [
						{ path: "modelRoles", op: "set", value: nextModelRoles },
						{ path: "task.agentModelOverrides", op: "set", value: nextAgentModelOverrides },
					];
					const roleWritePatch = materializationRoleWritePatch(
						options,
						current,
						roleMaps.concretizeModelRoles,
						roleMaps.concretizeAgentModelOverrides,
					);
					const receiptDigest =
						writesChain && previousChain
							? createModelProfileMaterializationReceiptDigest({
									sessionId: materializationSessionId,
									transcriptIdentity: materializationTranscriptIdentity,
									previousChainEntryId,
									ownershipVersion: observed.version + 1,
									previousChain,
									committedDefaultEntries: normalizeModelSelectorValue(nextModelRoles.default),
								})
							: undefined;
					if (roleWritePatch)
						patches.push(
							withModelProfileMaterializationReceiptDigest(roleWritePatch, receiptDigest) ?? roleWritePatch,
						);
					return patches;
				},
				assertCurrent,
				observed,
			)
		).ownership;
		assertCurrent();
		const committedOwnership = committed;
		if (!util.isDeepStrictEqual(readDurableModelProfileOwnership(options.settings), committedOwnership))
			throw new Error("Profile materialization was superseded before publication");
		const committedModelRoles = nextModelRoles;
		const committedAgentModelOverrides = nextAgentModelOverrides;
		if (!committedModelRoles || !committedAgentModelOverrides)
			throw new Error("Profile materialization transaction did not produce role patches");
		options.settings.clearOverride("modelProfile.default");
		const installedKeys = (path: "modelRoles" | "task.agentModelOverrides"): ReadonlySet<string> => {
			const keys = new Set<string>();
			if (!installedOverrides) return keys;
			const roles = path === "modelRoles" ? installedOverrides.modelRoles : installedOverrides.agentModelOverrides;
			const values =
				path === "modelRoles"
					? installedOverrides.installedModelRoles
					: installedOverrides.installedAgentModelOverrides;
			for (const role of roles.keys()) keys.add(role);
			for (const role of values.keys()) keys.add(role);
			return keys;
		};
		const publishRuntimeRoles = (
			path: "modelRoles" | "task.agentModelOverrides",
			nextDurable: Record<string, ModelSelectorValue>,
			assigned: ReadonlySet<string>,
		) => {
			// Preserve runtime-only role keys that the profile activation never owned;
			// only profile-installed keys move into the durable global map.
			if (!installedOverrides) {
				options.settings.override(path, nextDurable);
				return;
			}
			const current = options.settings.getOverride(path);
			if (!current) return;
			const owned = installedKeys(path);
			const claimedKeys = new Set(owned);
			const remaining: Record<string, ModelSelectorValue> = { ...current };
			for (const role of owned) delete remaining[role];
			for (const role of assigned) {
				if (!Object.hasOwn(remaining, role)) continue;
				claimedKeys.add(role);
				if (Object.hasOwn(nextDurable, role)) remaining[role] = nextDurable[role];
				else delete remaining[role];
			}
			publishRoleOverrideMap(options.settings, path, remaining, [...claimedKeys]);
		};
		publishRuntimeRoles("modelRoles", committedModelRoles, assignedRoles.modelRoles);
		publishRuntimeRoles("task.agentModelOverrides", committedAgentModelOverrides, assignedRoles.agentModelOverrides);
		if (writesChain) {
			options.session.setConfiguredModelChain(
				"default",
				normalizeModelSelectorValue(committedModelRoles.default),
				"modelRoles",
				undefined,
				true,
			);
		}
		options.session.setActiveModelProfile?.(undefined);
		options.session.clearProfileInstalledOverrides?.();
		return true;
	} catch (error) {
		if (committed) failClosedMaterialization(options.session, profileName, committed, error);
		if (
			options.session.modelRegistry &&
			options.session.sessionId === sessionId &&
			options.session.getUserModelSelectionRevision?.() === selectionRevision
		) {
			restoreCanonicalVariant(options.session.modelRegistry, sessionId, previousCanonicalVariant);
		}
		throw error;
	}
}

export function getModelAssignmentPatches(
	current: Readonly<Record<string, unknown>>,
	assignments: ReadonlyMap<GjcModelAssignmentTargetId, ModelSelectorValue>,
	clearRoles: readonly GjcModelAssignmentTargetId[] = [],
): SettingsAtomicPatch[] {
	const patches: SettingsAtomicPatch[] = [];
	const rawTask = current.task;
	const rawAgentOverrides =
		current["task.agentModelOverrides"] ??
		(rawTask && typeof rawTask === "object" && !Array.isArray(rawTask)
			? (rawTask as Record<string, unknown>).agentModelOverrides
			: undefined);
	const agentOverrides =
		rawAgentOverrides && typeof rawAgentOverrides === "object" && !Array.isArray(rawAgentOverrides)
			? { ...(rawAgentOverrides as Record<string, unknown>) }
			: {};
	let hasAgentAssignments = false;
	for (const [role, selector] of assignments) {
		if (GJC_MODEL_ASSIGNMENT_TARGETS[role].settingsPath === "modelRoles") {
			patches.push({ path: `modelRoles.${role}`, op: "set", value: selector });
		} else {
			agentOverrides[role] = selector;
			hasAgentAssignments = true;
		}
	}
	for (const role of clearRoles) {
		if (GJC_MODEL_ASSIGNMENT_TARGETS[role].settingsPath === "modelRoles") {
			patches.push({ path: `modelRoles.${role}`, op: "unset" });
		} else {
			delete agentOverrides[role];
			hasAgentAssignments = true;
		}
	}
	if (hasAgentAssignments) patches.push({ path: "task.agentModelOverrides", op: "set", value: agentOverrides });
	return patches;
}

/** Persist role-only intent under the same ownership lock without changing the owner. */
export async function commitModelAssignments(
	settings: Pick<Settings, "getGlobal" | "getOverride" | "override" | "commitAtomicBatchWithCurrent">,
	assignments: ReadonlyMap<GjcModelAssignmentTargetId, ModelSelectorValue>,
	observedOwnership = readDurableModelProfileOwnership(settings),
	validateCurrent?: (current?: Readonly<Record<string, unknown>>) => void,
	clearRoles: readonly GjcModelAssignmentTargetId[] = [],
): Promise<void> {
	const requested = new Map(assignments);
	await settings.commitAtomicBatchWithCurrent(current => {
		const actual = readDurableModelProfileOwnershipFromRaw(current);
		if (!util.isDeepStrictEqual(actual, observedOwnership))
			throw new ModelProfileOwnershipConflictError(observedOwnership.version, actual.version, actual.marker);
		validateCurrent?.(current);
		const patches = getModelAssignmentPatches(current, requested, clearRoles);
		const roleWriteRoles: Array<readonly [ModelProfileRoleWriteSettingsPath, string]> = [
			...[...requested.keys()].map(role => [GJC_MODEL_ASSIGNMENT_TARGETS[role].settingsPath, role] as const),
			...clearRoles.map(role => [GJC_MODEL_ASSIGNMENT_TARGETS[role].settingsPath, role] as const),
		];
		const roleWritePatch = buildDurableModelProfileRoleWritePatch(current, roleWriteRoles);
		if (roleWritePatch) patches.push(roleWritePatch);
		return patches;
	});
	const publishedOwner = readDurableModelProfileOwnership(settings);
	if (!util.isDeepStrictEqual(publishedOwner, observedOwnership)) {
		throw new ModelProfileOwnershipConflictError(
			observedOwnership.version,
			publishedOwner.version,
			publishedOwner.marker,
		);
	}
	validateCurrent?.();
	for (const [role, selector] of requested) {
		const { settingsPath } = GJC_MODEL_ASSIGNMENT_TARGETS[role];
		const overrides = settings.getOverride(settingsPath);
		if (overrides && (settingsPath !== "modelRoles" || Object.hasOwn(overrides, role))) {
			settings.override(settingsPath, { ...overrides, [role]: selector }, Symbol(), { claimedKeys: [role] });
		}
	}
	for (const role of clearRoles) {
		const { settingsPath } = GJC_MODEL_ASSIGNMENT_TARGETS[role];
		const overrides = settings.getOverride(settingsPath);
		if (!overrides) continue;
		const next = { ...overrides };
		delete next[role];
		settings.override(settingsPath, next, Symbol(), { claimedKeys: [role] });
	}
}

/** Prepare concrete role patches without publishing session state or changing durable ownership. */
export function getModelProfileAssignmentMaterializationPatches(
	options: Omit<MaterializeModelProfileAssignmentOptions, "selector"> & {
		/** Omit to materialize the configured roles without replacing any selection. */
		selector?: string;
		assignments?: ReadonlyMap<GjcModelAssignmentTargetId, ModelSelectorValue>;
		/** Durable transaction snapshot; rebuilds maps without merged project/runtime layers. */
		current?: Readonly<Record<string, unknown>>;
		/** Durable role snapshot captured before staging; newer role-only writes win over stale runtime roles. */
		durableBaseline?: MaterializationRoleBaseline;
	},
): SettingsAtomicPatch[] {
	const bases = materializationRoleBases(options, options.current, options.durableBaseline);
	const nextModelRoles = bases.modelRoles;
	const nextAgentModelOverrides = bases.agentModelOverrides;
	const concretizeModelRoles = bases.concretizeModelRoles;
	const concretizeAgentModelOverrides = bases.concretizeAgentModelOverrides;
	if (options.selector !== undefined) {
		const target = GJC_MODEL_ASSIGNMENT_TARGETS[options.role];
		if (options.role === "default") {
			nextModelRoles.default = options.selector;
			concretizeModelRoles.add("default");
		} else if (!nextModelRoles.default) {
			const defaultChain = materializeConfiguredDefaultChain(options.session);
			if (defaultChain) {
				nextModelRoles.default = defaultChain;
				concretizeModelRoles.add("default");
			}
		}
		if (target.settingsPath === "modelRoles") {
			nextModelRoles[options.role] = options.selector;
			concretizeModelRoles.add(options.role);
		} else {
			nextAgentModelOverrides[options.role] = options.selector;
			concretizeAgentModelOverrides.add(options.role);
		}
	}
	for (const [role, selector] of options.assignments ?? []) {
		if (role === "default") continue;
		if (GJC_MODEL_ASSIGNMENT_TARGETS[role].settingsPath === "modelRoles") {
			nextModelRoles[role] = selector;
			concretizeModelRoles.add(role);
		} else {
			nextAgentModelOverrides[role] = selector;
			concretizeAgentModelOverrides.add(role);
		}
	}
	const registry = options.session.modelRegistry;
	const previousCanonicalVariant = registry?.getSessionCanonicalVariant?.(options.session.sessionId);
	try {
		const patches: SettingsAtomicPatch[] = [
			{
				path: "modelRoles",
				op: "set",
				value: concretizeMaterializedAssignmentValues(options, nextModelRoles, concretizeModelRoles),
			},
			{
				path: "task.agentModelOverrides",
				op: "set",
				value: concretizeMaterializedAssignmentValues(
					options,
					nextAgentModelOverrides,
					concretizeAgentModelOverrides,
				),
			},
		];
		const roleWritePatch = materializationRoleWritePatch(
			options,
			options.current,
			concretizeModelRoles,
			concretizeAgentModelOverrides,
		);
		if (roleWritePatch) patches.push(roleWritePatch);
		return patches;
	} finally {
		if (registry) restoreCanonicalVariant(registry, options.session.sessionId, previousCanonicalVariant);
	}
}

export async function materializeActiveModelProfileAssignment(
	options: MaterializeModelProfileAssignmentOptions,
): Promise<boolean> {
	if (!resolveMaterializationProfile(options, options.role === "default")) return false;

	const target = GJC_MODEL_ASSIGNMENT_TARGETS[options.role];
	const assignedRoles = {
		modelRoles: new Set<string>(),
		agentModelOverrides: new Set<string>(),
	};
	if (target.settingsPath === "modelRoles") assignedRoles.modelRoles.add(options.role);
	else assignedRoles.agentModelOverrides.add(options.role);
	const committed = await commitMaterializedProfileAssignments(
		options,
		(current, durableBaseline) => {
			const bases = materializationRoleBases(options, current, durableBaseline);
			const nextModelRoles = bases.modelRoles;
			const nextAgentModelOverrides = bases.agentModelOverrides;
			const concretizeModelRoles = bases.concretizeModelRoles;
			const concretizeAgentModelOverrides = bases.concretizeAgentModelOverrides;
			if (options.role === "default") {
				nextModelRoles.default = options.selector;
				concretizeModelRoles.add("default");
			} else if (!nextModelRoles.default) {
				const defaultChain = materializeConfiguredDefaultChain(options.session);
				if (defaultChain) {
					nextModelRoles.default = defaultChain;
					concretizeModelRoles.add("default");
				}
			}
			if (target.settingsPath === "modelRoles") {
				nextModelRoles[options.role] = options.selector;
				concretizeModelRoles.add(options.role);
			} else {
				nextAgentModelOverrides[options.role] = options.selector;
				concretizeAgentModelOverrides.add(options.role);
			}
			return {
				modelRoles: nextModelRoles,
				agentModelOverrides: nextAgentModelOverrides,
				concretizeModelRoles,
				concretizeAgentModelOverrides,
			};
		},
		options.role !== "default",
		assignedRoles,
	);
	return committed;
}

export async function materializeActiveModelProfileAssignments(
	options: MaterializeModelProfileAssignmentsOptions,
): Promise<boolean> {
	if (options.session.isSessionScopedModelProfileSelection?.()) {
		const assignments = new Map<GjcModelAssignmentTargetId, ModelSelectorValue | null>();
		for (const [role, value] of getMaterializedAssignments(options.assignments)) assignments.set(role, value ?? null);
		for (const role of options.clearRoles ?? []) assignments.set(role, null);
		const applied = options.session.setSessionModelRoleAssignments?.(assignments) === true;
		if (!applied) return false;
		// Publishing session-owned role overlays bypasses the settings reload that
		// otherwise recomputes eager delegation, so refresh the live tool policy and
		// base prompt here. A failed refresh leaves delegation dirty for prompt admission.
		try {
			await options.session.syncEagerDelegation?.();
		} catch (error) {
			logger.warn("Failed to sync eager delegation after session model-role assignment", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
		return true;
	}
	const materializedAssignments = getMaterializedAssignments(options.assignments);
	const clearRoles = options.clearRoles ?? [];
	const includesDefault =
		materializedAssignments.some(([role]) => role === "default") || clearRoles.includes("default");
	if (!resolveMaterializationProfile(options, includesDefault)) return false;
	if (materializedAssignments.length === 0 && clearRoles.length === 0) return true;

	const assignedRoles = {
		modelRoles: new Set<string>(),
		agentModelOverrides: new Set<string>(),
	};
	for (const [role] of materializedAssignments) {
		const target = GJC_MODEL_ASSIGNMENT_TARGETS[role];
		if (target.settingsPath === "modelRoles") assignedRoles.modelRoles.add(role);
		else assignedRoles.agentModelOverrides.add(role);
	}
	for (const role of clearRoles) {
		const target = GJC_MODEL_ASSIGNMENT_TARGETS[role];
		if (target.settingsPath === "modelRoles") assignedRoles.modelRoles.add(role);
		else assignedRoles.agentModelOverrides.add(role);
	}

	const committed = await commitMaterializedProfileAssignments(
		options,
		(current, durableBaseline) => {
			const bases = materializationRoleBases(options, current, durableBaseline);
			const nextModelRoles = bases.modelRoles;
			const nextAgentModelOverrides = bases.agentModelOverrides;
			const concretizeModelRoles = bases.concretizeModelRoles;
			const concretizeAgentModelOverrides = bases.concretizeAgentModelOverrides;
			if (!includesDefault && !nextModelRoles.default) {
				const defaultChain = materializeConfiguredDefaultChain(options.session);
				if (defaultChain) {
					nextModelRoles.default = defaultChain;
					concretizeModelRoles.add("default");
				}
			}
			for (const [role, selector] of materializedAssignments) {
				const target = GJC_MODEL_ASSIGNMENT_TARGETS[role];
				const record = target.settingsPath === "modelRoles" ? nextModelRoles : nextAgentModelOverrides;
				const concretize =
					target.settingsPath === "modelRoles" ? concretizeModelRoles : concretizeAgentModelOverrides;
				if (selector === null || normalizeModelSelectorValue(selector).length === 0) {
					delete record[role];
				} else {
					record[role] = selector;
				}
				concretize.add(role);
			}
			for (const role of clearRoles) {
				const target = GJC_MODEL_ASSIGNMENT_TARGETS[role];
				if (target.settingsPath === "modelRoles") {
					delete nextModelRoles[role];
					concretizeModelRoles.add(role);
				} else {
					delete nextAgentModelOverrides[role];
					concretizeAgentModelOverrides.add(role);
				}
			}
			return {
				modelRoles: nextModelRoles,
				agentModelOverrides: nextAgentModelOverrides,
				concretizeModelRoles,
				concretizeAgentModelOverrides,
			};
		},
		!includesDefault,
		assignedRoles,
	);
	return committed;
}

export class ModelProfileCredentialError extends Error {
	readonly code: string = "authentication_failed";
	hasDisabledCandidate = false;
	readonly profileLabel: string;
	readonly providers: readonly string[];
	readonly role: string | undefined;

	constructor(profileLabel: string, providers: readonly string[], role?: string) {
		super(formatModelProfileCredentialError(profileLabel, providers));
		this.name = "ModelProfileCredentialError";
		this.profileLabel = profileLabel;
		this.providers = [...providers];
		this.role = role;
	}
}

interface SessionPinRegistry {
	authStorage?: {
		hasRuntimeApiKey(provider: string): boolean;
		hasLiteralConfigApiKey(provider: string, owner?: object): boolean;
		hasSessionCredentialUnavailable(provider: string, scopeId?: string): boolean;
	};
	getAuthStorageOwner?(): object;
}

/**
 * Whether an unavailable session credential pin blocks `provider`.
 *
 * Mirrors `AuthStorage.getApiKey` precedence: a runtime `--api-key` override or a literal
 * `models.yml` `apiKey` registered for this registry's owner is resolved before the
 * unavailable-pin marker, so either one keeps the provider usable. An `apiKeyEnv` key does
 * not: `getApiKey` prefers another stored api_key account over it, which would silently
 * retarget the unavailable pin.
 */
export function isSessionCredentialPinBlocking(
	registry: SessionPinRegistry,
	provider: string,
	sessionId: string | undefined,
): boolean {
	const authStorage = registry.authStorage;
	if (!authStorage) return false;
	if (authStorage.hasRuntimeApiKey(provider)) return false;
	if (authStorage.hasLiteralConfigApiKey(provider, registry.getAuthStorageOwner?.())) return false;
	return authStorage.hasSessionCredentialUnavailable(provider, sessionId);
}

async function getProfileProviderApiKey(
	registry: PrepareModelProfileActivationOptions["modelRegistry"],
	provider: string,
	sessionId: string,
	profileLabel: string,
): Promise<string | undefined> {
	const pinBlocking = () => isSessionCredentialPinBlocking(registry, provider, sessionId);
	if (pinBlocking()) throw new ModelProfileCredentialError(profileLabel, [provider]);
	try {
		return await registry.getApiKeyForProvider(provider, sessionId);
	} catch (error) {
		// OAuth selection can invalidate a pin while the credential probe is running.
		if (pinBlocking()) throw new ModelProfileCredentialError(profileLabel, [provider]);
		throw error;
	}
}

function isStagedProviderAuthAvailable(
	registry: PrepareModelProfileActivationOptions["modelRegistry"],
	provider: string,
	sessionId: string,
): boolean {
	return (
		registry.isStagedReloadCandidate?.() === true &&
		(registry.hasUsableAuthForProvider?.(provider, sessionId) ?? false)
	);
}

export function formatModelProfileCredentialError(profileLabel: string, providers: readonly string[]): string {
	return `Model profile "${profileLabel}" requires credentials for: ${providers.join(", ")}. Run /login and configure the missing provider(s), then retry.`;
}
export function formatModelProfileUnknownProviderError(profileLabel: string, providers: readonly string[]): string {
	return `Model profile "${profileLabel}" requires provider(s) this build does not know: ${providers.join(", ")}. The profile likely targets a newer or custom build; declare the provider(s) in models.yml or use a build that ships them.`;
}

/**
 * A required profile provider that this build cannot know: it is neither a
 * built-in provider id nor declared in models.yml. That is a build/config
 * mismatch (for example a profile authored on a newer or custom build), not a
 * credential gap, so the diagnosis must not send the user to /login.
 *
 * Extends {@link ModelProfileCredentialError} so existing startup recovery
 * (interactive toast-and-continue) keeps working with the sharper message.
 */
export class ModelProfileUnknownProviderError extends ModelProfileCredentialError {
	readonly code = "unknown_provider";

	constructor(profileLabel: string, providers: readonly string[], role?: string) {
		super(profileLabel, providers, role);
		this.name = "ModelProfileUnknownProviderError";
		this.message = formatModelProfileUnknownProviderError(profileLabel, providers);
	}
}

// Like unknown providers, disabled defaults are recoverable during eligible startup.
class ModelProfileDisabledProviderError extends ModelProfileCredentialError {
	readonly code = "invalid_input";

	constructor(profileLabel: string, providers: readonly string[]) {
		super(profileLabel, providers, "default");
		this.name = "ModelProfileDisabledProviderError";
		this.message = `Model profile "${profileLabel}" has default models only on disabled providers: ${providers.join(", ")}. Enable a listed provider or choose another profile.`;
	}
}

/**
 * Rewrite a selector only within the selector provider's own alternative group.
 * Strict providers are never rewritten, and authenticated alternative providers
 * keep their original selectors.
 */
function rewriteSelectorProvider(
	selector: string,
	authenticatedProviders: ReadonlySet<string>,
	alternativeGroups: readonly (readonly string[])[],
): string {
	const slash = selector.indexOf("/");
	if (slash < 0) return selector;

	const provider = selector.substring(0, slash);
	if (authenticatedProviders.has(provider)) return selector;

	const group = alternativeGroups.find(candidates => candidates.includes(provider));
	if (!group) return selector;

	const replacement = group.find(candidate => authenticatedProviders.has(candidate));
	if (!replacement) return selector;

	return replacement + selector.substring(slash);
}

function rewriteSelectorValueProvider(
	selectorValue: ModelSelectorValue,
	authenticatedProviders: ReadonlySet<string>,
	alternativeGroups: readonly (readonly string[])[],
): ModelSelectorValue {
	const selectors = normalizeModelSelectorValue(selectorValue).map(selector =>
		rewriteSelectorProvider(selector, authenticatedProviders, alternativeGroups),
	);
	return selectors.length === 1 && typeof selectorValue === "string" ? selectors[0] : selectors;
}

function rewriteBindingsProviders(
	bindings: {
		defaultSelector?: ModelSelectorValue;
		modelRoles: Record<string, ModelSelectorValue>;
		agentModelOverrides: Record<string, ModelSelectorValue>;
	},
	authenticatedProviders: ReadonlySet<string>,
	alternativeGroups: readonly (readonly string[])[],
): {
	defaultSelector?: ModelSelectorValue;
	modelRoles: Record<string, ModelSelectorValue>;
	agentModelOverrides: Record<string, ModelSelectorValue>;
} {
	return {
		defaultSelector: bindings.defaultSelector
			? rewriteSelectorValueProvider(bindings.defaultSelector, authenticatedProviders, alternativeGroups)
			: undefined,
		modelRoles: Object.fromEntries(
			Object.entries(bindings.modelRoles).map(([role, selector]) => [
				role,
				rewriteSelectorValueProvider(selector, authenticatedProviders, alternativeGroups),
			]),
		),
		agentModelOverrides: Object.fromEntries(
			Object.entries(bindings.agentModelOverrides).map(([role, selector]) => [
				role,
				rewriteSelectorValueProvider(selector, authenticatedProviders, alternativeGroups),
			]),
		),
	};
}
export function isModelProfileProxyConfigured(
	provider: string,
	configuredProviders: readonly string[] | undefined,
	credentialless: boolean,
): boolean {
	return configuredProviders?.includes(provider) === true || (provider === "opencodex" && credentialless);
}

/**
 * Resolve the explicitly configured OpenAI-compatible proxy provider id for a
 * preset. Returns undefined when unset or empty. Passwords/labels are never
 * treated as proxy ids here; only lowercase provider ids from settings.
 */
export function resolveProxyProviderId(settings: Pick<Settings, "get"> | undefined): string | undefined {
	const config = inspectProxyProviderId(settings);
	if (config.status === "unset") return undefined;
	if (config.status === "invalid") {
		throw new Error(
			`modelProfile.proxyProvider must be a lowercase provider id (got "${config.value}"). Configure an OpenAI-compatible proxy with \`gjc setup provider\`, then set its id here.`,
		);
	}
	return config.id;
}

export type ProxyProviderConfig =
	| { status: "unset" }
	| { status: "configured"; id: string }
	| { status: "invalid"; value: string };

export function inspectProxyProviderId(settings: Pick<Settings, "get"> | undefined): ProxyProviderConfig {
	if (!settings) return { status: "unset" };
	const value = settings.get("modelProfile.proxyProvider");
	if (typeof value !== "string" || value.trim() === "") return { status: "unset" };
	const id = value.trim().toLowerCase();
	return /^[a-z0-9][a-z0-9._-]*$/.test(id) ? { status: "configured", id } : { status: "invalid", value: value.trim() };
}

/** Passive surfaces fail closed on malformed settings instead of throwing. */
export function tryResolveProxyProviderId(settings: Pick<Settings, "get"> | undefined): string | undefined {
	const config = inspectProxyProviderId(settings);
	return config.status === "configured" ? config.id : undefined;
}

export type ModelProfileProxyMode = "fallback" | "always";

export function resolveProxyMode(settings: Pick<Settings, "get"> | undefined): ModelProfileProxyMode {
	if (!settings) return "fallback";
	const value = settings.get("modelProfile.proxyMode");
	if (value === undefined || value === "fallback" || value === "always") return value ?? "fallback";
	throw new Error(`modelProfile.proxyMode must be "fallback" or "always" (got "${String(value)}")`);
}

/**
 * Rewrite a qualified provider selector so its model is served through the
 * configured proxy. The proxy catalog uses sub-provider-prefixed model ids
 * (e.g. `xiaomi/mimo-v2.5-pro` under `litellm`). Exact provider-prefixed
 * matches win; a unique final-segment match is accepted for gateways that do
 * not retain the upstream provider prefix. Missing or ambiguous matches fail
 * closed rather than leaving an unauthenticated role selector behind.
 */
export function getProxyRoutableProviders(profile: ModelProfileDefinition): ReadonlySet<string> {
	if (profile.source === "user") return new Set();
	return profile.source === "registry"
		? new Set([
				...PROXY_ROUTABLE_PROVIDER_IDS,
				...profile.requiredProviders,
				...deriveModelProfileMappedProviders(profile),
			])
		: PROXY_ROUTABLE_PROVIDER_IDS;
}

/**
 * Profile sources whose non-default qualified role bindings are part of the
 * activation contract. Proxy rewrites run before role resolution, so a
 * rewritten selector satisfies this prerequisite when its concrete proxy
 * model is present in the effective catalog. Embedded built-ins intentionally
 * retain their legacy tolerance for stale qualified role tails.
 */
export function requiresQualifiedModelProfileRoleResolution(profile: Pick<ModelProfileDefinition, "source">): boolean {
	return profile.source === "user" || profile.source === "registry";
}

/** Resolve a removed saved-session default through the durable profile without mutating persistent state. */
export async function resolveMissingSessionModelRecovery(options: {
	modelRegistry: PrepareModelProfileActivationOptions["modelRegistry"];
	settings: Pick<Settings, "get" | "getModelRole">;
	defaultEntries: readonly string[];
	skips: Array<{ selector: string; reason: string }>;
	savedDefault: string | undefined;
	credentialSessionId: string;
	aliasIntent?: "preset-equivalent";
	usageOrder?: string[];
}): Promise<
	| {
			profileName: string;
			entries: string[];
			model?: Model<Api>;
			thinkingLevel?: ThinkingLevel;
			explicitThinkingLevel: boolean;
			activeIndex: number;
			skips: Array<{ selector: string; reason: string }>;
	  }
	| undefined
> {
	const allSelectorsUnknown =
		options.skips.length === options.defaultEntries.length &&
		options.skips.every(skip => skip.reason === "unknown_model");
	if (!allSelectorsUnknown) return undefined;
	const fullCatalog = options.modelRegistry.getAll(options.credentialSessionId);
	const catalogIndex = createRegistrySelectorIndex(fullCatalog);
	const savedSelectorsMissingFromCatalog = resolveConfiguredModelPatterns(
		options.defaultEntries,
		options.settings,
	).every(selector => {
		if (
			resolveModelRoleValue(selector, fullCatalog, {
				settings: options.settings,
				modelRegistry: options.modelRegistry,
				credentialSessionId: options.credentialSessionId,
				...(options.aliasIntent ? { aliasIntent: options.aliasIntent } : {}),
			}).model
		)
			return false;
		return !registrySelectorResolvesToModel(selector, catalogIndex);
	});
	const savedConcreteDefault = options.savedDefault ? parseModelString(options.savedDefault) : undefined;
	const savedConcreteDefaultMissingFromCatalog =
		savedConcreteDefault === undefined ||
		!fullCatalog.some(
			model =>
				model.provider.toLowerCase() === savedConcreteDefault.provider.toLowerCase() &&
				model.id.toLowerCase() === savedConcreteDefault.id.toLowerCase(),
		);
	const durableProfile = options.settings.get("modelProfile.default");
	if (!savedSelectorsMissingFromCatalog || !savedConcreteDefaultMissingFromCatalog || !durableProfile)
		return undefined;
	return resolveModelProfileDefaultChain({
		modelRegistry: options.modelRegistry,
		settings: options.settings,
		profileName: durableProfile,
		credentialSessionId: options.credentialSessionId,
		...(options.usageOrder ? { usageOrder: options.usageOrder } : {}),
	});
}

/** Resolve a durable profile's effective default chain without mutating session or settings state. */
export async function resolveModelProfileDefaultChain(options: {
	modelRegistry: PrepareModelProfileActivationOptions["modelRegistry"];
	settings: Pick<Settings, "get">;
	profileName: string;
	credentialSessionId: string;
	usageOrder?: string[];
}): Promise<{
	profileName: string;
	entries: string[];
	model?: Model<Api>;
	thinkingLevel?: ThinkingLevel;
	explicitThinkingLevel: boolean;
	activeIndex: number;
	skips: Array<{ selector: string; reason: string }>;
}> {
	const profiles = options.modelRegistry.getModelProfiles();
	const profileName = validateModelProfileName(options.profileName, profiles, options.modelRegistry.getError?.());
	const profile = profiles.get(profileName) ?? options.modelRegistry.getModelProfile(profileName)!;
	const profileLabel = formatModelProfileDisplayLabel(profile);
	const requiredProviders = aggregateModelProfileRequiredProviders(profile.requiredProviders, profile);
	const alternativeGroups = profile.alternativeProviderGroups ?? [];
	const alternativeSet = new Set(alternativeGroups.flat());
	const requiredProviderSet = new Set(requiredProviders);
	const authenticatedProviders = new Set<string>();
	const missingProviders: string[] = [];
	const unknownProviders = unknownProfileProviders(profile, options.modelRegistry, requiredProviders);
	if (unknownProviders.length > 0) throw new ModelProfileUnknownProviderError(profileLabel, unknownProviders);
	for (const provider of new Set([
		...requiredProviders,
		...alternativeSet,
		...deriveModelProfileMappedProviders(profile),
	])) {
		let apiKey: string | undefined;
		try {
			apiKey = await getProfileProviderApiKey(
				options.modelRegistry,
				provider,
				options.credentialSessionId,
				profileLabel,
			);
		} catch (error) {
			if (requiredProviderSet.has(provider) && !alternativeSet.has(provider)) throw error;
			continue;
		}
		const hasUsableAuth = isStagedProviderAuthAvailable(options.modelRegistry, provider, options.credentialSessionId);
		if (apiKey === kNoAuth || isAuthenticated(apiKey) || hasUsableAuth) authenticatedProviders.add(provider);
		else if (requiredProviderSet.has(provider)) missingProviders.push(provider);
	}
	const proxyProvider = profile.source !== "user" ? resolveProxyProviderId(options.settings) : undefined;
	const proxyMode = profile.source !== "user" ? resolveProxyMode(options.settings) : "fallback";
	const proxyRoutableProviders =
		profile.source === "user"
			? new Set<string>()
			: profile.source === "registry"
				? new Set([
						...PROXY_ROUTABLE_PROVIDER_IDS,
						...profile.requiredProviders,
						...deriveModelProfileMappedProviders(profile),
					])
				: PROXY_ROUTABLE_PROVIDER_IDS;
	if (proxyMode === "always" && proxyProvider === undefined)
		throw new Error('modelProfile.proxyMode "always" requires modelProfile.proxyProvider');
	const proxyApiKey =
		proxyProvider === undefined
			? undefined
			: await getProfileProviderApiKey(
					options.modelRegistry,
					proxyProvider,
					options.credentialSessionId,
					profileLabel,
				);
	const proxyHasUsableAuth =
		proxyProvider !== undefined &&
		isStagedProviderAuthAvailable(options.modelRegistry, proxyProvider, options.credentialSessionId);
	if (
		proxyProvider !== undefined &&
		!isModelProfileProxyConfigured(
			proxyProvider,
			options.modelRegistry.getConfiguredProviderIds?.(),
			proxyApiKey === kNoAuth,
		)
	) {
		throw new Error(
			`modelProfile.proxyProvider "${proxyProvider}" is not configured. Configure it with \`gjc setup provider\` before activating a preset.`,
		);
	}
	const proxyAuthenticated =
		(proxyApiKey !== undefined && (proxyApiKey === kNoAuth || isAuthenticated(proxyApiKey))) || proxyHasUsableAuth;
	if (proxyMode === "always" && !proxyAuthenticated)
		throw new ModelProfileCredentialError(profileLabel, [proxyProvider!]);
	const strictMissing = missingProviders.filter(
		provider => !proxyRoutableProviders.has(provider) && !alternativeSet.has(provider),
	);
	if (strictMissing.length > 0) throw new ModelProfileCredentialError(profileLabel, strictMissing);
	const strictRoutableMissing = missingProviders.filter(
		provider => proxyRoutableProviders.has(provider) && !alternativeSet.has(provider),
	);
	if (strictRoutableMissing.length > 0 && !proxyAuthenticated) {
		throw new ModelProfileCredentialError(
			profileLabel,
			proxyProvider === undefined ? strictRoutableMissing : [proxyProvider],
		);
	}
	for (const group of alternativeGroups) {
		if (group.some(provider => authenticatedProviders.has(provider))) continue;
		const allRoutable = group.every(provider => proxyRoutableProviders.has(provider));
		if (allRoutable && proxyAuthenticated) continue;
		throw new ModelProfileCredentialError(
			profileLabel,
			allRoutable && proxyProvider !== undefined ? [proxyProvider] : [...group],
		);
	}
	const baseAvailableModels =
		options.modelRegistry.getAvailable?.(options.credentialSessionId) ??
		options.modelRegistry.getAll(options.credentialSessionId);
	const availableModels = await resolveAllowedModels(
		{
			getAvailable: () => baseAvailableModels,
			getCanonicalVariants: options.modelRegistry.getCanonicalVariants.bind(options.modelRegistry),
		},
		options.settings as Settings,
		options.usageOrder ? { usageOrder: options.usageOrder } : undefined,
		options.credentialSessionId,
	);
	let bindings = resolveProfileBindings(profile);
	if (alternativeGroups.length > 0)
		bindings = rewriteBindingsProviders(bindings, authenticatedProviders, alternativeGroups);
	if (proxyProvider !== undefined && proxyAuthenticated && profile.source !== "user") {
		bindings = rewriteBindingsForProxy(
			bindings,
			proxyProvider,
			proxyMode,
			availableModels,
			authenticatedProviders,
			proxyRoutableProviders,
		);
	}
	await preflightModelProfileRoleBindings({
		profile,
		bindings,
		roleCatalogModels: options.modelRegistry.getAll(options.credentialSessionId),
		settings: options.settings as Settings,
		modelRegistry: options.modelRegistry as ModelRegistry,
		sessionId: "",
		credentialSessionId: options.credentialSessionId,
		profileLabel,
	});
	if (!bindings.defaultSelector)
		return { profileName, entries: [], explicitThinkingLevel: false, activeIndex: 0, skips: [] };
	const defaultChain = normalizeModelSelectorValue(
		await resolveAndClampSelectorValue(
			bindings.defaultSelector,
			availableModels,
			{
				settings: options.settings as Settings,
				modelRegistry: options.modelRegistry as ModelRegistry,
				sessionId: "",
				credentialSessionId: options.credentialSessionId,
				aliasIntent: "preset-equivalent",
			},
			profileLabel,
			"default",
		),
	);
	const resolution = await resolveModelChainWithAuth(
		defaultChain,
		{
			getAvailable: () => availableModels,
			getApiKey: (model, sessionId) =>
				options.modelRegistry.getApiKeyForProvider(model.provider, sessionId, model.baseUrl),
			resolveCanonicalModel: options.modelRegistry.resolveCanonicalModel?.bind(options.modelRegistry),
			getCanonicalVariants: options.modelRegistry.getCanonicalVariants?.bind(options.modelRegistry),
			getCanonicalId: options.modelRegistry.getCanonicalId?.bind(options.modelRegistry),
			resolveModelByLookupAlias: options.modelRegistry.resolveModelByLookupAlias?.bind(options.modelRegistry),
			lookupAliasExists: options.modelRegistry.lookupAliasExists?.bind(options.modelRegistry),
			clearCanonicalVariant: options.modelRegistry.clearCanonicalVariant?.bind(options.modelRegistry),
			isSelectorCircuitOpen: options.modelRegistry.isSelectorCircuitOpen?.bind(options.modelRegistry),
		},
		options.settings as Settings,
		options.credentialSessionId,
		{
			managedFallback: true,
			aliasIntent: "preset-equivalent",
			canonicalSessionId: null,
			credentialSessionId: options.credentialSessionId,
			chatRoleFilter: "chat",
			isCredentialUnavailable: provider =>
				isSessionCredentialPinBlocking(options.modelRegistry, provider, options.credentialSessionId),
			isProviderAuthAvailable: provider =>
				isStagedProviderAuthAvailable(options.modelRegistry, provider, options.credentialSessionId),
		},
	);
	const selected = resolution.model;
	const eligible =
		selected &&
		!isImageOnlyModel(selected) &&
		availableModels.some(model => model.provider === selected.provider && model.id === selected.id);
	return { profileName, entries: defaultChain, ...resolution, model: eligible ? selected : undefined };
}

export function rewriteSelectorForProxy(
	selector: string,
	proxyProvider: string,
	proxyMode: ModelProfileProxyMode,
	allModels: Model<Api>[],
	directlyAuthenticated: ReadonlySet<string>,
	routableProviders: ReadonlySet<string>,
): string {
	const suffix = splitSelectorThinkingSuffix(selector);
	const baseSelector = suffix.selector;
	const slash = baseSelector.indexOf("/");
	const proxyModels = allModels.filter(model => model.provider === proxyProvider);
	const matchingProxyModels = (id: string): Model<Api>[] => {
		const publicMatches = proxyModels.filter(model => model.id === id);
		return publicMatches.length > 0 ? publicMatches : proxyModels.filter(model => model.wireModelId === id);
	};
	if (slash < 0) {
		if (proxyMode === "fallback") return selector;
		const exactMatches = matchingProxyModels(baseSelector);
		const finalSegmentMatches = proxyModels.filter(model => model.id.split("/").at(-1) === baseSelector);
		const matches = exactMatches.length > 0 ? exactMatches : finalSegmentMatches;
		if (matches.length !== 1) {
			throw new Error(
				`Configured proxy "${proxyProvider}" does not expose an unambiguous model for "${baseSelector}"`,
			);
		}
		const rewritten = `${proxyProvider}/${matches[0]!.id}`;
		return suffix.thinkingLevel ? formatModelSelectorValue(rewritten, suffix.thinkingLevel) : rewritten;
	}
	const directProvider = baseSelector.substring(0, slash);
	if (proxyMode === "fallback" && directlyAuthenticated.has(directProvider)) return selector;
	if (!routableProviders.has(directProvider)) return selector;
	if (proxyProvider === directProvider) {
		throw new Error(`Configured proxy "${proxyProvider}" cannot route its own direct selector "${baseSelector}"`);
	}
	const directModelId = baseSelector.substring(slash + 1);
	const exactMatches = matchingProxyModels(`${directProvider}/${directModelId}`);
	const flatMatches = matchingProxyModels(directModelId);
	const matches = exactMatches.length > 0 ? exactMatches : flatMatches;
	if (matches.length === 0) {
		throw new Error(`Configured proxy "${proxyProvider}" does not expose a model for "${baseSelector}"`);
	}
	if (matches.length > 1) {
		throw new Error(`Configured proxy "${proxyProvider}" has ambiguous models for "${baseSelector}"`);
	}
	const rewritten = `${proxyProvider}/${matches[0]!.id}`;
	return suffix.thinkingLevel ? formatModelSelectorValue(rewritten, suffix.thinkingLevel) : rewritten;
}

function rewriteSelectorValueForProxy(
	selectorValue: ModelSelectorValue,
	proxyProvider: string,
	proxyMode: "fallback" | "always",
	allModels: Model<Api>[],
	directlyAuthenticated: ReadonlySet<string>,
	routableProviders: ReadonlySet<string>,
): ModelSelectorValue {
	const selectors = normalizeModelSelectorValue(selectorValue).map(selector =>
		rewriteSelectorForProxy(selector, proxyProvider, proxyMode, allModels, directlyAuthenticated, routableProviders),
	);
	return selectors.length === 1 && typeof selectorValue === "string" ? selectors[0] : selectors;
}

function rewriteBindingsForProxy(
	bindings: {
		defaultSelector?: ModelSelectorValue;
		modelRoles: Record<string, ModelSelectorValue>;
		agentModelOverrides: Record<string, ModelSelectorValue>;
	},
	proxyProvider: string,
	proxyMode: "fallback" | "always",
	allModels: Model<Api>[],
	directlyAuthenticated: ReadonlySet<string>,
	routableProviders: ReadonlySet<string>,
): {
	defaultSelector?: ModelSelectorValue;
	modelRoles: Record<string, ModelSelectorValue>;
	agentModelOverrides: Record<string, ModelSelectorValue>;
} {
	return {
		defaultSelector: bindings.defaultSelector
			? rewriteSelectorValueForProxy(
					bindings.defaultSelector,
					proxyProvider,
					proxyMode,
					allModels,
					directlyAuthenticated,
					routableProviders,
				)
			: undefined,
		modelRoles: Object.fromEntries(
			Object.entries(bindings.modelRoles).map(([role, selector]) => [
				role,
				rewriteSelectorValueForProxy(
					selector,
					proxyProvider,
					proxyMode,
					allModels,
					directlyAuthenticated,
					routableProviders,
				),
			]),
		),
		agentModelOverrides: Object.fromEntries(
			Object.entries(bindings.agentModelOverrides).map(([role, selector]) => [
				role,
				rewriteSelectorValueForProxy(
					selector,
					proxyProvider,
					proxyMode,
					allModels,
					directlyAuthenticated,
					routableProviders,
				),
			]),
		),
	};
}

function formatMaterializedSelector(selector: string, model: Model<Api>): string {
	const suffix = splitSelectorThinkingSuffix(selector);
	if (!suffix.selector.includes("/") && suffix.thinkingLevel && model.thinking) {
		const clamped = clampExplicitThinkingLevelForModel(model, suffix.thinkingLevel);
		return clamped && clamped !== ThinkingLevel.Inherit
			? formatModelSelectorValue(suffix.selector, clamped)
			: suffix.selector;
	}
	const clampedSelector = formatClampedModelSelector(selector, model);
	const explicitThinkingLevel = parseModelString(selector)?.thinkingLevel;
	if (!explicitThinkingLevel || parseModelString(clampedSelector)?.thinkingLevel) return clampedSelector;
	return formatModelSelectorValue(clampedSelector, explicitThinkingLevel);
}

function getAliasCredentialProviders(alias: string, catalog: Model<Api>[]): string[] {
	const providers = catalog
		.filter(model => getFinalSlashSegmentAliasKey(model.id) === alias)
		.map(model => model.provider);
	return [...new Set(providers)];
}

async function resolveAndClampSelectorValue(
	selectorValue: ModelSelectorValue,
	availableModels: Model<Api>[],
	options: {
		settings: Settings;
		modelRegistry: ModelRegistry;
		sessionId: string;
		credentialSessionId: string;
		aliasIntent: "preset-equivalent";
		requireQualifiedResolution?: boolean;
	},
	profileLabel: string,
	role: string,
	unavailableProviders: (providers: readonly string[]) => Error = providers =>
		new ModelProfileCredentialError(profileLabel, providers, role),
): Promise<ModelSelectorValue> {
	const selectors = normalizeModelSelectorValue(selectorValue);
	const clamped: string[] = [];
	const unresolvedKnownBareProviders = new Set<string>();
	const unresolvedQualifiedSelectors: string[] = [];
	let everySelectorIsKnownBare = selectors.length > 1;
	let resolvedAny = false;
	for (const selector of selectors) {
		const bareAlias = !splitSelectorThinkingSuffix(selector).selector.includes("/");
		let resolved = resolveModelRoleValue(selector, availableModels, options);
		if (bareAlias) {
			const authenticated = await resolveModelChainWithAuth(
				[selector],
				{
					getAvailable: () => availableModels,
					getApiKey: model =>
						options.modelRegistry.getApiKeyForProvider(
							model.provider,
							options.credentialSessionId,
							model.baseUrl,
						),
					resolveCanonicalModel: options.modelRegistry.resolveCanonicalModel?.bind(options.modelRegistry),
					resolveModelByLookupAlias: options.modelRegistry.resolveModelByLookupAlias?.bind(options.modelRegistry),
					lookupAliasExists: options.modelRegistry.lookupAliasExists?.bind(options.modelRegistry),
					clearCanonicalVariant: options.modelRegistry.clearCanonicalVariant?.bind(options.modelRegistry),
					isSelectorCircuitOpen: options.modelRegistry.isSelectorCircuitOpen?.bind(options.modelRegistry),
				},
				options.settings,
				options.credentialSessionId,
				{
					managedFallback: true,
					aliasIntent: options.aliasIntent,
					canonicalSessionId: options.sessionId,
					credentialSessionId: options.credentialSessionId,
					isCredentialUnavailable: provider =>
						isSessionCredentialPinBlocking(options.modelRegistry, provider, options.credentialSessionId),
					isProviderAuthAvailable: provider =>
						isStagedProviderAuthAvailable(options.modelRegistry, provider, options.credentialSessionId),
				},
			);
			resolved = {
				model: authenticated.model,
				thinkingLevel: authenticated.thinkingLevel,
				explicitThinkingLevel: authenticated.explicitThinkingLevel,
				warning: undefined,
			};
		}
		if (!resolved.model) {
			if (bareAlias) {
				const selectorSuffix = splitSelectorThinkingSuffix(selector);
				// A known alias can include a literal thinking-level suffix, e.g. route:high.
				const bareSelector =
					selectorSuffix.thinkingLevel && !options.modelRegistry.lookupAliasExists?.(selector.toLowerCase())
						? selectorSuffix.selector
						: selector;
				const alias = bareSelector.trim().toLowerCase();
				const providers = getAliasCredentialProviders(
					alias,
					options.modelRegistry.getAll(options.credentialSessionId),
				);
				const aliasKnown = options.modelRegistry.lookupAliasExists?.(alias) ?? providers.length > 0;
				if (selectors.length === 1) {
					if (!aliasKnown) {
						throw Object.assign(
							new Error(
								`Model profile "${profileLabel}" ${role} selector "${bareSelector}" does not match any catalog model`,
							),
							{ code: "invalid_input" },
						);
					}
					throw unavailableProviders(providers.length > 0 ? providers : [bareSelector]);
				}
				if (aliasKnown) {
					for (const provider of providers.length > 0 ? providers : [bareSelector]) {
						unresolvedKnownBareProviders.add(provider);
					}
				} else {
					everySelectorIsKnownBare = false;
				}
			} else {
				unresolvedQualifiedSelectors.push(selector);
				everySelectorIsKnownBare = false;
			}
			clamped.push(selector);
			continue;
		}
		resolvedAny = true;
		clamped.push(formatMaterializedSelector(selector, resolved.model));
	}
	if (!resolvedAny && everySelectorIsKnownBare && unresolvedKnownBareProviders.size > 0) {
		throw unavailableProviders([...unresolvedKnownBareProviders].sort());
	}
	if (options.requireQualifiedResolution && !resolvedAny && unresolvedQualifiedSelectors.length > 0) {
		throw Object.assign(
			new Error(
				`Model profile "${profileLabel}" ${role} selectors do not match any catalog model: ${unresolvedQualifiedSelectors.join(", ")}`,
			),
			{
				code: "invalid_input",
			},
		);
	}
	return clamped.length === 1 && typeof selectorValue === "string" ? clamped[0] : clamped;
}

/** Resolve every non-default binding under the profile activation contract without installing it. */
export async function preflightModelProfileRoleBindings(options: {
	profile: ModelProfileDefinition;
	bindings: ResolvedProfileBinding;
	roleCatalogModels: Model<Api>[];
	settings: Settings;
	modelRegistry: ModelRegistry;
	sessionId: string;
	credentialSessionId: string;
	profileLabel: string;
}): Promise<{
	modelRoles: Record<string, ModelSelectorValue>;
	agentModelOverrides: Record<string, ModelSelectorValue>;
}> {
	const resolveBindings = async (bindings: Record<string, ModelSelectorValue>) => {
		const resolved: Record<string, ModelSelectorValue> = {};
		for (const [role, selectorValue] of Object.entries(bindings) as [
			GjcModelAssignmentTargetId,
			ModelSelectorValue,
		][]) {
			resolved[role] = await resolveAndClampSelectorValue(
				selectorValue,
				options.roleCatalogModels,
				{
					settings: options.settings,
					modelRegistry: options.modelRegistry,
					sessionId: options.sessionId,
					credentialSessionId: options.credentialSessionId,
					aliasIntent: "preset-equivalent",
					requireQualifiedResolution: requiresQualifiedModelProfileRoleResolution(options.profile),
				},
				options.profileLabel,
				role,
			);
		}
		return resolved;
	};
	return {
		modelRoles: await resolveBindings(options.bindings.modelRoles),
		agentModelOverrides: await resolveBindings(options.bindings.agentModelOverrides),
	};
}

/**
 * Restore the session's canonical sticky variant after a failed activation.
 * The exact pre-clear sticky selector (snapshotted verbatim, never re-derived
 * from the live model) is restored when present; otherwise any stale sticky
 * variant is cleared so a previous provider cannot silently resurrect.
 */
function restoreCanonicalVariant(
	modelRegistry: Partial<Pick<ModelRegistry, "restoreSessionCanonicalVariant" | "clearCanonicalVariant">>,
	sessionId: string,
	previousCanonicalVariant: string | undefined,
): void {
	if (previousCanonicalVariant !== undefined) {
		const restored = modelRegistry.restoreSessionCanonicalVariant?.(sessionId, previousCanonicalVariant) === true;
		if (!restored) modelRegistry.clearCanonicalVariant?.(sessionId);
	} else {
		modelRegistry.clearCanonicalVariant?.(sessionId);
	}
}

function selectorValuesEqual(left: ModelSelectorValue | undefined, right: ModelSelectorValue | undefined): boolean {
	if (left === undefined || right === undefined) return left === right;
	const leftSelectors = normalizeModelSelectorValue(left);
	const rightSelectors = normalizeModelSelectorValue(right);
	return (
		leftSelectors.length === rightSelectors.length &&
		leftSelectors.every((selector, index) => selector === rightSelectors[index])
	);
}

function sameSessionAgentModelIdentity(
	left: SessionAgentModelOverrideState | undefined,
	right: SessionAgentModelOverrideState | undefined,
): boolean {
	return left === undefined || right === undefined
		? left === right
		: left.manager === right.manager &&
				left.identityGeneration === right.identityGeneration &&
				left.managerId === right.managerId &&
				left.file === right.file;
}

function profileSessionIdentityIsCurrent(prepared: PreparedModelProfileActivation): boolean {
	return sameSessionAgentModelIdentity(
		prepared.previousSessionAgentModelOverrides,
		prepared.session.getSessionAgentModelOverrideState?.(),
	);
}

function assertProfileSessionIdentity(prepared: PreparedModelProfileActivation): void {
	if (!profileSessionIdentityIsCurrent(prepared))
		throw new Error("Session identity changed while preparing profile activation");
}

function restoreCanonicalVariantAfterPreparation(
	modelRegistry: Partial<Pick<ModelRegistry, "restoreSessionCanonicalVariant" | "clearCanonicalVariant">>,
	session: ModelProfileActivationSession,
	previousCanonicalVariant: string | undefined,
	previousUserSelection: UserCanonicalVariantSelection | undefined,
	expectedSessionId = session.sessionId,
	expectedGeneration = session.sessionLifecycle?.generation,
	expectedIdentity = session.getSessionAgentModelOverrideState?.(),
): void {
	if (
		session.sessionId !== expectedSessionId ||
		session.sessionLifecycle?.generation !== expectedGeneration ||
		!sameSessionAgentModelIdentity(expectedIdentity, session.getSessionAgentModelOverrideState?.())
	)
		return;
	const currentUserSelection = session.getUserCanonicalVariantSelection?.();
	const userSelectionChanged =
		previousUserSelection !== undefined &&
		currentUserSelection !== undefined &&
		currentUserSelection.revision !== previousUserSelection.revision;
	restoreCanonicalVariant(
		modelRegistry,
		session.sessionId,
		userSelectionChanged ? currentUserSelection.canonicalVariant : previousCanonicalVariant,
	);
}
export async function prepareModelProfileActivation(
	options: PrepareModelProfileActivationOptions,
): Promise<PreparedModelProfileActivation> {
	options.signal?.throwIfAborted();
	const profiles = options.modelRegistry.getModelProfiles();
	const profileName = validateModelProfileName(options.profileName, profiles, options.modelRegistry.getError?.());
	const profile = profiles.get(profileName) ?? options.modelRegistry.getModelProfile(profileName)!;
	const profileLabel = formatModelProfileDisplayLabel(profile);

	const previousModel = options.session.model;
	const previousThinkingLevel = options.session.thinkingLevel;
	const previousSessionAgentModelOverrides = options.session.getSessionAgentModelOverrideState?.();
	const previousSessionModelRoleOverrides = options.session.getSessionModelRoleOverrideState?.();
	const applySettings = options.settingsForApply ?? (options.settings as Settings);
	const binding = {
		sessionId: options.session.sessionId,
		generation: options.session.sessionLifecycle?.generation,
		userSelectionRevision: options.session.getUserModelSelectionRevision?.(),
		thinkingRevision: options.session.getThinkingLevelMutationRevision?.(),
		settingsIntent: {
			modelRoles: structuredClone(applySettings.getOverride("modelRoles")),
			agentOverrides: structuredClone(applySettings.getOverride("task.agentModelOverrides")),
			globalRoles: structuredClone(applySettings.getGlobal("modelRoles")),
			globalAgentOverrides: structuredClone(applySettings.getGlobal("task.agentModelOverrides")),
			globalThinking: applySettings.getGlobal("defaultThinkingLevel"),
		},
	};
	const observedOwnership = readDurableModelProfileOwnership(applySettings);
	// Snapshot the exact pre-clear sticky selector (verbatim, not re-derived from
	// the live model) so a failed prepare/apply/materialize rollback restores the
	// genuinely-sticky provider even when the live model is a transient switch.
	const credentialSessionId = options.session.credentialSessionId ?? options.session.sessionId;
	const previousCanonicalVariant = options.modelRegistry.getSessionCanonicalVariant?.(options.session.sessionId);
	const previousUserCanonicalVariantSelection = options.session.getUserCanonicalVariantSelection?.();

	// Explicit profile activation/reselection invalidates the session's sticky
	// canonical variant BEFORE the new profile's aliases resolve, so the old
	// provider's sticky variant cannot win the new profile's resolution.
	if (!options.preserveCanonicalVariant) options.modelRegistry.clearCanonicalVariant?.(options.session.sessionId);

	const activationProviders = new Set<string>();
	try {
		const requiredProviders = aggregateModelProfileRequiredProviders(profile.requiredProviders, profile);
		const alternativeGroups = profile.alternativeProviderGroups ?? [];
		const alternativeSet = new Set(alternativeGroups.flat());
		const requiredProviderSet = new Set(requiredProviders);
		for (const provider of requiredProviders) activationProviders.add(provider);
		for (const provider of alternativeSet) activationProviders.add(provider);
		const authenticationProbeProviders = new Set([
			...activationProviders,
			...deriveModelProfileMappedProviders(profile),
		]);
		// A required provider this build cannot know is a build/config mismatch,
		// not a credential gap: diagnose it before any auth probing so the user
		// is never sent to /login for a provider this binary cannot serve (for
		// example a models.yml profile authored on a newer or custom build). A
		// registry without provider visibility keeps the legacy
		// credential diagnosis.
		const unknownProviderIds = unknownProfileProviders(profile, options.modelRegistry, requiredProviders);
		if (unknownProviderIds.length > 0) throw new ModelProfileUnknownProviderError(profileLabel, unknownProviderIds);

		const missingProviders: string[] = [];
		const authenticatedProviders: string[] = [];
		for (const provider of authenticationProbeProviders) {
			let apiKey: string | undefined;
			try {
				apiKey = await getProfileProviderApiKey(options.modelRegistry, provider, credentialSessionId, profileLabel);
			} catch (error) {
				if (requiredProviderSet.has(provider) && !alternativeSet.has(provider)) throw error;
				continue;
			}
			const hasUsableAuth = isStagedProviderAuthAvailable(options.modelRegistry, provider, credentialSessionId);
			if (apiKey !== kNoAuth && !isAuthenticated(apiKey) && !hasUsableAuth) {
				if (requiredProviderSet.has(provider)) missingProviders.push(provider);
			} else {
				authenticatedProviders.push(provider);
			}
		}

		// Required providers are the only activation prerequisites. Mapped fallback
		// providers are resolution-time candidates and intentionally do not gate here.
		// A proxy-routable strict provider is satisfied through the configured
		// OpenAI-compatible proxy when that proxy is itself authenticated; otherwise
		// we fail closed pointing at the proxy (or the provider when none is set).
		const proxyProvider = profile.source !== "user" ? resolveProxyProviderId(options.settings) : undefined;
		const proxyMode = profile.source !== "user" ? resolveProxyMode(options.settings) : "fallback";
		const proxyRoutableProviders =
			profile.source === "user"
				? new Set<string>()
				: profile.source === "registry"
					? new Set([
							...PROXY_ROUTABLE_PROVIDER_IDS,
							...profile.requiredProviders,
							...deriveModelProfileMappedProviders(profile),
						])
					: PROXY_ROUTABLE_PROVIDER_IDS;
		if (proxyMode === "always" && proxyProvider === undefined) {
			throw new Error('modelProfile.proxyMode "always" requires modelProfile.proxyProvider');
		}
		const proxyApiKey =
			proxyProvider === undefined
				? undefined
				: await getProfileProviderApiKey(options.modelRegistry, proxyProvider, credentialSessionId, profileLabel);
		const proxyHasUsableAuth =
			proxyProvider !== undefined &&
			isStagedProviderAuthAvailable(options.modelRegistry, proxyProvider, credentialSessionId);
		if (proxyProvider !== undefined) {
			const configuredProxyProviders = options.modelRegistry.getConfiguredProviderIds?.();
			if (!isModelProfileProxyConfigured(proxyProvider, configuredProxyProviders, proxyApiKey === kNoAuth)) {
				throw new Error(
					`modelProfile.proxyProvider "${proxyProvider}" is not configured. Configure it with \`gjc setup provider\` before activating a preset.`,
				);
			}
		}
		const proxyAuthenticated =
			proxyProvider !== undefined &&
			((proxyApiKey !== undefined && (proxyApiKey === kNoAuth || isAuthenticated(proxyApiKey))) ||
				proxyHasUsableAuth);
		if (proxyMode === "always" && !proxyAuthenticated) {
			throw new ModelProfileCredentialError(profileLabel, [proxyProvider!]);
		}

		const strictMissing = missingProviders.filter(
			provider => !proxyRoutableProviders.has(provider) && !alternativeSet.has(provider),
		);
		if (strictMissing.length > 0) {
			throw new ModelProfileCredentialError(profileLabel, strictMissing);
		}
		const strictRoutableMissing = missingProviders.filter(
			provider => proxyRoutableProviders.has(provider) && !alternativeSet.has(provider),
		);
		if (strictRoutableMissing.length > 0 && (proxyProvider === undefined || !proxyAuthenticated)) {
			throw new ModelProfileCredentialError(
				profileLabel,
				proxyProvider === undefined ? strictRoutableMissing : [proxyProvider],
			);
		}
		for (const group of alternativeGroups) {
			const groupAuthenticated = group.some(provider => authenticatedProviders.includes(provider));
			if (groupAuthenticated) continue;
			const allRoutable = group.every(provider => proxyRoutableProviders.has(provider));
			if (allRoutable && proxyAuthenticated) continue;
			throw new ModelProfileCredentialError(
				profileLabel,
				allRoutable && proxyProvider !== undefined ? [proxyProvider] : [...group],
			);
		}

		const availableModels =
			options.modelRegistry.getAvailable?.(credentialSessionId) ?? options.modelRegistry.getAll(credentialSessionId);
		const roleCatalogModels = options.modelRegistry.getAll(credentialSessionId);
		let bindings = resolveProfileBindings(profile);
		if (alternativeGroups.length > 0) {
			bindings = rewriteBindingsProviders(bindings, new Set(authenticatedProviders), alternativeGroups);
		}
		// Built-in preset selectors are routed through a configured authenticated
		// proxy according to the selected mode. This session-scoped rewrite is never
		// persisted to models.yml.
		if (proxyProvider !== undefined && proxyAuthenticated && profile.source !== "user") {
			bindings = rewriteBindingsForProxy(
				bindings,
				proxyProvider,
				proxyMode,
				availableModels,
				new Set(authenticatedProviders),
				proxyRoutableProviders,
			);
		}
		const defaultSelectors = bindings.defaultSelector ? normalizeModelSelectorValue(bindings.defaultSelector) : [];
		// Only default resolution can make a mapped fallback relevant to activation.
		for (const provider of deriveModelProfileMappedProviders({ modelMapping: { default: defaultSelectors } })) {
			activationProviders.add(provider);
		}
		const selectorOptions = {
			settings: options.settings as Settings,
			modelRegistry: options.modelRegistry as ModelRegistry,
			sessionId: options.session.sessionId,
			credentialSessionId,
			aliasIntent: "preset-equivalent" as const,
		};
		const unavailableDefaults = (providers: readonly string[]): Error => {
			const disabled = new Set(options.settings.get("disabledProviders"));
			if (!providers.every(provider => disabled.has(provider))) {
				return new ModelProfileCredentialError(profileLabel, providers, "default");
			}
			// Reuse preflight results. Bare aliases can identify additional providers,
			// so check those without fetching credentials.
			const disabledOnly = new Set(
				[...disabled].filter(provider => {
					if (authenticationProbeProviders.has(provider)) return authenticatedProviders.includes(provider);
					// Generic auth can see another account that cannot replace a stale session pin.
					if (isSessionCredentialPinBlocking(options.modelRegistry, provider, credentialSessionId)) return false;
					return (
						options.modelRegistry.isCredentiallessProvider?.(provider) ||
						options.modelRegistry.hasUsableAuthForProvider?.(provider, credentialSessionId)
					);
				}),
			);
			if (!providers.every(provider => disabledOnly.has(provider))) {
				return new ModelProfileCredentialError(profileLabel, providers, "default");
			}
			// A disabled alias or glob match can mask another provider in the full catalog.
			const remaining = roleCatalogModels.filter(model => !disabledOnly.has(model.provider));
			const alternative = resolveModelRoleValue(defaultSelectors, remaining, selectorOptions).model;
			if (alternative) return new ModelProfileCredentialError(profileLabel, [alternative.provider], "default");
			// Final-segment alias lookup always filters unavailable variants, even
			// with catalog candidates. Check known aliases against their raw IDs too.
			for (const selector of defaultSelectors) {
				if (selector.includes("/")) continue;
				// A literal alias such as route:free takes precedence over a thinking suffix.
				const full = selector.toLowerCase();
				const alias = options.modelRegistry.lookupAliasExists?.(full)
					? full
					: splitSelectorThinkingSuffix(full).selector;
				const missing = getAliasCredentialProviders(alias, remaining);
				if (missing.length > 0) return new ModelProfileCredentialError(profileLabel, missing, "default");
			}
			return new ModelProfileDisabledProviderError(profileLabel, providers);
		};
		const defaultChain =
			defaultSelectors.length > 0
				? normalizeModelSelectorValue(
						await resolveAndClampSelectorValue(
							bindings.defaultSelector!,
							availableModels,
							selectorOptions,
							profileLabel,
							"default",
							unavailableDefaults,
						),
					)
				: [];
		const defaultResolution = await resolveModelChainWithAuth(
			defaultChain,
			{
				getAvailable: () => availableModels,
				getApiKey: (model, sessionId) =>
					options.modelRegistry.getApiKeyForProvider(model.provider, sessionId, model.baseUrl),
				resolveCanonicalModel: options.modelRegistry.resolveCanonicalModel?.bind(options.modelRegistry),
				getCanonicalVariants: options.modelRegistry.getCanonicalVariants?.bind(options.modelRegistry),
				getCanonicalId: options.modelRegistry.getCanonicalId?.bind(options.modelRegistry),
				resolveModelByLookupAlias: options.modelRegistry.resolveModelByLookupAlias?.bind(options.modelRegistry),
				lookupAliasExists: options.modelRegistry.lookupAliasExists?.bind(options.modelRegistry),
				clearCanonicalVariant: options.modelRegistry.clearCanonicalVariant?.bind(options.modelRegistry),
				isSelectorCircuitOpen: options.modelRegistry.isSelectorCircuitOpen?.bind(options.modelRegistry),
			},
			options.settings as Settings,
			credentialSessionId,
			{
				managedFallback: true,
				aliasIntent: "preset-equivalent",
				canonicalSessionId: options.session.sessionId,
				credentialSessionId,
				isCredentialUnavailable: provider =>
					isSessionCredentialPinBlocking(options.modelRegistry, provider, credentialSessionId),
				isProviderAuthAvailable: provider =>
					isStagedProviderAuthAvailable(options.modelRegistry, provider, credentialSessionId),
			},
		);
		const defaultModel = defaultResolution.model;
		const defaultThinkingLevel = defaultResolution.thinkingLevel;
		const defaultActiveIndex = defaultModel ? defaultResolution.activeIndex : undefined;
		const defaultResolutionSkips = defaultResolution.skips;
		if (bindings.defaultSelector && !defaultModel) {
			// A catalog miss remains invalid input even when the resolver skipped
			// the selector for a different reason (such as a stale open circuit).
			const fullCatalog = options.modelRegistry.getAll(credentialSessionId);
			const resolvedProviders = [
				...new Set(
					defaultSelectors.flatMap(selector => {
						const resolved = resolveModelRoleValue(selector, fullCatalog, selectorOptions).model;
						return resolved ? [resolved.provider] : [];
					}),
				),
			].sort();
			if (resolvedProviders.length > 0) throw unavailableDefaults(resolvedProviders);
			if (defaultSelectors.length === 1) {
				throw Object.assign(
					new Error(`Model profile "${profileLabel}" default selector did not resolve: ${defaultSelectors[0]}`),
					{ code: "invalid_input" },
				);
			}
			throw Object.assign(
				new Error(`Model profile "${profileLabel}" default selectors did not resolve to an authenticated model`),
				{
					code: "invalid_input",
				},
			);
		}

		const { modelRoles, agentModelOverrides } = await preflightModelProfileRoleBindings({
			profile,
			bindings,
			roleCatalogModels,
			settings: options.settings as Settings,
			modelRegistry: options.modelRegistry as ModelRegistry,
			sessionId: options.session.sessionId,
			credentialSessionId,
			profileLabel,
		});
		const installedKeys = options.session.getProfileInstalledOverrideKeys?.();
		const installedState = options.session.getProfileInstalledOverrideState?.();
		const baseModelRoles = { ...(options.settings.getOverride("modelRoles") ?? {}) };
		const baseAgentModelOverrides = { ...(options.settings.getOverride("task.agentModelOverrides") ?? {}) };
		const manualModelRoleOverrides = new Set(
			options.preserveManualOverrides ? (installedState?.manualModelRoles ?? []) : [],
		);
		const manualAgentModelOverrides = new Set(
			options.preserveManualOverrides ? (installedState?.manualAgentModelOverrides ?? []) : [],
		);
		const configuredAgentModelOverrides = options.modelRegistry?.getConfiguredModelBindings?.()?.agentModelOverrides;
		for (const role of installedKeys?.modelRoles ?? []) {
			if (options.preserveManualOverrides && manualModelRoleOverrides.has(role)) continue;
			const installed = installedState?.installedModelRoles.get(role);
			if (
				options.preserveManualOverrides &&
				installed !== undefined &&
				!selectorValuesEqual(baseModelRoles[role], installed)
			) {
				manualModelRoleOverrides.add(role);
				continue;
			}
			delete baseModelRoles[role];
		}
		for (const role of installedKeys?.agentModelOverrides ?? []) {
			if (options.preserveManualOverrides && manualAgentModelOverrides.has(role)) continue;
			const installed = installedState?.installedAgentModelOverrides.get(role);
			if (
				options.preserveManualOverrides &&
				installed !== undefined &&
				!selectorValuesEqual(baseAgentModelOverrides[role], installed)
			) {
				manualAgentModelOverrides.add(role);
				continue;
			}
			delete baseAgentModelOverrides[role];
		}
		// Compare the current session override with the installed profile value
		// before excluding configured bindings from the successor baseline. The
		// current value may itself be the installed profile value; filtering first
		// would misclassify that role as a manual override during configuration reload.
		for (const role of Object.keys(configuredAgentModelOverrides ?? {})) {
			if (!manualAgentModelOverrides.has(role)) delete baseAgentModelOverrides[role];
		}
		for (const [role, value] of installedState?.modelRoles ?? []) {
			if (manualModelRoleOverrides.has(role)) continue;
			if (value === undefined) delete baseModelRoles[role];
			else baseModelRoles[role] = value;
		}
		for (const [role, value] of installedState?.agentModelOverrides ?? []) {
			if (manualAgentModelOverrides.has(role)) continue;
			const configuredBinding = configuredAgentModelOverrides?.[role];
			if (configuredBinding !== undefined) {
				// Configured bindings are reapplied when the active profile is cleared;
				// leaving them in this baseline makes omitted successor roles stay live.
				delete baseAgentModelOverrides[role];
			} else if (installedState?.configuredAgentModelOverrides.has(role)) {
				// A removed binding must not revive its former value from the profile
				// baseline after a configuration reload.
				delete baseAgentModelOverrides[role];
			} else if (value === undefined) {
				delete baseAgentModelOverrides[role];
			} else {
				baseAgentModelOverrides[role] = value;
			}
		}
		const preparedDefaultModelSelection =
			options.prepareSessionModelSelection && defaultModel
				? await options.session.prepareModelSelectionForProfileActivation?.(
						defaultModel,
						defaultThinkingLevel,
						options.signal,
					)
				: undefined;
		if (options.prepareSessionModelSelection && defaultModel && !preparedDefaultModelSelection) {
			throw new Error("Session cannot prepare a synchronous profile model selection");
		}
		options.signal?.throwIfAborted();
		if (
			!sameSessionAgentModelIdentity(
				previousSessionAgentModelOverrides,
				options.session.getSessionAgentModelOverrideState?.(),
			)
		) {
			throw new Error("Session identity changed while preparing profile activation");
		}
		const nextModelRoles = { ...modelRoles };
		const nextAgentModelOverrides = { ...agentModelOverrides };
		for (const role of manualModelRoleOverrides) delete nextModelRoles[role];
		for (const role of manualAgentModelOverrides) delete nextAgentModelOverrides[role];

		return {
			profileName,
			session: options.session as PreparedModelProfileActivation["session"],
			settings: applySettings as PreparedModelProfileActivation["settings"],
			modelRegistry: options.modelRegistry,
			observedOwnership,
			binding,
			previousModel,
			previousCanonicalVariant,
			previousUserCanonicalVariantSelection,
			previousThinkingLevel,
			previousAgentModelOverrides: { ...applySettings.get("task.agentModelOverrides") },
			previousModelRoles: { ...applySettings.get("modelRoles") },
			baseAgentModelOverrides,
			baseModelRoles,
			previousPersistedModelRoles: applySettings.getGlobal("modelRoles"),
			previousPersistedAgentModelOverrides: applySettings.getGlobal("task.agentModelOverrides"),
			previousModelRolesOverride: applySettings.getOverride("modelRoles"),
			previousAgentModelOverridesOverride: applySettings.getOverride("task.agentModelOverrides"),
			previousModelRolesOverrideRevision: applySettings.getOverrideRevision("modelRoles"),
			previousAgentModelOverridesOverrideRevision: applySettings.getOverrideRevision("task.agentModelOverrides"),
			previousModelRoleEntryRevisions: applySettings.getOverrideEntryRevisions("modelRoles"),
			previousAgentModelOverrideEntryRevisions: applySettings.getOverrideEntryRevisions("task.agentModelOverrides"),
			previousDefaultProfileOverride: applySettings.getOverride("modelProfile.default"),
			previousPersistedDefaultProfile: applySettings.getGlobal("modelProfile.default"),
			previousDefaultChain: options.session.getConfiguredModelChain("default"),
			previousDefaultChainState: options.session.getConfiguredModelChainState?.("default"),
			previousSessionModelProfileState: options.session.getSessionModelProfileState?.(),
			previousProfileInstalledOverrideState: installedState,
			previousSessionAgentModelOverrides,
			previousSessionModelRoleOverrides,
			preserveSessionAgentModelOverrides: options.preserveManualOverrides === true,
			preparedDefaultModelSelection,
			defaultChainPublished: false,
			defaultModelPublished: false,
			thinkingLevelPublished: false,
			publishedState: undefined,

			defaultModel,
			defaultThinkingLevel,
			defaultExplicitThinkingLevel: defaultResolution.explicitThinkingLevel,
			defaultActiveIndex,
			defaultResolutionSkips,
			defaultChain,
			modelRoles: nextModelRoles,
			agentModelOverrides: nextAgentModelOverrides,
			manualModelRoleOverrides,
			manualAgentModelOverrides,
			previousActiveModelProfile: options.session.getActiveModelProfile?.(),
			previousActivatedModelProfile: options.session.getActivatedModelProfile?.(),
			projectSourcedDefault: options.projectSourcedDefault === true,
			previousSessionDefaultModel: options.session.getSessionDefaultModelSelector?.(),
			previousDefaultFallbackRuntimeState: options.session.getDefaultFallbackRuntimeState?.(),
		};
	} catch (error) {
		try {
			restoreCanonicalVariantAfterPreparation(
				options.modelRegistry,
				options.session,
				previousCanonicalVariant,
				previousUserCanonicalVariantSelection,
				binding.sessionId,
				binding.generation,
				previousSessionAgentModelOverrides,
			);
		} catch (rollbackError) {
			throw incompleteModelProfileRollbackError("preparation", "profile preflight", error, [
				{ stage: "restore canonical model variant", error: rollbackError },
			]);
		}
		if (error instanceof ModelProfileCredentialError && !(error instanceof ModelProfileUnknownProviderError)) {
			// A disabled candidate with credentials won't appear in the missing list.
			error.hasDisabledCandidate = options.settings
				.get("disabledProviders")
				.some(provider => activationProviders.has(provider) || error.providers.includes(provider));
		}
		throw error;
	}
}

function modelProfileFailureReason(error: unknown, stage: string): string {
	try {
		if (error instanceof ModelProfileCredentialError) return "required credentials unavailable";
		if (error instanceof Error && error.message.startsWith("No API key for ")) return "credentials unavailable";
	} catch {
		// An exotic error getter must not replace the activation failure.
	}
	return stage.includes("settings") || stage.startsWith("persist ") || stage.endsWith(" setting")
		? "settings write failed"
		: "operation failed";
}

class ModelProfileActivationStageError extends Error {
	readonly stage: string;

	constructor(stage: string, error: unknown) {
		super(`${stage} (${modelProfileFailureReason(error, stage)})`, { cause: error });
		this.name = "ModelProfileActivationStageError";
		this.stage = stage;
	}
}

function incompleteModelProfileRollbackError(
	phase: "preparation" | "activation",
	stage: string,
	error: unknown,
	rollbackErrors: readonly { stage: string; error: unknown }[],
): AggregateError {
	const primary = new ModelProfileActivationStageError(stage, error);
	const incomplete = rollbackErrors.map(failure => new ModelProfileActivationStageError(failure.stage, failure.error));
	return new AggregateError(
		[primary, ...incomplete],
		`Model profile ${phase} failed at ${primary.message}; rollback incomplete: ${incomplete.map(failure => failure.message).join("; ")}. Prior state may be unverified.`,
	);
}

class ModelProfileActivationSupersededError extends Error {
	constructor() {
		super("Model profile activation superseded by a newer user model selection");
		this.name = "ModelProfileActivationSupersededError";
	}
}

function sameSerializedValue(left: unknown, right: unknown): boolean {
	return JSON.stringify(left) === JSON.stringify(right);
}

export function snapshotOverridePublication(publication: {
	revision: symbol;
	previousReplacement: symbol | undefined;
	previousRemovedKeys?: ReadonlySet<string>;
	value: unknown;
	entryRevisions: ReadonlyMap<string, symbol>;
}): PublishedOverrideSnapshot {
	return {
		override: publication.value as Readonly<Record<string, ModelSelectorValue>> | undefined,
		revision: publication.revision,
		previousReplacement: publication.previousReplacement,
		previousRemovedKeys: publication.previousRemovedKeys,
		entryRevisions: publication.entryRevisions,
	};
}

function preservedOverrideEntryRevisions(
	override: Readonly<Record<string, ModelSelectorValue>> | undefined,
	previousEntryRevisions: ReadonlyMap<string, symbol>,
): ReadonlyMap<string, symbol> | undefined {
	if (override === undefined) return undefined;
	const entryRevisions = new Map<string, symbol>();
	for (const key of Object.keys(override)) {
		entryRevisions.set(key, previousEntryRevisions.get(key) ?? Symbol());
	}
	return entryRevisions;
}

export function overrideOwnershipMatches(
	desired: Readonly<Record<string, ModelSelectorValue>> | undefined,
	desiredEntryRevisions: ReadonlyMap<string, symbol> | undefined,
	current: Readonly<Record<string, ModelSelectorValue>> | undefined,
	currentEntryRevisions: ReadonlyMap<string, symbol>,
): boolean {
	if (!util.isDeepStrictEqual(desired, current)) return false;
	if (desired === undefined) return true;
	const keys = Object.keys(desired);
	if (desiredEntryRevisions === undefined || currentEntryRevisions.size !== keys.length) return false;
	for (const key of keys) {
		if (desiredEntryRevisions.get(key) !== currentEntryRevisions.get(key)) return false;
	}
	return true;
}

export function restoredOverrideMatchesPrevious(
	restored: {
		override: Readonly<Record<string, ModelSelectorValue>> | undefined;
		entryRevisions: ReadonlyMap<string, symbol> | undefined;
	},
	previous: Readonly<Record<string, ModelSelectorValue>> | undefined,
	previousEntryRevisions: ReadonlyMap<string, symbol>,
): boolean {
	if (!util.isDeepStrictEqual(restored.override, previous)) return false;
	if (previous === undefined) return true;
	if (restored.entryRevisions === undefined) return false;
	const keys = Object.keys(previous);
	if (restored.entryRevisions.size !== keys.length) return false;
	for (const key of keys) {
		const previousToken = previousEntryRevisions.get(key);
		if (previousToken !== undefined && restored.entryRevisions.get(key) !== previousToken) return false;
	}
	return true;
}

export function restoreConcurrentProfileOverrides(
	previous: Readonly<Record<string, ModelSelectorValue>> | undefined,
	activated: Readonly<Record<string, ModelSelectorValue>> | undefined,
	current: Readonly<Record<string, ModelSelectorValue>> | undefined,
	previousEntryRevisions: ReadonlyMap<string, symbol> = new Map(),
	currentEntryRevisions: ReadonlyMap<string, symbol> = new Map(),
	activatedEntryRevisions?: ReadonlyMap<string, symbol>,
	{ ownsOmissions, removedKeys }: { ownsOmissions: boolean; removedKeys?: ReadonlySet<string> } = {
		ownsOmissions: true,
	},
): {
	override: Readonly<Record<string, ModelSelectorValue>> | undefined;
	entryRevisions: ReadonlyMap<string, symbol> | undefined;
} {
	const restored: Record<string, ModelSelectorValue> = {};
	const entryRevisions = new Map<string, symbol>();
	const keys = new Set([
		...Object.keys(previous ?? {}),
		...Object.keys(activated ?? {}),
		...Object.keys(current ?? {}),
	]);
	for (const key of keys) {
		const wasActivated = activated !== undefined && Object.hasOwn(activated, key);
		const isCurrent = current !== undefined && Object.hasOwn(current, key);
		const activatedToken = activatedEntryRevisions?.get(key);
		const currentToken = currentEntryRevisions.get(key);
		const ownedByActivation =
			isCurrent &&
			wasActivated &&
			(activatedEntryRevisions === undefined
				? sameSerializedValue(activated?.[key], current?.[key])
				: activatedToken !== undefined && currentToken === activatedToken);
		if (ownedByActivation) {
			if (previous !== undefined && Object.hasOwn(previous, key)) {
				restored[key] = previous[key]!;
				entryRevisions.set(key, previousEntryRevisions.get(key) ?? Symbol());
			}
			continue;
		}
		if (isCurrent) {
			restored[key] = current![key]!;
			entryRevisions.set(key, currentToken ?? Symbol());
			continue;
		}
		if (
			ownsOmissions &&
			!removedKeys?.has(key) &&
			!wasActivated &&
			previous !== undefined &&
			Object.hasOwn(previous, key)
		) {
			restored[key] = previous[key]!;
			entryRevisions.set(key, previousEntryRevisions.get(key) ?? Symbol());
		}
	}
	const baseline = ownsOmissions ? previous : current;
	const override = Object.keys(restored).length > 0 || baseline !== undefined ? restored : undefined;
	return { override, entryRevisions: override === undefined ? undefined : entryRevisions };
}

type ProfileOverrideRollback = {
	publication: PublishedOverrideSnapshot;
	previous: Readonly<Record<string, ModelSelectorValue>> | undefined;
	previousEntryRevisions: ReadonlyMap<string, symbol>;
};

// A newer publication may still roll back to a cancelled predecessor. Keep its undo data
// only while that predecessor's unique replacement token is reachable, never the session.
const cancelledProfileOverrides = new WeakMap<symbol, ProfileOverrideRollback>();

export function rollbackProfilePublication(
	settings: Pick<Settings, "rollbackOverrideReplacement">,
	path: "modelRoles" | "task.agentModelOverrides",
	publication: PublishedOverrideSnapshot | undefined,
	previous: Readonly<Record<string, ModelSelectorValue>> | undefined,
	previousEntryRevisions: ReadonlyMap<string, symbol>,
	current: Readonly<Record<string, ModelSelectorValue>> | undefined,
	currentEntryRevisions: ReadonlyMap<string, symbol>,
) {
	if (!publication) return { override: current, entryRevisions: currentEntryRevisions };
	let undo: ProfileOverrideRollback = { publication, previous, previousEntryRevisions };
	for (;;) {
		const { revision, previousReplacement, override, entryRevisions } = undo.publication;
		const ownership = settings.rollbackOverrideReplacement(path, undo.publication);
		if (!ownership.ownsOmissions) {
			// The successor owns its entire snapshot, including inherited entries.
			cancelledProfileOverrides.set(revision, undo);
			return { override: current, entryRevisions: currentEntryRevisions };
		}
		const restored = restoreConcurrentProfileOverrides(
			undo.previous,
			override,
			current,
			undo.previousEntryRevisions,
			currentEntryRevisions,
			entryRevisions,
			ownership,
		);
		// Fold cancelled predecessors into the same write so listeners never observe a cancelled profile.
		const predecessor = previousReplacement && cancelledProfileOverrides.get(previousReplacement);
		if (!predecessor) return restored;
		cancelledProfileOverrides.delete(predecessor.publication.revision);
		undo = predecessor;
		current = restored.override;
		currentEntryRevisions = restored.entryRevisions ?? new Map();
	}
}

// The installed-role baseline belongs to one session, unlike the shared Settings maps.
// Only a matching installed snapshot can link two publications of that session.
const cancelledProfileInstallations = new WeakMap<
	symbol,
	{
		published: AgentSessionProfileInstalledOverrideState;
		previous: AgentSessionProfileInstalledOverrideState;
	}
>();

function rollbackProfileInstallation(
	prepared: PreparedModelProfileActivation,
	markerMatches: boolean,
): AgentSessionProfileInstalledOverrideState | undefined {
	let previous = prepared.previousProfileInstalledOverrideState;
	if (!previous) return undefined;
	const publication = prepared.publishedState;
	if (!publication) return markerMatches ? previous : undefined;
	const published = publication.profileInstalledOverrideState;
	const revision = publication.modelRolesPublication?.revision;
	const tracked = revision !== undefined && published?.modelRolesOverrideRevision === revision;
	const current = prepared.session.getProfileInstalledOverrideState?.();
	if (!util.isDeepStrictEqual(current, published)) {
		if (tracked && current?.modelRolesOverrideRevision !== revision) {
			cancelledProfileInstallations.set(revision, { published, previous });
		}
		return undefined;
	}
	if (!tracked && !markerMatches) return undefined;
	while (previous.modelRolesOverrideRevision) {
		const predecessor = cancelledProfileInstallations.get(previous.modelRolesOverrideRevision);
		if (!predecessor || !util.isDeepStrictEqual(previous, predecessor.published)) break;
		cancelledProfileInstallations.delete(previous.modelRolesOverrideRevision);
		previous = predecessor.previous;
	}
	return previous;
}

// A shared role becomes visible to sibling sessions inside Settings.override(),
// before delegation sync and before installation is confirmed. Bind provenance
// to the entry token up front, independently of authority to undo the write.
interface ProfileAgentRoute {
	profile: string;
	baselineRevision?: symbol;
}
const profileAgentRoutes = new WeakMap<symbol, ProfileAgentRoute>();

export function profileAgentRoute(revision: symbol | undefined): ProfileAgentRoute | undefined {
	return revision === undefined ? undefined : profileAgentRoutes.get(revision);
}

export function publishProfileAgentOverrides(
	prepared: PreparedModelProfileActivation,
	revision = Symbol(),
	claimOmissions = true,
) {
	const claimedKeys = Object.keys(prepared.agentModelOverrides);
	const entryRevisions = new Map<string, symbol>();
	for (const role of claimedKeys) {
		const token = Symbol();
		entryRevisions.set(role, token);
		const previous = prepared.previousAgentModelOverrideEntryRevisions.get(role);
		const installed = prepared.previousProfileInstalledOverrideState;
		const baseline = prepared.baseAgentModelOverrides[role];
		let baselineRevision: symbol | undefined;
		if (baseline !== undefined) {
			if (
				installed?.agentModelOverrides.has(role) &&
				selectorValuesEqual(baseline, installed.agentModelOverrides.get(role))
			) {
				// Reapplying our own route keeps the original baseline, not our last publication.
				baselineRevision = profileAgentRoute(
					installed.installedAgentModelOverrideEntryRevisions?.get(role),
				)?.baselineRevision;
			} else if (
				profileAgentRoute(previous) &&
				selectorValuesEqual(baseline, prepared.previousAgentModelOverridesOverride?.[role])
			) {
				baselineRevision = previous;
			}
		}
		profileAgentRoutes.set(token, { profile: prepared.profileName, baselineRevision });
	}
	return prepared.settings.override(
		"task.agentModelOverrides",
		{ ...prepared.baseAgentModelOverrides, ...prepared.agentModelOverrides },
		revision,
		{ claimedKeys, claimOmissions, entryRevisions },
	);
}

function capturePublishedModelProfileActivationState(
	prepared: PreparedModelProfileActivation,
	publishedOverrides: {
		modelRoles?: PublishedOverrideSnapshot;
		agentModelOverrides?: PublishedOverrideSnapshot;
	} = {},
): PublishedModelProfileActivationState {
	return {
		modelRolesPublication: publishedOverrides.modelRoles,
		agentModelOverridesPublication: publishedOverrides.agentModelOverrides,
		model: prepared.session.model,
		thinkingLevel: prepared.session.thinkingLevel,
		thinkingIntentRevision: prepared.session.getThinkingLevelMutationRevision?.(),
		defaultChainState: prepared.session.getConfiguredModelChainState?.("default"),
		defaultFallbackRuntimeState: prepared.session.getDefaultFallbackRuntimeState?.(),
		activeModelProfile: prepared.session.getActiveModelProfile?.(),
		activatedModelProfile: prepared.session.getActivatedModelProfile?.(),
		profileInstalledOverrideState: prepared.session.getProfileInstalledOverrideState?.(),
		sessionDefaultModel: prepared.session.getSessionDefaultModelSelector?.(),
	};
}

function retireSessionAgentModelsForActivation(prepared: PreparedModelProfileActivation): void {
	assertProfileSessionIdentity(prepared);
	if (prepared.preserveSessionAgentModelOverrides || !prepared.previousSessionAgentModelOverrides) return;
	const lifecycle = prepared.session.sessionLifecycle;
	if (
		prepared.session.sessionId !== prepared.binding.sessionId ||
		lifecycle?.generation !== prepared.binding.generation ||
		lifecycle?.transitioning ||
		lifecycle?.disposed ||
		prepared.session.getSessionAgentModelOverrideState?.().revision !==
			prepared.previousSessionAgentModelOverrides.revision
	) {
		throw new Error("Session agent role intent changed while preparing profile activation");
	}
	prepared.session.retireSessionAgentModelOverrides?.({ includeRestored: true });
	prepared.retiredSessionAgentModelRevision = prepared.session.getSessionAgentModelOverrideState?.().revision;
}

function restoreSessionAgentModelsForActivation(prepared: PreparedModelProfileActivation): void {
	if (prepared.previousSessionAgentModelOverrides && prepared.retiredSessionAgentModelRevision !== undefined) {
		prepared.session.restoreSessionAgentModelOverrides?.(
			prepared.previousSessionAgentModelOverrides,
			prepared.retiredSessionAgentModelRevision,
		);
	}
}

/** Publish the prepared model selection and role layer without awaiting. */
export function publishPreparedModelProfileActivation(
	prepared: PreparedModelProfileActivation,
	options: Pick<
		ApplyModelProfileActivationOptions,
		"preserveDefaultModelSelection" | "preserveLiveModelSelection" | "thinkingLevelOverride"
	> = {},
	sessionProfileState?: ModelProfileSessionStatePatch,
): void {
	retireSessionAgentModelsForActivation(prepared);
	if (!options.preserveDefaultModelSelection && (prepared.preparedDefaultModelSelection || !prepared.defaultModel)) {
		const ownedDefaultChain =
			prepared.defaultChain.length > 0
				? prepared.defaultChain
				: (prepared.previousDefaultChain ??
					(prepared.previousModel ? [formatModelString(prepared.previousModel)] : []));
		if (ownedDefaultChain.length > 0) {
			prepared.defaultChainPublished = true;
			prepared.session.setConfiguredModelChain(
				"default",
				ownedDefaultChain,
				"profile-activation",
				prepared.profileName,
				true,
				undefined,
				sessionProfileState,
			);
			if (prepared.defaultActiveIndex !== undefined) {
				prepared.session.seedDefaultFallbackResolution?.(
					prepared.defaultActiveIndex,
					prepared.defaultResolutionSkips,
				);
			}
		}
	}
	if (
		!options.preserveDefaultModelSelection &&
		!options.preserveLiveModelSelection &&
		prepared.preparedDefaultModelSelection
	) {
		prepared.defaultModelPublished = true;
		prepared.defaultModelPublishedUsageSequence = prepared.session.beginModelSelectionUsage?.();
		if (!prepared.session.commitPreparedProfileModelSelection) {
			throw new Error("Session cannot commit a prepared profile model selection");
		}
		prepared.session.commitPreparedProfileModelSelection(prepared.preparedDefaultModelSelection);
		prepared.thinkingLevelPublished = true;
		(prepared.session.modelRegistry ?? prepared.modelRegistry).seedCanonicalVariant?.(
			prepared.session.sessionId,
			prepared.defaultModel!,
		);
		prepared.session.recordResumeDefaultModel?.(`${prepared.defaultModel!.provider}/${prepared.defaultModel!.id}`);
	}
	if (!prepared.defaultModel && options.thinkingLevelOverride !== undefined) {
		prepared.session.setThinkingLevel?.(options.thinkingLevelOverride);
		prepared.thinkingLevelPublished = true;
	}
	const modelRolesPublication = prepared.settings.override(
		"modelRoles",
		{
			...prepared.baseModelRoles,
			...prepared.modelRoles,
		},
		Symbol(),
		{ claimedKeys: Object.keys(prepared.modelRoles), claimOmissions: true },
	);
	const agentModelOverridesPublication = publishProfileAgentOverrides(prepared);
	const publishedModelRoles = snapshotOverridePublication(modelRolesPublication);
	const publishedAgentModelOverrides = snapshotOverridePublication(agentModelOverridesPublication);
	prepared.session.setActiveModelProfile?.(prepared.profileName, true, prepared.projectSourcedDefault);
	prepared.session.noteProfileInstalledOverrides?.(
		Object.keys(prepared.modelRoles),
		Object.keys(prepared.agentModelOverrides),
		prepared.previousModel,
		{ modelRoles: prepared.baseModelRoles, agentModelOverrides: prepared.baseAgentModelOverrides },
		{ modelRoles: prepared.modelRoles, agentModelOverrides: prepared.agentModelOverrides },
		{
			modelRoles: [...prepared.manualModelRoleOverrides],
			agentModelOverrides: [...prepared.manualAgentModelOverrides],
		},
		prepared.defaultChain,
		{
			...(publishedModelRoles.revision !== undefined
				? { modelRolesOverrideRevision: publishedModelRoles.revision }
				: {}),
			...(publishedAgentModelOverrides.revision !== undefined
				? { agentModelOverridesOverrideRevision: publishedAgentModelOverrides.revision }
				: {}),
			modelRoleEntryRevisions: publishedModelRoles.entryRevisions,
			agentModelOverrideEntryRevisions: publishedAgentModelOverrides.entryRevisions,
		},
	);
	prepared.publishedState = capturePublishedModelProfileActivationState(prepared, {
		modelRoles: publishedModelRoles,
		agentModelOverrides: publishedAgentModelOverrides,
	});
}

/**
 * Record a published profile DEFAULT in the model usage order. Call synchronously
 * once the enclosing publication finalized, before any await: a user selection
 * made while a later step (such as a consumer lease) is pending must stay the
 * most recent usage instead of being overtaken by this older profile choice.
 */
export function recordPublishedModelProfileActivationUsage(prepared: PreparedModelProfileActivation): void {
	const sequence = prepared.defaultModelPublishedUsageSequence;
	if (!prepared.defaultModelPublished || !prepared.preparedDefaultModelSelection || sequence === undefined) return;
	prepared.session.recordModelSelectionUsage?.(prepared.preparedDefaultModelSelection.model, sequence);
}

export async function finishPreparedModelProfileActivation(
	prepared: PreparedModelProfileActivation,
	options: { strictModelSelection?: boolean } = {},
): Promise<void> {
	if (prepared.defaultModelPublished && prepared.preparedDefaultModelSelection) {
		try {
			await prepared.session.finishPreparedProfileModelSelection?.(prepared.preparedDefaultModelSelection);
		} catch (error) {
			if (options.strictModelSelection) throw error;
			logger.warn("Failed to refresh session tools after model profile activation", {
				profile: prepared.profileName,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	try {
		await prepared.session.syncEagerDelegation?.();
	} catch (error) {
		logger.warn("Failed to sync eager delegation after model profile activation", {
			profile: prepared.profileName,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

async function persistPreparedModelProfileActivation(
	prepared: PreparedModelProfileActivation,
	options: ApplyModelProfileActivationOptions,
): Promise<void> {
	const { session, settings } = prepared;
	const assertCurrent = () => {
		options.signal?.throwIfAborted();
		const lifecycle = session.sessionLifecycle;
		if (
			session.sessionId !== prepared.binding.sessionId ||
			!profileSessionIdentityIsCurrent(prepared) ||
			lifecycle?.generation !== prepared.binding.generation ||
			lifecycle?.transitioning ||
			lifecycle?.disposed ||
			options.isCurrent?.() === false ||
			(options.isCurrent === undefined &&
				session.getUserModelSelectionRevision?.() !== prepared.binding.userSelectionRevision)
		) {
			throw new Error("Session changed or profile activation was superseded");
		}
	};
	const assertPreparedCurrent = () => {
		assertCurrent();
		if (
			(!prepared.preserveSessionAgentModelOverrides &&
				session.getSessionAgentModelOverrideState?.().revision !==
					prepared.previousSessionAgentModelOverrides?.revision) ||
			session.model !== prepared.previousModel ||
			session.thinkingLevel !== prepared.previousThinkingLevel ||
			!util.isDeepStrictEqual(settings.getOverride("modelRoles"), prepared.previousModelRolesOverride) ||
			!util.isDeepStrictEqual(
				settings.getOverride("task.agentModelOverrides"),
				prepared.previousAgentModelOverridesOverride,
			)
		) {
			throw new Error("Session model or role intent changed while preparing profile activation");
		}
	};
	const assertPreparationCurrent = () => {
		assertPreparedCurrent();
		const actual = {
			modelRoles: settings.getOverride("modelRoles"),
			agentOverrides: settings.getOverride("task.agentModelOverrides"),
			globalRoles: settings.getGlobal("modelRoles"),
			globalAgentOverrides: settings.getGlobal("task.agentModelOverrides"),
			globalThinking: settings.getGlobal("defaultThinkingLevel"),
		};
		if (!util.isDeepStrictEqual(actual, prepared.binding.settingsIntent))
			throw new Error("Settings role or thinking intent changed while preparing profile activation");
		options.validateCurrent?.(false);
	};
	try {
		assertPreparationCurrent();
		if (!session.dispose) throw new Error("Session cannot fail closed after a committed profile activation");
		if (!prepared.defaultModel && options.thinkingLevelOverride !== undefined && !session.setThinkingLevel)
			throw new Error("Session cannot publish a role-only profile thinking override");
		if (options.deferRuntimePublication) throw new Error("Persistent profile activation cannot defer publication");
		if (prepared.defaultModel && !options.preserveDefaultModelSelection && !options.preserveLiveModelSelection) {
			const thinking = options.thinkingLevelOverride ?? prepared.defaultThinkingLevel;
			prepared.preparedDefaultModelSelection = await session.prepareModelSelectionForProfileActivation?.(
				prepared.defaultModel,
				thinking,
				options.signal,
				{ validateCredentials: true },
			);
			if (!prepared.preparedDefaultModelSelection || !session.commitPreparedProfileModelSelection) {
				throw new Error("Session cannot prepare a synchronous profile model selection");
			}
		}
		assertPreparationCurrent();
		const extraPatches: SettingsAtomicPatch[] = [
			{ path: "modelRoles", op: "set", value: {} },
			{ path: "task.agentModelOverrides", op: "set", value: {} },
		];
		const effectiveThinking = options.thinkingLevelOverride ?? prepared.defaultThinkingLevel;
		if (
			prepared.defaultThinkingLevel !== undefined &&
			prepared.defaultThinkingLevel !== ThinkingLevel.Inherit &&
			effectiveThinking !== undefined &&
			effectiveThinking !== ThinkingLevel.Inherit
		) {
			extraPatches.push({ path: "defaultThinkingLevel", op: "set", value: effectiveThinking });
		}
		const commit = await commitDurableModelProfileOwnershipWithResult(
			settings,
			{ kind: "profile", profile: prepared.profileName },
			extraPatches,
			assertPreparationCurrent,
			options.observedOwnership ?? prepared.observedOwnership,
			(current, ownership) => {
				const previousState = prepared.previousSessionModelProfileState;
				if (previousState?.sessionScoped !== true) return [];
				const digest = createModelProfileActivationReceiptDigest({
					sessionId: session.sessionManager?.getSessionId?.() ?? session.sessionId,
					transcriptIdentity: modelProfileMaterializationTranscriptIdentity(
						session.sessionManager?.getSessionFile?.(),
					),
					previousChainEntryId:
						session.sessionManager?.getModelProfileMaterializationKey?.() ??
						(session.sessionManager?.getBranch
							? readConfiguredModelChainEntryId(session.sessionManager.getBranch())
							: undefined),
					ownershipVersion: ownership.version,
					marker: ownership.marker,
					stateFingerprint: canonicalizeSessionModelProfileState(previousState),
				});
				return attachModelProfileActivationReceipt(current, extraPatches, digest);
			},
		);
		prepared.committedOwnership = commit.ownership;
		// Settings win first; the transcript is a separate commit, never a global transaction.
		// Neither a failed batch nor a superseding request compensates this durable winner.
		const assertCommittedCurrent = () => {
			assertPreparedCurrent();
			if (
				!util.isDeepStrictEqual(readDurableModelProfileOwnership(settings), commit.ownership) ||
				!util.isDeepStrictEqual(settings.getGlobal("modelRoles"), {}) ||
				!util.isDeepStrictEqual(settings.getGlobal("task.agentModelOverrides"), {}) ||
				(extraPatches.some(patch => patch.path === "defaultThinkingLevel") &&
					settings.getGlobal("defaultThinkingLevel") !== effectiveThinking)
			)
				throw new Error("Durable profile application was superseded before runtime publication");
			options.validateCurrent?.(true);
		};
		assertCommittedCurrent();
		publishPreparedModelProfileActivation(prepared, options, {
			kind: "record",
			profileName: prepared.profileName,
			sessionScoped: false,
		});
		assertCurrent();
		recordPublishedModelProfileActivationUsage(prepared);
		options.onRuntimePublished?.();
	} catch (error) {
		if (prepared.committedOwnership) {
			// dispose marks the session closed synchronously. Do not await its drain
			// while the caller still owns the selection lease that drain must join.
			try {
				void session.dispose?.().catch(disposalError => {
					logger.warn("Committed profile activation session teardown failed", { error: String(disposalError) });
				});
			} catch (disposalError) {
				logger.warn("Committed profile activation session teardown failed", { error: String(disposalError) });
			}
			throw new ModelProfileApplyCommittedError(prepared.profileName, prepared.committedOwnership.version, error);
		}
		try {
			await rollbackPreparedModelProfileActivation(prepared, {
				...options,
				persistDefault: false,
				isCurrent: () => false,
			});
		} catch (rollbackError) {
			throw incompleteModelProfileRollbackError("activation", "durable ownership commit", error, [
				{ stage: "restore preparation", error: rollbackError },
			]);
		}
		throw error;
	}
	await finishPreparedModelProfileActivation(prepared);
}

export async function applyPreparedModelProfileActivation(
	prepared: PreparedModelProfileActivation,
	options: ApplyModelProfileActivationOptions = {},
): Promise<void> {
	if (options.persistDefault) {
		await persistPreparedModelProfileActivation(prepared, options);
		prepared.session.recordActivatedModelProfile?.(prepared.profileName, false);
		return;
	}
	const recordSessionScoped = options.recordSessionScoped ?? true;
	let activationStage = "model preparation";
	let runtimePublicationStarted = false;
	let modelMutationStarted = false;
	let modelMutationUsageSequence: number | undefined;
	let overridesChanged = false;
	let modelRolesChanged = false;
	let defaultChainChanged = false;
	let resumeDefaultChanged = false;
	let activatedDefaultChainState: ConfiguredModelChainState | undefined;
	let activatedFallbackRuntimeState: DefaultFallbackRuntimeState | undefined;
	let activatedModelRolesPublication: PublishedOverrideSnapshot | undefined;
	let activatedAgentModelOverridesPublication: PublishedOverrideSnapshot | undefined;
	let activatedProfileInstalledOverrideState: AgentSessionProfileInstalledOverrideState | undefined;
	let activatedResumeDefaultModel: string | undefined;

	try {
		if (
			!options.deferRuntimePublication &&
			!options.preserveDefaultModelSelection &&
			!options.preserveLiveModelSelection &&
			prepared.defaultModel
		) {
			prepared.preparedDefaultModelSelection = await prepared.session.prepareModelSelectionForProfileActivation?.(
				prepared.defaultModel,
				options.thinkingLevelOverride ?? prepared.defaultThinkingLevel,
				options.signal,
				{ validateCredentials: true },
			);
			if (!prepared.preparedDefaultModelSelection || !prepared.session.commitPreparedProfileModelSelection)
				throw new Error("Session cannot prepare a synchronous profile model selection");
		}
		options.signal?.throwIfAborted();
		options.validateCurrent?.(false);
		if (options.isCurrent?.() === false) throw new ModelProfileActivationSupersededError();
		assertProfileSessionIdentity(prepared);
		// No await from the first runtime mutation through the complete publication receipt.
		runtimePublicationStarted = true;
		if (!options.deferRuntimePublication) retireSessionAgentModelsForActivation(prepared);
		activationStage = "default chain";
		if (!options.deferRuntimePublication && !options.preserveDefaultModelSelection) {
			const ownedDefaultChain =
				prepared.defaultChain.length > 0
					? prepared.defaultChain
					: (prepared.previousDefaultChain ??
						(prepared.previousModel ? [formatModelString(prepared.previousModel)] : []));
			if (ownedDefaultChain.length > 0) {
				defaultChainChanged = true;
				prepared.defaultChainPublished = true;
				prepared.session.setConfiguredModelChain(
					"default",
					ownedDefaultChain,
					"profile-activation",
					prepared.profileName,
					true,
					undefined,
					{ kind: "record", profileName: prepared.profileName, sessionScoped: recordSessionScoped },
				);
				if (prepared.defaultActiveIndex !== undefined) {
					prepared.session.seedDefaultFallbackResolution?.(
						prepared.defaultActiveIndex,
						prepared.defaultResolutionSkips,
					);
				}
				activatedDefaultChainState = prepared.session.getConfiguredModelChainState?.("default");
				activatedFallbackRuntimeState = prepared.session.getDefaultFallbackRuntimeState?.();
			}
		}
		if (
			!options.deferRuntimePublication &&
			!options.preserveDefaultModelSelection &&
			!options.preserveLiveModelSelection &&
			prepared.defaultModel
		) {
			activationStage = "model selection";
			const selection = prepared.preparedDefaultModelSelection;
			if (!selection || !prepared.session.commitPreparedProfileModelSelection)
				throw new Error("Session cannot publish a synchronous profile model selection");
			modelMutationStarted = true;
			prepared.defaultModelPublished = true;
			modelMutationUsageSequence = prepared.session.beginModelSelectionUsage?.();
			prepared.session.commitPreparedProfileModelSelection(selection);
			prepared.thinkingLevelPublished = true;
		}
		if (!options.deferRuntimePublication) {
			activationStage = "model role overrides";
			const modelRolesPublication = prepared.settings.override(
				"modelRoles",
				{
					...prepared.baseModelRoles,
					...prepared.modelRoles,
				},
				Symbol(),
				{ claimedKeys: Object.keys(prepared.modelRoles), claimOmissions: true },
			);
			activatedModelRolesPublication = snapshotOverridePublication(modelRolesPublication);
			modelRolesChanged = true;
			activationStage = "agent role overrides";
			const agentModelOverridesPublication = publishProfileAgentOverrides(prepared);
			activatedAgentModelOverridesPublication = snapshotOverridePublication(agentModelOverridesPublication);
			overridesChanged = true;
		}
		if (options.isCurrent && !options.isCurrent()) throw new ModelProfileActivationSupersededError();
		if (!options.deferRuntimePublication) {
			activationStage = "active profile marker";
			prepared.session.setActiveModelProfile?.(prepared.profileName, true, prepared.projectSourcedDefault);
			activationStage = "installed role tracking";
			prepared.session.noteProfileInstalledOverrides?.(
				Object.keys(prepared.modelRoles),
				Object.keys(prepared.agentModelOverrides),
				prepared.previousModel,
				{ modelRoles: prepared.baseModelRoles, agentModelOverrides: prepared.baseAgentModelOverrides },
				{ modelRoles: prepared.modelRoles, agentModelOverrides: prepared.agentModelOverrides },
				{
					modelRoles: [...prepared.manualModelRoleOverrides],
					agentModelOverrides: [...prepared.manualAgentModelOverrides],
				},
				prepared.defaultChain,
				{
					...(activatedModelRolesPublication?.revision !== undefined
						? { modelRolesOverrideRevision: activatedModelRolesPublication.revision }
						: {}),
					...(activatedAgentModelOverridesPublication?.revision !== undefined
						? { agentModelOverridesOverrideRevision: activatedAgentModelOverridesPublication.revision }
						: {}),
					...(activatedModelRolesPublication !== undefined
						? { modelRoleEntryRevisions: activatedModelRolesPublication.entryRevisions }
						: {}),
					...(activatedAgentModelOverridesPublication !== undefined
						? { agentModelOverrideEntryRevisions: activatedAgentModelOverridesPublication.entryRevisions }
						: {}),
				},
			);
			activatedProfileInstalledOverrideState = prepared.session.getProfileInstalledOverrideState?.();
		}
		if (
			!options.deferRuntimePublication &&
			!options.preserveDefaultModelSelection &&
			!options.preserveLiveModelSelection &&
			prepared.defaultModel
		) {
			activationStage = "canonical model variant";
			prepared.modelRegistry.seedCanonicalVariant?.(prepared.session.sessionId, prepared.defaultModel);
			resumeDefaultChanged = true;
			activationStage = "resume default model";
			activatedResumeDefaultModel = `${prepared.defaultModel.provider}/${prepared.defaultModel.id}`;
			prepared.session.recordResumeDefaultModel?.(activatedResumeDefaultModel);
		}
		if (!options.deferRuntimePublication && !prepared.defaultModel && options.thinkingLevelOverride !== undefined) {
			activationStage = "role-only thinking override";
			prepared.session.setThinkingLevel?.(options.thinkingLevelOverride);
			prepared.thinkingLevelPublished = true;
		}
		prepared.publishedState = capturePublishedModelProfileActivationState(prepared, {
			...(activatedModelRolesPublication ? { modelRoles: activatedModelRolesPublication } : {}),
			...(activatedAgentModelOverridesPublication
				? { agentModelOverrides: activatedAgentModelOverridesPublication }
				: {}),
		});
		if (!options.deferRuntimePublication) {
			options.onRuntimePublished?.();
			activationStage = "session tool refresh";
			await finishPreparedModelProfileActivation(prepared, { strictModelSelection: true });
			assertProfileSessionIdentity(prepared);
			options.signal?.throwIfAborted();
			if (options.isCurrent?.() === false) throw new ModelProfileActivationSupersededError();
			prepared.session.recordActivatedModelProfile?.(prepared.profileName, recordSessionScoped);
		}
	} catch (error) {
		const activationWasCancelled =
			error instanceof ModelProfileActivationSupersededError ||
			(!runtimePublicationStarted && !options.signal?.aborted && options.isCurrent?.() === false);
		if (!runtimePublicationStarted || prepared.publishedState) {
			try {
				await rollbackPreparedModelProfileActivation(prepared, {
					...options,
					isCurrent: runtimePublicationStarted ? options.isCurrent : () => false,
				});
			} catch (rollbackError) {
				throw incompleteModelProfileRollbackError("activation", activationStage, error, [
					{ stage: "restore runtime publication", error: rollbackError },
				]);
			}
			if (activationWasCancelled) return;
			throw error;
		}
		const identityIsCurrent = () => profileSessionIdentityIsCurrent(prepared);
		const selectionIsCurrent = () => identityIsCurrent() && options.isCurrent?.() !== false;
		if (
			selectionIsCurrent() &&
			prepared.session.sessionId === prepared.binding.sessionId &&
			prepared.session.sessionLifecycle?.generation === prepared.binding.generation &&
			!prepared.session.sessionLifecycle?.transitioning &&
			!prepared.session.sessionLifecycle?.disposed
		) {
			restoreSessionAgentModelsForActivation(prepared);
		}
		const shouldRestoreFallbackRuntimeState =
			prepared.previousDefaultFallbackRuntimeState !== undefined &&
			(selectionIsCurrent() ||
				sameSerializedValue(prepared.session.getDefaultFallbackRuntimeState?.(), activatedFallbackRuntimeState));
		let modelRollbackSelectionRevision: number | undefined;
		let modelRollbackSelectionWasCurrent = false;
		const rollbackErrors: Array<{ stage: string; error: unknown }> = [];
		const restore = (stage: string, action: () => void): void => {
			try {
				action();
			} catch (rollbackError) {
				rollbackErrors.push({ stage, error: rollbackError });
			}
		};
		if (modelRolesChanged && identityIsCurrent()) {
			const currentModelRoles = prepared.settings.getOverride("modelRoles");
			const currentModelRoleEntryRevisions = prepared.settings.getOverrideEntryRevisions("modelRoles");
			const restoredModelRoles = rollbackProfilePublication(
				prepared.settings,
				"modelRoles",
				activatedModelRolesPublication,
				prepared.previousModelRolesOverride,
				prepared.previousModelRoleEntryRevisions,
				currentModelRoles,
				currentModelRoleEntryRevisions,
			);
			if (
				!overrideOwnershipMatches(
					restoredModelRoles.override,
					restoredModelRoles.entryRevisions,
					currentModelRoles,
					currentModelRoleEntryRevisions,
				)
			) {
				const restoredRevision = restoredOverrideMatchesPrevious(
					restoredModelRoles,
					prepared.previousModelRolesOverride,
					prepared.previousModelRoleEntryRevisions,
				)
					? prepared.previousModelRolesOverrideRevision
					: Symbol();
				restore("restore model role overrides", () =>
					restoredModelRoles.override === undefined
						? prepared.settings.clearOverride("modelRoles", { preserveReplacement: true })
						: prepared.settings.override("modelRoles", restoredModelRoles.override, restoredRevision, {
								claimedKeys: Object.keys(restoredModelRoles.override),
								...(restoredModelRoles.entryRevisions
									? { entryRevisions: restoredModelRoles.entryRevisions }
									: {}),
							}),
				);
			}
		}
		if (overridesChanged && identityIsCurrent()) {
			const currentAgentModelOverrides = prepared.settings.getOverride("task.agentModelOverrides");
			const currentAgentModelOverrideEntryRevisions =
				prepared.settings.getOverrideEntryRevisions("task.agentModelOverrides");
			const restoredAgentModelOverrides = rollbackProfilePublication(
				prepared.settings,
				"task.agentModelOverrides",
				activatedAgentModelOverridesPublication,
				prepared.previousAgentModelOverridesOverride,
				prepared.previousAgentModelOverrideEntryRevisions,
				currentAgentModelOverrides,
				currentAgentModelOverrideEntryRevisions,
			);
			if (
				!overrideOwnershipMatches(
					restoredAgentModelOverrides.override,
					restoredAgentModelOverrides.entryRevisions,
					currentAgentModelOverrides,
					currentAgentModelOverrideEntryRevisions,
				)
			) {
				const restoredRevision = restoredOverrideMatchesPrevious(
					restoredAgentModelOverrides,
					prepared.previousAgentModelOverridesOverride,
					prepared.previousAgentModelOverrideEntryRevisions,
				)
					? prepared.previousAgentModelOverridesOverrideRevision
					: Symbol();
				restore("restore agent role overrides", () =>
					restoredAgentModelOverrides.override === undefined
						? prepared.settings.clearOverride("task.agentModelOverrides", { preserveReplacement: true })
						: prepared.settings.override(
								"task.agentModelOverrides",
								restoredAgentModelOverrides.override,
								restoredRevision,
								{
									claimedKeys: Object.keys(restoredAgentModelOverrides.override),
									...(restoredAgentModelOverrides.entryRevisions
										? { entryRevisions: restoredAgentModelOverrides.entryRevisions }
										: {}),
								},
							),
				);
			}
		}
		if (modelMutationStarted && selectionIsCurrent()) {
			modelRollbackSelectionWasCurrent = selectionIsCurrent();
			modelRollbackSelectionRevision = prepared.session.getUserModelSelectionRevision?.();
			try {
				if (prepared.session.restoreModelSelectionForRollback) {
					await prepared.session.restoreModelSelectionForRollback(
						prepared.previousModel,
						prepared.previousThinkingLevel,
					);
				} else if (prepared.previousModel) {
					await prepared.session.setModelTemporary(prepared.previousModel, prepared.previousThinkingLevel, {
						cause: "rollback",
						shouldMutate: selectionIsCurrent,
					});
				} else {
					throw new Error("Model-less profile activation rollback is unavailable");
				}
			} catch (rollbackError) {
				rollbackErrors.push({ stage: "restore live model", error: rollbackError });
			}
		}
		if (
			resumeDefaultChanged &&
			selectionIsCurrent() &&
			sameSerializedValue(prepared.session.getSessionDefaultModelSelector?.(), activatedResumeDefaultModel)
		) {
			restore("restore resume default", () =>
				prepared.session.recordResumeDefaultModel?.(prepared.previousSessionDefaultModel),
			);
		}
		if (
			defaultChainChanged &&
			identityIsCurrent() &&
			(selectionIsCurrent() ||
				sameSerializedValue(prepared.session.getConfiguredModelChainState?.("default"), activatedDefaultChainState))
		) {
			const previousChain = prepared.previousDefaultChainState;
			restore("restore default chain", () =>
				prepared.session.setConfiguredModelChain(
					"default",
					previousChain?.entries ??
						prepared.previousDefaultChain ??
						(prepared.previousModel ? [`${prepared.previousModel.provider}/${prepared.previousModel.id}`] : []),
					previousChain?.origin ?? "rollback",
					previousChain?.identity,
					previousChain?.explicitHead ?? true,
					previousChain?.preserveGlobalProfile,
					{ kind: "restore", state: prepared.previousSessionModelProfileState ?? null },
				),
			);
		}
		const userSelectionChangedDuringModelRollback =
			modelRollbackSelectionRevision !== undefined
				? prepared.session.getUserModelSelectionRevision?.() !== modelRollbackSelectionRevision
				: modelRollbackSelectionWasCurrent && !selectionIsCurrent();
		if (identityIsCurrent() && shouldRestoreFallbackRuntimeState && !userSelectionChangedDuringModelRollback) {
			restore("restore fallback runtime", () =>
				prepared.session.restoreDefaultFallbackRuntimeState?.(prepared.previousDefaultFallbackRuntimeState!),
			);
		}
		if (selectionIsCurrent()) {
			restore("restore active profile", () =>
				prepared.session.setActiveModelProfile?.(
					prepared.previousActiveModelProfile,
					prepared.previousActivatedModelProfile === prepared.previousActiveModelProfile,
					prepared.previousProfileInstalledOverrideState?.projectSourcedActivation === true,
				),
			);
		}
		if (
			prepared.previousProfileInstalledOverrideState &&
			identityIsCurrent() &&
			(selectionIsCurrent() ||
				(activatedProfileInstalledOverrideState !== undefined &&
					util.isDeepStrictEqual(
						prepared.session.getProfileInstalledOverrideState?.(),
						activatedProfileInstalledOverrideState,
					)))
		) {
			restore("restore installed role tracking", () =>
				prepared.session.restoreProfileInstalledOverrideState?.(prepared.previousProfileInstalledOverrideState!),
			);
		}
		restore("restore canonical model variant", () =>
			restoreCanonicalVariantAfterPreparation(
				prepared.modelRegistry,
				prepared.session,
				prepared.previousCanonicalVariant,
				prepared.previousUserCanonicalVariantSelection,
				prepared.binding.sessionId,
				prepared.binding.generation,
				prepared.previousSessionAgentModelOverrides,
			),
		);
		if (rollbackErrors.length > 0) {
			throw incompleteModelProfileRollbackError("activation", activationStage, error, rollbackErrors);
		}
		if (activationWasCancelled) return;
		throw error;
	}
	// Record the profile DEFAULT only after the activation fully succeeded: a failed
	// or superseded switch rolls back (or yields) without touching the usage order.
	// A newer choice recorded while the activation awaited keeps the MRU head.
	if (modelMutationStarted && prepared.defaultModel && modelMutationUsageSequence !== undefined)
		prepared.session.recordModelSelectionUsage?.(prepared.defaultModel, modelMutationUsageSequence);
}

/** Restore an applied activation when its enclosing settings/registry commit fails. */
export async function rollbackPreparedModelProfileActivation(
	prepared: PreparedModelProfileActivation,
	options: ApplyModelProfileActivationOptions = {},
): Promise<void> {
	if (prepared.committedOwnership) {
		throw new Error("Committed model-profile ownership cannot be rolled back");
	}
	const failures: Array<{ stage: string; error: unknown }> = [];
	const restore = (stage: string, action: () => void): void => {
		try {
			action();
		} catch (error) {
			failures.push({ stage, error });
		}
	};
	const restoreAsync = async (stage: string, action: () => Promise<void>): Promise<void> => {
		try {
			await action();
		} catch (error) {
			failures.push({ stage, error });
		}
	};
	const sessionIsBound = () => {
		const lifecycle = prepared.session.sessionLifecycle;
		return (
			prepared.session.sessionId === prepared.binding.sessionId &&
			profileSessionIdentityIsCurrent(prepared) &&
			lifecycle?.generation === prepared.binding.generation &&
			!lifecycle?.transitioning &&
			!lifecycle?.disposed
		);
	};
	const selectionIsCurrent = () => sessionIsBound() && options.isCurrent?.() !== false;
	const publishedState = prepared.publishedState;
	if (selectionIsCurrent()) restoreSessionAgentModelsForActivation(prepared);
	const rollbackSelectionRevision = prepared.session.getUserModelSelectionRevision?.();
	const thinkingIsCurrent = () =>
		publishedState !== undefined &&
		prepared.session.thinkingLevel === publishedState.thinkingLevel &&
		prepared.session.getThinkingLevelMutationRevision?.() === publishedState.thinkingIntentRevision;
	const canRestorePublishedState = (current: unknown, activated: unknown): boolean =>
		publishedState === undefined ? selectionIsCurrent() : util.isDeepStrictEqual(current, activated);
	const canRollbackPublishedProfile = (): boolean =>
		sessionIsBound() &&
		(publishedState === undefined
			? selectionIsCurrent()
			: util.isDeepStrictEqual(prepared.session.getActiveModelProfile?.(), publishedState.activeModelProfile) &&
				util.isDeepStrictEqual(
					prepared.session.getActivatedModelProfile?.(),
					publishedState.activatedModelProfile,
				));
	const shouldRestoreSessionModelRoleOverrides = selectionIsCurrent() && canRollbackPublishedProfile();

	// Role ownership follows publication tokens, not the displayed profile: a different
	// profile may already be visible while both activations are still cancellable.
	const currentModelRolesOverride = prepared.settings.getOverride("modelRoles");
	const currentModelRoleEntryRevisions = prepared.settings.getOverrideEntryRevisions("modelRoles");
	const restoredModelRoles =
		publishedState && sessionIsBound()
			? rollbackProfilePublication(
					prepared.settings,
					"modelRoles",
					publishedState.modelRolesPublication,
					prepared.previousModelRolesOverride,
					prepared.previousModelRoleEntryRevisions,
					currentModelRolesOverride,
					currentModelRoleEntryRevisions,
				)
			: publishedState === undefined && selectionIsCurrent()
				? {
						override: prepared.previousModelRolesOverride,
						entryRevisions: preservedOverrideEntryRevisions(
							prepared.previousModelRolesOverride,
							prepared.previousModelRoleEntryRevisions,
						),
					}
				: { override: currentModelRolesOverride, entryRevisions: currentModelRoleEntryRevisions };
	if (
		!overrideOwnershipMatches(
			restoredModelRoles.override,
			restoredModelRoles.entryRevisions,
			currentModelRolesOverride,
			currentModelRoleEntryRevisions,
		)
	) {
		const restoredModelRolesOverride = restoredModelRoles.override;
		const restoredRevision = restoredOverrideMatchesPrevious(
			restoredModelRoles,
			prepared.previousModelRolesOverride,
			prepared.previousModelRoleEntryRevisions,
		)
			? (prepared.previousModelRolesOverrideRevision ?? Symbol())
			: Symbol();
		restore("restore model role overrides", () =>
			restoredModelRolesOverride === undefined
				? prepared.settings.clearOverride("modelRoles", { preserveReplacement: true })
				: prepared.settings.override("modelRoles", restoredModelRolesOverride, restoredRevision, {
						claimedKeys: Object.keys(restoredModelRolesOverride),
						...(restoredModelRoles.entryRevisions ? { entryRevisions: restoredModelRoles.entryRevisions } : {}),
					}),
		);
	}
	const currentAgentModelOverridesOverride = prepared.settings.getOverride("task.agentModelOverrides");
	const currentAgentModelOverrideEntryRevisions =
		prepared.settings.getOverrideEntryRevisions("task.agentModelOverrides");
	const restoredAgentModelOverrides =
		publishedState && sessionIsBound()
			? rollbackProfilePublication(
					prepared.settings,
					"task.agentModelOverrides",
					publishedState.agentModelOverridesPublication,
					prepared.previousAgentModelOverridesOverride,
					prepared.previousAgentModelOverrideEntryRevisions,
					currentAgentModelOverridesOverride,
					currentAgentModelOverrideEntryRevisions,
				)
			: publishedState === undefined && selectionIsCurrent()
				? {
						override: prepared.previousAgentModelOverridesOverride,
						entryRevisions: preservedOverrideEntryRevisions(
							prepared.previousAgentModelOverridesOverride,
							prepared.previousAgentModelOverrideEntryRevisions,
						),
					}
				: { override: currentAgentModelOverridesOverride, entryRevisions: currentAgentModelOverrideEntryRevisions };
	if (
		!overrideOwnershipMatches(
			restoredAgentModelOverrides.override,
			restoredAgentModelOverrides.entryRevisions,
			currentAgentModelOverridesOverride,
			currentAgentModelOverrideEntryRevisions,
		)
	) {
		const restoredAgentModelOverridesOverride = restoredAgentModelOverrides.override;
		const restoredRevision = restoredOverrideMatchesPrevious(
			restoredAgentModelOverrides,
			prepared.previousAgentModelOverridesOverride,
			prepared.previousAgentModelOverrideEntryRevisions,
		)
			? (prepared.previousAgentModelOverridesOverrideRevision ?? Symbol())
			: Symbol();
		restore("restore agent role overrides", () =>
			restoredAgentModelOverridesOverride === undefined
				? prepared.settings.clearOverride("task.agentModelOverrides", { preserveReplacement: true })
				: prepared.settings.override(
						"task.agentModelOverrides",
						restoredAgentModelOverridesOverride,
						restoredRevision,
						{
							claimedKeys: Object.keys(restoredAgentModelOverridesOverride),
							...(restoredAgentModelOverrides.entryRevisions
								? { entryRevisions: restoredAgentModelOverrides.entryRevisions }
								: {}),
						},
					),
		);
	}
	if (!options.preserveDefaultModelSelection) {
		const previousChain = prepared.previousDefaultChainState;
		if (
			!options.preserveLiveModelSelection &&
			selectionIsCurrent() &&
			canRollbackPublishedProfile() &&
			prepared.defaultModelPublished &&
			prepared.defaultModel &&
			(publishedState === undefined || prepared.session.model === publishedState.model)
		) {
			const selectionRevision = prepared.session.getUserModelSelectionRevision?.();
			const thinkingLevel =
				publishedState === undefined || thinkingIsCurrent()
					? prepared.previousThinkingLevel
					: prepared.session.thinkingLevel;
			await restoreAsync("restore live model", async () => {
				if (prepared.session.restoreModelSelectionForRollback) {
					await prepared.session.restoreModelSelectionForRollback(prepared.previousModel, thinkingLevel);
				} else if (prepared.previousModel) {
					await prepared.session.setModelTemporary(prepared.previousModel, thinkingLevel, {
						cause: "rollback",
						shouldMutate: selectionIsCurrent,
					});
				} else {
					throw new Error("Model-less profile activation rollback is unavailable");
				}
			});
			if (
				selectionIsCurrent() &&
				prepared.session.getUserModelSelectionRevision?.() === selectionRevision &&
				canRestorePublishedState(
					prepared.session.getSessionDefaultModelSelector?.(),
					publishedState?.sessionDefaultModel,
				)
			) {
				restore("restore session resume default", () =>
					prepared.session.recordResumeDefaultModel?.(prepared.previousSessionDefaultModel),
				);
			}
		}
		// Chain replacement resets its controller. Check ownership after the
		// asynchronous model restore, before performing either synchronous restore.
		const shouldRestoreFallbackRuntimeState =
			(prepared.defaultChainPublished || prepared.defaultModelPublished) &&
			prepared.previousDefaultFallbackRuntimeState !== undefined &&
			canRollbackPublishedProfile() &&
			canRestorePublishedState(
				prepared.session.getDefaultFallbackRuntimeState?.(),
				publishedState?.defaultFallbackRuntimeState,
			);
		if (
			prepared.defaultChainPublished &&
			canRollbackPublishedProfile() &&
			prepared.session.getUserModelSelectionRevision?.() === rollbackSelectionRevision &&
			canRestorePublishedState(
				prepared.session.getConfiguredModelChainState?.("default"),
				publishedState?.defaultChainState,
			)
		) {
			restore("restore default chain", () =>
				prepared.session.setConfiguredModelChain(
					"default",
					previousChain?.entries ??
						prepared.previousDefaultChain ??
						(prepared.previousModel ? [`${prepared.previousModel.provider}/${prepared.previousModel.id}`] : []),
					previousChain?.origin ?? "rollback",
					previousChain?.identity,
					previousChain?.explicitHead ?? true,
					previousChain?.preserveGlobalProfile,
					{ kind: "restore", state: prepared.previousSessionModelProfileState ?? null },
				),
			);
		}
		if (
			shouldRestoreFallbackRuntimeState &&
			canRollbackPublishedProfile() &&
			prepared.session.getUserModelSelectionRevision?.() === rollbackSelectionRevision
		) {
			restore("restore fallback runtime", () =>
				prepared.session.restoreDefaultFallbackRuntimeState?.(prepared.previousDefaultFallbackRuntimeState!),
			);
		}
	}
	if (
		!prepared.defaultModelPublished &&
		prepared.thinkingLevelPublished &&
		selectionIsCurrent() &&
		canRollbackPublishedProfile() &&
		thinkingIsCurrent()
	) {
		restore("restore role-only thinking override", () =>
			prepared.session.setThinkingLevel?.(prepared.previousThinkingLevel),
		);
	}
	const restoredInstallation = sessionIsBound()
		? rollbackProfileInstallation(prepared, canRollbackPublishedProfile())
		: undefined;
	// Check installed ownership before changing markers, but restore it afterwards:
	// changing profile identity clears manual tracking in the marker setter.
	if (
		selectionIsCurrent() &&
		canRollbackPublishedProfile() &&
		canRestorePublishedState(prepared.session.getActiveModelProfile?.(), publishedState?.activeModelProfile)
	) {
		restore("restore active profile", () =>
			prepared.session.setActiveModelProfile?.(
				prepared.previousActiveModelProfile,
				prepared.previousActivatedModelProfile === prepared.previousActiveModelProfile,
				prepared.previousProfileInstalledOverrideState?.projectSourcedActivation === true,
			),
		);
	}
	if (restoredInstallation) {
		restore("restore installed role tracking", () =>
			prepared.session.restoreProfileInstalledOverrideState?.(restoredInstallation),
		);
	}
	if (shouldRestoreSessionModelRoleOverrides && prepared.previousSessionModelRoleOverrides !== undefined) {
		restore("restore session model-role overrides", () =>
			prepared.session.restoreSessionModelRoleOverrideState?.(prepared.previousSessionModelRoleOverrides!),
		);
	}
	restore("restore canonical model variant", () =>
		restoreCanonicalVariantAfterPreparation(
			prepared.session.modelRegistry ?? prepared.modelRegistry,
			prepared.session,
			prepared.previousCanonicalVariant,
			prepared.previousUserCanonicalVariantSelection,
			prepared.binding.sessionId,
			prepared.binding.generation,
			prepared.previousSessionAgentModelOverrides,
		),
	);
	if (
		selectionIsCurrent() &&
		prepared.retiredSessionAgentModelRevision !== undefined &&
		prepared.session.getSessionAgentModelOverrideState?.().revision === prepared.retiredSessionAgentModelRevision + 1
	) {
		await restoreAsync("restore eager delegation", async () => {
			await prepared.session.syncEagerDelegation?.();
		});
	}
	if (failures.length > 0) {
		throw new AggregateError(
			failures.map(failure => failure.error),
			`Failed to fully roll back model profile activation: ${failures.map(failure => failure.stage).join(", ")}`,
		);
	}
}

export async function activateModelProfile(
	options: PrepareModelProfileActivationOptions,
	applyOptions: ApplyModelProfileActivationOptions = {},
): Promise<void> {
	if (applyOptions.isCurrent && !applyOptions.isCurrent()) return;
	const prepared = await prepareModelProfileActivation(options);
	if (applyOptions.isCurrent && !applyOptions.isCurrent()) {
		restoreCanonicalVariantAfterPreparation(
			prepared.modelRegistry,
			prepared.session,
			prepared.previousCanonicalVariant,
			prepared.previousUserCanonicalVariantSelection,
			prepared.binding.sessionId,
			prepared.binding.generation,
			prepared.previousSessionAgentModelOverrides,
		);
		return;
	}
	await applyPreparedModelProfileActivation(prepared, applyOptions);
}

/** Install only a profile's runtime role layer, preserving session model and configured-chain intent. */

export async function applyModelProfileRuntimeBindings(
	options: PrepareModelProfileActivationOptions,
	isCurrent?: () => boolean,
): Promise<void> {
	if (isCurrent && !isCurrent()) return;
	const prepared = await prepareModelProfileActivation(options);
	const previousModelRolesOverride = prepared.settings.getOverride("modelRoles");
	const previousAgentModelOverridesOverride = prepared.settings.getOverride("task.agentModelOverrides");
	const previousModelRolesOverrideRevision = prepared.settings.getOverrideRevision("modelRoles");
	const previousAgentModelOverridesOverrideRevision =
		prepared.settings.getOverrideRevision("task.agentModelOverrides");
	const previousModelRoleEntryRevisions = prepared.settings.getOverrideEntryRevisions("modelRoles");
	const previousAgentModelOverrideEntryRevisions =
		prepared.settings.getOverrideEntryRevisions("task.agentModelOverrides");
	const previousActiveModelProfile = prepared.session.getActiveModelProfile?.();
	const previousActivatedModelProfile = prepared.session.getActivatedModelProfile?.();
	const previousProfileInstalledOverrideState = prepared.session.getProfileInstalledOverrideState?.();
	let activatedModelRolesPublication: PublishedOverrideSnapshot | undefined;
	let activatedAgentModelOverridesPublication: PublishedOverrideSnapshot | undefined;
	try {
		if (isCurrent && !isCurrent()) return;
		assertProfileSessionIdentity(prepared);
		activatedModelRolesPublication = snapshotOverridePublication(
			prepared.settings.override(
				"modelRoles",
				{
					...prepared.baseModelRoles,
					...prepared.modelRoles,
				},
				Symbol(),
				{ claimedKeys: Object.keys(prepared.modelRoles), claimOmissions: true },
			),
		);
		activatedAgentModelOverridesPublication = snapshotOverridePublication(publishProfileAgentOverrides(prepared));
		prepared.session.setActiveModelProfile?.(prepared.profileName, true, prepared.projectSourcedDefault);
		try {
			await prepared.session.syncEagerDelegation?.();
		} catch (error) {
			logger.warn("Failed to sync eager delegation after recovered profile runtime bindings", {
				profile: prepared.profileName,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		assertProfileSessionIdentity(prepared);
		if (isCurrent && !isCurrent()) {
			const currentModelRoles = prepared.settings.getOverride("modelRoles");
			const currentModelRoleEntryRevisions = prepared.settings.getOverrideEntryRevisions("modelRoles");
			const restoredModelRoles = rollbackProfilePublication(
				prepared.settings,
				"modelRoles",
				activatedModelRolesPublication,
				previousModelRolesOverride,
				previousModelRoleEntryRevisions,
				currentModelRoles,
				currentModelRoleEntryRevisions,
			);
			if (
				!overrideOwnershipMatches(
					restoredModelRoles.override,
					restoredModelRoles.entryRevisions,
					currentModelRoles,
					currentModelRoleEntryRevisions,
				)
			) {
				const restoredRevision = restoredOverrideMatchesPrevious(
					restoredModelRoles,
					previousModelRolesOverride,
					previousModelRoleEntryRevisions,
				)
					? (previousModelRolesOverrideRevision ?? Symbol())
					: Symbol();
				if (restoredModelRoles.override === undefined)
					prepared.settings.clearOverride("modelRoles", { preserveReplacement: true });
				else
					prepared.settings.override("modelRoles", restoredModelRoles.override, restoredRevision, {
						claimedKeys: Object.keys(restoredModelRoles.override),
						...(restoredModelRoles.entryRevisions ? { entryRevisions: restoredModelRoles.entryRevisions } : {}),
					});
			}
			const currentAgentModelOverrides = prepared.settings.getOverride("task.agentModelOverrides");
			const currentAgentModelOverrideEntryRevisions =
				prepared.settings.getOverrideEntryRevisions("task.agentModelOverrides");
			const restoredAgentModelOverrides = rollbackProfilePublication(
				prepared.settings,
				"task.agentModelOverrides",
				activatedAgentModelOverridesPublication,
				previousAgentModelOverridesOverride,
				previousAgentModelOverrideEntryRevisions,
				currentAgentModelOverrides,
				currentAgentModelOverrideEntryRevisions,
			);
			if (
				!overrideOwnershipMatches(
					restoredAgentModelOverrides.override,
					restoredAgentModelOverrides.entryRevisions,
					currentAgentModelOverrides,
					currentAgentModelOverrideEntryRevisions,
				)
			) {
				const restoredRevision = restoredOverrideMatchesPrevious(
					restoredAgentModelOverrides,
					previousAgentModelOverridesOverride,
					previousAgentModelOverrideEntryRevisions,
				)
					? (previousAgentModelOverridesOverrideRevision ?? Symbol())
					: Symbol();
				if (restoredAgentModelOverrides.override === undefined)
					prepared.settings.clearOverride("task.agentModelOverrides", { preserveReplacement: true });
				else
					prepared.settings.override(
						"task.agentModelOverrides",
						restoredAgentModelOverrides.override,
						restoredRevision,
						{
							claimedKeys: Object.keys(restoredAgentModelOverrides.override),
							...(restoredAgentModelOverrides.entryRevisions
								? { entryRevisions: restoredAgentModelOverrides.entryRevisions }
								: {}),
						},
					);
			}
			if (prepared.session.getActiveModelProfile?.() === prepared.profileName) {
				prepared.session.setActiveModelProfile?.(
					previousActiveModelProfile,
					previousActivatedModelProfile === previousActiveModelProfile,
					previousProfileInstalledOverrideState?.projectSourcedActivation === true,
				);
			}
			if (previousProfileInstalledOverrideState) {
				prepared.session.restoreProfileInstalledOverrideState?.(previousProfileInstalledOverrideState);
			}
			try {
				await prepared.session.syncEagerDelegation?.();
			} catch (error) {
				logger.warn("Failed to sync eager delegation after canceled recovered profile runtime bindings", {
					profile: prepared.profileName,
					error: error instanceof Error ? error.message : String(error),
				});
			}
			return;
		}
		prepared.session.noteProfileInstalledOverrides?.(
			Object.keys(prepared.modelRoles),
			Object.keys(prepared.agentModelOverrides),
			// A resumed session-only selection is not a global fallback for /new.
			prepared.previousDefaultChainState?.preserveGlobalProfile ? undefined : prepared.previousModel,
			{ modelRoles: prepared.baseModelRoles, agentModelOverrides: prepared.baseAgentModelOverrides },
			{ modelRoles: prepared.modelRoles, agentModelOverrides: prepared.agentModelOverrides },
			{
				modelRoles: [...prepared.manualModelRoleOverrides],
				agentModelOverrides: [...prepared.manualAgentModelOverrides],
			},
			prepared.defaultChain,
			{
				...(activatedModelRolesPublication?.revision !== undefined
					? { modelRolesOverrideRevision: activatedModelRolesPublication.revision }
					: {}),
				...(activatedAgentModelOverridesPublication?.revision !== undefined
					? { agentModelOverridesOverrideRevision: activatedAgentModelOverridesPublication.revision }
					: {}),
				...(activatedModelRolesPublication !== undefined
					? { modelRoleEntryRevisions: activatedModelRolesPublication.entryRevisions }
					: {}),
				...(activatedAgentModelOverridesPublication !== undefined
					? { agentModelOverrideEntryRevisions: activatedAgentModelOverridesPublication.entryRevisions }
					: {}),
			},
		);
	} finally {
		if (profileSessionIdentityIsCurrent(prepared)) {
			if (isCurrent && !isCurrent()) {
				restoreCanonicalVariantAfterPreparation(
					prepared.modelRegistry,
					prepared.session,
					prepared.previousCanonicalVariant,
					prepared.previousUserCanonicalVariantSelection,
					prepared.binding.sessionId,
					prepared.binding.generation,
					prepared.previousSessionAgentModelOverrides,
				);
			} else {
				restoreCanonicalVariant(
					prepared.modelRegistry,
					prepared.session.sessionId,
					prepared.previousCanonicalVariant,
				);
			}
		}
	}
}
