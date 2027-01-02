import {
	type CreateAgentSessionResult,
	createSdkPreferenceControls,
	getSettingsCatalog,
	SdkPreferenceError,
	type SdkPreferenceOutcome,
	type SdkWriteConfigInput,
	type SdkWriteConfigResult,
	type SettingCatalogItem,
} from "@gajae-code/coding-agent/sdk";
import type {
	DesktopDefaultsAction,
	DesktopModelDefaults,
	DesktopModelProfile,
	DesktopModelRoleId,
	DesktopModelRolePreference,
	DesktopPreferenceAction,
	DesktopPreferenceCapability,
	DesktopPreferenceCommit,
	DesktopPreferenceOutcome,
	DesktopPreferenceResolution,
	DesktopPreferenceResult,
	DesktopPreferences,
	DesktopSamplingParameter,
} from "./preferences-protocol";

type Session = CreateAgentSessionResult["session"];
const ROLES: readonly DesktopModelRoleId[] = ["default", "executor", "architect", "planner", "critic", "image"];
const SAMPLING_PARAMETERS: readonly DesktopSamplingParameter[] = [
	"temperature",
	"topP",
	"topK",
	"minP",
	"presencePenalty",
	"repetitionPenalty",
];
const STORAGE_GAP = "Durable preference storage is unavailable.";
const IMAGE_ROLE_GAP = "Image-role selection is not available in this picker.";
const SAMPLING_GAP =
	"The public SDK does not expose per-model sampling capabilities and parameter validation; sampling writes are unavailable.";

export class DesktopPreferenceError extends Error {
	constructor(
		readonly code:
			| "invalid_input"
			| "unsupported_preference"
			| "stale_preferences"
			| "preference_busy"
			| "preference_superseded"
			| "preference_failed",
		message: string,
		readonly outcome?: SdkPreferenceOutcome,
		options?: ErrorOptions,
	) {
		super(message, options);
		this.name = "DesktopPreferenceError";
	}
}

export interface DesktopPreferencesController {
	listProfiles(): Promise<DesktopModelProfile[]>;
	read(): Promise<DesktopPreferences>;
	/** Commit a change, then read preferences back (`null` when the read fails after the change applied). */
	apply(action: unknown): Promise<DesktopPreferenceResult>;
	/** Commit a change without reading preferences back, so a caller can read outside its own lock. */
	commit(action: unknown): Promise<DesktopPreferenceCommit>;
	/** Read preferences after an applied change: `null` instead of an error, which would misreport it. */
	readAfterCommit(): Promise<DesktopPreferences | null>;
	/** Host-only scoped config seam; preserve SDK application/durability receipts verbatim. */
	writeConfig(input: SdkWriteConfigInput): Promise<SdkWriteConfigResult>;
	dispose(): void;
}

function unavailable(reason: string): DesktopPreferenceCapability {
	return { available: false, reason };
}

function resolution(item: SettingCatalogItem): DesktopPreferenceResolution {
	return { origin: item.resolution.origin, layers: [...item.resolution.layers] };
}

function exactKeys(action: Record<string, unknown>, keys: readonly string[]): void {
	if (Reflect.ownKeys(action).length !== keys.length || keys.some(key => !Object.hasOwn(action, key)))
		throw new DesktopPreferenceError("invalid_input", "Invalid preference action fields.");
	for (const key of keys) {
		const descriptor = Object.getOwnPropertyDescriptor(action, key);
		if (!descriptor?.enumerable || !("value" in descriptor))
			throw new DesktopPreferenceError("invalid_input", "Invalid preference action fields.");
	}
}

/** Copy a plain array of distinct non-empty strings without evaluating caller accessors. */
function stringList(value: unknown, allowEmpty: boolean): string[] | null {
	if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return null;
	if (Reflect.ownKeys(value).length !== value.length + 1 || (!allowEmpty && value.length === 0)) return null;
	const items = new Set<string>();
	for (let index = 0; index < value.length; index++) {
		const descriptor = Object.getOwnPropertyDescriptor(value, index);
		const item: unknown = descriptor && "value" in descriptor ? descriptor.value : undefined;
		if (!descriptor?.enumerable || typeof item !== "string" || item.length === 0 || items.has(item)) return null;
		items.add(item);
	}
	return [...items];
}

