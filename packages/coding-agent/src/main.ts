/**
 * Main entry point for the coding agent CLI.
 *
 * This file handles CLI argument parsing and translates them into
 * createAgentSession() options. The SDK does the heavy lifting.
 */

import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline/promises";
import type { ImageContent, VideoReferenceContent } from "@gajae-code/ai/core";
import {
	$pickenv,
	getAgentDbPath,
	getAgentDir,
	getConfigRootDir,
	getEffectiveLogsDir,
	getEscapingLegacyAgentDir,
	getNativesDir,
	getPluginsDir,
	getProjectDir,
	getReportsDir,
	getToolIssuesDbPath,
	isEnoent,
	logger,
	normalizePathForComparison,
	postmortem,
	resolveEquivalentPath,
	setProjectDir,
	VERSION,
} from "@gajae-code/utils";
import {
	bunDotenvAutoloadRan,
	isEmbeddedCompiledModule,
	projectDotenvWithheld,
	startupProjectEnvSnapshot,
} from "@gajae-code/utils/env";
import type { ProjectEnvSnapshot } from "@gajae-code/utils/env-file";
import chalk from "chalk";
import { discoverAppendSystemPromptFile } from "./cli/append-system-prompt";
import { type Args, resolvePlanModelOverride } from "./cli/args";
import { resolveAutoChdirWorkspace, resolveLegacyAutoChdirResumeCwds } from "./cli/auto-chdir-workspace";
import { processFileArguments } from "./cli/file-processor";
import { fetchGithubChannelRelease } from "./cli/github-release";
import { buildInitialMessage } from "./cli/initial-message";
import { resolveLaunchDisposition } from "./cli/launch-disposition";
import { promptHeldSession, selectSession } from "./cli/session-picker";
import { FILE_LOCK_CLOUD_SYNC_HINT, FileLockAcquireError, FileLockStagingCleanupError } from "./config/file-lock";
import { ConfigDirectoryError } from "./config/machine-identity";
import {
	activateModelProfile,
	applyModelProfileRuntimeBindings,
	isProjectSourcedModelProfileDefault,
	ModelProfileCredentialError,
} from "./config/model-profile-activation";
import { UnknownModelProfileError } from "./config/model-profile-contract";
import { ModelRegistry, ModelsConfigFile } from "./config/model-registry";
import {
	formatModelSelectorValue,
	parseModelString,
	refreshMissingQualifiedModelProviders,
	resolveCliModel,
	resolveModelRoleValue,
	resolveModelScope,
	resolveStartupModelRefreshSelectors,
	type ScopedModel,
} from "./config/model-resolver";
import { selectorHead } from "./config/model-selector-value";
import { getDefault, isSettingsInitialized, type SettingPath, Settings, settings } from "./config/settings";
import { resolveMachineLocalUpdateChannel, type UpdateChannel } from "./config/update-channel";
import { formatWithheldCredentialNotices } from "./config/withheld-credential-notice";
import { BUNDLED_GROK_BUILD_EXTENSION_ID, getBundledGrokBuildExtensionFactory } from "./defaults/gjc-grok-cli";
import { initializeWithSettings } from "./discovery";
import { findExactMCPConfigPathSymlink, formatExactMCPConfigSymlinkWarning } from "./discovery/mcp-json";
import type { ExtensionUIContext } from "./extensibility/extensions/types";
import { parseLaunchWorktreeMode } from "./gjc-runtime/launch-worktree";
import { releaseLaunchWorktreeReservationAfterRegistration } from "./gjc-runtime/launch-worktree-reservation";
import {
	CONFINE_PROJECT_ENV_INCOMPLETE_ERROR,
	dropProjectSuppliedDotenvEnv,
	dropProjectSuppliedHerdrBinPath,
	isProjectSuppliedEnvValue,
	rejectProjectHerdrBinPath,
} from "./gjc-runtime/project-env-scrub";
import { persistCoordinatorRuntimeInputReady } from "./gjc-runtime/session-state-sidecar";
import { assertMasterLaunchArgs, assertMasterLaunchDisposition, createMasterModeContext } from "./master-mode/context";
import type { AcpStartupOptions } from "./modes/acp/startup-options";
import {
	type HeldSessionChoice,
	type HeldSessionWarningOptions,
	SESSION_HOST_WAITING_MESSAGE,
} from "./modes/components/session-held-warning";
import type { HeldSession, SessionSelectionResult } from "./modes/components/session-selector";
import type { InteractiveMode } from "./modes/interactive-mode";
import type { PrintModeOptions } from "./modes/print-mode";
import { initTheme, stopThemeWatcher } from "./modes/theme/theme";
import type { SubmittedUserInput } from "./modes/types";
import { applyCliRuntimeApiKeyOverride } from "./runtime-api-key";
import { type CliCredentialSelector, parseCliCredentialSelector } from "./runtime-credential-selector";
import type { MCPManager } from "./runtime-mcp";
// Leaf path, not the barrel: the capability registry must stay out of the
// runtime-mcp import graph that every root command would otherwise load.
import { attachExactMcpControls } from "./runtime-mcp/redaction";
import { issueSessionMcpControlGrant } from "./runtime-mcp/session-controls-grant";
import { processIncarnation } from "./sdk/broker/process-incarnation";
import {
	DIRECT_SESSION_REGISTRATION_ATTEMPTS,
	isTransientSessionIndexLockError,
	newMasterAttestationEpoch,
	resolveSessionLocator,
	SessionIndex,
	type SessionLocatorV2,
} from "./sdk/broker/session-index";
import { daemonPaths } from "./sdk/bus/daemon-paths";
import { hasPendingDaemonRetirement } from "./sdk/bus/daemon-recovery-fence";
import {
	type CreateAgentSessionOptions,
	type CreateAgentSessionResult,
	createAgentSession,
	discoverAuthStorage,
	ModelSettingsLockedError,
} from "./sdk/session";
import type { ResumeSessionIdentity } from "./sdk/session-readonly/storage";
import type { SpawnRelationV1 } from "./sdk/subsession-relation";
import type { AgentSession } from "./session/agent-session";
import {
	ManagedAppendIdentityMismatchError,
	RESUME_REJECTED_OPERATOR_MESSAGE,
} from "./session/internal/managed-session-storage";
import { isUnsentTurnRefusal } from "./session/internal/prompt-ingress-refusal";
import { probeHeldSessions, resolveSessionOwnership } from "./session/internal/session-claim-set";
import { SessionMigrationBusyError } from "./session/internal/session-open-errors";
import { composeOperatorMessage, operatorErrorMessage } from "./session/operator-error-message";
import { markInteractiveParent, markPrintParent, setPrimaryControlSurface } from "./session/primary-control-surface";
import { excludeMetadataOnlySessions } from "./session/resume-picker-filter";
import {
	isConfinementSupported,
	printableRecordedPath,
	recordsConfinedRoot,
	sessionMatchesConfinement,
} from "./session/session-confinement";
import { checkSessionHandover, handOverSession, type SessionHandoverWaitOptions } from "./session/session-handover";
import {
	establishHostStorageIdentityForSessionManager,
	hostStorageModuleForSessionManager,
	resolveResumableSession,
	SESSION_OVERSIZED_RECOVERY_MESSAGE,
	SessionArtifactCapacityError,
	type SessionDestination,
	type SessionDirectoryMigrationPolicy,
	type SessionInfo,
	SessionManager,
	SessionTranscriptOversizedError,
	type StrictSessionOpenResult,
} from "./session/session-manager";
import {
	SessionHeldError,
	type SessionOwnerClaim,
	type SessionOwnerSurface,
	SessionOwnershipError,
	sessionHeldForkCommand,
	sessionHeldForkedNotice,
	sessionOwnerHolderPhrase,
	sessionOwnerSurface,
	setSessionOwnerSurface,
	setSessionOwnershipNoticeSink,
} from "./session/session-ownership";
import { dropProjectSuppliedSessionOwnershipOverride, sessionOwnershipModeFor } from "./session/session-ownership-mode";
import { resolveStartupAuthConfig } from "./session/startup-auth-config";
import { runStartupCredentialAutoImportIfNeeded } from "./setup/credential-auto-import";
import {
	readOnboardingState,
	shouldOfferAutomaticOnboarding,
	shouldOfferOnboarding,
} from "./setup/frictionless-onboarding";
import { formatModelOnboardingGuidance } from "./setup/model-onboarding-guidance";
import { executeBuiltinSlashCommand } from "./slash-commands/builtin-registry";
import { parseSlashCommand } from "./slash-commands/helpers/parse";
import { resolvePromptInput } from "./system-prompt";
import { persistTaskTokenLog, resolveTaskTokenLogDir, taskTokenLogFromUsage } from "./task/token-log";
import type { LspStartupServerInfo } from "./tools";
import { sandboxExecAvailable } from "./tools/confine-sandbox";
import { confineSourceWorkerRefusal } from "./tools/confine-source-worker";
import {
	BUN_CONFIG_FILE,
	confinedHostEnvironmentRefusal,
	confinedRootRefusal,
	confinedStorageRefusal,
	confinedUserConfigRefusal,
	WorkspaceConfinement,
} from "./tools/workspace-confine";
import type { AudioFileReference } from "./utils/audio";
import { getDisplayChangelogEntries, getInstalledVersionChangelogEntry, getNewEntries } from "./utils/changelog";
import type { EventBus } from "./utils/event-bus";
import { installHerdrCoreStatusReporter } from "./utils/herdr-core-status";
import { installHerdrReporter } from "./utils/herdr-pane";

/** Non-interactive exits never show startup notifications, so name unusable saved keys on stderr. */
function writeWithheldCredentialNotices(modelRegistry: ModelRegistry): void {
	for (const notice of formatWithheldCredentialNotices(modelRegistry.getWithheldStoreCredentialProviders())) {
		process.stderr.write(`${chalk.yellow(`\n${notice}`)}\n`);
	}
}

const MANAGED_OWNER_SUPERVISOR_ARG = "--internal-managed-owner-supervisor";
const MANAGED_OWNER_CHILD_TOKEN_ENV = "GJC_MANAGED_OWNER_CHILD_TOKEN";
const TMUX_OWNER_ISOLATION_ARG = "--internal-tmux-owner-isolation";

