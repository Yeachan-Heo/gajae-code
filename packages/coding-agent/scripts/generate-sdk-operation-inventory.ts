#!/usr/bin/env bun

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ADAPTERS, OPERATIONS, type Operation } from "../src/sdk/protocol/operation-registry";

const repoRoot = path.resolve(import.meta.dir, "..", "..", "..");
const inventoryPath = process.env.GJC_SDK_OPERATION_INVENTORY
	? path.resolve(process.env.GJC_SDK_OPERATION_INVENTORY)
	: path.join(repoRoot, "packages/coding-agent/src/sdk/protocol/operation-inventory.generated.json");

/** Reviewed seams deliberately excluded from the public SDK operation surface. */
const LOCKED_EXCLUSIONS: Readonly<Record<string, string>> = {
	"agent_session:isGoalRunCancelled":
		"internal canonical cancellation admission check for goal creation and restoration; not an independent SDK operation",
	"agent_session:refreshHostTools":
		"internal SDK host-tool provider installation seam backed by host_tools reverse leases; not an independent public SDK control operation",
	"agent_session:waitForModelSelection": "internal selection barrier, not an independent SDK operation",
	"agent_session:beginSkillSelectionWait": "interactive skill draft ownership during selection, not an SDK operation",
	"agent_session:prepareCloseIfIdle":
		"internal Broker-authorized idle close admission fence; not an independent public SDK operation",
	"agent_session:getSdkPermissionProvider":
		"internal approval callback inheritance for task descendants; not an independent public SDK operation",
	"agent_session:reloadSkills":
		"internal marketplace lifecycle refresh for the session skill catalog; not an independent SDK ingress operation",
	"agent_session:getTerminalTurnEpoch":
		"internal terminal-abort bus seam (epoch only), threaded via terminalAbortSeams; not a user-facing SDK control seam",
	"agent_session:getTerminalRunOwnerForEvent":
		"internal Agent-claimed event ownership proof, read only through the terminalAbortSeams bus capability; not a public SDK operation",
	"agent_session:getRunOwnerDomain":
		"internal run-resource ledger domain lookup for exact consuming-run ownership; not a public SDK operation",
	"agent_session:getTaskPool":
		"internal session-wide task concurrency pool enforcement; not a user-facing SDK control seam",
	"agent_session:abortInheritedSeed":
		"internal inherited-run cancellation guard checked by the parent host when a delegated SDK run token is revoked; not a user-facing SDK control seam",
	"agent_session:cancelPendingPreflightForTerminalAbort":
		"internal terminal-abort bus seam, threaded via terminalAbortSeams; not a user-facing SDK control seam",
	"agent_session:pendingToolExecutions":
		"internal read-only run-resource-ledger view, threaded via terminalAbortSeams so the prompt deadline can find a tool-call boundary; not a user-facing SDK control seam",
	"agent_session:markProfileRoleOverrideManual":
		"internal profile role-layer ownership tracking after explicit user assignments; not a user-facing SDK control seam",
	"agent_session:notifySessionIdentityChanged":
		"internal session-identity listener fan-out for in-process session surfaces; not a user-facing SDK control seam",
	"agent_session:subscribeSessionIdentityChanges":
		"internal session-identity subscription used by in-process adapters to follow session replacement; not a user-facing SDK control seam",
	"agent_session:onQueuedAwaitedResult":
		"internal in-process notification that an awaited job result entered the yield queue, so embedded hosts can republish queuedAwaitedResultGeneration; not a user-facing SDK control seam",
	"agent_session:subscribeCommittedSessionSwitch":
		"internal committed-switch subscription used by the interactive mode to reconcile plan and goal controllers; not a user-facing SDK control seam",
	"agent_session:clearPlanModeBinding":
		"internal plan-mode rollback when plan tool activation fails; not a user-facing SDK control seam",
	"agent_session:publishRestartCleanupWarning":
		"internal restart-recovery warning delivery shared by live recovery and open-time recovery; not a user-facing SDK control seam",
	"agent_session:canReadVideo":
		"local workspace video capability check for the built-in video tool and prompt editor; not an SDK operation",
	"agent_session:canReadAudio":
		"model audio-input check used by local media tools and the prompt editor; not an SDK operation",
	"agent_session:usesSampledVideoFrames":
		"local session capability check for sampled video replay and media-budget accounting; not an SDK operation",
	"agent_session:usesInlineVideo":
		"local session capability check for sending a verified video file inline; not an SDK operation",
	"agent_session:settleOwnedJobsForWorkspaceSnapshot":
		"internal print-mode recoverable-patch cleanup barrier that settles owned jobs writing into captured workspace scopes; not a user-facing SDK control seam",
	"slash_command:routing":
		"visual/local-only autorouting settings toggle and smart-routing panel entry, not a user-facing SDK control seam",
	"slash_command:hub": "local Agent Hub navigation only; opening a tab does not dispatch an SDK operation",
	"slash_command:mcp":
		"interactive exact-config MCP status and session control command; terminal-only handleTui surface is not dispatched through ACP or the public SDK",
	"slash_command:settings": "visual/local-only command, not a user-facing SDK control seam",
	"slash_command:theme": "visual/local-only command, not a user-facing SDK control seam",
	"slash_command:language":
		"visual/local-only interactive UI language selector persisted through settings, not a user-facing SDK control seam",
	"slash_command:copy": "visual/local-only command, not a user-facing SDK control seam",
	"slash_command:changelog": "visual/local-only command, not a user-facing SDK control seam",
	"slash_command:help": "visual/local-only command, not a user-facing SDK control seam",
	"slash_command:hotkeys": "visual/local-only command, not a user-facing SDK control seam",
	"slash_command:agents": "visual/local-only command, not a user-facing SDK control seam",
	"slash_command:monitors": "visual/local-only command, not a user-facing SDK control seam",
	"slash_command:tree": "visual/local-only command, not a user-facing SDK control seam",
	"slash_command:provider": "visual/local-only command, not a user-facing SDK control seam",
	"slash_command:logout": "visual/local-only command, not a user-facing SDK control seam",
	"slash_command:ssh": "visual/local-only command, not a user-facing SDK control seam",
	"slash_command:import-session":
		"local transcript-file import into a new session; no SDK operation counterpart, not a user-facing SDK control seam",
	"slash_command:drop": "visual/local-only command, not a user-facing SDK control seam",
	"slash_command:contribute-pr": "visual/local-only command, not a user-facing SDK control seam",
	"slash_command:btw": "visual/local-only command, not a user-facing SDK control seam",
	"slash_command:fresh-audit":
		"explicit user-invoked audit command; SDK hosts reuse the exported fresh-audit runtime helpers, no SDK control operation in this slice",
	"slash_command:btw-handoff":
		"hands the local TUI /btw panel to the main session; the panel exists only in interactive mode, not a user-facing SDK control seam",
	"slash_command:debug": "visual/local-only command, not a user-facing SDK control seam",
	"slash_command:memory": "visual/local-only command, not a user-facing SDK control seam",
	"slash_command:exit": "visual/local-only command, not a user-facing SDK control seam",
	"slash_command:notify":
		"interactive diagnostics command; session on/off delegate to the notifications extension, not an SDK ingress seam",
	"slash_command:aside": "explicit user-owned external CLI process launcher; not a credential-free SDK control seam",
	"slash_command:extensions":
		"interactive local customization dashboard mutates trusted local skill, hook, and MCP configuration (including filesystem import/removal); ACP and local headless cannot dispatch it, while SDK extension list/enable operations do not expose this dashboard authority",
	"slash_command:credential":
		"interactive session credential selector; not a credential-free public SDK operation or independent control seam",
	"slash_command:pet": "visual/local-only command, not a user-facing SDK control seam",
	"slash_command:tutorial": "visual/local-only onboarding selector, not a user-facing SDK control seam",
	"slash_command:transcript": "visual/local-only transcript viewer, not a user-facing SDK control seam",
	"slash_command:sessions": "visual/local-only sessions dashboard, not a user-facing SDK control seam",
	"slash_command:star":
		"local transcript-discovery metadata command; no SDK operation counterpart or runtime/retention authority",
	"slash_command:unstar":
		"local transcript-discovery metadata command; no SDK operation counterpart or runtime/retention authority",
	"agent_session:getSubagentLifecycleStatuses":
		"internal read-only subagent status projection consumed through session.progress (Q32), not a separate SDK seam",
	"agent_session:constructor": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:getSessionAgentDir":
		"internal session-scoped agent-directory accessor, not a user-facing SDK control seam",
	"agent_session:captureTerminalAbortSteeringSnapshot":
		"internal terminal-abort steering snapshot, not a user-facing SDK control seam",
	"agent_session:rebindTerminalAbortSteeringSnapshot":
		"internal terminal-abort steering snapshot rebind, not a user-facing SDK control seam",
	"agent_session:discardTerminalAbortSteeringSnapshot":
		"internal terminal-abort steering snapshot cleanup, not a user-facing SDK control seam",
	"agent_session:getConfiguredModelChainState":
		"internal model-profile transaction snapshot, not a user-facing SDK control seam",
	"agent_session:getEffectiveModelRole":
		"internal session-effective model role lookup for selector and profile consumers, not a user-facing SDK control seam",
	"agent_session:getSessionModelRoleOverrideState":
		"internal profile-activation rollback snapshot for session-owned model-role overlays, not a user-facing SDK control seam",
	"agent_session:restoreSessionModelRoleOverrideState":
		"internal profile-activation rollback restoration for session-owned model-role overlays, not a user-facing SDK control seam",
	"agent_session:getSessionModelProfileState":
		"internal persisted session-profile snapshot for selector/restore gating, not a user-facing SDK control seam",
	"agent_session:isSessionScopedModelProfileSelection":
		"internal session-scoped profile selection predicate used to gate role materialization, not a user-facing SDK control seam",
	"agent_session:wasSessionProfileRestored":
		"internal startup flag indicating a persisted session profile restore ran, not a user-facing SDK control seam",
	"agent_session:wasStaleSessionProfileActivationRetired":
		"internal resume-recovery flag indicating a stale session-scoped profile activation was retired, not a user-facing SDK control seam",
	"agent_session:recordActivatedModelProfile":
		"internal profile activation persistence helper paired with the activation chain, not an independent SDK operation",
	"agent_session:setSessionModelRoleAssignments":
		"internal session-scoped profile role-assignment commit behind reviewed model.role.set and model.profile.set surfaces, not an independent SDK operation",
	"agent_session:restorePersistedSessionModelProfile":
		"internal resume-time session profile restoration helper, not a user-facing SDK control seam",
	"agent_session:setUnavailableModelProfile":
		"internal session-scoped startup-profile recovery marker, not a user-facing SDK control seam",
	"agent_session:getUnavailableModelProfile":
		"internal session-scoped startup-profile recovery status for UI rendering, not a public SDK operation",
	"agent_session:getActivatedModelProfile":
		"internal model-profile activation provenance used to gate role-only materialization, not a user-facing SDK control seam",
	"agent_session:getMaterializableModelProfile":
		"internal model-profile materialization predicate used to gate profile role installation, not a user-facing SDK control seam",
	"agent_session:getConfigurationPaths":
		"internal config hot-reload path identity projection, not a user-facing SDK control seam",
	"agent_session:validateConfiguration":
		"internal read-only config hot-reload preflight, not an independent SDK operation",
	"agent_session:reloadConfiguration":
		"internal transactional config hot-reload publication, not a user-facing SDK control seam",
	"agent_session:getProfileInstalledOverrideState":
		"internal model-profile activation rollback snapshot, not a user-facing SDK control seam",
	"agent_session:restoreProfileInstalledOverrideState":
		"internal model-profile activation rollback restoration, not a user-facing SDK control seam",
	"agent_session:prepareModelSelectionForProfileActivation":
		"internal staged model-selection preparation for profile activation, not a user-facing SDK control seam",
	"agent_session:commitPreparedProfileModelSelection":
		"internal model-selection commit for profile activation, not a user-facing SDK control seam",
	"agent_session:finishPreparedProfileModelSelection":
		"internal post-commit model-selection refresh for profile activation, not a user-facing SDK control seam",
	"agent_session:getDefaultFallbackRuntimeState":
		"internal model-profile transaction snapshot, not a user-facing SDK control seam",
	"agent_session:restoreDefaultFallbackRuntimeState":
		"internal rollback compensation, not a user-facing SDK control seam",
	"agent_session:restoreModelSelectionForRollback":
		"internal rollback compensation, not a user-facing SDK control seam",
	"agent_session:beginModelSelectionUsage":
		"internal model-usage ordering slot for a selection transaction, not a user-facing SDK control seam",
	"agent_session:recordModelSelectionUsage":
		"internal model-usage bookkeeping after a completed selection transaction, not a user-facing SDK control seam",
	"agent_session:materializeActiveDefaultModelProfileAssignment":
		"internal extension selection materialization seam, not a user-facing SDK control seam",
	"agent_session:registerToolSessionCleanup":
		"internal tool lifecycle cleanup registration, not a user-facing SDK control seam",
	"agent_session:registerToolSessionTransitionCleanup":
		"internal tool transition cleanup registration for shared artifact-manager ownership, not a user-facing SDK control seam",
	"agent_session:nextToolChoice": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:setForcedToolChoice": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:getAsyncJobManager": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:getActiveSkillState": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:getActiveSkillPhase": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:isExplicitEmptyToolSelection":
		"internal tool-selection predicate used to preserve the --no-tools boundary, not a user-facing SDK control seam",
	"agent_session:getEffectiveActiveWorkflowSkillState":
		"internal restored-or-live workflow guard for session rescope, not a user-facing SDK control seam",
	"agent_session:refreshEffectiveActiveWorkflowSkillState":
		"internal durable workflow identity refresh before session safety checks, not an independent public SDK operation",
	"agent_session:replaceOwnedMcpManager":
		"internal cwd-rebinding helper for owned MCP authority after move_session, not a user-facing SDK control seam",
	"agent_session:replaceNamedCustomTools":
		"internal cwd-rebinding helper for named custom tools after move_session, not a user-facing SDK control seam",
	"agent_session:replaceSkills":
		"internal cwd-rebinding helper for session skills after move_session, not a user-facing SDK control seam",
	"agent_session:retireWorkspaceTreeForRescope":
		"internal cwd-rebinding helper that retires the cached workspace tree after move_session, not a user-facing SDK control seam",
	"agent_session:getDeepInterviewAskStage":
		"internal AskTool schema-selection accessor, not a user-facing SDK control seam",
	"agent_session:peekQueueInvoker": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:collectQueuedMessages":
		"internal TUI compaction-flush queue ownership tracking, not a user-facing SDK control seam",
	"agent_session:dropQueuedUserInput":
		"internal TUI compaction-flush queue rollback, not a user-facing SDK control seam",
	"agent_session:peekStandingResolveHandler": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:setStandingResolveHandler": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:buildForkContextSeed": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:getHindsightSessionState": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:setHindsightSessionState": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:markPlanCompactAbortPending": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:clearPlanCompactAbortPending": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:enqueueCustomMessageDisplay": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:runMidRunMaintenanceForTests": "test-only maintenance seam, not a user-facing SDK control seam",
	"agent_session:estimateMidRunContextTokensForTests": "test-only estimator seam, not a user-facing SDK control seam",
	"agent_session:activeMidRunBarrierCountForTests": "read-only test seam, not a user-facing SDK control seam",
	"agent_session:activeMidRunMaintenanceCountForTests": "read-only test seam, not a user-facing SDK control seam",
	"agent_session:getPendingNextTurnMessagesForTests": "read-only test seam, not a user-facing SDK control seam",
	"agent_session:queueCoordinatorRuntimeStatePersistForTests":
		"test-only coordinator persistence ordering seam, not a user-facing SDK control seam",
	"agent_session:trackCoordinatorRuntimeStatePersistenceFailuresForTests":
		"test-only coordinator persistence failure observation seam, not a user-facing SDK control seam",
	"agent_session:setCoordinatorRuntimeStateFileForTests":
		"test-only coordinator runtime state file setup seam, not a user-facing SDK control seam",
	"agent_session:getCoordinatorRuntimeStateFileForTests":
		"read-only test-only coordinator runtime state file accessor, not a user-facing SDK control seam",
	"agent_session:awaitCoordinatorRuntimeStatePersistenceForTests":
		"test-only coordinator persistence drain barrier, not a user-facing SDK control seam",
	"agent_session:parkAgentEndForCoordinatorPersistForTests":
		"test-only parked terminal persistence seam, not a user-facing SDK control seam",
	"agent_session:flushParkedAgentEndForCoordinatorPersistForTests":
		"test-only parked terminal flush seam, not a user-facing SDK control seam",
	"agent_session:waitForAgentEndHandlingForTests":
		"test-only SDK terminal-event handler completion barrier, not a user-facing SDK control seam",
	"agent_session:setCancelAndSubmitAbortOutcomeProviderForTests":
		"test-only cancellation seam, not a user-facing SDK control seam",
	"agent_session:discardQueuedAwaitedResult":
		"in-process companion to onQueuedAwaitedResult; requires an owner-local token, not a remote abort operation",
	"agent_session:awaitDisposeCompletion": "in-process teardown join, not a user-facing SDK control seam",
	"agent_session:canReleaseDependenciesAfterDisposeFailure":
		"in-process dependency ownership check requiring the exact disposal error, not a serializable SDK operation",
	"agent_session:setDisposeTimeoutForTests": "test-only disposal timeout seam, not a user-facing SDK control seam",
	"agent_session:getSdkCommandContextForTests":
		"test-only SDK command context accessor for testing SDK extension behavior, not a user-facing SDK control seam",
	"agent_session:trackPostPromptTaskForTests": "test-only post-prompt task seam, not a user-facing SDK control seam",
	"agent_session:requestWorkerIntegrationForTests":
		"test-only worker integration seam, not a user-facing SDK control seam",
	"agent_session:runWithPromptAdmissionForTests":
		"test-only prompt admission seam, not a user-facing SDK control seam",
	"agent_session:getAgentId": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:emitNotice": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:subscribe": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:dispose": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:closeWriterStrict": "internal ACP lifecycle teardown plumbing, not a user-facing control seam",
	"agent_session:disposeChildSubprocesses": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:waitForIdle": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:extendStartupTurnBarrier":
		"internal CLI startup-readiness fence composition, not a user-facing SDK control seam",
	"agent_session:awaitPendingContextTransformations":
		"internal context-transformation lifecycle barrier, not a user-facing SDK control seam",
	"agent_session:noteProviderRequestContextTransform":
		"internal provider request context-transformation audit note, not a user-facing SDK control seam",
	"agent_session:awaitSessionSettlement":
		"internal agent-event settlement barrier, not a user-facing SDK control seam",
	"agent_session:drainAsyncJobDeliveriesForAcp": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:getAsyncDeliveryStateForAcp":
		"internal ACP lifecycle quiescence plumbing, not a user-facing control seam",
	"agent_session:getToolByName": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:getToolForExecution": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:registerForegroundFoldParticipant": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:hasForegroundBashBackgroundRequestHandler":
		"internal accessor/plumbing, not a user-facing control seam",
	"agent_session:requestForegroundBashBackground": "internal accessor/plumbing, not a user-facing SDK control seam",
	"agent_session:onJobFold": "internal fold-event plumbing feeding the bash_folded event frame, not a control seam",

	"agent_session:getSelectedMCPToolNames": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:getActiveMCPToolNames":
		"internal MCP bridge subset used by mode controllers to preserve live selections across tool swaps; not a user-facing SDK control seam",
	"agent_session:hasMCPToolSelectionAuthority":
		"internal MCP-selection authority predicate used by catalog and mode-transition reconciliation; not a user-facing SDK control seam",
	"agent_session:hasCommittedMCPToolSelectionAuthority":
		"internal committed MCP-selection authority predicate used by catalog reconciliation; not a user-facing SDK control seam",
	"agent_session:isToolDiscoveryEnabled": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:getDiscoverableToolSearchIndex": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:getSelectedDiscoveredToolNames": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:activateDiscoveredTools": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:refreshSshTool": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:refreshBaseSystemPrompt": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:refreshMCPTools": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:getExactMcpStatusSnapshot":
		"internal exact-config MCP status accessor used only by the terminal-only /mcp command; its capability is granted only to root interactive --mcp-config sessions, not a public SDK query",
	"agent_session:controlExactMcpServer":
		"internal session-local exact-config MCP suspend/resume/reconnect mutation used only by the terminal-only /mcp command; runtime suppression is not persistent user authority or a public SDK control",
	"agent_session:getSessionMcpStatusSnapshot":
		"internal session-local MCP status accessor for session MCP discovery; not exposed as a public SDK operation",
	"agent_session:getSessionMcpCompletionCandidates":
		"internal session-local MCP server completion candidates derived from status snapshot; not exposed as a public SDK operation",
	"agent_session:controlSessionMcpServer":
		"internal session-local MCP server control mutation for session MCP discovery and connection management; not a public SDK operation",
	"agent_session:refreshGjcSubskillTools": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:buildDisplaySessionContext": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:buildPreparedDisplaySessionContext": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:convertMessagesToLlm": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:prepareSimpleStreamOptions": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:getPlanModeState": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:setPlanModeState": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:getGoalModeState": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:setGoalModeState": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:setSdkPlanModeHandler": "internal host lifecycle plumbing for mode.plan.set",
	"agent_session:getWorkflowGateEmitter": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:getAskAnswerSource": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:setWorkflowGateEmitter": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:markPlanReferenceSent": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:setPlanReferencePath": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:setClientBridge": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:getCheckpointState": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:setCheckpointState": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:sendPlanModeContext": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:sendGoalModeContext": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:resolveRoleModel": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:resolveRoleModelWithThinking": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:setSlashCommands": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:setMCPPromptCommands": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:queueDeferredMessage": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:queueDeferredMessageForTests": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:getContextUsageObservabilityForTests": "test-only observability, not a user-facing control seam",
	"agent_session:getAutoCompactionThresholdTokens":
		"internal compaction-threshold accessor feeding the /context breakdown; exposed through context.get, not an independent SDK operation",
	"agent_session:resolvePromptSkillInvocation":
		"internal prompt-dispatch classifier shared with interactive title seeding, not a user-facing control seam",
	"agent_session:isLocallyHandledSlashCommand":
		"internal slash-command classifier that keeps command text out of title seeding, not a user-facing control seam",
	"agent_session:purgeQueuedCustomMessages": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:clearQueue": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:popLastQueuedMessage": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:cancelAndSubmit": "interactive queue transaction plumbing, not an independent SDK control seam",
	"agent_session:applyCompactionPostAppendForTests": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:continuePersistedHistory": "internal startup lifecycle plumbing, not a user-facing control seam",
	"agent_session:promoteRecoveryHydrationAfterOwnershipReadyFence":
		"internal owner-recovery authority transition after a durable writer fence, never a user-facing SDK operation",
	"agent_session:restoreFromMemoryGuardCheckpoint":
		"internal owner-recovery staged restore builder after durable claims/fencing, never a user-facing SDK operation",
	"agent_session:setActiveModelProfile": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:getActiveModelProfile": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:getUserModelSelectionRevision":
		"internal session-scoped model selection revision tracking behind the reviewed model.set seam, not an independent public SDK operation",
	"agent_session:getUserCanonicalVariantSelection":
		"internal session-scoped model variant selection state behind the reviewed model.set seam, not an independent public SDK operation",
	"agent_session:markUserModelSelection":
		"internal session-scoped model selection revision marker behind the reviewed model.set seam, not an independent public SDK operation",
	"agent_session:clearSessionOnlyModelProfileState":
		"internal session-scoped profile lifecycle plumbing behind the reviewed model.set seam, not an independent public SDK operation",
	"agent_session:noteProfileInstalledOverrides":
		"internal session-scoped profile lifecycle plumbing behind the reviewed model.set seam, not an independent public SDK operation",
	"agent_session:clearProfileInstalledOverrides":
		"internal session-scoped profile lifecycle plumbing behind the reviewed model.set seam, not an independent public SDK operation",
	"agent_session:getProfileInstalledOverrideKeys":
		"internal session-scoped profile lifecycle accessor behind the reviewed model.set seam, not an independent public SDK operation",
	"agent_session:getSessionDefaultModelSelector": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:recordResumeDefaultModel": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:resolveConfiguredDefaultModel": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:setModelTemporary": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:setModelTemporaryForControl":
		"internal Telegram control wrapper over the reviewed model.set seam, not an independent public SDK operation",
	"agent_session:hasSessionAgentModelOverride": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:getSessionAgentModelOverrideState": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:retireSessionAgentModelOverrides":
		"internal session-lifecycle plumbing for agent-model overrides, not an independent public SDK operation",
	"agent_session:restoreSessionAgentModelOverrides":
		"internal rollback plumbing for agent-model overrides, not an independent public SDK operation",
	"agent_session:getThinkingLevelMutationRevision":
		"internal revision fence for thinking-level rollback, not a user-facing control seam",
	"agent_session:withMcpControlAdmission":
		"internal Host-JS admission wrapper for session MCP mutations, not an independent public SDK operation",
	"agent_session:withSdkControlMutation":
		"internal session admission wrapper for the reviewed config.patch seam, not an independent public SDK operation",
	"agent_session:setThinkingLevelForControl":
		"internal Telegram control wrapper over the reviewed thinking.set seam, not an independent public SDK operation",
	"agent_session:getThinkingScopeForControl":
		"internal Telegram control status accessor, not a user-facing SDK operation seam",
	"agent_session:getThinkingVisibility":
		"internal extension and Telegram display accessor, not a user-facing SDK operation seam",
	"agent_session:setThinkingVisibility": "internal extension display mutation without a public SDK registry operation",
	"agent_session:setThinkingVisibilityForControl":
		"internal Telegram control wrapper over display state, not an independent public SDK operation",
	"agent_session:fetchUsageReportsForControl":
		"internal Telegram control wrapper over the reviewed usage.get seam, not an independent public SDK operation",
	"agent_session:cycleRoleModels": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:getRoleModelCycleCandidateCount": "internal role-model display accessor, not a user-facing SDK seam",
	"agent_session:isFastModeEnabled": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:isFastForProvider": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:isFastForSubagentProvider": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:isFastModeActive": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:isUltrafastForProvider": "internal tier display accessor, not a user-facing control seam",
	"agent_session:isUltrafastForSubagentProvider": "internal tier display accessor, not a user-facing control seam",
	"agent_session:isUltrafastActive": "internal tier display accessor, not a user-facing control seam",
	"agent_session:getAvailableThinkingLevels": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:abortCompaction": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:runIdleCompaction": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:abortBranchSummary": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:abortHandoff": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:abortPromptAndWait":
		"internal SDK prompt-terminalization resource fence over a host-captured run handle, not an independent public SDK control seam",
	"agent_session:prepareContributionPrep": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:setResourceSampler": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:setRetainedMemorySampler": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:createBtwConversationScope":
		"internal privacy-scoped side-chat snapshot factory, not a user-facing SDK control seam",
	"agent_session:releaseBtwConversationScope":
		"internal side-chat snapshot lifetime cleanup, not a user-facing SDK control seam",
	"agent_session:observeMainProviderStream":
		"internal main provider dispatch observation hook, not a user-facing SDK control seam",
	"agent_session:resolveRequestOAuthCredential":
		"internal OAuth dispatch provenance capture, not a user-facing SDK control seam",
	"agent_session:recordBashResult": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:executePython": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:assertEvalExecutionAllowed": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:promptCustomMessage": "internal custom-message plumbing, not a user-facing SDK control seam",
	"agent_session:sendCustomMessage": "internal custom-message plumbing, not a user-facing SDK control seam",
	"agent_session:trackEvalExecution": "internal execution bookkeeping, not a user-facing SDK control seam",
	"agent_session:recordPythonResult": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:abortEval": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:respondAsBackground": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:emitIrcRelayObservation": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:emitSubagentSteerObservation": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:emitSubagentSteerRelayObservation": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:navigateTree": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:restoreTreeLeaf":
		"internal exact-cursor restoration primitive behind the reviewed SDK captureSessionView/restoreSessionView surface; not an independent public SDK operation",
	"agent_session:hasCopyCandidateAssistantMessage": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:getLastVisibleHandoffText": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:hasExtensionHandlers": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:registerBeforeAgentStartContributor": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:setSdkPermissionProvider": "internal reverse-provider plumbing, not a user-facing SDK control seam",
	"agent_session:beginTemporaryProviderSessionScope":
		"internal temporary model/provider restoration scope, not a user-facing SDK control seam",
	"agent_session:restoreTemporaryProviderSessionScope":
		"internal temporary model/provider restoration scope, not a user-facing SDK control seam",
	"agent_session:commitTemporaryProviderSessionScope":
		"internal temporary model/provider restoration scope, not a user-facing SDK control seam",
	"agent_session:getConfiguredModelChain":
		"internal profile and fallback-chain state, not a user-facing SDK control seam",
	"agent_session:setConfiguredModelChain":
		"internal profile and fallback-chain state, not a user-facing SDK control seam",
	"agent_session:setDefaultFallbackRuntimeModel":
		"internal fallback runtime bookkeeping, not a user-facing SDK control seam",
	"agent_session:installRecoveredDefaultFallbackChain":
		"internal recovered fallback-chain installation during session startup, not a user-facing SDK control seam",
	"agent_session:markStartupRecoveryBindingsRequired":
		"internal startup recovery binding marker, not a user-facing SDK control seam",
	"agent_session:hasRecoveredDefaultFallbackChain":
		"internal recovered fallback-chain state query, not a user-facing SDK control seam",
	"agent_session:setCredentialPin":
		"interactive session-scoped OAuth account selector mutation behind the locked /credential and OAuth selector surfaces; the public SDK has no credential-selection operation and must not gain credential authority implicitly",
	"agent_session:setCredentialAuto":
		"interactive session-scoped OAuth AUTO-ranking mutation behind the locked /credential and OAuth selector surfaces; the public SDK has no credential-selection operation and must not gain credential authority implicitly",
	"agent_session:seedDefaultFallbackResolution":
		"internal fallback resolution bookkeeping, not a user-facing SDK control seam",
	"agent_session:syncEagerDelegation":
		"internal profile-derived eager delegation synchronization, not a user-facing SDK control seam",
	"agent_session:submitUserMessage":
		"public in-process embedder lifecycle API; direct handle surface, not an SDK transport operation",
	"agent_session:generateAutoSessionTitle":
		"public in-process embedder title lifecycle API; no automatic title-generation transport operation is admitted",
	"agent_session:setDefaultModelProfileForControl":
		"internal control wrapper behind the reviewed model.set seam (session-scoped synthetic gajae-code selection), not an independent public SDK operation",
	"agent_session:getAgentModelOverrides": "internal accessor/plumbing, not a user-facing control seam",
	"agent_session:getBackgroundActivity":
		"internal in-process observer for the Herdr pane reporter; job state is exposed through runtime.jobs.list, not an SDK control seam",
	"agent_session:setSessionAgentModelSelection":
		"internal agent-model selection plumbing behind the reviewed model selection seams, not an independent public SDK operation",
	"agent_session:appendCustomEntryForSession":
		"internal session transcript append for in-process extension and controller writers, not a user-facing SDK control seam",
	"agent_session:appendCustomEntryInBackground":
		"internal session transcript append from synchronous in-process call sites, not a user-facing SDK control seam",
	"agent_session:appendMessageInBackground":
		"internal session transcript append from synchronous in-process call sites, not a user-facing SDK control seam",
	"agent_session:appendMessageForSession":
		"internal session transcript append for in-process writers, not a user-facing SDK control seam",
	"agent_session:appendSessionRecapForSession":
		"internal session recap append behind the reviewed session recap surfaces, not an independent public SDK operation",
	"agent_session:appendLabelChangeInBackground":
		"internal session label append for the local TUI tree navigator, not a user-facing SDK control seam",
	"agent_session:appendModeChangeInBackground":
		"internal session mode-change append for plan/goal mode persistence, not a user-facing SDK control seam",
	"agent_session:setThinkingLevelForSession":
		"internal non-operator session-only thinking follow (plan mode, model assignment) over the reviewed thinking.set seam, not an independent public SDK operation",
};
/** Maps reviewed source seams to registry SDK operation IDs. */
const SEAM_TO_SDK: Readonly<Record<string, string>> = {
	"agent_session:prompt": "turn.prompt",
	"agent_session:steer": "turn.steer",
	"agent_session:followUp": "turn.follow_up",
	"agent_session:abort": "turn.abort",
	"agent_session:newSession": "session.new",
	"agent_session:fork": "session.fork",
	"agent_session:clearContext": "context.clear",
	"agent_session:setSessionName": "session.rename",
	"agent_session:setModel": "model.set",
	"agent_session:bindStartupModelForControl": "model.startup_bind",
	"agent_session:setDefaultModelSelection": "model.select",
	"agent_session:setDefaultModelProfileForControl": "model.profile.select",
	"agent_session:getAgentModelOverrides": "model.roles.get",
	"agent_session:setSessionAgentModelSelection": "model.role.set",

	"agent_session:activateModelProfileForControl": "model.profile.set",
	"agent_session:cycleModel": "model.cycle",
	"agent_session:setThinkingLevel": "thinking.set",
	"agent_session:cycleThinkingLevel": "thinking.cycle",
	"agent_session:setSteeringMode": "queue.steering_mode.set",
	"agent_session:setFollowUpMode": "queue.follow_up_mode.set",
	"agent_session:setToolInterruptPolicy": "queue.tool_interrupt_policy.set",
	"agent_session:compact": "compaction.run",
	"agent_session:setAutoCompactionEnabled": "compaction.auto.set",
	"agent_session:setAutoRetryEnabled": "retry.auto.set",
	"agent_session:abortRetry": "retry.abort",
	"agent_session:retry": "retry.last",
	"agent_session:retryNow": "retry.now",
	"agent_session:setActiveToolsByName": "tools.active.set",
	"agent_session:removeQueuedMessageForEditing": "queue.message.remove",
	"agent_session:moveQueuedMessageForEditing": "queue.message.move",
	"agent_session:executeBash": "bash.execute",
	"agent_session:abortBash": "bash.abort",
	"agent_session:requestForegroundBashBackgroundOutcome": "bash.background",
	"agent_session:switchSession": "session.switch",
	"agent_session:branch": "session.branch",
	"agent_session:handoff": "session.handoff",
	"agent_session:exportToHtml": "session.export_html",
	// The `/btw` ephemeral side question is a public SDK control (`btw.ask`): the
	// private seam answers from the live session context and persists nothing.
	"agent_session:runEphemeralTurn": "btw.ask",
	"agent_session:joinBtwTurnsForControl": "btw.ask",
	"agent_session:getAvailableModels": "models.list/current",
	"agent_session:getSdkConfigItems": "config.list/get",
	"agent_session:getActiveToolNames": "tools.list",
	"agent_session:getQueuedMessages": "queue.messages.list",
	"agent_session:getTodoPhases": "todo.list",
	"agent_session:getContextUsage": "context.get",
	"agent_session:getTranscript": "transcript.list",
	"agent_session:getTranscriptBody": "transcript.body",
	"agent_session:getSessionStats": "session.stats",
	"agent_session:getLastAssistantMessage": "session.last_assistant",
	"agent_session:getUserMessagesForBranching": "session.branch_candidates",
	"agent_session:getAsyncJobSnapshot": "runtime.jobs.list",
	"agent_session:fetchUsageReports": "usage.get",
	"agent_session:setTodoPhases": "todo.replace",
	"agent_session:getQueuedMessageEntries": "queue.messages.list",
	"agent_session:getAllToolNames": "tools.list",
	"agent_session:getDiscoverableTools": "tools.list",
	"agent_session:sendUserMessage": "turn.steer",
	"agent_session:reload": "runtime.reload",
	"agent_session:setSdkPermissionMode": "permission_mode.set",
	"agent_session:invokeSkill": "skill.invoke",
	"agent_session:setSdkPlanMode": "mode.plan.set",
	"agent_session:operateGoal": "mode.goal.operate",
	"agent_session:setServiceTier": "service_tier.set",
	"agent_session:setFastMode": "service_tier.set",
	"agent_session:toggleFastMode": "service_tier.set",
	"agent_session:getLastAssistantText": "session.last_assistant",
	"agent_session:formatSessionAsText": "transcript.body",
	"agent_session:formatCompactContext": "context.get",
	"slash_command:goal": "mode.goal.operate",
	"slash_command:model": "model.set",
	"slash_command:effort": "thinking.set",
	"slash_command:fast": "service_tier.set",
	"slash_command:export": "session.export_html",
	"slash_command:dump": "transcript.body",
	"slash_command:session": "session.list",
	"slash_command:jobs": "runtime.jobs.list",
	"slash_command:context": "context.get",
	"slash_command:progress": "session.progress",
	"slash_command:usage": "usage.get",
	"slash_command:tools": "tools.list",
	"slash_command:login": "auth.login",
	"slash_command:clear": "context.clear",
	"slash_command:new": "session.new",
	// `/fork` opens the user-prompt selector, which commits via
	// `session.branch(entryId)` (selector-controller.ts). Despite the command and
	// keybinding name, it is NOT the exact-state `session.fork` operation.
	"slash_command:fork": "session.branch",
	"slash_command:compact": "compaction.run",
	"slash_command:handoff": "session.handoff",
	"slash_command:resume": "session.resume",
	"slash_command:retry": "retry.last",
	"slash_command:background": "bash.background",
	"slash_command:rename": "session.rename",
	"slash_command:move": "session.cwd.move",
};

