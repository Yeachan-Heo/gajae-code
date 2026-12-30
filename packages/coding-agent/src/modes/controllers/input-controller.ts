import * as path from "node:path";
import { type AgentMessage, ThinkingLevel } from "@gajae-code/agent-core";
import type { ImageContent } from "@gajae-code/ai/core";
import type { ClipboardImage } from "@gajae-code/natives";
import {
	type AutocompleteProvider,
	getKeybindings,
	isKeyRelease,
	isKeyRepeat,
	isKittyProtocolActive,
	type Keybinding,
	matchesKey,
	type SlashCommand,
} from "@gajae-code/tui";
import { $pickenv, logger, sanitizeText } from "@gajae-code/utils";
import { type AppKeybinding, KEYBINDINGS } from "../../config/keybindings";
import { isSettingsInitialized, settings } from "../../config/settings";
import { resolveSubskillActivationForSkillInvocation } from "../../extensibility/gjc-plugins";
import { buildSkillPromptMessage, parseSkillInvocations } from "../../extensibility/skills";
import { expandEmoticons } from "../../modes/emoji-autocomplete";
import { createPromptActionAutocompleteProvider } from "../../modes/prompt-action-autocomplete";
import { theme } from "../../modes/theme/theme";
import { scrollTmuxToPreviousUserInput as scrollTmuxPaneToPreviousUserInput } from "../../modes/tmux-scroll";
import {
	type ComposerSubmissionOptions,
	canApplyComposerSubmission,
	type InteractiveModeContext,
	manualCommandEscapeHandlers,
	type SubmittedUserInput,
	stopInteractiveActivityIndicator,
} from "../../modes/types";
import type {
	AgentSession,
	AgentSessionEvent,
	QueuedMessageEditEntry,
	SkillSelectionWait,
} from "../../session/agent-session";
import { isUnsentTurnRefusal, PromptPreflightCancelledError } from "../../session/internal/prompt-ingress-refusal";
import { createSkillPromptEnvelope, sameInputImages } from "../../session/messages";
import { operatorErrorMessage } from "../../session/operator-error-message";
import { getUserMessageViewportAnchorIds } from "../../session/session-manager";
import { executeBuiltinSlashCommand, isSessionResetSlashCommand } from "../../slash-commands/builtin-registry";
import {
	copyToClipboard,
	pasteFromClipboard,
	readImageFromClipboard,
	readMacFileUrlsFromClipboard,
	readTextFromClipboard,
} from "../../utils/clipboard";
import { getEditorCommand, openInEditor, withExternalEditor } from "../../utils/external-editor";
import { extractFileMentions } from "../../utils/file-mentions";
import { ensureSupportedImageInput, ImageInputTooLargeError } from "../../utils/image-loading";
import { resizeImage } from "../../utils/image-resize";
import {
	audioFilePathsFromList,
	formatPastedAudioMention,
	isPastedVideo,
	parsePastedAudioPaths,
	pastedMediaKind,
} from "../../utils/pasted-audio-path";
import { loadPastedImageBatch, PastedImageBatchError } from "../../utils/pasted-image-loading";
import {
	decodePastedPathCandidate,
	formatPastedImageReference,
	imageFilePathsFromList,
	imageReferenceNumbers,
	locatePastedImageReferenceAroundCursor,
	parsePastedImagePaths,
	remapImageReferences,
} from "../../utils/pasted-image-path";
import { invalidateSessionTitleGeneration } from "../../utils/session-title-generation";
import { generateSessionTitle, setSessionTerminalTitle } from "../../utils/title-generator";
import { ActionRegistry, APP_ACTION_METADATA } from "../action-registry";
import {
	CommandPalette,
	type CommandPaletteAction,
	CommandPaletteComponent,
	type CommandPaletteEntry,
} from "../components/command-palette";
import type { PasteTextContext } from "../components/custom-editor";
import { QueuePaneComponent } from "../components/queue-pane";
import { type QueuedMessageMoveDirection, QueuedMessageSelectorComponent } from "../components/queued-message-selector";
import { focusedUiOwnsInterrupt } from "../utils/interrupt-ownership";
import { matchesAppInterrupt } from "../utils/keybinding-matchers";
import { createUnforwardedOptionChordWarner } from "../utils/macos-option-forwarding";
import { mergeSubmittedInput } from "../utils/merge-submitted-input";

const QUEUE_SELECTOR_NAVIGATION_ACTIONS = [
	"tui.select.up",
	"tui.select.down",
	"tui.select.pageUp",
	"tui.select.pageDown",
] as const;

/**
 * Navigation actions that already carry a registry callback and an availability
 * predicate but shipped with no curated command-palette entry and no key
 * dispatch, leaving them unreachable from the palette. They opt into
 * availability gating so an unavailable id is not listed, and each gets a remap
 * dispatch loop while keeping `defaultKeys: []` -- inert at defaults, but a user
 * binding now dispatches instead of only being rendered by the selector.
 */
export const AVAILABILITY_GATED_NAV_PALETTE_ACTIONS = [
	"app.transcript.browse",
	"app.transcript.prevTurn",
	"app.transcript.nextTurn",
	"app.queue.togglePane",
	"app.message.sendNow",
] as const satisfies readonly AppKeybinding[];

interface Expandable {
	setExpanded(expanded: boolean): void;
	setManuallyExpanded?(expanded: boolean): void;
}

type PastedMediaLabel = "audio" | "media";

function pastedMediaLabel(mediaPaths: readonly string[]): PastedMediaLabel {
	return mediaPaths.some(isPastedVideo) ? "media" : "audio";
}

export const INTERACTIVE_ABORT_CLEANUP_TIMEOUT_MS = 5_000;
export const BACKGROUND_FOLD_DOUBLE_PRESS_MS = 750;

const DRAFT_CLEAR_DOUBLE_ESCAPE_WINDOW_MS = 800;
const EMPTY_EDITOR_DOUBLE_ESCAPE_WINDOW_MS = 500;
/**
 * Legacy terminals (Windows Terminal and other non-Kitty input paths) have no
 * key repeat/release metadata: holding a clear key delivers ordinary repeated
 * key bytes. After a draft-clearing press the first follow-up is a repeat when
 * it arrives before the OS initial key-repeat delay. 700 ms covers common
 * default initial delays (macOS ~225 ms, Windows ~250-500 ms, GNOME ~500 ms)
 * with jitter margin while still expiring before a deliberate second press.
 */
const LEGACY_CLEAR_REPEAT_ONSET_WINDOW_MS = 700;
/**
 * Once repeats have started, a held key continues at the OS repeat rate
 * (commonly 30-100 ms). 150 ms covers slow configured rates without turning
 * a long rolling window into an unbounded hold that could swallow deliberate
 * presses forever.
 */
const LEGACY_CLEAR_REPEAT_CONTINUATION_WINDOW_MS = 150;
const ITERM_PET_DRAG_PATH_PATTERN = /^\/var\/folders\/[^/]+\/[^/]+\/T\/iTerm2\.[A-Za-z0-9]+\.gajae-pet\.(?:png|gif)$/;

function isItermPetDragPaste(text: string): boolean {
	return ITERM_PET_DRAG_PATH_PATTERN.test(decodePastedPathCandidate(text) ?? "");
}

interface ClipboardReaders {
	readImage: typeof readImageFromClipboard;
	readText: typeof readTextFromClipboard;
	readMacFileUrls: typeof readMacFileUrlsFromClipboard;
}

interface InputControllerDependencies {
	loadPastedImageBatch?: typeof loadPastedImageBatch;
	clipboard?: Partial<ClipboardReaders>;
	now?: () => number;
}

function isExpandable(obj: unknown): obj is Expandable {
	return typeof obj === "object" && obj !== null && "setExpanded" in obj && typeof obj.setExpanded === "function";
}

/** What the input-extension pass decided about a submission. */
type InputExtensionResult =
	| { handled: true; handledText: string }
	| {
			handled: false;
			text: string;
			imagesRewritten: boolean;
			inputImages: InteractiveModeContext["pendingImages"] | undefined;
			imageSlots?: readonly number[];
			originalDraft?: SubmittedUserInput["originalDraft"];
			effectiveImages: InteractiveModeContext["pendingImages"];
	  };

/** Esc may already have returned queued input to the editor. Keep it after the unadmitted draft. */
export function restorePreflightDraft(
	ctx: InteractiveModeContext,
	input: Pick<SubmittedUserInput, "text" | "images" | "originalDraft" | "imageSlots">,
): void {
	const original = input.originalDraft ?? input;
	// Fresh submissions reclaim the leading slots; queued withdrawals keep existing slots fixed.
	const submitted = mergeSubmittedInput({ ...original, imageSlots: input.imageSlots }, { text: "", images: [] });
	const draft = remapImageReferences(ctx.editor.getText(), number => number + submitted.images.length);
	ctx.pendingImages = submitted.images.concat(ctx.pendingImages);
	ctx.editor.setText([submitted.text, draft].filter(Boolean).join("\n\n"));
}