async function recoverPendingNotificationDaemonRetirement(settingsInstance: Settings): Promise<void> {
	const intentPath = daemonPaths(settingsInstance.getAgentDir()).recoveryIntent;
	if (!(await Bun.file(intentPath).exists())) return;
	try {
		const { recoverPendingDaemonRetirement } = await import("./cli/managed-notify-recovery");
		await recoverPendingDaemonRetirement(settingsInstance);
	} catch (error) {
		logger.warn("Pending post-update notification recovery unavailable", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/**
 * Older versions resolved some rooted config directory names outside the home
 * directory. An update started by one of them leaves its recovery marker there,
 * where this version's startup recovery does not look.
 */
async function strandedNotificationRecoveryWarning(): Promise<string | undefined> {
	const agentDir = getEscapingLegacyAgentDir();
	if (agentDir === undefined || !(await hasPendingDaemonRetirement(agentDir))) return undefined;
	return `An earlier update stopped notification daemons under ${agentDir} and did not finish. GJC_CONFIG_DIR or PI_CONFIG_DIR points outside the home directory, which is no longer supported. Set GJC_CODING_AGENT_DIR to ${agentDir} and start gjc again to restore them.`;
}

async function checkForNewVersion(
	currentVersion: string,
	channel: UpdateChannel = "stable",
): Promise<string | undefined> {
	try {
		const { version } = await fetchGithubChannelRelease({ channel });
		return Bun.semver.order(version, currentVersion) > 0 ? version : undefined;
	} catch {
		return undefined;
	}
}

export type StartupUpdateRoute = "interactive" | "print" | "text" | "json" | "acp";

export function classifyStartupUpdateRoute(
	parsed: Pick<Args, "print" | "mode">,
	autoPrint: boolean,
): StartupUpdateRoute {
	if (!parsed.print && !autoPrint && parsed.mode === undefined) return "interactive";
	if (parsed.print) return "print";
	return parsed.mode === "acp" ? "acp" : "text";
}

/** Coordinates the non-blocking update check around the interactive UI lifecycle. */
export class StartupUpdateOrchestrator {
	#versionCheckPromise: Promise<string | undefined> | undefined;
	readonly #route: StartupUpdateRoute;
	readonly #enabled: () => boolean;
	readonly #check: () => Promise<string | undefined>;

	constructor(route: StartupUpdateRoute, enabled: () => boolean, check: () => Promise<string | undefined>) {
		this.#route = route;
		this.#enabled = enabled;
		this.#check = check;
	}

	startBeforeInteractiveInitialization(): void {
		if (this.#route !== "interactive" || !this.#enabled() || this.#versionCheckPromise) return;
		try {
			this.#versionCheckPromise = this.#check().catch(() => undefined);
		} catch {
			this.#versionCheckPromise = Promise.resolve(undefined);
		}
	}

	attachAfterInteractiveInitialization(notify: (version: string) => void): void {
		this.#versionCheckPromise
			?.then(version => {
				if (version && this.#enabled()) notify(version);
			})
			.catch(() => {});
	}
}

export interface StartupUpdateInteractiveMode {
	init: () => Promise<void>;
	showNewVersionNotification: (version: string) => void;
}

export async function initializeInteractiveModeWithStartupUpdate(
	mode: StartupUpdateInteractiveMode,
	startupUpdate: StartupUpdateOrchestrator,
): Promise<void> {
	await mode.init();
	startupUpdate.attachAfterInteractiveInitialization(version => mode.showNewVersionNotification(version));
}

const ACP_DEFAULTED_SETTING_PATHS: SettingPath[] = [
	"todo.enabled",
	"todo.reminders",
	"todo.reminders.max",
	"todo.eager",
	"async.enabled",
	"async.maxJobs",
	"bash.autoBackground.enabled",
	"bash.autoBackground.thresholdMs",
	"task.isolation.mode",
	"task.isolation.merge",
	"task.isolation.commits",
	"task.eager",
	"task.simple",
	"task.maxConcurrency",
	"task.maxRecursionDepth",
	"task.disabledAgents",
	"task.agentModelOverrides",
	"task.autorouting.enabled",
	"task.autorouting.tiers",
	// Memory subsystems are off-by-default for embedded (ACP) hosts; embedders
	// that want memory should opt in explicitly through their own settings layer.
	"memory.backend",
	"memories.enabled",
];

function applyAcpDefaultSettingOverrides(targetSettings: Settings = settings): void {
	for (const settingPath of ACP_DEFAULTED_SETTING_PATHS) {
		targetSettings.override(settingPath, getDefault(settingPath));
	}
}

/**
 * Translate only ACP startup settings with a canonical SDK control carrier.
 * Every other local-session flag is rejected so the broker-backed ACP host
 * never appears to accept options it cannot apply to its remote session.
 */
export function resolveAcpStartupOptions(
	parsed: Pick<
		Args,
		| "allowHome"
		| "allowPersistedChildren"
		| "apiKey"
		| "appendSystemPrompt"
		| "credential"
		| "preferCredential"
		| "continue"
		| "default"
		| "cwd"
		| "fileArgs"
		| "fork"
		| "hooks"
		| "messages"
		| "mpreset"
		| "mcpConfig"
		| "model"
		| "models"
		| "noLsp"
		| "noMcp"
		| "noPty"
		| "noRules"
		| "noSession"
		| "noSkills"
		| "noTitle"
		| "noTools"
		| "pluginDirs"
		| "print"
		| "provider"
		| "providerSessionId"
		| "resume"
		| "sessionDir"
		| "confine"
		| "skills"
		| "plan"
		| "systemPrompt"
		| "thinking"
		| "tmux"
		| "tools"
		| "extensions"
		| "unknownFlags"
	>,
	sessionOptions: Pick<CreateAgentSessionOptions, "model" | "modelPattern" | "thinkingLevel">,
): AcpStartupOptions {
	const unsupported = [
		...(parsed.allowHome ? ["--allow-home"] : []),
		...(parsed.allowPersistedChildren ? ["--allow-persisted-children"] : []),
		...(parsed.default ? ["--default"] : []),
		...(parsed.apiKey ? ["--api-key"] : []),
		...(parsed.appendSystemPrompt ? ["--append-system-prompt"] : []),
		...(parsed.credential ? ["--credential"] : []),
		...(parsed.preferCredential ? ["--prefer-credential"] : []),
		...(parsed.continue ? ["--continue"] : []),
		...(parsed.cwd ? ["--cwd"] : []),
		...(parsed.fileArgs.length > 0 ? ["@file"] : []),
		...(parsed.fork ? ["--fork"] : []),
		...(parsed.hooks?.length ? ["--hook"] : []),
		...(parsed.messages.length > 0 ? ["initial prompt"] : []),
		...(parsed.models?.length ? ["--models"] : []),
		...(parsed.mcpConfig !== undefined ? ["--mcp-config"] : []),
		...(parsed.noMcp ? ["--no-mcp"] : []),
		...(parsed.noLsp ? ["--no-lsp"] : []),
		...(parsed.noPty ? ["--no-pty"] : []),
		...(parsed.noRules ? ["--no-rules"] : []),
		...(parsed.noSession ? ["--no-session"] : []),
		...(parsed.noSkills ? ["--no-skills"] : []),
		...(parsed.noTitle ? ["--no-title"] : []),
		...(parsed.noTools ? ["--no-tools"] : []),
		...(parsed.pluginDirs?.length ? ["--plugin-dir"] : []),
		...(parsed.print ? ["--print"] : []),
		...(parsed.provider && !parsed.model ? ["--provider"] : []),
		...(parsed.providerSessionId ? ["--provider-session-id"] : []),
		...(parsed.resume ? ["--resume"] : []),
		...(parsed.sessionDir ? ["--session-dir"] : []),
		...(parsed.confine ? ["--confine"] : []),
		...(parsed.skills !== undefined ? ["--skills"] : []),
		...(parsed.plan ? ["--plan"] : []),
		...(parsed.systemPrompt ? ["--system-prompt"] : []),
		...(parsed.tmux ? ["--tmux"] : []),
		...(parsed.tools !== undefined ? ["--tools"] : []),
		...(parsed.extensions?.length ? ["--extension"] : []),
		...(parsed.unknownFlags.size > 0 ? [`unknown flags: ${[...parsed.unknownFlags.keys()].join(" ")}`] : []),
	];
	if (unsupported.length > 0) {
		throw new Error(
			`Unsupported under SDK-backed ACP: ${unsupported.join(", ")}. Use ACP session configuration or SDK controls after session creation.`,
		);
	}
	if (parsed.model && (!sessionOptions.model || sessionOptions.modelPattern)) {
		throw new Error(
			"Unsupported under SDK-backed ACP: --model could not be resolved to a canonical model ID. Use session/set_config_option after session creation.",
		);
	}
	return {
		...(parsed.mpreset ? { modelPreset: parsed.mpreset } : {}),
		...(parsed.model && sessionOptions.model
			? { modelId: `${sessionOptions.model.provider}/${sessionOptions.model.id}` }
			: {}),
		...((parsed.model || parsed.thinking) && sessionOptions.thinkingLevel
			? { thinkingLevel: sessionOptions.thinkingLevel }
			: {}),
	};
}

async function readPipedInput(): Promise<string | undefined> {
	if (process.stdin.isTTY === true) return undefined;
	try {
		const text = await Bun.stdin.text();
		if (text.trim().length === 0) return undefined;
		return text;
	} catch {
		return undefined;
	}
}

async function readPipedInputIfReady(): Promise<string | undefined> {
	if (process.stdin.isTTY === true) return undefined;

	const ready = Promise.withResolvers<void>();
	const onReadable = () => ready.resolve();
	const onEnd = () => ready.resolve();
	const onError = () => ready.resolve();
	process.stdin.once("readable", onReadable);
	process.stdin.once("end", onEnd);
	process.stdin.once("error", onError);
	await Promise.race([ready.promise, new Promise<void>(resolve => setImmediate(resolve))]);
	process.stdin.removeListener("readable", onReadable);
	process.stdin.removeListener("end", onEnd);
	process.stdin.removeListener("error", onError);

	const chunks: Buffer[] = [];
	for (let chunk = process.stdin.read(); chunk !== null; chunk = process.stdin.read()) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	if (chunks.length === 0) return undefined;
	const text = Buffer.concat(chunks).toString("utf8");
	return text.trim() ? text : undefined;
}

export interface InteractiveModeNotify {
	kind: "warn" | "error" | "info";
	message: string;
}

export async function submitInteractiveInput(
	mode: Pick<
		InteractiveMode,
		| "markPendingSubmissionStarted"
		| "finishPendingSubmission"
		| "showError"
		| "checkShutdownRequested"
		| "waitForAgentEnd"
	> &
		Partial<Pick<InteractiveMode, "handleRefusedSessionTurn">>,
	session: Pick<AgentSession, "prompt" | "promptCustomMessage"> &
		Partial<Pick<AgentSession, "sessionManager" | "continuePersistedHistory">>,
	input: SubmittedUserInput,
): Promise<void> {
	if (input.cancelled) {
		return;
	}
	// A turn enforce refused (another process holds the session, or gjc could not check), or one
	// refused at prompt ingress (a session transition or busy admission), restores the draft; a held
	// session gets the held warning.
	// /new invalidates the branch before aborting the predecessor, while its id is still current.
	const manager = session.sessionManager;
	const sessionId = manager?.getSessionId();
	const branch = manager?.getBranchGeneration();
	let accepted = false;
	const reportFailure = (error: unknown): void => {
		const cancelled = !accepted && error instanceof Error && error.name === "PromptPreflightCancelledError";
		if (
			cancelled &&
			(session.sessionManager !== manager ||
				manager?.getSessionId() !== sessionId ||
				manager?.getBranchGeneration() !== branch)
		)
			return;
		const refused = isUnsentTurnRefusal(error) || cancelled;
		if (refused && mode.handleRefusedSessionTurn) mode.handleRefusedSessionTurn(error, input);
		else mode.showError(operatorErrorMessage(error));
	};

	try {
		if (input.started) {
			if (!session.continuePersistedHistory) throw new Error("Session continuation is unavailable.");
			await session.continuePersistedHistory();
			return;
		}
		// Continue shortcuts submit an already-started empty prompt with no optimistic user message.
		if (!mode.markPendingSubmissionStarted(input)) {
			return;
		}
		const agentEnd = mode.waitForAgentEnd();
		try {
			const prompt = input.customType
				? session.promptCustomMessage({
						customType: input.customType,
						content: input.text,
						display: input.display ?? false,
						attribution: "agent",
					})
				: session.prompt(input.text, {
						images: input.images,
						...(input.inputRewritten
							? { inputRewritten: true, originalInputText: input.originalDraft?.text }
							: {}),
						// Opt into rejection before admission, rather than the legacy silent
						// cancellation, so the retained submission can be handed back intact.
						onPreflightAccepted: () => {
							accepted = true;
						},
					});
			const promptResult = prompt.then(
				() => ({ type: "prompt" as const }),
				(error: unknown) => ({ type: "error" as const, error }),
			);
			const result = await Promise.race([
				promptResult,
				agentEnd.promise.then(() => ({ type: "agent_end" as const })),
			]);
			if (result.type === "error") {
				reportFailure(result.error);
			} else if (result.type === "agent_end") {
				void prompt.catch(reportFailure);
			}
		} finally {
			agentEnd.dispose();
		}
	} catch (error: unknown) {
		reportFailure(error);
	} finally {
		mode.finishPendingSubmission(input);
		await mode.checkShutdownRequested();
	}
}

function applyExtensionFlagValues(session: AgentSession, rawArgs: string[]): Map<string, boolean | string> {
	const extensionRunner = session.extensionRunner;
	if (!extensionRunner) {
		return new Map();
	}

	const extFlags = extensionRunner.getFlags();
	if (extFlags.size > 0) {
		for (let i = 0; i < rawArgs.length; i++) {
			const arg = rawArgs[i];
			if (!arg.startsWith("--")) {
				continue;
			}
			const flagName = arg.slice(2);
			const extFlag = extFlags.get(flagName);
			if (!extFlag) {
				continue;
			}
			if (extFlag.type === "boolean") {
				extensionRunner.setFlagValue(flagName, true);
				continue;
			}
			if (i + 1 < rawArgs.length) {
				extensionRunner.setFlagValue(flagName, rawArgs[++i]);
			}
		}
	}

	return extensionRunner.getFlagValues();
}

type CreateSessionForMain = (
	options: CreateAgentSessionOptions,
	context?: { skipPostCreateModelRefresh?: boolean },
) => Promise<CreateAgentSessionResult>;

type StartupModelProfileArgs = {
	session: AgentSession;
	settings: Settings;
	modelRegistry: ModelRegistry;
	parsedArgs: Pick<Args, "continue" | "default" | "fork" | "model" | "mpreset" | "resume" | "thinking">;
	startupModel?: CreateAgentSessionOptions["model"];
	startupThinkingLevel?: CreateAgentSessionOptions["thinkingLevel"];
	preferCachedModels?: boolean;
	preferCachedDefaultProfile?: boolean;
};

type StartupModelProfileFailure = {
	profileName: string;
	error: ModelProfileCredentialError | UnknownModelProfileError;
};

function staleDefaultProfileMessage(error: UnknownModelProfileError, profileCatalogRefreshUnavailable = false): string {
	const refreshNotice = profileCatalogRefreshUnavailable
		? " The online profile catalog could not be refreshed; continuing with the last accepted catalog."
		: "";
	return `Configured modelProfile.default is stale: unknown model profile ${JSON.stringify(error.details.requestedProfile)}. Select a replacement in the UI. To clear it, remove modelProfile.default from the project's .gjc/config.yml or .gjc/settings.json if set there, or run gjc config reset modelProfile.default for the global setting.${refreshNotice}`;
}

async function applyStartupModelProfilesWithPolicy(
	args: StartupModelProfileArgs,
	onCredentialError?: (error: ModelProfileCredentialError) => void,
	onUnknownDefault?: (error: UnknownModelProfileError, profileCatalogRefreshUnavailable: boolean) => void,
): Promise<void> {
	let profileCatalogRefreshUnavailable = false;
	let profilePassFailures: StartupModelProfileFailure[] = [];
	let unhandledProfileName: string | undefined;
	const applyProfile = async (
		profileName: string,
		persistDefault: boolean,
		options: {
			thinkingLevelOverride?: CreateAgentSessionOptions["thinkingLevel"];
			tolerateCredentialError?: boolean;
			tolerateUnknownDefault?: boolean;
			runtimeBindingsOnly?: boolean;
			userSelectionRevision?: number;
			projectSourcedDefault?: boolean;
			/** A startup default profile is inherited global state, not an explicit session choice. */
			inheritedGlobalDefault?: boolean;
		} = {},
	): Promise<boolean> => {
		const isCurrent =
			options.userSelectionRevision === undefined
				? undefined
				: () => args.session.getUserModelSelectionRevision() === options.userSelectionRevision;
		if (isCurrent && !isCurrent()) return false;
		const apply = async (): Promise<boolean> => {
			if (isCurrent && !isCurrent()) return false;
			if (options.runtimeBindingsOnly) {
				await applyModelProfileRuntimeBindings(
					{
						session: args.session,
						modelRegistry: args.modelRegistry,
						settings: args.settings,
						profileName,
						...(options.projectSourcedDefault ? { projectSourcedDefault: true } : {}),
					},
					isCurrent,
				);
			} else {
				await activateModelProfile(
					{
						session: args.session,
						modelRegistry: args.modelRegistry,
						settings: args.settings,
						profileName,
						...(options.projectSourcedDefault ? { projectSourcedDefault: true } : {}),
					},
					{
						persistDefault,
						...(options.inheritedGlobalDefault ? { recordSessionScoped: false } : {}),
						thinkingLevelOverride: options.thinkingLevelOverride,
						isCurrent,
					},
				);
			}
			return true;
		};
		try {
			return isCurrent ? await args.session.withSdkControlMutation(apply) : await apply();
		} catch (error) {
			if (error instanceof ModelProfileCredentialError && (onCredentialError || options.tolerateCredentialError)) {
				profilePassFailures.push({ profileName, error });
				logger.warn("Startup model profile not applied: missing provider credentials", {
					profile: profileName,
					errorClass: error.name,
					providers: error.providers,
					role: error.role,
				});
				if (!onCredentialError) process.stderr.write(`${chalk.yellow(`Warning: ${error.message}`)}\n`);
				return false;
			}
			if (error instanceof UnknownModelProfileError && options.tolerateUnknownDefault) {
				profilePassFailures.push({ profileName, error });
				logger.warn("Startup model profile not applied: unknown profile", {
					profile: profileName,
					errorClass: error.name,
					catalogRefreshUnavailable: profileCatalogRefreshUnavailable,
				});
				if (!onUnknownDefault)
					process.stderr.write(
						`${chalk.yellow(`Warning: ${staleDefaultProfileMessage(error, profileCatalogRefreshUnavailable)}`)}\n`,
					);
				return false;
			}
			unhandledProfileName = profileName;
			throw error;
		}
	};

	// An explicit startup selector (--mpreset or --model) fully replaces the
	// persisted default profile for this session, so a failing default must not
	// abort a non-interactive run: it is reported as a warning and the explicit
	// selection proceeds. Without an explicit selector, failures remain fatal
	// except for a stale default on input-free interactive startup.
	const tolerateDefaultProfileFailure = args.parsedArgs.mpreset !== undefined || args.parsedArgs.model !== undefined;

	// Capture the explicitly-selected startup model BEFORE profile activation can
	// override it. startupModel covers the eager path; session.model covers the
	// deferred `--model <pattern>` path resolved inside createAgentSession.
	const explicitModel = args.parsedArgs.model ? (args.startupModel ?? args.session.model) : undefined;
	const defaultProfile = args.settings.get("modelProfile.default");
	const restoredChain = args.session.getConfiguredModelChainState?.("default");
	const restoredProfileState = args.session.getSessionModelProfileState?.();
	const usesCurrentDefault = args.settings.get("session.resumeModelBehavior") === "useCurrentDefault";
	// A session-owned preset wins over the global default. A session model choice
	// or explicit startup --model keeps its model while the global profile still
	// supplies the remaining roles.
	const restoredProfileExplicitlyCleared =
		restoredChain?.origin === "model_selection" && restoredProfileState?.preset === null;
	const skipDefaultProfile =
		args.parsedArgs.mpreset === undefined &&
		!usesCurrentDefault &&
		(args.session.wasSessionProfileRestored?.() === true ||
			(restoredChain !== undefined &&
				!restoredChain.preserveGlobalProfile &&
				!["legacy_session", "profile-activation", "startup-override"].includes(restoredChain.origin) &&
				(restoredChain.origin !== "model_selection" || restoredProfileExplicitlyCleared)));
	const preserveSessionModel =
		!usesCurrentDefault &&
		((explicitModel !== undefined && restoredProfileState?.sessionScoped === true) ||
			(restoredChain !== undefined && ["startup-override", "model_selection"].includes(restoredChain.origin)));
	// A resumed session that keeps its own usable saved model (resolved from its saved
	// chain) must still start when the inherited global preset is missing credentials:
	// report the unapplied roles, do not replace or fail the saved model.
	const sessionModel = args.session.model;
	const sessionKeepsOwnModel =
		!usesCurrentDefault &&
		sessionModel !== undefined &&
		restoredChain !== undefined &&
		((preserveSessionModel && ["startup-override", "model_selection"].includes(restoredChain.origin)) ||
			(restoredChain.origin === "legacy_session" && restoredChain.entries.length === 1)) &&
		restoredChain.entries.some(entry => {
			const parsed = parseModelString(entry);
			return parsed?.provider === sessionModel.provider && parsed.id === sessionModel.id;
		});
	const defaultProfileProjectSourced = isProjectSourcedModelProfileDefault(
		args.settings,
		defaultProfile,
		args.modelRegistry.getModelProfiles?.() ?? new Map(),
	);
	const preferCachedProfiles =
		(args.preferCachedModels === true && args.parsedArgs.mpreset !== undefined) ||
		(args.preferCachedDefaultProfile === true && defaultProfile !== undefined);
	let modelSelectionChangedDuringRecovery = false;
	const applyConfiguredProfiles = async (
		allowMissingDefault: boolean,
		profileNames?: ReadonlySet<string>,
		userSelectionRevision?: number,
	): Promise<boolean> => {
		profilePassFailures = [];
		unhandledProfileName = undefined;
		let applied = true;
		if (defaultProfile && !skipDefaultProfile && (!profileNames || profileNames.has(defaultProfile))) {
			applied =
				(await applyProfile(defaultProfile, false, {
					thinkingLevelOverride: args.settings.has("defaultThinkingLevel")
						? args.settings.get("defaultThinkingLevel")
						: undefined,
					tolerateCredentialError: tolerateDefaultProfileFailure || sessionKeepsOwnModel,
					tolerateUnknownDefault:
						onUnknownDefault !== undefined || (allowMissingDefault && tolerateDefaultProfileFailure),
					runtimeBindingsOnly: args.session.hasRecoveredDefaultFallbackChain() || preserveSessionModel,
					userSelectionRevision,
					projectSourcedDefault: defaultProfileProjectSourced,
					inheritedGlobalDefault: true,
				})) && applied;
		}
		if (args.parsedArgs.mpreset && (!profileNames || profileNames.has(args.parsedArgs.mpreset))) {
			applied =
				(await applyProfile(args.parsedArgs.mpreset, args.parsedArgs.default === true, {
					userSelectionRevision,
				})) && applied;
		}
		return applied;
	};
	const profilesFromFirstFailure = (failedProfiles: ReadonlySet<string>): ReadonlySet<string> => {
		const orderedProfiles = [defaultProfile, args.parsedArgs.mpreset].filter(
			(name): name is string => name !== undefined,
		);
		const firstFailureIndex = orderedProfiles.findIndex(name => failedProfiles.has(name));
		return firstFailureIndex === -1 ? failedProfiles : new Set(orderedProfiles.slice(firstFailureIndex));
	};
	const applyFailedProfiles = async (
		failedProfiles: ReadonlySet<string>,
		userSelectionRevision: number,
	): Promise<boolean> => {
		const applied = await applyConfiguredProfiles(true, failedProfiles, userSelectionRevision);
		if (
			applied &&
			defaultProfile !== undefined &&
			failedProfiles.has(defaultProfile) &&
			args.parsedArgs.mpreset !== undefined &&
			!failedProfiles.has(args.parsedArgs.mpreset)
		) {
			return applyProfile(args.parsedArgs.mpreset, args.parsedArgs.default === true, { userSelectionRevision });
		}
		return applied;
	};
	const refreshAuthAndCatalog = async (continueOnRefreshError: boolean): Promise<void> => {
		try {
			await args.modelRegistry.authStorage?.reload();
		} catch (error) {
			logger.warn("Failed to reload auth before startup model profile recovery", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
		try {
			await args.modelRegistry.refreshModelPresetProfilesFromRegistry();
		} catch (error) {
			if (!continueOnRefreshError && args.modelRegistry.getError()) throw error;
			profileCatalogRefreshUnavailable = true;
			logger.warn("Failed to refresh model profile catalog before startup recovery", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
		try {
			await args.modelRegistry.refresh("online-if-uncached", args.session.credentialSessionId);
		} catch (error) {
			if (!continueOnRefreshError) throw error;
			logger.warn("Failed to refresh model catalog before startup profile recovery", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	};
	const reportFinalProfileFailures = (markDefaultUnavailable = true): void => {
		for (const failure of profilePassFailures) {
			if (failure.error instanceof ModelProfileCredentialError) {
				onCredentialError?.(failure.error);
			} else {
				onUnknownDefault?.(failure.error, profileCatalogRefreshUnavailable);
			}
		}
		if (
			markDefaultUnavailable &&
			(onCredentialError || onUnknownDefault) &&
			args.parsedArgs.mpreset === undefined &&
			args.parsedArgs.model === undefined
		) {
			const defaultFailure = profilePassFailures.find(failure => failure.profileName === defaultProfile);
			if (defaultFailure) args.session.setUnavailableModelProfile(defaultFailure.profileName);
		}
	};

	// Deferred --mpreset startup can overlap selector input; never reapply its
	// captured profile after the user has selected a newer model.
	if (preferCachedProfiles) {
		let applied: boolean;
		let refreshedOnline = false;
		const selectionRevision = args.session.getUserModelSelectionRevision();
		try {
			applied = await applyConfiguredProfiles(false, undefined, selectionRevision);
		} catch (error) {
			if (error instanceof ModelProfileCredentialError) throw error;
			if (error instanceof UnknownModelProfileError) {
				await refreshAuthAndCatalog(onCredentialError !== undefined || onUnknownDefault !== undefined);
			} else {
				await args.modelRegistry.refresh("online-if-uncached", args.session.credentialSessionId);
			}
			if (args.session.getUserModelSelectionRevision() !== selectionRevision) return;
			refreshedOnline = true;
			const failedProfiles = new Set(profilePassFailures.map(failure => failure.profileName));
			if (unhandledProfileName) failedProfiles.add(unhandledProfileName);
			const profilesToRetry = profilesFromFirstFailure(failedProfiles);
			applied = await applyConfiguredProfiles(
				true,
				profilesToRetry.size > 0 ? profilesToRetry : undefined,
				selectionRevision,
			);
			if (args.session.getUserModelSelectionRevision() !== selectionRevision) return;
		}
		if (args.session.getUserModelSelectionRevision() !== selectionRevision) {
			modelSelectionChangedDuringRecovery = true;
			applied = false;
		}
		if (
			!modelSelectionChangedDuringRecovery &&
			!applied &&
			profilePassFailures.length > 0 &&
			(onCredentialError !== undefined || onUnknownDefault !== undefined)
		) {
			if (!refreshedOnline) {
				const failedProfiles = new Set(profilePassFailures.map(failure => failure.profileName));
				await refreshAuthAndCatalog(true);
				refreshedOnline = true;
				if (args.session.getUserModelSelectionRevision() !== selectionRevision) {
					modelSelectionChangedDuringRecovery = true;
					applied = false;
				} else {
					applied = await applyFailedProfiles(failedProfiles, selectionRevision);
					if (args.session.getUserModelSelectionRevision() !== selectionRevision) {
						modelSelectionChangedDuringRecovery = true;
						applied = false;
					}
				}
			}
			if (applied) args.session.setUnavailableModelProfile(undefined);
			else reportFinalProfileFailures(!modelSelectionChangedDuringRecovery);
		}
		if (applied && !refreshedOnline)
			args.modelRegistry.refreshInBackground("online-if-uncached", args.session.credentialSessionId);
	} else {
		if (defaultProfile || args.parsedArgs.mpreset) {
			await args.modelRegistry.refresh("online-if-uncached", args.session.credentialSessionId);
		}
		await applyConfiguredProfiles(true);
	}

	// Explicit CLI --model/--thinking must win over any activated or skipped profile.
	if (explicitModel && !modelSelectionChangedDuringRecovery) {
		await args.session.setModelTemporary(explicitModel, args.startupThinkingLevel ?? args.parsedArgs.thinking, {
			persistAsSessionDefault: true,
			cause: "startup-override",
		});
		const selector = formatModelSelectorValue(
			`${explicitModel.provider}/${explicitModel.id}`,
			args.session.thinkingLevel,
		);
		args.session.setConfiguredModelChain("default", [selector], "startup-override", undefined, true);
		args.session.seedDefaultFallbackResolution(0, []);
	} else if (!modelSelectionChangedDuringRecovery && args.parsedArgs.thinking && args.session.model) {
		await args.session.setModelTemporary(args.session.model, args.parsedArgs.thinking, { cause: "startup-override" });
	}
}

export async function applyStartupModelProfiles(args: StartupModelProfileArgs): Promise<void> {
	await applyStartupModelProfilesWithPolicy(args);
}

async function exitForStartupModelProfileError(args: StartupModelProfileArgs, error: unknown): Promise<never> {
	const message = error instanceof Error ? error.message : String(error);
	// Startup model profiles are applied before anything ran in the resumed session, so
	// a fence rejection here means this resume itself did not happen.
	const operatorMessage =
		error instanceof ManagedAppendIdentityMismatchError
			? RESUME_REJECTED_OPERATOR_MESSAGE
			: composeOperatorMessage(error);
	process.stderr.write(operatorMessage ? `${operatorMessage}\n` : `${chalk.red(`Error: ${message}`)}\n`);
	await args.session.dispose();
	process.exit(1);
}

export async function applyStartupModelProfilesOrExit(args: StartupModelProfileArgs): Promise<void> {
	try {
		await applyStartupModelProfiles(args);
	} catch (error) {
		await exitForStartupModelProfileError(args, error);
	}
}

export function isStartupModelProfileCredentialRecoveryEligible(options: {
	isInteractive: boolean;
	hasInteractiveTerminal: boolean;
	initialMessage: string | undefined;
	initialMessages: readonly string[];
	resumeAction: "continue-tail" | "open-idle" | undefined;
}): boolean {
	return (
		options.isInteractive &&
		options.hasInteractiveTerminal &&
		options.initialMessage === undefined &&
		options.initialMessages.length === 0 &&
		options.resumeAction !== "continue-tail"
	);
}

function isStartupModelProfileStaleDefaultRecoveryEligible(
	options: Parameters<typeof isStartupModelProfileCredentialRecoveryEligible>[0] & {
		parsedArgs: Pick<Args, "continue" | "fork" | "resume">;
	},
): boolean {
	return (
		isStartupModelProfileCredentialRecoveryEligible(options) &&
		options.parsedArgs.continue !== true &&
		options.parsedArgs.fork === undefined &&
		((options.parsedArgs.resume === undefined && options.resumeAction === undefined) ||
			(options.parsedArgs.resume === true && options.resumeAction === "open-idle"))
	);
}

export async function applyStartupModelProfilesForRoot(
	args: StartupModelProfileArgs & {
		isInteractive: boolean;
		hasInteractiveTerminal: boolean;
		initialMessage: string | undefined;
		initialMessages: readonly string[];
		resumeAction: "continue-tail" | "open-idle" | undefined;
	},
): Promise<{ recoverableErrors: string[] }> {
	const policyArgs = {
		...args,
		preferCachedModels: args.isInteractive,
		preferCachedDefaultProfile: args.isInteractive,
	};
	const recoverableErrors: string[] = [];
	const onCredentialError = isStartupModelProfileCredentialRecoveryEligible(args)
		? (error: ModelProfileCredentialError) => recoverableErrors.push(error.message)
		: undefined;
	const onUnknownDefault = isStartupModelProfileStaleDefaultRecoveryEligible(args)
		? (error: UnknownModelProfileError, profileCatalogRefreshUnavailable: boolean) =>
				recoverableErrors.push(staleDefaultProfileMessage(error, profileCatalogRefreshUnavailable))
		: undefined;
	try {
		await applyStartupModelProfilesWithPolicy(policyArgs, onCredentialError, onUnknownDefault);
	} catch (error) {
		await exitForStartupModelProfileError(args, error);
	}
	return { recoverableErrors };
}

type DeferredModelProfileStartup = () => Promise<{ recoverableErrors: string[] }>;
class DeferredModelProfileStartupError extends Error {
	readonly profileError: unknown;

	constructor(profileError: unknown) {
		super("Deferred model profile startup failed");
		this.profileError = profileError;
	}
}

async function applyDeferredStartupModelProfilesForRoot(
	args: StartupModelProfileArgs & {
		isInteractive: boolean;
		hasInteractiveTerminal: boolean;
		initialMessage: string | undefined;
		initialMessages: readonly string[];
		resumeAction: "continue-tail" | "open-idle" | undefined;
	},
): Promise<{ recoverableErrors: string[] }> {
	const recoverableErrors: string[] = [];
	const onCredentialError = isStartupModelProfileCredentialRecoveryEligible(args)
		? (error: ModelProfileCredentialError) => recoverableErrors.push(error.message)
		: undefined;
	await applyStartupModelProfilesWithPolicy({ ...args, preferCachedModels: true }, onCredentialError, error =>
		recoverableErrors.push(staleDefaultProfileMessage(error)),
	);
	return { recoverableErrors };
}

interface InteractiveModeFactoryOptions {
	session: AgentSession;
	version: string;
	changelogMarkdown: string | undefined;
	setExtensionUIContext: (uiContext: ExtensionUIContext, hasUI: boolean) => void;
	lspServers: LspStartupServerInfo[] | undefined;
	mcpManager: MCPManager | undefined;
	eventBus?: EventBus;
}

type CreateInteractiveMode = (options: InteractiveModeFactoryOptions) => InteractiveMode;

type ResumePickerTerminalCheck = () => boolean;
type ListForResumePickerReadOnly = (cwd: string, sessionDir?: string, storage?: undefined) => Promise<SessionInfo[]>;

type ListManagedForResumePickerReadOnly = (
	cwd: string,
	managedAgentDir?: string,
	storage?: undefined,
	extraResumeCwds?: readonly string[],
) => Promise<SessionInfo[]>;

type ResolveManagedAgentDirForScope = (cwd: string) => string;

type SelectResumeSession = (sessions: SessionInfo[]) => Promise<SessionSelectionResult>;
type OpenExistingSessionStrict = (
	identity: ResumeSessionIdentity,
	destination: SessionDestination,
	storage?: undefined,
	migrationPolicy?: SessionDirectoryMigrationPolicy,
	sessionMemoryMode?: undefined,
	ownership?: unknown,
	expectedConfinedRoot?: string,
) => Promise<StrictSessionOpenResult>;

export const BARE_RESUME_CONFLICT_ERROR =
	"--resume without a session cannot be combined with --continue, --fork, or --no-session.";
export const BARE_RESUME_INTERACTIVE_ERROR = "--resume requires an interactive terminal; use --resume <id>.";
export const CONFINE_UNSUPPORTED_PLATFORM_ERROR =
	"--confine needs macOS: the confined shell and file walks run under /usr/bin/sandbox-exec, which this system lacks.";
export const CONFINE_ACP_ERROR =
	"--confine cannot be combined with --mode acp: an ACP client opens sessions in directories it chooses, and its file and terminal bridge runs outside the sandbox.";
/**
 * A source-run gjc is a Bun program, and Bun loads `bunfig.toml` from its working
 * directory, running any code it preloads, before gjc starts; the compiled binary is
 * built not to. A check inside gjc runs too late to stop that, so confinement is refused
 * where a later launch would run code the confined model could have changed:
 *
 * - Under the source runtime, any root `bunfig.toml`: this launch already loaded it.
 * - Under the compiled binary, a root `bunfig.toml` with a top-level `preload`, or one
 *   that is linked or cannot be parsed to rule one out: the model could rewrite the
 *   preloaded files, and the next source-run gjc (or other Bun program) started in the
 *   root would run them on the host before anything could refuse.
 *
 * The model cannot create or change a `bunfig.toml` itself (`isBunConfigPath`), and Bun
 * reads only the one in its working directory, so a root without a preload cannot gain one.
 */
export async function confineBunConfigRefusal(
	root: string,
	compiled = isEmbeddedCompiledModule(),
): Promise<string | undefined> {
	const configFile = path.join(root, BUN_CONFIG_FILE);
	let config: Stats | undefined;
	try {
		config = await fs.lstat(configFile);
	} catch (error) {
		if (isEnoent(error)) return undefined;
	}
	if (!compiled) {
		return `--confine refused: ${root} has a ${BUN_CONFIG_FILE}, which Bun loads, including any code it preloads, before a source-run gjc starts, and a confined model could change that code. Run the prebuilt gjc binary, which does not read ${BUN_CONFIG_FILE}, or omit --confine.`;
	}
	// A link (symbolic or hard) could put the configuration's bytes in a file the model may write.
	if (config?.isFile() && config.nlink === 1 && !bunConfigPreloads(await fs.readFile(configFile, "utf8")))
		return undefined;
	return `--confine refused: ${configFile} has a top-level preload, or is linked or could not be read to rule one out. Bun runs preloaded code before any later source-run gjc or other Bun program started in ${root}, and a confined model could change that code. Remove the preload, or omit --confine.`;
}

/** True when `bunfig.toml` text names code to preload at Bun startup, or cannot be parsed. */
function bunConfigPreloads(text: string): boolean {
	let parsed: unknown;
	try {
		parsed = Bun.TOML.parse(text);
	} catch {
		return true;
	}
	const preload = (parsed as { preload?: unknown }).preload;
	return preload !== undefined && !(Array.isArray(preload) && preload.length === 0);
}
/**
 * A confined session's transcript, artifacts, and agent directory are written and read
 * by the host by pathname, so none may live where the confined model can write
 * ({@link confinedStorageRefusal}). `sessionDir` is `--session-dir` as given: the
 * session manager resolves an in-root link to it once, but a later launch with the same
 * argument follows whatever the model re-pointed that link to. `mcpConfig` is
 * `--mcp-config` as given: its servers run on the host, outside the sandbox, so the model
 * must not be able to rewrite the file a later launch reads.
 */
export function confineStorageLaunchRefusal(
	sessionManager: Pick<SessionManager, "getCwd" | "getSessionFile">,
	agentDir: string = getAgentDir(),
	sessionDir?: string,
	mcpConfig?: string,
	userStorage: readonly string[] = gjcUserStorageDirs(),
): string | undefined {
	const root = sessionManager.getCwd();
	const rootRefusal = confinedRootRefusal(root);
	if (rootRefusal) return rootRefusal;
	const sessionFile = sessionManager.getSessionFile();
	// The agent directory (credentials, every project's transcripts, the SDK broker's
	// token) and gjc's user-wide storage (plugins and natives it loads, its databases and
	// logs) stay outside the root, `.gjc` included, rather than relying on the name-based
	// rules that close `.gjc` to the model alone.
	const unreadable = { allowControlDirectory: false };
	let refusal =
		(sessionDir ? confinedStorageRefusal(root, sessionDir, "session directory") : undefined) ??
		(sessionFile ? confinedStorageRefusal(root, path.dirname(sessionFile), "session directory") : undefined) ??
		confinedStorageRefusal(root, agentDir, "agent directory", unreadable) ??
		(mcpConfig ? confinedStorageRefusal(root, mcpConfig, "MCP config file") : undefined);
	for (const directory of userStorage) {
		refusal ??= confinedStorageRefusal(root, directory, "gjc data directory", unreadable);
	}
	return refusal;
}

/**
 * Where gjc keeps user-wide state outside the agent directory: the config root, the
 * data, state, and cache roots (which XDG variables may move), its plugins, and its logs.
 */
function gjcUserStorageDirs(): string[] {
	return [
		...new Set([
			getConfigRootDir(),
			path.dirname(getToolIssuesDbPath()),
			path.dirname(getReportsDir()),
			path.dirname(getNativesDir()),
			path.dirname(getAgentDbPath()),
			getPluginsDir(),
			getEffectiveLogsDir(),
		]),
	];
}
/** True when a `--resume` argument names a transcript file rather than a session id. */
function isSessionPathArgument(sessionArg: string): boolean {
	return sessionArg.includes("/") || sessionArg.includes("\\") || sessionArg.endsWith(".jsonl");
}

/**
 * Why a confined session rooted at `sessionRoot` may not run in a launch from `launchRoot`,
 * or `undefined` when they are the same directory. A confined session never moves: it
 * resumes in the root it was created in, and only from there.
 */
export function confinedRootMismatch(sessionRoot: string, launchRoot: string): string | undefined {
	if (resolveEquivalentPath(sessionRoot) === resolveEquivalentPath(launchRoot)) return undefined;
	return `--confine refused: the session is confined to ${printableRecordedPath(sessionRoot)}, not to this directory (${printableRecordedPath(launchRoot)}). A confined session resumes only in its own root: run gjc --confine there.`;
}

function confinedUnknownRootRefusal(launchRoot: string): string {
	return `--confine refused: the session does not record the root it is confined to, so it cannot run in this directory (${printableRecordedPath(launchRoot)}). A confined session resumes only in its own root: run gjc --confine there.`;
}

/**
 * {@link confinedRootMismatch} for a transcript named by path, read from its header
 * before anything opens it. A missing or unreadable header is left to the open, which
 * refuses it.
 */
function confinedResumeRootRefusal(sessionFile: string, launchRoot: string): string | undefined {
	const header = SessionManager.inspectTranscriptScope(sessionFile);
	if (!header?.confined) return undefined;
	return header.cwd === undefined
		? confinedUnknownRootRefusal(launchRoot)
		: confinedRootMismatch(header.cwd, launchRoot);
}

/** {@link confinedRootMismatch} for a confined fork source, rejecting a source with no recorded root. */
function confinedForkRootRefusal(
	sourceScope: { readonly confined: boolean; readonly cwd: string | undefined },
	launchRoot: string,
): string | undefined {
	if (!sourceScope.confined) return undefined;
	return sourceScope.cwd === undefined
		? confinedUnknownRootRefusal(launchRoot)
		: confinedRootMismatch(sourceScope.cwd, launchRoot);
}

export const CONFINE_EXPORT_ERROR =
	"--confine cannot be combined with --export, which starts no session. Run the export without --confine, in a directory you trust.";

export const CONFINE_WORKTREE_ERROR =
	"--confine cannot be combined with --worktree: linked worktrees use external Git metadata outside the confined directory. Omit --worktree and use a standalone checkout for confinement, or omit --confine.";

/** Resolves only the managed agent root needed for pre-consent picker inventory. */
export function resolveManagedAgentDirForScope(_cwd: string): string {
	return getAgentDir();
}
export const BARE_RESUME_OPEN_ERROR = "Could not open the selected session. Use --resume <id>.";
const SESSION_ARTIFACT_CAPACITY_RECOVERY_MESSAGE =
	"The selected legacy session's artifacts exceed the supported migration capacity. Archive or remove only that legacy session's artifacts after confirming they are no longer needed, then retry.";

export class SessionForkDeclinedError extends Error {
	readonly code = "session_fork_declined" as const;
	readonly #sessionId: string;
	readonly #projectDirectory: string;

	constructor(sessionId: string, projectDirectory: string) {
		super(
			`Session "${sessionId}" is in another project (${projectDirectory}). Re-run from that directory, or accept the fork when prompted.`,
		);
		this.name = "SessionForkDeclinedError";
		this.#sessionId = sessionId;
		this.#projectDirectory = projectDirectory;
	}

	get sessionId(): string {
		return this.#sessionId;
	}

	get projectDirectory(): string {
		return this.#projectDirectory;
	}
}

export class SessionNotFoundError extends Error {
	readonly code = "session_not_found" as const;
	readonly #sessionId: string;

	constructor(sessionId: string) {
		super(`Session "${sessionId}" not found.`);
		this.name = "SessionNotFoundError";
		this.#sessionId = sessionId;
	}

	get sessionId(): string {
		return this.#sessionId;
	}
}

/** `--confine --resume <id>` matched a confined session recorded for another root; nothing was opened. */
export class ConfinedResumeRootError extends Error {
	readonly code = "confined_root_mismatch" as const;

	constructor(message: string) {
		super(message);
		this.name = "ConfinedResumeRootError";
	}
}

/** Cancel chosen in the held-session warning at launch: gjc exits 0 without opening anything (design §3.1). */
export class SessionResumeCancelledError extends Error {
	constructor() {
		super("Resume cancelled");
		this.name = "SessionResumeCancelledError";
	}
}

/**
 * Where a printed `gjc --fork` must look for the session it copies: the transcript path the launch
 * named, and the `--session-dir` it searched, both absolute. An id alone resolves only in the
 * default store.
 */
export interface SessionHeldForkSource {
	readonly source?: string;
	readonly sessionDir?: string;
}

export function sessionHeldForkSourceFor(parsed: Args, cwd: string): SessionHeldForkSource {
	const resume = typeof parsed.resume === "string" ? parsed.resume : undefined;
	const pathForm =
		resume !== undefined && (resume.includes("/") || resume.includes("\\") || resume.endsWith(".jsonl"));
	return {
		...(pathForm ? { source: path.resolve(cwd, resume) } : {}),
		...(parsed.sessionDir ? { sessionDir: path.resolve(cwd, parsed.sessionDir) } : {}),
	};
}

/**
 * The CLI refusal for a session another process holds (design §3.3), with the command that
 * continues it in a copy. Only a safe id, and a path quoted for the shell, is printed.
 */
function sessionHeldCliMessage(error: SessionHeldError, print: boolean, fork: SessionHeldForkSource): string {
	const holder = sessionOwnerHolderPhrase(error.holder);
	const command = sessionHeldForkCommand(error.sessionId, { print, ...fork });
	if (!command)
		return `error: this session is open for writing in ${holder}.\nOnly one process can write a session at a time. Close it there, or fork it to continue in a copy.`;
	return `error: session ${error.sessionId.slice(0, 8)} is open for writing in ${holder}.\nOnly one process can write a session at a time. Close it there, or continue in a copy:\n  ${command}`;
}

/** Why `--continue` or `autoResume` started a new session (design §3.3). */
function heldContinueNotice(error: SessionHeldError): string {
	return `Your most recent session is open in ${sessionOwnerHolderPhrase(error.holder)}, so a new session was started. Run gjc --resume to pick a session.`;
}

export function operatorFacingSessionOpenMessage(
	value: unknown,
	options: { readonly print?: boolean; readonly fork?: SessionHeldForkSource } = {},
): string | undefined {
	if (value instanceof SessionHeldError)
		return sessionHeldCliMessage(value, options.print === true, options.fork ?? {});
	if (value instanceof SessionOwnershipError) return value.operatorMessage;
	if (value instanceof ConfinedResumeRootError) return value.message;
	const code =
		value instanceof SessionForkDeclinedError
			? value.code
			: value instanceof SessionNotFoundError
				? value.code
				: value instanceof SessionArtifactCapacityError
					? value.code
					: value instanceof SessionMigrationBusyError
						? value.code
						: value instanceof SessionTranscriptOversizedError
							? value.code
							: typeof value === "string"
								? value
								: undefined;
	if (code === "session_fork_declined" && value instanceof SessionForkDeclinedError) return value.message;
	if (code === "session_not_found" && value instanceof SessionNotFoundError) return value.message;
	if (code === "artifact_capacity_exceeded") return SESSION_ARTIFACT_CAPACITY_RECOVERY_MESSAGE;
	if (code === "oversized") return SESSION_OVERSIZED_RECOVERY_MESSAGE;
	if (code === "migration_busy") return new SessionMigrationBusyError().message;
	return undefined;
}

function isBareResume(parsed: Args): boolean {
	return (
		parsed.resume === true &&
		parsed.version !== true &&
		parsed.listModels === undefined &&
		parsed.export === undefined
	);
}

function hasBareResumeConflict(parsed: Args): boolean {
	return parsed.continue === true || parsed.fork !== undefined || parsed.noSession === true;
}

function isNormalLocalInteractiveRoute(parsed: Args): boolean {
	return parsed.mode === undefined && parsed.print !== true;
}

function hasResumePickerTerminal(): boolean {
	return process.stdin.isTTY === true && process.stdout.isTTY === true;
}

export function shouldNotifyModelFallback(authBootstrap: boolean | undefined, isInteractive: boolean): boolean {
	return !(authBootstrap === true && isInteractive);
}

export async function runInteractiveMode(
	session: AgentSession,
	version: string,
	changelogMarkdown: string | undefined,
	notifs: (InteractiveModeNotify | null)[],
	startupUpdate: StartupUpdateOrchestrator,
	initialMessages: string[],
	setExtensionUIContext: (uiContext: ExtensionUIContext, hasUI: boolean) => void,
	lspServers: LspStartupServerInfo[] | undefined,
	mcpManager: MCPManager | undefined,
	eventBus?: EventBus,
	initialMessage?: string,
	initialImages?: ImageContent[],
	createInteractiveMode?: CreateInteractiveMode,
	resumeAction?: "continue-tail" | "open-idle",
	startDeferredMcpConfig?: CreateAgentSessionResult["startDeferredMcpConfig"],
	startDeferredModelProfiles?: DeferredModelProfileStartup,
	options?: {
		stopAfterFirstPaint?: boolean;
		openModelSelectorWithFallback?: string;
		initialVideos?: VideoReferenceContent[];
		initialAudios?: AudioFileReference[];
	},
): Promise<void> {
	const mode = createInteractiveMode
		? createInteractiveMode({
				session,
				version,
				changelogMarkdown,
				setExtensionUIContext,
				lspServers,
				mcpManager,
				eventBus,
			})
		: new (await import("./modes/interactive-mode")).InteractiveMode(
				session,
				version,
				changelogMarkdown,
				setExtensionUIContext,
				lspServers,
				mcpManager,
				eventBus,
			);

	await logger.time("interactive:init", () => initializeInteractiveModeWithStartupUpdate(mode, startupUpdate));
	try {
		await persistCoordinatorRuntimeInputReady();
	} catch (error) {
		logger.warn("Failed to persist coordinator runtime input readiness", { error: String(error) });
		throw error;
	}

	if (
		shouldOfferAutomaticOnboarding({
			normalInteractive: true,
			automation:
				/^(?:1|true|yes|on)$/i.test(process.env.CI ?? "") ||
				/^(?:1|true|yes|on)$/i.test(process.env.GJC_AUTOMATION ?? "") ||
				// The timing probe must never block on a fresh-profile onboarding
				// selector waiting for input that will never come.
				options?.stopAfterFirstPaint === true,
			initialMessage,
			initialMessages,
			initialImages,
			resumeAction,
		})
	) {
		const agentDir = session.getSessionAgentDir?.() ?? session.settings?.getAgentDir?.();
		if (agentDir) {
			const onboardingState = await readOnboardingState(agentDir);
			if (shouldOfferOnboarding(onboardingState)) await mode.showFrictionlessOnboarding();
		}
	}
	logger.time("interactive:firstPaint", () => mode.renderInitialMessages(undefined, { preserveExistingChat: true }));
	if (options?.stopAfterFirstPaint) {
		// GJC_TIMING=x ends at first paint. Report before shutdown, which can
		// exit the process through postmortem.quit before control returns to main.
		logger.printTimings();
		await mode.shutdown();
		mode.stop();
		return;
	}

	for (const notify of notifs) {
		if (!notify) {
			continue;
		}
		if (notify.kind === "warn") {
			mode.showWarning(notify.message);
		} else if (notify.kind === "error") {
			mode.showError(notify.message);
		} else if (notify.kind === "info") {
			mode.showStatus(notify.message);
		}
	}
	// A session claim that could not lock under enforce (design §2.7): shown once, as startup notices are.
	setSessionOwnershipNoticeSink(message => mode.showWarning(message));

	// Open model selector on startup if session has no model and a fallback message.
	if (options?.openModelSelectorWithFallback) {
		mode.showWarning(options.openModelSelectorWithFallback);
		mode.showModelSelector();
	}

	if (startDeferredMcpConfig) {
		mode.showStatus("Connecting MCP tools…");
		void startDeferredMcpConfig()
			.then(result => {
				if (result.hasErrors) {
					mode.showWarning(
						result.loadedToolCount > 0 ? "Some MCP tools could not be loaded." : "MCP tools could not be loaded.",
					);
					return;
				}
				mode.showStatus(`${result.loadedToolCount} MCP tool${result.loadedToolCount === 1 ? "" : "s"} connected`);
			})
			.catch(() => {
				logger.warn("Deferred MCP startup failed.");
				mode.showError("MCP tools could not be loaded.");
			});
	}
	let deferredModelProfileFailure: Promise<never> | undefined;
	if (startDeferredModelProfiles) {
		mode.showStatus("Loading model profile…");
		deferredModelProfileFailure = startDeferredModelProfiles().then(
			result => {
				for (const error of result.recoverableErrors) mode.showError(error);
				mode.showStatus("Model profile ready");
				return Promise.withResolvers<never>().promise;
			},
			error => {
				const message = error instanceof Error ? error.message : "Model profile could not be loaded.";
				mode.showError(message);
				throw new DeferredModelProfileStartupError(error);
			},
		);
	}

	// Startup input bypasses the editor submit path, so seed the automatic title
	// here. Only text that `prompt` actually dispatches to a loaded skill is
	// skipped; unknown `/skill:` text is submitted as an ordinary prompt and is
	// titled like one. It must run before the prompt (the title gate skips
	// sessions that already hold a user message), and a title failure must never
	// drop the prompt.
	const maybeGenerateStartupTitle = (text: string, images?: readonly unknown[]): void => {
		try {
			if (session.resolvePromptSkillInvocation(text, images) || session.isLocallyHandledSlashCommand(text)) return;
			mode.maybeGenerateSessionTitle(text);
		} catch (error: unknown) {
			logger.warn("Startup session title generation failed", { error: String(error) });
		}
	};

	let deferredInitialMessage: string | undefined;
	let deferredInitialImages: ImageContent[] | undefined;
	let deferredInitialVideos: VideoReferenceContent[] | undefined;
	let deferredInitialAudios: AudioFileReference[] | undefined;
	const deferredInitialMessages: string[] = [];

	// A startup turn enforce refused goes the way a typed one does (`submitInteractiveInput`).
	const reportStartupFailure = (error: unknown, text = "", images?: ImageContent[]): void => {
		if (error instanceof SessionHeldError || error instanceof SessionOwnershipError)
			mode.handleRefusedSessionTurn(error, { text, images, cancelled: false, started: true });
		else mode.showError(operatorErrorMessage(error));
	};

	const runStartupInputAndPromptLoop = async (): Promise<never> => {
		const hasStartupInput = initialMessage !== undefined || initialMessages.length > 0;
		if (!hasStartupInput && resumeAction === "continue-tail") {
			try {
				await session.continuePersistedHistory();
			} catch (error: unknown) {
				reportStartupFailure(error);
			}
		}

		// When model selector is opened on startup, defer initial message dispatch until after
		// model selection completes (model is now set). If no model remains, treat as user cancellation.
		if (initialMessage !== undefined) {
			// Only dispatch now if a model is selected. Otherwise defer until after model selection.
			if (!session.model && options?.openModelSelectorWithFallback) {
				// Model selector was opened but hasn't completed yet. Defer the message.
				deferredInitialMessage = initialMessage;
				deferredInitialImages = initialImages;
				deferredInitialVideos = options?.initialVideos;
				deferredInitialAudios = options?.initialAudios;
			} else {
				try {
					maybeGenerateStartupTitle(initialMessage, initialImages);
					await session.prompt(initialMessage, {
						images: initialImages,
						...(options?.initialVideos ? { videoReferences: options.initialVideos } : {}),
						...(options?.initialAudios ? { audioAttachments: options.initialAudios } : {}),
					});
				} catch (error: unknown) {
					reportStartupFailure(error, initialMessage, initialImages);
				}
			}
		}

		// Process positional startup prompts, deferring non-recovery messages when model selector is open.
		// Recovery commands like /login and /model must execute immediately to allow user recovery.
		const isRecoveryCommand = (text: string): boolean => {
			const parsed = parseSlashCommand(text);
			return parsed?.name === "login" || parsed?.name === "model" || parsed?.name === "models";
		};

		for (const message of initialMessages) {
			try {
				let text = message;
				const isRecovery = isRecoveryCommand(text);

				const slashResult = await executeBuiltinSlashCommand(text, {
					ctx: mode,
					handleBackgroundCommand: () => mode.handleBackgroundCommand(),
				});
				// If command was handled (returned true), we're done with this message
				if (slashResult === true) continue;

				// Recovery commands must be executed immediately, even with model selector open.
				// Non-recovery messages are deferred if model selector is open and no model is selected.
				if (!session.model && options?.openModelSelectorWithFallback && !isRecovery) {
					if (typeof slashResult === "string") text = slashResult;
					deferredInitialMessages.push(text);
				} else {
					// Model is available, selector is not open, or this is a recovery command: execute immediately
					if (typeof slashResult === "string") text = slashResult;
					maybeGenerateStartupTitle(text);
					await session.prompt(text);
				}
			} catch (error: unknown) {
				const errorMessage = operatorErrorMessage(error);
				mode.showError(errorMessage);
			}
		}

		while (true) {
			// If we have deferred startup messages but no model yet, wait for model selection to complete
			// before accepting user input. This ensures the model selector completes and sets session.model
			// before we call getUserInput().
			if ((deferredInitialMessage !== undefined || deferredInitialMessages.length > 0) && !session.model) {
				// Wait for model to be set (with a reasonable polling interval to avoid busy-waiting)
				const { promise, resolve } = Promise.withResolvers<void>();
				const checkInterval = setInterval(() => {
					if (session.model) {
						clearInterval(checkInterval);
						resolve();
					}
				}, 50); // Check every 50ms
				// Safety timeout: if model is not set after 10 seconds, proceed anyway
				setTimeout(() => {
					clearInterval(checkInterval);
					resolve();
				}, 10000);
				await promise;
			}

			// Send deferred initial message if model is now selected (after model selector completes)
			if (deferredInitialMessage !== undefined && session.model) {
				const messageToSend = deferredInitialMessage;
				const imagesToSend = deferredInitialImages;
				const videosToSend = deferredInitialVideos;
				const audiosToSend = deferredInitialAudios;
				deferredInitialMessage = undefined;
				deferredInitialImages = undefined;
				deferredInitialVideos = undefined;
				deferredInitialAudios = undefined;
				try {
					maybeGenerateStartupTitle(messageToSend, imagesToSend);
					await session.prompt(messageToSend, {
						images: imagesToSend,
						...(videosToSend ? { videoReferences: videosToSend } : {}),
						...(audiosToSend ? { audioAttachments: audiosToSend } : {}),
					});
				} catch (error: unknown) {
					const errorMessage = operatorErrorMessage(error);
					mode.showError(errorMessage);
				}
			}

			// Send deferred positional startup prompts if model is now selected
			while (deferredInitialMessages.length > 0 && session.model) {
				const message = deferredInitialMessages.shift()!;
				try {
					let text = message;
					const slashResult = await executeBuiltinSlashCommand(text, {
						ctx: mode,
						handleBackgroundCommand: () => mode.handleBackgroundCommand(),
					});
					if (slashResult === true) continue;
					if (typeof slashResult === "string") text = slashResult;
					maybeGenerateStartupTitle(text);
					await session.prompt(text);
				} catch (error: unknown) {
					const errorMessage = operatorErrorMessage(error);
					mode.showError(errorMessage);
				}
			}

			const input = await mode.getUserInput();
			await submitInteractiveInput(mode, session, input);
		}
	};

	const inputLoop = runStartupInputAndPromptLoop();
	if (!deferredModelProfileFailure) {
		await inputLoop;
		return;
	}
	try {
		await Promise.race([inputLoop, deferredModelProfileFailure]);
	} catch (error) {
		if (!(error instanceof DeferredModelProfileStartupError)) throw error;
		// Drain any remaining deferred startup prompts before shutdown,
		// so user messages are properly dispatched even when model profile fails.
		// This ensures prompts are processed in order before the error is re-thrown.
		while (deferredInitialMessages.length > 0 && session.model) {
			const message = deferredInitialMessages.shift()!;
			try {
				let text = message;
				const slashResult = await executeBuiltinSlashCommand(text, {
					ctx: mode,
					handleBackgroundCommand: () => mode.handleBackgroundCommand(),
				});
				if (slashResult === true) continue;
				if (typeof slashResult === "string") text = slashResult;
				maybeGenerateStartupTitle(text);
				await session.prompt(text);
			} catch (promptError: unknown) {
				const errorMessage = operatorErrorMessage(promptError);
				mode.showError(errorMessage);
			}
		}
		try {
			await mode.shutdown();
		} finally {
			mode.stop();
		}
		await inputLoop.catch(() => {});
		throw error.profileError;
	}
}

async function promptForkSession(session: SessionInfo): Promise<boolean> {
	if (!process.stdin.isTTY) {
		return false;
	}
	const message = `Session found in different project: ${session.cwd}. Fork into current directory? [y/N] `;
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		const answer = (await rl.question(message)).trim().toLowerCase();
		return answer === "y" || answer === "yes";
	} finally {
		rl.close();
	}
}

export async function getChangelogForDisplay(parsed: Args): Promise<string | undefined> {
	if (parsed.continue || parsed.resume) {
		return undefined;
	}

	const entries = getDisplayChangelogEntries();
	if (entries.length === 0) {
		return undefined;
	}

	const lastVersion = settings.get("lastChangelogVersion");
	if (!lastVersion) {
		if (settings.canWriteDurableConfig()) {
			settings.set("lastChangelogVersion", VERSION);
			await flushChangelogVersion();
		}
		return getInstalledVersionChangelogEntry(entries, VERSION)?.content;
	}

	if (lastVersion !== VERSION) {
		const newEntries = getNewEntries(entries, lastVersion);
		if (settings.canWriteDurableConfig()) {
			settings.set("lastChangelogVersion", VERSION);
			await flushChangelogVersion();
		}
		if (newEntries.length > 0) {
			return newEntries.map(e => e.content).join("\n\n");
		}
	}

	return getInstalledVersionChangelogEntry(entries, VERSION)?.content;
}

async function flushChangelogVersion(): Promise<void> {
	try {
		await settings.flush();
	} catch (error: unknown) {
		logger.warn("Failed to persist lastChangelogVersion", { error });
	}
}

/**
 * How a launch reports that `--continue` or `autoResume` started fresh because the session it would
 * continue is held: `-p --continue` refuses instead, unless `interactive`.
 */
export interface SessionStartupNotices {
	readonly interactive: boolean;
	readonly notice: (message: string) => void;
	/**
	 * Only for a launch that can show the TUI (a TTY): under enforce, `--resume` of a session another
	 * process holds asks here whether to fork it (design §3.1); without it the open refuses.
	 */
	readonly held?: {
		readonly choose: (error: SessionHeldError, options: HeldSessionWarningOptions) => Promise<HeldSessionChoice>;
		readonly forked: (message: string) => void;
		/** The warning is waiting for a launched session host to publish before it shows. */
		readonly waiting?: () => void;
	};
}

/** What the held-session warning at launch resolved to, when it did not cancel. */
type HeldStartupResolution =
	| { readonly kind: "forked"; readonly manager: SessionManager }
	| { readonly kind: "continued"; readonly admission: SessionOwnerClaim | undefined };

const STDERR_STARTUP_NOTICES: SessionStartupNotices = {
	interactive: false,
	notice: message => process.stderr.write(`${message}\n`),
};

export async function createSessionManager(
	parsed: Args,
	cwd: string,
	activeSettings: Settings = settings,
	surface: SessionOwnerSurface = sessionOwnerSurface(),
	startup: SessionStartupNotices = STDERR_STARTUP_NOTICES,
	loadSettingsForScope: typeof Settings.loadForScope = Settings.loadForScope,
	options?: { spawnProvenance?: SpawnRelationV1 },
): Promise<SessionManager | undefined> {
	// `gjc acp` never builds an agent here: its sessions run in broker-launched hosts, or in the
	// process that owns them. A persisting manager would open, and claim, a session it never uses.
	if (parsed.mode === "acp") return SessionManager.inMemory(cwd);
	// Read once, from the settings this launch uses, for whichever factory runs below.
	const ownership = { surface, mode: sessionOwnershipModeFor(activeSettings.getGlobal("session.ownership.mode")) };
	const migrationPolicy = activeSettings.get("session.directoryMigration") === "disabled" ? "disabled" : "copy-retain";
	const sessionMemoryMode = activeSettings.get("sessionMemory.mode");
	const sessionDestination = () =>
		parsed.sessionDir
			? SessionManager.explicitDestination(parsed.sessionDir)
			: SessionManager.managedDestination(cwd, activeSettings.getAgentDir());
	if (parsed.resume === true) {
		return undefined;
	}
	if (parsed.fork) {
		if (parsed.noSession) {
			throw new Error("--fork requires session persistence");
		}
		const forkSource = parsed.fork;
		if (forkSource.includes("/") || forkSource.includes("\\") || forkSource.endsWith(".jsonl")) {
			// Inspect the source read-only: opening it would create a missing path
			// as an ordinary transcript before the scope check could reject it.
			const sourceScope = SessionManager.inspectTranscriptScope(path.resolve(forkSource));
			if (!sourceScope || sourceScope.confined !== (parsed.confine === true)) {
				throw new SessionNotFoundError(forkSource);
			}
			if (parsed.confine === true) {
				const rootRefusal = confinedForkRootRefusal(sourceScope, cwd);
				if (rootRefusal) throw new ConfinedResumeRootError(rootRefusal);
			}
			return await SessionManager.forkFrom(
				forkSource,
				cwd,
				sessionDestination(),
				undefined,
				migrationPolicy,
				sessionMemoryMode,
				ownership,
				{ confined: parsed.confine === true },
			);
		}
		const match = await resolveResumableSession(
			forkSource,
			cwd,
			parsed.sessionDir,
			undefined,
			parsed.sessionDir ? undefined : activeSettings.getAgentDir(),
			parsed.confine === true,
		);
		if (!match) {
			throw new SessionNotFoundError(forkSource);
		}
		if (parsed.confine === true) {
			const sourceScope = SessionManager.inspectTranscriptScope(match.session.path);
			if (!sourceScope?.confined) throw new SessionNotFoundError(forkSource);
			const rootRefusal = confinedForkRootRefusal(sourceScope, cwd);
			if (rootRefusal) throw new ConfinedResumeRootError(rootRefusal);
		}
		return await SessionManager.forkFrom(
			match.session.path,
			cwd,
			sessionDestination(),
			undefined,
			migrationPolicy,
			sessionMemoryMode,
			ownership,
			{ confined: parsed.confine === true },
		);
	}

	if (parsed.noSession) {
		const ephemeral = SessionManager.inMemory();
		if (parsed.confine) ephemeral.confineToCwd();
		return ephemeral;
	}
	if (typeof parsed.resume === "string") {
		const sessionArg = parsed.resume;
		// Under enforce, a session another process holds is never opened: the launch warns and offers
		// Fork, which copies it here and also answers the different-folder question below (design §1
		// row 1). A race past this probe still meets the open's own refusal.
		// `undefined`, with nothing awaited, outside enforce or without a terminal to ask on.
		// Continue here (design §13 L1) closes a broker-launched holder and resolves to the claim
		// that covers the open below, released once the open has claimed or failed.
		const forkIfHeld = (
			sourcePath: string,
			continueHere: boolean,
		): Promise<HeldStartupResolution | undefined> | undefined => {
			const held = startup.held;
			const probe = held && SessionManager.probeHeldTranscript(sourcePath, ownership);
			return held && probe ? forkWhenHeld(sourcePath, held, probe, continueHere) : undefined;
		};
		const forkWhenHeld = async (
			sourcePath: string,
			held: NonNullable<SessionStartupNotices["held"]>,
			probe: Promise<SessionHeldError | undefined>,
			continueHere: boolean,
		): Promise<HeldStartupResolution | undefined> => {
			const probed = await probe;
			if (!probed) return undefined;
			// A held transcript of the other scope is not this launch's session; offering to fork it
			// would bypass the same-flag resume contract the open below enforces.
			const sourceScope = SessionManager.inspectTranscriptScope(sourcePath);
			if (!sourceScope || sourceScope.confined !== (parsed.confine === true))
				throw new SessionNotFoundError(sessionArg);
			const agentDir = activeSettings.getAgentDir();
			const check = continueHere
				? await checkSessionHandover(probed, agentDir, { onWaiting: held.waiting })
				: { error: probed, target: undefined };
			// The holder let go while the warning waited: open the session as unheld.
			const refusal = check.error;
			if (!refusal) return undefined;
			const handover = check.target;
			let note: string | undefined;
			for (;;) {
				const choice = await held.choose(refusal, { continueHere: handover !== undefined, note });
				switch (choice) {
					case "fork":
						break;
					case "continue": {
						if (!handover) continue;
						const outcome = await handOverSession(refusal, agentDir, resolveSessionOwnership(ownership));
						if (outcome.kind === "closed") return { kind: "continued", admission: outcome.claim };
						note = outcome.message;
						continue;
					}
					case "cancel":
						throw new SessionResumeCancelledError();
					default: {
						const unknown: never = choice;
						throw new Error(`Unknown held-session choice: ${String(unknown)}`);
					}
				}
				break;
			}
			const forked = await SessionManager.forkFrom(
				sourcePath,
				cwd,
				sessionDestination(),
				undefined,
				migrationPolicy,
				sessionMemoryMode,
				ownership,
				{ confined: parsed.confine === true },
			);
			held.forked(sessionHeldForkedNotice(refusal));
			return { kind: "forked", manager: forked };
		};
		const openAfterHandover = async (
			held: HeldStartupResolution | undefined,
			open: () => Promise<SessionManager>,
		): Promise<SessionManager> => {
			try {
				return await open();
			} finally {
				if (held?.kind === "continued") held.admission?.release();
			}
		};
		if (isSessionPathArgument(sessionArg)) {
			// Read-only root check before fork or open: opening hydrates and may sanitize and persist
			// the transcript, which a wrong-root confined resume must never do.
			if (parsed.confine === true) {
				const rootRefusal = confinedResumeRootRefusal(path.resolve(sessionArg), cwd);
				if (rootRefusal) throw new ConfinedResumeRootError(rootRefusal);
			}
			const forking = forkIfHeld(sessionArg, true);
			const held = forking && (await forking);
			if (held?.kind === "forked") return held.manager;
			const destination = parsed.sessionDir
				? SessionManager.explicitDestination(parsed.sessionDir)
				: SessionManager.explicitDestination(path.dirname(sessionArg));
			return await openAfterHandover(held, async () => {
				// Read-only header check first: opening hydrates and may sanitize and persist
				// the transcript, which a rejected opposite-scope resume must never do.
				const headerScope = SessionManager.inspectTranscriptScope(sessionArg);
				if (headerScope && headerScope.confined !== (parsed.confine === true))
					throw new SessionNotFoundError(sessionArg);
				const opened = await SessionManager.open(
					sessionArg,
					destination,
					undefined,
					migrationPolicy,
					sessionMemoryMode,
					ownership,
					parsed.confine === true ? "resume" : "none",
					undefined,
					parsed.confine === true ? cwd : undefined,
				);
				if (opened.isFilesystemConfined() !== (parsed.confine === true)) {
					await opened.close();
					throw new SessionNotFoundError(sessionArg);
				}
				return opened;
			});
		}
		const match = await resolveResumableSession(
			sessionArg,
			cwd,
			parsed.sessionDir,
			undefined,
			parsed.sessionDir ? undefined : activeSettings.getAgentDir(),
			parsed.confine === true,
		);
		if (!match) {
			throw new SessionNotFoundError(sessionArg);
		}
		// A confined session resumes only in its own root, and is never forked into another: refused
		// from its header before the open below hydrates, sanitizes, or forks the transcript.
		const rootRefusal = parsed.confine === true ? confinedResumeRootRefusal(match.session.path, cwd) : undefined;
		if (rootRefusal) throw new ConfinedResumeRootError(rootRefusal);
		// A session from another folder is only ever forked here, so the held warning offers Fork
		// (which answers this question too), not Continue here.
		const otherFolder =
			match.scope === "global" &&
			normalizePathForComparison(cwd) !== normalizePathForComparison(match.session.cwd || cwd);
		const forking = forkIfHeld(match.session.path, !otherFolder);
		const held = forking && (await forking);
		if (held?.kind === "forked") return held.manager;
		return await openAfterHandover(held, async () => {
			if (otherFolder) {
				const shouldFork = await promptForkSession(match.session);
				if (!shouldFork) {
					throw new SessionForkDeclinedError(sessionArg, match.session.cwd);
				}
				return await SessionManager.forkFrom(
					match.session.path,
					cwd,
					sessionDestination(),
					undefined,
					migrationPolicy,
					sessionMemoryMode,
					ownership,
					{ confined: parsed.confine === true },
				);
			}
			const opened = await SessionManager.open(
				match.session.path,
				sessionDestination(),
				undefined,
				migrationPolicy,
				sessionMemoryMode,
				ownership,
				parsed.confine === true ? "resume" : "none",
				undefined,
				parsed.confine === true ? cwd : undefined,
			);
			if (opened.isFilesystemConfined() !== (parsed.confine === true)) {
				await opened.close();
				throw new SessionNotFoundError(sessionArg);
			}
			return opened;
		});
	}
	// Enforce ends `continueRecent`'s search at a held session it would continue (design §1 row 4):
	// gjc then starts fresh with a notice, except `-p --continue`, which asked for that session and
	// refuses (row 10).
	// A confined session continues only in its own root, never in a legacy auto-chdir workspace.
	const legacyResumeCwds =
		parsed.sessionDir || parsed.confine ? [] : await resolveLegacyAutoChdirResumeCwds(os.homedir(), cwd);
	const resolveLegacyScopePolicy = async (candidateCwd: string) => {
		const scopedSettings = await loadSettingsForScope({
			cwd: candidateCwd,
			agentDir: activeSettings.getAgentDir(),
		});
		try {
			return {
				migrationPolicy:
					scopedSettings.get("session.directoryMigration") === "disabled"
						? ("disabled" as const)
						: ("copy-retain" as const),
				sessionMemoryMode: scopedSettings.get("sessionMemory.mode"),
			};
		} finally {
			await scopedSettings.close?.();
		}
	};
	const continueOrStartFresh = async (refuseWhenHeld: boolean): Promise<SessionManager> => {
		try {
			return await SessionManager.continueRecent(
				cwd,
				sessionDestination(),
				undefined,
				migrationPolicy,
				sessionMemoryMode,
				ownership,
				activeSettings.getAgentDir(),
				parsed.confine === true,
				legacyResumeCwds,
				resolveLegacyScopePolicy,
			);
		} catch (error) {
			if (!(error instanceof SessionHeldError) || refuseWhenHeld) throw error;
			startup.notice(heldContinueNotice(error));
			return SessionManager.create(cwd, sessionDestination(), undefined, ownership, parsed.confine === true);
		}
	};
	if (parsed.continue) return await continueOrStartFresh(!startup.interactive);
	// --resume without value is handled separately (needs picker UI)
	// If --session-dir provided without --continue/--resume, create new session there
	if (parsed.sessionDir) {
		return SessionManager.create(
			cwd,
			SessionManager.explicitDestination(parsed.sessionDir),
			undefined,
			ownership,
			parsed.confine === true,
		);
	}
	// A lifecycle `/session_create` child must start a FRESH session that adopts
	// the pre-allocated id (GJC_SESSION_ID), never auto-resume existing history in
	// the target cwd — otherwise the daemon/tmux id and the session header id
	// diverge and close/resume-by-create-id break. Resume children are launched
	// with `--resume <id>` (handled above) and carry no GJC_LIFECYCLE_REQUEST_ID.
	// A confined launch creates its fresh manager here, confined (it adopts the same
	// id): the session factory's fallback would create an ordinary one.
	if (
		process.env.GJC_LIFECYCLE_REQUEST_ID &&
		/^[A-Za-z0-9._-]{1,128}$/.test(process.env.GJC_SESSION_ID?.trim() ?? "")
	) {
		return parsed.confine === true
			? SessionManager.create(cwd, sessionDestination(), undefined, ownership, true)
			: undefined;
	}
	// Auto-resume: behave like --continue if the setting is enabled and a prior
	// session exists. When a prior session is resumed, mark parsed.continue so
	// buildSessionOptions restores the session's model/thinking instead of
	// overriding them with CLI defaults.
	if (activeSettings.get("autoResume")) {
		// The user did not ask to continue, so even `-p` starts fresh, with the notice on stderr (D7).
		const manager = await continueOrStartFresh(false);
		if (manager.hasHistoryEntries()) {
			parsed.continue = true;
		}
		return manager;
	}
	return SessionManager.create(
		cwd,
		SessionManager.managedDestination(cwd, activeSettings.getAgentDir()),
		undefined,
		ownership,
		parsed.confine === true,
		options,
	);
}

export async function maybeAutoChdir(parsed: Pick<Args, "allowHome" | "cwd" | "confine">): Promise<void> {
	// A confined session is rooted where it is launched; it is never moved elsewhere.
	if (parsed.allowHome || parsed.cwd || parsed.confine) {
		return;
	}

	const home = os.homedir();
	if (!home) {
		return;
	}

	const cwd = normalizePathForComparison(getProjectDir());
	if (cwd !== normalizePathForComparison(home)) {
		return;
	}

	const attempted: string[] = [];
	for (;;) {
		const workspace = await resolveAutoChdirWorkspace(home, attempted);
		if (!workspace) return;
		if (normalizePathForComparison(workspace) === cwd) return;
		try {
			setProjectDir(workspace);
			return;
		} catch {
			// The workspace disappeared or became unenterable after selection; try the next safe candidate.
			attempted.push(workspace);
		}
	}
}

/** {@link resolvePromptInput} for a launch argument: a file that may not be read ends the launch with its reason. */
async function resolvePromptArgument(input: string | undefined, description: string): Promise<string | undefined> {
	try {
		return await resolvePromptInput(input, description);
	} catch (error) {
		process.stderr.write(`${chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`)}\n`);
		process.exit(1);
	}
}

async function buildSessionOptions(
	parsed: Args,
	scopedModels: ScopedModel[],
	sessionManager: SessionManager | undefined,
	modelRegistry: ModelRegistry,
	activeSettings: Settings,
): Promise<{ options: CreateAgentSessionOptions }> {
	const options: CreateAgentSessionOptions = {
		cwd: parsed.cwd ?? getProjectDir(),
		allowPersistedChildren: parsed.allowPersistedChildren === true,
	};
	if (parsed.mcpConfig !== undefined) {
		options.mcpConfigPath = parsed.mcpConfig;
		// The exact-file reader rejects linked paths with a generic warning (#8140);
		// name the link here, where the path is the operator's own argument. ACP
		// rejects the option itself, so link advice could not help there.
		const symlink = parsed.mode === "acp" ? undefined : await findExactMCPConfigPathSymlink(parsed.mcpConfig);
		if (symlink) {
			process.stderr.write(`${chalk.yellow(`Warning: ${formatExactMCPConfigSymlinkWarning(symlink)}`)}\n`);
		}
	}
	if (parsed.noMcp === true) options.enableMcpAutoload = false;

	const systemPromptSource = parsed.systemPrompt;
	const resolvedSystemPrompt = await resolvePromptArgument(systemPromptSource, "system prompt");
	const appendPromptSource = parsed.appendSystemPrompt ?? (await discoverAppendSystemPromptFile());
	const resolvedAppendPrompt = await resolvePromptArgument(appendPromptSource, "append system prompt");

	if (sessionManager) {
		options.sessionManager = sessionManager;
	}
	if (parsed.confine === true) {
		options.confineNetwork = parsed.confineNetwork ?? "none";
	}
	if (parsed.providerSessionId) {
		options.providerSessionId = parsed.providerSessionId;
	}

	// Model from CLI
	// - supports --provider <name> --model <pattern>
	// - supports --model <provider>/<pattern>
	const modelMatchPreferences = {
		usageOrder: activeSettings.getStorage()?.getModelUsageOrder(),
	};
	if (parsed.model) {
		const resolved = resolveCliModel({
			cliProvider: parsed.provider,
			cliModel: parsed.model,
			modelRegistry,
			preferences: modelMatchPreferences,
		});
		if (resolved.warning) {
			process.stderr.write(`${chalk.yellow(`Warning: ${resolved.warning}`)}\n`);
		}
		if (resolved.error) {
			if (!parsed.provider && !parsed.model.includes(":")) {
				// Model not found in built-in registry — defer resolution to after extensions load
				// (extensions may register additional providers/models via registerProvider)
				options.modelPattern = parsed.model;
			} else {
				process.stderr.write(`${chalk.red(resolved.error)}\n`);
				process.exit(1);
			}
		} else if (resolved.model) {
			options.model = resolved.model;
			activeSettings.overrideModelRoles({
				default: resolved.selector ?? `${resolved.model.provider}/${resolved.model.id}`,
			});
			if (!parsed.thinking && resolved.thinkingLevel) {
				options.thinkingLevel = resolved.thinkingLevel;
			}
		}
	} else if (scopedModels.length > 0 && !parsed.continue && !parsed.resume) {
		const remembered = activeSettings.getModelRole("default");
		if (remembered) {
			const rememberedSpec = resolveModelRoleValue(
				remembered,
				scopedModels.map(scopedModel => scopedModel.model),
				{
					settings: activeSettings,
					matchPreferences: modelMatchPreferences,
					modelRegistry,
				},
			);
			const rememberedResolvedModel = rememberedSpec.model;
			const rememberedModel = rememberedResolvedModel
				? scopedModels.find(
						scopedModel =>
							scopedModel.model.provider === rememberedResolvedModel.provider &&
							scopedModel.model.id === rememberedResolvedModel.id,
					)
				: scopedModels.find(
						scopedModel => scopedModel.model.id.toLowerCase() === selectorHead(remembered)?.toLowerCase(),
					);
			if (rememberedModel) {
				options.model = rememberedModel.model;
				// Apply explicit thinking level from remembered role value
				if (!parsed.thinking && rememberedSpec.explicitThinkingLevel && rememberedSpec.thinkingLevel) {
					options.thinkingLevel = rememberedSpec.thinkingLevel;
				}
			}
		}
		if (!options.model) options.model = scopedModels[0].model;
	}

	// Thinking level
	if (parsed.thinking) {
		options.thinkingLevel = parsed.thinking;
	} else if (
		scopedModels.length > 0 &&
		scopedModels[0].explicitThinkingLevel === true &&
		!parsed.continue &&
		!parsed.resume
	) {
		options.thinkingLevel = scopedModels[0].thinkingLevel;
	}

	// Scoped models for Alt+N cycling - fill in default thinking levels when not explicit
	if (scopedModels.length > 0) {
		const defaultThinkingLevel = activeSettings.get("defaultThinkingLevel");
		options.scopedModels = scopedModels.map(scopedModel => ({
			model: scopedModel.model,
			thinkingLevel: scopedModel.explicitThinkingLevel
				? (scopedModel.thinkingLevel ?? defaultThinkingLevel)
				: defaultThinkingLevel,
			explicitThinkingLevel: scopedModel.explicitThinkingLevel,
		}));
	}

	// API key from CLI - set in authStorage
	// (handled by caller before createAgentSession)

	// System prompt
	if (resolvedSystemPrompt && resolvedAppendPrompt) {
		options.systemPrompt = defaultPrompt => [resolvedSystemPrompt, resolvedAppendPrompt, ...defaultPrompt.slice(1)];
	} else if (resolvedSystemPrompt) {
		options.systemPrompt = defaultPrompt => [resolvedSystemPrompt, ...defaultPrompt.slice(1)];
	} else if (resolvedAppendPrompt) {
		options.systemPrompt = defaultPrompt => [...defaultPrompt, resolvedAppendPrompt];
	}

	// Tools
	if (parsed.noTools) {
		options.toolNames = parsed.tools && parsed.tools.length > 0 ? parsed.tools : [];
	} else if (parsed.tools) {
		options.toolNames = parsed.tools;
	}

	if (parsed.noLsp) {
		options.enableLsp = false;
	}

	// Rules
	if (parsed.noRules) {
		options.rules = [];
	}

	// Session startup discovers extension modules from the canonical locations, so
	// these stay at their defaults. `--extension` / `--no-extensions` are retired
	// ACP-only launch flags and deliberately do not feed the local startup path.
	options.disableExtensionDiscovery = false;
	options.additionalExtensionPaths = [];

	return { options };
}

type RunPrintMode = (session: AgentSession, options: PrintModeOptions) => Promise<void>;

export interface RunRootCommandDependencies {
	createAgentSession?: typeof createAgentSession;
	createSessionManager?: typeof createSessionManager;
	registerDirectSession?: typeof registerDirectSession;
	discoverAuthStorage?: typeof discoverAuthStorage;
	resolveStartupAuthConfig?: typeof resolveStartupAuthConfig;
	runAcpMode?: (options?: { agentDir?: string }) => Promise<void>;
	settings?: Settings;
	suppressProcessExit?: boolean;
	startupUpdate?: { check: () => Promise<string | undefined> };
	initTheme?: typeof initTheme;
	readPipedInput?: typeof readPipedInput;
	stdinIsTTY?: boolean;
	runStartupCredentialAutoImportIfNeeded?: typeof runStartupCredentialAutoImportIfNeeded;
	getChangelogForDisplay?: typeof getChangelogForDisplay;
	createInteractiveMode?: CreateInteractiveMode;
	runPrintMode?: RunPrintMode;
	quit?: (code: number) => Promise<void>;
	isResumePickerTerminal?: ResumePickerTerminalCheck;
	listForResumePickerReadOnly?: ListForResumePickerReadOnly;
	listManagedForResumePickerReadOnly?: ListManagedForResumePickerReadOnly;
	resolveManagedAgentDirForScope?: ResolveManagedAgentDirForScope;
	selectResumeSession?: SelectResumeSession;
	openExistingSessionStrict?: OpenExistingSessionStrict;
	initializeSettings?: typeof Settings.init;
	loadSettingsForScope?: typeof Settings.loadForScope;
}

type DirectSessionManager = Pick<SessionManager, "getCwd" | "getSessionFile" | "getSessionId"> & {
	isFilesystemConfined?: () => boolean;
};

/**
 * Direct CLI liveness is meaningful only for sessions with a durable transcript.
 * An in-memory manager has no artifacts for GC to fence and must not touch the
 * shared SDK session-index lock.
 */
export function directSessionRegistrationId(
	sessionManager: DirectSessionManager | undefined,
	lifecycleRequestId: string | undefined,
): string | undefined {
	if (lifecycleRequestId || sessionManager?.getSessionFile() === undefined) return undefined;
	return sessionManager.getSessionId();
}

interface DirectSessionRegistrationDependencies {
	createIndex?: (agentDir: string) => SessionIndex;
	processIncarnation?: typeof processIncarnation;
	registerPostmortem?: typeof postmortem.register;
	masterRole?: { ownerSessionId: string; attestationEpoch: string };
}

/**
 * Handle for a direct CLI session's broker-index registration.
 *
 * A direct session registers once at startup, but `/new`, `/resume` and forks
 * replace the manager's session id inside the same process. The index row is
 * keyed on that id, so without a follow-up the successor is never indexed and the
 * predecessor stays live for as long as this pid is alive (the broker keeps
 * heartbeating a live pid). `syncIdentity` moves the registration to whichever
 * id the manager the session has adopted currently reports.
 */
export interface DirectSessionRegistration {
	/**
	 * Register the current manager's session id and release the one it replaced.
	 *
	 * `adoptedManager` rebinds the registration to the manager the session now
	 * owns: a bounded cold-sidecar fork adopts its own forked manager before it
	 * emits `session_switch`, so the wired handler must hand that manager over or
	 * the sync keeps reading the startup manager's predecessor id.
	 */
	syncIdentity(adoptedManager?: DirectSessionManager): Promise<void>;
}

const NOOP_DIRECT_SESSION_REGISTRATION: DirectSessionRegistration = { syncIdentity: async () => {} };

/** Register a durable direct CLI session while leaving ephemeral sessions lock-free. */
export async function registerDirectSession(
	sessionManager: DirectSessionManager | undefined,
	agentDir: string,
	lifecycleRequestId: string | undefined,
	dependencies: DirectSessionRegistrationDependencies = {},
): Promise<DirectSessionRegistration> {
	const initialSessionId = directSessionRegistrationId(sessionManager, lifecycleRequestId);
	if (!initialSessionId || !sessionManager) return NOOP_DIRECT_SESSION_REGISTRATION;
	const sessionIndex = dependencies.createIndex?.(agentDir) ?? new SessionIndex(agentDir);
	const directSessionIncarnation = (dependencies.processIncarnation ?? processIncarnation)(process.pid);
	// The session can adopt a different manager mid-process (bounded cold-sidecar
	// fork), so every read goes through the manager that is current now.
	let activeManager = sessionManager;
	let registeredLocator: SessionLocatorV2 | undefined;
	let registeredSessionId: string | undefined;
	// Predecessors whose `host_unregistered` append has not succeeded yet. Once the
	// successor is registered the old id is no longer `registeredSessionId`, so a
	// release that failed here would otherwise be lost and keep the predecessor live
	// in the index for the rest of the process. An entry is dropped as soon as its id
	// is current again: replaying it would retire a session this process reactivated.
	const pendingPredecessorReleases: Array<{ sessionId: string; locator: SessionLocatorV2 | undefined }> = [];
	const forgetPendingRelease = (sessionId: string): void => {
		for (let index = pendingPredecessorReleases.length - 1; index >= 0; index--) {
			if (pendingPredecessorReleases[index]?.sessionId === sessionId) pendingPredecessorReleases.splice(index, 1);
		}
	};

	const register = async (sessionId: string): Promise<void> => {
		const locator = await resolveSessionLocator(activeManager.getCwd(), agentDir);
		const hostStorageModule = hostStorageModuleForSessionManager(activeManager);
		const hostStorageIdentity = establishHostStorageIdentityForSessionManager(activeManager);
		try {
			await sessionIndex.append({
				type: "host_registered",
				sessionId,
				locator,
				endpointGeneration: 0,
				pid: process.pid,
				...(activeManager.isFilesystemConfined?.() === true ? { filesystemScope: "cwd" as const } : {}),
				...(hostStorageModule === undefined ? {} : { hostStorageModule }),
				...(hostStorageIdentity === undefined ? {} : { hostStorageIdentity }),
				...(directSessionIncarnation ? { processIncarnation: directSessionIncarnation } : {}),
				...(dependencies.masterRole && directSessionIncarnation
					? {
							masterRole: {
								version: 2 as const,
								ownerSessionId: dependencies.masterRole.ownerSessionId,
								launchPid: process.pid,
								launchProcessIncarnation: directSessionIncarnation,
								role: "master" as const,
								attestationEpoch: dependencies.masterRole.attestationEpoch,
							},
						}
					: {}),
			});
		} catch (error) {
			// A lock-release refusal after the row is durable is a real startup failure:
			// the next process would observe a registered session whose lock generation
			// this process can no longer prove. Surface it instead of adopting the row.
			if (error instanceof Error && /^Failed to release file lock:/u.test(error.message)) throw error;
			// `SessionIndex.append` can reject after its row is already durable (awaited
			// post-append maintenance), so a rejection does not prove the registration is
			// missing. Adopt the id when this process already owns a live row for it, so a
			// later switch still releases it; otherwise the switch keeps failing and the
			// previous identity stays registered.
			if (!isRegisteredLive(sessionId)) throw error;
			logger.warn("Direct session registration append failed after its row was durable", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
		// This id is current again: any queued release for it is stale.
		forgetPendingRelease(sessionId);
		registeredLocator = locator;
		registeredSessionId = sessionId;
	};
	const isRegisteredLive = (sessionId: string): boolean => {
		try {
			return sessionIndex
				.listSessions()
				.sessions.some(row => row.sessionId === sessionId && row.pid === process.pid && row.live === true);
		} catch {
			return false;
		}
	};
	const unregister = async (sessionId: string, locator: SessionLocatorV2 | undefined): Promise<void> => {
		if (!locator) return;
		await sessionIndex.append({
			type: "host_unregistered",
			sessionId,
			locator,
			endpointGeneration: 0,
			pid: process.pid,
		});
	};

	/**
	 * Release queued predecessors in order. A failed append keeps its entry, so the
	 * next sync or the teardown handler retries it; the failure itself is a warning
	 * rather than a failed identity switch, matching the best-effort release of the
	 * launch worktree reservation below.
	 */
	const releasePendingPredecessors = async (): Promise<void> => {
		while (pendingPredecessorReleases.length > 0) {
			const predecessor = pendingPredecessorReleases[0]!;
			// Defence in depth for the reactivation order: never retire the id this
			// process currently publishes as its own.
			if (predecessor.sessionId === registeredSessionId) {
				pendingPredecessorReleases.shift();
				continue;
			}
			try {
				await unregister(predecessor.sessionId, predecessor.locator);
			} catch (error) {
				logger.warn("Failed to release a superseded session registration", {
					error: error instanceof Error ? error.message : String(error),
				});
				return;
			}
			pendingPredecessorReleases.shift();
		}
	};

	/**
	 * Register `sessionId`, retrying a bounded number of times so a transient
	 * index-lock loss self-heals instead of leaving the successor unregistered
	 * until the next identity change.
	 */
	const registerWithRetry = async (sessionId: string): Promise<void> => {
		for (let attempt = 1; ; attempt++) {
			try {
				await register(sessionId);
				return;
			} catch (error) {
				// Only lock contention self-heals. A refused release is an identity
				// verdict; retrying it would mask a committed registration whose lock
				// generation no longer matches.
				if (!isTransientSessionIndexLockError(error) || attempt >= DIRECT_SESSION_REGISTRATION_ATTEMPTS)
					throw error;
				await Bun.sleep(50 * attempt);
			}
		}
	};

	/**
	 * Move the registration to the id `activeManager` currently reports.
	 *
	 * A successor append that cannot land after its bounded retries keeps the
	 * predecessor registered and the successor unregistered, so every later call
	 * (any session event, or teardown) retries the successor instead of leaving it
	 * unindexed for the life of the process.
	 */
	const syncToActiveManager = async (): Promise<void> => {
		const currentId = activeManager.getSessionFile() === undefined ? undefined : activeManager.getSessionId();
		// A predecessor left over from a failed release is retried here even when
		// the identity itself did not change.
		if (!currentId || currentId === registeredSessionId) {
			await releasePendingPredecessors();
			return;
		}
		// The predecessor is released under the locator it was registered with, and
		// only after the successor's own append succeeded.
		const predecessorId = registeredSessionId;
		const predecessorLocator = registeredLocator;
		await registerWithRetry(currentId);
		if (predecessorId) {
			pendingPredecessorReleases.push({ sessionId: predecessorId, locator: predecessorLocator });
			await releasePendingPredecessors();
		}
	};

	await register(initialSessionId);
	if (registeredLocator?.worktreeRoot != null) {
		try {
			await releaseLaunchWorktreeReservationAfterRegistration(agentDir, registeredLocator.worktreeRoot);
		} catch (error) {
			logger.warn("Failed to release launch worktree reservation after host registration", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	// Teardown registers the id the session is on now — a post-switch append that
	// failed would otherwise leave the active transcript unindexed — then releases
	// everything this process still holds.
	(dependencies.registerPostmortem ?? postmortem.register)("direct-session-index", async _reason => {
		try {
			await syncToActiveManager();
		} catch (error) {
			logger.warn("Failed to register the active direct session during teardown", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
		if (registeredSessionId) await unregister(registeredSessionId, registeredLocator);
		await releasePendingPredecessors();
	});

	let syncing: Promise<void> = Promise.resolve();
	return {
		syncIdentity: adoptedManager => {
			// Serialized: a rapid /new /new must register in order and never interleave.
			const run = syncing.then(async () => {
				// An ephemeral manager owns nothing the index could fence, so the tracked
				// manager survives an adoption that has no durable transcript.
				if (adoptedManager?.getSessionFile() !== undefined) activeManager = adoptedManager;
				await syncToActiveManager();
			});
			syncing = run.catch(() => {});
			return run;
		},
	};
}

function directSessionIndexLockFailureMessage(error: unknown, agentDir: string): string | undefined {
	if (error instanceof FileLockStagingCleanupError) {
		return (
			"Session index lock staging cleanup failed; acquisition stopped instead of retrying with another staging directory.\n" +
			`Lock: ${error.lockPath}\nStaging: ${error.stagingPath}\nCode: ${error.code ?? "unknown"}\n${error.message}`
		);
	}
	if (error instanceof FileLockAcquireError) {
		const code = error.publicationFailureCode ?? error.code;
		if (error.publicationFailureCode === "sharing_violation" || error.holderIsLive)
			return (
				"Session index is busy (validated lock-publication contention). Retry in a few seconds.\n" +
				`Lock: ${error.lockPath}\nCode: ${code}\n${error.message}`
			);
		const cloudSyncHint =
			error.publicationFailureCode === "access_denied" && !error.holderIsLive
				? `${FILE_LOCK_CLOUD_SYNC_HINT}\n`
				: "";
		return (
			`${cloudSyncHint}Session index lock acquisition failed; no session was registered.\n` +
			`Lock: ${error.lockPath}\nCode: ${code}\nHolder: ${error.holder}`
		);
	}
	if (!(error instanceof Error) || !/^Failed to publish file lock:/u.test(error.message)) return undefined;
	const code =
		(error as NodeJS.ErrnoException).code ??
		error.message.match(/^Failed to publish file lock: ([a-z0-9_]+)/u)?.[1] ??
		"unknown";
	const lockPath = path.join(agentDir, "sdk", "sessions", "index.jsonl.lock");
	return `Session index lock publication failed; no session was registered.\nLock: ${lockPath}\nCode: ${code}\n${error.message}`;
}

/**
 * Apply the `--no-pty` / `--no-title` terminal-control flags to the environment.
 *
 * Sets the canonical `GJC_*` name (so an explicit flag wins over a user-set
 * `GJC_*` value under the GJC-first resolver — CLI authority) and the legacy
 * `PI_*` name for backward compatibility. `--acp` mode implies `--no-title`.
 */
export function applyTerminalControlFlagsToEnv(
	parsed: Pick<Args, "noPty" | "noTitle" | "mode">,
	env: NodeJS.ProcessEnv = Bun.env,
): void {
	if (parsed.noPty) {
		env.GJC_NO_PTY = "1";
		env.PI_NO_PTY = "1";
	}
	if (parsed.noTitle || parsed.mode === "acp") {
		env.GJC_NO_TITLE = "1";
		env.PI_NO_TITLE = "1";
	}
}

/**
 * Whether a live environment value must be treated as supplied by the project dotenv.
 *
 * A static project declaration matches when the live value is that declaration,
 * including surrounding whitespace. A dynamic declaration is ambiguous with Bun's
 * preload, so any live value matches. A shell export is kept when the project
 * declaration is absent or is a different static string.
 */
export {
	CONFINE_PROJECT_ENV_INCOMPLETE_ERROR,
	dropProjectSuppliedDotenvEnv,
	dropProjectSuppliedHerdrBinPath,
	isProjectSuppliedEnvValue,
	rejectProjectHerdrBinPath,
};

export const CONFINE_DOTENV_AUTOLOAD_ERROR =
	"--confine refused: Bun loaded this directory's .env files before gjc started, because gjc was run without --no-env-file. Bun passes those values to every process gjc starts without an explicit environment, and a confined model can write them. Start gjc through its installed command or the prebuilt binary, which do not load .env files, or omit --confine.";

/**
 * Clear the root's dotenv values out of this process before a confined launch, or say
 * why that cannot be done. The root is model-writable, so its dotenv must not configure
 * the unsandboxed host. Deleting a value from `process.env` does not reach Bun's own
 * startup environment, which every `Bun.spawn` without an explicit `env` still passes
 * on, so a launch in which Bun itself loaded dotenv values is refused instead.
 *
 * The CLI withholds these values when its own argv has `--confine`, leaving nothing to
 * clear. Clearing is for a caller that runs a confined launch inside another process.
 */
export function confineProjectEnvRefusal(
	env: NodeJS.ProcessEnv,
	snapshot: ProjectEnvSnapshot,
	autoloaded = bunDotenvAutoloadRan(),
): string | undefined {
	const declaresAny = snapshot.incomplete || Object.keys(snapshot.values).length > 0 || snapshot.dynamic.size > 0;
	if (autoloaded && declaresAny) return CONFINE_DOTENV_AUTOLOAD_ERROR;
	// Nothing was installed, so a value equal to a project declaration is the operator's own.
	if (projectDotenvWithheld && !autoloaded) return undefined;
	if (!dropProjectSuppliedDotenvEnv(env, snapshot)) return CONFINE_PROJECT_ENV_INCOMPLETE_ERROR;
	return undefined;
}

/** Why this process's environment or the user's configuration rules out a confined launch, or `undefined`. */
export function confineLaunchEnvRefusal(): string | undefined {
	return (
		confineProjectEnvRefusal(process.env, startupProjectEnvSnapshot()) ??
		confinedHostEnvironmentRefusal(process.cwd()) ??
		confinedUserConfigRefusal(process.cwd())
	);
}

export async function runRootCommand(
	parsed: Args,
	rawArgs: string[],
	deps: RunRootCommandDependencies = {},
): Promise<void> {
	dropProjectSuppliedHerdrBinPath(process.env);
	dropProjectSuppliedSessionOwnershipOverride(process.env, startupProjectEnvSnapshot());
	const parsedArgs = parsed;
	assertMasterLaunchArgs(parsedArgs);
	// Refuse before any session exists: without the macOS sandbox every confined shell and
	// walk would fail (and on Windows every confined file tool). Checked first, so such a
	// system is not told to drop --worktree for a mode it cannot run at all.
	if (parsedArgs.confine && !(isConfinementSupported() && sandboxExecAvailable())) {
		process.stderr.write(`${CONFINE_UNSUPPORTED_PLATFORM_ERROR}\n`);
		if (!deps.suppressProcessExit) process.exitCode = 1;
		return;
	}
	if (parsedArgs.confine && parsedArgs.mode === "acp") {
		process.stderr.write(`${CONFINE_ACP_ERROR}\n`);
		if (!deps.suppressProcessExit) process.exitCode = 1;
		return;
	}
	if (parsedArgs.confine && parsedArgs.export) {
		process.stderr.write(`${CONFINE_EXPORT_ERROR}\n`);
		if (!deps.suppressProcessExit) process.exitCode = 1;
		return;
	}
	if (parsedArgs.confine && parseLaunchWorktreeMode(rawArgs).mode.enabled) {
		process.stderr.write(`${CONFINE_WORKTREE_ERROR}\n`);
		if (!deps.suppressProcessExit) process.exitCode = 1;
		return;
	}
	const confineEnvRefusal = parsedArgs.confine ? confineLaunchEnvRefusal() : undefined;
	if (confineEnvRefusal) {
		process.stderr.write(`${confineEnvRefusal}\n`);
		if (!deps.suppressProcessExit) process.exitCode = 1;
		return;
	}
	// The launch directory is the root: a confined session resumes only in its own root,
	// checked again once the session is open. Checked here as well because opening a
	// session already writes beneath its directory, and a transcript named by path says
	// which root it belongs to in a header the model may have written.
	const launchSessionDir = parsedArgs.sessionDir ? path.resolve(process.cwd(), parsedArgs.sessionDir) : undefined;
	const launchMcpConfig = parsedArgs.mcpConfig ? path.resolve(process.cwd(), parsedArgs.mcpConfig) : undefined;
	const launchResumePath =
		typeof parsedArgs.resume === "string" && isSessionPathArgument(parsedArgs.resume)
			? path.resolve(process.cwd(), parsedArgs.resume)
			: undefined;
	const earlyStorageRefusal = parsedArgs.confine
		? (confinedRootRefusal(process.cwd()) ??
			confineSourceWorkerRefusal(process.cwd()) ??
			confineStorageLaunchRefusal(
				{ getCwd: () => process.cwd(), getSessionFile: () => launchResumePath },
				getAgentDir(),
				launchSessionDir,
				launchMcpConfig,
			) ??
			(launchResumePath ? confinedResumeRootRefusal(launchResumePath, process.cwd()) : undefined))
		: undefined;
	if (earlyStorageRefusal) {
		process.stderr.write(`${earlyStorageRefusal}\n`);
		if (!deps.suppressProcessExit) process.exitCode = 1;
		return;
	}
	// Pinned before the first model refresh or configured command, which must not run in the root.
	if (parsedArgs.confine) WorkspaceConfinement.forRoot(process.cwd());

	let initialThemeInitialized = false;
	let autoChdirApplied = false;
	let bareResumeSessionManager: SessionManager | undefined;
	let bareResumeAction: "continue-tail" | "open-idle" | undefined;
	let bareResumeForkedNotice: string | undefined;
	let bareResumeCleanupFailed = false;

	if (isBareResume(parsedArgs)) {
		if (hasBareResumeConflict(parsedArgs)) {
			process.stderr.write(`${BARE_RESUME_CONFLICT_ERROR}\n`);
			if (!deps.suppressProcessExit) process.exitCode = 1;
			return;
		}
		if (!isNormalLocalInteractiveRoute(parsedArgs) || !(deps.isResumePickerTerminal ?? hasResumePickerTerminal)()) {
			process.stderr.write(`${BARE_RESUME_INTERACTIVE_ERROR}\n`);
			if (!deps.suppressProcessExit) process.exitCode = 1;
			return;
		}

		logger.startTiming();
		await logger.time("initTheme:initial", deps.initTheme ?? initTheme);
		initialThemeInitialized = true;

		await logger.time("maybeAutoChdir", maybeAutoChdir, parsedArgs);
		autoChdirApplied = true;
		const resumeCwd = getProjectDir();
		const legacyResumeCwds =
			parsedArgs.sessionDir || parsedArgs.confine
				? []
				: await resolveLegacyAutoChdirResumeCwds(os.homedir(), resumeCwd);
		const managedAgentDir = parsedArgs.sessionDir
			? undefined
			: (deps.resolveManagedAgentDirForScope ?? resolveManagedAgentDirForScope)(resumeCwd);
		const confinedLaunch = parsedArgs.confine === true;
		const listedSessions = parsedArgs.sessionDir
			? await (deps.listForResumePickerReadOnly ?? SessionManager.listForResumePickerReadOnly)(
					resumeCwd,
					parsedArgs.sessionDir,
				)
			: await (deps.listManagedForResumePickerReadOnly ?? SessionManager.listManagedForResumePickerReadOnly)(
					resumeCwd,
					managedAgentDir,
					undefined,
					legacyResumeCwds,
				);
		// Picker-only visibility rule (#8028): the inventory above stays complete.
		const sessions = await excludeMetadataOnlySessions(
			listedSessions.filter(
				session =>
					sessionMatchesConfinement(session, confinedLaunch) &&
					(!confinedLaunch || recordsConfinedRoot(session, resumeCwd)),
			),
		);
		if (sessions.length === 0) {
			process.stdout.write(`${chalk.dim("No sessions found")}\n`);
			return;
		}
		// Under enforce, rows other processes hold are marked, and choosing one warns (design §1 row 2).
		// The mode comes from the operator's config: picker consent comes before the scoped settings load.
		const heldOwnership = resolveSessionOwnership({ surface: "terminal" });
		const heldProbe = probeHeldSessions(
			heldOwnership,
			sessions.map(session => session.id),
		);
		const handoverAgentDir = deps.settings?.getAgentDir() ?? getAgentDir();
		const held = heldProbe && {
			sessions: await heldProbe,
			check: async (session: SessionInfo, wait?: SessionHandoverWaitOptions): Promise<HeldSession | undefined> => {
				const probed = await SessionManager.probeHeldTranscript(session.path, heldOwnership);
				if (!probed) return undefined;
				// `error` is `undefined` when the holder let go while the warning waited: resume as unheld.
				const { error, target } = await checkSessionHandover(probed, handoverAgentDir, wait);
				if (!error) return undefined;
				if (!target) return { error };
				return { error, handOver: () => handOverSession(error, handoverAgentDir, heldOwnership) };
			},
		};
		const selection = deps.selectResumeSession
			? await deps.selectResumeSession(sessions)
			: await selectSession(sessions, parsedArgs.sessionDir, held);
		if (selection.kind === "cancelled") {
			return;
		}
		// Continue here's claim (design §13 L1) covers the open below until the open's own claim lands.
		const handoverAdmission = selection.kind === "selected" ? selection.admission : undefined;
		const selectedSession =
			selection.kind === "selected"
				? sessions.find(session => path.resolve(session.path) === path.resolve(selection.path))
				: undefined;
		const selectedLegacyCwd =
			selection.kind === "selected" &&
			selectedSession?.cwd &&
			legacyResumeCwds.some(
				legacy => normalizePathForComparison(legacy) === normalizePathForComparison(selectedSession.cwd!),
			)
				? selectedSession.cwd
				: undefined;
		// A confined launch opens only a session of its own root, with its own scope: never a
		// legacy auto-chdir workspace's.
		const destinationCwd =
			parsedArgs.confine === true || selection.kind === "fork" ? resumeCwd : (selectedLegacyCwd ?? resumeCwd);
		if (parsedArgs.confine === true) {
			const rootRefusal = confinedResumeRootRefusal(selection.path, resumeCwd);
			if (rootRefusal) {
				handoverAdmission?.release();
				process.stderr.write(
					`${operatorFacingSessionOpenMessage(new ConfinedResumeRootError(rootRefusal)) ?? BARE_RESUME_OPEN_ERROR}\n`,
				);
				if (!deps.suppressProcessExit) process.exitCode = 1;
				return;
			}
		}
		// Released in the `finally` below once loaded; a failed load must release it here. A confined
		// root is model-writable, so its project settings layer must not configure the host.
		const scopedSettings = await (deps.loadSettingsForScope ?? Settings.loadForScope)(
			parsedArgs.confine ? { cwd: resumeCwd, projectSettings: false } : { cwd: destinationCwd },
		).catch((error: unknown) => {
			handoverAdmission?.release();
			throw error;
		});
		try {
			const resumeMigrationPolicy =
				scopedSettings.get("session.directoryMigration") === "disabled" ? "disabled" : "copy-retain";
			let opened: StrictSessionOpenResult;
			const destination = parsedArgs.sessionDir
				? SessionManager.explicitDestination(parsedArgs.sessionDir)
				: SessionManager.managedDestination(destinationCwd, scopedSettings.getAgentDir());
			// Opened before Settings.init, so the mode comes from the scoped settings.
			const ownership = {
				surface: "terminal" as const,
				mode: sessionOwnershipModeFor(scopedSettings.getGlobal("session.ownership.mode")),
			};
			try {
				// Fork from the held-session warning: the copy opens idle; the held source is read in place.
				opened =
					selection.kind === "fork"
						? {
								kind: "opened",
								// A confined launch's copy is confined to its root, as the scope check below requires.
								manager: await SessionManager.forkFrom(
									selection.path,
									resumeCwd,
									destination,
									undefined,
									resumeMigrationPolicy,
									undefined,
									ownership,
									{ confined: confinedLaunch },
								),
							}
						: await (deps.openExistingSessionStrict ?? SessionManager.openExistingStrict)(
								selection.identity,
								destination,
								undefined,
								resumeMigrationPolicy,
								undefined,
								ownership,
								confinedLaunch ? resumeCwd : undefined,
							);
			} catch (error) {
				const fork = sessionHeldForkSourceFor(parsedArgs, resumeCwd);
				process.stderr.write(`${operatorFacingSessionOpenMessage(error, { fork }) ?? BARE_RESUME_OPEN_ERROR}\n`);
				if (!deps.suppressProcessExit) process.exitCode = 1;
				return;
			}
			if (opened.kind === "error") {
				process.stderr.write(`${operatorFacingSessionOpenMessage(opened.reason) ?? BARE_RESUME_OPEN_ERROR}\n`);
				if (!deps.suppressProcessExit) process.exitCode = 1;
				return;
			}
			bareResumeSessionManager = opened.manager;
			bareResumeAction = selection.kind === "fork" ? "open-idle" : selection.action;
			if (selection.kind === "fork") bareResumeForkedNotice = sessionHeldForkedNotice(selection.error);
		} catch (error) {
			process.stderr.write(`${operatorFacingSessionOpenMessage(error) ?? BARE_RESUME_OPEN_ERROR}\n`);
			if (!deps.suppressProcessExit) process.exitCode = 1;
			return;
		} finally {
			handoverAdmission?.release();
			try {
				await scopedSettings.close?.();
			} catch (error) {
				await bareResumeSessionManager?.close().catch(() => undefined);
				bareResumeSessionManager = undefined;
				bareResumeCleanupFailed = true;
				logger.warn("Resume settings cleanup failed; discarded opened session manager", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		if (bareResumeCleanupFailed) {
			if (!deps.suppressProcessExit) process.exitCode = 1;
			return;
		}
	}

	if (!initialThemeInitialized) {
		logger.startTiming();
		// Initialize theme early with defaults (CLI commands need symbols).
		// It is re-initialized with user preferences later.
		await logger.time("initTheme:initial", deps.initTheme ?? initTheme);
	}

	if (!autoChdirApplied) {
		await logger.time("maybeAutoChdir", maybeAutoChdir, parsedArgs);
	}

	const notifs: (InteractiveModeNotify | null)[] = [];
	if (bareResumeForkedNotice) notifs.push({ kind: "info", message: bareResumeForkedNotice });

	// Keep store authority and persistent pin intent in the same startup snapshot.
	// Injected discoverers own their auth unless they also supply a config resolver.
	const agentDir = deps.settings?.getAgentDir() ?? getAgentDir();
	const resolveAuthConfig =
		deps.resolveStartupAuthConfig ?? (deps.discoverAuthStorage ? undefined : resolveStartupAuthConfig);
	const startupAuthConfig = await resolveAuthConfig?.(agentDir);
	let authStorage: Awaited<ReturnType<typeof discoverAuthStorage>>;
	try {
		authStorage = await logger.time("discoverModels", () =>
			(deps.discoverAuthStorage ?? discoverAuthStorage)(agentDir, startupAuthConfig),
		);
	} catch (error) {
		// An unwritable home or agent dir is an operator problem, not a crash (#8074).
		if (!(error instanceof ConfigDirectoryError)) throw error;
		process.stderr.write(`${error.operatorMessage}\n`);
		if (!deps.suppressProcessExit) process.exitCode = 1;
		return;
	}
	const modelRegistry = new ModelRegistry(authStorage, path.join(agentDir, "models.yml"));

	if (parsedArgs.version) {
		process.stdout.write(`${VERSION}\n`);
		process.exit(0);
	}

	if (parsedArgs.listModels !== undefined) {
		await modelRegistry.refresh("online-if-uncached");
		const searchPattern = typeof parsedArgs.listModels === "string" ? parsedArgs.listModels : undefined;
		const { runListModelsCommand } = await import("./cli/list-models");
		await runListModelsCommand({
			modelRegistry,
			cwd: getProjectDir(),
			extensionFactories: [
				{
					factory: getBundledGrokBuildExtensionFactory(),
					name: BUNDLED_GROK_BUILD_EXTENSION_ID,
					provideCodingAgentModule: false,
				},
			],
			settingsExtensions: [],
			disabledExtensionIds: [],
			disableExtensionDiscovery: true,
			searchPattern,
		});
		process.exit(0);
	}

	if (parsedArgs.export) {
		let result: string;
		try {
			const { exportFromFile } = await import("./export/html");
			const outputPath = parsedArgs.messages.length > 0 ? parsedArgs.messages[0] : undefined;
			result = await exportFromFile(parsedArgs.export, outputPath);
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : "Failed to export session";
			process.stderr.write(`${chalk.red(`Error: ${message}`)}\n`);
			process.exit(1);
		}
		process.stdout.write(`Exported to: ${result}\n`);
		process.exit(0);
	}

	const cwd = getProjectDir();
	// A confined root is model-writable, so its project settings layer must not configure the host.
	let settingsInstance =
		deps.settings ??
		(await logger.time(
			"settings:init",
			deps.initializeSettings ?? Settings.init,
			parsedArgs.confine ? { cwd, projectSettings: false } : { cwd },
		));
	if (parsedArgs.mode === "acp") {
		applyAcpDefaultSettingOverrides(settingsInstance);
	}
	modelRegistry.applyConfiguredModelBindings(settingsInstance);
	applyTerminalControlFlagsToEnv(parsedArgs);
	const hasPreparedInput = parsedArgs.messages.length > 0 || parsedArgs.fileArgs.length > 0;
	const { pipedInput, fileText, fileImages, fileVideos, fileAudios } = await logger.time(
		"prepareInitialMessage",
		async () => {
			const pipedInput =
				parsedArgs.mode === "acp"
					? undefined
					: deps.readPipedInput
						? await deps.readPipedInput()
						: hasPreparedInput
							? await readPipedInputIfReady()
							: await readPipedInput();
			if (parsedArgs.fileArgs.length === 0) {
				return {
					pipedInput,
					fileText: undefined,
					fileImages: undefined,
					fileVideos: undefined,
					fileAudios: undefined,
				};
			}
			const processed = await processFileArguments(parsedArgs.fileArgs, {
				autoResizeImages: settingsInstance.get("images.autoResize"),
			});
			return {
				pipedInput,
				fileText: processed.text,
				fileImages: processed.images,
				fileVideos: processed.videos,
				fileAudios: processed.audios,
			};
		},
	);
	const { initialMessage, initialImages, initialVideos, initialAudios } = buildInitialMessage({
		parsed: parsedArgs,
		fileText,
		fileImages,
		fileVideos,
		fileAudios,
		stdinContent: pipedInput,
	});
	const disposition = resolveLaunchDisposition({
		stdinIsTTY: deps.stdinIsTTY ?? process.stdin.isTTY,
		pipedInput,
		hasPreparedInput,
		print: Boolean(parsedArgs.print),
		mode: parsedArgs.mode,
	});
	// Master admission runs unconditionally and BEFORE any session state is
	// opened or created. Nesting it under nonInteractiveError skipped it for a
	// non-TTY launch carrying prepared input, which resolves to autoPrint with no
	// error, so `--master <prompt>` proceeded as an ordinary auto-print run.
	try {
		assertMasterLaunchDisposition({
			master: parsedArgs.master,
			isInteractive: disposition.isInteractive,
			autoPrint: disposition.autoPrint,
			nonInteractiveError: disposition.nonInteractiveError,
		});
	} catch (error) {
		process.stderr.write(`${chalk.red(error instanceof Error ? error.message : "Invalid master launch")}\n`);
		if (!deps.suppressProcessExit) process.exitCode = 1;
		return;
	}
	if (disposition.nonInteractiveError) {
		process.stderr.write(`${chalk.red(disposition.nonInteractiveError)}\n`);
		process.exit(1);
	}
	const autoPrint = disposition.autoPrint;
	const startupUpdateRoute = classifyStartupUpdateRoute(parsedArgs, autoPrint);
	const startupUpdate = new StartupUpdateOrchestrator(
		startupUpdateRoute,
		() => settingsInstance.get("startup.checkUpdate"),
		deps.startupUpdate?.check ??
			(() => checkForNewVersion(VERSION, resolveMachineLocalUpdateChannel(settingsInstance))),
	);
	const isInteractive = disposition.isInteractive;
	const mode = parsedArgs.mode || "text";
	if (mode !== "acp") setSessionOwnerSurface(isInteractive ? "terminal" : "print");
	// One-shot print runs (`gjc -p`, auto-print) never display provider usage, so
	// credential selection must not probe usage endpoints from every short-lived
	// process; it reuses reports that long-lived hosts already cached (#5939).
	if (!isInteractive && mode !== "acp") authStorage.setUsageProbeMode("cache-only");

	// Initialize discovery system with settings for provider persistence
	logger.time("initializeWithSettings", initializeWithSettings, settingsInstance);
	// A prior updater may have been interrupted after retiring notification
	// daemons but before recovering them from the installed runtime.
	await recoverPendingNotificationDaemonRetirement(settingsInstance);
	const strandedRecoveryWarning = await strandedNotificationRecoveryWarning();
	if (strandedRecoveryWarning) {
		if (isInteractive) notifs.push({ kind: "warn", message: strandedRecoveryWarning });
		else process.stderr.write(`${chalk.yellow(`Warning: ${strandedRecoveryWarning}`)}\n`);
	}

	// Plan mode switches to the `plan` model role; --plan / GJC_PLAN_MODEL override it
	// for this run only (ephemeral, not persisted).
	const planModelOverride = resolvePlanModelOverride(parsedArgs);
	if (planModelOverride) settingsInstance.overrideModelRoles({ plan: planModelOverride });
	// Apply --clipboard-transport / --clipboard-ssh-host as ephemeral runtime
	// overrides (CLI > persisted config > "auto" default). Not persisted.
	if (parsedArgs.clipboardTransport) {
		settingsInstance.override("clipboard.transport", parsedArgs.clipboardTransport);
	}
	if (parsedArgs.clipboardSshHost) {
		settingsInstance.override("clipboard.sshHost", parsedArgs.clipboardSshHost);
	}
	if (parsedArgs.clipboardTransport === "ssh" && !settingsInstance.get("clipboard.sshHost")) {
		process.stderr.write(
			`${chalk.red("Error: --clipboard-transport ssh requires --clipboard-ssh-host <alias> (or clipboard.sshHost in config)")}\n`,
		);
		process.exit(1);
	}

	await logger.time(
		"initTheme:final",
		deps.initTheme ?? initTheme,
		isInteractive && settingsInstance.get("theme.watchFiles"),
		settingsInstance.get("symbolPreset"),
		settingsInstance.get("colorBlindMode"),
		settingsInstance.get("theme.dark"),
		settingsInstance.get("theme.light"),
		settingsInstance.get("syntaxHighlighting.enabled"),
	);

	const credentialAutoImportNotice = isInteractive
		? await logger.time(
				"credentialAutoImport",
				deps.runStartupCredentialAutoImportIfNeeded ?? runStartupCredentialAutoImportIfNeeded,
				{
					authStorage,
					modelRegistry,
					agentDir: settingsInstance.getAgentDir(),
				},
			)
		: undefined;

	if (parsedArgs.apiKey && parsedArgs.credential) {
		process.stderr.write(`${chalk.red("--api-key and --credential cannot be used together")}\n`);
		process.exit(1);
	}
	if (parsedArgs.credential && parsedArgs.preferCredential) {
		process.stderr.write(`${chalk.red("--credential and --prefer-credential cannot be used together")}\n`);
		process.exit(1);
	}
	if (parsedArgs.apiKey && parsedArgs.preferCredential) {
		process.stderr.write(`${chalk.red("--api-key and --prefer-credential cannot be used together")}\n`);
		process.exit(1);
	}

	let credentialSelector: CliCredentialSelector | undefined;
	let preferredCredentialSelector: CliCredentialSelector | undefined;
	try {
		credentialSelector = parsedArgs.credential ? parseCliCredentialSelector(parsedArgs.credential) : undefined;
		preferredCredentialSelector = parsedArgs.preferCredential
			? parseCliCredentialSelector(parsedArgs.preferCredential)
			: undefined;
		if (preferredCredentialSelector) {
			const provider =
				preferredCredentialSelector.provider ??
				authStorage.resolveRuntimePreferredCredentialSelectorProvider(preferredCredentialSelector.selector);
			authStorage.setRuntimePreferredCredentialSelector(provider, preferredCredentialSelector.selector);
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		process.stderr.write(`${chalk.red(message)}\n`);
		process.exit(1);
	}

	const hasRootStartupProfile = Boolean(settingsInstance.get("modelProfile.default") || parsedArgs.mpreset);
	const startupModelSelectors = resolveStartupModelRefreshSelectors(
		{
			model: parsedArgs.model,
			provider: parsedArgs.provider,
			credential: parsedArgs.credential,
			continue: parsedArgs.continue,
			resume: parsedArgs.resume,
			hasStartupProfile: hasRootStartupProfile,
		},
		settingsInstance,
	);
	const explicitStartupModelSelector = parsedArgs.model
		? typeof startupModelSelectors === "string"
			? startupModelSelectors
			: parsedArgs.model
		: undefined;
	if (parsedArgs.apiKey && explicitStartupModelSelector) {
		const parsedModel = parseModelString(explicitStartupModelSelector);
		if (parsedModel) authStorage.setRuntimeApiKey(parsedModel.provider, parsedArgs.apiKey);
	}
	await logger.time(
		"refreshStartupModelProviders",
		refreshMissingQualifiedModelProviders,
		startupModelSelectors,
		modelRegistry,
	);

	let scopedModels: ScopedModel[] = [];
	const modelPatterns = parsedArgs.models ?? settingsInstance.get("enabledModels");
	const modelMatchPreferences = {
		usageOrder: settingsInstance.getStorage()?.getModelUsageOrder(),
	};
	if (modelPatterns && modelPatterns.length > 0) {
		scopedModels = await logger.time(
			"resolveModelScope",
			resolveModelScope,
			modelPatterns,
			modelRegistry,
			modelMatchPreferences,
		);
	}

	// Create session manager based on CLI flags. A bare resume was strictly opened
	// before startup discovery, so it never reaches create-or-open behavior here.
	let sessionManager: SessionManager | undefined = bareResumeSessionManager;
	if (!sessionManager) {
		try {
			sessionManager = await logger.time(
				"createSessionManager",
				deps.createSessionManager ?? createSessionManager,
				parsedArgs,
				cwd,
				settingsInstance,
				sessionOwnerSurface(),
				isInteractive
					? {
							interactive: true,
							notice: message => notifs.push({ kind: "warn", message }),
							...(hasResumePickerTerminal()
								? {
										held: {
											choose: promptHeldSession,
											forked: (message: string) => notifs.push({ kind: "info", message }),
											// Before the TUI starts: a line on the terminal, above the warning.
											waiting: () => process.stderr.write(`${SESSION_HOST_WAITING_MESSAGE}\n`),
										},
									}
								: {}),
						}
					: STDERR_STARTUP_NOTICES,
				deps.loadSettingsForScope ?? Settings.loadForScope,
			);
		} catch (error) {
			// Cancel in the held-session warning exits 0, through the same cleanup, printing nothing.
			if (!(error instanceof SessionResumeCancelledError)) {
				const message = operatorFacingSessionOpenMessage(error, {
					print: !isInteractive,
					fork: sessionHeldForkSourceFor(parsedArgs, cwd),
				});
				if (!message) throw error;
				process.stderr.write(`${message}\n`);
				if (!deps.suppressProcessExit) process.exitCode = 1;
			}
			authStorage.close();
			stopThemeWatcher();
			await postmortem.cleanup();
			return;
		}
	}
	// Every route (fresh, continue, resume by id or path, picker, fork) must hand the
	// tools a manager whose persisted scope matches this launch; a mismatch never starts.
	// --confine without a manager fails closed: the session factory would create an ordinary one.
	if (
		sessionManager
			? sessionManager.isFilesystemConfined() !== (parsedArgs.confine === true)
			: parsedArgs.confine === true
	) {
		await sessionManager?.close().catch(() => undefined);
		process.stderr.write(
			`${!sessionManager ? "No confined session was opened, so --confine refused to start." : parsedArgs.confine === true ? "The opened session is not confined; --confine cannot use it." : "The opened session is confined; resume it with --confine."}\n`,
		);
		if (!deps.suppressProcessExit) process.exitCode = 1;
		authStorage.close();
		stopThemeWatcher();
		await postmortem.cleanup();
		return;
	}
	const confineLaunchRefusal = sessionManager?.isFilesystemConfined()
		? (confinedRootRefusal(sessionManager.getCwd()) ??
			confinedRootMismatch(sessionManager.getCwd(), cwd) ??
			confineSourceWorkerRefusal(sessionManager.getCwd()) ??
			(await confineBunConfigRefusal(sessionManager.getCwd())) ??
			confineStorageLaunchRefusal(sessionManager, getAgentDir(), launchSessionDir, launchMcpConfig))
		: undefined;
	if (sessionManager && confineLaunchRefusal) {
		await sessionManager.close().catch(() => undefined);
		process.stderr.write(`${confineLaunchRefusal}\n`);
		if (!deps.suppressProcessExit) process.exitCode = 1;
		authStorage.close();
		stopThemeWatcher();
		await postmortem.cleanup();
		return;
	}

	// Restore the resumed session's working directory so the HUD branch, the
	// project path, and the agent's tools all match where the session was
	// created. A `--worktree` session lives in a linked worktree whose path
	// differs from where `--continue`/`--resume` is invoked, which would
	// otherwise leave the HUD pinned to the main checkout's branch.
	let restoredLegacySessionCwd: string | undefined;
	if (sessionManager && !parsedArgs.cwd) {
		const sessionCwd = sessionManager.getCwd();
		if (sessionCwd && normalizePathForComparison(sessionCwd) !== normalizePathForComparison(getProjectDir())) {
			try {
				if ((await fs.stat(sessionCwd)).isDirectory()) {
					setProjectDir(sessionCwd);
					restoredLegacySessionCwd = sessionCwd;
				}
			} catch {
				// Session cwd no longer exists (e.g. worktree removed); keep current dir.
			}
		}
	}
	// A confined session's settings never take a project layer, so a legacy workspace's does not apply.
	if (restoredLegacySessionCwd && !parsedArgs.confine && !deps.settings && isSettingsInitialized()) {
		const legacyScopes = await resolveLegacyAutoChdirResumeCwds(os.homedir(), cwd);
		if (
			legacyScopes.some(
				scope => normalizePathForComparison(scope) === normalizePathForComparison(restoredLegacySessionCwd!),
			)
		) {
			settingsInstance = await Settings.switchGlobalToCwd(restoredLegacySessionCwd);
			initializeWithSettings(settingsInstance);
		}
	}
	const masterModeContext =
		parsedArgs.master === true && sessionManager
			? createMasterModeContext(
					parsedArgs.masterScope ?? "repo",
					sessionManager.getSessionId(),
					newMasterAttestationEpoch(),
				)
			: undefined;

	const { options: sessionOptions } = await logger.time(
		"buildSessionOptions",
		buildSessionOptions,
		parsedArgs,
		scopedModels,
		sessionManager,
		modelRegistry,
		settingsInstance,
	);
	// Resolve the token-log dir lazily on the first chat-usage event: a fresh
	// launch's session dir does not exist yet at this point (the SDK creates it),
	// so eager resolution would miss it. Re-resolve when the SessionManager id
	// changes mid-run (fork/new) so root turns keep landing in the SAME
	// `<session>/token-logs` dir the task executor uses for subagent turns.
	let rootTokenLogDir: string | undefined;
	let rootTokenLogSessionId: string | undefined;
	let rootTokenLogResolved = false;
	let rootTokenTurn = 0;
	const baseTelemetry = sessionOptions.telemetry;
	sessionOptions.telemetry = {
		// C3 telemetry split: the default token-log wrapper is usage-only —
		// spans stay off unless an SDK embedder supplied its own telemetry
		// config, which remains authoritative.
		...(baseTelemetry ?? { spans: false }),
		onChatUsage: async event => {
			await baseTelemetry?.onChatUsage?.(event);
			const currentSessionId = sessionManager?.getSessionId();
			if (!rootTokenLogResolved || (currentSessionId && currentSessionId !== rootTokenLogSessionId)) {
				rootTokenLogDir = await resolveTaskTokenLogDir(process.cwd(), sessionManager);
				// Reset the per-session turn counter when the log dir moves to a new
				// session so each session's log starts at turn 1.
				if (rootTokenLogSessionId !== undefined && currentSessionId !== rootTokenLogSessionId) rootTokenTurn = 0;
				rootTokenLogSessionId = currentSessionId;
				rootTokenLogResolved = true;
			}
			if (!rootTokenLogDir) return;
			rootTokenTurn += 1;
			await persistTaskTokenLog(
				taskTokenLogFromUsage(event.usage, {
					subagentId: "root",
					agent: event.agent?.name ?? "main",
					// Monotonic 1-based sequence of persisted usage events for this
					// session (event.stepNumber is 0-based and -1 for oneshot spans).
					turn: rootTokenTurn,
					at: new Date().toISOString(),
					model: event.model,
					cost: event.cost,
				}),
				{ dir: rootTokenLogDir },
			);
		},
	};
	let rootStartupCacheAdmissionAttempted = false;
	sessionOptions.authStorage = authStorage;
	sessionOptions.modelRegistry = modelRegistry;
	sessionOptions.startupAuthConfig = startupAuthConfig;
	sessionOptions.modelRegistryStartupMutation = {
		owner: "cli-root",
		onAttempt: () => {
			rootStartupCacheAdmissionAttempted = true;
		},
	};
	sessionOptions.hasUI = isInteractive;
	sessionOptions.notificationHostModeSupported = isInteractive;
	// Print parents also need a private SDK host endpoint for authenticated
	// parent-owner enrollment; ACP itself is broker-backed and builds no local session.
	sessionOptions.sdkHostModeSupported = isInteractive || mode !== "acp";
	setPrimaryControlSurface(sessionOptions, "cli");
	sessionOptions.settings = settingsInstance;
	sessionOptions.masterModeContext = masterModeContext;
	// Interactive launches paint before MCP connects: the deferred starter runs
	// after first paint and a startup turn barrier keeps the first prompt from
	// racing tool registration. A no-op whenever no MCP servers apply — exact
	// `--mcp-config`, conventional autoload, or plugin bundles (plugins never
	// defer; their connect evidence is published during session creation).
	// ACP/print/SDK sessions connect eagerly and are not carved out here.
	if (isInteractive) {
		// Root TUI sessions may control conventional autoload declarations after first paint.
		// The grant is minted here only; SDK callers of createAgentSession cannot mint one.
		// Exact --mcp-config sessions retain their existing capability path.
		sessionOptions.deferMcpConfigStartup = true;
		if (sessionOptions.mcpConfigPath === undefined && sessionOptions.enableMcpAutoload !== false)
			sessionOptions.sessionMcpControlGrant = issueSessionMcpControlGrant();
	}
	// ACP is not carved out: `gjc acp` is broker-backed and never builds a local
	// session here, and the broker-launched lifecycle child defers memory startup
	// unconditionally (createLifecycleAgentSession) so readiness never waits on
	// the memory pipeline's LLM work.
	const deferMemoryBackendStartup = hasRootStartupProfile && !(parsedArgs.authBootstrap === true && isInteractive);
	sessionOptions.deferMemoryBackendStartup = deferMemoryBackendStartup;

	const acpStartupOptions = mode === "acp" ? resolveAcpStartupOptions(parsedArgs, sessionOptions) : undefined;

	// Handle CLI credential selection and --api-key as runtime overrides (not persisted).
	if (credentialSelector) sessionOptions.credentialSelector = credentialSelector;
	if (preferredCredentialSelector) sessionOptions.preferredCredentialSelector = preferredCredentialSelector;
	if (parsedArgs.apiKey) {
		if (!sessionOptions.model && !sessionOptions.modelPattern) {
			process.stderr.write(
				`${chalk.red("--api-key requires a model to be specified via --model, --provider/--model, or --models")}\n`,
			);
			process.exit(1);
		}
		applyCliRuntimeApiKeyOverride(authStorage, parsedArgs.apiKey, sessionOptions.model);
	}

	if (
		!deps.suppressProcessExit &&
		deps.createAgentSession === undefined &&
		parsedArgs.noSession === true &&
		!parsedArgs.continue &&
		parsedArgs.resume === undefined &&
		parsedArgs.fork === undefined &&
		!isInteractive &&
		mode !== "acp" &&
		!hasRootStartupProfile &&
		!sessionOptions.model &&
		!sessionOptions.modelPattern &&
		modelRegistry.getAvailable().length === 0
	) {
		process.stderr.write(`${chalk.red(`No models available. ${formatModelOnboardingGuidance()}`)}\n`);
		writeWithheldCredentialNotices(modelRegistry);
		process.stderr.write(
			`${chalk.yellow(`\nAdvanced manual config remains available at ${ModelsConfigFile.path()}`)}\n`,
		);
		process.exitCode = 1;
		authStorage.close();
		stopThemeWatcher();
		await postmortem.cleanup();
		return;
	}
	// Register a resumed direct session before constructing the agent: GC holds the
	// same index lock while deleting artifacts, so startup and deletion are fenced.
	// Ephemeral sessions have no durable artifacts or liveness authority to fence.
	// ACP mode never builds an agent on this manager (its sessions run in
	// broker-launched hosts), so registering it would only advertise a session that
	// ACP `session/list` shows and `session/load` cannot open.
	const sessionAgentDir = settingsInstance.getAgentDir();
	let directSessionRegistration: DirectSessionRegistration;
	try {
		directSessionRegistration = await (deps.registerDirectSession ?? registerDirectSession)(
			mode === "acp" ? undefined : sessionManager,
			sessionAgentDir,
			process.env.GJC_LIFECYCLE_REQUEST_ID,
			{
				masterRole: masterModeContext
					? {
							ownerSessionId: masterModeContext.ownerSessionId,
							attestationEpoch: masterModeContext.attestationEpoch,
						}
					: undefined,
			},
		);
	} catch (error) {
		const message = directSessionIndexLockFailureMessage(error, sessionAgentDir);
		if (message === undefined) throw error;
		process.stderr.write(`${message}\n`);
		if (!deps.suppressProcessExit) process.exitCode = 1;
		await sessionManager?.close().catch(closeError => {
			logger.warn("Failed to close session manager after session-index registration failure", {
				error: closeError instanceof Error ? closeError.message : String(closeError),
			});
		});
		authStorage.close();
		stopThemeWatcher();
		await postmortem.cleanup();
		return;
	}
	// /new, /resume and forks replace the manager's session id in this same process.
	// Follow it, or the broker index keeps listing the predecessor as live forever.
	//
	// Extension contexts capture a read-only facade per invocation. Registration
	// needs the live manager itself, including after a bounded cold-sidecar fork.
	let liveSession: AgentSession | undefined;
	sessionOptions.extensions = [
		...(sessionOptions.extensions ?? []),
		pi => {
			const sync = async (): Promise<void> => {
				try {
					await directSessionRegistration.syncIdentity(liveSession?.sessionManager);
				} catch (error) {
					logger.warn("Failed to move direct session registration to the new session id", {
						error: error instanceof Error ? error.message : String(error),
					});
				}
			};
			pi.on("session_switch", sync);
			pi.on("session_branch", sync);
			// A transition whose append failed is retried at the next turn boundary, not
			// only on another identity change.
			pi.on("agent_end", sync);
		},
	];
	if (!parsedArgs.noTools && sessionOptions.extensions.length === 1) {
		if (isInteractive) {
			markInteractiveParent(sessionOptions, authStorage, modelRegistry, sessionOptions.extensions[0]);
		} else if (mode !== "acp") {
			markPrintParent(sessionOptions, authStorage, modelRegistry, sessionOptions.extensions[0]);
		}
	}
	const createAgentSessionImpl = deps.createAgentSession ?? createAgentSession;
	const createSession: CreateSessionForMain = async (options, context): Promise<CreateAgentSessionResult> => {
		const result = await logger.time("createAgentSession", createAgentSessionImpl, options);
		// Kick off background model discovery only after createAgentSession finishes its parallel
		// discovery arms; running these concurrently contends for the event loop and stretches
		// every parallel arm by ~30ms. Startup model profiles do their own foreground refresh
		// before activation so project-scoped defaults can resolve freshly discovered models.
		if (!context?.skipPostCreateModelRefresh && !rootStartupCacheAdmissionAttempted) {
			modelRegistry.refreshInBackground("online-if-uncached", result.session.credentialSessionId);
		}
		return result;
	};

	if (mode === "acp") {
		try {
			await (deps.runAcpMode ?? (await import("./modes/acp")).runAcpMode)({
				agentDir: settingsInstance.getAgentDir(),
				...(acpStartupOptions ? { startupOptions: acpStartupOptions } : {}),
			});
		} finally {
			authStorage.close();
			stopThemeWatcher();
			if (!deps.suppressProcessExit) await postmortem.cleanup();
		}
	} else {
		let createdSession: CreateAgentSessionResult;
		try {
			createdSession = await createSession(sessionOptions, { skipPostCreateModelRefresh: hasRootStartupProfile });
		} catch (error) {
			if (!(error instanceof ModelSettingsLockedError)) throw error;
			process.stderr.write(`${error.message}\n`);
			if (!deps.suppressProcessExit) process.exitCode = 1;
			await sessionManager?.close().catch(closeError => {
				logger.warn("Failed to close session manager after model settings lock startup error", {
					error: closeError instanceof Error ? closeError.message : String(closeError),
				});
			});
			authStorage.close();
			stopThemeWatcher();
			await postmortem.cleanup();
			return;
		}
		const {
			session,
			setToolUIContext,
			modelFallbackMessage,
			lspServers,
			mcpManager,
			startDeferredMcpConfig,
			startDeferredMemoryBackend,
			eventBus,
		} = createdSession;
		liveSession = session;
		applyCliRuntimeApiKeyOverride(authStorage, parsedArgs.apiKey, session.model);
		// Herdr integration: report gjc lifecycle state when running in a herdr TUI
		// pane (`herdr pane report-agent`) or an herdr-core terminal (OSC 7501).
		installHerdrReporter(listener => session.subscribe(listener), {
			background: session.getBackgroundActivity(),
		});
		installHerdrCoreStatusReporter(listener => session.subscribe(listener), { interactive: isInteractive });

		// Exact MCP capability attaches at the root interactive entry point.
		// Granted by creation path, not by call order:
		// only a session this root command built for an interactive run with an
		// explicit --mcp-config gets one. Sessions built through createAgentSession
		// directly, sub-sessions, ACP, and print/text/json runs never reach here.
		if (isInteractive && sessionOptions.mcpConfigPath) {
			attachExactMcpControls(session, {
				grantSource: "root-interactive-exact-config",
				configPath: sessionOptions.mcpConfigPath,
			});
		}

		let startDeferredModelProfiles: DeferredModelProfileStartup | undefined;
		if (!(parsedArgs.authBootstrap === true && isInteractive)) {
			const profileArgs = {
				session,
				settings: settingsInstance,
				modelRegistry,
				parsedArgs,
				startupModel: sessionOptions.model,
				startupThinkingLevel: sessionOptions.thinkingLevel,
				isInteractive,
				hasInteractiveTerminal: hasResumePickerTerminal(),
				initialMessage,
				initialMessages: parsedArgs.messages,
				resumeAction: bareResumeAction,
			};
			if (isInteractive && parsedArgs.mpreset) {
				const ready = Promise.withResolvers<void>();
				session.extendStartupTurnBarrier(ready.promise);
				startDeferredModelProfiles = async () => {
					try {
						const result = await applyDeferredStartupModelProfilesForRoot(profileArgs);
						await startDeferredMemoryBackend?.();
						ready.resolve();
						return result;
					} catch (error) {
						ready.reject(error);
						throw error;
					}
				};
			} else {
				const { recoverableErrors } = await applyStartupModelProfilesForRoot(profileArgs);
				await startDeferredMemoryBackend?.();
				for (const recoverableError of recoverableErrors) {
					notifs.push({ kind: "error", message: recoverableError });
				}
			}
		}

		// Model fallback without a usable model in interactive mode will open the selector,
		// so skip the warn notification. Non-interactive/print/RPC will fail with exit 1.
		const shouldOpenModelSelectorOnStartup = isInteractive && !session.model && modelFallbackMessage;
		if (
			modelFallbackMessage &&
			shouldNotifyModelFallback(parsedArgs.authBootstrap, isInteractive) &&
			!shouldOpenModelSelectorOnStartup
		) {
			notifs.push({ kind: "warn", message: modelFallbackMessage });
		}

		const modelRegistryError = modelRegistry.getError();
		if (modelRegistryError) {
			notifs.push({ kind: "error", message: modelRegistryError.message });
		}
		for (const message of formatWithheldCredentialNotices(modelRegistry.getWithheldStoreCredentialProviders())) {
			notifs.push({ kind: "warn", message });
		}
		if (credentialAutoImportNotice) {
			notifs.push({ kind: "info", message: credentialAutoImportNotice });
		}

		if (isInteractive && !session.model && !modelFallbackMessage) {
			notifs.push({
				kind: "info",
				message: `No usable model is configured yet. ${formatModelOnboardingGuidance()}`,
			});
		}

		applyExtensionFlagValues(session, rawArgs);

		if (!isInteractive && !session.model) {
			process.stderr.write(
				`${chalk.red(modelFallbackMessage ?? `No models available. ${formatModelOnboardingGuidance()}`)}\n`,
			);
			writeWithheldCredentialNotices(modelRegistry);
			process.stderr.write(
				`${chalk.yellow(`\nAdvanced manual config remains available at ${ModelsConfigFile.path()}`)}\n`,
			);
			await session.dispose();
			stopThemeWatcher();
			await postmortem.quit(1);
			process.exit(1);
		}

		if (isInteractive) {
			const timingEnv = $pickenv("GJC_TIMING", "PI_TIMING");
			const exitForTiming = timingEnv === "x";
			let changelogMarkdown: string | undefined;
			try {
				startupUpdate.startBeforeInteractiveInitialization();
				changelogMarkdown = await logger.time(
					"main:getChangelogForDisplay",
					deps.getChangelogForDisplay ?? getChangelogForDisplay,
					parsedArgs,
				);

				const scopedModelsForDisplay = sessionOptions.scopedModels ?? scopedModels;
				if (scopedModelsForDisplay.length > 0) {
					const modelList = scopedModelsForDisplay
						.map(scopedModel => {
							const thinkingStr = !scopedModel.thinkingLevel ? `:${scopedModel.thinkingLevel}` : "";
							return `${scopedModel.model.id}${thinkingStr}`;
						})
						.join(", ");
					process.stdout.write(`${chalk.dim(`Model scope: ${modelList} ${chalk.gray("(Alt+N to cycle)")}`)}\n`);
				}

				if (timingEnv && !exitForTiming) {
					logger.printTimings();
				}

				if (!exitForTiming) {
					logger.endTiming();
					await runInteractiveMode(
						session,
						VERSION,
						changelogMarkdown,
						notifs,
						startupUpdate,
						parsedArgs.messages,
						setToolUIContext,
						lspServers,
						mcpManager,
						eventBus,
						initialMessage,
						initialImages,
						deps.createInteractiveMode,
						bareResumeAction,
						startDeferredMcpConfig,
						startDeferredModelProfiles,
						{
							openModelSelectorWithFallback: shouldOpenModelSelectorOnStartup ? modelFallbackMessage : undefined,
							initialVideos,
							initialAudios,
						},
					);
				}
			} catch (error) {
				try {
					await session.dispose();
				} catch {
					logger.warn("Failed to dispose session after interactive error");
				}
				if (error !== null && typeof error === "object" && "code" in error && error.code === "cancelled") {
					return;
				}
				throw error;
			}

			if (exitForTiming) {
				// GJC_TIMING=x measures through the first transcript paint, so the
				// cold-start number includes interactive init and time-to-first-render.
				// The probe's deliverable is the timing report: a mode boot or teardown
				// failure is logged, but session disposal still precedes the exit (the
				// contract under startup-update-contract) and the report still prints.
				// This block sits outside the try/catch so the mock-throwing exit in
				// tests cannot unwind into a second disposal.
				try {
					await runInteractiveMode(
						session,
						VERSION,
						changelogMarkdown,
						notifs,
						startupUpdate,
						parsedArgs.messages,
						setToolUIContext,
						lspServers,
						mcpManager,
						eventBus,
						initialMessage,
						initialImages,
						deps.createInteractiveMode,
						bareResumeAction,
						startDeferredMcpConfig,
						startDeferredModelProfiles,
						{
							stopAfterFirstPaint: true,
							openModelSelectorWithFallback: shouldOpenModelSelectorOnStartup ? modelFallbackMessage : undefined,
							initialVideos,
						},
					);
				} catch (error) {
					logger.warn("Timing probe interactive boot failed", { error: String(error) });
					logger.printTimings();
				}
				await session.dispose();
				process.exit(0);
			}
		} else {
			const runPrint = deps.runPrintMode ?? (await import("./modes/print-mode")).runPrintMode;
			try {
				await runPrint(session, {
					mode,
					messages: parsedArgs.messages,
					initialMessage,
					initialImages,
					initialVideos,
					initialAudios,
					suppressProcessExit: deps.suppressProcessExit,
				});
				if ($pickenv("GJC_TIMING", "PI_TIMING")) {
					logger.printTimings();
				}
			} finally {
				stopThemeWatcher();
				authStorage.close();
				if (!deps.suppressProcessExit) await postmortem.cleanup();
			}
			if (!deps.suppressProcessExit) {
				await (deps.quit ?? postmortem.quit)(typeof process.exitCode === "number" ? process.exitCode : 0);
			}
		}
	}
}

export async function main(args: string[]): Promise<void> {
	if (args.length === 1 && args[0] === TMUX_OWNER_ISOLATION_ARG) {
		const { runTmuxOwnerIsolationCliFromStdin } = await import("./gjc-runtime/tmux-owner-isolation-cli");
		await runTmuxOwnerIsolationCliFromStdin();
		return;
	}
	if (args[0] === MANAGED_OWNER_SUPERVISOR_ARG) {
		const { runManagedOwnerSupervisor } = await import("./gjc-runtime/managed-owner-supervisor");
		await runManagedOwnerSupervisor(args);
		return;
	}
	if (process.env[MANAGED_OWNER_CHILD_TOKEN_ENV] !== undefined) {
		const { admitManagedOwnerBeforeCli, completeManagedOwnerRecovery } = await import(
			"./gjc-runtime/managed-owner-admission"
		);
		const admission = await admitManagedOwnerBeforeCli();
		if (admission.kind === "blocked") return;
		if (admission.kind === "recovery") {
			await completeManagedOwnerRecovery(admission.context);
			return;
		}
	}
	const { runCli } = await import("./cli");
	await runCli(args.length === 0 ? ["launch"] : args);
}
