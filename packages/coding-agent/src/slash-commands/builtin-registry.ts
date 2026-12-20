import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ThinkingLevel } from "@gajae-code/agent-core";
import { type Model, modelsAreEqual } from "@gajae-code/ai/core";
import { getOAuthProviders } from "@gajae-code/ai/utils/oauth";
import { PET_SKIN_IDS, PET_SKINS, type PetMode, replaceTabs, Spacer, Text } from "@gajae-code/tui";
import { sanitizeDisplayLine, setProjectDir } from "@gajae-code/utils";
import { jobElapsedMs } from "../async";
import {
	activateModelProfile,
	commitModelAssignments,
	materializeActiveModelProfileAssignments,
} from "../config/model-profile-activation";
import { readDurableModelProfileOwnership } from "../config/model-profile-ownership";
import { formatModelProfileDisplayLabel } from "../config/model-profiles";
import {
	GJC_MODEL_ASSIGNMENT_TARGET_IDS,
	GJC_MODEL_ASSIGNMENT_TARGETS,
	type GjcModelAssignmentTargetId,
	requiresExplicitThinkingChoice,
} from "../config/model-registry";
import {
	extractExplicitThinkingSelector,
	formatModelSelectorValue,
	parseModelPattern,
	parseModelString,
	splitSelectorThinkingSuffix,
} from "../config/model-resolver";
import type { ModelSelectorValue } from "../config/model-selector-value";
import { clearPluginRootsAndCaches, resolveActiveProjectRegistryPath } from "../discovery/helpers.js";
import { DynamicBorder } from "../modes/components/dynamic-border";
import { getAvailableThemes, getDetectedThemeSettingsPath, setTheme, theme } from "../modes/theme/theme";
import {
	type ComposerSubmissionOptions,
	canApplyComposerSubmission,
	type InteractiveModeContext,
} from "../modes/types";
import { parseUiLanguage, resolveUiLanguage, UI_LANGUAGE_LABELS, UI_LANGUAGES, uiString } from "../modes/ui-language";
import { buildSessionProjectProgress } from "../progress/collect-project-progress";
import { PROGRESS_COMMAND_ACP_DESCRIPTION } from "../progress/render-progress";
// W1b/W5b: notification-service and daemon controllers stay off the static
// import graph; the /notify handlers import them lazily at first use.
import type { NotificationProvider } from "../sdk/bus/config";
import type { AgentSession, ExactMcpStatusSnapshot, SessionMcpControlAction } from "../session/agent-session";
import { computeCacheMissCostSummary, formatCacheMissSummaryLines } from "../session/cache-economics";
import { clearContextForCommand } from "../session/context-clear";
import { findOperatorMessage } from "../session/operator-error-message";
import { formatProviderSessionImportSummary, runSessionImportCommand } from "../session-import";
import {
	formatModelOnboardingGuidance,
	MODEL_ONBOARDING_API_PROVIDER_COMMAND,
} from "../setup/model-onboarding-guidance";
import {
	addApiCompatibleProvider,
	assertProviderConfigLoaded,
	formatProviderPresetList,
	formatProviderSetupResult,
	parseProviderCompatibility,
	reloadAndRefreshDiscoveryCatalog,
} from "../setup/provider-onboarding";
import { parseThinkingLevel } from "../thinking";
import { getDisplayChangelogEntries } from "../utils/changelog";
import {
	beginSessionTitleGeneration,
	invalidateSessionTitleGeneration,
	isSessionTitleGenerationCurrent,
} from "../utils/session-title-generation";
import {
	buildConversationTitleInputWithFallback,
	generateSessionTitle,
	titleInputObfuscator,
	titlePersistedHistoryAllowed,
	titleSummaryFallbackAllowed,
} from "../utils/title-generator";
import { handleAsideAcp } from "./helpers/aside";
import { buildAutoroutingStatusReport } from "./helpers/autorouting-status";
import { buildContextReportText } from "./helpers/context-report";
import { switchSessionCredentialCommand } from "./helpers/credential-switch";
import { buildFastStatusReport } from "./helpers/fast-status-report";
import { formatDuration } from "./helpers/format";
import { commandConsumed, errorMessage, parseSlashCommand, parseSubcommand, usage } from "./helpers/parse";
import { renderProgressReportLines, renderProgressReportText } from "./helpers/progress-report";
import { buildProviderAuthStatusText } from "./helpers/provider-auth-status";
import { handleSshAcp } from "./helpers/ssh";
import { buildUsageReportText, collectCachedUsageReports } from "./helpers/usage-report";
import type {
	BuiltinSlashCommand,
	ParsedSlashCommand,
	SlashCommandResult,
	SlashCommandRuntime,
	SlashCommandSpec,
	TuiSlashCommandRuntime,
} from "./types";

export type { BuiltinSlashCommand, SubcommandDef } from "./types";

/** TUI-specific runtime accepted by `executeBuiltinSlashCommand`. */
export type BuiltinSlashCommandRuntime = TuiSlashCommandRuntime & {
	composer?: ComposerSubmissionOptions;
};

function canClearComposer(runtime: BuiltinSlashCommandRuntime): boolean {
	return canApplyComposerSubmission(runtime.composer, runtime.ctx.editor);
}

const PET_COMMAND_OPTIONS: ReadonlyArray<{ name: string; mode: PetMode; description: string }> = [
	{ name: "off", mode: "off", description: "Hide the pet" },
	...PET_SKIN_IDS.map(id => ({
		name: PET_SKINS[id].label,
		mode: id,
		description: PET_SKINS[id].description,
	})),
];
const PET_COMMAND_HINT = `[${PET_COMMAND_OPTIONS.map(option => option.name).join("|")}]`;
/**
 * Deprecated inputs kept accepted for compatibility (`/pet on|red|blue`).
 * Display, completion, and inline hints stay canonical (`PET_COMMAND_OPTIONS`).
 */
const PET_COMMAND_DEPRECATED_INPUTS: Readonly<Record<string, PetMode>> = {
	on: "red",
	red: "red",
	blue: "blue",
};

type GjcModelBatchAssignmentTargetId = "all-role-agents" | "all-targets";
type ParsedModelCommandArgs =
	| { kind: "summary" }
	| {
			kind: "assign";
			targetId: GjcModelAssignmentTargetId | GjcModelBatchAssignmentTargetId;
			selector: string;
			hasExplicitTarget: boolean;
	  };

const GJC_MODEL_ROLE_AGENT_TARGET_IDS: GjcModelAssignmentTargetId[] = ["executor", "architect", "planner", "critic"];

function fastStatusRoleTargets(): Array<{ id: GjcModelAssignmentTargetId; label: string; isSubagentRole: boolean }> {
	return GJC_MODEL_ASSIGNMENT_TARGET_IDS.map(id => ({
		id,
		label: GJC_MODEL_ASSIGNMENT_TARGETS[id].tag ?? id.toUpperCase(),
		isSubagentRole: GJC_MODEL_ASSIGNMENT_TARGETS[id].settingsPath === "task.agentModelOverrides",
	}));
}

function toSlashCommandRuntime(runtime: TuiSlashCommandRuntime): SlashCommandRuntime {
	const ctx = runtime.ctx;
	return {
		session: ctx.session,
		sessionManager: ctx.sessionManager,
		settings: ctx.settings,
		cwd: ctx.sessionManager.getCwd(),
		output: (text: string) => {
			ctx.showStatus(text);
		},
		refreshCommands: () => ctx.refreshSlashCommandState(),
		reloadPlugins: async () => {
			const projectPath = await resolveActiveProjectRegistryPath(ctx.sessionManager.getCwd());
			clearPluginRootsAndCaches(projectPath ? [projectPath] : undefined);
			await ctx.session.reloadSkills();
			await ctx.refreshSlashCommandState();
			await ctx.session.refreshSshTool({ activateIfAvailable: true });
		},
		notifyTitleChanged: () => {
			ctx.statusLine.invalidate();
			ctx.updateEditorBorderColor();
			ctx.ui.requestRender();
		},
		notifyConfigChanged: () => ctx.notifyConfigChanged?.(),
	};
}

async function regenerateSessionTitle(runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	try {
		const generation = beginSessionTitleGeneration(runtime.sessionManager);
		const activeCwd = runtime.sessionManager.getCwd();
		const obfuscateText = await titleInputObfuscator(runtime.settings, activeCwd);
		const input = buildConversationTitleInputWithFallback(
			runtime.session.messages,
			runtime.sessionManager,
			obfuscateText,
			{
				allowPersistedUserText: titlePersistedHistoryAllowed(runtime.settings),
				allowSummaryFallback: titleSummaryFallbackAllowed(runtime.settings, runtime.sessionManager),
			},
		);
		if (!input) {
			return usage("Nothing to summarize yet — pass a title: /rename <title>", runtime);
		}

		const generated = await generateSessionTitle(
			input,
			runtime.session.modelRegistry,
			runtime.settings,
			runtime.session.credentialSessionId,
			runtime.session.model,
			provider => runtime.session.agent.metadataForProvider(provider),
			activeCwd,
		);
		if (!isSessionTitleGenerationCurrent(runtime.sessionManager, generation)) return commandConsumed();
		if (!generated) {
			return usage("Could not generate a session title — pass one: /rename <title>", runtime);
		}

		const stored = await runtime.session.setSessionName(generated, "user");
		if (!stored) {
			await runtime.output("Session name not changed (a user-set name takes precedence).");
			return commandConsumed();
		}
		await runtime.notifyTitleChanged?.();
		await runtime.output(`Session renamed to ${generated}.`);
		return commandConsumed();
	} catch (err) {
		return usage(`Rename failed: ${errorMessage(err)}`, runtime);
	}
}

async function updateSessionStar(
	starred: boolean,
	command: ParsedSlashCommand,
	runtime: SlashCommandRuntime,
): Promise<SlashCommandResult> {
	if (command.args) return usage(`Usage: /${starred ? "star" : "unstar"}`, runtime);
	if (!runtime.sessionManager.isPersisted()) {
		await runtime.output("Session stars require a persisted session.");
		return commandConsumed();
	}
	const changed = await runtime.sessionManager.setSessionStarred(starred);
	await runtime.output(
		changed
			? starred
				? "Session starred."
				: "Session unstarred."
			: starred
				? "Session is already starred."
				: "Session is not starred.",
	);
	return commandConsumed();
}

export function parseProviderSetupSlashArgs(args: string): {
	preset?: string;
	compat?: string;
	provider?: string;
	baseUrl?: string;
	apiKeyEnv?: string;
	rejectedRawApiKey: boolean;
	force: boolean;
	discover: boolean;
	models: string[];
} {
	const tokens = args.split(/\s+/).filter(Boolean);
	const result: {
		preset?: string;
		compat?: string;
		provider?: string;
		baseUrl?: string;
		apiKeyEnv?: string;
		rejectedRawApiKey: boolean;
		force: boolean;
		discover: boolean;
		models: string[];
	} = {
		force: false,
		discover: false,
		models: [],
		rejectedRawApiKey: false,
	};
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === "--force" || token === "-f") {
			result.force = true;
			continue;
		}
		if (token === "--discover") {
			result.discover = true;
			continue;
		}
		if (!token.startsWith("-") && !result.preset) {
			result.preset = token;
			continue;
		}
		const value = tokens[i + 1];
		if (!value) continue;
		if (token === "--preset") {
			result.preset = value;
			i += 1;
		} else if (token === "--compat") {
			result.compat = value;
			i += 1;
		} else if (token === "--provider") {
			result.provider = value;
			i += 1;
		} else if (token === "--base-url") {
			result.baseUrl = value;
			i += 1;
		} else if (token === "--api-key") {
			result.rejectedRawApiKey = true;
			i += 1;
		} else if (token === "--api-key-env") {
			result.apiKeyEnv = value;
			i += 1;
		} else if (token === "--model" || token === "--models") {
			result.models.push(value);
			i += 1;
		}
	}
	return result;
}

function providerSetupUsage(): string {
	return [
		"Provider onboarding",
		"Presets: /provider add --preset <id> [--force]",
		"Preset IDs and aliases include minimax, zai, alibaba, cline, command-code, goat, ionet, runcrate, cheaper-inference, standardcompute, uberllm, requesty, llmtr, worldrouter, teamorouter, atlara, airub, straitly, impact-relay, hopscotch, morse, kunavo, and bf16.",
		`API providers: ${MODEL_ONBOARDING_API_PROVIDER_COMMAND} [--force]`,
		`Available presets:\n${formatProviderPresetList()}`,
		"Credential status: /provider status",
		"OAuth/subscription providers: /provider login [provider-id] or /login [provider-id]",
		"Headless OAuth callbacks can be pasted with /login <redirect URL or code>.",
	].join("\n");
}

const SESSION_MCP_USAGE = "/mcp [status|list|connect <name>|disconnect <name>|reconnect <name>]";
const SESSION_MCP_ACTIONS: ReadonlySet<string> = new Set<SessionMcpControlAction>([
	"connect",
	"disconnect",
	"reconnect",
]);

function isSessionMcpAction(value: string): value is SessionMcpControlAction {
	return SESSION_MCP_ACTIONS.has(value);
}

function exactMcpDisplayName(name: string): string {
	const sanitized = replaceTabs(sanitizeDisplayLine(name));
	return sanitized || "<unnamed>";
}