export class InputController {
	readonly actionRegistry: ActionRegistry<void>;
	readonly #loadPastedImageBatch: typeof loadPastedImageBatch;
	readonly #clipboard: ClipboardReaders;
	readonly #now: () => number;
	#legacyClearRepeat: { key: string; lastTime: number; repeatsStarted: boolean } | undefined;
	/** Session id with an automatic-title request pending, if any. */
	#autoTitleInFlightSessionId: string | undefined;
	#deferredSubmission?: {
		text: string;
		images?: InteractiveModeContext["pendingImages"];
		imageSlots?: readonly number[];
		originalDraft?: SubmittedUserInput["originalDraft"];
		composer: ComposerSubmissionOptions;
	};
	#imagePlaceholderDeletionUndo?: {
		beforeText: string;
		afterText: string;
		pendingImages: InteractiveModeContext["pendingImages"];
	};

	constructor(
		private ctx: InteractiveModeContext,
		dependencies: InputControllerDependencies = {},
	) {
		this.#loadPastedImageBatch = dependencies.loadPastedImageBatch ?? loadPastedImageBatch;
		this.#clipboard = {
			readImage: readImageFromClipboard,
			readText: readTextFromClipboard,
			readMacFileUrls: readMacFileUrlsFromClipboard,
			...dependencies.clipboard,
		};
		this.#now = dependencies.now ?? (() => Date.now());
		this.actionRegistry = new ActionRegistry({
			context: undefined,
			showError: actionId => this.ctx.showError(actionId),
		});
		this.#registerActions();
		this.#installOAuthCopyListener();
	}

	#registerActions(): void {
		const callbacks: Partial<Record<(typeof APP_ACTION_METADATA)[number]["id"], () => void | Promise<void>>> = {
			"app.interrupt": () => this.ctx.editor.onEscape?.(),
			"app.clear": () => this.handleCtrlC(),
			"app.exit": () => this.handleCtrlD(),
			"app.suspend": () => this.handleCtrlZ(),
			"app.thinking.cycle": () => this.cycleThinkingLevel(),
			"app.thinking.toggle": () => this.toggleThinkingBlockVisibility(),
			"app.commandPalette.open": () => this.openCommandPalette(),
			"app.model.cycleForward": () => this.cycleRoleModel(),
			"app.model.cycleBackward": () => this.cycleRoleModel({ temporary: true }),
			"app.model.select": () => this.ctx.showModelSelector(),
			"app.model.selectTemporary": () => this.ctx.showModelSelector({ temporaryOnly: true }),
			"app.tools.expand": () => this.toggleToolOutputExpansion(),
			"app.tool.backgroundFold": () => {
				this.handleForegroundToolBackgroundFold();
			},
			"app.editor.external": () => this.openExternalEditor(),
			"app.message.followUp": () => this.handleFollowUp(),
			"app.message.queue": () => this.handleQueueSubmit(),
			"app.message.dequeue": () => this.handleDequeue(),
			"app.clipboard.pasteImage": async () => {
				await this.handleImagePaste();
			},
			"app.clipboard.pasteText": async () => {
				await this.handlePasteText();
			},
			"app.clipboard.copyLine": () => this.handleCopyCurrentLine(),
			"app.clipboard.copyPrompt": () => this.handleCopyPrompt(),
			"app.clipboard.copyOAuthUrl": () => this.ctx.copyOAuthUrl(),
			"app.session.new": async () => {
				await this.ctx.handleClearCommand();
			},
			"app.session.tree": () => this.ctx.showTreeSelector(),
			"app.session.fork": () => this.ctx.showUserMessageSelector(),
			"app.session.resume": () => this.ctx.showSessionSelector(),
			"app.session.observe": async () => {
				await this.ctx.showSessionObserver();
			},
			"app.transcript.browse": () => this.ctx.showTranscriptViewer(),
			"app.plan.toggle": () => this.ctx.planModeController.handleCommand(),
			"app.mode.cycle": () => this.ctx.planModeController.handleCommand(),
			"app.history.search": () => this.ctx.showHistorySearch(),
			"app.stt.toggle": () => this.ctx.handleSTTToggle(),
			"app.hub.irc.open": () => this.ctx.showSessionObserver("IRC"),
			"app.transcript.prevTurn": () => this.#jumpTranscriptTurn(-1),
			"app.transcript.nextTurn": () => this.#jumpTranscriptTurn(1),
			"app.tasks.toggle": () => this.ctx.showSessionObserver("Jobs"),
			"app.todo.toggle": () => this.ctx.toggleTodoExpansion(),
			"app.queue.togglePane": () => this.toggleQueuePane(),
			"app.message.sendNow": () => this.sendNow(),
		};
		for (const metadata of APP_ACTION_METADATA) {
			const callback = callbacks[metadata.id];
			this.actionRegistry.register({
				...metadata,
				availability: () => Boolean(callback) && this.#isActionAvailable(metadata.id),
				execute: async () => {
					if (!callback) throw new Error(`Unavailable action executed: ${metadata.id}`);
					await callback();
				},
			});
		}
	}

	#isActionAvailable(id: (typeof APP_ACTION_METADATA)[number]["id"]): boolean {
		switch (id) {
			case "app.suspend":
				return process.platform !== "win32";
			case "app.thinking.cycle":
			case "app.thinking.toggle":
				return Boolean(this.ctx.session.model?.reasoning);
			case "app.commandPalette.open":
				return true;
			case "app.model.cycleForward":
			case "app.model.cycleBackward":
				return this.ctx.session.getRoleModelCycleCandidateCount() > 1;
			case "app.tools.expand":
				return this.ctx.chatContainer.children.some(isExpandable);
			case "app.tool.backgroundFold":
				return Boolean(this.ctx.session.hasForegroundBashBackgroundRequestHandler?.());
			case "app.editor.external":
				return Boolean(getEditorCommand());
			case "app.message.followUp":
				return (
					this.ctx.session.isStreaming ||
					this.ctx.session.isCompacting ||
					this.ctx.session.isBashRunning ||
					this.ctx.session.isEvalRunning
				);
			case "app.message.queue":
				return (
					this.ctx.editor.getText().trim().length > 0 &&
					(this.ctx.session.isStreaming ||
						this.ctx.session.isCompacting ||
						this.ctx.session.isBashRunning ||
						this.ctx.session.isEvalRunning)
				);
			case "app.message.dequeue":
				return (
					this.ctx.session.getQueuedMessageEntries().length > 0 || this.ctx.compactionQueuedMessages.length > 0
				);
			case "app.clipboard.copyPrompt":
				return this.ctx.editor.getText().length > 0;
			case "app.clipboard.copyOAuthUrl":
				return this.ctx.hasOAuthUrlForCopy();
			case "app.session.tree":
			case "app.session.fork":
				return this.ctx.session.messages.length > 0;
			case "app.plan.toggle":
				return this.ctx.planModeController.enabled && !this.ctx.goalModeController.enabled;
			case "app.history.search":
				return this.ctx.settings.get("history.enabled") !== false;
			case "app.stt.toggle":
				return Boolean(this.ctx.settings.get("stt.enabled"));
			case "app.transcript.browse":
				return this.ctx.session.messages.length > 0;
			case "app.transcript.prevTurn":
			case "app.transcript.nextTurn":
				return getUserMessageViewportAnchorIds(this.ctx.session.messages).length > 0;
			case "app.mode.cycle":
				return (
					Boolean(this.ctx.settings.get("plan.enabled")) &&
					!this.ctx.goalModeController.enabled &&
					!this.ctx.goalModeController.paused
				);
			case "app.todo.toggle":
				return this.ctx.todoPhases.some(phase => phase.tasks.length > 0);
			case "app.queue.togglePane":
				return true;
			case "app.message.sendNow":
				// `sendNow()` falls back to `getQueuedMessageEntries()[0]`, which returns
				// only visible steering/follow-up entries, so advertising the action for
				// hidden next-turn context enabled a keybinding whose only outcome is
				// "No visible queued message to send".
				return (
					this.ctx.session.isStreaming &&
					(this.ctx.editor.getText().trim().length > 0 || this.ctx.session.drainableQueuedMessageCount > 0)
				);
			default:
				return true;
		}
	}

	#executeAction(id: (typeof APP_ACTION_METADATA)[number]["id"]): void {
		void this.actionRegistry.executeFresh(id);
	}

	#transcriptTurnAnchorIds: readonly string[] = [];
	#transcriptTurnPosition = 0;

	#syncTranscriptTurnPosition(): readonly string[] {
		const anchorIds = getUserMessageViewportAnchorIds(this.ctx.session.messages);
		const previousAnchorIds = new Set(this.#transcriptTurnAnchorIds);
		if (
			anchorIds.length !== this.#transcriptTurnAnchorIds.length ||
			anchorIds.some(id => !previousAnchorIds.has(id))
		) {
			const hadAnchors = this.#transcriptTurnAnchorIds.length > 0;
			const currentAnchorId = this.#transcriptTurnAnchorIds[this.#transcriptTurnPosition];
			const incomingAnchorIds = new Set(anchorIds);
			const retainedAnchorIds = this.#transcriptTurnAnchorIds.filter(id => incomingAnchorIds.has(id));
			const retainedAnchorIdSet = new Set(retainedAnchorIds);
			this.#transcriptTurnAnchorIds = [
				...retainedAnchorIds,
				...anchorIds.filter(id => !retainedAnchorIdSet.has(id)),
			];
			const currentPosition = currentAnchorId ? this.#transcriptTurnAnchorIds.indexOf(currentAnchorId) : -1;
			this.#transcriptTurnPosition =
				currentPosition >= 0
					? currentPosition
					: currentAnchorId || hadAnchors
						? Math.min(this.#transcriptTurnPosition, this.#transcriptTurnAnchorIds.length)
						: this.#transcriptTurnAnchorIds.length;
		}
		return this.#transcriptTurnAnchorIds;
	}

	#jumpTranscriptTurn(direction: -1 | 1): void {
		const anchorIds = this.#syncTranscriptTurnPosition();
		const targetPosition = this.#transcriptTurnPosition + direction;
		if (targetPosition < 0 || targetPosition >= anchorIds.length) return;
		if (this.ctx.ui.revealViewportAnchor(anchorIds[targetPosition], "top")) {
			this.#transcriptTurnPosition = targetPosition;
		}
	}

	#lastBackgroundFoldKeyTime = 0;
	#slashCommands: SlashCommand[] = [];

	/** Set after a first Esc silently consumes a queued steer, bound to the session
	 *  it interrupted. Kept until a second Esc cancels the queued steer or the
	 *  steer-on-interrupt continuation starts (that session's next `agent_start`),
	 *  so abort cleanup going idle cannot turn the second Esc into an idle action,
	 *  while a steer still queued behind the delivered one gets a fresh first Esc. */
	#steerConsume: { session: AgentSession; unsubscribe: () => void } | undefined;
	#commandPaletteActions = new Map<AppKeybinding, CommandPaletteAction>();
	/** Opt-in subset of `#commandPaletteActions` whose listing is filtered by the
	 *  action registry's availability predicate. Deliberately a sibling set rather
	 *  than a blanket filter over every curated entry: filtering all of them would
	 *  change visible palette contents for pre-existing thinking, model-cycle,
	 *  editor, copy, queue, and session actions, which is a separate reviewed
	 *  migration and not this change. */
	readonly #availabilityGatedPaletteActions = new Set<AppKeybinding>();
	#paletteCommandInFlight = false;

	#registerCommandPaletteAction(
		action: AppKeybinding,
		handler: () => void | Promise<void>,
		availabilityGated = false,
	): void {
		this.#commandPaletteActions.set(action, {
			id: action,
			label: KEYBINDINGS[action].description,
			handler,
		});
		if (availabilityGated) this.#availabilityGatedPaletteActions.add(action);
	}

	#globalInterruptUnsubscribe: (() => void) | undefined;
	#queuedInputUnsubscribe: (() => void) | undefined;
	#oauthCopyUnsubscribe: (() => void) | undefined;
	#draftClearEscapeText: string | undefined;
	// A second Enter empties the editor again. Keep its claim even after its hook finishes.
	#latestSubmission = new WeakMap<ComposerSubmissionOptions["editor"], symbol>();
	/**
	 * The drafts Alt+Enter submissions are awaiting input extensions for, one per session. The draft
	 * stays in the editor during that wait, so Enter reaches `submitText` with the same text; the
	 * submission that holds the claim is the only one allowed to send it. Keyed by session id so
	 * activity in another session can neither clear nor replace a session's claim: returning to a
	 * session while its follow-up is still preparing must not admit a second copy.
	 */
	#followUpClaims = new Map<
		string,
		{
			draft: string;
			pendingImages: InteractiveModeContext["pendingImages"];
			sessionId: string;
			branchGeneration: number;
			cancelled: boolean;
		}
	>();

	/**
	 * The session's follow-up claim, if it can still send. A claim made before the branch moved (a
	 * context clear, tree navigation) is refused when its extension call returns, so it must not
	 * hold up the same draft sent again on the new branch.
	 */
	#liveFollowUpClaim(sessionId: string) {
		const claim = this.#followUpClaims.get(sessionId);
		return claim && !claim.cancelled && this.#branchUnchanged(claim.branchGeneration) ? claim : undefined;
	}

	#resetEscapeGestures(): void {
		this.ctx.lastEscapeTime = 0;
		this.ctx.lastComposerClearEscapeTime = 0;
		this.#draftClearEscapeText = undefined;
	}

	#installOAuthCopyListener(): void {
		if (typeof this.ctx.ui?.addInputListener !== "function") return;
		this.#oauthCopyUnsubscribe?.();
		this.#oauthCopyUnsubscribe = this.ctx.ui.addInputListener(data => {
			if (this.ctx.hasOAuthUrlForCopy?.() !== true) return;
			// Focused overlays own cancellation. In particular, a user remap of
			// copyOAuthUrl to Ctrl+C/Escape must not steal the wizard's interrupt.
			if (data === "\x03" || matchesAppInterrupt(data)) return;
			if (this.#matchesKeybinding(data, "app.clipboard.copyOAuthUrl")) {
				this.#executeAction("app.clipboard.copyOAuthUrl");
				return { consume: true };
			}
		});
	}

	#armDraftClearEscape(text: string, now: number): void {
		this.ctx.lastEscapeTime = 0;
		this.ctx.lastComposerClearEscapeTime = now;
		this.#draftClearEscapeText = text;
		this.ctx.showStatus("press Esc again to clear");
	}

	#resetDraftClearEscape(): void {
		this.ctx.lastComposerClearEscapeTime = 0;
		this.#draftClearEscapeText = undefined;
	}

	#resetEmptyEditorEscape(): void {
		this.ctx.lastEscapeTime = 0;
	}

	#matchesKeybinding(data: string, keybinding: Keybinding): boolean {
		const kb = this.ctx.keybindings;
		if (typeof kb.matches === "function") {
			return kb.matches(data, keybinding);
		}
		return kb.getKeys(keybinding).some(key => matchesKey(data, key));
	}

	#matchesInterruptKey(data: string): boolean {
		return this.#matchesKeybinding(data, "app.interrupt");
	}

	#matchesClearKey(data: string): boolean {
		return this.#matchesKeybinding(data, "app.clear");
	}

	#hasHookDialog(): boolean {
		return Boolean(this.ctx.hookSelector || this.ctx.hookInput || this.ctx.hookEditor);
	}

	#isSteerConsumePending(): boolean {
		return this.#steerConsume?.session === this.ctx.session;
	}

	/** First Esc on a queued steer: silently abort so steer-on-interrupt resumes
	 *  into it, and latch the gesture until that continuation starts. */
	#consumeQueuedSteer(): void {
		this.#endSteerConsume();
		const session = this.ctx.session;
		const unsubscribe = session.subscribe(event => {
			if (event.type === "agent_start" && this.#steerConsume?.unsubscribe === unsubscribe) this.#endSteerConsume();
		});
		this.#steerConsume = { session, unsubscribe };
		void this.#abortInteractive({ silent: true });
	}

	#endSteerConsume(): void {
		const consume = this.#steerConsume;
		this.#steerConsume = undefined;
		consume?.unsubscribe();
	}

	#isRetryBackoffActive(): boolean {
		return Boolean(this.ctx.retryLoader || (this.ctx.session.isRetrying && !this.ctx.session.isStreaming));
	}

	#hasActiveWorkForClear(): boolean {
		if (this.ctx.hasPendingSubmission()) return true;
		const session = this.ctx.session;
		return (
			session.isStreaming ||
			session.isCompacting ||
			session.isBashRunning ||
			session.isEvalRunning ||
			session.isGeneratingHandoff ||
			session.drainableQueuedMessageCount > 0 ||
			(this.ctx.compactionQueuedMessages?.length ?? 0) > 0 ||
			this.ctx.autoCompactionLoader !== undefined ||
			this.ctx.autoCompactionEscapeHandler !== undefined ||
			this.#isRetryBackoffActive()
		);
	}

	#shouldClearComposerDraftInsteadOfWork(): boolean {
		if (this.ctx.isBackgrounded) return false;
		if (this.ctx.ui.getFocusedComponent?.() !== this.ctx.editor) return false;
		if (!this.#composerHasDraft() || !this.#hasActiveWorkForClear()) return false;
		return true;
	}

	#composerHasDraft(): boolean {
		return this.ctx.editor.getText().trim().length > 0 || (this.ctx.pendingImages?.length ?? 0) > 0;
	}

	#clearDraft(): void {
		this.#revokeComposerClaims();
		this.ctx.clearEditor();
	}

	#armLegacyClearRepeat(data: string): void {
		this.#legacyClearRepeat = undefined;
		// Kitty input carries press/repeat/release metadata, so a fresh press is
		// always distinguishable there and keeps immediate second-press abort.
		if (isKittyProtocolActive()) return;
		this.#legacyClearRepeat = { key: data, lastTime: this.#now(), repeatsStarted: false };
	}

	#consumeLegacyClearRepeat(data: string): boolean {
		const hold = this.#legacyClearRepeat;
		if (!hold) return false;
		if (hold.key !== data) {
			this.#legacyClearRepeat = undefined;
			return false;
		}
		const now = this.#now();
		const elapsed = now - hold.lastTime;
		if (!hold.repeatsStarted) {
			if (elapsed >= LEGACY_CLEAR_REPEAT_ONSET_WINDOW_MS) {
				this.#legacyClearRepeat = undefined;
				return false;
			}
			hold.repeatsStarted = true;
			hold.lastTime = now;
			return true;
		}
		if (elapsed >= LEGACY_CLEAR_REPEAT_CONTINUATION_WINDOW_MS) {
			this.#legacyClearRepeat = undefined;
			return false;
		}
		hold.lastTime = now;
		return true;
	}

	#handlePendingSteerInterrupt(): boolean {
		if (!this.#steerConsume) return false;
		const pending = this.#isSteerConsumePending();
		this.#endSteerConsume();
		if (!pending) return false;
		this.#resetEscapeGestures();
		if (!this.ctx.session.hasQueuedSteering) return false;
		this.restoreQueuedMessagesToEditor({ abort: true });
		return true;
	}

	#focusedCommandPalette(): boolean {
		return this.ctx.ui.getFocusedComponent?.() instanceof CommandPaletteComponent;
	}

	#handleRetryInterrupt(options?: { abortProcesses?: boolean }): boolean {
		const session = this.ctx.session;
		const wasRetrying = session.isRetrying;
		const abortProcesses = options?.abortProcesses === true;
		if (!this.ctx.retryLoader && !wasRetrying) return false;
		const abortProcessesForClear = (): void => {
			if (!abortProcesses) return;
			// app.clear is a global work abort, so independent Bash/Eval executions
			// are cancelled alongside the retry instead of being preserved.
			if (session.isBashRunning) session.abortBash();
			if (session.isEvalRunning) session.abortEval();
		};
		if (session.isStreaming) {
			// A live retry request (even after agent_start cleared the loader) needs a
			// session interrupt. Independent Bash/Eval executions keep their own
			// interrupt path unless the caller asked to abort them.
			abortProcessesForClear();
			this.restoreQueuedMessagesToEditor({ abort: true, preserveProcesses: !abortProcesses });
			return true;
		}
		// Read isRetrying before abortRetry(): a cancelled backoff resolves the
		// retry promise and clears that flag.
		if (session.abortRetry()) {
			abortProcessesForClear();
			return true;
		}
		if (wasRetrying) {
			// The backoff controller cleared before the continuation was accepted;
			// abort the session so later requests are refused by the advanced
			// generation; the interrupt path still preserves Bash/Eval while clear
			// aborts them.
			abortProcessesForClear();
			this.restoreQueuedMessagesToEditor({ abort: true, preserveProcesses: !abortProcesses });
			return true;
		}
		// A stale retry loader with no retry lifecycle left cannot cancel
		// anything; let the remaining interrupt paths handle the key.
		return false;
	}

	#handleCancellableWorkEscape(options: {
		loading?: boolean;
		processes?: boolean;
		modes?: boolean;
		maintenance?: boolean;
		streaming?: boolean;
		retryAbortsProcesses?: boolean;
	}): boolean {
		// Retry interruption owns the key ahead of independent Bash/Eval processes,
		// preserving them for the interrupt path; clear opts into aborting them.
		// After agent_start clears the loader, isRetrying still identifies the live
		// request until its terminal agent_end resolves the retry lifecycle.
		if (this.#handleRetryInterrupt({ abortProcesses: options.retryAbortsProcesses === true })) return true;
		if (options.loading && this.ctx.loadingAnimation) {
			if (this.ctx.cancelPendingSubmission()) {
				return true;
			}
			if (options.processes && this.ctx.session.isBashRunning) {
				this.ctx.session.abortBash();
				return true;
			}
			if (options.processes && this.ctx.session.isEvalRunning) {
				this.ctx.session.abortEval();
				return true;
			}
			// A queued steer on a live stream is owned by the steering branch below,
			// which silently consumes it and auto-continues. This branch counts the same
			// queue as cancellable work, and a streaming turn always has the indicator
			// mounted, so without this hand-off it short-circuited first and turned the
			// documented steer-on-interrupt into a loud abort that dumped the steer back
			// into the composer. `cancelPendingSubmission()` above still wins: a
			// submission that has not started yet is cancelled before the stream owns
			// the key, and one that has started returns false there by design.
			if (
				options.streaming === true &&
				this.ctx.session.isStreaming &&
				this.ctx.session.hasQueuedSteering &&
				!this.ctx.session.isBashRunning &&
				!this.ctx.session.isEvalRunning &&
				!this.#isSteerConsumePending()
			) {
				this.#consumeQueuedSteer();
				return true;
			}
			// Only count queues this handler can actually drain. The aggregate
			// `queuedMessageCount` also counts hidden next-turn context, which
			// `restoreQueuedMessagesToEditor()` never returns and which survives turn
			// completion by design, so gating on the aggregate left a permanently
			// nonzero count that made every press a no-op abort — the #4741 lockout.
			const hasCancellableWork =
				this.ctx.hasPendingSubmission() ||
				this.ctx.session.drainableQueuedMessageCount > 0 ||
				(this.ctx.compactionQueuedMessages?.length ?? 0) > 0 ||
				this.ctx.session.isStreaming ||
				this.ctx.session.isCompacting;
			if (hasCancellableWork) {
				this.restoreQueuedMessagesToEditor({ abort: true });
				return true;
			}
			// The loader outlived its turn and no submission is pending (a started
			// submission still inside prompt preflight stays cancellable above, so
			// Esc aborts it instead of letting it start later), so nothing is
			// cancellable even though the busy indicator is still mounted (#4741).
			// Stop the stale indicator so completed work clears the busy state and
			// keep evaluating the remaining states; when none match, the key falls
			// through to idle semantics instead of a no-op abort that swallows it.
			stopInteractiveActivityIndicator(this.ctx, { foregroundSettled: true });
		}
		if (options.processes && this.ctx.session.isBashRunning) {
			this.ctx.session.abortBash();
			return true;
		}
		if (options.modes && this.ctx.isBashMode) {
			this.ctx.editor.setText("");
			this.ctx.isBashMode = false;
			this.ctx.isBashNoContext = false;
			this.ctx.updateEditorBorderColor();
			return true;
		}
		if (options.processes && this.ctx.session.isEvalRunning) {
			this.ctx.session.abortEval();
			return true;
		}
		if (options.modes && this.ctx.isPythonMode) {
			this.ctx.editor.setText("");
			this.ctx.isPythonMode = false;
			this.ctx.updateEditorBorderColor();
			return true;
		}
		if (
			options.maintenance &&
			(this.ctx.session.isCompacting || this.ctx.autoCompactionLoader || this.ctx.autoCompactionEscapeHandler)
		) {
			// Idle maintenance can overlap a standalone command. A full session
			// interrupt would also terminate that command, which owns a separate Esc.
			if (this.ctx.session.isBashRunning || this.ctx.session.isEvalRunning) {
				this.ctx.goalModeController?.onUserInterrupt();
				this.restoreQueuedMessagesToEditor();
				this.ctx.session.abortCompaction();
			} else {
				this.restoreQueuedMessagesToEditor({ abort: true });
			}
			return true;
		}
		if (options.maintenance && this.ctx.session.isGeneratingHandoff) {
			this.ctx.session.abortHandoff();
			return true;
		}
		if (
			options.streaming &&
			(this.ctx.session.isStreaming ||
				(this.ctx.session.drainableQueuedMessageCount > 0 &&
					this.ctx.session.getQueuedMessageEntries().some(entry => entry.moveDisabledReason !== undefined)))
		) {
			if (this.ctx.session.hasQueuedSteering && !this.#isSteerConsumePending()) {
				// First Esc with a queued steer: silently consume it and
				// auto-continue via steer-on-interrupt instead of stalling on
				// "Operation aborted".
				this.#consumeQueuedSteer();
			} else {
				void this.#abortInteractive();
			}
			return true;
		}
		return false;
	}

	#installGlobalInterruptListener(): void {
		if (typeof this.ctx.ui.addInputListener !== "function") {
			return;
		}
		this.#globalInterruptUnsubscribe?.();
		this.#queuedInputUnsubscribe?.();
		this.#queuedInputUnsubscribe = undefined;
		if (typeof this.ctx.ui.addQueuedInputListener === "function") {
			// Host-history paging can hold typing before input listeners see it. A
			// non-clear key still ends a legacy clear hold so the next fresh press
			// aborts work instead of being swallowed as a repeat.
			this.#queuedInputUnsubscribe = this.ctx.ui.addQueuedInputListener(data => {
				if (!this.#matchesClearKey(data)) {
					this.#legacyClearRepeat = undefined;
				}
			});
		}
		this.#globalInterruptUnsubscribe = this.ctx.ui.addInputListener(data => {
			const kb = this.ctx.keybindings;
			const isClearKey = this.#matchesClearKey(data);
			// Typing or any other key ends a legacy clear hold, even when it is not
			// a registered keybinding and the fast path below skips it.
			if (!isClearKey) {
				this.#legacyClearRepeat = undefined;
			}
			if (typeof kb.hasAnyMatch === "function" && !kb.hasAnyMatch(data)) {
				return undefined;
			}
			const isInterruptKey = this.#matchesInterruptKey(data);
			if (!isInterruptKey && !isClearKey) {
				return undefined;
			}
			// One physical clear press does one thing: swallow Kitty repeat/release events
			// before they can clear again, abort running work, or arm double-press exit.
			if (isClearKey && (isKeyRelease(data) || isKeyRepeat(data))) {
				return { consume: true };
			}
			// Legacy events have no repeat metadata; swallow only the bounded hold
			// sequence started by a draft-clearing press, never a fresh press.
			if (isClearKey && this.#consumeLegacyClearRepeat(data)) {
				return { consume: true };
			}
			// Listeners run before focused handleInput. Yield interrupt/back to the
			// focused UI before touching BTW, maintenance, retries or workflow state.
			// Clear (Ctrl+C by default) remains a global abort, even if the same
			// key is also configured as interrupt.
			if (isInterruptKey && !isClearKey && focusedUiOwnsInterrupt(this.ctx, data)) {
				// The command palette handles Escape itself but sends any other key
				// to its search field. A remapped app.interrupt advertised as the
				// retry-cancel key must still cancel an active retry from there.
				if (!matchesKey(data, "escape") && this.#focusedCommandPalette() && this.#handleRetryInterrupt()) {
					this.#resetEscapeGestures();
					return { consume: true };
				}
				this.#resetEscapeGestures();
				return undefined;
			}
			if (isClearKey && this.ctx.hasActiveBtw() && this.ctx.handleBtwEscape()) {
				this.#resetEscapeGestures();
				return { consume: true };
			}
			if (isClearKey && this.ctx.hookSelector?.hasActiveInlineInput?.() === true) {
				this.#resetEscapeGestures();
				return undefined;
			}
			if (isClearKey) {
				if (this.#shouldClearComposerDraftInsteadOfWork()) {
					this.#clearDraft();
					this.#resetEscapeGestures();
					this.#armLegacyClearRepeat(data);
					return { consume: true };
				}
				if (this.#handlePendingSteerInterrupt()) return { consume: true };
				if (
					this.#handleCancellableWorkEscape({
						loading: true,
						processes: true,
						modes: true,
						maintenance: true,
						streaming: true,
						retryAbortsProcesses: true,
					})
				) {
					this.#resetEscapeGestures();
					return { consume: true };
				}
				// A stale loader was stopped and nothing else consumed the clear key:
				// release it to the editor so the idle clear path still runs (#4741).
				return undefined;
			}
			if (this.ctx.hasActiveBtw() && this.ctx.handleBtwEscape()) {
				this.#resetEscapeGestures();
				return { consume: true };
			}
			const hookDialogActive = this.#hasHookDialog();
			if (this.ctx.hookSelector?.hasActiveInlineInput?.() === true) {
				// Inline ask/custom-input editors use Esc to return to the option list.
				// Let the focused selector see the key instead of converting a typo
				// into a full workflow/session abort while the agent is streaming.
				this.#resetEscapeGestures();
				return undefined;
			}
			const commandEscape = this.ctx.editor.onEscape;
			if (commandEscape && manualCommandEscapeHandlers.has(commandEscape)) {
				this.#resetEscapeGestures();
				commandEscape();
				return { consume: true };
			}
			if (
				this.#handleCancellableWorkEscape({
					loading: hookDialogActive,
					processes: hookDialogActive,
					modes: false,
					maintenance: true,
					streaming: hookDialogActive,
				})
			) {
				this.#resetEscapeGestures();
				return { consume: true };
			}
			return undefined;
		});
	}

	/**
	 * Counts user interrupts per session so work still waiting on an input extension can tell it
	 * was cancelled. One count for the whole controller would let an interrupt in another session
	 * cancel a follow-up that belongs to this one.
	 */
	#interruptCounts = new Map<string, number>();

	#interruptCountFor(sessionId: string): number {
		return this.#interruptCounts.get(sessionId) ?? 0;
	}

	#abortInteractive(options?: { silent?: boolean; preserveProcesses?: boolean }): Promise<void> {
		this.ctx.goalModeController?.onUserInterrupt();
		const sessionId = this.ctx.sessionManager.getSessionId();
		this.#interruptCounts.set(sessionId, this.#interruptCountFor(sessionId) + 1);
		this.#cancelPendingFollowUp();
		return this.ctx.session.abort({
			timeoutMs: INTERACTIVE_ABORT_CLEANUP_TIMEOUT_MS,
			cause: "user_interrupt",
			silent: options?.silent,
			...(options?.preserveProcesses ? { preserveProcesses: true } : {}),
		});
	}
	/** An explicit composer clear discards a follow-up still waiting on input extensions. */
	#cancelPendingFollowUp(): void {
		const claim = this.#followUpClaims.get(this.ctx.sessionManager.getSessionId());
		if (claim) claim.cancelled = true;
	}

	#revokeComposerClaims(): void {
		this.#latestSubmission.delete(this.ctx.editor);
		this.#cancelPendingFollowUp();
	}

	#clearComposer(): void {
		this.#revokeComposerClaims();
		const text = this.ctx.editor.getText();
		if (text.trim() && !this.ctx.pendingImages?.length) {
			this.ctx.editor.addToHistory(text);
		}
		this.ctx.clearEditor();
	}

	setupKeyHandlers(): void {
		this.ctx.editor.setActionKeys("app.interrupt", this.ctx.keybindings.getKeys("app.interrupt"));
		this.#installGlobalInterruptListener();
		this.#installOAuthCopyListener();

		// An open btw panel must stay dismissable with Esc even while another
		// controller (auto-compaction, manual compaction, etc.) has
		// temporarily replaced editor.onEscape. This priority hook is never
		// swapped out, so it always wins for the interrupt key.
		this.ctx.editor.onInterruptPriority = () => {
			if (!this.ctx.hasActiveBtw()) return false;
			const consumed = this.ctx.handleBtwEscape();
			if (consumed) this.#resetEscapeGestures();
			return consumed;
		};
		this.ctx.editor.onEscape = () => {
			if (this.ctx.hasActiveBtw() && this.ctx.handleBtwEscape()) {
				this.#resetEscapeGestures();
				return;
			}
			if (this.ctx.promptSuggestion?.tryCancelOnEscape()) {
				this.#resetEscapeGestures();
				return;
			}
			if (this.#handlePendingSteerInterrupt()) return;
			if (this.#handleCancellableWorkEscape({ maintenance: true })) {
				this.#resetEscapeGestures();
				return;
			}
			if (
				this.#handleCancellableWorkEscape({
					loading: true,
					processes: true,
					modes: true,
					maintenance: true,
					streaming: true,
				})
			) {
				this.#resetEscapeGestures();
				return;
			}

			const text = this.ctx.editor.getText();
			if (!this.ctx.isBashMode && !this.ctx.isPythonMode && text.trim()) {
				this.#resetEmptyEditorEscape();
				const now = Date.now();
				if (
					now - this.ctx.lastComposerClearEscapeTime < DRAFT_CLEAR_DOUBLE_ESCAPE_WINDOW_MS &&
					this.#draftClearEscapeText === text
				) {
					this.#clearComposer();
					this.#resetDraftClearEscape();
				} else {
					this.#armDraftClearEscape(text, now);
				}
				return;
			}

			if (!text.trim()) {
				this.#resetDraftClearEscape();
				// Double-interrupt with empty editor triggers /tree, /branch, or nothing based on setting
				const action = settings.get("doubleEscapeAction");
				if (action === "none") {
					this.#resetEmptyEditorEscape();
					return;
				}

				const now = Date.now();
				if (now - this.ctx.lastEscapeTime < EMPTY_EDITOR_DOUBLE_ESCAPE_WINDOW_MS) {
					if (action === "tree") {
						void this.ctx.showTreeSelector();
					} else {
						this.ctx.showUserMessageSelector();
					}
					this.#resetEmptyEditorEscape();
				} else {
					this.ctx.lastEscapeTime = now;
				}
			}
		};

		const clear = () => this.handleCtrlC();
		this.ctx.editor.setActionKeys("app.clear", this.ctx.keybindings.getKeys("app.clear"));
		this.ctx.editor.onClear = () => this.#executeAction("app.clear");
		this.#registerCommandPaletteAction("app.clear", clear);
		const exit = () => this.handleCtrlD();
		this.ctx.editor.setActionKeys("app.exit", this.ctx.keybindings.getKeys("app.exit"));
		this.ctx.editor.onExit = () => this.#executeAction("app.exit");
		this.#registerCommandPaletteAction("app.exit", exit);
		const suspend = () => this.handleCtrlZ();
		this.ctx.editor.setActionKeys("app.suspend", this.ctx.keybindings.getKeys("app.suspend"));
		this.ctx.editor.onSuspend = () => this.#executeAction("app.suspend");
		this.#registerCommandPaletteAction("app.suspend", suspend);
		const cycleThinking = () => this.cycleThinkingLevel();
		this.ctx.editor.setActionKeys("app.thinking.cycle", this.ctx.keybindings.getKeys("app.thinking.cycle"));
		this.ctx.editor.onCycleThinkingLevel = () => this.#executeAction("app.thinking.cycle");
		this.#registerCommandPaletteAction("app.thinking.cycle", cycleThinking);
		this.ctx.editor.setActionKeys("app.commandPalette.open", this.ctx.keybindings.getKeys("app.commandPalette.open"));
		this.ctx.editor.onOpenCommandPalette = () => this.#executeAction("app.commandPalette.open");
		const cycleModelForward = () => this.cycleRoleModel();
		this.ctx.editor.setActionKeys("app.model.cycleForward", this.ctx.keybindings.getKeys("app.model.cycleForward"));
		this.ctx.editor.onCycleModelForward = () => this.#executeAction("app.model.cycleForward");
		this.#registerCommandPaletteAction("app.model.cycleForward", cycleModelForward);
		const cycleModelBackward = () => this.cycleRoleModel({ temporary: true });
		this.ctx.editor.setActionKeys("app.model.cycleBackward", this.ctx.keybindings.getKeys("app.model.cycleBackward"));
		this.ctx.editor.onCycleModelBackward = () => this.#executeAction("app.model.cycleBackward");
		this.#registerCommandPaletteAction("app.model.cycleBackward", cycleModelBackward);
		const selectTemporaryModel = () => this.ctx.showModelSelector({ temporaryOnly: true });
		this.ctx.editor.setActionKeys(
			"app.model.selectTemporary",
			this.ctx.keybindings.getKeys("app.model.selectTemporary"),
		);
		this.ctx.editor.onSelectModelTemporary = () => this.#executeAction("app.model.selectTemporary");
		this.#registerCommandPaletteAction("app.model.selectTemporary", selectTemporaryModel);

		// Global debug handler on TUI (works regardless of focus)
		this.ctx.ui.onDebug = () => this.ctx.showDebugSelector();
		const selectModel = () => this.ctx.showModelSelector();
		this.ctx.editor.setActionKeys("app.model.select", this.ctx.keybindings.getKeys("app.model.select"));
		this.ctx.editor.onSelectModel = () => this.#executeAction("app.model.select");
		this.#registerCommandPaletteAction("app.model.select", selectModel);
		const searchHistory = () => this.ctx.showHistorySearch();
		this.ctx.editor.setActionKeys("app.history.search", this.ctx.keybindings.getKeys("app.history.search"));
		this.ctx.editor.onHistorySearch = () => this.#executeAction("app.history.search");
		this.#registerCommandPaletteAction("app.history.search", searchHistory);
		const toggleThinking = () => this.ctx.toggleThinkingBlockVisibility();
		this.ctx.editor.setActionKeys("app.thinking.toggle", this.ctx.keybindings.getKeys("app.thinking.toggle"));
		this.ctx.editor.onToggleThinking = () => this.#executeAction("app.thinking.toggle");
		this.#registerCommandPaletteAction("app.thinking.toggle", toggleThinking);
		const externalEditor = () => this.openExternalEditor();
		this.ctx.editor.setActionKeys("app.editor.external", this.ctx.keybindings.getKeys("app.editor.external"));
		this.ctx.editor.onExternalEditor = () => this.#executeAction("app.editor.external");
		this.#registerCommandPaletteAction("app.editor.external", externalEditor);
		this.ctx.editor.onShowHotkeys = () => this.ctx.handleHotkeysCommand();
		const pasteImageFromPalette = async () => {
			await this.handleImagePaste();
		};
		this.ctx.editor.setActionKeys(
			"app.clipboard.pasteImage",
			this.ctx.keybindings.getKeys("app.clipboard.pasteImage"),
		);
		this.ctx.editor.onPasteImage = () => this.actionRegistry.execute("app.clipboard.pasteImage");
		this.#registerCommandPaletteAction("app.clipboard.pasteImage", pasteImageFromPalette);
		const pasteTextFromPalette = async () => {
			await this.handlePasteText();
		};
		this.#registerCommandPaletteAction("app.clipboard.pasteText", pasteTextFromPalette);
		const copyPrompt = () => this.handleCopyPrompt();
		this.ctx.editor.setActionKeys(
			"app.clipboard.copyPrompt",
			this.ctx.keybindings.getKeys("app.clipboard.copyPrompt"),
		);
		this.ctx.editor.onCopyPrompt = () => this.#executeAction("app.clipboard.copyPrompt");
		this.#registerCommandPaletteAction("app.clipboard.copyPrompt", copyPrompt);
		this.#registerCommandPaletteAction("app.clipboard.copyOAuthUrl", () => this.ctx.copyOAuthUrl(), true);
		this.ctx.editor.onPasteText = (text, context) => this.handleTextPaste(text, context);
		this.ctx.editor.onAsyncPasteRestored = () => this.ctx.ui.requestRender();
		this.ctx.editor.onPastePendingInputCleared = (reason, restoredInputCount) => {
			const reasonText = reason === "timeout" ? "timed out" : "exceeded the input queue limit";
			this.ctx.showWarning(
				`Paste handling ${reasonText}; restored the original paste and ${restoredInputCount} buffered input event${restoredInputCount === 1 ? "" : "s"}.`,
			);
		};
		const expandTools = () => this.toggleToolOutputExpansion();
		this.ctx.editor.setActionKeys("app.tools.expand", this.ctx.keybindings.getKeys("app.tools.expand"));
		this.ctx.editor.onExpandTools = () => this.#executeAction("app.tools.expand");
		this.#registerCommandPaletteAction("app.tools.expand", expandTools);
		const dequeue = () => this.handleDequeue();
		this.ctx.editor.setActionKeys("app.message.dequeue", this.ctx.keybindings.getKeys("app.message.dequeue"));
		this.ctx.editor.onDequeue = () => this.#executeAction("app.message.dequeue");
		this.#registerCommandPaletteAction("app.message.dequeue", dequeue);
		const queue = () => this.#executeAction("app.message.queue");
		this.ctx.editor.setActionKeys("app.message.queue", this.ctx.keybindings.getKeys("app.message.queue"));
		this.ctx.editor.onQueue = () => this.#executeAction("app.message.queue");
		this.#registerCommandPaletteAction("app.message.queue", queue, true);
		this.ctx.editor.onUnforwardedOptionChord ??= createUnforwardedOptionChordWarner({
			platform: process.platform,
			terminalProgram: Bun.env.TERM_PROGRAM,
			formatKeyHint: key => this.ctx.keybindings.formatKeyHint(key),
			showWarning: message => this.ctx.showWarning(message),
		});

		this.ctx.editor.onViewportPageScroll = direction => this.ctx.ui.scrollViewportPages(direction);
		this.ctx.editor.onViewportFollowLive = () => {
			this.ctx.ui.followLiveViewport();
		};

		this.ctx.editor.clearCustomKeyHandlers();
		for (const key of new Set([
			...this.ctx.keybindings.getKeys("tui.editor.deleteCharBackward"),
			"shift+backspace" as const,
		])) {
			this.ctx.editor.setCustomKeyHandler(key, () => this.#deleteImagePlaceholderBeforeCursor());
		}
		// Wire up extension shortcuts
		this.registerExtensionShortcuts();

		for (const action of ["app.session.observe", "app.tasks.toggle", "app.hub.irc.open"] as const)
			this.#registerCommandPaletteAction(action, async () => {
				await this.actionRegistry.executeFresh(action);
			});
		for (const key of this.ctx.keybindings.getKeys("app.hub.irc.open")) {
			this.ctx.editor.setCustomKeyHandler(key, () => {
				this.#executeAction("app.hub.irc.open");
				return true;
			});
		}

		const togglePlanMode = () => this.ctx.planModeController.handleCommand();
		this.#registerCommandPaletteAction("app.plan.toggle", togglePlanMode);
		for (const key of this.ctx.keybindings.getKeys("app.plan.toggle")) {
			this.ctx.editor.setCustomKeyHandler(key, () => {
				this.#executeAction("app.plan.toggle");
				return true;
			});
		}
		const newSession = async () => {
			await this.ctx.handleClearCommand();
		};
		this.#registerCommandPaletteAction("app.session.new", newSession);
		for (const key of this.ctx.keybindings.getKeys("app.session.new")) {
			this.ctx.editor.setCustomKeyHandler(key, () => {
				this.#executeAction("app.session.new");
				return true;
			});
		}
		const showTree = () => {
			void this.ctx.showTreeSelector();
			return undefined;
		};
		this.#registerCommandPaletteAction("app.session.tree", showTree);
		for (const key of this.ctx.keybindings.getKeys("app.session.tree")) {
			this.ctx.editor.setCustomKeyHandler(key, () => {
				this.#executeAction("app.session.tree");
				return true;
			});
		}
		const forkSession = () => {
			this.ctx.showUserMessageSelector();
			return undefined;
		};
		this.#registerCommandPaletteAction("app.session.fork", forkSession);
		for (const key of this.ctx.keybindings.getKeys("app.session.fork")) {
			this.ctx.editor.setCustomKeyHandler(key, () => {
				this.#executeAction("app.session.fork");
				return true;
			});
		}
		const resumeSession = () => {
			this.ctx.showSessionSelector();
			return undefined;
		};
		this.#registerCommandPaletteAction("app.session.resume", resumeSession);
		for (const key of this.ctx.keybindings.getKeys("app.session.resume")) {
			this.ctx.editor.setCustomKeyHandler(key, () => {
				this.#executeAction("app.session.resume");
				return true;
			});
		}
		// Five navigation actions that shipped with a registry callback and an
		// availability predicate but no curated palette entry and no key dispatch.
		// The palette handler routes through `#executeAction` so the registry's
		// availability check is enforced on selection as well as on listing, and
		// `defaultKeys` stays `[]` per the settled no-new-defaults boundary.
		for (const id of AVAILABILITY_GATED_NAV_PALETTE_ACTIONS) {
			this.#registerCommandPaletteAction(id, () => this.#executeAction(id), true);
			for (const key of this.ctx.keybindings.getKeys(id)) {
				this.ctx.editor.setCustomKeyHandler(key, () => {
					if (!this.actionRegistry.isAvailable(id)) return false;
					this.#executeAction(id);
					return true;
				});
			}
		}
		for (const key of this.ctx.keybindings.getKeys("app.message.followUp")) {
			this.ctx.editor.setCustomKeyHandler(key, () => {
				if (!this.actionRegistry.isAvailable("app.message.followUp")) return false;
				this.#executeAction("app.message.followUp");
				return true;
			});
		}
		for (const key of this.ctx.keybindings.getKeys("app.stt.toggle")) {
			this.ctx.editor.setCustomKeyHandler(key, () => {
				this.#executeAction("app.stt.toggle");
				return true;
			});
		}
		for (const key of this.ctx.keybindings.getKeys("app.clipboard.copyLine")) {
			this.ctx.editor.setCustomKeyHandler(key, () => {
				this.#executeAction("app.clipboard.copyLine");
			});
		}
		for (const key of this.ctx.keybindings.getKeys("app.session.observe")) {
			this.ctx.editor.setCustomKeyHandler(key, () => {
				this.#executeAction("app.session.observe");
			});
		}
		for (const key of this.ctx.keybindings.getKeys("app.tasks.toggle")) {
			this.ctx.editor.setCustomKeyHandler(key, () => {
				this.#executeAction("app.tasks.toggle");
				return true;
			});
		}
		// The todo HUD renders a `+N more` row but had no way to expand it:
		// `toggleTodoExpansion()` had no caller anywhere in src/. The palette entry
		// opts into availability gating so it is not offered with an empty model.
		this.#registerCommandPaletteAction("app.todo.toggle", () => this.#executeAction("app.todo.toggle"), true);
		for (const key of this.ctx.keybindings.getKeys("app.todo.toggle")) {
			this.ctx.editor.setCustomKeyHandler(key, () => {
				if (!this.actionRegistry.isAvailable("app.todo.toggle")) return false;
				this.#executeAction("app.todo.toggle");
				return true;
			});
		}
		for (const key of this.ctx.keybindings.getKeys("app.tool.backgroundFold")) {
			this.ctx.editor.setCustomKeyHandler(key, () => {
				if (!this.actionRegistry.isAvailable("app.tool.backgroundFold")) return false;
				this.#executeAction("app.tool.backgroundFold");
				return true;
			});
		}

		// Tab on an empty composer accepts the ghost-text next-prompt suggestion.
		this.ctx.editor.onTab = (text: string) => this.ctx.promptSuggestion?.tryAcceptOnTab(text) === true;

		this.ctx.editor.onUndo = text => this.#restorePendingImagesAfterPlaceholderUndo(text);
		this.ctx.editor.onChange = (text: string) => {
			this.#resetEscapeGestures();
			const wasBashMode = this.ctx.isBashMode;
			const wasBashNoContext = this.ctx.isBashNoContext;
			const wasPythonMode = this.ctx.isPythonMode;
			const trimmed = text.trimStart();
			this.ctx.isBashMode = trimmed.startsWith("!");
			this.ctx.isBashNoContext = trimmed.startsWith("!!");
			this.ctx.isPythonMode = trimmed.startsWith("$") && !trimmed.startsWith("${");
			this.#clearPendingImagesIfPlaceholdersRemoved(text);
			if (
				wasBashMode !== this.ctx.isBashMode ||
				wasBashNoContext !== this.ctx.isBashNoContext ||
				wasPythonMode !== this.ctx.isPythonMode
			) {
				this.ctx.updateEditorBorderColor();
			}
		};
	}

	setupEditorSubmitHandler(): void {
		// The editor drops the returned promise, so a rejected submission (for example
		// a session whose transcript was taken over by another process) must be
		// reported here instead of escaping as a process-fatal unhandled rejection.
		this.ctx.editor.onSubmit = text =>
			this.submitText(text, { ownsComposer: true, editor: this.ctx.editor }).catch(error => {
				this.#reportSubmissionError(error);
			});
	}

	#reportSubmissionError(error: unknown): void {
		this.ctx.showError(operatorErrorMessage(error, String(error)));
	}

	async submitText(text: string, composer: ComposerSubmissionOptions): Promise<void> {
		this.#imagePlaceholderDeletionUndo = undefined;
		text = text.trim();
		// Any submission supersedes a pending or shown next-prompt suggestion.
		if (text) this.ctx.promptSuggestion?.clear();
		// Only this session's claim counts: New Session leaves another session's extension call
		// running, and the successor must not be refused because of it.
		const claim = this.#liveFollowUpClaim(this.ctx.sessionManager.getSessionId());
		if (claim && text === claim.draft && this.ctx.pendingImages === claim.pendingImages) {
			// The follow-up submission still owns this draft. The editor emptied its buffer before
			// calling us, so put the text back for the user and let the claim holder send it once.
			if (this.#canModifyComposer(composer) && this.ctx.editor.getText().trim().length === 0) {
				this.ctx.editor.setText(text);
			}
			this.ctx.showStatus("The queued follow-up is still being prepared.");
			return;
		}
		const submission = text && this.#canModifyComposer(composer) ? Symbol() : undefined;
		if (submission) this.#latestSubmission.set(composer.editor, submission);
		const submittedBashMode = this.ctx.isBashMode;
		const submittedBashNoContext = this.ctx.isBashNoContext;
		if ((!isSettingsInitialized() || settings.get("emojiAutocomplete")) && text) text = expandEmoticons(text);
		if (this.ctx.hasActiveBtw()) {
			if (!text) return;
			if (!text.startsWith("/")) {
				if (this.#rejectUnattachedImageReferences(text, this.ctx.pendingImages, composer)) return;
				if (this.#rejectImagesForBtw(text, this.ctx.pendingImages, composer)) return;
				const result = await this.ctx.handleBtwFollowUp(text);
				if (result === "accepted" && this.#canModifyComposer(composer)) {
					this.ctx.editor.setText("");
					this.ctx.pendingImages = [];
				}
				return;
			}
		}

		if (/^\/btw(?:\s|$)/.test(text)) {
			// The side chat takes text only, and the builtin clears the editor, so a placeholder
			// with no image or an attached image is refused here while the draft can still be kept.
			if (this.#rejectUnattachedImageReferences(text, this.ctx.pendingImages, composer)) return;
			if (this.#rejectImagesForBtw(text, this.ctx.pendingImages, composer)) return;
			const slashResult = await executeBuiltinSlashCommand(text, {
				ctx: this.ctx,
				handleBackgroundCommand: () => this.handleBackgroundCommand(),
				composer,
			});
			if (slashResult === true) {
				this.ctx.pendingImages = [];
				return;
			}
		}

		// Empty submit while streaming with queued messages: flush queues immediately.
		// Only drainable queues justify the abort — aborting for hidden next-turn
		// context would kill the live turn without flushing anything, since that
		// context is not delivered by the resume path this abort relies on.
		if (!text && this.ctx.session.isStreaming && this.ctx.session.drainableQueuedMessageCount > 0) {
			// Abort current stream and let queued messages be processed
			await this.#abortInteractive();
			return;
		}

		if (!text) return;

		// Continue shortcuts: "." or "c" sends empty message (agent continues, no visible message)
		if (text === "." || text === "c") {
			if (this.ctx.onInputCallback) {
				this.ctx.editor.setText("");
				this.ctx.pendingImages = [];
				this.ctx.onInputCallback({ text: "", cancelled: false, started: true });
			} else {
				this.ctx.showStatus("Agent is already running; continue is only available when idle");
			}
			return;
		}

		const pendingImages = this.ctx.pendingImages;
		const submittedBuffer = composer.editor.getText();
		// The draft as submitted, before an input extension rewrites it. A refusal must hand this
		// back rather than the rewrite, or resubmitting applies the extension a second time.
		const draftText = text;
		// A handled input extension consumes the draft and never reaches the check after the
		// extension, so an unresolved placeholder is refused before an extension can see it.
		if (
			this.ctx.session.extensionRunner?.hasHandlers("input") &&
			!this.#isLocalCommandInput(text, submittedBashMode) &&
			this.#rejectUnattachedImageReferences(text, pendingImages, composer)
		) {
			return;
		}
		const submittedSessionId = this.ctx.sessionManager.getSessionId();
		const submittedBranch = this.#currentBranchGeneration();
		// Input hooks can outlive the turn while model selection still owns admission.
		// Keep Enter on the queue path so the waiting submission remains withdrawable.
		const submittedWhileStreaming = this.ctx.session.isStreaming;
		const extensionResult = await this.#applyInputExtensionsInOrder(
			text,
			pendingImages,
			() => this.ctx.sessionManager.getSessionId() === submittedSessionId,
			// Matches the built-in dispatch below, which runs in shell mode too.
			isSessionResetSlashCommand(text),
		);
		// New Session reuses this AgentSession and does not cancel a pending extension call. A
		// submission made in the old session must not be delivered into its successor.
		if (this.ctx.sessionManager.getSessionId() !== submittedSessionId) return;
		// No result means the pass was skipped because the branch moved while it was queued.
		if (!extensionResult || !this.#branchUnchanged(submittedBranch)) {
			this.#refuseAfterBranchChange(text, pendingImages, composer);
			return;
		}
		if (extensionResult.handled) {
			if (extensionResult.handledText) {
				this.ctx.addMessageToChat({
					role: "custom",
					customType: "extension-input-result",
					content: extensionResult.handledText,
					display: true,
					timestamp: Date.now(),
				});
				this.ctx.ui.requestRender();
			}
			if (this.#canModifyComposer(composer)) {
				composer.editor.consumeHistoryDraft?.(pendingImages);
				this.ctx.editor.setText("");
			}
			this.#clearPendingImagesIfOwnedBy(pendingImages, composer);
			return;
		}
		text = extensionResult.text;
		const { inputImages, effectiveImages, imageSlots, originalDraft, imagesRewritten } = extensionResult;

		if (!text) return;

		// Handle built-in slash commands
		const slashResult = await executeBuiltinSlashCommand(text, {
			ctx: this.ctx,
			handleBackgroundCommand: () => this.handleBackgroundCommand(),
			composer: text === draftText && !imagesRewritten ? composer : { ...composer, inputRewritten: true },
		});
		if (slashResult === true) {
			return;
		}
		if (typeof slashResult === "string") {
			// Command handled but returned remaining text to use as prompt
			text = slashResult;
		}

		// Shell and eval input is handled locally and never carries images, so a literal
		// `[image N]` in it is not a missing attachment. Everything else is model-bound.
		if (
			!this.#isLocalCommandInput(text, submittedBashMode) &&
			this.#rejectUnattachedImageReferences(text, effectiveImages, composer)
		) {
			return;
		}

		// The slash command above may have switched sessions on purpose and handed back text, so
		// the skill dispatch is bound to the session as it is now.
		const dispatchSessionId = this.ctx.sessionManager.getSessionId();
		const dispatchBranch = this.#currentBranchGeneration();

		// Handle skill commands (/skill:name [args]). While streaming, Enter
		// honors `busyPromptMode`: "steer" interrupts the active turn, "queue"
		// runs after it completes (matches the free-text Enter semantics applied
		// a few lines below at the streaming branch). Explicit queue shortcuts
		// route through `handleFollowUp` and dispatch as `followUp`.
		if (
			await this.#invokeSkillCommand(
				text,
				{ sessionId: dispatchSessionId, branchGeneration: dispatchBranch },
				this.#busyStreamingBehavior(),
				composer,
				pendingImages,
				extensionResult,
				draftText,
			)
		) {
			return;
		}

		// Handle bash command (! for normal, !! for excluded from context)
		const hasExplicitShellPrefix = text.startsWith("!");
		const hasExplicitNoContextPrefix = text.startsWith("!!");
		const shellMode = submittedBashMode || hasExplicitShellPrefix;
		if (shellMode) {
			const isExcluded = hasExplicitNoContextPrefix || (!hasExplicitShellPrefix && submittedBashNoContext);
			const command = hasExplicitNoContextPrefix
				? text.slice(2).trim()
				: hasExplicitShellPrefix
					? text.slice(1).trim()
					: text.trim();
			const historyText = hasExplicitShellPrefix ? text : `${isExcluded ? "!!" : "!"}${text}`;
			if (command) {
				if (this.ctx.session.isBashRunning) {
					this.ctx.showWarning("A bash command is already running. Press Esc to cancel it first.");
					if (this.#canModifyComposer(composer)) {
						const isBashMode = hasExplicitShellPrefix || submittedBashMode;
						const isBashNoContext = hasExplicitShellPrefix ? hasExplicitNoContextPrefix : submittedBashNoContext;
						this.ctx.editor.setText(text);
						this.ctx.isBashMode = isBashMode;
						this.ctx.isBashNoContext = isBashNoContext;
						this.ctx.updateEditorBorderColor();
					}
					return;
				}
				if (this.#canModifyComposer(composer)) {
					this.ctx.editor.addToHistory(historyText);
				}
				await this.ctx.handleBashCommand(command, isExcluded);
				this.ctx.isBashMode = false;
				this.ctx.isBashNoContext = false;
				this.ctx.updateEditorBorderColor();
				return;
			}
		}

		// Handle python command ($ for normal, $$ for excluded from context)
		if (text.startsWith("$")) {
			const isExcluded = text.startsWith("$$");
			const code = isExcluded ? text.slice(2).trim() : text.slice(1).trim();
			if (code) {
				if (this.ctx.session.isEvalRunning) {
					this.ctx.showWarning("A Python execution is already running. Press Esc to cancel it first.");
					if (this.#canModifyComposer(composer)) {
						this.ctx.editor.setText(text);
					}
					return;
				}
				if (this.#canModifyComposer(composer)) {
					this.ctx.editor.addToHistory(text);
				}
				await this.ctx.handlePythonCommand(code, isExcluded);
				this.ctx.isPythonMode = false;
				this.ctx.updateEditorBorderColor();
				return;
			}
		}

		// The session may resolve an inline skill before the TUI skill map catches up.
		const rewrittenSkillCandidate = text !== draftText || imagesRewritten;
		// Queue input during compaction
		if (this.ctx.session.isCompacting) {
			invalidateSessionTitleGeneration(this.ctx.sessionManager);
			// Esc restores originalText even when an input hook removed every image.
			if (inputImages?.length || originalDraft?.images?.length) {
				// Enter already emptied the editor. The compaction queue cannot carry images,
				// so return the original draft, not an extension rewrite that would run twice.
				// Keep it out of text-only history: after discard, a new paste can reuse the same image slot.
				if (
					!submission ||
					this.#latestSubmission.get(composer.editor) !== submission ||
					!this.#handBackDraft(draftText, pendingImages, composer)
				) {
					this.ctx.showStatus("Compaction in progress. Image prompt not queued or restored.");
					return;
				}
				composer.editor.rememberImageDraft?.(draftText, pendingImages, this.ctx);
				this.ctx.showStatus(
					"Compaction in progress. Images cannot be queued yet; draft kept. Send it again after compaction.",
				);
				return;
			}
			// A skill unknown at submission can become available before the queue is flushed.
			this.ctx.queueCompactionMessage(text, "steer", {
				...composer,
				...(originalDraft && { originalText: originalDraft.text }),
				...(rewrittenSkillCandidate ? { inputRewritten: true } : {}),
			});
			this.#titleQueuedCompactionText(text);
			return;
		}

		// If streaming, use prompt() with the busy-prompt behavior the user
		// selected: "steer" interrupts the active turn, "queue" defers the
		// prompt to run after the active turn completes (in submission order).
		// This handles extension commands (execute immediately), prompt template expansion, and queueing
		if (submittedWhileStreaming || this.ctx.session.isStreaming || this.ctx.session.isModelSelectionPending) {
			invalidateSessionTitleGeneration(this.ctx.sessionManager);
			// A turn started by a skill command has no user message yet, so the
			// first typed message can arrive here instead of the idle path.
			this.maybeGenerateSessionTitle(text);
			if (this.#canModifyComposer(composer)) {
				this.ctx.editor.addToHistory(text);
				// Enter already emptied the buffer. Input typed during the extension pass belongs to the next draft.
				if (this.ctx.editor.getText() === submittedBuffer && this.ctx.pendingImages === pendingImages) {
					this.ctx.editor.setText("");
				}
			}
			const images = inputImages && inputImages.length > 0 ? [...inputImages] : undefined;
			this.#clearPendingImagesIfOwnedBy(pendingImages, composer);
			// Record the signature so the queued message's eventual delivery
			// (a user-role `message_start` event) leaves any draft the user has
			// typed since queuing intact. Same protection as #783, applied to
			// the streaming/queue path.
			const streamingBehavior = this.#busyStreamingBehavior();
			const promptOptions =
				streamingBehavior === "followUp"
					? { streamingBehavior, images, followUpQueuePolicy: "sequential" as const }
					: { streamingBehavior, images, steerQueuePolicy: "sequential" as const };
			await this.#sendOrHandBack(draftText, pendingImages, composer, () =>
				this.ctx.withLocalSubmission(
					text,
					() =>
						this.ctx.session.prompt(text, {
							...promptOptions,
							...(rewrittenSkillCandidate ? { inputRewritten: true, originalInputText: draftText } : {}),
							onPendingSubmissionChange: () => this.#refreshPendingSubmissions(),
						}),
					{
						imageCount: images?.length ?? 0,
					},
				),
			);
			this.ctx.updatePendingMessagesDisplay();
			this.ctx.ui.requestRender();
			return;
		}

		// Normal message submission
		invalidateSessionTitleGeneration(this.ctx.sessionManager);
		// First, move any pending bash components to chat
		this.ctx.flushPendingBashComponents();

		this.maybeGenerateSessionTitle(text);
		const promptComposer: ComposerSubmissionOptions = rewrittenSkillCandidate
			? { ...composer, inputRewritten: true }
			: composer;

		const images = inputImages?.length ? [...inputImages] : undefined;
		const input = { text, images, imageSlots, ...(originalDraft && { originalDraft }) };
		if (this.ctx.onInputCallback) {
			this.#clearPendingImagesIfOwnedBy(pendingImages, composer);

			// Render user message immediately, then let session events catch up
			const submission = this.ctx.startPendingSubmission(input, promptComposer);

			this.ctx.onInputCallback(submission);
			composer.editor.consumeHistoryDraft?.(pendingImages);
		} else if (!this.#deferredSubmission) {
			this.#deferredSubmission = { ...input, composer: promptComposer };
			if (this.#canModifyComposer(composer)) {
				composer.editor.consumeHistoryDraft?.(pendingImages);
				this.ctx.editor.setText("");
				this.#clearPendingImagesIfOwnedBy(pendingImages, composer);
				this.ctx.editor.addToHistory(text);
			}
			return;
		} else {
			this.ctx.showStatus("Your previous message is waiting to be sent. Keep this draft and send it again shortly.");
			return;
		}
		if (this.#canModifyComposer(composer)) {
			this.ctx.editor.addToHistory(text);
		}
	}

	takeDeferredSubmission(): SubmittedUserInput | undefined {
		const deferredSubmission = this.#deferredSubmission;
		if (!deferredSubmission) return undefined;
		this.#deferredSubmission = undefined;
		const { composer, ...input } = deferredSubmission;
		return this.ctx.startPendingSubmission(input, { ...composer, ownsComposer: false });
	}

	takeDeferredSubmissionForShutdown(): { text: string; images?: InteractiveModeContext["pendingImages"] } | undefined {
		const deferredSubmission = this.#deferredSubmission;
		if (!deferredSubmission) return undefined;
		this.#deferredSubmission = undefined;
		return {
			text: deferredSubmission.text,
			images: deferredSubmission.images,
		};
	}

	discardDeferredSubmission(): void {
		this.#deferredSubmission = undefined;
	}

	handleCtrlC(): void {
		const now = this.#now();
		if (now - this.ctx.lastSigintTime < 500) {
			void this.ctx.shutdown();
		} else {
			this.#clearDraft();
			this.ctx.lastSigintTime = now;
		}
	}

	handleCtrlD(): void {
		// Editor text (if any) is snapshotted at the start of shutdown() and
		// persisted as a draft for the next resume. Empty text is also fine —
		// shutdown clears any stale sidecar in that case.
		void this.ctx.shutdown();
	}

	handleCtrlZ(): void {
		// Set up handler to restore TUI when resumed
		process.once("SIGCONT", () => {
			this.ctx.statusLine?.invalidate?.();
			this.ctx.ui.start();
			this.ctx.ui.requestRender(true);
		});

		// Stop the TUI (restore terminal to normal mode)
		this.ctx.ui.suspend();

		// Send SIGTSTP to process group (pid=0 means all processes in group)
		process.kill(0, "SIGTSTP");
	}

	#queuePaneOverlay: ReturnType<typeof this.ctx.ui.showOverlay> | undefined;

	toggleQueuePane(): void {
		if (this.#queuePaneOverlay) {
			this.#queuePaneOverlay.hide();
			this.#queuePaneOverlay = undefined;
			this.ctx.ui.setFocus(this.ctx.editor);
			this.ctx.ui.requestRender(true);
			return;
		}
		this.#showQueuePane();
	}

	#showQueuePane(selectedIndex = 0): void {
		const entries = this.ctx.session.getQueuedMessageEntries();
		if (entries.length === 0) {
			this.ctx.showStatus("No queued messages");
			return;
		}
		const close = () => {
			this.#queuePaneOverlay?.hide();
			this.#queuePaneOverlay = undefined;
			this.ctx.ui.setFocus(this.ctx.editor);
			this.ctx.ui.requestRender(true);
		};
		const refresh = (nextIndex: number) => {
			this.#queuePaneOverlay?.hide();
			this.#queuePaneOverlay = undefined;
			this.#showQueuePane(nextIndex);
		};
		const pane = new QueuePaneComponent(entries, {
			selectedIndex,
			refreshIfStale: (entry, index) => {
				const current = this.ctx.session.getQueuedMessageEntries();
				const next = this.#staleQueueSelection(entry, index, current);
				if (next === undefined) return false;
				if (current.length === 0) close();
				else refresh(next);
				return true;
			},
			formatKeyHint: key => this.ctx.keybindings.formatKeyHint(key),
			formatSelectAction: action => this.ctx.keybindings.getDisplayString(action),
			matchesSelectAction: (keyData, action) => this.#matchesKeybinding(keyData, action),
			resolveSelectNavigation: keyData =>
				QUEUE_SELECTOR_NAVIGATION_ACTIONS.find(action => this.#matchesKeybinding(keyData, action)),
			onSelect: entry => {
				const restored = this.#restoreQueuedMessageToEditor(entry);
				close();
				this.ctx.showStatus(
					restored === 0 ? "Queued message is no longer available" : "Restored queued message to editor",
				);
			},
			onDelete: (entry, index) => {
				const deleted = this.ctx.session.removeQueuedMessageForEditing(entry.id) !== undefined;
				const remaining = this.ctx.session.getQueuedMessageEntries();
				this.ctx.updatePendingMessagesDisplay();
				if (remaining.length === 0) {
					close();
					this.ctx.showStatus(deleted ? "Deleted queued message" : "Queued message is no longer available");
					return;
				}
				this.ctx.showStatus(deleted ? "Deleted queued message" : "Queued message is no longer available");
				refresh(Math.min(index, remaining.length - 1));
			},
			onMove: (entry, index, direction) => {
				const moved = this.ctx.session.moveQueuedMessageForEditing(entry.id, direction);
				this.ctx.updatePendingMessagesDisplay();
				this.ctx.showStatus(moved ? "Moved queued message" : "Queued message cannot move further");
				refresh(Math.max(0, Math.min(index + (direction === "up" ? -1 : 1), entries.length - 1)));
			},
			onClose: close,
		});
		this.#queuePaneOverlay = this.ctx.ui.showOverlay(pane, {
			anchor: "bottom-center",
			width: "100%",
			maxHeight: "100%",
			margin: 0,
		});
		this.ctx.ui.setFocus(pane);
		this.ctx.ui.requestRender();
	}

	async sendNow(): Promise<void> {
		const composerText = this.ctx.editor.getText().trim();
		let text = composerText;
		let queuedEntryId: string | undefined;
		if (!text) {
			if (this.ctx.session.isCompacting) {
				this.ctx.showWarning("Cannot send immediately while compaction is in progress");
				return;
			}
			const entry = this.ctx.session.getQueuedMessageEntries()[0];
			if (!entry) {
				this.ctx.showStatus("No visible queued message to send");
				return;
			}
			text = entry.text;
			queuedEntryId = entry.id;
		}
		const outcome = await this.ctx.session.cancelAndSubmit(text, { queuedEntryId });
		if (outcome.kind === "submitted") {
			if (composerText) this.ctx.clearEditor();
			this.ctx.updatePendingMessagesDisplay();
			return;
		}
		if (outcome.kind === "rolled_back") {
			this.ctx.showWarning(
				outcome.outcome.kind === "timeout"
					? "Send was cancelled after forced recovery; queued messages were restored"
					: "Send failed; queued messages were restored",
			);
			return;
		}
		if (outcome.reason === "compaction") {
			this.ctx.showWarning("Cannot send immediately while compaction is in progress");
		} else if (outcome.reason === "no_active_run") {
			this.ctx.showWarning("No active run to steer. The message is still waiting for the model switch.");
		} else if (outcome.reason === "run_bound") {
			this.ctx.showWarning("This message is bound to its original run. Restore it to the editor to retry.");
		} else if (outcome.reason === "stale") {
			this.ctx.showWarning("The selected message is no longer queued.");
			this.ctx.updatePendingMessagesDisplay();
		} else {
			this.ctx.showStatus("Send already in progress");
		}
	}

	handleDequeue(): void {
		const entries = this.#getEditableQueuedMessages();
		if (entries.length === 0) {
			this.ctx.updatePendingMessagesDisplay();
			this.ctx.showStatus("No queued messages to restore");
			return;
		}
		if (entries.length === 1) {
			const restored = this.#restoreQueuedMessageToEditor(entries[0]);
			this.ctx.showStatus(
				restored === 0 ? "Queued message is no longer available" : "Restored queued message to editor",
			);
			return;
		}
		this.#showQueuedMessageSelector(entries, this.#newestQueuedMessageIndex(entries));
	}

	#compactionQueuedMessageId(index: number): string {
		return `compaction:${index}`;
	}

	#getEditableQueuedMessages(): QueuedMessageEditEntry[] {
		const compactionEntries = this.ctx.compactionQueuedMessages.map((entry, index): QueuedMessageEditEntry => {
			const label = entry.mode === "steer" ? "Steer" : "Queued";
			return {
				id: this.#compactionQueuedMessageId(index),
				text: entry.text,
				mode: entry.mode,
				label,
			};
		});
		return [...compactionEntries, ...this.ctx.session.getQueuedMessageEntries()];
	}

	#queuedMessageStableSequence(entry: QueuedMessageEditEntry): number | undefined {
		const [mode, sequenceText] = entry.id.split(":");
		if ((mode !== "steer" && mode !== "followUp") || sequenceText === undefined) return undefined;
		const sequence = Number(sequenceText);
		return Number.isInteger(sequence) ? sequence : undefined;
	}

	#newestQueuedMessageIndex(entries: QueuedMessageEditEntry[]): number {
		let selectedIndex = entries.length - 1;
		let newestSequence = Number.NEGATIVE_INFINITY;
		for (let index = 0; index < entries.length; index += 1) {
			const sequence = this.#queuedMessageStableSequence(entries[index]);
			if (sequence !== undefined && sequence > newestSequence) {
				newestSequence = sequence;
				selectedIndex = index;
			}
		}
		return Math.max(0, selectedIndex);
	}

	#restoreEditorFocus(): void {
		this.ctx.editorContainer.clear();
		this.ctx.editorContainer.addChild(this.ctx.editor);
		this.ctx.ui.setFocus(this.ctx.editor);
	}

	// Consume the stale move instead of applying it to a replacement row at the same index.
	#staleQueueSelection(
		entry: QueuedMessageEditEntry,
		index: number,
		current: QueuedMessageEditEntry[],
	): number | undefined {
		const live = current[index];
		if (live?.id === entry.id && live.moveDisabledReason === entry.moveDisabledReason) return undefined;
		const retained = current.findIndex(row => row.id === entry.id);
		return retained < 0 ? index : retained;
	}

	#showQueuedMessageSelector(entries: QueuedMessageEditEntry[], selectedIndex = 0): void {
		const selector = new QueuedMessageSelectorComponent(
			entries,
			entry => {
				const restored = this.#restoreQueuedMessageToEditor(entry);
				this.#restoreEditorFocus();
				this.ctx.showStatus(
					restored === 0 ? "Queued message is no longer available" : "Restored queued message to editor",
				);
				this.ctx.ui.requestRender();
			},
			(entry, index) => {
				const deleted = this.#deleteQueuedMessage(entry);
				const nextEntries = this.#getEditableQueuedMessages();
				if (nextEntries.length === 0) {
					this.#restoreEditorFocus();
					this.ctx.showStatus(deleted ? "Deleted queued message" : "Queued message is no longer available");
					this.ctx.ui.requestRender();
					return;
				}
				this.ctx.showStatus(deleted ? "Deleted queued message" : "Queued message is no longer available");
				this.#showQueuedMessageSelector(nextEntries, Math.min(index, nextEntries.length - 1));
			},
			(entry, index, direction) => {
				const moved = this.#moveQueuedMessage(entry, direction);
				const nextEntries = this.#getEditableQueuedMessages();
				if (nextEntries.length === 0) {
					this.#restoreEditorFocus();
					this.ctx.showStatus("Queued message is no longer available");
					this.ctx.ui.requestRender();
					return;
				}
				const nextIndex = direction === "up" ? index - 1 : index + 1;
				const selectedNextIndex = moved ? nextIndex : index;
				this.ctx.showStatus(moved ? "Moved queued message" : "Queued message cannot move further");
				this.#showQueuedMessageSelector(
					nextEntries,
					Math.max(0, Math.min(selectedNextIndex, nextEntries.length - 1)),
				);
			},
			() => {
				this.#restoreEditorFocus();
				this.ctx.ui.requestRender();
			},
			{
				selectedIndex,
				refreshIfStale: (entry, index) => {
					const current = this.#getEditableQueuedMessages();
					const next = this.#staleQueueSelection(entry, index, current);
					if (next === undefined) return false;
					if (current.length === 0) {
						this.#restoreEditorFocus();
						this.ctx.ui.requestRender();
					} else this.#showQueuedMessageSelector(current, next);
					return true;
				},
				formatKeyHint: key => this.ctx.keybindings.formatKeyHint(key),
				formatSelectAction: action => this.ctx.keybindings.getDisplayString(action),
				matchesSelectAction: (keyData, action) => this.#matchesKeybinding(keyData, action),
				resolveSelectNavigation: keyData =>
					QUEUE_SELECTOR_NAVIGATION_ACTIONS.find(action => this.#matchesKeybinding(keyData, action)),
			},
		);
		// The composer is reusable across overlays; detach it before clearing so
		// clear() disposes only the transient selector, not the editor's
		// tab-width listener (disposal is terminal).
		this.ctx.editorContainer.detachChild(this.ctx.editor);
		this.ctx.editorContainer.clear();
		this.ctx.editorContainer.addChild(selector);
		this.ctx.ui.setFocus(selector);
		this.ctx.ui.requestRender();
	}

	#removeQueuedMessageForEditing(
		id: string,
		onPendingRemoved?: (images: readonly ImageContent[]) => void,
	): string | undefined {
		const compactionPrefix = "compaction:";
		if (id.startsWith(compactionPrefix)) {
			const index = Number(id.slice(compactionPrefix.length));
			if (!Number.isInteger(index)) return undefined;
			const [entry] = this.ctx.compactionQueuedMessages.splice(index, 1);
			return entry?.text;
		}
		return this.ctx.session.removeQueuedMessageForEditing(id, onPendingRemoved);
	}
	#parseCompactionQueuedMessageId(id: string): number | undefined {
		const compactionPrefix = "compaction:";
		if (!id.startsWith(compactionPrefix)) return undefined;
		const index = Number(id.slice(compactionPrefix.length));
		return Number.isInteger(index) ? index : undefined;
	}

	#moveCompactionQueuedMessage(index: number, direction: QueuedMessageMoveDirection): boolean {
		const targetIndex = direction === "up" ? index - 1 : index + 1;
		if (index < 0 || index >= this.ctx.compactionQueuedMessages.length) return false;
		if (targetIndex < 0 || targetIndex >= this.ctx.compactionQueuedMessages.length) return false;
		const current = this.ctx.compactionQueuedMessages[index];
		const target = this.ctx.compactionQueuedMessages[targetIndex];
		if (!current || !target) return false;
		this.ctx.compactionQueuedMessages[index] = target;
		this.ctx.compactionQueuedMessages[targetIndex] = current;
		this.ctx.updatePendingMessagesDisplay();
		return true;
	}

	#moveQueuedMessage(entry: QueuedMessageEditEntry, direction: QueuedMessageMoveDirection): boolean {
		const compactionIndex = this.#parseCompactionQueuedMessageId(entry.id);
		if (compactionIndex !== undefined) {
			return this.#moveCompactionQueuedMessage(compactionIndex, direction);
		}
		const moved = this.ctx.session.moveQueuedMessageForEditing(entry.id, direction);
		if (moved) {
			this.ctx.updatePendingMessagesDisplay();
		}
		return moved;
	}

	#deleteQueuedMessage(entry: QueuedMessageEditEntry): boolean {
		const queuedText = this.#removeQueuedMessageForEditing(entry.id);
		this.ctx.updatePendingMessagesDisplay();
		if (!queuedText) return false;
		this.ctx.locallySubmittedUserSignatures.delete(`${queuedText}\u00000`);
		return true;
	}

	/**
	 * A queued message keeps its `[image N]` text but not the image behind it. Restoring it while
	 * another attachment is pending would let slot N silently resolve to that unrelated image, so
	 * drop the pending attachments and make the user attach the image again.
	 */
	#invalidateImagesForRestoredText(restoredText: string): void {
		if (this.ctx.pendingImages.length === 0 || imageReferenceNumbers(restoredText).length === 0) return;
		this.ctx.pendingImages = [];
		this.ctx.showWarning("A restored message names an image that was not restored. Paste the image again.");
	}

	#restoreQueuedMessageToEditor(entry: QueuedMessageEditEntry | undefined): number {
		if (!entry) {
			this.ctx.updatePendingMessagesDisplay();
			return 0;
		}
		let images: readonly ImageContent[] | undefined;
		const queuedText = this.#removeQueuedMessageForEditing(entry.id, pendingImages => {
			images = pendingImages;
		});
		if (queuedText === undefined) {
			this.ctx.updatePendingMessagesDisplay();
			return 0;
		}

		this.ctx.locallySubmittedUserSignatures.delete(`${queuedText}\u00000`);
		this.#restoreQueuedInput(queuedText, images);
		this.ctx.updatePendingMessagesDisplay();
		return 1;
	}

	#restoreQueuedInput(text: string, images: readonly ImageContent[] | undefined): void {
		if (images !== undefined) {
			const merged = mergeSubmittedInput(
				{ text, images },
				{ text: this.ctx.editor.getText(), images: this.ctx.pendingImages },
			);
			this.ctx.pendingImages = merged.images;
			this.ctx.editor.setText(merged.text);
		} else {
			this.#invalidateImagesForRestoredText(text);
			this.ctx.editor.setText(text);
		}
	}

	/**
	 * Resolve how a prompt submitted while the agent is busy should be delivered.
	 * Driven by the `busyPromptMode` setting and kept distinct from the
	 * follow-up keybinding: "steer" interrupts the active turn, "queue" defers
	 * the prompt to the follow-up queue so it runs after the active turn
	 * completes (in submission order). Only consulted while streaming.
	 */
	#busyStreamingBehavior(): "steer" | "followUp" {
		return this.ctx.settings.get("busyPromptMode") === "steer" ? "steer" : "followUp";
	}

	/**
	 * Generate the automatic session title from the first user message. Called
	 * from the editor submit and queue-shortcut paths (idle and streaming) and
	 * from interactive startup messages; it is a no-op once the session has a
	 * user message, a name, or a title request already in flight. The result is
	 * bound to the session that requested it: a completion that lands after the
	 * session was replaced (New Session, switch, resume) is discarded.
	 */
	maybeGenerateSessionTitle(text: string): void {
		if (this.ctx.sessionManager.getSessionName()) return;
		const sessionId = this.ctx.sessionManager.getSessionId();
		if (this.#autoTitleInFlightSessionId === sessionId) return;
		if ($pickenv("GJC_NO_TITLE", "PI_NO_TITLE")) return;
		if (this.ctx.session.messages.some((m: AgentMessage) => m.role === "user")) return;
		// Keep locally intercepted command arguments away from the title model.
		if (this.ctx.session.isLocallyHandledSlashCommand(text)) return;
		this.#autoTitleInFlightSessionId = sessionId;
		const activeCwd = this.ctx.sessionManager.getCwd();
		generateSessionTitle(
			text,
			this.ctx.session.modelRegistry,
			this.ctx.settings,
			this.ctx.session.credentialSessionId,
			this.ctx.session.model,
			provider => this.ctx.session.agent.metadataForProvider(provider),
			activeCwd,
		)
			.then(async title => {
				if (!title || this.ctx.sessionManager.getSessionId() !== sessionId) return;
				const applied = await this.ctx.session.setSessionName(title, "auto");
				if (applied) {
					setSessionTerminalTitle(this.ctx.sessionManager.getSessionName()!, this.ctx.sessionManager.getCwd());
					this.ctx.updateEditorBorderColor();
				}
			})
			.catch(() => {})
			.finally(() => {
				if (this.#autoTitleInFlightSessionId === sessionId) this.#autoTitleInFlightSessionId = undefined;
			});
	}

	/** Title text accepted into the compaction queue; skill commands replay through the skill path and are not titled. */
	#titleQueuedCompactionText(text: string): void {
		if (parseSkillInvocations(text, this.ctx.skillCommands ?? new Map()).length > 0) return;
		this.maybeGenerateSessionTitle(text);
	}

	/**
	 * Dispatch skill slash invocation(s) (`/skill:<name>`) through custom messages
	 * using the requested queue behavior. Returns true if the text contains a
	 * recognised canonical skill command or command chain and was dispatched. A
	 * failure to load a skill file is surfaced via `showError` but still returns
	 * true — the editor was already cleared on the success path, so falling
	 * through to plain-text handling at that point would double-submit. Returns
	 * false when the text has no registered canonical skill invocation, so the
	 * caller can fall through to plain-text handling (this branch
	 * leaves the editor state untouched). The idle path of `promptCustomMessage`
	 * ignores queue behavior.
	 */
	async #invokeSkillCommand(
		text: string,
		origin: { sessionId: string; branchGeneration: number },
		requestedBehavior: "steer" | "followUp",
		options: ComposerSubmissionOptions | undefined,
		pendingImages: InteractiveModeContext["pendingImages"],
		extensionResult: Extract<InputExtensionResult, { handled: false }>,
		draftText: string,
	): Promise<boolean> {
		const invocations = parseSkillInvocations(text, this.ctx.skillCommands ?? new Map());
		if (invocations.length === 0) return false;
		// The skill prompt is a custom message, so the pasted images behind `[image N]`
		// in the args must travel with it. They come from the snapshot `submitText` took
		// before its first await: clearing the editor makes onChange("") schedule a
		// microtask that empties `ctx.pendingImages`, so reading it here finds nothing.
		const imagesByInvocation = invocations.map(invocation => {
			const referenced = this.#referencedImagesForText(invocation.args, extensionResult.effectiveImages);
			return referenced.length > 0 ? referenced : undefined;
		});
		const ownsComposer = !options || this.#canModifyComposer(options);
		// Without composer options this is the queued follow-up shortcut, which awaits input
		// extensions first: the user may have typed or re-attached something newer meanwhile, so
		// it only clears a composer that still holds this submission's draft and attachments.
		const clearsComposer =
			ownsComposer && (options !== undefined || this.#composerStillHolds(draftText, pendingImages));
		if (ownsComposer) this.ctx.editor.addToHistory(text);
		if (clearsComposer) this.ctx.editor.setText("");
		let dispatched = 0;
		let streamingBehavior = requestedBehavior;
		let waiter: SkillSelectionWait | undefined;
		let forcing: typeof waiter;
		let remaining = draftText ?? text;
		const reserve = () => {
			if (waiter || !this.ctx.session.isModelSelectionPending) return;
			// Never offer an already dispatched prefix of a chain for resubmission.
			if (dispatched > 0) {
				remaining = invocations
					.slice(dispatched)
					.map(({ commandName, args }) => `/${commandName} ${args}`.trimEnd())
					.join("\n");
			}
			const images = this.#visiblePendingImagesForText(remaining, pendingImages) ?? [];
			waiter = this.ctx.session.beginSkillSelectionWait(remaining, streamingBehavior, images, () =>
				this.#refreshPendingSubmissions(),
			);
		};
		const revoked = () => {
			const outcome = waiter?.close();
			waiter = undefined;
			if (outcome === "cancelled") this.#handBackDraft(remaining, pendingImages, options, true);
			return outcome === "cancelled" || outcome === "withdrawn";
		};
		let accepted = false;
		const onPreflightAccepted = () => {
			accepted = true;
		};
		try {
			for (let index = 0; index < invocations.length; index += 1) {
				const invocation = invocations[index];
				if (!invocation) continue;
				reserve();
				const activationResult = await resolveSubskillActivationForSkillInvocation({
					cwd: this.ctx.sessionManager.getCwd(),
					sessionId: this.ctx.session.sessionId,
					skillName: invocation.skill.name,
					args: invocation.args,
					includeProject: !this.ctx.sessionManager.isFilesystemConfined(),
				});
				const built = await buildSkillPromptMessage(invocation.skill, activationResult.cleanedArgs, {
					subskillActivation: activationResult.activation,
					subskillActivationSet: activationResult.activeSubskillsToPersist,
					cwd: this.ctx.sessionManager.getCwd(),
					sessionId: this.ctx.session.sessionId,
					includeProject: !this.ctx.sessionManager.isFilesystemConfined(),
				});
				// Skills bypass prompt(). Fence before choosing idle vs streaming delivery
				// or registering a display twin, including for each skill in a chain.
				reserve();
				while (
					waiter &&
					!waiter.signal.aborted &&
					waiter.forcedRun === undefined &&
					this.ctx.session.isModelSelectionPending
				) {
					await waiter.wait();
				}
				forcing = waiter?.forcedRun !== undefined ? waiter : undefined;
				if (revoked()) return true;
				// Activation and prompt building await. New Session can finish meanwhile, and this
				// AgentSession accepts the dispatch afterwards, so images would reach the successor.
				if (this.ctx.sessionManager.getSessionId() !== origin.sessionId) return true;
				if (!this.#branchUnchanged(origin.branchGeneration)) {
					// The composer was cleared before the awaits, so hand the text back for resubmission.
					this.#refuseAfterBranchChange(draftText, pendingImages, options);
					return true;
				}
				const details = built.details;
				const displayText = `/${invocation.commandName}${activationResult.cleanedArgs ? ` ${activationResult.cleanedArgs}` : ""}`;
				// When the agent is streaming, register a compact slash-form text as
				// the pending-display twin BEFORE dispatching the CustomMessage. The
				// returned tag is embedded in details so AgentSession.#handleAgentEvent
				// can remove the matching display entry when the agent consumes this
				// message (mirrors the user-message dequeue path).
				const streaming = this.ctx.session.isStreaming;
				const queueSkill = streaming || this.ctx.session.hasPromptAdmission;
				if (queueSkill) {
					// Without a live run, steer falls back to follow-up. Keep the rest of
					// the chain there too: streaming may start between skills and steers drain first.
					if (!streaming && !forcing && invocations.length > 1) streamingBehavior = "followUp";
					const tag = this.ctx.session.enqueueCustomMessageDisplay(
						displayText,
						forcing ? "steer" : streamingBehavior,
					);
					details.__pendingDisplayTag = tag;
				}
				const isLast = index === invocations.length - 1;
				const images = imagesByInvocation[index];
				// Images follow the order the args reference them, which need not be slot order, so
				// each one is preceded by its `[image N]` label and the args keep their meaning.
				const content = images?.length
					? [
							{ type: "text" as const, text: built.message },
							...images.flatMap(({ number, image }) => [
								{ type: "text" as const, text: `[image ${number}]` },
								// A later hook must not mutate a draft restored on cancellation.
								{ ...image },
							]),
						]
					: built.message;
				// Dispatch the transformed command, but never attribute a rewrite to the user.
				const skillPrompt = createSkillPromptEnvelope(
					content,
					details,
					text === draftText && !extensionResult.imagesRewritten,
				);
				if (!queueSkill && !isLast) {
					await this.ctx.session.sendCustomMessage(skillPrompt);
					dispatched += 1;
					continue;
				}
				await this.ctx.session.promptCustomMessage(
					skillPrompt,
					forcing
						? {
								streamingBehavior: "steer",
								steerQueuePolicy: "sequential",
								expectedPromptHandle: forcing.forcedRun,
								onPreflightAccepted,
								skillWait: forcing,
							}
						: streamingBehavior === "followUp"
							? { streamingBehavior, followUpQueuePolicy: "sequential", onPreflightAccepted }
							: { streamingBehavior, steerQueuePolicy: "sequential", onPreflightAccepted },
				);
				forcing?.settle(true);
				forcing = undefined;
				dispatched += 1;
			}
			if (clearsComposer && this.ctx.pendingImages === pendingImages) this.ctx.pendingImages = [];
			if (this.ctx.session.isStreaming || this.ctx.session.hasPromptAdmission) {
				this.ctx.updatePendingMessagesDisplay();
				this.ctx.ui.requestRender();
			}
		} catch (err) {
			waiter?.settle(false);
			if (revoked()) return true;
			// Refused at prompt ingress or by session ownership before any skill message was sent, so nothing was recorded. Once one
			// went out the draft stays consumed: resending it would run that skill a second time.
			if (err instanceof Error && err.name === "PromptPreflightCancelledError") {
				if (
					!accepted &&
					dispatched === 0 &&
					ownsComposer &&
					this.ctx.sessionManager.getSessionId() === origin.sessionId &&
					this.#branchUnchanged(origin.branchGeneration)
				) {
					this.#restoreCancelledDraft(draftText, extensionResult);
				}
				return true;
			}
			if (!accepted && dispatched === 0 && isUnsentTurnRefusal(err))
				this.#handBackDraft(draftText, pendingImages, options);
			this.ctx.showError(`Failed to load skill: ${operatorErrorMessage(err, String(err))}`);
		} finally {
			forcing?.settle(false);
			if (dispatched > 0) (options?.editor ?? this.ctx.editor).consumeHistoryDraft?.(pendingImages);
		}
		return true;
	}

	/** Send editor text as a follow-up message (queued behind current stream). */
	async handleFollowUp(): Promise<void> {
		const draft = this.ctx.editor.getText().trim();
		if (!draft) return;
		// The draft stays in the editor here, so rejecting needs no restore. It must come
		// before the /btw and compaction routes, which queue text without its images.
		if (this.#rejectUnattachedImageReferences(draft)) return;
		// While /btw is open, plain text stays in the side chat. Slash-origin
		// input keeps normal dispatch so commands remain available.
		if (this.ctx.hasActiveBtw() && !draft.startsWith("/")) {
			if (this.#rejectImagesForBtw(draft, this.ctx.pendingImages)) return;
			if ((await this.ctx.handleBtwFollowUp(draft)) === "accepted") {
				this.ctx.editor.setText("");
			}
			return;
		}

		// Compaction first: while compacting, queue free text and `/skill:*`
		// commands in the compaction-local queue. `flushCompactionQueue`
		// replays skill entries through the custom-message skill path after
		// compaction finishes so they are not degraded into plain prompts.
		if (this.ctx.session.isCompacting && this.ctx.pendingImages.length > 0) {
			this.ctx.showStatus("Compaction in progress. Retry after it completes to send images.");
			return;
		}

		// Same input-extension pass Enter runs, so Alt+Enter cannot send an image an extension
		// would have replaced or refused, and a compaction-queued message is the transformed text.
		const pendingImages = this.ctx.pendingImages;
		// New Session aborts the run but not a pending input extension, and it reuses this
		// AgentSession, so bind the submission to the session it was made in.
		const submittedSessionId = this.ctx.sessionManager.getSessionId();
		const submittedBranch = this.#currentBranchGeneration();
		// A cancelled or superseded claim only waits for its extension to settle; it must not refuse a retry.
		if (this.#liveFollowUpClaim(submittedSessionId)) {
			this.ctx.showStatus("A queued follow-up is already being prepared.");
			return;
		}
		const claim = {
			draft,
			pendingImages,
			sessionId: submittedSessionId,
			branchGeneration: submittedBranch,
			cancelled: false,
		};
		this.#followUpClaims.set(submittedSessionId, claim);
		const interruptsBefore = this.#interruptCountFor(submittedSessionId);
		let extensionResult: InputExtensionResult | undefined;
		try {
			// A retry queued behind a cancelled call must not reach the extensions either.
			extensionResult = await this.#applyInputExtensionsInOrder(
				draft,
				pendingImages,
				() => !claim.cancelled && this.ctx.sessionManager.getSessionId() === submittedSessionId,
			);
		} finally {
			if (this.#followUpClaims.get(submittedSessionId) === claim) this.#followUpClaims.delete(submittedSessionId);
		}
		// The session changed during the wait. Sending now would deliver this session's text and
		// images into its successor, and the composer already belongs to the new session.
		if (this.ctx.sessionManager.getSessionId() !== submittedSessionId) return;
		// The extension pass never ran because the claim was cancelled while queued.
		if (!extensionResult && claim.cancelled) return;
		// Tree navigation or a context clear moved the conversation to another branch, before or
		// during the extension pass; the draft is still in the editor.
		if (!extensionResult || !this.#branchUnchanged(submittedBranch)) {
			this.#refuseAfterBranchChange(draft, pendingImages);
			return;
		}
		// Esc aborted the run while this follow-up was still outside the session queue, so
		// nothing could restore it. Keep the draft in the composer instead of starting a new run.
		if (this.#interruptCountFor(submittedSessionId) !== interruptsBefore) {
			this.ctx.showStatus("Follow-up cancelled by the interrupt. The draft is still in the editor.");
			return;
		}
		// The user cleared the composer on purpose while the extensions ran (double Esc or Ctrl+C).
		if (claim.cancelled) return;
		if (extensionResult.handled) {
			if (extensionResult.handledText) {
				this.ctx.addMessageToChat({
					role: "custom",
					customType: "extension-input-result",
					content: extensionResult.handledText,
					display: true,
					timestamp: Date.now(),
				});
				this.ctx.ui.requestRender();
			}
			this.ctx.editor.consumeHistoryDraft?.(pendingImages);
			this.#clearFollowUpComposer(draft, pendingImages);
			return;
		}
		const text = extensionResult.text;
		if (!text) return;
		const rewrittenSkillCandidate = text !== draft || extensionResult.imagesRewritten;
		if (this.#rejectUnattachedImageReferences(text, extensionResult.effectiveImages)) return;
		if (this.ctx.session.isCompacting) {
			// Compaction may have started during the extension await, after the pre-await image
			// check. The queue stores text only, so an image-bearing draft stays in the composer.
			if (
				extensionResult.inputImages?.length ||
				extensionResult.originalDraft?.images?.length ||
				extensionResult.effectiveImages.some(Boolean)
			) {
				this.ctx.showStatus("Compaction in progress. Retry after it completes to send images.");
				return;
			}
			// The extension await let the user keep typing; only an untouched composer is cleared.
			this.ctx.queueCompactionMessage(text, "followUp", {
				originalText: draft,
				ownsComposer: this.#composerStillHolds(draft, pendingImages),
				editor: this.ctx.editor,
				...(rewrittenSkillCandidate ? { inputRewritten: true } : {}),
			});
			this.#titleQueuedCompactionText(text);
			return;
		}
		const images = extensionResult.inputImages ? [...extensionResult.inputImages] : undefined;

		// Foreground bash/eval owns the process fence. Queue all prompt text,
		// including slash skill input, until the process settles instead of
		// expanding a skill and starting a competing model turn.
		if (this.ctx.session.isBashRunning || this.ctx.session.isEvalRunning) {
			// The queue turns this text into a plain user message, so a skill command would reach the
			// model as a literal slash command with its image and no skill prompt. Keep the draft.
			if ((images?.length ?? 0) > 0 && parseSkillInvocations(text, this.ctx.skillCommands ?? new Map()).length > 0) {
				this.ctx.showStatus(
					"A skill command with images cannot be queued while a shell or eval command is running. Retry after it finishes.",
				);
				return;
			}
			this.ctx.editor.addToHistory(text);
			this.#clearFollowUpComposer(draft, pendingImages);
			await this.#sendOrHandBack(draft, pendingImages, undefined, () =>
				this.ctx.withLocalSubmission(
					text,
					() =>
						this.ctx.session.followUp(text, images, {
							...(rewrittenSkillCandidate ? { inputRewritten: true, originalInputText: draft } : {}),
							followUpQueuePolicy: "sequential",
						}),
					{ imageCount: images?.length ?? 0 },
				),
			);
			this.maybeGenerateSessionTitle(text);
			this.ctx.updatePendingMessagesDisplay();
			this.ctx.ui.requestRender();
			return;
		}
		// Skill commands invoke through the custom-message path regardless of
		// which keybinding submitted them. Enter routes them as `steer`;
		// explicit queue shortcuts route them as `followUp`.
		if (
			await this.#invokeSkillCommand(
				text,
				{ sessionId: submittedSessionId, branchGeneration: submittedBranch },
				"followUp",
				undefined,
				pendingImages,
				extensionResult,
				draft,
			)
		) {
			return;
		}

		this.maybeGenerateSessionTitle(text);
		if (this.ctx.session.isStreaming || this.ctx.session.isModelSelectionPending) {
			this.ctx.editor.addToHistory(text);
			this.#clearFollowUpComposer(draft, pendingImages);
			await this.#sendOrHandBack(draft, pendingImages, undefined, () =>
				this.ctx.withLocalSubmission(
					text,
					() =>
						this.ctx.session.prompt(text, {
							...(rewrittenSkillCandidate ? { inputRewritten: true, originalInputText: draft } : {}),
							streamingBehavior: "followUp",
							images,
							followUpQueuePolicy: "sequential",
							onPendingSubmissionChange: () => this.#refreshPendingSubmissions(),
						}),
					{ imageCount: images?.length ?? 0 },
				),
			);
			this.ctx.updatePendingMessagesDisplay();
			this.ctx.ui.requestRender();
			return;
		}

		// The input hook can outlast the stream. Like Enter, opt into rejection if
		// Esc cancels the fresh prompt before admission, without rerunning the hook.
		// Another prompt may not be streaming yet: stay a follow-up, so this one queues behind it.
		this.ctx.editor.addToHistory(text);
		this.#clearFollowUpComposer(draft, pendingImages);
		let accepted = false;
		try {
			await this.ctx.withLocalSubmission(
				text,
				() =>
					this.ctx.session.prompt(text, {
						streamingBehavior: "followUp",
						images,
						followUpQueuePolicy: "sequential",
						...(rewrittenSkillCandidate ? { inputRewritten: true, originalInputText: draft } : {}),
						onPendingSubmissionChange: () => this.#refreshPendingSubmissions(),
						onPreflightAccepted: () => {
							accepted = true;
						},
					}),
				{ imageCount: images?.length ?? 0 },
			);
			this.#refreshPendingSubmissions();
		} catch (error) {
			if (!accepted && error instanceof Error && error.name === "PromptPreflightCancelledError") {
				if (
					this.ctx.sessionManager.getSessionId() === submittedSessionId &&
					this.#branchUnchanged(submittedBranch)
				) {
					this.#restoreCancelledDraft(draft, extensionResult);
				}
				return;
			}
			if (!accepted && isUnsentTurnRefusal(error)) this.#handBackDraft(draft, pendingImages);
			throw error;
		}
	}

	#restoreCancelledDraft(draft: string, result: Extract<InputExtensionResult, { handled: false }>): void {
		const { originalDraft, imageSlots, inputImages: images } = result;
		// Alt+Enter leaves the draft editable during the hook. A replacement may
		// still share the original slots, even after the attachment array changed.
		const current = this.ctx.editor.getText();
		const originals = originalDraft ? originalDraft.images : images;
		const missingImage = originals?.some((image, index) => {
			const slot = imageSlots?.[index] ?? index + 1;
			const live = this.ctx.pendingImages[slot - 1];
			return live?.data !== image.data || live?.mimeType !== image.mimeType;
		});
		if (missingImage) {
			restorePreflightDraft(this.ctx, { text: draft, images, originalDraft, imageSlots });
		} else if (current.trim() !== draft) {
			this.ctx.editor.setText([draft, current].filter(Boolean).join("\n\n"));
		}
		this.ctx.updateEditorBorderColor();
		this.ctx.ui.requestRender();
	}

	/** Send editor text explicitly as a queued next-turn message. */
	async handleQueueSubmit(): Promise<void> {
		return this.handleFollowUp();
	}

	restoreLatestQueuedMessageToEditor(): number {
		const compactionQueued = this.ctx.compactionQueuedMessages.pop();
		let images: readonly ImageContent[] | undefined;
		const queuedText =
			compactionQueued?.text ??
			this.ctx.session.popLastQueuedMessage(pendingImages => {
				images = pendingImages;
			});
		if (queuedText === undefined) {
			this.ctx.updatePendingMessagesDisplay();
			return 0;
		}

		this.ctx.locallySubmittedUserSignatures.delete(`${queuedText}\u00000`);
		const draft = compactionQueued?.originalText ?? queuedText;
		this.#restoreQueuedInput(draft, images);
		this.ctx.updatePendingMessagesDisplay();
		return 1;
	}

	restoreQueuedMessagesToEditor(options?: {
		abort?: boolean;
		preserveProcesses?: boolean;
		currentText?: string;
	}): number {
		this.ctx.locallySubmittedUserSignatures.clear();
		// Keep attachments keyed by queue position: two rows can have identical text.
		const attachments: Record<"steer" | "followUp", (readonly ImageContent[])[]> = { steer: [], followUp: [] };
		const { steering, followUp } = this.ctx.session.clearQueue((mode, index, images) => {
			attachments[mode][index] = images;
		});
		const compactionQueued = (this.ctx.compactionQueuedMessages ?? []).map(entry => entry.originalText ?? entry.text);
		this.ctx.compactionQueuedMessages = [];
		const allQueued = [...steering, ...followUp, ...compactionQueued];
		if (allQueued.length === 0) {
			this.ctx.updatePendingMessagesDisplay();
			if (options?.abort) {
				void this.#abortInteractive({ preserveProcesses: options.preserveProcesses });
			}
			return 0;
		}
		const currentText = options?.currentText ?? this.ctx.editor.getText();
		const hasPending = attachments.steer.length > 0 || attachments.followUp.length > 0;
		if (hasPending) {
			const reservedSlots = new Set(imageReferenceNumbers(currentText));
			let images = this.ctx.pendingImages;
			for (const [index, text] of allQueued.entries()) {
				const row =
					index < steering.length ? attachments.steer[index] : attachments.followUp[index - steering.length];
				// Reserve empty slots for missing references so they cannot bind to another row or draft.
				const slots = [...(row ?? [])];
				const count = new Set(imageReferenceNumbers(text)).size;
				if (count > slots.length) slots.length = count;
				if (!slots.length) continue;
				const merged = mergeSubmittedInput({ text, images: slots }, { text: "", images, reservedSlots });
				images = merged.images;
				allQueued[index] = merged.text;
			}
			this.ctx.pendingImages = images;
		}
		const queuedText = allQueued.join("\n\n");
		if (!hasPending) this.#invalidateImagesForRestoredText(queuedText);
		const combinedText = [queuedText, currentText].filter(t => t.trim()).join("\n\n");
		this.ctx.editor.setText(combinedText);
		this.ctx.updatePendingMessagesDisplay();
		if (options?.abort) {
			this.ctx.showStatus("Restored unsent queued messages to the editor");
			void this.#abortInteractive({ preserveProcesses: options.preserveProcesses });
		}
		return allQueued.length;
	}

	handleBackgroundCommand(): void {
		if (this.ctx.isBackgrounded) {
			this.ctx.showStatus("Background mode already enabled");
			return;
		}
		if (!this.ctx.session.isStreaming && this.ctx.session.queuedMessageCount === 0) {
			this.ctx.showWarning("Agent is idle; nothing to background");
			return;
		}
		if (this.ctx.hasActiveBtw()) {
			this.ctx.handleBtwEscape();
		}

		this.ctx.isBackgrounded = true;
		const backgroundUiContext = this.ctx.createBackgroundUiContext();

		// Background mode disables interactive UI so tools like ask fail fast.
		this.ctx.setToolUIContext(backgroundUiContext, false);
		this.ctx.initializeHookRunner(backgroundUiContext, false);

		if (this.ctx.loadingAnimation) {
			this.ctx.loadingAnimation.stop();
			this.ctx.loadingAnimation = undefined;
		}
		if (this.ctx.autoCompactionLoader) {
			this.ctx.autoCompactionLoader.stop();
			this.ctx.autoCompactionLoader = undefined;
		}
		if (this.ctx.retryLoader) {
			this.ctx.retryLoader.stop();
			this.ctx.retryLoader = undefined;
		}
		if (this.ctx.retryCountdownTimer) {
			clearInterval(this.ctx.retryCountdownTimer);
			this.ctx.retryCountdownTimer = undefined;
		}
		this.ctx.statusContainer.clear();
		this.ctx.statusLine.dispose();

		if (this.ctx.unsubscribe) {
			this.ctx.unsubscribe();
		}
		this.ctx.unsubscribe = this.ctx.session.subscribe(async (event: AgentSessionEvent) => {
			await this.ctx.handleBackgroundEvent(event);
		});

		// Backgrounding keeps the current process to preserve in-flight agent state.
		if (this.ctx.isInitialized) {
			this.ctx.ui.stop();
			this.ctx.isInitialized = false;
		}

		process.stdout.write("Background mode enabled. Run `bg` to continue in background.\n");

		if (process.platform === "win32" || !process.stdout.isTTY) {
			process.stdout.write("Backgrounding requires POSIX job control; continuing in foreground.\n");
			return;
		}

		process.kill(0, "SIGTSTP");
	}

	handleForegroundToolBackgroundFold(): boolean {
		if (!this.ctx.session.hasForegroundBashBackgroundRequestHandler?.()) {
			this.#lastBackgroundFoldKeyTime = 0;
			return false;
		}

		const now = Date.now();
		if (now - this.#lastBackgroundFoldKeyTime > BACKGROUND_FOLD_DOUBLE_PRESS_MS) {
			this.#lastBackgroundFoldKeyTime = now;
			const foldKeys = getKeybindings().getKeys("app.tool.backgroundFold");
			this.ctx.showStatus(
				`Press ${foldKeys.join(" / ")} again to fold supported foreground bash into a background job`,
			);
			return true;
		}
		this.#lastBackgroundFoldKeyTime = 0;

		try {
			const request = this.ctx.session.requestForegroundBashBackground?.() ?? Promise.resolve(false);
			void request
				.then(backgrounded => {
					if (backgrounded) {
						this.ctx.showStatus("Folding foreground bash into a quiet background job…");
						return;
					}
					this.ctx.showWarning(
						"No supported foreground tool can be folded. Use managed async bash/auto-background; raw Ctrl+Z/bg is not supported inside the TUI.",
					);
				})
				.catch(() => {
					this.ctx.showWarning(
						"No supported foreground tool can be folded. Use managed async bash/auto-background; raw Ctrl+Z/bg is not supported inside the TUI.",
					);
				});
		} catch {
			this.ctx.showWarning(
				"No supported foreground tool can be folded. Use managed async bash/auto-background; raw Ctrl+Z/bg is not supported inside the TUI.",
			);
		}
		return true;
	}

	handleTextPaste(text: string, context: PasteTextContext): boolean | Promise<boolean> {
		if (isItermPetDragPaste(text)) {
			this.ctx.showStatus("Ignored dragged Gajae Pet image.", { dim: true });
			return true;
		}
		if (this.ctx.isBashMode || this.ctx.isPythonMode) return false;
		// Cmd+V on an image-only clipboard arrives as an empty bracketed paste in some
		// terminals: read the image from the clipboard instead of inserting nothing.
		if (text.length === 0) return this.handleImagePaste(context);
		const parsedImages = parsePastedImagePaths(text, { cwd: this.ctx.sessionManager.getCwd() });
		if (parsedImages) {
			if (parsedImages.kind === "too-many") {
				this.ctx.showStatus(`Cannot attach more than ${parsedImages.maxCandidates} pasted images.`);
				return false;
			}
			return this.#attachPastedImagePaths(
				parsedImages.paths,
				parsedImages.requiresConfirmation ? "confirm" : "clipboard-temp",
				context,
			);
		}
		return this.#handlePastedMediaText(text, context);
	}

	#pastedMediaBlocked(): boolean {
		return (
			(isSettingsInitialized() && settings.get("images.blockImages") === true) ||
			this.ctx.settings?.get("images.blockImages") === true
		);
	}

	#canReadPastedAudio(): boolean {
		return this.ctx.session?.canReadAudio?.() === true;
	}

	#canReadPastedVideo(): boolean {
		return this.ctx.session?.canReadVideo?.() === true;
	}

	#canAttachPastedMediaPath(mediaPath: string): boolean {
		if (this.#pastedMediaBlocked()) return false;
		const kind = pastedMediaKind(mediaPath);
		if (kind === "audio") return this.#canReadPastedAudio();
		if (kind === "video") return this.#canReadPastedVideo();
		if (kind === "webm") return this.#canReadPastedAudio() || this.#canReadPastedVideo();
		return false;
	}

	#canAttachPastedMediaPaths(mediaPaths: readonly string[]): boolean {
		return mediaPaths.every(mediaPath => this.#canAttachPastedMediaPath(mediaPath));
	}

	#formatPastedMediaMention(mediaPath: string, cwd = this.ctx.sessionManager.getCwd()): string | undefined {
		if (!this.#canAttachPastedMediaPath(mediaPath)) return undefined;
		return formatPastedAudioMention(mediaPath, { cwd });
	}

	#formatPastedMediaMentions(
		mediaPaths: readonly string[],
		cwd = this.ctx.sessionManager.getCwd(),
	): string[] | undefined {
		const mentions: string[] = [];
		for (const mediaPath of mediaPaths) {
			const mention = this.#formatPastedMediaMention(mediaPath, cwd);
			if (!mention) return undefined;
			mentions.push(mention);
		}
		return mentions;
	}

	#showPastedMediaStatus(mediaPaths: readonly string[], count: number): void {
		const kind = pastedMediaLabel(mediaPaths);
		try {
			this.ctx.showStatus(
				count === 1
					? `Added ${kind} path: ${sanitizeText(path.basename(mediaPaths[0] ?? ""))}`
					: `Added ${count} ${kind} paths`,
				{ dim: true },
			);
		} catch (error) {
			logger.warn("Pasted media prepared but status rendering failed", { error: String(error) });
		}
		this.ctx.ui.requestRender();
	}

	#handlePastedMediaText(text: string, context: PasteTextContext): boolean | Promise<boolean> {
		const parsed = parsePastedAudioPaths(text, { cwd: this.ctx.sessionManager.getCwd() });
		return parsed ? this.#attachPastedMediaPaths(parsed.paths, context) : false;
	}

	async #attachPastedMediaPaths(mediaPaths: readonly string[], context: PasteTextContext): Promise<boolean> {
		const cwd = this.ctx.sessionManager.getCwd();
		const sessionId = this.ctx.sessionManager.getSessionId?.();
		const mentions = this.#formatPastedMediaMentions(mediaPaths, cwd);
		if (!mentions) return false;
		const editor = this.ctx.editor;
		const editorText = editor.getText();
		const signal = context.signal;
		const kind = pastedMediaLabel(mediaPaths);
		try {
			const action = `Attach ${kind}`;
			const notice =
				kind === "media"
					? "Media may send audio or video frames to the model."
					: "Only attach files you intend to send to the model.";
			const selection = await context.waitForChoice(() =>
				this.ctx.showHookSelector(
					`Attach ${mediaPaths.length} pasted ${kind} files?\n${notice}`,
					[action, "Paste paths literally"],
					{ signal, helpText: "Enter: choose · Esc: paste paths literally" },
				),
			);
			if (selection !== action) return false;
			signal.throwIfAborted();
			return context.commit(() => {
				if (
					this.ctx.editor !== editor ||
					editor.getText() !== editorText ||
					cwd !== this.ctx.sessionManager.getCwd() ||
					this.ctx.sessionManager.getSessionId?.() !== sessionId ||
					!this.#canAttachPastedMediaPaths(mediaPaths)
				)
					return false;
				this.ctx.editor.insertText(`${editorText ? " " : ""}${mentions.join(" ")} `);
				this.#showPastedMediaStatus(mediaPaths, mentions.length);
				return true;
			});
		} catch {
			if (signal.aborted) return false;
			this.ctx.showStatus(`Failed to attach pasted ${kind}`);
			return false;
		}
	}

	#insertFinderMediaPaths(mediaPaths: readonly string[]): boolean {
		const mentions = this.#formatPastedMediaMentions(mediaPaths);
		if (!mentions) {
			const literal = mediaPaths.join(" ");
			// A file name such as `clip @.env.mp4` would read another file on submission.
			if (extractFileMentions(literal).length > 0) {
				this.ctx.showStatus("Path not pasted: a file name contains an @ mention. Rename the file and try again.");
				return true;
			}
			this.ctx.editor.insertText(literal);
			this.ctx.ui.requestRender();
			return true;
		}
		this.ctx.editor.insertText(`${this.ctx.editor.getText() ? " " : ""}${mentions.join(" ")} `);
		this.#showPastedMediaStatus(mediaPaths, mentions.length);
		return true;
	}

	/**
	 * Return false on every failure so CustomEditor restores the exact paste.
	 *
	 * `clipboard-temp` attaches one terminal-written temp image without asking; `confirm` asks
	 * before reading any other pasted path; `user-selected` (files copied in Finder and pasted
	 * with the image-paste key) is already an explicit choice and attaches without asking.
	 */
	async #attachPastedImagePaths(
		imagePaths: readonly string[],
		access: "clipboard-temp" | "confirm" | "user-selected",
		context: PasteTextContext,
		finderMedia: readonly string[] = [],
	): Promise<boolean> {
		const mediaLabel = pastedMediaLabel(finderMedia) === "media" ? "Media" : "Audio";
		const finderMediaCwd = finderMedia.length ? this.ctx.sessionManager.getCwd() : undefined;
		const finderMediaEligible = finderMedia.map(file => this.#canAttachPastedMediaPath(file));
		const sessionId = this.ctx.sessionManager.getSessionId?.();
		const signal = context.signal;
		const editor = this.ctx.editor;
		const editorText = editor.getText();
		const pendingImages = this.ctx.pendingImages;
		const pendingImageCount = pendingImages.length;
		try {
			if (access === "confirm") {
				const selection = await context.waitForChoice(() =>
					this.ctx.showHookSelector(
						`Attach ${imagePaths.length} pasted images?\nOnly attach files you intend to send to the model.`,
						["Attach images", "Paste paths literally"],
						{ signal, helpText: "Enter: choose · Esc: paste paths literally" },
					),
				);
				signal.throwIfAborted();
				if (selection !== "Attach images") return false;
				if (this.ctx.sessionManager.getSessionId?.() !== sessionId) return false;
			}

			const loaded = await this.#loadPastedImageBatch({
				paths: imagePaths,
				autoResize: this.ctx.settings.get("images.autoResize"),
				sourcePolicy: access === "clipboard-temp" ? "automatic-temp" : "confirmed",
				signal,
			});
			signal.throwIfAborted();
			return context.commit(() => {
				if (
					this.ctx.editor !== editor ||
					editor.getText() !== editorText ||
					this.ctx.pendingImages !== pendingImages ||
					pendingImages.length !== pendingImageCount ||
					this.ctx.sessionManager.getSessionId?.() !== sessionId
				) {
					return false;
				}

				const firstImageNumber = pendingImages.length + 1;
				const references = loaded.sourcePaths.map((sourcePath, index) =>
					formatPastedImageReference(`[image ${firstImageNumber + index}]`, sourcePath),
				);
				// Commit both subsets together, rechecking the workspace and model after image decoding.
				let attachedMedia = 0;
				if (finderMediaCwd !== undefined && finderMediaCwd === this.ctx.sessionManager.getCwd()) {
					for (const [index, file] of finderMedia.entries()) {
						if (!finderMediaEligible[index]) continue;
						const mention = this.#formatPastedMediaMention(file, finderMediaCwd);
						if (!mention) continue;
						references.push(mention);
						attachedMedia++;
					}
				}
				try {
					editor.insertText(`${references.join(" ")} `);
					this.ctx.pendingImages = [...pendingImages, ...loaded.images];
				} catch (error) {
					try {
						editor.setText(editorText);
					} catch {
						// Preserve the original mutation error when rollback itself fails.
					} finally {
						this.ctx.pendingImages = pendingImages;
					}
					throw error;
				}

				try {
					const imageStatus =
						loaded.images.length === 1
							? `Attached image: ${path.basename(loaded.sourcePaths[0] ?? "")}`
							: `Attached ${loaded.images.length} images`;
					const omitted = finderMedia.length - attachedMedia;
					const mediaStatus = attachedMedia ? ` · Added ${mediaLabel.toLowerCase()} paths: ${attachedMedia}` : "";
					const warning = omitted ? ` · ${mediaLabel} not attached: ${omitted}` : "";
					this.ctx.showStatus(imageStatus + mediaStatus + warning, { dim: !omitted });
					this.ctx.ui.requestRender();
				} catch (error) {
					logger.warn("Pasted images attached but status rendering failed", { error: String(error) });
				}
				return true;
			});
		} catch (error) {
			if (signal.aborted) return false;
			const reason =
				error instanceof ImageInputTooLargeError || error instanceof PastedImageBatchError
					? error.message
					: imagePaths.length === 1
						? "Failed to attach pasted image"
						: "Failed to attach pasted images";
			this.ctx.showStatus(
				finderMedia.length ? `${reason} · ${mediaLabel} not attached: ${finderMedia.length}` : reason,
			);
			return false;
		}
	}

	#deleteImagePlaceholderBeforeCursor(): boolean {
		if (this.ctx.pendingImages.length === 0) return false;

		const { line, col } = this.ctx.editor.getCursor();
		const currentLine = this.ctx.editor.getLines()[line] ?? "";
		const range = locatePastedImageReferenceAroundCursor(currentLine, col);
		if (!range) return false;
		const placeholderNumberText = String(range.imageIndex);

		const imageIndex = Number.parseInt(placeholderNumberText, 10) - 1;
		if (imageIndex < 0 || imageIndex >= this.ctx.pendingImages.length) return false;

		const beforeText = this.ctx.editor.getText();
		const pendingImages = this.ctx.pendingImages;
		const deleted = this.ctx.editor.deleteTextRangeAroundCursor(range.startCol, range.endCol);
		if (deleted) {
			this.#imagePlaceholderDeletionUndo = {
				beforeText,
				afterText: this.ctx.editor.getText(),
				pendingImages,
			};
		}
		return deleted;
	}

	#restorePendingImagesAfterPlaceholderUndo(text: string): void {
		const deletion = this.#imagePlaceholderDeletionUndo;
		if (!deletion) return;

		if (text === deletion.beforeText) {
			if (this.ctx.pendingImages.length === 0) {
				this.ctx.pendingImages = deletion.pendingImages;
			}
			this.#imagePlaceholderDeletionUndo = undefined;
		} else if (text !== deletion.afterText) {
			this.#imagePlaceholderDeletionUndo = undefined;
		}
	}

	/**
	 * Clears the composer after a queued follow-up, but only what still belongs to it. An input
	 * extension can take a while, and the user may type a new draft or attach another image in
	 * the meantime; that newer state must survive.
	 */
	#clearFollowUpComposer(draft: string, pendingImages: InteractiveModeContext["pendingImages"]): void {
		if (!this.#composerStillHolds(draft, pendingImages)) return;
		this.ctx.editor.setText("");
		this.ctx.pendingImages = [];
	}

	/**
	 * The composer still holds exactly what was submitted: the same text and the same attachment
	 * array. Text alone is not enough, because the user can swap an image and retype the same
	 * placeholder while an extension is pending.
	 */
	#composerStillHolds(draft: string, pendingImages: InteractiveModeContext["pendingImages"]): boolean {
		return this.ctx.editor.getText().trim() === draft && this.ctx.pendingImages === pendingImages;
	}

	/**
	 * Tail of the input-extension calls still running, per session, so a session's submissions are
	 * preprocessed in order. Each tail belongs to the branch generation its submissions were made on.
	 */
	#extensionTails = new Map<string, { branchGeneration: number; done: Promise<void> }>();

	/**
	 * Enter and Alt+Enter share this queue. Without it a later submission whose extension call
	 * finishes first would reach the session before an earlier one still waiting on its own.
	 * Only the extension phase is serialized, and only within one session: a call left running by
	 * New Session must not hold up the successor, while returning to a session id (A to B to A) must
	 * still wait behind that session's earlier call. Dispatch is not held, so a long turn never blocks it.
	 *
	 * `isSessionReset` marks input Enter will dispatch as a session-reset built-in. It is not queued:
	 * nothing ahead of it is still deliverable once it takes effect, and an extension may use it to
	 * cancel its own pending call (the ooo bridge does), which would otherwise never return. The same
	 * text on a path that never dispatches the built-in (`/clear note`, Alt+Enter) queues as usual.
	 * If an extension rewrites the reset into input that is no longer one, that input takes its place
	 * behind the submissions that were ahead of it, so it cannot overtake them.
	 *
	 * Once the branch has moved, nothing in an older tail can still be delivered: queued work skips its
	 * extensions and a call already running is refused when it returns. A submission on the new branch
	 * therefore starts a fresh tail instead of waiting for a call the move discarded, which may never
	 * return.
	 */
	#applyInputExtensionsInOrder(
		text: string,
		pendingImages: InteractiveModeContext["pendingImages"],
		shouldRun: () => boolean = () => true,
		isSessionReset = false,
	): Promise<InputExtensionResult | undefined> {
		const sessionId = this.ctx.sessionManager.getSessionId();
		const branchGeneration = this.#currentBranchGeneration();
		const tail = this.#extensionTails.get(sessionId);
		const previous = tail?.branchGeneration === branchGeneration ? tail.done : undefined;
		let run: Promise<InputExtensionResult | undefined>;
		if (isSessionReset) {
			run = this.#applyInputExtensions(text, pendingImages).then(async result => {
				if (previous && !result.handled && !isSessionResetSlashCommand(result.text)) await previous;
				return result;
			});
		} else {
			// Work queued behind an earlier call re-checks its own validity when its turn comes, because
			// extension handlers have side effects of their own even when the prompt is discarded after.
			// A context clear keeps the session id, so the branch the submission was made on is checked too.
			const execute = () =>
				shouldRun() && this.#branchUnchanged(branchGeneration)
					? this.#applyInputExtensions(text, pendingImages)
					: undefined;
			// With nothing ahead it starts now, not on a later tick, so the call begins in the
			// session and state it was submitted in.
			run = previous ? previous.then(execute) : Promise.resolve(execute());
		}
		// A later submission waits for this one and for everything that was ahead of it.
		const done = Promise.allSettled([previous, run]).then(() => undefined);
		const entry = { branchGeneration, done };
		this.#extensionTails.set(sessionId, entry);
		void done.then(() => {
			if (this.#extensionTails.get(sessionId) === entry) this.#extensionTails.delete(sessionId);
		});
		return run;
	}

	/**
	 * Runs input extensions over a submission and resolves what `[image N]` points at afterwards.
	 * Shared by Enter and the queued follow-up shortcut so both honor the same transformations.
	 * Returns undefined when an extension handled the input; the caller must stop.
	 */
	async #applyInputExtensions(
		text: string,
		pendingImages: InteractiveModeContext["pendingImages"],
	): Promise<InputExtensionResult> {
		const runner = this.ctx.session.extensionRunner;
		const referenced = this.#referencedImagesForText(text, pendingImages);
		const imageSlots = referenced.length ? referenced.map(({ number }) => number) : undefined;
		let inputImages = referenced.length ? referenced.map(({ image }) => image) : undefined;
		// Only the images the submitted text selected qualify, so an extension that rewrites the
		// text cannot pull in another pending attachment.
		let effectiveImages = this.#selectedImagesByNumber(text, pendingImages);
		let resultText = text;
		let originalDraft: SubmittedUserInput["originalDraft"];
		let imagesRewritten = false;
		if (runner?.hasHandlers("input")) {
			originalDraft = { text, images: inputImages };
			// Isolate mutable hook objects without copying their immutable data strings.
			const imagesBefore = inputImages;
			inputImages = inputImages?.map(image => ({ ...image }));
			const result = await runner.emitInput(text, inputImages, "interactive");
			if (result?.handled) {
				return { handled: true, handledText: result.text === undefined ? "" : sanitizeText(result.text).trim() };
			}
			if (result?.text !== undefined) resultText = result.text.trim();
			if (result?.images !== undefined) inputImages = result.images;
			imagesRewritten = !sameInputImages(imagesBefore, inputImages);
			if (inputImages !== undefined && imagesRewritten) {
				effectiveImages = this.#alignReplacedImages(text, pendingImages, inputImages);
			}
		}
		return {
			handled: false,
			text: resultText,
			inputImages,
			effectiveImages,
			imageSlots,
			originalDraft,
			imagesRewritten,
		};
	}

	#nextImagePlaceholder(): string {
		return `[image ${this.ctx.pendingImages.length}]`;
	}

	/**
	 * A restored queued message keeps its `[image N]` text but not the pasted image.
	 * Warns and returns true so the caller sends nothing. The editor empties its buffer
	 * before `onSubmit`, so a submission that still owns the composer puts its text back,
	 * unless the user already typed something new while the submission was pending.
	 */
	/** The session's branch generation when a submission was made, so a later branch change is detectable. */
	#currentBranchGeneration(): number {
		return this.ctx.sessionManager.getBranchGeneration();
	}

	/**
	 * The submission would still land on the branch it was made on. The leaf legitimately moves
	 * forward while the agent keeps writing, and appends leave the generation alone; tree navigation
	 * and a context clear move it, whoever runs them (this controller, an SDK or remote client). A
	 * submission taken at the root position (null leaf) needs no special case: the new root appended
	 * there keeps the generation, while navigating elsewhere or clearing the context moves it.
	 */
	#branchUnchanged(submittedGeneration: number): boolean {
		return this.#currentBranchGeneration() === submittedGeneration;
	}

	/** Tree navigation moved the conversation to another branch while the submission was prepared. */
	#refuseAfterBranchChange(
		text: string,
		pendingImages: InteractiveModeContext["pendingImages"],
		composer?: ComposerSubmissionOptions,
	): void {
		this.#handBackDraft(text, pendingImages, composer);
		this.ctx.showWarning("The conversation branch changed while the message was being prepared. Send it again.");
	}

	/**
	 * The submission cleared the composer before it was sent, and emptying the editor also dropped
	 * its attachments. Only preflight cancellation merges both into a newer draft.
	 */
	#handBackDraft(
		text: string,
		pendingImages: InteractiveModeContext["pendingImages"],
		composer?: ComposerSubmissionOptions,
		preserveAlongsideNewerDraft = false,
	): boolean {
		const available = !composer || this.#canModifyComposer(composer);
		const imagesFree = this.ctx.pendingImages.length === 0 || this.ctx.pendingImages === pendingImages;
		if (available && imagesFree && this.ctx.editor.getText().trim().length === 0) {
			if (pendingImages.length > 0) this.ctx.pendingImages = pendingImages;
			this.ctx.editor.setText(text);
			return true;
		}
		if (!preserveAlongsideNewerDraft) return false;
		// Composer slots are numbered; the merge expects packed reference order.
		const images = this.#visiblePendingImagesForText(text, pendingImages) ?? pendingImages;
		this.#restoreQueuedInput(text, images);
		return true;
	}

	#refreshPendingSubmissions(): void {
		this.ctx.updatePendingMessagesDisplay();
		this.ctx.ui.requestRender();
	}

	/**
	 * Sends a submission whose composer is already cleared. A refusal at prompt ingress (the session
	 * is in a transition, or its admission is busy) or by session ownership (another process holds
	 * the session) records nothing, so the draft and its attachments go back to the composer before
	 * the error is reported.
	 */
	async #sendOrHandBack(
		draft: string,
		pendingImages: InteractiveModeContext["pendingImages"],
		composer: ComposerSubmissionOptions | undefined,
		send: () => Promise<unknown>,
	): Promise<void> {
		try {
			await send();
		} catch (error) {
			if (isUnsentTurnRefusal(error)) {
				this.#handBackDraft(draft, pendingImages, composer, error instanceof PromptPreflightCancelledError);
			}
			throw error;
		}
		(composer?.editor ?? this.ctx.editor).consumeHistoryDraft?.(pendingImages);
	}

	/**
	 * Shell and eval input is handled locally and never carries images. Skill dispatch runs before
	 * the shell and eval handlers and recognizes an inline `/skill:` token after the prefix, so such
	 * input is model-bound and gets the same placeholder checks as any other prompt.
	 */
	#isLocalCommandInput(text: string, bashMode: boolean): boolean {
		if (!bashMode && !text.startsWith("!") && !text.startsWith("$")) return false;
		return parseSkillInvocations(text, this.ctx.skillCommands ?? new Map()).length === 0;
	}

	#rejectUnattachedImageReferences(
		text: string,
		pendingImages: InteractiveModeContext["pendingImages"] = this.ctx.pendingImages,
		composer?: ComposerSubmissionOptions,
	): boolean {
		const missing = imageReferenceNumbers(text).find(number => pendingImages[number - 1] === undefined);
		if (missing === undefined) return false;
		if (composer && this.#canModifyComposer(composer) && this.ctx.editor.getText().trim().length === 0) {
			this.ctx.editor.setText(text);
		}
		this.ctx.showWarning(
			`[image ${missing}] has no attached image. Paste the image again or remove the placeholder.`,
		);
		return true;
	}

	/**
	 * The side chat takes text only. A draft that names an attached image would reach it as a
	 * bare placeholder, so keep the draft and say why instead of reporting it as sent.
	 */
	#rejectImagesForBtw(
		text: string,
		pendingImages: InteractiveModeContext["pendingImages"],
		composer?: ComposerSubmissionOptions,
	): boolean {
		if (this.#visiblePendingImagesForText(text, pendingImages) === undefined) return false;
		if (composer && this.#canModifyComposer(composer) && this.ctx.editor.getText().trim().length === 0) {
			this.ctx.editor.setText(text);
		}
		this.ctx.showWarning("The /btw side chat takes text only. Close it or remove the [image N] reference.");
		return true;
	}

	/**
	 * An input extension returns replacement images as a flat list, in the order the
	 * submitted text references them. Re-key that list by placeholder number so each
	 * `[image N]` resolves to its replacement. Images the text never referenced are not
	 * carried over, so an unredacted original cannot leak in through a rewritten prompt.
	 */
	#alignReplacedImages(
		submittedText: string,
		pendingImages: InteractiveModeContext["pendingImages"],
		replacements: InteractiveModeContext["pendingImages"],
	): InteractiveModeContext["pendingImages"] {
		const aligned: InteractiveModeContext["pendingImages"] = [];
		let next = 0;
		for (const number of imageReferenceNumbers(submittedText)) {
			const index = number - 1;
			if (index < 0 || index >= pendingImages.length || aligned[index] !== undefined) continue;
			const replacement = replacements[next];
			next += 1;
			if (replacement) aligned[index] = replacement;
		}
		return aligned;
	}

	/** The attached images `text` names, kept at their `[image N]` slot so later lookups by number still work. */
	#selectedImagesByNumber(
		text: string,
		pendingImages: InteractiveModeContext["pendingImages"],
	): InteractiveModeContext["pendingImages"] {
		const selected: InteractiveModeContext["pendingImages"] = [];
		for (const number of imageReferenceNumbers(text)) {
			const image = pendingImages[number - 1];
			if (image) selected[number - 1] = image;
		}
		return selected;
	}

	/** The attached images `text` names, in reference order, each with the `[image N]` number it was named by. */
	#referencedImagesForText(
		text: string,
		pendingImages: InteractiveModeContext["pendingImages"] = this.ctx.pendingImages,
	): { number: number; image: InteractiveModeContext["pendingImages"][number] }[] {
		const referenced: { number: number; image: InteractiveModeContext["pendingImages"][number] }[] = [];
		const seenImageIndexes = new Set<number>();
		for (const placeholderNumber of imageReferenceNumbers(text)) {
			const imageIndex = placeholderNumber - 1;
			if (imageIndex < 0 || imageIndex >= pendingImages.length || seenImageIndexes.has(imageIndex)) {
				continue;
			}
			const image = pendingImages[imageIndex];
			if (!image) continue;
			referenced.push({ number: placeholderNumber, image });
			seenImageIndexes.add(imageIndex);
		}
		return referenced;
	}

	#visiblePendingImagesForText(
		text: string,
		pendingImages: InteractiveModeContext["pendingImages"] = this.ctx.pendingImages,
	): InteractiveModeContext["pendingImages"] | undefined {
		const images = this.#referencedImagesForText(text, pendingImages).map(({ image }) => image);
		return images.length > 0 ? images : undefined;
	}

	#canModifyComposer(options: ComposerSubmissionOptions): boolean {
		return canApplyComposerSubmission(options, this.ctx.editor);
	}

	#clearPendingImagesIfOwnedBy(
		pendingImages: InteractiveModeContext["pendingImages"],
		options: ComposerSubmissionOptions,
	): void {
		if (this.#canModifyComposer(options) && this.ctx.pendingImages === pendingImages) {
			this.ctx.pendingImages = [];
		}
	}

	#clearPendingImagesIfPlaceholdersRemoved(text: string): void {
		if (this.ctx.pendingImages.length === 0 || imageReferenceNumbers(text).length > 0) {
			return;
		}
		// Editor clears its internal buffer before invoking onSubmit and emits
		// onChange("") afterward; defer the empty-buffer clear for that callback.
		if (text.length === 0) {
			const pendingImages = this.ctx.pendingImages;
			const pendingImageCount = pendingImages.length;
			queueMicrotask(() => {
				if (
					this.ctx.pendingImages === pendingImages &&
					pendingImages.length === pendingImageCount &&
					this.ctx.editor.getText().length === 0
				) {
					this.ctx.pendingImages = [];
				}
			});
			return;
		}
		this.ctx.pendingImages = [];
	}

	/**
	 * Ctrl+V / Cmd+V smart paste. Order matters: macOS pasteboard file URLs first (a Finder-copied
	 * image also carries a generic file-icon bitmap; audio and video files become @mentions or literal paths),
	 * then the bitmap, then clipboard text, inserted verbatim.
	 */
	async handleImagePaste(context: PasteTextContext = this.#unguardedPasteContext()): Promise<boolean> {
		try {
			const editor = this.ctx.editor;
			const cwd = this.ctx.sessionManager.getCwd();
			const sessionId = this.ctx.sessionManager.getSessionId?.();
			const current = () =>
				!context.signal.aborted &&
				this.ctx.editor === editor &&
				this.ctx.sessionManager.getCwd() === cwd &&
				this.ctx.sessionManager.getSessionId?.() === sessionId;
			const fileUrls = await this.#clipboard.readMacFileUrls();
			if (!current()) return false;
			const filePaths = imageFilePathsFromList(fileUrls);
			const mediaFilePaths = audioFilePathsFromList(fileUrls);
			if (filePaths.length > 0)
				return await this.#attachPastedImagePaths(filePaths, "user-selected", context, mediaFilePaths);
			if (mediaFilePaths.length > 0) return this.#insertFinderMediaPaths(mediaFilePaths);

			// Start the text bridge alongside the image bridge: either can shell out, so serial awaits
			// would stall an empty clipboard by their sum. Settle-mark it so an image-read throw that
			// skips the text await can never become an unhandled rejection.
			const textPromise = this.#clipboard.readText();
			textPromise.then(
				() => {},
				() => {},
			);
			const image = await this.#clipboard.readImage();
			if (!current()) return false;
			if (image) return await this.#attachClipboardImage(image, current);

			const text = await textPromise;
			if (!current()) return false;
			if (!text) {
				this.ctx.showStatus("Clipboard is empty");
				return false;
			}
			if (await this.#handlePastedMediaText(text, context)) {
				return true;
			}
			if (!current()) return false;
			editor.insertText(text);
			this.ctx.ui.requestRender();
			return true;
		} catch {
			this.ctx.showStatus("Failed to read clipboard");
			return false;
		}
	}

	/** Paste context for keybinding-driven pastes, which have no editor transaction to abort or commit. */
	#unguardedPasteContext(): PasteTextContext {
		return { signal: new AbortController().signal, waitForChoice: choose => choose(), commit: commit => commit() };
	}

	async #attachClipboardImage(image: ClipboardImage, current: () => boolean): Promise<boolean> {
		let imageData = await ensureSupportedImageInput({
			type: "image",
			data: image.data.toBase64(),
			mimeType: image.mimeType,
		});
		if (!imageData) {
			this.ctx.showStatus(`Unsupported clipboard image format: ${image.mimeType}`);
			return false;
		}
		if (this.ctx.settings.get("images.autoResize")) {
			try {
				const resized = await resizeImage({
					type: "image",
					data: imageData.data,
					mimeType: imageData.mimeType,
				});
				imageData = { type: "image", data: resized.data, mimeType: resized.mimeType };
			} catch {
				// Keep the normalized image when resize fails.
			}
		}

		if (!current()) return false;
		this.ctx.pendingImages = [
			...this.ctx.pendingImages,
			{
				type: "image",
				data: imageData.data,
				mimeType: imageData.mimeType,
			},
		];
		this.ctx.editor.insertText(`${this.#nextImagePlaceholder()} `);
		this.ctx.ui.requestRender();
		return true;
	}

	/**
	 * Explicit "Paste text from configured clipboard" action (P3-b v1). Only
	 * meaningful when `clipboard.transport` is `ssh` — reads via `pbpaste` on
	 * the configured host and inserts the result at the cursor. No default
	 * key (command palette only), so it never collides with the platform
	 * image-paste binding. Explicit ssh failures are surfaced verbatim and
	 * never fall back to native/OSC52 or leave stale text inserted.
	 */
	async handlePasteText(): Promise<boolean> {
		try {
			const text = await pasteFromClipboard();
			if (text === null) {
				this.ctx.showStatus(
					"Paste text from clipboard requires --clipboard-transport ssh (or clipboard.transport: ssh in config).",
				);
				return false;
			}
			this.ctx.editor.insertText(text);
			this.ctx.ui.requestRender();
			return true;
		} catch (error) {
			this.ctx.showError(
				`Failed to paste from clipboard: ${error instanceof Error ? error.message : String(error)}`,
			);
			return false;
		}
	}

	createAutocompleteProvider(commands: SlashCommand[], basePath: string): AutocompleteProvider {
		this.#slashCommands = commands;
		return createPromptActionAutocompleteProvider({
			commands,
			basePath,
			keybindings: this.ctx.keybindings,
			copyCurrentLine: () => this.handleCopyCurrentLine(),
			copyPrompt: () => this.handleCopyPrompt(),
			pasteImage: () => void this.handleImagePaste(),
			pasteText: () => void this.handlePasteText(),
			newSession: () => void this.ctx.handleClearCommand(),
			showHelp: () => this.ctx.handleHelpCommand(),
			scrollTmuxToPreviousUserInput: () => this.scrollTmuxToPreviousUserInput(),
			undo: prefix => this.ctx.editor.undoPastTransientText(prefix),
			moveCursorToMessageEnd: () => this.ctx.editor.moveToMessageEnd(),
			moveCursorToMessageStart: () => this.ctx.editor.moveToMessageStart(),
			moveCursorToLineStart: () => this.ctx.editor.moveToLineStart(),
			moveCursorToLineEnd: () => this.ctx.editor.moveToLineEnd(),
			getPromptSuggestion: () => this.ctx.promptSuggestion?.visible ?? null,
		});
	}

	/** Copy the current editor line to the system clipboard. */
	handleCopyCurrentLine(): void {
		const { line } = this.ctx.editor.getCursor();
		const text = this.ctx.editor.getLines()[line] || "";
		if (!text) {
			this.ctx.showStatus("Nothing to copy");
			return;
		}
		copyToClipboard(text).then(
			() => {
				const sanitized = sanitizeText(text);
				const preview = sanitized.length > 30 ? `${sanitized.slice(0, 30)}...` : sanitized;
				this.ctx.showStatus(`Copied line: ${preview}`);
			},
			() => this.ctx.showWarning("Failed to copy to clipboard"),
		);
	}

	/** Copy current prompt text to system clipboard. */
	handleCopyPrompt(): void {
		const text = this.ctx.editor.getText();
		if (!text) {
			this.ctx.showStatus("Nothing to copy");
			return;
		}
		copyToClipboard(text).then(
			() => {
				const sanitized = sanitizeText(text);
				const preview = sanitized.length > 30 ? `${sanitized.slice(0, 30)}...` : sanitized;
				this.ctx.showStatus(`Copied: ${preview}`);
			},
			() => this.ctx.showWarning("Failed to copy to clipboard"),
		);
	}

	async #dispatchPaletteSlashCommand(name: string, restoreComposer: () => void): Promise<void> {
		if (this.#paletteCommandInFlight) {
			this.ctx.showStatus("A palette command is still running.");
			return;
		}

		if (name === "hub" || name === "jobs" || name === "monitors") {
			restoreComposer();
			this.ctx.showSessionObserver(name === "hub" ? "Sessions" : "Jobs");
			return;
		}
		if (this.ctx.editor.getText() || this.ctx.pendingImages.length > 0) {
			this.ctx.showStatus("Send or clear the draft before running a palette command.");
			return;
		}

		restoreComposer();
		this.#paletteCommandInFlight = true;
		try {
			await this.submitText(`/${name}`, { ownsComposer: false, editor: this.ctx.editor });
		} finally {
			this.#paletteCommandInFlight = false;
		}
	}

	openCommandPalette(): void {
		if (this.ctx.isTranscriptViewerOpen?.()) return;
		if (this.#paletteCommandInFlight) {
			this.ctx.showStatus("A palette command is still running.");
			return;
		}

		const actions = [...this.#commandPaletteActions.entries()]
			.filter(([id]) => !this.#availabilityGatedPaletteActions.has(id) || this.actionRegistry.isAvailable(id))
			.map(([id, action]) =>
				this.#availabilityGatedPaletteActions.has(id)
					? {
							...action,
							handler: async () => {
								await this.actionRegistry.executeFresh(id);
							},
						}
					: action,
			);
		const slashCommands = [...(this.ctx.getSlashCommands?.() ?? this.#slashCommands)];
		if (!this.ctx.showCommandPalette) {
			let overlayHandle: ReturnType<typeof this.ctx.ui.showOverlay> | undefined;
			const close = () => {
				overlayHandle?.hide();
				this.ctx.ui.setFocus(this.ctx.editor);
				this.ctx.ui.requestRender(true);
			};
			const entries: CommandPaletteEntry[] = [
				...this.actionRegistry
					.all()
					.filter(action => this.actionRegistry.isAvailable(action.id))
					.map(action => ({
						id: `action:${action.id}`,
						label: action.title,
						description: action.category,
						keybinding: action.bindingId
							? this.ctx.keybindings.getKeys(action.bindingId).join(", ") || undefined
							: undefined,
						handler: () => this.actionRegistry.executeFresh(action.id),
					})),
				...slashCommands.map(command => ({
					id: `slash:/${command.name}`,
					label: `/${command.name}`,
					description: command.description,
				})),
			];
			const palette = new CommandPalette(
				entries,
				entry => {
					if (entry.handler) {
						close();
						void entry.handler();
					} else {
						const command = entry.id.slice("slash:/".length);
						// Nothing awaits the overlay's selection: report a refusal as a typed submission's.
						void this.#dispatchPaletteSlashCommand(command, close).catch(error =>
							this.#reportSubmissionError(error),
						);
					}
				},
				close,
			);
			overlayHandle = this.ctx.ui.showOverlay(palette, {
				anchor: "bottom-center",
				width: "100%",
				maxHeight: "100%",
				margin: 0,
			});
			this.ctx.ui.setFocus(palette);
			this.ctx.ui.requestRender();
			return;
		}
		this.ctx.showCommandPalette(slashCommands, actions, name =>
			this.#dispatchPaletteSlashCommand(name, () => {
				this.ctx.ui.setFocus?.(this.ctx.editor);
				this.ctx.ui.requestRender(true);
			}),
		);
	}

	async cycleThinkingLevel(): Promise<void> {
		const newLevel = await this.ctx.session.cycleThinkingLevel();
		if (newLevel === undefined) {
			this.ctx.showStatus("Current model does not support thinking");
		} else {
			this.ctx.statusLine.invalidate();
			this.ctx.updateEditorBorderColor();
		}
	}

	async cycleRoleModel(options?: { temporary?: boolean }): Promise<void> {
		try {
			const cycleOrder = settings.get("cycleOrder");
			const result = await this.ctx.session.cycleRoleModels(cycleOrder, options);
			if (!result) {
				this.ctx.showStatus("Only one role model available");
				return;
			}

			this.ctx.statusLine.invalidate();
			this.ctx.updateEditorBorderColor();
			const roleLabel = result.role === "default" ? "default" : result.role;
			const roleLabelStyled = theme.bold(theme.fg("accent", roleLabel));
			const thinkingStr =
				result.model.thinking && result.thinkingLevel !== ThinkingLevel.Off
					? ` (thinking: ${result.thinkingLevel})`
					: "";
			const tempLabel = options?.temporary ? " (temporary)" : "";
			const cycleSeparator = theme.fg("dim", " > ");
			const cycleLabel = cycleOrder
				.map(role => {
					if (role === result.role) {
						return theme.bold(theme.fg("accent", role));
					}
					return theme.fg("muted", role);
				})
				.join(cycleSeparator);
			const orderLabel = ` (cycle: ${cycleLabel})`;
			this.ctx.showStatus(
				`Switched to ${roleLabelStyled}: ${result.model.name || result.model.id}${thinkingStr}${tempLabel}${orderLabel}`,
				{ dim: false },
			);
		} catch (error) {
			this.ctx.showError(operatorErrorMessage(error, String(error)));
		}
	}

	toggleToolOutputExpansion(): void {
		this.setToolsExpanded(!this.ctx.toolOutputExpanded);
	}

	scrollTmuxToPreviousUserInput(): void {
		const result = scrollTmuxPaneToPreviousUserInput();
		if (result.ok) return;

		if (result.reason === "not_inside_tmux") {
			this.ctx.showWarning("Previous-input scroll works only inside tmux.");
			return;
		}

		const detail = result.error ? `: ${result.error}` : ".";
		this.ctx.showWarning(`Failed to scroll tmux to previous user input${detail}`);
	}

	setToolsExpanded(expanded: boolean): void {
		this.ctx.toolOutputExpanded = expanded;
		for (const child of this.ctx.chatContainer.children) {
			if (isExpandable(child)) {
				// Callable guard: setManuallyExpanded is optional on the exported
				// contract, and hostile/legacy children may expose it as a
				// non-function property or an unstable getter. Read once, then
				// invoke only a real function; everything else falls back to the
				// automatic path.
				const setManuallyExpanded = child.setManuallyExpanded;
				if (typeof setManuallyExpanded === "function") {
					setManuallyExpanded.call(child, expanded);
				} else {
					child.setExpanded(expanded);
				}
			}
		}
		this.ctx.ui.requestRender(false, "tools.expansion");
	}

	toggleThinkingBlockVisibility(): void {
		if (!settings.canWriteDurableConfig()) {
			this.ctx.showError(
				"Cannot change settings while config.yml has invalid YAML syntax. Repair config.yml and reload settings.",
			);
			return;
		}
		const hideThinkingBlock = !this.ctx.hideThinkingBlock;
		try {
			settings.set("hideThinkingBlock", hideThinkingBlock);
		} catch (error) {
			if (!settings.canWriteDurableConfig()) {
				this.ctx.showError(operatorErrorMessage(error, String(error)));
				return;
			}
			throw error;
		}
		this.ctx.hideThinkingBlock = hideThinkingBlock;
		this.ctx.session.setThinkingVisibility(hideThinkingBlock ? "hidden" : "visible");

		// Rebuild chat from session messages
		// Detach the live streaming component before the disposing clear() so the
		// component we re-add below is not torn down (detach != dispose).
		if (this.ctx.streamingComponent) {
			this.ctx.chatContainer.detachChild(this.ctx.streamingComponent);
		}
		this.ctx.rebuildChatFromMessages("reconcile-same-transcript");

		// If streaming, re-add the streaming component with updated visibility and re-render
		if (this.ctx.streamingComponent && this.ctx.streamingMessage) {
			this.ctx.streamingComponent.setHideThinkingBlock(this.ctx.hideThinkingBlock);
			this.ctx.streamingComponent.updateContent(this.ctx.streamingMessage, { streaming: true });
			this.ctx.chatContainer.addChild(this.ctx.streamingComponent);
		}

		this.ctx.showStatus(`Thinking blocks: ${this.ctx.hideThinkingBlock ? "hidden" : "visible"}`);
	}

	async openExternalEditor(): Promise<void> {
		const editorCmd = getEditorCommand();
		if (!editorCmd) {
			this.ctx.showWarning("No editor configured. Set $VISUAL or $EDITOR environment variable.");
			return;
		}

		await withExternalEditor(
			this.ctx.ui,
			async stdio => {
				const { editor } = this.ctx;
				const currentText = editor.getExpandedText?.() ?? editor.getText();
				const result = await openInEditor(editorCmd, currentText, { extension: ".gjc.md", stdio });
				if (result !== null) editor.setText(result);
			},
			{
				useTty: true,
				onError: error =>
					this.ctx.showWarning(
						`External editor failed: ${error instanceof Error ? error.message : String(error)}`,
					),
			},
		);
	}

	registerExtensionShortcuts(): void {
		const runner = this.ctx.session.extensionRunner;
		if (!runner) return;

		const shortcuts = runner.getShortcuts();
		for (const [keyId, shortcut] of shortcuts) {
			this.ctx.editor.setCustomKeyHandler(keyId, () => {
				const ctx = runner.createCommandContext();
				try {
					shortcut.handler(ctx);
				} catch (err) {
					runner.emitError({
						extensionPath: shortcut.extensionPath,
						event: "shortcut",
						error: err instanceof Error ? err.message : String(err),
						stack: err instanceof Error ? err.stack : undefined,
					});
				}
			});
		}
	}
}