/** Genuine action seams awaiting a reviewed registry mapping or exclusion. */
const PENDING_REVIEW: Readonly<Record<string, string>> = {};

function lockedExclusion(sourceId: string): string | undefined {
	return LOCKED_EXCLUSIONS[sourceId];
}

export type SourceKind = "registry" | "controller" | "agent_session" | "slash_command" | "acp" | "locked_exclusion";
export interface SourceSeam {
	sourceId: string;
	sourceFile: string;
	sourceKind: SourceKind;
}
interface IncludedInventoryRecord {
	sourceId: string;
	sourceFile: string;
	sourceKind: SourceKind;
	decision: "include";
	sdkId: string;
	adapterMappings: Operation["adapterDispositions"];
	testIds: string[];
}

interface ExcludedInventoryRecord {
	sourceId: string;
	sourceFile: string;
	sourceKind: SourceKind;
	decision: "exclude";
	rationale: string;
	exclusionMetadata: {
		adapterMappings: "not_applicable";
		testIds: "not_applicable";
	};
}

type InventoryRecord = IncludedInventoryRecord | ExcludedInventoryRecord;

function repoPath(file: string): string {
	return path.relative(repoRoot, file).split(path.sep).join("/");
}

/** Controller seam adapter. Semantic IDs never depend on line numbers. */
function collectCaseSeams(source: string, prefix: string): string[] {
	return [...source.matchAll(/case\s+["']([^"']+)["']/g)].map(match => `${prefix}:${match[1]}`);
}

