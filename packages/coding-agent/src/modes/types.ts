import type { AgentMessage } from "@gajae-code/agent-core";
import type { CompactionOutcome } from "@gajae-code/agent-core/compaction";
import type {
	AssistantMessage,
	CredentialRemovalTarget,
	ImageContent,
	Message,
	UsageReport,
} from "@gajae-code/ai/core";
import type { Component, Container, EditorTheme, Loader, SlashCommand, Spacer, Text, TUI } from "@gajae-code/tui";
import type { KeybindingsManager } from "../config/keybindings";
import type { Settings } from "../config/settings";
import type {
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetContent,
	ExtensionWidgetOptions,
} from "../extensibility/extensions";
import type { CompactOptions } from "../extensibility/extensions/types";
import type { Skill } from "../extensibility/skills";
import type { MCPManager } from "../runtime-mcp";
import type { NotificationSessionReconcileResult, NotificationSessionStatus } from "../sdk/bus/session-control";
import type { AgentSession, AgentSessionEvent } from "../session/agent-session";
import type { HistoryStorage } from "../session/history-storage";
import type { SessionContext, SessionManager } from "../session/session-manager";
import type { CredentialAutoImportOptions } from "../setup/credential-auto-import";
import type { UsageDeniedAccount } from "../slash-commands/helpers/usage-report";
import type { LspStartupServerInfo } from "../tools";
import type { AssistantMessageComponent } from "./components/assistant-message";
import type { BashExecutionComponent } from "./components/bash-execution";
import type { CommandPaletteAction } from "./components/command-palette";
import type { CustomEditor } from "./components/custom-editor";
import type { EvalExecutionComponent } from "./components/eval-execution";
import type { PetMode } from "./components/gajae-pet-widget";
import type { HookEditorComponent } from "./components/hook-editor";
import type { HookInputComponent } from "./components/hook-input";
import type { HookSelectorComponent } from "./components/hook-selector";
import type { HubTab } from "./components/session-hub";
import type { ToolExecutionHandle } from "./components/tool-execution";
import type { StatusLineComponent } from "./components/tool-status-header";
import type { EventController } from "./controllers/event-controller";
import type { IrcObservationLedger } from "./irc-observation-ledger";
import type { IrcObservationPresence } from "./irc-observation-presence";
import type { MainRoot } from "./main-root";
import type { OAuthManualInputManager } from "./oauth-manual-input";
import type { PromptSuggestionController } from "./prompt-suggestion-controller";
import type { Theme } from "./theme/theme";
import type { ParsedIrcMessage } from "./utils/irc-message";

export type TranscriptRebuildPolicy = "replace-identity" | "reconcile-same-transcript";
export type CompactionQueuedMessage = {
	text: string;
	/** A transformed command cannot establish explicit user intent on replay. */
	inputRewritten?: true;
	/** Editor handback only; normal delivery uses the input hook's result in text. */
	originalText?: string;
	mode: "steer" | "followUp";
	followUpQueuePolicy?: "sequential";
	/** Composer steers stay one per poll even under `steeringMode: "all"`. */
	steerQueuePolicy?: "sequential";
};

export type SubmittedUserInput = {
	text: string;
	inputRewritten?: true;
	images?: ImageContent[];
	/** Retry runs input hooks again, so restore their input rather than their output. */
	originalDraft?: { text: string; images?: ImageContent[] };
	/** Original composer marker number for each submitted image, before input hooks rewrite text. */
	imageSlots?: readonly number[];
	customType?: string;
	display?: boolean;
	cancelled: boolean;
	started: boolean;
};

export type ComposerSubmissionOptions = Readonly<{
	ownsComposer: boolean;
	editor: CustomEditor;
	inputRewritten?: true;
}>;
export type CompactionQueueOptions = ComposerSubmissionOptions & { originalText?: string };

export function canApplyComposerSubmission(
	options: ComposerSubmissionOptions | undefined,
	editor: CustomEditor,
): boolean {
	return options === undefined || (options.ownsComposer && editor === options.editor);
}

type PartialActivityStatusContainer = Partial<Pick<Container, "children" | "clear" | "detachChild" | "addChild">>;