function validateDefaultsAction(
	type: DesktopDefaultsAction["type"],
	action: Record<string, unknown>,
): DesktopDefaultsAction {
	if (type === "defaults.role") {
		exactKeys(action, ["type", "target", "role", "chain"]);
		const chain = action.chain === null ? null : stringList(action.chain, false);
		if (
			(action.target !== "modelRoles" && action.target !== "task.agentModelOverrides") ||
			typeof action.role !== "string" ||
			action.role.length === 0 ||
			(action.chain !== null && chain === null)
		)
			throw new DesktopPreferenceError("invalid_input", "Invalid role default action.");
		return { type, target: action.target, role: action.role, chain };
	}
	if (type === "defaults.cycle") {
		exactKeys(action, ["type", "cycleOrder"]);
		const cycleOrder = stringList(action.cycleOrder, true);
		if (!cycleOrder) throw new DesktopPreferenceError("invalid_input", "Invalid cycle order action.");
		return { type, cycleOrder };
	}
	exactKeys(action, ["type", "compactionThreshold"]);
	// -1 restores the percentage default and 0 is unlimited; other values are token counts.
	if (
		typeof action.compactionThreshold !== "number" ||
		!Number.isSafeInteger(action.compactionThreshold) ||
		action.compactionThreshold < -1
	)
		throw new DesktopPreferenceError("invalid_input", "Invalid compaction threshold action.");
	return { type, compactionThreshold: action.compactionThreshold };
}

function validateAction(value: unknown): DesktopPreferenceAction {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new DesktopPreferenceError("invalid_input", "Invalid preference action.");
	const prototype: unknown = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null)
		throw new DesktopPreferenceError("invalid_input", "Invalid preference action.");
	const action = value as Record<string, unknown>;
	const descriptor = Object.getOwnPropertyDescriptor(action, "type");
	const type: unknown = descriptor && "value" in descriptor ? descriptor.value : undefined;
	if (type === "defaults.role" || type === "defaults.cycle" || type === "defaults.threshold")
		return validateDefaultsAction(type, action);
	if (type === "profile.select") {
		exactKeys(action, ["type", "name", "scope"]);
		if (typeof action.name !== "string" || (action.scope !== "session" && action.scope !== "default"))
			throw new DesktopPreferenceError("invalid_input", "Invalid profile selection.");
		return { type, name: action.name, scope: action.scope };
	}
	if (type === "role.set") {
		exactKeys(action, ["type", "role", "modelId"]);
		if (!ROLES.some(role => role === action.role) || (action.modelId !== null && typeof action.modelId !== "string"))
			throw new DesktopPreferenceError("invalid_input", "Invalid model role action.");
		return { type, role: action.role as DesktopModelRoleId, modelId: action.modelId };
	}
	if (type === "sampling.set") {
		exactKeys(action, ["type", "parameter", "value", "scope"]);
		if (
			!SAMPLING_PARAMETERS.some(parameter => parameter === action.parameter) ||
			typeof action.value !== "number" ||
			!Number.isFinite(action.value) ||
			(action.scope !== "session" && action.scope !== "default")
		)
			throw new DesktopPreferenceError("invalid_input", "Invalid sampling action.");
		return {
			type,
			parameter: action.parameter as DesktopSamplingParameter,
			value: action.value,
			scope: action.scope,
		};
	}
	throw new DesktopPreferenceError("invalid_input", "Unknown preference action.");
}

/** Copy only native receipt primitives; application and durability are never inferred. */
export function projectPreferenceOutcome(outcome: SdkPreferenceOutcome): DesktopPreferenceOutcome {
	return {
		scope: outcome.scope,
		applied: outcome.applied,
		durability: outcome.durability,
		application: outcome.application,
		...(typeof outcome.committedVersion === "number" && Number.isFinite(outcome.committedVersion)
			? { committedVersion: outcome.committedVersion }
			: {}),
		...(outcome.recovery ? { recoveryRequired: true } : {}),
		...(outcome.failure?.code === "preference_failed" ? { failureCode: outcome.failure.code } : {}),
	};
}

/** Preserve uncertain/committed outcomes rather than claiming a successful desktop mutation. */
export function requireAppliedPreference(outcome: SdkPreferenceOutcome): "session" | "persisted" {
	if (!outcome.applied || outcome.durability === "unknown")
		throw new DesktopPreferenceError(
			"preference_failed",
			"The preference operation was not confirmed as applied.",
			structuredClone(outcome),
		);
	return outcome.durability;
}