export function scanSlashCommands(sourceText: string): string[] {
	const anchor = "const BUILTIN_SLASH_COMMAND_REGISTRY";
	const anchorIndex = sourceText.indexOf(anchor);
	if (anchorIndex === -1) throw new Error(`SDK operation inventory scanner: required anchor ${anchor} was not found.`);
	const builtinRegistry = sourceText.slice(anchorIndex);
	return [...builtinRegistry.matchAll(/^\t\tname:\s*["']([^"']+)["']/gm)].map(match => `slash_command:${match[1]}`);
}

type TokenKind = "identifier" | "number" | "punctuation" | "string" | "template";
type Token = {
	kind: TokenKind;
	text: string;
	value?: string;
	hasSubstitution?: boolean;
};

const METHOD_MODIFIERS = new Set([
	"public",
	"protected",
	"private",
	"static",
	"override",
	"abstract",
	"declare",
	"readonly",
]);

function isIdentifierStart(char: string): boolean {
	return (char >= "a" && char <= "z") || (char >= "A" && char <= "Z") || char === "_" || char === "$";
}

function isIdentifierPart(char: string): boolean {
	return isIdentifierStart(char) || (char >= "0" && char <= "9");
}

function skipLineComment(sourceText: string, start: number): number {
	const newline = sourceText.indexOf("\n", start + 2);
	return newline === -1 ? sourceText.length : newline + 1;
}