export type ActivityIndicatorStopOptions = Readonly<{
	restoreBackground?: boolean;
	/** The terminal event is authoritative even if the session's streaming flag has not settled yet. */
	foregroundSettled?: boolean;
}>;

export function clearInteractiveActivityIndicator(ctx: {
	loadingAnimation?: Loader;
	statusContainer?: PartialActivityStatusContainer;
	clearLoadingAnimation?: () => void;
}): void {
	if (ctx.clearLoadingAnimation) {
		ctx.clearLoadingAnimation();
		return;
	}
	ctx.loadingAnimation?.stop();
	ctx.loadingAnimation = undefined;
	ctx.statusContainer?.clear?.();
}

export function stopInteractiveActivityIndicator(
	ctx: {
		loadingAnimation?: Loader;
		statusContainer?: PartialActivityStatusContainer;
		stopLoadingAnimation?: (options?: ActivityIndicatorStopOptions) => void;
	},
	options?: ActivityIndicatorStopOptions,
): void {
	if (ctx.stopLoadingAnimation) {
		ctx.stopLoadingAnimation(options);
		return;
	}
	clearInteractiveActivityIndicator(ctx);
}

export function clearInteractiveActivityLoaders(
	ctx: Pick<
		InteractiveModeContext,
		| "autoCompactionLoader"
		| "autoCompactionEscapeHandler"
		| "retryLoader"
		| "retryCountdownTimer"
		| "retryEscapeHandler"
		| "retryEscapePrimed"
		| "editor"
	>,
): void {
	ctx.autoCompactionLoader?.stop();
	ctx.autoCompactionLoader = undefined;
	if (ctx.autoCompactionEscapeHandler) ctx.editor.onEscape = ctx.autoCompactionEscapeHandler;
	ctx.autoCompactionEscapeHandler = undefined;
	ctx.retryLoader?.stop();
	ctx.retryLoader = undefined;
	if (ctx.retryCountdownTimer) clearInterval(ctx.retryCountdownTimer);
	ctx.retryCountdownTimer = undefined;
	if (ctx.retryEscapeHandler) ctx.editor.onEscape = ctx.retryEscapeHandler;
	ctx.retryEscapeHandler = undefined;
	ctx.retryEscapePrimed = false;
}

// The global interrupt listener runs before editor dispatch. Only the installed
// callback of a still-mounted manual command can override maintenance cancellation.
export const manualCommandEscapeHandlers = new WeakSet<() => void>();

export function suspendInteractiveActivityIndicator(ctx: {
	loadingAnimation?: Loader;
	statusContainer?: PartialActivityStatusContainer;
	stopLoadingAnimation?: (options?: ActivityIndicatorStopOptions) => void;
	syncActivityIndicator?: () => void;
	suspendActivityIndicator?: () => () => void;
}): () => void {
	if (ctx.suspendActivityIndicator) return ctx.suspendActivityIndicator();
	const suspendedLoader = ctx.loadingAnimation;
	const statusContainer = ctx.statusContainer;
	const canTransferMountedLoader =
		Array.isArray(statusContainer?.children) &&
		typeof statusContainer.detachChild === "function" &&
		typeof statusContainer.addChild === "function";
	const wasMounted =
		canTransferMountedLoader && suspendedLoader !== undefined && statusContainer.children?.includes(suspendedLoader);
	if (suspendedLoader && wasMounted) statusContainer.detachChild?.(suspendedLoader);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		if (
			wasMounted &&
			suspendedLoader &&
			ctx.loadingAnimation === suspendedLoader &&
			Array.isArray(statusContainer?.children) &&
			!statusContainer.children.includes(suspendedLoader)
		) {
			statusContainer.addChild?.(suspendedLoader);
		}
		syncInteractiveActivityIndicator(ctx);
	};
}

export function syncInteractiveActivityIndicator(ctx: { syncActivityIndicator?: () => void }): void {
	ctx.syncActivityIndicator?.();
}
export type TodoStatus = "pending" | "in_progress" | "completed" | "abandoned";

export type TodoItem = {
	content: string;
	status: TodoStatus;
	details?: string;
	notes?: string[];
};

export type TodoPhase = {
	name: string;
	tasks: TodoItem[];
};

