export {
	MODEL_PROFILE_DISCOVERY_QUERY,
	MODEL_PROFILE_ERROR_DETAIL_MAX_BYTES,
	type ModelProfileCatalogItem,
	type ModelProfileErrorCode,
	type ModelProfileErrorDetails,
	ModelProfileRegistryError,
	type ModelProfileRegistryErrorDetails,
	type UnknownModelProfileDetails,
	UnknownModelProfileError,
} from "../config/model-profile-contract";
export * from "../fresh-audit";
export * from "../modes/runtime-init";
export {
	PROJECT_PROGRESS_SNAPSHOT_SCHEMA,
	type ProgressSnapshotAttention,
	type ProgressSnapshotStory,
	type ProgressSnapshotTodo,
	type ProgressSnapshotWorkflow,
	type ProjectProgressSnapshot,
} from "../progress/progress-contract";
export type {
	AgentSessionLifecycleState,
	AutoSessionTitleResult,
	QueuedInputAdmission,
	QueuedInputDelivery,
	QueuedInputExecution,
	QueuedInputQueuePolicy,
	QueuedInputRemovalReason,
	QueuedInputSubmission,
	QueuedInputTerminal,
	SendUserMessageOptions,
	SessionAgentModelRole,
	TrackedSendUserMessageOptions,
} from "../session/agent-session";
// Continue here (design §12, §13 L1): take over a session a broker-launched host holds, between turns.
export {
	type ResolvedSessionOwnership,
	resolveSessionOwnership,
	type SessionOwnershipDecision,
} from "../session/internal/session-claim-set";
export { findSessionOwnershipError, isTranscriptBusy } from "../session/passing-refusal";
export {
	checkSessionHandover,
	handOverSession,
	SESSION_HANDOVER_BUSY_MESSAGE,
	type SessionHandoverCheck,
	type SessionHandoverOutcome,
	type SessionHandoverTarget,
	type SessionHandoverWaitOptions,
} from "../session/session-handover";
export { type ForkPublication, getSessionMessageEntryId } from "../session/session-manager";
// Session ownership (design §2.6, §3.3): who holds a session for writing, and the refusal enforce raises.
export {
	probeSessionOwners,
	SessionHeldError,
	type SessionOwnerBaseSurface,
	type SessionOwnerClaim,
	type SessionOwnerHolder,
	type SessionOwnerProbe,
	type SessionOwnerSurface,
	SessionOwnershipError,
	type SessionOwnerUnknownReason,
	sessionOwnerHolderPhrase,
	/**
	 * Where an embedding shows the once-per-process notice that claims could not lock (design §2.7).
	 * Best-effort and non-blocking: a synchronous exception or a returned promise rejection is neither
	 * propagated nor logged, and existing `void` callbacks keep working.
	 */
	setSessionOwnershipNoticeSink,
} from "../session/session-ownership";
export { SessionDeleteVerificationError } from "../session/session-storage";
export { ACP_BUILTIN_SLASH_COMMANDS, executeAcpBuiltinSlashCommand } from "../slash-commands/acp-builtins";
export type { SlashCommandResult, SlashCommandRuntime } from "../slash-commands/types";
export { type AudioFileReference, createAudioReference } from "../utils/audio";
export { createVideoReference } from "../utils/video";
export * from "./activity-controls";

export * from "./authorization-controls";
export { brokerSupportsOwnerSessionClose, setBrokerLaunchEnvironment } from "./broker/ensure";
export * as btw from "./btw";
export * as bus from "./bus";
export * from "./composer-observation";
export * from "./diagnostics/observe-broker";
export * from "./diff-observation";
export * from "./embedded-session";
export * from "./embedding";
export * from "./extension-interaction";
export * as host from "./host";
export type {
	ExternalPermissionChannelInput,
	ExternalPermissionRequest,
	ExternalPermissionResponseInput,
} from "./host/external-permissions";
export { sdkEndpointAttachedClients } from "./host/websocket-transport";
export * from "./host-utilities";
export * from "./image-input";
export * from "./job-observation";
export * as lifecycle from "./lifecycle";
export * as mcp from "./mcp";
export * from "./model-selector-preflight";
export type {
	Q10CurrentThinkingLevel,
	Q10Model,
	Q10SettableThinkingLevel,
	Q10ThinkingCapabilities,
	Q10ThinkingEffort,
	Q10ThinkingMode,
} from "./models";
export { canDisableModelThinking as modelSupportsThinkingOff } from "./models";
export * from "./notification-setup";
export * from "./notification-setup-contract";
export * from "./operator-controls";
export * from "./portable-worktree";
export * from "./preference-controls";
export * from "./project-inventory";
export * from "./prompt-status";
export * from "./protocol/client-control-contracts";
export * from "./provider-setup-controls";

export type { ActiveProviderConnectionKind, ActiveProviderDescriptor } from "./providers";
export * from "./revision-controls";
export * as router from "./router";
export * from "./routing-settings";
export * from "./session";
export * from "./session-directory";
export { safeManagedCandidateSessionId } from "./session-readonly/scope";
export * from "./settings-catalog";
export * from "./side-conversation";
export * from "./subsession-service";
export * from "./transcript-delete";
export * from "./turn-result";
export * from "./workflow-gates";