/** Read factory-owned data; all mutations, admission and lifecycle fencing belong to SDK controls. */
export function createDesktopPreferencesController(session: Session): DesktopPreferencesController {
	const controls = createSdkPreferenceControls(session);
	const settings = session.settings;
	let disposed = false;
	const assertCurrent = (): void => {
		if (disposed) throw new DesktopPreferenceError("stale_preferences", "Session preferences have been closed.");
		// The SDK owns identity, transition and retirement checks, even for reads.
		controls.readRoles();
	};
	const canPersist = (): boolean => settings.canPersistDurableConfig() && settings.canWriteDurableConfig();
	const listProfiles = async (): Promise<DesktopModelProfile[]> => {
		assertCurrent();
		const profiles = await controls.readProfiles();
		// Availability is resolved asynchronously; mark the active and default profiles as they are
		// once it settles, and refuse a controller closed meanwhile.
		assertCurrent();
		const active = session.getActiveModelProfile();
		const defaultName = settings.getGlobal("modelProfile.default");
		return profiles.map(profile => {
			return {
				id: profile.id,
				name: profile.displayName,
				description: null,
				group: profile.providerGroup ?? null,
				groupRank: profile.providerGroupRank ?? null,
				available: profile.available,
				source: profile.source,
				active: profile.id === active,
				default: profile.id === defaultName,
				capabilities: {
					selectSession: { available: true, reason: null },
					persistDefault: canPersist() ? { available: true, reason: null } : unavailable(STORAGE_GAP),
				},
				roles: ROLES.map(role => ({
					id: role,
					model: profile.roles.find(item => item.role === role)?.model ?? null,
				})),
			};
		});
	};
	const read = async (): Promise<DesktopPreferences> => {
		const profiles = await listProfiles();
		const rolePreferences = controls.readRoles();
		const catalog = new Map(getSettingsCatalog(settings).items.map(item => [item.path, item]));
		const roles: DesktopModelRolePreference[] = ROLES.map(id => {
			const task = rolePreferences.roles.find(role => role.role === id);
			const path = id === "default" || id === "image" ? "modelRoles" : "task.agentModelOverrides";
			const resolved =
				id === "default"
					? { model: session.model, thinkingLevel: session.thinkingLevel }
					: id === "image"
						? session.resolveRoleModelWithThinking(id)
						: undefined;
			return {
				id,
				name: id[0]!.toUpperCase() + id.slice(1),
				configured: task ? task.configured !== null : settings.get("modelRoles")[id] !== undefined,
				model: task?.effective
					? { id: task.effective.modelId, provider: task.effective.provider, name: task.effective.name }
					: resolved?.model
						? { id: resolved.model.id, provider: resolved.model.provider, name: resolved.model.name }
						: null,
				thinkingLevel: task?.effective?.thinkingLevel ?? resolved?.thinkingLevel ?? null,
				configurationResolution: task
					? { origin: task.configurationResolution.origin, layers: [...task.configurationResolution.layers] }
					: resolution(catalog.get(path)!),
				canApply:
					id === "image"
						? unavailable(IMAGE_ROLE_GAP)
						: id === "default" && !canPersist()
							? unavailable(STORAGE_GAP)
							: { available: true, reason: null },
				scope: id === "image" ? null : id === "default" ? "default" : "session",
				canClear: task?.canClear
					? { available: true, reason: null }
					: unavailable("No session-owned role choice is present."),
			};
		});
		const snapshot = rolePreferences.defaults;
		// Only SDK-listed targets and their durable global chains; no configured or raw settings values.
		const defaults: DesktopModelDefaults = {
			roles: snapshot.roles.map(role => ({
				role: role.role,
				target: role.target,
				global: [...role.global],
				source: role.source,
			})),
			cycleOrder: [...snapshot.cycleOrder],
			compactionThreshold: snapshot.compactionThreshold,
			canApply: canPersist() ? { available: true, reason: null } : unavailable(STORAGE_GAP),
		};
		return {
			defaults,
			profiles,
			roles,
			sampling: SAMPLING_PARAMETERS.map(parameter => {
				const item = catalog.get(parameter)!;
				const value =
					item.effectiveValue.status === "available" && typeof item.effectiveValue.value === "number"
						? item.effectiveValue.value
						: null;
				return {
					parameter,
					configuredValue: value,
					effectiveValue: value !== null && value >= 0 ? value : null,
					mode: value === -1 ? "provider-default" : value !== null && value >= 0 ? "value" : "invalid",
					resolution: resolution(item),
					application: "next-run",
					modelSupport: "unknown",
					canApply: unavailable(SAMPLING_GAP),
				};
			}),
		};
	};
	/** Durable global defaults only: session-owned role choices and persistence policy stay with the SDK. */
	const commitDefaults = async (action: DesktopDefaultsAction): Promise<DesktopPreferenceCommit> => {
		if (!canPersist()) throw new DesktopPreferenceError("unsupported_preference", STORAGE_GAP);
		const listed = controls.readRoles().defaults.roles;
		if (
			action.type === "defaults.role" &&
			!listed.some(role => role.role === action.role && role.target === action.target)
		)
			throw new DesktopPreferenceError("invalid_input", "Unknown role default target.");
		if (
			action.type === "defaults.cycle" &&
			action.cycleOrder.some(
				name => name === "image" || !listed.some(role => role.role === name && role.target === "modelRoles"),
			)
		)
			throw new DesktopPreferenceError("invalid_input", "Unknown cycle order role.");
		const result = await controls.writeModelDefaults(
			action.type === "defaults.role"
				? { roles: [{ target: action.target, role: action.role, chain: action.chain }] }
				: action.type === "defaults.cycle"
					? { cycleOrder: action.cycleOrder }
					: { compactionThreshold: action.compactionThreshold },
		);
		if (requireAppliedPreference(result) !== "persisted")
			throw new DesktopPreferenceError(
				"preference_failed",
				"The default was not confirmed as persisted.",
				structuredClone(result),
			);
		return {
			applied: action.type,
			scope: "default",
			durability: "persisted",
			outcome: projectPreferenceOutcome(result),
		};
	};
	const commit = async (input: unknown): Promise<DesktopPreferenceCommit> => {
		try {
			assertCurrent();
			const action = validateAction(input);
			if (action.type === "sampling.set") throw new DesktopPreferenceError("unsupported_preference", SAMPLING_GAP);
			if (
				action.type === "defaults.role" ||
				action.type === "defaults.cycle" ||
				action.type === "defaults.threshold"
			)
				return await commitDefaults(action);
			if (action.type === "profile.select") {
				const result = await controls.selectProfile({
					name: action.name,
					scope: action.scope === "default" ? "global" : "session",
				});
				return {
					applied: action.type,
					profileId: result.profileId,
					scope: action.scope,
					durability: requireAppliedPreference(result),
					outcome: projectPreferenceOutcome(result),
				};
			}
			if (action.role === "image") throw new DesktopPreferenceError("unsupported_preference", IMAGE_ROLE_GAP);
			if (action.role === "default") {
				if (action.modelId === null)
					throw new DesktopPreferenceError("unsupported_preference", "The default model cannot be cleared.");
				const separator = action.modelId.indexOf("/");
				if (separator < 1 || separator === action.modelId.length - 1)
					throw new DesktopPreferenceError("invalid_input", "Invalid model identity.");
				const result = await controls.selectModel({
					provider: action.modelId.slice(0, separator),
					modelId: action.modelId.slice(separator + 1),
					scope: "global",
				});
				return {
					applied: action.type,
					role: action.role,
					scope: "default",
					durability: requireAppliedPreference(result),
					outcome: projectPreferenceOutcome(result),
				};
			}
			const result = await controls.setRole({ role: action.role, modelId: action.modelId });
			return {
				applied: action.type,
				role: action.role,
				scope: "session",
				durability: requireAppliedPreference(result),
				outcome: projectPreferenceOutcome(result),
			};
		} catch (error) {
			if (error instanceof SdkPreferenceError) {
				const code =
					error.code === "persistence_unavailable"
						? "unsupported_preference"
						: error.code === "secret_field_forbidden"
							? "invalid_input"
							: error.code;
				throw new DesktopPreferenceError(code, error.message, undefined, { cause: error });
			}
			throw error;
		}
	};
	const readAfterCommit = async (): Promise<DesktopPreferences | null> => {
		try {
			return await read();
		} catch {
			// The change is committed; a failed read (a closed controller, a session transition, a
			// backend error) must neither turn it into a reported failure nor leak backend detail.
			return null;
		}
	};
	return {
		listProfiles,
		read,
		async writeConfig(input) {
			assertCurrent();
			return controls.patchConfig(input);
		},
		dispose: () => {
			disposed = true;
			controls.dispose();
		},
		commit,
		readAfterCommit,
		async apply(input) {
			const committed = await commit(input);
			return { ...committed, preferences: await readAfterCommit() };
		},
	};
}
