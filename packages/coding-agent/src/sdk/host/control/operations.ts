import * as crypto from "node:crypto";
import type {
	ActivityControlOperation,
	ActivityControlQueryOperation,
	AuthorizationControlOperation,
	ProviderSetupMutationOperation,
	SdkOperatorOperation,
	SdkPreferenceControlOperation,
	SideConversationOperation,
} from "../../protocol/client-control-contracts";

export type ControlValue = unknown;
export type AbortMode = "turn" | "terminal";
export type AbortScope = "turn" | "owned";

/**
 * Terminal-mode C04 `turn.abort` input. `scope` selects whether exact causal
 * owned work (background Bash/task jobs, detached subagents) is also stopped
 * (`"owned"`) or left running so its completion can resume the root worker
 * (`"turn"`, the default).
 */
export interface TerminalAbortInput {
	mode: "terminal";
	scope?: AbortScope;
	/** Broker-authorized local override; public SDK callers cannot grant this authority. */
	operator?: boolean;
	/** Optional exact SDK commandId:turnId binding; mismatches leave a successor turn running. */
	expectedSdkRunToken?: string;
	/** Active SDK turn identity this abort is bound to at effect admission. */
	expectedTurnId?: string;
	/** Monotonic awaited-hold boundary generation this abort is bound to at effect admission. */
	expectedHoldGeneration?: number;
}
export type ControlInput = Record<string, unknown>;

/**
 * Narrow host contract used by control dispatch. Implementations adapt an
 * AgentSession and its controllers without exposing those concrete types here.
 */
export interface ControlSurface {
	prompt(
		text: string,
		images?: ControlValue,
		clientRef?: string,
		stagedImages?: ControlValue,
		holdAwaitedJobs?: boolean,
		expectedSdkRunToken?: string | null,
	): Promise<ControlValue> | ControlValue;
	imageBegin?(input: ControlValue): Promise<ControlValue> | ControlValue;
	imageAppend?(input: ControlValue): Promise<ControlValue> | ControlValue;
	imageFinish?(input: ControlValue): Promise<ControlValue> | ControlValue;
	imageDiscard?(input: ControlValue): Promise<ControlValue> | ControlValue;
	steer(text: string, clientRef?: string, expectedSdkRunToken?: string): Promise<ControlValue> | ControlValue;
	followUp(text: string): Promise<ControlValue> | ControlValue;
	abort(): Promise<ControlValue> | ControlValue;
	/** Terminal abort: stop the current root turn (and optionally exact owned work). */
	abortTerminal?(input: TerminalAbortInput, idempotencyKey?: string): Promise<ControlValue> | ControlValue;
	/**
	 * Replace the active run, or queue the text as a steer when the requester does
	 * not own it. `idempotencyKey` binds that steer to the request (see
	 * `abortAndPromptSteerClientRef`), so a retry replays it instead of queueing it again.
	 */
	abortAndPrompt(text: string, idempotencyKey?: string): Promise<ControlValue> | ControlValue;
	answerAsk(id: string, answer: ControlValue): Promise<ControlValue> | ControlValue;
	answerGate(
		id: string,
		response: ControlValue,
		expectedSessionId?: string,
		idempotencyKey?: string,
		options?: { executionApprovalVerified?: boolean },
	): Promise<ControlValue> | ControlValue;
	approvePlan(id: string, choice: ControlValue, expectedSessionId?: string): Promise<ControlValue> | ControlValue;
	invokeSkill(
		name: string,
		args: ControlValue,
		clientRef?: string,
		holdAwaitedJobs?: boolean,
	): Promise<ControlValue> | ControlValue;
	setPlanMode(on: boolean): Promise<ControlValue> | ControlValue;
	operateGoal(op: string, objective?: string): Promise<ControlValue> | ControlValue;
	replaceTodo(items: ControlValue): Promise<ControlValue> | ControlValue;
	sideControl?(
		operation: Exclude<SideConversationOperation, "btw.read">,
		input: ControlInput,
	): Promise<ControlValue> | ControlValue;

	authorizationControl?(
		operation: AuthorizationControlOperation,
		input: ControlInput,
	): Promise<ControlValue> | ControlValue;
	providerSetupControl?(
		operation: ProviderSetupMutationOperation,
		input: ControlInput,
	): Promise<ControlValue> | ControlValue;
	operatorControl?(
		operation: Exclude<SdkOperatorOperation, "operator.read">,
		input: ControlInput,
	): Promise<ControlValue> | ControlValue;
	activityControl?(
		operation: Exclude<ActivityControlOperation, ActivityControlQueryOperation>,
		input: ControlInput,
	): Promise<ControlValue> | ControlValue;
	preferenceControl?(
		operation: SdkPreferenceControlOperation,
		input: ControlInput,
	): Promise<ControlValue> | ControlValue;
	reviseSession?(input: ControlInput): Promise<ControlValue> | ControlValue;

