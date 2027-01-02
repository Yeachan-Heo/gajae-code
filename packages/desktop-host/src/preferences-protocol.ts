/** Browser-safe preferences wire contract. No SDK or backend imports belong here. */
export type DesktopPreferenceOrigin = "default" | "global" | "project" | "runtime" | "layered";
export type DesktopPreferenceLayer = "global" | "project" | "runtime";

export interface DesktopPreferenceResolution {
	origin: DesktopPreferenceOrigin;
	layers: DesktopPreferenceLayer[];
}

export interface DesktopPreferenceCapability {
	available: boolean;
	reason: string | null;
}

export interface DesktopModelProfile {
	id: string;
	name: string;
	/** The public profile catalog does not currently provide descriptions. */
	description: string | null;
	source: "builtin" | "configured";
	/** Provider family shown in the picker, named exactly as the terminal names it. */
	group: string | null;
	/** Position of that family in the terminal's order; null when the terminal does not list it. */
	groupRank: number | null;
	/** False when a provider the profile binds has no usable credential. */
	available: boolean;
	active: boolean;
	default: boolean;
	capabilities: {
		/** Credentials and concrete model resolution are checked during activation. */
		selectSession: DesktopPreferenceCapability;
		persistDefault: DesktopPreferenceCapability;
	};
	/**
	 * Definition data in assignment-target order. `model` is the profile's configured selector
	 * string (e.g. `anthropic/claude-sonnet-4`) and `null` means the profile leaves that role
	 * unset; neither value proves the provider is authenticated.
	 */
	roles: { id: DesktopModelRoleId; model: string | null }[];
}

export type DesktopModelRoleId = "default" | "executor" | "architect" | "planner" | "critic" | "image";

export interface DesktopModelRolePreference {
	id: DesktopModelRoleId;
	name: string;
	configured: boolean;
	model: { id: string; provider: string; name: string } | null;
	thinkingLevel: string | null;
	/** Resolution of the containing role map, not proof of this individual entry's ownership. */
	configurationResolution: DesktopPreferenceResolution;
	canApply: DesktopPreferenceCapability;
	/** Default is durable; task-role choices apply only to this live session. */
	scope: "default" | "session" | null;
	/** Removes only a session-owned choice; inherited configuration may remain. */
	canClear: DesktopPreferenceCapability;
}

export type DesktopSamplingParameter =
	| "temperature"
	| "topP"
	| "topK"
	| "minP"
	| "presencePenalty"
	| "repetitionPenalty";

export interface DesktopSamplingPreference {
	parameter: DesktopSamplingParameter;
	/** Merged Settings value; -1 is the canonical provider-default sentinel. */
	configuredValue: number | null;
	/** Next-run agent option, not a claim that the provider transmits or accepts it. */
	effectiveValue: number | null;
	mode: "value" | "provider-default" | "invalid";
	resolution: DesktopPreferenceResolution;
	application: "next-run";
	modelSupport: "unknown";
	canApply: DesktopPreferenceCapability;
}

export interface DesktopRoleDefault {
	role: string;
	target: "modelRoles" | "task.agentModelOverrides";
	global: string[];
	source: "session" | "profile" | "runtime" | "global" | "default";
}

export interface DesktopModelDefaults {
	roles: DesktopRoleDefault[];
	cycleOrder: string[];
	compactionThreshold: number;
	canApply: DesktopPreferenceCapability;
}

export type DesktopDefaultsAction =
	| { type: "defaults.role"; target: DesktopRoleDefault["target"]; role: string; chain: string[] | null }
	| { type: "defaults.cycle"; cycleOrder: string[] }
	| { type: "defaults.threshold"; compactionThreshold: number };

export interface DesktopPreferences {
	defaults: DesktopModelDefaults;
	profiles: DesktopModelProfile[];
	roles: DesktopModelRolePreference[];
	sampling: DesktopSamplingPreference[];
}

/** Explicit operations only: never an arbitrary setting path, patch, owner or authority flag. */
export type DesktopPreferenceAction =
	| DesktopDefaultsAction
	| { type: "profile.select"; name: string; scope: "session" | "default" }
	| { type: "role.set"; role: DesktopModelRoleId; modelId: string | null }
	| { type: "sampling.set"; parameter: DesktopSamplingParameter; value: number; scope: "session" | "default" };

/** Allowlisted SDK receipt primitives; never includes recovery details or configuration data. */
export interface DesktopPreferenceOutcome {
	scope: "session" | "global" | "project";
	applied: boolean;
	durability: "session" | "persisted" | "unknown";
	application: "session" | "settings" | "next-session" | "committed-unapplied" | "recovery-required";
	committedVersion?: number;
	recoveryRequired?: boolean;
	failureCode?: "preference_failed";
}

/** A preference change the SDK confirmed as applied, before preferences are read back. */
export type DesktopPreferenceCommit =
	| {
			applied: DesktopDefaultsAction["type"];
			scope: "default";
			durability: "persisted";
			outcome: DesktopPreferenceOutcome;
	  }
	| {
			applied: "profile.select";
			profileId: string;
			scope: "session" | "default";
			durability: "session" | "persisted";
			outcome: DesktopPreferenceOutcome;
	  }
	| {
			applied: "role.set";
			role: DesktopModelRoleId;
			scope: "session" | "default";
			durability: "session" | "persisted";
			outcome: DesktopPreferenceOutcome;
	  };

/**
 * An applied preference change. `preferences` is the read-back state, or `null` when the change was
 * applied but current preferences could not be read; the change still stands, so request
 * `preferences.get` again instead of treating it as a failure.
 */
export type DesktopPreferenceResult = DesktopPreferenceCommit & { preferences: DesktopPreferences | null };
