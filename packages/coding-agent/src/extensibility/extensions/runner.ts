/**
 * Extension runner - executes extensions and manages their lifecycle.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import type { AgentMessage } from "@gajae-code/agent-core";
import type { AttemptScope } from "@gajae-code/agent-core/attempt-scope";
import type {
	AttemptScopeRef,
	CredentialDisabledEvent,
	ImageContent,
	Model,
	ProviderResponseMetadata,
} from "@gajae-code/ai/core";
import type { KeyId } from "@gajae-code/tui";
import { logger } from "@gajae-code/utils";
import type { ModelRegistry } from "../../config/model-registry";
import type { Settings } from "../../config/settings";
import type { WorkflowGateEmitter } from "../../modes/shared/agent-wire/workflow-gate-broker";
import { type Theme, theme } from "../../modes/theme/theme";
import type { AttemptRecordStore } from "../../session/attempt-record-store";
import { createReadonlySessionManager, type SessionManager } from "../../session/session-manager";
import { ToolError } from "../../tools/tool-errors";
import {
	attenuateFunctionHookGrant,
	cloneFunctionHookDataStrict,
	compatibilityPayloadForFunctionHook,
	createFunctionHookCapabilities,
	type FunctionHook,
	type FunctionHookAuditRecord,
	type FunctionHookCapability,
	type FunctionHookCapabilityBindings,
	type FunctionHookGrant,
	type FunctionHookInvocation,
	type FunctionHookNext,
	type FunctionHookRegistration,
	type FunctionHookResult,
	functionHookDenyAllowed,
	functionHookEventIdentityMatches,
	functionHookGrantHash,
	functionHookInspectAllowed,
	functionHookPayloadHash,
	functionHookTransformAllowed,
	isPlainFunctionHookData,
	isValidFunctionHookEventValue,
	isValidFunctionHookReturnValue,
	redactFunctionHookValue,
	sanitizeFunctionHookReason,
} from "./function-hooks";
import {
	getExtensionHandlerRegistrationOrder,
	getFunctionHookRegistration,
	getProviderRequestHandlerProvider,
	isSdkLifecycleObserver,
	readConstrainedFunctionHookFile,
} from "./function-hooks-internal";
import type {
	AfterProviderResponseEvent,
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	BeforeProviderRequestEvent,
	BeforeProviderRequestEventResult,
	CompactOptions,
	ContextEvent,
	ContextEventResult,
	ContextUsage,
	Extension,
	ExtensionActions,
	ExtensionCommandContext,
	ExtensionCommandContextActions,
	ExtensionContext,
	ExtensionContextActions,
	ExtensionError,
	ExtensionEvent,
	ExtensionFlag,
	ExtensionRuntime,
	ExtensionShortcut,
	ExtensionUIContext,
	InputEvent,
	InputEventResult,
	MessageRenderer,
	RegisteredCommand,
	RegisteredTool,
	ResourcesDiscoverEvent,
	ResourcesDiscoverResult,
	SessionBeforeBranchResult,
	SessionBeforeCompactResult,
	SessionBeforeSwitchResult,
	SessionBeforeTreeResult,
	SessionCompactingResult,
	ToolCallEvent,
	ToolCallEventResult,
	ToolResultEvent,
	ToolResultEventResult,
	UserBashEvent,
	UserBashEventResult,
	UserPythonEvent,
	UserPythonEventResult,
} from "./types";
import { createExtensionSettings } from "./types";

/** Combined result from all before_agent_start handlers */
interface BeforeAgentStartCombinedResult {
	messages?: NonNullable<BeforeAgentStartEventResult["message"]>[];
	systemPrompt?: string[];
	prompt?: string;
	images?: ImageContent[];
}

const BEFORE_AGENT_START_RESULT_KEYS = new Set(["message", "systemPrompt"]);
const MAX_UNSUPPORTED_RESULT_FIELDS = 8;
const MAX_RESULT_FIELD_NAME_LENGTH = 80;

function unsupportedBeforeAgentStartResultFields(result: unknown): string[] {
	if (result === null || typeof result !== "object" || Array.isArray(result)) return [];
	const fields = Object.keys(result).filter(key => !BEFORE_AGENT_START_RESULT_KEYS.has(key));
	const bounded = fields
		.slice(0, MAX_UNSUPPORTED_RESULT_FIELDS)
		.map(key => key.replace(/[^\x20-\x7e]/gu, "?").slice(0, MAX_RESULT_FIELD_NAME_LENGTH));
	if (fields.length > MAX_UNSUPPORTED_RESULT_FIELDS)
		bounded.push(`…and ${fields.length - MAX_UNSUPPORTED_RESULT_FIELDS} more`);
	return bounded;
}

export type ExtensionErrorListener = (error: ExtensionError) => void;

/** Bounded timeout for session_shutdown handlers — generous but never infinite. */
export const SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS = 60_000;
export const EXTENSION_HANDLER_TIMEOUT_MS = 30_000;
let extensionHandlerTimeoutMs = EXTENSION_HANDLER_TIMEOUT_MS;
let sessionShutdownHandlerTimeoutMs = SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS;

export function testSetExtensionHandlerTimeoutMs(timeoutMs: number): void {
	extensionHandlerTimeoutMs = timeoutMs;
}
export function testSetSessionShutdownHandlerTimeoutMs(timeoutMs: number): void {
	sessionShutdownHandlerTimeoutMs = timeoutMs;
}

const EXTENSION_HANDLER_TIMEOUT = Symbol("extensionHandlerTimeout");

const MAX_PENDING_CREDENTIAL_DISABLED = 32;
function createHandlerContext(ctx: ExtensionContext, signal: AbortSignal): ExtensionContext {
	const descriptors = Object.getOwnPropertyDescriptors(ctx);
	descriptors.signal = {
		configurable: true,
		enumerable: true,
		writable: true,
		value: signal,
	};
	return Object.defineProperties({}, descriptors) as ExtensionContext;
}

/**
 * Events handled by the generic emit() method.
 * Events with dedicated emitXxx() methods are excluded for stronger type safety.
 */
type RunnerEmitEvent = Exclude<
	ExtensionEvent,
	| ToolCallEvent
	| ToolResultEvent
	| UserBashEvent
	| ContextEvent
	| BeforeProviderRequestEvent
	| AfterProviderResponseEvent
	| BeforeAgentStartEvent
	| ResourcesDiscoverEvent
	| InputEvent
>;

type SessionBeforeEvent = Extract<
	RunnerEmitEvent,
	{ type: "session_before_switch" | "session_before_branch" | "session_before_compact" | "session_before_tree" }
>;

type SessionBeforeEventResult =
	| SessionBeforeSwitchResult
	| SessionBeforeBranchResult
	| SessionBeforeCompactResult
	| SessionBeforeTreeResult;

type RunnerEmitResult<TEvent extends RunnerEmitEvent> = TEvent extends { type: "session_before_switch" }
	? SessionBeforeSwitchResult | undefined
	: TEvent extends { type: "session_before_branch" }
		? SessionBeforeBranchResult | undefined
		: TEvent extends { type: "session_before_compact" }
			? SessionBeforeCompactResult | undefined
			: TEvent extends { type: "session_before_tree" }
				? SessionBeforeTreeResult | undefined
				: TEvent extends { type: "session.compacting" }
					? SessionCompactingResult | undefined
					: undefined;
type Handler = Extension["handlers"] extends Map<string, Array<infer T>> ? T : never;
type IndexedHandler = { ext: Extension; handler: Handler; registrationOrder: number };
type IndexedFunctionHook = IndexedHandler & { registration: FunctionHookRegistration };
type CommandAliasTarget = { extensionPath: string; commandName: string };

export type FunctionHookDispatchResult<TEvent extends ExtensionEvent> =
	| { action: "continue"; event: TEvent; transformed?: boolean }
	| { action: "deny"; reason: string; failed?: true }
	| { action: "return"; value: unknown };

/**
 * `tool_result` mediation outcomes the runner synthesized from a failing or
 * malformed hook rather than from an extension's own decision. Callers use
 * {@link isFailedToolResultMediation} to keep those classified as faults.
 */
const failedToolResultMediations = new WeakSet<ToolResultEventResult>();

/** True when a `tool_result` mediation result reports a hook failure, not an extension verdict. */
export function isFailedToolResultMediation(result: ToolResultEventResult): boolean {
	return failedToolResultMediations.has(result);
}

export type FunctionHookAuditSink = (record: FunctionHookAuditRecord) => void;

export type NewSessionHandler = (options?: {
	parentSession?: string;
	setup?: (sessionManager: SessionManager) => Promise<void>;
}) => Promise<{ cancelled: boolean }>;

export type BranchHandler = (entryId: string) => Promise<{ cancelled: boolean }>;

export type NavigateTreeHandler = (
	targetId: string,
	options?: { summarize?: boolean },
) => Promise<{ cancelled: boolean }>;

export type SwitchSessionHandler = (sessionPath: string) => Promise<{ cancelled: boolean }>;

export type ShutdownHandler = () => void;

/**
 * Helper function to emit session_shutdown event to extensions.
 * Returns true if the event was emitted, false if there were no handlers.
 */
export async function emitSessionShutdownEvent(extensionRunner: ExtensionRunner | undefined): Promise<boolean> {
	if (extensionRunner?.hasHandlers("session_shutdown")) {
		await extensionRunner.emit({
			type: "session_shutdown",
		});
		return true;
	}
	return false;
}

const noOpUIContext: ExtensionUIContext = {
	select: async (_title, _options, _dialogOptions) => undefined,
	confirm: async (_title, _message, _dialogOptions) => false,
	input: async (_title, _placeholder, _dialogOptions) => undefined,
	notify: () => {},
	onTerminalInput: () => () => {},
	setStatus: () => {},
	setWorkingMessage: () => {},
	setWidget: () => {},
	setFooter: () => {},
	setHeader: () => {},
	setTitle: () => {},
	custom: async () => undefined as never,
	setEditorText: () => {},
	pasteToEditor: () => {},
	getEditorText: () => "",
	editor: async () => undefined,
	setEditorComponent: () => {},
	get theme() {
		return theme;
	},
	getAllThemes: () => Promise.resolve([]),
	getTheme: () => Promise.resolve(undefined),
	setTheme: (_theme: string | Theme) => Promise.resolve({ success: false, error: "UI not available" }),
	getToolsExpanded: () => false,
	setToolsExpanded: () => {},
};