function skipBlockComment(sourceText: string, start: number): number {
	const end = sourceText.indexOf("*/", start + 2);
	return end === -1 ? sourceText.length : end + 2;
}

function decodeEscape(sourceText: string, index: number): { next: number; value: string } {
	const char = sourceText[index];
	if (char === undefined) return { next: index, value: "" };
	const simpleEscapes: Readonly<Record<string, string>> = {
		b: "\b",
		f: "\f",
		n: "\n",
		r: "\r",
		t: "\t",
		v: "\v",
		"0": "\0",
	};
	if (char in simpleEscapes) return { next: index + 1, value: simpleEscapes[char]! };
	if (char === "\r") return { next: sourceText[index + 1] === "\n" ? index + 2 : index + 1, value: "" };
	if (char === "\n") return { next: index + 1, value: "" };
	if (char === "x") {
		const code = Number.parseInt(sourceText.slice(index + 1, index + 3), 16);
		return { next: index + 3, value: Number.isNaN(code) ? "" : String.fromCodePoint(code) };
	}
	if (char === "u") {
		const braced = sourceText[index + 1] === "{";
		const end = braced ? sourceText.indexOf("}", index + 2) : index + 5;
		const hex = braced ? sourceText.slice(index + 2, end) : sourceText.slice(index + 1, end);
		const code = Number.parseInt(hex, 16);
		return {
			next: braced ? (end === -1 ? index + 2 : end + 1) : end,
			value: Number.isNaN(code) ? "" : String.fromCodePoint(code),
		};
	}
	return { next: index + 1, value: char };
}