	setModel(id: string, thinkingLevel?: ControlValue): Promise<ControlValue> | ControlValue;
	/** Bind a startup default model without recording a user selection. */
	bindStartupModel?(
		id: string,
		thinkingLevel?: ControlValue,
		options?: { deadline?: number; signal?: AbortSignal },
	): Promise<ControlValue> | ControlValue;
	setModelProfile(id: string): Promise<ControlValue> | ControlValue;
	cycleModel(): Promise<ControlValue> | ControlValue;
	setThinking(level: ControlValue): Promise<ControlValue> | ControlValue;
	cycleThinking(): Promise<ControlValue> | ControlValue;
	setPermissionMode(mode: ControlValue): Promise<ControlValue> | ControlValue;
	configurePermissionChannel?(input: ControlInput): Promise<ControlValue> | ControlValue;
	respondPermission?(input: ControlInput): ControlValue;
	setQueueMode(kind: string, mode: ControlValue): Promise<ControlValue> | ControlValue;
	runCompaction(): Promise<ControlValue> | ControlValue;
	setAutoCompaction(on: boolean): Promise<ControlValue> | ControlValue;
	setAutoRetry(on: boolean): Promise<ControlValue> | ControlValue;
	abortRetry(): Promise<ControlValue> | ControlValue;
	executeBash(cmd: string): Promise<ControlValue> | ControlValue;
	abortBash(): Promise<ControlValue> | ControlValue;
	newSession(): Promise<ControlValue> | ControlValue;
	forkSession(): Promise<ControlValue> | ControlValue;
	resumeSession(id: string): Promise<ControlValue> | ControlValue;
	closeSession(capability?: string, ifIdle?: boolean): Promise<ControlValue> | ControlValue;
	switchSession(id: string): Promise<ControlValue> | ControlValue;
	branchSession(entryId: string): Promise<ControlValue> | ControlValue;
	renameSession(name: string): Promise<ControlValue> | ControlValue;
	handoffSession(target: ControlValue): Promise<ControlValue> | ControlValue;
	exportHtml(): Promise<ControlValue> | ControlValue;
	patchConfig(patch: ControlValue): Promise<ControlValue> | ControlValue;
	reloadRuntime(components: ControlValue): Promise<ControlValue> | ControlValue;
	login(provider: string): Promise<ControlValue> | ControlValue;
	registerHostTools(defs: ControlValue): Promise<ControlValue> | ControlValue;
	registerHostUri(defs: ControlValue): Promise<ControlValue> | ControlValue;
	setServiceTier(tier: ControlValue): Promise<ControlValue> | ControlValue;
	setActiveTools(names: ControlValue): Promise<ControlValue> | ControlValue;
	removeQueueMessage(id: string): Promise<ControlValue> | ControlValue;
	moveQueueMessage(id: string, position: { before?: string; after?: string }): Promise<ControlValue> | ControlValue;
	updateQueueMessage(id: string, patch: ControlValue): Promise<ControlValue> | ControlValue;
	setExtensionEnabled(id: string, on: boolean): Promise<ControlValue> | ControlValue;
	clearContext(confirm: boolean): Promise<ControlValue> | ControlValue;
	deleteSession(id: string, confirm: boolean): Promise<ControlValue> | ControlValue;
	moveCwd(path: string): Promise<ControlValue> | ControlValue;
	retryLast(): Promise<ControlValue> | ControlValue;
	retryNow(): Promise<ControlValue> | ControlValue;
	backgroundBash(): Promise<ControlValue> | ControlValue;
	/**
	 * Ephemeral side question (`/btw`): answers from the current session context
	 * and the caller's earlier side exchanges without owning a turn or appending
	 * anything to the session transcript. Receives the raw control input, which
	 * the handler validates.
	 */
	askBtw(input: ControlInput, signal?: AbortSignal): Promise<ControlValue> | ControlValue;
	/** Returns the current revision for a registry revision resource. */
	/** Installed per-session registry rows. Dispatch rejects other rows before invoking a surface method. */
	installedOperations?: ReadonlySet<string>;
	revisionProvider?(resource: string): Promise<string | undefined> | string | undefined;
}

export const ABORT_AND_PROMPT_STEER_CLIENT_REF_PREFIX = "abort-and-prompt:";

/**
 * Durable steer clientRef for a `turn.abort_and_prompt` request that degraded to a
 * steer. It is derived from the request idempotency key, so every retry of that
 * request names the same steer reservation; dispatch reserves the prefix so it
 * cannot collide with caller-chosen `turn.steer` clientRefs. Without a key there is no
 * stable identity and the steer is not deduplicated.
 */
export function abortAndPromptSteerClientRef(idempotencyKey: string | undefined): string | undefined {
	if (idempotencyKey === undefined) return undefined;
	return `${ABORT_AND_PROMPT_STEER_CLIENT_REF_PREFIX}${crypto.createHash("sha256").update(idempotencyKey).digest("hex")}`;
}