export class ExtensionRunner {
	#uiContext: ExtensionUIContext;
	#errorListeners: Set<ExtensionErrorListener> = new Set();
	#handlersByEvent: Map<string, IndexedHandler[]> = new Map();
	#attemptRecordStore: AttemptRecordStore | undefined;
	#functionHookAuditSequence = 0;
	#functionHookAudit: FunctionHookAuditRecord[] = [];
	#functionHookAuditSink: FunctionHookAuditSink | undefined;
	#functionHookDepth = new AsyncLocalStorage<number>();
	readonly #getSessionManager: () => SessionManager;

	#getModel: () => Model | undefined = () => undefined;
	#getCredentialSessionId: () => string = () => "";
	#getCanonicalSessionId: () => string = () => "";
	#isIdleFn: () => boolean = () => true;
	#getActivePromptHandleFn: () => string | undefined = () => undefined;
	#getSessionWorkLeaseFn: ExtensionContextActions["getSessionWorkLease"] = undefined;
	#waitForIdleFn: () => Promise<void> = async () => {};
	#abortFn: () => void | Promise<void> = () => {};
	#abortPromptAndWaitFn: NonNullable<ExtensionContextActions["abortPromptAndWait"]> = async () => {
		throw new Error("abortPromptAndWait binding is unavailable");
	};
	#hasPendingMessagesFn: () => boolean = () => false;
	#getPendingMessageCountsFn: () => { steering: number; followUp: number; nextTurn: number } = () => ({
		steering: 0,
		followUp: 0,
		nextTurn: 0,
	});
	#getContextUsageFn: () => ContextUsage | undefined = () => undefined;
	#compactFn: (instructionsOrOptions?: string | CompactOptions) => Promise<void> = async () => {};
	#getSystemPromptFn: () => string[] = () => [];
	#getWorkflowGateFn: () => WorkflowGateEmitter | undefined = () => undefined;
	#clearContextFn: () => Promise<boolean> = async () => false;
	#getTranscriptFn: ExtensionContext["getTranscript"] = () => [];
	#getTranscriptBodyFn: ExtensionContext["getTranscriptBody"] = () => undefined;
	#getGoalStateFn: ExtensionContext["getGoalState"] = () => undefined;
	#getTodoStateFn: ExtensionContext["getTodoState"] = () => undefined;
	#getQueuedMessagesFn: ExtensionContext["getQueuedMessages"] = () => [];
	#getActiveToolsFn: ExtensionContext["getActiveTools"] = () => [];
	#getAllToolsFn: ExtensionContext["getAllTools"] = () => [];
	#getResolveToolFn: ExtensionContext["resolveTool"] = () => undefined;
	#cycleModelFn: ExtensionContextActions["cycleModel"] = undefined;
	#setModelProfileFn: ExtensionContextActions["setModelProfile"] = undefined;
	#setDefaultModelProfileFn: ExtensionContextActions["setDefaultModelProfile"] = undefined;
	#getActiveModelProfileFn: ExtensionContextActions["getActiveModelProfile"] = undefined;
	#withSdkControlMutationFn: ExtensionContextActions["withSdkControlMutation"] = undefined;
	#cycleThinkingLevelFn: ExtensionContextActions["cycleThinkingLevel"] = undefined;
	#setQueueModeFn: ExtensionContextActions["setQueueMode"] = undefined;
	#getSkillStateFn: ExtensionContextActions["getSkillState"] = undefined;
	#getConfigItemsFn: ExtensionContextActions["getConfigItems"] = undefined;
	#getBranchCandidatesFn: ExtensionContextActions["getBranchCandidates"] = undefined;
	#getExtensionsFn: ExtensionContextActions["getExtensions"] = undefined;
	#getArtifactFn: ExtensionContextActions["getArtifact"] = undefined;
	#getArtifactRangeFn: ExtensionContextActions["getArtifactRange"] = undefined;

	#getJobsFn: ExtensionContextActions["getJobs"] = undefined;
	#getProjectProgressFn: ExtensionContextActions["getProjectProgress"] = undefined;
	#onJobFoldFn: ExtensionContextActions["onJobFold"] = undefined;
	#onSessionEventFn: ExtensionContextActions["onSessionEvent"] = undefined;
	#sdkControlFn: ExtensionContextActions["sdkControl"] = undefined;
	#getSdkClientControlOperationsFn: ExtensionContextActions["getSdkClientControlOperations"] = undefined;
	#setSdkPermissionProviderFn: ExtensionContextActions["setSdkPermissionProvider"] = undefined;
	#setSdkClientBridgeFn: ExtensionContextActions["setSdkClientBridge"] = undefined;
	#setSdkHostToolsFn: ExtensionContextActions["setSdkHostTools"] = undefined;

	#invokeSkillFn: ExtensionContextActions["invokeSkill"] = undefined;
	#setPlanModeFn: ExtensionContextActions["setPlanMode"] = undefined;
	#operateGoalFn: ExtensionContextActions["operateGoal"] = undefined;

	#newSessionHandler: NewSessionHandler = async () => ({ cancelled: false });
	#branchHandler: BranchHandler = async () => ({ cancelled: false });
	#navigateTreeHandler: NavigateTreeHandler = async () => ({ cancelled: false });
	#switchSessionHandler: SwitchSessionHandler = async () => ({ cancelled: false });
	#reloadHandler: () => Promise<void> = async () => {};
	#shutdownHandler: ShutdownHandler = () => {};
	#commandDiagnostics: Array<{ type: string; message: string; path: string }> = [];
	#commandAliases = new Map<string, RegisteredCommand>();
	#commandAliasAssignments = new Map<string, string>();
	#commandAliasTargets = new Map<string, CommandAliasTarget>();
	#initialized = false;
	/**
	 * Buffer for `credential_disabled` events received via {@link emitCredentialDisabled}
	 * before {@link initialize} has run. Drained through {@link emit} once initialize sets
	 * up the runtime context, so extension handlers see a populated UI/runtime context
	 * rather than the constructor's no-op default. Bounded at
	 * {@link MAX_PENDING_CREDENTIAL_DISABLED}; oldest entries are dropped under pressure.
	 */
	#pendingCredentialDisabled: CredentialDisabledEvent[] = [];

	constructor(
		private readonly extensions: Extension[],
		private readonly runtime: ExtensionRuntime,
		private readonly cwd: string,
		sessionManager: SessionManager | (() => SessionManager),
		private readonly modelRegistry: ModelRegistry,
		private readonly sessionMetadata?: ExtensionContext["sessionMetadata"],
		private readonly settings?: Settings,
		credentialSessionIdGetter?: () => string,
		canonicalSessionIdGetter?: () => string,
	) {
		this.#uiContext = noOpUIContext;
		this.#getSessionManager = typeof sessionManager === "function" ? sessionManager : () => sessionManager;
		this.#getCredentialSessionId = credentialSessionIdGetter ?? (() => "");
		this.#getCanonicalSessionId = canonicalSessionIdGetter ?? (() => this.#getSessionManager().getSessionId());
		this.#handlersByEvent = ExtensionRunner.#indexHandlers(extensions);
	}

	static #indexHandlers(extensions: Extension[]): Map<string, IndexedHandler[]> {
		const handlersByEvent = new Map<string, IndexedHandler[]>();
		let registrationOrder = 0;
		for (const ext of extensions) {
			const extensionHandlers: Array<{
				eventType: string;
				handler: Handler;
				index: number;
				explicitOrder?: number;
			}> = [];
			let index = 0;
			for (const [eventType, handlers] of ext.handlers) {
				for (const handler of handlers) {
					const explicitOrder =
						getExtensionHandlerRegistrationOrder(handler) ??
						getFunctionHookRegistration(handler)?.registrationOrder;
					extensionHandlers.push({ eventType, handler, index: index++, explicitOrder });
				}
			}
			extensionHandlers.sort((a, b) => {
				if (a.explicitOrder !== undefined && b.explicitOrder !== undefined)
					return a.explicitOrder - b.explicitOrder;
				return a.index - b.index;
			});
			for (const { eventType, handler } of extensionHandlers) {
				let indexedHandlers = handlersByEvent.get(eventType);
				if (!indexedHandlers) {
					indexedHandlers = [];
					handlersByEvent.set(eventType, indexedHandlers);
				}
				indexedHandlers.push({ ext, handler, registrationOrder });
				registrationOrder += 1;
			}
		}
		return handlersByEvent;
	}

	initialize(
		actions: ExtensionActions,
		contextActions: ExtensionContextActions,
		commandContextActions?: ExtensionCommandContextActions,
		uiContext?: ExtensionUIContext,
	): void {
		// Copy actions into the shared runtime (all extension APIs reference this)
		this.runtime.sendMessage = actions.sendMessage;
		this.runtime.sendUserMessage = actions.sendUserMessage;
		this.runtime.appendEntry = actions.appendEntry;
		this.runtime.getActiveTools = actions.getActiveTools;
		this.runtime.getAllTools = actions.getAllTools;
		this.runtime.resolveTool = actions.resolveTool ?? (() => undefined);
		this.runtime.setActiveTools = actions.setActiveTools;
		this.runtime.getCommands = actions.getCommands;
		this.runtime.setModel = actions.setModel;
		this.runtime.getThinkingLevel = actions.getThinkingLevel;
		this.runtime.setThinkingLevel = actions.setThinkingLevel;
		this.runtime.getThinkingVisibility = actions.getThinkingVisibility;
		this.runtime.setThinkingVisibility = actions.setThinkingVisibility;
		this.runtime.cycleThinkingLevel = actions.cycleThinkingLevel;
		this.runtime.setThinkingLevelForControl = actions.setThinkingLevelForControl;
		this.runtime.setThinkingVisibilityForControl = actions.setThinkingVisibilityForControl;
		this.runtime.setModelTemporaryForControl = actions.setModelTemporaryForControl;
		this.runtime.bindStartupModelForControl = actions.bindStartupModelForControl;
		this.runtime.fetchUsageReportsForControl = actions.fetchUsageReportsForControl;
		this.runtime.getThinkingScopeForControl = actions.getThinkingScopeForControl;
		this.runtime.getSessionName = actions.getSessionName;
		this.runtime.setSessionName = actions.setSessionName;

		// Context actions (required)
		this.#getModel = contextActions.getModel;
		this.#getCredentialSessionId = contextActions.getCredentialSessionId ?? (() => "");
		this.#getCanonicalSessionId = contextActions.getCanonicalSessionId ?? this.#getCanonicalSessionId;
		this.#isIdleFn = contextActions.isIdle;
		this.#getActivePromptHandleFn = contextActions.getActivePromptHandle ?? (() => undefined);
		this.#getSessionWorkLeaseFn = contextActions.getSessionWorkLease;
		this.#abortFn = contextActions.abort;
		this.#abortPromptAndWaitFn =
			contextActions.abortPromptAndWait ??
			(async () => {
				throw new Error("abortPromptAndWait binding is unavailable");
			});
		this.#hasPendingMessagesFn = contextActions.hasPendingMessages;
		this.#getPendingMessageCountsFn =
			contextActions.getPendingMessageCounts ?? (() => ({ steering: 0, followUp: 0, nextTurn: 0 }));
		this.#shutdownHandler = contextActions.shutdown;
		this.#getSystemPromptFn = contextActions.getSystemPrompt;
		this.#getWorkflowGateFn = contextActions.getWorkflowGate ?? (() => undefined);
		this.#clearContextFn = contextActions.clearContext ?? (async () => false);
		this.#getTranscriptFn = contextActions.getTranscript ?? (() => []);
		this.#getTranscriptBodyFn = contextActions.getTranscriptBody ?? (() => undefined);
		this.#getGoalStateFn = contextActions.getGoalState ?? (() => undefined);
		this.#getTodoStateFn = contextActions.getTodoState ?? (() => undefined);
		this.#getQueuedMessagesFn = contextActions.getQueuedMessages ?? (() => []);
		this.#getActiveToolsFn = contextActions.getActiveTools ?? (() => []);
		this.#getAllToolsFn = contextActions.getAllTools ?? (() => []);
		this.#getResolveToolFn = contextActions.resolveTool ?? (() => undefined);
		this.#cycleModelFn = contextActions.cycleModel;
		this.#setModelProfileFn = contextActions.setModelProfile;
		this.#setDefaultModelProfileFn = contextActions.setDefaultModelProfile;
		this.#getActiveModelProfileFn = contextActions.getActiveModelProfile;
		this.#withSdkControlMutationFn = contextActions.withSdkControlMutation;
		this.#cycleThinkingLevelFn = contextActions.cycleThinkingLevel;
		this.#setQueueModeFn = contextActions.setQueueMode;
		this.#getSkillStateFn = contextActions.getSkillState;
		this.#invokeSkillFn = contextActions.invokeSkill;
		this.#setPlanModeFn = contextActions.setPlanMode;
		this.#operateGoalFn = contextActions.operateGoal;

		this.#getConfigItemsFn = contextActions.getConfigItems;
		this.#getBranchCandidatesFn = contextActions.getBranchCandidates;
		this.#getExtensionsFn = contextActions.getExtensions;
		this.#getArtifactFn = contextActions.getArtifact;
		this.#getArtifactRangeFn = contextActions.getArtifactRange;

		this.#getJobsFn = contextActions.getJobs;
		this.#getProjectProgressFn = contextActions.getProjectProgress;
		this.#onJobFoldFn = contextActions.onJobFold;
		this.#onSessionEventFn = contextActions.onSessionEvent;
		this.#sdkControlFn = contextActions.sdkControl;
		this.#getSdkClientControlOperationsFn = contextActions.getSdkClientControlOperations;
		this.#setSdkPermissionProviderFn = contextActions.setSdkPermissionProvider;
		this.#setSdkClientBridgeFn = contextActions.setSdkClientBridge;
		this.#setSdkHostToolsFn = contextActions.setSdkHostTools;

		// Command context actions (optional, only for interactive mode)
		if (commandContextActions) {
			this.#waitForIdleFn = commandContextActions.waitForIdle;
			this.#newSessionHandler = commandContextActions.newSession;
			this.#branchHandler = commandContextActions.branch;
			this.#navigateTreeHandler = commandContextActions.navigateTree;
			this.#switchSessionHandler = commandContextActions.switchSession;
			this.#reloadHandler = commandContextActions.reload;
			this.#getContextUsageFn = commandContextActions.getContextUsage;
			this.#compactFn = commandContextActions.compact;
		}

		this.#uiContext = uiContext ?? noOpUIContext;
		this.#initialized = true;

		// Drain events buffered by emitCredentialDisabled() before initialize ran. The
		// spread adds the `type` discriminator — `event` is the pi-ai shape (no `type`).
		// Deferred by one microtask so callers that register an onError listener
		// synchronously after initialize() see handler errors routed through it.
		const pending = this.#pendingCredentialDisabled.splice(0);
		queueMicrotask(() => {
			for (const event of pending) {
				this.emit({ type: "credential_disabled", ...event }).catch((error: unknown) => {
					logger.warn("credential_disabled handler threw during initialize flush", {
						provider: event.provider,
						error: error instanceof Error ? error.message : String(error),
					});
				});
			}
		});
	}

	/**
	 * Forward a `credential_disabled` event from `AuthStorage` to extension handlers.
	 *
	 * If {@link initialize} has not yet run, the event is buffered and replayed once
	 * initialize wires the runtime/UI context. This matters because session frontends
	 * (interactive, ACP, print, and subagent) call `initialize()` AFTER `createAgentSession`
	 * returns, but `AuthStorage` can fire `credential_disabled` during startup model probes
	 * inside `createAgentSession()`. Without deferral, extension handlers would observe
	 * `hasUI=false`, an unset model, and no-op runtime actions on exactly the headline
	 * "OAuth invalid_grant during startup" path the event was designed to surface.
	 *
	 * Always returns; never throws. Errors from handlers are routed through
	 * {@link onError} via {@link emit}'s normal isolation.
	 */
	async emitCredentialDisabled(event: CredentialDisabledEvent): Promise<void> {
		if (!this.#initialized) {
			if (this.#pendingCredentialDisabled.length >= MAX_PENDING_CREDENTIAL_DISABLED) {
				this.#pendingCredentialDisabled.shift();
			}
			this.#pendingCredentialDisabled.push(event);
			return;
		}
		await this.emit({ type: "credential_disabled", ...event });
	}

	getUIContext(): ExtensionUIContext {
		return this.#uiContext;
	}

	/** Bind fresh UI for future contexts without rerunning initialization or changing captured contexts. */
	setUIContext(uiContext: ExtensionUIContext): void {
		this.#uiContext = uiContext;
	}

	hasUI(): boolean {
		return this.#uiContext !== noOpUIContext;
	}

	getExtensionPaths(): string[] {
		return this.extensions.map(e => e.path);
	}

	/** Get all registered tools from all extensions. */
	getAllRegisteredTools(): RegisteredTool[] {
		const tools: RegisteredTool[] = [];
		for (const ext of this.extensions) {
			for (const tool of ext.tools.values()) {
				tools.push(tool);
			}
		}
		return tools;
	}

	getFlags(): Map<string, ExtensionFlag> {
		const allFlags = new Map<string, ExtensionFlag>();
		for (const ext of this.extensions) {
			for (const [name, flag] of ext.flags) {
				allFlags.set(name, flag);
			}
		}
		return allFlags;
	}

	getFlagValues(): Map<string, boolean | string> {
		return new Map(this.runtime.flagValues);
	}

	setFlagValue(name: string, value: boolean | string): void {
		this.runtime.flagValues.set(name, value);
	}

	static readonly #RESERVED_SHORTCUTS = new Set([
		"ctrl+c",
		"ctrl+d",
		"ctrl+z",
		"ctrl+k",
		"ctrl+p",
		"ctrl+l",
		"ctrl+o",
		"ctrl+t",
		"ctrl+g",
		"shift+tab",
		"alt+n",
		"alt+shift+n",
		"ctrl+enter",
		"alt+enter",
		"escape",
		"enter",
	]);

	getShortcuts(): Map<KeyId, ExtensionShortcut> {
		const allShortcuts = new Map<KeyId, ExtensionShortcut>();
		for (const ext of this.extensions) {
			for (const [key, shortcut] of ext.shortcuts) {
				const normalizedKey = key.toLowerCase() as KeyId;

				if (ExtensionRunner.#RESERVED_SHORTCUTS.has(normalizedKey)) {
					logger.warn("Extension shortcut conflicts with built-in shortcut", {
						key,
						extensionPath: shortcut.extensionPath,
					});
					continue;
				}

				const existing = allShortcuts.get(normalizedKey);
				if (existing) {
					logger.warn("Extension shortcut conflict", {
						key,
						extensionPath: shortcut.extensionPath,
						existingExtensionPath: existing.extensionPath,
					});
				}
				allShortcuts.set(normalizedKey, shortcut);
			}
		}
		return allShortcuts;
	}

	onError(listener: ExtensionErrorListener): () => void {
		this.#errorListeners.add(listener);
		return () => this.#errorListeners.delete(listener);
	}

	emitError(error: ExtensionError): void {
		for (const listener of this.#errorListeners) {
			try {
				listener(error);
			} catch (listenerError) {
				logger.warn("Extension error listener failed", {
					extensionPath: error.extensionPath,
					event: error.event,
					error: listenerError instanceof Error ? listenerError.message : String(listenerError),
				});
			}
		}
	}

	/**
	 * Capture the committed session owner for work that awaits around hooks.
	 * Relocation preserves manager, id, generation, and artifact owner token while changing
	 * the session file and cwd generation, so result mediation may opt into allowing it;
	 * pre-dispatch checks keep the file and cwd generation. Adoption, release, and store
	 * replacement rotate the artifact owner token and always invalidate the guard.
	 * A bounded staged adoption is provisional, so neither capture nor reuse is permitted.
	 */
	captureSessionOwnerGuard(options: { allowRelocation?: boolean } = {}): () => void {
		const manager = this.#getSessionManager();
		if (manager.requiresMoveRecovery()) throw new ToolError("session_move_recovery_required");
		if (manager.hasStagedTranscriptAdoption()) throw new ToolError("Tool session owner changed");
		const generation = manager.getSessionIdentityGeneration();
		const id = manager.getSessionId();
		const file = manager.getSessionFile();
		const cwdGeneration = manager.getCwdGeneration();
		const artifactOwnerToken = manager.getArtifactOwnerToken();
		const relocationAllowed = options.allowRelocation === true;
		return () => {
			const current = this.#getSessionManager();
			if (
				current !== manager ||
				current.requiresMoveRecovery() ||
				current.hasStagedTranscriptAdoption() ||
				current.getArtifactOwnerToken() !== artifactOwnerToken ||
				current.getSessionIdentityGeneration() !== generation ||
				current.getSessionId() !== id ||
				(!relocationAllowed && (current.getSessionFile() !== file || current.getCwdGeneration() !== cwdGeneration))
			) {
				throw new ToolError("Tool session owner changed");
			}
		};
	}

	hasHandlers(eventType: string): boolean {
		return (
			(this.#handlersByEvent.get(eventType)?.length ?? 0) > 0 ||
			(this.#handlersByEvent.get("*")?.some(({ handler }) => getFunctionHookRegistration(handler) !== undefined) ??
				false)
		);
	}

	hasToolResultMediation(toolName: string): boolean {
		for (const indexed of this.#matchingHandlers({ type: "tool_result", toolName } as ToolResultEvent, true)) {
			const registration = getFunctionHookRegistration(indexed.handler);
			if (!registration) return true;
			const capabilities = new Set(registration.grant.capabilities);
			if (capabilities.has("tool") || capabilities.has("tool.transform") || capabilities.has("tool.deny")) {
				return true;
			}
		}
		return false;
	}

	/** Return immutable registration metadata in authoritative registration order. */
	getFunctionHookRegistrations(): readonly FunctionHookRegistration[] {
		const registrations: Array<{ order: number; registration: FunctionHookRegistration }> = [];
		for (const handlers of this.#handlersByEvent.values()) {
			for (const indexed of handlers) {
				const registration = getFunctionHookRegistration(indexed.handler);
				if (registration) registrations.push({ order: indexed.registrationOrder, registration });
			}
		}
		registrations.sort((a, b) => a.order - b.order);
		return registrations.map(({ registration }) => registration);
	}

	/** Install the optional deterministic audit sink used by hosts and tests. */
	setFunctionHookAuditSink(sink: FunctionHookAuditSink | undefined): void {
		this.#functionHookAuditSink = sink;
	}

	getFunctionHookAudit(): readonly FunctionHookAuditRecord[] {
		return this.#functionHookAudit.map(record => cloneFunctionHookDataStrict(record));
	}

	setAttemptRecordStore(store: AttemptRecordStore): void {
		this.#attemptRecordStore = store;
	}

	#markAttemptExecuted(scope: AttemptScopeRef | undefined): void {
		if (scope !== undefined) this.#attemptRecordStore?.markExecuted(scope as AttemptScope);
	}

	/**
	 * Scope-presence guard. When the AttemptScope facility is active but a
	 * handler-capable delivery lacks a scope, the handler is still delivered
	 * (backward-compatible) but NO mark is recorded. The record stays
	 * unknown/missing → `isClean` returns false → admission refuses
	 * (fail-closed at the decision point, not at delivery).
	 */
	#requireScopeOrFailClosed(_scope: AttemptScopeRef | undefined, _eventLabel: string): void {
		// No throw — handler is delivered (backward-compatible); mark is not
		// recorded when scope is absent. isClean returns false for an
		// unmarked scope → admission refuses (fail-closed at decision point).
	}

	getMessageRenderer(customType: string): MessageRenderer | undefined {
		for (const ext of this.extensions) {
			const renderer = ext.messageRenderers.get(customType);
			if (renderer) {
				return renderer;
			}
		}
		return undefined;
	}

	getRegisteredCommands(reserved?: Set<string>): RegisteredCommand[] {
		this.#commandDiagnostics = [];
		this.#commandAliases.clear();

		const commands = new Map<string, RegisteredCommand>();
		for (const ext of this.extensions) {
			for (const command of ext.commands.values()) {
				if (reserved?.has(command.name)) {
					const assignmentKey = `${ext.path}\u0000${command.name}`;
					let alias = this.#commandAliasAssignments.get(assignmentKey);
					const aliasTarget = alias ? this.#commandAliasTargets.get(alias) : undefined;
					const aliasOwnedByCommand =
						aliasTarget?.extensionPath === ext.path && aliasTarget.commandName === command.name;
					if (
						!alias ||
						reserved.has(alias) ||
						commands.has(alias) ||
						(aliasTarget !== undefined && !aliasOwnedByCommand)
					) {
						let candidate = alias ?? `extension:${command.name}`;
						while (
							reserved.has(candidate) ||
							commands.has(candidate) ||
							this.#commandAliases.has(candidate) ||
							(this.#commandAliasTargets.has(candidate) &&
								(this.#commandAliasTargets.get(candidate)?.extensionPath !== ext.path ||
									this.#commandAliasTargets.get(candidate)?.commandName !== command.name))
						)
							candidate = `extension:${candidate}`;
						if (
							alias &&
							this.#commandAliasTargets.get(alias)?.extensionPath === ext.path &&
							this.#commandAliasTargets.get(alias)?.commandName === command.name
						) {
							this.#commandAliasTargets.delete(alias);
						}
						alias = candidate;
						this.#commandAliasAssignments.set(assignmentKey, alias);
					}
					this.#commandAliasTargets.set(alias, { extensionPath: ext.path, commandName: command.name });
					const namespaced = { ...command, name: alias };
					this.#commandAliases.set(alias, namespaced);
					commands.set(alias, namespaced);
					const message = `Extension command '${command.name}' from ${ext.path} was renamed to '${alias}' to avoid a built-in command collision.`;
					this.#commandDiagnostics.push({ type: "info", message, path: ext.path });
					continue;
				}

				commands.set(command.name, command);
			}
		}
		return [...commands.values()];
	}

	getCommandDiagnostics(): Array<{ type: string; message: string; path: string }> {
		return this.#commandDiagnostics;
	}

	getCommand(name: string): RegisteredCommand | undefined {
		const aliased = this.#commandAliases.get(name);
		if (aliased) return aliased;
		const aliasTarget = this.#commandAliasTargets.get(name);
		if (aliasTarget) {
			const extension = this.extensions.find(ext => ext.path === aliasTarget.extensionPath);
			const command = extension?.commands.get(aliasTarget.commandName);
			if (command) return { ...command, name };
		}
		for (let index = this.extensions.length - 1; index >= 0; index -= 1) {
			const command = this.extensions[index]?.commands.get(name);
			if (command) {
				return command;
			}
		}
		return undefined;
	}

	createContext(): ExtensionContext {
		const getModel = this.#getModel;
		const getCredentialSessionId = this.#getCredentialSessionId;
		const getCanonicalSessionId = this.#getCanonicalSessionId;
		const sessionManager = this.#getSessionManager();
		const cwd = sessionManager.getCwd();
		return {
			ui: this.#uiContext,
			getContextUsage: () => this.#getContextUsageFn(),
			compact: instructionsOrOptions => this.#compactFn(instructionsOrOptions),
			hasUI: this.hasUI(),
			cwd,
			sessionManager: createReadonlySessionManager(sessionManager),
			sessionMetadata: this.sessionMetadata,
			modelRegistry: this.modelRegistry,
			settings: this.settings ? createExtensionSettings(this.settings) : undefined,
			get credentialSessionId() {
				return getCredentialSessionId();
			},
			get canonicalSessionId() {
				return getCanonicalSessionId();
			},
			get model() {
				return getModel();
			},
			getActivePromptHandle: () => this.#getActivePromptHandleFn(),
			getSessionWorkLease: () => this.#getSessionWorkLeaseFn?.(),
			isIdle: () => this.#isIdleFn(),
			abort: () => this.#abortFn(),
			abortPromptAndWait: (handle, options) => this.#abortPromptAndWaitFn(handle, options),
			hasPendingMessages: () => this.#hasPendingMessagesFn(),
			getPendingMessageCounts: () => this.#getPendingMessageCountsFn(),
			getTranscript: () => this.#getTranscriptFn(),
			getTranscriptBody: entryId => this.#getTranscriptBodyFn(entryId),
			getGoalState: () => this.#getGoalStateFn(),
			getTodoState: () => this.#getTodoStateFn(),
			getQueuedMessages: () => this.#getQueuedMessagesFn(),
			getActiveTools: () => this.#getActiveToolsFn(),
			getAllTools: () => this.#getAllToolsFn(),
			resolveTool: name => this.#getResolveToolFn(name),
			cycleModel: async () => await this.#cycleModelFn?.(),
			setModelProfile: async name => (await this.#setModelProfileFn?.(name)) ?? false,
			setDefaultModelProfile: async (name, options) =>
				(await this.#setDefaultModelProfileFn?.(name, options)) ?? { changed: false, id: name },
			getActiveModelProfile: () => this.#getActiveModelProfileFn?.(),
			withSdkControlMutation: (body, options) => this.#withSdkControlMutationFn?.(body, options) ?? body(),
			cycleThinkingLevel: async () => await this.#cycleThinkingLevelFn?.(),
			setQueueMode: (kind, mode) => this.#setQueueModeFn?.(kind, mode) ?? false,
			invokeSkill: async (name, args, options) => await this.#invokeSkillFn?.(name, args, options),

			setPlanMode: on => this.#setPlanModeFn?.(on),
			operateGoal: async (op, objective) => await this.#operateGoalFn?.(op, objective),

			getSkillState: () => this.#getSkillStateFn?.(),
			getConfigItems: () => this.#getConfigItemsFn?.(),
			getBranchCandidates: () => this.#getBranchCandidatesFn?.(),
			getExtensions: () => this.#getExtensionsFn?.(),
			getArtifact: id => this.#getArtifactFn?.(id),
			getArtifactRange: (id, offset, length) => this.#getArtifactRangeFn?.(id, offset, length),

			getJobs: () => this.#getJobsFn?.(),
			...(this.#getProjectProgressFn ? { getProjectProgress: this.#getProjectProgressFn } : {}),
			onJobFold: listener => this.#onJobFoldFn?.(listener) ?? (() => {}),
			onSessionEvent: listener => this.#onSessionEventFn?.(listener) ?? (() => {}),
			sdkControl: (operation, input) => this.#sdkControlFn?.(operation, input),
			...(this.#getSdkClientControlOperationsFn
				? { getSdkClientControlOperations: this.#getSdkClientControlOperationsFn }
				: {}),
			setSdkPermissionProvider: provider => this.#setSdkPermissionProviderFn?.(provider),
			setSdkClientBridge: bridge => this.#setSdkClientBridgeFn?.(bridge),
			setSdkHostTools: (tools, options) => this.#setSdkHostToolsFn?.(tools, options),
			sdkBindings: () => [
				...(this.#cycleModelFn ? ["cycleModel"] : []),
				...(this.#setModelProfileFn ? ["setModelProfile"] : []),
				...(this.#setDefaultModelProfileFn ? ["setDefaultModelProfile"] : []),
				...(this.#getActiveModelProfileFn ? ["getActiveModelProfile"] : []),
				...(this.#withSdkControlMutationFn ? ["withSdkControlMutation"] : []),
				...(this.#cycleThinkingLevelFn ? ["cycleThinkingLevel"] : []),
				...(this.#setQueueModeFn ? ["setQueueMode"] : []),
				...(this.#getSkillStateFn ? ["getSkillState"] : []),
				...(this.#getConfigItemsFn ? ["getConfigItems"] : []),
				...(this.#getBranchCandidatesFn ? ["getBranchCandidates"] : []),
				...(this.#getExtensionsFn ? ["getExtensions"] : []),
				...(this.#getArtifactRangeFn ? ["getArtifactRange"] : []),
				...(this.#getJobsFn ? ["getJobs"] : []),
				...(this.#getProjectProgressFn ? ["getProjectProgress"] : []),
				...(this.#onJobFoldFn ? ["onJobFold"] : []),
				...(this.#sdkControlFn ? ["sdkControl"] : []),
				...(this.#setSdkPermissionProviderFn ? ["setSdkPermissionProvider"] : []),
				...(this.#invokeSkillFn ? ["invokeSkill"] : []),
				...(this.#setPlanModeFn ? ["setPlanMode"] : []),
				...(this.#operateGoalFn ? ["operateGoal"] : []),
			],
			shutdown: () => this.#shutdownHandler(),
			getSystemPrompt: () => [...this.#getSystemPromptFn()],
			hasQueuedMessages: () => this.#hasPendingMessagesFn(), // deprecated alias
			workflowGate: this.#getWorkflowGateFn(),
			clearContext: () => this.#clearContextFn(),
		};
	}

	/**
	 * Request a graceful shutdown. Called by extension tools and event handlers.
	 */
	shutdown(): void {
		this.#shutdownHandler();
	}

	createCommandContext(): ExtensionCommandContext {
		return {
			...this.createContext(),
			getContextUsage: () => this.#getContextUsageFn(),
			waitForIdle: () => this.#waitForIdleFn(),
			newSession: options => this.#newSessionHandler(options),
			branch: entryId => this.#branchHandler(entryId),
			navigateTree: (targetId, options) => this.#navigateTreeHandler(targetId, options),
			switchSession: sessionPath => this.#switchSessionHandler(sessionPath),
			reload: () => this.#reloadHandler(),
			compact: instructionsOrOptions => this.#compactFn(instructionsOrOptions),
		};
	}

	#matchingFunctionHooks(event: ExtensionEvent): IndexedFunctionHook[] {
		return this.#matchingHandlers(event, false).map(indexed => ({
			...indexed,
			registration: getFunctionHookRegistration(indexed.handler)!,
		}));
	}

	#matchingHandlers(event: ExtensionEvent, includeLegacyToolHandlers: boolean): IndexedHandler[] {
		const exact = this.#handlersByEvent.get(event.type) ?? [];
		const wildcard = this.#handlersByEvent.get("*") ?? [];
		const matches: IndexedHandler[] = [];
		for (const indexed of [...exact, ...wildcard]) {
			const provider = getProviderRequestHandlerProvider(indexed.handler);
			if (
				event.type === "before_provider_request" &&
				provider !== undefined &&
				this.createContext().model?.provider !== provider
			)
				continue;
			const registration = getFunctionHookRegistration(indexed.handler);
			if (!registration) {
				if (includeLegacyToolHandlers && indexed.registrationOrder >= 0 && exact.includes(indexed))
					matches.push(indexed);
				continue;
			}
			if (registration.event !== "*" && registration.event !== event.type) continue;
			if (
				registration.target !== undefined &&
				registration.target !== "*" &&
				((event.type !== "tool_call" && event.type !== "tool_result") || event.toolName !== registration.target)
			) {
				continue;
			}
			matches.push(indexed);
		}
		matches.sort((a, b) => a.registrationOrder - b.registrationOrder);
		return matches;
	}

	#functionHookAuditPath(registration: FunctionHookRegistration): string {
		return path.basename(registration.provenance.path).slice(0, 256);
	}

	#appendFunctionHookAudit(
		registration: FunctionHookRegistration,
		invocation: FunctionHookInvocation,
		action: FunctionHookAuditRecord["action"],
		reason?: string,
		effectiveGrant: FunctionHookGrant = registration.grant,
		evidence?: unknown,
	): void {
		const record: FunctionHookAuditRecord = {
			sequence: this.#functionHookAuditSequence,
			eventId: invocation.eventId,
			correlationId: invocation.correlationId,
			eventType: invocation.eventType,
			action,
			registrationOrder: invocation.registrationOrder,
			provenance: {
				source: registration.provenance.source,
				scope: registration.provenance.scope,
				plugin: registration.provenance.plugin,
				extensionId: registration.provenance.extensionId,
				path: this.#functionHookAuditPath(registration),
			},
			payloadHash: functionHookPayloadHash(invocation.payload),
			requestedCapabilities: [...registration.grant.capabilities],
			effectiveCapabilities: [...effectiveGrant.capabilities],
			capabilityHash: functionHookGrantHash(effectiveGrant),
			...(registration.provenance.activationGeneration === undefined
				? {}
				: { activationGeneration: registration.provenance.activationGeneration }),
			...(reason === undefined ? {} : { reason: sanitizeFunctionHookReason(reason, "Function hook decision") }),
			...(evidence === undefined ? {} : { evidence: redactFunctionHookValue(evidence) }),
		};
		this.#functionHookAuditSequence += 1;
		const frozenEvidence =
			record.evidence !== null && typeof record.evidence === "object"
				? Object.freeze(cloneFunctionHookDataStrict(record.evidence))
				: record.evidence;
		const frozenRecord = Object.freeze({
			...record,
			provenance: Object.freeze(record.provenance),
			...(record.evidence === undefined ? {} : { evidence: frozenEvidence }),
		});
		this.#functionHookAudit.push(frozenRecord);
		if (this.#functionHookAudit.length > 1024) this.#functionHookAudit.shift();
		this.#functionHookAuditSink?.(frozenRecord);
	}

	#functionHookErrorResult(event: ExtensionEvent, reason: string): FunctionHookDispatchResult<ExtensionEvent> {
		if (
			event.type === "tool_call" ||
			event.type === "tool_result" ||
			event.type === "before_provider_request" ||
			event.type.startsWith("session_before_")
		) {
			return { action: "deny", reason, failed: true };
		}
		return { action: "continue", event };
	}

	async #runFunctionHookWithTimeout(
		hook: FunctionHook,
		invocation: FunctionHookInvocation,
		capabilities: ReturnType<typeof createFunctionHookCapabilities>,
		next: FunctionHookNext,
		parentSignal: AbortSignal,
		ext: Extension,
		controller: AbortController,
		assertOwner?: () => void,
		onHandlerStarted?: (settlement: Promise<void>) => void,
	): Promise<
		{ status: "ok"; value: unknown } | { status: "timeout" } | { status: "error"; error: string; stack?: string }
	> {
		const abortFromParent = () => controller.abort(parentSignal.reason);
		if (parentSignal.aborted) abortFromParent();
		else parentSignal.addEventListener("abort", abortFromParent, { once: true });
		const childInvocation = Object.freeze({ ...invocation, signal: controller.signal });
		let timer: NodeJS.Timeout | undefined;
		const timeout = new Promise<"timeout">(resolve => {
			timer = setTimeout(() => {
				controller.abort(new Error("Function hook timed out"));
				resolve("timeout");
			}, extensionHandlerTimeoutMs);
		});
		const { promise: aborted, resolve: resolveAborted } = Promise.withResolvers<"aborted">();
		const resolveAbort = () => resolveAborted("aborted");
		if (parentSignal.aborted) resolveAborted("aborted");
		else parentSignal.addEventListener("abort", resolveAbort, { once: true });
		const hookPromise = Promise.resolve().then(() => {
			assertOwner?.();
			return hook(childInvocation, capabilities, next);
		});
		onHandlerStarted?.(
			hookPromise.then(
				() => {},
				() => {},
			),
		);
		try {
			const value = await Promise.race([
				hookPromise.then(result => ({ status: "ok" as const, value: result })),
				timeout.then(status => ({ status })),
				aborted.then(status => ({ status })),
			]);
			if (value.status === "timeout" || value.status === "aborted") {
				const error =
					value.status === "timeout"
						? `handler timed out after ${extensionHandlerTimeoutMs}ms`
						: "handler aborted";
				this.emitError({ extensionPath: ext.path, event: invocation.eventType, error });
				return { status: "timeout" };
			}
			return value;
		} catch (error) {
			const message = sanitizeFunctionHookReason(
				error instanceof Error ? error.message : String(error),
				"Function hook failed",
			);
			const stack =
				error instanceof Error && error.stack
					? sanitizeFunctionHookReason(error.stack, "Function hook stack unavailable")
					: undefined;
			this.emitError({ extensionPath: ext.path, event: invocation.eventType, error: message, stack });
			return { status: "error", error: message, stack };
		} finally {
			if (timer !== undefined) clearTimeout(timer);
			parentSignal.removeEventListener("abort", abortFromParent);
			parentSignal.removeEventListener("abort", resolveAbort);
		}
	}

	/** Execute capability-scoped middleware stored in Extension.handlers. */
	async emitFunctionHooks<TEvent extends ExtensionEvent>(
		event: TEvent,
		options: {
			signal?: AbortSignal;
			correlationId?: string;
			scope?: AttemptScopeRef;
			assertOwner?: () => void;
			onHandlerStarted?: (settlement: Promise<void>) => void;
			legacyHandler?: (handler: IndexedHandler, event: TEvent) => Promise<FunctionHookDispatchResult<TEvent>>;
		} = {},
	): Promise<FunctionHookDispatchResult<TEvent>> {
		const handlers = options.legacyHandler ? this.#matchingHandlers(event, true) : this.#matchingFunctionHooks(event);
		if (handlers.length === 0) return { action: "continue", event };
		const includesLegacy = handlers.some(indexed => getFunctionHookRegistration(indexed.handler) === undefined);
		if (includesLegacy) this.#requireScopeOrFailClosed(options.scope, event.type);
		if (handlers.some(indexed => event.type !== "agent_start" || !isSdkLifecycleObserver(indexed.handler)))
			this.#markAttemptExecuted(options.scope);
		const functionHookDepth = this.#functionHookDepth.getStore() ?? 0;
		if (functionHookDepth >= 16) {
			const reason = "Function hook re-entry depth exceeded";
			this.emitError({ extensionPath: "<function-hooks>", event: event.type, error: reason });
			return this.#functionHookErrorResult(event, reason) as FunctionHookDispatchResult<TEvent>;
		}
		const parentSignal = options.signal ?? new AbortController().signal;
		const eventId = randomUUID();
		const correlationId = options.correlationId ?? eventId;
		const assertOwner = options.assertOwner;
		return await this.#functionHookDepth.run(functionHookDepth + 1, async () => {
			const invoke = async (
				index: number,
				currentEvent: TEvent,
				removedCapabilities: readonly FunctionHookCapability[],
				chainSignal: AbortSignal,
			): Promise<FunctionHookDispatchResult<TEvent>> => {
				if (index >= handlers.length) return { action: "continue", event: currentEvent, transformed: false };
				if (chainSignal.aborted)
					return this.#functionHookErrorResult(
						currentEvent,
						"Function hook chain aborted",
					) as FunctionHookDispatchResult<TEvent>;
				assertOwner?.();
				const indexed = handlers[index];
				if (!indexed) return { action: "continue", event: currentEvent, transformed: false };
				const registration = getFunctionHookRegistration(indexed.handler);
				if (!registration) {
					const legacyDispatch = await options.legacyHandler!(indexed, currentEvent);
					if (!chainSignal.aborted) assertOwner?.();
					if (legacyDispatch.action !== "continue") return legacyDispatch;
					const downstream = await invoke(index + 1, legacyDispatch.event, removedCapabilities, chainSignal);
					return legacyDispatch.transformed === true && downstream.action === "continue"
						? { ...downstream, transformed: true }
						: downstream;
				}
				const effectiveGrant = attenuateFunctionHookGrant(registration.grant, removedCapabilities);
				const downstreamRemoved = [
					...new Set([...removedCapabilities, ...(registration.grant.attenuateDownstream ?? [])]),
				];
				const wildcard = registration.event === "*" || registration.target === "*";
				let nextCalled = false;
				let nextFailureReason: string | undefined;
				let nextPromise: Promise<FunctionHookDispatchResult<TEvent>> | undefined;
				let nextReturnValue: FunctionHookResult | undefined;
				const failureResult = async (reason: string): Promise<FunctionHookDispatchResult<TEvent>> => {
					if (functionHookDenyAllowed(currentEvent, effectiveGrant))
						return { action: "deny", reason, failed: true };
					if (wildcard) {
						if (nextPromise) return await nextPromise;
						return await invoke(index + 1, currentEvent, downstreamRemoved, chainSignal);
					}
					return this.#functionHookErrorResult(currentEvent, reason) as FunctionHookDispatchResult<TEvent>;
				};
				let payload: Readonly<TEvent>;
				try {
					payload = Object.freeze(
						compatibilityPayloadForFunctionHook(currentEvent, effectiveGrant, wildcard),
					) as Readonly<TEvent>;
				} catch {
					const reason = "Function hook payload could not be snapshotted";
					this.emitError({ extensionPath: indexed.ext.path, event: currentEvent.type, error: reason });
					return failureResult(reason);
				}
				const controller = new AbortController();
				const abortFromChain = () => controller.abort(chainSignal.reason);
				if (chainSignal.aborted) abortFromChain();
				else chainSignal.addEventListener("abort", abortFromChain, { once: true });
				const invocation = Object.freeze({
					eventId,
					correlationId,
					eventType: currentEvent.type,
					provenance: Object.freeze({ ...registration.provenance }),
					registrationOrder: indexed.registrationOrder,
					payload,
					signal: controller.signal,
				}) as FunctionHookInvocation<TEvent>;
				let active = true;
				const hookCwd = this.#getSessionManager().getCwd();
				const bindings: FunctionHookCapabilityBindings = {
					cwd: hookCwd,
					ui: this.#uiContext,
					sessionMetadata: this.sessionMetadata,
					isActive: () => {
						if (!active || chainSignal.aborted || controller.signal.aborted) return false;
						assertOwner?.();
						return true;
					},
					emitMessage: (message, options) => {
						const { triggerTurn: _triggerTurn, deliverAs: _deliverAs, ...payload } = message;
						this.runtime.sendMessage(
							{
								...payload,
								display: message.display ?? false,
							},
							options,
						);
					},
					appendAudit: evidence => {
						this.#appendFunctionHookAudit(
							registration,
							invocation,
							"continue",
							undefined,
							effectiveGrant,
							evidence,
						);
					},
					fetch: (input, init) => fetch(input, init),
					readFile: (filePath, roots) =>
						readConstrainedFunctionHookFile(
							filePath,
							hookCwd,
							// Relative roots are fixed to the initial cwd; a move must not expand the grant.
							roots.map(root => path.resolve(this.cwd, root)),
						),
				};
				const capabilities = createFunctionHookCapabilities(effectiveGrant, bindings);
				const next: FunctionHookNext = async nextEvent => {
					if (nextCalled) throw new Error("Function hook next() may only be called once");
					nextCalled = true;
					const candidate = (nextEvent ?? currentEvent) as TEvent;
					if (
						nextEvent !== undefined &&
						(!isPlainFunctionHookData(candidate) ||
							!functionHookEventIdentityMatches(currentEvent, candidate) ||
							!isValidFunctionHookEventValue(candidate) ||
							!functionHookTransformAllowed(currentEvent, effectiveGrant))
					) {
						nextFailureReason = "Function hook passed an invalid or unauthorized event to next()";
						throw new Error(nextFailureReason);
					}
					let candidateSnapshot = currentEvent;
					if (nextEvent !== undefined) {
						try {
							candidateSnapshot = cloneFunctionHookDataStrict(candidate);
						} catch {
							nextFailureReason = "Function hook replacement event could not be snapshotted";
							throw new Error(nextFailureReason);
						}
					}
					nextPromise = invoke(index + 1, candidateSnapshot, downstreamRemoved, controller.signal).then(
						downstreamResult =>
							nextEvent !== undefined && downstreamResult.action === "continue"
								? { ...downstreamResult, transformed: true }
								: downstreamResult,
					);
					const continuedResult = await nextPromise;
					try {
						const publicResult =
							continuedResult.action === "continue"
								? {
										action: "continue" as const,
										event: compatibilityPayloadForFunctionHook(
											continuedResult.event,
											effectiveGrant,
											wildcard,
										),
									}
								: continuedResult.action === "return" &&
										!functionHookInspectAllowed(currentEvent, effectiveGrant, wildcard)
									? { action: "return" as const, value: "<redacted>" }
									: continuedResult;
						nextReturnValue = cloneFunctionHookDataStrict(publicResult) as FunctionHookResult;
						return nextReturnValue;
					} catch {
						nextFailureReason = "Function hook continuation result could not be snapshotted";
						throw new Error(nextFailureReason);
					}
				};
				const outcome = await this.#runFunctionHookWithTimeout(
					registration.handler,
					invocation,
					capabilities,
					next as FunctionHookNext,
					chainSignal,
					indexed.ext,
					controller,
					assertOwner,
					options.onHandlerStarted,
				);
				try {
					if (!chainSignal.aborted) assertOwner?.();
				} catch (error) {
					active = false;
					chainSignal.removeEventListener("abort", abortFromChain);
					controller.abort(error);
					throw error;
				}
				if (outcome.status === "timeout") {
					controller.abort(new Error("Function hook invocation timed out"));
					active = false;
					chainSignal.removeEventListener("abort", abortFromChain);
					this.#appendFunctionHookAudit(registration, invocation, "timeout");
					return failureResult("Function hook timed out");
				}
				if (outcome.status === "error") {
					controller.abort(new Error("Function hook invocation failed"));
					active = false;
					chainSignal.removeEventListener("abort", abortFromChain);
					this.#appendFunctionHookAudit(registration, invocation, "error", outcome.error);
					return failureResult(outcome.error);
				}
				if (nextFailureReason) {
					controller.abort(new Error(nextFailureReason));
					active = false;
					chainSignal.removeEventListener("abort", abortFromChain);
					this.#appendFunctionHookAudit(registration, invocation, "error", nextFailureReason);
					return failureResult(nextFailureReason);
				}
				if (nextCalled) {
					if (outcome.value !== undefined && outcome.value !== nextReturnValue) {
						const reason = "Function hook returned a conflicting decision after next()";
						controller.abort(new Error(reason));
						active = false;
						chainSignal.removeEventListener("abort", abortFromChain);
						this.#appendFunctionHookAudit(registration, invocation, "error", reason);
						return failureResult(reason);
					}
					let nextResult: FunctionHookDispatchResult<TEvent>;
					try {
						nextResult = (await nextPromise) as FunctionHookDispatchResult<TEvent>;
						if (!chainSignal.aborted) assertOwner?.();
					} finally {
						active = false;
						chainSignal.removeEventListener("abort", abortFromChain);
						controller.abort(new Error("Function hook invocation completed"));
					}
					this.#appendFunctionHookAudit(registration, invocation, "continue", undefined, effectiveGrant);
					return nextResult;
				}
				controller.abort(new Error("Function hook invocation completed"));
				active = false;
				chainSignal.removeEventListener("abort", abortFromChain);
				const rawResult = outcome.value;
				if (rawResult === undefined) {
					this.#appendFunctionHookAudit(registration, invocation, "continue");
					return await invoke(index + 1, currentEvent, downstreamRemoved, chainSignal);
				}
				if (
					rawResult === null ||
					!isPlainFunctionHookData(rawResult) ||
					typeof rawResult !== "object" ||
					Array.isArray(rawResult)
				) {
					const reason = "Function hook returned a non-plain result";
					this.emitError({ extensionPath: indexed.ext.path, event: currentEvent.type, error: reason });
					this.#appendFunctionHookAudit(registration, invocation, "error", reason);
					return failureResult(reason);
				}
				const action = (rawResult as { action?: unknown }).action;
				const allowedResultKeys =
					action === "continue"
						? new Set(["action", "event"])
						: action === "deny"
							? new Set(["action", "reason"])
							: action === "return"
								? new Set(["action", "value"])
								: undefined;
				if (!allowedResultKeys || Object.keys(rawResult).some(key => !allowedResultKeys.has(key))) {
					const reason = "Function hook returned unknown result fields";
					this.emitError({ extensionPath: indexed.ext.path, event: currentEvent.type, error: reason });
					this.#appendFunctionHookAudit(registration, invocation, "error", reason);
					return failureResult(reason);
				}
				if (action === "continue") {
					const candidate = (rawResult as { event?: unknown }).event;
					let nextEvent = currentEvent;
					if (candidate !== undefined) {
						if (
							!isPlainFunctionHookData(candidate) ||
							!functionHookEventIdentityMatches(currentEvent, candidate as ExtensionEvent) ||
							!isValidFunctionHookEventValue(candidate as ExtensionEvent)
						) {
							const reason = "Function hook returned an invalid transformed event";
							this.emitError({ extensionPath: indexed.ext.path, event: currentEvent.type, error: reason });
							this.#appendFunctionHookAudit(registration, invocation, "error", reason);
							return failureResult(reason);
						}
						if (!functionHookTransformAllowed(currentEvent, effectiveGrant)) {
							const reason = "Function hook transform capability was not granted";
							this.emitError({ extensionPath: indexed.ext.path, event: currentEvent.type, error: reason });
							this.#appendFunctionHookAudit(registration, invocation, "error", reason);
							return failureResult(reason);
						}
						try {
							nextEvent = cloneFunctionHookDataStrict(candidate as TEvent);
						} catch {
							const reason = "Function hook replacement event could not be snapshotted";
							this.emitError({ extensionPath: indexed.ext.path, event: currentEvent.type, error: reason });
							this.#appendFunctionHookAudit(registration, invocation, "error", reason);
							return failureResult(reason);
						}
					}
					this.#appendFunctionHookAudit(registration, invocation, "continue");
					const downstreamResult = await invoke(index + 1, nextEvent, downstreamRemoved, chainSignal);
					return candidate !== undefined && downstreamResult.action === "continue"
						? { ...downstreamResult, transformed: true }
						: downstreamResult;
				}
				if (action === "deny") {
					const reason = sanitizeFunctionHookReason(
						(rawResult as { reason?: unknown }).reason,
						"Function hook denied the event",
					);
					if (!functionHookDenyAllowed(currentEvent, effectiveGrant)) {
						const invalidReason = "Function hook deny capability was not granted";
						this.emitError({ extensionPath: indexed.ext.path, event: currentEvent.type, error: invalidReason });
						this.#appendFunctionHookAudit(registration, invocation, "error", invalidReason);
						return failureResult(invalidReason);
					}
					this.#appendFunctionHookAudit(registration, invocation, "deny", reason);
					return { action: "deny", reason } as FunctionHookDispatchResult<TEvent>;
				}
				if (action === "return" && Object.hasOwn(rawResult, "value")) {
					if (!functionHookDenyAllowed(currentEvent, effectiveGrant)) {
						const reason = "Function hook short-circuit capability was not granted";
						this.emitError({ extensionPath: indexed.ext.path, event: currentEvent.type, error: reason });
						this.#appendFunctionHookAudit(registration, invocation, "error", reason);
						return failureResult(reason);
					}
					const value = (rawResult as { value: unknown }).value;
					if (value === undefined || !isValidFunctionHookReturnValue(currentEvent, value)) {
						const reason = "Function hook returned an invalid terminal value";
						this.emitError({ extensionPath: indexed.ext.path, event: currentEvent.type, error: reason });
						this.#appendFunctionHookAudit(registration, invocation, "error", reason);
						return failureResult(reason);
					}
					let valueSnapshot: unknown;
					try {
						valueSnapshot = cloneFunctionHookDataStrict(value);
					} catch {
						const reason = "Function hook terminal value could not be snapshotted";
						this.emitError({ extensionPath: indexed.ext.path, event: currentEvent.type, error: reason });
						this.#appendFunctionHookAudit(registration, invocation, "error", reason);
						return failureResult(reason);
					}
					this.#appendFunctionHookAudit(registration, invocation, "return");
					return { action: "return", value: valueSnapshot } as FunctionHookDispatchResult<TEvent>;
				}
				const reason = "Function hook returned an invalid action";
				this.emitError({ extensionPath: indexed.ext.path, event: currentEvent.type, error: reason });
				this.#appendFunctionHookAudit(registration, invocation, "error", reason);
				return failureResult(reason);
			};
			return await invoke(0, event, [], parentSignal);
		});
	}

	#isSessionBeforeEvent(event: RunnerEmitEvent): event is SessionBeforeEvent {
		return (
			event.type === "session_before_switch" ||
			event.type === "session_before_branch" ||
			event.type === "session_before_compact" ||
			event.type === "session_before_tree"
		);
	}

	async #runHandlerWithTimeout<TEvent extends { type: string }, TResult>(
		handler: (event: TEvent, ctx: ExtensionContext) => Promise<TResult | undefined> | TResult | undefined,
		event: TEvent,
		ctx: ExtensionContext,
		ext: Extension,
		timeoutMs: number | undefined,
		onHandlerStarted?: (settlement: Promise<void>) => void,
	): Promise<TResult | undefined> {
		let timeout: NodeJS.Timeout | undefined;
		const abortController = new AbortController();
		const handlerContext = createHandlerContext(ctx, abortController.signal);
		try {
			if (timeoutMs === undefined) return await handler(event, handlerContext);
			const timeoutPromise = new Promise<typeof EXTENSION_HANDLER_TIMEOUT>(resolve => {
				timeout = setTimeout(() => resolve(EXTENSION_HANDLER_TIMEOUT), timeoutMs);
			});
			const handlerPromise = Promise.resolve(handler(event, handlerContext));
			onHandlerStarted?.(
				handlerPromise.then(
					() => {},
					() => {},
				),
			);
			const handlerResult = await Promise.race([handlerPromise, timeoutPromise]);
			if (timeout !== undefined) {
				clearTimeout(timeout);
				timeout = undefined;
			}

			if (handlerResult === EXTENSION_HANDLER_TIMEOUT) {
				const error = `handler timed out after ${timeoutMs}ms`;
				abortController.abort(new Error(error));
				logger.warn("Extension handler timed out", {
					extensionPath: ext.path,
					event: event.type,
					timeoutMs,
				});
				this.emitError({
					extensionPath: ext.path,
					event: event.type,
					error,
				});
				return undefined;
			}
			return handlerResult as TResult | undefined;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			const stack = err instanceof Error ? err.stack : undefined;
			this.emitError({
				extensionPath: ext.path,
				event: event.type,
				error: message,
				stack,
			});
			return undefined;
		} finally {
			if (timeout !== undefined) {
				clearTimeout(timeout);
			}
		}
	}

	async emit<TEvent extends RunnerEmitEvent>(
		event: TEvent,
		continueWhile?: () => boolean,
		scope?: AttemptScopeRef,
		options: { onHandlerStarted?: (settlement: Promise<void>) => void } = {},
	): Promise<RunnerEmitResult<TEvent>> {
		const eventSignal = "signal" in event && event.signal instanceof AbortSignal ? event.signal : undefined;
		let ctx: ExtensionContext | undefined;
		let result: SessionBeforeEventResult | SessionCompactingResult | undefined;
		const functionDispatch = await this.emitFunctionHooks(event, {
			signal: eventSignal,
			scope,
			onHandlerStarted: options.onHandlerStarted,
			legacyHandler: async (indexed, currentEvent) => {
				if (continueWhile && !continueWhile()) return { action: "return", value: result };
				ctx ??= this.createContext();
				const handlerResult = await this.#runHandlerWithTimeout(
					indexed.handler,
					currentEvent,
					ctx,
					indexed.ext,
					currentEvent.type === "session_shutdown" ? sessionShutdownHandlerTimeoutMs : extensionHandlerTimeoutMs,
					options.onHandlerStarted,
				);
				if (continueWhile && !continueWhile()) return { action: "return", value: result };
				if (this.#isSessionBeforeEvent(currentEvent) && handlerResult) {
					result = handlerResult as SessionBeforeEventResult;
					if (result.cancel) return { action: "return", value: result };
				}
				if (currentEvent.type === "session.compacting" && handlerResult) {
					result = handlerResult as SessionCompactingResult;
				}
				return { action: "continue", event: currentEvent };
			},
		});
		if (functionDispatch.action === "deny") {
			if (this.#isSessionBeforeEvent(event)) return { cancel: true } as RunnerEmitResult<TEvent>;
			return undefined as RunnerEmitResult<TEvent>;
		}
		if (functionDispatch.action === "return") return functionDispatch.value as RunnerEmitResult<TEvent>;
		return result as RunnerEmitResult<TEvent>;
	}

	async emitToolResult(
		event: ToolResultEvent,
		scope?: AttemptScopeRef,
		options: { signal?: AbortSignal; correlationId?: string; assertOwner?: () => void } = {},
	): Promise<ToolResultEventResult | undefined> {
		let ctx: ExtensionContext | undefined;
		const functionDispatch = await this.emitFunctionHooks(
			{ ...event },
			{
				signal: options.signal,
				correlationId: options.correlationId,
				scope,
				assertOwner: options.assertOwner,
				legacyHandler: async (indexed, currentEvent) => {
					ctx ??= this.createContext();
					const result = (await this.#runHandlerWithTimeout(
						indexed.handler,
						currentEvent,
						ctx,
						indexed.ext,
						extensionHandlerTimeoutMs,
					)) as ToolResultEventResult | undefined;
					let transformed = false;
					if (result?.content !== undefined) {
						currentEvent.content = result.content;
						transformed = true;
					}
					if (result?.details !== undefined) {
						currentEvent.details = result.details;
						transformed = true;
					}
					if (result?.isError !== undefined) {
						currentEvent.isError = result.isError;
						transformed = true;
					}
					return { action: "continue", event: currentEvent, transformed };
				},
			},
		);
		if (functionDispatch.action === "deny") {
			const denied: ToolResultEventResult = {
				content: [{ type: "text", text: functionDispatch.reason }],
				details: event.details,
				isError: true,
			};
			if (functionDispatch.failed) failedToolResultMediations.add(denied);
			return denied;
		}
		if (functionDispatch.action === "return") return functionDispatch.value as ToolResultEventResult;
		if (functionDispatch.transformed !== true) return undefined;
		const currentEvent = functionDispatch.event;
		return {
			content: currentEvent.content,
			details: currentEvent.details,
			isError: currentEvent.isError,
		};
	}

	async emitToolCall(
		event: ToolCallEvent,
		scope?: AttemptScopeRef,
		options: { signal?: AbortSignal; correlationId?: string; assertOwner?: () => void } = {},
	): Promise<ToolCallEventResult | undefined> {
		const ctx = this.createContext();
		let legacyResult: ToolCallEventResult | undefined;
		const functionDispatch = await this.emitFunctionHooks(event, {
			...options,
			scope,
			legacyHandler: async (indexed, currentEvent) => {
				try {
					const result = (await indexed.handler(currentEvent, ctx)) as ToolCallEventResult | undefined;
					if (result?.block) return { action: "return", value: result };
					if (result) legacyResult = result;
					return { action: "continue", event: currentEvent };
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					this.emitError({ extensionPath: indexed.ext.path, event: "tool_call", error: message });
					return {
						action: "return",
						value: { block: true, reason: `Extension ${indexed.ext.path} failed: ${message}` },
					};
				}
			},
		});
		if (functionDispatch.action === "deny") return { block: true, reason: functionDispatch.reason };
		if (functionDispatch.action === "return") return functionDispatch.value as ToolCallEventResult;
		event.input = functionDispatch.event.input;
		return legacyResult;
	}

	async emitUserBash(event: UserBashEvent): Promise<UserBashEventResult | undefined> {
		return this.emitUserEvent<UserBashEventResult>(event, "user_bash");
	}

	async emitUserPython(event: UserPythonEvent): Promise<UserPythonEventResult | undefined> {
		return this.emitUserEvent<UserPythonEventResult>(event, "user_python");
	}

	private async emitUserEvent<R>(
		event: UserBashEvent | UserPythonEvent,
		eventName: "user_bash" | "user_python",
	): Promise<R | undefined> {
		const ctx = this.createContext();
		const functionDispatch = await this.emitFunctionHooks(event, {
			legacyHandler: async (indexed, currentEvent) => {
				const result = await this.#runHandlerWithTimeout(
					indexed.handler,
					currentEvent,
					ctx,
					indexed.ext,
					extensionHandlerTimeoutMs,
				);
				return result === undefined
					? { action: "continue", event: currentEvent }
					: { action: "return", value: result };
			},
		});
		if (functionDispatch.action === "deny" || functionDispatch.action === "return") {
			return functionDispatch.action === "return" ? (functionDispatch.value as R) : undefined;
		}
		void eventName;
		return undefined;
	}

	async emitResourcesDiscover(
		cwd: string,
		reason: ResourcesDiscoverEvent["reason"],
	): Promise<{
		skillPaths: Array<{ path: string; extensionPath: string }>;
		promptPaths: Array<{ path: string; extensionPath: string }>;
		themePaths: Array<{ path: string; extensionPath: string }>;
	}> {
		let ctx: ExtensionContext | undefined;
		const skillPaths: Array<{ path: string; extensionPath: string }> = [];
		const promptPaths: Array<{ path: string; extensionPath: string }> = [];
		const themePaths: Array<{ path: string; extensionPath: string }> = [];
		const functionDispatch = await this.emitFunctionHooks(
			{ type: "resources_discover", cwd, reason },
			{
				legacyHandler: async (indexed, currentEvent) => {
					ctx ??= this.createContext();
					const result = (await this.#runHandlerWithTimeout(
						indexed.handler,
						currentEvent,
						ctx,
						indexed.ext,
						extensionHandlerTimeoutMs,
					)) as ResourcesDiscoverResult | undefined;
					if (result?.skillPaths?.length)
						skillPaths.push(...result.skillPaths.map(path => ({ path, extensionPath: indexed.ext.path })));
					if (result?.promptPaths?.length)
						promptPaths.push(...result.promptPaths.map(path => ({ path, extensionPath: indexed.ext.path })));
					if (result?.themePaths?.length)
						themePaths.push(...result.themePaths.map(path => ({ path, extensionPath: indexed.ext.path })));
					return { action: "continue", event: currentEvent };
				},
			},
		);
		if (functionDispatch.action === "deny") return { skillPaths: [], promptPaths: [], themePaths: [] };
		if (functionDispatch.action === "return")
			return functionDispatch.value as {
				skillPaths: Array<{ path: string; extensionPath: string }>;
				promptPaths: Array<{ path: string; extensionPath: string }>;
				themePaths: Array<{ path: string; extensionPath: string }>;
			};
		return { skillPaths, promptPaths, themePaths };
	}

	/** Emit input event. Transforms chain, "handled" short-circuits. */
	async emitInput(
		text: string,
		images: ImageContent[] | undefined,
		source: "interactive" | "sdk" | "extension",
	): Promise<InputEventResult> {
		const ctx = this.createContext();
		const functionDispatch = await this.emitFunctionHooks(
			{ type: "input", text, images, source },
			{
				legacyHandler: async (indexed, currentEvent) => {
					const result = (await this.#runHandlerWithTimeout(
						indexed.handler,
						currentEvent,
						ctx,
						indexed.ext,
						extensionHandlerTimeoutMs,
					)) as InputEventResult | undefined;
					if (result?.handled) return { action: "return", value: result };
					if (result?.text !== undefined || result?.images !== undefined) {
						currentEvent.text = result.text ?? currentEvent.text;
						currentEvent.images = result.images ?? currentEvent.images;
						return { action: "continue", event: currentEvent, transformed: true };
					}
					return { action: "continue", event: currentEvent };
				},
			},
		);
		if (functionDispatch.action === "deny") return { handled: true };
		if (functionDispatch.action === "return") return functionDispatch.value as InputEventResult;
		const transformedInput = functionDispatch.event;
		return transformedInput.text !== text || transformedInput.images !== images
			? { text: transformedInput.text, images: transformedInput.images }
			: {};
	}

	async emitContext(messages: AgentMessage[], scope?: AttemptScopeRef, signal?: AbortSignal): Promise<AgentMessage[]> {
		let ctx: ExtensionContext | undefined;
		const functionDispatch = await this.emitFunctionHooks(
			{ type: "context", messages },
			{
				signal,
				scope,
				legacyHandler: async (indexed, currentEvent) => {
					ctx ??= this.createContext();
					const result = (await this.#runHandlerWithTimeout(
						indexed.handler,
						currentEvent,
						ctx,
						indexed.ext,
						extensionHandlerTimeoutMs,
					)) as ContextEventResult | undefined;
					if (!result?.messages) return { action: "continue", event: currentEvent };
					currentEvent.messages = result.messages;
					return { action: "continue", event: currentEvent, transformed: true };
				},
			},
		);
		if (functionDispatch.action === "deny") throw new Error(functionDispatch.reason);
		if (functionDispatch.action === "return") return functionDispatch.value as AgentMessage[];
		return functionDispatch.event.messages;
	}

	async emitBeforeProviderRequest(
		payload: unknown,
		scope?: AttemptScopeRef,
		signal?: AbortSignal,
	): Promise<BeforeProviderRequestEventResult> {
		const ctx = this.createContext();
		const functionDispatch = await this.emitFunctionHooks(
			{ type: "before_provider_request", payload },
			{
				signal,
				scope,
				legacyHandler: async (indexed, currentEvent) => {
					const result = await this.#runHandlerWithTimeout(
						indexed.handler,
						currentEvent,
						ctx,
						indexed.ext,
						extensionHandlerTimeoutMs,
					);
					if (result === undefined) return { action: "continue", event: currentEvent };
					currentEvent.payload = result;
					return { action: "continue", event: currentEvent, transformed: true };
				},
			},
		);
		if (functionDispatch.action === "deny") throw new Error(functionDispatch.reason);
		if (functionDispatch.action === "return") return functionDispatch.value;
		return functionDispatch.event.payload;
	}

	async emitAfterProviderResponse(
		response: ProviderResponseMetadata,
		_model?: Model,
		scope?: AttemptScopeRef,
		signal?: AbortSignal,
	): Promise<void> {
		const ctx = this.createContext();
		const functionDispatch = await this.emitFunctionHooks(
			{
				type: "after_provider_response",
				status: response.status,
				headers: response.headers,
				requestId: response.requestId,
				metadata: response.metadata,
			},
			{
				signal,
				scope,
				legacyHandler: async (indexed, currentEvent) => {
					await this.#runHandlerWithTimeout(
						indexed.handler,
						currentEvent,
						ctx,
						indexed.ext,
						extensionHandlerTimeoutMs,
					);
					return { action: "continue", event: currentEvent };
				},
			},
		);
		if (functionDispatch.action !== "continue") return;
	}

	async emitBeforeAgentStart(
		prompt: string,
		images: ImageContent[] | undefined,
		systemPrompt: string[],
		signal?: AbortSignal,
	): Promise<BeforeAgentStartCombinedResult | undefined> {
		const ctx = this.createContext();
		const messages: NonNullable<BeforeAgentStartEventResult["message"]>[] = [];
		const functionDispatch = await this.emitFunctionHooks(
			{
				type: "before_agent_start",
				prompt,
				images,
				systemPrompt,
			},
			{
				signal,
				legacyHandler: async (indexed, currentEvent) => {
					const result = await this.#runHandlerWithTimeout(
						indexed.handler,
						currentEvent,
						ctx,
						indexed.ext,
						extensionHandlerTimeoutMs,
					);
					if (!result) return { action: "continue", event: currentEvent };
					const unsupportedFields = unsupportedBeforeAgentStartResultFields(result);
					if (unsupportedFields.length > 0) {
						this.emitError({
							extensionPath: indexed.ext.path,
							event: "before_agent_start",
							error: `Unsupported before_agent_start result field(s): ${unsupportedFields.join(", ")}. Supported fields: message, systemPrompt.`,
						});
					}
					const legacyResult = result as BeforeAgentStartEventResult;
					if (legacyResult.message) messages.push(legacyResult.message);
					if (legacyResult.systemPrompt === undefined) return { action: "continue", event: currentEvent };
					currentEvent.systemPrompt = legacyResult.systemPrompt;
					return { action: "continue", event: currentEvent, transformed: true };
				},
			},
		);
		if (functionDispatch.action === "deny") throw new Error(functionDispatch.reason);
		if (functionDispatch.action === "return") return functionDispatch.value as BeforeAgentStartCombinedResult;
		const transformedPrompt = functionDispatch.event.prompt;
		const transformedImages = functionDispatch.event.images;
		const transformedSystemPrompt = functionDispatch.event.systemPrompt;
		const promptModified = transformedPrompt !== prompt;
		const imagesModified = JSON.stringify(transformedImages) !== JSON.stringify(images);
		const systemPromptModified = JSON.stringify(transformedSystemPrompt) !== JSON.stringify(systemPrompt);
		if (messages.length > 0 || systemPromptModified || promptModified || imagesModified) {
			return {
				...(messages.length > 0 ? { messages } : {}),
				...(systemPromptModified ? { systemPrompt: transformedSystemPrompt } : {}),
				...(promptModified ? { prompt: transformedPrompt } : {}),
				...(imagesModified ? { images: transformedImages } : {}),
			};
		}

		return undefined;
	}
}