function renderExactMcpStatus(snapshot: ExactMcpStatusSnapshot): string {
	if (snapshot.servers.length === 0) {
		return snapshot.startup === "no-servers-declared"
			? "MCP servers: the config declares none."
			: "MCP servers: not started yet.";
	}
	const servers = snapshot.servers.map(server => ({ ...server, name: exactMcpDisplayName(server.name) }));
	// Server names and counts vary in width, so pad to the widest of each column;
	// an unaligned table is unreadable once more than a couple of servers connect.
	const nameWidth = Math.max(...servers.map(server => server.name.length));
	const transportWidth = Math.max(...servers.map(server => server.transport.length));
	const stateWidth = Math.max(...servers.map(server => server.state.length));
	const countWidth = Math.max(...servers.map(server => String(server.toolCount).length));
	const lines = [`MCP servers (${snapshot.startup}):`];
	for (const server of servers) {
		const count = String(server.toolCount).padStart(countWidth);
		const unit = server.toolCount === 1 ? "tool" : "tools";
		lines.push(
			`  ${server.name.padEnd(nameWidth)}  ${server.transport.padEnd(transportWidth)}  ` +
				`${server.state.padEnd(stateWidth)}  ${count} ${unit}`,
		);
	}
	return lines.join("\n");
}

function renderSessionMcpStatus(
	snapshot: NonNullable<Awaited<ReturnType<AgentSession["getSessionMcpStatusSnapshot"]>>>,
): string {
	const lines = ["MCP servers (this session):"];
	if (!snapshot.available) lines.push("MCP controls are not available in this session.");
	if (snapshot.servers.length === 0) lines.push("MCP servers: none declared in global or project mcp.json.");
	for (const server of snapshot.servers) {
		lines.push(
			`  ${exactMcpDisplayName(server.name)} · ${server.scope} · ${server.state} · autoload ${server.autoload ? "on" : "off"} · ${server.toolCount} tools${server.declared ? "" : " · not in mcp.json"}`,
		);
	}
	return lines.join("\n");
}

async function handleSessionMcpTui(
	command: ParsedSlashCommand,
	runtime: BuiltinSlashCommandRuntime,
): Promise<SlashCommandResult> {
	runtime.ctx.editor.setText("");
	const args = command.args.trim() ? command.args.trim().split(/\s+/) : [];
	const subcommand = args[0] ?? "status";
	if (subcommand === "status" || subcommand === "list") {
		if (args.length > 1) {
			runtime.ctx.showError(`Usage: /mcp ${subcommand}`);
			return commandConsumed();
		}
		const snapshot = await runtime.ctx.session.getSessionMcpStatusSnapshot();
		if (!snapshot) return { prompt: command.text };
		runtime.ctx.showStatus(renderSessionMcpStatus(snapshot));
		return commandConsumed();
	}
	if (!isSessionMcpAction(subcommand)) {
		runtime.ctx.showError(`Unknown subcommand: ${exactMcpDisplayName(subcommand)}. Usage: ${SESSION_MCP_USAGE}`);
		return commandConsumed();
	}
	const name = args[1];
	if (!name || args.length !== 2) {
		runtime.ctx.showError(`Server name required. Usage: /mcp ${subcommand} <name>`);
		return commandConsumed();
	}
	try {
		const result = await runtime.ctx.session.controlSessionMcpServer(subcommand, name);
		if (!result) return { prompt: command.text };
		const displayName = exactMcpDisplayName(result.name);
		switch (result.status) {
			case "connected":
				runtime.ctx.showStatus(`MCP server "${displayName}" connected (${result.toolCount} tools active).`);
				break;
			case "already-connected":
				runtime.ctx.showWarning(`MCP server "${displayName}" is already connected.`);
				break;
			case "still-connecting":
				runtime.ctx.showWarning(`MCP server "${displayName}" is still connecting.`);
				break;
			case "disconnected":
				runtime.ctx.showStatus(
					`MCP server "${displayName}" disconnected; its tools were removed for this session.`,
				);
				break;
			case "not-connected":
				runtime.ctx.showWarning(`MCP server "${displayName}" is not connected.`);
				break;
			case "reconnected":
				runtime.ctx.showStatus(`MCP server "${displayName}" reconnected (${result.toolCount} tools).`);
				break;
			case "unknown-server":
				runtime.ctx.showError(`Unknown MCP server: ${displayName}. Usage: ${SESSION_MCP_USAGE}`);
				break;
			case "undeclared":
				runtime.ctx.showWarning(
					`MCP server "${displayName}" is no longer in mcp.json; only /mcp disconnect is available.`,
				);
				break;
			case "disabled":
				runtime.ctx.showError(
					result.disabledReason === "project-stdio-unapproved"
						? "Project stdio servers need mcp.enableProjectConfig: true in the user config."
						: `MCP server "${displayName}" is disabled. Change mcp.json to enable it, then run /mcp connect again.`,
				);
				break;
			case "failed":
				runtime.ctx.showError(
					subcommand === "reconnect"
						? `MCP server "${displayName}" could not be reconnected; its previous tools stay listed.`
						: `MCP server "${displayName}" could not be connected; session tools are unchanged.`,
				);
				break;
			case "unavailable":
				runtime.ctx.showError(
					result.unavailableReason === "shared-pool"
						? `MCP server "${displayName}" uses a shared connection; /mcp reconnect is not available for it.`
						: "MCP controls are not available in this session.",
				);
				break;
		}
	} catch (error) {
		reportMcpControlFailure(runtime, subcommand, error);
	}
	return commandConsumed();
}

/**
 * A /mcp control that threw: a busy session warns; a refusal with operator text (another process
 * holds the session) shows that text; any other failure keeps the generic message, since its own
 * message may carry backend detail.
 */
function reportMcpControlFailure(runtime: BuiltinSlashCommandRuntime, subcommand: string, error: unknown): void {
	if ((error as { code?: string } | undefined)?.code === "busy")
		runtime.ctx.showWarning(`MCP ${subcommand} is unavailable while this session is busy.`);
	else runtime.ctx.showError(findOperatorMessage(error) ?? `MCP ${subcommand} failed.`);
}

/** One status row. Arrays keep the historical comma join; controls never reach the terminal. */
function formatModelSelectorForStatus(value: ModelSelectorValue | undefined): string {
	if (value == null) return "(unset)";
	const raw = typeof value === "string" ? value : value.join(",");
	return sanitizeDisplayLine(raw);
}

function formatModelAssignmentSummary(runtime: SlashCommandRuntime): string {
	// A partial session double (or an embedder driving the registry directly) may not
	// expose the live reader, so fall back to the persisted selection map instead of
	// throwing out of a read-only status command.
	const agentModelOverrides =
		runtime.session.getAgentModelOverrides?.() ?? runtime.settings.get("task.agentModelOverrides") ?? {};
	const lines = ["Model assignments:"];
	for (const targetId of GJC_MODEL_ASSIGNMENT_TARGET_IDS) {
		const target = GJC_MODEL_ASSIGNMENT_TARGETS[targetId];
		const modelSelector =
			target.settingsPath === "modelRoles" ? runtime.settings.getModelRole(targetId) : agentModelOverrides[targetId];
		lines.push(
			`  ${target.tag ?? target.id.toUpperCase()} (${target.name}): ${formatModelSelectorForStatus(modelSelector)}`,
		);
	}
	return lines.join("\n");
}

function parseModelCommandArgs(args: string): ParsedModelCommandArgs {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	const first = tokens[0]?.toLowerCase();
	if (first === "roles" || first === "assignments") return { kind: "summary" };

	const parseTarget = (
		token: string | undefined,
	): GjcModelAssignmentTargetId | GjcModelBatchAssignmentTargetId | undefined => {
		const normalized = token?.toLowerCase();
		if (GJC_MODEL_ASSIGNMENT_TARGET_IDS.includes(normalized as GjcModelAssignmentTargetId)) {
			return normalized as GjcModelAssignmentTargetId;
		}
		if (normalized === "all-role-agents" || normalized === "all-targets") return normalized;
		return undefined;
	};

	if (first === "assign") {
		const targetId = parseTarget(tokens[1]);
		if (targetId) return { kind: "assign", targetId, selector: tokens.slice(2).join(" "), hasExplicitTarget: true };
		return { kind: "assign", targetId: "default", selector: tokens.slice(1).join(" "), hasExplicitTarget: false };
	}

	const explicitTarget = parseTarget(first);
	if (explicitTarget) {
		return { kind: "assign", targetId: explicitTarget, selector: tokens.slice(1).join(" "), hasExplicitTarget: true };
	}
	if (first === "set") {
		const targetId = parseTarget(tokens[1]);
		if (targetId) return { kind: "assign", targetId, selector: tokens.slice(2).join(" "), hasExplicitTarget: true };
	}
	return { kind: "assign", targetId: "default", selector: args.trim(), hasExplicitTarget: false };
}
/**
 * Optional namespace prefix accepted on `/model <preset>` selectors so users
 * can disambiguate preset names from model ids with `gajae-code/<preset>`.
 * The bare preset name remains the canonical form.
 */
const MODEL_PRESET_NAMESPACE_PREFIX = "gajae-code/";

/**
 * Resolve a `/model <selector>` argument against the merged model-profile
 * registry. Returns the canonical profile name when `selector` is either a
 * bare preset name (`codex-medium`) or a namespaced one
 * (`gajae-code/codex-medium`); returns `undefined` otherwise so the caller
 * falls through to ordinary model resolution.
 *
 * Only selectors that do NOT look like `provider/model` references are
 * considered, so `/model anthropic/claude-...` is never hijacked by a preset.
 */
export function resolvePresetSelector(
	selector: string,
	modelRegistry: { getModelProfile?: (name: string) => unknown; getError?: () => unknown },
): string | undefined {
	const trimmed = selector.trim();
	if (!trimmed) return undefined;

	// Reject `provider/model` references outright: even if a preset happened to
	// be named `anthropic/claude`, the slash form is a model selector, not a
	// preset shortcut. The only accepted slash form is the `gajae-code/`
	// namespace prefix.
	if (trimmed.includes("/")) {
		if (!trimmed.toLowerCase().startsWith(MODEL_PRESET_NAMESPACE_PREFIX)) return undefined;
		const stripped = trimmed.slice(MODEL_PRESET_NAMESPACE_PREFIX.length);
		if (!stripped || stripped.includes("/")) return undefined;
		return matchProfileName(stripped, modelRegistry);
	}

	return matchProfileName(trimmed, modelRegistry);
}

function matchProfileName(
	candidate: string,
	modelRegistry: { getModelProfile?: (name: string) => unknown; getError?: () => unknown },
): string | undefined {
	// A registry load error means we cannot trust the profile index; fall
	// through to model resolution rather than guessing. A registry without a
	// getModelProfile surface (e.g. a minimal test fixture) has no presets.
	if (modelRegistry.getError?.()) return undefined;
	return modelRegistry.getModelProfile?.(candidate) ? candidate : undefined;
}

type NamedPresetActivation =
	| { matched: false }
	| { matched: true; ok: true; label: string }
	| { matched: true; ok: false; error: string };

async function tryActivateNamedModelPreset(
	runtime: SlashCommandRuntime,
	selector: string,
): Promise<NamedPresetActivation> {
	const presetName = resolvePresetSelector(selector, runtime.session.modelRegistry);
	if (!presetName) return { matched: false };
	try {
		const profileLabel = formatModelProfileDisplayLabel(
			runtime.session.modelRegistry.getModelProfile?.(presetName) ?? { name: presetName },
		);
		runtime.session.markUserModelSelection();
		await runtime.session.withSdkControlMutation(() =>
			activateModelProfile(
				{
					session: runtime.session,
					modelRegistry: runtime.session.modelRegistry,
					settings: runtime.settings,
					profileName: presetName,
				},
				{ persistDefault: false },
			),
		);
		return { matched: true, ok: true, label: profileLabel };
	} catch (err) {
		return { matched: true, ok: false, error: errorMessage(err) };
	}
}

function savedModelPresets(runtime: SlashCommandRuntime): Array<{ name: string; displayName: string }> {
	const registry = runtime.session.modelRegistry;
	const profiles = [...(registry.getModelProfiles?.()?.values() ?? [])];
	const resolved =
		profiles.length > 0
			? profiles
			: (registry.getAvailableModelProfileNames?.() ?? [])
					.map(name => registry.getModelProfile?.(name))
					.filter(profile => profile !== undefined);
	return resolved
		.map(profile => ({
			name: profile.name,
			displayName: formatModelProfileDisplayLabel(profile),
		}))
		.sort((left, right) => left.displayName.localeCompare(right.displayName) || left.name.localeCompare(right.name));
}

const MODEL_PRESET_EMPTY_GUIDANCE = [
	"No saved model presets.",
	"Create one under `profiles:` in ~/.gjc/agent/models.yml or launch with `gjc --mpreset <name>`.",
].join("\n");

async function handleModelPresetCommand(
	command: ParsedSlashCommand,
	runtime: SlashCommandRuntime,
): Promise<SlashCommandResult> {
	const selector = command.args.trim();
	if (selector) {
		const activation = await tryActivateNamedModelPreset(runtime, selector);
		if (!activation.matched) {
			return usage(`Unknown model preset: ${selector}. Run /modelpreset to list saved presets.`, runtime);
		}
		if (!activation.ok) {
			return usage(`Failed to activate model profile: ${activation.error}`, runtime);
		}
		await runtime.output(`Model profile: ${activation.label}`);
		await runtime.notifyTitleChanged?.();
		await runtime.notifyConfigChanged?.();
		return commandConsumed();
	}
	const presets = savedModelPresets(runtime);
	if (presets.length === 0) {
		await runtime.output(MODEL_PRESET_EMPTY_GUIDANCE);
		return commandConsumed();
	}
	const active = runtime.session.getActiveModelProfile?.();
	const lines = [
		"Saved model presets:",
		...presets.map(preset => {
			const name = preset.name === preset.displayName ? "" : ` (${preset.name})`;
			const current = preset.name === active ? " (current)" : "";
			return `  ${preset.displayName}${name}${current}`;
		}),
		"Use /modelpreset <name> or /model <name> to switch.",
	];
	await runtime.output(lines.join("\n"));
	return commandConsumed();
}