export type IrcArrivalSnapshot = Readonly<{
	resolvedToggleKey: string | null;
}>;

export interface InteractiveModeContext {
	// UI access
	ui: TUI;
	mainRoot: MainRoot;
	chatContainer: Container;
	pendingMessagesContainer: Container;
	statusContainer: Container;
	todoContainer: Container;
	btwContainer: Container;
	editor: CustomEditor;
	editorContainer: Container;
	hookWidgetContainerAbove: Container;
	hookWidgetContainerBelow: Container;
	statusLine: StatusLineComponent;

	// Session access
	session: AgentSession;
	sessionManager: SessionManager;
	settings: Settings;
	keybindings: KeybindingsManager;
	agent: AgentSession["agent"];
	eventController: EventController;
	historyStorage?: HistoryStorage;
	mcpManager?: MCPManager;
	lspServers?: LspStartupServerInfo[];

	/** Shared controller query; absent in ACP/lightweight test contexts. */
	getCurrentSessionNotificationStatus?(): NotificationSessionStatus | undefined;
	/** Toggle only the current session; absent in ACP/lightweight test contexts. */
	setCurrentSessionNotificationsEnabled?(enabled: boolean): Promise<NotificationSessionReconcileResult | undefined>;
	readonly ircLedger: IrcObservationLedger;
	/** Per-surface rendered IRC observation presence for send-card suppression. */
	readonly ircObservationPresence?: IrcObservationPresence;
	// State
	isInitialized: boolean;
	isBackgrounded: boolean;
	isBashMode: boolean;
	isBashNoContext: boolean;
	toolOutputExpanded: boolean;
	todoExpanded: boolean;
	hideThinkingBlock: boolean;
	pendingImages: ImageContent[];
	compactionQueuedMessages: CompactionQueuedMessage[];
	pendingTools: Map<string, ToolExecutionHandle>;
	pendingBashComponents: BashExecutionComponent[];
	bashComponent: BashExecutionComponent | undefined;
	pendingPythonComponents: EvalExecutionComponent[];
	pythonComponent: EvalExecutionComponent | undefined;
	isPythonMode: boolean;
	streamingComponent: AssistantMessageComponent | undefined;
	streamingMessage: AssistantMessage | undefined;
	loadingAnimation: Loader | undefined;
	autoCompactionLoader: Loader | undefined;
	retryLoader: Loader | undefined;
	autoCompactionEscapeHandler?: () => void;
	retryEscapeHandler?: () => void;
	retryEscapePrimed: boolean;
	retryCountdownTimer?: NodeJS.Timeout;
	unsubscribe?: () => void;
	onInputCallback?: (input: SubmittedUserInput) => void;
	optimisticUserMessageSignature: string | undefined;
	locallySubmittedUserSignatures: Set<string>;
	optimisticInjectedSignatures: Map<string, number>;
	lastSigintTime: number;
	lastEscapeTime: number;
	lastComposerClearEscapeTime: number;
	shutdownRequested: boolean;
	hookSelector: HookSelectorComponent | undefined;
	hookInput: HookInputComponent | undefined;
	hookEditor: HookEditorComponent | undefined;
	lastStatusSpacer: Spacer | undefined;
	lastStatusText: Text | undefined;
	fileSlashCommands: Set<string>;
	skillCommands: Map<string, Skill>;
	oauthManualInput: OAuthManualInputManager;
	todoPhases: TodoPhase[];
	/** Ghost-text next-prompt prediction; absent in ACP/lightweight test contexts. */
	promptSuggestion?: PromptSuggestionController;

	// Lifecycle
	init(): Promise<void>;
	shutdown(): Promise<void>;
	checkShutdownRequested(): Promise<void>;
	isStopped?(): boolean;
	onStop(callback: () => void): () => void;

