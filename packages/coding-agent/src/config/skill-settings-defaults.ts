import type { Settings } from "./settings";

export type SkillPolicySettingsReader = Pick<Settings, "getGlobal">;

export interface SkillDiscoverySettings {
	enabled?: boolean;
	enableSkillCommands?: boolean;
	enableCodexUser?: boolean;
	enableClaudeUser?: boolean;
	enableClaudeProject?: boolean;
	/**
	 * User-facing trust controls for filesystem-discovered skills. Discovery is
	 * on by default: a valid skill placed in a documented project or user
	 * location is loaded without extra configuration ceremony. Setting either of
	 * these to `false` disables that scope while leaving the other scope (and
	 * the `skills.enabled` master switch) intact.
	 *
	 * `enablePiUser` / `enablePiProject` are deprecated legacy aliases for the
	 * same effective setting: an explicitly configured legacy value is honored
	 * only when the corresponding trust flag is not configured.
	 */
	trustProjectSkills?: boolean;
	trustUserSkills?: boolean;
	/** Refuse skills that carry a LeaderboardCoup-style install loader. */
	refuseInstallLoaders?: boolean;
	/** @deprecated Legacy alias for `trustUserSkills`. */
	enablePiUser?: boolean;
	/** @deprecated Legacy alias for `trustProjectSkills`. */
	enablePiProject?: boolean;
	customDirectories?: string[];
	ignoredSkills?: string[];
	includeSkills?: string[];
}

/** Default trust for a skill scope when neither the trust flag nor its legacy alias is configured. */
export const DEFAULT_SKILL_SCOPE_TRUST = true;

/**
 * Resolve whether a skill scope is trusted, honoring the user-facing trust flag
 * first and the deprecated `enablePiUser` / `enablePiProject` aliases second.
 *
 * Because both settings are optional (`undefined` when unconfigured), an
 * explicitly configured legacy value keeps working, and a fresh install with no
 * configuration resolves to the zero-config default (`true`).
 */
export function resolveSkillScopeTrust(
	settings: Pick<
		SkillDiscoverySettings,
		"trustProjectSkills" | "trustUserSkills" | "enablePiUser" | "enablePiProject"
	>,
	scope: "project" | "user",
): boolean {
	const trust = scope === "project" ? settings.trustProjectSkills : settings.trustUserSkills;
	if (trust !== undefined) return trust;
	const legacy = scope === "project" ? settings.enablePiProject : settings.enablePiUser;
	if (legacy !== undefined) return legacy;
	return DEFAULT_SKILL_SCOPE_TRUST;
}

/** Resolve the global-only install-loader refusal opt-out from a settings reader. */
export function resolveGlobalRefuseInstallLoaders(settings?: SkillPolicySettingsReader): boolean | undefined {
	if (typeof settings?.getGlobal !== "function") return undefined;
	const value = settings.getGlobal("skills.refuseInstallLoaders");
	return typeof value === "boolean" ? value : undefined;
}

/** Resolve the effective refusal policy; absent or unreadable settings fail closed. */
export function resolveRefuseInstallLoadersPolicy(options?: {
	refuseInstallLoaders?: boolean;
	settings?: SkillPolicySettingsReader;
}): boolean {
	if (typeof options?.refuseInstallLoaders === "boolean") return options.refuseInstallLoaders;
	return resolveGlobalRefuseInstallLoaders(options?.settings) !== false;
}

/** Resolve permission to read a user's external skill symlinks from user-owned config only. */
export function resolveGlobalUserSkillLinkTrust(
	settings: Pick<SkillDiscoverySettings, "trustUserSkills" | "enablePiUser">,
): boolean {
	return resolveSkillScopeTrust(settings, "user");
}

export const DEFAULT_SKILL_DISCOVERY_SETTINGS: SkillDiscoverySettings = {
	enabled: true,
	enableSkillCommands: true,
	enableCodexUser: false,
	enableClaudeUser: false,
	enableClaudeProject: false,
	customDirectories: [],
	ignoredSkills: [],
	includeSkills: [],
	refuseInstallLoaders: true,
};

export const DEFAULT_DISABLED_EXTENSIONS: string[] = [];