function readQuotedToken(sourceText: string, start: number): { next: number; value: string } {
	const quote = sourceText[start]!;
	let value = "";
	let index = start + 1;
	while (index < sourceText.length) {
		const char = sourceText[index]!;
		if (char === quote) return { next: index + 1, value };
		if (char === "\\") {
			const escapeSequence = decodeEscape(sourceText, index + 1);
			value += escapeSequence.value;
			index = escapeSequence.next;
			continue;
		}
		value += char;
		index++;
	}
	return { next: index, value };
}

function skipRegularExpression(sourceText: string, start: number): number {
	let inCharacterClass = false;
	for (let index = start + 1; index < sourceText.length; index++) {
		const char = sourceText[index]!;
		if (char === "\\") {
			index++;
			continue;
		}
		if (char === "[") inCharacterClass = true;
		else if (char === "]") inCharacterClass = false;
		else if (char === "/" && !inCharacterClass) {
			index++;
			while (isIdentifierPart(sourceText[index] ?? "")) index++;
			return index;
		} else if (char === "\n" || char === "\r") return index;
	}
	return sourceText.length;
}

function tokenCanPrecedeRegularExpression(token: Token | undefined): boolean {
	return (
		!token ||
		["(", "[", "{", "=", ":", ",", ";", "!", "?", "&&", "||", "=>", "return", "case", "throw"].includes(token.text)
	);
}