	// Extension UI integration
	setToolUIContext(uiContext: ExtensionUIContext, hasUI: boolean): void;
	initializeHookRunner(uiContext: ExtensionUIContext, hasUI: boolean): void;
	createBackgroundUiContext(): ExtensionUIContext;
	setEditorComponent(
		factory: ((tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => CustomEditor) | undefined,
	): void;

	// Event handling
	handleBackgroundEvent(event: AgentSessionEvent): Promise<void>;

	// UI helpers
	showStatus(message: string, options?: { dim?: boolean }): void;
	showError(message: string): void;
	showWarning(message: string): void;
	beginOAuthUrlForCopy(url: string): () => void;
	hasOAuthUrlForCopy(): boolean;
	copyOAuthUrl(): Promise<void>;
	notifyConfigChanged?: () => Promise<void> | void;
	showNewVersionNotification(newVersion: string): void;
	clearEditor(): void;
	updatePendingMessagesDisplay(): void;
	queueCompactionMessage(text: string, mode: "steer" | "followUp", options?: CompactionQueueOptions): void;
	flushCompactionQueue(options?: { willRetry?: boolean }): Promise<void>;
	flushPendingBashComponents(): void;
	setWorkingMessage(message?: string): void;
	applyPendingWorkingMessage(): void;
	ensureLoadingAnimation(): void;
	clearLoadingAnimation(): void;
	syncActivityIndicator(): void;
	suspendActivityIndicator(): () => void;
	stopLoadingAnimation(options?: ActivityIndicatorStopOptions): void;
	/**
	 * Commit a pet mode through the shared result-returning policy: capability
	 * is rechecked immediately before mutation and the preference persists only
	 * on acceptance. Returns whether the commit was accepted.
	 */
	setPetMode(mode: PetMode): boolean;
	/** Live-preview a pet skin during a selector without persisting. */
	previewPetMode(mode: PetMode): void;
	/**
	 * Commit a settings-overlay pet change without re-mounting the composer.
	 * Same shared commit policy and result semantics as `setPetMode`.
	 */
	commitPetPreviewMode(mode: PetMode): boolean;
	/** Re-mount the composer (pet-aware) after an overlay/selector closes. */
	restoreComposer(): void;
	startPendingSubmission(
		input: {
			text: string;
			images?: ImageContent[];
			imageSlots?: readonly number[];
			originalDraft?: SubmittedUserInput["originalDraft"];
			customType?: string;
			display?: boolean;
		},
		options?: ComposerSubmissionOptions,
	): SubmittedUserInput;
	cancelPendingSubmission(): boolean;
	/**
	 * True while a submission is pending: not yet started, or started but still
	 * awaiting prompt delivery (`session.prompt()` has not flipped streaming yet).
	 * Interrupt handling uses this to keep a started-preflight submission
	 * cancellable instead of misclassifying its loader as stale (#4741).
	 */
	hasPendingSubmission(): boolean;
	markPendingSubmissionStarted(input: SubmittedUserInput): boolean;
	finishPendingSubmission(input: SubmittedUserInput): void;
	/**
	 * Marks a locally-initiated user submission so the eventual `message_start`
	 * event for that user message does not clobber the editor draft (see #783).
	 * Returns a dispose function that removes the signature; call it on
	 * delivery failure so a retry can be re-marked cleanly.
	 */
	recordLocalSubmission(text: string, imageCount?: number): () => void;
	/**
	 * Wraps `fn` in a `recordLocalSubmission` marker that is automatically
	 * removed if `fn` rejects. Use this for the common case where a thrown
	 * delivery error should leave the signature set untouched.
	 */
	withLocalSubmission<T>(text: string, fn: () => Promise<T>, options?: { imageCount?: number }): Promise<T>;
	isKnownSlashCommand(text: string): boolean;
	addMessageToChat(message: AgentMessage, options?: { populateHistory?: boolean }): Component[];
	addLiveIrcObservationToChat(message: ParsedIrcMessage, arrival: IrcArrivalSnapshot): Component[];
	removeRenderedIrcInlineComponents(observationId: string): readonly Component[] | undefined;
	resetRenderedIrcInlineComponents(): readonly (readonly Component[])[];
	renderSessionContext(
		sessionContext: SessionContext,
		options?: { updateFooter?: boolean; populateHistory?: boolean; preserveBackgroundTools?: boolean },
	): void;
	rebuildInitialMessages(
		policy: TranscriptRebuildPolicy,
		prebuiltContext?: SessionContext,
		options?: { preserveExistingChat?: boolean },
	): void;
	getUserMessageText(message: Message): string;
	getAssistantViewportAnchorId?(message: AssistantMessage): string;
	findLastAssistantMessage(): AssistantMessage | undefined;
	extractAssistantText(message: AssistantMessage): string;
	/** Records one semantic visible-transcript mutation for the sticky viewport. */
	recordVisibleTranscriptMutation?(): void;
	resetAssistantTextPresentation(): void;
	updateEditorTopBorder(): void;
	updateEditorBorderColor(): void;
	rebuildChatFromMessages(policy: TranscriptRebuildPolicy): void;
	updateEditorChrome(): void;
	setTodos(todos: TodoItem[] | TodoPhase[]): void;
	reloadTodos(): Promise<void>;
	toggleTodoExpansion(): void;

	// IRC history
	captureIrcArrivalSnapshot(): IrcArrivalSnapshot;
	resetIrcSession(): void;
	// Command handling
	handleExportCommand(text: string): Promise<void>;
	handleShareCommand(): Promise<void>;
	handleCopyCommand(): void;
	handleTodoCommand(args: string): Promise<void>;
	handleSessionCommand(): Promise<void>;

	handleUsageCommand(reports?: UsageReport[] | null, denied?: UsageDeniedAccount[]): Promise<void>;
	handleChangelogCommand(showFull?: boolean): Promise<void>;
	handleHotkeysCommand(): void;
	handleHelpCommand(): void;
	handleToolsCommand(): void;
	handleContextCommand(): void;
	handleDumpCommand(): void;
	handleDebugTranscriptCommand(): Promise<void>;
	handleClearCommand(): Promise<boolean>;
	handleContextClearCommand(): Promise<void>;
	handleDropCommand(): Promise<boolean>;
	handleForkCommand(): Promise<void>;
	handleBashCommand(command: string, excludeFromContext?: boolean): Promise<void>;
	handlePythonCommand(code: string, excludeFromContext?: boolean): Promise<void>;
	handleMCPCommand(text: string): Promise<void>;
	handleSSHCommand(text: string): Promise<void>;
	handleCompactCommand(customInstructions?: string): Promise<CompactionOutcome>;
	handleHandoffCommand(customInstructions?: string): Promise<void>;
	handleFreshAuditCommand(args: string): Promise<void>;
	handleContributionPrepCommand(customInstructions?: string): Promise<void>;
	handleMoveCommand(targetPath: string): Promise<void>;
	handleRenameCommand(title?: string): Promise<void>;
	handleMemoryCommand(text: string): Promise<void>;
	handleSTTToggle(): Promise<void>;
	executeCompaction(
		customInstructionsOrOptions?: string | CompactOptions,
		isAuto?: boolean,
	): Promise<CompactionOutcome>;

	openInBrowser(urlOrPath: string): void;
	/** Resolved source of truth for slash autocomplete and command palette entries. */
	getSlashCommands?(): readonly SlashCommand[];
	refreshSlashCommandState(cwd?: string): Promise<void>;
	ensureHistoryStorage(): Promise<HistoryStorage | undefined>;

	// Selector handling
	showCommandPalette(
		commands: SlashCommand[],
		actions: CommandPaletteAction[],
		executeSlashCommand: (name: string) => Promise<void>,
	): void;
	showSettingsSelector(): void;
	showThemeSelector(): void;
	showPetSelector(): void;
	showHistorySearch(): Promise<void>;
	showExtensionsDashboard(): void;
	showCustomizationDashboard(): void;
	showAgentsDashboard(): void;
	showModelSelector(options?: { temporaryOnly?: boolean; smartRoutingOnly?: boolean }): void;
	/** Refresh an open model selector after live session state changes. */
	refreshModelSelectorConfiguration?(): void;
	setAutoroutingEnabled(enabled: boolean): Promise<void>;
	showEffortSelector(): void;
	showProviderOnboarding(): void;
	showFrictionlessOnboarding(): Promise<void>;
	showPluginSelector(mode?: "install" | "uninstall"): void;
	showUserMessageSelector(): void;
	showTreeSelector(): void | Promise<void>;
	showSessionSelector(): void;
	handleResumeSession(sessionPath: string): Promise<void>;
	handleSessionDeleteCommand(): Promise<void>;
	showOAuthSelector(mode: "login" | "logout", providerId?: string, options?: OAuthSelectorOptions): Promise<void>;
	showHookConfirm(title: string, message: string): Promise<boolean>;
	showDebugSelector(): void;
	showSessionObserver(tab?: HubTab, id?: string): void;
	showTranscriptViewer(): void;
	isTranscriptViewerOpen(): boolean;
	refreshTranscriptViewer(): void;
	resetObserverRegistry(): void;

	// Input handling
	handleCtrlC(): void;
	handleCtrlD(): void;
	handleCtrlZ(): void;
	handleDequeue(): void;
	handleBackgroundCommand(): void;
	handleImagePaste(): Promise<boolean>;
	handleBtwCommand(question: string): Promise<void>;
	handleBtwFollowUp(question: string): Promise<"accepted" | "busy" | "closed" | "rejected">;
	hasActiveBtw(): boolean;
	handleBtwEscape(): boolean;
	handleBtwHandoff(): Promise<void>;
	cycleThinkingLevel(): Promise<void>;
	cycleRoleModel(options?: { temporary?: boolean }): Promise<void>;
	toggleToolOutputExpansion(): void;
	setToolsExpanded(expanded: boolean): void;
	toggleThinkingBlockVisibility(): void;
	openExternalEditor(): void;
	registerExtensionShortcuts(): void;

	// Hook UI methods
	initHooksAndCustomTools(): Promise<void>;
	emitCustomToolSessionEvent(
		reason: "start" | "switch" | "branch" | "tree" | "shutdown",
		previousSessionFile?: string,
	): Promise<void>;
	planModeController: Pick<
		import("./controllers/plan-mode-controller").PlanModeController,
		"enabled" | "paused" | "planFilePath" | "handleCommand" | "handleApproval" | "flushPendingModelSwitch"
	>;
	goalModeController: Pick<
		import("./controllers/goal-mode-controller").GoalModeController,
		"enabled" | "paused" | "handleCommand" | "cancelContinuation" | "scheduleContinuation" | "onUserInterrupt"
	>;
	setHookWidget(key: string, content: ExtensionWidgetContent, options?: ExtensionWidgetOptions): void;
	setHookStatus(key: string, text: string | undefined): void;
	showHookSelector(
		title: string,
		options: string[],
		dialogOptions?: ExtensionUIDialogOptions,
	): Promise<string | undefined>;
	hideHookSelector(): void;
	showHookInput(
		title: string,
		placeholder?: string,
		dialogOptions?: ExtensionUIDialogOptions,
		inputOptions?: { readonly initialValue?: string },
	): Promise<string | undefined>;
	hideHookInput(): void;
	showHookEditor(
		title: string,
		prefill?: string,
		dialogOptions?: ExtensionUIDialogOptions,
		editorOptions?: { promptStyle?: boolean },
	): Promise<string | undefined>;
	hideHookEditor(): void;
	showHookNotify(message: string, type?: "info" | "warning" | "error"): void;
	showHookCustom<T>(
		factory: (
			tui: TUI,
			theme: Theme,
			keybindings: KeybindingsManager,
			done: (result: T) => void,
		) => (Component & { dispose?(): void }) | Promise<Component & { dispose?(): void }>,
		options?: { overlay?: boolean },
	): Promise<T>;
	showExtensionError(extensionPath: string, error: string): void;
	showToolError(toolName: string, error: string): void;
}
export interface OAuthSelectorOptions {
	allowExternalCredentialDiscovery?: boolean;
	trigger?: "bare-login";
	externalCredentialDiscover?: CredentialAutoImportOptions["discover"];
	/**
	 * Pair by pasting the code the provider displays instead of waiting on the
	 * loopback callback. Set by `/login <provider> --manual` for browsers that
	 * cannot reach this machine.
	 */
	manualCode?: boolean;
	/**
	 * Credentials to remove after successful OAuth login. Used when re-logging in
	 * to keep the disabled credential until the new login succeeds.
	 */
	credentialsToRemoveAfterLogin?: readonly CredentialRemovalTarget[];
}
