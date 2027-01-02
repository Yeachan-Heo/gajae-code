import * as crypto from "node:crypto";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@gajae-code/agent-core";
import type { AttemptRunHandle } from "@gajae-code/agent-core/attempt-scope";
import { type ImageContent, type Model, resolveOAuthStorageProvider } from "@gajae-code/ai/core";
import {
	ACP_BUILTIN_SLASH_COMMANDS,
	type AuthorizationControlResult,
	AuthorizationControls,
	type AuthorizationFlowState,
	type AuthorizationProviderStatus,
	brokerSupportsOwnerSessionClose,
	type CreateAgentSessionOptions,
	type CreateAgentSessionResult,
	captureSessionView,
	checkSessionHandover,
	createAgentSession,
	createAudioReference,
	createEmbeddedAgentSession,
	createSdkComposerObservation,
	createSdkDiffObservation,
	createSdkPreferenceControls,
	createSessionImageInput,
	createVideoReference,
	deleteEmbeddedFork,
	deleteEmbeddedSession,
	type EmbeddedAgentSessionResult,
	EmbeddedForkOutcomeUnknownError,
	type EmbeddedTranscriptTail,
	type ExtensionUIContext,
	type ExtensionUIDialogOptions,
	executeAcpBuiltinSlashCommand,
	type ForkPublication,
	findSessionOwnershipError,
	forkEmbeddedSession,
	getEmbeddedAvailableModels,
	getSessionMessageEntryId,
	getSettingsCatalog,
	handOverSession,
	type InputEventResult,
	isEmbeddedAncestor,
	isEmbeddedAppendRefused,
	isEmbeddedWriteUncertain,
	isTranscriptBusy,
	type JobObservationSnapshot,
	listEmbeddedProjectSessions,
	listManagedSessionCandidates,
	operatorErrorMessage,
	ProviderSetupControls,
	probeSessionOwners,
	type QueuedInputSubmission,
	readEmbeddedSessionMetadata,
	readEmbeddedTranscriptHistory,
	readEmbeddedTranscriptTail,
	resolveManagedSessionScope,
	resolveSessionOwnership,
	restoreSessionView,
	resumeMissingExplicitSessionDeletion,
	resumeMissingManagedSessionDeletion,
	type SdkComposerObservation,
	type SdkPreferenceOutcome,
	SdkRevisionError,
	type SdkSessionView,
	SessionDeleteVerificationError,
	type SessionHandoverCheck,
	SessionHeldError,
	type SessionOwnerClaim,
	type SessionOwnerHolder,
	type SettingCatalogItem,
	Settings,
	type SlashCommandRuntime,
	safeManagedCandidateSessionId,
	sdkEndpointAttachedClients,
	sessionOwnerHolderPhrase,
	setSessionOwnershipNoticeSink,
	validateEmbeddedConfigPatch,
} from "@gajae-code/coding-agent/sdk";
import { getAgentDir, getSessionsDir, logger, pathIdentityKey, setAgentDir } from "@gajae-code/utils";
import { createDesktopActivityController, type DesktopActivityController } from "./activity-controls";
import type {
	DesktopActivityAcknowledgement,
	DesktopActivityGateAnswer,
	DesktopActivityOperation,
	DesktopActivityRef,
	DesktopActivityScope,
} from "./activity-protocol";
import { AssistantBodies } from "./assistant-bodies";
import { type PreparedDesktopAttachmentInput, prepareDesktopAttachmentInput } from "./attachment-input";
import { createDesktopBtwController, type DesktopBtwController } from "./btw-controls";
import { DesktopComposerCompletion, readDesktopCompletionInput } from "./composer-completion";
import { DeliveryJournal } from "./delivery-journal";
import { StatePublishedError, writeDesktopState } from "./durable-state";
import { prepareDesktopEnvironment, resolveDesktopDataDir } from "./environment-policy";
import {
	createDesktopGatePresenter,
	DesktopGatePresentationError,
	type DesktopGatePresenter,
} from "./gate-presentation";
import { createDesktopMcpController, type DesktopMcpController } from "./mcp-controls";
import { DesktopMediaStore } from "./media-store";
import {
	type AnchoredNotice,
	anchorNotices,
	clearAssistantRedactions,
	copyableMessageText,
	countVisibleMessages,
	fitDisplay,
	HISTORY_LIMIT,
	projectHistoryPage,
	projectMessages,
	TEXT_LIMIT,
} from "./message-projection";
import {
	projectDesktopModel,
	projectDesktopThinking,
	validateModelThinking,
	validateSessionThinking,
} from "./model-controls";
import { createDesktopOperatorController, type DesktopOperatorController } from "./operator-controls";
import {
	createDesktopPreferencesController,
	DesktopPreferenceError,
	type DesktopPreferencesController,
	projectPreferenceOutcome,
	requireAppliedPreference,
} from "./preferences-controls";
import type { DesktopPreferenceOutcome, DesktopPreferenceResult } from "./preferences-protocol";
import { PromptRevisions } from "./prompt-revisions";
import type {
	DesktopActivityUpdate,
	DesktopAuthProvider,
	DesktopAuthState,
	DesktopCapability,
	DesktopCommand,
	DesktopCommandResult,
	DesktopCompletionResult,
	DesktopConnectionRefusal,
	DesktopDeliveryReceipt,
	DesktopDiff,
	DesktopDiffResult,
	DesktopForkResult,
	DesktopFrame,
	DesktopHistory,
	DesktopMessage,
	DesktopProject,
	DesktopQuestion,
	DesktopQueuedInput,
	DesktopReleaseResult,
	DesktopRequest,
	DesktopSession,
	DesktopSessionConnection,
	DesktopSetting,
	DesktopSnapshot,
} from "./protocol";
import { MAX_FRAME_BYTES, PROTOCOL_VERSION } from "./protocol";
import {
	isAccountRemoved,
	isProviderStatusList,
	listsProvider,
	ProviderRequestFailure,
	projectAccountRemoved,
	projectAccounts,
	projectAuthFlowExtras,
	projectAuthPrompt,
	projectAuthProvider,
	projectEndpoint,
	projectImportApplied,
	projectImportCandidates,
	projectPresets,
	projectSetupSaved,
	providerRequestFailure,
} from "./provider-auth";
import { readDesktopPullRequest, readDesktopSessionInfo } from "./session-info";
import { projectGoal, projectTodos } from "./session-state";
import { createDesktopStreamRedactor, MAX_SECRET_LENGTH as MAX_REDACTED_SECRET_LENGTH } from "./stream-redactor";
import { projectToolCatalog } from "./tool-catalog";
import { observeToolEvent, projectLiveToolCalls, projectToolDetail } from "./tool-projection";

type AgentSession = CreateAgentSessionResult["session"];
type MediaOptions = Pick<NonNullable<Parameters<AgentSession["prompt"]>[1]>, "videoReferences" | "audioAttachments">;
type SessionManager = AgentSession["sessionManager"];
type ModelRegistry = AgentSession["modelRegistry"];
type AuthStorage = ModelRegistry["authStorage"];
type SettingPath = SettingCatalogItem["path"];
const SETTING_CATALOG = getSettingsCatalog(Settings.isolated());

const scopeKey = (scope: { lineage: string; generation: number; attemptId: string }): string =>
	JSON.stringify([scope.lineage, scope.generation, scope.attemptId]);
/**
 * Transcript evidence for a user turn: the SDK bound this exact message to a session entry, and
 * the session's transcript state still holds that entry. This proves the text is part of the
 * conversation, not that it was flushed to disk (an unpersisted session holds it in memory only).
 * Preflight acceptance is not this proof, because it commits before the message is appended.
 */
const persistedUserTurn = (sdk: AgentSession, message: AgentMessage | undefined): boolean => {
	const entryId = message === undefined ? undefined : getSessionMessageEntryId(message);
	return entryId !== undefined && sdk.sessionManager.getEntry(entryId) !== undefined;
};
/** Owned control DTOs are already redacted; completion draft replacements must remain exact. */
const PROJECTED_CONTROL_METHODS = new Set<DesktopRequest["method"]>([
	"composer.complete",
	"message.copyText",
	"message.body",
	"activity.get",
	"activity.detail",
	"activity.operate",
	"activity.acknowledge",
	"gate.present",
	"operator.execute",
	"operator.get",
	"operator.abort",
	"operator.fold",
	"btw.open",
	"btw.get",
	"btw.submit",
	"btw.cancel",
	"btw.close",
	"mcp.get",
	"mcp.operate",
	"session.info",
	"tools.list",
	"tool.detail",
]);
const HISTORY_PAGE_LIMIT = 500;
const COMMAND_OUTPUT_LIMIT = 200_000;
const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
/**
 * Settings this host can display and edit generically. Free-form strings are
 * withheld because they can carry endpoints, paths or credentials, matching the
 * conservative portable-catalog rule. Values are validated against the schema
 * before writing, the same contract as `gjc config set`.
 */
const WITHHELD_SETTING = /token|secret|password|credential|apiKey|broker|oauth/i;
/**
 * Settings that only change the terminal UI. They are still readable so the app
 * shows the truth, but saving them from the desktop would promise an effect the
 * app cannot deliver.
 */
const TERMINAL_ONLY_SETTING =
	/^(statusLine\.|theme\.|clipboard\.|ui\.|notifications?\.|symbolPreset$|syntaxTheme|footer|header|editor\.)/i;
const EDITABLE_SETTING_TYPES = new Set(["boolean", "number", "enum"]);
/**
 * Session lifecycle belongs to the desktop catalog: these builtins would rotate
 * or relocate the transcript behind the catalog's back, leaving it unreopenable.
 * They stay visibly unavailable instead of half-applying.
 */
const DESKTOP_OWNED_COMMANDS = new Set(["move", "session", "star", "unstar", "handoff"]);
/** Refusal copy names the app control that does the job, because one generic hint fits none. */
const DESKTOP_OWNED_REFUSALS: Record<string, string> = {
	move: "/move changes the session file path, so it is not supported. Start a session with 'New conversation' in the project list.",
	session:
		"/session is not supported. Select a session in the conversation list, or use the 'Delete' button at the top.",
	star: "Use the star button in the conversation list to star a conversation.",
	unstar: "Use the star button in the conversation list to unstar a conversation.",
	handoff: "/handoff changes the session identity, so the app does not support it. Continue in a new conversation.",
};
const DESKTOP_UNAVAILABLE =
	"This command is not available in the desktop app. Send ordinary messages without a leading slash.";
/** Commands the palette advertises; everything else is refused before dispatch. */
const ADVERTISED_COMMANDS = new Set(
	ACP_BUILTIN_SLASH_COMMANDS.filter(command => !DESKTOP_OWNED_COMMANDS.has(command.name)).map(command => command.name),
);

export const CAPABILITIES: DesktopCapability[] = [
	{ id: "sessions", label: "Independent SDK sessions and streaming", available: true },
	{ id: "questions", label: "Select, confirm, input and editor questions", available: true },
	{ id: "settings", label: "Schema-validated boolean, number and enum settings", available: true },
	{ id: "slash-commands", label: "Builtin slash commands via the public SDK dispatcher", available: true },
	{
		id: "oauth",
		label: "App-owned account authorization",
		available: true,
	},
	{ id: "provider-removal", label: "Remove a provider account", available: true },
	{ id: "custom-provider-endpoints", label: "Custom providers, presets and endpoints", available: true },
];

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}
/** The longest API key the app accepts (`auth.setKey`, provider adds). */
const MAX_API_KEY_LENGTH = 16_384;
// CLI OAuth support does not imply that the desktop app can enroll this provider.
const DESKTOP_EXCLUDED_ENROLLMENT = "google-ai-ultra";
/** Keyless local servers use these placeholder keys; they are not credentials to mask. */
const PLACEHOLDER_CREDENTIAL_VALUES = new Set(["none", "empty", "ollama"]);
/** Unicode format/bidi controls can split an exact credential match without changing display. */
const HOST_FORMAT_CONTROLS = /\p{Cf}/gu;

export function requiredString(params: Record<string, unknown>, key: string, max = 32_000): string {
	const value = params[key];
	if (typeof value !== "string" || !value.trim() || value.length > max || value.includes("\0"))
		throw new Error(`Invalid ${key}`);
	return value;
}
function identifier(params: Record<string, unknown>, key: string): string {
	const value = requiredString(params, key, 36);
	if (!ID.test(value)) throw new Error(`Invalid ${key}`);
	return value;
}
export function validateQuestionAnswer(
	question: DesktopQuestion,
	params: Record<string, unknown>,
): string | boolean | null {
	if (identifier(params, "sessionId") !== question.sessionId) throw new Error("Question does not belong to session");
	const value = params.value;
	if (value === null) return null;
	if (question.kind === "confirm") {
		if (typeof value !== "boolean") throw new Error("Invalid question answer");
		return value;
	}
	if (typeof value !== "string" || value.length > 32_000) throw new Error("Invalid question answer");
	if (question.kind === "select" && !question.options?.includes(value)) throw new Error("Invalid question option");
	return value;
}

function readActivityScope(value: unknown): DesktopActivityScope {
	const scope = record(value);
	if (!scope) throw new Error("Invalid activity scope");
	return {
		sessionGeneration: requiredString(scope, "sessionGeneration", 128),
		connectionGeneration: requiredString(scope, "connectionGeneration", 128),
	};
}
function readActivityAcknowledgement(value: unknown): DesktopActivityAcknowledgement {
	const scope = readActivityScope(value);
	return { ...scope, acknowledgement: requiredString(record(value)!, "acknowledgement", 128) };
}
function readActivityRef(value: unknown): DesktopActivityRef {
	const scope = readActivityScope(value);
	const reference = record(value)!;
	return { ...scope, key: requiredString(reference, "key", 128) };
}
function readActivityOperation(value: unknown): DesktopActivityOperation {
	switch (value) {
		case "cancel":
		case "delete":
		case "stop":
		case "pause":
		case "resume":
			return value;
		default:
			throw new Error("Invalid activity operation");
	}
}
function readGateAnswer(value: unknown): DesktopActivityGateAnswer {
	const answer = record(value);
	if (answer?.kind === "choice") return { kind: "choice", choiceKey: requiredString(answer, "choiceKey", 128) };
	if (answer?.kind === "json") return { kind: "json", json: requiredString(answer, "json", 64 * 1024) };
	throw new Error("Invalid gate answer");
}

export function desktopDataDir(): string {
	return resolveDesktopDataDir(process.env);
}

/**
 * Settings the desktop host can read and write without a feature-specific
 * controller: schema-constrained scalars only. Free-form strings, arrays and
 * records are withheld rather than guessed at.
 */
export function desktopSettings(settings: Settings): DesktopSetting[] {
	return getSettingsCatalog(settings).items.flatMap(item => {
		const { path, type, ui } = item;
		if (!ui || !EDITABLE_SETTING_TYPES.has(type) || WITHHELD_SETTING.test(path)) return [];
		const choices = item.choices.source === "schema" ? item.choices.options.map(option => option.value) : undefined;
		return [
			{
				path,
				value: item.effectiveValue.status === "available" ? item.effectiveValue.value : undefined,
				type,
				description: TERMINAL_ONLY_SETTING.test(path)
					? `${ui.description ?? ""} (Terminal only: does not affect the desktop app UI.)`.trim()
					: (ui.description ?? "Application-wide setting; persisted to the desktop config."),
				...(choices && choices.length > 0 ? { choices } : {}),
				writable:
					settings.canPersistDurableConfig() &&
					!TERMINAL_ONLY_SETTING.test(path) &&
					item.mutation.owner !== "notification-atomic" &&
					!path.startsWith("modelProfile."),
			} satisfies DesktopSetting,
		];
	});
}

/** Validate one generic settings write against the schema before it is persisted. */
export function validateDesktopSetting(path: unknown, value: unknown): SettingPath {
	const definition = SETTING_CATALOG.items.find(item => item.path === path);
	if (!definition) throw new Error("Unknown setting path");
	const settingPath = definition.path;
	if (!EDITABLE_SETTING_TYPES.has(definition.type) || WITHHELD_SETTING.test(settingPath))
		throw new Error("Setting is not editable from the desktop host");
	if (TERMINAL_ONLY_SETTING.test(settingPath))
		throw new Error("Setting only affects the terminal UI and cannot be changed from the desktop host");
	if (!definition.ui || definition.mutation.owner === "notification-atomic" || settingPath.startsWith("modelProfile."))
		throw new Error("Setting is not editable from the desktop host");
	if (definition.type === "boolean" && typeof value !== "boolean") throw new Error("Setting requires a boolean");
	if (definition.type === "number") {
		if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("Setting requires a number");
		if (validateEmbeddedConfigPatch({ [settingPath]: value }).length)
			throw new Error("Setting value is out of range");
	}
	if (definition.type === "enum") {
		const values =
			definition.choices.source === "schema" ? definition.choices.options.map(option => option.value) : [];
		if (typeof value !== "string" || !values.includes(value)) throw new Error("Setting value is not a valid choice");
	}
	return settingPath;
}

/**
 * Storage root that `SavedSession.file` is relative to. `desktop` is the app's
 * own transcript directory; `managed` is the SDK store the terminal reads, so a
 * conversation written here is the same transcript the terminal resumes.
 */
type SessionScope = "desktop" | "managed";

interface SavedSession {
	id: string;
	projectId: string;
	title: string;
	starred: boolean;
	file?: string;
	/** Absent means the legacy private root, which existing catalogs already use. */
	scope?: SessionScope;
	/** SDK transcript identity. The catalog `id` is the desktop identity and stays stable. */
	sessionId?: string;
	/** Only an explicit Release in this app requires consent to reopen, including after restart. */
	manualRelease?: true;
	/** App presentation only: an exact SDK cursor, never ownership or mutation authority. */
	view?: SdkSessionView;
	/**
	 * The transcript's newest entry this app held when `view` was saved. A different tail on
	 * reopen means another surface appended. Absent on rows saved before it was recorded.
	 */
	viewTail?: string | null;
	createdAt?: number;
	lastActivityAt?: number;
	/**
	 * A row an earlier build saved as a bare reference to a terminal conversation: no transcript
	 * path, so nothing can be read or opened until the store's listing places it (`#place`).
	 */
	managed?: true;
}
/** What one listing of a workspace's conversations found. */
interface Discovery {
	discovered: SavedSession[];
	placed: Map<SavedSession, string>;
	before: Map<
		SavedSession,
		Pick<SavedSession, "file" | "sessionId" | "lastActivityAt" | "title"> & { starRevision: number }
	>;
	updates: Map<SavedSession, { createdAt: number; lastActivityAt: number; starred: boolean; title?: string }>;
	starChanged: boolean;
	/** An unplaced row's reason changed: only what it shows, nothing to save. */
	unplacedChanged: boolean;
}
interface PendingSessionDeletion {
	id: string;
	file: string;
	scope?: SessionScope;
	sessionId?: string;
	/** Path/content identity captured when deletion was requested; replay refuses a changed transcript. */
	transcriptFingerprint?: string;
}
interface PendingBranch {
	projectId: string;
	scope: SessionScope;
	/** Before publication only the generated ID and source lineage are known. */
	sourceId?: string;
	file?: string;
	sessionId: string;
}

interface SavedProject extends DesktopProject {
	directoryIdentity?: string;
}

async function projectIdentity(directory: string): Promise<string> {
	const stat = await fs.lstat(directory, { bigint: true });
	if (!stat.isDirectory() || stat.ino === 0n || (await fs.realpath(directory)) !== directory)
		throw new Error("Project directory unavailable or changed");
	return `${stat.dev}:${stat.ino}`;
}

async function verifyProject(project: SavedProject): Promise<void> {
	if (!project.directoryIdentity || project.directoryIdentity !== (await projectIdentity(project.path)))
		throw new Error("Project directory unavailable or changed");
}

function publicProject({ directoryIdentity: _, ...project }: SavedProject): DesktopProject {
	return project;
}

interface Catalog {
	version: 1;
	projects: SavedProject[];
	sessions: SavedSession[];
	/**
	 * SDK transcript identities whose rows this app removed while their transcript may remain: a
	 * removal not yet finished, one that failed or was interrupted, and a branch fork's retained
	 * ancestor. Discovery never offers them again as another surface's conversations. A removal
	 * that deleted its transcript drops its identity again, so the list holds no finished history.
	 */
	released?: string[];
	/** Copies excluded from discovery while their branch has no durable catalog row. */
	pendingBranches?: PendingBranch[];
	/** Retryable deletion attempts, replayed at startup until the transcript is confirmed gone. */
	pendingDeletes?: PendingSessionDeletion[];
}
/** Every conversation the app writes is claimed as the app, so other processes name it as such. */
const APP_OWNER = { surface: "app" } as const;
/** A transcript is deleted under the app's claim of it, so one another process holds is left alone. */
function deleteOptions(scope: SessionScope | undefined) {
	return scope === "managed" ? { managed: true as const, owner: APP_OWNER } : { owner: APP_OWNER };
}
/** The store refused a write because another process (the terminal) changed the transcript first. */
const STALE_TRANSCRIPT =
	"This conversation's transcript was changed outside the app after the app opened it (by a gjc process that does not take claims, an older gjc, or an editor).";
/**
 * The store found the transcript changed during the app's own write: the write may or may not have
 * reached it, so the outcome is unknown and nothing is sent again on its own.
 */
const UNCERTAIN_WRITE =
	"The app could not confirm that its last change to this conversation was saved: the transcript changed while it was being written.";
/** Why a live copy can no longer write: the store refused it, or a write's outcome is uncertain. */
type LatchedCopy = "stale" | "uncertain";
/** What became of a latched copy once the operation ended; the message names only that. */
type StaleReplacement = "reloaded" | "deferred" | "failed" | "held";
const STALE_OUTCOME: Record<StaleReplacement, string> = {
	held: "Another gjc process has it open now, so the app shows it read-only.",
	reloaded: "The app reloaded it with the latest messages. Try again.",
	deferred:
		"The app will reload it with the latest messages once the work still running in it finishes. Then try again. To reload sooner, stop or cancel that work (background work is in the Session work panel), or Release it and then Continue here.",
	failed: "The app could not reload it. Select the conversation again to retry.",
};
/**
 * After an uncertain write the change may be in the transcript already, so nothing invites sending
 * it again before the user has looked.
 */
const UNCERTAIN_OUTCOME: Record<StaleReplacement, string> = {
	...STALE_OUTCOME,
	reloaded:
		"The app reloaded it with the latest messages. Check whether your last change is there before you send it again.",
	deferred:
		"The app will reload it with the latest messages once the work still running in it finishes. Then check whether your last change is there before you send it again.",
};
/** A latched copy's error, worded for what then became of the copy. */
function latchedText(latched: LatchedCopy, replacement?: StaleReplacement): string {
	if (latched === "uncertain")
		return replacement ? `${UNCERTAIN_WRITE} ${UNCERTAIN_OUTCOME[replacement]}` : UNCERTAIN_WRITE;
	return replacement ? `${STALE_TRANSCRIPT} ${STALE_OUTCOME[replacement]}` : STALE_TRANSCRIPT;
}
/** How one run ended: the run's stop reason, why it paused, and its last assistant message's own. */
interface RunTerminal {
	reason: string | undefined;
	pause: string | undefined;
	assistant: string | undefined;
}
/**
 * A run that ended at its final answer, or that stopped to wait for background jobs it launched
 * with `await`. The second is no failure: the input was taken and answered as far as it can be,
 * the session is idle, and the jobs' results start a turn of their own when they arrive.
 */
function ranToRest(terminal: RunTerminal | undefined): boolean {
	return terminal?.reason === "completed" || (terminal?.reason === "paused" && terminal.pause === "awaited_jobs");
}
/** The copy's lasting write refusal, if any: it must be replaced before the conversation is written again. */
function latchedCopy(session: AgentSession): LatchedCopy | undefined {
	if (isEmbeddedAppendRefused(session)) return "stale";
	return isEmbeddedWriteUncertain(session) ? "uncertain" : undefined;
}
/** How the session delivers a prompt sent without an explicit choice while a turn runs. */
function busyPromptMode(live: SessionCandidate): "steer" | "queue" {
	return live.settings.get("busyPromptMode") === "queue" ? "queue" : "steer";
}
/** A request that arrives once a Release has committed to releasing the conversation. */
const RELEASING =
	"This conversation is being released from the app, so nothing new can start in it. Continue here to write it in the app again.";
/** How long a Release waits for the run, a shell command and the final view to stop and settle. */
const RELEASE_STOP_MS = 5_000;
/** How long a Release waits for inputs still being admitted, or settling, before it releases the claim. */
const RELEASE_SETTLE_MS = 5_000;
/** A Release's two waits, in milliseconds. */
interface ReleaseBudget {
	stopMs: number;
	settleMs: number;
}
const RELEASE_BUDGET: ReleaseBudget = { stopMs: RELEASE_STOP_MS, settleMs: RELEASE_SETTLE_MS };
/**
 * A remote close's Release stops and settles on a shorter budget, at most 3 s to stop and 1 s to
 * settle, so that it usually lets go of the conversation within the broker's wait (7 s), itself
 * inside the remote client's default request timeout (10 s). This is not a bound on the whole
 * Release: it first waits for a release or open already in flight, and saving the final view and
 * the SDK's teardown come after these waits. A Release that runs past the broker's wait still
 * completes; the broker has then answered `close_refused`.
 */
const REMOTE_RELEASE_BUDGET: ReleaseBudget = { stopMs: 3_000, settleMs: 1_000 };
/**
 * The SDK answers an accepted remote close and then calls the shutdown hook, delivered or not, at
 * once. An acceptance that no shutdown call followed within this window is forgotten, so a later
 * shutdown call (an extension's, say) does not release the conversation for it.
 */
const REMOTE_CLOSE_ACCEPTANCE_MS = 5_000;
/** How long the broker's answer about owner-routed close is reused, and how long an open waits for it. */
const OWNER_CLOSE_PROBE_TTL_MS = 60_000;
const OWNER_CLOSE_PROBE_WAIT_MS = 2_000;
/** A Release that could not stop the conversation in time releases nothing; the user can try again. */
const STILL_STOPPING = "The conversation is still stopping. Try Release again.";
/**
 * When the app lets go of conversations on its own (D2), unless a test sets other timings: a
 * conversation switched away from is released this long after, once idle, and every idle
 * conversation the window showed is released after this long with the window in the background.
 */
export interface ReleaseTimings {
	/** After a select moves away from a conversation, before it is released (so Cancel keeps it). */
	deselectGraceMs: number;
	/** With the window in the background, before idle conversations are released. */
	backgroundIdleMs: number;
	/** How often pending releases are reconsidered. */
	sweepMs: number;
}
const RELEASE_TIMINGS: ReleaseTimings = { deselectGraceMs: 5_000, backgroundIdleMs: 600_000, sweepMs: 5_000 };
export class UnsavedSessionShutdownError extends AggregateError {
	constructor(failures: unknown[]) {
		super(failures, "Session changes were not saved because a transcript exceeded the size limit.");
	}
}

/** A request refused only because of who writes the conversation. */
class ConnectionRefusal extends Error {
	constructor(
		readonly state: DesktopConnectionRefusal,
		message: string,
	) {
		super(message);
		this.name = "ConnectionRefusal";
	}
}
/** What the SDK's refusal of a held conversation means here, in the holder's words. */
function heldText(holder: SessionOwnerHolder | undefined): string {
	return `This conversation is open for writing in ${sessionOwnerHolderPhrase(holder)}. Only one process can write a conversation at a time.`;
}
/**
 * Another process holds the conversation's claim, so the SDK refused to open it for writing; the
 * app shows it read-only. The request is answered as a read-only one.
 */
class HeldElsewhere extends ConnectionRefusal {
	constructor(holder: SessionOwnerHolder | undefined) {
		super("held", heldText(holder));
		this.name = "HeldElsewhere";
	}
}
/** A row saved by an earlier build whose transcript the shared store does not list (any more). */
const UNPLACED =
	"The app cannot open this conversation: its transcript was not found in the shared conversation store. It may have been deleted or moved in the terminal. You can remove it from this list.";
/** A row an earlier build saved whose transcript exists, but outside the store the app opens rows from. */
const UNPLACED_OUTSIDE =
	"The app cannot open this conversation here: its transcript is kept in the project's .gjc folder, outside the conversation store the app uses. Continue it in the terminal, or remove it from this list.";
/** The store's listing failed, so the app cannot tell whether such a row's transcript still exists. */
const UNPLACED_UNCHECKED = "The app could not look up this conversation's transcript just now. Try again in a moment.";
/** A remove-only request for a row the shared store has placed meanwhile: it opens now. */
const PLACED_NOT_REMOVED =
	"This conversation can be opened now, so it was not removed. Select it to continue, or delete it from the conversation's actions.";
/** How often the selected held conversation is checked for its holder letting go (one probe). */
const HELD_PROBE_MS = 3_000;
/** A conversation whose deletion failed or was interrupted cannot be reopened for writing until it settles. */
const PENDING_DELETE_TEXT =
	"This conversation has a pending deletion. Retry deleting it before opening it for writing.";
/** A row an earlier build saved without its trusted SDK transcript identity cannot be deleted safely. */
const MISSING_TRANSCRIPT_IDENTITY =
	"Cannot verify this conversation's transcript identity, so it cannot be deleted. Its catalog entry and transcript were retained.";
/** A request on a conversation nobody holds that the app has not taken back yet. */
const RELEASED =
	"The app is not writing this conversation now. Choose Continue here (or select it again) to continue it in the app.";
/** The SDK's held-session refusal behind `error`: thrown directly, or as the cause of a refused write. */
function heldRefusal(error: unknown): SessionHeldError | undefined {
	if (error instanceof SessionHeldError) return error;
	const cause = error instanceof Error ? error.cause : undefined;
	return cause instanceof SessionHeldError ? cause : undefined;
}
/** The transcript at the delete path no longer names the session the catalog row expects. */
function identityRefusal(error: unknown): SessionDeleteVerificationError | undefined {
	if (error instanceof SessionDeleteVerificationError && error.kind === "identity") return error;
	const cause = error instanceof Error ? error.cause : undefined;
	return cause instanceof SessionDeleteVerificationError && cause.kind === "identity" ? cause : undefined;
}
/** Validate an SDK transcript id using the SDK's own safe managed-session contract. */
function sdkSessionId(value: Record<string, unknown>, key: string): string {
	const raw = requiredString(value, key, 128);
	const checked = safeManagedCandidateSessionId(raw);
	if (checked === undefined) throw new Error(`Invalid ${key}`);
	return checked;
}
/** The Host whose sink receives the SDK's process-wide ownership notice; a later Host takes it over. */
let noticeSinkOwner: object | undefined;
/** A write refused because another gjc process held the transcript's write lock past the wait. */
const TRANSCRIPT_BUSY =
	"Another gjc process was writing this conversation's transcript, so the app's change was not saved. Try again.";
/**
 * A write the SDK refused before writing anything, without stopping the copy: the transcript was
 * busy, or the SDK could not check safely who holds the conversation. The words to show, or
 * `undefined` for any other error.
 */
function passingRefusalText(error: unknown): string | undefined {
	const ownership = findSessionOwnershipError(error);
	if (ownership) return ownership.operatorMessage;
	return isTranscriptBusy(error) ? TRANSCRIPT_BUSY : undefined;
}
/** The SDK refused to delete a transcript another process holds; nothing was removed. */
function heldDeleteText(holder: SessionOwnerHolder | undefined): string {
	return `Can't delete this conversation: it is open in ${sessionOwnerHolderPhrase(holder)}.`;
}
/** Activity for a conversation the app does not hold open; the Session work card shows the reason. */
const READ_ONLY_ACTIVITY = "Background work is shown only while the app is connected to this conversation.";
interface TrackedQueuedInput {
	dto: DesktopQueuedInput;
	submission: QueuedInputSubmission;
	deliveryId: string;
}
/** A queued input's search for its own user turn, which the SDK does not identify (see `#claimUserTurn`). */
interface UserTurnClaimant {
	/** The exact text the input was submitted with. */
	text: string;
	/** User turns appended after the input was admitted, in transcript order. */
	turns: AgentMessage[];
}
interface SessionCandidate {
	sdk: AgentSession;
	factory: EmbeddedAgentSessionResult;
	metadata: SavedSession;
	settings: Settings;
	registry: ModelRegistry;
	notices: AnchoredNotice[];
	/** Remote control of this conversation (`RemoteControl`), or none. */
	remote?: RemoteControl;
}
/**
 * Remote control of one conversation, as one value, so its two halves cannot diverge: with it the
 * SDK publishes the conversation's endpoint (`sdkHostModeSupported`), and every initialization of
 * its extensions passes these close hooks, which mark its endpoint row so the broker closes the
 * conversation through the app, never by a signal. Without it, neither.
 */
interface RemoteControl {
	onSessionClose(request: { ifIdle: boolean }): Promise<void>;
	onShutdown(): void;
}
/** The broker's answer about owner-routed close, in flight or settled (`supported`) at `at`. */
interface OwnerCloseProbe {
	answer: Promise<boolean>;
	at: number;
	settled: boolean;
	supported?: boolean;
}
interface ExclusiveViewHandoff {
	/** No more SDK mutations remain in the exclusive operation. Receipt writes may still be pending. */
	ready: Promise<void>;
	settle: () => void;
	/** Retiring persistence remains the request's before-ACK barrier, including failure. */
	transferred?: Promise<void>;
	persistence?: Promise<void>;
}
interface LiveSession extends SessionCandidate {
	viewOwnerToken: symbol;
	completion?: DesktopComposerCompletion;
	observation?: SdkComposerObservation;
	serviceGeneration: number;
	titleAbort?: AbortController;
	unsubscribeActivity: () => void;
	unsubscribeIdentity: () => void;
	busy: boolean;
	/** A settled continuation arrived while the current catalog write still held admission. */
	viewPending?: boolean;
	viewPersistence?: Promise<void>;
	/** Retirement may take final-view persistence without claiming delivery completion. */
	exclusiveViewHandoff?: ExclusiveViewHandoff;
	error?: string;
	errorOwner?: string;
	queuedAdmissionOrder?: number;
	errorEpoch?: number;
	errorScopeGeneration?: number;
	errorScopeKey?: string;
	scopeOwners: Map<string, { id: string; order: number }>;
	startup?: Promise<void>;
	startupGeneration?: number;
	startupPending?: boolean;
	/**
	 * A broker close through this conversation's endpoint was accepted; it is released once answered.
	 * An idle-fenced one (`ifIdle`) still stops nothing then.
	 */
	remoteClosing?: { ifIdle: boolean; timer: Timer };
	/** When a turn a remote client started (through the endpoint) last ran. */
	remoteActivityAt?: number;
	/** Whether the turn that started last was a remote client's. */
	remoteTurn?: boolean;
	extensionRunner?: AgentSession["extensionRunner"];
	extensionUI?: ExtensionUIContext;
	timer?: Timer;
	unsubscribe: () => void;
	activity: DesktopActivityController;
	preferences: DesktopPreferencesController;
	mcp: DesktopMcpController;
	operator?: DesktopOperatorController;
	operatorCurrentId?: string;
	btw?: DesktopBtwController;
	gatePresenter?: DesktopGatePresenter;
	gateUnavailable?: string;
	/** Blocks new surfaces across retirement and a catalog-owned lifecycle mutation. */
	gateMutation?: boolean;
	writerId: string;
	activityPublishedRevision: number;
	activityUpdate?: DesktopActivityUpdate;
	activitySerialized?: string;
	activityTimer?: Timer;
	streamingMessage?: unknown;
	/** Explicitly queued steering/follow-up submissions, in admission order. */
	queued: Map<string, TrackedQueuedInput>;
	revisions?: PromptRevisions;
	/** User turns already attributed to one input; a turn is evidence for at most one. */
	claimedUserTurns: WeakSet<AgentMessage>;
	/**
	 * Queued inputs whose final receipt is still being written. An input leaves `queued` before its
	 * receipt is written, so a release waits on these, not on `queued`.
	 */
	settling: Set<Promise<void>>;
	/** Background work counted at the last read outside a transition (see `#backgroundWork`). */
	backgroundSeen?: number;
	/** The exclusive request in flight; settles after its receipt and final view are written. */
	exclusiveDone?: Promise<void>;
}
/** A conversation the app shows without holding it open: its transcript's history only. */
interface ReadOnlyView {
	/** File identity the history was read from; an unchanged file is not parsed again. */
	stamp: string;
	messages: AgentMessage[];
	/** Identifies this loaded view for history references without retaining it in the reference map. */
	viewOwnerToken: symbol;
}
interface PendingQuestion {
	ownerToken: symbol;
	question: DesktopQuestion;
	settle: (value: string | boolean | null) => void;
}
export interface HostOptions {
	dataDir?: string;
	emit: (frame: DesktopFrame) => void;
	createSession?: (options: CreateAgentSessionOptions) => Promise<CreateAgentSessionResult>;
	/** When the app lets go of conversations on its own; tests shorten these. */
	releaseTimings?: Partial<ReleaseTimings>;
	/**
	 * Remote control: every managed conversation the app holds publishes an SDK endpoint, as a
	 * terminal does, so remote clients (ACP, `gjc sdk`, chat daemons) attach to it through the
	 * broker. The Host process enables it; tests that construct a Host leave it off, so no broker is
	 * started for them.
	 */
	remoteControl?: boolean;
	/** Asks the broker whether it supports owner-routed close; tests delay the answer. */
	brokerSupportsOwnerSessionClose?: (agentDir: string) => Promise<boolean>;
}

/** A close stops its runs on a budget: a wedged abort must not strand the folder's queue. */
const CLOSE_ABORT_TIMEOUT_MS = 5_000;
const CLOSE_TEARDOWN_TIMEOUT_MS = 15_000;
/** How long letting go of one writer waits for the SDK's teardown past the dispose call's deadline. */
const RETIRE_TEARDOWN_MS = 15_000;

/** Resolves like the promise, or rejects once the budget signal fires. */
function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(new Error("Workspace close timed out"));
	const timedOut = Promise.withResolvers<never>();
	const onAbort = () => timedOut.reject(new Error("Workspace close timed out"));
	signal.addEventListener("abort", onAbort, { once: true });
	return Promise.race([promise, timedOut.promise]).finally(() => signal.removeEventListener("abort", onAbort));
}

export class DesktopHost {
	#dataDir: string;
	readonly #media: DesktopMediaStore;
	/** Resolved SDK transcript root shared with the terminal; empty until initialization. */
	#managedSessionsRoot = "";
	get dataDir(): string {
		return this.#dataDir;
	}
	get agentDir(): string {
		// Shared install by default: the app uses the same agent directory as the
		// terminal so credentials, model profiles and the default preset match. Tests
		// and QA opt into an isolated directory via GJC_DESKTOP_ISOLATED.
		const configured = process.env.GJC_CODING_AGENT_DIR?.trim();
		if (configured) return path.resolve(configured);
		return process.env.GJC_DESKTOP_ISOLATED === "1" ? path.join(this.#dataDir, "agent") : getAgentDir();
	}
	#emit: (frame: DesktopFrame, projected?: boolean, preferenceOutcome?: DesktopPreferenceOutcome) => void;
	#createSession: (options: CreateAgentSessionOptions) => Promise<CreateAgentSessionResult>;
	#catalog: Catalog = { version: 1, projects: [], sessions: [] };
	#deliveries!: DeliveryJournal;
	/** Process-local only: receipts and snapshots never recreate completion intent. */
	#completedTasks = new Set<string>();
	/** Every request's place in arrival order, taken in `#handle` before any await. */
	#arrivals = 0;
	// A row can reacquire a fresh SDK session whose own counters start over.
	#activityRevision = 0;
	/**
	 * Per conversation, the arrival number of the latest Stop that went on to stop its run. Only an
	 * input that arrived before such a Stop can end `cancelled` or be handed back as not run.
	 */
	#runStops = new Map<string, number>();
	/**
	 * Queued inputs a Stop cancelled to hand their text back. If that receipt cannot be written, the
	 * SDK's own report of the cancellation still records them as handed back, never as cancelled.
	 */
	#handedBack = new Set<string>();
	/** The background workspace refresh a bootstrap started, and whether another pass was asked for. */
	#workspaceRefresh?: Promise<void>;
	#workspaceRefreshAgain = false;
	/**
	 * Conversations whose Release has committed to releasing them. From that instant every new
	 * request sees the conversation as not writable, and Continue here or delete waits for the release.
	 */
	#releasing = new Map<string, Promise<unknown>>();
	/**
	 * Conversations the app lets go of on its own, while their sessions are disposed: a request for
	 * one waits for that and opens it again.
	 */
	#autoReleasing = new Map<string, Promise<void>>();
	/** Conversations a select moved away from, with when; released once idle after the grace. */
	#displaced = new Map<string, number>();
	/** The selected conversation was released while the window was in the background; focus takes it back. */
	#backgroundReleased?: string;
	/** Since when the window has been in the background, if it is. */
	#backgroundSince?: number;
	#releaseSweep?: Timer;
	readonly #releaseTimings: ReleaseTimings;
	readonly #remoteControl: boolean;
	/** The broker's answer about owner-routed close, in flight or reused (`#remoteControlled`). */
	#ownerCloseProbe?: OwnerCloseProbe;
	readonly #brokerSupportsOwnerSessionClose: (agentDir: string) => Promise<boolean>;
	/** Conversations to reopen with an endpoint once idle (`#publishLateEndpoints`). */
	#lateEndpoints = new Set<string>();
	#lateEndpointsTimer?: Timer;
	/** Input requests (`prompt`, `command.run`) still in flight, per conversation. */
	#inputs = new Map<string, Set<Promise<void>>>();
	#live = new Map<string, LiveSession>();
	/** Publication tokens survive live-map removal without retaining disposed SDK owners. */
	#viewOwners = new WeakMap<SavedSession, symbol>();
	// A star followed by an unstar can restore both the boolean and the same millisecond mtime.
	#starRevisions = new WeakMap<SavedSession, number>();
	/** Unpublished SDK ownership, retained until publication or proven disposal. */
	#candidates = new Set<SessionCandidate>();
	/**
	 * The SDK's notice that claims could not lock (Windows, a filesystem without locks, a stalled lock),
	 * raised once per process while a conversation opens: shown in the next conversation built.
	 */
	#ownershipNotices: string[] = [];
	/** Retired publications remain owned even after their catalog/live entry is removed. */
	#retiredLive = new Set<LiveSession>();
	/** Failed publication callers own catalog compensation, including on later cleanup retries. */
	#rolledBackPublications = new WeakSet<LiveSession>();
	#cleanupRuns = new WeakMap<SessionCandidate, Promise<void>>();
	#cleanupOwners = new Map<SessionCandidate, Promise<void>>();
	#unsavedDisposals = new Set<unknown>();
	#pendingForks = new Set<string>();
	#deletingSessions = new Set<string>();
	/**
	 * Every transcript this process created or held, by SDK identity and resolved file. Discovery
	 * never lists them as another surface's conversations, including ones the app deliberately
	 * left uncataloged (a branch fork's ancestor, retained cleanup, a failed removal), and ones it
	 * removed, which a listing that began before the removal may still return. In-run only.
	 */
	#heldTranscripts = new Set<string>();
	/**
	 * Transcripts this Host removed, by resolved path and the deleted identities. A listing that
	 * began before the removal is skipped, while a different session published later at the same
	 * path is still discovered. In-run only.
	 */
	#deletedTranscripts = new Map<string, Set<string>>();
	/**
	 * Directory spellings sessions record as their project directory, by the workspace path they
	 * resolve to. A transcript the terminal wrote through a symlink (macOS `/var` for `/private/var`,
	 * a linked project folder) records that spelling, not the workspace's real path. Resolved once,
	 * when a session opens, so the synchronous fences below compare the same directory, not the
	 * same string (`#inProject`). In-run only.
	 */
	#directories = new Map<string, string>();
	/** Catalog rows whose turn ended while this Host ran. Loading or opening a row never adds it. */
	#endedTurns = new Set<string>();
	/** History of conversations the app does not write, by catalog id; filled when they are shown. */
	#readOnly = new Map<string, ReadOnlyView>();
	/**
	 * Rows another process holds the claim of, with the SDK's last refusal to open them for writing
	 * (it names the holder); never persisted.
	 */
	#held = new Map<string, SessionHeldError>();
	#heldTitleStamp = new WeakMap<SessionHeldError, string>();
	/** Held rows whose holder is a broker-launched host that Continue here can close between turns. */
	#handover = new Set<string>();
	/**
	 * Rows nobody holds now that the app does not hold either, with the holder that let go while the
	 * app showed the row, when one did. Shown read-only until Continue here or a select takes them.
	 */
	#released = new Map<string, SessionOwnerHolder | undefined>();
	/** The conversation the window shows, from the last `session.select`. */
	#selected?: string;
	/** The next check whether the selected held conversation's holder has let go. */
	#heldProbe?: Timer;
	/** Why each unplaced row an earlier build saved cannot open, from the last listing; never persisted. */
	#unplaced = new Map<string, "outside" | "missing">();
	#opening = new Map<string, Promise<LiveSession>>();
	/**
	 * One queue per workspace path. Open and close both mutate the same catalog entry, and the
	 * renderer can issue them together (close a workspace, immediately reopen the folder), so they
	 * are serialized: a reopen never observes a half-closed workspace, and a close never hides a
	 * workspace a racing reopen just made usable.
	 */
	#projectLocks = new Map<string, Promise<unknown>>();
	#questions = new Map<string, PendingQuestion>();
	#auth?: AuthStorage;
	#unsubscribeAuth?: () => void;
	#control?: EmbeddedAgentSessionResult;
	#authorization?: AuthorizationControls;
	#providerSetup?: ProviderSetupControls;
	#authState: DesktopAuthState | null = null;
	#authPoll?: Timer;
	#authEpoch = 0;
	#authStarting = false;
	readonly #authPolling = new Set<number>();
	#authCatalogRefresh?: { id: string; task: Promise<boolean> };
	#registry?: ModelRegistry;
	#failedCatalogRefreshes = new WeakSet<ModelRegistry>();
	#catalogRefreshTail: Promise<void> = Promise.resolve();
	#settings?: Settings;
	#defaultsRevision = 0;
	#defaultsReadRevision = new WeakMap<Settings, number>();
	#init?: Promise<void>;
	#saving: Promise<void> = Promise.resolve();
	#saveFailures: unknown[] = [];
	#closed = false;
	readonly #connectionGeneration = crypto.randomUUID();
	#closing?: Promise<void>;
	#tasks = new Set<Promise<unknown>>();
	#deliveryObservers = new Set<Promise<void>>();
	#deliveryFailures: unknown[] = [];
	#secrets = new Set<string>();
	#secretEpoch = 0;
	#credentialsPendingPublish = false;

	constructor(options: HostOptions) {
		this.#dataDir = path.resolve(options.dataDir ?? desktopDataDir());
		this.#media = new DesktopMediaStore(this.#dataDir);
		this.#emit = (frame, projected = false, preferenceOutcome) => {
			// Owned controller DTOs are already redacted. Rewriting them here would
			// corrupt opaque references/enums and invalidate exact gate display proofs.
			// Still clone at the boundary so a consumer cannot mutate a private ledger.
			const completeProjection =
				projected || frame.type === "activity" || frame.type === "gate" || frame.type === "operator";
			const redact = (text: string) => this.#redact(text);
			const serialized = completeProjection
				? JSON.stringify(frame)
				: JSON.stringify(frame, (key, value: unknown) => {
						return typeof value === "string" &&
							![
								"id",
								"entryId",
								"sessionId",
								"projectId",
								"deliveryId",
								"sdkSubmissionId",
								"errorOwner",
								"type",
								"status",
								"kind",
								"role",
								"provider",
							].includes(key)
							? redact(value)
							: value;
					});
			const detached = JSON.parse(serialized) as DesktopFrame;
			// Preference display strings still need redaction; only the allowlisted
			// receipt primitives are exact, even when a credential matches an enum.
			if (preferenceOutcome && detached.type === "response") {
				if (detached.ok && detached.result && typeof detached.result === "object")
					(detached.result as DesktopPreferenceResult).outcome = { ...preferenceOutcome };
				else if (!detached.ok) detached.preferenceOutcome = { ...preferenceOutcome };
			}
			options.emit(detached);
		};
		this.#createSession = options.createSession ?? createAgentSession;
		// Opening a workspace is not approval to execute repository-controlled plugin
		// code. This host has no durable per-project plugin consent, so project plugin
		// bundles stay excluded for every session (including subagents) it starts.
		process.env.GJC_DISABLE_PROJECT_PLUGINS = "1";
		this.#releaseTimings = { ...RELEASE_TIMINGS, ...options.releaseTimings };
		this.#remoteControl = options.remoteControl === true;
		this.#brokerSupportsOwnerSessionClose =
			options.brokerSupportsOwnerSessionClose ?? brokerSupportsOwnerSessionClose;
	}
	#redact(text: string): string {
		// Format/bidi controls can split a credential past exact matching. Normalize them away
		// before redaction so neither an obfuscated credential nor its concealment reaches the
		// renderer.
		return this.#redactSecrets(text.replace(HOST_FORMAT_CONTROLS, ""));
	}
	#redactSecrets(text: string): string {
		for (const secret of this.#secrets) {
			if (!secret) continue;
			text = text.split(secret).join("[redacted]");
			const normalized = secret.replace(HOST_FORMAT_CONTROLS, "");
			if (normalized !== secret && normalized) text = text.split(normalized).join("[redacted]");
		}
		return text;
	}
	#error(error: unknown): string {
		// A session refusal's machine code (`session_ownership_failed: …`) reads as its operator text,
		// after any failure of the wrapper's own.
		return this.#redact(operatorErrorMessage(error, "Operation failed")).slice(0, 1000);
	}
	/**
	 * A stderr diagnostic: the Host's safe error description (message only, known secrets redacted,
	 * bounded), with the home directory shortened to `~` so logs do not carry the user's account path.
	 */
	#diagnostic(error: unknown): string {
		const home = os.homedir();
		// The machine message, which tells failures with the same operator text apart.
		const safe = this.#redact(error instanceof Error ? error.message : "Operation failed").slice(0, 1000);
		return home ? safe.replaceAll(home, "~") : safe;
	}
	initialize(): Promise<void> {
		this.#init ??= this.#initialize();
		return this.#init;
	}
	async #initialize(): Promise<void> {
		await fs.mkdir(this.dataDir, { recursive: true, mode: 0o700 });
		this.#dataDir = await fs.realpath(this.#dataDir);
		await fs.chmod(this.dataDir, 0o700);
		this.#deliveries = new DeliveryJournal(this.dataDir);
		await this.#deliveries.initialize();
		const configuredAgentDir = prepareDesktopEnvironment(process.env, this.dataDir);
		await fs.mkdir(configuredAgentDir, { recursive: true, mode: 0o700 });
		// Pin the shared installation itself before the SDK derives any paths. Its sessions
		// subdirectory need not exist yet. Isolated roots must stay inside the QA sandbox.
		const agentDir =
			process.env.GJC_DESKTOP_ISOLATED === "1" ? configuredAgentDir : await fs.realpath(configuredAgentDir);
		process.env.PI_CODING_AGENT_DIR = agentDir;
		if (process.env.GJC_DESKTOP_ISOLATED === "1")
			await fs.mkdir(path.join(this.dataDir, "home"), { recursive: true, mode: 0o700 });
		setAgentDir(agentDir);
		// The SDK would write it to this process's stderr, which a launched app shows nobody.
		noticeSinkOwner = this;
		setSessionOwnershipNoticeSink(message => {
			logger.warn("Session ownership notice", { message });
			if (!this.#closed) this.#ownershipNotices.push(message);
		});
		// Ask the broker about owner-routed close now that the agent directory is settled, so the
		// answer is ready before the first conversation opens (`#ownerCloseAnswer`).
		if (this.#remoteControl) void this.#ownerCloseAnswer();
		// Ask the SDK where its store is instead of rebuilding the path: the default
		// agent directory can route sessions through the XDG data lane.
		const sessionsRoot = getSessionsDir(agentDir);
		// The SDK chooses an existing profile or XDG data directory. Resolve that
		// parent when the terminal has not created its sessions leaf yet.
		try {
			this.#managedSessionsRoot = await fs.realpath(sessionsRoot);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			const parent = await fs.realpath(path.dirname(sessionsRoot));
			this.#managedSessionsRoot = path.join(parent, path.basename(sessionsRoot));
		}
		const catalogFile = Bun.file(path.join(this.dataDir, "catalog.json"));
		if (await catalogFile.exists()) {
			const value: unknown = await catalogFile.json();
			const catalog = record(value);
			if (catalog?.version !== 1 || !Array.isArray(catalog.projects) || !Array.isArray(catalog.sessions))
				throw new Error("Invalid desktop catalog");
			const projects: SavedProject[] = catalog.projects.map(value => {
				const item = record(value);
				if (!item) throw new Error("Invalid desktop project");
				if (item.closed !== undefined && typeof item.closed !== "boolean")
					throw new Error("Invalid desktop project");
				return {
					id: identifier(item, "id"),
					name: requiredString(item, "name", 200),
					path: requiredString(item, "path"),
					directoryIdentity:
						item.directoryIdentity === undefined ? undefined : requiredString(item, "directoryIdentity", 128),
					...(item.closed === true ? { closed: true } : {}),
				};
			});
			const legacyRowIds = new Map<string, SavedSession>();
			const sessions = catalog.sessions.map(value => {
				const item = record(value);
				if (!item || typeof item.starred !== "boolean") throw new Error("Invalid desktop session");
				const rawId = requiredString(item, "id", 128);
				let rowId: string;
				let legacySessionId: string | undefined;
				if (ID.test(rawId)) rowId = rawId;
				else {
					legacySessionId = safeManagedCandidateSessionId(rawId);
					if (legacySessionId === undefined) throw new Error("Invalid id");
					rowId = crypto.randomUUID();
				}
				const session: SavedSession = {
					id: rowId,
					projectId: identifier(item, "projectId"),
					title: requiredString(item, "title", 200),
					starred: item.starred,
				};
				if (item.createdAt !== undefined) {
					if (typeof item.createdAt !== "number" || !Number.isFinite(item.createdAt) || item.createdAt < 0)
						throw new Error("Invalid session creation time");
					session.createdAt = item.createdAt;
				}
				if (item.lastActivityAt !== undefined) {
					if (
						typeof item.lastActivityAt !== "number" ||
						!Number.isFinite(item.lastActivityAt) ||
						item.lastActivityAt < 0
					)
						throw new Error("Invalid session activity time");
					session.lastActivityAt = item.lastActivityAt;
				}
				if (!projects.some(project => project.id === session.projectId)) throw new Error("Invalid session project");
				if (item.managed !== undefined) {
					if (item.managed !== true || item.file !== undefined)
						throw new Error("Invalid managed session reference");
					session.managed = true;
				}
				if (item.sessionId !== undefined) session.sessionId = sdkSessionId(item, "sessionId");
				else if (legacySessionId !== undefined) session.sessionId = legacySessionId;
				if (item.scope !== undefined) {
					if (item.scope !== "desktop" && item.scope !== "managed") throw new Error("Invalid session scope");
					session.scope = item.scope;
				}
				if (item.file !== undefined) {
					session.file = requiredString(item, "file");
					this.#sessionPath(session.file, session.scope);
				} else {
					// A creation interrupted before its transcript was recorded leaves a scope
					// with no file. Private rows keep the private-store default. A managed row
					// cannot open without its file: opening it as a new session would create a
					// transcript (in the private store once its scope is dropped, or a fresh
					// managed one). Keep it as an unplaced managed reference so discovery can
					// resolve its SDK identity to the existing transcript, and otherwise fail
					// closed without creating one.
					if (session.scope === "managed") session.managed = true;
					session.scope = undefined;
				}
				if (item.view !== undefined) {
					const view = record(item.view);
					if (!view || Object.keys(view).length !== 2 || session.managed || !session.file || !session.sessionId)
						throw new Error("Invalid saved session view");
					const sessionId = sdkSessionId(view, "sessionId");
					if (sessionId !== session.sessionId)
						throw new Error("Saved session view identity does not match transcript");
					session.view = {
						sessionId,
						leafEntryId: view.leafEntryId === null ? null : requiredString(view, "leafEntryId", 128),
					};
				}
				if (item.viewTail !== undefined) {
					if (!session.view || (item.viewTail !== null && typeof item.viewTail !== "string"))
						throw new Error("Invalid saved session view");
					session.viewTail = item.viewTail === null ? null : requiredString(item, "viewTail", 128);
				}
				// Persist user intent, never an observation of another process's ownership.
				if (item.manualRelease !== undefined) {
					if (item.manualRelease !== true) throw new Error("Invalid manual release state");
					session.manualRelease = true;
				}
				if (legacySessionId !== undefined) legacyRowIds.set(legacySessionId, session);
				return session;
			});
			if (
				new Set(projects.map(p => p.id)).size !== projects.length ||
				new Set(sessions.map(s => s.id)).size !== sessions.length
			)
				throw new Error("Duplicate desktop IDs");
			const released = catalog.released;
			if (
				released !== undefined &&
				(!Array.isArray(released) ||
					released.some(id => typeof id !== "string" || safeManagedCandidateSessionId(id) === undefined))
			)
				throw new Error("Invalid desktop catalog");
			const pendingBranches: PendingBranch[] = [];
			if (catalog.pendingBranches !== undefined) {
				if (!Array.isArray(catalog.pendingBranches)) throw new Error("Invalid desktop catalog");
				for (const value of catalog.pendingBranches) {
					const item = record(value);
					if (!item || (item.scope !== "managed" && item.scope !== "desktop"))
						throw new Error("Invalid pending branch");
					const file = item.file === undefined ? undefined : requiredString(item, "file");
					const sourceId = item.sourceId === undefined ? undefined : requiredString(item, "sourceId", 128);
					if (file) this.#sessionPath(file, item.scope);
					else if (!sourceId || !safeManagedCandidateSessionId(sourceId)) throw new Error("Invalid branch source");
					const sessionId = requiredString(item, "sessionId", 128);
					if (!released?.includes(sessionId)) throw new Error("Invalid branch exclusion");
					pendingBranches.push({
						projectId: identifier(item, "projectId"),
						scope: item.scope,
						file,
						sessionId,
						sourceId,
					});
				}
			}
			const pendingDeletes = catalog.pendingDeletes;
			let parsedPendingDeletes: PendingSessionDeletion[] | undefined;
			if (pendingDeletes !== undefined) {
				if (!Array.isArray(pendingDeletes)) throw new Error("Invalid desktop catalog");
				parsedPendingDeletes = pendingDeletes.map(value => {
					const item = record(value);
					if (!item) throw new Error("Invalid desktop catalog");
					const rawId = requiredString(item, "id", 128);
					const legacy = legacyRowIds.get(rawId);
					const id = ID.test(rawId) ? rawId : legacy ? legacy.id : crypto.randomUUID();
					const fallbackSessionId = legacy ? this.#transcriptIdentity(legacy) : undefined;
					const scope = item.scope === "desktop" || item.scope === "managed" ? item.scope : undefined;
					if (item.scope !== undefined && scope === undefined) throw new Error("Invalid desktop catalog");
					const deletion: PendingSessionDeletion = {
						id,
						file: requiredString(item, "file"),
						...(scope === undefined ? {} : { scope }),
						...(item.sessionId === undefined
							? fallbackSessionId === undefined
								? {}
								: { sessionId: fallbackSessionId }
							: { sessionId: sdkSessionId(item, "sessionId") }),
						...(item.transcriptFingerprint === undefined
							? {}
							: { transcriptFingerprint: requiredString(item, "transcriptFingerprint", 256) }),
					};
					this.#sessionPath(deletion.file, deletion.scope);
					return deletion;
				});
			}
			this.#catalog = {
				version: 1,
				projects,
				sessions,
				...(released?.length ? { released } : {}),
				...(pendingBranches.length ? { pendingBranches } : {}),
				...(parsedPendingDeletes?.length ? { pendingDeletes: parsedPendingDeletes } : {}),
			};
		}
		// Older catalogs did not store a directory identity. Pin the first available
		// canonical directory before any SDK consumer can use it; never replace a pin.
		let pinned = false;
		for (const project of this.#catalog.projects) {
			if (project.directoryIdentity) continue;
			project.directoryIdentity = await projectIdentity(project.path).catch(() => undefined);
			if (project.directoryIdentity) pinned = true;
		}
		if (pinned) await this.#save();
		await this.#replayPendingDeletions();
		await this.#recoverBranches();
		this.#control = await createEmbeddedAgentSession({
			cwd: this.dataDir,
			agentDir: this.agentDir,
			profileAuthority: "custom",
			storage: { persist: false },
			controlOnly: true,
		});
		this.#settings = this.#control.session.settings;
		this.#registry = this.#control.session.modelRegistry;
		this.#auth = this.#registry.authStorage;
		this.#unsubscribeAuth = this.#auth.onGenerationChanged(() => {
			// A normal OAuth refresh or config-key update rotates the key without going through a
			// desktop command. Learn it synchronously before provider output can contain it, but
			// do not publish from inside AuthStorage's notification.
			this.#rememberCredentials(false);
		});
		this.#authorization = new AuthorizationControls(this.#control.session);
		this.#providerSetup = new ProviderSetupControls(this.#control.session);
		this.#rememberCredentials();
		// The terminal refreshes the model catalog before applying the default preset;
		// without it a configured profile such as cdx-lhigh cannot resolve models that
		// only exist in the online catalog, and the app silently falls back.
		try {
			await this.#control.refreshModels("online");
		} catch {
			await this.#control.refreshModels("offline");
		}
	}
	/** Credential persistence is already committed; catalog refresh is a separate outcome. */
	#refreshModelCatalogs(targets: readonly EmbeddedAgentSessionResult[]): Promise<boolean> {
		const refresh = this.#catalogRefreshTail.then(async () => {
			const outcomes = await Promise.allSettled(
				targets.map(async factory => {
					const registry = factory.session.modelRegistry;
					try {
						await factory.refreshModels("offline");
						this.#failedCatalogRefreshes.delete(registry);
					} catch {
						this.#failedCatalogRefreshes.add(registry);
						throw new Error("Model catalog refresh failed");
					}
				}),
			);
			return outcomes.every(outcome => outcome.status === "fulfilled");
		});
		// Serialize refreshes so an older failure cannot overwrite a later success.
		this.#catalogRefreshTail = refresh.then(
			() => {},
			() => {},
		);
		return refresh;
	}
	#assertModelCatalogReady(registry: ModelRegistry): void {
		if (this.#failedCatalogRefreshes.has(registry))
			throw new Error("Model list refresh failed. Retry by reloading the list; saved credentials are preserved.");
	}
	/**
	 * `getAvailable` reports registration and credential presence. A failed session
	 * credential pin is separate SDK policy (`isSessionCredentialPinBlocking`, which
	 * mirrors `getApiKey` precedence over runtime/models.yml keys), so a blocked pin
	 * must not advertise models or admit a selection for that scope.
	 */
	#sessionModels(session: AgentSession): Model[] {
		return getEmbeddedAvailableModels(session);
	}
	#credentialSecrets(): Array<string | undefined> {
		return this.#auth!.collectSecretValues();
	}
	#rememberCredentials(publish = true): boolean {
		return this.#rememberSecrets(this.#credentialSecrets(), publish);
	}
	/**
	 * Every redaction (errors, transcripts, streams) masks the values registered here. Keyless local
	 * servers use placeholder values (`none`, `EMPTY`, `ollama`); those are not credentials, but any
	 * explicitly supplied or stored key is masked regardless of length. A value the stream redactor
	 * cannot hold is skipped rather than making every later stream fail; keys the app accepts are
	 * bounded far below that. Registers one credential set before publishing a single redacted
	 * generation, and invalidates active operator streams that projected the old secret set.
	 */
	#rememberSecrets(values: readonly (string | undefined)[], publish = true): boolean {
		let added = false;
		for (const value of values) {
			if (!value || !value.trim() || value.length > MAX_REDACTED_SECRET_LENGTH) continue;
			if (PLACEHOLDER_CREDENTIAL_VALUES.has(value.trim().toLowerCase())) continue;
			if (this.#secrets.has(value)) continue;
			this.#secrets.add(value);
			added = true;
		}
		if (!added && (!publish || !this.#credentialsPendingPublish)) return false;
		if (added) {
			this.#secretEpoch += 1;
			this.#invalidateAnswerStores();
			for (const live of this.#live.values()) live.operator?.invalidateRedaction();
		}
		if (!publish) {
			this.#credentialsPendingPublish = true;
			return false;
		}
		const shouldPublish = added || this.#credentialsPendingPublish;
		this.#credentialsPendingPublish = false;
		if (!shouldPublish) return false;
		if (!added) {
			this.#secretEpoch += 1;
			this.#invalidateAnswerStores();
			for (const live of this.#live.values()) live.operator?.invalidateRedaction();
		}
		// Revoke already displayed text even if credential persistence later fails.
		if (this.#closed || (!this.#live.size && !this.#readOnly.size)) return false;
		this.#publishSnapshot();
		for (const row of this.#catalog.sessions) {
			if (this.#pendingForks.has(row.id)) continue;
			if (this.#live.has(row.id) || this.#readOnly.has(row.id)) {
				this.#emit({ type: "session", session: this.#dto(row) });
			}
		}
		return true;
	}
	async #authorizationProviders(): Promise<AuthorizationProviderStatus[]> {
		const result = await this.#authorization!.execute("auth.providers.status", {});
		if (!isProviderStatusList(result)) throw new Error("Invalid authorization provider response");
		return result.filter(status => status.provider !== DESKTOP_EXCLUDED_ENROLLMENT);
	}
	/**
	 * Accounts, import and provider setup through the SDK's secure-local controls. A change to
	 * credentials or models.yml refreshes every live catalog and publishes a snapshot, as a saved
	 * key does, so model counts and Choose a model follow. Changes wait for an active sign-in: the
	 * setup service does not share the authorization slot. Keys sent here join the redaction set
	 * before anything can echo them.
	 */
	async #providerSetupRequest(
		method:
			| "auth.accounts.list"
			| "auth.accounts.remove"
			| "auth.import.discover"
			| "auth.import.apply"
			| "provider.presets.list"
			| "provider.preset.add"
			| "provider.custom.add"
			| "provider.endpoint.get"
			| "provider.endpoint.set",
		params: Record<string, unknown>,
	): Promise<unknown> {
		// The same bound as `auth.setKey`; an absent key is allowed (a preset that keeps its saved key).
		if (params.apiKey !== undefined) {
			const key = requiredString(params, "apiKey", MAX_API_KEY_LENGTH);
			this.#rememberSecrets([key, ...this.#credentialSecrets()]);
		}
		const authorization = this.#authorization!;
		const setup = this.#providerSetup!;
		const changes =
			method === "auth.accounts.remove" ||
			method === "auth.import.apply" ||
			method === "provider.preset.add" ||
			method === "provider.custom.add" ||
			method === "provider.endpoint.set";
		if (changes && (this.#authState?.status === "authorizing" || this.#authState?.status === "waiting"))
			throw new ProviderRequestFailure("busy", "Wait for account authorization to finish before changing providers");
		const refreshed = async (): Promise<boolean> => {
			this.#rememberCredentials();
			const ok = await this.#refreshModelCatalogs([
				this.#control!,
				...[...this.#live.values()].map(live => live.factory),
			]);
			this.#publishSnapshot();
			return ok;
		};
		try {
			switch (method) {
				case "auth.accounts.list": {
					const provider = requiredString(params, "provider", 100);
					const accounts = await authorization.execute(method, { provider });
					// The SDK's own removal rule: a listed row the local store cannot remove is a broker's.
					// This read is outside the SDK's fixed-text boundary, so its failure never crosses: the
					// accounts are offered for removal and the SDK's `broker_managed` refusal decides.
					let removable: ReadonlySet<string> | undefined;
					try {
						removable = new Set(
							this.#auth!.listCredentialRemovalTargets(resolveOAuthStorageProvider(provider)).map(target =>
								String(target.id),
							),
						);
					} catch {
						removable = undefined;
					}
					return projectAccounts(accounts, accountId => removable?.has(accountId) ?? true);
				}
				case "auth.accounts.remove": {
					const result = await authorization.execute(method, {
						provider: requiredString(params, "provider", 100),
						accountId: requiredString(params, "accountId", 256),
					});
					if (!isAccountRemoved(result)) throw new Error("Invalid account removal response");
					return projectAccountRemoved(result, await refreshed());
				}
				case "auth.import.discover":
					return projectImportCandidates(await authorization.execute(method, {}));
				case "auth.import.apply": {
					const ids = params.ids;
					if (!Array.isArray(ids) || !ids.length || ids.length > 16 || ids.some(id => typeof id !== "string"))
						throw new Error("Invalid import selection");
					const result = await authorization.execute(method, { ids: [...ids] });
					if (Array.isArray(result) || !("results" in result)) throw new Error("Invalid import response");
					return projectImportApplied(result, await refreshed());
				}
				case "provider.presets.list":
					return projectPresets(await setup.execute(method, {}));
				case "provider.endpoint.get": {
					const result = await setup.execute(method, { provider: requiredString(params, "provider", 100) });
					if (Array.isArray(result) || !("values" in result)) throw new Error("Invalid endpoint response");
					return projectEndpoint(result);
				}
				case "provider.preset.add":
				case "provider.custom.add":
				case "provider.endpoint.set": {
					const result = await setup.execute(method, { ...params });
					if (Array.isArray(result) || !("saved" in result)) throw new Error("Invalid provider setup response");
					return projectSetupSaved(result, await refreshed());
				}
			}
		} catch (error) {
			// On a broker-backed store the SDK refuses an add's pasted key with `unavailable`.
			const pastedKeyOnBroker =
				(method === "provider.preset.add" || method === "provider.custom.add") &&
				params.apiKey !== undefined &&
				this.#auth?.snapshotBacked === true;
			throw providerRequestFailure(error, pastedKeyOnBroker);
		}
	}
	#publishAuthorization(state: AuthorizationFlowState): DesktopAuthState {
		this.#rememberCredentials();
		const redact = (text: string) => this.#redact(text);
		const projected: DesktopAuthState = {
			id: state.id,
			provider: state.provider,
			status: state.status === "stored" ? (state.catalogRefreshed === false ? "error" : "complete") : state.status,
			...(state.url ? { url: state.url } : {}),
			...(state.verificationCode ? { verificationCode: state.verificationCode } : {}),
			// The provider's own instructions when it gave some, else the device code as prose.
			...(state.instructions
				? { instructions: redact(state.instructions) }
				: state.verificationCode
					? { instructions: `Verification code: ${state.verificationCode}` }
					: {}),
			// A warning is a pending answer with no prompt: dropping it leaves the flow waiting on
			// a confirmation the user was never shown. The SDK holds one pending answer at a time
			// and clears a confirmed warning a step after it resumes, so it is only answerable
			// while the flow waits without a prompt.
			...(state.warning && state.status === "waiting" && !state.prompt
				? { warning: { id: state.warning.id, message: this.#redact(state.warning.message) } }
				: {}),
			...(state.prompt ? { prompt: projectAuthPrompt(state, redact) } : {}),
			...projectAuthFlowExtras(state, redact),
			...(state.error ? { error: this.#redact(state.error) } : {}),
			// Only this outcome says the flow saved credentials. The SDK's `stored` flag is current
			// presence (it also covers credentials that predate the flow), so it is never projected.
			...(state.status === "stored" && state.catalogRefreshed === false
				? { error: "Credentials were saved, but model catalog refresh failed", catalogRefreshed: false as const }
				: {}),
		};
		if (JSON.stringify(projected) !== JSON.stringify(this.#authState)) {
			this.#authState = projected;
			this.#emit({ type: "auth", auth: projected });
		}
		return structuredClone(projected);
	}
	async #authorizationFlow(
		operation: "auth.start" | "auth.read" | "auth.answer" | "auth.cancel",
		input: Record<string, unknown>,
	): Promise<DesktopAuthState> {
		let epoch = this.#authEpoch;
		if (operation === "auth.start" && this.#authStarting)
			throw new Error("An authorization flow is already starting");
		if (operation === "auth.start") this.#authStarting = true;
		let result: AuthorizationFlowState;
		try {
			const response = await this.#authorization!.execute(operation, input);
			if (Array.isArray(response) || !("id" in response)) throw new Error("Invalid authorization flow response");
			result = response;
			// A rejected start never revokes the accepted predecessor's poll/publication.
			if (operation === "auth.start") {
				epoch = ++this.#authEpoch;
				if (this.#authPoll) clearTimeout(this.#authPoll);
				this.#authPoll = undefined;
			}
		} finally {
			if (operation === "auth.start") this.#authStarting = false;
		}
		const assertCurrent = () => {
			if (this.#closed || epoch !== this.#authEpoch) throw new Error("Authorization flow was replaced");
		};
		// Credential persistence can precede both status settlement and catalog refresh.
		// Revoke old projections before either wait, even if a newer flow superseded this one.
		if (result.stored || result.status === "stored") this.#rememberCredentials();
		assertCurrent();
		let observed = result;
		let settled = true;
		if (result.status === "stored" || result.status === "cancelled" || result.status === "error") {
			const status = await this.#authorization!.execute("auth.status", { provider: result.provider });
			assertCurrent();
			if (Array.isArray(status) || !("flow" in status)) throw new Error("Invalid authorization status response");
			settled = status.flow?.providerSettled !== false;
			// The SDK publishes credential commitment before its catalog-refresh task settles.
			if (result.status === "stored" && !settled) observed = { ...result, status: "authorizing" };
		}
		// A keyless local server completes without storing anything; its models still need the refresh.
		if (
			(result.stored || result.status === "stored") &&
			settled &&
			result.status !== "authorizing" &&
			result.status !== "waiting"
		) {
			if (this.#authCatalogRefresh?.id !== result.id) {
				this.#authCatalogRefresh = {
					id: result.id,
					task: this.#refreshModelCatalogs([...this.#live.values()].map(live => live.factory)),
				};
			}
			const refreshed = await this.#authCatalogRefresh.task;
			assertCurrent();
			if (result.status === "stored") {
				if (result.catalogRefreshed === false) this.#failedCatalogRefreshes.add(this.#registry!);
				else this.#failedCatalogRefreshes.delete(this.#registry!);
				observed = { ...result, catalogRefreshed: result.catalogRefreshed !== false && refreshed };
			}
			// Include credentials added during refresh, then publish the updated catalog.
			if (!this.#rememberCredentials()) this.#publishSnapshot();
		}
		// Publish completion only after every borrowed live registry has recorded its own refresh outcome.
		const state = this.#publishAuthorization(observed);
		if (
			!this.#closed &&
			(!settled || state.status === "authorizing" || state.status === "waiting") &&
			!this.#authPoll
		) {
			this.#authPoll = setTimeout(() => {
				if (epoch !== this.#authEpoch) return;
				this.#authPoll = undefined;
				if (
					this.#closed ||
					epoch !== this.#authEpoch ||
					this.#authState?.id !== state.id ||
					this.#authPolling.has(epoch)
				)
					return;
				this.#authPolling.add(epoch);
				const task = this.#authorizationFlow("auth.read", { flowId: state.id });
				this.#tasks.add(task);
				void task
					.catch(() => {
						if (!this.#closed && epoch === this.#authEpoch && this.#authState?.id === state.id)
							this.#publishAuthorization({
								id: state.id,
								provider: state.provider,
								status: "error",
								stored: false,
								error: "Authorization state is no longer available",
							});
					})
					.finally(() => {
						this.#authPolling.delete(epoch);
						this.#tasks.delete(task);
					});
			}, 100);
		}
		return state;
	}
	#storageRoot(scope: SessionScope | undefined): string {
		return scope === "managed" ? this.#managedSessionsRoot : path.join(this.dataDir, "sessions");
	}
	#sessionPath(relative: string, scope?: SessionScope): string {
		const root = this.#storageRoot(scope);
		if (scope === "managed" && !this.#managedSessionsRoot)
			throw new Error("Managed session storage is not initialized");
		const resolved = path.resolve(root, relative);
		if (path.isAbsolute(relative) || !resolved.startsWith(`${root}${path.sep}`))
			throw new Error("Invalid session file");
		return resolved;
	}
	/** Read-only destination identity for owned-file checks; writer admission stays inside the SDK. */
	async #sessionDirectory(cwd: string, metadata: SavedSession): Promise<string> {
		if (metadata.scope !== "managed") return path.join(this.dataDir, "sessions", metadata.projectId);
		const result = await resolveManagedSessionScope({ cwd, agentDir: this.agentDir });
		if (result.kind !== "resolved")
			throw new Error(`Managed session storage is unavailable for this workspace: ${result.message}`);
		return result.scope.directoryPath;
	}
	/** Saves enqueued during a tentative catalog mutation must not publish it if it rolls back. */
	readonly #pendingCatalogRollbacks = new Set<{ rollback?: (catalog: Catalog) => void }>();
	// A new row participates in live coordination, but another request must not
	// persist it until the SDK has materialized the transcript and its identity.
	readonly #creating = new Set<string>();
	/** Writes the catalog. A failure is kept for `close()` to report. */
	#save(): Promise<void> {
		const catalog = this.#catalog;
		let content = JSON.stringify(
			this.#creating.size === 0
				? catalog
				: { ...catalog, sessions: catalog.sessions.filter(row => !this.#creating.has(row.id)) },
		);
		const rollbacks = [...this.#pendingCatalogRollbacks].reverse();
		const save = this.#saving.then(async () => {
			// Repair only failed mutations in this snapshot. Serializing the live catalog here
			// would prematurely commit unrelated changes enqueued after this save.
			if (rollbacks.some(removal => removal.rollback)) {
				const snapshot: Catalog = JSON.parse(content);
				for (const removal of rollbacks) removal.rollback?.(snapshot);
				content = JSON.stringify(snapshot);
			}
			await writeDesktopState(this.dataDir, "catalog", content);
		});
		// Keep the queue drain separate from failure history: a later successful
		// rollback or teardown write cannot erase an earlier persistence failure.
		this.#saving = save.catch(error => {
			this.#saveFailures.push(error);
		});
		return save;
	}
	#answers = new WeakMap<LiveSession | ReadOnlyView, AssistantBodies>();
	#historyAnswers = new WeakMap<LiveSession | ReadOnlyView, AssistantBodies>();
	/** Which owner token issued each history-page body reference, by session, message and chunk hash. */
	#historyRefs = new Map<string, Map<string, Map<string, symbol>>>();
	#answerStore(owner: LiveSession | ReadOnlyView, sessionId: string, history = false): AssistantBodies {
		const cache = history ? this.#historyAnswers : this.#answers;
		let store = cache.get(owner);
		if (!store || store.secretEpoch !== this.#secretEpoch) {
			store = new AssistantBodies(sessionId, this.#secretEpoch);
			cache.set(owner, store);
		}
		return store;
	}
	/** Drops projections of an older redaction generation before any frame shows the new one. */
	#invalidateAnswerStores(): void {
		clearAssistantRedactions();
		this.#historyRefs.clear();
		for (const owner of [...this.#live.values(), ...this.#retiredLive, ...this.#readOnly.values()]) {
			this.#answers.delete(owner);
			this.#historyAnswers.delete(owner);
		}
	}
	/** Removes history references issued by one discarded or replaced view. */
	#forgetHistoryToken(sessionId: string, token: symbol): void {
		const messages = this.#historyRefs.get(sessionId);
		if (!messages) return;
		for (const [messageId, hashes] of messages) {
			for (const [hash, issued] of hashes) if (issued === token) hashes.delete(hash);
			if (!hashes.size) messages.delete(messageId);
		}
		if (!messages.size) this.#historyRefs.delete(sessionId);
	}
	#discardOwner(sessionId: string, owner: LiveSession | ReadOnlyView): void {
		clearAssistantRedactions();
		this.#answers.delete(owner);
		this.#historyAnswers.delete(owner);
		this.#forgetHistoryToken(sessionId, owner.viewOwnerToken);
	}
	/** A live owner that can still issue or serve projections; retired or disposed owners never can. */
	#activeLive(sessionId: string): LiveSession | undefined {
		const live = this.#live.get(sessionId);
		return live && !this.#retiredLive.has(live) && !live.sdk.sessionLifecycle.disposed ? live : undefined;
	}
	/** Evicts references whose owner, body page, or redaction generation the body store dropped. */
	#pruneHistoryRefs(metadata: SavedSession): void {
		const messages = this.#historyRefs.get(metadata.id);
		if (!messages) return;
		const stores = new Map<symbol, Map<string, Set<string>>>();
		const liveChunks = (owner: LiveSession | ReadOnlyView): Map<string, Set<string>> => {
			let chunks = stores.get(owner.viewOwnerToken);
			if (!chunks) {
				chunks = this.#historyAnswers.get(owner)?.liveChunks() ?? new Map<string, Set<string>>();
				stores.set(owner.viewOwnerToken, chunks);
			}
			return chunks;
		};
		for (const [messageId, hashes] of messages) {
			for (const [hash, token] of hashes) {
				const owner = this.#historyOwner(metadata, token);
				if (!owner || !liveChunks(owner).get(messageId)?.has(hash)) hashes.delete(hash);
			}
			if (!hashes.size) messages.delete(messageId);
		}
		if (!messages.size) this.#historyRefs.delete(metadata.id);
	}
	/** Resolves the current view of this conversation when it still matches a history reference's owner token. */
	#historyOwner(metadata: SavedSession, token: symbol): LiveSession | ReadOnlyView | undefined {
		const live = this.#activeLive(metadata.id);
		if (live?.viewOwnerToken === token) return live;
		const readOnly = this.#readOnly.get(metadata.id);
		if (readOnly?.viewOwnerToken === token && (!live || !this.#writable(metadata))) return readOnly;
		return undefined;
	}
	/** Retains one history page and binds its references to the owner token that projected it. */
	#retainHistoryPage(owner: LiveSession | ReadOnlyView, metadata: SavedSession, page: DesktopMessage[]): void {
		this.#answerStore(owner, metadata.id, true).retain(page);
		const token = owner.viewOwnerToken;
		let messages = this.#historyRefs.get(metadata.id);
		if (!messages) {
			messages = new Map();
			this.#historyRefs.set(metadata.id, messages);
		}
		for (const message of page) {
			const ref = message.bodyRef;
			if (!ref) continue;
			let hashes = messages.get(message.id);
			if (!hashes) {
				hashes = new Map();
				messages.set(message.id, hashes);
			}
			for (const hash of ref.chunks) hashes.set(hash, token);
		}
		this.#pruneHistoryRefs(metadata);
	}
	/** Reads a history-page body from the owner that issued its reference, rejecting a disposed or replaced view. */
	#readHistoryBody(metadata: SavedSession, params: Record<string, unknown>): { text: string } {
		const { id } = metadata;
		const messageId = params.messageId;
		const hash = params.hash;
		if (typeof messageId === "string" && typeof hash === "string") {
			const token = this.#historyRefs.get(id)?.get(messageId)?.get(hash);
			if (token !== undefined) {
				const owner = this.#historyOwner(metadata, token);
				if (!owner) {
					throw new Error("This answer has changed. Reload the conversation.");
				}
				return this.#answerStore(owner, id, true).read(params);
			}
		}
		const owner = !this.#writable(metadata)
			? this.#readOnly.get(id)
			: (this.#activeLive(id) ?? this.#readOnly.get(id));
		if (!owner) throw new Error("Session not open");
		// An unrecorded history reference is stale; it never falls back to the current owner's store.
		if (typeof messageId === "string" && typeof hash === "string") {
			throw new Error("This answer has changed. Reload the conversation.");
		}
		return this.#answerStore(owner, id, true).read(params);
	}
	#dto(metadata: SavedSession, messageBudget = 2_000_000): DesktopSession {
		const live = this.#activeLive(metadata.id);
		const readOnly = live ? undefined : this.#readOnly.get(metadata.id);
		const question = [...this.#questions.values()].find(item => item.question.sessionId === metadata.id)?.question;
		const gates = live?.activityUpdate?.activity.sessionState?.gates;
		const awaitingGate = gates?.available && gates.pending.length > 0;
		// The real transcript. Notices and other Host-synthesized rows join only the display copy
		// below. Status never reads either list: it must not depend on whether a row is loaded.
		const owner = live ?? readOnly;
		const bodies = owner ? this.#answerStore(owner, metadata.id) : undefined;
		const transcript = live
			? projectMessages(
					live.streamingMessage ? [...live.sdk.messages, live.streamingMessage] : live.sdk.messages,
					text => this.#redact(text),
					messageBudget,
					{
						sessionGeneration: live.sdk.sessionLifecycle.generation,
						streamingMessage: live.streamingMessage,
						revision: entryId => this.#revisions(live).revision(live.sdk, entryId),
						secrets: this.#secrets,
					},
					bodies?.project,
				)
			: readOnly
				? // Display only: no copy, edit or revision authority without a live writer.
					projectMessages(readOnly.messages, text => this.#redact(text), messageBudget, undefined, bodies?.project)
				: [];
		const notices = (live?.notices ?? []).map(({ anchor, message }) => ({
			anchor,
			message: {
				...message,
				text: this.#redact(message.text),
				...(message.toolName === undefined ? {} : { toolName: this.#redact(message.toolName) }),
				...(message.blocks === undefined
					? {}
					: {
							blocks: message.blocks.map(block => {
								if (block.type === "text" || block.type === "thinking")
									return { ...block, text: this.#redact(block.text) };
								if (block.type === "image-unavailable") return { ...block, reason: this.#redact(block.reason) };
								return this.#redact(block.data) === block.data
									? block
									: {
											type: "image-unavailable" as const,
											reason: "Image preview is unavailable for security reasons.",
										};
							}),
						}),
			},
		}));
		// Notices sit where they were raised rather than after every later turn.
		// Calls still running join the display copy too; they never count as transcript
		// and never take a place in its window.
		const fitted = fitDisplay(
			anchorNotices(transcript, notices),
			projectLiveToolCalls(live?.sdk, live?.streamingMessage, text => this.#redact(text), this.#secrets),
			messageBudget,
			bodies?.fit,
		);
		bodies?.retain(fitted.messages);
		const awaitedResultGeneration = live && this.#idle(live) ? live.sdk.queuedAwaitedResultGeneration : undefined;
		return {
			id: metadata.id,
			projectId: metadata.projectId,
			title: metadata.title,
			starred: metadata.starred,
			lastActivityAt: metadata.lastActivityAt ?? metadata.createdAt,
			status:
				question || awaitingGate
					? "waiting"
					: live && (live.busy || live.sdk.isStreaming || live.operator?.isBusy())
						? "running"
						: live?.error
							? "error"
							: this.#endedTurns.has(metadata.id)
								? "done"
								: "idle",
			...(live?.sdk.model ? { model: `${live.sdk.model.provider}/${live.sdk.model.id}` } : {}),
			thinking: projectDesktopThinking(live?.sdk),
			operatorRunning: live?.operator?.isBusy() ?? false,
			controlGeneration: live?.sdk.sessionLifecycle.generation ?? null,
			secretEpoch: this.#secretEpoch,
			...(live ? { writerId: live.writerId } : {}),
			...(live ? { promptEditing: true as const } : {}),
			...(live ? { mediaInput: { video: live.sdk.canReadVideo(), audio: live.sdk.canReadAudio() } } : {}),
			imageInput: live
				? {
						supported: live.sdk.model?.input.includes("image") === true,
						blocked: live.sdk.settings.get("images.blockImages"),
					}
				: null,
			messages: fitted.messages,
			...(readOnly && (fitted.truncated || countVisibleMessages(readOnly.messages) > HISTORY_LIMIT)
				? { historyTruncated: true }
				: {}),
			...(live &&
			(fitted.truncated ||
				countVisibleMessages(live.sdk.messages) +
					(live.streamingMessage ? countVisibleMessages([live.streamingMessage]) : 0) +
					live.notices.length >
					HISTORY_LIMIT)
				? { historyTruncated: true }
				: {}),
			...(question ? { question } : {}),
			...projectTodos(live?.sdk, text => this.#redact(text)),
			...projectGoal(live?.sdk, text => this.#redact(text)),
			...(live && live.queued.size > 0 ? { queued: [...live.queued.values()].map(item => ({ ...item.dto })) } : {}),
			...(awaitedResultGeneration !== undefined ? { awaitedResultGeneration } : {}),
			...(live ? { busyPromptMode: busyPromptMode(live) } : {}),
			...(live?.error ? { error: live.error, errorOwner: live.errorOwner } : {}),
			// A row not placed in the shared store yet has no transcript to connect to.
			connection: this.#connectionDto(metadata),
		};
	}
	#connection(metadata: SavedSession): DesktopSessionConnection["state"] {
		if (this.#held.has(metadata.id)) return "held";
		return metadata.manualRelease || this.#released.has(metadata.id) ? "released" : "connected";
	}
	#connectionDto(metadata: SavedSession): DesktopSessionConnection {
		if (metadata.managed) {
			const reason = this.#unplaced.get(metadata.id);
			return reason ? { state: "unavailable", reason } : { state: "unavailable" };
		}
		const state = this.#connection(metadata);
		const named = (holder: SessionOwnerHolder | undefined) =>
			holder ? { surface: holder.surface, pid: holder.pid } : undefined;
		if (state === "held") {
			const holder = named(this.#held.get(metadata.id)?.holder);
			return {
				state,
				...(holder ? { holder } : {}),
				...(this.#handover.has(metadata.id) ? { handover: true as const } : {}),
			};
		}
		if (state === "released") {
			const closedBy = named(this.#released.get(metadata.id));
			return closedBy ? { state, closedBy } : { state };
		}
		return { state };
	}
	#pendingDeletion(metadata: SavedSession): PendingSessionDeletion | undefined {
		return this.#catalog.pendingDeletes?.find(item => item.id === metadata.id);
	}
	#hasPendingDeletion(metadata: SavedSession): boolean {
		return this.#pendingDeletion(metadata) !== undefined;
	}
	/** The app may open its own writer for this conversation. */
	#writable(metadata: SavedSession, intent?: "reconnect"): boolean {
		return (
			!this.#releasing.has(metadata.id) &&
			!this.#hasPendingDeletion(metadata) &&
			!this.#held.has(metadata.id) &&
			!this.#released.has(metadata.id) &&
			(!metadata.manualRelease || intent === "reconnect")
		);
	}
	#notWritable(metadata: SavedSession): ConnectionRefusal {
		if (this.#releasing.has(metadata.id)) return new ConnectionRefusal("releasing", RELEASING);
		if (this.#hasPendingDeletion(metadata)) return new ConnectionRefusal("unavailable", PENDING_DELETE_TEXT);
		if (this.#connection(metadata) === "released") return new ConnectionRefusal("released", RELEASED);
		return new HeldElsewhere(this.#held.get(metadata.id)?.holder);
	}
	/**
	 * The SDK refused to open this conversation because another process holds its claim: remember
	 * the refusal and show the conversation read-only from its transcript. Whether Continue here can
	 * take it over is looked up afterwards, off the request (a host may take seconds to publish).
	 */
	async #markHeld(metadata: SavedSession, error: SessionHeldError): Promise<HeldElsewhere> {
		const previous = this.#held.get(metadata.id);
		this.#held.set(metadata.id, error);
		this.#released.delete(metadata.id);
		if (previous?.holder?.pid !== error.holder?.pid) {
			this.#handover.delete(metadata.id);
			void this.#lookUpHandover(metadata, error);
		}
		await this.#loadReadOnly(metadata).catch(() => {});
		this.#emitRow(metadata);
		this.#scheduleHeldProbe();
		return new HeldElsewhere(error.holder);
	}
	/** A full session frame for a row still in the catalog. */
	#emitRow(metadata: SavedSession): void {
		if (!this.#closed && this.#catalog.sessions.includes(metadata))
			this.#emit({ type: "session", session: this.#dto(metadata) });
	}
	/** Whether the holder `error` names is a broker-launched host Continue here can close between turns. */
	async #lookUpHandover(metadata: SavedSession, error: SessionHeldError): Promise<void> {
		let check: SessionHandoverCheck;
		try {
			check = await checkSessionHandover(error, this.agentDir);
		} catch {
			return;
		}
		// Only the refusal this lookup was for: a later one looks up its own holder.
		if (this.#closed || this.#held.get(metadata.id) !== error) return;
		if (!check.error) return this.#letGo(metadata);
		// The check names who holds it now, which may be a newer holder: the row, and the refusal a
		// Continue here hands over from, are that one's, together with whether it can be handed over.
		this.#held.set(metadata.id, check.error);
		if (check.target) this.#handover.add(metadata.id);
		else this.#handover.delete(metadata.id);
		this.#emitRow(metadata);
	}
	/**
	 * While the selected conversation is held, check every few seconds whether its holder has let
	 * go. One probe takes nothing and writes nothing.
	 */
	#scheduleHeldProbe(): void {
		if (this.#heldProbe || this.#closed) return;
		const selected = this.#selected;
		if (!selected || !this.#held.has(selected)) return;
		this.#heldProbe = setTimeout(() => {
			this.#heldProbe = undefined;
			void this.#probeHeld().finally(() => this.#scheduleHeldProbe());
		}, HELD_PROBE_MS);
		this.#heldProbe.unref?.();
	}
	/** Checks the selected held conversation now: a holder that let go leaves it released here. */
	async #probeHeld(): Promise<void> {
		const metadata = this.#catalog.sessions.find(session => session.id === this.#selected);
		const refusal = metadata && this.#held.get(metadata.id);
		if (!metadata || !refusal) return;
		const owner = async () =>
			(await probeSessionOwners([refusal.sessionId]).catch(() => undefined))?.get(refusal.sessionId);
		let probe = await owner();
		// Read after the ownership probe so a terminal's final rename precedes the last refresh.
		if (this.#closed || this.#held.get(metadata.id) !== refusal) return;
		const refreshTitle = () =>
			this.#refreshHeldTitle(metadata, refusal).catch(error => {
				logger.debug("Desktop could not refresh a held title", { error: this.#diagnostic(error) });
			});
		await refreshTitle();
		// A different terminal could have claimed the session during the metadata read.
		if (probe?.state === "free" || (probe?.state === "held" && probe.self)) {
			probe = await owner();
			// A short-lived second writer can finish entirely between the two owner probes.
			if (probe?.state === "free" && this.#held.get(metadata.id) === refusal && !this.#closed) await refreshTitle();
		}
		if (this.#closed || this.#held.get(metadata.id) !== refusal || !probe) return;
		if (probe.state === "free" || (probe.state === "held" && probe.self)) return this.#letGo(metadata);
		// Another process took it meanwhile: name that one instead.
		if (probe.state === "held" && probe.holder && probe.holder.pid !== refusal.holder?.pid)
			await this.#markHeld(metadata, new SessionHeldError(refusal.sessionId, probe.holder));
	}
	/** Unchanged held conversations cost one stat, not another workspace inventory or a writer. */
	async #refreshHeldTitle(row: SavedSession, refusal: SessionHeldError): Promise<void> {
		const project = this.#catalog.projects.find(item => item.id === row.projectId);
		const { file, scope } = row;
		if (!project || project.closed || !file || this.#hasPendingDeletion(row)) return;
		const stamp = await this.#transcriptFingerprint(file, scope);
		if (!stamp || stamp === this.#heldTitleStamp.get(refusal)) return;
		const match = await readEmbeddedSessionMetadata(this.#sessionPath(file, scope));
		if (!match?.cwd || match.id !== refusal.sessionId || pathIdentityKey(match.cwd) !== pathIdentityKey(project.path))
			return;
		if (
			(await this.#transcriptFingerprint(file, scope)) !== stamp ||
			this.#closed ||
			project.closed ||
			this.#held.get(row.id) !== refusal ||
			this.#catalogRow(row.id) !== row ||
			row.file !== file ||
			row.scope !== scope ||
			this.#hasPendingDeletion(row)
		)
			return;
		this.#heldTitleStamp.set(refusal, stamp);
		const title = match.title?.trim().slice(0, 200);
		if (!title || title === row.title) return;
		row.title = title;
		this.#emitRow(row);
	}
	/** The holder let go: the row is released, naming who closed it, until Continue here takes it. */
	#letGo(metadata: SavedSession): void {
		const refusal = this.#held.get(metadata.id);
		this.#held.delete(metadata.id);
		this.#handover.delete(metadata.id);
		this.#released.set(metadata.id, refusal?.holder);
		this.#emitRow(metadata);
	}
	/**
	 * Continue here: take the conversation in this app. A broker-launched host that holds it is
	 * closed between turns first; any other holder is asked about again, as a select does.
	 */
	async #continue(metadata: SavedSession): Promise<DesktopSession> {
		const refusal = this.#held.get(metadata.id);
		let cover: SessionOwnerClaim | undefined;
		/** The broker-launched holder was closed for this Continue here. */
		let handedOver = false;
		if (refusal && this.#handover.has(metadata.id)) {
			const outcome = await handOverSession(refusal, this.agentDir, resolveSessionOwnership(APP_OWNER));
			if (outcome.kind === "refused") throw new Error(outcome.message);
			cover = outcome.claim;
			handedOver = true;
		}
		const handover = this.#handover.has(metadata.id);
		const released = this.#released.has(metadata.id) ? { holder: this.#released.get(metadata.id) } : undefined;
		try {
			this.#held.delete(metadata.id);
			this.#handover.delete(metadata.id);
			this.#released.delete(metadata.id);
			const live = await this.#open(metadata, "reconnect");
			const previousReadOnly = this.#readOnly.get(metadata.id);
			this.#readOnly.delete(metadata.id);
			if (previousReadOnly) this.#discardOwner(metadata.id, previousReadOnly);
			this.#publish(live);
		} catch (error) {
			// Still (or again) held: an answer, shown by the row itself.
			if (!(error instanceof HeldElsewhere)) {
				// Any other failure opened nothing. A row nothing re-marked meanwhile keeps the state it
				// had: a holder the handover just closed lets the row go, as the held probe would; any
				// other held card (or released state) stays, and Continue here can be tried again.
				const untouched =
					!this.#held.has(metadata.id) && !this.#handover.has(metadata.id) && !this.#released.has(metadata.id);
				if (untouched && handedOver && refusal) {
					this.#released.set(metadata.id, refusal.holder);
				} else if (untouched) {
					if (refusal) this.#held.set(metadata.id, refusal);
					if (refusal && handover) this.#handover.add(metadata.id);
					if (released) this.#released.set(metadata.id, released.holder);
				}
				this.#scheduleHeldProbe();
				this.#emitRow(metadata);
				throw error;
			}
		} finally {
			// The handover's claim covered the gap until the app's own open claimed; that open shares it.
			cover?.release();
		}
		return this.#dto(metadata);
	}
	snapshot(): DesktopSnapshot {
		// A snapshot replaces the entire displayed transcript. Keep the foreground projection
		// identical to a session frame; only background rows share the compact history budget.
		const compactBudget = Math.floor(500_000 / Math.max(1, this.#catalog.sessions.length));
		const snapshot: DesktopSnapshot = {
			protocolVersion: PROTOCOL_VERSION,
			projects: this.#catalog.projects.filter(project => !project.closed).map(publicProject),
			sessions: this.#catalog.sessions
				.filter(
					session =>
						!this.#pendingForks.has(session.id) &&
						this.#catalog.projects.some(project => project.id === session.projectId && !project.closed),
				)
				.map(session => this.#dto(session, session.id === this.#selected ? undefined : compactBudget)),
			models: this.#registry?.getAvailable().map(projectDesktopModel) ?? [],
			capabilities: CAPABILITIES.map(capability => ({ ...capability })),
			deliveries: this.#deliveries.list(),
		};
		// Leave room for the response envelope (including a JSON-escaped 128-unit request ID).
		const selected = snapshot.sessions.find(session => session.id === this.#selected);
		if (selected?.messages.length && Buffer.byteLength(JSON.stringify(snapshot)) > MAX_FRAME_BYTES - 1024) {
			const row = this.#catalogRow(selected.id);
			if (row) Object.assign(selected, this.#dto(row, compactBudget));
		}
		return snapshot;
	}
	#publishSnapshot(): void {
		this.#emit({ type: "snapshot", snapshot: this.snapshot() });
	}
	#publish(live: LiveSession): void {
		if (live.timer) clearTimeout(live.timer);
		live.timer = undefined;
		if (
			this.#live.get(live.metadata.id) !== live ||
			this.#retiredLive.has(live) ||
			live.sdk.sessionLifecycle.disposed
		)
			return;
		this.#refreshSessionServices(live);
		this.#emit({ type: "session", session: this.#dto(live.metadata) });
	}
	#activityUpdate(live: LiveSession, publish = false): DesktopActivityUpdate {
		this.#refreshSessionServices(live);
		const activity = live.activity.getSnapshot();
		if (!live.gatePresenter && activity.sessionState?.gates.available) {
			activity.sessionState.gates.pending = activity.sessionState.gates.pending.map(gate => ({
				...gate,
				answerable: false,
				reason: live.gateUnavailable ?? "No approval UI controller is connected to this session.",
			}));
		}
		const serialized = JSON.stringify(activity);
		if (serialized !== live.activitySerialized || !live.activityUpdate) {
			live.activitySerialized = serialized;
			live.activityUpdate = { sessionId: live.metadata.id, revision: ++this.#activityRevision, activity };
		}
		if (publish && live.activityPublishedRevision < live.activityUpdate.revision) {
			this.#emit({ type: "activity", update: live.activityUpdate });
			live.activityPublishedRevision = live.activityUpdate.revision;
		}
		return live.activityUpdate;
	}
	#scheduleActivity(live: LiveSession): void {
		if (this.#closed || this.#live.get(live.metadata.id) !== live) return;
		live.activityTimer ??= setTimeout(() => {
			live.activityTimer = undefined;
			if (this.#closed || this.#live.get(live.metadata.id) !== live) return;
			this.#activityUpdate(live, true);
			this.#publish(live);
		}, 75);
	}
	#schedule(live: LiveSession): void {
		if (this.#closed || this.#live.get(live.metadata.id) !== live) return;
		live.timer ??= setTimeout(() => this.#publish(live), 75);
	}
	#metadata(params: Record<string, unknown>): SavedSession {
		const id = identifier(params, "sessionId");
		const metadata = this.#catalog.sessions.find(session => session.id === id);
		if (!metadata) throw new Error("Session not found");
		// A closed workspace's conversations stay on disk but are not addressable until it reopens.
		if (this.#catalog.projects.find(project => project.id === metadata.projectId)?.closed)
			throw new Error("Workspace is closed. Open the folder again to use this conversation.");
		return metadata;
	}
	async #open(metadata: SavedSession, intent?: "reconnect"): Promise<LiveSession> {
		const project = this.#catalog.projects.find(row => row.id === metadata.projectId);
		if (!project) throw new Error("Project directory unavailable");
		await verifyProject(project);
		// Every conversation in the shared store, whichever surface created it, opens the way the
		// terminal opens its own transcripts, with no exclusivity the terminal itself does not
		// provide; listing one grants nothing. A row not placed in the store yet has nothing to open.
		if (metadata.managed) throw new ConnectionRefusal("unavailable", UNPLACED);
		// Every path that would open the app's own writer passes here; reads of a released
		// conversation are answered from its transcript before they reach it.
		if (!this.#writable(metadata, intent)) throw this.#notWritable(metadata);
		// The app was letting go of it on its own: open it again once that has finished.
		for (
			let releasing = this.#autoReleasing.get(metadata.id);
			releasing;
			releasing = this.#autoReleasing.get(metadata.id)
		)
			await releasing;
		if (!this.#writable(metadata, intent)) throw this.#notWritable(metadata);
		const pending = this.#opening.get(metadata.id);
		if (pending) return pending;
		const existing = this.#live.get(metadata.id);
		if (existing) {
			if (this.#retiredLive.has(existing) || existing.sdk.sessionLifecycle.disposed)
				throw new Error("Session changed. Select the conversation again.");
			this.#refreshSessionServices(existing);
			return existing;
		}
		const promise = this.#load(metadata, intent);
		this.#opening.set(metadata.id, promise);
		try {
			return await promise;
		} finally {
			this.#opening.delete(metadata.id);
		}
	}
	async #load(metadata: SavedSession, intent?: "reconnect"): Promise<LiveSession> {
		if (metadata.manualRelease && intent !== "reconnect") throw this.#notWritable(metadata);
		// A conversation this load creates has no catalog transcript yet; if it never
		// publishes, its transcript must not survive as a conversation the user never got.
		const createdHere = metadata.file === undefined;
		let candidate: SessionCandidate;
		try {
			candidate = await this.#constructCandidate(metadata);
		} catch (error) {
			// One writer at a time: the SDK claims the transcript as it opens it, and refuses, before
			// writing anything, one another process holds. That conversation is shown read-only.
			if (error instanceof SessionHeldError && !createdHere) throw await this.#markHeld(metadata, error);
			// An AggregateError means the candidate's disposal is unproven; the SDK may still
			// own that transcript, so it must be left alone.
			if (!createdHere || error instanceof AggregateError) throw error;
			try {
				await this.#discardUnpublishedTranscript(metadata);
			} catch (cleanup) {
				throw new AggregateError([error, cleanup], "Session construction and owned cleanup failed");
			}
			throw error;
		}
		const previousTitle = metadata.title;
		const manualRelease = metadata.manualRelease;
		try {
			const live = this.#publishCandidate(candidate);
			// The app holds the conversation's claim now.
			this.#held.delete(metadata.id);
			this.#handover.delete(metadata.id);
			this.#released.delete(metadata.id);
			if (intent === "reconnect") delete metadata.manualRelease;
			const title = live.sdk.sessionManager.getSessionName();
			if (title) metadata.title = title.slice(0, 200);
			this.#creating.delete(metadata.id);
			await this.#save();
			if (metadata.title !== previousTitle) this.#publishSnapshot();
			return live;
		} catch (error) {
			// The rename may already have published the row, even if its directory sync
			// rejected. Keep it out of later snapshots while the writer retires.
			const publicationAttempted = createdHere && !this.#creating.has(metadata.id);
			if (publicationAttempted) this.#creating.add(metadata.id);
			metadata.title = previousTitle;
			if (manualRelease) {
				metadata.manualRelease = true;
				this.#released.set(metadata.id, undefined);
			}
			const live = this.#live.get(metadata.id);
			if (live) {
				this.#rolledBackPublications.add(live);
				this.#retiredLive.add(live);
			}
			this.#live.delete(metadata.id);
			const failures: unknown[] = [error];
			let released = false;
			try {
				if (live) {
					this.#candidates.delete(candidate);
					await this.#disposeLive(live);
				} else await this.#disposeCandidate(candidate);
				released = true;
			} catch (cleanup) {
				failures.push(cleanup);
			}
			// Only a proven-stopped writer may have its unpublished transcript removed.
			if (createdHere && released) {
				try {
					// Serialize compensation behind every earlier snapshot. If this fails,
					// retain the transcript: a crash may restore a catalog that still names it.
					if (publicationAttempted) await this.#save();
					await this.#discardUnpublishedTranscript(metadata);
				} catch (cleanup) {
					failures.push(cleanup);
				}
			}
			if (failures.length > 1) throw new AggregateError(failures, "Session publication and owned cleanup failed");
			throw error;
		}
	}
	/** Records the workspace a session's recorded directory resolves to, when that is this project. */
	async #noteDirectory(cwd: string, project: DesktopProject): Promise<void> {
		if (cwd === project.path || this.#directories.has(cwd)) return;
		if (pathIdentityKey(cwd) === pathIdentityKey(project.path)) this.#directories.set(cwd, project.path);
	}
	/** Whether a session's recorded directory is this workspace's directory, whatever its spelling. */
	#inProject(project: DesktopProject, cwd: string): boolean {
		return cwd === project.path || this.#directories.get(cwd) === project.path;
	}
	/** Remove the transcript this host created for a conversation that never published. */
	async #discardUnpublishedTranscript(metadata: SavedSession): Promise<void> {
		const file = metadata.file;
		const scope = metadata.scope;
		const sessionId = metadata.sessionId;
		if (!file) return;
		metadata.file = undefined;
		metadata.scope = undefined;
		metadata.sessionId = undefined;
		if (!sessionId) throw new Error("Missing unpublished session identity");
		await this.#deleteTranscript(file, scope, sessionId);
	}
	/**
	 * Remove one transcript plus its artifacts. A managed transcript is deleted through
	 * the SDK's own contract, which verifies identity and refuses a stale path instead of
	 * unlinking whatever now sits at that name. The trusted expected session id is required;
	 * callers that lack it must preserve the transcript instead of asking the SDK to unlink it.
	 */
	async #deleteTranscript(
		file: string,
		scope: SessionScope | undefined,
		expectedSessionId: string,
		fingerprint?: string,
	): Promise<void> {
		if (!expectedSessionId) throw new Error("Missing transcript identity for deletion");
		const pathname = this.#sessionPath(file, scope);
		const expectedIdentity =
			fingerprint === undefined ? undefined : await this.#deletionIdentity(pathname, fingerprint);
		await deleteEmbeddedSession(pathname, {
			...deleteOptions(scope),
			expectedSessionId,
			expectedIdentity,
		});
	}
	/** A catalog row whose transcript was removed by another surface. */
	async #transcriptMissing(metadata: SavedSession): Promise<boolean> {
		if (!metadata.file) return false;
		try {
			await fs.stat(this.#sessionPath(metadata.file, metadata.scope));
			return false;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
			throw error;
		}
	}
	/**
	 * Gives a row an earlier build saved without a transcript path its place in the shared store,
	 * if the store lists that transcript for this workspace now. `unlisted`: it is gone, or lies
	 * outside the store. `unavailable`: the listing failed, which proves nothing.
	 */
	async #place(metadata: SavedSession): Promise<"placed" | "unlisted" | "outside" | "unavailable"> {
		const project = this.#catalog.projects.find(item => item.id === metadata.projectId);
		if (!project) return "unlisted";
		let file: string | undefined;
		let outside = false;
		let listedId: string | undefined;
		try {
			await verifyProject(project);
			const { managed } = await listEmbeddedProjectSessions({
				cwd: project.path,
				agentDir: this.agentDir,
				directory: path.join(this.dataDir, "sessions", project.id),
			});
			const listed = managed.find(session => session.id === this.#transcriptIdentity(metadata));
			listedId = listed?.id;
			// As in discovery: the header must name this exact workspace directory, by the same test
			// the SDK applies when it opens the transcript.
			const inProject = !!listed?.cwd && pathIdentityKey(listed.cwd) === pathIdentityKey(project.path);
			file = listed && inProject ? await this.#sharedStorePath(listed.path) : undefined;
			// Listed for this workspace, but outside the shared store: the terminal resumes it.
			outside = !!listed && inProject && !file;
		} catch {
			return "unavailable";
		}
		// Another request, or a workspace refresh, placed or removed it while the listing ran.
		if (!metadata.managed) return "placed";
		if (!this.#catalog.sessions.includes(metadata)) return "unlisted";
		if (!file) {
			this.#noteUnplaced(metadata, outside ? "outside" : "missing");
			return outside ? "outside" : "unlisted";
		}
		const undo = this.#applyPlacement(metadata, file, listedId ?? this.#transcriptIdentity(metadata) ?? metadata.id);
		try {
			await this.#save();
		} catch (error) {
			undo();
			throw error;
		}
		this.#publishSnapshot();
		return "placed";
	}
	#transcriptIdentity(metadata: SavedSession): string | undefined {
		return metadata.sessionId ?? (metadata.managed ? metadata.id : undefined);
	}
	/** Bind the saved intent to the bytes the SDK will verify under the deletion claim. */
	async #deletionIdentity(pathname: string, fingerprint: string) {
		const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = nodeFs.constants;
		const file = await fs.open(pathname, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
		try {
			const stat = await file.stat();
			if (!stat.isFile() || this.#statFingerprint(stat) !== fingerprint)
				throw new Error("Transcript changed since deletion was requested");
			const { dev, ino, nlink, mtimeNs } = await file.stat({ bigint: true });
			const hash = new Bun.CryptoHasher("sha256");
			const buffer = Buffer.allocUnsafe(64 * 1024);
			for (let remaining = stat.size; remaining > 0; ) {
				const { bytesRead } = await file.read(buffer, 0, Math.min(remaining, buffer.length));
				if (!bytesRead) throw new Error("Transcript changed since deletion was requested");
				hash.update(buffer.subarray(0, bytesRead));
				remaining -= bytesRead;
			}
			if (this.#statFingerprint(await file.stat()) !== fingerprint)
				throw new Error("Transcript changed since deletion was requested");
			return { dev, ino, nlink, mtimeNs, size: stat.size, sha256: hash.digest("hex") };
		} finally {
			await file.close();
		}
	}
	#statFingerprint(stat: nodeFs.Stats): string {
		return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
	}
	async #transcriptFingerprint(file: string, scope?: SessionScope): Promise<string | undefined> {
		try {
			const stat = await fs.stat(this.#sessionPath(file, scope));
			return this.#statFingerprint(stat);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
	}
	async #transcriptSessionId(file: string, scope?: SessionScope): Promise<string | undefined> {
		try {
			const contents = await Bun.file(this.#sessionPath(file, scope))
				.slice(0, 64 * 1024)
				.text();
			const newline = contents.indexOf("\n");
			if (newline < 0) return undefined;
			const header = record(JSON.parse(contents.slice(0, newline)));
			return header?.type === "session" && typeof header.id === "string" ? header.id : undefined;
		} catch {
			return undefined;
		}
	}
	/**
	 * Whether an identity refusal proves the saved row stale: the transcript is now absent,
	 * or its header names a different conversation. A path that still names the expected
	 * conversation (an unsafe link, for example) proves nothing and keeps its row/receipts.
	 */
	async #staleTranscriptProven(
		file: string,
		scope: SessionScope | undefined,
		expectedSessionId: string,
	): Promise<boolean> {
		let resolved: string;
		try {
			resolved = this.#sessionPath(file, scope);
		} catch {
			return false;
		}
		try {
			const stat = await fs.lstat(resolved);
			if (!stat.isFile()) return false;
		} catch (error) {
			return (error as NodeJS.ErrnoException).code === "ENOENT";
		}
		const currentId = await this.#transcriptSessionId(file, scope);
		return currentId !== undefined && currentId !== expectedSessionId;
	}
	async #addPendingDeletion(metadata: SavedSession): Promise<{ deletion: PendingSessionDeletion; added: boolean }> {
		const file = metadata.file!;
		const scope = metadata.scope;
		const identity = this.#transcriptIdentity(metadata);
		const existing = this.#pendingDeletion(metadata);
		if (existing) {
			// Repeating a failed request must not authorize a replacement at the same path.
			if (existing.file !== metadata.file || existing.scope !== metadata.scope || existing.sessionId !== identity)
				throw new Error("Transcript changed since deletion was requested");
			return { deletion: existing, added: false };
		}
		const fingerprint = await this.#transcriptFingerprint(file, scope);
		const deletion: PendingSessionDeletion = {
			id: metadata.id,
			file,
			...(scope === undefined ? {} : { scope }),
			...(identity === undefined ? {} : { sessionId: identity }),
			...(fingerprint === undefined ? {} : { transcriptFingerprint: fingerprint }),
		};
		this.#catalog.pendingDeletes = [...(this.#catalog.pendingDeletes ?? []), deletion];
		return { deletion, added: true };
	}
	#removePendingDeletion(deletion: PendingSessionDeletion): void {
		const pending = this.#catalog.pendingDeletes;
		if (!pending) return;
		const rest = pending.filter(item => item !== deletion && item.id !== deletion.id);
		if (rest.length) this.#catalog.pendingDeletes = rest;
		else delete this.#catalog.pendingDeletes;
	}
	/** The delete path was replaced by another conversation: drop only the stale row/intent. */
	#discardStaleDeletion(metadata: SavedSession | undefined, deletion: PendingSessionDeletion): void {
		this.#removePendingDeletion(deletion);
		if (metadata) {
			this.#catalog.sessions = this.#catalog.sessions.filter(item => item !== metadata);
			this.#historyRefs.delete(metadata.id);
		}
		if (deletion.sessionId) this.#heldTranscripts.delete(deletion.sessionId);
		const resolved = path.resolve(this.#sessionPath(deletion.file, deletion.scope));
		this.#heldTranscripts.delete(resolved);
		this.#deletedTranscripts.delete(resolved);
	}
	#rememberDeletedTranscript(deletion: PendingSessionDeletion): void {
		const resolved = path.resolve(this.#sessionPath(deletion.file, deletion.scope));
		// The deleted transcript's active hold must not become a path tombstone that also hides a
		// different session published later at the same path.
		if (deletion.sessionId) this.#heldTranscripts.delete(deletion.sessionId);
		this.#heldTranscripts.delete(resolved);
		const identities = new Set<string>([deletion.id]);
		if (deletion.sessionId) identities.add(deletion.sessionId);
		this.#deletedTranscripts.set(resolved, identities);
	}
	#resumePendingCleanup(deletion: Pick<PendingSessionDeletion, "file" | "scope">, sessionId: string): Promise<void> {
		const file = this.#sessionPath(deletion.file, deletion.scope);
		return deletion.scope === "managed"
			? resumeMissingManagedSessionDeletion(file, sessionId)
			: resumeMissingExplicitSessionDeletion(file, sessionId, APP_OWNER);
	}

	/** Replays interrupted deletions before any listing can hide a surviving transcript. */
	async #replayPendingDeletions(): Promise<void> {
		const pending = [...(this.#catalog.pendingDeletes ?? [])];
		if (pending.length === 0) return;
		let changed = false;
		for (const deletion of pending) {
			const metadata = this.#catalog.sessions.find(session => session.id === deletion.id);
			if (metadata) {
				const exact =
					metadata.file === deletion.file &&
					metadata.scope === deletion.scope &&
					this.#transcriptIdentity(metadata) === deletion.sessionId;
				if (!exact) {
					console.error("Desktop refused to replay a pending deletion whose catalog identity changed");
					this.#removePendingDeletion(deletion);
					changed = true;
					continue;
				}
			}
			const expectedSessionId = deletion.sessionId;
			if (!expectedSessionId) {
				console.error("Desktop refused to replay a pending deletion without a trusted session identity");
				this.#removePendingDeletion(deletion);
				changed = true;
				continue;
			}
			// An intent recorded while absent can only resume managed cleanup for its exact catalog row.
			// Without a fingerprint it must never authorize deletion of a file that appears later.
			if (deletion.transcriptFingerprint === undefined && (!metadata || deletion.scope !== "managed")) {
				console.error("Desktop refused to replay a pending deletion without transcript identity evidence");
				this.#removePendingDeletion(deletion);
				changed = true;
				continue;
			}
			let currentFingerprint: string | undefined;
			try {
				currentFingerprint = await this.#transcriptFingerprint(deletion.file, deletion.scope);
			} catch (error) {
				console.error(`Desktop could not inspect a pending conversation deletion: ${this.#diagnostic(error)}`);
				continue;
			}
			if (currentFingerprint !== undefined && currentFingerprint !== deletion.transcriptFingerprint) {
				// An absence-only intent proves nothing about a newly occupied name. Do not
				// follow a replacement link or use its header to discard the row and receipts.
				const currentId =
					deletion.transcriptFingerprint === undefined
						? undefined
						: await this.#transcriptSessionId(deletion.file, deletion.scope);
				if (currentId !== undefined && currentId !== expectedSessionId) {
					console.error("Desktop refused to replay a pending deletion after the path was replaced");
					this.#discardStaleDeletion(metadata, deletion);
					if (metadata) await this.#forgetDeliveries(metadata);
				} else {
					console.error("Desktop refused to replay a pending deletion after the transcript changed");
					this.#removePendingDeletion(deletion);
				}
				changed = true;
				continue;
			}
			let deletionError: unknown;
			try {
				// Absence only authorizes recovery of a recorded plan, never a fresh deletion.
				if (currentFingerprint !== undefined) {
					await this.#deleteTranscript(
						deletion.file,
						deletion.scope,
						expectedSessionId,
						deletion.transcriptFingerprint,
					);
				} else {
					await this.#resumePendingCleanup(deletion, expectedSessionId);
				}
			} catch (error) {
				deletionError = error;
			}
			if (deletionError) {
				const mismatch = identityRefusal(deletionError);
				if (
					currentFingerprint !== undefined &&
					mismatch &&
					(await this.#staleTranscriptProven(deletion.file, deletion.scope, expectedSessionId))
				) {
					this.#discardStaleDeletion(metadata, deletion);
					if (metadata) await this.#forgetDeliveries(metadata);
					changed = true;
					try {
						await this.#save();
						changed = false;
					} catch (error) {
						console.error(`Desktop could not persist stale row cleanup: ${this.#diagnostic(error)}`);
					}
					continue;
				}
				const held = heldRefusal(deletionError);
				if (held && metadata) this.#held.set(metadata.id, held);
				console.error(
					`Desktop could not finish a pending conversation deletion: ${this.#diagnostic(deletionError)}`,
				);
				continue;
			}
			if (metadata) {
				this.#catalog.sessions = this.#catalog.sessions.filter(session => session !== metadata);
				await this.#forgetDeliveries(metadata);
			}
			this.#removePendingDeletion(deletion);
			this.#rememberDeletedTranscript(deletion);
			changed = true;
			try {
				await this.#save();
				changed = false;
			} catch (error) {
				console.error(`Desktop could not persist a replayed conversation deletion: ${this.#diagnostic(error)}`);
			}
		}
		if (changed) {
			try {
				await this.#save();
			} catch (error) {
				console.error(`Desktop could not persist pending deletion cleanup: ${this.#diagnostic(error)}`);
			}
		}
	}
	async #deleteMetadataTranscript(metadata: SavedSession): Promise<null> {
		const { deletion, added } = await this.#addPendingDeletion(metadata);
		const rollback: { rollback?: (catalog: Catalog) => void } = {};
		if (added) this.#pendingCatalogRollbacks.add(rollback);
		try {
			await this.#save();
		} catch (error) {
			if (error instanceof StatePublishedError) {
				// The visible catalog already authorizes replay. Keep subsequent snapshots consistent.
				throw new Error(
					"Deletion request recorded but durability is uncertain. Deletion may complete on restart.",
					{ cause: error },
				);
			}
			if (added) {
				rollback.rollback = catalog => {
					const pending = catalog.pendingDeletes;
					if (!pending) return;
					const rest = pending.filter(item => item.id !== deletion.id);
					if (rest.length) catalog.pendingDeletes = rest;
					else delete catalog.pendingDeletes;
				};
				rollback.rollback(this.#catalog);
			}
			throw error;
		} finally {
			if (added) this.#pendingCatalogRollbacks.delete(rollback);
		}
		const expectedSessionId = deletion.sessionId;
		// Saving the intent can yield long enough for the original file to be replaced.
		const current = await this.#transcriptFingerprint(deletion.file, deletion.scope);
		if (
			metadata.file !== deletion.file ||
			metadata.scope !== deletion.scope ||
			this.#transcriptIdentity(metadata) !== expectedSessionId ||
			(current !== undefined && current !== deletion.transcriptFingerprint)
		)
			throw new Error("Transcript changed since deletion was requested");
		let deletionError: unknown;
		try {
			// A request that began absent keeps its managed cleanup contract across retries,
			// but only while the path remains absent.
			if (current === undefined && deletion.transcriptFingerprint === undefined && deletion.scope !== "managed")
				throw new Error("Cannot verify cleanup of a missing private transcript. Its catalog entry was retained.");
			if (!expectedSessionId) {
				// A legacy row saved before transcript identities were recorded cannot be
				// verified against a replacement path. Keep the row and transcript, drop only intent.
				this.#removePendingDeletion(deletion);
				try {
					await this.#save();
				} catch (saveError) {
					console.error(`Desktop could not clear an unverifiable deletion intent: ${this.#diagnostic(saveError)}`);
				}
				throw new Error(MISSING_TRANSCRIPT_IDENTITY);
			}
			// Even on the first attempt, disappearance during the intent save does not prove cleanup.
			if (current === undefined) {
				await this.#resumePendingCleanup(deletion, expectedSessionId);
			} else {
				await this.#deleteTranscript(
					deletion.file,
					deletion.scope,
					expectedSessionId,
					deletion.transcriptFingerprint,
				);
			}
		} catch (error) {
			deletionError = error;
		}
		if (deletionError) {
			const held = heldRefusal(deletionError);
			if (held) {
				// An explicit holder refusal deleted nothing; keep no intent that could later delete it.
				this.#removePendingDeletion(deletion);
				try {
					await this.#save();
				} catch (error) {
					console.error(`Desktop could not clear a refused deletion intent: ${this.#diagnostic(error)}`);
				}
				this.#held.set(metadata.id, held);
				this.#publishSnapshot();
				throw held;
			}
			if (
				current !== undefined &&
				identityRefusal(deletionError) &&
				expectedSessionId !== undefined &&
				(await this.#staleTranscriptProven(deletion.file, deletion.scope, expectedSessionId))
			) {
				// The path now holds another conversation or is gone: preserve it, drop only the stale row/intent.
				this.#discardStaleDeletion(metadata, deletion);
				await this.#forgetDeliveries(metadata);
				try {
					await this.#save();
				} finally {
					this.#publishSnapshot();
				}
				return null;
			}
			this.#publishSnapshot();
			throw deletionError;
		}
		// The row stays until deletion is confirmed; remove it and clear the intent together.
		this.#catalog.sessions = this.#catalog.sessions.filter(item => item !== metadata);
		this.#removePendingDeletion(deletion);
		this.#historyRefs.delete(metadata.id);
		this.#rememberDeletedTranscript(deletion);
		await this.#forgetDeliveries(metadata);
		try {
			await this.#save();
		} finally {
			this.#publishSnapshot();
		}
		return null;
	}
	/**
	 * Remove a catalog row durably, then its transcript and SDK-owned sidecars/artifacts. A row with
	 * no live owner left (a disposed one, or none) is the only kind passed here. `release`: false
	 * for a "Remove from list", which leaves the transcript to come back as a row.
	 */
	async #forgetMissingSession(metadata: SavedSession, release = true): Promise<null> {
		const index = this.#catalog.sessions.indexOf(metadata);
		// Two unopened deletes can both pass the asynchronous missing-file check. Only
		// the caller that still owns the catalog row may record a removal or roll it back.
		if (index < 0) throw new Error("Session not found");
		if (release && metadata.file) {
			if (this.#deletingSessions.has(metadata.id)) throw new Error("Session not found");
			this.#deletingSessions.add(metadata.id);
			try {
				return await this.#deleteMetadataTranscript(metadata);
			} finally {
				this.#deletingSessions.delete(metadata.id);
			}
		}
		this.#catalog.sessions = this.#catalog.sessions.filter(item => item !== metadata);
		const released = release ? this.#release(metadata) : undefined;
		const rollback: { rollback?: (catalog: Catalog) => void } = {};
		this.#pendingCatalogRollbacks.add(rollback);
		try {
			await this.#save();
		} catch (error) {
			rollback.rollback = catalog => {
				catalog.sessions.splice(Math.min(index, catalog.sessions.length), 0, metadata);
				this.#unrelease(released, catalog);
			};
			rollback.rollback(this.#catalog);
			throw error;
		} finally {
			this.#pendingCatalogRollbacks.delete(rollback);
		}
		this.#historyRefs.delete(metadata.id);
		await this.#forgetDeliveries(metadata);
		this.#publishSnapshot();
		return null;
	}
	/**
	 * A removed conversation keeps no delivery receipts, so its recovery cards never outlive it as
	 * orphans. The row is already durably gone; a journal failure is logged, not reported as a
	 * failed delete, and any receipt left behind surfaces as an orphan the app can discard.
	 */
	async #forgetDeliveries(metadata: SavedSession): Promise<void> {
		try {
			await this.#deliveries.forget(metadata.id);
		} catch (error) {
			console.error(`Desktop could not forget a removed conversation's deliveries: ${this.#diagnostic(error)}`);
		}
	}
	/** No catalog insertion, host subscriptions, UI binding or live controllers before publication. */
	async #constructCandidate(
		metadata: SavedSession,
		manager?: SessionManager,
		branchPending = false,
	): Promise<SessionCandidate> {
		const project = this.#catalog.projects.find(item => item.id === metadata.projectId);
		if (!project) throw new Error("Project directory unavailable");
		await verifyProject(project);
		const directory = await this.#sessionDirectory(project.path, metadata);
		if (metadata.scope !== "managed") await fs.mkdir(directory, { recursive: true, mode: 0o700 });
		// Earlier private catalogs saved the SDK-generated timestamp_UUID.jsonl name
		// before they stored a separate sessionId. Its recorded suffix predates any
		// replacement. Use it only for opening, never to authorize deletion replay.
		const savedIdentity =
			this.#transcriptIdentity(metadata) ??
			(metadata.file && metadata.scope !== "managed"
				? /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/.exec(
						path.basename(metadata.file),
					)?.[1]
				: undefined);
		let existingFile: string | undefined;
		if (metadata.file) {
			// A recorded transcript that is gone must fail rather than let the SDK
			// initialize a fresh session at the same reserved path.
			existingFile = await fs.realpath(this.#sessionPath(metadata.file, metadata.scope));
			const root = await fs.realpath(this.#storageRoot(metadata.scope));
			if (!existingFile.startsWith(`${root}${path.sep}`) || !(await fs.stat(existingFile)).isFile())
				throw new Error("Invalid saved session file");
			if (!savedIdentity) throw new Error("Cannot verify saved session identity");
			const header = await readEmbeddedSessionMetadata(existingFile);
			if (header?.id !== savedIdentity) throw new Error("Saved session identity does not match transcript");
		}
		const remote = (await this.#remoteControlled(metadata)) ? this.#remoteControlFor(metadata.id) : undefined;
		await verifyProject(project);
		const result = await createEmbeddedAgentSession({
			branchPending,
			cwd: project.path,
			agentDir: this.agentDir,
			profileAuthority: "custom",
			authStorage: this.#auth,
			storage: manager
				? { manager }
				: {
						...(metadata.scope === "managed" ? { managed: true as const } : { directory }),
						...(existingFile ? { file: existingFile } : {}),
					},
			createSession: this.#createSession,
			hasUI: true,
			// Opening a workspace is not approval to contact repository-declared servers.
			requireProjectMcpOptIn: true,
			// Completion notifications stay with the terminal: the notification host is not run by
			// the app (several in one process are not supported upstream).
			notificationHostModeSupported: false,
			// The app stays the conversation's primary control surface; remote clients attach beside it.
			...(remote
				? { sdkHostModeSupported: true, primaryControlSurface: "cli" as const }
				: { sdkHostModeSupported: false }),
			owner: APP_OWNER,
		});
		this.#holdTranscript(result.session.sessionManager);
		await this.#noteDirectory(result.session.sessionManager.getCwd(), project);
		const candidate: SessionCandidate = {
			sdk: result.session,
			factory: result,
			metadata,
			settings: result.session.settings,
			registry: result.session.modelRegistry,
			// Anchored after restore below, once the transcript they follow is known.
			notices: result.extensionsResult.errors.map(error => ({
				anchor: 0,
				message: {
					id: crypto.randomUUID(),
					role: "system" as const,
					text: `Extension discovery failed: ${this.#redact(error.error).slice(0, TEXT_LIMIT)}`,
					isError: true,
				},
			})),
			...(remote ? { remote } : {}),
		};
		this.#candidates.add(candidate);
		for (const message of this.#ownershipNotices.splice(0))
			candidate.notices.push({
				anchor: 0,
				message: {
					id: crypto.randomUUID(),
					role: "system",
					text: this.#redact(message).slice(0, TEXT_LIMIT),
					isError: true,
				},
			});
		try {
			await verifyProject(project);
			if (existingFile !== undefined && savedIdentity !== undefined && result.session.sessionId !== savedIdentity)
				throw new Error("Saved session identity does not match transcript");
			for (const [kind, warning] of [
				["profile", result.modelProfileWarning],
				["model", result.modelFallbackMessage],
			] as const) {
				if (!warning) continue;
				candidate.notices.push({
					anchor: 0,
					message: {
						id: `${kind}:${metadata.id}`,
						role: "system",
						text: this.#redact(warning).slice(0, TEXT_LIMIT),
						isError: true,
					},
				});
			}
			// Restore before publication or metadata reconciliation. A stale/foreign cursor
			// must leave the saved intent intact, not silently publish the file's latest branch.
			if (metadata.view) {
				// A tail other than the one saved with the view means another surface (the terminal)
				// continued this transcript: stay at its new tail, where the transcript opened, so
				// those turns are visible and the next prompt continues them. A row saved before tails
				// were recorded has no such evidence; its position is restored unless it is a strict
				// ancestor of the tail (the end of the transcript then, appended to since), exactly as
				// the read-only view decides. An unreadable tail keeps restoring the exact view.
				const tail = await this.#transcriptTail(candidate);
				const manager = result.session.sessionManager;
				const restore =
					!tail ||
					(metadata.viewTail === undefined
						? !isEmbeddedAncestor(
								entryId => manager.getEntry(entryId)?.parentId,
								metadata.view.leafEntryId,
								tail.committed,
							)
						: tail.committed === metadata.viewTail);
				if (restore) await restoreSessionView(result.session, metadata.view);
				else if (result.session.sessionId !== metadata.view.sessionId)
					throw new Error("Saved session view identity does not match transcript");
			}
			// Construction notices were raised as the conversation opened: after its restored history.
			for (const notice of candidate.notices) notice.anchor = result.session.messages.length;
			// Materialization remains behind the SDK factory's owned manager.
			await result.session.sessionManager.ensureOnDisk();
			await this.#flushSession(candidate);
			return candidate;
		} catch (error) {
			const failures: unknown[] = [error];
			const attempt = async (operation: () => unknown | Promise<unknown>) => {
				try {
					await operation();
				} catch (failure) {
					failures.push(failure);
				}
			};
			await attempt(() => this.#disposeCandidate(candidate));
			if (failures.length > 1) throw new AggregateError(failures, "Session initialization and owned cleanup failed");
			throw error;
		}
	}
	#publishCandidate(candidate: SessionCandidate): LiveSession {
		if (this.#closed) throw new Error("Host is closed");
		// A close can land while this session is still being constructed. Publishing it here would
		// leave a live conversation (and its runs) inside a workspace the user just closed.
		if (this.#catalog.projects.find(project => project.id === candidate.metadata.projectId)?.closed)
			throw new Error("Workspace is closed. Open the folder again to use this conversation.");
		const live: LiveSession = {
			...candidate,
			viewOwnerToken: Symbol("desktop view owner"),
			serviceGeneration: candidate.sdk.sessionLifecycle.generation,
			unsubscribeActivity: () => {},
			unsubscribeIdentity: () => {},
			unsubscribe: () => {},
			activity: createDesktopActivityController(candidate.factory, {
				connectionGeneration: this.#connectionGeneration,
				redact: text => this.#redact(text),
			}),
			preferences: createDesktopPreferencesController(candidate.sdk),
			mcp: createDesktopMcpController(candidate.factory, {
				connectionGeneration: this.#connectionGeneration,
				redact: text => this.#redact(text),
			}),
			writerId: crypto.randomUUID(),
			activityPublishedRevision: 0,
			busy: false,
			queued: new Map(),
			scopeOwners: new Map(),
			claimedUserTurns: new WeakSet(),
			settling: new Set(),
		};
		this.#live.set(live.metadata.id, live);
		// Every writer the app opens (a select, a request from the list, a fork, a new conversation,
		// a reload) is published here. One the window does not show is let go of like one switched
		// away from; a select of it lifts that.
		if (live.metadata.id !== this.#selected) this.#displace(live.metadata.id);
		// A read-only stand-in shown while a reopen failed is no longer needed.
		const standIn = this.#readOnly.get(live.metadata.id);
		this.#readOnly.delete(live.metadata.id);
		if (standIn) this.#discardOwner(live.metadata.id, standIn);
		// Opened without an endpoint just as the broker answered that it supports one (the open had
		// stopped waiting): reopen it with one once idle (`#publishLateEndpoints`).
		if (!live.remote && live.metadata.scope === "managed" && this.#ownerCloseProbe?.supported === true) {
			this.#lateEndpoints.add(live.metadata.id);
			this.#scheduleLateEndpoints();
		}
		this.#viewOwners.set(live.metadata, live.viewOwnerToken);
		this.#attachGatePresenter(live);
		this.#attachOperatorController(live);
		this.#attachBtwController(live);
		const unsubscribeEvents = live.sdk.subscribe(event => {
			// A run a remote client started or joined through the endpoint (see #remotelyInUse); the
			// app's own prompts, its queued messages and extension-triggered turns are not. A remote
			// steer or follow-up joins a running run without a new `agent_start`; the turn it opens
			// starts with `turn_start`, so the origin is read there too.
			if (event.type === "agent_start") live.remoteTurn = live.sdk.isSdkRunActive;
			// A delivered user message counts once. Queuing, selecting a row and streaming deltas do not.
			if (event.type === "message_end" && event.message.role === "user" && this.#live.get(live.metadata.id) === live)
				live.metadata.lastActivityAt = Date.now();
			if (event.type === "turn_start" && live.sdk.isSdkRunActive) live.remoteTurn = true;
			if (
				(event.type === "agent_start" || event.type === "turn_start" || event.type === "agent_end") &&
				live.remoteTurn
			)
				live.remoteActivityAt = Date.now();
			if (event.type === "agent_end") this.#endedTurns.add(live.metadata.id);
			// The session's own warnings and errors: a turn that runs without a claim, an automatic
			// compaction that did not run, a background result that was not delivered. Its `info` notices
			// are passing status (a terminal shows them as a status line), not part of the conversation.
			if (event.type === "notice" && event.level !== "info") this.#pushNotice(live, event.message, true);
			if (event.type === "message_update") live.streamingMessage = event.message;
			if (event.type === "message_end" || event.type === "agent_end") live.streamingMessage = undefined;
			if (event.type === "agent_end")
				this.#observeDelivery(
					live.sdk.waitForIdle().then(async () => {
						// The exclusive owner persists its own operation before ACK. This joins
						// later queued/extension continuations without capturing an in-flight turn.
						if (this.#closed || this.#live.get(live.metadata.id) !== live) return;
						live.viewPending = true;
						if (live.busy) return;
						// Hold the same admission fence as mutations while asynchronous persistence
						// runs, so a new revision cannot invalidate this background flush.
						live.busy = true;
						const persistence = this.#persistLive(live);
						live.viewPersistence = persistence;
						try {
							await persistence;
						} finally {
							live.viewPersistence = undefined;
							live.busy = false;
							if (this.#live.get(live.metadata.id) === live) this.#publish(live);
						}
					}),
				);
			this.#schedule(live);
			observeToolEvent(live.sdk, event);
		});
		const unsubscribeResults = live.sdk.onQueuedAwaitedResult(() => {
			if (!this.#closed && this.#live.get(live.metadata.id) === live) this.#publish(live);
		});
		live.unsubscribe = () => {
			unsubscribeResults();
			unsubscribeEvents();
		};
		live.unsubscribeActivity = live.activity.onChange(() => this.#scheduleActivity(live));
		live.unsubscribeIdentity = live.sdk.subscribeSessionIdentityChanges(() => this.#schedule(live));
		this.#initializeLiveExtensions(live);
		this.#candidates.delete(candidate);
		return live;
	}
	/** Show `text` in `live`'s transcript, after its current messages; the newest 20 are kept. */
	#pushNotice(live: LiveSession, text: string, isError: boolean): void {
		live.notices.push({
			anchor: live.sdk.messages.length,
			message: { id: crypto.randomUUID(), role: "system", text: this.#redact(text).slice(0, TEXT_LIMIT), isError },
		});
		live.notices = live.notices.slice(-20);
		this.#schedule(live);
	}
	#initializeLiveExtensions(live: LiveSession): void {
		const generation = live.sdk.sessionLifecycle.generation;
		const currentUI = this.#ui(live, generation);
		live.extensionUI = currentUI;
		const runner = live.sdk.extensionRunner;
		if (live.startup && live.extensionRunner === runner) {
			void live.factory
				.initializeUI({
					uiContext: currentUI,
					drainStartupOnDispose: true,
					reportSendError: (action, error) => currentUI.notify(`Extension ${action}: ${error.message}`, "error"),
					reportRuntimeError: error => currentUI.notify(`Extension ${error.event}: ${error.error}`, "error"),
					...live.remote,
				})
				.catch(() => {});
			live.startupGeneration = generation;
			return;
		}
		live.extensionRunner = runner;
		// Install the fence synchronously, but let publication and the transport response
		// proceed: session_start is allowed to wait for an interactive answer.
		live.startupPending = true;
		const initialization = live.factory.initializeUI({
			uiContext: currentUI,
			drainStartupOnDispose: true,
			reportSendError: (action, error) => live.extensionUI?.notify(`Extension ${action}: ${error.message}`, "error"),
			reportRuntimeError: error => live.extensionUI?.notify(`Extension ${error.event}: ${error.error}`, "error"),
			// A broker close of this conversation (a remote client's `session.close`, a handover) is a
			// Release of it alone, never of the app: the SDK answers the close, then shuts down.
			...live.remote,
		});
		void initialization.catch(() => {});
		const startup = Promise.resolve()
			.then(async () => {
				if (live.sdk.sessionLifecycle.generation !== generation)
					throw new Error("Session changed before extension initialization");
				if (this.#closed || this.#live.get(live.metadata.id) !== live || this.#retiredLive.has(live))
					throw new Error("Session retired before extension initialization");
				await initialization;
			})
			.catch(error => {
				if (
					!this.#closed &&
					this.#live.get(live.metadata.id) === live &&
					!this.#retiredLive.has(live) &&
					live.sdk.sessionLifecycle.generation === generation
				) {
					live.error = this.#error(error);
					live.errorOwner = undefined;
					currentUI.notify(`Extension initialization failed: ${this.#error(error)}`, "error");
				}
				throw error;
			})
			.finally(() => {
				if (live.extensionRunner === runner) live.startupPending = false;
			});
		live.startup = startup;
		live.startupGeneration = generation;
		void startup.catch(() => {});
	}
	async #awaitStartup(live: LiveSession): Promise<void> {
		const generation = live.sdk.sessionLifecycle.generation;
		await live.startup;
		if (
			this.#closed ||
			this.#live.get(live.metadata.id) !== live ||
			this.#retiredLive.has(live) ||
			live.gateMutation ||
			live.sdk.sessionLifecycle.generation !== generation ||
			live.startupGeneration !== generation
		)
			throw new Error("Session changed during extension initialization");
	}
	async #disposeCandidate(candidate: SessionCandidate): Promise<void> {
		// dispose() has a caller deadline, not a lifetime guarantee. Start and observe
		// both promises immediately; only the retained actual owner may release dependencies.
		const bounded = candidate.sdk.dispose();
		void bounded.catch(() => {});
		let completion = this.#cleanupRuns.get(candidate);
		if (!completion) {
			completion = (async () => {
				try {
					await candidate.sdk.awaitDisposeCompletion();
				} catch (error) {
					if (!candidate.sdk.canReleaseDependenciesAfterDisposeFailure(error)) throw error;
					// The bounded caller still rejects. Keep late persistence failures visible at
					// shutdown even after the factory and its borrowed dependencies have retired.
					this.#unsavedDisposals.add(error);
				}
				await candidate.factory.releaseResources();
				this.#candidates.delete(candidate);
			})();
			this.#cleanupRuns.set(candidate, completion);
			this.#cleanupOwners.set(candidate, completion);
			void completion.then(
				() => this.#cleanupOwners.delete(candidate),
				() => {
					this.#cleanupRuns.delete(candidate);
				},
			);
		}
		await Promise.all([bounded, completion]);
	}
	#revisions(live: LiveSession): PromptRevisions {
		live.revisions ??= new PromptRevisions();
		return live.revisions;
	}
	/** The SDK owns exact revision selection, remembered continuations and rollback. */
	async #showRevision(live: LiveSession, params: Record<string, unknown>): Promise<null> {
		try {
			await live.factory.revise({ entryId: requiredString(params, "entryId", 128), action: "select" });
		} catch (error) {
			if (error instanceof SdkRevisionError && error.code === "invalid_input")
				throw new Error("Invalid entry ID for a prompt revision");
			throw error;
		}
		return null;
	}
	async #fork(live: LiveSession, params: Record<string, unknown>): Promise<DesktopForkResult> {
		const source = live.sdk.sessionManager;
		const sourceId = live.sdk.sessionId;
		const sourceFile = source.getSessionFile();
		const generation = live.sdk.sessionLifecycle.generation;
		const assertSource = () => {
			const lifecycle = live.sdk.sessionLifecycle;
			if (
				this.#closed ||
				this.#live.get(live.metadata.id) !== live ||
				lifecycle.disposed ||
				lifecycle.transitioning ||
				lifecycle.generation !== generation ||
				live.sdk.sessionManager !== source ||
				live.sdk.sessionId !== sourceId ||
				source.getSessionFile() !== sourceFile
			)
				throw new Error("Source session changed while forking");
		};
		assertSource();
		const entryId = params.entryId === undefined ? undefined : requiredString(params, "entryId", 128);
		if (entryId !== undefined) {
			const entry = source.getEntry(entryId);
			if (entry?.type !== "message" || entry.message.role !== "user")
				throw new Error("Invalid entry ID for branching");
		}
		await this.#flushSession(live, live);
		assertSource();
		if (!sourceFile) throw new Error("Session has no persisted transcript");
		return this.#forkCopy(live.metadata, sourceFile, assertSource, entryId);
	}
	/**
	 * Fork a conversation another process holds: its whole transcript is read in place, without a
	 * writer, and copied into a new conversation the app holds; the original stays with its holder.
	 */
	async #forkHeld(metadata: SavedSession, params: Record<string, unknown>): Promise<DesktopForkResult> {
		if (params.entryId !== undefined) throw new Error("A conversation open in another process is forked whole");
		if (!metadata.file) throw new Error("Session has no persisted transcript");
		const sourceFile = this.#sessionPath(metadata.file, metadata.scope);
		const assertSource = () => {
			if (this.#closed || !this.#catalog.sessions.includes(metadata))
				throw new Error("Source session changed while forking");
		};
		return this.#forkCopy(metadata, sourceFile, assertSource);
	}
	/** Copy `sourceFile` (optionally branched at `entryId`) into a new conversation the app holds. */
	async #forkCopy(
		source: SavedSession,
		sourceFile: string,
		assertOwner: () => void,
		entryId?: string,
	): Promise<DesktopForkResult> {
		const expectedSourceSessionId = this.#transcriptIdentity(source);
		if (!expectedSourceSessionId) throw new Error("Source session changed while forking");
		const { file, scope, projectId } = source;
		const assertSource = () => {
			assertOwner();
			if (
				source.file !== file ||
				source.scope !== scope ||
				source.projectId !== projectId ||
				this.#transcriptIdentity(source) !== expectedSourceSessionId
			)
				throw new Error("Source session changed while forking");
		};
		assertSource();
		const project = this.#catalog.projects.find(item => item.id === source.projectId)!;
		const directory = await this.#sessionDirectory(project.path, source);
		if (source.scope !== "managed") await fs.mkdir(directory, { recursive: true, mode: 0o700 });
		const fork: SavedSession = {
			id: crypto.randomUUID(),
			projectId: source.projectId,
			title: `${source.title.slice(0, 190)} (fork)`,
			starred: false,
			...(source.scope === "managed" ? { scope: "managed" as const } : {}),
			createdAt: Date.now(),
		};
		let manager: SessionManager | undefined;
		let candidate: SessionCandidate | undefined;
		let published: LiveSession | undefined;
		let publication: PromiseWithResolvers<LiveSession> | undefined;
		const ownedFiles = new Map<string, ForkPublication>();
		let copiedGeneration: number | undefined;
		let releasedAncestor: string | undefined;
		let pendingBranch: PendingBranch | undefined;
		const rememberOwnedFile = (writer: SessionManager) => {
			const receipt = writer.getForkPublication();
			if (writer !== manager || !receipt || receipt.managed !== (source.scope === "managed"))
				throw new Error("Fork has no verified publication");
			const generation = writer.getSessionIdentityGeneration();
			copiedGeneration ??= generation;
			if (
				generation !== copiedGeneration &&
				(generation !== copiedGeneration + 1 || !ownedFiles.has(writer.getHeader()?.parentSession ?? ""))
			)
				throw new Error("Unexpected fork successor");
			const { file, sessionId } = receipt;
			if (
				path.dirname(file) !== directory ||
				file === sourceFile ||
				this.#catalog.sessions.some(
					item => item !== fork && item.file && this.#sessionPath(item.file, item.scope) === file,
				)
			)
				throw new Error("Fork cleanup cannot claim an existing session file");
			// Branch hooks and disposal can yield to a replacement. Never refresh the
			// original evidence from a pathname observed again during rollback.
			const known = ownedFiles.get(file);
			if (known && known.sessionId !== sessionId) throw new Error("Fork transcript identity changed");
			if (!known) ownedFiles.set(file, receipt);
		};
		const removeOwnedFile = async (receipt: ForkPublication) => {
			// Never retry an uncertain delete from the exception path.
			ownedFiles.delete(receipt.file);
			await deleteEmbeddedFork(receipt, APP_OWNER);
			// Only a proven rollback of our copy can retire its discovery exclusion.
			if (receipt.sessionId === releasedAncestor && this.#unrelease(releasedAncestor)) {
				if (pendingBranch) this.#finishBranch(pendingBranch);
				await this.#save();
			}
		};
		try {
			assertSource();
			await verifyProject(project);
			manager = await forkEmbeddedSession({
				file: sourceFile,
				expectedSourceSessionId,
				cwd: project.path,
				owner: APP_OWNER,
				beforePublish:
					entryId === undefined
						? undefined
						: async id => {
								assertSource();
								releasedAncestor = this.#releaseId(id);
								if (!releasedAncestor) throw new Error("Fork copy identity already excluded");
								pendingBranch = {
									projectId: project.id,
									scope: source.scope ?? "desktop",
									sourceId: expectedSourceSessionId,
									sessionId: id,
								};
								this.#catalog.pendingBranches = [...(this.#catalog.pendingBranches ?? []), pendingBranch];
								await this.#save();
								assertSource();
							},
				...(source.scope === "managed" ? { agentDir: this.agentDir, managed: true as const } : { directory }),
			});
			this.#holdTranscript(manager);
			const copiedId = manager.getSessionId();
			rememberOwnedFile(manager);
			assertSource();
			candidate = await this.#constructCandidate(fork, manager, true);
			assertSource();
			let selectedText = "";
			if (entryId !== undefined) {
				const entry = candidate.sdk.sessionManager.getEntry(entryId);
				if (entry?.type !== "message" || entry.message.role !== "user")
					throw new Error("Invalid entry ID for branching");
				// Persist the private copy's exclusion before the SDK can materialize a child.
				// A restart before the child's catalog commit may discover B, but never A as well.
				const copy = manager.getForkPublication();
				if (!copy || copy.sessionId !== copiedId) throw new Error("Fork copy changed before branching");
				const scope = source.scope ?? "desktop";
				const file = path.relative(this.#storageRoot(scope), copy.file);
				this.#sessionPath(file, scope);
				if (!pendingBranch || pendingBranch.sessionId !== copiedId)
					throw new Error("Fork copy was not excluded before publication");
				pendingBranch.file = file;
				await this.#save();
				assertSource();
				const result = await candidate.factory.branch(entryId);
				// The SDK may rotate identity even when later cleanup or hooks throw.
				this.#holdTranscript(candidate.sdk.sessionManager);
				assertSource();
				if (result.cancelled) {
					await this.#disposeCandidate(candidate);
					candidate = undefined;
					for (const receipt of ownedFiles.values()) await removeOwnedFile(receipt);
					return { cancelled: true };
				}
				selectedText = result.selectedText;
			}
			await this.#flushSession(candidate);
			rememberOwnedFile(candidate.sdk.sessionManager);
			assertSource();
			// A is deliberately retained as B's private parentSession lineage ancestor.
			// Only the uncancelled, materialized current successor B enters the catalog.
			publication = Promise.withResolvers<LiveSession>();
			void publication.promise.catch(() => {});
			this.#opening.set(fork.id, publication.promise);
			this.#pendingForks.add(fork.id);
			this.#catalog.sessions.push(fork);
			if (pendingBranch) this.#finishBranch(pendingBranch);
			await this.#save();
			assertSource();
			published = this.#publishCandidate(candidate);
			// Profile activation can append to the transcript. Only do that once the
			// catalog and live owner have committed, never on a private rollback target.
			if (published.factory.applyPublishedForkProfile) {
				const warning = await published.factory.applyPublishedForkProfile();
				if (warning)
					published.notices.push({
						anchor: published.sdk.messages.length,
						message: {
							id: `profile:${fork.id}`,
							role: "system",
							text: this.#redact(warning).slice(0, TEXT_LIMIT),
							isError: true,
						},
					});
			}
			this.#pendingForks.delete(fork.id);
			candidate = undefined;
			// Durable catalog and live-owner publication are committed. Transport or
			// DTO failures must not compensate a child that another caller can select.
			publication.resolve(published);
			this.#publishSnapshot();
			const session = this.#dto(fork);
			return { cancelled: false, session, selectedText };
		} catch (error) {
			if (published) throw error;
			const failures: unknown[] = [error];
			candidate ??= [...this.#candidates].find(item => item.metadata === fork);
			// Read actual identity before disposal: branch can reject after committing B.
			let identityKnown = true;
			let reservedWriter: SessionManager | undefined;
			try {
				if (candidate) {
					const writer = candidate.sdk.sessionManager;
					// Before the first turn a committed branch may still be just a reservation.
					// Its pathname grants nothing, but the verified parent can still be retired.
					const reserved =
						writer === manager &&
						copiedGeneration !== undefined &&
						writer.getSessionIdentityGeneration() === copiedGeneration + 1 &&
						ownedFiles.has(writer.getHeader()?.parentSession ?? "") &&
						writer.hasUnpublishedForkReservation();
					if (reserved) reservedWriter = writer;
					else rememberOwnedFile(writer);
				}
			} catch (failure) {
				identityKnown = false;
				failures.push(failure);
			}
			let disposed = false;
			try {
				const liveCandidate = published ?? this.#live.get(fork.id);
				if (liveCandidate) {
					this.#rolledBackPublications.add(liveCandidate);
					this.#retiredLive.add(liveCandidate);
					this.#live.delete(fork.id);
					if (candidate) this.#candidates.delete(candidate);
					await this.#disposeLive(liveCandidate);
				} else if (candidate) await this.#disposeCandidate(candidate);
				else if (manager) {
					const outcome = await manager.closeStrict();
					if (outcome.kind !== "closed") throw outcome.error;
				}
				disposed = true;
			} catch (failure) {
				failures.push(failure);
			}
			this.#catalog.sessions = this.#catalog.sessions.filter(item => item !== fork);
			if (!manager && pendingBranch && !(error instanceof EmbeddedForkOutcomeUnknownError)) {
				this.#finishBranch(pendingBranch);
				this.#unrelease(releasedAncestor);
				pendingBranch = undefined;
			}
			if (pendingBranch && !this.#catalog.pendingBranches?.includes(pendingBranch))
				this.#catalog.pendingBranches = [...(this.#catalog.pendingBranches ?? []), pendingBranch];
			let rollbackSaved = false;
			try {
				await this.#save();
				rollbackSaved = true;
			} catch (failure) {
				failures.push(failure);
			}
			// A settled writer is insufficient when the durable catalog may still reference B.
			if (disposed && identityKnown && rollbackSaved) {
				try {
					reservedWriter?.discardReservedForkArtifacts();
				} catch (failure) {
					failures.push(failure);
				}
				for (const receipt of ownedFiles.values()) {
					try {
						await removeOwnedFile(receipt);
					} catch (failure) {
						failures.push(failure);
					}
				}
			}
			if (failures.length > 1) throw new AggregateError(failures, "Session fork and owned cleanup failed");
			throw error;
		} finally {
			publication?.reject(new Error("Session fork was not published"));
			if (publication && this.#opening.get(fork.id) === publication.promise) this.#opening.delete(fork.id);
			this.#pendingForks.delete(fork.id);
		}
	}
	#attachOperatorController(live: LiveSession): void {
		live.operatorCurrentId = undefined;
		live.operator = createDesktopOperatorController(live.sdk, {
			connectionGeneration: this.#connectionGeneration,
			redact: text => this.#redact(text),
			createStreamRedactor: () => createDesktopStreamRedactor([...this.#secrets], text => this.#redact(text)),
			emit: event => {
				if (this.#closed || this.#live.get(live.metadata.id) !== live) return;
				live.operatorCurrentId = event.operation.operationId;
				this.#emit({ type: "operator", sessionId: live.metadata.id, event });
				this.#schedule(live);
			},
		});
	}
	#attachBtwController(live: LiveSession): void {
		const generation = live.sdk.sessionLifecycle.generation;
		const controller = createDesktopBtwController(live.sdk, {
			redact: text => this.#redact(text),
			createStreamRedactor: () => createDesktopStreamRedactor([...this.#secrets], text => this.#redact(text)),
			emit: event => {
				if (this.#closed || this.#live.get(live.metadata.id) !== live || live.btw !== controller) return;
				this.#emit({ type: "btw", sessionId: live.metadata.id, sessionGeneration: generation, event }, true);
			},
		});
		live.btw = controller;
	}
	#attachGatePresenter(live: LiveSession): void {
		live.gatePresenter = undefined;
		live.gateUnavailable = undefined;
		try {
			live.gatePresenter = createDesktopGatePresenter({
				session: live.sdk,
				activity: live.activity,
				connectionGeneration: this.#connectionGeneration,
				catalogSessionId: live.metadata.id,
				isCurrent: (connection, catalog) =>
					!this.#closed &&
					connection === this.#connectionGeneration &&
					catalog === live.metadata.id &&
					this.#live.get(catalog) === live,
				emit: event => this.#emit({ type: "gate", sessionId: live.metadata.id, event }),
			});
		} catch (error) {
			if (!(error instanceof DesktopGatePresentationError)) throw error;
			live.gateUnavailable = this.#error(error);
		}
	}
	#refreshSessionServices(live: LiveSession): void {
		if (this.#closed || this.#live.get(live.metadata.id) !== live) return;
		const lifecycle = live.sdk.sessionLifecycle;
		if (lifecycle.disposed || lifecycle.transitioning || lifecycle.generation <= live.serviceGeneration) return;
		live.unsubscribeActivity();
		live.observation?.dispose();
		live.observation = undefined;
		live.completion = undefined;
		live.btw?.dispose();
		live.operator?.dispose();
		live.gatePresenter?.dispose();
		live.preferences.dispose();
		live.mcp.dispose();
		live.activity.dispose();
		live.activity = createDesktopActivityController(live.factory, {
			connectionGeneration: this.#connectionGeneration,
			redact: text => this.#redact(text),
		});
		live.preferences = createDesktopPreferencesController(live.sdk);
		live.mcp = createDesktopMcpController(live.factory, {
			connectionGeneration: this.#connectionGeneration,
			redact: text => this.#redact(text),
		});
		this.#cancelQuestions(live);
		live.titleAbort?.abort();
		live.titleAbort = undefined;
		live.serviceGeneration = lifecycle.generation;
		this.#initializeLiveExtensions(live);
		live.activityUpdate = undefined;
		live.activitySerialized = undefined;
		this.#attachGatePresenter(live);
		this.#attachOperatorController(live);
		this.#attachBtwController(live);
		live.unsubscribeActivity = live.activity.onChange(() => this.#scheduleActivity(live));
		this.#scheduleActivity(live);
	}
	/**
	 * Disposes a writer the app lets go of (Release, the automatic release, a stale copy's reload)
	 * and joins the SDK's own teardown, not only the dispose call's deadline: the teardown closes
	 * the transcript writer and ends the claim, and a reopen should not start beside it. The wait
	 * is bounded (RETIRE_TEARDOWN_MS), a trade-off: a teardown that never ends cannot wedge the
	 * conversation, but past the limit a reopen may start while the old writer is still closing.
	 * The claim does not refuse that reopen (a process shares its own claims); the SDK does, while
	 * the old session's job manager still holds the session id, so the select fails and can be
	 * retried rather than opening a second writer.
	 */
	async #retireWriter(live: LiveSession): Promise<void> {
		let failure: { error: unknown } | undefined;
		try {
			await this.#disposeLive(live);
		} catch (error) {
			failure = { error };
		}
		const limit = Promise.withResolvers<never>();
		const timer = setTimeout(
			() => limit.reject(new Error("The conversation's teardown did not finish in time")),
			RETIRE_TEARDOWN_MS,
		);
		timer.unref?.();
		try {
			await Promise.race([live.sdk.awaitDisposeCompletion(), limit.promise]);
		} catch (error) {
			failure ??= { error };
		} finally {
			clearTimeout(timer);
		}
		if (failure) throw failure.error;
	}
	async #disposeLive(live: LiveSession): Promise<void> {
		live.titleAbort?.abort();
		this.#retiredLive.add(live);
		this.#discardOwner(live.metadata.id, live);
		const handoff = live.exclusiveViewHandoff;
		this.#cancelQuestions(live);
		const failures: unknown[] = [];
		const attempt = async (operation: () => unknown | Promise<unknown>) => {
			try {
				await operation();
			} catch (error) {
				failures.push(error);
			}
		};
		// Transfer the final view, not terminal delivery. The retiring request still
		// joins this exact promise before ACK; teardown may not dispose its manager first.
		const persistence = this.#persistRetiringView(live, handoff);
		if (handoff) handoff.transferred = persistence;
		await attempt(() => persistence);
		const persistenceFailures = failures.length;
		await attempt(() => live.unsubscribe());
		await attempt(() => live.unsubscribeActivity());
		await attempt(() => live.unsubscribeIdentity());
		await attempt(() => live.observation?.dispose());
		if (live.timer) clearTimeout(live.timer);
		if (live.activityTimer) clearTimeout(live.activityTimer);
		live.timer = undefined;
		live.activityTimer = undefined;
		await attempt(() => live.btw?.dispose());
		await attempt(() => live.operator?.dispose());
		await attempt(() => live.gatePresenter?.dispose());
		await attempt(() => live.preferences.dispose());
		await attempt(() => live.mcp.dispose());
		await attempt(() => live.activity.dispose());
		const controllersReleased = failures.length === persistenceFailures;
		await attempt(() => this.#disposeCandidate(live));
		if (controllersReleased) {
			void this.#cleanupRuns.get(live)?.then(
				() => this.#retiredLive.delete(live),
				() => {},
			);
		}
		if (failures.length) throw new AggregateError(failures, "Session failed to release all owned resources");
	}
	async #persistRetiringView(live: LiveSession, handoff?: ExclusiveViewHandoff): Promise<void> {
		const failures: unknown[] = [];
		const attempt = async (operation: () => unknown | Promise<unknown>) => {
			try {
				await operation();
			} catch (error) {
				failures.push(error);
			}
		};
		// The workspace caller bounds these joins with its original deadline. Actual
		// cleanup retains the manager until the SDK-settled handoff and flush finish.
		await attempt(async () => handoff?.ready);
		await attempt(async () => handoff?.persistence);
		await attempt(async () => live.viewPersistence);
		await attempt(async () => {
			// A ready exclusive handoff permits capture while its receipt still holds busy.
			// Failed publications never regain authority, including on cleanup retry. A copy
			// the store refused keeps the last view it saved; its newer tail reopens elsewhere.
			if ((live.busy && !handoff) || !this.#ownsView(live) || latchedCopy(live.sdk)) return;
			const view = this.#captureView(live);
			if (!view) return;
			const manager = live.sdk.sessionManager;
			const activityAtStart = live.metadata.lastActivityAt;
			await manager.flush();
			if (!this.#ownsView(live)) return;
			// This handoff replaces the usual flush. A vanished transcript must not prevent
			// final view cleanup just because its display timestamp is unavailable.
			const file = manager.getSessionFile();
			const stat = file ? await fs.stat(file).catch(() => undefined) : undefined;
			if (!this.#ownsView(live)) return;
			const tail = await this.#transcriptTail(live);
			if (!this.#ownsView(live)) return;
			if (stat?.isFile() && live.sdk.sessionManager === manager && live.sdk.sessionId === view.sessionId)
				this.#settleActivity(live, activityAtStart, stat.mtime.getTime());
			this.#recordView(live, view, tail);
			await this.#save();
		});
		if (failures.length) throw new AggregateError(failures, "Session final view persistence failed");
	}
	#ownsView(live: LiveSession): boolean {
		return this.#viewOwners.get(live.metadata) === live.viewOwnerToken && !this.#rolledBackPublications.has(live);
	}
	async #persistLive(live: LiveSession): Promise<void> {
		do {
			live.viewPending = false;
			// A refused copy cannot write; the last view saved before the refusal stays.
			if (!this.#ownsView(live) || latchedCopy(live.sdk)) return;
			await this.#flushSession(live, live);
			if (!this.#ownsView(live)) return;
			await this.#save();
		} while (live.viewPending && this.#ownsView(live));
	}
	#captureView(candidate: SessionCandidate): SdkSessionView | undefined {
		if (candidate.sdk.sessionLifecycle.disposed) return;
		try {
			const view = captureSessionView(candidate.sdk);
			// Do not pin a brand-new empty transcript to root: another surface may
			// append its first messages before the app reopens it. Once tracked, root is exact.
			if (!candidate.metadata.view && candidate.sdk.messages.length === 0) return;
			return view;
		} catch (error) {
			if (error instanceof SdkRevisionError && error.code === "busy") return;
			throw error;
		}
	}
	#recordView(
		candidate: SessionCandidate,
		flushed: SdkSessionView | undefined,
		tail: EmbeddedTranscriptTail | undefined,
	): void {
		if (!flushed) return;
		const current = this.#captureView(candidate);
		// Flush yields to other inputs. Never replace saved intent with a cursor
		// from an older operation, nor publish a cursor whose entries were not flushed.
		if (current?.sessionId !== flushed.sessionId || current.leafEntryId !== flushed.leafEntryId) return;
		candidate.metadata.view = current;
		// Saved together with the view. Without a readable tail there is no later-writer
		// evidence, so the row restores exactly like one saved before tails were recorded.
		if (tail) candidate.metadata.viewTail = tail.held;
		else delete candidate.metadata.viewTail;
	}
	/** The committed transcript's tails; undefined when unreadable, which never blocks persistence. */
	async #transcriptTail(candidate: SessionCandidate): Promise<EmbeddedTranscriptTail | undefined> {
		try {
			return await readEmbeddedTranscriptTail(candidate.sdk, { unknownEntries: "topology" });
		} catch {
			return undefined;
		}
	}
	async #flushSession(live: SessionCandidate, owner?: LiveSession): Promise<void> {
		if (owner && !this.#ownsView(owner)) return;
		const manager = live.sdk.sessionManager;
		const sessionId = live.sdk.sessionId;
		const generation = live.sdk.sessionLifecycle.generation;
		const assertCurrent = (): void => {
			const lifecycle = live.sdk.sessionLifecycle;
			if (
				lifecycle.disposed ||
				lifecycle.transitioning ||
				lifecycle.generation !== generation ||
				live.sdk.sessionManager !== manager ||
				live.sdk.sessionId !== sessionId
			) {
				throw new Error("Session changed while persisting desktop catalog");
			}
		};
		assertCurrent();
		const view = this.#captureView(live);
		const activityAtStart = live.metadata.lastActivityAt;
		const file = manager.getSessionFile();
		if (!file) {
			if (live.metadata.file) throw new Error("Persisted session file unavailable");
			return;
		}
		const scope: SessionScope = live.metadata.scope ?? "desktop";
		const root = await fs.realpath(this.#storageRoot(scope)).catch(() => this.#storageRoot(scope));
		const parent = await fs.realpath(path.dirname(file)).catch(() => path.dirname(file));
		const relative = path.relative(root, path.join(parent, path.basename(file)));
		if (owner && !this.#ownsView(owner)) return;
		assertCurrent();
		this.#sessionPath(relative, scope);
		// Record the transcript before the remaining fallible steps so a later failure
		// can still discard the file this host just created.
		live.metadata.file = relative;
		live.metadata.scope = scope;
		live.metadata.sessionId = manager.getSessionId();
		this.#holdTranscript(manager);
		// A committed empty successor reserves its path before creating the file.
		// Materialize through the SDK, never publish a merely reserved catalog path.
		await manager.ensureOnDisk();
		if (owner && !this.#ownsView(owner)) return;
		assertCurrent();
		await manager.flush();
		if (owner && !this.#ownsView(owner)) return;
		assertCurrent();
		const stat = await fs.stat(file);
		if (owner && !this.#ownsView(owner)) return;
		assertCurrent();
		if (!stat.isFile()) throw new Error("Invalid persisted session file");
		const tail = await this.#transcriptTail(live);
		if (owner && !this.#ownsView(owner)) return;
		assertCurrent();
		this.#settleActivity(live, activityAtStart, stat.mtime.getTime());
		this.#recordView(live, view, tail);
	}
	// Replace the live prompt's provisional rank with the same committed file time /resume
	// reads. A later prompt may have arrived while this flush yielded.
	#settleActivity(live: SessionCandidate, activityAtStart: number | undefined, modified: number): void {
		if (
			live.metadata.lastActivityAt === activityAtStart &&
			!live.sdk.isStreaming &&
			Number.isFinite(modified) &&
			modified >= 0
		)
			live.metadata.lastActivityAt = modified;
	}
	#cancelQuestions(owner?: LiveSession): void {
		const failures: unknown[] = [];
		for (const pending of [...this.#questions.values()]) {
			// Catalog IDs survive reopen; only this publication owns its pending dialogs.
			if (owner && pending.ownerToken !== owner.viewOwnerToken) continue;
			try {
				pending.settle(null);
			} catch (error) {
				failures.push(error);
			}
		}
		if (failures.length) throw new AggregateError(failures, "Could not publish question cancellations");
	}
	async #ask(
		live: LiveSession,
		question: Omit<DesktopQuestion, "id" | "sessionId">,
		generation: number,
		options?: ExtensionUIDialogOptions,
	): Promise<string | boolean | null> {
		if (
			this.#closed ||
			this.#live.get(live.metadata.id) !== live ||
			this.#retiredLive.has(live) ||
			live.sdk.sessionLifecycle.generation !== generation ||
			options?.signal?.aborted
		)
			return null;
		if ([...this.#questions.values()].some(item => item.question.sessionId === live.metadata.id))
			throw new Error("Session already has a pending question");
		const deferred = Promise.withResolvers<string | boolean | null>();
		const dto = {
			...question,
			title: this.#redact(question.title).slice(0, 1000),
			message: question.message ? this.#redact(question.message).slice(0, TEXT_LIMIT) : undefined,
			initialValue: question.initialValue ? this.#redact(question.initialValue).slice(0, TEXT_LIMIT) : undefined,
			id: crypto.randomUUID(),
			sessionId: live.metadata.id,
		};
		if (question.options?.some(option => this.#redact(option) !== option))
			throw new Error("Question contains secret option values");
		let timer: Timer | undefined;
		const cancel = () => settle(null);
		const settle = (value: string | boolean | null) => {
			if (!this.#questions.delete(dto.id)) return;
			if (timer) clearTimeout(timer);
			options?.signal?.removeEventListener("abort", cancel);
			deferred.resolve(value);
			this.#publish(live);
		};
		this.#questions.set(dto.id, { ownerToken: live.viewOwnerToken, question: dto, settle });
		options?.signal?.addEventListener("abort", cancel, { once: true });
		if (options?.timeout !== undefined)
			timer = setTimeout(
				() => {
					settle(null);
					options.onTimeout?.();
				},
				Math.max(0, options.timeout),
			);
		this.#publish(live);
		return deferred.promise;
	}
	#ui(live: LiveSession, generation: number): ExtensionUIContext {
		const unsupported = (): never => {
			throw new Error("Terminal-only UI is unavailable in desktop");
		};
		const textQuestion = async (
			kind: "input" | "editor",
			title: string,
			initialValue?: string,
			options?: ExtensionUIDialogOptions,
		) => {
			const value = await this.#ask(live, { kind, title, initialValue }, generation, options);
			return typeof value === "string" ? value : undefined;
		};
		return {
			select: async (title, options, dialogOptions) => {
				const value = await this.#ask(live, { kind: "select", title, options }, generation, dialogOptions);
				return typeof value === "string" ? value : undefined;
			},
			confirm: async (title, message, options) =>
				(await this.#ask(live, { kind: "confirm", title, message }, generation, options)) === true,
			input: (title, placeholder, options) => textQuestion("input", title, placeholder, options),
			editor: (title, prefill, options) => textQuestion("editor", title, prefill, options),
			notify: (message, type) => {
				if (
					this.#closed ||
					this.#live.get(live.metadata.id) !== live ||
					this.#retiredLive.has(live) ||
					live.sdk.sessionLifecycle.generation !== generation
				)
					return;
				this.#pushNotice(live, message, type === "error");
			},
			onTerminalInput: unsupported,
			setStatus: unsupported,
			setWorkingMessage: unsupported,
			setWidget: unsupported,
			setFooter: unsupported,
			setHeader: unsupported,
			setTitle: unsupported,
			custom: unsupported,
			setEditorText: unsupported,
			pasteToEditor: unsupported,
			getEditorText: unsupported,
			setEditorComponent: unsupported,
			get theme(): never {
				return unsupported();
			},
			getAllThemes: unsupported,
			getTheme: unsupported,
			setTheme: unsupported,
			getToolsExpanded: unsupported,
			setToolsExpanded: unsupported,
		};
	}
	async #delivery(
		id: string,
		changes: Partial<Pick<DesktopDeliveryReceipt, "disposition" | "sdkSubmissionId" | "error">>,
	): Promise<void> {
		try {
			await this.#deliveries.update(id, changes);
		} catch (error) {
			const receipt = this.#deliveries.list().find(item => item.id === id);
			if (receipt) this.#emit({ type: "delivery", receipt });
			throw error;
		}
		const receipt = this.#deliveries.list().find(item => item.id === id);
		if (receipt) this.#emit({ type: "delivery", receipt });
	}
	async #beginDelivery(id: string, sessionId: string): Promise<void> {
		await this.#deliveries.begin(id, sessionId);
		this.#emit({ type: "delivery", receipt: this.#deliveries.list().find(item => item.id === id)! });
	}
	#observeDelivery(operation: Promise<void>): void {
		const observed = operation.catch(error => {
			this.#deliveryFailures.push(error);
			try {
				this.#emit({ type: "fatal", error: `Delivery journal: ${this.#error(error)}` });
			} catch {
				/* The observer must not reject. */
			}
		});
		this.#deliveryObservers.add(observed);
		void observed.then(() => this.#deliveryObservers.delete(observed));
	}
	async #extensionInput(
		live: LiveSession,
		id: string,
		text: string,
		images: ImageContent[],
		allowGateMutation = false,
		beforeTerminal?: () => Promise<void>,
		stopped?: () => boolean,
	): Promise<{ handled: boolean; text: string; images: ImageContent[] }> {
		const runner = live.sdk.extensionRunner;
		if (!runner?.hasHandlers("input")) return { handled: false, text, images };
		await this.#delivery(id, { disposition: "accepted" });
		const generation = live.sdk.sessionLifecycle.generation;
		let result: InputEventResult;
		try {
			result = await runner.emitInput(text, images.length ? images : undefined, "interactive");
		} catch (error) {
			if (beforeTerminal) await beforeTerminal();
			await this.#delivery(id, { disposition: "unknown", error: "Extension input outcome unknown" });
			throw error;
		}
		if (
			this.#closed ||
			this.#live.get(live.metadata.id) !== live ||
			live.sdk.sessionLifecycle.generation !== generation ||
			(live.gateMutation && !allowGateMutation)
		) {
			if (beforeTerminal) await beforeTerminal();
			// A Stop (or a Release stopping the run) ended this conversation's run while the hook
			// ran, so this input never reached it: hand its text back, as the Stop would have.
			await this.#delivery(
				id,
				stopped?.()
					? { disposition: "refused", error: "Prompt stopped before it started" }
					: { disposition: "unknown", error: "Session changed during extension input" },
			);
			throw new Error("Session changed during extension input");
		}
		if (result.handled) {
			if (beforeTerminal) await beforeTerminal();
			await this.#delivery(id, { disposition: "completed" });
			return { handled: true, text, images };
		}
		return { handled: false, text: result.text ?? text, images: result.images ?? images };
	}
	#taskCompleted(sessionId: string, identity: ["local", string, number, string]): void {
		if (this.#closed) return;
		const id = JSON.stringify([this.#connectionGeneration, sessionId, ...identity]);
		if (this.#completedTasks.has(id)) return;
		this.#completedTasks.add(id);
		this.#emit({ type: "task-completed", id, sessionId });
	}
	#captureSessionGuard(live: LiveSession): () => boolean {
		const { sdk } = live;
		const { sessionId, sessionManager: manager } = sdk;
		const managerId = manager.getSessionId();
		const sessionFile = manager.getSessionFile();
		const identityGeneration = manager.getSessionIdentityGeneration();
		const generation = sdk.sessionLifecycle.generation;
		return () => {
			const lifecycle = sdk.sessionLifecycle;
			return (
				live.sdk === sdk &&
				!this.#closed &&
				this.#live.get(live.metadata.id) === live &&
				!this.#retiredLive.has(live) &&
				this.#catalog.sessions.includes(live.metadata) &&
				!lifecycle.disposed &&
				!lifecycle.transitioning &&
				lifecycle.generation === generation &&
				live.sdk.sessionManager === manager &&
				live.sdk.sessionId === sessionId &&
				manager.getSessionId() === managerId &&
				manager.getSessionFile() === sessionFile &&
				manager.getSessionIdentityGeneration() === identityGeneration
			);
		};
	}
	#localTaskCompletion(
		live: LiveSession,
	): (scope: { lineage: string; generation: number; attemptId: string }) => void {
		const current = this.#captureSessionGuard(live);
		const metadata = live.metadata;
		const desktopSessionId = metadata.id;
		const manager = live.sdk.sessionManager;
		const cwd = manager.getCwd();
		const project = this.#catalog.projects.find(item => item.id === metadata.projectId);
		return scope => {
			if (
				!current() ||
				!project ||
				!this.#catalog.projects.includes(project) ||
				project.closed ||
				project.id !== metadata.projectId ||
				!this.#inProject(project, cwd) ||
				metadata.id !== desktopSessionId ||
				manager.getCwd() !== cwd ||
				typeof scope.lineage !== "string" ||
				!scope.lineage.trim() ||
				typeof scope.attemptId !== "string" ||
				!scope.attemptId.trim() ||
				!Number.isSafeInteger(scope.generation) ||
				scope.generation < 0
			)
				return;
			this.#taskCompleted(desktopSessionId, ["local", scope.lineage, scope.generation, scope.attemptId]);
		};
	}
	async #mediaOptions(live: LiveSession, media: PreparedDesktopAttachmentInput["media"]): Promise<MediaOptions> {
		const options: MediaOptions = {};
		const current = this.#captureSessionGuard(live);
		for (const { kind, uploadId, name } of media ?? []) {
			if (!current() || !(kind === "video" ? live.sdk.canReadVideo() : live.sdk.canReadAudio()))
				throw new Error(`The current session cannot accept ${kind} input.`);
			const file = await this.#media.take(live.writerId, uploadId, kind, name, live.sdk.sessionLifecycle.generation);
			if (kind === "video") {
				const reference = await createVideoReference(file);
				if (!reference) throw new Error("Select the video again.");
				options.videoReferences ??= [];
				options.videoReferences.push(reference);
			} else {
				const reference = await createAudioReference(file, /\.webm$/i.test(name) ? { mimeType: "audio/webm" } : {});
				if (!reference) throw new Error("Select the audio file again.");
				options.audioAttachments ??= [];
				options.audioAttachments.push(reference);
			}
		}
		if (!current()) throw new Error("The session changed. Select the attachment again.");
		return options;
	}
	async #promptDelivery(
		live: LiveSession,
		id: string,
		text: string,
		images: ImageContent[],
		settleView: () => void,
		arrival: number,
		alreadyBegun = false,
		allowGateMutation = false,
		editEntryId?: string,
		media?: PreparedDesktopAttachmentInput["media"],
	): Promise<void> {
		let completeTask = this.#localTaskCompletion(live);
		// Only a Stop that arrived after this prompt's request interrupts it.
		const stopped = () => this.#stoppedSince(live.metadata.id, arrival);
		if (!alreadyBegun) await this.#beginDelivery(id, live.metadata.id);
		let accepted = false;
		const settleTerminalView = async () => {
			// An extension or a rejected invocation can leave SDK work running. Do not
			// transfer the view until it settles, or replace the delivery's own error.
			if (live.sdk.isAwaitingIdle) {
				try {
					await live.sdk.waitForIdle();
				} catch {
					return;
				}
			}
			settleView();
		};
		const input = await this.#extensionInput(live, id, text, images, allowGateMutation, settleTerminalView, stopped);
		if (input.handled) return;
		if (stopped()) {
			// A Stop that overtook this prompt before it reached the SDK (its delivery record, startup
			// or an input hook) found nothing to abort. The prompt definitively did not run: hand the
			// text back.
			await settleTerminalView();
			await this.#delivery(id, { disposition: "refused", error: "Prompt stopped before it started" });
			return;
		}
		accepted = this.#deliveries.list().some(receipt => receipt.id === id && receipt.disposition === "accepted");
		text = input.text;
		images = input.images;
		const run: { started?: AttemptRunHandle } = {};
		const terminals = new Map<string, RunTerminal>();
		// This prompt's own user message is the first one its first accepted run appends.
		let promptScope: string | undefined;
		let promptMessage: AgentMessage | undefined;
		let userTurnObserved = false;
		const unsubscribe = live.sdk.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "user") {
				userTurnObserved = true;
				if (promptMessage === undefined && event.scope && scopeKey(event.scope) === promptScope) {
					promptMessage = event.message;
					// Bound by its run's scope, so no queued input with the same text may claim it.
					live.claimedUserTurns.add(event.message);
				}
			}
			if (event.type !== "agent_end" || !event.scope) return;
			const assistant = event.messages.filter(message => message.role === "assistant").at(-1);
			terminals.set(scopeKey(event.scope), {
				reason: event.stopReason,
				pause: event.pauseReason,
				assistant: assistant?.stopReason,
			});
		});
		let journalFailed = false;
		let localOutcome: "completed" | "failed" | undefined;
		const options: {
			onPreflightAcceptCommit: () => Promise<void>;
			onRunAccepted: (handle: AttemptRunHandle) => void;
			onLocalCommandOutcome: (outcome: "completed" | "failed") => void;
		} = {
			onLocalCommandOutcome: outcome => {
				localOutcome = outcome;
			},
			onRunAccepted: handle => {
				const firstRun = run.started === undefined;
				run.started = handle;
				promptScope ??= scopeKey(handle.scope);
				// Revision admission advances lifecycle generation before starting its turn.
				if (editEntryId !== undefined) completeTask = this.#localTaskCompletion(live);
				live.scopeOwners.set(scopeKey(handle.scope), { id, order: 0 });
				// A Stop can still refuse this prompt after its accepted journal write;
				// only the run actually starting replaces the previous failed turn.
				if (firstRun) this.#clearSessionError(live);
			},
			onPreflightAcceptCommit: async () => {
				try {
					await this.#delivery(id, { disposition: "accepted" });
				} catch (error) {
					journalFailed = true;
					throw error;
				}
				accepted = true;
				this.#startAutoTitle(live, text);
			},
		};
		try {
			if (editEntryId !== undefined)
				await live.factory.revise(
					{ entryId: editEntryId, action: "edit", body: text, ...(images.length ? { images } : {}) },
					options,
				);
			else {
				const inputOptions = media ? { ...options, ...(await this.#mediaOptions(live, media)) } : options;
				if (media && stopped()) throw new Error("Prompt stopped before it started");
				if (images.length) await createSessionImageInput(live.sdk).prompt(text, images, inputOptions);
				else await live.sdk.prompt(text, inputOptions);
			}
			await live.sdk.waitForIdle();
		} catch (error) {
			await settleTerminalView();
			// A write of this conversation may have landed without the store confirming it: whatever
			// else happened, the prompt's outcome is unknown, and its text is not offered for a re-send.
			if (!journalFailed && latchedCopy(live.sdk) === "uncertain") {
				await this.#delivery(id, { disposition: "unknown", error: UNCERTAIN_WRITE });
				throw new Error(UNCERTAIN_WRITE);
			}
			if (!journalFailed && stopped()) {
				// The user stopped this prompt. Once its text is in the transcript that is a
				// cancellation. If no run ever took it, it definitively did not run: `refused`
				// is what returns the text to the composer, which `cancelled` would not.
				if (persistedUserTurn(live.sdk, promptMessage)) {
					await this.#delivery(id, { disposition: "cancelled" });
					return;
				}
				if (!run.started && !userTurnObserved) {
					await this.#delivery(id, { disposition: "refused", error: "Prompt stopped before it started" });
					return;
				}
			}
			// The store refused this copy because another process wrote the transcript first. Before
			// any run took the prompt nothing reached the provider: return the text to the composer.
			if (!journalFailed && isEmbeddedAppendRefused(live.sdk) && !run.started && !userTurnObserved) {
				await this.#delivery(id, { disposition: "refused", error: STALE_TRANSCRIPT });
				throw new Error(STALE_TRANSCRIPT);
			}
			// A busy transcript, or an ownership check that failed, refused a write before writing it and
			// stopped nothing. While the prompt's own turn is not in the transcript, its text goes back.
			const passing = journalFailed ? undefined : passingRefusalText(error);
			if (passing && !persistedUserTurn(live.sdk, promptMessage)) {
				await this.#delivery(id, { disposition: "refused", error: passing });
				throw new Error(passing);
			}
			await this.#delivery(
				id,
				journalFailed
					? { disposition: "unknown", error: "Delivery journal unavailable" }
					: {
							disposition: run.started ? "failed" : accepted ? "unknown" : "refused",
							error: run.started ? "Prompt failed" : accepted ? "Prompt outcome unknown" : "Prompt refused",
						},
			);
			if (editEntryId !== undefined && error instanceof SdkRevisionError && error.code === "invalid_input")
				throw new Error("Invalid entry ID for editing");
			throw error;
		} finally {
			unsubscribe();
		}
		// SDK idle is distinct from durable terminal delivery. Retirement may now take
		// the final view while this request continues to own its pending journal write.
		settleView();
		if (localOutcome && !accepted && !run.started && latchedCopy(live.sdk) !== "uncertain") {
			if (localOutcome === "failed") {
				await this.#delivery(id, { disposition: "failed", error: "Local command failed" });
				throw new Error("Local command failed");
			}
			await this.#delivery(id, { disposition: "completed" });
			return;
		}
		const owned = run.started ? terminals.get(scopeKey(run.started.scope)) : undefined;
		if (owned?.assistant === "error" || owned?.assistant === "aborted" || owned?.reason === "cancelled") {
			// A user Stop whose prompt text is already in the transcript is a cancellation, not
			// an uncertain outcome. A Host abort (workspace close, session switch) stays unknown.
			if (owned.assistant !== "error" && stopped() && persistedUserTurn(live.sdk, promptMessage)) {
				await this.#delivery(id, { disposition: "cancelled" });
				return;
			}
			// A failed turn after an uncertain write is unknown too: its text may be in the transcript.
			const failed = owned.assistant === "error" && latchedCopy(live.sdk) !== "uncertain";
			await this.#delivery(id, {
				disposition: failed ? "failed" : "unknown",
				error: failed ? "Prompt failed" : "Prompt outcome unknown",
			});
			if (owned.assistant === "error" && run.started) this.#recordScopeFailure(live, run.started.scope, id);
			throw new Error(owned.assistant === "error" ? "Prompt failed" : "Prompt outcome unknown");
		}
		await this.#delivery(id, {
			disposition:
				accepted && ranToRest(owned) && owned?.assistant && latchedCopy(live.sdk) !== "uncertain"
					? "completed"
					: "unknown",
		});
		if (accepted && run.started && owned?.reason === "completed" && owned.assistant === "stop")
			completeTask(run.started.scope);
	}
	/**
	 * Finds the transcript user turn that is this queued input's own. The SDK does not say which
	 * turn an input became, so the match is by exact text, made one-to-one: a turn already claimed
	 * (including a prompt's own, bound by scope) is skipped and the first free match is claimed.
	 *
	 * Claims happen as terminals settle. The SDK settles a run's inputs in the order it took them
	 * and runs end one after another; each Host terminal handler then waits only for its own
	 * queued-receipt write, which the journal completes in admission order. The only input taken
	 * but never appended is a steer handed back by the Stop that ends its run (a taken follow-up
	 * is always appended), and it is the last one taken. Every input taken before it was admitted
	 * before it too (steers are taken in admission order and ahead of any follow-up waiting at the
	 * same boundary), so all of them claim first, their own turns are the free matches, and the
	 * handed-back steer finds none. A follow-up claiming ahead of an earlier-taken steer can only
	 * swap two appended turns of the same text, which changes no outcome.
	 */
	#claimUserTurn(live: LiveSession, claimant: UserTurnClaimant): AgentMessage | undefined {
		const turn = claimant.turns.find(
			message => !live.claimedUserTurns.has(message) && copyableMessageText(message) === claimant.text,
		);
		if (turn) live.claimedUserTurns.add(turn);
		return turn;
	}
	#clearSessionError(live: LiveSession): void {
		if (live.error === undefined && live.errorOwner === undefined) return;
		live.error = undefined;
		live.errorOwner = undefined;
		this.#publish(live);
	}
	#recordScopeFailure(
		live: LiveSession,
		scope: { lineage: string; generation: number; attemptId: string },
		fallback: string,
	): void {
		if (this.#live.get(live.metadata.id) !== live || scope.generation < (live.errorScopeGeneration ?? -1)) return;
		live.errorScopeGeneration = scope.generation;
		live.errorScopeKey = scopeKey(scope);
		live.error = "Prompt failed";
		live.errorOwner = live.scopeOwners.get(scopeKey(scope))?.id ?? fallback;
		this.#publish(live);
	}
	async #exclusive<T>(
		live: LiveSession,
		operation: (settleView: () => void) => Promise<T>,
		retireGates = false,
		persistSource = true,
		// Only a prompt whose turn failed describes the conversation. The `prompt`
		// request passes its id; `command.run` records the failure of the prompt it
		// forwards itself. Leaving this unset means this helper records nothing:
		// `retry()` returning false becomes a request error, and a failed compaction
		// is a refused maintenance step, so neither marks the session failed and each
		// reports through its own request.
		recordFailure?: string,
	): Promise<T> {
		if (live.busy || live.sdk.isStreaming || live.operator?.isBusy())
			throw new Error("Another operation is running. Try again when it finishes.");
		live.busy = true;
		const done = Promise.withResolvers<void>();
		live.exclusiveDone = done.promise;
		live.gateMutation = retireGates;
		// The failed-turn banner stays visible through unrelated operations and
		// refused prompts; only an admitted prompt clears it.
		live.errorScopeGeneration = undefined;
		live.errorScopeKey = undefined;
		live.scopeOwners.clear();
		live.errorEpoch = (live.errorEpoch ?? 0) + 1;
		this.#publish(live);
		// Delete disposes inside its own operation; fork owns a separate publication.
		// Only requests that owe source persistence participate in this handoff.
		const ready = persistSource ? Promise.withResolvers<void>() : undefined;
		const viewHandoff: ExclusiveViewHandoff | undefined = ready
			? { ready: ready.promise, settle: () => ready.resolve() }
			: undefined;
		live.exclusiveViewHandoff = viewHandoff;
		// Set when the store refused this operation's write, or could not confirm it. Its wording waits
		// for the replacement below.
		let staleError: Error | undefined;
		// Set when the SDK refused to write because another process holds the conversation now.
		let heldNow: SessionHeldError | undefined;
		try {
			if (retireGates) await live.gatePresenter?.withdrawAll();
			return await operation(() => viewHandoff?.settle());
		} catch (caught) {
			// Any write this operation made may meet the store's refusal; say it plainly, once.
			const latched = latchedCopy(live.sdk);
			if (latched) staleError = new Error(latchedText(latched));
			// The copy opened without the conversation's claim (it timed out or failed open) and another
			// process holds it now: nothing was written, and the row turns held below.
			heldNow = latched ? undefined : heldRefusal(caught);
			const passing = passingRefusalText(caught);
			const error =
				staleError ?? (heldNow ? new HeldElsewhere(heldNow.holder) : passing ? new Error(passing) : caught);
			if (
				recordFailure &&
				!live.errorOwner &&
				this.#deliveries.list().some(receipt => receipt.id === recordFailure && receipt.disposition === "failed")
			) {
				live.error = this.#error(error);
				live.errorOwner = recordFailure;
			}
			throw error;
		} finally {
			live.streamingMessage = undefined;
			viewHandoff?.settle();
			try {
				this.#cancelQuestions(live);
				if (viewHandoff?.transferred) await viewHandoff.transferred;
				else if (persistSource) {
					const persistence = this.#persistLive(live);
					if (viewHandoff) viewHandoff.persistence = persistence;
					await persistence;
				}
			} finally {
				live.gateMutation = false;
				live.busy = false;
				live.exclusiveViewHandoff = undefined;
				done.resolve();
				if (live.exclusiveDone === done.promise) live.exclusiveDone = undefined;
				if (this.#live.get(live.metadata.id) === live) this.#publish(live);
				// The refusal lasts for this copy's lifetime. Replace it now, so the user sees the
				// other surface's turns (or, held, the holder) instead of a conversation that fails every
				// write.
				const latched = latchedCopy(live.sdk);
				if (latched || heldNow) {
					const replacement = await this.#replaceStale(live);
					// The request's error tells only what actually happened to the conversation.
					if (staleError && latched) {
						const before = staleError.message;
						staleError.message = latchedText(latched, replacement);
						if (live.errorOwner && live.error === before) live.error = staleError.message;
					}
				}
			}
		}
	}
	/**
	 * A user Stop; a confirmed Release stops a conversation exactly this way. `arrival` is the
	 * arrival number of the request that asked for it.
	 */
	async #stop(live: LiveSession, arrival: number): Promise<void> {
		if (live.operator?.isBusy()) {
			if (!live.operatorCurrentId)
				throw new Error("Waiting for the previous command to settle. Stop cannot be proven for this conversation.");
			live.operator.abort({ operationId: live.operatorCurrentId });
			this.#publish(live);
			return;
		}
		// This Stop goes on to stop the run. Record its arrival before releasing anything it
		// interrupts, so every input that arrived earlier sees it from here on. A Stop that only
		// cancelled a shell command, or could not proceed, returned above without recording.
		this.#recordRunStop(live.metadata.id, arrival);
		// A failure publishing a cancellation must not leave the remaining queue or provider running.
		const failures: unknown[] = [];
		try {
			this.#cancelQuestions(live);
		} catch (error) {
			failures.push(error);
		}
		// An input still queued never reached the conversation, so Stop hands it back: `removed`
		// returns its text to the composer, where `cancelled` would drop it. This write lands
		// before the SDK's own cancellation report, which the final receipt then ignores.
		for (const tracked of live.queued.values()) {
			try {
				if (!tracked.submission.cancel()) continue;
				// Mark the handoff before yielding to either SDK observer, even if the write fails.
				this.#handedBack.add(tracked.deliveryId);
				await this.#delivery(tracked.deliveryId, { disposition: "removed" });
			} catch (error) {
				failures.push(error);
			}
		}
		// Stop means stop: the default cause ends the run without starting another. A user steer it
		// did not take is dropped and reported removed; an agent follow-up stays queued for the next
		// turn. The TUI's `user_interrupt` would resume into both at once. Outcomes are classified
		// from the recorded Stop, not from the cause.
		try {
			await live.sdk.abort({ timeoutMs: CLOSE_ABORT_TIMEOUT_MS });
			this.#publish(live);
		} catch (error) {
			failures.push(error);
		}
		if (failures.length === 1) throw failures[0];
		if (failures.length)
			throw new AggregateError(failures, "Stop could not complete all cancellations and delivery updates");
	}
	#recordRunStop(sessionId: string, arrival: number): void {
		this.#runStops.set(sessionId, Math.max(this.#runStops.get(sessionId) ?? 0, arrival));
	}
	/**
	 * Work Release would stop: a turn, queued input, a command, an approval, a question still
	 * waiting, background work, or the result of a job a turn waited for that has not started its
	 * turn yet (the job is over, so no background work is left to count it).
	 */
	#releaseWouldStop(
		live: LiveSession,
		// What a confirmed Release would end; when the view cannot be read now, the count last read.
		background = this.#backgroundWork(live) ?? live.backgroundSeen ?? 0,
	): { running: boolean; queued: number; background?: number; awaitedResults?: true } | undefined {
		// Read the gates now, not from the last published activity: an approval can be waiting with
		// nothing else running, and releasing the writer would leave it unanswerable here.
		const gates = live.activity.getSnapshot().sessionState?.gates;
		const running =
			live.sdk.isStreaming ||
			live.exclusiveDone !== undefined ||
			live.operator?.isBusy() === true ||
			(gates?.available === true && gates.pending.length > 0) ||
			[...this.#questions.values()].some(pending => pending.ownerToken === live.viewOwnerToken) ||
			(background === 0 && live.sdk.isAwaitingJobs);
		// Releasing the writer disposes the session, which ends its background work too.
		if (!running && live.queued.size === 0 && background === 0) return undefined;
		return {
			running,
			queued: live.queued.size,
			...(background > 0 ? { background } : {}),
			// Read separately from the count: other jobs can be running beside the awaited one.
			...(live.sdk.isAwaitingJobs ? { awaitedResults: true as const } : {}),
		};
	}
	/**
	 * Background work disposing this session would end: jobs still running, and tasks running,
	 * queued or paused. Read from the SDK's job view, which, unlike the published activity snapshot,
	 * is complete, current and consumes no acknowledgement. A session without that view has no job
	 * manager, so it owns no background work. `undefined` when the view cannot be read now: mid-
	 * transition, or a read that failed. Schedules are not counted: the SDK keys them by agent id,
	 * which every conversation the app opens shares, so the view lists every conversation's
	 * schedules and cannot say which are this one's.
	 */
	#backgroundWork(live: LiveSession): number | undefined {
		// Reading the SDK's job view mid-transition retires it, and the SDK rebuilds it afterwards,
		// which would leave the activity card on a stale view.
		if (live.sdk.sessionLifecycle.transitioning) return undefined;
		let snapshot: JobObservationSnapshot | undefined;
		try {
			snapshot = live.factory.jobObservation?.getSnapshot();
		} catch {
			return undefined;
		}
		if (!snapshot) return 0;
		const tasks = snapshot.tasks.filter(
			task => task.status === "running" || task.status === "queued" || task.status === "paused",
		);
		// A running task is also listed as the job that runs it; count it once.
		const taskJobs = new Set(tasks.flatMap(task => (task.currentJobId ? [task.currentJobId] : [])));
		const jobs = snapshot.jobs.filter(job => job.status === "running" && !taskJobs.has(job.id));
		live.backgroundSeen = jobs.length + tasks.length;
		return live.backgroundSeen;
	}
	/**
	 * Release: let go of one conversation's claim without deleting it, so another process (a
	 * terminal) can continue it. The final view is saved first, so Continue here lands where the app
	 * left off unless someone appended. Work in progress needs explicit confirmation and is stopped
	 * through Stop, whose receipts classify each input as usual. The row stays released, read-only,
	 * until the user explicitly reconnects. A remote close does not set that preference.
	 */
	async #releaseConversation(
		metadata: SavedSession,
		confirm: boolean,
		arrival: number,
		origin: "desktop" | "remote",
	): Promise<DesktopReleaseResult> {
		// One release at a time: a Release already releasing this conversation finishes first.
		for (let pending = this.#releasing.get(metadata.id); pending; pending = this.#releasing.get(metadata.id))
			await pending.catch(() => {});
		// Fence before this Release's first await, so a request that arrives while it waits for an
		// open in flight is refused like one that arrives after it commits. Every request that arrives
		// from here sees the conversation as not writable; Continue here or delete waits for the fence.
		// A Release that only asks for confirmation lifts it again.
		const release = Promise.withResolvers<void>();
		release.promise.catch(() => {});
		this.#releasing.set(metadata.id, release.promise);
		try {
			const opening = this.#opening.get(metadata.id);
			if (opening) await opening.catch(() => {});
			for (let auto = this.#autoReleasing.get(metadata.id); auto; auto = this.#autoReleasing.get(metadata.id))
				await auto;
			// No await from here to the commit below.
			const live = this.#live.get(metadata.id);
			const stopping = live ? this.#releaseWouldStop(live) : undefined;
			if (stopping && !confirm) return { released: false, confirm: stopping };
			if (live && stopping && live.operator?.isBusy() && !live.operatorCurrentId)
				throw new Error("Waiting for the previous command to settle. Stop cannot be proven for this conversation.");
			// Committed. Like a Stop, this ends anything an earlier input would start: every input that
			// arrived before it is refused or handed back.
			this.#recordRunStop(metadata.id, arrival);
			return await this.#releaseWriter(metadata, live, stopping !== undefined, arrival, origin);
		} finally {
			if (this.#releasing.get(metadata.id) === release.promise) this.#releasing.delete(metadata.id);
			release.resolve();
		}
	}
	/** The committed part of Release: stop, settle every receipt, then dispose the session and its claim. */
	async #releaseWriter(
		metadata: SavedSession,
		found: LiveSession | undefined,
		stopping: boolean,
		arrival: number,
		origin: "desktop" | "remote",
	): Promise<DesktopReleaseResult> {
		const releaseBudget = origin === "desktop" ? RELEASE_BUDGET : REMOTE_RELEASE_BUDGET;
		let live = found;
		if (live) {
			// Stopping is bounded like a workspace close's abort: a wedged run fails this Release
			// with "still stopping" (the fence lifts and nothing is released) instead of leaving the
			// conversation refused until restart.
			const stopBudget = AbortSignal.timeout(releaseBudget.stopMs);
			const stopped = live;
			// Only running out of the budget means "still stopping". The stop itself is this
			// Release's own work, so its failure is the answer; the other waits join work another
			// request owns and reports, so their failures are not this Release's.
			const within = async (work: Promise<unknown> | undefined, own = false) => {
				if (!work) return;
				const joined = own ? work : work.catch(() => {});
				// Past the budget nobody awaits it any more; a late failure must not go unhandled.
				joined.catch(() => {});
				try {
					await bounded(joined, stopBudget);
				} catch (error) {
					if (stopBudget.aborted) throw new Error(STILL_STOPPING);
					throw error;
				}
			};
			if (stopping) await within(this.#stop(stopped, arrival), true);
			// A stopped shell command settles on its own schedule; wait for it within the same budget.
			await within(
				(async () => {
					while (stopped.operator?.isBusy() && !stopBudget.aborted) await Bun.sleep(25);
				})(),
			);
			// Join the stopped request until its receipt and view are written; disposing earlier would
			// turn a cancelled prompt into an unknown one.
			for (let attempt = 0; attempt < 3 && stopped.exclusiveDone; attempt++) await within(stopped.exclusiveDone);
			// The final view and idle belong to the stop budget too, ahead of the separate settle wait.
			await within(stopped.viewPersistence);
			if (stopped.sdk.isStreaming) await within(stopped.sdk.waitForIdle());
			// Inputs still being admitted (a delivery record, an input hook, the SDK's admission) are
			// refused or handed back against the recorded stop; let them finish against this session.
			const budget = AbortSignal.timeout(releaseBudget.settleMs);
			await bounded(Promise.allSettled([...(this.#inputs.get(metadata.id) ?? [])]), budget).catch(() => {});
			// The Stop's sweep, and the queued branch's own check after it, handed back what no run took.
			// Let the inputs the run took settle from this session's transcript before it is disposed.
			await bounded(Promise.allSettled([...stopped.settling]), budget).catch(() => {});
			const current = this.#live.get(metadata.id);
			if (current && (current.busy || current.sdk.isStreaming || current.operator?.isBusy()))
				throw new Error(STILL_STOPPING);
			live = current;
		}
		// From here every writing request refuses, and nothing reopens the writer behind this.
		if (origin === "desktop" && !metadata.manualRelease) {
			// The stop may refuse. Once settled, commit consent before giving up the claim,
			// even when retirement has no view to save or no writer is currently open.
			metadata.manualRelease = true;
			try {
				await this.#save();
			} catch (error) {
				delete metadata.manualRelease;
				this.#emitRow(metadata);
				throw error;
			}
		}
		if (origin === "remote" && !this.#held.has(metadata.id)) this.#released.set(metadata.id, undefined);
		this.#displaced.delete(metadata.id);
		const failures: unknown[] = [];
		if (live) {
			this.#live.delete(metadata.id);
			this.#retiredLive.add(live);
			live.queued.clear();
			try {
				// Persists the final view and saves the catalog; the session's teardown ends its claim.
				await this.#retireWriter(live);
			} catch (error) {
				failures.push(error);
			}
		}
		await this.#loadReadOnly(metadata);
		// No row was added or removed: a full session frame, never the snapshot's budget-split copy.
		this.#emit({ type: "session", session: this.#dto(metadata) });
		if (failures.length === 1) throw failures[0];
		if (failures.length) throw new AggregateError(failures, "Release could not let go of every resource");
		return { released: true, session: this.#dto(metadata) };
	}
	/**
	 * Whether the app may let go of this conversation on its own: nothing runs, waits or is queued
	 * in it, read now rather than from the last published activity, and it owns no background work.
	 * Background work that cannot be read now counts as work: it is reconsidered at the next sweep.
	 */
	#idleForRelease(live: LiveSession): boolean {
		const background = this.#backgroundWork(live);
		return (
			background === 0 &&
			this.#live.get(live.metadata.id) === live &&
			!this.#opening.has(live.metadata.id) &&
			!this.#releasing.has(live.metadata.id) &&
			!live.busy &&
			!live.startupPending &&
			!live.gateMutation &&
			live.settling.size === 0 &&
			(this.#inputs.get(live.metadata.id)?.size ?? 0) === 0 &&
			this.#releaseWouldStop(live, background) === undefined &&
			!this.#remotelyInUse(live)
		);
	}
	/**
	 * Whether a conversation about to open publishes an SDK endpoint remote clients attach to.
	 * Only a managed conversation (the broker reuses only those), and only when the broker closes
	 * one session of an owner like the app through its endpoint, so a remote close is a Release of
	 * that conversation. A broker that predates that refuses every close of the app's rows (they
	 * carry no process identity it could signal), so to it the app publishes nothing and a remote
	 * resume answers that the app holds the conversation. One that cannot be reached counts as not
	 * supporting it.
	 *
	 * An open waits at most 2 seconds for the answer (a broker that has to be started can take far
	 * longer): past that the conversation opens without an endpoint (`#ownerCloseAnswer`).
	 */
	async #remoteControlled(metadata: SavedSession): Promise<boolean> {
		if (!this.#remoteControl || metadata.scope !== "managed") return false;
		const waited = Promise.withResolvers<boolean>();
		const timer = setTimeout(() => {
			logger.warn("Desktop remote control is off for a conversation: the SDK broker did not answer in time", {
				waitedMs: OWNER_CLOSE_PROBE_WAIT_MS,
			});
			waited.resolve(false);
		}, OWNER_CLOSE_PROBE_WAIT_MS);
		timer.unref?.();
		try {
			return await Promise.race([this.#ownerCloseAnswer(), waited.promise]);
		} finally {
			clearTimeout(timer);
		}
	}
	/**
	 * The remote control of the conversation `id` is about to open. Its hooks act only for the copy
	 * that carries this value: one already replaced or let go of accepts and releases nothing.
	 */
	#remoteControlFor(id: string): RemoteControl {
		const current = () => {
			const live = this.#live.get(id);
			return live?.remote === remote ? live : undefined;
		};
		const remote: RemoteControl = {
			onSessionClose: async request => {
				const live = current();
				if (live) await this.#acceptRemoteClose(live, request);
			},
			onShutdown: () => {
				const live = current();
				if (live) this.#remoteRelease(live);
			},
		};
		return remote;
	}
	/**
	 * The broker's answer about owner-routed close, asked once and reused for a minute. The Host
	 * asks first as it initializes (once the agent directory is settled), so the broker is started
	 * on demand (as a terminal starts it) before the first conversation opens. A failed answer is
	 * asked again at the next open. An answer reused after the broker was replaced is still safe:
	 * see `#remoteControlled`. A positive answer publishes endpoints for conversations already open
	 * without one (`#publishLateEndpoints`).
	 */
	#ownerCloseAnswer(): Promise<boolean> {
		const probe = this.#ownerCloseProbe;
		if (probe && !(probe.settled && Date.now() - probe.at > OWNER_CLOSE_PROBE_TTL_MS)) return probe.answer;
		const started: OwnerCloseProbe = {
			at: Date.now(),
			settled: false,
			answer: this.#brokerSupportsOwnerSessionClose(this.agentDir).catch(error => {
				logger.warn("Desktop remote control is off: the SDK broker is unavailable", {
					error: this.#diagnostic(error),
				});
				if (this.#ownerCloseProbe === started) this.#ownerCloseProbe = undefined;
				return false;
			}),
		};
		void started.answer.then(supported => {
			started.settled = true;
			started.supported = supported;
			started.at = Date.now();
			if (supported) this.#publishLateEndpoints();
		});
		this.#ownerCloseProbe = started;
		return started.answer;
	}
	/**
	 * Conversations open without an endpoint when the broker's positive answer arrives (an open
	 * stopped waiting for it, or an earlier answer was negative) get one: each is reopened, the way a
	 * stale copy is, once it is idle, and the ones still busy are tried again every sweep interval.
	 * Each is reopened at most once for this answer.
	 */
	#publishLateEndpoints(): void {
		if (this.#closed || !this.#remoteControl) return;
		for (const live of this.#live.values())
			if (!live.remote && live.metadata.scope === "managed") this.#lateEndpoints.add(live.metadata.id);
		this.#reopenLateEndpoints();
	}
	#reopenLateEndpoints(): void {
		if (this.#closed) return;
		for (const id of this.#lateEndpoints) {
			const live = this.#live.get(id);
			if (!live || live.remote) this.#lateEndpoints.delete(id);
			else if (
				// Never the shown conversation: the user may be typing a draft the Host cannot see. It gets
				// its endpoint once deselected, or earlier through a select or send's stale-copy reload.
				id !== this.#selected &&
				// Inputs still being admitted finish against this copy first, as before a release.
				(this.#inputs.get(id)?.size ?? 0) === 0 &&
				this.#reloadable(live)
			) {
				this.#lateEndpoints.delete(id);
				void this.#reload(live).catch(error => {
					// Held by another process now: the row says so.
					if (!(error instanceof HeldElsewhere))
						logger.warn("Desktop could not reopen a conversation to publish its endpoint", {
							error: this.#diagnostic(error),
						});
				});
			}
		}
		this.#scheduleLateEndpoints();
	}
	#scheduleLateEndpoints(): void {
		if (this.#closed || this.#lateEndpointsTimer || this.#lateEndpoints.size === 0) return;
		this.#lateEndpointsTimer = setTimeout(() => {
			this.#lateEndpointsTimer = undefined;
			this.#reopenLateEndpoints();
		}, this.#releaseTimings.sweepMs);
		this.#lateEndpointsTimer.unref?.();
	}
	/**
	 * A remote client keeps the conversation from being let go of on its own: while one is attached
	 * through its endpoint (an observer-only chat daemon does not count), and for the background
	 * window (`backgroundIdleMs`) after its last remote turn, so a client between prompts keeps it.
	 */
	#remotelyInUse(live: LiveSession): boolean {
		if (!live.remote) return false;
		if ((sdkEndpointAttachedClients(live.sdk.sessionManager.getSessionId()) ?? 0) > 0) return true;
		return (
			live.remoteActivityAt !== undefined &&
			Date.now() - live.remoteActivityAt < this.#releaseTimings.backgroundIdleMs
		);
	}
	/**
	 * A broker close of this conversation reached its endpoint: a remote client's `session.close`,
	 * or a handover. It is a Release of this conversation alone, never of the app. With `ifIdle`
	 * a conversation with work in progress refuses as busy, as any idle-fenced close does; without
	 * it the close is a confirmed Release, which stops that work through Stop first. Every refusal is
	 * made here, before the SDK answers; the Release itself runs once the answer is written
	 * (`#remoteRelease`, from the SDK's shutdown call).
	 */
	async #acceptRemoteClose(live: LiveSession, request: { ifIdle: boolean }): Promise<void> {
		if (this.#closed || this.#live.get(live.metadata.id) !== live || this.#releasing.has(live.metadata.id)) return;
		if (request.ifIdle && (live.busy || this.#releaseWouldStop(live) !== undefined))
			throw Object.assign(new Error("Session is not idle."), { code: "busy" });
		if (live.remoteClosing) clearTimeout(live.remoteClosing.timer);
		const closing = {
			ifIdle: request.ifIdle,
			// Forgotten unless the SDK's shutdown call follows the answer (REMOTE_CLOSE_ACCEPTANCE_MS).
			timer: setTimeout(() => {
				if (live.remoteClosing === closing) live.remoteClosing = undefined;
			}, REMOTE_CLOSE_ACCEPTANCE_MS),
		};
		closing.timer.unref?.();
		live.remoteClosing = closing;
	}
	/**
	 * Releases a conversation whose remote close was accepted and answered. An idle-fenced close
	 * releases without confirmation, so work that started meanwhile keeps it (the broker then
	 * reports the close as not taken); any other close is a confirmed Release. Both stop and settle
	 * on the remote budget (`REMOTE_RELEASE_BUDGET`).
	 */
	#remoteRelease(live: LiveSession): void {
		const closing = live.remoteClosing;
		if (!closing) return;
		clearTimeout(closing.timer);
		live.remoteClosing = undefined;
		if (this.#closed || this.#live.get(live.metadata.id) !== live) return;
		void this.#releaseConversation(live.metadata, !closing.ifIdle, ++this.#arrivals, "remote").catch(error =>
			logger.error("Desktop could not release a conversation a remote client closed", {
				error: this.#diagnostic(error),
			}),
		);
	}
	/**
	 * Let go of an idle conversation on its own (D2): dispose its session, which saves its final
	 * view and ends its claim. A request for it meanwhile waits and opens it again; nothing about the
	 * row changes, so selecting it later simply takes it back.
	 */
	#autoRelease(live: LiveSession): Promise<void> {
		const id = live.metadata.id;
		this.#displaced.delete(id);
		this.#live.delete(id);
		this.#retiredLive.add(live);
		const done = Promise.withResolvers<void>();
		this.#autoReleasing.set(id, done.promise);
		void (async () => {
			try {
				this.#cancelQuestions(live);
				// A select meanwhile waits for this (#open joins #autoReleasing), so it does not reopen the
				// conversation beside the old writer's teardown, within #retireWriter's bounded wait.
				await this.#retireWriter(live);
				// Its history stays shown, from the transcript, until a select takes it again.
				await this.#loadReadOnly(live.metadata);
			} catch (error) {
				logger.error("Desktop could not let go of an idle conversation", { error: this.#diagnostic(error) });
			} finally {
				if (this.#autoReleasing.get(id) === done.promise) this.#autoReleasing.delete(id);
				done.resolve();
			}
		})();
		return done.promise;
	}
	/** Starts the periodic check for conversations to let go of, while there may be any. */
	#scheduleReleaseSweep(): void {
		if (this.#releaseSweep || this.#closed) return;
		if (this.#displaced.size === 0 && this.#backgroundSince === undefined) return;
		this.#releaseSweep = setTimeout(() => {
			this.#releaseSweep = undefined;
			void this.#sweepReleases().finally(() => this.#scheduleReleaseSweep());
		}, this.#releaseTimings.sweepMs);
		this.#releaseSweep.unref?.();
	}
	/**
	 * Lets go of what is due: a conversation switched away from (after the grace, so Cancel keeps
	 * it), and, after the window has been in the background long enough, every conversation it
	 * showed, the shown one included. Work in progress is never released; it is reconsidered later.
	 */
	async #sweepReleases(): Promise<void> {
		if (this.#closed) return;
		const now = Date.now();
		const background =
			this.#backgroundSince !== undefined && now - this.#backgroundSince >= this.#releaseTimings.backgroundIdleMs;
		const due: LiveSession[] = [];
		for (const [id, since] of this.#displaced) {
			const live = this.#live.get(id);
			if (!live || id === this.#selected) this.#displaced.delete(id);
			else if ((background || now - since >= this.#releaseTimings.deselectGraceMs) && this.#idleForRelease(live))
				due.push(live);
		}
		const shown = this.#selected ? this.#live.get(this.#selected) : undefined;
		if (background && shown && this.#idleForRelease(shown)) {
			this.#backgroundReleased = shown.metadata.id;
			due.push(shown);
		}
		await Promise.all(due.map(live => this.#autoRelease(live)));
	}
	/** The window's focus: in the background long enough, idle conversations are let go of. */
	async #focus(focused: boolean): Promise<void> {
		if (!focused) {
			this.#backgroundSince ??= Date.now();
			this.#scheduleReleaseSweep();
			return;
		}
		this.#backgroundSince = undefined;
		// Whether the shown conversation's holder has let go is checked at once.
		await this.#probeHeld();
		// The shown conversation was let go of in the background: take it back if nobody took it.
		const returning = this.#backgroundReleased;
		this.#backgroundReleased = undefined;
		const metadata = returning && returning === this.#selected ? this.#catalogRow(returning) : undefined;
		if (!metadata || this.#live.has(metadata.id) || !this.#writable(metadata)) return;
		try {
			this.#publish(await this.#open(metadata));
		} catch (error) {
			// Held by another process now: the row says so.
			if (!(error instanceof HeldElsewhere))
				logger.error("Desktop could not take a conversation back", { error: this.#diagnostic(error) });
		}
	}
	/** The window shows `id` now: the conversation it showed before is let go of once idle, after the grace. */
	#select(id: string): void {
		const previous = this.#selected;
		this.#selected = id;
		this.#displaced.delete(id);
		if (this.#backgroundReleased !== id) this.#backgroundReleased = undefined;
		if (previous && previous !== id && this.#live.has(previous)) this.#displace(previous);
	}
	#displace(id: string): void {
		this.#displaced.set(id, Date.now());
		this.#scheduleReleaseSweep();
	}
	#catalogRow(id: string): SavedSession | undefined {
		return this.#catalog.sessions.find(session => session.id === id);
	}
	/** Show a conversation the app does not write, from its transcript, re-reading only a changed file. */
	async #loadReadOnly(metadata: SavedSession): Promise<ReadOnlyView> {
		const file = metadata.file ? this.#sessionPath(metadata.file, metadata.scope) : undefined;
		const stat = file ? await fs.stat(file).catch(() => undefined) : undefined;
		const stamp = stat ? this.#statFingerprint(stat) : "";
		const cached = this.#readOnly.get(metadata.id);
		if (cached && cached.stamp === stamp) return cached;
		const view = metadata.view;
		const history =
			file && stat
				? await readEmbeddedTranscriptHistory(
						file,
						view && {
							entryId: view.leafEntryId,
							...(metadata.viewTail === undefined ? {} : { whenTail: metadata.viewTail }),
						},
						undefined,
						{ unknownEntries: "topology" },
					)
				: undefined;
		const loaded: ReadOnlyView = {
			stamp,
			viewOwnerToken: Symbol("desktop view owner"),
			// Another transcript at the recorded path is not this conversation's history.
			messages: history && (!metadata.sessionId || history.sessionId === metadata.sessionId) ? history.messages : [],
		};
		if (cached) this.#discardOwner(metadata.id, cached);
		this.#readOnly.set(metadata.id, loaded);
		return loaded;
	}
	/**
	 * Requests on a conversation the app does not write. Reads answer from the transcript; delete
	 * removes it without opening a writer; everything else refuses before any work starts.
	 */
	async #dispatchReadOnly(request: DesktopRequest, metadata: SavedSession): Promise<unknown> {
		const { method, params } = request;
		switch (method) {
			case "session.select":
				await this.#loadReadOnly(metadata);
				this.#emit({ type: "session", session: this.#dto(metadata) });
				return this.#dto(metadata);
			case "history.get": {
				const offset = params.offset === undefined ? 0 : params.offset;
				const limit = params.limit === undefined ? HISTORY_PAGE_LIMIT : params.limit;
				if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0)
					throw new Error("Invalid history offset");
				if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > HISTORY_PAGE_LIMIT)
					throw new Error("Invalid history limit");
				const view = await this.#loadReadOnly(metadata);
				// Ownership can change while the transcript is read: discard this page instead of issuing
				// references for an owner the next request will no longer resolve.
				if (this.#readOnly.get(metadata.id) !== view || (this.#writable(metadata) && this.#live.has(metadata.id)))
					throw new Error("Session changed. Select the conversation again.");
				const bodies = this.#answerStore(view, metadata.id, true);
				const { total, page, truncated } = projectHistoryPage(
					view.messages,
					offset,
					limit,
					text => this.#redact(text),
					undefined,
					bodies.project,
				);
				this.#retainHistoryPage(view, metadata, page);
				return { sessionId: metadata.id, total, offset, messages: page, truncated } satisfies DesktopHistory;
			}
			case "activity.get":
				return {
					sessionId: metadata.id,
					revision: 0,
					activity: {
						available: false,
						reason: READ_ONLY_ACTIVITY,
						sessionGeneration: "read-only",
						connectionGeneration: this.#connectionGeneration,
					},
				} satisfies DesktopActivityUpdate;
			case "session.fork":
				// Fork into a new conversation: the held original is read in place, never written.
				if (this.#connection(metadata) !== "connected") return this.#forkHeld(metadata, params);
				throw this.#notWritable(metadata);
			case "session.delete": {
				// The normal metadata-delete path persists deletion intent first and binds the unlink
				// to the row's transcript identity, so a crash is replayable and a replacement survives.
				let result: null;
				try {
					result = await this.#forgetMissingSession(metadata);
				} catch (error) {
					const held = heldRefusal(error);
					if (held) throw new Error(heldDeleteText(held.holder));
					throw error;
				}
				const view = this.#readOnly.get(metadata.id);
				this.#readOnly.delete(metadata.id);
				if (view) this.#discardOwner(metadata.id, view);
				return result;
			}
			default:
				throw this.#notWritable(metadata);
		}
	}
	/** Replaces a live copy the store refused, once no work remains on it. */
	async #replaceStale(live: LiveSession): Promise<StaleReplacement> {
		const id = live.metadata.id;
		if (this.#closed || !this.#catalog.sessions.includes(live.metadata)) return "deferred";
		// A concurrent request already retired this copy; its reopen decides the outcome.
		if (this.#live.get(id) !== live) {
			const opening = this.#opening.get(id);
			if (!opening) return this.#live.has(id) ? "reloaded" : "failed";
			return opening.then(
				() => "reloaded" as const,
				() => (this.#held.has(id) ? ("held" as const) : ("failed" as const)),
			);
		}
		// Queued input can never be written by a refused copy. Hand back what no run has taken yet:
		// `refused` returns its text to the composer, and the copy no longer waits on it.
		for (const tracked of [...live.queued.values()]) {
			if (!tracked.submission.cancel()) continue;
			live.queued.delete(tracked.dto.id);
			await this.#delivery(tracked.deliveryId, {
				disposition: "refused",
				error: latchedText(latchedCopy(live.sdk) ?? "stale"),
			});
		}
		// Input a run already took, a gate or extension startup still needs this copy. The next
		// select or prompt after that work settles reloads it (see #refreshIfMoved).
		if (!this.#reloadable(live)) return "deferred";
		try {
			this.#publish(await this.#reload(live));
			return "reloaded";
		} catch (error) {
			// Another process holds it now; the row is shown read-only.
			if (this.#held.has(id)) return "held";
			logger.error("Desktop could not reopen a conversation changed elsewhere", { error: this.#diagnostic(error) });
			// The app keeps showing the last copy beside the error; selecting again opens a fresh one.
			return "failed";
		}
	}
	/**
	 * Nothing a reload could interrupt or lose: no run, queued input, question, gate, startup or
	 * background work, and no awaited job's result still waiting to start its turn.
	 */
	#reloadable(live: LiveSession): boolean {
		return this.#idle(live) && this.#backgroundWork(live) === 0 && !live.sdk.isAwaitingJobs;
	}
	/** No run, queued input, question, gate or startup: nothing a new request would join. Background work may still run. */
	#idle(live: LiveSession): boolean {
		const gates = live.activityUpdate?.activity.sessionState?.gates;
		return (
			this.#live.get(live.metadata.id) === live &&
			!this.#opening.has(live.metadata.id) &&
			!this.#releasing.has(live.metadata.id) &&
			!live.busy &&
			!live.sdk.isStreaming &&
			live.queued.size === 0 &&
			!live.operator?.isBusy() &&
			!live.startupPending &&
			!live.gateMutation &&
			!(gates?.available && gates.pending.length > 0) &&
			![...this.#questions.values()].some(pending => pending.ownerToken === live.viewOwnerToken)
		);
	}
	/**
	 * Before showing or prompting an idle conversation, reopen it if another process appended
	 * to its transcript since this copy read it (the reopen lands on the new tail), or if it is
	 * waiting for the endpoint a late broker answer allows (`#publishLateEndpoints`).
	 */
	async #refreshIfMoved(live: LiveSession): Promise<LiveSession> {
		if (!this.#reloadable(live)) return this.#current(live);
		const tail = await this.#transcriptTail(live);
		const moved =
			latchedCopy(live.sdk) !== undefined ||
			(tail !== undefined && (tail.unknownEntries || tail.committed !== tail.held)) ||
			// Waiting for its endpoint (`#reopenLateEndpoints` skips the shown conversation): a select or
			// a send reopens it here, before anything new starts in it.
			this.#lateEndpoints.has(live.metadata.id);
		// Re-check after the read: another request may have started work on this copy, or already
		// replaced it, meanwhile.
		if (!moved || !this.#reloadable(live)) return this.#current(live);
		return this.#reload(live);
	}
	/** The row's current copy; a concurrent request may already be reopening or have replaced it. */
	#current(live: LiveSession): Promise<LiveSession> {
		return this.#live.get(live.metadata.id) === live && !this.#opening.has(live.metadata.id)
			? Promise.resolve(live)
			: this.#open(live.metadata);
	}
	/** Retires a live copy the way a workspace close does, then opens the row again. */
	#reload(live: LiveSession): Promise<LiveSession> {
		const metadata = live.metadata;
		// Synchronous up to its first await, so no request can find the row neither live nor opening.
		const reopened = (async () => {
			this.#live.delete(metadata.id);
			this.#retiredLive.add(live);
			try {
				this.#cancelQuestions(live);
				// The new copy opens once the old one's writer is closed, or #retireWriter's bounded wait ends.
				await this.#retireWriter(live);
			} catch (error) {
				logger.error("Desktop could not fully release a stale conversation copy", {
					error: this.#diagnostic(error),
				});
			}
			try {
				return await this.#load(metadata);
			} catch (error) {
				// The copy is gone and no new one opened (for example, a newer surface wrote an entry this
				// build cannot open). Show the transcript read from the file, so the conversation is never
				// blank; it stays writable, so the next select or prompt tries to open it again.
				await this.#loadReadOnly(metadata).catch(() => {});
				if (!this.#closed && this.#catalog.sessions.includes(metadata))
					this.#emit({ type: "session", session: this.#dto(metadata) });
				throw error;
			}
		})();
		this.#opening.set(metadata.id, reopened);
		const release = () => {
			if (this.#opening.get(metadata.id) === reopened) this.#opening.delete(metadata.id);
		};
		void reopened.then(release, release);
		return reopened;
	}
	handle(request: DesktopRequest): Promise<void> {
		// Register before initialization or admission can yield. Shutdown must never join itself.
		const task = Promise.resolve().then(() => this.#handle(request));
		if (request.method !== "shutdown") {
			this.#tasks.add(task);
			const release = () => this.#tasks.delete(task);
			void task.then(release, release);
		}
		// A Release waits for inputs still being admitted, so none is left to a disposed session.
		const sessionId = request.params.sessionId;
		if ((request.method === "prompt" || request.method === "command.run") && typeof sessionId === "string") {
			const inputs = this.#inputs.get(sessionId) ?? new Set<Promise<void>>();
			this.#inputs.set(sessionId, inputs);
			inputs.add(task);
			const release = () => {
				inputs.delete(task);
				if (!inputs.size && this.#inputs.get(sessionId) === inputs) this.#inputs.delete(sessionId);
			};
			void task.then(release, release);
		}
		return task;
	}
	/** Whether a Stop that arrived after `arrival` has stopped this conversation's run. */
	#stoppedSince(sessionId: string, arrival: number): boolean {
		return (this.#runStops.get(sessionId) ?? 0) > arrival;
	}
	async #handle(request: DesktopRequest): Promise<void> {
		// Stops and inputs are compared in the order they reach the Host. Each request is numbered on
		// arrival, before any await; a Stop records its number only once it goes on to stop the run.
		// An input that arrived before it therefore sees it however long the input's delivery record,
		// startup or input hook takes, an input that arrived after it never does, and a Stop that
		// only cancels a shell command, or cannot proceed, applies to no input.
		const arrival = ++this.#arrivals;
		let promptBegun = false;
		let promptAdmissionAttempted = false;
		try {
			if (this.#closed && request.method !== "shutdown") throw new Error("Host is closed");
			await this.initialize();
			if (this.#closed && request.method !== "shutdown") throw new Error("Host is closed");
			if (request.method === "prompt") {
				prepareDesktopAttachmentInput(request);
				const metadata = this.#metadata(request.params);
				promptAdmissionAttempted = true;
				await this.#beginDelivery(request.id, metadata.id);
				promptBegun = true;
			}
			if (this.#closed && request.method !== "shutdown") throw new Error("Host is closed");
			const projectionEpoch = this.#secretEpoch;
			const result = await this.#dispatch(request, arrival);
			// A concurrent credential change invalidates chunks projected before this await.
			if (
				(request.method === "message.body" || request.method === "history.get") &&
				projectionEpoch !== this.#secretEpoch
			) {
				throw new Error("Answer body expired");
			}
			this.#emit(
				{ type: "response", id: request.id, ok: true, result: result ?? null },
				PROJECTED_CONTROL_METHODS.has(request.method),
				request.method === "preferences.apply" ? (result as DesktopPreferenceResult).outcome : undefined,
			);
		} catch (error) {
			let receipt = this.#deliveries?.list().find(item => item.id === request.id);
			if (request.method === "prompt" && promptBegun && receipt?.disposition === "pending") {
				try {
					await this.#delivery(request.id, { disposition: "refused", error: "Prompt refused" });
				} catch {
					/* The journal exposes unknown when persistence fails. */
				}
				receipt = this.#deliveries.list().find(item => item.id === request.id);
			}
			const deliveryDisposition =
				request.method !== "prompt"
					? undefined
					: receipt?.disposition === "refused"
						? "refused"
						: receipt?.disposition === "failed"
							? "failed"
							: receipt || promptAdmissionAttempted || this.#deliveries?.hasAcknowledged(request.id)
								? "unknown"
								: "refused";
			const preferenceOutcome =
				request.method === "preferences.apply" && error instanceof DesktopPreferenceError && error.outcome
					? projectPreferenceOutcome(error.outcome)
					: undefined;
			this.#emit(
				{
					type: "response",
					id: request.id,
					ok: false,
					error: this.#error(error),
					...(deliveryDisposition ? { deliveryDisposition } : {}),
					...(preferenceOutcome ? { preferenceOutcome } : {}),
					...(error instanceof ConnectionRefusal ? { connectionRefusal: error.state } : {}),
					...(error instanceof ProviderRequestFailure ? { errorCode: error.code } : {}),
				},
				false,
				preferenceOutcome,
			);
		}
	}
	async #dispatch(request: DesktopRequest, arrival: number): Promise<unknown> {
		const { method, params } = request;
		const attachmentInput = method === "prompt" ? prepareDesktopAttachmentInput(request) : undefined;
		if (method === "bootstrap") {
			// Answer with what the app knows now; conversations another surface (the terminal) created
			// since are picked up in the background and arrive as a later snapshot frame.
			const snapshot = this.#publishShown();
			this.#refreshWorkspaces();
			return snapshot;
		}
		if (method === "delivery.ack") {
			await this.#deliveries.ack(requiredString(params, "deliveryId", 128));
			return null;
		}
		if (method === "shutdown") {
			await this.close();
			return null;
		}
		if (method === "app.focus") {
			if (typeof params.focused !== "boolean") throw new Error("Invalid focused");
			await this.#focus(params.focused);
			return null;
		}
		if (method === "composer.complete") return this.#complete(params);
		if (method === "message.copyText") return this.#copyText(request);
		if (method === "message.body") {
			const metadata = this.#metadata(params);
			const { id } = metadata;
			try {
				if (params.history === true) return this.#readHistoryBody(metadata, params);
				const owner = this.#activeLive(id) ?? this.#readOnly.get(id);
				if (!owner) throw new Error("Session not open");
				return this.#answerStore(owner, id, false).read(params);
			} catch (error) {
				if (params.history !== true && !this.#pendingForks.has(id)) {
					this.#emit({ type: "session", session: this.#dto(metadata) });
				}
				throw error;
			}
		}
		if (typeof params.sessionId === "string") {
			// "Remove from list" promises to leave the transcript alone, so it is sent as its own intent
			// and never becomes a Delete: a row placed in the store since the user chose it is refused.
			// From this check to the row leaving the catalog nothing awaits, so placement cannot land
			// in between.
			if (method === "session.delete" && params.removeOnly !== undefined) {
				if (params.removeOnly !== true) throw new Error("Invalid removeOnly");
				const target = this.#metadata(params);
				if (!target.managed) throw new ConnectionRefusal("placed", PLACED_NOT_REMOVED);
				this.#unplaced.delete(target.id);
				return this.#forgetMissingSession(target, false);
			}
			const metadata = this.#catalog.sessions.find(session => session.id === params.sessionId);
			if (metadata?.managed) {
				// A row an earlier build saved without a transcript path. Once the store's listing
				// places it, it goes on below as an ordinary row. Until then nothing can read or open it.
				// The app offers it only "Remove from list", which promises to leave the transcript
				// alone: removing it forgets the reference, without placing it first, and does not
				// release the identity, so a transcript the store lists again comes back as a row.
				if (method === "session.delete") {
					this.#unplaced.delete(metadata.id);
					return this.#forgetMissingSession(this.#metadata(params), false);
				}
				const placement = await this.#place(this.#metadata(params));
				if (placement === "unavailable") throw new Error(UNPLACED_UNCHECKED);
				if (placement === "outside") throw new ConnectionRefusal("unavailable", UNPLACED_OUTSIDE);
				if (placement === "unlisted") throw new ConnectionRefusal("unavailable", UNPLACED);
			}
		}
		if (method === "auth.providers") {
			const home = os.homedir();
			const agentDir =
				home && (this.agentDir === home || this.agentDir.startsWith(`${home}${path.sep}`))
					? `~${this.agentDir.slice(home.length)}`
					: this.agentDir;
			return (await this.#authorizationProviders())
				.filter(listsProvider)
				.map((status): DesktopAuthProvider => projectAuthProvider(status, agentDir));
		}
		if (
			method === "auth.accounts.list" ||
			method === "auth.accounts.remove" ||
			method === "auth.import.discover" ||
			method === "auth.import.apply" ||
			method === "provider.presets.list" ||
			method === "provider.preset.add" ||
			method === "provider.custom.add" ||
			method === "provider.endpoint.get" ||
			method === "provider.endpoint.set"
		)
			return this.#providerSetupRequest(method, params);
		if (method === "auth.keyProviders") {
			// Enrollment metadata is not a model selection catalog. Unauthenticated
			// providers belong here, never in snapshot.models or models.list.
			return (await this.#authorizationProviders())
				.filter(provider => provider.canStoreApiKey)
				.map(provider => provider.provider);
		}
		if (method === "auth.state")
			return this.#authState ? this.#authorizationFlow("auth.read", { flowId: this.#authState.id }) : null;
		if (method === "auth.login") {
			if (this.#authState?.status === "authorizing" || this.#authState?.status === "waiting")
				throw new Error("An authorization flow is already active");
			const provider = requiredString(params, "provider", 100);
			if (provider === DESKTOP_EXCLUDED_ENROLLMENT) throw new Error("Unknown provider");
			return this.#authorizationFlow("auth.start", { provider });
		}
		if (method === "auth.cancel")
			return this.#authorizationFlow("auth.cancel", { flowId: identifier(params, "flowId") });
		if (method === "auth.answer") {
			if (typeof params.value !== "string") throw new Error("Invalid authorization answer");
			return this.#authorizationFlow("auth.answer", {
				flowId: identifier(params, "flowId"),
				promptId: identifier(params, "promptId"),
				value: params.value,
			});
		}
		if (method === "project.open") {
			const resolved = await fs.realpath(requiredString(params, "path"));
			if (!(await fs.stat(resolved)).isDirectory()) throw new Error("Project must be a directory");
			const identity = await projectIdentity(resolved);
			return this.#withProject(resolved, () => this.#openProject(resolved, identity));
		}
		if (method === "project.close") {
			const projectId = identifier(params, "projectId");
			const project = this.#catalog.projects.find(item => item.id === projectId);
			if (!project) throw new Error("Project not found");
			return this.#withProject(project.path, () => this.#closeProject(project));
		}
		if (method === "project.reorder") {
			const ids = params.ids;
			if (!Array.isArray(ids) || ids.some(id => typeof id !== "string")) throw new Error("Invalid project order");
			const previous = this.#catalog.projects;
			// The renderer can only order what the snapshot shows, so the request is validated
			// against the open workspaces and spliced back into the slots closed ones occupy.
			const visible = previous.filter(project => !project.closed);
			if (ids.length !== visible.length || new Set(ids).size !== ids.length)
				throw new Error("Invalid project order");
			const reordered = ids.map(id => visible.find(project => project.id === id));
			if (reordered.some(project => !project)) throw new Error("Invalid project order");
			let cursor = 0;
			const next = previous.map(project => (project.closed ? project : reordered[cursor++]!));
			const previousOrder = previous.map(project => project.id);
			this.#catalog.projects = next;
			const rollback: { rollback?: (catalog: Catalog) => void } = {};
			this.#pendingCatalogRollbacks.add(rollback);
			try {
				await this.#save();
			} catch (error) {
				const restoreOrder = (catalog: Catalog) => {
					const byId = new Map(catalog.projects.map(project => [project.id, project]));
					const restored: DesktopProject[] = [];
					for (const id of previousOrder) {
						const project = byId.get(id);
						if (!project) continue;
						restored.push(project);
						byId.delete(id);
					}
					for (const project of catalog.projects) if (byId.has(project.id)) restored.push(project);
					catalog.projects = restored;
				};
				rollback.rollback = restoreOrder;
				restoreOrder(this.#catalog);
				throw error;
			} finally {
				this.#pendingCatalogRollbacks.delete(rollback);
			}
			this.#publishSnapshot();
			return null;
		}
		if (method === "session.reorder") {
			const projectId = identifier(params, "projectId");
			const ids = params.ids;
			if (!Array.isArray(ids) || ids.some(id => typeof id !== "string")) throw new Error("Invalid session order");
			const current = this.#catalog.sessions.filter(session => session.projectId === projectId);
			if (ids.length !== current.length || new Set(ids).size !== ids.length)
				throw new Error("Invalid session order");
			const reordered = ids.map(id => current.find(session => session.id === id));
			if (reordered.some(session => !session)) throw new Error("Invalid session order");
			const previous = this.#catalog.sessions;
			const previousOrder = previous.map(session => session.id);
			const next: SavedSession[] = [];
			let cursor = 0;
			for (const session of previous) {
				if (session.projectId !== projectId) next.push(session);
				else next.push(reordered[cursor++]!);
			}
			this.#catalog.sessions = next;
			const rollback: { rollback?: (catalog: Catalog) => void } = {};
			this.#pendingCatalogRollbacks.add(rollback);
			try {
				await this.#save();
			} catch (error) {
				const restoreOrder = (catalog: Catalog) => {
					const byId = new Map(catalog.sessions.map(session => [session.id, session]));
					const restored: SavedSession[] = [];
					for (const id of previousOrder) {
						const session = byId.get(id);
						if (!session) continue;
						restored.push(session);
						byId.delete(id);
					}
					for (const session of catalog.sessions) if (byId.has(session.id)) restored.push(session);
					catalog.sessions = restored;
				};
				rollback.rollback = restoreOrder;
				restoreOrder(this.#catalog);
				throw error;
			} finally {
				this.#pendingCatalogRollbacks.delete(rollback);
			}
			this.#publishSnapshot();
			return null;
		}
		if (method === "session.create") {
			const projectId = identifier(params, "projectId");
			const owning = this.#catalog.projects.find(item => item.id === projectId);
			if (!owning) throw new Error("Project not found");
			if (owning.closed) throw new Error("Workspace is closed. Open the folder again to use this conversation.");
			const metadata: SavedSession = {
				id: crypto.randomUUID(),
				projectId,
				title: "New session",
				starred: false,
				// New conversations live in the terminal's store so both surfaces resume
				// the same transcript. The catalog and UI state stay private.
				scope: "managed",
				createdAt: Date.now(),
			};
			this.#creating.add(metadata.id);
			this.#catalog.sessions.push(metadata);
			try {
				await this.#open(metadata);
			} catch (error) {
				this.#creating.delete(metadata.id);
				this.#catalog.sessions = this.#catalog.sessions.filter(item => item !== metadata);
				await this.#save();
				throw error;
			}
			this.#publishSnapshot();
			return this.#dto(metadata);
		}
		if (method === "gate.presented" || method === "gate.retired") {
			// UI acknowledgements must never wait for session opening or its active turn.
			const metadata = this.#metadata(params);
			const presenter = this.#live.get(metadata.id)?.gatePresenter;
			if (!presenter) throw new Error("No owned gate presenter for this session");
			const id = requiredString(params, "presentationId", 128);
			if (method === "gate.presented") presenter.acknowledgePresented(id);
			else presenter.acknowledgeRetired(id, requiredString(params, "nonce", 128));
			return null;
		}
		if (method === "question.answer") {
			const pending = this.#questions.get(identifier(params, "questionId"));
			if (!pending) throw new Error("Question not found or already answered");
			pending.settle(validateQuestionAnswer(pending.question, params));
			return null;
		}
		if (method === "auth.setKey") {
			if (this.#authState?.status === "authorizing" || this.#authState?.status === "waiting")
				throw new Error("Wait for account authorization to finish before saving an API key");
			const provider = requiredString(params, "provider", 100);
			const key = requiredString(params, "key", MAX_API_KEY_LENGTH);
			this.#rememberSecrets([key, ...this.#credentialSecrets()]);
			if (
				!(await this.#authorizationProviders()).some(
					status => status.provider === provider && status.canStoreApiKey,
				)
			)
				throw new Error("Unknown provider");
			let stored: AuthorizationControlResult;
			try {
				stored = await this.#authorization!.execute("auth.apiKey.store", { provider, key });
			} catch (error) {
				// A key the provider checked and refused, or a store refused beside another change
				// (`busy`), crosses as its code, never as provider text.
				throw providerRequestFailure(error);
			}
			if (Array.isArray(stored) || !("saved" in stored)) throw new Error("Invalid authorization storage response");
			this.#rememberCredentials();
			const catalogRefreshed = await this.#refreshModelCatalogs([
				this.#control!,
				...[...this.#live.values()].map(live => live.factory),
			]);
			this.#publishSnapshot();
			return { provider, saved: true, catalogRefreshed: stored.catalogRefreshed && catalogRefreshed };
		}
		if (method === "settings.get") {
			const target = params.sessionId ? this.#metadata(params) : undefined;
			// A released conversation has no session settings of its own open; show the app's.
			const opened =
				target && this.#writable(target)
					? await this.#open(target).catch(error => {
							// Another process turned out to hold it: show the app's settings, as for any read-only row.
							if (this.#writable(target)) throw error;
							return undefined;
						})
					: undefined;
			const settings = opened?.settings ?? this.#settings!;
			return desktopSettings(settings);
		}
		if (method === "settings.set") {
			const settingPath = validateDesktopSetting(params.path, params.value);
			if (params.sessionId) {
				const target = this.#metadata(params);
				if (this.#writable(target))
					await this.#open(target).catch(error => {
						if (this.#writable(target)) throw error;
					});
			}
			// Settings are application-wide; refuse to change them under an active run.
			const targets = [...this.#live.values()];
			if (targets.some(live => live.busy || live.sdk.isStreaming)) throw new Error("Session busy");
			const patch = (settings: Settings): Record<string, unknown> => ({
				[settingPath]: params.value,
				// Enabling compaction restores the native active strategy, through the same atomic SDK write.
				...(settingPath === "compaction.enabled" &&
				params.value === true &&
				settings.get("compaction.strategy") === "off"
					? { "compaction.strategy": "context-full" }
					: {}),
			});
			const controls = createSdkPreferenceControls(this.#control!.session);
			try {
				requireAppliedPreference(await controls.patchConfig({ scope: "global", patch: patch(this.#settings!) }));
			} finally {
				controls.dispose();
			}
			for (const live of targets)
				requireAppliedPreference(
					await live.preferences.writeConfig({ scope: "global", patch: patch(live.settings) }),
				);
			this.#publishSnapshot();
			return null;
		}
		if (method === "command.list")
			return [
				...ACP_BUILTIN_SLASH_COMMANDS.filter(command => !DESKTOP_OWNED_COMMANDS.has(command.name)).map(
					command =>
						({
							name: command.name,
							description: command.description,
							...(command.input?.hint ? { hint: command.input.hint } : {}),
						}) satisfies DesktopCommand,
				),
				{
					name: "btw",
					description: "Text-only side chat separate from the existing conversation",
					hint: "<question>",
				},
			];
		if (method === "command.run")
			return this.#command(
				this.#metadata(params),
				requiredString(params, "text"),
				request.id,
				arrival,
				false,
				params.confirm === true,
			);
		if (method === "history.get") {
			const target = this.#metadata(params);
			if (!this.#writable(target)) return this.#dispatchReadOnly(request, target);
			await this.#open(target).catch(error => {
				if (!this.#writable(target)) return undefined;
				// A conversation the app could not reopen is shown from its transcript; so is its history.
				if (this.#readOnly.has(target.id) && !this.#live.has(target.id)) return undefined;
				throw error;
			});
			// Use the owner current now, not one a Release or reload retired while opening.
			if (!this.#writable(target)) return this.#dispatchReadOnly(request, target);
			const live = this.#activeLive(target.id);
			if (!live) {
				if (!this.#live.has(target.id) && this.#readOnly.has(target.id))
					return this.#dispatchReadOnly(request, target);
				throw new Error("Session changed. Select the conversation again.");
			}
			const offset = params.offset === undefined ? 0 : params.offset;
			const limit = params.limit === undefined ? HISTORY_PAGE_LIMIT : params.limit;
			if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0)
				throw new Error("Invalid history offset");
			if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > HISTORY_PAGE_LIMIT)
				throw new Error("Invalid history limit");
			const bodies = this.#answerStore(live, live.metadata.id, true);
			const { total, page, truncated } = projectHistoryPage(
				live.sdk.messages,
				offset,
				limit,
				text => this.#redact(text),
				{ sessionGeneration: live.sdk.sessionLifecycle.generation, streamingMessage: live.streamingMessage },
				bodies.project,
			);
			this.#retainHistoryPage(live, target, page);
			return {
				sessionId: live.metadata.id,
				total,
				offset,
				messages: page,
				truncated,
			} satisfies DesktopHistory;
		}
		const sessionMethods = [
			"session.release",
			"session.continue",
			"session.select",
			"session.rename",
			"session.delete",
			"session.star",
			"session.fork",
			"session.revision",
			"session.compact",
			"session.retry",
			"session.export",
			"prompt",
			"abort",
			"activity.get",
			"activity.detail",
			"activity.operate",
			"activity.acknowledge",
			"preferences.get",
			"preferences.apply",
			"gate.present",
			"gate.answer",
			"gate.withdraw",
			"models.list",
			"operator.execute",
			"operator.get",
			"operator.abort",
			"operator.fold",
			"btw.open",
			"btw.get",
			"btw.submit",
			"btw.cancel",
			"btw.close",
			"mcp.get",
			"mcp.operate",
			"session.info",
			"session.pullRequest",
			"model.set",
			"thinking.set",
			"diff.get",
			"media.upload",
			"tools.list",
			"tools.set",
			"tool.detail",
			"goal.operate",
			"queue.cancel",
		];
		if (!sessionMethods.includes(method)) throw new Error("Unknown method");
		const metadata = this.#metadata(params);
		// Continue here and delete act on the released conversation, once a committed Release has finished.
		if (method === "session.continue" || method === "session.delete")
			for (let pending = this.#releasing.get(metadata.id); pending; pending = this.#releasing.get(metadata.id))
				await pending.catch(() => {});
		if (method === "session.release") {
			if (params.confirm !== undefined && typeof params.confirm !== "boolean") throw new Error("Invalid confirm");
			return this.#releaseConversation(metadata, params.confirm === true, arrival, "desktop");
		}
		if (method === "session.select") this.#select(metadata.id);
		if (method === "session.continue") return this.#continue(metadata);
		if (!this.#writable(metadata)) {
			// A select may take the conversation back, so it first joins an open or Release still in
			// progress and answers as that does. Anything else is refused now.
			const pending =
				method === "session.select"
					? (this.#opening.get(metadata.id) ?? this.#releasing.get(metadata.id))
					: undefined;
			if (pending) await pending.catch(() => {});
			// A select may retry a peer's old claim, never the user's explicit release.
			if (
				method === "session.select" &&
				!metadata.manualRelease &&
				!this.#releasing.has(metadata.id) &&
				!this.#hasPendingDeletion(metadata)
			) {
				this.#held.delete(metadata.id);
				this.#handover.delete(metadata.id);
				this.#released.delete(metadata.id);
			} else return this.#dispatchReadOnly(request, metadata);
		}
		// A transcript another surface removed must not wedge its row. A session this host
		// still owns keeps the normal delete path, which disposes it and tolerates the
		// missing file; only an unowned row is forgotten outright.
		if (
			method === "session.delete" &&
			!this.#live.has(metadata.id) &&
			!this.#opening.has(metadata.id) &&
			(await this.#transcriptMissing(metadata))
		)
			return await this.#forgetMissingSession(metadata);
		let live: LiveSession;
		try {
			const opened = await this.#open(metadata);
			live = method === "session.select" || method === "prompt" ? await this.#refreshIfMoved(opened) : opened;
		} catch (error) {
			// Another process holds it: answer as a read-only conversation. A delete is refused, with the
			// holder named, and nothing is removed.
			if (error instanceof HeldElsewhere && method === "session.delete")
				throw new Error(heldDeleteText(this.#held.get(metadata.id)?.holder));
			if (error instanceof HeldElsewhere || !this.#writable(metadata))
				return this.#dispatchReadOnly(request, metadata);
			// The open failed again where an earlier reopen left the transcript shown in its place:
			// keep showing what the file holds now (it is re-read only when the file changed).
			if (this.#readOnly.has(metadata.id) && !this.#live.has(metadata.id) && !this.#opening.has(metadata.id)) {
				await this.#loadReadOnly(metadata).catch(() => {});
				if (!this.#closed && this.#catalog.sessions.includes(metadata))
					this.#emit({ type: "session", session: this.#dto(metadata) });
			}
			// The SDK could not check safely who holds it (or its transcript was busy): say so plainly.
			const passing = passingRefusalText(error);
			throw passing ? new Error(passing) : error;
		}
		// A Release that began while this request waited for the conversation to open fences it.
		if (!this.#writable(metadata)) return this.#dispatchReadOnly(request, metadata);
		if (method === "session.delete" && live.startupPending) {
			if (live.gateMutation) throw new Error("Session change already in progress");
			live.gateMutation = true;
			live.titleAbort?.abort();
			try {
				this.#cancelQuestions(live);
				await live.sdk.abort({ timeoutMs: CLOSE_ABORT_TIMEOUT_MS });
				return await this.#deleteSession(live, metadata);
			} finally {
				live.gateMutation = false;
			}
		}
		if (method === "session.select") {
			this.#publish(live);
			return this.#dto(metadata);
		}
		if (method === "abort") {
			if (
				(params.writerId !== undefined && params.writerId !== live.writerId) ||
				(params.sessionGeneration !== undefined &&
					params.sessionGeneration !== live.sdk.sessionLifecycle.generation)
			)
				throw new Error("The session changed. Check the current turn before stopping it.");
			if (params.awaitedResultGeneration !== undefined) {
				// Full abort also clears parked ordinary job completions and notifications.
				if (
					params.writerId !== live.writerId ||
					!this.#idle(live) ||
					typeof params.awaitedResultGeneration !== "number" ||
					!live.sdk.discardQueuedAwaitedResult(params.awaitedResultGeneration)
				)
					throw new Error("The awaited result changed. Check the current turn before stopping it.");
				this.#publish(live);
				return null;
			}
			await this.#stop(live, arrival);
			return null;
		}
		if (method.startsWith("btw.")) {
			this.#refreshSessionServices(live);
			const controller = live.btw;
			if (!controller) throw new Error("No side-chat controller is connected to this conversation.");
			const { sessionId: _sessionId, sessionGeneration, ...input } = params;
			if (!Number.isSafeInteger(sessionGeneration) || sessionGeneration !== live.sdk.sessionLifecycle.generation)
				throw new Error("The session changed. Open the side chat again.");
			if ((method === "btw.open" || method === "btw.submit") && live.gateMutation)
				throw new Error("Open the side chat again after the session change finishes.");
			switch (method) {
				case "btw.get":
					if (Object.keys(input).length) throw new Error("Invalid side-chat read parameters");
					return controller.get();
				case "btw.open":
					return controller.open(input);
				case "btw.submit":
					return controller.submit(input);
				case "btw.cancel":
					return controller.cancel(input);
				case "btw.close":
					controller.close(input);
					return null;
			}
		}
		if (method.startsWith("operator.")) {
			const operator = live.operator;
			if (!operator) throw new Error("No command execution controller is connected to this conversation.");
			const allowed =
				method === "operator.execute"
					? ["sessionId", "text"]
					: method === "operator.fold"
						? ["sessionId"]
						: ["sessionId", "operationId"];
			if (Object.keys(params).some(key => !allowed.includes(key))) throw new Error("Invalid operator parameters");
			if (method === "operator.get")
				return operator.getOperation({ operationId: requiredString(params, "operationId", 128) });
			if (method === "operator.abort")
				return operator.abort({ operationId: requiredString(params, "operationId", 128) });
			if (method === "operator.fold") return operator.fold({});
			if (method === "operator.execute")
				return this.#exclusive(live, async () => {
					const text = requiredString(params, "text", 65_536);
					await live.sdk.sessionManager.ensureOnDisk();
					return operator.execute({ text });
				});
		}
		if (method === "activity.get") return this.#activityUpdate(live);
		if (method === "activity.detail") return live.activity.getDetail(readActivityRef(params.ref));
		if (method === "activity.operate") {
			live.activity.operate(readActivityRef(params.ref), readActivityOperation(params.operation));
			return this.#activityUpdate(live, true);
		}
		if (method === "activity.acknowledge") {
			live.activity.acknowledgeFailures(readActivityAcknowledgement(params.scope));
			return this.#activityUpdate(live, true);
		}
		if (method === "session.info" || method === "session.pullRequest" || method === "mcp.get") {
			if (Object.keys(params).some(key => key !== "sessionId")) throw new Error("Invalid session read parameters");
			if (method === "session.pullRequest") return readDesktopPullRequest(live.sdk.sessionManager.getCwd());
			return method === "session.info"
				? readDesktopSessionInfo(
						{ info: input => this.#observation(live).info(input) },
						{
							catalogSessionId: metadata.id,
							redact: text => {
								for (const identity of [
									live.sdk.sessionId,
									live.sdk.sessionManager.getSessionId(),
									live.sdk.credentialSessionId,
									live.sdk.getAgentId(),
								])
									if (identity) text = text.replaceAll(identity, "[session]");
								return this.#redact(text);
							},
						},
					)
				: live.mcp.getSnapshot();
		}
		if (method === "mcp.operate") {
			if (Object.keys(params).some(key => !["sessionId", "ref", "action"].includes(key)))
				throw new Error("Invalid MCP parameters");
			return this.#exclusive(live, () => live.mcp.operate(params.ref, params.action));
		}
		if (method === "preferences.get") {
			// Availability depends on the catalog, so read it after a refresh in flight lands, as
			// `models.list` does.
			await this.#catalogRefreshTail;
			// Each embedded session owns its own Settings snapshot. Refresh on demand after
			// a global edit, not by replaying the write into every live conversation.
			for (;;) {
				const revision = this.#defaultsRevision;
				if ((this.#defaultsReadRevision.get(live.settings) ?? 0) < revision) {
					await live.settings.flushOrThrow();
					this.#defaultsReadRevision.set(live.settings, revision);
				}
				// Availability checks may overlap another owner's global commit.
				const preferences = await live.preferences.read();
				if (revision === this.#defaultsRevision) return preferences;
			}
		}
		if (method === "preferences.apply") {
			const action = params.action;
			const type: unknown =
				action && typeof action === "object" ? Object.getOwnPropertyDescriptor(action, "type")?.value : undefined;
			const defaults = typeof type === "string" && type.startsWith("defaults.");
			// Exclusive admission clears the current writer's error and publishes busy state.
			if (
				defaults &&
				(params.writerId !== live.writerId || params.sessionGeneration !== live.sdk.sessionLifecycle.generation)
			)
				throw new DesktopPreferenceError(
					"stale_preferences",
					"Reopen model defaults for the current conversation.",
				);
			let outcome: SdkPreferenceOutcome | undefined;
			let preferenceError: DesktopPreferenceError | undefined;
			try {
				const committed = await this.#exclusive(live, async () => {
					try {
						const result = await live.preferences.commit(action);
						// Capture before #exclusive's ancillary persistence/publication can fail.
						outcome = result.outcome;
						if (defaults || (result.applied === "role.set" && result.scope === "default"))
							this.#defaultsRevision++;
						return result;
					} catch (error) {
						if (error instanceof DesktopPreferenceError && error.outcome) {
							outcome = error.outcome;
							preferenceError = error;
						}
						throw error;
					}
				});
				// A profile selection replaces the live model, which the snapshot carries.
				this.#publishSnapshot();
				// Read back outside the lock: availability can take credential checks, and a prompt
				// must not be refused while they run. A failed read after the change applied is
				// reported as `preferences: null`, never as a failed change.
				const result: DesktopPreferenceResult = {
					...committed,
					preferences: await live.preferences.readAfterCommit(),
				};
				return result;
			} catch (error) {
				if (!outcome || error === preferenceError) throw error;
				throw new DesktopPreferenceError(
					preferenceError?.code ?? "preference_failed",
					outcome.applied
						? "The preference was applied, but current preferences could not be read or published. Refresh before retrying."
						: (preferenceError?.message ??
								"The preference operation was not confirmed as applied. Refresh before retrying."),
					outcome,
					{
						cause: preferenceError
							? new AggregateError([preferenceError, error], "Preference readback and publication failed")
							: error,
					},
				);
			}
		}
		if (method === "gate.present" || method === "gate.answer" || method === "gate.withdraw") {
			const presenter = live.gatePresenter;
			if (!presenter) throw new Error(live.gateUnavailable ?? "No owned gate presenter for this session");
			if (method === "gate.present") {
				if (live.gateMutation)
					throw new Error(
						"Existing approval screens are closing before the session change. Open this one again after the change finishes.",
					);
				return presenter.present(readActivityRef(params.ref));
			}
			const id = requiredString(params, "presentationId", 128);
			if (method === "gate.withdraw") {
				await presenter.withdraw(id);
				return null;
			}
			const result = await presenter.answer(id, readGateAnswer(params.answer));
			this.#activityUpdate(live, true);
			this.#publish(live);
			return result;
		}
		if (method === "models.list") {
			if (params.refresh !== undefined && typeof params.refresh !== "boolean")
				throw new Error("Invalid model catalog refresh");
			const generation = live.sdk.sessionLifecycle.generation;
			const sessionId = live.sdk.sessionId;
			const manager = live.sdk.sessionManager;
			if (params.refresh) await this.#refreshModelCatalogs([live.factory]);
			const lifecycle = live.sdk.sessionLifecycle;
			if (
				this.#closed ||
				this.#live.get(metadata.id) !== live ||
				lifecycle.disposed ||
				lifecycle.transitioning ||
				lifecycle.generation !== generation ||
				live.sdk.sessionId !== sessionId ||
				live.sdk.sessionManager !== manager
			)
				throw new Error("Session changed while refreshing model catalog");
			this.#assertModelCatalogReady(live.sdk.modelRegistry);
			return this.#sessionModels(live.sdk).map(projectDesktopModel);
		}
		if (method === "tools.list") return projectToolCatalog(live.sdk, text => this.#redact(text));
		if (method === "tool.detail")
			return projectToolDetail(
				live.sdk,
				live.streamingMessage,
				requiredString(params, "callId", 512),
				text => this.#redact(text),
				this.#secrets,
			);
		if (method === "media.upload") {
			if (
				params.writerId !== live.writerId ||
				params.sessionGeneration !== live.sdk.sessionLifecycle.generation ||
				live.gateMutation
			)
				throw new Error("The session changed. Select the attachment again.");
			if (!(params.kind === "video" ? live.sdk.canReadVideo() : live.sdk.canReadAudio()))
				throw new Error("This media input is unavailable in the current session.");
			return this.#media.upload(live.writerId, params);
		}
		if (method === "diff.get") return this.#diff(live);
		if (method === "prompt") {
			if (live.gateMutation) throw new Error("Send the message after the session change finishes.");
			await this.#awaitStartup(live);
			if (!attachmentInput) throw new Error("Prompt attachment envelope was not validated");
			let { text, images } = attachmentInput;
			const { editEntryId, media } = attachmentInput;
			if (media && !text.trim()) text = media.some(item => item.kind === "video") ? "[Video]" : "[Audio]";
			if (live.gateMutation) throw new Error("Send the message after the session change finishes.");
			if (live.operator?.isBusy()) throw new Error("Send the message after the command finishes.");
			const commandName = /^\s*\/([^\s/]+)(?:\s|$)/.exec(text)?.[1]?.toLowerCase();
			if (
				commandName &&
				(ADVERTISED_COMMANDS.has(commandName) || DESKTOP_OWNED_COMMANDS.has(commandName) || commandName === "btw")
			) {
				if (editEntryId !== undefined) throw new Error("A slash command cannot replace a prompt.");
				if (Array.isArray(params.attachments) && params.attachments.length)
					throw new Error("Slash commands cannot be submitted with attachments.");
				if (live.busy || live.sdk.isStreaming)
					throw new Error("Run the command after the current operation finishes.");
				const result = await this.#command(metadata, text, request.id, arrival, true);
				if (result.refused) await this.#delivery(request.id, { disposition: "refused", error: result.output });
				else if (result.consumed && result.prompt === undefined && commandName !== "btw")
					await this.#delivery(request.id, { disposition: "completed" });
				else if (commandName === "btw") await this.#delivery(request.id, { disposition: "accepted" });
				return result;
			}
			if (text.trimStart().startsWith("/")) await this.#observation(live).catalog({});
			if (editEntryId !== undefined && (live.busy || live.sdk.isStreaming))
				throw new Error("Edit the prompt after the current operation finishes.");
			if (live.busy || live.sdk.isStreaming) {
				const completeTask = this.#localTaskCompletion(live);
				const stopped = () => this.#stoppedSince(live.metadata.id, arrival);
				const input = await this.#extensionInput(live, request.id, text, images, false, undefined, stopped);
				if (input.handled) return null;
				if (stopped()) {
					// A Stop overtook this input before it was queued (its delivery record, startup or
					// input hook): the Stop's queue sweep could not see it, and queueing it now would
					// start a turn after the Stop.
					await this.#delivery(request.id, { disposition: "refused", error: "Prompt stopped before it started" });
					return null;
				}
				text = input.text;
				images = input.images;
				// TUI parity: an active run accepts steering or a follow-up instead of rejecting input.
				// An explicit choice wins; otherwise the live `busyPromptMode` setting decides, as Enter does.
				const deliverAs =
					params.deliverAs === "followUp" || params.deliverAs === "steer"
						? params.deliverAs
						: busyPromptMode(live) === "queue"
							? "followUp"
							: "steer";
				live.queuedAdmissionOrder = (live.queuedAdmissionOrder ?? 0) + 1;
				const admissionOrder = live.queuedAdmissionOrder;
				const errorEpoch = live.errorEpoch;
				let accepted = this.#deliveries
					.list()
					.some(receipt => receipt.id === request.id && receipt.disposition === "accepted");
				let journalFailed = false;
				const options: {
					deliverAs: "steer" | "followUp";
					queuePolicy?: "sequential";
					onPreflightAcceptCommit: () => Promise<void>;
				} = {
					deliverAs,
					// Like terminal Enter, ordinary queued sends each get their own turn.
					...(params.deliverAs === undefined && deliverAs === "followUp" ? { queuePolicy: "sequential" } : {}),
					onPreflightAcceptCommit: async () => {
						try {
							await this.#delivery(request.id, { disposition: "accepted" });
						} catch (error) {
							journalFailed = true;
							throw error;
						}
						accepted = true;
						this.#startAutoTitle(live, text);
					},
				};
				const terminalEvents = new Map<string, RunTerminal>();
				// The terminal's attempt scope can name a different attempt of the same logical run, so
				// this input's own user turn is found by its text among those appended after admission.
				const claimant: UserTurnClaimant = { text, turns: [] };
				const unsubscribeTerminal = live.sdk.subscribe(event => {
					if (event.type === "message_end" && event.message.role === "user") claimant.turns.push(event.message);
					if (event.type !== "agent_end" || !event.scope) return;
					const assistant = event.messages.filter(message => message.role === "assistant").at(-1);
					terminalEvents.set(scopeKey(event.scope), {
						reason: event.stopReason,
						pause: event.pauseReason,
						assistant: assistant?.stopReason,
					});
				});
				let submission: QueuedInputSubmission;
				try {
					const inputOptions = media ? { ...options, ...(await this.#mediaOptions(live, media)) } : options;
					if (media && stopped()) throw new Error("Prompt stopped before it started");
					submission = images.length
						? await createSessionImageInput(live.sdk).submitUserMessage(text, images, inputOptions)
						: await live.sdk.submitUserMessage(text, { ...inputOptions, trackSubmission: true });
				} catch (error) {
					unsubscribeTerminal();
					// A Stop cancelled this steer's pending admission. As for a prompt Stop caught before
					// its run, nothing of it reached the conversation, so its text goes back.
					const uncertain = !journalFailed && latchedCopy(live.sdk) === "uncertain";
					const stoppedBeforeQueue = !journalFailed && !uncertain && stopped() && !claimant.turns.length;
					await this.#delivery(
						request.id,
						journalFailed
							? { disposition: "unknown", error: "Delivery journal unavailable" }
							: uncertain
								? { disposition: "unknown", error: UNCERTAIN_WRITE }
								: stoppedBeforeQueue
									? { disposition: "refused", error: "Prompt stopped before it started" }
									: {
											disposition: accepted ? "unknown" : "refused",
											error: accepted ? "Submission outcome unknown" : "Submission refused",
										},
					);
					if (stoppedBeforeQueue) return null;
					const passing = passingRefusalText(error);
					throw passing ? new Error(passing) : error;
				}
				const queuedPersisted = this.#delivery(request.id, {
					disposition: "queued",
					sdkSubmissionId: submission.submissionId,
				}).catch(error => {
					unsubscribeTerminal();
					throw error;
				});
				const dto: DesktopQueuedInput = {
					id: submission.submissionId,
					text: this.#redact(text).slice(0, TEXT_LIMIT),
					deliverAs,
					cancelable: true,
				};
				const tracked: TrackedQueuedInput = { dto, submission, deliveryId: request.id };
				live.queued.set(dto.id, tracked);
				// The SDK accepted the queue registration; a refused preflight never reaches here.
				this.#clearSessionError(live);
				const settle = (execution?: DesktopQueuedInput["execution"]) => {
					const tracked = live.queued.get(dto.id);
					if (!tracked) return;
					if (execution) tracked.dto.execution = execution;
					// A resolved execution means the SDK already owns the input.
					tracked.dto.cancelable = false;
					this.#publish(live);
				};
				// What a queued input the SDK removed comes to. After a write the store could not confirm,
				// its text may be in the transcript already: unknown, and never handed back.
				const removedDisposition = (reason: "cancelled" | "removed" | "refused", handedBack: boolean) =>
					latchedCopy(live.sdk) === "uncertain"
						? "unknown"
						: reason === "cancelled"
							? handedBack
								? "removed"
								: "cancelled"
							: reason === "refused"
								? "refused"
								: "removed";
				this.#observeDelivery(
					submission.execution.then(
						async outcome => {
							if (outcome.disposition !== "removed" && live.errorEpoch === errorEpoch) {
								const key = scopeKey(outcome.attemptScope);
								const owner = live.scopeOwners.get(key);
								if (!owner || admissionOrder < owner.order) {
									live.scopeOwners.set(key, { id: request.id, order: admissionOrder });
									if (live.errorScopeKey === key)
										this.#recordScopeFailure(live, outcome.attemptScope, request.id);
								}
							}
							await queuedPersisted;
							settle(outcome.disposition);
							if (outcome.disposition === "removed")
								await this.#delivery(request.id, {
									disposition: removedDisposition(outcome.reason, this.#handedBack.has(request.id)),
								});
							else await this.#delivery(request.id, { disposition: "accepted" });
						},
						async () => {
							await queuedPersisted;
							settle();
							await this.#delivery(request.id, {
								disposition: "unknown",
								error: "Submission lifecycle unavailable",
							});
						},
					),
				);
				const settled = submission.terminal.then(
					async outcome => {
						await queuedPersisted;
						unsubscribeTerminal();
						live.queued.delete(dto.id);
						this.#publish(live);
						const terminal =
							outcome.disposition === "completed"
								? terminalEvents.get(scopeKey(outcome.attemptScope))
								: undefined;
						// Consumption settles before the input's own message is appended, so after a Stop
						// this input counts as sent only once its own turn is in the transcript.
						const ownTurn = outcome.disposition === "completed" ? this.#claimUserTurn(live, claimant) : undefined;
						const stoppedRun = stopped();
						const inTranscript = ownTurn !== undefined && persistedUserTurn(live.sdk, ownTurn);
						const handedBack = this.#handedBack.delete(request.id);
						const disposition =
							outcome.disposition === "removed"
								? removedDisposition(outcome.reason, handedBack)
								: terminal?.assistant === "error"
									? // After an uncertain write its text may be in the transcript: not offered again.
										latchedCopy(live.sdk) === "uncertain"
										? "unknown"
										: "failed"
									: ranToRest(terminal) && terminal?.assistant && terminal.assistant !== "aborted"
										? // A run Stop ended after its final answer still completes, but an input
											// it took and handed back unsent is not part of that answer.
											stoppedRun && !inTranscript
											? "unknown"
											: "completed"
										: (terminal?.assistant === "aborted" || terminal?.reason === "cancelled") &&
												stoppedRun &&
												inTranscript
											? "cancelled"
											: "unknown";
						await this.#delivery(request.id, {
							disposition,
							...(disposition === "failed" ? { error: "Prompt failed" } : {}),
						});
						// A run waiting for its background jobs has not finished its task.
						if (
							accepted &&
							disposition === "completed" &&
							terminal?.reason === "completed" &&
							terminal.assistant === "stop" &&
							outcome.disposition === "completed"
						)
							completeTask(outcome.attemptScope);
						if (disposition === "failed" && outcome.disposition === "completed" && live.errorEpoch === errorEpoch)
							this.#recordScopeFailure(live, outcome.attemptScope, request.id);
					},
					async () => {
						await queuedPersisted;
						unsubscribeTerminal();
						live.queued.delete(dto.id);
						this.#publish(live);
						await this.#delivery(request.id, {
							disposition: "unknown",
							error: "Submission lifecycle unavailable",
						});
					},
				);
				live.settling.add(settled);
				const settledDone = () => live.settling.delete(settled);
				void settled.then(settledDone, settledDone);
				this.#observeDelivery(settled);
				// A Stop that arrived after this input may have swept the queue while the SDK was still
				// admitting it, before it was added above; the plain abort keeps a follow-up queued for
				// the next turn. Hand it back as the sweep would have. The write is issued before the
				// SDK's own cancellation report, which the final receipt then ignores.
				if (stopped() && submission.cancel()) {
					const handedBack = this.#delivery(request.id, { disposition: "removed" });
					await queuedPersisted;
					await handedBack;
					this.#publish(live);
					return null;
				}
				await queuedPersisted;
				this.#publish(live);
				return { queued: true, submissionId: submission.submissionId };
			}
			return this.#exclusive(
				live,
				async settleView => {
					await this.#promptDelivery(
						live,
						request.id,
						text,
						images,
						settleView,
						arrival,
						true,
						false,
						editEntryId,
						media,
					);
					return null;
				},
				false,
				true,
				request.id,
			);
		}
		if (method === "queue.cancel") {
			const id = requiredString(params, "queueId", 200);
			const tracked = live.queued.get(id);
			if (!tracked) throw new Error("Queued input not found");
			const removed = tracked.submission.cancel();
			if (removed) await this.#delivery(tracked.deliveryId, { disposition: "cancelled" });
			// Either way this queue id is settled: keeping it would leave a cancelable
			// chip whose delivery already happened.
			live.queued.delete(id);
			this.#publish(live);
			return { removed };
		}
		if (method === "session.delete" && !live.busy && !live.sdk.isStreaming && !live.operator?.isBusy())
			live.titleAbort?.abort();
		return this.#exclusive(
			live,
			async () => {
				switch (method) {
					case "session.rename": {
						const title = requiredString(params, "title", 200).trim();
						await live.sdk.setSessionName(title, "user");
						metadata.title = title;
						this.#publishSnapshot();
						return null;
					}
					case "session.star":
						if (typeof params.starred !== "boolean") throw new Error("Invalid starred");
						await live.sdk.sessionManager.setSessionStarred(params.starred);
						this.#starRevisions.set(metadata, (this.#starRevisions.get(metadata) ?? 0) + 1);
						metadata.starred = params.starred;
						this.#publishSnapshot();
						return null;
					case "session.delete":
						return this.#deleteSession(live, metadata);
					case "session.fork":
						return this.#fork(live, params);
					case "session.revision":
						return this.#showRevision(live, params);
					case "session.compact":
						await live.sdk.compact();
						return null;
					case "session.retry":
						if (!(await live.sdk.retry())) throw new Error("Session cannot be retried");
						return null;
					case "session.export": {
						const directory = path.join(this.dataDir, "exports");
						await fs.mkdir(directory, { recursive: true, mode: 0o700 });
						return {
							path: await live.sdk.exportToHtml(
								path.join(directory, `${metadata.id}-${crypto.randomUUID()}.html`),
							),
						};
					}
					case "model.set": {
						this.#assertModelCatalogReady(live.sdk.modelRegistry);
						const modelId = requiredString(params, "modelId", 500);
						const model = this.#sessionModels(live.sdk).find(
							model => `${model.provider}/${model.id}` === modelId,
						);
						if (!model)
							throw new Error(
								"This model is not available from a registered provider. Check provider registration and authentication.",
							);
						const level =
							params.thinkingLevel === undefined
								? undefined
								: validateModelThinking(model, params.thinkingLevel);
						// `session`: this conversation only ("Current session only"); otherwise the choice is
						// also the default model for new conversations.
						if (params.scope !== undefined && params.scope !== "session" && params.scope !== "global")
							throw new Error("Invalid model scope");
						const scope = params.scope === "session" ? "session" : "global";
						const controls = createSdkPreferenceControls(live.sdk);
						try {
							requireAppliedPreference(
								await controls.selectModel({ provider: model.provider, modelId: model.id, scope }),
							);
							if (scope === "global") this.#defaultsRevision++;
						} finally {
							controls.dispose();
						}
						// A session-only choice keeps its level session-only too, as `thinking.set` does.
						if (level !== undefined) await live.sdk.setThinkingLevelForControl(level, scope === "global");
						return null;
					}
					case "thinking.set": {
						this.#assertModelCatalogReady(live.sdk.modelRegistry);
						const level = validateSessionThinking(live.sdk, params.level);
						await live.sdk.setThinkingLevelForControl(level, false);
						return null;
					}
					case "tools.set": {
						const names = params.names;
						if (
							!Array.isArray(names) ||
							names.some(name => typeof name !== "string" || !live.sdk.getAllToolNames().includes(name))
						)
							throw new Error("Invalid tool names");
						await live.sdk.setActiveToolsByName(names as string[], { explicit: true });
						return null;
					}
					case "goal.operate": {
						const op = requiredString(params, "op", 20);
						if (
							op !== "create" &&
							op !== "get" &&
							op !== "resume" &&
							op !== "pause" &&
							op !== "complete" &&
							op !== "drop"
						)
							throw new Error("Invalid goal operation");
						return live.sdk.operateGoal(op, op === "create" ? requiredString(params, "objective") : undefined);
					}
					default:
						throw new Error("Unknown method");
				}
			},
			method === "session.delete" || method === "session.fork",
			method !== "session.fork" && method !== "session.delete",
		);
	}
	#observation(live: LiveSession): SdkComposerObservation {
		this.#refreshSessionServices(live);
		live.observation ??= createSdkComposerObservation(live.sdk, live.factory);
		return live.observation;
	}
	#composer(live: LiveSession): DesktopComposerCompletion {
		if (live.completion?.isCurrent()) return live.completion;
		const sdk = live.sdk;
		const generation = sdk.sessionLifecycle.generation;
		const sessionId = sdk.sessionId;
		const manager = sdk.sessionManager;
		const cwd = manager.getCwd();
		const project = this.#catalog.projects.find(item => item.id === live.metadata.projectId);
		let completion: DesktopComposerCompletion;
		const isCurrent = () => {
			const lifecycle = sdk.sessionLifecycle;
			return (
				!this.#closed &&
				this.#live.get(live.metadata.id) === live &&
				!this.#retiredLive.has(live) &&
				live.completion === completion &&
				!live.gateMutation &&
				!!project &&
				!project.closed &&
				this.#inProject(project, cwd) &&
				!lifecycle.disposed &&
				!lifecycle.transitioning &&
				lifecycle.generation === generation &&
				sdk.sessionId === sessionId &&
				sdk.sessionManager === manager &&
				manager.getCwd() === cwd
			);
		};
		completion = new DesktopComposerCompletion(this.#observation(live), isCurrent);
		live.completion = completion;
		return completion;
	}

	async #copyText(request: DesktopRequest): Promise<{ text: string }> {
		const { params } = request;
		if (Object.keys(params).some(key => !["sessionId", "sessionGeneration", "entryId"].includes(key)))
			throw new Error("Invalid copy parameters");
		const metadata = this.#metadata(params);
		const entryId = requiredString(params, "entryId", 256);
		const generation = params.sessionGeneration;
		if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0)
			throw new Error("Invalid sessionGeneration");
		const project = this.#catalog.projects.find(item => item.id === metadata.projectId);
		const cwd = project?.path;
		const catalogCurrent = () =>
			!this.#closed &&
			this.#catalog.sessions.includes(metadata) &&
			!!project &&
			this.#catalog.projects.includes(project) &&
			project.id === metadata.projectId &&
			!project.closed &&
			project.path === cwd;
		// Copy never opens an owner or takes the mutation lock, even during a run.
		const live = this.#live.get(metadata.id);
		if (!live) throw new Error("Session changed. Select the conversation again.");
		const sdk = live.sdk;
		const manager = sdk.sessionManager;
		const file = manager.getSessionFile();
		const managerId = manager.getSessionId();
		const identityGeneration = manager.getSessionIdentityGeneration();
		const sessionId = sdk.sessionId;
		const current = () =>
			catalogCurrent() &&
			this.#live.get(metadata.id) === live &&
			!this.#retiredLive.has(live) &&
			!live.gateMutation &&
			live.sdk === sdk &&
			!sdk.sessionLifecycle.disposed &&
			!sdk.sessionLifecycle.transitioning &&
			sdk.sessionLifecycle.generation === generation &&
			sdk.sessionId === sessionId &&
			sdk.sessionManager === manager &&
			manager.getSessionId() === managerId &&
			manager.getSessionIdentityGeneration() === identityGeneration &&
			!!project &&
			this.#inProject(project, manager.getCwd()) &&
			manager.getSessionFile() === file &&
			sdk.sessionFile === file;
		if (!current()) throw new Error("Session changed. Select the conversation again.");
		await this.#awaitStartup(live);
		if (!current()) throw new Error("Session changed. Select the conversation again.");
		if (!manager.getBranch().some(entry => entry.id === entryId))
			throw new Error("The message is not on the active conversation branch.");
		const entry = manager.getEntry(entryId);
		const text = entry?.type === "message" ? copyableMessageText(entry.message) : undefined;
		if (text === undefined) throw new Error("The message is no longer available for copying.");
		// Redact the complete message once, before measuring the exact success frame.
		const result = { text: this.#redact(text) };
		const frame: DesktopFrame = { type: "response", id: request.id, ok: true, result };
		if (Buffer.byteLength(JSON.stringify(frame), "utf8") + 1 > MAX_FRAME_BYTES)
			throw new Error("The complete message exceeds the desktop copy frame limit (8 MiB).");
		return result;
	}

	async #complete(params: Record<string, unknown>): Promise<DesktopCompletionResult> {
		const input = readDesktopCompletionInput(params);
		const metadata = this.#metadata(params);
		const live = this.#live.get(metadata.id);
		if (!live || live.sdk.sessionLifecycle.generation !== input.sessionGeneration)
			throw new Error("Session changed. Select the conversation again.");
		await this.#awaitStartup(live);
		if (live.sdk.sessionLifecycle.generation !== input.sessionGeneration)
			throw new Error("Session changed. Select the conversation again.");
		return this.#filterCompletions(await this.#composer(live).complete(input.text, input.cursor));
	}
	#filterCompletions(result: DesktopCompletionResult): DesktopCompletionResult {
		return {
			...result,
			items: result.items.filter(item => !DESKTOP_OWNED_COMMANDS.has(/^\s*\/([^\s/]+)/.exec(item.text)?.[1] ?? "")),
		};
	}

	/**
	 * Hides a workspace's live conversations after its durable close. Teardown failures are
	 * reported rather than rethrown: the close itself already succeeded and must not be undone
	 * by an uncooperative abort, but the operator still needs to see that a run was cut short.
	 */
	async #teardownProject(projectId: string): Promise<void> {
		// The close already owns the workspace's queue entry, so teardown must finish on a budget:
		// an uncooperative abort would otherwise keep every later reopen of this folder waiting.
		const deadline = AbortSignal.timeout(CLOSE_TEARDOWN_TIMEOUT_MS);
		// A session that is still opening when the workspace closes must not stay live either:
		// settling each in-flight open lets its publish path see the closed project and refuse.
		const opening = [...this.#opening.entries()]
			.filter(([id]) => this.#catalog.sessions.find(session => session.id === id)?.projectId === projectId)
			.map(([, promise]) => promise);
		await Promise.allSettled(opening.map(promise => bounded(promise, deadline)));
		// Retire each live session independently so one failed teardown cannot leave the rest running.
		const questionFailures: unknown[] = [];
		for (const [id, live] of [...this.#live]) {
			if (live.metadata.projectId !== projectId) continue;
			try {
				this.#cancelQuestions(live);
			} catch (error) {
				// The answer is already settled; retain its publication error without skipping owners.
				questionFailures.push(error);
			}
			// A failed cancellation receipt remains unknown in the journal, but must not prevent
			// this session or the remaining owners from being retired and stopped.
			for (const tracked of live.queued.values()) {
				try {
					if (tracked.submission.cancel()) await this.#delivery(tracked.deliveryId, { disposition: "cancelled" });
				} catch (error) {
					console.error(
						`Desktop workspace close could not cancel delivery ${tracked.deliveryId}: ${String(error)}`,
					);
				}
			}
			this.#live.delete(id);
			this.#retiredLive.add(live);
			try {
				await live.sdk.abort({ cause: "session_switch", timeoutMs: CLOSE_ABORT_TIMEOUT_MS });
			} catch (error) {
				console.error(`Desktop workspace close could not abort session ${id}: ${String(error)}`);
			}
			try {
				await bounded(this.#disposeLive(live), deadline);
			} catch (error) {
				console.error(`Desktop workspace close could not dispose session ${id}: ${String(error)}`);
			}
		}
		// Read-only histories of the closed workspace are read again when it reopens.
		for (const session of this.#catalog.sessions)
			if (session.projectId === projectId) {
				const view = this.#readOnly.get(session.id);
				this.#readOnly.delete(session.id);
				if (view) this.#discardOwner(session.id, view);
				this.#historyRefs.delete(session.id);
			}
		if (questionFailures.length)
			throw new AggregateError(questionFailures, "Workspace close could not publish question cancellations");
	}
	/** Serializes open/close for one workspace path; a rejected step does not poison the queue. */
	#withProject<T>(key: string, operation: () => Promise<T>): Promise<T> {
		const previous = this.#projectLocks.get(key) ?? Promise.resolve();
		const next = previous.then(operation, operation);
		const tail = next.then(
			() => undefined,
			() => undefined,
		);
		this.#projectLocks.set(key, tail);
		void tail.then(() => {
			if (this.#projectLocks.get(key) === tail) this.#projectLocks.delete(key);
		});
		return next;
	}

	/**
	 * A listed transcript's path relative to the shared store's root, or undefined when it lies
	 * outside it (a project-local `.gjc` transcript) or cannot be resolved. Only a transcript
	 * inside the root can be a row: the app reads, opens and deletes rows through that root.
	 */
	async #sharedStorePath(listed: string): Promise<string | undefined> {
		const resolved = await fs.realpath(listed).catch(() => undefined);
		if (!resolved || !this.#managedSessionsRoot) return undefined;
		const relative = path.relative(this.#managedSessionsRoot, resolved);
		return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : undefined;
	}
	/**
	 * Read-only SDK inventory: no recovery, transcript copies, or eager live sessions.
	 * A conversation another surface (the terminal) created is an ordinary shared-store row, the
	 * same kind the app creates: listing it grants nothing, and opening it takes the same path,
	 * owner check included. `placed` are rows an earlier build saved without a transcript path
	 * that this listing can now give one.
	 */
	async #discoverProjectSessions(project: SavedProject): Promise<Discovery> {
		await verifyProject(project);
		// A listing can overlap a live prompt or star write. Never replace its newer state with
		// a result captured before that write, or apply a result to a replacement transcript.
		const before: Discovery["before"] = new Map();
		for (const row of this.#catalog.sessions) {
			if (row.projectId !== project.id) continue;
			const { file, sessionId, lastActivityAt } = row;
			before.set(row, {
				file,
				sessionId,
				lastActivityAt,
				title: row.title,
				starRevision: this.#starRevisions.get(row) ?? 0,
			});
		}
		const { managed, local: desktop } = await listEmbeddedProjectSessions({
			cwd: project.path,
			agentDir: this.agentDir,
			directory: path.join(this.dataDir, "sessions", project.id),
		});
		const sessions = [...managed, ...desktop];
		const discovered: SavedSession[] = [];
		const placed = new Map<SavedSession, string>();
		const outside = new Set<SavedSession>();
		const updates: Discovery["updates"] = new Map();
		const ids = new Set<string>();
		for (const session of this.#catalog.sessions) {
			ids.add(session.id);
			if (session.sessionId) ids.add(session.sessionId);
		}
		// One synchronous realpath per distinct recorded directory, not per session.
		const projectKey = pathIdentityKey(project.path);
		const directoryKeys = new Map<string, string>();
		const inProject = (cwd: string): boolean => {
			let key = directoryKeys.get(cwd);
			if (key === undefined) {
				key = pathIdentityKey(cwd);
				directoryKeys.set(cwd, key);
			}
			return key === projectKey;
		};
		const catalogRow = (session: (typeof sessions)[number]) =>
			this.#catalog.sessions.find(
				item =>
					item.id === session.id ||
					(item.projectId === project.id && item.sessionId === session.id) ||
					(item.projectId === project.id &&
						item.file !== undefined &&
						path.resolve(session.path) === this.#sessionPath(item.file, item.scope)),
			);
		// A branch fork keeps the full copy it was cut from as private parent lineage, and only
		// the branch enters the catalog. A listed conversation's parent is lineage, not a new row.
		const lineage = new Set<string>();
		for (const session of sessions)
			if (session.parentSessionPath && catalogRow(session)) lineage.add(session.parentSessionPath);
		for (const session of sessions.sort((left, right) => left.created.getTime() - right.created.getTime())) {
			const createdAt = session.created.getTime();
			if (
				safeManagedCandidateSessionId(session.id) === undefined ||
				!session.cwd ||
				!Number.isFinite(createdAt) ||
				createdAt < 0
			)
				continue;
			// Managed inventories can include legacy and project-local candidates. Header
			// scope must still name this exact directory, never a parent or sibling project, by the
			// same test the SDK applies when it opens the transcript.
			if (!inProject(session.cwd)) continue;
			const existing = catalogRow(session);
			const modified = session.modified.getTime();
			const lastActivityAt = Number.isFinite(modified) && modified >= 0 ? modified : createdAt;
			if (existing?.projectId === project.id) {
				if (
					(!existing.sessionId || existing.sessionId === session.id) &&
					(!existing.file || path.resolve(session.path) === this.#sessionPath(existing.file, existing.scope))
				) {
					updates.set(existing, { createdAt, lastActivityAt, starred: session.starred, title: session.title });
				}
			}
			if (
				existing?.managed &&
				existing.projectId === project.id &&
				this.#transcriptIdentity(existing) === session.id
			) {
				const file = desktop.includes(session) ? undefined : await this.#sharedStorePath(session.path);
				if (file) placed.set(existing, file);
				else outside.add(existing);
			}
			const resolvedPath = path.resolve(session.path);
			if (
				existing ||
				desktop.includes(session) ||
				ids.has(session.id) ||
				this.#excludedFromDiscovery(session.id, resolvedPath) ||
				lineage.has(session.id) ||
				lineage.has(resolvedPath)
			)
				continue;
			// A transcript outside the shared store's root cannot be a row; the terminal resumes it.
			const file = await this.#sharedStorePath(session.path);
			if (!file) continue;
			// Desktop row identities stay UUIDs; non-UUID SDK transcript ids (such as lifecycle
			// `h-…` ids) live in `sessionId` and are accepted by the SDK's safe-id contract.
			const rowId = ID.test(session.id) ? session.id : crypto.randomUUID();
			ids.add(rowId);
			ids.add(session.id);
			discovered.push({
				id: rowId,
				projectId: project.id,
				title: (session.title || session.firstMessage.trim() || "Untitled session").slice(0, 200),
				starred: session.starred,
				lastActivityAt,
				file,
				scope: "managed",
				sessionId: session.id,
				createdAt,
			});
		}
		// Why each of this workspace's unplaced rows cannot open, for its notice. Shown only, never saved.
		let unplacedChanged = false;
		for (const session of this.#catalog.sessions)
			if (session.managed && session.projectId === project.id && !placed.has(session))
				unplacedChanged =
					this.#noteUnplaced(session, outside.has(session) ? "outside" : "missing") || unplacedChanged;
		return { discovered, placed, before, updates, starChanged: false, unplacedChanged };
	}
	/** Records why an unplaced row cannot open; true when that changed what the row shows. */
	#noteUnplaced(session: SavedSession, reason: "outside" | "missing"): boolean {
		if (this.#unplaced.get(session.id) === reason) return false;
		this.#unplaced.set(session.id, reason);
		return true;
	}
	/** Gives a row an earlier build saved without a transcript path its place in the shared store. */
	#applyPlacement(session: SavedSession, file: string, transcriptId = session.sessionId ?? session.id): () => void {
		const previousSessionId = session.sessionId;
		delete session.managed;
		session.file = file;
		session.scope = "managed";
		session.sessionId = transcriptId;
		return () => {
			session.managed = true;
			delete session.file;
			delete session.scope;
			if (previousSessionId === undefined) delete session.sessionId;
			else session.sessionId = previousSessionId;
		};
	}

	/** Restores or refreshes a workspace under the same fence used by close. */
	async #openProject(resolved: string, identity: string): Promise<DesktopProject> {
		const existing = this.#catalog.projects.find(item => item.path === resolved);
		if (existing?.directoryIdentity && existing.directoryIdentity !== identity)
			throw new Error("Project directory unavailable or changed");
		const project: SavedProject = existing ?? {
			id: crypto.randomUUID(),
			name: (path.basename(resolved) || resolved).slice(0, 200),
			path: resolved,
		};
		project.directoryIdentity = identity;
		const discovery = await this.#discoverProjectSessions(project);
		await verifyProject(project);
		const closed = project.closed;
		delete project.closed;
		if (!existing) this.#catalog.projects.push(project);
		const undo = this.#mergeDiscovered(project, discovery);
		try {
			await this.#save();
		} catch (error) {
			undo?.();
			if (!existing) this.#catalog.projects = this.#catalog.projects.filter(item => item !== project);
			if (closed !== undefined) project.closed = closed;
			throw error;
		}
		this.#publishSnapshot();
		return publicProject(project);
	}

	/** Records a removed row's transcript identity in the next catalog save; returns it if this added it. */
	#release(metadata: SavedSession): string | undefined {
		return this.#releaseId(metadata.sessionId ?? (metadata.managed ? metadata.id : undefined));
	}
	#finishBranch(branch: PendingBranch): void {
		const remaining = this.#catalog.pendingBranches?.filter(item => item !== branch);
		if (remaining?.length) this.#catalog.pendingBranches = remaining;
		else delete this.#catalog.pendingBranches;
	}

	/** The resume picker can return an empty list on scan failure. Confirm absence
	 * independently before dropping a pre-publication exclusion. */
	async #unpublishedBranchAbsent(branch: PendingBranch, project: SavedProject): Promise<boolean> {
		if (branch.scope === "managed") {
			const resolved = await resolveManagedSessionScope({ cwd: project.path, agentDir: this.agentDir });
			if (resolved.kind !== "resolved") return false;
			const listing = await listManagedSessionCandidates({ scope: resolved.scope });
			return (
				listing.kind === "complete" &&
				listing.invalid.length === 0 &&
				!listing.owned.some(candidate => candidate.sessionId === branch.sessionId)
			);
		}
		const directory = path.join(this.dataDir, "sessions", project.id);
		for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
			if (!entry.name.endsWith(".jsonl")) continue;
			if (!entry.isFile()) return false;
			const header = await readEmbeddedSessionMetadata(path.join(directory, entry.name));
			if (!header?.id || header.id === branch.sessionId) return false;
		}
		return true;
	}

	/** Recover visibility, never deletion authority, from an interrupted branch. */
	async #recoverBranches(): Promise<void> {
		for (const branch of this.#catalog.pendingBranches ?? []) {
			const project = this.#catalog.projects.find(item => item.id === branch.projectId);
			if (!project) continue;
			try {
				if (branch.file && (await this.#transcriptFingerprint(branch.file, branch.scope)) === undefined) {
					await this.#resumePendingCleanup({ file: branch.file, scope: branch.scope }, branch.sessionId);
					this.#unrelease(branch.sessionId);
					this.#finishBranch(branch);
					await this.#save();
					continue;
				}
				await verifyProject(project);
				const inventory = await listEmbeddedProjectSessions({
					cwd: project.path,
					agentDir: this.agentDir,
					directory: path.join(this.dataDir, "sessions", project.id),
				});
				const sessions = branch.scope === "managed" ? inventory.managed : inventory.local;
				const matches = sessions.filter(item => item.id === branch.sessionId);
				if (!branch.file && matches.length === 0 && (await this.#unpublishedBranchAbsent(branch, project))) {
					const { pendingBranches, released } = this.#catalog;
					this.#unrelease(branch.sessionId);
					this.#finishBranch(branch);
					try {
						await this.#save();
					} catch (error) {
						Object.assign(this.#catalog, { pendingBranches, released });
						throw error;
					}
					continue;
				}
				const copy = matches[0];
				if (matches.length !== 1 || !copy || pathIdentityKey(copy.cwd) !== pathIdentityKey(project.path)) continue;
				const copyPath = path.resolve(copy.path);
				if (branch.file && this.#sessionPath(branch.file, branch.scope) !== copyPath) continue;
				if (branch.sourceId && copy.parentSessionPath !== branch.sourceId) continue;
				const children = sessions.filter(
					item => item.parentSessionPath === copyPath || item.parentSessionPath === copy.id,
				);
				if (children.length > 1) continue;
				const target = children[0] ?? copy;
				if (
					pathIdentityKey(target.cwd) !== pathIdentityKey(project.path) ||
					!safeManagedCandidateSessionId(target.id)
				)
					continue;
				if (target !== copy && this.#catalog.released?.includes(target.id)) continue;
				const file = path.relative(this.#storageRoot(branch.scope), target.path);
				this.#sessionPath(file, branch.scope);
				if (
					this.#catalog.sessions.some(
						row =>
							row.sessionId === target.id ||
							row.id === target.id ||
							(row.file && this.#sessionPath(row.file, row.scope) === path.resolve(target.path)),
					)
				)
					continue;
				this.#catalog.sessions.push({
					id: crypto.randomUUID(),
					projectId: project.id,
					scope: branch.scope,
					file,
					sessionId: target.id,
					title: (target.title || target.firstMessage.trim() || "Untitled session").slice(0, 200),
					starred: target.starred,
				});
				if (target === copy) this.#unrelease(copy.id);
				this.#finishBranch(branch);
			} catch (error) {
				console.error(`Desktop could not recover an interrupted branch: ${this.#diagnostic(error)}`);
				continue;
			}
			await this.#save();
		}
	}

	#releaseId(id: string | undefined): string | undefined {
		const previous = this.#catalog.released;
		if (id === undefined || previous?.includes(id)) return undefined;
		this.#catalog.released = [...(previous ?? []), id];
		return id;
	}
	/** Takes back one identity `#releaseId` added, leaving every other one as it stands now. */
	#unrelease(id: string | undefined, catalog = this.#catalog): boolean {
		const released = catalog.released;
		if (id === undefined || !released?.includes(id)) return false;
		const rest = released.filter(item => item !== id);
		if (rest.length) catalog.released = rest;
		else delete catalog.released;
		return true;
	}
	#excludedFromDiscovery(id: string, file: string): boolean {
		// Includes a conversation still being created, whose catalog row has no SDK id yet.
		return (
			this.#heldTranscripts.has(id) ||
			this.#catalog.released?.includes(id) === true ||
			this.#heldTranscripts.has(file) ||
			this.#deletedTranscripts.get(file)?.has(id) === true
		);
	}
	#holdTranscript(manager: SessionManager): void {
		this.#heldTranscripts.add(manager.getSessionId());
		const file = manager.getSessionFile();
		if (file) this.#heldTranscripts.add(path.resolve(file));
	}

	/**
	 * Adds conversations another surface created in an open workspace. The caller holds the
	 * workspace fence and publishes; nothing is saved when the discovery changed nothing.
	 */
	/** Resolves once the background workspace refresh a bootstrap started (if any) has finished. */
	workspacesRefreshed(): Promise<void> {
		return this.#workspaceRefresh ?? Promise.resolve();
	}
	/**
	 * Emit the snapshot, then the full projection of every conversation being read that the
	 * snapshot's split history budget cut short, so a refresh never shrinks the open transcript.
	 */
	#publishShown(): DesktopSnapshot {
		const snapshot = this.snapshot();
		this.#emit({ type: "snapshot", snapshot });
		// Every conversation that can be on screen: the app's own writers and read-only views.
		const shown = [
			...[...this.#live.values()].map(live => live.metadata),
			...this.#catalog.sessions.filter(session => this.#readOnly.has(session.id)),
		];
		for (const metadata of shown) {
			const row = snapshot.sessions.find(session => session.id === metadata.id);
			if (!row || (metadata.id === this.#selected && !row.historyTruncated)) continue;
			const full = this.#dto(metadata);
			if (JSON.stringify(full.messages) !== JSON.stringify(row.messages))
				this.#emit({ type: "session", session: full });
		}
		return snapshot;
	}
	/**
	 * Re-list every open workspace in the background, each under its own open/close fence. One that
	 * cannot be listed keeps its rows. Requests during a refresh fold into one more pass, and a
	 * snapshot is emitted only when a pass changed the catalog.
	 */
	#refreshWorkspaces(): void {
		if (this.#closed) return;
		if (this.#workspaceRefresh) {
			this.#workspaceRefreshAgain = true;
			return;
		}
		const refresh = (async () => {
			do {
				this.#workspaceRefreshAgain = false;
				const projects = this.#catalog.projects.filter(project => !project.closed);
				const changed = await Promise.all(
					projects.map(project =>
						this.#withProject(project.path, () => this.#refreshProject(project)).catch(error => {
							console.error(`Desktop could not refresh a workspace's conversations: ${this.#diagnostic(error)}`);
							return false;
						}),
					),
				);
				if (this.#closed) return;
				// A workspace closed while it was re-listed has nothing to show; its close publishes.
				if (
					projects.some(
						(project, index) => changed[index] && !project.closed && this.#catalog.projects.includes(project),
					)
				)
					this.#publishShown();
			} while (this.#workspaceRefreshAgain && !this.#closed);
		})()
			.catch(error => {
				console.error(`Desktop could not publish refreshed conversations: ${this.#diagnostic(error)}`);
			})
			.finally(() => {
				if (this.#workspaceRefresh === refresh) this.#workspaceRefresh = undefined;
			});
		this.#workspaceRefresh = refresh;
	}
	/** Whether the refresh changed the catalog. Never saves once the Host is closing. */
	async #refreshProject(project: DesktopProject): Promise<boolean> {
		// Queued behind a close or reopen of the same path: refresh only what is still open.
		if (this.#closed || project.closed || !this.#catalog.projects.includes(project)) return false;
		const discovery = await this.#discoverProjectSessions(project);
		await verifyProject(project);
		if (this.#closed) return false;
		const undo = this.#mergeDiscovered(project, discovery);
		if (!undo) return discovery.unplacedChanged;
		// Timestamp and title changes publish immediately but piggyback on the next catalog write.
		if (!discovery.discovered.length && !discovery.placed.size && !discovery.starChanged) return true;
		try {
			await this.#save();
		} catch (error) {
			undo();
			throw error;
		}
		return true;
	}

	/** Applies one discovery to the catalog and returns its undo, or undefined when nothing changed. */
	#mergeDiscovered(project: DesktopProject, discovery: Discovery): (() => void) | undefined {
		const { placed, updates } = discovery;
		// Resolving a shared-store path yields. A fork may have claimed or excluded the
		// transcript since inventory, so check again at the synchronous publication boundary.
		const discovered = discovery.discovered.filter(
			row =>
				row.file &&
				row.sessionId &&
				!this.#excludedFromDiscovery(row.sessionId, this.#sessionPath(row.file, row.scope)),
		);
		const reversals: (() => void)[] = [];
		for (const row of this.#catalog.sessions) {
			const next = updates.get(row);
			const prior = discovery.before.get(row);
			if (
				!next ||
				!prior ||
				prior.file !== row.file ||
				prior.sessionId !== row.sessionId ||
				this.#live.get(row.id)?.sdk.isStreaming ||
				prior.lastActivityAt !== row.lastActivityAt ||
				prior.starRevision !== (this.#starRevisions.get(row) ?? 0)
			)
				continue;
			const { createdAt, lastActivityAt, starred, title } = row;
			// A listing must not undo a newer rename or replace a live writer's own title.
			const nextTitle =
				prior.title === title &&
				!this.#live.has(row.id) &&
				!this.#opening.has(row.id) &&
				!this.#hasPendingDeletion(row)
					? next.title?.trim().slice(0, 200) || title
					: title;
			if (
				createdAt === next.createdAt &&
				lastActivityAt === next.lastActivityAt &&
				starred === next.starred &&
				title === nextTitle
			)
				continue;
			if (starred !== next.starred) discovery.starChanged = true;
			Object.assign(row, next, { title: nextTitle });
			reversals.push(() => {
				if (row.title === nextTitle) row.title = title;
				row.createdAt = createdAt;
				if (row.lastActivityAt === next.lastActivityAt) row.lastActivityAt = lastActivityAt;
				if (prior.starRevision === (this.#starRevisions.get(row) ?? 0)) row.starred = starred;
			});
		}
		// A row may have been placed (or removed) while the listing ran.
		const placements = [...placed]
			.filter(([session]) => session.managed && this.#catalog.sessions.includes(session))
			.map(([session, file]) => this.#applyPlacement(session, file));
		// Place newly discovered history chronologically without disturbing any existing user order.
		for (const session of discovered) {
			const index = this.#catalog.sessions.findIndex(
				item =>
					item.projectId === project.id &&
					item.createdAt !== undefined &&
					session.createdAt !== undefined &&
					item.createdAt > session.createdAt,
			);
			if (index === -1) this.#catalog.sessions.push(session);
			else this.#catalog.sessions.splice(index, 0, session);
		}
		if (!discovered.length && !reversals.length && !placements.length) return undefined;
		return () => {
			for (const undo of placements) undo();
			for (const reverse of reversals) reverse();
			const added = new Set(discovered);
			this.#catalog.sessions = this.#catalog.sessions.filter(session => !added.has(session));
		};
	}

	/**
	 * Hides a workspace and retires its live conversations. Closing never deletes the directory,
	 * the sessions or their files, and reopening the path restores the same identity.
	 */
	async #closeProject(project: DesktopProject): Promise<null> {
		const previous = project.closed;
		project.closed = true;
		try {
			await this.#save();
		} catch (error) {
			if (previous === undefined) delete project.closed;
			else project.closed = previous;
			throw error;
		}
		// Publication cannot undo the durable close or bypass its owned teardown.
		const failures: unknown[] = [];
		try {
			this.#publishSnapshot();
		} catch (error) {
			failures.push(error);
		} finally {
			try {
				await this.#teardownProject(project.id);
			} catch (error) {
				failures.push(error);
			}
		}
		try {
			this.#publishSnapshot();
		} catch (error) {
			failures.push(error);
		}
		if (failures.length === 1) throw failures[0];
		if (failures.length) throw new AggregateError(failures, "Workspace close publication and teardown failed");
		return null;
	}

	async #deleteSession(live: LiveSession, metadata: SavedSession): Promise<null> {
		this.#cancelQuestions(live);
		live.queued.clear();
		const evict = () => {
			if (this.#live.get(metadata.id) === live) this.#live.delete(metadata.id);
		};
		try {
			await this.#disposeLive(live);
		} catch (error) {
			// A failed view save must not delete the transcript or strand a disposed writer.
			// A bounded teardown failure alone is not evidence that ownership was released.
			void this.#cleanupRuns.get(live)?.then(evict, () => {});
			throw error;
		}
		evict();
		return this.#forgetMissingSession(metadata);
	}
	#startAutoTitle(live: LiveSession, text: string): void {
		if (!text.trim() || live.sdk.isLocallyHandledSlashCommand(text.trimStart()) || live.titleAbort) return;
		const controller = new AbortController();
		live.titleAbort = controller;
		const manager = live.sdk.sessionManager;
		const current = this.#captureSessionGuard(live);
		void (async () => {
			try {
				const result = await live.sdk.generateAutoSessionTitle(text, { signal: controller.signal });
				if (result.kind === "failed") {
					console.error("Desktop automatic session title generation failed");
					return;
				}
				if (result.kind !== "applied" || controller.signal.aborted || !current()) return;
				const title = manager.getSessionName()?.slice(0, 200);
				if (!title || title === live.metadata.title) return;
				// The SDK header already durably owns this title. Update the display
				// cache without enqueuing optional I/O ahead of delivery writes. Normal
				// catalog mutations persist it; reopening reconciles it from the SDK.
				live.metadata.title = title;
				this.#publish(live);
				this.#publishSnapshot();
			} catch {
				console.error("Desktop automatic session title generation failed");
			}
		})();
	}
	/** Mirror the session's own title into the desktop catalog after a command changed it. */
	#syncTitle(live: LiveSession): void {
		const title = live.sdk.sessionManager.getSessionName?.();
		if (!title || title === live.metadata.title) {
			this.#publishSnapshot();
			return;
		}
		live.metadata.title = title.slice(0, 200);
		this.#publishSnapshot();
		this.#publish(live);
	}
	/**
	 * Run one builtin slash command through the public SDK dispatcher so the app
	 * executes exactly the same handlers as text/ACP mode. Commands that only
	 * exist as TUI modals are not advertised and cannot reach this path.
	 */
	async #command(
		metadata: SavedSession,
		text: string,
		requestId: string,
		arrival: number,
		alreadyBegun = false,
		confirmClear = false,
	): Promise<DesktopCommandResult> {
		const name = text.trimStart().replace(/^\/+/, "").split(/\s+/, 1)[0]?.toLowerCase() ?? "";
		// Composer /clear creates a separate conversation. Never reinterpret a raw prompt
		// as consent to replace this conversation's context (SDK control C47).
		if (name === "clear" && (!confirmClear || !/^\/clear$/i.test(text.trim())))
			throw new Error(
				"Clearing this conversation requires explicit confirmation. Start a new conversation instead to keep its context.",
			);
		const live = await this.#open(metadata);
		if (!this.#writable(metadata)) throw this.#notWritable(metadata);
		await this.#awaitStartup(live);
		if (/^\s*\/btw(?:\s|$)/i.test(text)) {
			const question = text
				.trimStart()
				.replace(/^\/btw(?:\s+|$)/i, "")
				.trim();
			if (!question)
				return { consumed: false, refused: true, output: "Open the side-chat menu or type /btw <question>." };
			this.#refreshSessionServices(live);
			if (live.gateMutation || !live.btw)
				throw new Error("Open the side chat again after the session change finishes.");
			live.btw.open({ question });
			return {
				consumed: true,
				output: "Side-chat request accepted. It is not added to the existing conversation history.",
			};
		}
		if (DESKTOP_OWNED_COMMANDS.has(name))
			return { consumed: false, refused: true, output: DESKTOP_OWNED_REFUSALS[name] ?? DESKTOP_UNAVAILABLE };
		if (text.trimStart().startsWith("/") && !ADVERTISED_COMMANDS.has(name))
			// TUI-only or unknown names never reach the dispatcher: its own notice
			// would report success and an unknown name would spend a provider turn.
			return { consumed: false, refused: true, output: DESKTOP_UNAVAILABLE };
		// Commands mutate the same session as prompts, so they take the same lock.
		return this.#exclusive(
			live,
			settleView => this.#runCommand(live, text, requestId, settleView, arrival, alreadyBegun),
			true,
		);
	}
	async #runCommand(
		live: LiveSession,
		text: string,
		requestId: string,
		settleView: () => void,
		arrival: number,
		alreadyBegun = false,
	): Promise<DesktopCommandResult> {
		const chunks: string[] = [];
		let written = 0;
		let dropped = false;
		const append = (value: string) => {
			if (written >= COMMAND_OUTPUT_LIMIT) return;
			const redacted = this.#redact(value);
			const bounded = redacted.slice(0, COMMAND_OUTPUT_LIMIT - written);
			chunks.push(bounded);
			written += bounded.length;
			if (bounded.length < redacted.length) dropped = true;
		};
		const runtime: SlashCommandRuntime = {
			session: live.sdk,
			sessionManager: live.sdk.sessionManager,
			settings: live.settings,
			cwd: live.sdk.sessionManager.getCwd(),
			output: value => append(String(value)),
			refreshCommands: async () => {
				await live.factory.refreshCommands();
				live.completion = undefined;
				this.#publishSnapshot();
			},
			reloadPlugins: async () => {
				await live.sdk.reloadSkills();
				await live.factory.refreshCommands();
				live.completion = undefined;
				this.#publishSnapshot();
			},
			notifyTitleChanged: () => this.#syncTitle(live),
			notifyConfigChanged: () => this.#publishSnapshot(),
		};
		try {
			const result = await executeAcpBuiltinSlashCommand(text, runtime);
			let forwarded: string | undefined;
			let consumed = false;
			if (result === false) {
				if (text.trimStart().startsWith("/")) {
					// A slash-prefixed name no builtin can drive is a TUI-only or unknown
					// command; refuse instead of silently sending it to the model.
					return {
						consumed: false,
						refused: true,
						output:
							"This command is not available in the desktop app. Send ordinary messages without a leading slash.",
					};
				} else {
					// Plain text: forward as a prompt, matching ACP mode.
					forwarded = text;
				}
			} else if ("prompt" in result) {
				forwarded = result.prompt;
				consumed = true;
			} else {
				consumed = true;
			}
			this.#syncTitle(live);
			if (forwarded !== undefined) {
				// A builtin that returns a prompt starts a real turn, so its failure is the
				// conversation's failure even though command.run itself is administrative.
				try {
					// Judged against the command's own arrival: a Stop while the command ran stops this.
					await this.#promptDelivery(live, requestId, forwarded, [], settleView, arrival, alreadyBegun, true);
				} catch (error) {
					if (
						!live.errorOwner &&
						this.#deliveries.list().some(receipt => receipt.id === requestId && receipt.disposition === "failed")
					) {
						live.error = this.#error(error);
						live.errorOwner = requestId;
					}
					throw error;
				}
			}
			return {
				consumed,
				output: chunks.join("\n").trim(),
				...(forwarded !== undefined ? { prompt: forwarded } : {}),
				...(dropped ? { outputTruncated: true } : {}),
			};
		} finally {
			// A command may have stored credentials; keep redaction current even when
			// the command itself failed.
			this.#rememberCredentials();
		}
	}
	async #diff(live: LiveSession): Promise<DesktopDiffResult> {
		const observation = createSdkDiffObservation(live.sdk);
		try {
			const snapshot = await observation.summary({ scope: "working-tree" });
			// SDK refs stay host-side: redacted paths can collide, so the renderer addresses rows by index.
			const files = snapshot.files.map((row): DesktopDiff => {
				const file = observation.file({ ref: row.ref });
				const body = file.withheld ? "" : this.#redact(file.body);
				return {
					path: this.#redact(file.path),
					status: file.status,
					patch: body.slice(0, 32_000),
					withheld: file.withheld,
					truncated: !file.withheld && (file.truncated || body.length > 32_000),
				};
			});
			return { files, omittedFiles: snapshot.omittedFiles };
		} finally {
			observation.dispose();
		}
	}
	close(): Promise<void> {
		this.#closing ??= this.#close();
		return this.#closing;
	}
	async #close(): Promise<void> {
		this.#closed = true;
		if (noticeSinkOwner === this) {
			noticeSinkOwner = undefined;
			setSessionOwnershipNoticeSink(undefined);
		}
		const failures: unknown[] = [];
		const attempt = async (operation: () => unknown | Promise<unknown>) => {
			try {
				await operation();
			} catch (error) {
				failures.push(error);
			}
		};
		for (const live of this.#live.values()) live.titleAbort?.abort();
		if (this.#init) await this.#init.catch(() => {});
		await attempt(() => this.#media.close());
		if (this.#unsubscribeAuth) {
			this.#unsubscribeAuth();
			this.#unsubscribeAuth = undefined;
		}
		if (this.#authPoll) clearTimeout(this.#authPoll);
		this.#authPoll = undefined;
		if (this.#heldProbe) clearTimeout(this.#heldProbe);
		this.#heldProbe = undefined;
		if (this.#releaseSweep) clearTimeout(this.#releaseSweep);
		this.#releaseSweep = undefined;
		if (this.#lateEndpointsTimer) clearTimeout(this.#lateEndpointsTimer);
		this.#lateEndpointsTimer = undefined;
		this.#lateEndpoints.clear();
		// Provider setup settles its in-flight write with the authorization controls.
		const authorizationClose = Promise.all([this.#authorization?.close(), this.#providerSetup?.close()]);
		// Attach a handler immediately while unrelated session cleanup drains.
		void authorizationClose.catch(() => {});
		await attempt(() => this.#cancelQuestions());
		// A background workspace refresh saves the catalog; let it finish before teardown.
		await this.#workspaceRefresh?.catch(() => {});
		await Promise.allSettled([...this.#opening.values()]);
		await attempt(() => this.#cancelQuestions());
		await Promise.all(
			[...this.#live.values()].map(live => attempt(() => live.sdk.abort({ timeoutMs: CLOSE_ABORT_TIMEOUT_MS }))),
		);
		await Promise.allSettled([...this.#tasks]);
		await Promise.all(
			[...new Set([...this.#live.values(), ...this.#retiredLive])].map(async live => {
				await attempt(() => this.#disposeLive(live));
			}),
		);
		this.#live.clear();
		await Promise.all([...this.#candidates].map(candidate => attempt(() => this.#disposeCandidate(candidate))));
		// Shutdown joins real retained teardown, including timed-out and rolled-back publications.
		await Promise.all([...this.#cleanupOwners.values()].map(completion => attempt(() => completion)));
		// Terminal queue observers can require disposal to settle. Join them only after SDK teardown.
		while (this.#deliveryObservers.size) await Promise.all([...this.#deliveryObservers]);
		failures.push(...this.#deliveryFailures, ...this.#unsavedDisposals);
		await attempt(() => this.#saving);
		failures.push(...this.#saveFailures);
		let authorizationJoined = false;
		await attempt(async () => {
			await authorizationClose;
			authorizationJoined = true;
		});
		const sessionsReleased =
			this.#cleanupOwners.size === 0 && this.#candidates.size === 0 && this.#retiredLive.size === 0;
		// The hidden control owner lends auth to local sessions; retire it only after all borrowers and authorization settle.
		if (authorizationJoined && sessionsReleased && this.#control) {
			await attempt(() => this.#control!.session.dispose());
			await attempt(() => this.#control!.releaseResources());
		}
		if (this.#unsavedDisposals.size) throw new UnsavedSessionShutdownError(failures);
		if (failures.length) throw new AggregateError(failures, "Desktop shutdown failed to clean up all SDK resources");
	}
}