function skipTemplateExpression(sourceText: string, start: number): number {
	let depth = 1;
	for (let index = start; index < sourceText.length; index++) {
		const char = sourceText[index]!;
		if (char === "'" || char === '"') {
			index = readQuotedToken(sourceText, index).next - 1;
			continue;
		}
		if (char === "`") {
			index = readTemplateToken(sourceText, index).next - 1;
			continue;
		}
		if (char === "/" && sourceText[index + 1] === "/") {
			index = skipLineComment(sourceText, index) - 1;
			continue;
		}
		if (char === "/" && sourceText[index + 1] === "*") {
			index = skipBlockComment(sourceText, index) - 1;
			continue;
		}
		if (char === "{") depth++;
		else if (char === "}" && --depth === 0) return index + 1;
	}
	return sourceText.length;
}

function readTemplateToken(
	sourceText: string,
	start: number,
): { next: number; value: string; hasSubstitution: boolean } {
	let hasSubstitution = false;
	let index = start + 1;
	let value = "";
	while (index < sourceText.length) {
		const char = sourceText[index]!;
		if (char === "`") return { next: index + 1, value, hasSubstitution };
		if (char === "\\") {
			const escapeSequence = decodeEscape(sourceText, index + 1);
			value += escapeSequence.value;
			index = escapeSequence.next;
			continue;
		}
		if (char === "$" && sourceText[index + 1] === "{") {
			hasSubstitution = true;
			index = skipTemplateExpression(sourceText, index + 2);
			continue;
		}
		value += char;
		index++;
	}
	return { next: index, value, hasSubstitution };
}

function tokenize(sourceText: string): Token[] {
	const tokens: Token[] = [];
	for (let index = 0; index < sourceText.length; ) {
		const char = sourceText[index]!;
		if (/\s/.test(char)) {
			index++;
			continue;
		}
		if (char === "/" && sourceText[index + 1] === "/") {
			index = skipLineComment(sourceText, index);
			continue;
		}
		if (char === "/" && sourceText[index + 1] === "*") {
			index = skipBlockComment(sourceText, index);
			continue;
		}
		if (char === "'" || char === '"') {
			const token = readQuotedToken(sourceText, index);
			tokens.push({ kind: "string", text: sourceText.slice(index, token.next), value: token.value });
			index = token.next;
			continue;
		}
		if (char === "`") {
			const token = readTemplateToken(sourceText, index);
			tokens.push({
				kind: "template",
				text: sourceText.slice(index, token.next),
				value: token.value,
				hasSubstitution: token.hasSubstitution,
			});
			index = token.next;
			continue;
		}
		if (char === "/" && tokenCanPrecedeRegularExpression(tokens.at(-1))) {
			index = skipRegularExpression(sourceText, index);
			continue;
		}
		if (isIdentifierStart(char)) {
			const start = index++;
			while (isIdentifierPart(sourceText[index] ?? "")) index++;
			tokens.push({ kind: "identifier", text: sourceText.slice(start, index) });
			continue;
		}
		if (char >= "0" && char <= "9") {
			const start = index++;
			while (/[0-9A-Za-z._]/.test(sourceText[index] ?? "")) index++;
			tokens.push({ kind: "number", text: sourceText.slice(start, index) });
			continue;
		}
		const punctuation =
			sourceText.slice(index, index + 3) === "..."
				? "..."
				: sourceText.slice(index, index + 2) === "=>"
					? "=>"
					: char;
		tokens.push({ kind: "punctuation", text: punctuation });
		index += punctuation.length;
	}
	return tokens;
}

