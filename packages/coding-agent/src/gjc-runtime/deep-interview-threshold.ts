import { isSettingsInitialized, Settings } from "../config/settings";
import { resolveWorkflowSetting } from "./workflow-settings";

/** Base deep-interview ambiguity threshold when no flag or configured value chose one. */
export const DEFAULT_DEEP_INTERVIEW_AMBIGUITY_THRESHOLD = 0.05;

/** Ambiguity thresholds selected by the `--quick` / `--standard` / `--deep` resolution flags. */
export const RESOLUTION_THRESHOLDS = {
	quick: 0.6,
	standard: 0.5,
	deep: 0.35,
} as const;

export type DeepInterviewResolution = keyof typeof RESOLUTION_THRESHOLDS;

/** `gjc deep-interview` options that take a value (shared with the CLI argument parser). */
export const DEEP_INTERVIEW_VALUE_FLAGS: ReadonlySet<string> = new Set([
	"--session-id",
	"--threshold",
	"--threshold-source",
	"--stage",
	"--slug",
	"--spec",
	"--handoff",
]);

/** Valueless `gjc deep-interview` options that may precede the idea. */
const DEEP_INTERVIEW_BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
	"--trace",
	"--json",
	"--quick",
	"--standard",
	"--deep",
]);

/**
 * Every leading `gjc deep-interview` option name. A deep-interview plugin
 * sub-skill must not claim one as its `activation_arg`: the sub-skill
 * preprocessor would consume the token before threshold resolution sees it.
 */
export const DEEP_INTERVIEW_RESERVED_OPTIONS: ReadonlySet<string> = new Set(
	[...DEEP_INTERVIEW_BOOLEAN_FLAGS, ...DEEP_INTERVIEW_VALUE_FLAGS].map(flag => flag.slice(2)),
);

export interface ResolvedAmbiguityThreshold {
	threshold: number;
	source: string;
}

/**
 * Resolve the configured ambiguity threshold through the shared five-layer
 * resolver: project `.gjc/config.yml` > project `.gjc/settings.json` > user
 * `getAgentDir()/config.yml` > legacy config-root `settings.json` > default.
 * Project configuration beats user configuration, and invalid optional files
 * continue to lower layers (tolerant contract). Returns `undefined` when the
 * resolver falls back to the default so the resolution flags (`--quick`/
 * `--standard`/`--deep`) still apply.
 */
export async function resolveConfiguredAmbiguityThreshold(
	cwd: string,
	agentDir?: string,
	skipProjectSettings = false,
): Promise<{ threshold: number; source: string } | undefined> {
	const resolution = await resolveWorkflowSetting(cwd, "gjc.deepInterview.ambiguityThreshold", {
		defaultValue: DEFAULT_DEEP_INTERVIEW_AMBIGUITY_THRESHOLD,
		parse: value => {
			if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1) {
				return {
					kind: "invalid",
					reason: "expected gjc.deepInterview.ambiguityThreshold to be a number in (0, 1]",
				};
			}
			return { kind: "valid", value };
		},
		// The session's effective agent profile: an SDK session created with
		// `createAgentSession({ agentDir })` resolves against that directory
		// instead of the process-global default.
		agentDir: agentDir ?? (isSettingsInitialized() ? Settings.instance.getAgentDir() : undefined),
		skipProjectSettings,
	});
	if (resolution.source === "default") return undefined;
	return { threshold: resolution.value, source: resolution.source };
}

/**
 * Resolve the threshold for a skill activation (`/skill:deep-interview <args>`
 * or the `$deep-interview` keyword) with the same precedence as the CLI seed:
 * `--threshold` > configured value > `--quick`/`--standard`/`--deep` > default.
 *
 * Only the leading option segment is read (`[options] <idea>`): the first token
 * that is not a recognized option starts the free-form idea, so flag-like text
 * inside the idea never changes the target. Activation must not fail on a
 * malformed request, so an invalid `--threshold` value or conflicting
 * resolution flags are ignored and resolution falls through to the next layer.
 */
export async function resolveSkillActivationAmbiguityThreshold(
	cwd: string,
	options: { args?: string; agentDir?: string; skipProjectSettings?: boolean } = {},
): Promise<ResolvedAmbiguityThreshold> {
	const leading = parseLeadingThresholdOptions(options.args);
	if (leading.threshold !== undefined)
		return { threshold: leading.threshold, source: leading.thresholdSource || "flag:--threshold" };
	const configured = await resolveConfiguredAmbiguityThreshold(
		cwd,
		options.agentDir,
		options.skipProjectSettings,
	);
	if (configured) return configured;
	if (leading.resolutions.length === 1) {
		const [resolution] = leading.resolutions;
		return { threshold: RESOLUTION_THRESHOLDS[resolution], source: `flag:--${resolution}` };
	}
	return { threshold: DEFAULT_DEEP_INTERVIEW_AMBIGUITY_THRESHOLD, source: "default" };
}

interface LeadingThresholdOptions {
	threshold?: number;
	/** `--threshold-source <s>`, recorded as the source of an explicit `--threshold` (CLI parity). */
	thresholdSource?: string;
	resolutions: DeepInterviewResolution[];
}

/**
 * Read threshold options from the leading `[options]` segment, stopping at the
 * idea text. Every documented `gjc deep-interview` kickoff option is consumed
 * (`--trace`, `--json`, `--quick`/`--standard`/`--deep`, and value options such
 * as `--threshold <n>`, `--threshold=<n>`, or `--session-id <id>`), so their
 * order does not matter; the first token that is not one of them starts the idea.
 */
export function parseLeadingThresholdOptions(args: string | undefined): LeadingThresholdOptions {
	const tokens = args?.trim().split(/\s+/).filter(Boolean) ?? [];
	const result: LeadingThresholdOptions = { resolutions: [] };
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (DEEP_INTERVIEW_BOOLEAN_FLAGS.has(token)) {
			if (token === "--quick" || token === "--standard" || token === "--deep") {
				const resolution = token.slice(2) as DeepInterviewResolution;
				if (!result.resolutions.includes(resolution)) result.resolutions.push(resolution);
			}
			continue;
		}
		const equals = token.indexOf("=");
		const name = equals > 0 ? token.slice(0, equals) : token;
		if (!DEEP_INTERVIEW_VALUE_FLAGS.has(name)) break;
		const value = equals > 0 ? token.slice(equals + 1) : tokens[++index];
		if (name === "--threshold-source" && value?.trim()) result.thresholdSource = value.trim();
		if (name === "--threshold") {
			const parsed = Number(value);
			if (value !== undefined && Number.isFinite(parsed) && parsed > 0 && parsed <= 1) result.threshold = parsed;
		}
	}
	return result;
}
