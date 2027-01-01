import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as util from "node:util";
import {
	Agent,
	type AgentEvent,
	type AgentMessage,
	type AgentTelemetryConfig,
	type AgentTool,
	type AppendOnlyContextManager,
	INTENT_FIELD,
	type IntentFieldModel,
	isIntentFieldDisabled,
	supportsIntentField,
	ThinkingLevel,
} from "@gajae-code/agent-core";
import type { CursorExecHandlers as ICursorExecHandlers } from "@gajae-code/ai/core";
import {
	type Api,
	type AssistantMessage,
	type AttemptScopeRef,
	type AuthCredentialSelector,
	type CredentialDisabledEvent,
	codexToolWireName,
	DEFAULT_MODEL_PER_PROVIDER,
	isImageOnlyModel,
	type KnownProvider,
	type Message,
	type Model,
	modelSupportsVideoAttachments,
	type ProviderSessionState,
	type ResolvedApiKey,
	resolveOAuthStorageProvider,
	type SimpleStreamOptions,
	streamSimple,
	type ToolResultMessage,
	type VideoReferenceContent,
} from "@gajae-code/ai/core";
import { submittedVideoIds } from "@gajae-code/ai/utils/openai-responses-video";
import { SampledVideoReplayWindow } from "@gajae-code/ai/utils/sampled-video";
import { registerFinalizedModelClone } from "@gajae-code/ai/utils/trusted-model-clone";
import type { Component } from "@gajae-code/tui";
import {
	$flag,
	getAgentDbPath,
	getAgentDir,
	getAgentProfileAuthority,
	getProjectDir,
	logger,
	normalizePathForComparison,
	postmortem,
	prompt,
	Snowflake,
	safeErrorDescription,
	sanitizeDisplayLine,
	setProjectDir,
} from "@gajae-code/utils";
import {
	createAppendOnlyContextManager,
	providerSupportsAppendOnlyAuto,
	resolveAppendOnlyMode,
} from "../append-only-mode";
import {
	type AsyncJob,
	AsyncJobManager,
	attachTaskOwnerTranscript,
	isBackgroundJobSupportEnabled,
	jobElapsedMs,
} from "../async";
import { asyncJobEndpointId as deriveAsyncJobEndpointId } from "../async/endpoint-id";
import { prepareAsyncDeliveryText } from "../async/result-formatting";
import { resolveBrowserBackend } from "../browser-backend";
import { loadCapability, reset as resetCapabilities } from "../capability";
import { type Rule, ruleCapability, setActiveRules } from "../capability/rule";
import type { SourceMeta } from "../capability/types";
import { AUTOROUTING_INACTIVE_WARNING } from "../config/autorouting-contract";
import { FileLockAcquireError, isPersistentLockFailure, withFileLock } from "../config/file-lock";
import { providerConfigGeneration, providerReloadPending } from "../config/internal/provider-commit";
import { isAuthenticatedOrKeyless } from "../config/model-auth";
import {
	isSessionCredentialPinBlocking,
	ModelProfileCredentialError,
	resolveMissingSessionModelRecovery,
} from "../config/model-profile-activation";
import { resolveModelProfileName } from "../config/model-profile-contract";
import {
	modelProfileMaterializationTranscriptIdentity,
	withMaterializationEvidence,
} from "../config/model-profile-materialization-evidence";
import {
	isCurrentInterruptedModelProfileMaterialization,
	isInterruptedModelProfileMaterialization,
	type ModelProfileOwnershipMarker,
	readDurableModelProfileMaterializationReceipt,
	readDurableModelProfileOwnership,
} from "../config/model-profile-ownership";
import { resolveProfileBindings } from "../config/model-profiles";
import { kNoAuth, ModelRegistry } from "../config/model-registry";
import {
	type ChainResolutionRegistry,
	formatModelString,
	isModelAllowedByEnabledPatternsSync,
	type ModelMatchPreferences,
	parseModelPattern,
	parseModelString,
	refreshMissingQualifiedModelProviders,
	resolveAllowedModels,
	resolveModelChainWithAuth,
	resolveModelRoleValue,
	resolveStartupModelRefreshSelectors,
	type ScopedModelSelection,
} from "../config/model-resolver";
import { type ModelSelectorValue, normalizeModelSelectorValue } from "../config/model-selector-value";
import { loadPromptTemplates as loadPromptTemplatesInternal, type PromptTemplate } from "../config/prompt-templates";
import { Settings, type SkillsSettings } from "../config/settings";
import { resolveEagerTaskDelegation } from "../config/task-delegation";
import type { CursorExecHandlers } from "../cursor";
import { disposeKernelSessionsByOwnerIfLoaded, disposeVmContextsByOwnerIfLoaded } from "../eval/owner-cleanup";
import type { MasterModeContext } from "../master-mode/context";
import { describeFoldReceipt } from "../session/fold-coordinator";
import type { BashRestrictionProfile } from "../tools/bash-allowed-prefixes";
import type { ConfineNetworkMode } from "../tools/confine-sandbox";
import { createHostedChildCredentialBoundary } from "../tools/credential-boundary";
import { confinedStoragePlacementRefusal, WorkspaceConfinement } from "../tools/workspace-confine";
import { escapeXmlAttribute } from "../utils/xml-escape";
import "../discovery";
import { resolveGlobalUserSkillLinkTrust } from "../config/skill-settings-defaults";
import { getEmbeddedDefaultGjcSkills } from "../defaults/gjc-defaults";
import { BUNDLED_GROK_BUILD_EXTENSION_ID, getBundledGrokBuildExtensionFactory } from "../defaults/gjc-grok-cli";
import { initializeWithSettings, releaseSettingsScope } from "../discovery";
import { clearPluginRootsAndCaches, resolveActiveProjectRegistryPath } from "../discovery/helpers";
import { TtsrManager } from "../export/ttsr";
import type { CustomCommandsLoadResult, LoadedCustomCommand } from "../extensibility/custom-commands";
import {
	CUSTOM_TOOL_SOURCE,
	type CustomTool,
	type CustomToolContext,
	type CustomToolSessionEvent,
} from "../extensibility/custom-tools/types";
import { CustomToolAdapter } from "../extensibility/custom-tools/wrapper";
import {
	createCustomToolSettings,
	discoverAndLoadExtensions,
	type ExtensionContext,
	type ExtensionEvent,
	type ExtensionFactory,
	ExtensionRunner,
	ExtensionToolWrapper,
	type ExtensionUIContext,
	type FunctionHook,
	type FunctionHookEventType,
	type FunctionHookResult,
	type LoadExtensionsResult,
	loadExtensionFromFactory,
	loadExtensions,
	type ToolDefinition,
	wrapRegisteredTools,
} from "../extensibility/extensions";
import { ExtensionRuntime } from "../extensibility/extensions/loader";
import { type ConstrainedPluginHook, loadConstrainedPluginHooks } from "../extensibility/gjc-plugins/constrained-hooks";
import { resolveCurrentPhaseForParent } from "../extensibility/gjc-plugins/injection";
import { currentActivationFingerprint } from "../extensibility/gjc-plugins/lifecycle";
import { projectPluginsDisabled } from "../extensibility/gjc-plugins/registry";
import {
	buildPluginMcpConfigs,
	type GjcPluginMcpServerProvenance,
	getGjcPluginToolDeclarations,
	loadAlwaysOnPluginTools,
	renderAlwaysOnSystemAppendices,
	safePluginMcpDiagnostic,
} from "../extensibility/gjc-plugins/runtime-adapters";
import {
	GjcRuntimeFindingAccumulator,
	type GjcRuntimeSnapshotProvider,
	GjcRuntimeSnapshotStore,
	gjcActivationGenerationFor,
} from "../extensibility/gjc-plugins/runtime-quarantine";
import { loadActiveSubskillTools } from "../extensibility/gjc-plugins/tools";
import { discoverAndLoadHookExtensions } from "../extensibility/hooks/loader";
import { loadSkills, type Skill, type SkillWarning, setActiveSkills } from "../extensibility/skills";
import type { FileSlashCommand } from "../extensibility/slash-commands";
import { resolvePath } from "../extensibility/utils";
import { auditSdkHosts } from "../fresh-audit/seed-transition";
import { createGillFirstRequestPreviewContributor } from "../gill/first-request";
import { registerHumanGoalStopAbortHost } from "../gjc-runtime/ultragoal-human-stop-service";
import type { HindsightSessionState } from "../hindsight/state";
import { normalizePluginHook } from "../hooks/normalize";
import { initializeLocalRoot, LocalProtocolHandler, type LocalProtocolOptions } from "../internal-urls";
import type { LspStartupServerInfo } from "../lsp";
import { shutdownAll as shutdownAllLspClients } from "../lsp/client";
import {
	createMasterPeerSnapshotContributor,
	createOwnerEndpointGenerationTracker,
	MASTER_PEER_SNAPSHOT_CUSTOM_TYPE,
} from "../master-mode/first-request";
import btwUserPrompt from "../prompts/system/btw-user.md" with { type: "text" };
import masterModeTemplate from "../prompts/system/master-mode.md" with { type: "text" };
import asyncResultTemplate from "../prompts/tools/async-result.md" with { type: "text" };
import type { AgentRegistry } from "../registry/agent-registry";
import { createLazyService } from "../runtime/lazy-service";
import {
	createOptionalRuntimeServices,
	type OptionalRuntimeServicesOverrides,
} from "../runtime/optional-runtime-services";
import {
	computeMCPImplementationIdentity,
	DeferredMCPTool,
	isMCPStartupTimeoutError,
	loadAllMCPConfigs,
	MCPManager,
	type MCPToolCache,
	resolveMCPToolCache,
	resolveMCPToolImplementationIdentity,
} from "../runtime-mcp";
import { createMCPFormInputHandler } from "../runtime-mcp/elicitation";
import { type MCPLoadResult, omitUnapprovedProjectStdio } from "../runtime-mcp/manager";
import { omitPluginMcpNameShadows, retainPluginMcpMandatoryNames } from "../runtime-mcp/plugin-mcp-name-filter";
import { isIssuedSessionMcpControlGrant, type SessionMcpControlGrant } from "../runtime-mcp/session-controls-grant";
import { resolveNativeProjectMcpAutoload } from "../runtime-mcp/startup-policy";
import type { MCPServerConfig } from "../runtime-mcp/types";
import {
	getNotificationConfig,
	isGenericNotificationHostEligible,
	type NotificationConfig,
	SPAWN_PROVENANCE_ENV,
	shouldRegisterGenericNotificationsExtension,
} from "../sdk/bus/config";
import { createReconciliationStore, type ReconciliationStore } from "../sdk/bus/reconciliation-store";
import { NotificationSessionController } from "../sdk/bus/session-control";
import { shouldHostSdk } from "../sdk/host";
import { markAutoroutingInactive } from "../sdk/host/internal-autorouting-state";
import {
	createSdkSessionRuntimeExtension,
	registerParentHostCleanup,
	registerSdkOnlyNotificationCommand,
} from "../sdk/host/session-runtime";
import { createSdkWebSocketTransport } from "../sdk/host/websocket-transport";
import type { SecretObfuscator } from "../secrets";
import { reconcileFallbackCredentialPins } from "../session/account-inventory";
import { withAcpWorkspace } from "../session/acp-workspace";
import {
	AgentSession,
	captureMonitorNotificationDestination,
	type ForkContextSeed,
	isSessionDisposalIncompleteError,
	postToolSessionCleanupCapability,
	type SessionMcpControlPort,
	type SessionMcpDeclaredServer,
	sendMonitorNotification,
} from "../session/agent-session";
import type { AuthStorage } from "../session/auth-storage";
import {
	attachStartupCleanupDiagnostic,
	discoverAuthStorage,
	sanitizeProviderForLog,
} from "../session/discover-auth-storage";
import { sessionClaimSetOf } from "../session/internal/session-claim-set";
import { type CustomMessage, convertToLlm, wrapUntrustedContent } from "../session/messages";
import {
	isInteractiveParent,
	primaryControlSurfaceFor,
	trustedParentSurfaceFor,
} from "../session/primary-control-surface";
import {
	captureProviderSendCredentialSnapshot,
	composeProviderDispatchCallbacks,
	createProviderSendFreshness,
	type ProviderSendCredentialSnapshot,
} from "../session/provider-send-freshness";
import { assertConfinementSupported } from "../session/session-confinement";
import {
	createReadonlySessionManager,
	hasEffectiveThinkingLevelChange,
	SessionManager,
	sessionArtifactCapability,
} from "../session/session-manager";
import { type SessionOwnerSurface, sessionOwnerSurface } from "../session/session-ownership";
import { sessionOwnershipModeFor } from "../session/session-ownership-mode";
import {
	parseBrokerCredentialStoreIdentity,
	parseCredentialStoreIdentity,
	parsePersistedCredentialSelector,
	resolveStartupAuthConfig,
	type StartupAuthConfigSnapshot,
} from "../session/startup-auth-config";
import {
	classifyOwnedEnvelope,
	isOwnedCompletionEnvelopeAllowed,
	lookupOwnedRegistration,
	type OwnedCompletionEnvelope,
	retireOwnedRegistrationsForEndpoint,
	unregisterOwnedRegistration,
} from "../session/terminal-abort";
import { formatNoModelsAvailableFallback } from "../setup/model-onboarding-guidance";
import { getSkillFilesystemIdentity } from "../skill-state/canonical-skills";
import {
	type BuildSystemPromptResult,
	buildSystemPrompt as buildSystemPromptInternal,
	buildSystemPromptToolMetadata,
	loadProjectContextFiles as loadContextFilesInternal,
	loadProjectContextFilesResult as loadContextFilesResultInternal,
} from "../system-prompt";
import { AgentOutputManager } from "../task/output-manager";
import { SessionTaskPool } from "../task/task-pool";
import {
	getModelDefaultThinkingLevel,
	parseThinkingLevel,
	resolveThinkingLevelForModel,
	toReasoningEffort,
} from "../thinking";
import {
	isMCPBridgeTool,
	isMCPToolName,
	selectRestorableDiscoveredBuiltinToolNames,
} from "../tool-discovery/tool-index";
import {
	type AutomationToolName,
	type AutomationTools,
	BUILTIN_TOOL_DESCRIPTORS,
	BUILTIN_TOOLS,
	computeEssentialBuiltinNames,
	createTools,
	HIDDEN_TOOLS,
	hasMcpCatalogSource,
	LazyAgentTool,
	resolveEffectiveDiscoveryMode,
	type Tool,
	type ToolSession,
} from "../tools";
import { ToolContextStore } from "../tools/context";
import { wrapToolWithMetaNotice } from "../tools/output-meta";
import { guardToolForUltragoalAsk } from "../tools/ultragoal-ask-guard";
import { EventBus } from "../utils/event-bus";
import { buildNamedToolChoice, buildNamedToolChoiceResult } from "../utils/tool-choice";
import { attachedVideos } from "../utils/video";
import type { WorkspaceTree } from "../workspace-tree";
import { type AgentRegistration, beginAgentRegistration } from "./agent-registration";
import { createParentCapabilityGrant, type ParentCapabilityGrant } from "./broker/parent-capability";
import { spawnSubstrateAvailability } from "./broker/spawn-substrate";
import {
	credentialStoreFingerprint,
	hostedChildToolAllowlist,
	INHERITED_CONTEXT_DENIED_TOOLS,
	type InheritedContextGate,
	type InheritedRuntimeAuth,
	inheritedContextProcessExecution,
	sealRuntimeAuth,
} from "./inherited-context";
import { JobObservation, JobObservationError } from "./job-observation";
import { createSessionLifecycleService } from "./lifecycle/client";
import { getSecureLocalAuthority } from "./secure-local-authority";
import {
	isStableSessionApiKeyCredentialType,
	lookupSessionApiKey,
	resolveLiveSessionApiKeyModel,
} from "./session-api-key";
import { bindSessionClientControlResources } from "./session-client-controls";
import {
	attachLifecycleStartupCapability,
	lifecycleMcpStartupTimeoutOption,
	lifecycleStartupCapabilityOption,
	type SdkStartupCapability,
} from "./startup-capability";
import { bindSessionSubsessions, sessionSubsessions } from "./subsession-bootstrap";
import type { SpawnRelationV1 } from "./subsession-relation";

export type { AutomationToolName, AutomationTools } from "../tools";

const MAX_STARTUP_CREDENTIAL_DISABLED_EVENT_BUFFER = 32;
const startupCredentialDisabledEventsByAuthStorage = new WeakMap<AuthStorage, CredentialDisabledEvent[]>();
const asyncJobManagerPredecessors = new WeakMap<AsyncJobManager, readonly WeakRef<AsyncJobManager>[]>();

function recordLiveAsyncJobManagerPredecessors(manager: AsyncJobManager, prior: AsyncJobManager): void {
	const livePredecessors: AsyncJobManager[] = [];
	if (prior.isLive()) livePredecessors.push(prior);
	for (const ref of asyncJobManagerPredecessors.get(prior) ?? []) {
		const candidate = ref.deref();
		if (candidate?.isLive()) livePredecessors.push(candidate);
	}
	if (livePredecessors.length > 0)
		asyncJobManagerPredecessors.set(
			manager,
			livePredecessors.map(candidate => new WeakRef(candidate)),
		);
}

function resolveLiveAsyncJobManager(candidate: AsyncJobManager | undefined): AsyncJobManager | undefined {
	if (candidate === undefined) return undefined;
	if (candidate.isLive()) return candidate;
	for (const ref of asyncJobManagerPredecessors.get(candidate) ?? []) {
		const predecessor = ref.deref();
		if (predecessor?.isLive()) return predecessor;
	}
	return undefined;
}

type AsyncResultEntry = {
	jobId: string;
	generation: string;
	result: string;
	/** The queue may be held across a fork after storage succeeded. */
	preview?: string;
	job: AsyncJob | undefined;
	durationMs: number | undefined;
	/** Exact owned-completion origin when the job is registered left-running work of a terminal turn. */
	ownedCompletion?: OwnedCompletionEnvelope;
	/** The result carries a fold receipt for the wake turn that completes the folded task. */
	foldReceipt?: boolean;
};

type AsyncResultJobDetails = {
	jobId: string;
	type?: "bash" | "task";
	label?: string;
	durationMs?: number;
};

type AsyncResultDetails = {
	jobs: AsyncResultJobDetails[];
	/** Private origin envelope(s); absent = ordinary delivery. Never a public field. */
	ownedCompletions?: OwnedCompletionEnvelope[];
};

type McpNotificationEntry = {
	serverName: string;
	uri: string;
};

/** Capture the cursor edit grant before the model-facing edit entry is removed. */
export function captureCursorEditTool<T>(
	toolRegistry: ReadonlyMap<string, unknown>,
	createReplaceTool: () => T,
): T | undefined {
	return toolRegistry.has("edit") ? createReplaceTool() : undefined;
}

export function buildAsyncResultBatchMessage(entries: AsyncResultEntry[]): CustomMessage<AsyncResultDetails> | null {
	if (entries.length === 0) return null;
	// Partition denied owned-completion entries out ENTIRELY before batch
	// construction (AC 36 zero final calls from stopped work): a denied entry —
	// owned scope, forged tuple, or vanished scope — must never reach
	// followUp/prompt, even inside a mixed batch. Allowed owned-completion and
	// ordinary entries are delivered normally.
	const survivors = entries.filter(
		entry => entry.ownedCompletion === undefined || isOwnedCompletionEnvelopeAllowed(entry.ownedCompletion),
	);
	// Denied entries never reach followUp/prompt (AC 36), so no later
	// settlement boundary sees them — retire their terminal tuples HERE,
	// otherwise an owned_unsettled abort's later completion keeps occupying
	// the global registration and retained-policy capacities (review P2).
	const denied = entries.filter(
		(entry): entry is AsyncResultEntry & { ownedCompletion: OwnedCompletionEnvelope } =>
			entry.ownedCompletion !== undefined && !isOwnedCompletionEnvelopeAllowed(entry.ownedCompletion),
	);
	if (denied.length > 0) {
		// Resolve the manager from the registration's OWN endpoint: the
		// process-global instance is the last-created session, so when B's
		// manager is global with the same local job id still running, the
		// terminality check would observe B's running job and refuse to
		// unregister A's already-terminal tuple (review thread P2).
		const manager =
			AsyncJobManager.forEndpoint(denied[0]?.ownedCompletion.registration.endpointId) ?? AsyncJobManager.instance();
		for (const entry of denied) {
			const registration = entry.ownedCompletion.registration;
			const job = manager?.getJob(registration.jobId);
			const status = job?.generation === registration.jobGeneration ? job?.status : undefined;
			if (job === undefined || status === "completed" || status === "cancelled" || status === "failed") {
				unregisterOwnedRegistration(registration);
			}
		}
	}
	if (survivors.length === 0) return null;
	const jobs = survivors.map(entry => ({
		jobId: entry.jobId,
		result: entry.result,
		type: entry.job?.type,
		label: entry.job?.label,
		durationMs: entry.durationMs,
	}));
	const ownedCompletions = survivors
		.filter(
			(entry): entry is AsyncResultEntry & { ownedCompletion: OwnedCompletionEnvelope } =>
				entry.ownedCompletion !== undefined,
		)
		.map(entry => entry.ownedCompletion);
	const details: AsyncResultDetails = {
		jobs: jobs.map(job => ({
			jobId: job.jobId,
			type: job.type,
			label: job.label,
			durationMs: job.durationMs,
		})),
		// Private origin envelope for the AgentSession injector; absent for
		// ordinary deliveries. Only ALLOWED owned-completion entries survive
		// partitioning, so the injector never sees a denied envelope here.
		...(ownedCompletions.length > 0 ? { ownedCompletions } : {}),
	};
	return {
		role: "custom",
		customType: "async-result",
		content: prompt.render(asyncResultTemplate, {
			multiple: jobs.length > 1,
			jobs: jobs.map(job => ({
				...job,
				jobId: escapeXmlAttribute(job.jobId),
				label: job.label === undefined ? undefined : escapeXmlAttribute(job.label),
				result: escapeXmlAttribute(job.result),
			})),
		}),
		display: true,
		attribution: "agent",
		details,
		timestamp: Date.now(),
	};
}

/**
 * Reconcile a resumed transcript that ends on an unpaired tool call.
 *
 * When a subagent finishes by calling `yield` (or any turn is torn down right
 * after a tool executes), the terminating abort can land before the tool
 * result is persisted, leaving the saved session ending on an assistant
 * `toolCall` with no matching `toolResult`. Replaying that history verbatim on
 * resume produces an invalid provider request (a tool_use not followed by a
 * tool_result) and the resumed turn fails immediately. Synthesize a placeholder
 * result for any such trailing unpaired tool call so a resumed session always
 * starts from a valid, paired history. No-op for well-formed transcripts.
 */
/** Whether the cached SDK-only reconciliation store still matches the current
 *  session identity. session_switch/session_branch can move to a DIFFERENT
 *  transcript that retains the same copied session id, so the cache is keyed
 *  by BOTH the session id and the session-file path (including a null-to-file
 *  transition); a mismatch means the store must be recreated or the successor
 *  reads/writes the predecessor's reconciliation file (review thread P2). */
export function sdkOnlyStoreMatches(
	cached: { sessionId: string; sessionFile: string | undefined } | undefined,
	sessionId: string,
	sessionFile: string | undefined,
): boolean {
	return cached !== undefined && cached.sessionId === sessionId && cached.sessionFile === sessionFile;
}

export function reconcileTrailingToolCalls(messages: AgentMessage[]): AgentMessage[] {
	let lastAssistantIdx = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === "assistant") {
			lastAssistantIdx = i;
			break;
		}
	}
	if (lastAssistantIdx === -1) return messages;
	const lastAssistant = messages[lastAssistantIdx] as AssistantMessage;
	const toolCalls = lastAssistant.content.filter(
		(part): part is Extract<AssistantMessage["content"][number], { type: "toolCall" }> => part.type === "toolCall",
	);
	if (toolCalls.length === 0) return messages;
	const satisfied = new Set<string>();
	for (let i = lastAssistantIdx + 1; i < messages.length; i++) {
		const message = messages[i];
		if (message.role === "toolResult") satisfied.add(message.toolCallId);
	}
	const missing = toolCalls.filter(toolCall => !satisfied.has(toolCall.id));
	if (missing.length === 0) return messages;
	const now = Date.now();
	const synthesized: ToolResultMessage[] = missing.map(toolCall => ({
		role: "toolResult",
		toolCallId: toolCall.id,
		toolName: toolCall.name,
		content: [
			{
				type: "text",
				text: "Tool result was not persisted before the previous turn ended; synthesized on resume to keep tool_use/tool_result pairing valid.",
			},
		],
		details: {},
		isError: false,
		timestamp: now,
	}));
	return [...messages, ...synthesized];
}

function buildMcpNotificationBatchMessage(entries: McpNotificationEntry[]): AgentMessage | null {
	const resources: McpNotificationEntry[] = [];
	const seen = new Set<string>();
	for (const entry of entries) {
		const key = `${entry.serverName}\0${entry.uri}`;
		if (seen.has(key)) continue;
		seen.add(key);
		resources.push(entry);
	}
	if (resources.length === 0) return null;
	const lines = [`[MCP notification] ${resources.length} resource(s) updated:`];
	for (const resource of resources) {
		lines.push(`- server="${resource.serverName}" uri=${resource.uri}`);
	}
	lines.push('Use read(path="mcp://<uri>") to inspect if relevant.');
	// Frame after the lines are joined. This builder does not truncate; the
	// fence is the last step before the text becomes the user turn.
	const text = wrapUntrustedContent(lines.join("\n"));
	return {
		role: "user",
		content: [{ type: "text", text }],
		attribution: "agent",
		timestamp: Date.now(),
	};
}

function sanitizeRosterLabel(value: string): string {
	const normalized = value
		.replace(/[\p{Cc}]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
	return normalized.length > 48 ? `${normalized.slice(0, 47)}…` : normalized;
}

function humanizeAgentTaskId(id: string): string {
	return id
		.replace(/([a-z\d])([A-Z])/g, "$1 $2")
		.replace(/[-_]+/g, " ")
		.trim();
}

function resolveAgentRosterLabel(label: string | undefined, agentId: string, displayName: string): string {
	return (
		sanitizeRosterLabel(label ?? "") ||
		sanitizeRosterLabel(humanizeAgentTaskId(agentId)) ||
		sanitizeRosterLabel(displayName)
	);
}
/**
 * Wrap a per-call Cursor search tool with the same output-meta postprocessor
 * used for registered tools, preserving its per-call SearchTool options.
 */
export function wrapCursorPerCallSearchTool(search: AgentTool, extensionRunner?: ExtensionRunner): AgentTool {
	const wrapped = wrapToolWithMetaNotice(search);
	return extensionRunner
		? (new ExtensionToolWrapper(wrapped as unknown as AgentTool, extensionRunner) as AgentTool)
		: (wrapped as unknown as AgentTool);
}

// Types
export interface CreateAgentSessionOptions {
	/** Trusted per-invocation consent for saved children of an in-memory parent. Default: false.
	 * Internal until hosted children are usable; never inherited from settings or child payloads. */
	allowPersistedChildren?: boolean;
	/** @internal Broker-owned child gate, constructed before SDK host registration. */
	inheritedContext?: InheritedContextGate;
	/** Broker-owned temporary session; retained on runtime registration. */
	ephemeral?: boolean;
	/** @internal Durable hosted-child provenance written into a fresh session header. */
	spawnProvenance?: SpawnRelationV1;
	/** Working directory for project-local discovery. Default: getProjectDir() */
	cwd?: string;
	/** Global config directory. Default: ~/.gjc/agent */
	agentDir?: string;
	/** Resolver-owned classification for `agentDir`; required when authority must survive HOME/config refreshes. */
	profileAuthority?: "default" | "custom";
	/** Spawns to allow. Default: "*" */
	spawns?: string;

	/** Auth storage for credentials. Default: discoverAuthStorage(agentDir) */
	authStorage?: AuthStorage;
	/** Model registry. Default: discoverModels(authStorage, agentDir) */
	modelRegistry?: ModelRegistry;
	/**
	 * Allow a caller-owned registry to discover missing provider-qualified saved models on resume.
	 * Uses the session's credential scope after pin replay. Does not transfer registry ownership
	 * or enable general background refresh. Omit for shared registries that must not be mutated;
	 * pending commit reloads are still awaited and failed reloads rejected without taking a restore
	 * reservation or mutating the registry.
	 */
	refreshSavedModelProviders?: boolean;
	/** @internal Embedded workspace selectors requiring a bound session pin before discovery. */
	embeddedModelSelectors?: string[];
	/** @internal Allows the first-party CLI root to mutate its own registry and observe an admission attempt. */
	modelRegistryStartupMutation?: { owner: "cli-root"; onAttempt(): void };

	/** Model to use. Default: from settings, else first available */
	model?: Model;
	/** @internal Require this exact provider/model for maintenance calls. */
	requiredMaintenanceModel?: string;
	/** Raw model pattern string (e.g. from --model CLI flag) to resolve after extensions load.
	 * Used when model lookup is deferred because extension-provided models aren't registered yet. */
	modelPattern?: string;
	/** Active profile inherited by a nested SDK/subagent session. */
	activeModelProfile?: string;
	/** Model profile ownership marker for propagating parent profile ownership to subagent sessions. */
	modelProfileOwnershipMarker?: ModelProfileOwnershipMarker;
	/** Thinking selector. Default: from settings, else unset */
	thinkingLevel?: ThinkingLevel;
	/** Runtime substitution metadata for the initial model_change session event. */
	modelSubstitution?: { requestedModel: Model; reason: string };
	/** Models available for cycling (Alt+N in interactive mode) */
	scopedModels?: ScopedModelSelection[];

	/** System prompt blocks. Array replaces default, function receives default blocks and returns final blocks. */
	systemPrompt?: string[] | ((defaultPrompt: string[]) => string[]);
	/** Optional provider-facing session identifier for prompt caches and sticky auth selection.
	 * Keeps persisted session files isolated while reusing provider-side caches. */
	providerSessionId?: string;
	/** Optional credential-selection session identity, distinct from provider transport/cache identity. */
	credentialSessionId?: string;
	/** Runtime credential selector for multi-account auth pools. */
	credentialSelector?: { provider?: string; selector: AuthCredentialSelector; raw: string };
	/** Soft runtime credential preference; quota/rate-limit failures may rotate away from it. */
	preferredCredentialSelector?: { provider?: string; selector: AuthCredentialSelector; raw: string };
	/** Durable global pin intent loaded from startup-auth config; session bootstrap resolves it without mutating shared storage. */
	startupAuthConfig?: StartupAuthConfigSnapshot;

	/** Custom tools to register (in addition to built-in tools). Accepts both CustomTool and ToolDefinition. */
	customTools?: (CustomTool | ToolDefinition)[];
	/**
	 * Host-owned implementations for the built-in `browser` and `computer`
	 * surfaces. These are materialized as built-ins, retain built-in provenance
	 * and activation behavior, and receive cancellation through AgentTool's
	 * AbortSignal. A matching custom or extension tool is rejected.
	 */
	automationTools?: AutomationTools;
	/** Explicit parent/phase used to load active GJC sub-skill tools for this session. */
	gjcSubskillToolContext?: { parent: string; phase: string; sessionId?: string; cwd?: string };
	/** Inline extensions (merged with discovery). */
	extensions?: ExtensionFactory[];
	/** Additional extension paths to load (merged with discovery). */
	additionalExtensionPaths?: string[];
	/** Explicit hook module paths to load in addition to native discovery. */
	hookPaths?: string[];
	/** Disable extension discovery (explicit paths still load). */
	disableExtensionDiscovery?: boolean;
	/** Skip SDK-bundled extension factories for a host that only manages settings and catalogs. */
	disableBundledExtensions?: boolean;
	/** Use only the supplied system prompt and literal turns, without discovered prompt context. Internal audit session mode. */
	trustedPromptOnly?: boolean;
	/**
	 * Load always-on GJC plugin bundle surfaces (tools, constrained hooks, and
	 * system appendices) for this session. Default: true
	 */
	loadGjcPlugins?: boolean;
	/**
	 * Pre-loaded extensions (skips file discovery). A COMPLETE result is required:
	 * the session reuses its live `runtime`, so a partial result dereferences a
	 * missing runtime instead of degrading.
	 * @internal Used by CLI when extensions are loaded early to parse custom flags.
	 */
	preloadedExtensions?: LoadExtensionsResult;

	/** Shared event bus for tool/extension communication. Default: creates new bus. */
	eventBus?: EventBus;

	/** Skills. Default: bundled GJC defaults, plus filesystem skills when enabled */
	skills?: Skill[];
	/** Rules. Default: discovered from multiple locations */
	rules?: Rule[];
	/** Context files (AGENTS.md content). Default: discovered walking up from cwd */
	contextFiles?: Array<{ path: string; content: string }>;
	/** Pre-built workspace tree (skips re-scanning; passed by parents to subagents). */
	workspaceTree?: WorkspaceTree;
	/** Prompt templates. Default: discovered from cwd/.gjc/prompts/ + agentDir/prompts/ */
	promptTemplates?: PromptTemplate[];
	/** File-based slash commands. Default: discovered from commands/ directories */
	slashCommands?: FileSlashCommand[];

	/** @deprecated MCP runtime discovery is quarantined and ignored. */
	enableMCP?: boolean;
	/** Existing MCP manager to reuse (skips discovery, propagates to toolSession).
	 * Mutually exclusive with mcpConfigPath. */
	mcpManager?: MCPManager;
	/** Load MCP tools for a top-level session only from this caller-owned absolute config file path.
	 * Mutually exclusive with mcpManager. */
	mcpConfigPath?: string;
	/** Lifecycle host wrote this exact file. Caller-selected `--mcp-config` omits it. @internal */
	lifecycleMcpOrigin?: boolean;
	/**
	 * Whether conventional MCP autoload is enabled for a top-level standalone
	 * session (default: true). When false, native user `~/.gjc/agent/mcp.json`
	 * and project `.gjc/mcp.json` registrations are not discovered or connected
	 * at startup or after a `move_session` rescope. Plugin-bundle MCPs and `mcpConfigPath` exact-file sessions
	 * are unaffected. CLI: `--no-mcp`. With no `mcpConfigPath` and no supplied or
	 * inherited manager either, MCP-only tool discovery is turned off because no
	 * catalog can reach the session. A task child receives its parent's value.
	 */
	enableMcpAutoload?: boolean;
	/** Require global opt-in for project MCP. Without it, supplied managers must enforce excludeProjectScope. */
	requireProjectMcpOptIn?: boolean;
	/**
	 * Defer connecting an exact MCP config until the interactive UI is ready.
	 * @internal CLI-only startup optimization; SDK callers retain synchronous loading by default.
	 */
	deferMcpConfigStartup?: boolean;
	/**
	 * @internal Session-local MCP controls for the root interactive CLI session.
	 * Only a token minted by the CLI entry point is honored; any other value is ignored.
	 */
	sessionMcpControlGrant?: SessionMcpControlGrant;
	/** Process-local master authority. Never persist or pass to lifecycle children. */
	masterModeContext?: MasterModeContext;
	/**
	 * Defer memory backend startup until the caller has applied startup model profiles.
	 * @internal CLI-only ordering guard; SDK callers retain immediate startup by default.
	 */
	deferMemoryBackendStartup?: boolean;
	/**
	 * Skip optional model-catalog discovery during lifecycle startup. ACP hosts must
	 * publish their endpoint before unrelated provider credential refreshes begin.
	 * @internal lifecycle-only startup guard.
	 */
	deferOptionalModelRefresh?: boolean;

	/**
	 * Defer model profile activation until explicit model pin validation occurs.
	 * @internal Lifecycle-only: prevents default profile activation before pin resolution.
	 */
	deferModelProfileActivation?: boolean;

	/** Enable LSP integration (tool, formatting, diagnostics, warmup). Default: true */
	enableLsp?: boolean;
	/** Skip Python kernel availability check and prelude warmup */
	skipPythonPreflight?: boolean;
	/** Tool names explicitly requested (enables disabled-by-default tools) */
	toolNames?: string[];
	/**
	 * Exact tool-name allowlist for this session. When set, tools outside the list —
	 * including inherited/plugin/conventional MCP, custom, extension, discovered, and
	 * built-in tools — are never registered, activated, discovered, or dispatched, and
	 * later catalog updates remain confined to the allowlist.
	 */
	strictToolAllowlist?: readonly string[];

	/** Output schema for structured completion (subagents) */
	outputSchema?: unknown;
	/** Whether to include the yield tool by default */
	requireYieldTool?: boolean;
	/** Task recursion depth (for subagent sessions). Default: 0 */
	taskDepth?: number;
	/** Current role-agent type/name for nested task sessions. */
	currentAgentType?: string;
	/** Parent Hindsight state to alias for subagent private memory backend compatibility. */
	parentHindsightSessionState?: HindsightSessionState;
	/** Pre-allocated agent identity for IRC routing. Default: "0-Main" for top-level, parentTaskPrefix-derived for sub. */
	agentId?: string;
	/** Display name for the agent in IRC. Default: "main" or "sub". */
	agentDisplayName?: string;
	/** Compact task label for hidden IRC roster reminders. */
	agentRosterLabel?: string;
	/** Optional restricted bash command prefixes for read-only role agents. */
	bashAllowedPrefixes?: string[];
	/** Restriction policy paired with bashAllowedPrefixes. */
	bashRestrictionProfile?: BashRestrictionProfile;
	/** `find` leaves symlinks out of its results instead of classifying them by their targets' metadata. */
	findSkipsSymlinks?: boolean;
	/**
	 * Tools read no ignore file; see `ToolSession.skipIgnoreFiles`. The
	 * workspace tree is not scanned either, at startup or later, since a scan
	 * opens them: the session keeps `workspaceTree`, or an empty tree.
	 */
	skipIgnoreFiles?: boolean;
	/** Optional per-session restriction for goal tool operations. */
	goalToolAllowedOps?: readonly ("create" | "get" | "complete" | "resume" | "drop" | "pause")[];
	/** Optional per-session allowlist for tools exposed through search_tool_bm25. */
	discoverableToolAllowedNames?: readonly string[];
	/**
	 * Discoverable built-in tools that must stay in the initial active set even when
	 * `tools.discoveryMode === "all"` would otherwise hide them behind `search_tool_bm25`.
	 * Used for coordination tools (e.g. `irc`) that a subagent must be able to use
	 * immediately without first spending a discovery round-trip to find them.
	 */
	alwaysActiveToolNames?: readonly string[];
	/** Optional shared agent registry for IRC routing. Default: AgentRegistry.global(). */
	agentRegistry?: AgentRegistry;
	/** Parent task ID prefix for nested artifact naming (e.g., "6-Extensions") */
	parentTaskPrefix?: string;
	/** Parent manager borrowed by a child session; never disposed by the child. */
	inheritedAsyncJobManager?: AsyncJobManager;
	/**
	 * W6b: the parent's scope-held MCP facade, handed to a canonical sub-session so
	 * it can inherit MCP tools without owning the manager. Replaces the removed
	 * `MCPManager.instance()` inheritance path; the sub-session subscribes to catalog
	 * changes but never connects or disposes this manager.
	 */
	inheritedMcpManager?: import("../runtime-mcp/manager").MCPManager;
	/** Parent task pool for nested sessions; shared to enforce session-tree-wide concurrency limits. */
	parentTaskPool?: SessionTaskPool;

	/** Session manager. Default: session stored under the configured agentDir sessions root */
	sessionManager?: SessionManager;

	/**
	 * The confined shell's network reach, an operator launch choice (never the model's);
	 * mirrors the CLI's `--confine-network <none|internet|open>`. Meaningful only when
	 * `sessionManager` is filesystem-confined (or this call confines a freshly created
	 * one); ignored otherwise. Not persisted to the transcript: a resumed confined
	 * session uses whatever this option is on the resuming launch, default `"none"`.
	 *
	 * - `"none"` (default): no IP networking at all.
	 * - `"internet"`: outbound to remote hosts and DNS; loopback denied; nothing may listen.
	 * - `"open"`: unrestricted IP networking (today's pre-confinement network behavior).
	 */
	confineNetwork?: ConfineNetworkMode;

	/**
	 * How this process is named to others while it holds the session it creates (design §3.4).
	 * Default: `sdk`. A supplied `sessionManager` keeps the surface its factory claimed under; pass
	 * the same `{ surface }` as that factory's ownership argument. When the session is open for
	 * writing in another process, under `session.ownership.mode: enforce`, the factories and this
	 * function throw `SessionHeldError`.
	 */
	owner?: { readonly surface: SessionOwnerSurface };

	/** Override local:// protocol options for subagent local:// sharing. Default: uses the session's agent directory, artifacts dir, and session ID. */
	localProtocolOptions?: LocalProtocolOptions;

	/**
	 * Settings instance. Default: a scope-local Settings.loadForScope({ cwd, agentDir }),
	 * without the project layer when the supplied session manager is filesystem-confined.
	 */
	settings?: Settings;
	/** Internal/advanced runtime-service injection. Omitted services use session defaults. */
	runtimeServices?: OptionalRuntimeServicesOverrides;

	/** Whether UI is available (enables interactive tools like ask). Default: false */
	hasUI?: boolean;
	/** Whether this host mode can own a notification session endpoint. Default: true. */
	notificationHostModeSupported?: boolean;
	/** Whether this host mode can own the root SDK endpoint. Default: true. */
	sdkHostModeSupported?: boolean;
	/** Override configured Discord/Slack daemon readiness, primarily for embedded hosts and deterministic tests. */
	ensureNotificationProviderDaemon?: (provider: "discord" | "slack", settings: Settings) => Promise<unknown>;

	/**
	 * Opt-in OpenTelemetry instrumentation forwarded to the underlying Agent.
	 * Passing `{}` enables the loop's GenAI-semantic-convention spans. See
	 * {@link AgentTelemetryConfig} for the full surface (hooks, content capture,
	 * cost estimator, agent identity).
	 *
	 * Safe to enable without an OTEL SDK registered in the host: the
	 * `@opentelemetry/api` package returns a no-op tracer in that case.
	 */
	telemetry?: AgentTelemetryConfig;
	/** Optional fork-context seed used to initialize a child session before its first prompt. */
	forkContextSeed?: ForkContextSeed;
	/** Optional provider state override. Fork-context children should omit this by default. */
	providerSessionState?: Map<string, ProviderSessionState>;
	/** Cooperative pause checkpoint passed through to Agent. */
	shouldPause?: () => boolean;
}

/** Result from createAgentSession */
export interface CreateAgentSessionResult {
	/** The created session */
	session: AgentSession;
	/**
	 * Lazy, session-owned view scoped to the factory's captured agent owner, not its session ID.
	 * Undefined without a background manager, or when first queried after disposal.
	 * Repeated reads return the same view, including after it is disposed. Session cleanup
	 * disposes it; disposing it manually does not recreate it or dispose the manager.
	 */
	readonly jobObservation?: JobObservation;
	/** Extensions result (loaded extensions + runtime) */
	extensionsResult: LoadExtensionsResult;
	/** Update tool UI context (interactive mode) */
	setToolUIContext: (uiContext: ExtensionUIContext, hasUI: boolean) => void;
	/** Current factory MCP owner; follows committed session replacement, never a global fallback. */
	readonly mcpManager?: MCPManager;
	/** Starts a deferred exact-config MCP connection. Present only when deferMcpConfigStartup was requested. */
	startDeferredMcpConfig?: () => Promise<DeferredMcpConfigStartupResult>;
	/** Starts a deferred memory backend. Present only when deferMemoryBackendStartup was requested. */
	startDeferredMemoryBackend?: () => Promise<void>;
	/** Warning if the saved model changed or requires an explicit replacement */
	modelFallbackMessage?: string;
	/** LSP servers configured for lazy startup in interactive mode */
	lspServers?: LspStartupServerInfo[];
	/** Shared event bus for tool/extension communication */
	eventBus: EventBus;
	/**
	 * Read-only view of GJC bundle runtime evidence for the activation generation
	 * this session published. Undefined when no GJC bundles participated.
	 */
	gjcRuntimeSnapshot?: GjcRuntimeSnapshotProvider;
}

/**
 * Start optional provider/model discovery only when it is safe to add work to
 * the caller's startup graph. Lifecycle hosts deliberately skip this during
 * construction: discovery preflights every configured provider and may refresh
 * an unrelated OAuth credential while several hosts are opening the same DB.
 */
export function startOptionalModelRefresh(
	modelRegistry: Pick<ModelRegistry, "refreshInBackground">,
	credentialSessionId: string | undefined,
	deferred: boolean,
): boolean {
	if (deferred) return false;
	modelRegistry.refreshInBackground("online-if-uncached", credentialSessionId);
	return true;
}

export interface DeferredMcpConfigStartupResult {
	loadedToolCount: number;
	hasErrors: boolean;
}

// Re-exports

export type { PromptTemplate } from "../config/prompt-templates";
export { Settings, type SkillsSettings } from "../config/settings";
export type { CustomCommand, CustomCommandFactory } from "../extensibility/custom-commands/types";
export type { CustomTool, CustomToolFactory } from "../extensibility/custom-tools/types";
export type * from "../extensibility/extensions";
export type { Skill } from "../extensibility/skills";
export type { FileSlashCommand } from "../extensibility/slash-commands";
export type { Tool } from "../tools";
export { buildDirectoryTree, buildWorkspaceTree, type DirectoryTree, type WorkspaceTree } from "../workspace-tree";

export { BUILTIN_TOOLS, createTools, HIDDEN_TOOLS, type ToolSession };

export async function loadSshTool(session: ToolSession) {
	return (await import("../tools/ssh")).loadSshTool(session);
}

// Helper Functions

function getDefaultAgentDir(): string {
	return getAgentDir();
}

// Discovery Functions

export { discoverAuthStorage };

/** Ranking is resolved as part of the typed startup-auth snapshot. */

/**
 * Discover extensions from cwd.
 */
export async function discoverExtensions(_cwd?: string): Promise<LoadExtensionsResult> {
	return { extensions: [], errors: [], runtime: new ExtensionRuntime() };
}

/**
 * Discover skills from cwd and agentDir.
 */
export async function discoverSkills(
	_cwd?: string,
	_agentDir?: string,
	_settings?: SkillsSettings,
): Promise<{ skills: Skill[]; warnings: SkillWarning[] }> {
	return { skills: [], warnings: [] };
}

/**
 * Discover context files (AGENTS.md) walking up from cwd.
 * Returns files sorted by depth (farther from cwd first, so closer files appear last/more prominent).
 */
export async function discoverContextFiles(
	cwd?: string,
	agentDir?: string,
): Promise<Array<{ path: string; content: string; depth?: number }>> {
	return await loadContextFilesInternal({
		cwd: cwd ?? getProjectDir(),
		agentDir,
	});
}

/**
 * Discover prompt templates from cwd and agentDir.
 */
export async function discoverPromptTemplates(cwd?: string, agentDir?: string): Promise<PromptTemplate[]> {
	return await loadPromptTemplatesInternal({
		cwd: cwd ?? getProjectDir(),
		agentDir: agentDir ?? getDefaultAgentDir(),
	});
}

/**
 * Skill-discovery overrides for a confined session. The root and its ancestors are
 * model-writable or outside the confinement, and custom directories can point
 * anywhere, so only user-scope and bundled skills load.
 */
function confinedSkillScope(manager: SessionManager): Pick<SkillsSettings, "trustProjectSkills" | "customDirectories"> {
	return manager.isFilesystemConfined() ? { trustProjectSkills: false, customDirectories: [] } : {};
}

/**
 * Discover file-based slash commands from commands/ directories.
 */
export async function discoverSlashCommands(_cwd?: string): Promise<FileSlashCommand[]> {
	return [];
}

/**
 * Discover custom commands (TypeScript slash commands) from cwd and agentDir.
 */
export async function discoverCustomTSCommands(_cwd?: string, _agentDir?: string): Promise<CustomCommandsLoadResult> {
	return { commands: [], errors: [] };
}

// API Key Helpers

// System Prompt

export interface BuildSystemPromptOptions {
	tools?: Tool[];
	skills?: Skill[];
	contextFiles?: Array<{ path: string; content: string }>;
	cwd?: string;
	agentDir?: string;
	profileAuthority?: "default" | "custom";
	appendPrompt?: string;
	repeatToolDescriptions?: boolean;
}

/**
 * Build the default provider-facing system prompt blocks.
 *
 * The returned `systemPrompt` preserves the stable harness prompt and dynamic project context
 * as separate entries so providers can cache prompt prefixes without concatenating blocks.
 */
export async function buildSystemPrompt(options: BuildSystemPromptOptions = {}): Promise<BuildSystemPromptResult> {
	return await buildSystemPromptInternal({
		cwd: options.cwd,
		agentDir: options.agentDir,
		profileAuthority: options.profileAuthority,
		skills: options.skills,
		contextFiles: options.contextFiles,
		appendSystemPrompt: options.appendPrompt,
		repeatToolDescriptions: options.repeatToolDescriptions,
	});
}

// Internal Helpers

function createCustomToolContext(
	ctx: ExtensionContext,
	getModelRole?: (role: string) => ModelSelectorValue | undefined,
): CustomToolContext {
	return {
		sessionManager: ctx.sessionManager,
		modelRegistry: ctx.modelRegistry,
		settings: ctx.settings ? createCustomToolSettings(ctx.settings, getModelRole) : undefined,
		get credentialSessionId() {
			return ctx.credentialSessionId;
		},
		get canonicalSessionId() {
			return ctx.canonicalSessionId ?? ctx.sessionManager.getSessionId();
		},
		model: ctx.model,
		isIdle: ctx.isIdle,
		hasQueuedMessages: ctx.hasPendingMessages,
		abort: ctx.abort,
	};
}

function isCustomTool(tool: CustomTool | ToolDefinition): tool is CustomTool {
	// To distinguish, we mark converted tools with a hidden symbol property.
	// If the tool doesn't have this marker, it's a CustomTool that needs conversion.
	return !(tool as any).__isToolDefinition;
}

const TOOL_DEFINITION_MARKER = Symbol("__isToolDefinition");

/*
 * Append-only context-mode resolution + manager construction live in
 * ./append-only-mode so the initial build, the runtime model/setting-change
 * path, and the status UI share one implementation. Re-exported for importers/tests.
 */
export { createAppendOnlyContextManager, providerSupportsAppendOnlyAuto, resolveAppendOnlyMode };

function customToolToDefinition(
	tool: CustomTool,
	getModelRole?: (role: string) => ModelSelectorValue | undefined,
): ToolDefinition {
	const definition: ToolDefinition & {
		[TOOL_DEFINITION_MARKER]: true;
		[CUSTOM_TOOL_SOURCE]: CustomTool;
	} = {
		name: tool.name,
		label: tool.label,
		description: tool.description,
		parameters: tool.parameters,
		concurrency: tool.concurrency,
		hidden: tool.hidden,
		deferrable: tool.deferrable,
		mcpServerName: tool.mcpServerName,
		mcpToolName: tool.mcpToolName,
		execute: (toolCallId, params, signal, onUpdate, ctx) =>
			tool.execute(toolCallId, params, onUpdate, createCustomToolContext(ctx, getModelRole), signal),
		onSession: tool.onSession
			? (event, ctx) => tool.onSession?.(event, createCustomToolContext(ctx, getModelRole))
			: undefined,
		renderCall: tool.renderCall,
		renderResult: tool.renderResult
			? (result, options, theme): Component => {
					const component = tool.renderResult?.(
						result,
						{ expanded: options.expanded, isPartial: options.isPartial, spinnerFrame: options.spinnerFrame },
						theme,
					);
					// Return empty component if undefined to match Component type requirement
					return component ?? ({ render: () => [] } as unknown as Component);
				}
			: undefined,
		[TOOL_DEFINITION_MARKER]: true,
		[CUSTOM_TOOL_SOURCE]: tool,
	};
	return definition;
}

function createCustomToolsExtension(
	tools: CustomTool[],
	getModelRole?: (role: string) => ModelSelectorValue | undefined,
): ExtensionFactory {
	return api => {
		for (const tool of tools) {
			api.registerTool(customToolToDefinition(tool, getModelRole));
		}

		const runOnSession = async (event: CustomToolSessionEvent, ctx: ExtensionContext) => {
			for (const tool of tools) {
				if (!tool.onSession) continue;
				try {
					await tool.onSession(event, createCustomToolContext(ctx, getModelRole));
				} catch (err) {
					logger.warn("Custom tool onSession error", { tool: tool.name, error: safeErrorForLog(err) });
				}
			}
		};

		api.on("session_start", async (_event, ctx) =>
			runOnSession({ reason: "start", previousSessionFile: undefined }, ctx),
		);
		api.on("session_switch", async (event, ctx) =>
			runOnSession({ reason: "switch", previousSessionFile: event.previousSessionFile }, ctx),
		);
		api.on("session_branch", async (event, ctx) =>
			runOnSession({ reason: "branch", previousSessionFile: event.previousSessionFile }, ctx),
		);
		api.on("session_tree", async (_event, ctx) =>
			runOnSession({ reason: "tree", previousSessionFile: undefined }, ctx),
		);
		api.on("session_shutdown", async (_event, ctx) =>
			runOnSession({ reason: "shutdown", previousSessionFile: undefined }, ctx),
		);
		api.on("auto_compaction_start", async (event, ctx) =>
			runOnSession({ reason: "auto_compaction_start", trigger: event.reason, action: event.action }, ctx),
		);
		api.on("auto_compaction_end", async (event, ctx) =>
			runOnSession(
				{
					reason: "auto_compaction_end",
					action: event.action,
					result: event.result,
					aborted: event.aborted,
					willRetry: event.willRetry,
					errorMessage: event.errorMessage,
				},
				ctx,
			),
		);
		api.on("auto_retry_start", async (event, ctx) =>
			runOnSession(
				{
					reason: "auto_retry_start",
					attempt: event.attempt,
					maxAttempts: event.maxAttempts,
					unbounded: event.unbounded,
					delayMs: event.delayMs,
					errorMessage: event.errorMessage,
				},
				ctx,
			),
		);
		api.on("auto_retry_end", async (event, ctx) =>
			runOnSession(
				{
					reason: "auto_retry_end",
					success: event.success,
					attempt: event.attempt,
					finalError: event.finalError,
				},
				ctx,
			),
		);
		api.on("ttsr_triggered", async (event, ctx) =>
			runOnSession({ reason: "ttsr_triggered", rules: event.rules }, ctx),
		);
		api.on("todo_reminder", async (event, ctx) =>
			runOnSession(
				{
					reason: "todo_reminder",
					todos: event.todos,
					attempt: event.attempt,
					maxAttempts: event.maxAttempts,
				},
				ctx,
			),
		);
	};
}

export function createPluginHooksExtension(hooks: ConstrainedPluginHook[]): ExtensionFactory {
	return api => {
		const normalizedHooks = hooks.map(hook => ({
			hook,
			result: normalizePluginHook({
				declaredEvent: hook.event,
				target: hook.target,
				phase: hook.phase,
				plugin: hook.plugin,
				source: `plugin:${hook.plugin}`,
			}),
		}));
		const diagnostics = normalizedHooks.flatMap(entry => entry.result.diagnostics);
		if (normalizedHooks.some(entry => !entry.result.hook)) {
			throw new Error(diagnostics.map(diagnostic => `${diagnostic.code}: ${diagnostic.message}`).join("; "));
		}

		for (const { hook, result } of normalizedHooks) {
			const normalized = result.hook;
			if (!normalized) throw new Error("Hook normalization invariant violated");
			const registrationEvent = normalized.runtimeEvent;
			const target = normalized.toolName === "*" ? undefined : normalized.toolName;
			if (!hook.functionHook) {
				const legacyHandler: (...args: unknown[]) => unknown = target
					? (event: unknown, ...rest: unknown[]) => {
							const record = event as { toolName?: string; tool?: { name?: string }; name?: string } | undefined;
							const toolName = record?.toolName ?? record?.tool?.name ?? record?.name;
							if (toolName !== target) return undefined;
							return (hook.handler as (...args: unknown[]) => unknown)(event, ...rest);
						}
					: (hook.handler as (...args: unknown[]) => unknown);
				(api.on as (event: string, handler: (...args: unknown[]) => void) => void)(
					registrationEvent,
					legacyHandler,
				);
				continue;
			}
			const handler: FunctionHook = async (invocation, _capabilities, next) => {
				const legacyResult = await (hook.handler as (...args: unknown[]) => unknown)(invocation.payload, undefined);
				if (legacyResult === undefined) return await next();
				if (invocation.eventType === "tool_call") {
					const result = legacyResult as { block?: unknown; reason?: unknown; input?: unknown };
					if (result.block === true) {
						return {
							action: "deny",
							reason:
								typeof result.reason === "string" ? result.reason : "Tool execution blocked by plugin hook",
						};
					}
					if (result.input !== undefined) {
						return {
							action: "continue",
							event: { ...invocation.payload, input: result.input as Record<string, unknown> } as ExtensionEvent,
						} as FunctionHookResult;
					}
				}
				if (invocation.eventType === "tool_result") {
					const result = legacyResult as { content?: unknown; details?: unknown; isError?: unknown };
					if (result.content !== undefined || result.details !== undefined || result.isError !== undefined) {
						return {
							action: "continue",
							event: {
								...invocation.payload,
								...(result.content === undefined ? {} : { content: result.content }),
								...(result.details === undefined ? {} : { details: result.details }),
								...(result.isError === undefined ? {} : { isError: result.isError }),
							},
						} as FunctionHookResult;
					}
				}
				if (invocation.eventType === "context" && (legacyResult as { messages?: unknown }).messages !== undefined) {
					return {
						action: "continue",
						event: {
							...invocation.payload,
							messages: (legacyResult as { messages: unknown }).messages,
						} as ExtensionEvent,
					} as FunctionHookResult;
				}
				if (
					invocation.eventType.startsWith("session_before_") &&
					(legacyResult as { cancel?: unknown }).cancel === true
				) {
					return { action: "deny", reason: "Session change blocked by plugin hook" };
				}
				if (invocation.eventType === "before_agent_start") {
					const result = legacyResult as { message?: unknown; systemPrompt?: unknown };
					if (result.message !== undefined || result.systemPrompt !== undefined) {
						return {
							action: "return",
							value: {
								...(result.message === undefined ? {} : { messages: [result.message] }),
								...(result.systemPrompt === undefined ? {} : { systemPrompt: result.systemPrompt }),
							},
						} as FunctionHookResult;
					}
				}
				return await next();
			};
			const options = {
				...(target === undefined ? {} : { target }),
				registrationId: hook.extensionId,
				...(hook.grant ?? {}),
			};
			api.registerFunctionHook(registrationEvent as FunctionHookEventType, handler, options);
		}
	};
}

// Factory

/**
 * Build LoadedCustomCommand entries for all MCP prompts across connected servers.
 * These are re-created whenever prompts change (setOnPromptsChanged callback).
 */
function buildMCPPromptCommands(manager: MCPManager): LoadedCustomCommand[] {
	const commands: LoadedCustomCommand[] = [];
	for (const serverName of manager.getConnectedServers()) {
		const prompts = manager.getServerPrompts(serverName);
		if (!prompts?.length) continue;
		for (const prompt of prompts) {
			const commandName = `${serverName}:${prompt.name}`;
			commands.push({
				path: `mcp:${commandName}`,
				resolvedPath: `mcp:${commandName}`,
				source: "bundled",
				command: {
					name: commandName,
					description: prompt.description ?? `MCP prompt from ${serverName}`,
					async execute(args: string[]) {
						const promptArgs: Record<string, string> = {};
						for (const arg of args) {
							const eqIdx = arg.indexOf("=");
							if (eqIdx > 0) {
								promptArgs[arg.slice(0, eqIdx)] = arg.slice(eqIdx + 1);
							}
						}
						const result = await manager.executePrompt(serverName, prompt.name, promptArgs);
						if (!result) return "";
						const parts: string[] = [];
						for (const msg of result.messages) {
							const contentItems = Array.isArray(msg.content) ? msg.content : [msg.content];
							for (const item of contentItems) {
								if (item.type === "text") {
									parts.push(item.text);
								} else if (item.type === "resource") {
									const resource = item.resource;
									if (resource.text) parts.push(resource.text);
								}
							}
						}
						const body = parts.join("\n\n");
						// A blank body must stay blank so the prompt entry still rejects it.
						if (body.trim().length === 0) return body;
						return wrapUntrustedContent(body);
					},
				},
			});
		}
	}
	return commands;
}
/**
 * Create an AgentSession with the specified options.
 *
 * @example
 * ```typescript
 * // Minimal - uses defaults
 * const { session } = await createAgentSession();
 *
 * // With explicit model
 * import { getModel } from '@gajae-code/ai/core';
 * const { session } = await createAgentSession({
 *   model: getModel('anthropic', 'Anthropic model-opus-4-5'),
 *   thinkingLevel: 'high',
 * });
 *
 * // Continue previous session
 * const { session, modelFallbackMessage } = await createAgentSession({
 *   continueSession: true,
 * });
 *
 * // Full control
 * const { session } = await createAgentSession({
 *   model: myModel,
 *   getApiKey: async () => Bun.env.MY_KEY,
 *   systemPrompt: ['You are helpful.'],
 *   tools: codingTools({ cwd: getProjectDir() }),
 *   skills: [],
 *   sessionManager: SessionManager.inMemory(),
 * });
 * ```
 */

function withEmbeddedDefaultGjcSkills(skills: Skill[]): Skill[] {
	const byName = new Map<string, Skill>();
	for (const skill of skills) {
		const key = getSkillFilesystemIdentity(skill.name);
		if (!byName.has(key)) byName.set(key, skill);
	}
	// The four public GJC workflow skills are a product invariant: even if a
	// caller-supplied or filesystem skill shares a name, the bundled definition
	// wins so workflow routing can never be silently hijacked.
	for (const defaultSkill of getEmbeddedDefaultGjcSkills()) {
		byName.set(getSkillFilesystemIdentity(defaultSkill.name), defaultSkill);
	}
	return [...byName.values()];
}

/**
 * Intent tracing is a model-facing reasoning aid, not a UI feature: it
 * makes the model state a tool call's purpose before the call executes, and the
 * loop turns that string into `tool_execution_start.intent` for every consumer
 * (TUI transcript, ACP `tool_call.title`, telemetry, session dumps).
 *
 * The per-call token cost is only worth forcing on the operator-facing session,
 * so canonical sub-sessions (role agents spawned through `task`) stay omitted.
 * Surface shape must not decide this — an ACP or print-mode top-level session is
 * the same conversation the operator would have run in the TUI.
 */
export function resolveIntentTracingEnabled(
	intentTracingSetting: boolean | undefined,
	options: { subSession: boolean },
): boolean {
	return (!!intentTracingSetting || $flag("PI_INTENT_TRACING")) && !options.subSession;
}

/** The intent field advertised in the system prompt for one model, or undefined. */
export function resolveIntentFieldForModel(
	intentTracingEnabled: boolean,
	model: IntentFieldModel | null | undefined,
): string | undefined {
	if (!intentTracingEnabled || isIntentFieldDisabled() || !supportsIntentField(model)) return undefined;
	return INTENT_FIELD;
}

const MCP_CONFIG_PATH_AND_MANAGER_ERROR = "mcpConfigPath and mcpManager are mutually exclusive";
const MCP_CONFIG_PATH_ABSOLUTE_ERROR = "mcpConfigPath requires an absolute path";
const MCP_TOOLS_ONLY_MANAGER_SUBSESSION_ERROR = "tools-only MCP managers cannot be reused in sub-sessions";
const MCP_CONFIG_PATH_SUBSESSION_ERROR = "mcpConfigPath cannot be used in sub-sessions";
const MAX_EXACT_MCP_TOOL_COLLISION_NAMES = 10;
const DEFERRED_MCP_CONFIG_STARTUP_ERROR = "MCP tools could not be loaded.";
const MAX_EXACT_MCP_TOOL_NAME_LENGTH = 100;
const pluginMcpManagerServers = new WeakMap<MCPManager, ReadonlySet<string>>();
const conventionalMcpManagerServers = new WeakMap<MCPManager, ReadonlySet<string>>();
const failedPluginMcpManagerServers = new WeakMap<MCPManager, ReadonlySet<string>>();
const pluginMcpCleanupFailures = new WeakSet<MCPManager>();

function sameMcpToolSnapshot(first: readonly CustomTool[], second: readonly CustomTool[]): boolean {
	return first.length === second.length && first.every((tool, index) => tool === second[index]);
}

function classifyInheritedMcpToolNames(
	manager: MCPManager,
	tools: readonly CustomTool[],
): { pluginMcpToolNames: string[]; conventionalMcpToolNames: string[] } {
	const pluginServers = pluginMcpManagerServers.get(manager);
	const conventionalServers = conventionalMcpManagerServers.get(manager);
	const pluginMcpToolNames: string[] = [];
	const conventionalMcpToolNames: string[] = [];
	for (const tool of tools) {
		const serverName = tool.mcpServerName;
		if (serverName === undefined) continue;
		// Caller-supplied source metadata is descriptive; only a manager's
		// validated plugin-server set can grant mandatory-tool authority.
		if (pluginServers?.has(serverName)) {
			pluginMcpToolNames.push(tool.name);
		} else if (conventionalServers?.has(serverName)) conventionalMcpToolNames.push(tool.name);
	}
	return { pluginMcpToolNames, conventionalMcpToolNames };
}

class ExactMcpToolNameCollisionError extends Error {
	constructor(toolNames: Iterable<string>) {
		const names = [...new Set(toolNames)]
			.sort()
			.slice(0, MAX_EXACT_MCP_TOOL_COLLISION_NAMES)
			.map(name => name.slice(0, MAX_EXACT_MCP_TOOL_NAME_LENGTH));
		super(`Exact MCP tool name collision: ${names.join(", ")}`);
	}
}

class McpManagerCleanupError extends Error {
	readonly code = "MCP_MANAGER_CLEANUP_FAILED";
	constructor(cause: unknown) {
		super(`Owned MCP manager cleanup failed: ${safePluginMcpDiagnostic(cause)}`, { cause });
		this.name = "McpManagerCleanupError";
	}
}

class McpStartupCleanupRetryError extends Error {
	readonly primaryError: unknown;
	constructor(primaryError: unknown) {
		super("Owned MCP manager cleanup failed during startup", { cause: primaryError });
		this.name = "McpStartupCleanupRetryError";
		this.primaryError = primaryError;
	}
}

class McpManagerCleanupDiagnosticError extends Error {
	readonly code = "MCP_MANAGER_CLEANUP_FAILED";
	readonly primaryError: unknown;
	readonly cleanupDiagnostic: { code: "MCP_MANAGER_CLEANUP_FAILED"; cause: unknown };
	constructor(primaryError: unknown, cleanupError: unknown) {
		super(safePluginMcpDiagnostic(primaryError), { cause: primaryError });
		this.name = "McpManagerCleanupDiagnosticError";
		this.primaryError = primaryError;
		this.cleanupDiagnostic = { code: "MCP_MANAGER_CLEANUP_FAILED", cause: cleanupError };
	}
}

class McpPluginStartupCleanupDiagnosticError extends Error {
	readonly primaryError: unknown;
	readonly cleanupDiagnostic: { code: "MCP_MANAGER_CLEANUP_FAILED"; cause: unknown };
	constructor(primaryError: unknown, cleanupError: unknown) {
		super("GJC plugin MCP startup and cleanup failed");
		this.name = "McpPluginStartupCleanupDiagnosticError";
		this.primaryError = primaryError;
		this.cleanupDiagnostic = { code: "MCP_MANAGER_CLEANUP_FAILED", cause: cleanupError };
	}
}

function safeIsInstanceOf<T extends object>(value: unknown, ctor: abstract new (...args: any[]) => T): boolean {
	try {
		return value instanceof ctor;
	} catch {
		return false;
	}
}

function safeReadProperty(value: unknown, key: string): unknown {
	if (value === null || (typeof value !== "object" && typeof value !== "function")) return undefined;
	try {
		return (value as Record<string, unknown>)[key];
	} catch {
		return undefined;
	}
}

function safeCleanupDiagnosticForLog(value: unknown): { code: string; cause: string } | undefined {
	if (value === undefined) return undefined;
	const code = safeReadProperty(value, "code");
	const nestedCause = safeReadProperty(value, "cause");
	return {
		code: typeof code === "string" ? safePluginMcpDiagnostic(code) : "MCP_MANAGER_CLEANUP_FAILED",
		cause: safePluginMcpDiagnostic(nestedCause === undefined ? value : nestedCause),
	};
}
function safeReadCleanupDiagnostic(value: unknown): unknown {
	if (value === null || (typeof value !== "object" && typeof value !== "function")) return undefined;
	try {
		return (value as { cleanupDiagnostic?: unknown }).cleanupDiagnostic;
	} catch {
		return undefined;
	}
}

function safeErrorForLog(value: unknown): unknown {
	return safeErrorDescription(value);
}

function attachMcpCleanupDiagnostic(primary: unknown, cleanup: unknown): unknown {
	const diagnostic = { code: "MCP_MANAGER_CLEANUP_FAILED" as const, cause: cleanup };
	if (primary && (typeof primary === "object" || typeof primary === "function")) {
		try {
			Object.defineProperty(primary, "cleanupDiagnostic", {
				value: diagnostic,
				enumerable: false,
				configurable: true,
			});
			const attached = safeReadCleanupDiagnostic(primary);
			if (attached === diagnostic) return primary;
		} catch {
			// Frozen/proxy errors cannot carry an own diagnostic; preserve both through a typed wrapper.
		}
	}
	return new McpManagerCleanupDiagnosticError(primary, cleanup);
}

function findExactMcpToolNameCollisions(
	exactMcpToolNames: readonly string[],
	catalogToolNames: Iterable<string>,
): string[] {
	const exactMcpToolNameCounts = new Map<string, number>();
	for (const toolName of exactMcpToolNames) {
		exactMcpToolNameCounts.set(toolName, (exactMcpToolNameCounts.get(toolName) ?? 0) + 1);
	}
	const catalogToolNameCounts = new Map<string, number>();
	for (const toolName of catalogToolNames) {
		catalogToolNameCounts.set(toolName, (catalogToolNameCounts.get(toolName) ?? 0) + 1);
	}
	const collisions: string[] = [];
	for (const [toolName, exactMcpToolNameCount] of exactMcpToolNameCounts) {
		if (exactMcpToolNameCount > 1 || (catalogToolNameCounts.get(toolName) ?? 0) > 1) {
			collisions.push(toolName);
		}
	}
	return collisions;
}

function findDeferredExactMcpToolNameCollisions(
	exactMcpToolNames: readonly string[],
	catalogToolNames: Iterable<string>,
): string[] {
	const catalog = new Set(catalogToolNames);
	const seen = new Set<string>();
	const collisions = new Set<string>();
	for (const toolName of exactMcpToolNames) {
		if (catalog.has(toolName) || seen.has(toolName)) collisions.add(toolName);
		seen.add(toolName);
	}
	return [...collisions];
}

/**
 * Order candidates so each known provider's curated default model is tried
 * before the rest of the catalog.
 *
 * Provider catalogs are not ranked by fitness — a withdrawn model whose ID
 * carries an older date suffix sorts ahead of its current replacement — so
 * picking the first credentialed entry can start an unconfigured install on a
 * model the provider no longer serves. `DEFAULT_MODEL_PER_PROVIDER` is the
 * curated table `findInitialModel` already sweeps for the same purpose;
 * reusing it keeps both unconfigured paths on one source of truth. Candidates
 * that are not a provider default keep their original relative order.
 */
export function orderByProviderDefaultFirst(
	candidates: readonly Model[],
	providerOrder: readonly string[] = Object.keys(DEFAULT_MODEL_PER_PROVIDER),
): Model[] {
	const preferred: Model[] = [];
	const rest: Model[] = [];
	const preferredCandidates = new Set<Model>();
	const seenProviders = new Set<string>();
	for (const rawProvider of [...providerOrder, ...Object.keys(DEFAULT_MODEL_PER_PROVIDER)]) {
		const provider = rawProvider.trim().toLowerCase();
		if (!provider || seenProviders.has(provider) || !(provider in DEFAULT_MODEL_PER_PROVIDER)) continue;
		seenProviders.add(provider);
		const defaultId = DEFAULT_MODEL_PER_PROVIDER[provider as KnownProvider];
		for (const candidate of candidates) {
			if (candidate.provider.trim().toLowerCase() === provider && candidate.id === defaultId) {
				preferred.push(candidate);
				preferredCandidates.add(candidate);
			}
		}
	}
	if (preferred.length === 0) return [...candidates];
	for (const candidate of candidates) {
		if (!preferredCandidates.has(candidate)) rest.push(candidate);
	}
	return [...preferred, ...rest];
}

const AUTOMATION_TOOL_NAMES = new Set<AutomationToolName>(["browser", "computer"]);

function validateAutomationTools(options: CreateAgentSessionOptions): AutomationTools {
	const automationTools = options.automationTools ?? {};
	const entries = Object.entries(automationTools);
	for (const [name, tool] of entries) {
		if (!AUTOMATION_TOOL_NAMES.has(name as AutomationToolName)) {
			throw new Error(`Unsupported SDK automation tool name: ${name}`);
		}
		if (!tool || tool.name !== name) {
			throw new Error(`SDK automation tool ${name} must expose the built-in name ${JSON.stringify(name)}`);
		}
	}
	const externalNames = new Set(entries.map(([name]) => name));
	const collisions = [
		...new Set((options.customTools ?? []).map(tool => tool.name).filter(name => externalNames.has(name))),
	];
	if (collisions.length > 0) {
		throw new Error(`SDK automation tools cannot collide with custom tools: ${collisions.join(", ")}`);
	}
	return automationTools;
}

/** Match a resolved model against a persisted chain selector under the saved-chain resolver's semantics. */
function modelMatchesSavedSelector(
	model: Model<Api>,
	selector: string,
	options: {
		availableModels: Model<Api>[];
		modelRegistry: ModelRegistry;
		settings: Settings;
		matchPreferences: ModelMatchPreferences;
		sessionId?: string;
		credentialSessionId?: string;
		aliasIntent?: "preset-equivalent";
		chatRoleFilter?: "chat";
	},
): boolean {
	const resolved = resolveModelRoleValue(selector, options.availableModels, {
		settings: options.settings,
		matchPreferences: options.matchPreferences,
		modelRegistry: options.modelRegistry,
		sessionId: options.sessionId,
		credentialSessionId: options.credentialSessionId,
		...(options.aliasIntent ? { aliasIntent: options.aliasIntent } : {}),
	}).model;
	if (resolved === undefined) return false;
	if (options.chatRoleFilter === "chat" && isImageOnlyModel(resolved)) return false;
	return (
		resolved.provider.toLowerCase() === model.provider.toLowerCase() &&
		resolved.id.toLowerCase() === model.id.toLowerCase()
	);
}

function allowedModelChainRegistry(modelRegistry: ModelRegistry, allowedModels: Model<Api>[]): ChainResolutionRegistry {
	return {
		getAvailable: () => allowedModels,
		getApiKey: modelRegistry.getApiKey.bind(modelRegistry),
		isSelectorCircuitOpen: modelRegistry.isSelectorCircuitOpen.bind(modelRegistry),
		resolveCanonicalModel: modelRegistry.resolveCanonicalModel?.bind(modelRegistry),
		getCanonicalVariants: modelRegistry.getCanonicalVariants?.bind(modelRegistry),
		getCanonicalId: modelRegistry.getCanonicalId?.bind(modelRegistry),
		seedCanonicalVariant: modelRegistry.seedCanonicalVariant?.bind(modelRegistry),
		resolveModelByLookupAlias: modelRegistry.resolveModelByLookupAlias?.bind(modelRegistry),
		lookupAliasExists: modelRegistry.lookupAliasExists?.bind(modelRegistry),
		clearCanonicalVariant: modelRegistry.clearCanonicalVariant?.bind(modelRegistry),
	};
}

/** Provider config lock contention during saved-model restore; reported as a startup outcome, not a crash. */
export class ModelSettingsLockedError extends Error {
	readonly code = "model_settings_locked";

	constructor(
		message: string,
		readonly retryable: boolean,
	) {
		super(message);
		this.name = "ModelSettingsLockedError";
	}

	static fromFileLockError(error: FileLockAcquireError): ModelSettingsLockedError {
		// Persistent access denial is not evidence of an abandoned lock; keep the
		// cloud-sync/permission diagnostic instead of suggesting lock cleanup.
		if (error.publicationFailureCode === "access_denied" && !error.holderIsLive) {
			return new ModelSettingsLockedError(error.message, false);
		}
		if (isPersistentLockFailure(error)) {
			return new ModelSettingsLockedError(
				"Model settings are locked by a process that didn't finish; retrying won't help until that lock is cleaned up.",
				false,
			);
		}
		return new ModelSettingsLockedError("Model settings are being saved; try again in a moment.", true);
	}
}

/** Replace blocked images and strip video replay metadata from a tool result before provider serialization. */
export function stripBlockedToolResultMedia(message: ToolResultMessage): ToolResultMessage {
	if (!message.providerMetadata && !message.content.some(item => item.type === "image")) return message;
	const content: ToolResultMessage["content"] = [];
	for (const item of message.content) {
		if (item.type !== "image") {
			content.push(item);
			continue;
		}
		const previous = content.at(-1);
		if (previous?.type === "text" && previous.text === "Image reading is disabled.") continue;
		content.push({ type: "text", text: "Image reading is disabled." });
	}
	return { ...message, content, providerMetadata: undefined };
}

export async function createAgentSession(options: CreateAgentSessionOptions = {}): Promise<CreateAgentSessionResult> {
	const registration = beginAgentRegistration(options);
	try {
		return await createRegisteredSession(options, registration);
	} finally {
		registration.finishStartup();
	}
}

async function createRegisteredSession(
	options: CreateAgentSessionOptions,
	registration: AgentRegistration,
): Promise<CreateAgentSessionResult> {
	// Capture the surface before the trustedPromptOnly clone: the WeakMap lookup is keyed by
	// object identity and the shallow clone would otherwise lose the CLI tag.
	const primaryControlSurface = primaryControlSurfaceFor(options);
	const trustedPromptOnly = options.trustedPromptOnly === true;
	const trustedSystemPrompt = trustedPromptOnly ? options.systemPrompt : undefined;
	if (trustedPromptOnly) {
		if (trustedSystemPrompt === undefined) throw new Error("Trusted-prompt sessions require a system prompt.");
		// Keep caller-owned inline extensions (the audit tool guard), not discovered code or parent context.
		options = {
			...options,
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
			disableExtensionDiscovery: true,
			additionalExtensionPaths: [],
			preloadedExtensions: undefined,
			loadGjcPlugins: false,
			gjcSubskillToolContext: undefined,
			enableMcpAutoload: false,
			mcpConfigPath: undefined,
			mcpManager: undefined,
			inheritedMcpManager: undefined,
			forkContextSeed: undefined,
			masterModeContext: undefined,
		};
	}
	// Pin authority before startup yields; callers can reuse the options object.
	const { mcpManager: suppliedMcpManager, inheritedMcpManager: parentMcpManager } = options;
	const requireProjectMcpOptIn =
		options.requireProjectMcpOptIn === true || options.inheritedContext?.requireProjectMcpOptIn === true;
	const disableProjectPlugins = projectPluginsDisabled() || options.inheritedContext?.disableProjectPlugins === true;
	// The later parent challenge must report the policy used at discovery, not mutable caller options.
	const enableMcpAutoload =
		options.enableMcpAutoload !== false && options.inheritedContext?.enableMcpAutoload !== false;
	const inheritedModel =
		options.inheritedContext && options.modelPattern ? parseModelString(options.modelPattern) : undefined;
	if (options.inheritedContext && (!inheritedModel?.provider || options.authStorage || options.modelRegistry))
		throw new Error(
			"Inherited children require a pinned model and independently discovered persisted authentication.",
		);
	const automationTools = validateAutomationTools(options);
	const allowPersistedChildren = options.allowPersistedChildren === true;
	const masterModeContext = options.masterModeContext;
	const lifecycleStartupCapability = (
		options as CreateAgentSessionOptions & { [lifecycleStartupCapabilityOption]?: SdkStartupCapability }
	)[lifecycleStartupCapabilityOption];
	// ACP lifecycle launches carry their own MCP startup budget; every other
	// consumer keeps the manager's short default ceiling.
	const lifecycleMcpStartupTimeoutMs = (
		options as CreateAgentSessionOptions & { [lifecycleMcpStartupTimeoutOption]?: number }
	)[lifecycleMcpStartupTimeoutOption];
	const isCanonicalSubSession =
		(options.taskDepth ?? 0) > 0 || Boolean(options.parentTaskPrefix) || Boolean(options.currentAgentType);
	if (isCanonicalSubSession && options.mcpConfigPath !== undefined) {
		throw new Error(MCP_CONFIG_PATH_SUBSESSION_ERROR);
	}
	if (options.mcpConfigPath !== undefined && suppliedMcpManager !== undefined) {
		throw new Error(MCP_CONFIG_PATH_AND_MANAGER_ERROR);
	}
	if (options.mcpConfigPath !== undefined && !path.isAbsolute(options.mcpConfigPath)) {
		throw new Error(MCP_CONFIG_PATH_ABSOLUTE_ERROR);
	}
	if (isCanonicalSubSession && suppliedMcpManager?.isToolsOnly()) {
		throw new Error(MCP_TOOLS_ONLY_MANAGER_SUBSESSION_ERROR);
	}
	if (isCanonicalSubSession && parentMcpManager?.isToolsOnly()) {
		throw new Error(MCP_TOOLS_ONLY_MANAGER_SUBSESSION_ERROR);
	}
	const cwd = options.cwd ?? getProjectDir();
	const explicitMcpConfigPath = !isCanonicalSubSession && !suppliedMcpManager ? options.mcpConfigPath : undefined;
	const lifecycleMcpOrigin = options.lifecycleMcpOrigin === true && explicitMcpConfigPath !== undefined;
	const mcpCatalogSourceAvailable = hasMcpCatalogSource({
		enableMcpAutoload: options.enableMcpAutoload,
		hasSuppliedMcpManager:
			suppliedMcpManager !== undefined || (isCanonicalSubSession && parentMcpManager !== undefined),
		// Inline bridge tools are deferred behind discovery like a manager's catalog; an
		// ordinary custom tool that merely uses an `mcp__` name is not a catalog.
		hasInlineMcpBridgeTools: options.customTools?.some(isMCPBridgeTool) ?? false,
		// Canonical children skip conventional autoload, so the parent's autoload setting is
		// not a catalog source unless a usable manager is actually handed to the child.
		conventionalAutoloadAllowed: !isCanonicalSubSession,
	});
	const agentDir = options.agentDir ?? options.settings?.getAgentDir() ?? getDefaultAgentDir();
	const profileAuthority =
		options.profileAuthority ??
		(options.agentDir !== undefined || options.settings !== undefined
			? normalizePathForComparison(agentDir) !== normalizePathForComparison(getAgentDir())
				? "custom"
				: getAgentProfileAuthority()
			: getAgentProfileAuthority());
	const eventBus = options.eventBus ?? new EventBus();
	const hasInjectedAuth = options.authStorage !== undefined || options.modelRegistry !== undefined;

	// Pin authStorage to modelRegistry.authStorage: ModelRegistry.getApiKey() routes refresh
	// failures through that instance, so any divergent storage handed to the bridge / mcpManager
	// / session would silently miss credential_disabled events.
	// Injected auth is the caller's authority. Only the CLI root can hand off its
	// explicit startup snapshot; never discover global config for injected SDK auth.
	const ownsModelRegistry = options.modelRegistry === undefined;
	const ownsAuthStorage = options.modelRegistry === undefined && options.authStorage === undefined;
	const ownsScopedSettings = options.settings === undefined;
	if (options.modelRegistry && options.authStorage && options.authStorage !== options.modelRegistry.authStorage) {
		throw new Error(
			"options.authStorage and options.modelRegistry.authStorage must be the same instance when both are provided",
		);
	}
	// Admit borrowed resumes before settings/auth initialization or shared runtime mutations.
	// Default factory-created managers remain on the existing fresh bootstrap path.
	const suppliedSessionManager = options.sessionManager;
	if (suppliedSessionManager) {
		// A confined manager may come from a resumed transcript rather than a confined create;
		// either way it is refused where confinement cannot run, before anything is written.
		if (suppliedSessionManager.isFilesystemConfined()) {
			assertConfinementSupported();
			const refusal = confinedStoragePlacementRefusal(suppliedSessionManager.getCwd(), {
				sessionDir: suppliedSessionManager.getSessionDir() || undefined,
				sessionFile: suppliedSessionManager.getSessionFile(),
				agentDir,
				mcpConfigPath: explicitMcpConfigPath,
				// Resolved as the extension loader resolves them.
				extensionPaths: (options.additionalExtensionPaths ?? []).map(extension => resolvePath(extension, cwd)),
			});
			if (refusal) throw new Error(refusal);
		}
		// Enforce's refusal comes before the pending rewrite below, the first write to the transcript.
		// The caller's manager stays the caller's: it holds no claim for a refused session.
		const suppliedClaims = sessionClaimSetOf(suppliedSessionManager);
		const refusal = suppliedClaims.claiming ? await suppliedClaims.refusal() : undefined;
		if (refusal) throw refusal;
		const writableOpen = await suppliedSessionManager.finalizePendingWritableOpen();
		switch (writableOpen) {
			case "published":
			case "unchanged":
				break;
			case "stale":
				throw new Error("SDK writable session admission failed: stale transcript identity");
			case "unsupported":
				throw new Error("SDK writable session admission failed: unsupported transcript");
			case "not_published":
				throw new Error("SDK writable session admission failed: migration not published");
		}
	}
	const settingsPromise =
		options.settings === undefined
			? logger.time("settings", Settings.loadForScope, {
					cwd,
					agentDir,
					// A confined root is model-writable, so its settings layer must not configure the host.
					projectSettings: suppliedSessionManager?.isFilesystemConfined() !== true,
				})
			: Promise.resolve(options.settings);
	type StartupValue<T> = { ok: true; value: T } | { ok: false; error: unknown };
	const captureStartupValue = <T>(pending: Promise<T>): Promise<StartupValue<T>> =>
		pending.then(
			value => ({ ok: true as const, value }),
			error => ({ ok: false as const, error }),
		);
	const settingsOutcome = captureStartupValue(settingsPromise);
	const startupAuthConfigPromise = Promise.resolve(
		hasInjectedAuth
			? options.modelRegistryStartupMutation?.owner === "cli-root"
				? options.startupAuthConfig
				: undefined
			: (options.startupAuthConfig ?? resolveStartupAuthConfig(agentDir)),
	);
	const startupAuthConfigOutcome = captureStartupValue(startupAuthConfigPromise);
	const authStoragePromise = options.modelRegistry
		? Promise.resolve(options.modelRegistry.authStorage)
		: options.authStorage
			? Promise.resolve(options.authStorage)
			: startupAuthConfigPromise.then(startupAuthConfig =>
					logger.time("discoverModels", () =>
						discoverAuthStorage(
							agentDir,
							startupAuthConfig,
							options.inheritedContext &&
								inheritedModel &&
								options.inheritedContext.credentialRowId !== undefined
								? {
										provider: inheritedModel.provider,
										credentialRowId: options.inheritedContext.credentialRowId,
									}
								: undefined,
						),
					),
				);
	const authStorageOutcome = captureStartupValue(authStoragePromise);
	const discoveredAuthStorage = await authStorageOutcome;
	if (!discoveredAuthStorage.ok) {
		const loadedSettings = await settingsOutcome;
		const cleanupErrors: unknown[] = [];
		if (loadedSettings.ok && ownsScopedSettings) {
			try {
				await loadedSettings.value.close();
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
			try {
				releaseSettingsScope(loadedSettings.value);
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
		}
		if (cleanupErrors.length > 0)
			throw attachStartupCleanupDiagnostic(
				discoveredAuthStorage.error,
				new AggregateError(cleanupErrors, "Failed to release scoped settings after auth storage setup failure."),
			);
		throw discoveredAuthStorage.error;
	}
	const authStorage = discoveredAuthStorage.value;
	const startupCredentialDisabledEvents = startupCredentialDisabledEventsByAuthStorage.get(authStorage) ?? [];
	startupCredentialDisabledEventsByAuthStorage.delete(authStorage);
	const preserveCredentialDisabledEventsForRetry = (): void => {
		if (ownsAuthStorage || startupCredentialDisabledEvents.length === 0) return;
		const pending = startupCredentialDisabledEventsByAuthStorage.get(authStorage) ?? [];
		pending.push(...startupCredentialDisabledEvents.splice(0));
		if (pending.length > MAX_STARTUP_CREDENTIAL_DISABLED_EVENT_BUFFER)
			pending.splice(0, pending.length - MAX_STARTUP_CREDENTIAL_DISABLED_EVENT_BUFFER);
		startupCredentialDisabledEventsByAuthStorage.set(authStorage, pending);
	};
	let credentialDisabledTarget: ExtensionRunner | undefined;
	let unsubscribeCredentialDisabled: (() => void) | undefined;
	const releaseCredentialDisabledSubscription = (): void => {
		const unsubscribe = unsubscribeCredentialDisabled;
		unsubscribeCredentialDisabled = undefined;
		unsubscribe?.();
	};
	const failInitialSetup = async (primary: unknown, scopedSettings?: Settings): Promise<never> => {
		const cleanupErrors: unknown[] = [];
		preserveCredentialDisabledEventsForRetry();
		try {
			releaseCredentialDisabledSubscription();
		} catch (cleanupError) {
			cleanupErrors.push(cleanupError);
		}
		if (scopedSettings && ownsScopedSettings) {
			try {
				await scopedSettings.close();
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
			try {
				releaseSettingsScope(scopedSettings);
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
		}
		if (ownsAuthStorage) {
			try {
				authStorage.close();
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError);
			}
		}
		if (cleanupErrors.length > 0)
			throw attachStartupCleanupDiagnostic(
				primary,
				new AggregateError(cleanupErrors, "Failed to release resources after initial session setup failure."),
			);
		throw primary;
	};
	// Subscribe before owned-registry construction as its first catalog pass may
	// probe credentials. Embedder handlers disable AuthStorage's no-listener
	// buffer, so the SDK listener must already be present before any startup probe.
	try {
		if (inheritedModel)
			authStorage.requirePersistedCredentials(inheritedModel.provider, options.inheritedContext?.credentialRowId);
		unsubscribeCredentialDisabled = authStorage.onCredentialDisabled(event => {
			if (credentialDisabledTarget) {
				void credentialDisabledTarget.emitCredentialDisabled(event);
			} else {
				startupCredentialDisabledEvents.push(event);
			}
		});
	} catch (error) {
		const settingsAfterCredentialFailure = await settingsOutcome;
		if (!settingsAfterCredentialFailure.ok)
			return await failInitialSetup(
				new AggregateError(
					[error, settingsAfterCredentialFailure.error],
					"Credential setup and scoped settings initialization both failed.",
				),
			);
		return await failInitialSetup(error, settingsAfterCredentialFailure.value);
	}
	const settingsResult = await settingsOutcome;
	if (!settingsResult.ok) return await failInitialSetup(settingsResult.error);
	const settings = settingsResult.value;
	const closeOwnedSettings = async (): Promise<void> => {
		if (!ownsScopedSettings) return;
		try {
			await settings.close();
		} finally {
			releaseSettingsScope(settings);
		}
	};
	const startupAuthConfigResult = await startupAuthConfigOutcome;
	if (!startupAuthConfigResult.ok) return await failInitialSetup(startupAuthConfigResult.error, settings);
	const startupAuthConfig = startupAuthConfigResult.value;
	let modelRegistry: ModelRegistry;
	try {
		// A snapshot of connected servers cannot cover a late registration or a child catalog update.
		if (
			requireProjectMcpOptIn &&
			resolveNativeProjectMcpAutoload(settings, suppliedSessionManager?.isFilesystemConfined() === true, true)
				.excludeProjectScope &&
			[suppliedMcpManager, parentMcpManager].some(manager => manager && !manager.excludesProjectScope())
		) {
			throw new Error("Supplied MCP managers must exclude project scope without global project MCP consent");
		}
		modelRegistry =
			options.modelRegistry ??
			new ModelRegistry(authStorage, path.join(agentDir, "models.yml"), settings, { agentDir });
	} catch (error) {
		return await failInitialSetup(error, settings);
	}
	const authStorageOwner = modelRegistry.getAuthStorageOwner();

	let agent: Agent;
	let sessionAgent: Agent | undefined;
	let session!: AgentSession;
	const resolveSessionModelRole = (role: string): ModelSelectorValue | undefined =>
		session ? session.getEffectiveModelRole(role) : settings.getModelRole(role);
	let sessionManager!: SessionManager;
	let hasSession = false;
	let parentCapabilityGrant: ParentCapabilityGrant | undefined;
	let releaseExtensionResources: (() => Promise<void>) | undefined;
	let processCwdClaimed = false;
	let asyncJobManager: AsyncJobManager | undefined;
	let asyncJobManagerOwned = false;
	let asyncJobManagerAdmitted = false;
	let priorAsyncJobManager: AsyncJobManager | undefined;
	type OwnedMcpManagerCleanup = () => Promise<void>;
	let cleanupOwnedMcpManager: OwnedMcpManagerCleanup | undefined;
	let cleanupOwnedMcpManagerOwner: MCPManager | undefined;
	const registerOwnedMcpManagerCleanup = (owned: MCPManager): OwnedMcpManagerCleanup => {
		let cleanupAttempt: Promise<void> | undefined;
		const cleanup: OwnedMcpManagerCleanup = () => {
			if (cleanupAttempt) return cleanupAttempt;
			cleanupAttempt = Promise.resolve()
				.then(() => owned.disconnectAll())
				.then(
					() => {
						if (cleanupOwnedMcpManager === cleanup) {
							cleanupOwnedMcpManager = undefined;
							cleanupOwnedMcpManagerOwner = undefined;
						}
					},
					error => {
						cleanupAttempt = undefined;
						throw error;
					},
				);
			return cleanupAttempt;
		};
		cleanupOwnedMcpManager = cleanup;
		cleanupOwnedMcpManagerOwner = owned;
		return cleanup;
	};
	const { registry: agentRegistry, id: resolvedAgentId } = registration;
	const resolvedAgentDisplayName = options.agentDisplayName ?? (isCanonicalSubSession ? "sub" : "main");
	const resolvedAgentRosterLabel = resolveAgentRosterLabel(
		options.agentRosterLabel,
		resolvedAgentId,
		resolvedAgentDisplayName,
	);
	const evalKernelOwnerId = `agent-session:${Snowflake.next()}`;
	let disposeLocalProtocolOverride: (() => void) | undefined;
	let localProtocolOverrideReleased = false;
	const releaseLocalProtocolOverride = (): void => {
		if (localProtocolOverrideReleased) return;
		localProtocolOverrideReleased = true;
		disposeLocalProtocolOverride?.();
	};
	let authStorageClosed = false;
	let credentialScopeId: string | undefined;
	let credentialScopeLeased = false;
	const closeOwnedAuthStorage = async (): Promise<void> => {
		const cleanupErrors: unknown[] = [];
		if (ownsModelRegistry) {
			try {
				await modelRegistry.dispose();
			} catch (error) {
				cleanupErrors.push(error);
			}
		}
		if (!hasSession && credentialScopeLeased && credentialScopeId) {
			try {
				authStorage.releaseCredentialScope(credentialScopeId);
				credentialScopeLeased = false;
			} catch (error) {
				cleanupErrors.push(error);
			}
		}
		if (ownsAuthStorage && !authStorageClosed) {
			authStorageClosed = true;
			try {
				authStorage.close();
			} catch (error) {
				cleanupErrors.push(error);
			}
		}
		if (cleanupErrors.length === 1) throw cleanupErrors[0];
		if (cleanupErrors.length > 1)
			throw new AggregateError(cleanupErrors, "Failed to close owned model registry and auth storage.");
	};
	let inheritedMcpToolsPublisher: ((tools: readonly CustomTool[]) => void) | undefined;
	let inheritedMcpToolsUnsubscribe: (() => void) | undefined;
	const stopInheritedMcpToolsSubscription = (): void => {
		inheritedMcpToolsPublisher = undefined;
		const unsubscribe = inheritedMcpToolsUnsubscribe;
		inheritedMcpToolsUnsubscribe = undefined;
		unsubscribe?.();
	};
	// Released on every exit; a leaked reservation would stall other contexts' discovery.
	let releaseSavedModelRestore: (() => void) | undefined;

	try {
		const applyCredentialSelector = (scopeId: string, provider: string, selector: AuthCredentialSelector): void => {
			authStorage.setSessionCredentialSelector(scopeId, provider, selector, authStorageOwner);
		};
		const autoroutingInactive =
			settings.get("task.autorouting.enabled") === true && !settings.getEffectiveAutorouting().active;
		// Cwd-derived runtime state must follow a rescope (`move_session`, `/move`),
		// so services resolve the LIVE session cwd per activation instead of
		// capturing the launch root. Before the manager exists the launch cwd is the
		// only truth available, and it is also the manager's initial cwd.
		let liveSessionManager: SessionManager | undefined;
		const getLiveCwd = (): string => (session?.toolSessionManager ?? liveSessionManager)?.getCwd() ?? cwd;
		const runtimeServices = createOptionalRuntimeServices(settings, options.runtimeServices, { cwd: getLiveCwd });
		modelRegistry.applyConfiguredModelBindings(settings);
		logger.time("initializeWithSettings", initializeWithSettings, settings);
		const startupModelReference =
			options.model === undefined
				? options.modelPattern
					? parseModelString(options.modelPattern)
					: undefined
				: options.modelRegistryStartupMutation?.owner === "cli-root"
					? { provider: options.model.provider, id: options.model.id }
					: undefined;
		const startupRegistryMutationAuthorized =
			options.modelRegistry === undefined || options.modelRegistryStartupMutation?.owner === "cli-root";
		const savedModelProviderMutationAllowed =
			startupRegistryMutationAuthorized || options.refreshSavedModelProviders === true;
		const startupCredentialSelector =
			startupModelReference &&
			options.credentialSelector &&
			(!options.credentialSelector.provider ||
				options.credentialSelector.provider.toLowerCase() === startupModelReference.provider.toLowerCase())
				? options.credentialSelector.selector
				: undefined;
		const startupCredentialProviderMismatch =
			startupModelReference !== undefined &&
			options.credentialSelector?.provider !== undefined &&
			options.credentialSelector.provider.toLowerCase() !== startupModelReference.provider.toLowerCase();
		// Selected-row cache provenance exists only for stored API-key rows. A hard
		// OAuth pin has no literal evidence to admit or validate against, so its
		// explicit model target is discovered through the pinned account's scoped
		// catalog instead of being rejected as a missing literal-cache target. An
		// unqualified --model takes its provider from a qualified --credential.
		const startupPinTarget =
			startupModelReference && startupCredentialSelector
				? {
						provider: startupModelReference.provider,
						modelId: startupModelReference.id,
						selector: startupCredentialSelector,
					}
				: options.model === undefined &&
						options.modelPattern &&
						!startupModelReference &&
						options.credentialSelector?.provider
					? {
							provider: options.credentialSelector.provider,
							modelId: options.modelPattern,
							selector: options.credentialSelector.selector,
						}
					: undefined;
		const startupPinSelectsOAuth =
			startupPinTarget !== undefined &&
			authStorage.getEffectiveCredentialType(startupPinTarget.provider, undefined, {
				owner: authStorageOwner,
				credentialSelector: startupPinTarget.selector,
			}) === "oauth";
		const startupCredentialSelectsOAuth = startupModelReference !== undefined && startupPinSelectsOAuth;
		const attemptedStartupCacheAdmission =
			startupModelReference !== undefined &&
			startupRegistryMutationAuthorized &&
			options.credentialSelector !== undefined &&
			!startupCredentialSelectsOAuth &&
			modelRegistry.requiresStoredLiteralCredentialCacheAdmission(
				startupModelReference.provider,
				startupModelReference.id,
			);
		if (attemptedStartupCacheAdmission) options.modelRegistryStartupMutation?.onAttempt();
		if (startupModelReference && startupCredentialSelector) {
			if (attemptedStartupCacheAdmission) {
				modelRegistry.admitCachedProviderForStoredLiteralCredential(
					startupModelReference.provider,
					startupCredentialSelector,
				);
			}
		}
		// Resolve the workspace tree through its runtime service. The compatibility
		// default starts the native scan at the legacy startup trigger; lazy mode
		// leaves the service idle until the first-turn prompt barrier. The native scan
		// returns both rendered-tree input and the AGENTS.md directory-context index.
		const STARTUP_SCAN_DEADLINE_MS = 5000;
		const workspaceTreeMode = settings.get("workspaceTree.mode");
		const emptyWorkspaceTree: WorkspaceTree = {
			rootPath: path.resolve(cwd),
			rendered: "",
			truncated: false,
			totalLines: 0,
			agentsMdFiles: [],
		};
		// With no ignore file read, no scan either; see `skipIgnoreFiles`. A confined root is
		// not scanned either: the host walker opens directories and ignore files by pathname,
		// so a directory swapped for an outside symlink would list outside the root.
		const noWorkspaceScan =
			trustedPromptOnly ||
			options.skipIgnoreFiles === true ||
			suppliedSessionManager?.isFilesystemConfined() === true;
		let workspaceTreePromise: Promise<WorkspaceTree> = options.workspaceTree
			? Promise.resolve(options.workspaceTree)
			: workspaceTreeMode === "lazy" || noWorkspaceScan
				? Promise.resolve(emptyWorkspaceTree)
				: logger.time("buildWorkspaceTree", () =>
						runtimeServices.workspaceTree.get("legacy-startup").then(runtime => runtime.snapshot),
					);
		workspaceTreePromise.catch(() => {});

		// Independent discoveries that depend only on cwd/agentDir — kicked off in parallel and awaited
		// at their respective consumer sites. Their work can overlap with model resolution, secret loading,
		// session-context build, tool creation, MCP discovery, and extension discovery.
		// Explicit content is caller-owned; automatic providers are not pinned to
		// the confinement root and must not run for confined sessions.
		const contextFilesResultPromise = options.contextFiles
			? Promise.resolve({ contextFiles: options.contextFiles, warnings: [] })
			: suppliedSessionManager?.isFilesystemConfined()
				? Promise.resolve({ contextFiles: [], warnings: [] })
				: logger.time("discoverContextFiles", loadContextFilesResultInternal, { cwd, agentDir, profileAuthority });
		contextFilesResultPromise.catch(() => {});
		const promptTemplatesPromise = options.promptTemplates
			? Promise.resolve(options.promptTemplates)
			: logger.time("discoverPromptTemplates", loadPromptTemplatesInternal, {
					cwd,
					agentDir,
					includeProject: !suppliedSessionManager?.isFilesystemConfined(),
				});
		promptTemplatesPromise.catch(() => {});
		const slashCommandsPromise = options.slashCommands ? Promise.resolve(options.slashCommands) : Promise.resolve([]);
		slashCommandsPromise.catch(() => {});

		// Initialize provider preferences from settings
		const { getConfiguredSearchProviderPreference, setPreferredSearchProvider, setSearchFallbackProviders } =
			await import("../web/search/provider");
		const { isConfigurableSearchProviderId } = await import("../web/search/types");
		const { applyConfiguredSearchTimeout } = await import("../web/search/providers/utils");
		const webSearchProvider = getConfiguredSearchProviderPreference(settings);
		setPreferredSearchProvider(webSearchProvider);
		const webSearchFallback = settings.get("web_search.fallback");
		if (Array.isArray(webSearchFallback)) {
			setSearchFallbackProviders(
				webSearchFallback.filter(value => typeof value === "string" && isConfigurableSearchProviderId(value)),
			);
		}
		applyConfiguredSearchTimeout(settings);

		sessionManager =
			suppliedSessionManager ??
			(await logger.time("sessionManager", async () => {
				// The mode comes from this session's settings, like createSessionManager's: a broker-launched
				// host or an embedding may have no global Settings.
				return SessionManager.create(
					cwd,
					SessionManager.managedDestination(cwd, agentDir),
					undefined,
					{
						surface: options.owner?.surface ?? sessionOwnerSurface(),
						mode: sessionOwnershipModeFor(settings.getGlobal("session.ownership.mode")),
					},
					false,
					options.spawnProvenance === undefined ? undefined : { spawnProvenance: options.spawnProvenance },
				);
			}));
		liveSessionManager = sessionManager;
		// List the root before anything runs host git: a resumed root may already hold
		// git config that an earlier confined session wrote. Its identity is pinned here,
		// before the model runs, and every tool, shell profile, and walk worker of the
		// session checks against that pin; a root that cannot be pinned starts nothing.
		if (sessionManager.isFilesystemConfined()) WorkspaceConfinement.forRoot(sessionManager.getCwd()).verifiedRoot();
		// Project plugins run with the language server's authority, outside the shell sandbox.
		const enableLsp = !sessionManager.isFilesystemConfined() && (options.enableLsp ?? true);
		const includeProjectPlugins = !sessionManager.isFilesystemConfined();
		const includeProjectPluginScope = includeProjectPlugins && !disableProjectPlugins;
		// A confined session loads no GJC plugin bundle at all (tools, hooks, system
		// appendices, MCP servers), project or user scope: the user's own install is
		// an operator grant that still runs outside the sandbox with the operator's
		// authority, and no CLI/SDK option names a specific plugin for this launch
		// the way `--mcp-config`/`--extension` name a specific file or path.
		const loadInstalledPlugins = options.loadGjcPlugins !== false && includeProjectPlugins;
		// The claim gate for the manager created here (a supplied one was checked on entry): `create`
		// claims its fresh id in the background, and enforce refuses a failed claim now, before any
		// write. The manager is ours, so it is closed; `create` wrote nothing.
		const createdClaims = sessionClaimSetOf(sessionManager);
		if (!suppliedSessionManager && createdClaims.claiming) {
			const refusal = await createdClaims.refusal();
			if (refusal) {
				await sessionManager.close();
				throw refusal;
			}
		}
		const logicalSessionId = sessionManager.getSessionId();
		// Fork-context seeds carry conversation content only, never provider identity:
		// a shared continuity id would make concurrent subagents present the same
		// session_id upstream, where session-owning transports reject the extra
		// downstreams (owner_busy) and degrade those turns to uncached HTTP.
		const providerSessionId = options.providerSessionId ?? logicalSessionId;
		// AsyncJobManager ownership is distinct from both the persisted logical
		// header and provider cache affinity. Managed child transcripts may share a
		// logical header, while unrelated top-level sessions may intentionally share
		// providerSessionId. Bind explicit provider scopes to the independently
		// persisted transcript path so ownership is collision-free and stable across
		// detached resume; ordinary sessions keep the transition-aware logical id.
		const sessionFile = sessionManager.getSessionFile();
		const asyncJobEndpointId = deriveAsyncJobEndpointId(
			options.providerSessionId === undefined ? undefined : providerSessionId,
			logicalSessionId,
			sessionFile,
		);
		const credentialSessionId = options.credentialSessionId ?? providerSessionId;
		// AuthStorage trims lease keys but looks up credentials by the original ID.
		// Check the final scope, which can also come from a reopened transcript.
		if (!credentialSessionId || credentialSessionId.trim() !== credentialSessionId)
			throw new Error("Credential scope must be non-empty and have no surrounding whitespace");
		credentialScopeId = credentialSessionId;

		const scopeAlreadyLeased = authStorage.hasCredentialScopeLease(credentialSessionId);
		authStorage.acquireCredentialScope(credentialSessionId);
		credentialScopeLeased = true;
		const activeCredentialStoreIdentity =
			authStorage.credentialStoreIdentity ?? startupAuthConfig?.credentialStoreIdentity;
		const activeBrokerIdentity = parseBrokerCredentialStoreIdentity(activeCredentialStoreIdentity);
		const activeBrokerIncarnation = activeBrokerIdentity?.incarnation;
		const activeCredentialStoreProvesNumericRows =
			activeCredentialStoreIdentity?.startsWith("broker:") !== true || activeBrokerIncarnation !== undefined;
		const persistedPinStoreIdentity = startupAuthConfig?.credentialPinStoreIdentity;
		const persistedPinStoreMatches = persistedPinStoreIdentity === activeCredentialStoreIdentity;
		const persistedBrokerPinIdentity = parseBrokerCredentialStoreIdentity(persistedPinStoreIdentity);
		// A legacy URL-only broker pin meeting an incarnated store, or an incarnated
		// persisted pin meeting a URL-only active store, still names the same broker
		// authority: fail closed rather than silently falling back to AUTO. A different
		// URL or a different known incarnation remains a different credential store.
		const persistedBrokerPinSameAuthority =
			persistedPinStoreIdentity?.startsWith("broker:") === true &&
			activeCredentialStoreIdentity !== undefined &&
			(activeCredentialStoreIdentity === persistedPinStoreIdentity ||
				(persistedBrokerPinIdentity !== undefined &&
					activeBrokerIdentity !== undefined &&
					persistedBrokerPinIdentity.url === activeBrokerIdentity.url &&
					(persistedBrokerPinIdentity.incarnation === undefined ||
						activeBrokerIdentity.incarnation === undefined)));
		const persistedNumericPinIsProven = persistedPinStoreMatches && activeCredentialStoreProvesNumericRows;
		let configuredPins = startupAuthConfig?.credentialPins ?? {};
		if (persistedPinStoreMatches && Object.keys(configuredPins).length > 0) {
			try {
				configuredPins = await reconcileFallbackCredentialPins(
					settings,
					configuredPins,
					(provider, brokerCredentialId) =>
						activeBrokerIncarnation
							? authStorage.resolveFallbackCredentialPin(provider, brokerCredentialId, activeBrokerIncarnation)
							: undefined,
					activeCredentialStoreIdentity,
				);
			} catch (error) {
				logger.warn(
					"Fallback credential pins could not be reconciled; re-pin with `gjc accounts pin <provider> <selector> --persistent` or select AUTO explicitly",
					{ error: error instanceof Error ? error.message : String(error) },
				);
			}
		}
		// Keep stale durable pins from being replaced by startup configuration;
		// AuthStorage retains their unavailable markers for request-time resolution.
		const staleDurableCredentialPins = new Set<string>();
		if (options.credentialSelector) {
			const provider = options.credentialSelector.provider ?? options.model?.provider;
			if (provider) applyCredentialSelector(credentialSessionId, provider, options.credentialSelector.selector);
		}
		const preferredCredentialProvider = options.preferredCredentialSelector
			? (options.preferredCredentialSelector.provider ??
				authStorage.resolveRuntimePreferredCredentialSelectorProvider(options.preferredCredentialSelector.selector))
			: undefined;
		if (options.preferredCredentialSelector && preferredCredentialProvider) {
			authStorage.setRuntimePreferredCredentialSelector(
				preferredCredentialProvider,
				options.preferredCredentialSelector.selector,
			);
		}
		// A runtime key or this registry's literal models.yml apiKey outranks an
		// unavailable pin; without one the provider stays blocked (never retargeted).
		const isCredentialPinBlocking = (provider: string): boolean =>
			isSessionCredentialPinBlocking(modelRegistry, provider, credentialSessionId);
		const modelApiKeyAvailability = new Map<string, boolean>();
		const getModelAvailabilityKey = (candidate: Model): string =>
			`${candidate.provider}\u0000${candidate.baseUrl ?? ""}`;
		const hasModelApiKey = async (candidate: Model): Promise<boolean> => {
			if (isCredentialPinBlocking(candidate.provider)) return false;
			const availabilityKey = getModelAvailabilityKey(candidate);
			const cached = modelApiKeyAvailability.get(availabilityKey);
			if (cached !== undefined) {
				return cached;
			}

			const credentialSelector = options.credentialSelector?.provider
				? undefined
				: options.credentialSelector?.selector;
			if (options.credentialSelector?.provider && options.credentialSelector.provider !== candidate.provider) {
				modelApiKeyAvailability.set(availabilityKey, false);
				return false;
			}
			// A preferred (soft) credential is always installed synchronously above, so
			// availability just needs to exclude candidates from a different provider —
			// `--prefer-credential` names one provider's account, and letting a
			// different-provider default model win here would silently strand the
			// preference.
			if (preferredCredentialProvider && preferredCredentialProvider !== candidate.provider) {
				modelApiKeyAvailability.set(availabilityKey, false);
				return false;
			}
			const key = await modelRegistry
				.getApiKey(candidate, credentialSessionId, { credentialSelector, applyAuthHeaders: false })
				.catch(error => {
					if (isCredentialPinBlocking(candidate.provider)) return undefined;
					if (credentialSelector) {
						logger.debug("Credential selector did not match model availability candidate", {
							provider: sanitizeProviderForLog(candidate.provider),
						});
						return undefined;
					}
					throw error;
				});
			const hasKey = Boolean(key) && (!credentialSelector || key !== kNoAuth);
			modelApiKeyAvailability.set(availabilityKey, hasKey);
			return hasKey;
		};

		// Load and create secret obfuscator early so resumed session state and prompt warnings
		// reflect actual loaded secrets, not just the setting toggle.
		let obfuscator: SecretObfuscator | undefined;
		let deobfuscateSessionContextFn: typeof import("../secrets").deobfuscateSessionContext | undefined;
		let obfuscateMessagesFn: typeof import("../secrets").obfuscateMessages | undefined;
		if (settings.get("secrets.enabled")) {
			const secrets = await import("../secrets");
			deobfuscateSessionContextFn = secrets.deobfuscateSessionContext;
			obfuscateMessagesFn = secrets.obfuscateMessages;
			const fileEntries = await logger.time("loadSecrets", secrets.loadSecrets, cwd, agentDir);
			const envEntries = secrets.collectEnvSecrets();
			const allEntries = [...envEntries, ...fileEntries];
			if (allEntries.length > 0) {
				obfuscator = secrets.createSecretObfuscator(allEntries);
			}
		}
		const secretsEnabled = obfuscator?.hasSecrets() === true;

		// Bind the runtime profile and active mask before projecting persisted messages into the agent.
		sessionManager.setRestartSeedProjectionPolicy(options.agentDir || settings.getAgentDir(), obfuscator);
		const existingSession = logger.time("loadSessionContext", () =>
			deobfuscateSessionContextFn
				? deobfuscateSessionContextFn(sessionManager.buildSessionContext(), obfuscator)
				: sessionManager.buildSessionContext(),
		);
		const existingBranch = logger.time("getSessionBranch", () => sessionManager.getBranch());
		const hasExistingSession = existingBranch.length > 0;
		const hasThinkingEntry = hasEffectiveThinkingLevelChange(existingBranch);
		const hasServiceTierEntry = existingBranch.some(entry => entry.type === "service_tier_change");

		// Apply inherited model profile ownership marker to subagent sessions when a parent provides one.
		// This must occur after computing hasExistingSession to avoid marking a fresh session as resumed.
		if (options.modelProfileOwnershipMarker !== undefined) {
			sessionManager.appendModelProfileOwnershipMarker(options.modelProfileOwnershipMarker);
		}

		for (const entry of existingBranch) {
			if (entry.type !== "custom" || entry.customType !== "auth-credential-pin") continue;
			const data = entry.data;
			if (!data || typeof data !== "object") continue;
			const record = data as {
				v?: unknown;
				scopeId?: unknown;
				provider?: unknown;
				pin?: unknown;
				credentialStoreIdentity?: unknown;
			};
			if (record.v !== 1 || record.scopeId !== credentialSessionId || typeof record.provider !== "string") continue;
			const pin = record.pin as { auto?: unknown; kind?: unknown; value?: unknown } | undefined;
			// Durable replay must never abort session startup: a pinned account may
			// have been removed, disabled, or deduplicated since the pin was written.
			// Preserve an unavailable marker on failure rather than silently retargeting
			// to another account; the user re-pins or picks AUTO.
			try {
				if (pin?.auto === true) {
					authStorage.setSessionCredentialAuto(record.provider, credentialSessionId);
					staleDurableCredentialPins.delete(resolveOAuthStorageProvider(record.provider));
				} else if (
					pin &&
					(pin.kind === "id" ||
						pin.kind === "email" ||
						pin.kind === "account" ||
						pin.kind === "project" ||
						pin.kind === "org") &&
					typeof pin.value === "string"
				) {
					if (
						pin.kind === "id" &&
						(!activeCredentialStoreIdentity ||
							!activeCredentialStoreProvesNumericRows ||
							parseCredentialStoreIdentity(record.credentialStoreIdentity) !== activeCredentialStoreIdentity)
					) {
						throw new Error("Durable numeric credential pin authority changed");
					}
					authStorage.setSessionCredentialSelector(
						credentialSessionId,
						record.provider,
						{
							kind: pin.kind,
							value: pin.value,
						},
						authStorageOwner,
					);
					staleDurableCredentialPins.delete(resolveOAuthStorageProvider(record.provider));
				}
			} catch {
				const unavailableSelector: AuthCredentialSelector | undefined =
					pin &&
					(pin.kind === "id" ||
						pin.kind === "email" ||
						pin.kind === "account" ||
						pin.kind === "project" ||
						pin.kind === "org") &&
					typeof pin.value === "string"
						? { kind: pin.kind, value: pin.value }
						: undefined;
				// A newer stale pin must not leave an earlier replayed selector active.
				authStorage.clearSessionCredentialSelector(record.provider, credentialSessionId);
				if (unavailableSelector) {
					authStorage.markSessionCredentialUnavailable(credentialSessionId, record.provider, unavailableSelector);
				}
				staleDurableCredentialPins.add(resolveOAuthStorageProvider(record.provider));
			}
		}
		if (staleDurableCredentialPins.size > 0) {
			logger.warn(
				"Stale durable credential pin discarded; re-pin with `gjc accounts pin <provider> <selector> --persistent` or select AUTO explicitly",
				{
					providers: [...staleDurableCredentialPins].map(sanitizeProviderForLog),
				},
			);
		}
		if (!scopeAlreadyLeased) {
			for (const [provider, rawSelector] of Object.entries(configuredPins)) {
				if (staleDurableCredentialPins.has(resolveOAuthStorageProvider(provider))) continue;
				if (
					authStorage.hasSessionCredentialSelector(provider, credentialSessionId) ||
					authStorage.hasSessionCredentialAuto(provider, credentialSessionId)
				)
					continue;
				const selector = parsePersistedCredentialSelector(rawSelector);
				if (!selector) continue;
				if (selector.kind === "id") {
					if (!persistedPinStoreMatches && !persistedBrokerPinSameAuthority) {
						logger.warn("Numeric persistent credential pin discarded after credential-store authority changed", {
							provider: sanitizeProviderForLog(provider),
						});
						continue;
					}
					if (!persistedNumericPinIsProven) {
						authStorage.clearSessionCredentialSelector(provider, credentialSessionId);
						authStorage.markSessionCredentialUnavailable(credentialSessionId, provider, selector);
						logger.warn(
							"Configured numeric credential pin cannot be verified against the active credential store; re-pin with `gjc accounts pin <provider> <selector> --persistent` or select AUTO explicitly",
							{
								provider: sanitizeProviderForLog(provider),
							},
						);
						continue;
					}
				}
				// A configured pin outlives the account it names: the row may since have
				// been removed or disabled (for example after a failed OAuth refresh).
				// Like durable replay above, that must block only this provider, never
				// abort startup for a session whose model authenticates elsewhere.
				try {
					applyCredentialSelector(credentialSessionId, provider, selector);
				} catch {
					authStorage.clearSessionCredentialSelector(provider, credentialSessionId);
					authStorage.markSessionCredentialUnavailable(credentialSessionId, provider, selector);
					// The selector may carry an email or account id; log the provider only.
					logger.warn(
						"Configured credential pin is unavailable; re-pin with `gjc accounts pin <provider> <selector> --persistent` or select AUTO explicitly",
						{
							provider: sanitizeProviderForLog(provider),
						},
					);
				}
			}
		}
		// Replay may have overwritten the explicit selection, including an unqualified
		// pin whose provider comes from a concrete model. Restore it before discovery.
		const pinProvider =
			options.credentialSelector?.provider ??
			options.model?.provider ??
			(startupPinSelectsOAuth ? startupPinTarget?.provider : undefined);
		if (options.credentialSelector && pinProvider)
			applyCredentialSelector(credentialSessionId, pinProvider, options.credentialSelector.selector);
		let deferredModelProviders: Set<string> | undefined;
		if (options.embeddedModelSelectors && (!options.credentialSelector || pinProvider)) {
			// A targetless cache reload must not renew every configured OAuth account.
			const target = pinProvider ?? startupModelReference?.provider ?? preferredCredentialProvider;
			const defaultSelector = normalizeModelSelectorValue(settings.getModelRole("default"))[0];
			const defaultProvider = defaultSelector && parseModelString(defaultSelector)?.provider;
			const startupProvider = target ?? defaultProvider;
			if (
				startupProvider &&
				(target || authStorage.resolveEffectiveCredentialSelector(startupProvider, credentialSessionId))
			) {
				await modelRegistry.refreshProvider(startupProvider, "offline", credentialSessionId);
			} else
				await modelRegistry.refresh("offline", credentialSessionId, undefined, undefined, { refreshOAuth: false });
			// An explicit OAuth pattern is resolved by the pinned-account path below.
			// A literal selector must pass stored-cache admission, not trigger a fetch.
			let selectors = options.embeddedModelSelectors;
			if (options.credentialSelector && (options.model || options.modelPattern)) {
				selectors = selectors.filter(selector => {
					const provider = parseModelString(selector)?.provider.toLowerCase();
					if (!provider || provider !== target?.toLowerCase()) return true;
					// A cached startup model says nothing about other roles on that account.
					// Keep the provider eligible for scoped lookup when a role is actually used.
					deferredModelProviders ??= new Set();
					deferredModelProviders.add(provider);
					return false;
				});
			} else if (!options.model && options.modelPattern && startupModelReference) {
				selectors = [options.modelPattern, ...selectors];
			}
			try {
				// Configured roles and fallbacks still need their catalogs, but must not rotate unrelated tokens.
				await refreshMissingQualifiedModelProviders(
					selectors,
					{
						getAvailable: id => modelRegistry.getAvailable(id),
						getRefreshableProviders: () => modelRegistry.getRefreshableProviders(),
						refreshProvider: (provider, strategy, id) => {
							if (provider.toLowerCase() === startupProvider?.toLowerCase()) {
								return modelRegistry.refreshProvider(provider, strategy, id);
							}
							if (authStorage.hasOAuth(provider) || authStorage.hasSessionCredentialAuto(provider, id)) {
								deferredModelProviders ??= new Set();
								deferredModelProviders.add(provider.toLowerCase());
							}
							return modelRegistry.refreshProvider(provider, strategy, id, { refreshOAuth: false });
						},
					},
					credentialSessionId,
				);
			} catch {
				// Resolution below remains authoritative; never retry through a different account.
				logger.debug("Workspace model discovery failed");
			}
		}
		if (!options.modelRegistry && !attemptedStartupCacheAdmission) {
			// Match the CLI's awaited startup discovery: the background refresh below
			// is not a readiness barrier, so resolving a fresh configured default first
			// can reject a model that the provider would discover moments later.
			const startupModelSelectors = resolveStartupModelRefreshSelectors(
				{
					model: options.modelPattern ?? (options.model ? formatModelString(options.model) : undefined),
					credential: options.credentialSelector ? "session" : undefined,
					resume: hasExistingSession,
					hasStartupProfile: Boolean(options.activeModelProfile || settings.get("modelProfile.default")),
				},
				settings,
			);
			await refreshMissingQualifiedModelProviders(startupModelSelectors, modelRegistry, credentialSessionId);
			startOptionalModelRefresh(modelRegistry, credentialSessionId, options.deferOptionalModelRefresh === true);
		}
		if (
			startupPinSelectsOAuth &&
			startupPinTarget &&
			(startupRegistryMutationAuthorized || options.embeddedModelSelectors !== undefined) &&
			!modelRegistry.find(startupPinTarget.provider, startupPinTarget.modelId, credentialSessionId)
		) {
			// The CLI skips its unscoped startup discovery under --credential so another
			// account never answers for the pin. Discover a missing explicit target
			// here, through the pinned account only, before it is validated below.
			// Discovery only peeks stored tokens, so resolve the pinned row first: an
			// expired access token is refreshed here, exactly as the first request
			// would, instead of leaving the target undiscovered and rejected.
			try {
				await modelRegistry.getApiKeyForProvider(startupPinTarget.provider, credentialSessionId, undefined, {
					applyAuthHeaders: false,
				});
			} catch {
				// Lookup errors can contain the original account selector.
				logger.debug("Pinned startup credential did not resolve before model discovery", {
					provider: sanitizeProviderForLog(startupPinTarget.provider),
				});
			}
			await refreshMissingQualifiedModelProviders(
				`${startupPinTarget.provider}/${startupPinTarget.modelId}`,
				modelRegistry,
				credentialSessionId,
			);
		}

		const hasExplicitModel = options.model !== undefined || options.modelPattern !== undefined;
		const resumeModelBehavior = settings.get("session.resumeModelBehavior");
		const persistedDefaultChain = existingSession.configuredModelChains.default;
		// Commit generation the pre-extension model resolution started under. Capture it before the
		// catalog snapshot below: a provider commit queued while the catalog is read or extensions load
		// moves the configuration beneath the selection, so a fallback picked afterwards was never
		// selected against the configuration this startup began with.
		const preExtensionCommitGeneration = modelRegistry.savedModelCommitGeneration;
		const pendingAtBaseline = modelRegistry.hasPendingSavedModelCommit();
		const settingsDefaultEntries = normalizeModelSelectorValue(settings.getModelRole("default"));
		const roleWrites = settings.getGlobal("modelProfile.roleWrites");
		const materializationReceiptDigest = readDurableModelProfileMaterializationReceipt(roleWrites);
		const persistedChainEntryId =
			materializationReceiptDigest !== undefined
				? sessionManager.getModelProfileMaterializationKey(existingBranch)
				: undefined;
		const interruptedMaterialization = isInterruptedModelProfileMaterialization({
			sessionId: sessionManager.getSessionId(),
			transcriptIdentity: modelProfileMaterializationTranscriptIdentity(sessionManager.getSessionFile()),
			legacyTranscriptIdentity: sessionManager.getModelProfileMaterializationTranscriptIdentity(),
			persistedChain: persistedDefaultChain,
			persistedChainEntryId,
			ownership: materializationReceiptDigest !== undefined ? readDurableModelProfileOwnership(settings) : undefined,
			receiptDigest: materializationReceiptDigest,
			currentDefaultEntries: settingsDefaultEntries,
		});
		const defaultModelEntries =
			resumeModelBehavior === "useCurrentDefault"
				? []
				: interruptedMaterialization
					? settingsDefaultEntries
					: persistedDefaultChain?.entries && persistedDefaultChain.entries.length > 0
						? persistedDefaultChain.entries
						: existingSession.models.default
							? [existingSession.models.default]
							: [];
		// Only this startup path restores a saved chain (reserved or not). Explicit models skip the
		// lookup and a fresh session has no chain, so the pre-extension generation is not their baseline.
		const restoresSavedChain = !hasExplicitModel && hasExistingSession && defaultModelEntries.length > 0;
		// Queue admission, not reload completion, increments the generation. A failed or
		// in-flight commit can therefore already belong to the baseline captured above.
		const sharedRestore = restoresSavedChain && !savedModelProviderMutationAllowed;
		if (sharedRestore && modelRegistry.savedModelCommitGeneration === preExtensionCommitGeneration)
			await modelRegistry.waitForSavedModelCommit();
		// An opt-in resume holds a registry reservation from saved-model cleanup through
		// selection, so another context's refresh cannot republish its rows in between.
		// Extension loading runs unreserved; late recovery reserves and cleans again.
		let revalidateOnLateRestore = false;
		// A provider-setup commit's reload waits for this reservation, so restore-owned cleanup and
		// discovery check for it right before each admission: one queued behind it would deadlock.
		const savedModelCommitPending = (): boolean => modelRegistry.hasPendingSavedModelCommit();
		// The commit generation `model` is known current for: set by the acquisition before selection
		// and by each exact rebind, never by late recovery, whose catalog may hold a previous endpoint's
		// cached rows. Any commit since then makes the final check rebind `model` or fail closed.
		let selectedCommitGeneration: number | undefined;
		// A selecting restore acquired across a commit reload or restarted after one: the reload or the
		// first attempt may have cached a previous endpoint's rows, which cleanup and discovery skip.
		// Cleared only by an exact rebind with current-endpoint evidence.
		// A process can die after the atomic rename but before the registry publishes the reload.
		// Only the exact on-disk generation carries that interruption into a fresh registry.
		const restoreConfig = restoresSavedChain && !pendingAtBaseline ? modelRegistry.getModelsConfigPath() : undefined;
		const restoreFileGeneration = providerConfigGeneration(restoreConfig);
		const markerWasPending = providerReloadPending(restoreConfig);
		let recoveryCurrent: (() => boolean) | undefined;
		// CLI background discovery starts only after creation succeeds. Recover before taking
		// a restore reservation; a live writer or a replacement marker still blocks fallback.
		if (
			markerWasPending &&
			restoreConfig &&
			!options.preferredCredentialSelector &&
			options.modelRegistryStartupMutation?.owner === "cli-root" &&
			!options.credentialSelector &&
			!options.embeddedModelSelectors &&
			!savedModelCommitPending()
		) {
			await modelRegistry.refresh("online-if-uncached", credentialSessionId, undefined, undefined, {
				recoveryProviders: new Set(
					defaultModelEntries.map(entry => {
						// The reload itself can change role bindings before selection.
						if (entry.startsWith("pi/")) return "*";
						// Globs and route suffixes can also match a raw ID under another provider.
						// Only a plain, qualified literal proves a failed gateway is unrelated.
						return /^([a-z0-9._-]+)\/[a-z0-9._-]+$/i.exec(entry)?.[1].toLowerCase() ?? "*";
					}),
				),
				onRecovered: current => {
					recoveryCurrent = current;
				},
			});
		}
		const markerUnresolved = (): boolean => markerWasPending && recoveryCurrent?.() !== true;
		let selectionInterrupted = sharedRestore && pendingAtBaseline;
		// Selector that produced the restored saved-chain model, so a commit-interrupted restore can
		// validate the model under that entry's semantics (concrete id, fallback entry, or glob).
		let restoredSavedSelector: string | undefined;
		const restoreSavedModelProviders = async (selectors: readonly string[], discover: boolean): Promise<boolean> => {
			if (!savedModelProviderMutationAllowed) return true;
			const providers = new Set(selectors.map(entry => parseModelString(entry)?.provider));
			for (const provider of providers) {
				if (!provider) continue;
				if (savedModelCommitPending()) return false;
				const removed = await modelRegistry.invalidateUnscopedSavedModels(provider, credentialSessionId);
				// Extension loading may have replaced even the usable same-provider fallback.
				if (revalidateOnLateRestore && removed && !discover) {
					await refreshMissingQualifiedModelProviders(
						selectors.filter(entry => parseModelString(entry)?.provider === provider),
						modelRegistry,
						credentialSessionId,
						savedModelCommitPending,
					);
				}
			}
			if (discover)
				await refreshMissingQualifiedModelProviders(
					selectors,
					modelRegistry,
					credentialSessionId,
					savedModelCommitPending,
				);
			return !savedModelCommitPending();
		};
		const beginSavedModelRestore = async (
			selectors: readonly string[] = defaultModelEntries,
			discover = false,
			selecting = false,
		): Promise<void> => {
			if (!savedModelProviderMutationAllowed) return;
			for (;;) {
				// Acquisition waits for pending commit reloads and rejects if the latest one failed. A commit
				// reload pending at or landing during acquisition may republish an old endpoint's cached rows.
				const generation = modelRegistry.savedModelCommitGeneration;
				const commitPending = savedModelCommitPending();
				releaseSavedModelRestore = await modelRegistry.reserveSavedModelRestore(credentialSessionId);
				if (selecting) selectedCommitGeneration = modelRegistry.savedModelCommitGeneration;
				if (selecting && (commitPending || selectedCommitGeneration !== generation)) selectionInterrupted = true;
				if (await restoreSavedModelProviders(selectors, discover)) break;
				// Let the commit reload run, then restart against the descriptors it published.
				endSavedModelRestore();
				discover = true;
				if (selecting) selectionInterrupted = true;
			}
			revalidateOnLateRestore = true;
		};
		const commitSinceSelection = (): boolean => {
			const baseline = selectedCommitGeneration ?? (restoresSavedChain ? preExtensionCommitGeneration : undefined);
			return baseline !== undefined && modelRegistry.savedModelCommitGeneration !== baseline;
		};
		const savedModelCommitChanged = (): boolean => selectionInterrupted || commitSinceSelection();
		const endSavedModelRestore = (): void => {
			releaseSavedModelRestore?.();
			releaseSavedModelRestore = undefined;
		};
		// A bare saved alias has no provider prefix for discovery; its persisted scalar default
		// names the provider whose endpoint must be refreshed before the alias can resolve.
		const restoreDiscoverySelectors = (selectors: readonly string[]): readonly string[] => {
			const fallback = existingSession.models.default;
			if (!fallback || !parseModelString(fallback) || !selectors.some(selector => !parseModelString(selector)))
				return selectors;
			return [...selectors, fallback];
		};
		// Persisted session profiles may have non-default role or override selectors on
		// providers absent from the saved default chain. Discover those providers before the
		// live profile restore preflights every role binding.
		const persistedProfileDiscoverySelectors = (): string[] => {
			const selectors = new Set<string>();
			const add = (value: Parameters<typeof normalizeModelSelectorValue>[0] | null | undefined): void => {
				if (value === null || value === undefined) return;
				for (const selector of normalizeModelSelectorValue(value)) selectors.add(selector);
			};
			const state = existingSession.sessionModelProfileState;
			if (state) {
				add(state.presetRoles?.defaultSelector);
				for (const value of Object.values(state.presetRoles?.modelRoles ?? {})) add(value);
				for (const value of Object.values(state.presetRoles?.agentModelOverrides ?? {})) add(value);
				for (const value of Object.values(state.roleOverrides.modelRoles)) add(value);
				for (const value of Object.values(state.roleOverrides.agentModelOverrides)) add(value);
			}
			for (const chain of Object.values(existingSession.configuredModelChains)) add(chain.entries);
			const profiles = modelRegistry.getModelProfiles();
			const rawPreset =
				state?.sessionScoped === true
					? state.preset
					: existingSession.configuredModelChains.default?.origin === "profile-activation"
						? existingSession.configuredModelChains.default.identity
						: undefined;
			const resolvedPreset = rawPreset ? resolveModelProfileName(rawPreset, profiles) : undefined;
			const definition = resolvedPreset ? profiles.get(resolvedPreset) : undefined;
			if (definition) {
				const bindings = resolveProfileBindings(definition);
				add(bindings.defaultSelector);
				for (const value of Object.values(bindings.modelRoles)) add(value);
				for (const value of Object.values(bindings.agentModelOverrides)) add(value);
			}
			return [...selectors];
		};
		const profileDiscoverySelectors =
			!interruptedMaterialization && resumeModelBehavior !== "useCurrentDefault"
				? persistedProfileDiscoverySelectors()
				: [];
		const resumeDiscoverySelectors = restoreDiscoverySelectors([
			...new Set([...defaultModelEntries, ...profileDiscoverySelectors]),
		]);
		const deferredDiscovery = deferredModelProviders;
		const awaitedDiscoverySelectors = deferredDiscovery?.size
			? resumeDiscoverySelectors.filter(selector => {
					const provider = parseModelString(selector)?.provider;
					return provider === undefined || !deferredDiscovery.has(provider.toLowerCase());
				})
			: resumeDiscoverySelectors;
		if (
			savedModelProviderMutationAllowed &&
			(!options.credentialSelector || options.credentialSelector.provider) &&
			!hasExplicitModel &&
			hasExistingSession &&
			awaitedDiscoverySelectors.length > 0
		) {
			// Discover after credential replay but before taking the default-role snapshot: the
			// configured default may itself be the model this lookup makes available.
			if (options.refreshSavedModelProviders === true)
				await beginSavedModelRestore(awaitedDiscoverySelectors, true, true);
			else
				await refreshMissingQualifiedModelProviders(awaitedDiscoverySelectors, modelRegistry, credentialSessionId);
		}
		const modelMatchPreferences = {
			usageOrder: settings.getStorage()?.getModelUsageOrder(),
		};
		const persistedProfiles = modelRegistry.getModelProfiles();
		const resolvedInheritedProfileName = options.activeModelProfile
			? resolveModelProfileName(options.activeModelProfile, persistedProfiles)
			: undefined;
		const acceptedInheritedProfileName =
			resolvedInheritedProfileName && persistedProfiles.has(resolvedInheritedProfileName)
				? resolvedInheritedProfileName
				: undefined;
		const inheritedProfileOwnsDefault = acceptedInheritedProfileName
			? resolveProfileBindings(persistedProfiles.get(acceptedInheritedProfileName)!).defaultSelector !== undefined
			: false;
		const settingsProfileAliasIntent: { aliasIntent: "preset-equivalent" } | undefined = inheritedProfileOwnsDefault
			? { aliasIntent: "preset-equivalent" }
			: undefined;
		// Capture before catalog reads, not when a fallback is finally assigned after async work.
		const captureFallbackListings = () => (sharedRestore ? modelRegistry.captureSavedModelListings() : undefined);
		const settingsListings = captureFallbackListings();
		let fallbackListingsCurrent: ((provider: string) => boolean) | undefined;
		const allowedModels = await logger.time("resolveAllowedModels", () =>
			resolveAllowedModels(modelRegistry, settings, modelMatchPreferences, credentialSessionId),
		);
		const defaultRoleSpec = logger.time("resolveDefaultModelRole", () =>
			resolveModelRoleValue(settings.getModelRole("default"), allowedModels, {
				settings,
				matchPreferences: modelMatchPreferences,
				modelRegistry,
				...(settingsProfileAliasIntent ?? {}),
				sessionId: providerSessionId,
				credentialSessionId,
			}),
		);
		const configuredDefaultPatterns = normalizeModelSelectorValue(settings.getModelRole("default"));
		let model = options.model;
		let modelFromSavedChain = false;
		// Commit generation at which `model` was chosen. A commit between restore acquisition and
		// this selection means an out-of-chain fallback was picked under a moved configuration.
		let modelSelectedCommitGeneration: number | undefined =
			model !== undefined ? modelRegistry.savedModelCommitGeneration : undefined;
		// The API of the selected model, preserved even when late recovery re-resolves the same
		// provider/id under a changed provider configuration; the final rebind must match it.
		let modelSelectedApi: Api | undefined = model?.api;
		let modelFallbackMessage: string | undefined;
		if (!hasExplicitModel && configuredDefaultPatterns.length > 0 && !defaultRoleSpec.model) {
			modelFallbackMessage = `Model ${configuredDefaultPatterns.join(" -> ")} not found`;
		}
		const persistedProfileName =
			!interruptedMaterialization && persistedDefaultChain?.origin === "profile-activation"
				? persistedDefaultChain.identity
				: undefined;
		const resolvedPersistedProfileName = persistedProfileName
			? resolveModelProfileName(persistedProfileName, persistedProfiles)
			: undefined;
		const acceptedPersistedProfileName =
			resolvedPersistedProfileName &&
			persistedProfiles.has(resolvedPersistedProfileName) &&
			(!acceptedInheritedProfileName || acceptedInheritedProfileName === resolvedPersistedProfileName) &&
			resumeModelBehavior !== "useCurrentDefault"
				? resolvedPersistedProfileName
				: undefined;
		const persistedProfileOwnsDefault = acceptedPersistedProfileName
			? resolveProfileBindings(persistedProfiles.get(acceptedPersistedProfileName)!).defaultSelector !== undefined
			: false;
		let startupActiveModelProfile =
			acceptedInheritedProfileName ??
			(!hasExplicitModel && acceptedPersistedProfileName ? acceptedPersistedProfileName : undefined);
		// Auth-filtered catalogs hide models whose durable pin is unavailable.
		// Distinguish those registered selectors from genuinely missing models before
		// deciding whether recovery or a generic missing-model warning applies.
		const markUnavailableSavedSelectors = (skips: Array<{ selector: string; reason: string }>): void => {
			for (const skip of skips) {
				if (skip.reason !== "unknown_model") continue;
				const parsed = parseModelString(skip.selector);
				if (
					parsed &&
					isCredentialPinBlocking(parsed.provider) &&
					modelRegistry.find(parsed.provider, parsed.id, credentialSessionId)
				) {
					skip.reason = "credential_unavailable";
				}
			}
		};
		// A saved chain's head is an identity boundary when its credential pin is
		// unavailable, even if the head is not registered until extensions load.
		const savedHeadPinBlocked = (): boolean => {
			const head = defaultModelEntries[0] ? parseModelString(defaultModelEntries[0]) : undefined;
			return head !== undefined && isCredentialPinBlocking(head.provider);
		};
		let savedDefaultWasUnresolved = false;
		let savedDefaultCredentialUnavailable = false;
		let savedDefaultModelNotAvailable = false;
		let savedDefaultModelProvider: string | undefined;
		let deferredMissingSessionRecovery = false;
		let retainedRecoveryBindingsAfterLateRestore = false;
		// Provider/id the provisional preset recovery selected before extension loading, and the commit
		// generation it was chosen at. Late recovery resolving the same model did not choose it after a
		// commit, so it keeps the earlier selection generation and exact-rebinds through the final guard
		// instead of failing closed.
		let provisionalRecoveryModel: { provider: string; id: string; api: Api } | undefined;
		let provisionalRecoveryCommitGeneration: number | undefined;
		// Late recovery accepted a fallback other than the provisional one after a commit landed. It was
		// not selected before the configuration moved, so the final guard fails closed instead of
		// admitting a model the saved transcript never named.
		let postCommitFallbackSelected = false;
		let recoveredSessionDefault:
			| {
					entries: string[];
					profileName: string;
					activeIndex: number;
					thinkingLevel?: ThinkingLevel;
					explicitThinkingLevel: boolean;
					skips: Array<{ selector: string; reason: string }>;
			  }
			| undefined;
		let recoveredMaterializationDefaultChain:
			| {
					entries: string[];
					activeIndex: number;
					skips: Array<{ selector: string; reason: string }>;
			  }
			| undefined;
		// Bind profile recovery's commit generation to the exact catalog snapshot it selects from,
		// after asynchronous credential preflight, instead of an earlier preflight-start generation.
		const resolveMissingSessionModelRecoveryWithSnapshot = async (
			options: Omit<Parameters<typeof resolveMissingSessionModelRecovery>[0], "modelRegistry">,
		): Promise<{
			recovery: Awaited<ReturnType<typeof resolveMissingSessionModelRecovery>>;
			commitGeneration: number;
			listings: ((provider: string) => boolean) | undefined;
		}> => {
			const listings = captureFallbackListings();
			let snapshotGeneration: number | undefined;
			const snapshotRegistry = new Proxy(modelRegistry, {
				get(target, property) {
					if (property === "getAvailable") {
						return (...args: Parameters<ModelRegistry["getAvailable"]>) => {
							const generation = target.savedModelCommitGeneration;
							const models = target.getAvailable(...args);
							if (snapshotGeneration === undefined) snapshotGeneration = generation;
							return models;
						};
					}
					const value = Reflect.get(target, property, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			}) as ModelRegistry;
			const fallbackGeneration = modelRegistry.savedModelCommitGeneration;
			const recovery = await resolveMissingSessionModelRecovery({ ...options, modelRegistry: snapshotRegistry });
			return { recovery, commitGeneration: snapshotGeneration ?? fallbackGeneration, listings };
		};
		const chainProviders = (selectors: readonly string[], ...providers: string[]): string[] => {
			const result = new Set(providers);
			for (const selector of restoreDiscoverySelectors(selectors)) {
				const provider = parseModelString(selector)?.provider;
				if (provider) result.add(provider);
			}
			return [...result];
		};
		const savedProviders = sharedRestore ? chainProviders(defaultModelEntries) : [];
		let savedListingsCurrent: (() => boolean) | undefined;
		const resolveSavedDefault = async (initialAllowed?: Model<Api>[]) => {
			for (let attempt = 0; attempt < 3; attempt++) {
				// The first available entry cannot tell us which earlier providers are still listing.
				const current = sharedRestore
					? await modelRegistry.waitForSavedModelListings(...savedProviders)
					: undefined;
				if (current && !current()) continue;
				const generation = modelRegistry.savedModelCommitGeneration;
				let allowed = interruptedMaterialization ? initialAllowed : undefined;
				if (interruptedMaterialization && !allowed) {
					allowed = await resolveAllowedModels(
						modelRegistry,
						settings,
						modelMatchPreferences,
						credentialSessionId,
					);
				}
				const resolution = await resolveModelChainWithAuth(
					savedHeadPinBlocked() ? defaultModelEntries.slice(0, 1) : defaultModelEntries,
					allowed ? allowedModelChainRegistry(modelRegistry, allowed) : modelRegistry,
					settings,
					credentialSessionId,
					{
						managedFallback: defaultModelEntries.length > 1,
						canonicalSessionId: providerSessionId,
						isCredentialUnavailable: isCredentialPinBlocking,
						...(interruptedMaterialization ? { chatRoleFilter: "chat" as const } : {}),
						...(persistedProfileOwnsDefault ? { aliasIntent: "preset-equivalent" as const } : {}),
					},
				);
				// An alias or unqualified selector can resolve outside the parsed provider set.
				// Repeat with the actual provider fenced before reading its catalog.
				const actualProvider = resolution.model?.provider;
				if (
					current &&
					actualProvider &&
					!savedProviders.some(id => id.toLowerCase() === actualProvider.toLowerCase())
				) {
					savedProviders.push(actualProvider);
					continue;
				}
				if (current && !current()) continue;
				return { resolution, generation, current };
			}
			throw new Error("Model listings repeatedly changed while resolving the saved model.");
		};
		// If session has data, restore its configured default chain rather than the
		// scalar runtime model, which may be a stale fallback from the prior run.
		if (!hasExplicitModel && !model && hasExistingSession && defaultModelEntries.length > 0) {
			await logger.time("restoreSessionModel", async () => {
				const {
					resolution: restoredDefaultResolution,
					generation: restoredDefaultCommitGeneration,
					current,
				} = await resolveSavedDefault(sharedRestore ? undefined : allowedModels);
				savedListingsCurrent = current;
				markUnavailableSavedSelectors(restoredDefaultResolution.skips);
				if (savedHeadPinBlocked()) {
					restoredDefaultResolution.model = undefined;
					restoredDefaultResolution.skips = [
						{ selector: defaultModelEntries[0], reason: "credential_unavailable" },
					];
				}
				model = restoredDefaultResolution.model;
				restoredSavedSelector = model ? defaultModelEntries[restoredDefaultResolution.activeIndex] : undefined;
				modelFromSavedChain = model !== undefined;
				modelSelectedCommitGeneration = model === undefined ? undefined : restoredDefaultCommitGeneration;
				modelSelectedApi = model?.api;
				// Track if the model was successfully resolved before preference filtering
				const savedModelWasResolved = !!model;
				savedDefaultCredentialUnavailable =
					!model && restoredDefaultResolution.skips.some(skip => skip.reason === "credential_unavailable");
				if (savedDefaultCredentialUnavailable) {
					modelFallbackMessage =
						"Saved session credential is unavailable. Re-pin a credential or select AUTO explicitly.";
				}
				// A restored session model from a different provider than an active
				// `--prefer-credential` preference is discarded rather than kept: the
				// preference names one provider's account, and silently resuming on
				// another provider would strand it without any error.
				if (model && preferredCredentialProvider && model.provider !== preferredCredentialProvider) {
					model = undefined;
					restoredSavedSelector = undefined;
					modelFromSavedChain = false;
					modelSelectedCommitGeneration = undefined;
					modelSelectedApi = undefined;
				}
				if (model && interruptedMaterialization) {
					recoveredMaterializationDefaultChain = {
						entries: [...defaultModelEntries],
						activeIndex: restoredDefaultResolution.activeIndex,
						skips: [...restoredDefaultResolution.skips],
					};
				}
				savedDefaultWasUnresolved = !model;
				if (!model && resumeModelBehavior !== "useCurrentDefault") {
					try {
						const {
							recovery,
							commitGeneration: recoveryCommitGeneration,
							listings,
						} = await resolveMissingSessionModelRecoveryWithSnapshot({
							settings,
							defaultEntries: defaultModelEntries,
							skips: restoredDefaultResolution.skips,
							savedDefault: existingSession.models.default,
							credentialSessionId,
							...(persistedProfileOwnsDefault ? { aliasIntent: "preset-equivalent" as const } : {}),
							...(modelMatchPreferences.usageOrder ? { usageOrder: modelMatchPreferences.usageOrder } : {}),
						});
						deferredMissingSessionRecovery = true;
						if (
							recovery?.model &&
							(!preferredCredentialProvider || recovery.model.provider === preferredCredentialProvider)
						) {
							model = recovery.model;
							restoredSavedSelector = undefined;
							modelFromSavedChain = false;
							fallbackListingsCurrent = listings;
							modelSelectedCommitGeneration = recoveryCommitGeneration;
							modelSelectedApi = recovery.model.api;
							provisionalRecoveryModel = {
								provider: recovery.model.provider,
								id: recovery.model.id,
								api: recovery.model.api,
							};
							provisionalRecoveryCommitGeneration = recoveryCommitGeneration;
							recoveredSessionDefault = recovery;
							startupActiveModelProfile = undefined;
							modelFallbackMessage =
								"Saved session model is no longer registered; restored the durable default preset instead.";
						}
					} catch {
						deferredMissingSessionRecovery = true;
					}
				}
				// Only mark the model as unavailable if it actually failed to resolve,
				// not if it was discarded due to explicit preferred provider mismatch.
				if (
					!model &&
					!savedModelWasResolved &&
					!restoredDefaultResolution.skips.some(skip => skip.reason === "credential_unavailable")
				) {
					modelFallbackMessage = `Could not restore model ${defaultModelEntries.join(" -> ")}`;
					savedDefaultModelNotAvailable = true;
					if (defaultModelEntries.length > 0) {
						const head = parseModelString(defaultModelEntries[0]);
						if (head) {
							savedDefaultModelProvider = head.provider;
						}
					}
				}
			});
		}
		endSavedModelRestore();

		// A current-default resume has no saved-model restore. Resolve the receipt's chain
		// independently so a rejected chain does not suppress normal provider selection.
		if (interruptedMaterialization && resumeModelBehavior === "useCurrentDefault" && !hasExplicitModel && !model) {
			const resolved = await resolveModelChainWithAuth(
				settingsDefaultEntries,
				allowedModelChainRegistry(modelRegistry, allowedModels),
				settings,
				credentialSessionId,
				{
					managedFallback: settingsDefaultEntries.length > 1,
					canonicalSessionId: providerSessionId,
					isCredentialUnavailable: isCredentialPinBlocking,
					chatRoleFilter: "chat",
				},
			);
			if (
				resolved.model &&
				(!preferredCredentialProvider || resolved.model.provider === preferredCredentialProvider)
			) {
				model = resolved.model;
				modelSelectedApi = resolved.model.api;
				recoveredMaterializationDefaultChain = {
					entries: [...settingsDefaultEntries],
					activeIndex: resolved.activeIndex,
					skips: [...resolved.skips],
				};
			}
		}

		// If still no model, try settings default.
		// Skip settings fallback when an explicit model was requested.
		const settingsFallbackModel = defaultRoleSpec.model;
		// Receipt recovery resolved the committed chain against the enabled chat set. The
		// generic fallback must not reselect a model that set excluded (or an image-only
		// head) and otherwise fail closed instead of handing the provider an invalid chat model.
		const settingsFallbackChatEligible =
			settingsFallbackModel !== undefined &&
			(!interruptedMaterialization ||
				(!isImageOnlyModel(settingsFallbackModel) &&
					allowedModels.some(
						candidate =>
							candidate.provider.toLowerCase() === settingsFallbackModel.provider.toLowerCase() &&
							candidate.id.toLowerCase() === settingsFallbackModel.id.toLowerCase(),
					)));
		if (
			!hasExplicitModel &&
			!model &&
			!savedDefaultCredentialUnavailable &&
			settingsFallbackModel &&
			settingsFallbackChatEligible &&
			!isCredentialPinBlocking(settingsFallbackModel.provider) &&
			(!preferredCredentialProvider || settingsFallbackModel.provider === preferredCredentialProvider)
		) {
			const settingsDefaultModel = settingsFallbackModel;
			logger.time("resolveSettingsDefaultModel", () => {
				// defaultRoleSpec.model already comes from modelRegistry.getAvailable(),
				// so re-validating auth here just repeats the expensive lookup path.
				model = settingsDefaultModel;
				fallbackListingsCurrent = settingsListings;
				restoredSavedSelector = undefined;
				modelFromSavedChain = false;
				modelSelectedCommitGeneration = modelRegistry.savedModelCommitGeneration;
				modelSelectedApi = model.api;
			});
		}

		const taskDepth = options.taskDepth ?? 0;

		let thinkingLevel = options.thinkingLevel;
		const hasExplicitDefaultThinkingLevel = settings.has("defaultThinkingLevel");
		let thinkingLevelFromSchemaDefault = false;

		// If session has data and includes a thinking entry, restore an explicit session
		// override. A persisted inherit marker deliberately re-enters the normal
		// default-role/global/model resolution path instead of resolving to `undefined`.
		const restoredThinkingLevel =
			hasExistingSession && hasThinkingEntry ? parseThinkingLevel(existingSession.thinkingLevel) : undefined;
		if (thinkingLevel === undefined && restoredThinkingLevel !== ThinkingLevel.Inherit) {
			thinkingLevel = restoredThinkingLevel;
		}

		if (
			thinkingLevel === undefined &&
			(restoredThinkingLevel === undefined || restoredThinkingLevel === ThinkingLevel.Inherit) &&
			recoveredSessionDefault?.explicitThinkingLevel
		) {
			thinkingLevel = recoveredSessionDefault.thinkingLevel;
		}

		if (thinkingLevel === undefined && !hasExplicitModel && defaultRoleSpec.explicitThinkingLevel) {
			thinkingLevel = defaultRoleSpec.thinkingLevel;
		}

		// An explicit user/project default should win over the model's bundled
		// defaultLevel. The schema default is only a final fallback so model metadata
		// can keep driving first-run behavior until the user chooses "Set as default".
		if (thinkingLevel === undefined && hasExplicitDefaultThinkingLevel) {
			thinkingLevel = settings.get("defaultThinkingLevel");
		}

		if (thinkingLevel === undefined) {
			thinkingLevel = getModelDefaultThinkingLevel(model);
		}

		if (thinkingLevel === undefined) {
			thinkingLevel = settings.get("defaultThinkingLevel");
			thinkingLevelFromSchemaDefault = true;
		}
		if (model) {
			const resolvedModel = model;
			thinkingLevel = logger.time("resolveThinkingLevelForModel", () =>
				resolveThinkingLevelForModel(resolvedModel, thinkingLevel),
			);
			// Keep the legacy startup trigger for the model-host preconnect. The
			// runtime service preserves the best-effort fetch.preconnect contract while
			// allowing startup.networkPrewarm=false to skip the call entirely.
			void runtimeServices.networkPrewarm
				.get("legacy-startup")
				.then(prewarm => prewarm.preconnect(resolvedModel.baseUrl))
				.catch(error => {
					logger.warn("Model-host prewarm service failed", {
						error: error instanceof Error ? error.message : String(error),
					});
				});
		}

		let skills: Skill[];
		let skillWarnings: SkillWarning[];
		if (trustedPromptOnly) {
			skills = [];
			skillWarnings = [];
		} else if (options.skills !== undefined) {
			// The four public GJC workflow skills are a product invariant, not
			// ordinary filesystem-discovered skills. Keep them available even for
			// explicit SDK skill lists so startup and command routing survive
			// accidental `.gjc` deletion or overzealous caller filtering.
			skills = withEmbeddedDefaultGjcSkills(options.skills);
			skillWarnings = [];
		} else if (settings.get("skills.enabled")) {
			const skillsResult = await logger.time("discoverSkills", loadSkills, {
				...settings.getGroup("skills"),
				...confinedSkillScope(sessionManager),
				agentDir,
				profileAuthority,
				cwd,
				disabledExtensions: settings.get("disabledExtensions"),
				allowExternalUserSkillSymlinks: resolveGlobalUserSkillLinkTrust({
					trustUserSkills: settings.getGlobal("skills.trustUserSkills"),
					enablePiUser: settings.getGlobal("skills.enablePiUser"),
				}),
			});
			skills = withEmbeddedDefaultGjcSkills(skillsResult.skills);
			skillWarnings = skillsResult.warnings;
		} else {
			// GJC's four public workflow skills are bundled into the binary so the
			// default workflow surface survives accidental .gjc deletion. Filesystem
			// skill discovery is enabled by default (`skills.enabled`), so this
			// branch only runs when the user explicitly disabled it.
			skills = getEmbeddedDefaultGjcSkills();
			skillWarnings = [];
		}

		// Discover rules and bucket them in one pass to avoid repeated scans over large rule sets.
		const { ttsrManager, rulebookRules, alwaysApplyRules } = await logger.time("discoverTtsrRules", async () => {
			const ttsrSettings = settings.getGroup("ttsr");
			const ttsrManager = new TtsrManager(ttsrSettings);
			const rulesResult =
				options.rules !== undefined
					? { items: options.rules, warnings: undefined }
					: await loadCapability<Rule>(ruleCapability.id, {
							cwd,
							agentDir,
							profileAuthority,
							settings,
							// A confined root and its ancestors must not inject rules.
							excludeProjectLevel: sessionManager.isFilesystemConfined(),
						});
			const rulebookRules: Rule[] = [];
			const alwaysApplyRules: Rule[] = [];
			for (const rule of rulesResult.items) {
				const hasTtsrCondition = (rule.condition?.length ?? 0) > 0 || (rule.astCondition?.length ?? 0) > 0;
				const isTtsrRule = hasTtsrCondition ? ttsrManager.addRule(rule) : false;
				if (isTtsrRule) {
					continue;
				}
				if (rule.alwaysApply === true) {
					alwaysApplyRules.push(rule);
					continue;
				}
				if (rule.description) {
					rulebookRules.push(rule);
				}
			}
			if (ttsrManager.getSettings().enabled !== false) {
				if ((existingSession.ttsrMessageCount ?? 0) > 0) {
					ttsrManager.restoreMessageCount(existingSession.ttsrMessageCount ?? 0);
				}
				if (existingSession.injectedTtsrRuleRecords && existingSession.injectedTtsrRuleRecords.length > 0) {
					ttsrManager.restoreInjected(existingSession.injectedTtsrRuleRecords);
				} else if (existingSession.injectedTtsrRules.length > 0) {
					ttsrManager.restoreInjected(existingSession.injectedTtsrRules);
				}
			}
			return { ttsrManager, rulebookRules, alwaysApplyRules };
		});
		// One snapshot per session. The reader route keeps reading the process-global
		// copy below, while bash expands `rule://` against this session's own list so
		// a concurrent session cannot resolve another project's rule by name.
		const sessionRules = [...rulebookRules, ...alwaysApplyRules];

		// Resolve contextFiles up-front (it's needed before tool creation). The
		// workspace tree scan is slow on large repos and we MUST NOT block startup on
		// it. On timeout we forward `undefined` to ToolSession; buildSystemPromptInternal
		// will re-race the same promise through its own withDeadline path. Background
		// work continues so caches still warm.
		const raceWithDeadline = async <T>(name: string, work: Promise<T>): Promise<T | undefined> => {
			let timedOut = false;
			const result = await Promise.race([
				work,
				Bun.sleep(STARTUP_SCAN_DEADLINE_MS).then(() => {
					timedOut = true;
					return undefined;
				}),
			]);
			if (timedOut) {
				logger.warn("Startup scan exceeded deadline; deferring to system prompt fallback", {
					name,
					timeoutMs: STARTUP_SCAN_DEADLINE_MS,
					cwd,
				});
			}
			return result;
		};
		const [contextFilesResult, resolvedWorkspaceTree] = await Promise.all([
			contextFilesResultPromise,
			raceWithDeadline("buildWorkspaceTree", workspaceTreePromise),
		]);
		// Mutable: a rescope re-discovers cwd-derived project instructions so the
		// model is never shown the launcher root's AGENTS.md alongside the new cwd.
		let contextFiles = contextFilesResult.contextFiles;
		let liveWorkspaceTree: WorkspaceTree | undefined = resolvedWorkspaceTree;
		const discoveredContextFileWarnings = contextFilesResult.warnings;

		// Tools outlive a cold fork. Capture the committed owner per operation, not at SDK startup.
		const getToolSessionManager = () => session?.toolSessionManager ?? sessionManager;
		const getArtifactOwnerToken = () => getToolSessionManager().getArtifactOwnerToken();
		const captureArtifactOwner = () => {
			// In-place adoption can precede MCP retirement and endpoint rotation.
			const manager = getToolSessionManager();
			if (manager.requiresMoveRecovery() || manager.hasStagedTranscriptAdoption()) return () => false;
			const token = manager.getArtifactOwnerToken();
			const id = manager.getSessionId();
			const generation = manager.getSessionIdentityGeneration();
			return () =>
				getToolSessionManager() === manager &&
				!manager.hasStagedTranscriptAdoption() &&
				manager.getArtifactOwnerToken() === token &&
				manager.getSessionId() === id &&
				manager.getSessionIdentityGeneration() === generation;
		};
		const backgroundJobsEnabled = isBackgroundJobSupportEnabled(settings);
		const asyncMaxJobs = Math.min(100, Math.max(1, settings.get("async.maxJobs") ?? 100));
		// Only top-level sessions own an AsyncJobManager. Subagents reach the
		// parent's manager via `AsyncJobManager.instance()` (set below), so creating
		// a second instance here just to leave it orphaned wastes a constructor and
		// risks accidental disposal of the parent's manager on subagent teardown.
		asyncJobManager =
			backgroundJobsEnabled && !options.parentTaskPrefix
				? new AsyncJobManager({
						maxRunningJobs: asyncMaxJobs,
						captureArtifactOwner,
						captureTaskOwnerTranscript: () => {
							const manager = getToolSessionManager();
							return manager.isManagedDestination() ? undefined : (manager.getSessionFile() ?? undefined);
						},
						onJobComplete: async (jobId, result, job) => {
							if (!session) return;
							// Mandated boundary comment (corrected turn semantics):
							// turn-scope abort blocks only deliveries whose origin is a
							// continuation of the aborted turn. Owned-completion deliveries
							// from work deliberately left running are intentionally allowed
							// to resume the agent through the normal followUp/prompt path
							// and receive a fresh turn attempt. Recover the immutable origin
							// BEFORE formatting or artifact allocation; missing metadata
							// fails closed to an ordinary delivery.
							// Preserve ownership on the queued entry REGARDLESS of whether a
							// terminal scope exists yet: the registration is determined at
							// job-registration time, and the scope is determined at abort
							// time (or later, at flush). A completion finished before the
							// abort must not become an ordinary entry that owned cleanup
							// cannot identify/purge (review thread P1).
							// Owned tuples are keyed by the LOGICAL endpoint, not a
							// provider-facing session id. providerSessionId may differ
							// from sessionManager.getSessionId(), so session.sessionId
							// would miss the tuple and turn a left-running completion
							// into an ordinary follow-up (review thread P1).
							const endpointId = AsyncJobManager.endpointIdOf(asyncJobManager) ?? asyncJobEndpointId;
							const registration = job ? lookupOwnedRegistration(jobId, job.generation, endpointId) : undefined;
							const ownedCompletion = registration
								? {
										lineageIdHash: registration.lineageIdHash,
										promptAttemptEpoch: registration.promptAttemptEpoch,
										registration,
									}
								: undefined;
							// Check suppression and classify the captured envelope BEFORE
							// formatting/artifact allocation: a delivery already suppressed
							// by the manager (owned-stop cancel/acknowledge) or already
							// denied by a scope:"owned" gate must not allocate an
							// unreferenced artifact (review thread P2).
							if (asyncJobManager!.isDeliverySuppressed(jobId, job?.generation)) return;
							const deniedOwnedDelivery =
								ownedCompletion !== undefined && !isOwnedCompletionEnvelopeAllowed(ownedCompletion);
							// Fold disposition is decided by the coordinator's durable slot state.
							// `parked` means the fold transaction has not finished capturing its
							// receipt yet; it replays this completion itself, so enqueuing here
							// would double-deliver.
							const foldDisposition = job
								? session.foldCoordinator.onDelivery(job, result)
								: ({ kind: "ordinary" } as const);
							if (foldDisposition.kind === "parked") {
								if (job) asyncJobManager?.retainParkedDelivery(job, result);
								return;
							}
							// An unowned job may survive a fork. Keep its ordinary preview, but
							// never write it into the successor or attach a predecessor reference.
							const deliveryText = await prepareAsyncDeliveryText(
								getToolSessionManager(),
								asyncJobManager,
								job,
								result,
								!deniedOwnedDelivery,
							);
							if (
								foldDisposition.kind === "receipt" &&
								job &&
								!session.foldCoordinator.claimCompletionDelivery(job)
							)
								return;
							// A folded job's result must arrive with its receipt so the wake turn
							// completes the original task rather than merely reporting output.
							const suffix =
								foldDisposition.kind === "receipt" ? `\n\n${describeFoldReceipt(foldDisposition.receipt)}` : "";
							// Exactly one transcript notice per completion: a retried delivery
							// reuses the same job object, so the claim guards against repeats.
							if (
								foldDisposition.kind === "receipt" &&
								job &&
								session.foldCoordinator.claimCompletionNotice(job)
							) {
								session.emitNotice(
									"info",
									`Folded job ${foldDisposition.receipt.jobId} (${foldDisposition.receipt.label}) finished.`,
									"fold",
								);
							}

							const durationMs = job ? jobElapsedMs(job) : undefined;
							session.yieldQueue.enqueue<AsyncResultEntry>("async-result", {
								jobId,
								generation: job?.generation ?? "",
								...deliveryText(suffix),
								job,
								durationMs,
								...(foldDisposition.kind === "receipt" ? { foldReceipt: true } : {}),
								...(ownedCompletion
									? {
											ownedCompletion: {
												lineageIdHash: ownedCompletion.lineageIdHash,
												promptAttemptEpoch: ownedCompletion.promptAttemptEpoch,
												registration: ownedCompletion.registration,
											},
										}
									: {}),
							});
							if (job) asyncJobManager?.retainDeliveryClaim(job);
						},
					})
				: options.inheritedAsyncJobManager;
		asyncJobManagerOwned = backgroundJobsEnabled === true && !options.parentTaskPrefix;

		let promptMetadataModel: Model | undefined;
		const getActiveModelString = (): string | undefined => {
			const activeModel = promptMetadataModel ?? agent?.state.model;
			if (activeModel) return formatModelString(activeModel);
			if (model) return formatModelString(model);
			return undefined;
		};
		let mcpManager: MCPManager | undefined = suppliedMcpManager;
		let ownsMcpManager = false;
		let ownedMcpToolCache: MCPToolCache | null | undefined;
		const getOwnedMcpToolCache = async (): Promise<MCPToolCache | null> => {
			if (ownedMcpToolCache === undefined)
				ownedMcpToolCache = await resolveMCPToolCache(undefined, getAgentDbPath(agentDir));
			return ownedMcpToolCache;
		};
		const cwdCapturingToolNames: string[] = [];
		// Registry entries installed by the cwd's always-on plugin tools. On a cwd rescope a
		// target MCP tool may replace exactly these objects, never another owner of the name.
		const cwdPluginToolNames: string[] = [];
		const cwdPluginToolEntries = new Map<string, AgentTool>();
		const recordCwdPluginToolEntries = (): void => {
			cwdPluginToolEntries.clear();
			for (const name of cwdPluginToolNames) {
				const tool = session?.getToolByName(name);
				if (tool && !isMCPBridgeTool(tool)) cwdPluginToolEntries.set(name, tool);
			}
		};
		const ownedConventionalMcpServerNames = new Set<string>();
		const cachedConventionalMcpServerNames = new Set<string>();
		let ownedMcpManagerToolNames: string[] = [];
		let ownedMcpManagerTools: readonly CustomTool[] = [];
		let publishOwnedMcpTools = false;
		let sessionMcpGrant = false;
		const sessionMcpFailures = new Set<string>();
		let sessionMcpLedgerGeneration = 0;
		let sessionMcpStartupSettled = true;
		let sessionMcpRestoreFlight: { manager: MCPManager; completion: Promise<boolean> } | undefined;
		let sessionMcpRestoreDisposal: Promise<void> | undefined;
		let sessionMcpRestoreCancelled = false;
		/** Settles once queued owned-manager tool publications have been applied to the session. */
		let settleOwnedMcpToolSync: () => Promise<void> = () => Promise.resolve();
		const notificationDebounceTimers = new Map<string, Timer>();
		const installMcpInputHandler = (manager: MCPManager): void => {
			manager.setInputRequestHandler(
				createMCPFormInputHandler({
					getUi: () => {
						const context = toolContextStore.getContext();
						return { ui: context.ui, hasUI: context.hasUI === true };
					},
					getAskAnswerSource: () => session.getAskAnswerSource(),
				}),
			);
		};
		const wireMcpManagerCallbacks = (manager: MCPManager): void => {
			installMcpInputHandler(manager);
			manager.setOnPromptsChanged(serverName => {
				const promptCommands = buildMCPPromptCommands(manager);
				session.setMCPPromptCommands(promptCommands);
				logger.debug("MCP prompt commands refreshed", { path: `mcp:${serverName}` });
			});
			manager.setOnResourcesChanged((serverName, uri) => {
				logger.debug("MCP resources changed", { path: `mcp:${serverName}`, uri });
				if (!settings.get("mcp.notifications")) return;
				const debounceMs = settings.get("mcp.notificationDebounceMs");
				const key = `${serverName}:${uri}`;
				const existing = notificationDebounceTimers.get(key);
				if (existing) clearTimeout(existing);
				notificationDebounceTimers.set(
					key,
					setTimeout(() => {
						notificationDebounceTimers.delete(key);
						if (!settings.get("mcp.notifications")) return;
						session.yieldQueue.enqueue<McpNotificationEntry>("mcp-notification", { serverName, uri });
					}, debounceMs),
				);
			});
		};
		const rebindCwdCapturingAuthority = async (to: string): Promise<void> => {
			if (!session) return;
			if (suppliedMcpManager && !ownsMcpManager) {
				throw new Error(
					"Cannot rescope a session with caller-owned MCP authority; recreate the session at the target cwd.",
				);
			}
			// Retire predecessor restore authority before any rescope callback can await.
			if (sessionMcpGrant) sessionMcpLedgerGeneration += 1;
			await session.refreshGjcSubskillTools();
			const previousCwdCapturing = [...cwdCapturingToolNames];
			const nextCwdCapturing: string[] = [];
			const nextPluginToolNames: string[] = [];
			const nextCustomTools: CustomTool[] = [];
			if (loadInstalledPlugins) {
				try {
					const declarations = await getGjcPluginToolDeclarations(to, {
						includeProject: includeProjectPluginScope,
					});
					const pluginToolResult = await loadAlwaysOnPluginTools({
						cwd: to,
						includeProject: includeProjectPluginScope,
						// A captured name is free only while the outgoing cwd still owns its registry entry:
						// its MCP tool or the exact plugin object. Any other owner keeps the name reserved.
						reservedToolNames: session.getAllToolNames().filter(name => {
							if (!previousCwdCapturing.includes(name)) return true;
							const tool = session?.getToolByName(name);
							return tool !== undefined && !isMCPBridgeTool(tool) && cwdPluginToolEntries.get(name) !== tool;
						}),
						declarations,
					});
					nextCustomTools.push(...pluginToolResult.tools);
					nextCwdCapturing.push(...pluginToolResult.tools.map(tool => tool.name));
					nextPluginToolNames.push(...pluginToolResult.tools.map(tool => tool.name));
				} catch (error) {
					logger.warn("Failed to reload always-on plugin tools after session rescope", {
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
			if (!suppliedMcpManager && explicitMcpConfigPath === undefined) {
				const previousManager = mcpManager;
				if (previousManager) await previousManager.disconnectAll().catch(() => {});
				pluginMcpToolNames.length = 0;
				conventionalMcpToolNames.length = 0;
				ownedConventionalMcpServerNames.clear();
				cachedConventionalMcpServerNames.clear();
				ownedMcpManagerToolNames = [];
				ownedMcpManagerTools = [];
				publishOwnedMcpTools = false;
				let nextManager: MCPManager | undefined;
				const confinedMcp = session.sessionManager.isFilesystemConfined();
				const projectMcp = resolveNativeProjectMcpAutoload(settings, confinedMcp, requireProjectMcpOptIn);
				try {
					// `--no-mcp` covers the whole session: a rescope must not autoload the
					// target's conventional configs after startup skipped them.
					const loaded =
						options.enableMcpAutoload === false
							? { configs: {}, sources: {} }
							: await loadAllMCPConfigs(to, {
									agentDir,
									enableProjectConfig: projectMcp.enableProjectConfig,
									excludeProjectScope: projectMcp.excludeProjectScope,
									autoloadOnly: true,
									nativeOnly: true,
									settings,
									confined: confinedMcp,
								});
					omitUnapprovedProjectStdio(loaded.configs, loaded.sources, projectMcp.allowProjectStdio);
					const { configs: pluginConfigs } = loadInstalledPlugins
						? await buildPluginMcpConfigs({
								cwd: to,
								includeProject: includeProjectPluginScope,
								excludeProjectScope: !projectMcp.enableProjectConfig || projectMcp.excludeProjectScope,
							})
						: { configs: {} };
					const pluginNames = new Set(Object.keys(pluginConfigs));
					const mergedConfigs = { ...loaded.configs, ...pluginConfigs };
					const mergedSources = {
						...loaded.sources,
						...Object.fromEntries(
							Object.keys(pluginConfigs).map(name => [
								name,
								{
									provider: "gjc-plugins",
									providerName: "GJC plugin bundle",
									level: projectMcp.excludeProjectScope ? "user" : "project",
								},
							]),
						),
					};
					const conventionalCacheServerNames = new Set(
						Object.keys(loaded.configs).filter(name => !pluginNames.has(name)),
					);
					for (const name of conventionalCacheServerNames) ownedConventionalMcpServerNames.add(name);
					// A granted session keeps an owned manager with no autoload servers so
					// servers connected later still publish their tool-list changes.
					publishOwnedMcpTools =
						Object.keys(mergedConfigs).length > 0 || (sessionMcpGrant && pluginNames.size === 0);
					if (publishOwnedMcpTools) {
						nextManager = new MCPManager(
							to,
							conventionalCacheServerNames.size > 0 ? await getOwnedMcpToolCache() : null,
							{
								sharedPoolIdleMs: settings.get("mcp.sharedPoolIdleMs"),
								toolCacheServerNames: conventionalCacheServerNames,
								allowUntrustedProjectStdio: projectMcp.allowProjectStdio,
								enableProjectConfig: projectMcp.enableProjectConfig,
								excludeProjectScope: projectMcp.excludeProjectScope,
								confined: confinedMcp,
							},
						);
						nextManager.setAuthStorage(authStorage);
						wireMcpManagerCallbacks(nextManager);
						const result = await nextManager.connectServers(mergedConfigs, mergedSources as never);
						if (sessionMcpGrant) {
							sessionMcpFailures.clear();
							for (const name of result.errors.keys()) sessionMcpFailures.add(name);
						}
						const connectedPluginNames = new Set(result.connectedServers.filter(name => pluginNames.has(name)));
						pluginMcpManagerServers.set(nextManager, new Set(pluginNames));
						conventionalMcpManagerServers.set(nextManager, conventionalCacheServerNames);
						failedPluginMcpManagerServers.set(nextManager, new Set());
						for (const tool of result.tools) {
							const serverName = tool.mcpServerName;
							if (
								tool instanceof DeferredMCPTool &&
								serverName &&
								conventionalCacheServerNames.has(serverName)
							) {
								cachedConventionalMcpServerNames.add(serverName);
							}
						}
						ownedMcpManagerTools = result.tools as CustomTool[];
						ownedMcpManagerToolNames = result.tools.map(tool => tool.name);
						const unsettledConventionalNames = [...conventionalCacheServerNames].filter(
							name =>
								nextManager?.getConnectionStatus(name) === "connecting" ||
								cachedConventionalMcpServerNames.has(name),
						);
						if (pluginNames.size > 0) {
							if (connectedPluginNames.size > 0 && unsettledConventionalNames.length === 0) {
								nextManager.sealConnectionSet();
							} else {
								nextManager.freezeConnectionSet();
							}
						}
						nextCustomTools.push(...(result.tools as CustomTool[]));
						nextCwdCapturing.push(...result.tools.map(tool => tool.name));
						for (const tool of result.tools) {
							const serverName = tool.mcpServerName;
							if (serverName === undefined) continue;
							if (!pluginNames.has(serverName)) conventionalMcpToolNames.push(tool.name);
						}
						pluginMcpToolNames.push(
							...retainPluginMcpMandatoryNames(
								result.tools,
								result.tools
									.filter(tool => tool.mcpServerName && pluginNames.has(tool.mcpServerName))
									.map(tool => tool.name),
							),
						);
					}
				} catch (error) {
					logger.warn("Failed to recreate MCP authority after session rescope", {
						error: error instanceof Error ? error.message : String(error),
					});
				}
				try {
					await session.replaceOwnedMcpManager(nextManager);
				} catch (error) {
					// A committed move that races disposal keeps its cwd; the refused candidate was
					// already disconnected and the current manager stays disposal's responsibility,
					// so there is no tool surface left to rebind.
					if (session.isDisposed) return;
					throw error;
				}
				mcpManager = nextManager;
				ownsMcpManager = Boolean(nextManager);
				// The outgoing cwd's plugin tools retire below, so a target MCP tool replaces them.
				await session.refreshMCPTools((nextManager?.getTools() ?? []) as CustomTool[], {
					mandatoryMCPToolNames: pluginMcpToolNames,
					retiringTools: cwdPluginToolEntries,
				});
			}
			cwdCapturingToolNames.length = 0;
			cwdCapturingToolNames.push(...nextCwdCapturing);
			await session.replaceNamedCustomTools(
				previousCwdCapturing.filter(name => !nextCustomTools.some(tool => tool.name === name)),
				nextCustomTools,
				{
					mandatoryMCPToolNames: pluginMcpToolNames,
					defaultSelectedConventionalMCPToolNames: deferConventionalMcpAutoload ? [] : conventionalMcpToolNames,
					inactiveNewToolNames: deferConventionalMcpAutoload ? conventionalMcpToolNames : undefined,
					retiringTools: cwdPluginToolEntries,
				},
			);
			cwdPluginToolNames.length = 0;
			cwdPluginToolNames.push(...nextPluginToolNames);
			recordCwdPluginToolEntries();
			wireOwnedMcpToolSync();
		};

		/**
		 * Re-discover the cwd-derived read-only state the model is shown after a
		 * committed rescope: project instructions, skills, and the workspace tree.
		 * Without this the volatile message pairs the NEW cwd with the launch
		 * root's AGENTS.md and tree, and subagents inherit the same mismatch.
		 */
		const applyRescopedReadState = async (to: string): Promise<void> => {
			try {
				const rediscovered = await loadContextFilesResultInternal({ cwd: to, agentDir, profileAuthority });
				contextFiles = rediscovered.contextFiles;
			} catch (error) {
				logger.warn("Failed to re-discover context files after session rescope", {
					error: safeErrorForLog(error),
				});
			}
			if (options.skills === undefined && settings.get("skills.enabled")) {
				try {
					await session?.reloadSkills(to);
				} catch (error) {
					logger.warn("Failed to reload skills after session rescope", { error: safeErrorForLog(error) });
				}
			}
			// The launch-bound tree is retired immediately: a stale root-scoped tree is
			// worse than none, and the next turn re-scans at the new cwd.
			liveWorkspaceTree = undefined;
			workspaceTreePromise = Promise.resolve({
				rootPath: to,
				rendered: "",
				truncated: false,
				totalLines: 0,
				agentsMdFiles: [],
			});
			workspaceTreePromise.catch(() => {});
			try {
				session?.retireWorkspaceTreeForRescope();
				await session?.refreshBaseSystemPrompt();
			} catch (error) {
				logger.warn("Committed session rescope could not refresh the post-move prompt", {
					error: safeErrorForLog(error),
					cwd: to,
				});
			}
		};

		const getArtifactsDir = () => getToolSessionManager().getArtifactsDir();
		const getLocalProtocolOptions = (): LocalProtocolOptions =>
			options.localProtocolOptions ?? {
				getAgentDir: () => session?.getSessionAgentDir() ?? options.agentDir ?? settings.getAgentDir(),
				getArtifactsDir,
				isManagedDestination: () => getToolSessionManager().isManagedDestination(),
				getManagedLegacyLocalMigrationSource: () => getToolSessionManager().getManagedLegacyLocalMigrationSource(),
				getSessionId: () => getToolSessionManager().getSessionId(),
				getCredentialSessionId: () => credentialSessionId,
			};

		// Create or inherit the session-global task concurrency pool
		const taskPool = options.parentTaskPool ?? new SessionTaskPool(settings);

		// Recover only pre-compaction attachments on this leaf. Do not materialize old
		// tool results, collect sibling IDs, or move a newer video into an earlier turn.
		const compactedEntries = () => {
			const branch = session.sessionManager.getActivePathEntriesCanonical();
			const end = branch.findLastIndex(entry => entry.type === "compaction");
			return end < 0 ? [] : branch.slice(0, end);
		};
		const compactedVideos = () =>
			compactedEntries().flatMap(entry => (entry.type === "message" ? attachedVideos(entry.message) : []));

		// Restore only missing compacted videos, newest-first and within the same replay window
		// as sampled preview projection. Retained IDs are skipped before any external blob load;
		// older previews outside the window keep video_id text so video_read can still resolve them.
		const SAMPLED_COMPACTED_PREVIEW_OMITTED =
			"Preview omitted from the replay window. Request a short interval with video_read.";
		const missingCompactedVideos = (retained: Set<string>, replay: SampledVideoReplayWindow | undefined) => {
			const missing: VideoReferenceContent[] = [];
			const entries = compactedEntries();
			if (replay) entries.reverse();
			for (const entry of entries) {
				if (entry.type !== "message") continue;
				let restoredRefs: VideoReferenceContent[] | undefined;
				for (const ref of attachedVideos(entry.message)) {
					const preview = ref.codexPreview;
					if ((preview !== undefined) !== !!replay || retained.has(ref.videoId)) continue;
					retained.add(ref.videoId);
					if (typeof preview !== "object") {
						missing.push(ref);
						continue;
					}
					if (replay?.canLoad(preview?.frames?.length)) {
						if (!restoredRefs) {
							const entryWithMedia = session.sessionManager.getEntry(entry.id);
							restoredRefs = entryWithMedia?.type === "message" ? attachedVideos(entryWithMedia.message) : [];
						}
						const restored = restoredRefs.find(candidate => candidate.videoId === ref.videoId);
						if (
							restored?.codexPreview &&
							typeof restored.codexPreview === "object" &&
							replay.consume(restored.codexPreview.frames)
						) {
							missing.push(restored);
							continue;
						}
					}
					missing.push({ ...ref, codexPreview: SAMPLED_COMPACTED_PREVIEW_OMITTED });
				}
			}
			return missing;
		};

		const hostedChildModelsPath =
			options.inheritedContext && typeof modelRegistry.getModelsConfigPath === "function"
				? modelRegistry.getModelsConfigPath()
				: undefined;
		const toolSession: ToolSession = {
			get cwd() {
				return getLiveCwd();
			},
			get filesystemRoot() {
				return getToolSessionManager().isFilesystemConfined() ? getLiveCwd() : undefined;
			},
			get confineNetworkMode() {
				return getToolSessionManager().isFilesystemConfined() ? (options.confineNetwork ?? "none") : undefined;
			},
			hasUI: options.hasUI ?? false,
			profileAuthority,
			workflowGateEligible: true,
			enableLsp,
			get hasEditTool() {
				const requestedToolNames = options.toolNames
					? [...new Set(options.toolNames.map(name => name.toLowerCase()))]
					: undefined;
				return !requestedToolNames || requestedToolNames.includes("edit");
			},
			skipPythonPreflight: options.skipPythonPreflight,
			enableMcpAutoload: options.enableMcpAutoload,
			mcpCatalogSourceAvailable,
			credentialBoundary: options.inheritedContext
				? createHostedChildCredentialBoundary(agentDir, {
						cwd,
						...(hostedChildModelsPath ? { modelsPaths: [hostedChildModelsPath] } : {}),
					})
				: undefined,
			// Getters, not snapshots: subagents launched after a rescope inherit the
			// CURRENT cwd's context files, skills, and tree rather than the launch
			// root's, which would otherwise pair the new cwd with retired instructions.
			get contextFiles() {
				return contextFiles;
			},
			get workspaceTree() {
				return liveWorkspaceTree;
			},
			get skills() {
				return skills;
			},
			get rules() {
				return sessionRules;
			},
			eventBus,
			outputSchema: options.outputSchema,
			requireYieldTool: options.requireYieldTool,
			taskDepth: options.taskDepth ?? 0,
			currentAgentType: options.currentAgentType,
			// Agent-invokable session rescope (#4629). Provided only where
			// relocation is safe: canonical top-level sessions (the same
			// isCanonicalSubSession predicate that gates SDK hosting — taskDepth 0,
			// no parentTaskPrefix, no currentAgentType) without a restricted bash
			// surface. Runs the same sequence as the text/ACP `/move` handler so
			// tool path resolution, the bash default cwd, and plugin caches follow
			// the move. Unlike the user-driven `/move`, the model-invoked accessor
			// is bound to at most one successful move per session, rejects
			// re-entrant calls, refuses to move while a workflow skill is active
			// (its cwd-local state and guards stay pinned to the launch root), and
			// only narrows: the canonical target must be a strict descendant of
			// the canonical current cwd, so an injected or speculative call cannot
			// widen the session's tool/write scope to a parent, a sibling project,
			// or an arbitrary absolute path.
			...(!isCanonicalSubSession &&
			!options.bashRestrictionProfile &&
			(options.bashAllowedPrefixes ?? []).length === 0 &&
			!suppliedMcpManager &&
			explicitMcpConfigPath === undefined &&
			options.workspaceTree === undefined &&
			// SessionManager.moveTo refuses a confined session (CONFINED_SESSION_MOVE_ERROR).
			!sessionManager.isFilesystemConfined()
				? {
						rescopeSessionCwd: (() => {
							let moveConsumed = false;
							return async (target: string): Promise<{ from: string; to: string }> => {
								if (moveConsumed) {
									throw new Error(
										"This session has already been rescoped; only one agent-invoked move is allowed per session.",
									);
								}
								if (suppliedMcpManager && !ownsMcpManager) {
									throw new Error(
										"Cannot rescope a session with caller-owned MCP authority; recreate the session at the target cwd.",
									);
								}
								const moveManager = getToolSessionManager();
								return moveManager.runExclusiveCwdMoveTransition(async () => {
									if (moveConsumed) {
										throw new Error(
											"This session has already been rescoped; only one agent-invoked move is allowed per session.",
										);
									}
									if (await session?.refreshEffectiveActiveWorkflowSkillState()) {
										throw new Error(
											"A workflow skill is active in this session; finish or exit it before rescoping.",
										);
									}
									const from = moveManager.getCwd();
									const sourceHandle = await SessionManager.openNoFollowDirectory(from);
									const sourceOpened = await sourceHandle.stat({ bigint: true });
									if (!sourceOpened.isDirectory()) {
										await sourceHandle.close().catch(() => {});
										throw new Error(`Current session directory is no longer a directory: ${from}`);
									}
									try {
										const resolvedPath = path.resolve(from, target);
										let canonicalFrom: string;
										let canonicalTarget: string;
										try {
											canonicalFrom = await fs.realpath(from);
											canonicalTarget = await fs.realpath(resolvedPath);
										} catch (error) {
											// macOS `realpath(3)` reports EACCES on an unreadable
											// directory where Linux succeeds and fails later at the
											// `access` probe; keep both platforms on the access message.
											const code = (error as NodeJS.ErrnoException)?.code;
											if (code === "EACCES" || code === "EPERM") {
												throw new Error(
													`Directory identity or access unavailable: ${resolvedPath}${
														error instanceof Error ? ` (${error.message})` : ""
													}`,
												);
											}
											throw new Error(`Directory does not exist or is not a directory: ${resolvedPath}`);
										}
										if (!(await fs.stat(canonicalTarget)).isDirectory()) {
											throw new Error(`Directory does not exist or is not a directory: ${resolvedPath}`);
										}
										const relative = path.relative(canonicalFrom, canonicalTarget);
										if (relative === "") {
											throw new Error(
												`Target ${canonicalTarget} is the current session directory; nothing to move.`,
											);
										}
										if (
											relative === ".." ||
											relative.startsWith(`..${path.sep}`) ||
											path.isAbsolute(relative)
										) {
											throw new Error(
												`Refusing to rescope outside the current session directory: ${canonicalTarget} is not within ${canonicalFrom}. move_session only narrows the session scope; ask the user to restart or /move for a broader relocation.`,
											);
										}
										let targetHandle: nodeFs.promises.FileHandle | undefined;
										let expectedIdentity: { dev: bigint; ino: bigint };
										try {
											targetHandle = await SessionManager.openNoFollowDirectory(canonicalTarget);
											const opened = await targetHandle.stat({ bigint: true });
											if (!opened.isDirectory()) {
												throw new Error(`Directory does not exist or is not a directory: ${resolvedPath}`);
											}
											const revalidatedFrom = await fs.realpath(from);
											const revalidatedTarget = await fs.realpath(resolvedPath);
											const revalidatedRelative = path.relative(revalidatedFrom, revalidatedTarget);
											if (
												revalidatedFrom !== canonicalFrom ||
												revalidatedTarget !== canonicalTarget ||
												revalidatedRelative === "" ||
												revalidatedRelative === ".." ||
												revalidatedRelative.startsWith(`..${path.sep}`) ||
												path.isAbsolute(revalidatedRelative)
											) {
												throw new Error(
													`Directory identity changed during confinement validation: ${resolvedPath}`,
												);
											}
											const named = await fs.lstat(revalidatedTarget, { bigint: true });
											const namedSource = await fs.lstat(revalidatedFrom, { bigint: true });
											if (
												!namedSource.isDirectory() ||
												namedSource.isSymbolicLink() ||
												namedSource.dev !== sourceOpened.dev ||
												namedSource.ino !== sourceOpened.ino ||
												!named.isDirectory() ||
												named.isSymbolicLink() ||
												named.dev !== opened.dev ||
												named.ino !== opened.ino
											) {
												throw new Error(
													`Directory identity changed during confinement validation: ${resolvedPath}`,
												);
											}
											expectedIdentity = { dev: opened.dev, ino: opened.ino };
											await fs.access(canonicalTarget, nodeFs.constants.R_OK | nodeFs.constants.X_OK);
										} catch (error) {
											await targetHandle?.close().catch(() => {});
											if (error instanceof Error && error.message.startsWith("Directory does not exist")) {
												throw error;
											}
											throw new Error(
												`Directory identity or access unavailable: ${canonicalTarget}${
													error instanceof Error ? ` (${error.message})` : ""
												}`,
											);
										}
										// Process-cwd authority is an explicit claim, never inferred from
										// `process.cwd() === from`: sibling sessions launched at the same
										// root both satisfy that, so acting on it would chdir the process
										// and clear process-global caches underneath the sibling.
										const ownsProcessCwd = SessionManager.isProcessCwdOwner(moveManager);
										const restoreLaunchRoot = async (failure: unknown): Promise<never> => {
											const restoreErrors: Error[] = [];
											if (ownsProcessCwd) {
												try {
													setProjectDir(canonicalFrom);
													if (path.resolve(process.cwd()) !== path.resolve(canonicalFrom)) {
														throw new Error("Process cwd did not restore to the launch root.");
													}
													await SessionManager.assertProcessCwdIdentity({
														dev: sourceOpened.dev,
														ino: sourceOpened.ino,
													});
												} catch (error) {
													restoreErrors.push(error instanceof Error ? error : new Error(String(error)));
												}
												try {
													resetCapabilities();
													const restoreRegistry = await resolveActiveProjectRegistryPath(
														canonicalFrom,
													).catch(() => undefined);
													clearPluginRootsAndCaches(restoreRegistry ? [restoreRegistry] : undefined);
												} catch (error) {
													restoreErrors.push(error instanceof Error ? error : new Error(String(error)));
												}
											}
											try {
												await rebindCwdCapturingAuthority(canonicalFrom);
											} catch (error) {
												restoreErrors.push(error instanceof Error ? error : new Error(String(error)));
											}
											if (restoreErrors.length > 0) {
												throw new AggregateError(
													restoreErrors,
													"Failed to restore launch-root rescope authority.",
													{
														cause: failure,
													},
												);
											}
											throw failure;
										};
										try {
											// Every fallible step that the moved session depends on runs
											// BEFORE the session-file commit, so a failure here leaves the
											// session exactly where it was and the tool call is a clean
											// rejection rather than a half-moved session.
											if (ownsProcessCwd) {
												setProjectDir(canonicalTarget);
												try {
													// `setProjectDir` chdirs a NAME. Confirm the process actually
													// landed on the pinned directory, so a path replaced after
													// the name checks cannot escape the validated descendant.
													await SessionManager.assertProcessCwdIdentity(expectedIdentity);
												} catch (error) {
													setProjectDir(canonicalFrom);
													await SessionManager.assertProcessCwdIdentity({
														dev: sourceOpened.dev,
														ino: sourceOpened.ino,
													});
													throw error;
												}
											}
											let rescopeFailure: unknown;
											try {
												if (ownsProcessCwd) {
													resetCapabilities();
													const projectRegistry = await resolveActiveProjectRegistryPath(canonicalTarget);
													clearPluginRootsAndCaches(projectRegistry ? [projectRegistry] : undefined);
												}
												// Plugin/MCP/Python authority must be rebound successfully
												// before committing; swallowing a failure here is what leaves
												// a moved session holding launch-root tool authority.
												await rebindCwdCapturingAuthority(canonicalTarget);
											} catch (error) {
												rescopeFailure = error;
											}
											if (rescopeFailure !== undefined) {
												await restoreLaunchRoot(rescopeFailure);
											}
											try {
												await moveManager.flush();
												// Commit last: `moveTo` re-validates the pinned identity through
												// the still-open handle at the state-changing boundary.
												await moveManager.moveTo(canonicalTarget, {
													expectedIdentity,
													targetHandle,
													expectedSourceIdentity: { dev: sourceOpened.dev, ino: sourceOpened.ino },
													sourceHandle,
												});
											} catch (error) {
												const committedCwd = moveManager.getCwd();
												const stayedAtLaunchRoot = path.resolve(committedCwd) === path.resolve(from);
												if (moveManager.requiresMoveRecovery()) {
													moveConsumed = true;
													await restoreLaunchRoot(error);
													throw error;
												}
												if (stayedAtLaunchRoot) await restoreLaunchRoot(error);
												// SessionManager can publish the durable move before a later metadata
												// write fails. Treat that state as committed rather than reporting a
												// rejection after the session has moved.
												moveConsumed = true;
												logger.warn("Session rescope committed before finalization failed", {
													error: safeErrorForLog(error),
													cwd: committedCwd,
												});
											}
											moveConsumed = true;
											if (ownsProcessCwd) {
												try {
													await shutdownAllLspClients();
												} catch (error) {
													logger.warn("Failed to reset launch-root LSP clients after session rescope", {
														error: safeErrorForLog(error),
													});
												}
											}
											// Cwd-derived read-only state the prompt and subagents consume.
											// Best-effort by design: the move is committed, and a failed
											// re-discovery must not present a committed move as a failure.
											await applyRescopedReadState(moveManager.getCwd());
											try {
												await session?.refreshSshTool({ activateIfAvailable: true });
											} catch (error) {
												// Non-fatal: the session has moved; the SSH tool refreshes
												// on its next activation attempt.
												logger.warn("Committed session rescope could not refresh the SSH tool", {
													error: safeErrorForLog(error),
													cwd: moveManager.getCwd(),
												});
											}
											return { from, to: moveManager.getCwd() };
										} finally {
											await targetHandle.close().catch(() => {});
										}
									} finally {
										await sourceHandle.close().catch(() => {});
									}
								});
							};
						})(),
					}
				: {}),
			getSessionFile: () => getToolSessionManager().getSessionFile() ?? null,
			getHostSessionStorage: () => getToolSessionManager().getHostSessionStorage(),
			getSessionAgentDir: () => session?.getSessionAgentDir() ?? options.agentDir ?? settings.getAgentDir(),
			getEvalKernelOwnerId: () => evalKernelOwnerId,
			assertEvalExecutionAllowed: () => {
				if (!session) throw new Error("Eval execution is unavailable until session initialization completes");
				session.assertEvalExecutionAllowed();
			},
			trackEvalExecution: (execution, abortController) => {
				if (!session) {
					abortController.abort(new Error("Eval execution is unavailable until session initialization completes"));
					void execution.catch(() => {});
					throw new Error("Eval execution is unavailable until session initialization completes");
				}
				return session.trackEvalExecution(execution, abortController);
			},
			getAsyncJobManager: () => asyncJobManager,
			waitForUserSteering: signal => {
				if (agent) return agent.waitForSteeringArrival(signal);
				const { promise, resolve } = Promise.withResolvers<void>();
				if (signal.aborted) resolve();
				else signal.addEventListener("abort", () => resolve(), { once: true });
				return promise;
			},
			waitForFollowUpQueued: signal => {
				if (agent) return agent.waitForFollowUpArrival(signal);
				const { promise, resolve } = Promise.withResolvers<void>();
				if (signal.aborted) resolve();
				else signal.addEventListener("abort", () => resolve(), { once: true });
				return promise;
			},
			getSessionId: () => getToolSessionManager().getSessionId(),
			getSessionIdentityGeneration: () => getToolSessionManager().getSessionIdentityGeneration(),
			getCwdGeneration: () => getToolSessionManager().getCwdGeneration(),
			getArtifactOwnerToken,
			captureInheritedArtifactOwner: asyncJobManagerOwned
				? undefined
				: () => {
						const current = captureArtifactOwner();
						const producer = getToolSessionManager();
						const ownerTranscriptFile = producer.isManagedDestination()
							? undefined
							: (producer.getSessionFile() ?? undefined);
						const predicate = (receiver?: SessionManager | symbol) => {
							if (!current()) return false;
							if (typeof receiver === "symbol") return receiver === producer.getArtifactOwnerToken();
							if (!receiver || receiver === producer) return true;
							// A shared job endpoint alone cannot make a child's artifact IDs
							// resolvable by the session that receives ordinary completions.
							const store = producer.getArtifactManager();
							return store !== null && receiver.isArtifactManagerAuthorized(store);
						};
						return attachTaskOwnerTranscript(predicate, ownerTranscriptFile);
					},
			captureTaskArtifactOwner: asyncJobManager
				? () => {
						const owner = getToolSessionManager();
						const path = owner.isManagedDestination() ? undefined : owner.getSessionFile();
						const current = asyncJobManagerOwned
							? asyncJobManager!.captureTaskArtifactOwner()
							: captureArtifactOwner();
						// Explicit paths cannot follow a relocation that completed during admission.
						// A child borrowing the manager keeps its own owner/path fence.
						return () => current() && (!path || owner.getSessionFile() === path);
					}
				: undefined,
			// Subagents inherit the parent's manager; its registered endpoint is
			// authoritative for owned-registration keying and endpoint-first
			// manager lookup (the child's own id is never registered), so tools
			// pass the same endpoint the manager's completion callback resolves
			// (review thread P1). For a top-level session this equals the
			// session id.
			getAsyncEndpointId: () => AsyncJobManager.endpointIdOf(asyncJobManager) ?? asyncJobEndpointId,
			registerForegroundFoldParticipant: adapter =>
				session?.registerForegroundFoldParticipant(adapter) ?? (() => {}),
			hasForegroundBashBackgroundRequestHandler: () => session?.hasForegroundBashBackgroundRequestHandler() ?? false,
			requestForegroundBashBackground: (reason, adapter) =>
				Promise.resolve(session?.requestForegroundBashBackground(reason, adapter) ?? false),

			getCredentialSessionId: () => session?.credentialSessionId ?? credentialSessionId,
			getMcpManager: () => mcpManager ?? parentMcpManager,
			isManagedSessionDestination: () => getToolSessionManager().isManagedDestination(),
			getActiveSkillState: () => session?.getActiveSkillState(),
			getActiveSkillPhase: () => session?.getActiveSkillPhase(),
			getDeepInterviewAskStage: () => session?.getDeepInterviewAskStage(),
			getHindsightSessionState: () => session?.getHindsightSessionState(),
			get model() {
				return agent?.state.model ?? model;
			},
			get serviceTier() {
				// Live parent service-tier intent (e.g. runtime `/fast on|off`), inherited
				// by `inherit` subagents. Only fall back to the startup tier when there is
				// no live agent yet — never `??`, or an intentional `/fast off`
				// (serviceTier === undefined) would be resurrected to the startup value.
				return agent ? agent.serviceTier : initialServiceTier;
			},
			isFastForSubagentProvider: (provider, supportsServiceTier) =>
				session?.isFastForSubagentProvider(provider, supportsServiceTier) ?? false,
			getAgentId: () => resolvedAgentId,
			bashAllowedPrefixes: options.bashAllowedPrefixes,
			bashRestrictionProfile: options.bashRestrictionProfile,
			findSkipsSymlinks: options.findSkipsSymlinks,
			skipIgnoreFiles: options.skipIgnoreFiles,
			goalToolAllowedOps: options.goalToolAllowedOps,
			discoverableToolAllowedNames: options.discoverableToolAllowedNames,
			canReadAudio: () => session?.canReadAudio() === true,
			canReadVideo: () => session?.canReadVideo() === true,
			useSampledVideoFrames: () => session?.usesSampledVideoFrames?.() === true,
			getVideoMessages: () => {
				if (
					!modelSupportsVideoAttachments(session?.model) ||
					session.sessionManager.isFilesystemConfined() ||
					settings.get("images.blockImages") ||
					!session.getActiveToolNames().includes("video_read")
				)
					return [];
				const messages = session.messages;
				if (!messages.some(message => message.role === "compactionSummary")) return messages;
				const refs = compactedVideos();
				return refs.length
					? [...messages, { role: "user", content: [], videoReferences: refs, timestamp: 0 }]
					: messages;
			},
			getToolByName: name => session?.getToolByName(name),
			getToolForExecution: (name, toolOptions) => session?.getToolForExecution(name, toolOptions),
			agentRegistry,
			getSessionSpawns: () => options.spawns ?? "*",
			getMasterBashCapability: () => masterModeContext?.getCapability(),
			getMasterOwnerSessionId: () => masterModeContext?.ownerSessionId,
			getModelString: () => (hasExplicitModel && model ? formatModelString(model) : undefined),
			getActiveModelString,
			getPlanModeState: () => session?.getPlanModeState(),
			getGoalModeState: () => session?.getGoalModeState(),
			getWorkflowGateEmitter: () => session?.getWorkflowGateEmitter(),
			getAskAnswerSource: () => session?.getAskAnswerSource(),
			getGoalRuntime: () => session?.goalRuntime,
			getSdkPermissionMode: () => session?.sdkPermissionMode ?? "allow",
			getSdkPermissionProvider: () => session?.getSdkPermissionProvider(),
			getClientBridge: () => session?.clientBridge,
			isSessionDisposed: () => session?.isDisposed ?? false,
			getCompactContext: () => session.formatCompactContext(),
			getTodoPhases: () => session.getTodoPhases(),
			setTodoPhases: phases => session.setTodoPhases(phases),
			// Generic tool discovery (unified — covers built-in + MCP + extension)
			isToolDiscoveryEnabled: () => session.isToolDiscoveryEnabled(),
			getDiscoverableTools: filter => session.getDiscoverableTools(filter),
			getDiscoverableToolSearchIndex: () => session.getDiscoverableToolSearchIndex(),
			getSelectedDiscoveredToolNames: () => session?.getSelectedDiscoveredToolNames() ?? [],
			activateDiscoveredTools: toolNames => session.activateDiscoveredTools(toolNames),
			getCheckpointState: () => session.getCheckpointState(),
			setCheckpointState: state => session.setCheckpointState(state ?? undefined),
			getToolChoiceQueue: () => session.toolChoiceQueue,
			buildToolChoice: name => {
				const m = session.model;
				return m ? buildNamedToolChoice(name, m) : undefined;
			},
			buildToolChoiceResult: name => buildNamedToolChoiceResult(name, session.model),
			sendCustomMessage: (msg, opts) => session.sendCustomMessage(msg, opts),
			[captureMonitorNotificationDestination]: () => session[captureMonitorNotificationDestination](),
			[sendMonitorNotification]: (msg, opts) => session[sendMonitorNotification](msg, opts),
			purgeQueuedCustomMessages: (predicate, onTransfer) => session.purgeQueuedCustomMessages(predicate, onTransfer),
			peekQueueInvoker: () => session.peekQueueInvoker(),
			peekStandingResolveHandler: () => session.peekStandingResolveHandler(),
			setStandingResolveHandler: handler => session.setStandingResolveHandler(handler),
			allocateOutputArtifact: toolType => getToolSessionManager().allocateArtifactPath(toolType),
			captureArtifactPublication: () => {
				const capability = sessionArtifactCapability(getToolSessionManager());
				if (!capability) throw new Error("Session artifact publication authority is unavailable.");
				return capability.captureArtifactPublication();
			},
			getArtifactManager: () => getToolSessionManager().getArtifactManager(),
			getSnapshotArtifactsDir: () => getToolSessionManager().getSnapshotArtifactsDir(),
			isArtifactManagerAuthorized: manager => getToolSessionManager().isArtifactManagerAuthorized(manager),
			adoptArtifactManager: manager => getToolSessionManager().adoptArtifactManager(manager),
			releaseArtifactManager: manager => getToolSessionManager().releaseArtifactManager(manager),
			ensureArtifactManager: () => getToolSessionManager().ensureArtifactManager(),
			registerSessionCleanup: cleanup => {
				if (!session) throw new Error("Cannot register session cleanup before session initialization completes");
				return session.registerToolSessionTransitionCleanup(cleanup);
			},
			mcpConfigPath: explicitMcpConfigPath,
			settings,
			getLocalProtocolOptions,
			authStorage,
			modelRegistry,
			getTelemetry: () => agent?.telemetry,
			buildForkContextSeed: forkOptions => session.buildForkContextSeed(forkOptions),
		};

		// Wire process-wide internal URL singletons owned by their real classes.
		// Top-level sessions install the active snapshots; subagents inherit them.
		// Artifact and agent-output URLs resolve against explicitly authorized
		// directories only (see `authorizedArtifactsDirsFromContext`): the
		// caller's own `sessionManager.getArtifactsDir()` plus, when this session
		// adopted a shared `ArtifactManager` (subagent tree membership),
		// `getAuthorizedArtifactsDirs` below. There is no registry-wide lookup.
		const localProtocolOptions = getLocalProtocolOptions();
		if (!options.parentTaskPrefix) {
			setActiveSkills(skills);
			setActiveRules(
				sessionRules,
				sessionManager.isFilesystemConfined()
					? WorkspaceConfinement.forRoot(sessionManager.getCwd()).root
					: undefined,
			);
			// Claim process-cwd authority for the FIRST top-level session launched at
			// the process cwd. A later sibling launched at the same root does not get
			// the claim, so its rescope leaves process-global state (chdir,
			// capabilities, plugin caches, browser tab cwd) untouched.
			if (!isCanonicalSubSession && path.resolve(process.cwd()) === path.resolve(sessionManager.getCwd())) {
				processCwdClaimed = SessionManager.claimProcessCwdOwnership(sessionManager);
			}
			if (asyncJobManager) {
				// Register under the session endpoint so concurrent sessions'
				// owned work settles in the correct manager (review thread P1).
				// `session` is not yet constructed here; the provider identity is
				// the endpoint identity. ADMIT THE ENDPOINT FIRST: a second
				// top-level session constructed or resumed under an endpoint id
				// already held by another LIVE manager must fail construction
				// BEFORE the global instance is replaced — otherwise the
				// rejected construction leaves this orphan manager as the
				// process-global instance, redirecting global-manager
				// consumers away from the live session (review thread P1).
				if (!AsyncJobManager.registerForEndpoint(asyncJobEndpointId, asyncJobManager)) {
					throw new Error(
						`Cannot construct session "${asyncJobEndpointId}": the endpoint id is already held by another live async job manager`,
					);
				}
				asyncJobManagerAdmitted = true;
				priorAsyncJobManager = AsyncJobManager.instance();
				if (priorAsyncJobManager) recordLiveAsyncJobManagerPredecessors(asyncJobManager, priorAsyncJobManager);
				AsyncJobManager.setInstance(asyncJobManager);
			}
		}
		await initializeLocalRoot(localProtocolOptions);
		if (options.localProtocolOptions) {
			disposeLocalProtocolOverride = LocalProtocolHandler.installOverride(options.localProtocolOptions);
		}
		toolSession.getArtifactsDir = getArtifactsDir;
		toolSession.getAgentModelOverrides = () =>
			session?.getAgentModelOverrides() ?? settings.get("task.agentModelOverrides");
		toolSession.hasSessionAgentModelOverride = role => session?.hasSessionAgentModelOverride(role) ?? false;
		toolSession.getEffectiveModelRole = role => resolveSessionModelRole(role);
		// Live parent profile accessor for task/subagent dispatch: profile-owned
		// persisted model overrides may resolve through preset-equivalent aliases
		// only while an active profile claims them (see task/executor.ts).
		(toolSession as ToolSession & { getActiveModelProfile?: () => string | undefined }).getActiveModelProfile = () =>
			session?.getActiveModelProfile();
		toolSession.getAuthorizedArtifactsDirs = () => {
			const manager = getToolSessionManager().getArtifactManager();
			return manager ? [manager.dir] : [];
		};
		toolSession.agentOutputManager = new AgentOutputManager(getArtifactsDir, {
			parentPrefix: options.parentTaskPrefix,
			getArtifactOwnerToken,
			getSessionIdentityGeneration: () => getToolSessionManager().getSessionIdentityGeneration(),
			getAuthorizedArtifactsDirs: toolSession.getAuthorizedArtifactsDirs,
		});
		toolSession.getTaskPool = () => taskPool;

		// Create built-in tools (already wrapped with meta notice formatting)
		const builtinTools = await logger.time(
			"createAllTools",
			createTools,
			toolSession,
			options.toolNames,
			automationTools,
		);
		const taskFacade = builtinTools.find(tool => tool.name === "task") as LazyAgentTool | undefined;

		// A top-level session loads MCP tools from three bounded surfaces: a
		// caller-supplied exact config (`--mcp-config`), conventional native
		// user/project registrations (`~/.gjc/agent/mcp.json` and `.gjc/mcp.json`
		// written by `gjc mcp add`; disabled by `--no-mcp`), and plugin-bundle
		// MCP servers (created below after `customTools` is populated). Existing
		// caller-supplied managers remain available for legacy in-process callers.
		const strictToolAllowlist = options.strictToolAllowlist
			? new Set(options.strictToolAllowlist.map(name => name.toLowerCase()))
			: undefined;
		const isStrictToolAllowed = (name: string): boolean =>
			strictToolAllowlist === undefined || strictToolAllowlist.has(name.toLowerCase());
		const customTools: CustomTool[] = [];
		const exactMcpToolNames: string[] = [];
		const pluginMcpToolNames: string[] = [];
		const conventionalMcpToolNames: string[] = [];
		let inheritedMcpManager: MCPManager | undefined;
		let inheritedMcpManagerToolNames: string[] = [];
		let inheritedMcpToolsSnapshot: readonly CustomTool[] = [];
		let pendingInheritedMcpToolsSnapshot: readonly CustomTool[] | undefined;
		let deferredExactMcpConfig: { manager: MCPManager; configPath: string; lifecycleOrigin?: boolean } | undefined;
		let deferredConventionalMcp:
			| {
					manager: MCPManager;
					cleanup: OwnedMcpManagerCleanup;
					configs: Record<string, MCPServerConfig>;
					sources: Record<string, SourceMeta>;
					conventionalConfigs: Record<string, MCPServerConfig>;
					pluginNames?: ReadonlySet<string>;
					pluginProvenance?: ReadonlyMap<string, GjcPluginMcpServerProvenance>;
					hosted?: { inheritedContext: InheritedContextGate };
			  }
			| undefined;

		// Add image tools when an image role model is configured. A confined session
		// does not receive this unaudited external-provider tool.
		const { getImageGenTools } = await import("../tools/image-gen");
		const imageGenTools = sessionManager.isFilesystemConfined()
			? []
			: await logger.time("getImageGenTools", () => getImageGenTools(modelRegistry, settings));
		if (imageGenTools.length > 0) {
			customTools.push(...(imageGenTools as unknown as CustomTool[]));
		}
		// Add web search tools
		if (options.toolNames?.includes("web_search")) {
			const { getSearchTools } = await import("../web/search");
			customTools.push(...getSearchTools(settings));
		}

		const getReservedSubskillToolNames = () => [
			...new Set([
				...builtinTools.map(tool => tool.name),
				...(options.toolNames?.map(name => name.toLowerCase()) ?? []),
				...(options.customTools?.map(tool => (isCustomTool(tool) ? tool.name : tool.name)) ?? []),
				...customTools.map(tool => tool.name),
			]),
		];
		// Registry load performs v1-to-v2 metadata migration without importing
		// plugin implementations. Keep this declaration phase before any subskill
		// tool activation so an entry cannot be live on both paths.
		const gjcToolDeclarations = trustedPromptOnly
			? undefined
			: await getGjcPluginToolDeclarations(cwd, { includeProject: includeProjectPluginScope });

		const gjcSubskillToolContext = options.gjcSubskillToolContext;
		if (gjcSubskillToolContext?.parent.trim() && gjcSubskillToolContext.phase.trim()) {
			const pluginTools = await loadActiveSubskillTools({
				cwd: gjcSubskillToolContext.cwd ?? cwd,
				sessionId: gjcSubskillToolContext.sessionId ?? logicalSessionId,
				parent: gjcSubskillToolContext.parent,
				phase: gjcSubskillToolContext.phase,
				reservedToolNames: getReservedSubskillToolNames(),
				includeProject: includeProjectPluginScope,
			});
			if (pluginTools.length > 0) {
				customTools.push(...pluginTools);
			}
		} else {
			for (const skill of skills) {
				const phase = await resolveCurrentPhaseForParent({
					cwd,
					sessionId: logicalSessionId,
					parent: skill.name,
				});
				const pluginTools = await loadActiveSubskillTools({
					cwd,
					sessionId: logicalSessionId,
					parent: skill.name,
					phase,
					reservedToolNames: getReservedSubskillToolNames(),
					includeProject: includeProjectPluginScope,
				});
				if (pluginTools.length > 0) {
					customTools.push(...pluginTools);
				}
			}
		}

		// GJC bundle runtime evidence for this activation. Producers below return
		// findings into this caller-owned accumulator and never publish; exactly one
		// complete snapshot is published once every producer has run.
		const gjcRuntimeStore = new GjcRuntimeSnapshotStore();
		let gjcProducersComplete = !trustedPromptOnly;
		let gjcActivationGeneration = 0;
		if (!trustedPromptOnly) {
			try {
				gjcActivationGeneration = gjcActivationGenerationFor(
					await currentActivationFingerprint({ cwd, includeProject: includeProjectPluginScope }),
				);
			} catch (error) {
				// Without a readable activation generation no snapshot can be proven
				// current, so publish nothing rather than a snapshot consumers cannot
				// validate against.
				gjcProducersComplete = false;
				logger.warn("Failed to derive GJC bundle activation generation", { error: safeErrorForLog(error) });
			}
		}
		const gjcFindings = new GjcRuntimeFindingAccumulator(gjcActivationGeneration);

		// Always-on GJC plugin bundle tools (validated registry surfaces). This is
		// additive and a no-op when no plugins are installed for the cwd. Surfaces
		// are hash-verified and collision-checked; declared names are authoritative.
		if (loadInstalledPlugins) {
			try {
				const pluginToolResult = await loadAlwaysOnPluginTools({
					cwd,
					reservedToolNames: [...getReservedSubskillToolNames(), ...customTools.map(tool => tool.name)],
					declarations: gjcToolDeclarations,
					includeProject: includeProjectPluginScope,
				});
				if (pluginToolResult.tools.length > 0) {
					customTools.push(...pluginToolResult.tools);
					cwdCapturingToolNames.push(...pluginToolResult.tools.map(tool => tool.name));
					cwdPluginToolNames.push(...pluginToolResult.tools.map(tool => tool.name));
				}
				for (const q of pluginToolResult.quarantine) {
					gjcFindings.add({
						identity: q.identity,
						surfaceId: q.surfaceId,
						code: q.code,
						message: q.message,
						decision: "quarantined",
						provenance: { source: "plugin-bundle", plugin: q.plugin },
					});
					logger.warn("Quarantined GJC plugin surface", { plugin: q.plugin, surface: q.surfaceId, code: q.code });
				}
			} catch (error) {
				gjcProducersComplete = false;
				logger.warn("Failed to load always-on GJC plugin tools", { error: safeErrorForLog(error) });
			}
		}

		const preExactCustomToolNames = customTools.map(tool => tool.name);
		// Connect the conventional-autoload manager and run its registration
		// bookkeeping. Shared by the eager startup path and the deferred starter so
		// a deferred session registers exactly what an eager one would.
		const connectOwnedConventionalMcp = async (
			owned: MCPManager,
			mergedConfigs: Record<string, MCPServerConfig>,
			mergedSources: Record<string, SourceMeta>,
			conventionalConfigs: Record<string, MCPServerConfig>,
			pluginNames: ReadonlySet<string>,
			pluginMcpProvenance: ReadonlyMap<string, GjcPluginMcpServerProvenance>,
			cleanupOwned: OwnedMcpManagerCleanup,
		): Promise<MCPLoadResult> => {
			let result: MCPLoadResult;
			try {
				result = await owned.connectServers(mergedConfigs, mergedSources as never);
				if (sessionMcpGrant) for (const name of result.errors.keys()) sessionMcpFailures.add(name);
			} catch (error) {
				if (
					safeIsInstanceOf(error, McpManagerCleanupError) ||
					safeIsInstanceOf(error, McpManagerCleanupDiagnosticError) ||
					safeReadCleanupDiagnostic(error) !== undefined
				)
					throw error;
				// Avoid leaking partially-started server processes on failure.
				const retryAfterStartupCleanupFailure = options.enableMCP === false && !options.deferMcpConfigStartup;
				let cleanupError: unknown;
				let cleanupFailed = false;
				try {
					await cleanupOwned();
				} catch (disconnectError) {
					cleanupFailed = true;
					cleanupError = disconnectError;
				}
				if (cleanupFailed) {
					if (retryAfterStartupCleanupFailure) throw new McpStartupCleanupRetryError(error);
					if (pluginNames.size > 0) {
						throw new McpPluginStartupCleanupDiagnosticError(error, cleanupError);
					}
					throw attachMcpCleanupDiagnostic(error, cleanupError);
				}
				throw error;
			}
			const conventionalServerNames = new Set(
				Object.keys(conventionalConfigs).filter(name => !pluginNames.has(name)),
			);
			for (const tool of result.tools) {
				if (tool instanceof DeferredMCPTool && conventionalServerNames.has(tool.mcpServerName)) {
					cachedConventionalMcpServerNames.add(tool.mcpServerName);
				}
			}
			for (const [server, err] of result.errors) {
				const provenance = pluginMcpProvenance.get(server);
				if (provenance) {
					gjcFindings.add({
						identity: provenance.identity,
						surfaceId: provenance.surfaceId,
						code: "runtime_mismatch",
						message: `MCP server connection failed: ${safePluginMcpDiagnostic(err)}`,
						decision: "error",
						provenance: {
							source: "plugin-bundle",
							plugin: provenance.identity.name,
							scope: provenance.identity.scope,
						},
					});
				}
				if (provenance) {
					logger.error("GJC plugin MCP connection failed", {
						path: `mcp:${server}`,
						error: safePluginMcpDiagnostic(err),
					});
				} else if (!isMCPStartupTimeoutError(err)) {
					logger.warn("MCP server connection failed", {
						path: `mcp:${server}`,
						// MCPLoadResult stores failures as strings, so their original
						// type is unavailable here; use the manager classifier's safe fallback.
						error: "transport-error",
					});
				}
			}
			const failedPluginNames = new Set([...result.errors.keys()].filter(name => pluginMcpProvenance.has(name)));
			const connectedPluginNames = new Set(
				result.connectedServers.filter(name => pluginNames.has(name) && !failedPluginNames.has(name)),
			);
			const trustedPluginServerNames = new Set(
				[...pluginMcpProvenance.keys()].filter(name => !failedPluginNames.has(name)),
			);
			const connectedTrustedPluginNames = new Set(
				[...connectedPluginNames].filter(name => trustedPluginServerNames.has(name)),
			);
			const unsettledPluginNames = [...pluginNames].filter(
				name =>
					!failedPluginNames.has(name) &&
					!connectedPluginNames.has(name) &&
					owned.getConnectionStatus(name) !== "disconnected",
			);
			let pluginCleanupFailed = false;
			for (const server of unsettledPluginNames) {
				const provenance = pluginMcpProvenance.get(server);
				if (!provenance) continue;
				let message =
					"MCP server did not produce a complete startup result within its declared startup window; its tools are unavailable for this session";
				let cleanupDiagnostic: string | undefined;
				failedPluginNames.add(server);
				try {
					await owned.disconnectServer(server);
				} catch (error) {
					pluginCleanupFailed = true;
					cleanupDiagnostic = safePluginMcpDiagnostic(error);
				}
				if (owned.getConnectionStatus(server) !== "disconnected") {
					pluginCleanupFailed = true;
					cleanupDiagnostic ??= "server remained connected or connecting after disconnect";
				}
				if (cleanupDiagnostic !== undefined) message += `; cleanup diagnostic: ${cleanupDiagnostic}`;
				gjcFindings.add({
					identity: provenance.identity,
					surfaceId: provenance.surfaceId,
					code: "runtime_mismatch",
					message,
					decision: "error",
					provenance: {
						source: "plugin-bundle",
						plugin: provenance.identity.name,
						scope: provenance.identity.scope,
					},
				});
				logger.error("GJC plugin MCP startup did not settle", {
					path: `mcp:${server}`,
					error: message,
					...(cleanupDiagnostic === undefined ? {} : { cleanupDiagnostic }),
				});
			}
			failedPluginMcpManagerServers.set(owned, new Set(failedPluginNames));
			if (pluginCleanupFailed) pluginMcpCleanupFailures.add(owned);
			const successfulTools = result.tools.filter(
				tool => tool.mcpServerName === undefined || !failedPluginNames.has(tool.mcpServerName),
			);
			// Only a connection still in its startup window or a cached fallback
			// needs the mixed manager to remain mutable. Successfully connected
			// ordinary tools do not delay the synchronous seal; cached fallbacks keep
			// their reconnect path available while they remain published.
			const unsettledConventionalNames = [...conventionalServerNames].filter(
				name => owned.getConnectionStatus(name) === "connecting" || cachedConventionalMcpServerNames.has(name),
			);
			const retainOwnedManager =
				result.connectedServers.length > 0 ||
				unsettledConventionalNames.length > 0 ||
				successfulTools.length > 0 ||
				pluginCleanupFailed;
			if (retainOwnedManager) {
				mcpManager = owned;
				ownsMcpManager = true;
				customTools.push(...(successfulTools as CustomTool[]));
				ownedMcpManagerTools = successfulTools as CustomTool[];
				ownedMcpManagerToolNames = successfulTools.map(tool => tool.name);
				cwdCapturingToolNames.push(...successfulTools.map(tool => tool.name));
				for (const name of conventionalServerNames) ownedConventionalMcpServerNames.add(name);
				pluginMcpManagerServers.set(owned, trustedPluginServerNames);
				conventionalMcpManagerServers.set(owned, conventionalServerNames);
				for (const tool of successfulTools) {
					const serverName = tool.mcpServerName;
					if (serverName === undefined) continue;
					if (connectedTrustedPluginNames.has(serverName)) pluginMcpToolNames.push(tool.name);
					else {
						conventionalMcpToolNames.push(tool.name);
					}
				}
				publishOwnedMcpTools = true;
				// Keep plugin config authority fixed even while a conventional cached
				// fallback needs reconnects; a full reload would disconnect and lose the
				// plugin-bundle configs because native discovery does not reload them.
				if (pluginNames.size > 0) {
					if (connectedTrustedPluginNames.size > 0 && unsettledConventionalNames.length === 0) {
						owned.sealConnectionSet();
					} else {
						owned.freezeConnectionSet();
					}
				}
			} else {
				try {
					await cleanupOwned();
				} catch (cleanupError) {
					throw new McpManagerCleanupError(cleanupError);
				}
			}
			return result;
		};
		// Deferred discovery and the manager enforcing it must use the same consent snapshot.
		const confinedMcp = sessionManager.isFilesystemConfined();
		const projectMcp = resolveNativeProjectMcpAutoload(settings, confinedMcp, requireProjectMcpOptIn);
		const discoverHostedChildMcp = async (gate: InheritedContextGate) => {
			const identities = gate.authorizedMcpToolIdentities();
			if (!identities) throw new Error("Inherited MCP authority is not installed.");
			let conventionalConfigs: Record<string, MCPServerConfig> = {};
			let conventionalSources: Record<string, SourceMeta> = {};
			if (enableMcpAutoload) {
				try {
					const loaded = await loadAllMCPConfigs(cwd, {
						agentDir,
						enableProjectConfig: projectMcp.enableProjectConfig,
						excludeProjectScope: projectMcp.excludeProjectScope,
						confined: confinedMcp,
						autoloadOnly: true,
						nativeOnly: true,
						settings,
					});
					omitUnapprovedProjectStdio(loaded.configs, loaded.sources, projectMcp.allowProjectStdio);
					conventionalConfigs = loaded.configs;
					conventionalSources = loaded.sources;
					for (const warning of loaded.warnings) {
						logger.warn("MCP conventional discovery warning", { warning });
					}
					if (loaded.configurationWarning) {
						logger.warn("MCP configuration unavailable.");
					}
				} catch (error) {
					logger.warn("Failed to discover conventional MCP servers", { error: safeErrorForLog(error) });
				}
			}
			let pluginConfigs: Record<string, MCPServerConfig> = {};
			let pluginMcpProvenance: ReadonlyMap<string, GjcPluginMcpServerProvenance> = new Map();
			try {
				const pluginResult = loadInstalledPlugins
					? await buildPluginMcpConfigs({
							cwd,
							includeProject: includeProjectPluginScope,
							excludeProjectScope: !projectMcp.enableProjectConfig || projectMcp.excludeProjectScope,
						})
					: { configs: {}, quarantine: [], serverProvenance: new Map() };
				pluginConfigs = pluginResult.configs;
				pluginMcpProvenance = pluginResult.serverProvenance;
				for (const q of pluginResult.quarantine) {
					gjcFindings.add({
						identity: q.identity,
						surfaceId: q.surfaceId,
						code: q.code,
						message: q.message,
						decision: "quarantined",
						provenance: { source: "plugin-bundle", plugin: q.plugin },
					});
					logger.warn("Quarantined GJC plugin MCP", {
						plugin: q.plugin,
						surfaceId: q.surfaceId,
						code: q.code,
					});
				}
			} catch (error) {
				gjcProducersComplete = false;
				const cleanupDiagnostic = safeReadCleanupDiagnostic(error);
				logger.warn("Failed to wire GJC plugin MCP servers", {
					error: safeErrorForLog(error),
					cleanupDiagnostic: safeCleanupDiagnosticForLog(cleanupDiagnostic),
				});
			}
			const pluginNames = new Set(Object.keys(pluginConfigs));
			const mergedConfigs = { ...conventionalConfigs, ...pluginConfigs };
			const mergedSources = {
				...conventionalSources,
				...Object.fromEntries(
					Object.keys(pluginConfigs).map(name => [
						name,
						{
							provider: "gjc-plugins",
							providerName: "GJC plugin bundle",
							level: projectMcp.excludeProjectScope ? "user" : "project",
						},
					]),
				),
			} as Record<string, SourceMeta>;
			const filter = (configs: Record<string, MCPServerConfig>, sources: Record<string, SourceMeta>) => {
				const filteredConfigs: Record<string, MCPServerConfig> = {};
				const filteredSources: Record<string, SourceMeta> = {};
				for (const [name, config] of Object.entries(configs)) {
					let identity: string;
					try {
						identity = computeMCPImplementationIdentity(name, config);
					} catch {
						continue;
					}
					if (!identities.has(identity)) continue;
					let guarded = config;
					if ("command" in config) {
						const existingSpawnGuard = config.spawnGuard;
						guarded = {
							...config,
							spawnGuard: async launch => {
								if (existingSpawnGuard) await existingSpawnGuard(launch);
								let current: string;
								try {
									current = computeMCPImplementationIdentity(name, config);
								} catch {
									throw new Error(
										`MCP server "${name}" launch artifact identity could not be established at spawn.`,
									);
								}
								if (!identities.has(current)) {
									throw new Error(`MCP server "${name}" launch artifact changed before spawn.`);
								}
							},
						};
					}
					filteredConfigs[name] = guarded;
					const source = sources[name];
					if (source) filteredSources[name] = source;
				}
				return { configs: filteredConfigs, sources: filteredSources };
			};
			const filteredConventional = filter(conventionalConfigs, conventionalSources);
			const filteredMerged = filter(mergedConfigs, mergedSources);
			const filteredPluginNames = new Set(
				[...pluginNames].filter(name => Object.hasOwn(filteredMerged.configs, name)),
			);
			const filteredPluginProvenance = new Map(
				[...pluginMcpProvenance].filter(([name]) => filteredPluginNames.has(name)),
			);
			return {
				mergedConfigs: filteredMerged.configs,
				mergedSources: filteredMerged.sources,
				conventionalConfigs: filteredConventional.configs,
				pluginNames: filteredPluginNames,
				pluginProvenance: filteredPluginProvenance,
			};
		};
		if (explicitMcpConfigPath !== undefined) {
			const owned = new MCPManager(cwd, null, {
				toolsOnly: true,
				confined: sessionManager.isFilesystemConfined(),
				sharedPoolIdleMs: settings.get("mcp.sharedPoolIdleMs"),
				...(lifecycleMcpStartupTimeoutMs !== undefined
					? { maxStartupTimeoutMs: lifecycleMcpStartupTimeoutMs }
					: {}),
			});
			owned.setAuthStorage(authStorage);
			installMcpInputHandler(owned);
			mcpManager = owned;
			ownsMcpManager = true;
			registerOwnedMcpManagerCleanup(owned);
			if (options.deferMcpConfigStartup) {
				deferredExactMcpConfig = {
					manager: owned,
					configPath: explicitMcpConfigPath,
					lifecycleOrigin: lifecycleMcpOrigin,
				};
			} else {
				const result = lifecycleMcpOrigin
					? await owned.discoverAndConnect({
							configPath: explicitMcpConfigPath,
							lifecycleOrigin: true,
						})
					: await owned.discoverAndConnect({ configPath: explicitMcpConfigPath });
				const resultTools = result.tools as CustomTool[];
				exactMcpToolNames.push(...resultTools.map(tool => tool.name));
				customTools.push(...resultTools);
				cwdCapturingToolNames.push(...resultTools.map(tool => tool.name));
				if (result.errors.size > 0 || result.tools.length === 0) {
					logger.warn("MCP tools could not be loaded.");
				}
			}
		} else if (options.inheritedContext && !mcpManager && !isCanonicalSubSession) {
			// Hosted children must not discover or connect MCP endpoints before the
			// signed inherited context installs the parent-authorized identities.
			const owned = new MCPManager(cwd, null, {
				sharedPoolIdleMs: settings.get("mcp.sharedPoolIdleMs"),
				allowUntrustedProjectStdio: projectMcp.allowProjectStdio,
				enableProjectConfig: projectMcp.enableProjectConfig,
				excludeProjectScope: projectMcp.excludeProjectScope,
				confined: confinedMcp,
			});
			owned.setAuthStorage(authStorage);
			const cleanupOwned = registerOwnedMcpManagerCleanup(owned);
			sessionMcpStartupSettled = false;
			deferredConventionalMcp = {
				manager: owned,
				cleanup: cleanupOwned,
				configs: {},
				sources: {},
				conventionalConfigs: {},
				hosted: { inheritedContext: options.inheritedContext },
			};
			mcpManager = owned;
			ownsMcpManager = true;
		} else if (!mcpManager && !isCanonicalSubSession) {
			// Conventional MCP autoload: top-level standalone sessions consume
			// enabled registrations from GJC's own native configs — project
			// `.gjc/mcp.json` and user `~/.gjc/agent/mcp.json` (written by
			// `gjc mcp add`). Native project scope wins over native user scope on
			// name collisions (capability priority), and plugin-bundle MCPs below
			// override conventional entries with the same name. Claude Code/Codex
			// MCP files are explicit import sources into `.gjc` (#4291), never
			// implicit runtime authorities here. `--no-mcp` opts a session out;
			// `--mcp-config` exact-file sessions never reach here. The owned manager's
			// tools are surfaced as always-on custom tools (like plugin MCPs), so an
			// ordinary session exposes them without needing MCP discovery mode.
			let conventionalConfigs: Record<string, MCPServerConfig> = {};
			let conventionalSources: Record<string, SourceMeta> = {};
			if (enableMcpAutoload) {
				try {
					const loaded = await loadAllMCPConfigs(cwd, {
						// User scope is this session's agent directory, the same file
						// `gjc mcp add` (user scope) writes; an SDK embedder that runs on
						// its own agent directory autoloads its own registrations.
						agentDir,
						// Project files cannot grant consent. Hosts may require the same
						// explicit user opt-in for network transports as for stdio.
						enableProjectConfig: projectMcp.enableProjectConfig,
						excludeProjectScope: projectMcp.excludeProjectScope,
						autoloadOnly: true,
						// Runtime authority is GJC's native `.gjc` config in both scopes;
						// Claude Code/Codex MCP files are explicit import sources into
						// `.gjc`, not implicit competing runtime authorities.
						nativeOnly: true,
						settings,
						// A confined session autoloads neither native scope: the user's own
						// `~/.gjc/agent/mcp.json` is an operator grant that still runs, and
						// whose tools are still called, outside the sandbox.
						confined: confinedMcp,
					});
					omitUnapprovedProjectStdio(loaded.configs, loaded.sources, projectMcp.allowProjectStdio);
					conventionalConfigs = loaded.configs;
					conventionalSources = loaded.sources;
					for (const warning of loaded.warnings) {
						logger.warn("MCP conventional discovery warning", { warning });
					}
					if (loaded.configurationWarning) {
						logger.warn("MCP configuration unavailable.");
					}
				} catch (error) {
					logger.warn("Failed to discover conventional MCP servers", { error: safeErrorForLog(error) });
				}
			}
			// Always-on GJC plugin-bundle MCP servers, merged over conventional
			// servers on name collisions. Top-level sessions own a manager and
			// connect the validated servers; subagents inherit the parent's manager
			// via suppliedMcpManager and never spawn their own (prevents duplicate
			// processes and leaks). Per the plugin product contract, connected MCP
			// tools are surfaced as always-on tools rather than gated behind MCP
			// selection.
			try {
				const {
					configs,
					quarantine,
					serverProvenance: pluginMcpProvenance,
				} = loadInstalledPlugins
					? await buildPluginMcpConfigs({
							cwd,
							includeProject: includeProjectPluginScope,
							excludeProjectScope: !projectMcp.enableProjectConfig || projectMcp.excludeProjectScope,
						})
					: { configs: {}, quarantine: [], serverProvenance: new Map() };
				for (const q of quarantine) {
					gjcFindings.add({
						identity: q.identity,
						surfaceId: q.surfaceId,
						code: q.code,
						message: q.message,
						decision: "quarantined",
						provenance: { source: "plugin-bundle", plugin: q.plugin },
					});
					logger.warn("Quarantined GJC plugin MCP", { plugin: q.plugin, surface: q.surfaceId, code: q.code });
				}
				const pluginNames = new Set(Object.keys(configs));
				const grant =
					isIssuedSessionMcpControlGrant(options.sessionMcpControlGrant) &&
					options.deferMcpConfigStartup === true &&
					enableMcpAutoload &&
					suppliedMcpManager === undefined &&
					explicitMcpConfigPath === undefined &&
					!isCanonicalSubSession &&
					pluginNames.size === 0;
				sessionMcpGrant = grant;
				const mergedConfigs = { ...conventionalConfigs, ...configs };
				const mergedSources = {
					...conventionalSources,
					...Object.fromEntries(
						Object.keys(configs).map(name => [
							name,
							{
								provider: "gjc-plugins",
								providerName: "GJC plugin bundle",
								level: projectMcp.excludeProjectScope ? "user" : "project",
							},
						]),
					),
				};
				// Plugin-source entries omit SourceMeta.path (see connectOwnedConventionalMcp's
				// own bypass of the same mismatch at the manager boundary).
				const mergedSourceMetas = mergedSources as Record<string, SourceMeta>;
				if (Object.keys(mergedConfigs).length > 0 || grant) {
					const conventionalCacheServerNames = new Set(
						Object.keys(conventionalConfigs).filter(name => !pluginNames.has(name)),
					);
					const maxPluginMcpTimeoutMs = Object.values(configs).reduce((maximum, config) => {
						const timeout = config.timeout;
						return typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
							? Math.max(maximum, timeout)
							: maximum;
					}, 0);
					const maxPluginMcpStartupWaitMs = maxPluginMcpTimeoutMs > 0 ? maxPluginMcpTimeoutMs : undefined;
					const owned = new MCPManager(
						cwd,
						conventionalCacheServerNames.size > 0 ? await getOwnedMcpToolCache() : null,
						{
							sharedPoolIdleMs: settings.get("mcp.sharedPoolIdleMs"),
							toolCacheServerNames: conventionalCacheServerNames,
							allowUntrustedProjectStdio: projectMcp.allowProjectStdio,
							enableProjectConfig: projectMcp.enableProjectConfig,
							excludeProjectScope: projectMcp.excludeProjectScope,
							confined: confinedMcp,
							...(maxPluginMcpStartupWaitMs === undefined
								? {}
								: { maxStartupTimeoutMs: maxPluginMcpStartupWaitMs }),
						},
					);
					owned.setAuthStorage(authStorage);
					const cleanupOwned = registerOwnedMcpManagerCleanup(owned);
					// Interactive launches may paint before MCP connects; the deferred
					// starter reconnects this manager after first paint and a startup
					// turn barrier keeps the first prompt from racing tool registration.
					// Plugin-bundle servers never defer: their connect evidence feeds the
					// GJC runtime snapshot published during creation, and a late failure
					// would present a partial pass as a clear one.
					if (options.deferMcpConfigStartup && pluginNames.size === 0 && Object.keys(mergedConfigs).length > 0) {
						sessionMcpStartupSettled = false;
						deferredConventionalMcp = {
							manager: owned,
							cleanup: cleanupOwned,
							configs: mergedConfigs,
							sources: mergedSourceMetas,
							conventionalConfigs,
						};
						// Publish the manager immediately (empty until the starter connects)
						// so /mcp status, reconnect, and resource inspection resolve it once
						// the deferred tools land instead of reporting no manager.
						mcpManager = owned;
						ownsMcpManager = true;
					} else if (Object.keys(mergedConfigs).length === 0) {
						// Granted session with only autoload:false servers: keep an empty owned
						// manager and publish servers connected later through the tool sync.
						mcpManager = owned;
						ownsMcpManager = true;
						pluginMcpManagerServers.set(owned, new Set());
						conventionalMcpManagerServers.set(owned, new Set());
						publishOwnedMcpTools = true;
					} else {
						await connectOwnedConventionalMcp(
							owned,
							mergedConfigs,
							mergedSourceMetas,
							conventionalConfigs,
							pluginNames,
							pluginMcpProvenance,
							cleanupOwned,
						);
					}
				}
			} catch (error) {
				if (safeIsInstanceOf(error, McpStartupCleanupRetryError)) {
					throw (error as McpStartupCleanupRetryError).primaryError;
				}
				const pluginStartupCleanupFailure = safeIsInstanceOf(error, McpPluginStartupCleanupDiagnosticError)
					? (error as McpPluginStartupCleanupDiagnosticError)
					: undefined;
				if (
					!pluginStartupCleanupFailure &&
					(safeIsInstanceOf(error, McpManagerCleanupError) ||
						safeIsInstanceOf(error, McpManagerCleanupDiagnosticError) ||
						safeReadCleanupDiagnostic(error) !== undefined)
				)
					throw error;
				gjcProducersComplete = false;
				const cleanupDiagnostic =
					pluginStartupCleanupFailure?.cleanupDiagnostic ?? safeReadCleanupDiagnostic(error);
				logger.warn("Failed to wire GJC plugin MCP servers", {
					error: pluginStartupCleanupFailure
						? safePluginMcpDiagnostic(pluginStartupCleanupFailure.primaryError)
						: safeErrorForLog(error),
					cleanupDiagnostic: safeCleanupDiagnosticForLog(cleanupDiagnostic),
				});
			}
		} else if (isCanonicalSubSession) {
			// Subagents inherit the parent's MCP tools without owning the manager.
			// They subscribe to catalog changes but never connect or dispose it; the
			// facade is carried explicitly by the parent scope. A strict allowlist
			// without any MCP tool name never subscribes at all.
			const inherited = mcpManager ?? parentMcpManager;
			const allowlistPermitsMcp =
				strictToolAllowlist === undefined || [...strictToolAllowlist].some(name => isMCPToolName(name));
			if (inherited && allowlistPermitsMcp) {
				try {
					inheritedMcpManager = inherited;
					inheritedMcpToolsUnsubscribe = inherited.subscribeToToolsChanged(tools => {
						const snapshot = (tools as CustomTool[]).filter(tool => isStrictToolAllowed(tool.name));
						if (inheritedMcpToolsPublisher) inheritedMcpToolsPublisher(snapshot);
						else pendingInheritedMcpToolsSnapshot = snapshot;
					});
					const inheritedTools = (inherited.getTools() as CustomTool[]).filter(tool =>
						isStrictToolAllowed(tool.name),
					);
					inheritedMcpToolsSnapshot = inheritedTools;
					inheritedMcpManagerToolNames = inheritedTools.map(tool => tool.name);
					customTools.push(...inheritedTools);
					const classifiedTools = classifyInheritedMcpToolNames(inherited, inheritedTools);
					pluginMcpToolNames.push(...classifiedTools.pluginMcpToolNames);
					conventionalMcpToolNames.push(...classifiedTools.conventionalMcpToolNames);
				} catch (error) {
					stopInheritedMcpToolsSubscription();
					inheritedMcpManager = undefined;
					inheritedMcpToolsSnapshot = [];
					pendingInheritedMcpToolsSnapshot = undefined;
					logger.warn("Failed to inherit MCP tools in subagent", { error: safeErrorForLog(error) });
				}
			}
		}
		// MCP routing is scope-held; no process-global manager registration.

		// Recognized hook conventions are a bounded additional source: their descriptors
		// normalize before import and then adapt into the authoritative ExtensionRunner.
		// General extension-module discovery runs further below, before that runner is built.
		if (strictToolAllowlist) {
			for (let index = customTools.length - 1; index >= 0; index--) {
				if (!isStrictToolAllowed(customTools[index].name)) customTools.splice(index, 1);
			}
			for (const names of [
				exactMcpToolNames,
				pluginMcpToolNames,
				conventionalMcpToolNames,
				inheritedMcpManagerToolNames,
				ownedMcpManagerToolNames,
			]) {
				const allowed = names.filter(isStrictToolAllowed);
				names.splice(0, names.length, ...allowed);
			}
			ownedMcpManagerTools = ownedMcpManagerTools.filter(tool => isStrictToolAllowed(tool.name));
			inheritedMcpToolsSnapshot = inheritedMcpToolsSnapshot.filter(tool => isStrictToolAllowed(tool.name));
			if (pendingInheritedMcpToolsSnapshot) {
				pendingInheritedMcpToolsSnapshot = pendingInheritedMcpToolsSnapshot.filter(tool =>
					isStrictToolAllowed(tool.name),
				);
			}
		}
		const inlineExtensions: ExtensionFactory[] = [...(options.extensions ?? [])];
		const discoveredHookExtensions: Array<{ factory: ExtensionFactory; name: string }> = [];
		if (customTools.length > 0) {
			inlineExtensions.push(
				createCustomToolsExtension(omitPluginMcpNameShadows(customTools), resolveSessionModelRole),
			);
		}
		if (!options.disableExtensionDiscovery && !sessionManager.isFilesystemConfined()) {
			try {
				const hookExtensions = await discoverAndLoadHookExtensions(options.hookPaths ?? [], cwd);
				discoveredHookExtensions.push(...hookExtensions.factories);
				for (const error of hookExtensions.errors) {
					logger.warn("Rejected discovered hook", { path: error.path, error: error.error });
				}
			} catch (error) {
				logger.warn("Failed to discover hook extensions", { error: safeErrorForLog(error) });
			}
		}

		// Always-on constrained plugin hooks (validated registry surfaces). Additive
		// and a no-op without installed plugins; the loader denies all dangerous APIs.
		if (loadInstalledPlugins) {
			try {
				const pluginHookResult = await loadConstrainedPluginHooks({
					cwd,
					activationGeneration: gjcActivationGeneration,
					includeProject: includeProjectPluginScope,
				});
				if (pluginHookResult.hooks.length > 0) {
					inlineExtensions.push(createPluginHooksExtension(pluginHookResult.hooks));
				}
				for (const q of pluginHookResult.quarantine) {
					gjcFindings.add({
						identity: q.identity,
						surfaceId: q.surfaceId,
						code: q.code,
						message: q.message,
						decision: "quarantined",
						provenance: { source: "plugin-bundle", plugin: q.plugin },
					});
					logger.warn("Quarantined GJC plugin hook", { plugin: q.plugin, surface: q.surfaceId, code: q.code });
				}
			} catch (error) {
				gjcProducersComplete = false;
				logger.warn("Failed to load constrained GJC plugin hooks", { error: safeErrorForLog(error) });
			}
		}

		let notificationCfg: NotificationConfig | undefined;
		try {
			notificationCfg = getNotificationConfig(settings);
		} catch {
			notificationCfg = undefined;
		}
		const isTopLevelSdkSession = !isCanonicalSubSession;
		// Consume the GJC spawn-provenance marker: read it once, then remove it
		// from this process's env so it is never re-inherited by children this
		// session later spawns (marker is per-spawn, not dynastic — each GJC child
		// spawn site sets it explicitly). Suppression under `sessionScope=primary`
		// keeps auto-spawned children (team workers, harness owners) silent while
		// explicit SDK session opt-in (GJC_NOTIFICATIONS=1) still wins.
		const spawnProvenance = process.env[SPAWN_PROVENANCE_ENV];
		const spawnedByGjc = typeof spawnProvenance === "string" && spawnProvenance.trim().length > 0;
		delete process.env[SPAWN_PROVENANCE_ENV];
		// Registration must allow explicit /notify on. Keep the real environment
		// for controller reconciliation so registration alone never opts in.
		const notificationRegistrationEnv =
			process.env.GJC_NOTIFICATIONS === "0" ? { ...process.env, GJC_NOTIFICATIONS: undefined } : process.env;
		const notificationHostEligible = isGenericNotificationHostEligible({
			env: notificationRegistrationEnv,
			hostModeSupported: options.notificationHostModeSupported ?? true,
			taskDepth,
			parentTaskPrefix: options.parentTaskPrefix,
			currentAgentType: options.currentAgentType,
			sessionScope: notificationCfg?.sessionScope,
			spawnedByGjc,
		});
		const notificationSessionController = new NotificationSessionController({
			eligible: notificationHostEligible,
			getConfig: () => getNotificationConfig(settings),
			spawnedByGjc,
		});
		// A confined session hosts no SDK endpoint: its token file lands under the root, where
		// the sandbox can read it, and the endpoint drives the unsandboxed host. Lifecycle hosts
		// refuse confined sessions before they get here (CONFINE_LIFECYCLE_HOST_ERROR).
		const sdkEndpointAllowed = !sessionManager.isFilesystemConfined();
		// Lifecycle hosts need the SDK identity stream even when the controller
		// above denies managed delivery. Never grant controller eligibility here.
		const notificationsExtensionEligible =
			sdkEndpointAllowed &&
			Boolean(
				lifecycleStartupCapability ||
					(notificationHostEligible &&
						shouldRegisterGenericNotificationsExtension({
							env: notificationRegistrationEnv,
							cfg: notificationCfg,
							taskDepth,
							parentTaskPrefix: options.parentTaskPrefix,
							currentAgentType: options.currentAgentType,
							spawnedByGjc,
						})),
			);
		const sdkHostEligible =
			sdkEndpointAllowed &&
			shouldHostSdk(notificationCfg, isTopLevelSdkSession) &&
			(options.sdkHostModeSupported ?? true);
		// Enrollment is private to this exact interactive session. The service
		// checks persistence consent before opening the parent connection.
		const parentSessionId = sessionManager.getSessionId();
		const parentSessionFile = sessionManager.getSessionFile();
		if (options.inheritedContext) {
			if (!activeCredentialStoreIdentity)
				throw new Error("Inherited persisted credential authority is unavailable.");
			options.inheritedContext.bindCredentialStore(activeCredentialStoreIdentity);
		}
		const parentSurface = trustedParentSurfaceFor(options);
		// A resumed hosted child is a lifecycle ACP host without its inherited
		// context. Its durable spawn provenance proves it is not a fresh root;
		// never enroll it at depth 0 without re-established lineage.
		const resumedHostedChild = parentSurface === "acp" && sessionManager.getHeader()?.spawnProvenance !== undefined;
		const runtimeAuthForParent = (): InheritedRuntimeAuth | undefined => {
			const currentModel = session?.model ?? model;
			if (!currentModel) return undefined;
			const handoff = authStorage.exportRuntimeCredentialHandoff(currentModel.provider, credentialSessionId);
			if (handoff) return handoff as InheritedRuntimeAuth;
			if (options.credentialSelector) {
				return {
					kind: "credential_selector",
					provider: options.credentialSelector.provider ?? currentModel.provider,
					selector: options.credentialSelector.selector,
				};
			}
			if (options.preferredCredentialSelector) {
				return {
					kind: "preferred_credential_selector",
					provider: options.preferredCredentialSelector.provider ?? currentModel.provider,
					selector: options.preferredCredentialSelector.selector,
				};
			}
			return undefined;
		};
		const assertTransferableRuntimeAuth = (runtimeAuth: InheritedRuntimeAuth): void => {
			if (runtimeAuth.kind === "api_key") return;
			authStorage.assertTransferableRuntimeCredentialSelector(
				runtimeAuth.provider,
				runtimeAuth.selector as AuthCredentialSelector,
				modelRegistry.getAuthStorageOwner(),
			);
		};
		const createParentGrant = async (cwdRoot: string): Promise<ParentCapabilityGrant> => {
			const expectedSessionFile = sessionManager.getSessionFile();
			return await createParentCapabilityGrant(
				parentSessionId,
				cwdRoot,
				() =>
					hasSession &&
					(Boolean(expectedSessionFile) || allowPersistedChildren) &&
					!session.isDisposed &&
					sessionManager.getSessionId() === parentSessionId &&
					sessionManager.getSessionFile() === expectedSessionFile,
				async () => {
					const currentModel = session?.model;
					if (
						// Root CLI discovers persisted auth before calling the SDK. Other
						// injected registries do not establish credential-store provenance.
						(hasInjectedAuth && options.modelRegistryStartupMutation?.owner !== "cli-root") ||
						options.customTools?.length ||
						options.hookPaths?.length ||
						!parentSurface ||
						!currentModel ||
						!session.credentialStoreIdentity
					)
						throw new Error("Hosted children require trusted parent enrollment and transferable tools.");
					const runtimeAuth = runtimeAuthForParent();
					if (runtimeAuth) {
						assertTransferableRuntimeAuth(runtimeAuth);
					}
					const credentialRowId = runtimeAuth
						? undefined
						: modelRegistry.getTransferableCredentialRowId(currentModel, session.credentialSessionId);
					if (!runtimeAuth && credentialRowId === undefined)
						throw new Error("Hosted children require a bound persisted credential row.");
					const parentToolNames = session.getActiveToolNames();
					const inheritedLineage = options.inheritedContext?.context;
					const clientOnlyCapabilities = [
						...new Set([
							...(inheritedLineage?.clientOnlyCapabilities ?? []),
							...(session.clientBridge?.capabilities.readTextFile ? ["fs.readTextFile"] : []),
							...(session.clientBridge?.capabilities.writeTextFile ? ["fs.writeTextFile"] : []),
							...(session.clientBridge?.capabilities.terminal ? ["terminal"] : []),
							...(session.getSdkPermissionProvider() || session.clientBridge?.capabilities.requestPermission
								? ["permission"]
								: []),
						]),
					];
					const sealedRuntimeAuth = runtimeAuth
						? sealRuntimeAuth(await getSecureLocalAuthority(agentDir), runtimeAuth)
						: undefined;
					if (parentSurface === "hosted" && (!inheritedLineage || !options.inheritedContext?.installed))
						throw new Error("Hosted child lineage is unavailable before parent enrollment.");
					const inheritedToolNames = new Set(inheritedLineage?.tools ?? []);
					const rootSessionId = inheritedLineage?.rootSessionId ?? parentSessionId;
					const depth = inheritedLineage?.depth ?? 0;
					const activeToolNames = hostedChildToolAllowlist(
						parentToolNames.filter(name => name === "subsession" || !INHERITED_CONTEXT_DENIED_TOOLS.has(name)),
						depth + 1,
						Boolean(options.goalToolAllowedOps),
						clientOnlyCapabilities,
					).filter(name => parentSurface !== "hosted" || inheritedToolNames.has(name));
					const mcpToolEntries: Array<[string, string]> = [];
					for (const name of activeToolNames) {
						const tool = session.getToolByName(name);
						if (!tool || !isMCPBridgeTool(tool)) continue;
						const identity = resolveMCPToolImplementationIdentity(
							tool as typeof tool & { mcpServerName?: unknown; mcpServerImplementationIdentity?: unknown },
							serverName => mcpManager?.getServerImplementationIdentity(serverName),
						);
						if (typeof identity !== "string")
							throw new Error("Hosted children require MCP server implementation identity.");
						mcpToolEntries.push([name, identity]);
					}
					return {
						version: 2,
						rootSessionId,
						depth,
						agentDir,
						auth: runtimeAuth ? "runtime" : "persisted",
						authStore: credentialStoreFingerprint(session.credentialStoreIdentity),
						...(credentialRowId === undefined ? {} : { credentialRowId }),
						enableMcpAutoload,
						...(requireProjectMcpOptIn ? { requireProjectMcpOptIn: true as const } : {}),
						...(disableProjectPlugins || projectPluginsDisabled()
							? { disableProjectPlugins: true as const }
							: {}),
						modelId: `${currentModel.provider}/${currentModel.id}`,
						tools: activeToolNames,
						mcpTools: Object.fromEntries(mcpToolEntries),
						readOnly: Boolean(
							options.bashRestrictionProfile ||
								options.bashAllowedPrefixes?.length ||
								session.sdkPermissionMode !== "allow",
						),
						plan: session.getPlanModeState()?.enabled === true,
						...(sealedRuntimeAuth ? { runtimeAuth: sealedRuntimeAuth } : {}),
						...(clientOnlyCapabilities.length > 0 ? { clientOnlyCapabilities } : {}),
						processExecution: inheritedContextProcessExecution(parentToolNames),
					};
				},
			);
		};
		if (
			isTopLevelSdkSession &&
			sdkHostEligible &&
			parentSurface !== undefined &&
			(parentSurface !== "cli" || (isInteractiveParent(options) && options.hasUI)) &&
			(parentSessionFile || allowPersistedChildren) &&
			(!options.toolNames || options.toolNames.some(name => name.toLowerCase() === "subsession")) &&
			startupAuthConfig?.credentialStoreIdentity &&
			model &&
			!options.customTools?.length &&
			!options.hookPaths?.length &&
			!options.additionalExtensionPaths?.length &&
			!options.mcpConfigPath &&
			asyncJobManagerOwned &&
			asyncJobManager &&
			!masterModeContext &&
			(parentSurface === "acp" || parentSurface === "hosted" || !lifecycleStartupCapability) &&
			!options.ephemeral &&
			(parentSurface === "hosted" || !options.inheritedContext) &&
			!resumedHostedChild &&
			spawnSubstrateAvailability().ok
		) {
			parentCapabilityGrant = await createParentGrant(cwd);
			// Only the SDK WebSocket host currently supports the private handshake.
			// Check credentials before advertising, then again at Broker challenge.
			try {
				// A hosted child receives sealed runtime credentials only when its
				// authenticated inherited context is installed after construction. The
				// Broker challenge re-runs this credential check once that install exists.
				if (parentSurface !== "hosted") {
					const runtimeAuth = runtimeAuthForParent();
					if (runtimeAuth) assertTransferableRuntimeAuth(runtimeAuth);
					else if (modelRegistry.getTransferableCredentialRowId(model, credentialSessionId) === undefined)
						throw new Error("Hosted children require a bound persisted credential row.");
				}
			} catch {
				parentCapabilityGrant.revoke();
				parentCapabilityGrant = undefined;
			}
			if (parentCapabilityGrant) {
				// The tool registry precedes AgentSession construction. Never hand
				// out a capability before binding or cache it across transitions.
				toolSession.getSubsessions = () => (hasSession ? sessionSubsessions(session) : undefined);
				const descriptor = BUILTIN_TOOL_DESCRIPTORS.subsession;
				builtinTools.push(
					wrapToolWithMetaNotice(
						new LazyAgentTool(descriptor, undefined, () => descriptor.load(toolSession), toolSession),
					),
				);
			}
		}
		const parentCapabilityVerify: ParentCapabilityGrant["verify"] | undefined = parentCapabilityGrant
			? challenge =>
					parentCapabilityGrant
						? parentCapabilityGrant.verify(challenge)
						: Promise.resolve({ ok: false, nonce: "", epoch: "" })
			: undefined;
		let closeSubsessions: (() => Promise<void>) | undefined;
		let unregisterSubsessionMoveListener: (() => void) | undefined;
		let parentHostStopped = false;
		let subsessionsActive = false;
		if (parentCapabilityVerify) {
			registerParentHostCleanup(parentCapabilityVerify, async () => {
				parentHostStopped = true;
				subsessionsActive = false;
				unregisterSubsessionMoveListener?.();
				unregisterSubsessionMoveListener = undefined;
				parentCapabilityGrant?.revoke();
				parentCapabilityGrant = undefined;
				await closeSubsessions?.();
			});
		}
		const ownerEndpointGeneration = masterModeContext
			? createOwnerEndpointGenerationTracker(
					masterModeContext.ownerSessionId,
					() => lifecycleStartupCapability?.rollback?.result.endpointGeneration,
				)
			: undefined;
		const notificationAdapterService = createLazyService({
			id: "sdk.notifications.adapters",
			enabled: () => notificationsExtensionEligible || sdkHostEligible,
			initialize: async () => ({
				value: (await import("../sdk/bus")).createNotificationsExtension,
			}),
		});
		if (notificationsExtensionEligible || sdkHostEligible) {
			inlineExtensions.push(async api => {
				const onRuntimeReady = (sessionId: string, isActive: () => boolean) => {
					if (session.sessionManager.getSessionId() === sessionId)
						auditSdkHosts.set(session, { sessionId, sessionFile: session.sessionFile, isActive });
				};
				try {
					if (autoroutingInactive) markAutoroutingInactive(api);
					if (lifecycleStartupCapability) attachLifecycleStartupCapability(api, lifecycleStartupCapability);
					if (lifecycleStartupCapability && process.env.GJC_SDK_TEST_FACTORY_FAILURE === cwd)
						throw new Error(process.env.GJC_SDK_TEST_FACTORY_SECRET ?? "Lifecycle factory test failure.");
					if (notificationsExtensionEligible) {
						const createNotificationsExtension = await notificationAdapterService.get("session-extension");
						createNotificationsExtension(api, {
							onRuntimeReady,
							ephemeral: options.ephemeral,
							notificationsOptOut: !notificationHostEligible,
							settings,
							primaryControlSurface,
							parentCapabilityVerify,
							inheritedContext: options.inheritedContext,
							abortInheritedSeed: token => session?.abortInheritedSeed(token) ?? false,

							controller: notificationSessionController,
							spawnedByGjc,
							sdkHostModeSupported: options.sdkHostModeSupported,
							...(masterModeContext
								? {
										masterCapability: masterModeContext.getCapability(),
										masterAttestationEpoch: masterModeContext.attestationEpoch,
										masterOwnerSessionId: masterModeContext.ownerSessionId,
										onBrokerRegistered: ownerEndpointGeneration?.record,
									}
								: {}),
							// INTERNAL terminal-abort seams, threaded directly from the
							// owning session (NOT on the public extension context).
							terminalAbortSeams: {
								registerHumanGoalStopAbort: abort => {
									if (!session) throw new Error("Human stop session is not initialized.");
									registerHumanGoalStopAbortHost(session, abort);
								},
								getTerminalRunOwnerForEvent: event => {
									if (!session) throw new Error("Terminal owner session is not initialized.");
									return session.getTerminalRunOwnerForEvent(event);
								},
								getRunOwnerDomain: handle => {
									if (!session) throw new Error("Terminal owner session is not initialized.");
									return session.getRunOwnerDomain(handle);
								},
								getTerminalTurnEpoch: () => {
									if (!session) throw new Error("Terminal abort session is not initialized.");
									return session.getTerminalTurnEpoch();
								},
								getActiveSdkRunToken: () => {
									if (!session) throw new Error("Terminal abort session is not initialized.");
									return session.activeSdkRunToken;
								},
								cancelPendingPreflightForTerminalAbort: () => {
									if (!session) throw new Error("Terminal abort session is not initialized.");
									session.cancelPendingPreflightForTerminalAbort();
								},
								captureTerminalAbortSteeringSnapshot: () => {
									if (!session) throw new Error("Terminal abort session is not initialized.");
									return session.captureTerminalAbortSteeringSnapshot();
								},
								discardTerminalAbortSteeringSnapshot: (token: number) => {
									if (!session) throw new Error("Terminal abort session is not initialized.");
									session.discardTerminalAbortSteeringSnapshot(token);
								},
								rebindTerminalAbortSteeringSnapshot: (token: number) => {
									if (!session) throw new Error("Terminal abort session is not initialized.");
									session.rebindTerminalAbortSteeringSnapshot(token);
								},
								abortPromptAndWaitWithTerminal: (handle, seamOptions) => {
									if (!session) throw new Error("Terminal abort session is not initialized.");
									return session.abortPromptAndWait(handle, seamOptions);
								},
								pendingToolExecutions: handle => {
									if (!session) throw new Error("Terminal abort session is not initialized.");
									return session.pendingToolExecutions(handle);
								},
								getImageAdmissionSession: () => {
									if (!session) throw new Error("Image owner session is not initialized.");
									return session;
								},
								waitForRunSettlement: handle => {
									if (!session) throw new Error("Image owner session is not initialized.");
									return session.agent.resourceLedger.waitForSettlement(handle, { graceMs: null });
								},
							},
							ensureProviderDaemon: options.ensureNotificationProviderDaemon,
							runBtwTurn: async (question, signal, contextExchanges) => {
								if (!session) throw new Error("Ephemeral turns are unavailable.");
								const scope = session.createBtwConversationScope(btwUserPrompt);
								try {
									const { replyText } = await session.runEphemeralTurn({
										purpose: "btw",
										turn: { question, scope },
										...(contextExchanges ? { contextExchanges } : {}),
										signal,
									});
									return { replyText };
								} finally {
									session.releaseBtwConversationScope(scope);
								}
							},
						});
					} else if (sdkHostEligible) {
						registerSdkOnlyNotificationCommand(api);
						let sdkOnlyReconciliationStore:
							| { sessionId: string; sessionFile: string | undefined; store: ReconciliationStore }
							| undefined;
						createSdkSessionRuntimeExtension(api, {
							onRuntimeReady,
							agentDir,
							ephemeral: options.ephemeral,
							notificationsOptOut: !notificationHostEligible,
							brokerRegistrationRequired: lifecycleStartupCapability !== undefined,
							...(lifecycleStartupCapability?.lifecycleRequestId
								? { lifecycleRequestId: lifecycleStartupCapability.lifecycleRequestId }
								: {}),
							createTransport: input => createSdkWebSocketTransport(input),
							settings,
							configOverrides: new Map(),
							primaryControlSurface,
							parentCapabilityVerify,
							inheritedContext: options.inheritedContext,
							abortInheritedSeed: token => session?.abortInheritedSeed(token) ?? false,
							...(masterModeContext
								? {
										masterCapability: masterModeContext.getCapability(),
										masterAttestationEpoch: masterModeContext.attestationEpoch,
										masterOwnerSessionId: masterModeContext.ownerSessionId,
										onBrokerRegistered: ownerEndpointGeneration?.record,
									}
								: {}),
							// INTERNAL terminal-abort seams, threaded directly from the
							// owning session (NOT on the public extension context).
							terminalAbortSeams: {
								registerHumanGoalStopAbort: abort => {
									if (!session) throw new Error("Human stop session is not initialized.");
									registerHumanGoalStopAbortHost(session, abort);
								},
								getReconciliationStore: () => {
									const owner = getToolSessionManager();
									const sessionId = owner.getSessionId();
									const sessionFile = owner.getSessionFile();
									// session_switch/session_branch may move to a DIFFERENT transcript
									// that retains the same copied session id: the store must be
									// recreated (keyed by session id AND file path, including a
									// null-to-file transition) or the successor reads/writes the
									// predecessor's reconciliation file, spuriously replaying or
									// conflicting with its keys and losing its own replay authority
									// after restart (review thread P2).
									if (
										!sdkOnlyReconciliationStore ||
										!sdkOnlyStoreMatches(sdkOnlyReconciliationStore, sessionId, sessionFile)
									) {
										sdkOnlyReconciliationStore = {
											sessionId,
											sessionFile,
											store: createReconciliationStore({
												sessionFile,
												sessionId,
											}),
										};
									}
									return sdkOnlyReconciliationStore.store;
								},
								getTerminalTurnEpoch: () => {
									if (!session) throw new Error("Terminal abort session is not initialized.");
									return session.getTerminalTurnEpoch();
								},
								getActiveSdkRunToken: () => {
									if (!session) throw new Error("Terminal abort session is not initialized.");
									return session.activeSdkRunToken;
								},
								getActivePromptHandle: () => {
									if (!session) throw new Error("Terminal abort session is not initialized.");
									return session.activePromptHandle;
								},
								cancelPendingPreflightForTerminalAbort: () => {
									if (!session) throw new Error("Terminal abort session is not initialized.");
									session.cancelPendingPreflightForTerminalAbort();
								},
								captureTerminalAbortSteeringSnapshot: () => {
									if (!session) throw new Error("Terminal abort session is not initialized.");
									return session.captureTerminalAbortSteeringSnapshot();
								},
								discardTerminalAbortSteeringSnapshot: (token: number) => {
									if (!session) throw new Error("Terminal abort session is not initialized.");
									session.discardTerminalAbortSteeringSnapshot(token);
								},
								rebindTerminalAbortSteeringSnapshot: (token: number) => {
									if (!session) throw new Error("Terminal abort session is not initialized.");
									session.rebindTerminalAbortSteeringSnapshot(token);
								},
								abortPromptAndWaitWithTerminal: (handle, seamOptions) => {
									if (!session) throw new Error("Terminal abort session is not initialized.");
									return session.abortPromptAndWait(handle, seamOptions);
								},
								pendingToolExecutions: handle => {
									if (!session) throw new Error("Terminal abort session is not initialized.");
									return session.pendingToolExecutions(handle);
								},
								getImageAdmissionSession: () => {
									if (!session) throw new Error("Image owner session is not initialized.");
									return session;
								},
								waitForRunSettlement: handle => {
									if (!session) throw new Error("Image owner session is not initialized.");
									return session.agent.resourceLedger.waitForSettlement(handle, { graceMs: null });
								},
							},
							// INTERNAL ephemeral side-question runner (`/btw`), threaded directly
							// from the owning session (NOT on the public extension context).
							askEphemeralQuestion: async (question, contextExchanges, signal?: AbortSignal) => {
								if (!session) throw new Error("Ephemeral turns are unavailable.");
								const scope = session.createBtwConversationScope(btwUserPrompt);
								try {
									const { replyText } = await session.runEphemeralTurn({
										purpose: "btw",
										turn: { question, scope },
										contextExchanges,
										signal,
									});
									return replyText;
								} finally {
									session.releaseBtwConversationScope(scope);
								}
							},
						});
					}
				} catch (error) {
					lifecycleStartupCapability?.settleFailure(
						lifecycleStartupCapability.normalizeFailure("registration", "factory_absent", error),
					);
					throw error;
				}
			});
		}

		// Extension modules are discovered at session startup from the user agent
		// directory, installed plugin bundles, the user/global `extensions` setting,
		// and explicitly supplied `additionalExtensionPaths`. A repository
		// `.gjc/extensions` tree is not imported. `disableExtensionDiscovery` keeps
		// its documented opt-out semantics: explicit paths still load, matching
		// `cli/list-models.ts`. A caller-supplied `preloadedExtensions` result
		// suppresses discovery entirely.
		const explicitExtensionPaths = options.additionalExtensionPaths ?? [];
		// The merged `extensions` value includes the project layer, which can name
		// any module. Only the user/global list is imported. A hand-edited value
		// with an invalid shape contributes no extra paths.
		const globalExtensionPaths = settings.getGlobal("extensions");
		const extensionsSettingPaths = Array.isArray(globalExtensionPaths) ? globalExtensionPaths : [];
		// Discovery must never block session creation: a filesystem or plugin-registry
		// failure degrades to the explicit paths and then to no extensions at all, and
		// the failure stays observable in `extensionsResult.errors`.
		// A confined session loads no discovered extension module: no native user-scope
		// module, installed-plugin extension entry point, or user/global `extensions`
		// setting is an operator grant named for this launch. Only `additionalExtensionPaths`
		// (CLI `--extension`/`-e`, or an SDK caller's explicit option) still loads, the same
		// opt-out `disableExtensionDiscovery` already gives every caller.
		const skipExtensionDiscovery = options.disableExtensionDiscovery || sessionManager.isFilesystemConfined();
		const loadStartupExtensions = async (): Promise<LoadExtensionsResult> => {
			try {
				return skipExtensionDiscovery
					? await loadExtensions(explicitExtensionPaths, cwd, eventBus)
					: await discoverAndLoadExtensions(
							[...explicitExtensionPaths, ...extensionsSettingPaths],
							cwd,
							eventBus,
							settings.get("disabledExtensions"),
							{ agentDir, profileAuthority, settings, includeProject: includeProjectPluginScope },
						);
			} catch (error) {
				logger.warn(
					skipExtensionDiscovery ? "Failed to load extension modules" : "Failed to discover extension modules",
					{ error: safeErrorForLog(error) },
				);
				const failure = { path: "<extension-discovery>", error: safeErrorDescription(error) };
				if (skipExtensionDiscovery) {
					return { extensions: [], errors: [failure], runtime: new ExtensionRuntime() };
				}
				try {
					const fallback = await loadExtensions(explicitExtensionPaths, cwd, eventBus);
					return { ...fallback, errors: [failure, ...fallback.errors] };
				} catch (fallbackError) {
					// Last resort: `loadExtensions` does not throw for a bad module, so this
					// rung guards its contract rather than a known input.
					logger.warn("Failed to load explicit extension paths", { error: safeErrorForLog(fallbackError) });
					return { extensions: [], errors: [failure], runtime: new ExtensionRuntime() };
				}
			}
		};
		const extensionsResult: LoadExtensionsResult = options.preloadedExtensions ?? (await loadStartupExtensions());
		releaseExtensionResources = extensionsResult.release;
		if (options.preloadedExtensions === undefined) {
			for (const { path: extPath, error } of extensionsResult.errors) {
				logger.warn("Failed to load extension", { path: extPath, error });
			}
		}

		if (
			!options.disableBundledExtensions &&
			!extensionsResult.extensions.some(extension => extension.path === BUNDLED_GROK_BUILD_EXTENSION_ID)
		) {
			const bundledGrokExtension = await loadExtensionFromFactory(
				getBundledGrokBuildExtensionFactory(),
				cwd,
				eventBus,
				extensionsResult.runtime,
				BUNDLED_GROK_BUILD_EXTENSION_ID,
			);
			extensionsResult.extensions.push(bundledGrokExtension);
		}

		// Load inline extensions from factories
		if (inlineExtensions.length > 0) {
			for (let i = 0; i < inlineExtensions.length; i++) {
				const factory = inlineExtensions[i];
				const loaded = await loadExtensionFromFactory(
					factory,
					cwd,
					eventBus,
					extensionsResult.runtime,
					`<inline-${i}>`,
				);
				extensionsResult.extensions.push(loaded);
			}
		}
		for (const entry of discoveredHookExtensions) {
			const loaded = await loadExtensionFromFactory(
				entry.factory,
				cwd,
				eventBus,
				extensionsResult.runtime,
				entry.name,
			);
			extensionsResult.extensions.push(loaded);
		}

		const savedChainSuccessors = (): readonly string[] => {
			if (!modelFromSavedChain || defaultModelEntries.length === 0) return [];
			const selectedIndex = restoredSavedSelector ? defaultModelEntries.indexOf(restoredSavedSelector) : -1;
			return defaultModelEntries.slice(selectedIndex >= 0 ? selectedIndex + 1 : 0);
		};

		// Process provider registrations queued during extension loading.
		// This must happen before the runner is created so that models registered by
		// extensions are available for model selection on session resume / fallback.
		// An audit has no extension providers of its own and must not prune the
		// parent's live registrations from the shared model registry.
		if (!trustedPromptOnly) {
			// Syncing extension registrations advances the catalog generation. Do not discard
			// a shared provider's in-flight post-commit listing before restore can observe it.
			if (sharedRestore) {
				const providers = modelFromSavedChain && model ? [...savedProviders, model.provider] : savedProviders;
				for (;;) {
					const current = await modelRegistry.waitForSavedModelListings(...providers);
					if (current()) break;
				}
			}
			const activeExtensionSources = extensionsResult.extensions.map(extension => extension.path);
			modelRegistry.syncExtensionSources(activeExtensionSources);
			for (const sourceId of new Set(activeExtensionSources)) {
				modelRegistry.clearSourceRegistrations(sourceId);
			}
			for (const { name, config, sourceId } of extensionsResult.runtime.pendingProviderRegistrations) {
				modelRegistry.registerProvider(name, config, sourceId);
			}
		}
		extensionsResult.runtime.pendingProviderRegistrations = [];

		// A startup extension can register the saved model after the initial
		// recovery lookup. Reconsider the saved chain against that completed
		// catalog before retaining a durable runtime fallback.
		if (savedDefaultWasUnresolved && defaultModelEntries.length > 0) {
			// Rows another context published while extensions loaded are unverified here.
			if (revalidateOnLateRestore) await beginSavedModelRestore(restoreDiscoverySelectors(defaultModelEntries));
			const {
				resolution: restoredAfterExtensions,
				generation: lateRestoreCommitGeneration,
				current,
			} = await resolveSavedDefault();
			// An unsuccessful retry cannot renew the evidence for a retained settings fallback.
			if (!model) savedListingsCurrent = current;
			markUnavailableSavedSelectors(restoredAfterExtensions.skips);
			if (savedHeadPinBlocked()) {
				restoredAfterExtensions.model = undefined;
				restoredAfterExtensions.skips = [{ selector: defaultModelEntries[0], reason: "credential_unavailable" }];
			}
			savedDefaultCredentialUnavailable =
				!restoredAfterExtensions.model &&
				restoredAfterExtensions.skips.some(skip => skip.reason === "credential_unavailable");
			if (savedDefaultCredentialUnavailable) {
				model = undefined;
				modelFromSavedChain = false;
				modelSelectedCommitGeneration = undefined;
				modelSelectedApi = undefined;
			}
			if (
				restoredAfterExtensions.model &&
				(!preferredCredentialProvider || restoredAfterExtensions.model.provider === preferredCredentialProvider)
			) {
				model = restoredAfterExtensions.model;
				savedListingsCurrent = current;
				fallbackListingsCurrent = undefined;
				if (interruptedMaterialization && defaultModelEntries.length > 0) {
					recoveredMaterializationDefaultChain = {
						entries: [...defaultModelEntries],
						activeIndex: restoredAfterExtensions.activeIndex,
						skips: [...restoredAfterExtensions.skips],
					};
				}
				restoredSavedSelector = defaultModelEntries[restoredAfterExtensions.activeIndex];
				modelFromSavedChain = true;
				modelSelectedCommitGeneration = lateRestoreCommitGeneration;
				modelSelectedApi = model.api;
				retainedRecoveryBindingsAfterLateRestore = savedDefaultWasUnresolved;
				if (options.thinkingLevel !== undefined) {
					thinkingLevel = resolveThinkingLevelForModel(model, options.thinkingLevel);
				} else if (restoredThinkingLevel !== undefined && restoredThinkingLevel !== ThinkingLevel.Inherit) {
					thinkingLevel = resolveThinkingLevelForModel(model, restoredThinkingLevel);
				} else {
					thinkingLevel = restoredAfterExtensions.explicitThinkingLevel
						? restoredAfterExtensions.thinkingLevel
						: undefined;
					if (thinkingLevel === undefined && !hasExplicitModel && defaultRoleSpec.explicitThinkingLevel)
						thinkingLevel = defaultRoleSpec.thinkingLevel;
					if (thinkingLevel === undefined && hasExplicitDefaultThinkingLevel)
						thinkingLevel = settings.get("defaultThinkingLevel");
					if (thinkingLevel === undefined) thinkingLevel = getModelDefaultThinkingLevel(model);
					if (thinkingLevel === undefined) thinkingLevel = settings.get("defaultThinkingLevel");
					thinkingLevel = resolveThinkingLevelForModel(model, thinkingLevel);
				}
				recoveredSessionDefault = undefined;
				startupActiveModelProfile =
					acceptedInheritedProfileName ??
					(!hasExplicitModel && acceptedPersistedProfileName ? acceptedPersistedProfileName : undefined);
				modelFallbackMessage = undefined;
			} else if (deferredMissingSessionRecovery) {
				const hadProvisionalRecovery = recoveredSessionDefault !== undefined;
				let lateRecoveryAccepted = false;
				try {
					const {
						recovery,
						commitGeneration: lateRecoveryCommitGeneration,
						listings,
					} = await resolveMissingSessionModelRecoveryWithSnapshot({
						settings,
						defaultEntries: defaultModelEntries,
						skips: restoredAfterExtensions.skips,
						savedDefault: existingSession.models.default,
						credentialSessionId,
						...(persistedProfileOwnsDefault ? { aliasIntent: "preset-equivalent" as const } : {}),
						...(modelMatchPreferences.usageOrder ? { usageOrder: modelMatchPreferences.usageOrder } : {}),
					});
					if (
						recovery?.model &&
						(!preferredCredentialProvider || recovery.model.provider === preferredCredentialProvider)
					) {
						model = recovery.model;
						restoredSavedSelector = undefined;
						modelFromSavedChain = false;
						// Re-resolving the model provisional recovery already selected keeps the earlier
						// selection generation: a commit landed while extensions loaded, so the model still
						// has to exact-rebind below. A different model chosen after that commit was never
						// selected before the configuration moved, so it records explicit post-commit state
						// the final guard rejects even when no selecting acquisition took a generation.
						const matchesProvisionalRecovery =
							provisionalRecoveryModel !== undefined &&
							provisionalRecoveryModel.provider === recovery.model.provider &&
							provisionalRecoveryModel.id === recovery.model.id;
						if (matchesProvisionalRecovery && provisionalRecoveryModel) {
							modelSelectedCommitGeneration =
								provisionalRecoveryCommitGeneration ?? lateRecoveryCommitGeneration;
							modelSelectedApi = provisionalRecoveryModel.api;
						} else {
							savedListingsCurrent = current;
							fallbackListingsCurrent = listings;
							modelSelectedCommitGeneration = lateRecoveryCommitGeneration;
							modelSelectedApi = recovery.model.api;
							postCommitFallbackSelected =
								modelRegistry.savedModelCommitGeneration !==
								(provisionalRecoveryCommitGeneration ?? preExtensionCommitGeneration);
						}
						if (options.thinkingLevel !== undefined) {
							thinkingLevel = resolveThinkingLevelForModel(model, options.thinkingLevel);
						} else if (restoredThinkingLevel !== undefined && restoredThinkingLevel !== ThinkingLevel.Inherit) {
							thinkingLevel = resolveThinkingLevelForModel(model, restoredThinkingLevel);
						} else {
							const recoveredLevel = recovery.explicitThinkingLevel
								? recovery.thinkingLevel
								: defaultRoleSpec.explicitThinkingLevel
									? defaultRoleSpec.thinkingLevel
									: hasExplicitDefaultThinkingLevel
										? settings.get("defaultThinkingLevel")
										: (getModelDefaultThinkingLevel(model) ?? settings.get("defaultThinkingLevel"));
							thinkingLevel = resolveThinkingLevelForModel(model, recoveredLevel);
						}
						recoveredSessionDefault = recovery;
						recoveredMaterializationDefaultChain = undefined;
						startupActiveModelProfile = undefined;
						modelFallbackMessage =
							"Saved session model is no longer registered; restored the durable default preset instead.";
						lateRecoveryAccepted = true;
					}
				} catch (error) {
					if (!(error instanceof ModelProfileCredentialError)) throw error;
				}
				// A completed extension catalog can make the saved selector registered
				// again without making it callable. Do not retain the provisional durable
				// fallback in that case: the saved model remains authoritative for the
				// normal unavailable-model path below.
				if (!lateRecoveryAccepted && hadProvisionalRecovery) {
					model = undefined;
					restoredSavedSelector = undefined;
					modelFromSavedChain = false;
					modelSelectedCommitGeneration = undefined;
					modelSelectedApi = undefined;
					recoveredSessionDefault = undefined;
					startupActiveModelProfile = undefined;
					modelFallbackMessage = `Could not restore model ${defaultModelEntries.join(" -> ")}`;
					savedDefaultModelNotAvailable = true;
					if (defaultModelEntries.length > 0 && !savedDefaultModelProvider) {
						const head = parseModelString(defaultModelEntries[0]);
						if (head) {
							savedDefaultModelProvider = head.provider;
						}
					}
				}
				if (!lateRecoveryAccepted && savedDefaultCredentialUnavailable) {
					modelFallbackMessage =
						"Saved session credential is unavailable. Re-pin a credential or select AUTO explicitly.";
				}
			}
			endSavedModelRestore();
		}

		if (
			interruptedMaterialization &&
			!savedDefaultWasUnresolved &&
			recoveredMaterializationDefaultChain &&
			recoveredMaterializationDefaultChain.entries.length > 0 &&
			model
		) {
			// Extension reconciliation can replace the provider/model instance resolved
			// before extensions loaded. Re-resolve the recovered receipt chain against the
			// reconciled catalog so Agent construction binds the current registration,
			// and fail closed when the recovered chain is no longer available.
			const recoveryEntries = recoveredMaterializationDefaultChain.entries;
			const reconciledAllowedModels = await resolveAllowedModels(
				modelRegistry,
				settings,
				modelMatchPreferences,
				credentialSessionId,
			);
			const reconciled = await resolveModelChainWithAuth(
				savedHeadPinBlocked() ? recoveryEntries.slice(0, 1) : recoveryEntries,
				allowedModelChainRegistry(modelRegistry, reconciledAllowedModels),
				settings,
				credentialSessionId,
				{
					managedFallback: recoveryEntries.length > 1,
					canonicalSessionId: providerSessionId,
					isCredentialUnavailable: isCredentialPinBlocking,
					chatRoleFilter: "chat",
					...(persistedProfileOwnsDefault ? { aliasIntent: "preset-equivalent" as const } : {}),
				},
			);
			if (
				!reconciled.model ||
				(preferredCredentialProvider && reconciled.model.provider !== preferredCredentialProvider)
			) {
				const enabledPatterns = settings.get("enabledModels");
				const previous = model;
				const isPreviousModel = (candidate: Model<Api>) =>
					candidate.provider === previous.provider && candidate.id === previous.id;
				if (
					enabledPatterns?.length &&
					modelRegistry.getAvailable(credentialSessionId).some(isPreviousModel) &&
					!reconciledAllowedModels.some(isPreviousModel)
				) {
					throw new Error(
						"Recovered session model is no longer allowed by the durable enabledModels policy before session publication.",
					);
				}
				throw new Error(
					`Recovered session model ${recoveryEntries.join(" -> ")} is no longer available after extension provider reconciliation.`,
				);
			}
			model = reconciled.model;
			restoredSavedSelector = recoveryEntries[reconciled.activeIndex];
			recoveredMaterializationDefaultChain = {
				entries: [...recoveryEntries],
				activeIndex: reconciled.activeIndex,
				skips: [...reconciled.skips],
			};
			if (options.thinkingLevel !== undefined) {
				thinkingLevel = resolveThinkingLevelForModel(model, options.thinkingLevel);
			} else if (restoredThinkingLevel !== undefined && restoredThinkingLevel !== ThinkingLevel.Inherit) {
				thinkingLevel = resolveThinkingLevelForModel(model, restoredThinkingLevel);
			} else {
				thinkingLevel = resolveThinkingLevelForModel(
					model,
					reconciled.explicitThinkingLevel
						? reconciled.thinkingLevel
						: hasExplicitDefaultThinkingLevel
							? settings.get("defaultThinkingLevel")
							: (getModelDefaultThinkingLevel(model) ?? settings.get("defaultThinkingLevel")),
				);
			}
		}

		let startupCredentialModelRejected = false;
		if (startupModelReference && (startupCredentialSelector || startupCredentialProviderMismatch)) {
			const validated =
				!startupCredentialProviderMismatch &&
				startupCredentialSelector !== undefined &&
				(startupCredentialSelectsOAuth ||
					modelRegistry.validateModelForStoredLiteralCredential(
						startupModelReference.provider,
						startupModelReference.id,
						startupCredentialSelector,
					));
			const currentStartupModel = modelRegistry.find(
				startupModelReference.provider,
				startupModelReference.id,
				credentialSessionId,
			);
			const providerMismatchRejectsTarget =
				startupCredentialProviderMismatch &&
				modelRegistry.requiresStoredLiteralCredentialCacheAdmission(
					startupModelReference.provider,
					startupModelReference.id,
				);
			if (
				(!validated && (startupCredentialSelector !== undefined || providerMismatchRejectsTarget)) ||
				!currentStartupModel
			) {
				startupCredentialModelRejected = true;
				if (model?.provider === startupModelReference.provider && model.id === startupModelReference.id) {
					model = undefined;
					modelSelectedCommitGeneration = undefined;
					modelSelectedApi = undefined;
				}
				modelFallbackMessage = `Model "${
					options.modelPattern ?? `${startupModelReference.provider}/${startupModelReference.id}`
				}" not found`;
			} else if (model?.provider === startupModelReference.provider && model.id === startupModelReference.id) {
				model = currentStartupModel;
				modelSelectedCommitGeneration = modelRegistry.savedModelCommitGeneration;
				modelSelectedApi = model.api;
			}
		}

		// Resolve deferred --model pattern now that extension models are registered.
		if (!model && options.modelPattern && !startupCredentialModelRejected) {
			// A bare pattern inherits its credential pin's provider. Role catalogs remain available to other lookups.
			const pinnedProvider = !startupModelReference ? startupPinTarget?.provider.toLowerCase() : undefined;
			const catalog = modelRegistry.getAll(credentialSessionId);
			const availableModels = pinnedProvider
				? catalog.filter(candidate => candidate.provider.toLowerCase() === pinnedProvider)
				: catalog;
			const matchPreferences = {
				usageOrder: settings.getStorage()?.getModelUsageOrder(),
			};
			const { model: resolved, thinkingLevel: resolvedThinkingLevel } = parseModelPattern(
				options.modelPattern,
				availableModels,
				matchPreferences,
				{
					modelRegistry,
					sessionId: logicalSessionId,
					credentialSessionId,
				},
			);
			if (resolved) {
				model = resolved;
				modelSelectedCommitGeneration = modelRegistry.savedModelCommitGeneration;
				modelSelectedApi = model.api;
				modelFallbackMessage = undefined;
				if (resolvedThinkingLevel !== undefined) {
					thinkingLevel = resolvedThinkingLevel;
					thinkingLevelFromSchemaDefault = false;
				}
				if (thinkingLevelFromSchemaDefault) {
					const modelDefaultThinkingLevel = getModelDefaultThinkingLevel(resolved);
					if (modelDefaultThinkingLevel !== undefined) {
						thinkingLevel = modelDefaultThinkingLevel;
						thinkingLevelFromSchemaDefault = false;
					}
				}
				thinkingLevel = resolveThinkingLevelForModel(resolved, thinkingLevel);
			} else {
				modelFallbackMessage = `Model "${options.modelPattern}" not found`;
			}
		}

		// Fall back to first available model with a valid API key, honoring the
		// path-scoped `enabledModels` allow-list when configured. Skip when the
		// user explicitly requested a model via --model that wasn't found.
		// Also skip when saved model was unavailable but we can't identify the provider:
		// in this case, fail closed and don't fall through to an arbitrary provider.
		if (
			!model &&
			!options.modelPattern &&
			!savedDefaultCredentialUnavailable &&
			!startupCredentialModelRejected &&
			!(savedDefaultModelNotAvailable && !savedDefaultModelProvider) &&
			(configuredDefaultPatterns.length === 0 || preferredCredentialProvider !== undefined)
		) {
			// Re-resolve the allowed set: extension factories above may have
			// registered providers/models that weren't visible at startup.
			const candidateListings = captureFallbackListings();
			let allowedFallbackCandidates = await resolveAllowedModels(
				modelRegistry,
				settings,
				modelMatchPreferences,
				credentialSessionId,
			);
			// When a saved model couldn't be restored (model no longer available, not credential issue),
			// limit fallback to the same provider to avoid silently switching to a different billing class.
			if (savedDefaultModelNotAvailable && savedDefaultModelProvider) {
				// Compare provider identities case-insensitively to match the resolver's persisted-selector semantics
				const savedProviderNormalized = savedDefaultModelProvider.toLowerCase();
				allowedFallbackCandidates = allowedFallbackCandidates.filter(
					m => m.provider.toLowerCase() === savedProviderNormalized,
				);
			}
			// When an explicit preferred provider is set, further restrict candidates to only that provider
			// (hasModelApiKey also checks this, but we filter here for consistency)
			else if (preferredCredentialProvider && !savedDefaultModelNotAvailable) {
				allowedFallbackCandidates = allowedFallbackCandidates.filter(
					m => m.provider === preferredCredentialProvider,
				);
			}
			// Candidate order is not a quality signal: catalogs sort retired models
			// ahead of current ones whenever their IDs carry older date suffixes, so
			// an unconfigured install would otherwise start on a model its provider
			// has already withdrawn. Sweep each known provider's curated default
			// first — the same table `findInitialModel` consults — and only then fall
			// back to catalog order.
			for (const candidate of orderByProviderDefaultFirst(
				allowedFallbackCandidates,
				modelRegistry.automaticProviderOrder(credentialSessionId),
			)) {
				if (interruptedMaterialization && isImageOnlyModel(candidate)) continue;
				if (await hasModelApiKey(candidate)) {
					model = candidate;
					fallbackListingsCurrent = candidateListings;
					modelFromSavedChain = false;
					modelSelectedCommitGeneration = modelRegistry.savedModelCommitGeneration;
					modelSelectedApi = model.api;
					break;
				}
			}
			if (model) {
				if (modelFallbackMessage) {
					modelFallbackMessage += `. Using ${model.provider}/${model.id}`;
				}
			} else if (savedDefaultModelNotAvailable) {
				modelFallbackMessage += savedDefaultModelProvider
					? `. No other ${savedDefaultModelProvider} model is available; run /model to choose one`
					: ". Run /model to choose a model";
			} else {
				const patterns = settings.get("enabledModels");
				modelFallbackMessage =
					patterns && patterns.length > 0
						? `No model available matching enabledModels (${patterns.join(", ")}) with usable credentials. ${formatNoModelsAvailableFallback()}`
						: formatNoModelsAvailableFallback();
			}
		}
		// Extensions have registered their providers. A removed concrete provider is
		// not consent to adopt a settings default or a provisional recovery profile.
		// Decide before credential binding, tool selection and prompt construction.
		const savedConcrete =
			restoresSavedChain && !interruptedMaterialization && existingSession.models.default
				? parseModelString(existingSession.models.default)
				: undefined;
		const savedProviderLookup = () => {
			const providers = new Set([
				...modelRegistry.getConfiguredProviderIds(),
				...modelRegistry.getRefreshableProviders(),
			]);
			return (provider?: string): string | undefined => {
				if (!provider || provider.toLowerCase() === "pi") return undefined;
				if (providers.has(provider) || modelRegistry.isRuntimeRegisteredProvider(provider)) return provider;
				return [...providers].find(id => id.toLowerCase() === provider.toLowerCase());
			};
		};
		let needsModelSelection = false;
		if (
			savedConcrete &&
			savedDefaultWasUnresolved &&
			!modelFromSavedChain &&
			!preferredCredentialProvider &&
			!savedDefaultCredentialUnavailable &&
			!markerUnresolved() &&
			!savedModelCommitChanged() &&
			!savedModelCommitPending() &&
			!postCommitFallbackSelected
		) {
			const knownProvider = savedProviderLookup();
			if (
				!knownProvider(parseModelString(defaultModelEntries[0])?.provider) &&
				!knownProvider(savedConcrete.provider) &&
				// Disabled built-ins are absent from discovery, but still registered.
				!modelRegistry.isKnownProvider(savedConcrete.provider.toLowerCase())
			) {
				needsModelSelection = true;
				model = undefined;
				modelSelectedApi = undefined;
				modelSelectedCommitGeneration = undefined;
				recoveredSessionDefault = undefined;
				startupActiveModelProfile = undefined;
				const label = sanitizeDisplayLine(`${savedConcrete.provider}/${savedConcrete.id}`);
				modelFallbackMessage = `Saved model ${label} is no longer registered. Select a model with /model before sending a message.`;
			}
		}
		if (options.credentialSelector && !options.credentialSelector.provider && model) {
			applyCredentialSelector(credentialSessionId, model.provider, options.credentialSelector.selector);
		}

		if (options.credentialSelector && !options.credentialSelector.provider && !model?.provider) {
			throw new Error(
				`--credential ${options.credentialSelector.raw} requires a resolved model or an explicit provider prefix`,
			);
		}
		// Safety net: every resolution branch above already filters candidates by
		// `preferredCredentialProvider` (session restore, settings default, fallback
		// scan via `hasModelApiKey`), but an explicit `--model`/`--models` request for
		// a different provider takes priority earlier in resolution and would
		// otherwise silently ignore the preference. Fail closed with a clear error
		// instead.
		if (model && preferredCredentialProvider && model.provider !== preferredCredentialProvider) {
			throw new Error(
				`--prefer-credential ${options.preferredCredentialSelector?.raw ?? ""} matches ${preferredCredentialProvider}, but the resolved model uses ${model.provider}`,
			);
		}
		const customCommandsResult: CustomCommandsLoadResult = { commands: [], errors: [] };

		let extensionRunner: ExtensionRunner | undefined;
		if (extensionsResult.extensions.length > 0) {
			extensionRunner = new ExtensionRunner(
				extensionsResult.extensions,
				extensionsResult.runtime,
				cwd,
				getToolSessionManager,
				modelRegistry,
				{
					kind: isCanonicalSubSession ? "sub" : "main",
					taskDepth,
					...(options.parentTaskPrefix ? { parentTaskPrefix: options.parentTaskPrefix } : {}),
					...(options.currentAgentType ? { currentAgentType: options.currentAgentType } : {}),
				},
				settings,
				() => session?.credentialSessionId ?? credentialSessionId,
				() => session?.sessionId ?? sessionManager.getSessionId(),
			);
		}

		if (extensionRunner) {
			credentialDisabledTarget = extensionRunner;
			for (const event of startupCredentialDisabledEvents.splice(0)) {
				// Discard return: any handler error is routed through runner.onError listeners.
				void extensionRunner.emitCredentialDisabled(event);
			}
		} else {
			// No runner to forward to; release our subscription. The embedder's own
			// onCredentialDisabled (if any) keeps firing through its own subscription.
			startupCredentialDisabledEvents.length = 0;
			releaseCredentialDisabledSubscription();
		}

		const getSessionContext = () => ({
			sessionManager: createReadonlySessionManager(getToolSessionManager()),
			modelRegistry,
			get credentialSessionId() {
				return session.credentialSessionId;
			},
			get canonicalSessionId() {
				return session?.sessionId ?? sessionManager.getSessionId();
			},
			model: agent.state.model,
			isIdle: () => !session.isStreaming,
			hasQueuedMessages: () => session.queuedMessageCount > 0,
			abort: () => session.abort(),
			settings,
		});
		const toolContextStore = new ToolContextStore(getSessionContext);
		toolSession.getToolUIContext = () => toolContextStore.getUIContext();

		const registeredTools = extensionRunner?.getAllRegisteredTools() ?? [];
		let wrappedExtensionTools: Tool[];

		if (extensionRunner) {
			// With extension runner: convert CustomTools to ToolDefinitions and wrap all together
			const allCustomTools = [
				...registeredTools,
				...(options.customTools?.map(tool => {
					const definition = isCustomTool(tool) ? customToolToDefinition(tool, resolveSessionModelRole) : tool;
					return { definition, extensionPath: "<sdk>" };
				}) ?? []),
			];
			wrappedExtensionTools = wrapRegisteredTools(allCustomTools, extensionRunner);
		} else {
			// Without extension runner: wrap CustomTools directly with CustomToolAdapter
			// ToolDefinition items require ExtensionContext and cannot be used without a runner
			const customToolContext = (): CustomToolContext => ({
				sessionManager: createReadonlySessionManager(getToolSessionManager()),
				modelRegistry,
				get credentialSessionId() {
					return session?.credentialSessionId ?? credentialSessionId;
				},
				get canonicalSessionId() {
					return session?.sessionId ?? sessionManager.getSessionId();
				},
				model: agent?.state.model,
				isIdle: () => !session?.isStreaming,
				hasQueuedMessages: () => (session?.queuedMessageCount ?? 0) > 0,
				abort: () => session?.abort(),
				settings: createCustomToolSettings(settings, resolveSessionModelRole),
			});
			wrappedExtensionTools = (options.customTools ?? [])
				.filter(isCustomTool)
				.map(tool => CustomToolAdapter.wrap(tool, customToolContext));
		}
		if (strictToolAllowlist)
			wrappedExtensionTools = wrappedExtensionTools.filter(tool => isStrictToolAllowed(tool.name));
		const automationToolNames = new Set(Object.keys(automationTools));
		const automationToolCollisions = [
			...new Set(wrappedExtensionTools.map(tool => tool.name).filter(name => automationToolNames.has(name))),
		];
		if (automationToolCollisions.length > 0) {
			throw new Error(
				`SDK automation tools cannot collide with extension or MCP tools: ${automationToolCollisions.join(", ")}`,
			);
		}

		// All built-in tools are active (conditional tools like git/ask return null from factory if disabled)
		const toolRegistry = new Map<string, Tool>();
		/**
		 * Identity — not name — provenance for the coordinator-visible tool label.
		 *
		 * Every tool object this builder constructs from a built-in descriptor is recorded
		 * here as it is created, BEFORE extension, MCP, and custom tools overwrite registry
		 * names below. An extension or custom tool that registers itself as `bash` replaces
		 * the registry entry with an object that was never recorded, so the label resolves to
		 * `custom` instead of impersonating the built-in.
		 */
		const builtinToolIdentities = new Set<object>();
		let builtinCandidateTools = [...builtinTools];
		for (const tool of builtinTools) {
			toolRegistry.set(tool.name, tool);
			builtinToolIdentities.add(tool);
		}
		const goalStateToolNames = ["goal"] as const;
		if (settings.get("goal.enabled")) {
			for (const name of goalStateToolNames) {
				if (toolRegistry.has(name)) continue;
				const goalStateTool = await logger.time(
					`createTools:${name}:session`,
					BUILTIN_TOOL_DESCRIPTORS[name].load,
					toolSession,
				);
				if (goalStateTool) {
					const wrappedGoalStateTool = wrapToolWithMetaNotice(goalStateTool);
					builtinCandidateTools.push(wrappedGoalStateTool);
					toolRegistry.set(wrappedGoalStateTool.name, wrappedGoalStateTool);
					builtinToolIdentities.add(wrappedGoalStateTool);
				}
			}
		}
		for (const tool of wrappedExtensionTools) {
			toolRegistry.set(tool.name, tool);
		}
		if (extensionRunner) {
			for (const tool of toolRegistry.values()) {
				const wrapped = new ExtensionToolWrapper(tool, extensionRunner);
				// A wrapper built from a proven built-in inherits that provenance; one built
				// from an extension/custom tool does not.
				if (builtinToolIdentities.has(tool)) builtinToolIdentities.add(wrapped);
				toolRegistry.set(tool.name, wrapped);
			}
		}
		let rawCursorReplaceEditTool: AgentTool | undefined;
		if (toolRegistry.has("edit")) {
			const { EditTool } = await import("../edit");
			rawCursorReplaceEditTool = captureCursorEditTool(toolRegistry, () => new EditTool(toolSession, "replace")) as
				| AgentTool
				| undefined;
		}
		const cursorReplaceEditTool: AgentTool | undefined = rawCursorReplaceEditTool
			? extensionRunner
				? (new ExtensionToolWrapper(rawCursorReplaceEditTool, extensionRunner) as AgentTool)
				: (rawCursorReplaceEditTool as AgentTool)
			: undefined;
		if (model?.provider === "cursor") {
			toolRegistry.delete("edit");
			builtinCandidateTools = builtinCandidateTools.filter(tool => tool.name !== "edit");
		}

		const hasDeferrableTools = Array.from(toolRegistry.values()).some(tool => tool.deferrable === true);
		if (!hasDeferrableTools) {
			toolRegistry.delete("resolve");
		} else if (!toolRegistry.has("resolve")) {
			const resolveTool = await logger.time("createTools:resolve:session", HIDDEN_TOOLS.resolve, toolSession);
			if (resolveTool) {
				const resolveWithNotice = wrapToolWithMetaNotice(resolveTool);
				const wrappedResolveTool = extensionRunner
					? (new ExtensionToolWrapper(resolveWithNotice, extensionRunner) as AgentTool)
					: resolveWithNotice;
				builtinCandidateTools.push(wrappedResolveTool);
				toolRegistry.set(wrappedResolveTool.name, wrappedResolveTool);
				builtinToolIdentities.add(wrappedResolveTool);
			}
		}
		// Exact-config MCP tools cannot claim a name already represented by the final candidate catalog.
		// Other catalog collisions retain their legacy override behavior.
		const exactMcpCatalogToolNames = [
			...builtinCandidateTools.map(tool => tool.name),
			...preExactCustomToolNames,
			...wrappedExtensionTools.map(tool => tool.name),
		];
		if (exactMcpToolNames.length > 0) {
			const collidingToolNames = findExactMcpToolNameCollisions(exactMcpToolNames, exactMcpCatalogToolNames);
			if (collidingToolNames.length > 0) {
				throw new ExactMcpToolNameCollisionError(collidingToolNames);
			}
		}

		const reloadSshTool = async (): Promise<AgentTool | null> => {
			// `ssh` is withheld from a confined session (CONFINED_SESSION_TOOL_NAMES).
			if (!requestedToolNameSet.has("ssh") || sessionManager.isFilesystemConfined()) return null;
			const { loadSshTool } = await import("../tools/ssh");
			const sshTool = (await loadSshTool({
				...toolSession,
				cwd: getLiveCwd(),
			})) as unknown as AgentTool | null;
			if (!sshTool) return null;
			const wrapped = wrapToolWithMetaNotice(sshTool);
			return (extensionRunner ? new ExtensionToolWrapper(wrapped, extensionRunner) : wrapped) as AgentTool;
		};

		let cursorEventEmitter: ((event: AgentEvent) => void) | undefined;
		let cursorExecHandlersInstance: CursorExecHandlers | undefined;
		const getCursorExecHandlers = async (): Promise<CursorExecHandlers> => {
			if (!cursorExecHandlersInstance) {
				const [{ CursorExecHandlers: CursorExecHandlersImpl }, { SearchTool }] = await Promise.all([
					import("../cursor"),
					import("../tools/search"),
				]);
				cursorExecHandlersInstance = new CursorExecHandlersImpl({
					cwd,
					tools: toolRegistry,
					getEditReplaceTool: () => cursorReplaceEditTool,
					createSearchTool: options => {
						if (!toolRegistry.has("search")) return undefined;
						return wrapCursorPerCallSearchTool(
							new SearchTool(toolSession, options) as unknown as AgentTool,
							extensionRunner,
						);
					},
					getToolContext: () => toolContextStore.getContext(),
					emitEvent: event => cursorEventEmitter?.(event),
					createEventEmitter: () => agent.createExternalEventEmitterForCurrentRun(),
					filesystemRoot: () => toolSession.filesystemRoot,
					imagesBlocked: () => settings.get("images.blockImages") === true,
				});
			}
			return cursorExecHandlersInstance;
		};
		const cursorExecHandlers: ICursorExecHandlers = {
			read: async (...args) => (await getCursorExecHandlers()).read(...args),
			ls: async (...args) => (await getCursorExecHandlers()).ls(...args),
			grep: async (...args) => (await getCursorExecHandlers()).grep(...args),
			write: async (...args) => (await getCursorExecHandlers()).write(...args),
			delete: async (...args) => (await getCursorExecHandlers()).delete(...args),
			shell: async (...args) => (await getCursorExecHandlers()).shell(...args),
			shellStream: async (...args) => (await getCursorExecHandlers()).shellStream(...args),
			diagnostics: async (...args) => (await getCursorExecHandlers()).diagnostics(...args),
			mcp: async (...args) => (await getCursorExecHandlers()).mcp(...args),
			piRead: async (...args) => (await getCursorExecHandlers()).piRead(...args),
			piBash: async (...args) => (await getCursorExecHandlers()).piBash(...args),
			piEdit: async (...args) => (await getCursorExecHandlers()).piEdit(...args),
			piWrite: async (...args) => (await getCursorExecHandlers()).piWrite(...args),
			piGrep: async (...args) => (await getCursorExecHandlers()).piGrep(...args),
			piFind: async (...args) => (await getCursorExecHandlers()).piFind(...args),
			piLs: async (...args) => (await getCursorExecHandlers()).piLs(...args),
		};

		const repeatToolDescriptions = settings.get("repeatToolDescriptions");
		// Re-resolved per prompt build so a profile activated after session start is
		// reflected on the next refresh. Vendor-separated worker roles imply eager
		// delegation unless `task.eager` is configured explicitly.
		const resolveEagerTasks = (): boolean => {
			const profileName = startupActiveModelProfile ?? settings.get("modelProfile.default");
			const resolvedProfileName = profileName ? resolveModelProfileName(profileName, persistedProfiles) : undefined;
			const effectiveDefaultRole = session?.getEffectiveModelRole("default");
			return resolveEagerTaskDelegation({
				settings,
				profile: resolvedProfileName ? persistedProfiles.get(resolvedProfileName) : undefined,
				agentModelOverrides: session?.getAgentModelOverrides(),
				...(session && effectiveDefaultRole === undefined && settings.getModelRole("default") !== undefined
					? { sessionDefaultRole: null }
					: effectiveDefaultRole !== undefined
						? { sessionDefaultRole: effectiveDefaultRole }
						: {}),
			}).eagerTasks;
		};
		const eagerTasks = resolveEagerTasks();
		const intentTracingEnabled = resolveIntentTracingEnabled(settings.get("tools.intentTracing"), {
			subSession: isCanonicalSubSession,
		});
		const emittedContextFileWarnings = new Set(discoveredContextFileWarnings);
		const contextFileWarnings = [...discoveredContextFileWarnings];
		for (const warning of discoveredContextFileWarnings) {
			logger.warn("Context file discovery warning", { warning });
		}
		const rebuildSystemPrompt = async (
			toolNames: string[],
			tools: Map<string, AgentTool>,
			candidateModel?: Model,
		): Promise<BuildSystemPromptResult> => {
			if (trustedSystemPrompt !== undefined) {
				return {
					systemPrompt: typeof trustedSystemPrompt === "function" ? trustedSystemPrompt([]) : trustedSystemPrompt,
					warnings: [],
				};
			}
			// This callback is reused for later prompt/tool/model rebuilds. Retire
			// the previous generation's evidence up front: from here until a
			// complete pass republishes, consumers must read `unavailable` rather
			// than a snapshot describing a generation that no longer applies.
			// Invalidating at entry (not beside the publish) means an await or a
			// throw in between cannot leave stale evidence readable. The reserved
			// epoch additionally fences overlapping rebuilds, so a slower earlier
			// pass cannot publish over a newer one.
			const gjcPassEpoch = gjcRuntimeStore.beginPass();
			const activeModel = candidateModel ?? agent?.state.model ?? model;
			const promptTools = (() => {
				const previousPromptMetadataModel = promptMetadataModel;
				promptMetadataModel = candidateModel;
				try {
					// Codex renames reserved tool names on the wire; the prompt must
					// refer to the tools by the names the model actually receives.
					const overrides =
						activeModel?.api === "openai-codex-responses"
							? Object.fromEntries(
									Array.from(tools.keys())
										.filter(name => codexToolWireName(name) !== name)
										.map(name => [name, { wireName: codexToolWireName(name) }]),
								)
							: {};
					return buildSystemPromptToolMetadata(tools, overrides);
				} finally {
					promptMetadataModel = previousPromptMetadataModel;
				}
			})();
			// Lazy memory services stay idle through the initial prompt build. The legacy
			// startup boundary below is the first activation point; using `peek()` here
			// avoids an eager default-path initialization before that boundary. Startup
			// refreshes the prompt after prewarming so enabled backends still publish their
			// developer instructions before the session is returned.
			const memoryBackend = runtimeServices.memoryBackend.peek();
			const memoryInstructions = memoryBackend
				? await memoryBackend.buildDeveloperInstructions(agentDir, settings, session)
				: undefined;

			const browserBackend = resolveBrowserBackend(settings);
			const confinementNotice = sessionManager.isFilesystemConfined()
				? [
						"This session is confined to its current working directory and descendants.",
						"Do not read, write, search, or run commands against a parent directory or any other path outside that root.",
						"On macOS the shell process is sandboxed to that root, so command text cannot read or write outside it either.",
					].join(" ")
				: undefined;
			const appendPrompt =
				[memoryInstructions, browserBackend.developerInstructions, confinementNotice]
					.filter(Boolean)
					.join("\n\n") || undefined;
			let pluginSystemAppendices = "";
			if (loadInstalledPlugins) {
				try {
					pluginSystemAppendices = await renderAlwaysOnSystemAppendices({
						cwd: getLiveCwd(),
						includeProject: includeProjectPluginScope,
					});
				} catch (error) {
					gjcProducersComplete = false;
					logger.warn("Failed to render GJC plugin system appendices", { error: safeErrorForLog(error) });
				}
			}

			// Publication point for GJC bundle runtime evidence. Appendix rendering
			// is the last producer, so only here is the generation complete.
			//
			// The previous generation was already retired at callback entry, so a
			// partial pass simply never republishes and consumers keep reading
			// `unavailable` rather than a stale generation.
			if (gjcProducersComplete) gjcRuntimeStore.publish(gjcFindings.snapshot(), gjcPassEpoch);
			const defaultPrompt = await buildSystemPromptInternal({
				// Live cwd: the prompt is rebuilt after a rescope, and describing the
				// retired launcher root there is what makes the model pick wrong paths.
				cwd: getLiveCwd(),
				agentDir,
				profileAuthority,
				skills,
				contextFiles,
				tools: promptTools,
				toolNames,
				rules: rulebookRules,
				alwaysApplyRules,
				skillsSettings: settings.getGroup("skills"),
				appendSystemPrompt: appendPrompt,
				pluginAppendices: pluginSystemAppendices,
				repeatToolDescriptions,
				reasoningLanguage: settings.get("reasoningLanguage"),
				intentField: resolveIntentFieldForModel(intentTracingEnabled, activeModel),
				toolDiscoveryActive: effectiveDiscoveryMode === "all" || mcpDiscoveryEnabled,
				subsessionDiscoverable:
					parentCapabilityGrant !== undefined &&
					(options.discoverableToolAllowedNames === undefined ||
						options.discoverableToolAllowedNames.some(name => name.toLowerCase() === "subsession")) &&
					toolRegistry.has("subsession") &&
					!toolNames.includes("subsession"),
				eagerTasks: resolveEagerTasks(),
				secretsEnabled,
				taskIsolationEnabled: settings.get("task.isolation.mode") !== "none",
				workspaceTree: workspaceTreePromise,
				subagent: options.parentTaskPrefix !== undefined,
			});

			for (const warning of defaultPrompt.warnings) {
				if (emittedContextFileWarnings.has(warning)) continue;
				emittedContextFileWarnings.add(warning);
				contextFileWarnings.push(warning);
				if (hasSession) session.configWarnings.push(warning);
				logger.warn("Context file discovery warning", { warning });
			}
			// The master doctrine block is appended exactly once, AFTER any custom
			// system-prompt transformation, and only for the master session itself.
			const withMasterGuidance = (built: BuildSystemPromptResult): BuildSystemPromptResult =>
				masterModeContext ? { ...built, systemPrompt: [...built.systemPrompt, masterModeTemplate.trim()] } : built;
			if (options.systemPrompt === undefined) {
				return withMasterGuidance(defaultPrompt);
			}
			if (Array.isArray(options.systemPrompt)) {
				return withMasterGuidance({ systemPrompt: options.systemPrompt, warnings: defaultPrompt.warnings });
			}
			return withMasterGuidance({
				systemPrompt: options.systemPrompt(defaultPrompt.systemPrompt),
				warnings: defaultPrompt.warnings,
			});
		};

		const toolNamesFromRegistry = Array.from(toolRegistry.keys());
		const hasExplicitToolNames = options.toolNames !== undefined;
		const hasExplicitEmptyToolSelection = hasExplicitToolNames && options.toolNames!.length === 0;
		// `goal` is session state rather than a work tool, so it is folded into an
		// explicit selection that already asks for tools. An *empty* explicit
		// selection is the `--no-tools` contract ("Disable all built-in tools", see
		// cli/root-flags.ts), and re-populating it with `goal` would leave exactly one
		// built-in tool live against that promise.
		const wantsGoalStateTool = hasExplicitToolNames && options.toolNames!.length > 0;
		const requestedToolNames = hasExplicitToolNames
			? [
					...new Set([
						...options.toolNames!.map(name => name.toLowerCase()),
						...(wantsGoalStateTool && settings.get("goal.enabled") ? ["goal"] : []),
						// A subagent's explicit tool list still gets the display-only chart tool;
						// `createTools` registers it for the same `requireYieldTool` sessions.
						...(wantsGoalStateTool && options.requireYieldTool ? ["report_metric"] : []),
					]),
				]
			: toolNamesFromRegistry;
		const normalizedRequested = requestedToolNames.filter(name => toolRegistry.has(name));
		const explicitRequestedToolNames = hasExplicitToolNames ? normalizedRequested : [];
		const requestedToolNameSet = new Set(normalizedRequested);
		const effectiveDiscoveryMode = resolveEffectiveDiscoveryMode(
			settings,
			explicitMcpConfigPath,
			mcpCatalogSourceAvailable,
		);
		const mcpDiscoveryEnabled = effectiveDiscoveryMode !== "off";
		const discoveryDefaultServerNames = new Set(settings.get("mcp.discoveryDefaultServers") ?? []);
		const deferConventionalMcpAutoload = mcpDiscoveryEnabled && settings.get("mcp.discoveryDeferAutoload");
		const defaultInactiveToolNames = new Set(
			registeredTools.filter(tool => tool.definition.defaultInactive).map(tool => tool.definition.name),
		);
		const requestedActiveToolNames = normalizedRequested;
		const initialRequestedActiveToolNames = options.toolNames
			? requestedActiveToolNames
			: requestedActiveToolNames.filter(name => !defaultInactiveToolNames.has(name));
		const discoverableMCPToolNames = new Set<string>();
		const explicitlyRequestedMCPToolNames: string[] = [];
		const discoveryDefaultServerToolNames: string[] = [];
		let initialSelectedMCPToolNames: string[] = [];
		let defaultSelectedMCPToolNames: string[] = [];
		let initialBaselineDiscoveredBuiltinToolNames: string[] = [];
		let initialSelectedDiscoveredBuiltinToolNames: string[] = [];
		let hasExplicitMCPToolSelection = false;
		let hasExplicitDiscoveredBuiltinToolSelection = false;
		let explicitlyRequestedDiscoveredBuiltinToolNames: string[] = [];
		if (mcpDiscoveryEnabled) {
			for (const tool of toolRegistry.values()) {
				if (!isMCPBridgeTool(tool)) continue;
				discoverableMCPToolNames.add(tool.name);
				if (explicitRequestedToolNames.includes(tool.name)) {
					explicitlyRequestedMCPToolNames.push(tool.name);
				}
				const serverName = (tool as AgentTool & { mcpServerName?: string }).mcpServerName;
				if (serverName && discoveryDefaultServerNames.has(serverName)) {
					discoveryDefaultServerToolNames.push(tool.name);
				}
			}
		}
		// Mandatory names follow the plugin tools that survived registration.
		// A colliding user tool keeps the normalized name and must stay selectable.
		pluginMcpToolNames.splice(
			0,
			pluginMcpToolNames.length,
			...retainPluginMcpMandatoryNames(customTools, pluginMcpToolNames),
		);
		const mandatoryMCPToolNameSet = new Set(pluginMcpToolNames);
		const deferredMcpConnectPending = deferredExactMcpConfig !== undefined || deferredConventionalMcp !== undefined;
		const requestedDeferredMCPToolNames =
			deferredMcpConnectPending && hasExplicitToolNames
				? options
						.toolNames!.map(name => name.toLowerCase())
						.filter(name => isMCPToolName(name) && !toolRegistry.has(name))
				: [];
		const selectableExplicitMCPToolNames = [
			...new Set([
				...explicitlyRequestedMCPToolNames.filter(name => !mandatoryMCPToolNameSet.has(name)),
				...requestedDeferredMCPToolNames.filter(name => !mandatoryMCPToolNameSet.has(name)),
			]),
		];
		let initialToolNames = [...initialRequestedActiveToolNames];
		if (mcpDiscoveryEnabled) {
			// A pending deferred MCP connect (exact or conventional) registers its
			// tools after construction, so persisted selections must be preserved
			// verbatim instead of being trimmed to names the registry currently has.
			const restoredSelectedMCPToolNames = deferredMcpConnectPending
				? existingSession.selectedMCPToolNames.filter(name => !mandatoryMCPToolNameSet.has(name))
				: existingSession.selectedMCPToolNames.filter(
						name => toolRegistry.has(name) && !mandatoryMCPToolNameSet.has(name),
					);
			if (
				!deferredMcpConnectPending &&
				existingSession.hasPersistedMCPToolSelection &&
				restoredSelectedMCPToolNames.length !== existingSession.selectedMCPToolNames.length
			) {
				sessionManager.appendMCPToolSelection(restoredSelectedMCPToolNames);
			}
			defaultSelectedMCPToolNames = [
				...new Set([
					...discoveryDefaultServerToolNames,
					...(explicitMcpConfigPath !== undefined ? exactMcpToolNames : []),
					// Conventional autoload servers are selected by default so their
					// tools are exposed in sessions that enable MCP discovery mode,
					// unless `mcp.discoveryDeferAutoload` keeps them behind tool search.
					...(deferConventionalMcpAutoload ? [] : conventionalMcpToolNames),
				]),
			];
			hasExplicitMCPToolSelection =
				hasExplicitToolNames && (options.toolNames!.length === 0 || selectableExplicitMCPToolNames.length > 0);
			initialSelectedMCPToolNames = existingSession.hasPersistedMCPToolSelection
				? restoredSelectedMCPToolNames
				: hasExplicitMCPToolSelection
					? selectableExplicitMCPToolNames
					: defaultSelectedMCPToolNames;
			initialToolNames = [
				...new Set([
					...initialRequestedActiveToolNames.filter(name => !discoverableMCPToolNames.has(name)),
					...initialSelectedMCPToolNames,
				]),
			];
		}

		// Custom, extension-registered, and plugin-bundle MCP tools are always
		// included regardless of the caller's built-in tool filter. Plugin MCPs
		// and conventional autoload MCPs remain always-on even when generic MCP
		// discovery is disabled.
		const alwaysInclude: string[] = [
			...(options.customTools?.map(t => (isCustomTool(t) ? t.name : t.name)) ?? []),
			...registeredTools.filter(t => !t.definition.defaultInactive).map(t => t.definition.name),
			...pluginMcpToolNames,
			...conventionalMcpToolNames,
		];
		const pluginMcpToolNameSet = new Set(pluginMcpToolNames);
		for (const name of alwaysInclude) {
			if (mcpDiscoveryEnabled && discoverableMCPToolNames.has(name) && !pluginMcpToolNameSet.has(name)) {
				continue;
			}
			if (toolRegistry.has(name) && !initialToolNames.includes(name)) {
				initialToolNames.push(name);
			}
		}

		if (strictToolAllowlist) initialToolNames = initialToolNames.filter(isStrictToolAllowed);

		// When tools.discoveryMode === "all", hide non-essential built-in discoverable tools
		// from the initial set unless they were explicitly requested or restored from persistence.
		// The model finds them via search_tool_bm25 and activates them on demand.
		if (effectiveDiscoveryMode === "all") {
			const alwaysActiveDiscoveredBuiltinNames = new Set(
				(options.alwaysActiveToolNames ?? []).map(name => name.toLowerCase()),
			);
			const essentialBuiltinNames = new Set(computeEssentialBuiltinNames(settings));
			// `task.eager` promises delegation preference. In discovery mode the task tool
			// would otherwise be hidden, making the matching prompt instruction unreachable.
			if (eagerTasks) essentialBuiltinNames.add("task");
			const allowedDiscoveredBuiltinNames = options.discoverableToolAllowedNames
				? new Set(options.discoverableToolAllowedNames.map(name => name.toLowerCase()))
				: undefined;
			const baselineInitialToolNames = initialToolNames.filter(name => {
				const tool = toolRegistry.get(name);
				if (!tool?.loadMode) return true; // not a built-in — leave MCP/custom/extension to existing logic
				if (tool.loadMode === "essential") return true;
				if (alwaysActiveDiscoveredBuiltinNames.has(name)) return true;
				return essentialBuiltinNames.has(name);
			});
			explicitlyRequestedDiscoveredBuiltinToolNames = selectRestorableDiscoveredBuiltinToolNames(
				explicitRequestedToolNames,
				toolRegistry,
				allowedDiscoveredBuiltinNames,
			).filter(name => !essentialBuiltinNames.has(name));
			const requestedDiscoveredBuiltinToolNameSet = new Set(explicitlyRequestedDiscoveredBuiltinToolNames);
			initialBaselineDiscoveredBuiltinToolNames = selectRestorableDiscoveredBuiltinToolNames(
				baselineInitialToolNames.filter(name => !requestedDiscoveredBuiltinToolNameSet.has(name)),
				toolRegistry,
				allowedDiscoveredBuiltinNames,
			);
			const restoredDiscoveredNames = selectRestorableDiscoveredBuiltinToolNames(
				existingSession.selectedDiscoveredBuiltinToolNames ?? [],
				toolRegistry,
				allowedDiscoveredBuiltinNames,
				essentialBuiltinNames,
			);
			initialSelectedDiscoveredBuiltinToolNames = hasExplicitEmptyToolSelection
				? []
				: existingSession.hasPersistedDiscoveredBuiltinToolSelection
					? restoredDiscoveredNames
					: explicitlyRequestedDiscoveredBuiltinToolNames;
			initialToolNames = [...new Set([...baselineInitialToolNames, ...initialSelectedDiscoveredBuiltinToolNames])];
			hasExplicitDiscoveredBuiltinToolSelection =
				hasExplicitToolNames &&
				(options.toolNames!.length === 0 || explicitlyRequestedDiscoveredBuiltinToolNames.length > 0);
		}
		if (strictToolAllowlist) initialToolNames = initialToolNames.filter(isStrictToolAllowed);

		// Keep the built-in registered for model switches, but out of the active prompt and tools elsewhere.
		const eligibleToolNames = initialToolNames;
		const activeToolNamesFor = (candidate: Model | undefined): string[] =>
			modelSupportsVideoAttachments(candidate) &&
			!sessionManager.isFilesystemConfined() &&
			!settings.get("images.blockImages")
				? eligibleToolNames
				: eligibleToolNames.filter(name => name !== "video_read");
		initialToolNames = activeToolNamesFor(model);

		// Pre-register in the global agent registry BEFORE building the system prompt,
		// so that subagents launched in the same parallel batch can see each other in
		// their initial `# IRC Peers` block (rendered inside `rebuildSystemPrompt`).
		// The session reference is attached after construction below.
		registration.register({
			displayName: resolvedAgentDisplayName,
			rosterLabel: resolvedAgentRosterLabel,
			kind: isCanonicalSubSession ? "sub" : "main",
			parentId: options.parentTaskPrefix,
			session: null,
			sessionFile: sessionManager.getSessionFile() ?? null,
			status: "running",
		});

		let { systemPrompt } = await logger.time(
			"buildSystemPrompt",
			rebuildSystemPrompt,
			initialToolNames,
			toolRegistry,
		);

		const promptTemplates = await promptTemplatesPromise;
		toolSession.promptTemplates = promptTemplates;

		const slashCommands = await slashCommandsPromise;

		// Create convertToLlm wrapper that filters images if blockImages is enabled (defense-in-depth)
		const convertToLlmWithBlockImages = (messages: AgentMessage[]): Message[] => {
			const converted = convertToLlm(messages);
			// Check setting dynamically so mid-session changes take effect
			if (!settings.get("images.blockImages")) {
				return converted;
			}
			// Filter out ImageContent from all messages, replacing with text placeholder
			return converted.map(msg => {
				if (msg.role === "user" || msg.role === "toolResult") {
					if (msg.role === "user" && (msg.videoReferences || msg.audioAttachments))
						msg = { ...msg, videoReferences: undefined, audioAttachments: undefined };
					if (msg.role === "toolResult" && msg.providerMetadata) msg = { ...msg, providerMetadata: undefined };
					const content = msg.content;
					if (Array.isArray(content)) {
						const hasImages = content.some(c => c.type === "image");
						if (hasImages) {
							const filteredContent = content
								.map(c =>
									c.type === "image" ? { type: "text" as const, text: "Image reading is disabled." } : c,
								)
								.filter((c, i, arr) => {
									// Dedupe consecutive "Image reading is disabled." texts
									if (!(c.type === "text" && c.text === "Image reading is disabled." && i > 0)) return true;
									const prev = arr[i - 1];
									return !(prev.type === "text" && prev.text === "Image reading is disabled.");
								});
							return { ...msg, content: filteredContent };
						}
					}
				}
				return msg;
			});
		};

		// Final convertToLlm: chain block-images filter with secret obfuscation
		const convertToLlmFinal = (messages: AgentMessage[]): Message[] => {
			const converted = convertToLlmWithBlockImages(messages);
			// The compact endpoint may drop client references. Restore missing IDs on the
			// first real follow-up, not inside encrypted history or a synthetic reminder.
			if (
				modelSupportsVideoAttachments(session?.model) &&
				!settings.get("images.blockImages") &&
				!session.sessionManager.isFilesystemConfined() &&
				session.getActiveToolNames().includes("video_read")
			) {
				const history = messages.findLast(message => message.role === "compactionSummary")?.providerPayload;
				if (history?.type === "openaiResponsesHistory" && history.provider === session.model?.provider) {
					const summaryIndex = converted.findIndex(
						message => message.role === "user" && message.providerPayload === history,
					);
					const next = converted.find(
						(message, index) =>
							index > summaryIndex &&
							message.role === "user" &&
							!message.synthetic &&
							message.attribution === "user" &&
							!message.providerPayload,
					);
					if (next?.role === "user" && summaryIndex >= 0) {
						const retained = submittedVideoIds(history.items);
						const replay = session.usesSampledVideoFrames() ? new SampledVideoReplayWindow() : undefined;
						// Newer live results and retained attachments take priority over compacted previews.
						for (let i = converted.length - 1; i >= 0; i--) {
							const message = converted[i];
							for (const ref of attachedVideos(message)) {
								retained.add(ref.videoId);
								if (ref.codexPreview && typeof ref.codexPreview === "object")
									replay?.consume(ref.codexPreview.frames);
							}
							if (message.role === "toolResult" && !message.isError && message.toolName === "video_read") {
								const meta = message.providerMetadata;
								if (
									meta?.type === "video_read" &&
									meta.codex &&
									typeof meta.output !== "string" &&
									meta.output.frames
								)
									replay?.consume(meta.output.frames);
							}
						}
						const missing = missingCompactedVideos(retained, replay);
						if (missing.length) next.videoReferences = [...(next.videoReferences ?? []), ...missing];
					}
				}
			}
			if (!obfuscator?.hasSecrets() || !obfuscateMessagesFn) return converted;
			return obfuscateMessagesFn(obfuscator, converted);
		};
		const transformContext = async (messages: AgentMessage[], signal?: AbortSignal, scope?: AttemptScopeRef) => {
			// External Agent events dispatch listeners without awaiting them. The
			// session-owned barrier makes any pre-admission artifact transformation
			// visible before this provider context is normalized.
			await session?.awaitPendingContextTransformations();
			const snapshot =
				session && !trustedPromptOnly && extensionRunner?.hasHandlers("context")
					? structuredClone(messages)
					: undefined;
			const transformed =
				!trustedPromptOnly && extensionRunner
					? await extensionRunner.emitContext(messages, scope, signal)
					: messages;
			if (snapshot && !util.isDeepStrictEqual(snapshot, transformed)) {
				session?.noteProviderRequestContextTransform(snapshot, transformed);
			}
			return transformed;
		};
		const onPayload =
			!trustedPromptOnly && extensionRunner
				? async (payload: unknown, _model?: Model, scope?: AttemptScopeRef, signal?: AbortSignal) => {
						return await extensionRunner.emitBeforeProviderRequest(payload, scope, signal);
					}
				: undefined;
		const onResponse: SimpleStreamOptions["onResponse"] | undefined = extensionRunner
			? async (response, model, scope, signal) => {
					await extensionRunner.emitAfterProviderResponse(response, model, scope, signal);
				}
			: undefined;

		const setToolUIContext = (uiContext: ExtensionUIContext, hasUI: boolean) => {
			toolContextStore.setUIContext(uiContext, hasUI);
		};

		const buildInitialTools = () =>
			initialToolNames
				.map(name => toolRegistry.get(name))
				.filter((tool): tool is AgentTool => tool !== undefined)
				.map(tool =>
					guardToolForUltragoalAsk(
						tool,
						getLiveCwd,
						// AgentSession reuses this proxy rather than installing a second ask guard.
						() => ({
							sessionId: getToolSessionManager().getSessionId(),
							skipProjectSettings:
								getToolSessionManager().isFilesystemConfined() || settings.skipsProjectSettings,
						}),
						toolSession.getSessionAgentDir,
					),
				);

		const openaiWebsocketSetting = settings.get("providers.openaiWebsockets") ?? "off";
		const preferOpenAICodexWebsockets =
			openaiWebsocketSetting === "on" ? true : openaiWebsocketSetting === "off" ? false : undefined;
		const serviceTierSetting = settings.get("serviceTier");
		const retrySettings = settings.getGroup("retry");

		const initialServiceTier = hasServiceTierEntry
			? existingSession.serviceTier
			: serviceTierSetting === "none"
				? undefined
				: serviceTierSetting;

		// A provider-setup commit since `model` was selected may have moved its provider. Rebind the
		// exact provider/id to the committed catalog, or fail closed: never reselect, which could leave
		// the saved model's provider. A model resolved from the saved chain may instead use a still-valid
		// persisted successor from that chain under the same pin, auth, current-endpoint and API checks.
		// An interrupted restore, a fallback chosen after a commit that landed following initial cleanup
		// and discovery, or a late recovery that swapped provisional recovery for a different fallback
		// across that commit, may only keep a model resolved from the saved chain; fallback selected
		// outside it is not admissible after the configuration changed. A caller-owned registry without
		// saved-model refresh opt-in never reserves, mutates, discovers, or refreshes providers during
		// this check; it still waits for the latest commit reload to settle and rejects a failed reload.
		// It may only keep a saved-chain candidate already verified in the committed catalog, and a
		// successor only when the selected saved model was actually removed without an API replacement.
		// A model already selected before the commit still exact-rebinds below. A model-less startup has
		// no fallback to reject and keeps its diagnostic, such as an unavailable saved credential pin.
		// No await may separate the final check from the Agent construction.
		// A commit that interrupted the saved-model restore must not be papered over by a fallback that
		// selects a different id on the committed endpoint: the saved selector is authoritative, so
		// rebind it or fail closed instead of starting on a model the transcript never named.
		// An unresolved restart marker also requires current credential-scope evidence for a saved-chain
		// model: an injected registry may still expose a dynamic row discovered under another credential.
		const sanitizeSavedSelectorLabel = (selector: string): string => {
			const parsed = parseModelString(selector);
			return sanitizeDisplayLine(parsed ? `${parsed.provider}/${parsed.id}` : selector);
		};
		const availableModelsForSavedChain = async (): Promise<Model<Api>[]> =>
			interruptedMaterialization
				? await resolveAllowedModels(modelRegistry, settings, modelMatchPreferences, credentialSessionId)
				: modelRegistry.getAvailable(credentialSessionId);
		if (model && selectionInterrupted) {
			const selectedSavedSelector = restoredSavedSelector ?? defaultModelEntries[0];
			if (
				selectedSavedSelector &&
				!modelMatchesSavedSelector(model, selectedSavedSelector, {
					availableModels: await availableModelsForSavedChain(),
					modelRegistry,
					settings,
					matchPreferences: modelMatchPreferences,
					sessionId: providerSessionId,
					credentialSessionId,
					...(persistedProfileOwnsDefault ? { aliasIntent: "preset-equivalent" as const } : {}),
					...(interruptedMaterialization ? { chatRoleFilter: "chat" as const } : {}),
				})
			) {
				throw new Error(
					`Model ${sanitizeSavedSelectorLabel(selectedSavedSelector)} is no longer available after its provider configuration changed.`,
				);
			}
		}
		const selectionCommitBaseline =
			selectedCommitGeneration ?? (restoresSavedChain ? preExtensionCommitGeneration : undefined);
		const commitBeforeModelSelection =
			selectionCommitBaseline !== undefined &&
			(modelSelectedCommitGeneration ?? modelRegistry.savedModelCommitGeneration) !== selectionCommitBaseline;
		let savedChainEvidenceMissing = false;
		if (
			markerUnresolved() &&
			model &&
			modelFromSavedChain &&
			!savedModelCommitChanged() &&
			!(sharedRestore && savedModelCommitPending())
		) {
			savedChainEvidenceMissing = !(await modelRegistry.hasCurrentModelEvidence(model, credentialSessionId));
		}
		// Older writers could replace models.yml without leaving a marker. An explicit
		// credential preference is a user-directed switch, not an automatic fallback.
		let unrelatedFallbackEvidenceMissing = false;
		let crossProviderFallback = false;
		if (
			restoresSavedChain &&
			savedDefaultWasUnresolved &&
			model &&
			!modelFromSavedChain &&
			!preferredCredentialProvider
		) {
			const head = parseModelString(defaultModelEntries[0]);
			const knownProvider = savedProviderLookup();
			// A slash can also belong to a raw model id. The scalar persisted by the
			// resolver disambiguates aliases and routes whose prefix isn't a provider.
			// A materialization receipt supersedes the old scalar with the settings chain.
			const headProvider = knownProvider(head?.provider) ?? knownProvider(savedConcrete?.provider);
			// An exhausted selector-only chain need not have ever resolved. A concrete
			// saved model, however, cannot lose its provider and silently switch accounts.
			unrelatedFallbackEvidenceMissing =
				!headProvider && (savedConcrete !== undefined || !head || head.provider.toLowerCase() === "pi");
			// A missing listing is not evidence that a later chain entry was withdrawn.
			// The destination's model listing also proves its own provider listing.
			const skippedProviders = new Set<string>();
			for (const [index, selector] of defaultModelEntries.entries()) {
				const provider = index === 0 ? headProvider : knownProvider(parseModelString(selector)?.provider);
				if (provider && provider.toLowerCase() !== model.provider.toLowerCase()) skippedProviders.add(provider);
			}
			crossProviderFallback = !headProvider || skippedProviders.size > 0;
			for (const provider of skippedProviders) {
				if (!(await modelRegistry.hasCurrentProviderListingEvidence(provider, credentialSessionId))) {
					unrelatedFallbackEvidenceMissing = true;
					break;
				}
			}
			if (!unrelatedFallbackEvidenceMissing && skippedProviders.size > 0) {
				unrelatedFallbackEvidenceMissing = !(await modelRegistry.hasCurrentModelListingEvidence(
					model,
					credentialSessionId,
				));
			}
		}
		const deferredUnrelatedFallback =
			unrelatedFallbackEvidenceMissing && sharedRestore && model !== undefined && !modelFromSavedChain;
		if (
			(markerUnresolved() ||
				selectionInterrupted ||
				commitBeforeModelSelection ||
				postCommitFallbackSelected ||
				(unrelatedFallbackEvidenceMissing && !deferredUnrelatedFallback)) &&
			model &&
			(!modelFromSavedChain || savedChainEvidenceMissing)
		) {
			const rejectedSelector = modelFromSavedChain
				? (restoredSavedSelector ?? defaultModelEntries[0])
				: defaultModelEntries[0];
			const headLabel = rejectedSelector ? sanitizeSavedSelectorLabel(rejectedSelector) : "saved model";
			throw new Error(`Model ${headLabel} is no longer available after its provider configuration changed.`);
		}
		const prepareSavedModelRebind = async (selectors: readonly string[], discover: boolean): Promise<void> => {
			if (savedModelProviderMutationAllowed) {
				await beginSavedModelRestore(selectors, discover, true);
				return;
			}
			for (;;) {
				const generation = modelRegistry.savedModelCommitGeneration;
				const commitPending = savedModelCommitPending();
				await modelRegistry.waitForSavedModelCommit();
				// A commit queued after the wait settled must also finish before using the catalog.
				if (savedModelCommitPending()) continue;
				const settledGeneration = modelRegistry.savedModelCommitGeneration;
				if (commitPending || settledGeneration !== generation) selectionInterrupted = true;
				if (settledGeneration !== generation) continue;
				selectedCommitGeneration = settledGeneration;
				return;
			}
		};
		const resolveSavedChainSuccessor = async (
			selectors: readonly string[],
		): Promise<{ model: Model<Api>; selector: string; activeIndex: number } | undefined> => {
			// Reuse managed chain resolution so auth, credential pins, and open-circuit skips match restore.
			const registry = interruptedMaterialization
				? allowedModelChainRegistry(modelRegistry, await availableModelsForSavedChain())
				: modelRegistry;
			const resolved = await resolveModelChainWithAuth(selectors, registry, settings, credentialSessionId, {
				managedFallback: defaultModelEntries.length > 1,
				canonicalSessionId: providerSessionId,
				isCredentialUnavailable: isCredentialPinBlocking,
				chatRoleFilter: "chat",
				...(persistedProfileOwnsDefault ? { aliasIntent: "preset-equivalent" as const } : {}),
			});
			if (!resolved.model) return undefined;
			const selector = selectors[resolved.activeIndex];
			if (!selector) return undefined;
			return { model: resolved.model, selector, activeIndex: resolved.activeIndex };
		};
		const findValidSavedSuccessor = async (
			successors: readonly string[],
			api: Api,
			captureListings: () => void,
		): Promise<{ model: Model<Api>; selector: string } | undefined> => {
			let remaining = successors;
			const refreshedProviders = new Set<string>();
			while (remaining.length > 0) {
				const resolved = await resolveSavedChainSuccessor(remaining);
				if (!resolved || commitSinceSelection()) return undefined;
				if (preferredCredentialProvider && resolved.model.provider !== preferredCredentialProvider) {
					remaining = remaining.slice(resolved.activeIndex + 1);
					continue;
				}
				if (isCredentialPinBlocking(resolved.model.provider)) {
					remaining = remaining.slice(resolved.activeIndex + 1);
					continue;
				}
				const current = resolved.model;
				if (!(await modelRegistry.hasCurrentModelEvidence(current, credentialSessionId))) {
					if (
						!savedModelProviderMutationAllowed ||
						savedModelCommitPending() ||
						refreshedProviders.has(current.provider)
					) {
						remaining = remaining.slice(resolved.activeIndex + 1);
						continue;
					}
					refreshedProviders.add(current.provider);
					await modelRegistry.refreshProvider(current.provider, "online", credentialSessionId);
					if (commitSinceSelection()) return undefined;
					// Our own refresh changed the snapshot; reconsider skipped entries under the new one.
					captureListings();
					remaining = successors;
					continue;
				}
				if (
					!isAuthenticatedOrKeyless(
						await modelRegistry.getApiKey(current, credentialSessionId, { applyAuthHeaders: false }),
					)
				) {
					remaining = remaining.slice(resolved.activeIndex + 1);
					continue;
				}
				if (commitSinceSelection()) return undefined;
				if (current.api !== api) {
					remaining = remaining.slice(resolved.activeIndex + 1);
					continue;
				}
				return { model: current, selector: resolved.selector };
			}
			return undefined;
		};
		// A prompt callback can start a fresh listing on every rebuild, even for unchanged rows.
		let promptListingRetriesRemaining = 2;
		admission: for (;;) {
			while (model && (savedModelCommitChanged() || (sharedRestore && savedModelCommitPending()))) {
				const selected = model;
				const { provider, id } = selected;
				const api = modelSelectedApi ?? selected.api;
				const findRebound = (): Model | undefined =>
					modelRegistry
						.getAvailable(credentialSessionId)
						.find(candidate => candidate.provider === provider && candidate.id === id);
				await prepareSavedModelRebind([`${provider}/${id}`], true);
				// Shared restores never reserve the catalog. Fence before even looking up a missing
				// row, and retry the entire lookup if another listing starts during verification.
				const successors = savedChainSuccessors();
				const providers = chainProviders(successors, provider);
				let chainCurrent = sharedRestore ? await modelRegistry.waitForSavedModelListings(...providers) : undefined;
				if (chainCurrent && (!chainCurrent() || commitSinceSelection())) {
					selectionInterrupted = true;
					continue;
				}
				let rebound: Model | undefined;
				let reboundSelector = restoredSavedSelector;
				let selectedModelRemoved = false;
				let selectedModelApiChanged = false;
				const isSelectedModelRemoved = async (candidate?: Model): Promise<boolean> => {
					if (selectedModelApiChanged) return false;
					const catalogModel = candidate ?? modelRegistry.find(provider, id, credentialSessionId);
					if (catalogModel && catalogModel.api !== api) return false;
					if (!catalogModel) {
						// A changed endpoint evicts old dynamic rows before discovery can succeed.
						// Only an unregistered source or a confirmed exclusion proves removal.
						const unregistered =
							!modelRegistry.getRefreshableProviders().includes(provider) &&
							!modelRegistry.getConfiguredProviderIds().includes(provider) &&
							!modelRegistry.isRuntimeRegisteredProvider(provider);
						return (
							unregistered ||
							(await modelRegistry.isModelExcludedByCurrentEndpoint(selected, credentialSessionId))
						);
					}
					// Missing current-endpoint evidence is not removal: only a successful current listing
					// that excluded the model may unlock a saved-chain successor.
					return (
						isAuthenticatedOrKeyless(
							await modelRegistry.getApiKey(catalogModel, credentialSessionId, { applyAuthHeaders: false }),
						) && (await modelRegistry.isModelExcludedByCurrentEndpoint(catalogModel, credentialSessionId))
					);
				};
				try {
					if (!isCredentialPinBlocking(provider)) {
						rebound = findRebound();
						if (rebound && rebound.api !== api) selectedModelApiChanged = true;
						if (!rebound) selectedModelRemoved = await isSelectedModelRemoved();
						// A discovered row may be a previous endpoint's cache entry: list the current endpoint first.
						if (rebound && !(await modelRegistry.hasCurrentModelEvidence(rebound, credentialSessionId))) {
							if (!savedModelProviderMutationAllowed || savedModelCommitPending()) {
								selectedModelRemoved = await isSelectedModelRemoved(rebound);
								rebound = undefined;
							} else {
								await modelRegistry.refreshProvider(provider, "online", credentialSessionId);
								rebound = findRebound();
								if (rebound && rebound.api !== api) selectedModelApiChanged = true;
								if (!rebound) selectedModelRemoved = await isSelectedModelRemoved();
								else if (!(await modelRegistry.hasCurrentModelEvidence(rebound, credentialSessionId))) {
									selectedModelRemoved = await isSelectedModelRemoved(rebound);
									rebound = undefined;
								}
							}
						}
						if (
							rebound &&
							!isAuthenticatedOrKeyless(
								await modelRegistry.getApiKey(rebound, credentialSessionId, { applyAuthHeaders: false }),
							)
						)
							rebound = undefined;
					}
				} finally {
					if (savedModelProviderMutationAllowed) endSavedModelRestore();
				}
				// A newer commit was queued meanwhile: rebind against it instead.
				if (commitSinceSelection()) continue;
				// A saved-chain successor is admissible only when the selected saved model was actually removed.
				if (!rebound && selectedModelRemoved && !selectedModelApiChanged && modelFromSavedChain) {
					if (successors.length > 0) {
						const removalGeneration = modelRegistry.savedModelCommitGeneration;
						await prepareSavedModelRebind(restoreDiscoverySelectors(successors), true);
						let replacement: { model: Model<Api>; selector: string } | undefined;
						try {
							// Preparation advances the selection baseline. A newer catalog can restore the primary.
							if (modelRegistry.savedModelCommitGeneration !== removalGeneration) {
								selectionInterrupted = true;
								continue;
							}
							// Snapshot synchronously: external listings may depend on releasing this reservation.
							const captureListings = () => {
								chainCurrent = modelRegistry.captureSavedModelListings(...providers);
							};
							if (savedModelProviderMutationAllowed) captureListings();
							replacement = await findValidSavedSuccessor(successors, api, captureListings);
						} finally {
							if (savedModelProviderMutationAllowed) endSavedModelRestore();
						}
						if (commitSinceSelection()) continue;
						if (!replacement && !(await isSelectedModelRemoved())) {
							// Even the last candidate's failed authentication can race a restored primary.
							selectionInterrupted = true;
							continue;
						}
						if (commitSinceSelection()) continue;
						if (replacement) {
							rebound = replacement.model;
							reboundSelector = replacement.selector;
						}
					}
				}
				if (chainCurrent && !chainCurrent()) {
					if (savedModelProviderMutationAllowed) await modelRegistry.waitForSavedModelListings(...providers);
					selectionInterrupted = true;
					continue;
				}
				// The system prompt projected tool names for the selected model's api.
				if (!rebound || rebound.api !== api) {
					const failedModelLabel = sanitizeDisplayLine(`${provider}/${id}`);
					throw new Error(
						`Model ${failedModelLabel} is no longer available after its provider configuration changed.`,
					);
				}
				// Tool metadata uses the model selector, and even same-API models can differ on intent.
				let reboundPrompt = systemPrompt;
				const reboundToolNames = activeToolNamesFor(rebound);
				if (
					reboundToolNames.includes("video_read") !== initialToolNames.includes("video_read") ||
					rebound.provider !== provider ||
					rebound.id !== id ||
					supportsIntentField(rebound) !== supportsIntentField(selected)
				) {
					// Exact opt-in rebinds have finished their own discovery and released the reservation.
					// Fence the rebuild without replacing an earlier shared or successor snapshot.
					if (savedModelProviderMutationAllowed)
						chainCurrent ??= modelRegistry.captureSavedModelListings(...providers);
					const rebuilt = await rebuildSystemPrompt(reboundToolNames, toolRegistry, rebound);
					// A commit during prompt construction must retry from the original chain position.
					if (commitSinceSelection()) continue;
					if (chainCurrent && !chainCurrent()) {
						await modelRegistry.waitForSavedModelListings(...providers);
						if (promptListingRetriesRemaining === 0) {
							throw new Error("Model listings repeatedly changed while rebuilding the saved model prompt.");
						}
						promptListingRetriesRemaining--;
						selectionInterrupted = true;
						continue;
					}
					reboundPrompt = rebuilt.systemPrompt;
				}
				// Ordinary listings do not advance the commit generation. Wait outside the restore
				// reservation and retain the original chain position until both fences are stable.
				if (selectedModelRemoved) {
					const listingsCurrent = await modelRegistry.waitForSavedModelListings(...providers, rebound.provider);
					if (commitSinceSelection()) continue admission;
					const verified =
						listingsCurrent() &&
						chainCurrent?.() &&
						(await modelRegistry.hasCurrentModelEvidence(rebound, credentialSessionId)) &&
						(await isSelectedModelRemoved());
					if (sharedRestore) await modelRegistry.waitForSavedModelCommit();
					if (commitSinceSelection()) continue admission;
					if (!listingsCurrent()) {
						await modelRegistry.waitForSavedModelListings(...providers, rebound.provider);
						selectionInterrupted = true;
						continue admission;
					}
					if (!verified || !modelRegistry.find(rebound.provider, rebound.id, credentialSessionId)) {
						selectionInterrupted = true;
						continue admission;
					}
				} else if (sharedRestore) {
					await modelRegistry.waitForSavedModelCommit();
				}
				// A skipped earlier candidate may have returned during prompt construction or verification.
				if (chainCurrent && !chainCurrent()) {
					if (savedModelProviderMutationAllowed) await modelRegistry.waitForSavedModelListings(...providers);
					selectionInterrupted = true;
					continue;
				}
				if (commitSinceSelection()) continue;
				initialToolNames = reboundToolNames;
				systemPrompt = reboundPrompt;
				restoredSavedSelector = reboundSelector;
				model = rebound;
				modelSelectedApi = rebound.api;
				thinkingLevel = resolveThinkingLevelForModel(model, thinkingLevel);
				selectionInterrupted = false;
				// Shared rebinds already passed the final commit wait; don't reopen an await gap.
				break admission;
			}
			if (!sharedRestore) break;
			const generation = modelRegistry.savedModelCommitGeneration;
			const commitPending = savedModelCommitPending();
			await modelRegistry.waitForSavedModelCommit();
			if (savedModelCommitPending()) continue;
			const settledGeneration = modelRegistry.savedModelCommitGeneration;
			if (model && (commitPending || settledGeneration !== generation || commitSinceSelection())) {
				selectionInterrupted = true;
				continue;
			}
			if (settledGeneration !== generation) continue;
			// Ordinary listings do not move the commit generation. Never admit a stale
			// saved selection or its provisional fallback after asynchronous startup.
			if (model && (savedListingsCurrent?.() === false || fallbackListingsCurrent?.(model.provider) === false)) {
				throw new Error("Model listings changed during saved model startup. Retry the session restore.");
			}
			break;
		}
		// Another process can replace models.yml without advancing this registry's
		// queue. It may even finish publication before our final listing wait.
		const assertFallbackConfigCurrent = (): void => {
			if (!restoreConfig || !crossProviderFallback || !model || modelFromSavedChain) return;
			if (
				markerUnresolved() ||
				(!markerWasPending && providerReloadPending(restoreConfig)) ||
				providerConfigGeneration(restoreConfig) !== restoreFileGeneration ||
				savedModelCommitChanged() ||
				savedModelCommitPending() ||
				savedListingsCurrent?.() === false ||
				fallbackListingsCurrent?.(model.provider) === false
			) {
				throw new Error("Saved model provider configuration changed during startup. Retry the session restore.");
			}
		};
		if (restoreConfig && crossProviderFallback && model && !modelFromSavedChain && !deferredUnrelatedFallback) {
			// Do not wait on a setup writer that may itself need the registry.
			// Recheck after the async lock release as well as under the writer lock.
			try {
				await withFileLock(
					path.resolve(restoreConfig),
					async () => {
						if (!modelRegistry.isModelsConfigUnchanged(modelRegistry.getLoadedModelsConfigMtime())) {
							throw new Error(
								"Saved model provider configuration changed during startup. Retry the session restore.",
							);
						}
						assertFallbackConfigCurrent();
					},
					{ retries: 1 },
				);
			} catch (error) {
				if (error instanceof FileLockAcquireError) {
					throw ModelSettingsLockedError.fromFileLockError(error);
				}
				throw error;
			}
			assertFallbackConfigCurrent();
		}
		if (deferredUnrelatedFallback && model && !modelFromSavedChain) {
			const rejectedSelector = defaultModelEntries[0];
			const headLabel = rejectedSelector ? sanitizeSavedSelectorLabel(rejectedSelector) : "saved model";
			throw new Error(`Model ${headLabel} is no longer available after its provider configuration changed.`);
		}
		if (model && modelSelectedApi !== undefined && model.api !== modelSelectedApi) {
			const failedModelLabel = sanitizeDisplayLine(`${model.provider}/${model.id}`);
			throw new Error(`Model ${failedModelLabel} is no longer available after its provider configuration changed.`);
		}

		const appendOnlyContext =
			model && resolveAppendOnlyMode(settings.get("provider.appendOnlyContext"), model.provider)
				? createAppendOnlyContextManager(model.provider)
				: undefined;
		if (appendOnlyContext && options.forkContextSeed && !hasExistingSession) {
			if (options.forkContextSeed.appendOnlyPrefixSnapshot) {
				(
					appendOnlyContext.prefix as typeof appendOnlyContext.prefix & {
						importSnapshot(
							snapshot: NonNullable<ForkContextSeed["appendOnlyPrefixSnapshot"]>,
							options: { intentTracing: boolean },
						): void;
					}
				).importSnapshot(options.forkContextSeed.appendOnlyPrefixSnapshot, {
					intentTracing: intentTracingEnabled && supportsIntentField(model) && !isIntentFieldDisabled(),
				});
			}
			(
				appendOnlyContext as AppendOnlyContextManager & {
					seedNormalizedMessages(messages: readonly Message[]): void;
				}
			).seedNormalizedMessages(options.forkContextSeed.messages);
		}

		const resolvedCredentialScopes = new Map<string, string | undefined>();
		const resolveAgentApiKey = async (provider: string, signal?: AbortSignal): Promise<ResolvedApiKey> => {
			const liveModel = resolveLiveSessionApiKeyModel(sessionAgent?.state.model, model, provider);
			const hasExplicitScopePolicy =
				modelRegistry.authStorage.hasSessionCredentialSelector(provider, credentialSessionId) ||
				modelRegistry.authStorage.hasSessionCredentialAuto(provider, credentialSessionId);
			const resolveOnce = async () => {
				modelRegistry.synchronizeProviderCredential(provider);
				const snapshot = captureProviderSendCredentialSnapshot(modelRegistry, { provider });
				const resolution = await lookupSessionApiKey(
					modelRegistry,
					provider,
					credentialSessionId,
					liveModel,
					!hasExplicitScopePolicy,
					signal,
				);
				const current = captureProviderSendCredentialSnapshot(modelRegistry, { provider });
				return { resolution, generation: snapshot.generation, stable: current.generation === snapshot.generation };
			};
			let resolved = await resolveOnce();
			if (!resolved.stable) resolved = await resolveOnce();
			resolvedCredentialScopes.set(provider, resolved.resolution.credentialSessionId);
			return {
				apiKey: resolved.resolution.apiKey,
				credentialGeneration: resolved.generation,
				...(resolved.resolution.credentialRowId === undefined
					? {}
					: { credentialId: resolved.resolution.credentialRowId }),
			};
		};
		const resolvedCredentialType = (provider: string): "api_key" | "oauth" | undefined => {
			const scope = resolvedCredentialScopes.has(provider)
				? resolvedCredentialScopes.get(provider)
				: credentialSessionId;
			return modelRegistry.authStorage.getEffectiveCredentialType(provider, scope, {
				owner: modelRegistry.getAuthStorageOwner(),
			});
		};

		agent = new Agent({
			initialState: {
				systemPrompt,
				model,
				thinkingLevel: toReasoningEffort(thinkingLevel),
				tools: buildInitialTools(),
				...(options.forkContextSeed && !hasExistingSession
					? { messages: options.forkContextSeed.agentMessages }
					: {}),
			},
			disableReasoning: thinkingLevel === ThinkingLevel.Off,
			convertToLlm: convertToLlmFinal,
			onPayload,
			onResponse,
			sessionId: logicalSessionId,
			providerSessionId,
			transformContext,
			steeringMode: settings.get("steeringMode") ?? "one-at-a-time",
			followUpMode: settings.get("followUpMode") ?? "one-at-a-time",
			toolInterruptPolicy: settings.get("toolInterruptPolicy") ?? "abort_tools",
			thinkingBudgets: settings.getGroup("thinkingBudgets"),
			temperature: settings.get("temperature") >= 0 ? settings.get("temperature") : undefined,
			topP: settings.get("topP") >= 0 ? settings.get("topP") : undefined,
			topK: settings.get("topK") >= 0 ? settings.get("topK") : undefined,
			minP: settings.get("minP") >= 0 ? settings.get("minP") : undefined,
			presencePenalty: settings.get("presencePenalty") >= 0 ? settings.get("presencePenalty") : undefined,
			repetitionPenalty: settings.get("repetitionPenalty") >= 0 ? settings.get("repetitionPenalty") : undefined,
			serviceTier: initialServiceTier,
			hideThinkingSummary: settings.get("hideThinkingBlock"),
			maxRetryDelayMs: retrySettings.maxDelayMs,
			requestMaxRetries: retrySettings.requestMaxRetries,
			streamMaxRetries: retrySettings.streamMaxRetries,
			streamFirstEventTimeoutMs: settings.has("retry.streamFirstEventTimeoutMs")
				? retrySettings.streamFirstEventTimeoutMs
				: undefined,
			kimiApiFormat: settings.get("providers.kimiApiFormat") ?? "anthropic",
			shouldPause: options.shouldPause,
			preferWebsockets: preferOpenAICodexWebsockets,
			getToolContext: tc => toolContextStore.getContext(tc),
			getApiKey: provider => {
				// AgentLoop asks by provider, but the active model carries the
				// model-scoped credential selector. Read it at call time so model
				// changes are honored after /new, fork, resume, or branch switches.
				return resolveAgentApiKey(provider);
			},
			getAuthCredentialType: resolvedCredentialType,
			streamFn: async (streamModel, context, streamOptions) => {
				const requestStartedAt = performance.now();
				let stream: Awaited<ReturnType<typeof streamSimple>>;
				// Detach the shared model before any deferred work. A registry lookup renders
				// its generated `Authorization` into the model object it resolves against, so a
				// concurrent lookup on this session's model must not rewrite the header of a
				// request that already resolved its own credential. Models without a generated
				// header are dispatched as-is: cloning them would strip the prototype and
				// identity that stateful handles (MockModel) and custom stream functions rely on.
				// Catalog trust is preserved across the detach so first-party adapters keep their
				// safety-stop authority; an untrusted model stays on the plain clone.
				const detachRequestModel = (source: Model<Api>, apiKey: string | undefined): Model<Api> => {
					if (!modelRegistry.rendersAuthHeader(source)) return source;
					const clone = { ...source, headers: modelRegistry.getRequestHeaders(source, apiKey) };
					return registerFinalizedModelClone(source, clone) ?? clone;
				};
				const requestModel = detachRequestModel(streamModel, streamOptions?.apiKey);
				const startProviderStream = (providerOptions: SimpleStreamOptions) => {
					// An observer or gateway can supply the key actually dispatched, so the final
					// provider-local model materializes its headers from that key. `streamSimple`'s
					// internal 401 retry reuses this exact object, which is what lets `onAuthError`
					// refresh its headers in place before handing back the replacement credential.
					const providerModel = detachRequestModel(requestModel, providerOptions.apiKey);
					const scopedOptions = withAcpWorkspace(
						providerModel,
						providerOptions,
						session?.sessionManager ?? sessionManager,
					);
					const antigravityAcpOptions =
						providerModel.api === "antigravity-acp"
							? (() => {
									const existingContextUpdate = providerOptions.antigravityAcp?.onContextWindowUpdate;
									return {
										antigravityAcp: {
											...scopedOptions.antigravityAcp,
											onContextWindowUpdate: (contextWindow: number, modelId: string) => {
												if (
													streamModel.api === "antigravity-acp" &&
													streamModel.id === modelId &&
													modelRegistry.hasContextWindowOverride?.(streamModel) !== true
												) {
													if (
														!Object.isFrozen(streamModel) &&
														streamModel.contextWindow !== contextWindow
													) {
														streamModel.contextWindow = contextWindow;
													}
													if (
														providerModel !== streamModel &&
														!Object.isFrozen(providerModel) &&
														providerModel.contextWindow !== contextWindow
													) {
														providerModel.contextWindow = contextWindow;
													}
												}
												existingContextUpdate?.(contextWindow, modelId);
											},
										},
									};
								})()
							: {};
					const credentialScope = resolvedCredentialScopes.has(streamModel.provider)
						? resolvedCredentialScopes.get(streamModel.provider)
						: credentialSessionId;
					const credentialSnapshot: ProviderSendCredentialSnapshot = {
						...(providerOptions.credentialGeneration === undefined
							? {}
							: { generation: providerOptions.credentialGeneration }),
					};
					const freshness = createProviderSendFreshness(
						modelRegistry,
						streamModel,
						credentialScope,
						credentialSnapshot,
						providerOptions.signal ?? streamOptions?.signal,
					);
					const onProviderDispatch = composeProviderDispatchCallbacks(
						providerOptions.onProviderDispatch,
						freshness,
					);
					return streamSimple(providerModel, context, {
						...scopedOptions,
						...antigravityAcpOptions,
						...(onProviderDispatch ? { onProviderDispatch } : {}),
						onAuthError: async (provider, oldKey, error) => {
							const resolvedScope = resolvedCredentialScopes.has(provider)
								? resolvedCredentialScopes.get(provider)
								: credentialSessionId;
							await modelRegistry.authStorage.invalidateCredentialMatching(provider, oldKey, {
								signal: streamOptions?.signal,
								sessionId: resolvedScope,
								owner: modelRegistry.getAuthStorageOwner(),
							});
							logger.debug("Retrying provider request after credential invalidation", {
								provider,
								error: error instanceof Error ? error.message : String(error),
							});
							const resolveReplacement = () => resolveAgentApiKey(provider, streamOptions?.signal);
							const replacement = session
								? await session.resolveRequestOAuthCredential(provider, resolveReplacement)
								: await resolveReplacement();
							if (
								!isStableSessionApiKeyCredentialType(
									streamOptions?.authCredentialType,
									resolvedCredentialType(provider),
								)
							) {
								return undefined;
							}
							// The replacement credential is the one the retried dispatch will send; refresh
							// the freshness capture so its own deliberate rotation passes this attempt.
							if (replacement.credentialGeneration !== undefined) {
								credentialSnapshot.generation = replacement.credentialGeneration;
							}
							// The retry re-dispatches this same model object, so its generated header must
							// follow the replacement row. streamSimple permits one auth replacement on
							// this object; an outer backoff re-enters streamFn with fresh request models.
							// A model that was not detached is the shared session model; never mutate it.
							if (providerModel !== streamModel) {
								providerModel.headers = modelRegistry.getRequestHeaders(providerModel, replacement.apiKey);
							}
							return replacement;
						},
					});
				};
				try {
					// The session captures the exact dispatched request and the terminal result so /btw can
					// extend the main provider prefix; the returned stream is the provider's own stream.
					stream = session
						? await session.observeMainProviderStream(requestModel, context, streamOptions, startProviderStream)
						: await startProviderStream(streamOptions ?? {});
				} catch (error) {
					const prewarm = await runtimeServices.networkPrewarm.get("first-request");
					prewarm.recordFirstRequestLatency(performance.now() - requestStartedAt);
					throw error;
				}
				const prewarm = await runtimeServices.networkPrewarm.get("first-request");
				if (prewarm.enabled) return stream;
				let recorded = false;
				const recordLatency = (): void => {
					if (recorded) return;
					recorded = true;
					prewarm.recordFirstRequestLatency(performance.now() - requestStartedAt);
				};
				const originalPush = stream.push.bind(stream);
				stream.push = event => {
					recordLatency();
					originalPush(event);
				};
				const originalFail = stream.fail.bind(stream);
				stream.fail = error => {
					recordLatency();
					originalFail(error);
				};
				const originalEnd = stream.end.bind(stream);
				stream.end = result => {
					recordLatency();
					originalEnd(result);
				};
				return stream;
			},
			cursorExecHandlers,
			cursorOnToolResult: message =>
				settings.get("images.blockImages") === true ? stripBlockedToolResultMedia(message) : message,
			transformToolCallArguments: (args, _toolName) => {
				let result = args;
				const maxTimeout = settings.get("tools.maxTimeout");
				if (maxTimeout > 0 && typeof result.timeout === "number") {
					result = { ...result, timeout: Math.min(result.timeout, maxTimeout) };
				}
				if (obfuscator?.hasSecrets()) {
					result = obfuscator.deobfuscateObject(result);
				}
				return result;
			},
			onToolChoiceIncapability: event => {
				const droppedLabel = session?.toolChoiceQueue.degradeInFlight(event.reason);
				logger.debug("Dropped in-flight tool choice after runtime incapability", {
					droppedLabel,
					api: event.api,
					provider: event.provider,
					model: event.model,
					requestedLevel: event.requestedLevel,
					resolvedLevel: event.resolvedLevel,
					reason: event.reason,
					registryKey: event.registryKey,
				});
			},
			intentTracing: intentTracingEnabled,
			getToolChoice: () => session?.nextToolChoice(),
			telemetry: options.telemetry,
			appendOnlyContext,
		});
		sessionAgent = agent;

		cursorEventEmitter = event => agent.emitExternalEvent(event);

		// Restore messages if session has existing data
		if (hasExistingSession) {
			agent.replaceMessages(reconcileTrailingToolCalls(existingSession.messages));
		} else {
			// Save initial model, thinking level, and service tier for new sessions so they can be restored on resume.
			if (model) {
				const substitution = options.modelSubstitution;
				sessionManager.appendModelChange(
					`${model.provider}/${model.id}`,
					undefined,
					substitution
						? {
								previousModel: `${substitution.requestedModel.provider}/${substitution.requestedModel.id}`,
								reason: substitution.reason,
								thinkingLevel: thinkingLevel ?? null,
							}
						: undefined,
				);
			}
			sessionManager.appendThinkingLevelChange(options.thinkingLevel ?? ThinkingLevel.Inherit);
			if (initialServiceTier) {
				sessionManager.appendServiceTierChange(initialServiceTier);
			}
		}

		const deferredMcpTurnReady =
			deferredExactMcpConfig || deferredConventionalMcp ? Promise.withResolvers<void>() : undefined;
		if (deferredMcpTurnReady) void deferredMcpTurnReady.promise.catch(() => {});

		const listDeclaredSessionMcpServers = async (): Promise<SessionMcpDeclaredServer[]> => {
			const currentSessionManager = session?.sessionManager ?? sessionManager;
			const currentConfinedMcp = currentSessionManager.isFilesystemConfined();
			const projectMcp = resolveNativeProjectMcpAutoload(settings, currentConfinedMcp, requireProjectMcpOptIn);
			const loaded = await loadAllMCPConfigs(currentSessionManager.getCwd(), {
				agentDir,
				enableProjectConfig: projectMcp.enableProjectConfig,
				excludeProjectScope: projectMcp.excludeProjectScope,
				autoloadOnly: false,
				includeDisabled: true,
				nativeOnly: true,
				settings,
				confined: currentConfinedMcp,
			});
			// omitUnapprovedProjectStdio deletes the source entry too; keep a copy so
			// an unapproved server can still be reported as disabled.
			const sourcesBefore = { ...loaded.sources };
			const before = Object.keys(loaded.configs);
			omitUnapprovedProjectStdio(loaded.configs, loaded.sources, projectMcp.allowProjectStdio);
			const servers: SessionMcpDeclaredServer[] = Object.entries(loaded.configs).map(([name, config]) => ({
				name,
				scope: loaded.sources[name]?.level === "project" ? "project" : "global",
				autoload: config.autoload !== false,
				config,
				source: loaded.sources[name],
			}));
			for (const name of before) {
				const source = sourcesBefore[name];
				if (!loaded.configs[name] && source) {
					servers.push({ name, scope: "project", autoload: false, disabled: "project-stdio-unapproved", source });
				}
			}
			for (const [name, disabled] of Object.entries(loaded.disabled ?? {})) {
				servers.push({
					name,
					scope: disabled.source.level === "project" ? "project" : "global",
					autoload: disabled.autoload,
					disabled: disabled.reason,
					source: disabled.source,
				});
			}
			return servers;
		};
		const restoreSessionMcpAutoload = (names: readonly string[]): Promise<void> => {
			if (names.length === 0) return Promise.resolve();
			if (sessionMcpRestoreFlight)
				return Promise.reject(new Error("Session MCP restoration is already in progress"));
			const manager = mcpManager;
			if (!manager) return Promise.reject(new Error("Session MCP restoration has no owning manager"));
			const generation = sessionMcpLedgerGeneration;
			const ownerSessionManager = session.sessionManager;
			const ownerSessionId = ownerSessionManager.getSessionId();
			const ownerCwd = ownerSessionManager.getCwd();
			const isCurrent = (): boolean =>
				!session.isDisposed &&
				!sessionMcpRestoreCancelled &&
				generation === sessionMcpLedgerGeneration &&
				mcpManager === manager &&
				session.sessionManager === ownerSessionManager &&
				ownerSessionManager.getSessionId() === ownerSessionId &&
				ownerSessionManager.getCwd() === ownerCwd;
			const flight = (async (): Promise<boolean> => {
				const declared = await listDeclaredSessionMcpServers();
				if (!isCurrent()) return false;
				const failures: unknown[] = [];
				const finish = (restored: boolean): boolean => {
					// Later invalidation must not erase genuine connection or cleanup failures.
					if (failures.length > 0) throw new AggregateError(failures, "Failed to restore session MCP autoload");
					return restored;
				};
				// The connector reserves the manager's control ticket: restore each name in order.
				for (const name of names) {
					if (!isCurrent()) return finish(false);
					const server = declared.find(item => item.name === name && !item.disabled && item.autoload);
					if (!server?.config || !server.source) continue;
					try {
						await manager.connectSessionServer(name, server.config, server.source);
					} catch (error) {
						failures.push(error);
						if (!isCurrent()) return finish(false);
						logger.warn("Failed to restore session MCP server", {
							serverName: name,
							error: safeErrorForLog(error),
						});
						sessionMcpFailures.add(name);
					}
					if (!isCurrent()) return finish(false);
				}
				// Each connect queued a tool publication; the successor's first turn must
				// not see a partially restored catalog.
				await settleOwnedMcpToolSync();
				return finish(true);
			})();
			const owner = { manager, completion: flight };
			sessionMcpRestoreFlight = owner;
			void flight
				.finally(() => {
					if (sessionMcpRestoreFlight === owner) sessionMcpRestoreFlight = undefined;
				})
				.catch(() => {});
			return flight.then(restored => {
				if (!restored) throw new Error("Session MCP restoration ownership changed before completion");
			});
		};
		const disposeSessionMcpRestoration = (): Promise<void> => {
			if (sessionMcpRestoreDisposal) return sessionMcpRestoreDisposal;
			sessionMcpRestoreCancelled = true;
			sessionMcpLedgerGeneration += 1;
			const restore = sessionMcpRestoreFlight;
			const disposal = restore
				? Promise.allSettled([restore.manager.disconnectAll(), restore.completion]).then(results => {
						const failures = results.filter(result => result.status === "rejected").map(result => result.reason);
						if (failures.length > 0) throw new AggregateError(failures, "Session MCP restoration cleanup failed");
					})
				: Promise.resolve();
			sessionMcpRestoreDisposal = disposal;
			void disposal.catch(() => {});
			return disposal;
		};
		const sessionMcpControlPort: SessionMcpControlPort | undefined = sessionMcpGrant
			? {
					listDeclaredServers: listDeclaredSessionMcpServers,
					getGeneration: () => sessionMcpLedgerGeneration,
					isSettled: () => sessionMcpStartupSettled && sessionMcpRestoreFlight === undefined,
					getFailedServers: () => sessionMcpFailures,
					markFailed: name => sessionMcpFailures.add(name),
					clearFailed: name => sessionMcpFailures.delete(name),
					restoreAutoload: restoreSessionMcpAutoload,
					disposeRestoration: disposeSessionMcpRestoration,
				}
			: undefined;

		session = new AgentSession({
			inheritedContext: options.inheritedContext,
			agent,
			thinkingLevel,
			sessionManager,
			confineNetworkMode: sessionManager.isFilesystemConfined() ? (options.confineNetwork ?? "none") : undefined,
			settings,
			trustedPromptOnly,
			requiredMaintenanceModel: options.requiredMaintenanceModel,
			// The session's REQUESTED agent directory when the caller explicitly
			// supplied it, independent of the reused global Settings singleton
			// (which may belong to an earlier session). When the option is
			// absent, the injected settings instance's own profile wins via the
			// AgentSession fallback - never the process default.
			agentDir: options.agentDir,
			memoryBackend: runtimeServices.memoryBackend,
			notificationSessionController,
			evalKernelOwnerId,
			// Defined only for top-level sessions (creation is gated above).
			// AgentSession uses this to decide whether it may dispose the global
			// AsyncJobManager on teardown; subagents inherit the parent's and
			// **MUST NOT** tear it down.
			ownedAsyncJobManager: asyncJobManager,
			disposeAsyncJobManager: !options.parentTaskPrefix,
			// Only an MCP manager owned by this session is torn down on dispose;
			// subagents and callers that merely observe a manager must not (see
			// AgentSession.dispose).
			ownedMcpManager: ownsMcpManager ? mcpManager : undefined,
			sessionMcpControls: sessionMcpControlPort,
			startupTurnBarrier: deferredMcpTurnReady?.promise,
			scopedModels: options.scopedModels,
			promptTemplates,
			slashCommands,
			extensionRunner,
			releaseExtensionResources,
			customCommands: customCommandsResult.commands,
			skills,
			skillWarnings,
			reloadSkills:
				!trustedPromptOnly && options.skills === undefined
					? async reloadCwd => {
							if (!settings.get("skills.enabled")) {
								return { skills: getEmbeddedDefaultGjcSkills(), warnings: [] };
							} else {
								const reloaded = await loadSkills({
									...settings.getGroup("skills"),
									...confinedSkillScope(sessionManager),
									agentDir,
									profileAuthority,
									cwd: reloadCwd,
									disabledExtensions: settings.get("disabledExtensions"),
									allowExternalUserSkillSymlinks: resolveGlobalUserSkillLinkTrust({
										trustUserSkills: settings.getGlobal("skills.trustUserSkills"),
										enablePiUser: settings.getGlobal("skills.enablePiUser"),
									}),
								});
								return { skills: withEmbeddedDefaultGjcSkills(reloaded.skills), warnings: reloaded.warnings };
							}
						}
					: undefined,
			onSkillsReloaded: (reloadedSkills, reloadedWarnings) => {
				skills = reloadedSkills;
				skillWarnings = reloadedWarnings;
				if (!options.parentTaskPrefix) setActiveSkills(reloadedSkills);
			},
			skillsSettings: settings.getGroup("skills"),
			modelRegistry,
			deferredModelProviders,
			providerDiscoveryDeferred: !savedModelProviderMutationAllowed && !options.embeddedModelSelectors,
			taskDepth,
			taskPool,
			workflowGatePublication: isCanonicalSubSession ? "local" : "endpoint",
			toolRegistry,
			onToolNamesChanged: toolNames => toolContextStore.setToolNames(toolNames),
			builtinToolIdentities,
			workflowGateToolSession: toolSession,
			transformContext,
			onPayload,
			onResponse,
			convertToLlm: convertToLlmFinal,
			rebuildSystemPrompt,
			getMcpServerInstructions:
				explicitMcpConfigPath === undefined ? () => mcpManager?.getServerInstructions() : undefined,
			resolveMcpServerIdentity: serverName => mcpManager?.getServerImplementationIdentity(serverName),
			workspaceTree:
				options.workspaceTree ??
				(workspaceTreeMode === "eager" || noWorkspaceScan ? resolvedWorkspaceTree : undefined),
			skipIgnoreFiles: options.skipIgnoreFiles,
			workspaceTreeService: options.workspaceTree || noWorkspaceScan ? undefined : runtimeServices.workspaceTree,
			networkPrewarmService: runtimeServices.networkPrewarm,
			onWorkspaceTreeReady: async tree => {
				workspaceTreePromise = Promise.resolve(tree);
				await session?.refreshBaseSystemPrompt();
			},
			reloadSshTool,
			invalidateTaskForMove: taskFacade ? cwd => taskFacade.invalidateForSessionMove(cwd) : undefined,
			requestedToolNames: requestedToolNameSet,
			strictToolAllowlist: options.strictToolAllowlist,
			explicitEmptyToolSelection: hasExplicitEmptyToolSelection,
			discoverableToolAllowedNames: options.discoverableToolAllowedNames,
			mcpDiscoveryEnabled,
			discoveryMode: effectiveDiscoveryMode,
			initialSelectedMCPToolNames,
			// Both deferral shapes register their tools only in the deferred starter,
			// so the registry is empty at construction and persisted selections must be
			// preserved verbatim until the starter publishes the real catalog.
			preserveUnavailableInitialMCPToolSelection:
				deferredExactMcpConfig !== undefined || deferredConventionalMcp !== undefined,
			initialMCPToolSelectionIsExplicit: hasExplicitMCPToolSelection,
			initialDiscoveredBuiltinToolSelectionIsExplicit: hasExplicitDiscoveredBuiltinToolSelection,
			initialSelectedDiscoveredBuiltinToolNames,
			initialBaselineDiscoveredBuiltinToolNames,
			defaultSelectedMCPToolNames,
			defaultSelectedConventionalMCPToolNames: deferConventionalMcpAutoload ? [] : conventionalMcpToolNames,
			mandatoryMCPToolNames: pluginMcpToolNames,
			persistInitialMCPToolSelection: !hasExistingSession && hasExplicitMCPToolSelection,
			persistInitialDiscoveredBuiltinToolSelection: !hasExistingSession && hasExplicitDiscoveredBuiltinToolSelection,
			initialPersistedMCPToolNames: selectableExplicitMCPToolNames,
			initialPersistedDiscoveredBuiltinToolNames: explicitlyRequestedDiscoveredBuiltinToolNames,
			defaultSelectedMCPServerNames: settings.get("mcp.discoveryDefaultServers") ?? [],
			ttsrManager,
			// A sub-session answers its parent agent, not the user.
			responseLanguageReminders: !isCanonicalSubSession,
			obfuscator,
			agentId: resolvedAgentId,
			agentRegistry,
			asyncJobProviderSessionId: options.providerSessionId,
			providerSessionId: options.providerSessionId,
			credentialSessionId,
			credentialStoreIdentity: activeCredentialStoreIdentity,
			providerCacheSessionId: providerSessionId,
			forkContextSeed: options.forkContextSeed,
			providerSessionState: options.providerSessionState,
		});
		// A constructed session owns resources even if a later startup check fails.
		hasSession = true;
		// Register terminal cleanup before any startup check can throw so a rejected
		// construction still unregisters the agent, retires owned jobs, and closes owned
		// settings/auth storage once registered tool cleanup has settled.
		{
			let cleanupPromise: Promise<void> | undefined;
			const finishCleanup = async (): Promise<void> => {
				if (cleanupPromise) return cleanupPromise;
				const cleanup = (async () => {
					const failures: unknown[] = [];
					try {
						registration.unregister();
						releaseCredentialDisabledSubscription();
						releaseLocalProtocolOverride();
					} catch (error) {
						failures.push(error);
					} finally {
						try {
							if (!options.parentTaskPrefix) {
								retireOwnedRegistrationsForEndpoint(
									AsyncJobManager.endpointIdOf(asyncJobManager) ?? asyncJobEndpointId,
								);
								AsyncJobManager.unregisterManager(asyncJobManager);
							}
						} catch (error) {
							failures.push(error);
						}
					}
					if (failures.length > 0) throw new AggregateError(failures, "SDK disposal cleanup failed.");
				})();
				cleanupPromise = cleanup;
				void cleanup.catch(() => {});
				return cleanup;
			};
			let ownedResourceCleanupPromise: Promise<void> | undefined;
			const finishOwnedResourceCleanup = async (): Promise<void> => {
				if (ownedResourceCleanupPromise) return ownedResourceCleanupPromise;
				const cleanup = (async () => {
					const failures: unknown[] = [];
					try {
						await closeOwnedAuthStorage();
					} catch (error) {
						failures.push(error);
					}
					try {
						await closeOwnedSettings();
					} catch (error) {
						failures.push(error);
					}
					if (failures.length > 0) throw new AggregateError(failures, "SDK disposal cleanup failed.");
				})();
				ownedResourceCleanupPromise = cleanup;
				void cleanup.catch(() => {});
				return cleanup;
			};
			session.registerToolSessionCleanup(finishCleanup);
			// Owned auth storage/settings close only after every registered tool cleanup settles.
			session[postToolSessionCleanupCapability](finishOwnedResourceCleanup);
		}
		// Empty-config grants can acquire session servers later, without a deferred starter.
		// Their restores still belong to teardown, and must never disconnect a successor.
		if (sessionMcpGrant) {
			session.registerToolSessionCleanup(disposeSessionMcpRestoration);
		}
		// Defer profile activation until explicit model pin validation occurs (#5919).
		if (!options.deferModelProfileActivation) {
			const canRestorePersistedProfile =
				!interruptedMaterialization &&
				!hasExplicitModel &&
				(!acceptedInheritedProfileName || acceptedInheritedProfileName === acceptedPersistedProfileName);
			const restored = canRestorePersistedProfile && (await session.restorePersistedSessionModelProfile()).restored;
			const persistedGlobalOnlyWithoutDefault =
				existingSession.sessionModelProfileState !== undefined &&
				existingSession.sessionModelProfileState.sessionScoped !== true &&
				settings.get("modelProfile.default") === undefined;
			if (
				!restored &&
				startupActiveModelProfile &&
				!(!acceptedInheritedProfileName && persistedGlobalOnlyWithoutDefault)
			)
				session.setActiveModelProfile(startupActiveModelProfile);
		}
		// Materialization committed the new default chain before the interrupted session append.
		// Make that chain effective for the first turn; read-only snapshots keep it in memory only.
		if (interruptedMaterialization && !hasExplicitModel && model && !recoveredSessionDefault) {
			const recovered = recoveredMaterializationDefaultChain;
			if (recovered && recovered.entries.length > 0) {
				const recoveredModel = model;
				const targetSessionId = sessionManager.getSessionId();
				let recoveryValidated = false;
				let recoveryFailure = "unavailable";
				await withMaterializationEvidence(settings, (durableSnapshot, enabledPatterns, disabledProviders) => {
					if (sessionManager.getSessionId() !== targetSessionId) return;
					// Startup awaits can outlive a newer durable default write, chain append,
					// or enabledModels narrowing. Re-read the receipt, persisted target chain,
					// and current durable enabledModels policy before publishing.
					const currentDefaultEntries = normalizeModelSelectorValue(settings.getModelRole("default"));
					const recoveryStillCurrent =
						currentDefaultEntries.length === recovered.entries.length &&
						currentDefaultEntries.every((entry, index) => entry === recovered.entries[index]) &&
						isCurrentInterruptedModelProfileMaterialization({
							durableSnapshot,
							settings,
							sessionId: sessionManager.getSessionId(),
							transcriptIdentity: modelProfileMaterializationTranscriptIdentity(sessionManager.getSessionFile()),
							legacyTranscriptIdentity: sessionManager.getModelProfileMaterializationTranscriptIdentity(),
							persistedChain: session.getConfiguredModelChainState("default"),
							persistedChainEntryId: session.sessionManager.getModelProfileMaterializationKey(),
							currentDefaultEntries,
						});
					if (!recoveryStillCurrent) {
						recoveryFailure = "stale";
						return;
					}
					if (disabledProviders.includes(recoveredModel.provider)) {
						throw new Error(
							"Recovered session model is prohibited by the durable disabledProviders policy before session publication.",
						);
					}
					if (
						!isModelAllowedByEnabledPatternsSync(
							recoveredModel,
							enabledPatterns,
							modelRegistry,
							modelMatchPreferences,
							credentialSessionId,
						)
					) {
						recoveryFailure = "policy";
						return;
					}
					if (sessionManager.isReadOnlySnapshot()) {
						session.installRecoveredDefaultFallbackChain(
							recovered.entries,
							undefined,
							recovered.activeIndex,
							recovered.skips,
							{
								emitResolutionEvent: false,
							},
						);
					} else {
						session.setConfiguredModelChain("default", recovered.entries, "modelRoles");
					}
					recoveryValidated = true;
				});
				// Do not expose the receipt-derived model installed in Agent.initialState
				// unless final evidence validation succeeded under the durable lock.
				if (!recoveryValidated) {
					if (recoveryFailure === "policy") {
						throw new Error(
							"Recovered session model is no longer allowed by the durable enabledModels policy before session publication.",
						);
					}
					if (recoveryFailure === "stale") {
						throw new Error(
							"Recovered session model evidence was invalidated by a newer durable default write before session publication.",
						);
					}
					throw new Error("Recovered session model evidence could not be validated before session publication.");
				}
			}
		}
		// Only a successful saved-chain restore owns the startup model. An explicit model,
		// useCurrentDefault, or a rejected selector must not inherit the transcript marker.
		const restoredPreservedDefault =
			persistedDefaultChain?.preserveGlobalProfile === true &&
			!interruptedMaterialization &&
			restoredSavedSelector !== undefined;
		if (needsModelSelection || retainedRecoveryBindingsAfterLateRestore || restoredPreservedDefault) {
			session.markStartupRecoveryBindingsRequired();
		}
		if (recoveredSessionDefault)
			session.installRecoveredDefaultFallbackChain(
				recoveredSessionDefault.entries,
				recoveredSessionDefault.profileName,
				recoveredSessionDefault.activeIndex,
				recoveredSessionDefault.skips,
			);
		recordCwdPluginToolEntries();
		session.configWarnings.push(...contextFileWarnings);
		// Determined once, here, where settings are already available. Keep the
		// durable warning for interactive and print consumers; ACP delivery is
		// carried by the host replay ring through the internal runtime seam above.
		if (autoroutingInactive) session.configWarnings.push(AUTOROUTING_INACTIVE_WARNING);
		if (options.inheritedContext) {
			const inheritedGate = options.inheritedContext;
			inheritedGate.onInstall((context, runtimeAuth) => {
				if (runtimeAuth) {
					authStorage.allowInheritedRuntimeAuth(runtimeAuth.provider, runtimeAuth.kind);
					if (runtimeAuth.kind === "api_key") {
						authStorage.setRuntimeApiKey(runtimeAuth.provider, runtimeAuth.apiKey);
					} else if (runtimeAuth.kind === "credential_selector") {
						authStorage.setSessionCredentialSelector(
							session.credentialSessionId,
							runtimeAuth.provider,
							runtimeAuth.selector as AuthCredentialSelector,
						);
					} else {
						authStorage.setRuntimePreferredCredentialSelector(
							runtimeAuth.provider,
							runtimeAuth.selector as AuthCredentialSelector,
						);
					}
				}
				if (context.clientOnlyCapabilities?.length) {
					session.configWarnings.push(
						`Parent client-only capabilities are not delegated to hosted children: ${context.clientOnlyCapabilities.join(", ")}.`,
					);
				}
			});
		}
		if (parentCapabilityGrant && asyncJobManager && !parentHostStopped) {
			const jobs = { manager: asyncJobManager, ownerId: resolvedAgentId };
			const bindSubsessions = (grant: ParentCapabilityGrant, sessionCwd: string): (() => Promise<void>) =>
				bindSessionSubsessions(session, {
					agentDir,
					cwd: sessionCwd,
					sessionManager,
					allowPersistedChildren,
					grant,
					jobs,
					renewGrant: async () => {
						if (
							!subsessionsActive ||
							parentHostStopped ||
							!hasSession ||
							session.isDisposed ||
							sessionManager.getSessionId() !== parentSessionId
						)
							return undefined;
						try {
							const nextGrant = await createParentGrant(sessionCwd);
							if (
								!subsessionsActive ||
								parentHostStopped ||
								!hasSession ||
								session.isDisposed ||
								sessionManager.getSessionId() !== parentSessionId
							) {
								nextGrant.revoke();
								return undefined;
							}
							return nextGrant;
						} catch (error) {
							logger.warn("Failed to renew subsession authority after parent Broker loss", {
								cwd: sessionCwd,
								error: safeErrorForLog(error),
							});
							return undefined;
						}
					},
					activateGrant: nextGrant => {
						if (
							!subsessionsActive ||
							parentHostStopped ||
							!hasSession ||
							session.isDisposed ||
							sessionManager.getSessionId() !== parentSessionId
						)
							return false;
						const previousGrant = parentCapabilityGrant;
						parentCapabilityGrant = nextGrant;
						if (previousGrant && previousGrant !== nextGrant) previousGrant.revoke();
						return true;
					},
				});
			subsessionsActive = true;
			closeSubsessions = bindSubsessions(parentCapabilityGrant, cwd);
			// Every committed cwd rescope must retire the launch-root grant and
			// rebind the service/grant to the narrowed cwd before any later spawn.
			unregisterSubsessionMoveListener = sessionManager.registerAfterMoveListener(async move => {
				if (
					!subsessionsActive ||
					parentHostStopped ||
					!hasSession ||
					session.isDisposed ||
					sessionManager.getSessionId() !== parentSessionId
				)
					return;
				const previousGrant = parentCapabilityGrant;
				const retire = closeSubsessions;
				parentCapabilityGrant = undefined;
				closeSubsessions = undefined;
				previousGrant?.revoke();
				// Calling cleanup synchronously removes the service binding and
				// revokes the old grant before awaiting child/socket disposal.
				await retire?.();
				if (
					!subsessionsActive ||
					parentHostStopped ||
					!hasSession ||
					session.isDisposed ||
					sessionManager.getSessionId() !== parentSessionId
				) {
					subsessionsActive = false;
					return;
				}
				let nextGrant: ParentCapabilityGrant;
				try {
					nextGrant = await createParentGrant(move.newCwd);
				} catch (error) {
					subsessionsActive = false;
					logger.warn("Failed to rebind subsession authority after committed session move", {
						cwd: move.newCwd,
						error: safeErrorForLog(error),
					});
					return;
				}
				if (
					!subsessionsActive ||
					parentHostStopped ||
					!hasSession ||
					session.isDisposed ||
					sessionManager.getSessionId() !== parentSessionId
				) {
					subsessionsActive = false;
					nextGrant.revoke();
					return;
				}
				parentCapabilityGrant = nextGrant;
				try {
					closeSubsessions = bindSubsessions(nextGrant, move.newCwd);
				} catch (error) {
					parentCapabilityGrant = undefined;
					subsessionsActive = false;
					nextGrant.revoke();
					logger.warn("Failed to bind subsession service after committed session move", {
						cwd: move.newCwd,
						error: safeErrorForLog(error),
					});
					throw error;
				}
			});
			session.registerToolSessionTransitionCleanup(() => {
				subsessionsActive = false;
				parentCapabilityGrant?.revoke();
				parentCapabilityGrant = undefined;
				unregisterSubsessionMoveListener?.();
				unregisterSubsessionMoveListener = undefined;
			});
		}
		const cleanupOwnedManager = cleanupOwnedMcpManager;
		const sessionOwnedMcpManager = ownsMcpManager ? mcpManager : undefined;
		if (cleanupOwnedManager && cleanupOwnedMcpManagerOwner !== sessionOwnedMcpManager) {
			session.registerToolSessionCleanup(cleanupOwnedManager);
		}
		// Off-by-default first-request exact log preview. The contributor checks the
		// live setting on each prompt so toggling it needs no session rebuild; its
		// cache is version/policy/scope checked and it never prefetches unnamed paths.
		session.registerBeforeAgentStartContributor(
			createGillFirstRequestPreviewContributor({
				toolSession,
				settings,
				sessionManager,
				getCwd: () => sessionManager.getCwd(),
				getSessionId: () => sessionManager.getSessionId(),
				getBranch: () => sessionManager.getBranch(),
				isFilesystemConfined: () => sessionManager.isFilesystemConfined(),
				onError: error =>
					logger.debug("Gill first-request preview injection failed", { error: safeErrorForLog(error) }),
			}),
		);
		if (masterModeContext) {
			// One scoped, no-probe peer snapshot immediately before the FIRST accepted
			// provider request; see createMasterPeerSnapshotContributor for the
			// discard/reuse/no-duplicate semantics.
			const capturedSession = session;
			session.registerBeforeAgentStartContributor(
				createMasterPeerSnapshotContributor({
					lifecycle: createSessionLifecycleService(agentDir),
					ownerSessionId: masterModeContext.ownerSessionId,
					getSessionId: () => getToolSessionManager().getSessionId(),
					getOwnerEndpointGeneration: ownerEndpointGeneration?.get,
					scope: masterModeContext.scope,
					getCwd: getLiveCwd,
					hasPersistedInjection: () =>
						capturedSession.sessionManager
							.getBranch()
							.some(
								entry =>
									entry.type === "custom_message" && entry.customType === MASTER_PEER_SNAPSHOT_CUSTOM_TYPE,
							),
					onError: error =>
						logger.debug("master peer snapshot injection failed", { error: safeErrorForLog(error) }),
				}),
			);
		}
		const sessionAsyncJobManager = asyncJobManager;
		if (sessionAsyncJobManager) {
			session.yieldQueue.register<AsyncResultEntry>("async-result", {
				isStale: entry => {
					const stale = sessionAsyncJobManager.isDeliverySuppressed(entry.jobId, entry.generation);
					if (stale) sessionAsyncJobManager.releaseDeliveryClaim(entry.generation);
					return stale;
				},
				// Build one message per ownership origin so an owned-scope drop of
				// one turn's message never suppresses other turns'/ordinary
				// completions batched in the same flush (review thread P2).
				groupKey: entry =>
					entry.ownedCompletion
						? `${entry.ownedCompletion.lineageIdHash}\u0000${entry.ownedCompletion.promptAttemptEpoch}`
						: "ordinary",
				// Completions that classify "ordinary" reach a running turn at its next
				// tool step. That includes jobs launched by a tool call of a turn that
				// was never terminal-aborted: they carry an ownership envelope whose
				// terminal scope does not exist. A "fresh" envelope needs the follow-up
				// path's resume admission (new lineage), a "drop" envelope must never
				// reach the agent, and a fold receipt belongs to the wake turn, so
				// those stay on the before-yield/idle path. The classification is
				// read in the same synchronous tick in which the loop commits the
				// built message, so it cannot change before delivery.
				deliverAtStepBoundary: entry =>
					entry.foldReceipt !== true &&
					(entry.ownedCompletion === undefined || classifyOwnedEnvelope(entry.ownedCompletion) === "ordinary"),
				build: entries => {
					try {
						// Revalidate on every build (including retries), not just when the
						// saved reference first entered a held transition queue.
						return buildAsyncResultBatchMessage(
							entries.map(entry =>
								entry.preview !== undefined &&
								entry.job &&
								!sessionAsyncJobManager.isCurrentEndpointJob(entry.job, getToolSessionManager())
									? { ...entry, result: entry.preview }
									: entry,
							),
						);
					} finally {
						for (const entry of entries) sessionAsyncJobManager.releaseDeliveryClaim(entry.generation);
					}
				},
			});
		}
		session.yieldQueue.register<McpNotificationEntry>("mcp-notification", {
			deliverAtStepBoundary: () => true,
			build: buildMcpNotificationBatchMessage,
		});

		// Attach only after startup recovery, and only to the original registration.
		registration.attach(session, sessionManager.getSessionFile() ?? null);

		if (model?.api === "openai-codex-responses") {
			const codexModel = model;
			// W5d: the Codex provider module loads only inside this conditional
			// branch. Statically-traceable require keeps it lazy AND bundled in
			// compiled binaries (#1939 pattern).
			const { getOpenAICodexTransportDetails, prewarmOpenAICodexResponses } =
				require("@gajae-code/ai/providers/openai-codex-responses") as typeof import("@gajae-code/ai/providers/openai-codex-responses");
			const codexTransport = getOpenAICodexTransportDetails(codexModel, {
				sessionId: providerSessionId,
				baseUrl: codexModel.baseUrl,
				preferWebsockets: preferOpenAICodexWebsockets,
				providerSessionState: session.providerSessionState,
			});
			if (codexTransport.websocketPreferred) {
				void (async () => {
					try {
						const codexPrewarmApiKey = await modelRegistry.getApiKey(codexModel, credentialSessionId);
						if (!codexPrewarmApiKey) return;
						await logger.time("prewarmOpenAICodexResponses", prewarmOpenAICodexResponses, codexModel, {
							apiKey: codexPrewarmApiKey,
							sessionId: providerSessionId,
							preferWebsockets: preferOpenAICodexWebsockets,
							providerSessionState: session.providerSessionState,
							serviceTier: session.serviceTier,
						});
					} catch (error) {
						const errorMessage = error instanceof Error ? error.message : String(error);
						logger.debug("Codex websocket prewarm failed", {
							error: errorMessage,
							provider: codexModel.provider,
							model: codexModel.id,
						});
					}
				})();
			}
		}

		// Discover configured LSP servers for the interactive status display without starting them.
		// LSP-backed write operations create clients on demand through `getOrCreateClient`.
		const lspServers =
			enableLsp && options.hasUI && settings.get("lsp.diagnosticsOnWrite")
				? (await import("../lsp")).discoverStartupLspServers(cwd)
				: undefined;

		let memoryStartupTask: Promise<void> | undefined;
		// Activation runs through the lazy runtime service so the backend stays off
		// the startup graph until either this legacy call or a real memory use
		// triggers it. `deferMemoryBackendStartup` keeps the caller-driven timing.
		const startMemoryBackend = (): Promise<void> => {
			if (memoryStartupTask) return memoryStartupTask;
			// Consolidation can send prior rollouts through a settings default
			// independently of prompt admission. Leave deferred startup retryable.
			if (needsModelSelection && !session.model) return Promise.resolve();
			memoryStartupTask = logger.time("startMemoryStartupTask", async () => {
				// The legacy startup call is the sole activation boundary. `prewarm()` records
				// that trigger while retaining the service's typed diagnostic on initialization
				// failure; inspect the status so a failed prewarm is still visible to startup.
				await runtimeServices.memoryBackend.prewarm("legacy-startup");
				const memoryStatus = runtimeServices.memoryBackend.status();
				if (memoryStatus.state !== "ready") {
					if (memoryStatus.error !== undefined) throw memoryStatus.error;
					throw new Error(
						`Memory backend did not become ready during legacy startup (state: ${memoryStatus.state}).`,
					);
				}
				const memoryBackend = runtimeServices.memoryBackend.peek();
				if (!memoryBackend) throw new Error("Memory backend became ready without a resident value.");
				await memoryBackend.start({
					session,
					settings,
					modelRegistry,
					agentDir,
					taskDepth,
					parentHindsightSessionState: options.parentHindsightSessionState,
				});
				// Rebuild after activation so the first returned prompt retains the legacy
				// memory instructions without initializing the backend during prompt build.
				await session.refreshBaseSystemPrompt();
			});
			return memoryStartupTask;
		};
		// The non-deferred path must JOIN the task so a startup failure rejects
		// createAgentSession rather than surfacing as an unhandled rejection.
		if (!trustedPromptOnly && !options.deferMemoryBackendStartup) await startMemoryBackend();

		// Wire late catalog publications from every owned manager into the live
		// session. Plugin-only managers also change after startup through
		// tools/list_changed; mixed managers additionally publish cached fallbacks.
		// Shared by eager startup and the deferred starter.
		const wireOwnedMcpToolSync = (initialTools?: readonly CustomTool[]): void => {
			const manager = mcpManager;
			if (!manager || !publishOwnedMcpTools || manager.isToolsOnly()) return;
			// Late MCP connections can publish near-simultaneously.
			// Serialize the swaps so an older snapshot cannot interleave with a
			// newer one inside replaceNamedCustomTools and leave a stale list.
			// Each link swallows (and logs) its own failure so one bad
			// publication cannot kill the chain for every later one.
			let ownedMcpToolsSync: Promise<void> = Promise.resolve();
			let ownedMcpToolPublication: Promise<void> = ownedMcpToolsSync;
			let acceptingOwnedMcpTools = true;
			const syncOwnedMcpTools = (inputTools: readonly CustomTool[]): Promise<void> => {
				const tools = strictToolAllowlist ? inputTools.filter(tool => isStrictToolAllowed(tool.name)) : inputTools;
				if (!acceptingOwnedMcpTools) return ownedMcpToolsSync;
				ownedMcpToolPublication = ownedMcpToolsSync.then(async () => {
					if (session.isDisposed || mcpManager !== manager) return;
					const pluginServerNames = new Set(pluginMcpManagerServers.get(manager));
					const conventionalServerNames = new Set(conventionalMcpManagerServers.get(manager));
					// Plugin authority is fixed from validated bundle provenance when
					// this manager is created. SourceMeta can be caller-supplied later.
					for (const serverName of manager.getAllServerNames()) {
						if (!pluginServerNames.has(serverName)) conventionalServerNames.add(serverName);
					}
					for (const tool of tools) {
						const serverName = tool.mcpServerName;
						if (!serverName) continue;
						if (!pluginServerNames.has(serverName)) conventionalServerNames.add(serverName);
					}
					conventionalMcpManagerServers.set(manager, conventionalServerNames);
					const failedPluginServers = failedPluginMcpManagerServers.get(manager);
					const nextCachedConventionalMcpServerNames = new Set(cachedConventionalMcpServerNames);
					for (const serverName of nextCachedConventionalMcpServerNames) {
						if (!tools.some(tool => tool.mcpServerName === serverName)) {
							nextCachedConventionalMcpServerNames.delete(serverName);
						}
					}
					for (const tool of tools) {
						if (
							tool instanceof DeferredMCPTool &&
							tool.mcpServerName &&
							conventionalServerNames.has(tool.mcpServerName)
						) {
							nextCachedConventionalMcpServerNames.add(tool.mcpServerName);
						}
					}
					const nextTools = tools.filter(tool => {
						const serverName = tool.mcpServerName;
						if (!serverName) return false;
						if (failedPluginServers?.has(serverName) && manager.getConnectionStatus(serverName) !== "connected") {
							return false;
						}
						return pluginServerNames.has(serverName) || conventionalServerNames.has(serverName);
					});
					const previousNames = ownedMcpManagerToolNames;
					const nextToolNames = nextTools.map(tool => tool.name);
					const previousSet = new Set(previousNames);
					const nextPluginToolNames = retainPluginMcpMandatoryNames(
						nextTools,
						nextTools
							.filter(tool => tool.mcpServerName && pluginServerNames.has(tool.mcpServerName))
							.map(tool => tool.name),
					);
					const nextConventionalToolNames = nextTools
						.filter(tool => tool.mcpServerName && conventionalServerNames.has(tool.mcpServerName))
						.map(tool => tool.name);
					const nextMandatoryMcpToolNames = [
						...retainPluginMcpMandatoryNames(nextTools, pluginMcpToolNames).filter(
							name => !previousSet.has(name),
						),
						...nextPluginToolNames,
					];
					const nextConventionalMcpToolNames = [
						...conventionalMcpToolNames.filter(name => !previousSet.has(name)),
						...nextConventionalToolNames,
					];
					const nextCwdCapturingToolNames = [
						...cwdCapturingToolNames.filter(name => !previousSet.has(name)),
						...nextToolNames,
					];
					const nextOwnedPluginServersConnected = [...pluginServerNames].some(
						name => manager.getConnectionStatus(name) === "connected",
					);
					const nextOwnedConventionalMcpServerNames = new Set(conventionalServerNames);
					const hasPublishedCachedTool = nextTools.some(
						tool =>
							tool.mcpServerName !== undefined && nextCachedConventionalMcpServerNames.has(tool.mcpServerName),
					);
					try {
						await session.replaceNamedCustomTools(previousNames, nextTools, {
							mandatoryMCPToolNames: nextMandatoryMcpToolNames,
							defaultSelectedConventionalMCPToolNames: deferConventionalMcpAutoload
								? []
								: nextConventionalToolNames,
							activateNewTools: false,
							persistMCPSelection: false,
						});
						const defaultMcpToolNamesToActivate =
							deferConventionalMcpAutoload && !session.hasCommittedMCPToolSelectionAuthority()
								? nextTools
										.filter(
											tool =>
												tool.mcpServerName !== undefined &&
												discoveryDefaultServerNames.has(tool.mcpServerName),
										)
										.map(tool => tool.name)
								: [];
						if (defaultMcpToolNamesToActivate.length > 0 && !session.hasCommittedMCPToolSelectionAuthority()) {
							await session.activateDiscoveredTools(defaultMcpToolNamesToActivate, {
								persistMCPSelection: false,
							});
						}
					} catch (error) {
						ownedMcpManagerToolNames = [...new Set([...previousNames, ...nextToolNames])];
						throw error;
					}
					ownedMcpManagerToolNames = nextToolNames;
					ownedMcpManagerTools = nextTools;
					pluginMcpToolNames.splice(0, pluginMcpToolNames.length, ...nextMandatoryMcpToolNames);
					conventionalMcpToolNames.splice(0, conventionalMcpToolNames.length, ...nextConventionalMcpToolNames);
					cwdCapturingToolNames.splice(0, cwdCapturingToolNames.length, ...nextCwdCapturingToolNames);
					ownedConventionalMcpServerNames.clear();
					for (const name of nextOwnedConventionalMcpServerNames) ownedConventionalMcpServerNames.add(name);
					cachedConventionalMcpServerNames.clear();
					for (const name of nextCachedConventionalMcpServerNames) cachedConventionalMcpServerNames.add(name);
					// Mixed plugin + conventional sessions defer the seal while a
					// conventional server is connecting. Cached fallback servers retain
					// their reconnect path while any of their tools remain published,
					// including after reconnect replaces DeferredMCPTool with MCPTool.
					// Derive that hold from this snapshot so removing/replacing the tools
					// restores the fixed-connection plugin contract.
					if (
						nextOwnedPluginServersConnected &&
						!manager.isConnectionSetSealed() &&
						![...nextOwnedConventionalMcpServerNames].some(
							name => manager.getConnectionStatus(name) === "connecting",
						) &&
						!hasPublishedCachedTool
					) {
						manager.sealConnectionSet();
					}
				});
				ownedMcpToolsSync = ownedMcpToolPublication.catch(error => {
					logger.warn("Failed to publish owned MCP tools", { error: safeErrorForLog(error) });
				});
				return ownedMcpToolsSync;
			};
			settleOwnedMcpToolSync = () => ownedMcpToolPublication;
			session.registerToolSessionCleanup(async () => {
				acceptingOwnedMcpTools = false;
				await ownedMcpToolsSync;
			});
			manager.setOnToolsChanged(tools => {
				void syncOwnedMcpTools(tools);
			});
			const catalog = manager.getToolCatalogSnapshot();
			if (initialTools !== undefined) {
				// Deferred startup already registered its captured result. Re-read
				// after that await so a publication during registration is not lost.
				const currentTools =
					catalog.publication === "published" ? catalog.tools.map(tool => tool as CustomTool) : initialTools;
				void syncOwnedMcpTools(currentTools);
			} else if (catalog.publication === "published") {
				const failedPluginServers = failedPluginMcpManagerServers.get(manager);
				const catalogTools = catalog.tools
					.filter(tool => {
						const serverName = tool.mcpServerName;
						return (
							serverName !== undefined &&
							(!failedPluginServers?.has(serverName) || manager.getConnectionStatus(serverName) === "connected")
						);
					})
					.map(tool => tool as CustomTool);
				if (!sameMcpToolSnapshot(catalogTools, ownedMcpManagerTools)) {
					void syncOwnedMcpTools(catalog.tools.map(tool => tool as CustomTool));
				}
			} else if (!pluginMcpCleanupFailures.has(manager)) {
				void syncOwnedMcpTools(ownedMcpManagerTools);
			}
		};
		const wireOwnedMcpManagerLifecycle = (): void => {
			if (!mcpManager) return;
			const clearDebounceTimers = () => {
				for (const timer of notificationDebounceTimers.values()) clearTimeout(timer);
				notificationDebounceTimers.clear();
			};
			postmortem.register("mcp-notification-cleanup", clearDebounceTimers);
			wireMcpManagerCallbacks(mcpManager);
		};
		const wireInheritedMcpToolSync = async (): Promise<void> => {
			const manager = inheritedMcpManager;
			if (!manager) return;
			let inheritedMcpToolsSync: Promise<void> = Promise.resolve();
			const syncInheritedTools = (tools: readonly CustomTool[]): Promise<void> => {
				const snapshot = [...tools].filter(tool => isStrictToolAllowed(tool.name));
				inheritedMcpToolsSync = inheritedMcpToolsSync
					.then(async () => {
						if (session.isDisposed) return;
						const previousNames = inheritedMcpManagerToolNames;
						const nextNames = snapshot.map(tool => tool.name);
						const classifiedTools = classifyInheritedMcpToolNames(manager, snapshot);
						const mandatoryPluginToolNames = retainPluginMcpMandatoryNames(
							snapshot,
							classifiedTools.pluginMcpToolNames,
						);
						try {
							await session.replaceNamedCustomTools(previousNames, snapshot, {
								mandatoryMCPToolNames: mandatoryPluginToolNames,
								activateNewTools: false,
								persistMCPSelection: false,
							});
							const defaultMcpToolNamesToActivate =
								deferConventionalMcpAutoload && !session.hasCommittedMCPToolSelectionAuthority()
									? snapshot
											.filter(
												tool =>
													tool.mcpServerName !== undefined &&
													discoveryDefaultServerNames.has(tool.mcpServerName),
											)
											.map(tool => tool.name)
									: [];
							if (defaultMcpToolNamesToActivate.length > 0 && !session.hasCommittedMCPToolSelectionAuthority()) {
								await session.activateDiscoveredTools(defaultMcpToolNamesToActivate, {
									persistMCPSelection: false,
								});
							}
						} catch (error) {
							inheritedMcpManagerToolNames = [...new Set([...previousNames, ...nextNames])];
							throw error;
						}
						inheritedMcpManagerToolNames = nextNames;
						pluginMcpToolNames.splice(0, pluginMcpToolNames.length, ...mandatoryPluginToolNames);
						conventionalMcpToolNames.splice(
							0,
							conventionalMcpToolNames.length,
							...classifiedTools.conventionalMcpToolNames,
						);
					})
					.catch(error => {
						logger.warn("Failed to publish inherited MCP tools", { error: safeErrorForLog(error) });
					});
				return inheritedMcpToolsSync;
			};
			inheritedMcpToolsPublisher = tools => {
				void syncInheritedTools(tools);
			};
			session.registerToolSessionCleanup(async () => {
				stopInheritedMcpToolsSubscription();
				await inheritedMcpToolsSync;
			});
			const initialSnapshot = pendingInheritedMcpToolsSnapshot ?? inheritedMcpToolsSnapshot;
			pendingInheritedMcpToolsSnapshot = undefined;
			await syncInheritedTools(initialSnapshot);
		};
		// Exact-config managers do not receive reactive callbacks; their tools are
		// registered once in the session-owned catalog. A pending conventional
		// deferral wires its own callbacks from the starter after it connects, so
		// nothing is wired here yet.
		if (mcpManager && !suppliedMcpManager && explicitMcpConfigPath === undefined && !deferredConventionalMcp) {
			if (publishOwnedMcpTools) {
				wireOwnedMcpToolSync();
			} else if (!ownsMcpManager) {
				mcpManager.setOnToolsChanged(tools => {
					void session.refreshMCPTools(tools.map(tool => tool as CustomTool));
				});
			}
			wireOwnedMcpManagerLifecycle();
		}
		await wireInheritedMcpToolSync();

		// A writable resume must finish checking for restart cleanup before the
		// caller observes the restored history and workflow tools.
		await session.workflowGateToolRestoration;
		let startDeferredMcpConfig: (() => Promise<DeferredMcpConfigStartupResult>) | undefined;
		if (deferredExactMcpConfig || deferredConventionalMcp) {
			let cancelled = false;
			let startupPromise: Promise<DeferredMcpConfigStartupResult> | undefined;
			session.registerToolSessionCleanup(async () => {
				cancelled = true;
				// Session-owned MCP restoration is torn down by `disposeSessionMcpRestoration`,
				// which captures the flight before awaiting the disconnect.
				deferredMcpTurnReady?.resolve();
				if (startupPromise) {
					await deferredExactMcpConfig?.manager.disconnectAll().catch(() => {});
					await deferredConventionalMcp?.manager.disconnectAll().catch(() => {});
					await startupPromise.catch(() => {});
				}
			});
			startDeferredMcpConfig = () => {
				if (!startupPromise && session.isDisposed) {
					return Promise.reject(new Error(DEFERRED_MCP_CONFIG_STARTUP_ERROR));
				}
				startupPromise ??= (async () => {
					try {
						const exact = deferredExactMcpConfig;
						const conventional = deferredConventionalMcp;
						let loadedToolCount = 0;
						let hasErrors = false;
						if (exact) {
							const result = await exact.manager.discoverAndConnect({
								configPath: exact.configPath,
								...(exact.lifecycleOrigin === true ? { lifecycleOrigin: true } : {}),
							});
							// A slash control may commit while the deferred startup flight is
							// loading. Re-read the manager's fenced publication rather than
							// replaying the stale startup snapshot into the session registry. A
							// deferred manager can still be waiting to publish its first catalog,
							// though; only that explicit unpublished state may use the discovery
							// result. Empty published/fenced catalogs are authoritative and must
							// not replay stale tools across an exact control.
							const catalog = exact.manager.getToolCatalogSnapshot();
							const resultTools =
								catalog.publication === "unpublished"
									? (result.tools as CustomTool[])
									: (catalog.tools as CustomTool[]);
							const toolNames = resultTools.map(tool => tool.name);
							const collidingToolNames = findDeferredExactMcpToolNameCollisions(
								toolNames,
								exactMcpCatalogToolNames,
							);
							if (collidingToolNames.length > 0) {
								throw new ExactMcpToolNameCollisionError(collidingToolNames);
							}
							if (!cancelled && !session.isDisposed) {
								await session.refreshMCPTools(resultTools, { persistMCPSelection: false });
								if (!session.isDisposed && (!mcpDiscoveryEnabled || !session.hasMCPToolSelectionAuthority())) {
									await session.activateDiscoveredTools(toolNames);
								}
							}
							loadedToolCount = resultTools.length;
							hasErrors = result.errors.size > 0 || resultTools.length === 0;
						} else if (conventional) {
							let configs = conventional.configs;
							let sources = conventional.sources;
							let conventionalConfigs = conventional.conventionalConfigs;
							let pluginNames = conventional.pluginNames ?? new Set<string>();
							let pluginProvenance =
								conventional.pluginProvenance ?? new Map<string, GjcPluginMcpServerProvenance>();
							if (conventional.hosted) {
								const discovered = await discoverHostedChildMcp(conventional.hosted.inheritedContext);
								configs = discovered.mergedConfigs;
								sources = discovered.mergedSources;
								conventionalConfigs = discovered.conventionalConfigs;
								pluginNames = discovered.pluginNames;
								pluginProvenance = discovered.pluginProvenance;
							}
							if (Object.keys(configs).length === 0) {
								pluginMcpManagerServers.set(conventional.manager, new Set());
								conventionalMcpManagerServers.set(conventional.manager, new Set());
								publishOwnedMcpTools = true;
								if (!cancelled && !session.isDisposed) {
									wireOwnedMcpToolSync();
									wireOwnedMcpManagerLifecycle();
								}
							} else {
								const result = await connectOwnedConventionalMcp(
									conventional.manager,
									configs,
									sources,
									conventionalConfigs,
									pluginNames,
									pluginProvenance,
									conventional.cleanup,
								);
								const resultTools = result.tools as CustomTool[];
								if (!cancelled && !session.isDisposed) {
									// Register the deferred tools before wiring the reactive conventional-tool
									// sync. The sync's initial publication calls replaceNamedCustomTools, which
									// only re-activates a swapped tool that was already active; running it
									// before this registration would therefore drop a persisted conventional
									// MCP selection and persist the empty set.
									await session.refreshMCPTools(resultTools, { persistMCPSelection: false });
									wireOwnedMcpToolSync(resultTools);
									wireOwnedMcpManagerLifecycle();
									const shouldActivateStartupMcpTools =
										!mcpDiscoveryEnabled || !session.hasMCPToolSelectionAuthority();
									if (!session.isDisposed && shouldActivateStartupMcpTools) {
										await session.activateDiscoveredTools(
											resultTools
												.filter(
													tool =>
														!deferConventionalMcpAutoload ||
														(tool.mcpServerName !== undefined &&
															discoveryDefaultServerNames.has(tool.mcpServerName)),
												)
												.map(tool => tool.name),
											deferConventionalMcpAutoload ? { persistMCPSelection: false } : undefined,
										);
									}
								}
								loadedToolCount = resultTools.length;
								// A server whose declared timeout outlived the startup budget is
								// still connecting and publishes reactively (same steady state as
								// the eager path): that is not a failure, so do not warn or count
								// it as one while its handshake window is open.
								const stillConnectingServers = Object.keys(conventionalConfigs).filter(
									name => conventional.manager.getConnectionStatus(name) === "connecting",
								);
								hasErrors =
									result.errors.size > 0 || (resultTools.length === 0 && stillConnectingServers.length === 0);
							}
						}
						deferredMcpTurnReady?.resolve();
						if (hasErrors) logger.warn(DEFERRED_MCP_CONFIG_STARTUP_ERROR);
						return { loadedToolCount: cancelled || session.isDisposed ? 0 : loadedToolCount, hasErrors };
					} catch {
						const startupError = new Error(DEFERRED_MCP_CONFIG_STARTUP_ERROR);
						// Report the failure through this promise (the caller surfaces the MCP
						// error), but release the startup turn barrier: rejecting it would leave
						// it installed forever, so every later prompt would await a rejected
						// barrier and the interactive session would be unusable.
						deferredMcpTurnReady?.resolve();
						await deferredExactMcpConfig?.manager.disconnectAll().catch(() => {});
						await deferredConventionalMcp?.manager.disconnectAll().catch(() => {});
						throw startupError;
					}
				})().finally(() => {
					sessionMcpStartupSettled = true;
				});
				return startupPromise;
			};
		}
		// Expose the published evidence on the session itself so UI surfaces that
		// only hold a session (Settings) can consume it without threading the
		// creation result through every controller.
		session.gjcRuntimeSnapshot = gjcRuntimeStore;
		session.gjcActivationGeneration = gjcActivationGeneration;
		let jobObservation: JobObservation | undefined;
		let disposeJobObservation: (() => void) | undefined;
		const observationSession = session;
		const observationManager = asyncJobManager;
		let observationGeneration = observationSession.sessionLifecycle.generation;
		let observationSessionManager = observationSession.sessionManager;
		let observationSessionId = observationSession.sessionId;
		let observationScope = observationManager?.getSubagentControlScope();
		let observationInvalidated = false;
		let observationSuspended = false;
		const creationResult: CreateAgentSessionResult = {
			session,
			get jobObservation() {
				const lifecycle = observationSession.sessionLifecycle;
				if (lifecycle.disposed) {
					disposeJobObservation?.();
					return jobObservation;
				}
				if (!observationManager) return undefined;
				// Only the settled canonical committed lifecycle can grant fresh ownership.
				// IDs, notifications, and manager rekeys alone never renew host authority.
				if (!lifecycle.transitioning && lifecycle.generation > observationGeneration) {
					disposeJobObservation?.();
					jobObservation = undefined;
					disposeJobObservation = undefined;
					observationGeneration = lifecycle.generation;
					observationSessionManager = observationSession.sessionManager;
					observationSessionId = observationSession.sessionId;
					observationScope = observationManager.getSubagentControlScope();
					observationInvalidated = false;
					observationSuspended = false;
				}
				if (
					lifecycle.generation !== observationGeneration ||
					observationSession.sessionManager !== observationSessionManager ||
					observationSession.sessionId !== observationSessionId ||
					observationManager.getSubagentControlScope() !== observationScope
				)
					observationInvalidated = true;
				if (lifecycle.transitioning && !observationSession.isMcpControlActive) {
					// Observe ownership conflicts even during exclusion: restoring mutable
					// identities before settlement cannot undo a captured mismatch.
					observationSuspended = true;
					disposeJobObservation?.();
					return jobObservation;
				}
				if (observationInvalidated) {
					disposeJobObservation?.();
					return jobObservation;
				}
				// Same-owner maintenance may retire a view without committing a new
				// generation. Rebuild only after all captured ownership checks pass.
				if (observationSuspended) {
					jobObservation = undefined;
					disposeJobObservation = undefined;
					observationSuspended = false;
				}
				if (!jobObservation) {
					// MCP admission keeps this view readable, never its mutation authority.
					const view = new JobObservation(observationManager, resolvedAgentId, () => {
						if (observationSession.isMcpControlActive) throw new JobObservationError("session_transitioning");
					});
					const disposeView = view.dispose.bind(view);
					const unregisterDisposal = observationSession.registerToolSessionCleanup(() => cleanup());
					const unregisterTransition = observationSession.registerToolSessionTransitionCleanup(() => cleanup());
					let cleanedUp = false;
					const cleanup = (): void => {
						if (cleanedUp) return;
						cleanedUp = true;
						unregisterDisposal();
						unregisterTransition();
						disposeView();
					};
					view.dispose = (): void => {
						// Explicit host disposal is permanent for this cached view; a
						// retired predecessor must never revoke its settled successor.
						if (jobObservation === view) observationInvalidated = true;
						cleanup();
					};
					disposeJobObservation = cleanup;
					jobObservation = view;
				}
				return jobObservation;
			},
			extensionsResult,
			setToolUIContext,
			get mcpManager() {
				return ownsMcpManager && mcpManager?.isToolsOnly() ? undefined : mcpManager;
			},
			startDeferredMcpConfig,
			startDeferredMemoryBackend:
				!trustedPromptOnly && options.deferMemoryBackendStartup ? startMemoryBackend : undefined,
			modelFallbackMessage,
			lspServers,
			eventBus,
			gjcRuntimeSnapshot: gjcRuntimeStore,
		};
		// Session initialization can itself yield after the model admission check.
		assertFallbackConfigCurrent();
		bindSessionClientControlResources(creationResult);
		return creationResult;
	} catch (error) {
		parentCapabilityGrant?.revoke();
		releaseSavedModelRestore?.();
		// Capture pending owner work before asynchronous startup teardown can yield.
		const startupPythonCleanup = disposeKernelSessionsByOwnerIfLoaded(evalKernelOwnerId);
		void startupPythonCleanup.catch(() => {});
		let cleanupDiagnostic: unknown;
		let ownedMcpCleanupFailed = false;
		let ownedMcpCleanupError: unknown;
		const recordCleanupFailure = (cleanupError: unknown): void => {
			cleanupDiagnostic =
				cleanupDiagnostic === undefined
					? cleanupError
					: new AggregateError([cleanupDiagnostic, cleanupError], "Multiple startup cleanup operations failed.");
		};
		const attemptCleanup = async (
			cleanup: () => void | Promise<void>,
			onFailure?: (cleanupError: unknown) => void,
		): Promise<void> => {
			try {
				await cleanup();
			} catch (cleanupError) {
				recordCleanupFailure(cleanupError);
				onFailure?.(cleanupError);
			}
		};
		// Release the subscription if the throw happened after install but before the
		// dispose-wrap took ownership. Each independent cleanup still runs if another
		// teardown reports an error, and every failure is retained for lifecycle proof.
		if (!hasSession) preserveCredentialDisabledEventsForRetry();
		await attemptCleanup(stopInheritedMcpToolsSubscription);
		await attemptCleanup(releaseCredentialDisabledSubscription);
		if (hasSession) {
			await attemptCleanup(async () => {
				try {
					await session.dispose();
				} catch (disposeError) {
					if (!isSessionDisposalIncompleteError(disposeError)) throw disposeError;
					// The first call is intentionally bounded for startup callers. Join the
					// retained teardown before releasing the resources it still owns.
					await session.awaitDisposeCompletion();
				}
			});
			if (asyncJobManagerAdmitted && asyncJobManager) {
				const failedAsyncJobManager = asyncJobManager;
				await attemptCleanup(() => {
					// Disposing this failed session cleared the process-global manager it owned.
					// Restore the most recent still-live previous owner unless a newer session
					// installed one while disposal awaited; terminated predecessors are skipped.
					const current = AsyncJobManager.instance();
					if (current === undefined || current === failedAsyncJobManager)
						AsyncJobManager.setInstance(resolveLiveAsyncJobManager(priorAsyncJobManager));
				});
			}
			await attemptCleanup(() => startupPythonCleanup);
		}
		// Startup can fail before terminal cleanup is installed, even after construction.
		await attemptCleanup(() => registration.unregister());
		if (!hasSession) {
			// Admission happens before session construction. Any later startup failure
			// must release this manager's endpoint mapping; a failed restoration cannot
			// prevent disposal of the owned manager or other startup resources.
			if (asyncJobManagerOwned && asyncJobManager) {
				const ownedAsyncJobManager = asyncJobManager;
				if (asyncJobManagerAdmitted)
					await attemptCleanup(() => {
						if (AsyncJobManager.instance() === ownedAsyncJobManager)
							AsyncJobManager.setInstance(resolveLiveAsyncJobManager(priorAsyncJobManager));
					});
				await attemptCleanup(async () => {
					await ownedAsyncJobManager.dispose({ timeoutMs: 100 });
				});
			}
			if (cleanupOwnedMcpManager)
				await attemptCleanup(cleanupOwnedMcpManager, cleanupError => {
					ownedMcpCleanupFailed = true;
					ownedMcpCleanupError = cleanupError;
				});
			await attemptCleanup(() => startupPythonCleanup);
			await attemptCleanup(() => disposeVmContextsByOwnerIfLoaded(evalKernelOwnerId));
			await attemptCleanup(closeOwnedSettings);
		}
		await attemptCleanup(async () => {
			await releaseExtensionResources?.();
		});
		if (processCwdClaimed)
			await attemptCleanup(() => {
				SessionManager.releaseProcessCwdOwnership(sessionManager);
				processCwdClaimed = false;
			});
		await attemptCleanup(releaseLocalProtocolOverride);
		await attemptCleanup(closeOwnedAuthStorage);
		if (cleanupDiagnostic !== undefined) {
			logger.warn("Failed to clean up createAgentSession resources after startup error", {
				error: safeErrorForLog(error),
				cleanupDiagnostic: ownedMcpCleanupFailed
					? safeCleanupDiagnosticForLog({ code: "MCP_MANAGER_CLEANUP_FAILED", cause: ownedMcpCleanupError })
					: safeErrorForLog(cleanupDiagnostic),
			});
			if (ownedMcpCleanupFailed) {
				const withMcpCleanupDiagnostic = attachMcpCleanupDiagnostic(error, ownedMcpCleanupError);
				if (cleanupDiagnostic === ownedMcpCleanupError) throw withMcpCleanupDiagnostic;
				throw attachStartupCleanupDiagnostic(withMcpCleanupDiagnostic, cleanupDiagnostic);
			}
			throw attachStartupCleanupDiagnostic(error, cleanupDiagnostic);
		}
		throw error;
	}
}