function splitExplicitThinkingSelector(selector: string): { baseSelector: string; thinkingLevel?: ThinkingLevel } {
	const trimmed = selector.trim();
	const { selector: baseSelector, thinkingLevel } = splitSelectorThinkingSuffix(trimmed);
	// Preserve the whole selector when the trailing suffix is not a valid thinking level.
	return thinkingLevel ? { baseSelector, thinkingLevel } : { baseSelector: trimmed };
}

interface ModelCommandSelection {
	model: Model;
	selector: string;
	thinkingLevel?: ThinkingLevel;
}

interface ModelCommandResolutionFailure {
	message: string;
}

type ModelCommandResolution =
	| { ok: true; selection: ModelCommandSelection }
	| { ok: false; failure: ModelCommandResolutionFailure };

function parseProviderQualifiedSelector(selector: string): { provider: string; modelId: string } | undefined {
	const splitSelector = splitExplicitThinkingSelector(selector);
	const parsed = parseModelString(splitSelector.baseSelector);
	if (!parsed) return undefined;
	return { provider: parsed.provider, modelId: parsed.id };
}

function resolveModelCommandSelectionFromAvailable(
	runtime: SlashCommandRuntime,
	selector: string,
	availableModels: Model[],
): ModelCommandSelection | undefined {
	const matchPreferences = { usageOrder: runtime.settings.getStorage()?.getModelUsageOrder() };
	const resolved = parseModelPattern(selector, availableModels, matchPreferences, {
		modelRegistry: runtime.session.modelRegistry,
		sessionId: runtime.session.sessionId,
		credentialSessionId: runtime.session.credentialSessionId,
	});
	if (!resolved.model) {
		return undefined;
	}

	const splitSelector = splitExplicitThinkingSelector(selector);
	const canonicalModel = runtime.session.modelRegistry.resolveCanonicalModel?.(splitSelector.baseSelector, {
		availableOnly: false,
		candidates: availableModels,
	});
	const persistedSelector =
		canonicalModel && modelsAreEqual(canonicalModel, resolved.model)
			? splitSelector.baseSelector
			: `${resolved.model.provider}/${resolved.model.id}`;
	return {
		model: resolved.model,
		selector: persistedSelector,
		thinkingLevel: resolved.explicitThinkingLevel ? resolved.thinkingLevel : undefined,
	};
}

function formatDiscoverableProviderFailure(
	selector: string,
	provider: string,
	modelId: string,
	runtime: SlashCommandRuntime,
): string {
	const state = runtime.session.modelRegistry.getProviderDiscoveryState?.(provider);
	const discovered = state?.models ?? [];
	const base = `Unknown model: ${selector}.`;
	if (!modelId.trim()) {
		return `${base} Local provider model selectors must use provider/model-id syntax with a non-empty model id.`;
	}
	if (!state) {
		return `${base} Provider ${provider} is configured for discovery but has not reported models yet.`;
	}
	if (state.status === "unavailable") {
		const details = state.error ? ` (${state.error})` : "";
		return `${base} Provider ${provider} discovery is unavailable${details}. Check the local endpoint and run /model again.`;
	}
	if (state.status === "unauthenticated") {
		return `${base} Provider ${provider} requires authentication before model discovery.`;
	}
	if (state.status === "empty") {
		return `${base} Provider ${provider} discovery succeeded but returned no models.`;
	}
	if (discovered.length > 0) {
		const preview = discovered.slice(0, 8).join(", ");
		const suffix = discovered.length > 8 ? ", …" : "";
		return `${base} Provider ${provider} did not report model ${modelId}. Available local models: ${preview}${suffix}.`;
	}
	return `${base} Provider ${provider} did not report model ${modelId}.`;
}

async function resolveModelCommandSelection(
	runtime: SlashCommandRuntime,
	selector: string,
): Promise<ModelCommandResolution> {
	let availableModels = runtime.session.getAvailableModels?.() ?? [];
	const initialSelection = resolveModelCommandSelectionFromAvailable(runtime, selector, availableModels as Model[]);
	if (initialSelection) {
		return { ok: true, selection: initialSelection };
	}

	const providerRef = parseProviderQualifiedSelector(selector);
	const refreshableProviders =
		runtime.session.modelRegistry?.getRefreshableProviders?.() ??
		runtime.session.modelRegistry?.getDiscoverableProviders?.() ??
		[];
	const canonicalProvider = providerRef
		? refreshableProviders.find(candidate => candidate.toLowerCase() === providerRef.provider.toLowerCase())
		: undefined;
	if (providerRef && canonicalProvider) {
		await runtime.session.modelRegistry.refreshProvider?.(
			canonicalProvider,
			"online",
			runtime.session.credentialSessionId,
		);
		availableModels = runtime.session.getAvailableModels?.() ?? [];
		const refreshedSelection = resolveModelCommandSelectionFromAvailable(
			runtime,
			selector,
			availableModels as Model[],
		);
		if (refreshedSelection) {
			return { ok: true, selection: refreshedSelection };
		}
		return {
			ok: false,
			failure: {
				message: formatDiscoverableProviderFailure(selector, canonicalProvider, providerRef.modelId, runtime),
			},
		};
	}

	return {
		ok: false,
		failure: {
			message: `Unknown model: ${selector}. Configure or login to a provider first, then list/select models with /model.`,
		},
	};
}

function getModelAssignmentTargetIds(
	targetId: GjcModelAssignmentTargetId | GjcModelBatchAssignmentTargetId,
): GjcModelAssignmentTargetId[] {
	if (targetId === "all-role-agents") return [...GJC_MODEL_ROLE_AGENT_TARGET_IDS];
	if (targetId === "all-targets") return [...GJC_MODEL_ASSIGNMENT_TARGET_IDS];
	return [targetId];
}

function formatModelAssignmentSuccess(
	targetId: GjcModelAssignmentTargetId | GjcModelBatchAssignmentTargetId,
	selector: string,
): string {
	if (targetId === "all-role-agents") {
		return `Role-agent models set to ${selector} for EXECUTOR, ARCHITECT, PLANNER, CRITIC.`;
	}
	if (targetId === "all-targets") {
		return `All model targets set to ${selector} for DEFAULT, EXECUTOR, ARCHITECT, PLANNER, CRITIC, IMAGE.`;
	}
	if (targetId === "default") return `Default model set to ${selector}.`;
	return `${targetId} agent model set to ${selector}.`;
}

function modelSelectionUsage(runtime: SlashCommandRuntime, currentModelLine?: string): string {
	return [
		currentModelLine,
		formatModelAssignmentSummary(runtime),
		"Use /model <model> for DEFAULT, or /model <target> <model[:effort]> for EXECUTOR, ARCHITECT, PLANNER, or CRITIC.",
		"Use /model <preset> or /model gajae-code/<preset> to activate a known model profile.",
		formatModelOnboardingGuidance(),
	]
		.filter((line): line is string => Boolean(line))
		.join("\n\n");
}

/** Opt into the paste-a-code OAuth login for browsers that cannot reach this machine. */
const MANUAL_LOGIN_FLAG = "--manual";

const EFFORT_COMMAND_INPUT_HINT = "[inherit|off|minimal|low|medium|high|xhigh|max]";
const EFFORT_COMMAND_ACCEPTED_VALUES = ["inherit", "off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function effortCommandUsage(prefix?: string): string {
	return [prefix, `Usage: /effort ${EFFORT_COMMAND_INPUT_HINT}`]
		.filter((line): line is string => Boolean(line))
		.join("\n");
}

function formatEffortStatus(runtime: SlashCommandRuntime): string {
	const current = runtime.session.thinkingLevel ?? ThinkingLevel.Off;
	const configuredDefault = runtime.settings.get("defaultThinkingLevel");
	const supported = runtime.session.getAvailableThinkingLevels();
	return [
		`Current effective effort: ${current}`,
		`Configured default effort: ${configuredDefault}`,
		`Accepted values: ${EFFORT_COMMAND_ACCEPTED_VALUES.join(", ")}`,
		`Current-model supported levels: ${supported.length > 0 ? supported.join(", ") : "(none reported)"}`,
	].join("\n");
}

async function handleEffortCommand(
	command: ParsedSlashCommand,
	runtime: SlashCommandRuntime,
): Promise<SlashCommandResult> {
	const tokens = command.args.trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) {
		await runtime.output(formatEffortStatus(runtime));
		return commandConsumed();
	}
	if (tokens.length !== 1) {
		return usage(effortCommandUsage("Invalid effort input."), runtime);
	}

	const requestedToken = tokens[0];
	const requestedLevel = parseThinkingLevel(requestedToken);
	if (!requestedToken || !requestedLevel) {
		return usage(effortCommandUsage(`Invalid effort: ${tokens[0] ?? ""}.`), runtime);
	}

	const levelToApply =
		requestedLevel === ThinkingLevel.Inherit ? runtime.settings.get("defaultThinkingLevel") : requestedLevel;
	await runtime.session.setThinkingLevelForControl(levelToApply, false);
	const effectiveLevel = runtime.session.thinkingLevel ?? ThinkingLevel.Off;
	const requestedLabel =
		requestedLevel === ThinkingLevel.Inherit ? `${requestedLevel} (${levelToApply})` : requestedLevel;
	const clampedSuffix =
		effectiveLevel === levelToApply ? "" : ` Requested ${levelToApply}; effective ${effectiveLevel}.`;
	await runtime.output(
		`Reasoning effort set to ${requestedLabel}. Effective effort: ${effectiveLevel}.${clampedSuffix}`,
	);
	return commandConsumed();
}

function refreshStatusLine(ctx: InteractiveModeContext): void {
	ctx.statusLine.invalidate();
	ctx.updateEditorTopBorder();
	ctx.ui.requestRender();
}

type ChangelogCommandArgs = { showFull: boolean } | { error: string };

function parseChangelogCommandArgs(args: string): ChangelogCommandArgs {
	const normalized = args.trim().toLowerCase();
	if (!normalized) return { showFull: false };
	if (normalized === "full" || normalized === "--full") return { showFull: true };
	return { error: "Usage: /changelog [full|--full]" };
}

function buildChangelogCommandOutput(showFull: boolean): string {
	const allEntries = getDisplayChangelogEntries();
	const entriesToShow = showFull ? allEntries : allEntries.slice(0, 3);
	const changelogMarkdown =
		entriesToShow.length > 0
			? [...entriesToShow]
					.reverse()
					.map(entry => entry.content)
					.join("\n\n")
			: "No changelog entries found.";
	const title = showFull ? "Full Changelog" : "Recent Changes";
	const hint = showFull ? "" : "\n\nUse `/changelog --full` to view the complete changelog.";
	return `${title}\n\n${changelogMarkdown}${hint}`;
}

type NotifyServiceArgs = { provider?: NotificationProvider; probe: boolean; message?: string } | { error: string };

function isNotificationProvider(value: string): value is NotificationProvider {
	return value === "telegram" || value === "discord" || value === "slack";
}

function parseNotifyServiceArgs(input: string, allowMessage: boolean): NotifyServiceArgs {
	const tokens = input.trim().split(/\s+/).filter(Boolean);
	let provider: NotificationProvider | undefined;
	let probe = false;
	const message: string[] = [];
	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index]!;
		if (token === "--probe") {
			if (allowMessage) return { error: "--probe is valid only for /notify health." };
			probe = true;
			continue;
		}
		if (token === "--provider" || token.startsWith("--provider=")) {
			const value = token === "--provider" ? tokens[++index] : token.slice("--provider=".length);
			if (!value || !isNotificationProvider(value)) {
				return { error: "--provider must be telegram, discord, or slack." };
			}
			if (provider && provider !== value) return { error: "Conflicting notification providers were supplied." };
			provider = value;
			continue;
		}
		if (!provider && message.length === 0 && isNotificationProvider(token)) {
			provider = token;
			continue;
		}
		if (token.startsWith("--")) return { error: `Unknown notification option: ${token}` };
		message.push(token);
	}
	if (!allowMessage && message.length > 0) return { error: "Health accepts only a provider and --probe." };
	return {
		...(provider ? { provider } : {}),
		probe,
		...(message.length > 0 ? { message: message.join(" ") } : {}),
	};
}

const shutdownHandlerTui = (_command: ParsedSlashCommand, runtime: TuiSlashCommandRuntime): SlashCommandResult => {
	runtime.ctx.editor.setText("");
	void runtime.ctx.shutdown();
	return commandConsumed();
};

const IMPORT_SESSION_RETAINED_DESCRIPTOR_AUTHORITY_AVAILABLE = process.platform === "linux";