function matchingToken(tokens: readonly Token[], start: number, open: string, close: string): number | undefined {
	if (tokens[start]?.text !== open) return undefined;
	let depth = 0;
	for (let index = start; index < tokens.length; index++) {
		if (tokens[index]!.text === open) depth++;
		else if (tokens[index]!.text === close && --depth === 0) return index;
	}
	return undefined;
}

function skipTypeParameters(tokens: readonly Token[], start: number): number {
	if (tokens[start]?.text !== "<") return start;
	let depth = 0;
	for (let index = start; index < tokens.length; index++) {
		if (tokens[index]!.text === "<") depth++;
		else if (tokens[index]!.text === ">" && --depth === 0) return index + 1;
	}
	return start;
}

function isMemberName(token: Token | undefined): boolean {
	return token?.kind === "identifier" || token?.kind === "string" || token?.kind === "number";
}

function memberName(token: Token): string | undefined {
	return token.kind === "string"
		? token.value
		: token.kind === "identifier" || token.kind === "number"
			? token.text
			: undefined;
}

function skipDecorators(tokens: readonly Token[], start: number): number {
	let index = start;
	while (tokens[index]?.text === "@") {
		index++;
		if (tokens[index]?.kind !== "identifier") return index;
		index++;
		while (tokens[index]?.text === "." && tokens[index + 1]?.kind === "identifier") index += 2;
		index = skipTypeParameters(tokens, index);
		if (tokens[index]?.text === "(") {
			const close = matchingToken(tokens, index, "(", ")");
			if (close === undefined) return tokens.length;
			index = close + 1;
		}
	}
	return index;
}

function memberEnd(tokens: readonly Token[], start: number, classEnd: number): number {
	for (let index = start; index < classEnd; index++) {
		if (tokens[index]!.text === ";") return index + 1;
		if (tokens[index]!.text === "{") {
			const close = matchingToken(tokens, index, "{", "}");
			return close === undefined ? classEnd : close + 1;
		}
	}
	return classEnd;
}

function nextMemberStart(tokens: readonly Token[], start: number, classEnd: number): number {
	let braceDepth = 0;
	let bracketDepth = 0;
	let parenDepth = 0;
	for (let index = start; index < classEnd; index++) {
		const token = tokens[index]!.text;
		if (token === "(") parenDepth++;
		else if (token === ")" && parenDepth > 0) parenDepth--;
		else if (token === "[") bracketDepth++;
		else if (token === "]" && bracketDepth > 0) bracketDepth--;
		else if (token === "{") braceDepth++;
		else if (token === "}" && braceDepth > 0) {
			braceDepth--;
			if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) return index + 1;
		} else if (token === ";" && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) return index + 1;
	}
	return classEnd;
}

type MethodDeclaration = { end: number; name?: string };

type ParsedMemberName = { computed: boolean; end: number; name?: string };

function parseMemberName(tokens: readonly Token[], start: number): ParsedMemberName | undefined {
	const direct = tokens[start];
	if (isMemberName(direct)) return { computed: false, end: start + 1, name: memberName(direct!) };
	if (direct?.text !== "[" || tokens[start + 2]?.text !== "]") return undefined;
	const computed = tokens[start + 1];
	if (computed?.kind === "string" || computed?.kind === "number") {
		return { computed: true, end: start + 3, name: memberName(computed) };
	}
	if (computed?.kind === "template" && !computed.hasSubstitution) {
		return { computed: true, end: start + 3, name: computed.value };
	}
	return undefined;
}

function scanMethodDeclaration(
	tokens: readonly Token[],
	start: number,
	classEnd: number,
): MethodDeclaration | undefined {
	let index = skipDecorators(tokens, start);
	while (tokens[index]?.kind === "identifier" && METHOD_MODIFIERS.has(tokens[index]!.text)) index++;
	if (tokens[index]?.text === "async" && tokens[index + 1]?.text !== "(") index++;
	if (tokens[index]?.text === "*") index++;
	const candidate = tokens[index];
	if (candidate?.text === "get" || candidate?.text === "set") {
		const accessor = parseMemberName(tokens, index + 1);
		if (!accessor) return undefined;
		const accessorEnd = skipTypeParameters(tokens, accessor.end);
		if (tokens[accessorEnd]?.text !== "(") return undefined;
		const close = matchingToken(tokens, accessorEnd, "(", ")");
		if (close === undefined) return undefined;
		return {
			end: memberEnd(tokens, close + 1, classEnd),
			name: accessor.name?.endsWith("ForTests") ? accessor.name : undefined,
		};
	}

	const method = parseMemberName(tokens, index);
	if (!method) return undefined;
	const afterName = skipTypeParameters(tokens, method.end);
	if (tokens[afterName]?.text !== "(") return undefined;
	const close = matchingToken(tokens, afterName, "(", ")");
	if (close === undefined) return undefined;
	return {
		end: memberEnd(tokens, close + 1, classEnd),
		name: method.computed && !method.name?.endsWith("ForTests") ? undefined : method.name,
	};
}

export function scanAgentSessionMethods(sourceText: string): string[] {
	const tokens = tokenize(sourceText);
	for (let index = 0; index < tokens.length - 2; index++) {
		if (tokens[index]!.text !== "class" || tokens[index + 1]?.text !== "AgentSession") continue;
		let angleDepth = 0;
		let bodyStart: number | undefined;
		for (let bodyIndex = index + 2; bodyIndex < tokens.length; bodyIndex++) {
			if (tokens[bodyIndex]!.text === "<") angleDepth++;
			else if (tokens[bodyIndex]!.text === ">" && angleDepth > 0) angleDepth--;
			else if (tokens[bodyIndex]!.text === ";" && angleDepth === 0) break;
			else if (tokens[bodyIndex]!.text === "{" && angleDepth === 0) {
				bodyStart = bodyIndex;
				break;
			}
		}
		if (bodyStart === undefined)
			throw new Error("SDK operation inventory scanner: AgentSession class is missing its opening body delimiter.");
		const bodyEnd = matchingToken(tokens, bodyStart, "{", "}");
		if (bodyEnd === undefined)
			throw new Error("SDK operation inventory scanner: AgentSession class body is unbalanced.");

		const methods: string[] = [];
		const seenMethods = new Set<string>();
		for (let memberStart = bodyStart + 1; memberStart < bodyEnd; ) {
			const declaration = scanMethodDeclaration(tokens, memberStart, bodyEnd);
			if (declaration) {
				if (declaration.name) {
					const sourceId = `agent_session:${declaration.name}`;
					if (!seenMethods.has(sourceId)) {
						seenMethods.add(sourceId);
						methods.push(sourceId);
					}
				}
				memberStart = Math.max(memberStart + 1, declaration.end);
				continue;
			}
			memberStart = Math.max(memberStart + 1, nextMemberStart(tokens, memberStart, bodyEnd));
		}
		return methods;
	}
	throw new Error("SDK operation inventory scanner: required AgentSession class declaration was not found.");
}

export function scanAcpMethods(sourceText: string): string[] {
	const tokens = tokenize(sourceText);
	const methods: string[] = [];
	for (let index = 0; index < tokens.length - 4; index++) {
		if (tokens[index]!.text !== "switch" || tokens[index + 1]?.text !== "(") continue;
		const expressionEnd = matchingToken(tokens, index + 1, "(", ")");
		if (
			expressionEnd === undefined ||
			expressionEnd !== index + 3 ||
			tokens[index + 2]?.text !== "method" ||
			tokens[expressionEnd + 1]?.text !== "{"
		)
			continue;
		const switchEnd = matchingToken(tokens, expressionEnd + 1, "{", "}");
		if (switchEnd === undefined) continue;
		let braceDepth = 0;
		for (let caseIndex = expressionEnd + 2; caseIndex < switchEnd; caseIndex++) {
			const token = tokens[caseIndex]!;
			if (braceDepth === 0 && token.text === "case") {
				const label = tokens[caseIndex + 1];
				if (
					(label?.kind === "string" || (label?.kind === "template" && !label.hasSubstitution)) &&
					tokens[caseIndex + 2]?.text === ":"
				)
					methods.push(`acp:${label.value}`);
			}
			if (token.text === "{") braceDepth++;
			else if (token.text === "}" && braceDepth > 0) braceDepth--;
		}
	}
	return methods;
}