const BUILTIN_SLASH_COMMAND_REGISTRY: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "aside",
		priority: 32,
		description: "Run the Aside CLI from the composer",
		acpDescription: "Run the Aside CLI",
		subcommands: [
			{ name: "exec", description: "Run Aside with a prompt", usage: "[args] <prompt>" },
			{ name: "repl", description: "Aside REPL is terminal-only; prints the outside command" },
			{ name: "mcp", description: "Print MCP registration using the resolved CLI path" },
			{ name: "account", description: "Inspect or select Aside CLI accounts", usage: "[list|status|use]" },
			{ name: "help", description: "Show /aside usage" },
		],
		inlineHint: "[exec|repl|mcp|account|help|<prompt>]",
		acpInputHint: "[exec|repl|mcp|account|help|<prompt>]",
		allowArgs: true,
		localHeadless: true,
		handle: handleAsideAcp,
	},
	{
		name: "import-session",
		priority: 29,
		description: "Import a Codex or Claude transcript into native GJC history",
		inlineHint: "<transcript-file> [--provider codex|claude]",
		allowArgs: true,
		acp: false,
		localHeadless: true,
		handle: async (command, runtime) => {
			if (runtime.session?.isStreaming) return usage("Cannot import a session while streaming.", runtime);
			const outcome = await runSessionImportCommand(command.args, runtime.cwd);
			if (outcome.kind === "error") {
				await runtime.output(outcome.message);
				return { consumed: true, exitCode: 1 };
			}
			await runtime.output(formatProviderSessionImportSummary(outcome.result));
			return { consumed: true };
		},
	},
	{
		name: "notify",
		priority: 30,
		description: "Notification status, health, test, recovery, and session on/off",
		acpDescription: "Notification status, health, test, recovery, and session on/off",
		subcommands: [
			{ name: "on", description: "Enable notifications for this session" },
			{ name: "off", description: "Disable notifications for this session" },
			{ name: "status", description: "Show notification configuration (no secrets)" },
			{
				name: "health",
				description: "Config, ownership, endpoint, and selected-provider health",
				usage: "[provider] [--probe]",
			},
			{ name: "test", description: "Send a test notification", usage: "[provider|--provider provider] [message]" },
			{ name: "recovery", description: "Clear dead-owner locks and stale endpoint files" },
			{ name: "setup", description: "How to pair a Telegram bot (run in a terminal)" },
		],
		inlineHint: "[on|off|status|health|test|recovery|setup]",
		acpInputHint: "[on|off|status|health|test|recovery|setup]",
		allowArgs: true,
		handle: async (command, runtime) => {
			const { verb, rest } = parseSubcommand(command.args);
			const action = verb || "status";
			// Session-local notification controls are extension-owned. Always pass them
			// through so this builtin cannot shadow the live per-session command.
			if (action === "on" || action === "off") return { prompt: command.text };
			const stateRoot = path.join(runtime.cwd, ".gjc", "state");
			switch (action) {
				case "status": {
					const { buildNotificationStatusReport, formatNotificationStatusReport } = await import(
						"../sdk/bus/notification-service"
					);
					await runtime.output(formatNotificationStatusReport(buildNotificationStatusReport(runtime.settings)));
					return commandConsumed();
				}
				case "health": {
					const parsed = parseNotifyServiceArgs(rest, false);
					if ("error" in parsed) {
						return usage(`Usage: /notify health [telegram|discord|slack] [--probe]\n${parsed.error}`, runtime);
					}
					const { checkNotificationHealth, formatNotificationHealthReport } = await import(
						"../sdk/bus/notification-service"
					);
					const report = await checkNotificationHealth({
						settings: runtime.settings,
						stateRoot,
						provider: parsed.provider,
						probe: parsed.probe,
					});
					await runtime.output(formatNotificationHealthReport(report));
					return commandConsumed();
				}
				case "test": {
					const parsed = parseNotifyServiceArgs(rest, true);
					if ("error" in parsed) {
						return usage(
							`Usage: /notify test [telegram|discord|slack|--provider provider] [message]\n${parsed.error}`,
							runtime,
						);
					}
					const { sendNotificationTest, formatNotificationTestResult } = await import(
						"../sdk/bus/notification-service"
					);
					const result = await sendNotificationTest({
						settings: runtime.settings,
						provider: parsed.provider,
						text: parsed.message,
						deps: {
							providerRuntimeStatus: async provider => {
								const status =
									provider === "telegram"
										? await new (await import("../sdk/bus/telegram-daemon-control")).TelegramDaemonController(
												runtime.settings,
											).status()
										: await new (await import("../sdk/bus/chat-daemon-control")).ChatDaemonController(
												runtime.settings,
												provider,
											).status();
								return status.health === "running" ? "ready" : "inactive";
							},
						},
					});
					await runtime.output(formatNotificationTestResult(result));
					return commandConsumed();
				}
				case "recovery": {
					const { recoverNotifications, formatNotificationRecoveryReport } = await import(
						"../sdk/bus/notification-service"
					);
					const report = await recoverNotifications({ settings: runtime.settings, stateRoot });
					await runtime.output(formatNotificationRecoveryReport(report));
					return commandConsumed();
				}
				case "setup":
					return usage(
						"Run `gjc notify setup` in a terminal to pair a Telegram bot token with a private chat (interactive; requires a TTY).",
						runtime,
					);
				default:
					return usage(`Usage: /notify [on|off|status|health|test|recovery|setup] (got "${action}")`, runtime);
			}
		},
	},
	{
		name: "settings",
		priority: 40,
		description: "Open settings and preferences",
		handleTui: (_command, runtime) => {
			runtime.ctx.showSettingsSelector();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "language",
		priority: 41,
		description: "Change the interactive UI language, or show the current one",
		subcommands: UI_LANGUAGES.map(code => ({ name: code, description: UI_LANGUAGE_LABELS[code] })),
		inlineHint: `[${UI_LANGUAGES.join("|")}]`,
		allowArgs: true,
		handleTui: (command, runtime) => {
			const ctx = runtime.ctx;
			const requested = command.args?.trim() ?? "";
			const current = resolveUiLanguage(ctx.settings.get("ui.language"));
			if (!requested) {
				ctx.showStatus(
					`${uiString(current, "language.current")} ${UI_LANGUAGE_LABELS[current]} · /language [${UI_LANGUAGES.join("|")}]`,
				);
				ctx.editor.setText("");
				return;
			}
			const selected = parseUiLanguage(requested);
			if (!selected) {
				const available = UI_LANGUAGES.map(code => `${code} (${UI_LANGUAGE_LABELS[code]})`).join(", ");
				ctx.showError(`${uiString(current, "language.unknown")}: "${requested}". ${available}`);
				ctx.editor.setText("");
				return;
			}
			if (!ctx.settings.canWriteDurableConfig()) {
				ctx.showError(
					"Cannot change settings while config.yml has invalid YAML syntax. Repair config.yml and reload settings.",
				);
				ctx.editor.setText("");
				return;
			}
			try {
				ctx.settings.set("ui.language", selected);
			} catch (error) {
				ctx.showError(error instanceof Error ? error.message : String(error));
				ctx.editor.setText("");
				return;
			}
			ctx.statusLine.invalidate();
			ctx.ui.invalidate();
			ctx.showStatus(`${uiString(selected, "language.changed")} ${UI_LANGUAGE_LABELS[selected]}`);
			ctx.editor.setText("");
		},
	},
	{
		name: "theme",
		description: "Change theme immediately, or open the theme selector without args",
		inlineHint: "[theme]",
		allowArgs: true,
		handleTui: async (command, runtime) => {
			const ctx = runtime.ctx;
			const name = command.args?.trim();
			if (!name) {
				ctx.showThemeSelector();
				ctx.editor.setText("");
				return;
			}
			const available = await getAvailableThemes();
			if (!available.includes(name)) {
				ctx.showError(`Unknown theme "${name}". Available themes: ${available.join(", ")}`);
				ctx.editor.setText("");
				return;
			}
			if (!ctx.settings.canWriteDurableConfig()) {
				ctx.showError(
					"Cannot change settings while config.yml has invalid YAML syntax. Repair config.yml and reload settings.",
				);
				ctx.editor.setText("");
				return;
			}
			try {
				ctx.settings.set(getDetectedThemeSettingsPath(), name);
			} catch (error) {
				ctx.showError(error instanceof Error ? error.message : String(error));
				ctx.editor.setText("");
				return;
			}
			const result = await setTheme(name, true, { shouldApply: () => !ctx.isStopped?.() });
			if (ctx.isStopped?.()) return;
			ctx.statusLine.invalidate();
			ctx.updateEditorTopBorder();
			ctx.ui.invalidate();
			if (result.success) {
				ctx.showStatus(`Theme changed to ${name}`);
			} else {
				ctx.showError(`Failed to load theme "${name}": ${result.error}\nFell back to dark theme.`);
			}
			ctx.editor.setText("");
		},
	},
	{
		name: "pet",
		description: "Gajae pet living beside the composer",
		subcommands: PET_COMMAND_OPTIONS.map(option => ({ name: option.name, description: option.description })),
		inlineHint: PET_COMMAND_HINT,
		allowArgs: true,
		handleTui: (command, runtime) => {
			const ctx = runtime.ctx;
			const raw = command.args?.trim().toLowerCase() ?? "";
			const arg =
				PET_COMMAND_OPTIONS.find(option => option.name.toLowerCase() === raw)?.mode ??
				PET_COMMAND_DEPRECATED_INPUTS[raw];
			if (!raw) {
				ctx.showPetSelector();
				ctx.editor.setText("");
				return;
			}
			if (arg) {
				// The shared commit policy rechecks capability, persists only on
				// acceptance, and surfaces the actionable warning on rejection.
				if (ctx.setPetMode(arg)) {
					const name = arg === "off" ? "Gajae pet hidden" : `${PET_SKINS[arg].label} is here`;
					ctx.showStatus(name);
				}
			} else {
				ctx.showStatus(`Usage: /pet ${PET_COMMAND_HINT}`, { dim: true });
			}
			ctx.editor.setText("");
		},
	},
	{
		name: "goal",
		priority: 84,
		description: "Plan and track an autonomous goal",
		subcommands: [
			{ name: "set", description: "Set or replace the goal", usage: "<objective>" },
			{ name: "show", description: "Show current goal details" },
			{ name: "pause", description: "Pause the current goal" },
			{ name: "resume", description: "Resume a paused goal" },
			{ name: "drop", description: "Drop the current goal" },
		],
		inlineHint: "[objective]",
		allowArgs: true,
		handleTui: async (command, runtime: BuiltinSlashCommandRuntime) => {
			// The goal command always consumes the typed input: it either submits
			// the bare objective (never the literal `/goal …` text the user typed)
			// or shows a warning, so the normal submission path never records it in
			// input history. Preserve the typed command whenever args were supplied
			// — including the first-time `/goal set <objective>` case where goal
			// mode was not yet active. A previous `wasGoalModeEnabled` guard dropped
			// that first-time case from history (up/down-arrow recall).
			const args = command.args || undefined;
			if (runtime.composer?.inputRewritten) {
				await runtime.ctx.goalModeController.handleCommand(args, true);
			} else {
				await runtime.ctx.goalModeController.handleCommand(args);
			}
			if (command.args) {
				runtime.ctx.editor.addToHistory(command.text);
			}
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "model",
		aliases: ["models"],
		description: "Select model (opens selector UI)",
		acpDescription: "Show current model selection",
		inlineHint: "[target] <model>",
		acpInputHint: "[target] <model>",
		allowArgs: true,
		handle: async (command, runtime) => {
			if (command.args) {
				const parsedArgs = parseModelCommandArgs(command.args);
				if (parsedArgs.kind === "summary") {
					await runtime.output(formatModelAssignmentSummary(runtime));
					return commandConsumed();
				}

				const targetIds = getModelAssignmentTargetIds(parsedArgs.targetId);
				const modelId = parsedArgs.selector;
				if (!modelId) {
					return usage(
						modelSelectionUsage(runtime, `Missing model for ${parsedArgs.targetId.toUpperCase()}.`),
						runtime,
					);
				}
				// Preset shortcut: when the selector names a known model profile
				// (optionally `gajae-code/`-prefixed) and the target is implicit,
				// activate the profile immediately instead of treating the preset name
				// as a model id and failing with "Unknown model". Explicit targets,
				// including `/model default <preset>`, remain ordinary assignments.
				if (parsedArgs.targetId === "default" && !parsedArgs.hasExplicitTarget) {
					const activation = await tryActivateNamedModelPreset(runtime, modelId);
					if (activation.matched) {
						if (!activation.ok) {
							return usage(`Failed to activate model profile: ${activation.error}`, runtime);
						}
						await runtime.output(`Model profile: ${activation.label}`);
						await runtime.notifyTitleChanged?.();
						await runtime.notifyConfigChanged?.();
						return commandConsumed();
					}
				}
				const observedOwnership = readDurableModelProfileOwnership(runtime.settings);
				const resolution = await resolveModelCommandSelection(runtime, modelId);
				if (!resolution.ok) {
					return usage(modelSelectionUsage(runtime, resolution.failure.message), runtime);
				}
				const { selection } = resolution;
				if (
					selection.thinkingLevel === undefined &&
					targetIds.some(targetId => requiresExplicitThinkingChoice(selection.model, targetId))
				) {
					return usage(
						modelSelectionUsage(
							runtime,
							`Model ${selection.model.provider}/${selection.model.id} requires an explicit effort suffix.`,
						),
						runtime,
					);
				}
				try {
					const includesDefault = targetIds.includes("default");
					const includesRoleAgent = targetIds.some(role => role !== "default");
					if (includesRoleAgent) {
						const apiKey = await runtime.session.modelRegistry.getApiKey(
							selection.model,
							runtime.session.credentialSessionId,
						);
						if (!apiKey) {
							throw new Error(`No API key for ${selection.model.provider}/${selection.model.id}`);
						}
					}
					if (includesRoleAgent && !includesDefault) runtime.session.markUserModelSelection();

					const overrides = runtime.settings.get("task.agentModelOverrides");
					const assignments = new Map<GjcModelAssignmentTargetId, string>();
					const existingDefaultThinkingLevel =
						selection.thinkingLevel !== undefined
							? selection.thinkingLevel
							: runtime.session.getActiveModelProfile?.()
								? undefined
								: extractExplicitThinkingSelector(runtime.settings.getModelRole("default"), runtime.settings);
					const persistedSelector = formatModelSelectorValue(selection.selector, existingDefaultThinkingLevel);
					for (const targetId of targetIds) {
						if (targetId === "default") {
							assignments.set(targetId, persistedSelector);
							continue;
						}
						const thinkingLevel =
							selection.thinkingLevel ?? extractExplicitThinkingSelector(overrides[targetId], runtime.settings);
						assignments.set(targetId, formatModelSelectorValue(selection.selector, thinkingLevel));
					}

					if (includesDefault) {
						await runtime.session.setModel(selection.model, "default", {
							observedOwnership,
							assignments,
							selector: selection.selector,
							thinkingLevel: existingDefaultThinkingLevel,
							cause: "user-selection",
						});
						if (existingDefaultThinkingLevel) {
							await runtime.session.setThinkingLevelForSession(existingDefaultThinkingLevel);
						}
					}
					if (!includesDefault) {
						const materializedProfile = await materializeActiveModelProfileAssignments({
							session: runtime.session,
							settings: runtime.settings,
							observedOwnership,
							assignments,
						});
						if (!materializedProfile) {
							await commitModelAssignments(runtime.settings, assignments, observedOwnership);
							for (const targetId of assignments.keys()) {
								const target = GJC_MODEL_ASSIGNMENT_TARGETS[targetId];
								runtime.session.markProfileRoleOverrideManual?.(target.settingsPath, targetId);
							}
						}
					}
					runtime.settings.getStorage()?.recordModelUsage(`${selection.model.provider}/${selection.model.id}`);
					await runtime.output(
						formatModelAssignmentSuccess(
							parsedArgs.targetId,
							assignments.get(targetIds[0] ?? "default") ?? persistedSelector,
						),
					);
					if (includesDefault) await runtime.notifyTitleChanged?.();
					await runtime.notifyConfigChanged?.();
					return commandConsumed();
				} catch (err) {
					return usage(`Failed to set model: ${errorMessage(err)}`, runtime);
				}
			}

			const model = runtime.session.model;
			await runtime.output(
				modelSelectionUsage(
					runtime,
					model ? `Current model: ${model.provider}/${model.id}` : "No model is currently selected.",
				),
			);
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			if (command.args.trim()) {
				const result = await BUILTIN_SLASH_COMMAND_LOOKUP.get(command.name)?.handle?.(
					command,
					toSlashCommandRuntime(runtime),
				);
				runtime.ctx.statusLine.invalidate();
				runtime.ctx.updateEditorBorderColor();
				runtime.ctx.editor.setText("");
				runtime.ctx.ui.requestRender();
				return result;
			}
			runtime.ctx.showModelSelector();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "modelpreset",
		description: "Switch model preset (opens picker UI)",
		acpDescription: "List or switch model preset",
		inlineHint: "[name]",
		acpInputHint: "[name]",
		allowArgs: true,
		handle: handleModelPresetCommand,
		handleTui: async (command, runtime) => {
			if (command.args.trim()) {
				const result = await BUILTIN_SLASH_COMMAND_LOOKUP.get(command.name)?.handle?.(
					command,
					toSlashCommandRuntime(runtime),
				);
				runtime.ctx.statusLine.invalidate();
				runtime.ctx.updateEditorBorderColor();
				runtime.ctx.editor.setText("");
				runtime.ctx.ui.requestRender();
				return result;
			}
			runtime.ctx.editor.setText("");
			runtime.ctx.showModelSelector({ initialView: "preset-picker" });
		},
	},
	{
		name: "effort",
		description: "Show or set model reasoning effort",
		acpDescription: "Show or set model reasoning effort",
		inlineHint: EFFORT_COMMAND_INPUT_HINT,
		acpInputHint: EFFORT_COMMAND_INPUT_HINT,
		allowArgs: true,
		handle: handleEffortCommand,
		handleTui: async (command, runtime) => {
			if (command.args.trim()) {
				const result = await handleEffortCommand(command, toSlashCommandRuntime(runtime));
				runtime.ctx.statusLine.invalidate();
				runtime.ctx.updateEditorBorderColor();
				runtime.ctx.updateEditorTopBorder();
				runtime.ctx.editor.setText("");
				runtime.ctx.ui.requestRender();
				return result;
			}

			runtime.ctx.showEffortSelector();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "fast",
		description: "Toggle priority service tier (OpenAI service_tier=priority, Anthropic speed=fast)",
		acpDescription: "Toggle fast mode",
		acpInputHint: "[on|off|status]",
		subcommands: [
			{ name: "on", description: "Enable fast mode" },
			{ name: "off", description: "Disable fast mode" },
			{ name: "status", description: "Show fast mode status" },
		],
		allowArgs: true,
		handle: async (command, runtime) => {
			const arg = command.args.toLowerCase();
			if (!arg || arg === "toggle") {
				const enabled = await runtime.session.toggleFastMode();
				await runtime.output(`Fast mode ${enabled ? "enabled" : "disabled"}.`);
				return commandConsumed();
			}
			if (arg === "on") {
				await runtime.session.setFastMode(true);
				await runtime.output("Fast mode enabled.");
				return commandConsumed();
			}
			if (arg === "off") {
				await runtime.session.setFastMode(false);
				await runtime.output("Fast mode disabled.");
				return commandConsumed();
			}
			if (arg === "status") {
				await runtime.output(
					buildFastStatusReport({
						session: runtime.session,
						roleTargets: fastStatusRoleTargets(),
						iconFast: theme.icon.fast,
					}),
				);
				return commandConsumed();
			}
			return usage("Usage: /fast [on|off|status]", runtime);
		},
		handleTui: async (command, runtime) => {
			const arg = command.args.trim().toLowerCase();
			if (!arg || arg === "toggle") {
				const enabled = await runtime.ctx.session.toggleFastMode();
				refreshStatusLine(runtime.ctx);
				runtime.ctx.showStatus(`Fast mode ${enabled ? "enabled" : "disabled"}.`);
				runtime.ctx.editor.setText("");
				return;
			}
			if (arg === "on") {
				await runtime.ctx.session.setFastMode(true);
				refreshStatusLine(runtime.ctx);
				runtime.ctx.showStatus("Fast mode enabled.");
				runtime.ctx.editor.setText("");
				return;
			}
			if (arg === "off") {
				await runtime.ctx.session.setFastMode(false);
				refreshStatusLine(runtime.ctx);
				runtime.ctx.showStatus("Fast mode disabled.");
				runtime.ctx.editor.setText("");
				return;
			}
			if (arg === "status") {
				const report = buildFastStatusReport({
					session: runtime.ctx.session,
					roleTargets: fastStatusRoleTargets(),
					iconFast: theme.icon.fast,
					formatInactive: text => theme.fg("dim", text),
				});
				runtime.ctx.chatContainer.addChild(new Spacer(1));
				runtime.ctx.chatContainer.addChild(new DynamicBorder());
				runtime.ctx.chatContainer.addChild(new Text(report, 1, 0));
				runtime.ctx.chatContainer.addChild(new DynamicBorder());
				runtime.ctx.ui.requestRender();
				runtime.ctx.editor.setText("");
				return;
			}
			runtime.ctx.showStatus("Usage: /fast [on|off|status]");
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "routing",
		description: "Show or set up sub-agent model autorouting",
		acpDescription: "Show or set up sub-agent model autorouting",
		inlineHint: "[on|off|status]",
		acpInputHint: "[on|off|status]",
		subcommands: [
			{ name: "on", description: "Enable autorouting" },
			{ name: "off", description: "Disable autorouting" },
			{ name: "status", description: "Show effective autorouting tiers" },
		],
		allowArgs: true,
		handle: async (command, runtime) => {
			const arg = command.args.trim().toLowerCase();
			if (arg === "on" || arg === "off") {
				try {
					// Mirror SelectorController#assertSmartRoutingWritable: the non-TUI (ACP/SDK)
					// dispatch path must honor the same scoped-session guard as the TUI controller,
					// otherwise a --models-scoped session can toggle routing through /routing on|off.
					if ((runtime.session.scopedModels?.length ?? 0) > 0) {
						throw new Error("Smart-routing settings are read-only in a --models-scoped session.");
					}
					runtime.settings.set("task.autorouting.enabled", arg === "on");
				} catch (err) {
					return usage(`Failed to change autorouting: ${errorMessage(err)}`, runtime);
				}
				await runtime.output(
					buildAutoroutingStatusReport({
						effective: runtime.settings.getEffectiveAutorouting(),
						tiers: runtime.settings.get("task.autorouting.tiers"),
						provenance: runtime.settings.get("task.autorouting.provenance"),
					}),
				);

				return commandConsumed();
			}
			if (arg === "" || arg === "status") {
				await runtime.output(
					buildAutoroutingStatusReport({
						effective: runtime.settings.getEffectiveAutorouting(),
						tiers: runtime.settings.get("task.autorouting.tiers"),
						provenance: runtime.settings.get("task.autorouting.provenance"),
					}),
				);

				return commandConsumed();
			}
			return usage("Usage: /routing [on|off|status]", runtime);
		},
		handleTui: async (command, runtime) => {
			const arg = command.args.trim().toLowerCase();
			runtime.ctx.editor.setText("");
			if (arg === "") {
				runtime.ctx.showModelSelector({ smartRoutingOnly: true });
				return;
			}
			if (arg === "on" || arg === "off") {
				// Route through the controller so the toggle honors the same
				// scoped-session and durable-config guards as the panel.
				await runtime.ctx.setAutoroutingEnabled(arg === "on");
			} else if (arg !== "status") {
				runtime.ctx.showStatus("Usage: /routing [on|off|status]");
				return;
			}
			const report = buildAutoroutingStatusReport({
				effective: runtime.ctx.settings.getEffectiveAutorouting(),
				tiers: runtime.ctx.settings.get("task.autorouting.tiers"),
				provenance: runtime.ctx.settings.get("task.autorouting.provenance"),
			});
			runtime.ctx.chatContainer.addChild(new Spacer(1));
			runtime.ctx.chatContainer.addChild(new DynamicBorder());
			runtime.ctx.chatContainer.addChild(new Text(report, 1, 0));
			runtime.ctx.chatContainer.addChild(new DynamicBorder());
			runtime.ctx.ui.requestRender();
		},
	},
	{
		name: "export",
		priority: 50,
		description: "Export this session to an HTML file",
		inlineHint: "[path]",
		allowArgs: true,
		handle: async (command, runtime) => {
			const arg = command.args.trim();
			// Match the interactive `/export` behavior: clipboard aliases are not a
			// valid export target. Without this, the literal value (`copy`,
			// `--copy`, `clipboard`) is passed to `exportToHtml` and becomes the
			// output filename.
			if (arg === "--copy" || arg === "clipboard" || arg === "copy") {
				return usage("Use /dump to copy the session to clipboard.", runtime);
			}
			try {
				const filePath = await runtime.session.exportToHtml(arg || undefined);
				await runtime.output(`Session exported to: ${filePath}`);
				return commandConsumed();
			} catch (err) {
				return usage(`Failed to export session: ${errorMessage(err)}`, runtime);
			}
		},
		handleTui: async (command, runtime) => {
			await runtime.ctx.handleExportCommand(command.text);
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "copy",
		priority: 55,
		description: "Copy the last response for review or sharing",
		// Public `/copy` is strict zero-argument, but `allowArgs` lets the
		// TUI dispatcher route `/copy <arg>` here so it can be rejected locally
		// instead of falling through as a model prompt.
		allowArgs: true,
		handleTui: (command, runtime) => {
			if (command.args.trim().length > 0) {
				runtime.ctx.showError("Usage: /copy");
				runtime.ctx.editor.setText("");
				return;
			}
			runtime.ctx.handleCopyCommand();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "dump",
		priority: 54,
		description: "Dump the full transcript for review or sharing",
		acpDescription: "Return full transcript as plain text",
		handle: async (_command, runtime) => {
			const text = runtime.session.formatSessionAsText();
			await runtime.output(text || "No messages to dump yet.");
			return commandConsumed();
		},
		handleTui: async (_command, runtime) => {
			await runtime.ctx.handleDumpCommand();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "session",
		priority: 88,
		description: "Show session info or delete the current session transcript/artifacts",
		acpDescription: "Show session information",
		acpInputHint: "info|delete",
		subcommands: [
			{ name: "info", description: "Show current session id, title, and workspace" },
			{ name: "delete", description: "Delete current session transcript and artifacts" },
		],
		allowArgs: true,
		handle: async (command, runtime) => {
			if (!command.args || command.args === "info") {
				const stats = runtime.session.getSessionStats();
				const lines = [
					`Session: ${runtime.session.sessionId}`,
					`Title: ${runtime.session.sessionName}`,
					`CWD: ${runtime.cwd}`,
					"",
					"Tokens",
					`Input: ${stats.tokens.input.toLocaleString()}`,
					`Output: ${stats.tokens.output.toLocaleString()}`,
				];
				if (stats.tokens.cacheRead > 0) {
					lines.push(`Cache Read: ${stats.tokens.cacheRead.toLocaleString()}`);
				}
				if (stats.tokens.cacheWrite > 0) {
					lines.push(`Cache Write: ${stats.tokens.cacheWrite.toLocaleString()}`);
				}
				lines.push(`Total: ${stats.tokens.total.toLocaleString()}`);
				if (stats.cost > 0 || stats.premiumRequests > 0) {
					lines.push("", "Cost");
					if (stats.cost > 0) {
						lines.push(`Total: ${stats.cost.toFixed(4)}`);
					}
					if (stats.premiumRequests > 0) {
						lines.push(`Premium Requests: ${stats.premiumRequests.toLocaleString()}`);
					}
				}
				const cacheMissSummary = stats.costBreakdown
					? computeCacheMissCostSummary(stats.tokens, {
							kind: "persisted-aggregate",
							costBreakdown: stats.costBreakdown,
						})
					: undefined;
				if (cacheMissSummary) {
					lines.push("", "Cache Miss Cost", ...formatCacheMissSummaryLines(cacheMissSummary));
				}
				await runtime.output(lines.join("\n"));
				return commandConsumed();
			}
			if (command.args === "delete") {
				if (runtime.session.isStreaming) return usage("Cannot delete the session while streaming.", runtime);
				const sessionFile = runtime.sessionManager.getSessionFile();
				if (!sessionFile) return usage("No session file to delete (in-memory session).", runtime);
				// Route through the active SessionManager so the persist writer is
				// closed before the file is deleted. Constructing a fresh
				// FileSessionStorage and calling deleteSessionWithArtifacts leaves
				// the active writer attached to the now-deleted path, so the next
				// prompt would silently resurrect or corrupt the "deleted" file.
				try {
					await runtime.sessionManager.dropSession(sessionFile);
				} catch (err) {
					return usage(`Failed to delete session: ${errorMessage(err)}`, runtime);
				}
				await runtime.output(
					[
						`Deleted current session transcript and artifacts: ${sessionFile}`,
						"Other sessions and topic/history metadata were not deleted.",
					].join("\n"),
				);
				return commandConsumed();
			}
			return usage("Usage: /session [info|delete]", runtime);
		},
		handleTui: async (command, runtime) => {
			const sub = command.args.trim().toLowerCase() || "info";
			if (sub === "delete") {
				runtime.ctx.editor.setText("");
				await runtime.ctx.handleSessionDeleteCommand();
				return;
			}
			// Default: show session info
			await runtime.ctx.handleSessionCommand();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "jobs",
		description: "Show async background jobs status",
		acpDescription: "Show background jobs",
		handle: async (_command, runtime) => {
			const snapshot = runtime.session.getAsyncJobSnapshot({ recentLimit: 5 });
			if (!snapshot || (snapshot.running.length === 0 && snapshot.recent.length === 0)) {
				await runtime.output(
					"No background jobs running. (Background jobs run async tools — e.g. long-running bash, debug, or task subagents that would otherwise tie up a turn. They appear here while alive and for ~5 minutes after.)",
				);
				return commandConsumed();
			}
			const now = Date.now();
			const lines: string[] = ["Background Jobs", `Running: ${snapshot.running.length}`];
			if (snapshot.running.length > 0) {
				lines.push("", "Running Jobs");
				for (const job of snapshot.running) {
					lines.push(`  [${job.id}] ${job.type} (${job.status}) — ${formatDuration(jobElapsedMs(job, now))}`);
					lines.push(`    ${job.label}`);
				}
			}
			if (snapshot.recent.length > 0) {
				lines.push("", "Recent Jobs");
				for (const job of snapshot.recent) {
					lines.push(`  [${job.id}] ${job.type} (${job.status}) — ${formatDuration(jobElapsedMs(job, now))}`);
					lines.push(`    ${job.label}`);
				}
			}
			await runtime.output(lines.join("\n"));
			return commandConsumed();
		},
		handleTui: async (_command, runtime) => {
			await runtime.ctx.handleJobsCommand();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "transcript",
		description: "Browse the current session transcript",
		acpDescription: "Browse the current session transcript",
		handle: async (_command, runtime) => {
			await runtime.output("Transcript browsing is available in the interactive TUI.");
			return commandConsumed();
		},
		handleTui: (_command, runtime) => {
			if (runtime.ctx.isTranscriptViewerOpen()) return;
			runtime.ctx.showTranscriptViewer();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "context",
		description: "Show active context token usage breakdown",
		acpDescription: "Show active context token usage breakdown",
		handle: async (_command, runtime) => {
			await runtime.output(buildContextReportText(runtime));
			return commandConsumed();
		},
		handleTui: (_command, runtime) => {
			runtime.ctx.handleContextCommand();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "progress",
		description:
			"Show a read-only project progress overview from durable goal, todo, workflow, agent, and verification state",
		// Production ACP advertises and dispatches `/progress` itself over the
		// `session.progress` SDK query (modes/acp/acp-agent.ts) with the same copy.
		acpDescription: PROGRESS_COMMAND_ACP_DESCRIPTION,
		allowArgs: false,
		handle: async (_command, runtime) => {
			const report = await buildSessionProjectProgress(runtime.session, runtime.sessionManager);
			await runtime.output(renderProgressReportText(report));
			return commandConsumed();
		},
		handleTui: async (_command, runtime) => {
			const ctx = runtime.ctx;
			const report = await buildSessionProjectProgress(ctx.session, ctx.sessionManager);
			ctx.chatContainer.addChild(new Spacer(1));
			ctx.chatContainer.addChild(new DynamicBorder());
			ctx.chatContainer.addChild(new Text(renderProgressReportLines(report, theme).join("\n"), 1, 0));
			ctx.chatContainer.addChild(new DynamicBorder());
			ctx.ui.requestRender();
			ctx.editor.setText("");
		},
	},
	{
		name: "usage",
		description: "Show provider usage and limits",
		acpDescription: "Show token usage",
		subcommands: [{ name: "check", description: "Explicitly check account health and usage" }],
		inlineHint: "[check]",
		acpInputHint: "[check]",
		allowArgs: true,
		handle: async (command, runtime) => {
			const args = command.args.trim().toLowerCase();
			if (args !== "" && args !== "check") return usage("Usage: /usage [check]", runtime);
			await runtime.output(await buildUsageReportText(runtime, { check: args === "check" }));
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			const args = command.args.trim().toLowerCase();
			if (args !== "" && args !== "check") {
				runtime.ctx.showError("Usage: /usage [check]");
			} else {
				const adapted = toSlashCommandRuntime(runtime);
				// Plain `/usage` renders the graphical panel from the cache-only
				// inventory snapshot — same data the text view reads, no fetch or
				// probe. `/usage check` stays on the text path because its value is
				// the per-credential health verdict, not the bars.
				const cached = args === "" ? collectCachedUsageReports(adapted) : [];
				if (cached.length > 0) {
					await runtime.ctx.handleUsageCommand(cached);
				} else {
					await adapted.output(await buildUsageReportText(adapted, { check: args === "check" }));
				}
			}
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "credential",
		aliases: ["account"],
		description: "Switch this session's active stored account, or list accounts",
		acpDescription: "Switch or list stored credentials for this session",
		inlineHint: "[email:<addr>|id:<n>|account:<id>|project:<id>|org:<id|name>|provider/<selector>]",
		acpInputHint: "[selector]",
		allowArgs: true,
		handle: async (command, runtime) => {
			await runtime.output(await switchSessionCredentialCommand(runtime, command.args));
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			const result = await switchSessionCredentialCommand(toSlashCommandRuntime(runtime), command.args);
			refreshStatusLine(runtime.ctx);
			runtime.ctx.showStatus(result);
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "changelog",
		description: "Show release notes and changelog entries",
		inlineHint: "[full|--full]",
		subcommands: [{ name: "full", description: "Show complete changelog" }],
		allowArgs: true,
		handle: async (command, runtime) => {
			const parsed = parseChangelogCommandArgs(command.args);
			if ("error" in parsed) return usage(parsed.error, runtime);
			await runtime.output(buildChangelogCommandOutput(parsed.showFull));
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			const parsed = parseChangelogCommandArgs(command.args);
			if ("error" in parsed) {
				runtime.ctx.showError(parsed.error);
				runtime.ctx.editor.setText("");
				return;
			}
			await runtime.ctx.handleChangelogCommand(parsed.showFull);
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "tutorial",
		priority: 99,
		description: "Open frictionless onboarding",
		handleTui: (_command, runtime) => {
			void runtime.ctx.showFrictionlessOnboarding();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "help",
		priority: 100,
		description: "Learn commands and beginner workflows",
		handleTui: (_command, runtime) => {
			runtime.ctx.handleHelpCommand();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "hotkeys",
		description: "Show all keyboard shortcuts",
		handleTui: (_command, runtime) => {
			runtime.ctx.handleHotkeysCommand();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "tools",
		description: "Show tools currently visible to the agent",
		acpDescription: "Show available tools",
		handle: async (_command, runtime) => {
			const active = runtime.session.getActiveToolNames();
			const all = runtime.session.getAllToolNames();
			if (all.length === 0) {
				await runtime.output("No tools are available.");
				return commandConsumed();
			}
			await runtime.output(all.map(name => `${active.includes(name) ? "*" : "-"} ${name}`).join("\n"));
			return commandConsumed();
		},
		handleTui: (_command, runtime) => {
			runtime.ctx.handleToolsCommand();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "mcp",
		description: "Show MCP server status for this session",
		allowArgs: true,
		subcommands: [
			{ name: "status", description: "Show MCP server status for this session" },
			{ name: "list", description: "Alias for status" },
			{ name: "suspend", description: "Suspend one server for this session" },
			{ name: "resume", description: "Resume one suspended server" },
			{ name: "reconnect", description: "Reconnect one server" },
		],
		// Exact MCP command surface yields its namespace without the exact capability: no `handle`, so the ACP dispatcher
		// neither advertises nor routes it. Controls stay on the terminal surface.
		handleTui: async (command, runtime) => {
			// This builtin is installed statically, but the exact MCP capability is
			// granted only to root interactive --mcp-config sessions. Preserve the
			// pristine command namespace for every other session.
			if (!runtime.ctx.session.hasExactMcpControls && !runtime.ctx.session.hasSessionMcpControls)
				return { prompt: command.text };
			if (!runtime.ctx.session.hasExactMcpControls) return handleSessionMcpTui(command, runtime);
			runtime.ctx.editor.setText("");
			const args = command.args.trim() ? command.args.trim().split(/\s+/) : [];
			const subcommand = args[0] ?? "";
			// `list` is what every other MCP-capable tool calls this, so accept it
			// rather than punishing the habit with an error.
			if (
				subcommand !== "" &&
				subcommand !== "status" &&
				subcommand !== "list" &&
				subcommand !== "suspend" &&
				subcommand !== "resume" &&
				subcommand !== "reconnect"
			) {
				runtime.ctx.showError(
					`Unknown subcommand: ${exactMcpDisplayName(subcommand)}. Usage: /mcp [status|list|suspend <name>|resume <name>|reconnect <name>]`,
				);
				return commandConsumed();
			}
			if (subcommand === "suspend" || subcommand === "resume" || subcommand === "reconnect") {
				const name = args[1];
				if (!name || args.length !== 2) {
					runtime.ctx.showError(`Server name required. Usage: /mcp ${subcommand} <name>`);
					return commandConsumed();
				}
				let result: Awaited<ReturnType<AgentSession["controlExactMcpServer"]>>;
				try {
					result = await runtime.ctx.session.controlExactMcpServer(subcommand, name);
				} catch (error) {
					reportMcpControlFailure(runtime, subcommand, error);
					return commandConsumed();
				}
				if (!result) {
					runtime.ctx.showWarning(
						"MCP controls are not available in this session. Start gjc with --mcp-config <absolute-path> to enable them.",
					);
					return commandConsumed();
				}
				const displayName = exactMcpDisplayName(result.name);
				switch (result.status) {
					case "suspended":
						runtime.ctx.showStatus(`MCP server "${displayName}" suspended for this session.`);
						break;
					case "resumed":
						runtime.ctx.showStatus(`MCP server "${displayName}" resumed (${result.toolCount} tools).`);
						break;
					case "reconnected":
						runtime.ctx.showStatus(`MCP server "${displayName}" reconnected (${result.toolCount} tools).`);
						break;
					case "already-suspended":
						runtime.ctx.showWarning(`MCP server "${displayName}" is already suspended.`);
						break;
					case "not-suspended":
						runtime.ctx.showWarning(`MCP server "${displayName}" is not suspended.`);
						break;
					case "unknown-server":
						runtime.ctx.showError(`Unknown MCP server: ${displayName}`);
						break;
					case "unavailable":
						runtime.ctx.showError(
							result.action === "resume"
								? `MCP server "${displayName}" could not be resumed and remains suspended.`
								: `MCP server "${displayName}" could not be reconnected.`,
						);
						break;
				}
				return commandConsumed();
			}
			if (args.length > 1) {
				runtime.ctx.showError(`Usage: /mcp ${subcommand || "status"}`);
				return commandConsumed();
			}
			let snapshot: Awaited<ReturnType<AgentSession["getExactMcpStatusSnapshot"]>>;
			try {
				snapshot = await runtime.ctx.session.getExactMcpStatusSnapshot();
			} catch (error) {
				if ((error as { code?: string } | undefined)?.code === "busy") {
					runtime.ctx.showWarning(
						"MCP status is unavailable while this session is busy. Try again once it settles.",
					);
					return commandConsumed();
				}
				throw error;
			}
			if (!snapshot) {
				runtime.ctx.showWarning(
					"MCP status is not available in this session. Start gjc with --mcp-config <absolute-path> to enable it.",
				);
				return commandConsumed();
			}
			runtime.ctx.showStatus(renderExactMcpStatus(snapshot));
			return commandConsumed();
		},
	},
	{
		name: "agents",
		description: "Open Agent Control Center dashboard",
		handleTui: (_command, runtime) => {
			runtime.ctx.showAgentsDashboard();
			runtime.ctx.editor.setText("");
		},
	},

	{
		name: "extensions",
		description: "Configure skills, hooks, and MCPs.",
		handleTui: (_command, runtime) => {
			runtime.ctx.showCustomizationDashboard();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "monitors",
		description: "Open the monitor/cron jobs overlay",
		handleTui: (_command, runtime) => {
			runtime.ctx.showJobsOverlay();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "tree",
		description: "Navigate session tree (switch branches)",
		handleTui: (_command, runtime) => {
			runtime.ctx.showTreeSelector();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "fork",
		description: "Choose an earlier prompt to continue in a new session",
		allowArgs: true,
		handleTui: async (command, runtime) => {
			runtime.ctx.editor.setText("");
			if (command.args.trim()) {
				runtime.ctx.showError("Usage: /fork");
				return;
			}
			await runtime.ctx.handleForkCommand();
		},
	},

	{
		name: "provider",
		description: "Show provider credential status or set up providers",
		inlineHint: "status|add|login",
		allowArgs: true,
		handle: async (command, runtime) => {
			const args = command.args.trim();
			if (!args || args === "help") {
				await runtime.output(providerSetupUsage());
				return commandConsumed();
			}
			if (args === "status") {
				await runtime.output(await buildProviderAuthStatusText(runtime.session));
				return commandConsumed();
			}
			if (args === "login" || args.startsWith("login ")) {
				const providerId = args.slice("login".length).trim();
				const loginCommand = providerId ? `/login ${providerId}` : "/login [provider-id]";
				await runtime.output(
					`Open the terminal UI and run ${loginCommand} for OAuth/subscription account login. Paste callbacks with /login <redirect URL or code>.`,
				);
				return commandConsumed();
			}
			if (!args.startsWith("add ")) return usage(providerSetupUsage(), runtime);
			const parsed = parseProviderSetupSlashArgs(args.slice(4));
			const missing: string[] = [];
			if (!parsed.preset) {
				if (!parsed.compat) missing.push("--compat");
				if (!parsed.provider) missing.push("--provider");
				if (!parsed.baseUrl) missing.push("--base-url");
			}
			if (parsed.rejectedRawApiKey) {
				return usage("Provider setup rejects raw --api-key values; use --api-key-env <ENV> instead.", runtime);
			}
			if (!parsed.preset) {
				if (!parsed.apiKeyEnv) missing.push("--api-key-env");
				if (parsed.models.length === 0 && !parsed.discover) missing.push("--model or --discover");
			}
			if (missing.length > 0) {
				return usage(
					`Missing required option(s): ${missing.join(", ")}. Or use /provider add --preset <preset>.`,
					runtime,
				);
			}
			try {
				const result = await addApiCompatibleProvider({
					compatibility: parsed.compat ? parseProviderCompatibility(parsed.compat) : undefined,
					preset: parsed.preset,
					providerId: parsed.provider,
					baseUrl: parsed.baseUrl,
					apiKeyEnv: parsed.apiKeyEnv,
					models: parsed.models,
					discover: parsed.discover,
					force: parsed.force,
				});
				let recoveryHint: string | null = null;
				if (result.discoveryEnabled && !result.preset) {
					recoveryHint = await reloadAndRefreshDiscoveryCatalog(
						runtime.session.modelRegistry,
						result.providerId,
						runtime.session.credentialSessionId,
					);
				} else {
					await runtime.session.modelRegistry.refresh("offline", runtime.session.credentialSessionId);
				}
				assertProviderConfigLoaded(
					runtime.session.modelRegistry,
					result.providerId,
					result.modelsPath,
					result.credentialSource,
				);
				await runtime.output(
					recoveryHint
						? `${formatProviderSetupResult(result)}\n${recoveryHint}`
						: formatProviderSetupResult(result),
				);
				await runtime.notifyConfigChanged?.();
				return commandConsumed();
			} catch (err) {
				return usage(`Provider setup failed: ${errorMessage(err)}`, runtime);
			}
		},
		handleTui: async (command, runtime) => {
			const args = command.args.trim();
			if (!args) {
				runtime.ctx.showProviderOnboarding();
				runtime.ctx.editor.setText("");
				return;
			}
			if (args === "status") {
				runtime.ctx.showStatus(await buildProviderAuthStatusText(runtime.ctx.session));
				runtime.ctx.editor.setText("");
				return;
			}
			if (args === "help") {
				runtime.ctx.showStatus(providerSetupUsage());
				runtime.ctx.editor.setText("");
				return;
			}
			if (args === "login" || args.startsWith("login ")) {
				const providerId = args.slice("login".length).trim() || undefined;
				await runtime.ctx.showOAuthSelector("login", providerId);
				runtime.ctx.editor.setText("");
				return;
			}
			if (args.startsWith("add ")) {
				const parsed = parseProviderSetupSlashArgs(args.slice(4));
				try {
					if (parsed.rejectedRawApiKey) {
						throw new Error("Provider setup rejects raw --api-key values; use --api-key-env <ENV> instead.");
					}
					const result = await addApiCompatibleProvider({
						compatibility: parsed.compat ? parseProviderCompatibility(parsed.compat) : undefined,
						preset: parsed.preset,
						providerId: parsed.provider,
						baseUrl: parsed.baseUrl,
						apiKeyEnv: parsed.apiKeyEnv,
						models: parsed.models,
						discover: parsed.discover,
						force: parsed.force,
						authStorage: runtime.ctx.session.modelRegistry.authStorage,
					});
					let recoveryHint: string | null = null;
					if (result.discoveryEnabled && !result.preset) {
						recoveryHint = await reloadAndRefreshDiscoveryCatalog(
							runtime.ctx.session.modelRegistry,
							result.providerId,
							runtime.ctx.session.credentialSessionId,
						);
					} else {
						await runtime.ctx.session.modelRegistry.refresh("offline", runtime.ctx.session.credentialSessionId);
					}
					assertProviderConfigLoaded(
						runtime.ctx.session.modelRegistry,
						result.providerId,
						result.modelsPath,
						result.credentialSource,
					);
					runtime.ctx.showStatus(
						recoveryHint
							? `${formatProviderSetupResult(result)}\n${recoveryHint}`
							: formatProviderSetupResult(result),
					);
				} catch (err) {
					runtime.ctx.showError(`Provider setup failed: ${errorMessage(err)}`);
				}
				runtime.ctx.editor.setText("");
				return;
			}
			runtime.ctx.showStatus(providerSetupUsage());
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "login",
		description: "Login with OAuth provider",
		inlineHint: "[provider|redirect URL] [--manual]",
		allowArgs: true,
		handleTui: (command, runtime) => {
			const manualInput = runtime.ctx.oauthManualInput;
			const args = command.args.trim();
			const pendingLoginMessage = (): string => {
				const pendingProvider = manualInput.pendingProviderId;
				return pendingProvider
					? `OAuth login already in progress for ${pendingProvider}. Paste the redirect URL with /login <url>.`
					: "OAuth login already in progress. Paste the redirect URL with /login <url>.";
			};
			if (args.length > 0) {
				const tokens = args.split(/\s+/);
				// `--manual` is resolved before the paste fallback below, otherwise
				// `/login anthropic --manual` would be submitted as an authorization code.
				if (tokens.includes(MANUAL_LOGIN_FLAG)) {
					const rest = tokens.filter(token => token !== MANUAL_LOGIN_FLAG);
					const requestedProvider = rest.length === 1 ? rest[0] : undefined;
					const manualProvider = requestedProvider
						? getOAuthProviders().find(provider => provider.id === requestedProvider)
						: undefined;
					if (!manualProvider) {
						runtime.ctx.showWarning(`Usage: /login <provider> ${MANUAL_LOGIN_FLAG}`);
						runtime.ctx.editor.setText("");
						return;
					}
					if (manualInput.hasPending()) {
						runtime.ctx.showWarning(pendingLoginMessage());
						runtime.ctx.editor.setText("");
						return;
					}
					void runtime.ctx.showOAuthSelector("login", manualProvider.id, { manualCode: true });
					runtime.ctx.editor.setText("");
					return;
				}
				const matchedProvider = getOAuthProviders().find(provider => provider.id === args);
				if (matchedProvider) {
					if (manualInput.hasPending()) {
						runtime.ctx.showWarning(pendingLoginMessage());
						runtime.ctx.editor.setText("");
						return;
					}
					void runtime.ctx.showOAuthSelector("login", matchedProvider.id);
					runtime.ctx.editor.setText("");
					return;
				}
				const submitted = manualInput.submit(args);
				if (submitted) {
					runtime.ctx.showStatus("OAuth callback received; completing login…");
				} else {
					runtime.ctx.showWarning("No OAuth login is waiting for a manual callback.");
				}
				runtime.ctx.editor.setText("");
				return;
			}

			if (manualInput.hasPending()) {
				runtime.ctx.showWarning(pendingLoginMessage());
				runtime.ctx.editor.setText("");
				return;
			}

			runtime.ctx.showOAuthSelector("login", undefined, {
				allowExternalCredentialDiscovery: true,
				trigger: "bare-login",
			});
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "logout",
		description: "Logout from OAuth provider",
		inlineHint: "[provider]",
		allowArgs: true,
		handleTui: (command, runtime) => {
			const providerId = command.args.trim() || undefined;
			void runtime.ctx.showOAuthSelector("logout", providerId);
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "ssh",
		description: "Manage SSH hosts (add, list, remove)",
		acpDescription: "Manage SSH connections",
		inlineHint: "<subcommand>",
		subcommands: [
			{
				name: "add",
				description: "Add an SSH host",
				usage: "<name> --host <host> [--user <user>] [--port <port>] [--key <keyPath>]",
			},
			{ name: "list", description: "List all configured SSH hosts" },
			{ name: "remove", description: "Remove an SSH host", usage: "<name> [--scope project|user]" },
			{ name: "help", description: "Show help message" },
		],
		allowArgs: true,
		handle: handleSshAcp,
		handleTui: async (command, runtime) => {
			runtime.ctx.editor.addToHistory(command.text);
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleSSHCommand(command.text);
		},
	},
	{
		name: "clear",
		priority: 97,
		description: "Clear context while preserving this session ID",
		acpDescription: "Clear context while preserving this session ID",
		handle: async (_command, runtime) => {
			const beforeSessionId = runtime.session.sessionId;
			const { warning } = await clearContextForCommand(runtime.session);
			await runtime.output(`Context cleared. Session preserved: ${beforeSessionId}`);
			if (warning) await runtime.output(`Warning: ${warning}`);
			return commandConsumed();
		},
		handleTui: async (_command, runtime) => {
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleContextClearCommand();
		},
	},
	{
		name: "new",
		priority: 96,
		description: "Start a new session",
		handleTui: async (_command, runtime) => {
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleClearCommand();
		},
	},
	{
		name: "drop",
		description: "Delete the current session and start a new one",
		handleTui: async (_command, runtime) => {
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleDropCommand();
		},
	},
	{
		name: "compact",
		priority: 72,
		description: "Compact context and continue this session",
		acpDescription: "Compact the conversation",
		inlineHint: "[focus instructions]",
		allowArgs: true,
		handle: async (command, runtime) => {
			const before = runtime.session.getContextUsage?.();
			const beforeTokens = before?.tokens;
			try {
				await runtime.session.compact(command.args || undefined);
			} catch (err) {
				// Compaction precondition failures (no model, already compacted, too
				// small) and provider errors propagate as plain Errors; surface them
				// via runtime.output so they don't fail the ACP prompt turn.
				return usage(`Compaction failed: ${errorMessage(err)}`, runtime);
			}
			const after = runtime.session.getContextUsage?.();
			const afterTokens = after?.tokens;
			if (beforeTokens != null && afterTokens != null) {
				const saved = beforeTokens - afterTokens;
				await runtime.output(`Compaction complete. Tokens: ${beforeTokens} -> ${afterTokens} (saved ${saved}).`);
			} else {
				await runtime.output("Compaction complete.");
			}
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			const customInstructions = command.args || undefined;
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleCompactCommand(customInstructions);
		},
	},
	{
		name: "handoff",
		priority: 71,
		description: "Generate a handoff and continue in a new session",
		acpDescription: "Generate a handoff document and start a new session",
		inlineHint: "[focus instructions]",
		acpInputHint: "[focus instructions]",
		allowArgs: true,
		handle: async (command, runtime) => {
			let result: Awaited<ReturnType<typeof runtime.session.handoff>>;
			try {
				result = await runtime.session.handoff(command.args || undefined);
			} catch (err) {
				// Handoff precondition failures (nothing to hand off, streaming),
				// cancellation, and provider errors propagate as plain Errors; the
				// switch is non-destructive so the current session is unchanged.
				return usage(`Handoff failed: ${errorMessage(err)}; current session is unchanged.`, runtime);
			}
			if (!result) {
				return usage(
					"Handoff not created (cancelled or nothing to hand off); current session is unchanged.",
					runtime,
				);
			}
			await runtime.output(
				result.savedPath
					? `Handoff created; new session started. Handoff document saved to: ${result.savedPath}`
					: "Handoff created; new session started with handoff context.",
			);
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleHandoffCommand(command.args || undefined);
		},
	},
	{
		name: "fresh-audit",
		priority: 70,
		description: "Audit this session's premise with an isolated critic",
		inlineHint: "[--model <pattern>] [focus]",
		allowArgs: true,
		acp: false,
		handle: async (command, runtime) => {
			// Lazy: the audit runtime pulls in the task executor, which imports this registry.
			const { parseFreshAuditArgs, renderFreshAuditMarkdown, runFreshAudit } = await import("../fresh-audit/audit");
			const parsed = parseFreshAuditArgs(command.args);
			if (parsed.kind === "error") return usage(parsed.message, runtime);
			let audit: Awaited<ReturnType<typeof runFreshAudit>>;
			try {
				audit = await runFreshAudit(runtime.session, { model: parsed.model, focus: parsed.focus });
			} catch (err) {
				return usage(`Fresh audit failed: ${errorMessage(err)}`, runtime);
			}
			await runtime.output(renderFreshAuditMarkdown(audit));
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleFreshAuditCommand(command.args);
		},
	},
	{
		name: "contribute-pr",
		aliases: ["contribution-prep"],
		description: "Dump redacted session context and write a worker prompt for a separate terminal",
		inlineHint: "[focus instructions]",
		allowArgs: true,
		handle: async (command, runtime) => {
			const prepared = await runtime.session.prepareContributionPrep({
				customInstructions: command.args || undefined,
				// The interactive session owns the terminal; don't detach a second GJC
				// process that can later be adopted by zsh when this session exits.
				spawnWorker: false,
			});
			await runtime.output(
				[
					"Contribution prep artifacts written.",
					`Manifest: ${prepared.manifestPath}`,
					`Worker prompt: ${prepared.workerPromptPath}`,
					"Run the worker prompt from a separate terminal when ready.",
				].join("\n"),
			);
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			await runtime.ctx.handleContributionPrepCommand(command.args || undefined);
		},
	},
	{
		name: "star",
		priority: 91,
		description: "Star the current session for easier discovery",
		// Accept args at dispatch so the handler can consume them as a usage error
		// instead of silently forwarding `/star ...` to the model.
		allowArgs: true,
		handle: (command, runtime) => updateSessionStar(true, command, runtime),
	},
	{
		name: "unstar",
		priority: 91,
		description: "Remove the star from the current session",
		// Accept args at dispatch so the handler can consume them as a usage error
		// instead of silently forwarding `/unstar ...` to the model.
		allowArgs: true,
		handle: (command, runtime) => updateSessionStar(false, command, runtime),
	},
	{
		name: "resume",
		priority: 92,
		description: "Resume a previous session",
		handleTui: (_command, runtime) => {
			runtime.ctx.showSessionSelector();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "btw",
		description: "Start an ephemeral multi-turn side chat using the current session context",
		inlineHint: "<question>",
		allowArgs: true,
		handleTui: async (command, runtime) => {
			const question = command.text.slice(`/${command.name}`.length).trim();
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleBtwCommand(question);
		},
	},
	{
		name: "btw-handoff",
		description: "Send the open /btw side chat to the main session as work to carry out",
		// Accept arguments only to refuse them locally; otherwise the text would
		// fall through to the main model as an ordinary prompt.
		allowArgs: true,
		handleTui: async (command, runtime) => {
			if (command.args.trim()) {
				runtime.ctx.showStatus("Usage: /btw-handoff (takes no arguments)");
				return;
			}
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleBtwHandoff();
		},
	},
	{
		name: "retry",
		priority: 70,
		description: "Retry or continue the last interrupted turn",
		handleTui: async (_command, runtime) => {
			const didRetry = await runtime.ctx.session.retry();
			if (!didRetry) {
				runtime.ctx.showStatus("Nothing to retry");
			}
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "background",
		aliases: ["bg"],
		description: "Detach UI and continue running in background",
		handleTui: (_command, runtime) => {
			runtime.ctx.editor.setText("");
			runtime.handleBackgroundCommand();
		},
	},
	{
		name: "debug",
		description: "Open debug tools selector",
		handleTui: (_command, runtime) => {
			runtime.ctx.showDebugSelector();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "memory",
		description: "Inspect and operate memory maintenance",
		acpDescription: "Manage memory",
		acpInputHint: "<subcommand>",
		subcommands: [
			{ name: "view", description: "Show current memory injection payload" },
			{ name: "clear", description: "Clear persisted memory data and artifacts" },
			{ name: "reset", description: "Alias for clear" },
			{ name: "enqueue", description: "Enqueue memory consolidation maintenance" },
			{ name: "rebuild", description: "Alias for enqueue" },
			{ name: "mm list", description: "List mental models on the active bank" },
			{ name: "mm show", description: "Show one mental model (id required)" },
			{
				name: "mm refresh",
				description: "Refresh auto-refresh models bank-wide, or one model by id",
			},
			{ name: "mm history", description: "Diff the change history of a mental model" },
			{ name: "mm seed", description: "Create any built-in mental models that are missing" },
			{ name: "mm delete", description: "Delete a mental model from the bank (id required)" },
			{ name: "mm reload", description: "Re-pull the cached <mental_models> block" },
		],
		allowArgs: true,
		handle: async (command, runtime) => {
			const verb = (command.args.trim().split(/\s+/)[0] ?? "").toLowerCase() || "view";
			switch (verb) {
				case "view": {
					const backend = await runtime.session.memoryBackend.get("memory-slash-command");
					const payload = await backend.buildDeveloperInstructions(
						runtime.settings.getAgentDir(),
						runtime.settings,
						runtime.session,
					);
					await runtime.output(
						payload || "Memory payload is empty; durable memory is unavailable or unconfirmed.",
					);
					return commandConsumed();
				}
				case "clear":
				case "reset": {
					const backend = await runtime.session.memoryBackend.get("memory-slash-command");
					await backend.clear(runtime.settings.getAgentDir(), runtime.cwd, runtime.session);
					await runtime.session.refreshBaseSystemPrompt();
					await runtime.output("Memory cleared.");
					return commandConsumed();
				}
				case "enqueue":
				case "rebuild": {
					const backend = await runtime.session.memoryBackend.get("memory-slash-command");
					await backend.enqueue(runtime.settings.getAgentDir(), runtime.cwd, runtime.session);
					await runtime.output("Memory consolidation enqueued.");
					return commandConsumed();
				}
				case "mm":
					return usage(
						"Mental-model maintenance via /memory mm is unsupported in ACP mode; use the hindsight HTTP API directly.",
						runtime,
					);
				default:
					return usage("Usage: /memory <view|clear|reset|enqueue|rebuild>", runtime);
			}
		},
		handleTui: async (command, runtime) => {
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleMemoryCommand(command.text);
		},
	},
	{
		name: "rename",
		description: "Rename the current session, or regenerate the title from the conversation",
		inlineHint: "[title]",
		allowArgs: true,
		handle: async (command, runtime) => {
			if (!command.args) return regenerateSessionTitle(runtime);
			invalidateSessionTitleGeneration(runtime.sessionManager);
			const ok = await runtime.session.setSessionName(command.args, "user");
			if (!ok) {
				await runtime.output("Session name not changed (a user-set name takes precedence).");
				return commandConsumed();
			}
			await runtime.notifyTitleChanged?.();
			await runtime.output(`Session renamed to ${command.args}.`);
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			const title = command.args.trim();
			if (!title) {
				runtime.ctx.editor.setText("");
				await runtime.ctx.handleRenameCommand();
				return;
			}
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleRenameCommand(title);
		},
	},
	{
		name: "move",
		description: "Move session to a different working directory",
		acpDescription: "Move the current session file",
		inlineHint: "<path>",
		allowArgs: true,
		handle: async (command, runtime) => {
			if (runtime.session.isStreaming) return usage("Cannot move while streaming.", runtime);
			if (!command.args) return usage("Usage: /move <path>", runtime);
			const resolvedPath = path.resolve(runtime.cwd, command.args);
			let isDirectory: boolean;
			try {
				isDirectory = (await fs.stat(resolvedPath)).isDirectory();
			} catch {
				return usage(`Directory does not exist or is not a directory: ${resolvedPath}`, runtime);
			}
			if (!isDirectory) return usage(`Directory does not exist or is not a directory: ${resolvedPath}`, runtime);
			try {
				await runtime.sessionManager.flush();
				await runtime.sessionManager.moveTo(resolvedPath);
			} catch (err) {
				return usage(`Move failed: ${errorMessage(err)}`, runtime);
			}
			setProjectDir(resolvedPath);
			// Reload plugin/capability caches so the next prompt sees commands and
			// capabilities scoped to the new cwd.
			await runtime.reloadPlugins();
			await runtime.notifyTitleChanged?.();
			await runtime.output(`Session moved to ${runtime.sessionManager.getCwd()}.`);
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			const targetPath = command.args;
			if (!targetPath) {
				runtime.ctx.showError("Usage: /move <path>");
				runtime.ctx.editor.setText("");
				return;
			}
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleMoveCommand(targetPath);
		},
	},
	{
		name: "exit",
		aliases: ["quit"],
		description: "Exit the application",
		handleTui: shutdownHandlerTui,
	},
];

const QUARANTINED_UTILITY_SLASH_COMMANDS = new Set(["agents"]);

const ACTIVE_BUILTIN_SLASH_COMMAND_REGISTRY: ReadonlyArray<SlashCommandSpec> = BUILTIN_SLASH_COMMAND_REGISTRY.filter(
	command =>
		!QUARANTINED_UTILITY_SLASH_COMMANDS.has(command.name) &&
		(command.name !== "import-session" || IMPORT_SESSION_RETAINED_DESCRIPTOR_AUTHORITY_AVAILABLE),
);

const BUILTIN_SLASH_COMMAND_LOOKUP = new Map<string, SlashCommandSpec>();
for (const command of ACTIVE_BUILTIN_SLASH_COMMAND_REGISTRY) {
	BUILTIN_SLASH_COMMAND_LOOKUP.set(command.name, command);
	for (const alias of command.aliases ?? []) {
		BUILTIN_SLASH_COMMAND_LOOKUP.set(alias, command);
	}
}

export function formatUnknownBuiltinSlashCommandDiagnostic(commandName: string): string | undefined {
	if (commandName !== "provicer") return undefined;
	return [
		"Unknown slash command: /provicer.",
		"Did you mean /provider?",
		`Run: ${MODEL_ONBOARDING_API_PROVIDER_COMMAND}`,
	].join("\n");
}

/** Builtin command metadata used for slash-command autocomplete and help text. */
export const BUILTIN_SLASH_COMMAND_DEFS: ReadonlyArray<BuiltinSlashCommand> = ACTIVE_BUILTIN_SLASH_COMMAND_REGISTRY.map(
	command => ({
		name: command.name,
		description: command.description,
		subcommands: command.subcommands,
		inlineHint: command.inlineHint,
		priority: command.priority,
	}),
);

/**
 * Unified registry exposed for cross-mode tooling. Each spec carries at least
 * one of `handle` / `handleTui`. The TUI dispatcher prefers `handleTui`; the
 * ACP dispatcher requires `handle` and skips TUI-only entries.
 */
export const BUILTIN_SLASH_COMMANDS_INTERNAL: ReadonlyArray<SlashCommandSpec> = ACTIVE_BUILTIN_SLASH_COMMAND_REGISTRY;

/**
 * Execute a builtin slash command in the interactive TUI.
 *
 * Returns `false` when no builtin matched. Returns `true` when a command
 * consumed the input entirely. Returns a `string` when the command was handled
 * but remaining text should be sent as a prompt.
 */
export async function executeBuiltinSlashCommand(
	text: string,
	runtime: BuiltinSlashCommandRuntime,
): Promise<string | boolean> {
	const parsed = parseSlashCommand(text);
	if (!parsed) return false;

	const command = BUILTIN_SLASH_COMMAND_LOOKUP.get(parsed.name);
	if (!command) {
		const diagnostic = formatUnknownBuiltinSlashCommandDiagnostic(parsed.name);
		if (!diagnostic) return false;
		runtime.ctx.showError(diagnostic);
		if (canClearComposer(runtime)) {
			runtime.ctx.editor.setText("");
		}
		return true;
	}
	if (parsed.args.length > 0 && !command.allowArgs) {
		return false;
	}
	if (command.handleTui) {
		const result = await command.handleTui(parsed, runtime);
		if (result && typeof result === "object" && "prompt" in result) return result.prompt;
		return true;
	}
	if (command.handle) {
		const ctx = runtime.ctx;
		const adapted = toSlashCommandRuntime(runtime);
		const result = await command.handle(parsed, adapted);
		if (canClearComposer(runtime)) {
			ctx.editor.setText("");
		}
		if (result && typeof result === "object" && "prompt" in result) return result.prompt;
		return true;
	}
	return false;
}

/** Dispatch a command explicitly authorized for trusted local non-interactive mode. */
export async function executeLocalHeadlessBuiltinSlashCommand(
	text: string,
	runtime: SlashCommandRuntime,
): Promise<false | Exclude<SlashCommandResult, undefined>> {
	const parsed = parseSlashCommand(text);
	if (!parsed) return false;
	const command = BUILTIN_SLASH_COMMAND_LOOKUP.get(parsed.name);
	if (!command?.handle || command.localHeadless !== true) return false;
	if (parsed.args.length > 0 && !command.allowArgs) return false;
	return (await command.handle(parsed, runtime)) ?? { consumed: true };
}

/** Built-ins that end or replace the session's current context. Aliases resolve to these specs, so `quit` is `exit`. */
const SESSION_RESET_COMMAND_NAMES: ReadonlySet<string> = new Set(["clear", "new", "drop", "exit"]);

/**
 * Whether {@link executeBuiltinSlashCommand} would consume this input as a session reset. It follows
 * the same parser (whitespace or `:` separator), alias lookup and argument policy, so `/clear:` is a
 * reset while `/clear note` is not: the built-in rejects its arguments and the input goes on as a prompt.
 */
export function isSessionResetSlashCommand(text: string): boolean {
	const parsed = parseSlashCommand(text);
	if (!parsed) return false;
	const command = lookupBuiltinSlashCommand(parsed.name);
	if (!command || !SESSION_RESET_COMMAND_NAMES.has(command.name)) return false;
	return parsed.args.length === 0 || command.allowArgs === true;
}

/** Look up a unified spec by name or alias. Used by the ACP dispatcher. */
export function lookupBuiltinSlashCommand(name: string): SlashCommandSpec | undefined {
	return BUILTIN_SLASH_COMMAND_LOOKUP.get(name);
}

export type { ParsedSlashCommand, SlashCommandResult, SlashCommandRuntime, SlashCommandSpec, TuiSlashCommandRuntime };