async function scanSeams(): Promise<SourceSeam[]> {
	const root = process.env.GJC_SDK_SEAM_SCAN_ROOT;
	if (root) {
		const files = await fs.readdir(root, { recursive: true });
		const seams: SourceSeam[] = [];
		for (const relative of files) {
			if (typeof relative !== "string" || !relative.endsWith(".ts")) continue;
			const file = path.join(root, relative);
			for (const sourceId of collectCaseSeams(await Bun.file(file).text(), `controller:${relative}`))
				seams.push({ sourceId, sourceFile: file, sourceKind: "controller" });
		}
		return seams;
	}

	const builtinFile = path.join(repoRoot, "packages/coding-agent/src/slash-commands/builtin-registry.ts");
	const sessionFile = path.join(repoRoot, "packages/coding-agent/src/session/agent-session.ts");
	const acpFile = path.join(repoRoot, "packages/coding-agent/src/modes/acp/acp-agent.ts");
	const [builtinSource, sessionSource, acpSource] = await Promise.all([
		Bun.file(builtinFile).text(),
		Bun.file(sessionFile).text(),
		Bun.file(acpFile).text(),
	]);
	return [
		...scanSlashCommands(builtinSource).map(sourceId => ({
			sourceId,
			sourceFile: repoPath(builtinFile),
			sourceKind: "slash_command" as const,
		})),
		...scanAgentSessionMethods(sessionSource).map(sourceId => ({
			sourceId,
			sourceFile: repoPath(sessionFile),
			sourceKind: "agent_session" as const,
		})),
		...scanAcpMethods(acpSource).map(sourceId => ({
			sourceId,
			sourceFile: repoPath(acpFile),
			sourceKind: "acp" as const,
		})),
	];
}

function generatedRecords(seams: Awaited<ReturnType<typeof scanSeams>>): InventoryRecord[] {
	const records: InventoryRecord[] = OPERATIONS.map(operation => ({
		sourceId: `registry:${operation.id}`,
		sourceFile: "packages/coding-agent/src/sdk/protocol/operation-registry.ts",
		sourceKind: "registry" as const,
		decision: "include" as const,
		sdkId: operation.sdkId,
		adapterMappings: operation.adapterDispositions,
		testIds: operation.testIds,
	}));
	for (const seam of seams) {
		const sdkId = SEAM_TO_SDK[seam.sourceId];
		const rationale = lockedExclusion(seam.sourceId);
		if (!sdkId && !rationale) continue;
		if (!sdkId) {
			if (!rationale) continue;
			records.push({
				...seam,
				decision: "exclude",
				rationale,
				exclusionMetadata: { adapterMappings: "not_applicable", testIds: "not_applicable" },
			});
			continue;
		}
		const operation = OPERATIONS.find(candidate => candidate.sdkId === sdkId);
		if (!operation) throw new Error(`SEAM_TO_SDK maps ${seam.sourceId} to unknown SDK ID: ${sdkId}`);
		records.push({
			...seam,
			decision: "include",
			sdkId,
			adapterMappings: operation.adapterDispositions,
			testIds: operation.testIds,
		});
	}
	return records;
}

function validateRegistry(records: InventoryRecord[]): string[] {
	const errors: string[] = [];
	const ids = new Set<string>();
	const sdkIds = new Set<string>();
	const sourceIds = new Set<string>();
	for (const operation of OPERATIONS) {
		if (ids.has(operation.id)) errors.push(`Duplicate operation ID: ${operation.id}`);
		ids.add(operation.id);
		const operationKey = `${operation.kind}:${operation.sdkId}`;
		if (sdkIds.has(operationKey)) errors.push(`Duplicate sdkId in ${operation.kind}: ${operation.sdkId}`);
		sdkIds.add(operationKey);
		if (ADAPTERS.some(adapter => !operation.adapterDispositions[adapter]))
			errors.push(`${operation.id} is missing adapter dispositions.`);
		if (operation.testIds.length === 0) errors.push(`${operation.id} is missing test IDs.`);
	}
	for (const record of records) {
		if (sourceIds.has(record.sourceId)) errors.push(`Duplicate source seam: ${record.sourceId}`);
		sourceIds.add(record.sourceId);
		if (record.decision === "exclude") {
			if (!record.rationale) errors.push(`${record.sourceId} exclusion lacks a locked rationale.`);
			if (
				record.exclusionMetadata.adapterMappings !== "not_applicable" ||
				record.exclusionMetadata.testIds !== "not_applicable"
			)
				errors.push(
					`${record.sourceId} exclusion metadata must mark adapter mappings and test IDs as not applicable.`,
				);
			continue;
		}
		if (ADAPTERS.some(adapter => !record.adapterMappings[adapter]))
			errors.push(`${record.sourceId} is missing adapter mappings.`);
		if (record.testIds.length === 0) errors.push(`${record.sourceId} is missing test IDs.`);
	}
	return errors;
}

export function pendingReviewErrors(seams: readonly Pick<SourceSeam, "sourceId">[]): string[] {
	return seams
		.filter(seam => !SEAM_TO_SDK[seam.sourceId] && !lockedExclusion(seam.sourceId))
		.map(seam => `Pending review source seam: ${seam.sourceId}. Add it to SEAM_TO_SDK or LOCKED_EXCLUSIONS.`);
}

async function check(records: InventoryRecord[], seams: Awaited<ReturnType<typeof scanSeams>>): Promise<void> {
	const errors = [...validateRegistry(records), ...pendingReviewErrors(seams)];
	for (const sourceId of Object.keys(PENDING_REVIEW))
		errors.push(`Pending review source seam: ${sourceId}. ${PENDING_REVIEW[sourceId]}`);
	let checkedIn: InventoryRecord[];
	try {
		checkedIn = await Bun.file(inventoryPath).json();
	} catch (error) {
		throw new Error(
			`Unable to read ${repoPath(inventoryPath)}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const expected = JSON.stringify(records);
	const actual = JSON.stringify(checkedIn);
	if (actual !== expected) {
		const expectedSources = new Set(records.map(record => record.sourceId));
		const actualSources = new Set(checkedIn.map(record => record.sourceId));
		for (const sourceId of expectedSources)
			if (!actualSources.has(sourceId)) errors.push(`Unreviewed addition: ${sourceId}`);
		for (const sourceId of actualSources)
			if (!expectedSources.has(sourceId)) errors.push(`Disappeared source: ${sourceId}`);
		errors.push("Generated operation inventory drifts from OPERATIONS.");
	}
	if (errors.length > 0) throw new Error(errors.join("\n"));
}

if (import.meta.main) {
	const seams = await scanSeams();
	const records = generatedRecords(seams);
	const pending = pendingReviewErrors(seams);
	if (process.argv.slice(2).includes("--check")) {
		try {
			await check(records, seams);
		} catch (error) {
			process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
			process.exit(1);
		}
	} else {
		await Bun.write(inventoryPath, `${JSON.stringify(records, null, "\t")}\n`);
		const included = records.filter(record => record.decision === "include").length;
		const excluded = records.filter(record => record.decision === "exclude").length;
		process.stderr.write(
			`Generated ${repoPath(inventoryPath)} (${records.length} records): include=${included}, exclude=${excluded}, pending=${pending.length}.\n`,
		);
	}
}
