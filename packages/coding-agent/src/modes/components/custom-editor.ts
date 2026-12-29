import {
	canonicalizeKeyId,
	Editor,
	type EditorTopBorder,
	type KeyId,
	matchesKey,
	parseKittySequence,
	resolveKeyMatchCandidates,
} from "@gajae-code/tui";
import { BracketedPasteHandler } from "@gajae-code/tui/bracketed-paste";
import { type AppKeybinding, KEYBINDINGS } from "../../config/keybindings";
import type { InteractiveModeContext } from "../types";
import { autocompleteOwnsCancellation } from "../utils/interrupt-ownership";
import { macosOptionChordForComposedText } from "../utils/macos-option-forwarding";

type ConfigurableEditorAction = Extract<
	AppKeybinding,
	| "app.interrupt"
	| "app.clear"
	| "app.exit"
	| "app.suspend"
	| "app.thinking.cycle"
	| "app.commandPalette.open"
	| "app.model.cycleForward"
	| "app.model.cycleBackward"
	| "app.model.select"
	| "app.model.selectTemporary"
	| "app.tools.expand"
	| "app.thinking.toggle"
	| "app.editor.external"
	| "app.history.search"
	| "app.message.dequeue"
	| "app.message.followUp"
	| "app.message.queue"
	| "app.clipboard.pasteImage"
	| "app.clipboard.copyPrompt"
>;

// Editor-configurable app actions. Defaults are derived from the central
// KEYBINDINGS registry so there is a single source of truth (e.g. the
// platform-aware app.clipboard.pasteImage default is not duplicated here).
const CONFIGURABLE_EDITOR_ACTIONS = [
	"app.interrupt",
	"app.clear",
	"app.exit",
	"app.suspend",
	"app.thinking.cycle",
	"app.commandPalette.open",
	"app.model.cycleForward",
	"app.model.cycleBackward",
	"app.model.select",
	"app.model.selectTemporary",
	"app.tools.expand",
	"app.thinking.toggle",
	"app.editor.external",
	"app.history.search",
	"app.message.followUp",
	"app.message.queue",
	"app.message.dequeue",
	"app.clipboard.pasteImage",
	"app.clipboard.copyPrompt",
] as const satisfies readonly ConfigurableEditorAction[];

const ACTION_DISPATCH_ORDER: readonly ConfigurableEditorAction[] = [
	"app.clipboard.pasteImage",
	"app.editor.external",
	"app.model.selectTemporary",
	"app.suspend",
	"app.thinking.toggle",
	"app.model.select",
	"app.history.search",
	"app.tools.expand",
	"app.commandPalette.open",
	"app.model.cycleBackward",
	"app.model.cycleForward",
	"app.thinking.cycle",
	"app.interrupt",
	"app.clear",
	"app.exit",
	"app.message.dequeue",
	"app.message.queue",
	"app.clipboard.copyPrompt",
];

const SHIFTED_ASCII_LETTERS: ReadonlyArray<string> = Array.from(
	{ length: 26 },
	(_, index) => `shift+${String.fromCharCode(97 + index)}`,
);

const DEFAULT_ACTION_KEYS = Object.fromEntries(
	CONFIGURABLE_EDITOR_ACTIONS.map(action => {
		const defaultKeys = KEYBINDINGS[action].defaultKeys;
		return [action, Array.isArray(defaultKeys) ? [...defaultKeys] : [defaultKeys]];
	}),
) as Record<ConfigurableEditorAction, KeyId[]>;

const PASTE_DECISION_TIMEOUT_MS = 5_000;
const PENDING_PASTE_INPUT_MAX = 64;
const PENDING_PASTE_INPUT_MAX_BYTES = 256 * 1024;

type PastePendingClearReason = "timeout" | "queue-limit";

export interface PasteTextContext {
	readonly signal: AbortSignal;
	/** Run one synchronous composer mutation only while this paste transaction is current. */
	commit(commit: () => boolean): boolean;
	/** Wait for a user-facing choice without counting its wait against the paste watchdog. */
	waitForChoice<T>(choose: () => Promise<T>): Promise<T>;
}

interface PendingPasteDecision {
	readonly controller: AbortController;
	readonly pasteContent: string;
	readonly remaining: string;
}

/**
 * Custom editor that handles configurable app-level shortcuts for coding-agent.
 */
export class CustomEditor extends Editor {
	isTemporaryBottomChromeActive(): boolean {
		return this.isShowingAutocomplete();
	}

	rememberImageDraft(
		text: string,
		owner: InteractiveModeContext["pendingImages"],
		composer: Pick<InteractiveModeContext, "pendingImages">,
	): void {
		// The refused owner belongs to Enter; capture the displaced owner only on Up.
		const restore = (images: InteractiveModeContext["pendingImages"]) => () => {
			composer.pendingImages = images;
		};
		this.setHistoryDraft({
			text,
			owner,
			restore: restore(owner),
			capture: text => {
				const images = composer.pendingImages;
				if (!text && images.length === 0) return undefined;
				return { text, owner: images, restore: restore(images) };
			},
			clear: () => {
				composer.pendingImages = [];
			},
		});
	}

	onEscape?: () => void;
	/**
	 * Optional high-priority interrupt consumer. Invoked when the interrupt key
	 * is pressed, before `onEscape`. Returning `true` consumes the keystroke.
	 * Used so a transient UI (e.g. the btw panel) stays dismissable even while
	 * another controller has temporarily installed its own `onEscape` handler.
	 */
	onInterruptPriority?: () => boolean;
	onClear?: () => void;
	onExit?: () => void;
	onCycleThinkingLevel?: () => void;
	onOpenCommandPalette?: () => void;
	onCycleModelForward?: () => void;
	onCycleModelBackward?: () => void;
	onSelectModel?: () => void;
	onExpandTools?: () => void;
	onToggleThinking?: () => void;
	onExternalEditor?: () => void;
	onHistorySearch?: () => void;
	onSuspend?: () => void;
	onShowHotkeys?: () => void;
	onSelectModelTemporary?: () => void;
	/** Called when the configured copy-prompt shortcut is pressed. */
	onCopyPrompt?: () => void;
	/** Called when the configured image-paste shortcut is pressed. */
	onPasteImage?: () => Promise<boolean>;
	/** Called before bracketed paste content is inserted. Return true to consume it. */
	onPasteText?: (text: string, context: PasteTextContext) => boolean | Promise<boolean>;
	/** Redraw literal input restored after the original key event has finished. */
	onAsyncPasteRestored?: () => void;
	/** Called when pending paste handling is cancelled after restoring queued input. */
	onPastePendingInputCleared?: (reason: PastePendingClearReason, restoredInputCount: number) => void;
	/** Called when the configured dequeue shortcut is pressed. */
	onDequeue?: () => void;
	/** Called when the configured queue shortcut is pressed. */
	onQueue?: () => void;
	/** Called when Caps Lock is pressed. */
	onCapsLock?: () => void;
	/**
	 * Called when typed text is what macOS composes for a bound Option chord
	 * (for example `œ` for a bound `alt+q`), meaning the terminal sent Option as
	 * text. The text is still inserted; the callback only explains the miss.
	 */
	onUnforwardedOptionChord?: (key: KeyId, text: string) => void;
	/** Called when PageUp/PageDown should scroll the transcript viewport instead of prompt history. */
	onViewportPageScroll?: (direction: -1 | 1) => void;
	/** Called before regular composer input should return the transcript viewport to the live bottom. */
	onViewportFollowLive?: () => void;

	/** Custom key handlers from extensions and non-built-in app actions. */
	#customKeyHandlers = new Map<KeyId, () => boolean | undefined>();
	#actionKeys = new Map<ConfigurableEditorAction, KeyId[]>(
		Object.entries(DEFAULT_ACTION_KEYS).map(([action, keys]) => [action as ConfigurableEditorAction, [...keys]]),
	);
	#actionsByCanonicalKey = new Map<string, ConfigurableEditorAction[]>();
	#customHandlersByCanonicalKey = new Map<string, Array<() => boolean | undefined>>();
	#actionKeysSet = new Set<KeyId>();
	#printableAsciiBound = new Uint8Array(128);
	#keyIndexesDirty = true;
	#pasteHandler = new BracketedPasteHandler();
	#pasteDecisionPending = false;
	#pasteDecisionToken = 0;
	#pasteDecisionTimeout: NodeJS.Timeout | undefined;
	#pendingPasteDecision: PendingPasteDecision | undefined;
	#pendingPasteInput: string[] = [];
	#pendingPasteInputBytes = 0;
	#topBorderContent: EditorTopBorder | undefined = undefined;

	getTopBorder(): EditorTopBorder | undefined {
		return this.#topBorderContent;
	}

	override setTopBorder(content: EditorTopBorder | undefined): void {
		if (
			this.#topBorderContent === content ||
			(this.#topBorderContent !== undefined &&
				content !== undefined &&
				this.#topBorderContent.content === content.content &&
				this.#topBorderContent.width === content.width)
		) {
			return;
		}
		this.#topBorderContent = content;
		super.setTopBorder(content);
	}

	setActionKeys(action: ConfigurableEditorAction, keys: KeyId[]): void {
		this.#actionKeys.set(action, [...keys]);
		this.#keyIndexesDirty = true;
	}

	/** Returns whether a built-in editor action consumes this configured key before custom handlers. */
	hasActionKey(key: KeyId): boolean {
		this.#ensureKeyIndexes();
		return this.#actionKeysSet.has(key);
	}

	#markPrintableAsciiBound(canonical: string): void {
		if (canonical === "space") {
			this.#printableAsciiBound[0x20] = 1;
		} else if (canonical.length === 1) {
			const code = canonical.charCodeAt(0);
			if (code >= 0x21 && code <= 0x7e) {
				this.#printableAsciiBound[code] = 1;
			}
		} else if (canonical.length === 7 && canonical.startsWith("shift+")) {
			const code = canonical.charCodeAt(6);
			if (code >= 0x61 && code <= 0x7a) {
				this.#printableAsciiBound[code - 32] = 1;
			}
		}
	}

	#ensureKeyIndexes(): void {
		if (!this.#keyIndexesDirty) return;
		this.#keyIndexesDirty = false;
		this.#actionsByCanonicalKey.clear();
		this.#customHandlersByCanonicalKey.clear();
		this.#actionKeysSet.clear();
		this.#printableAsciiBound.fill(0);

		for (const keys of this.#actionKeys.values()) {
			for (const key of keys) {
				this.#actionKeysSet.add(key);
			}
		}

		for (const action of ACTION_DISPATCH_ORDER) {
			const keys = this.#actionKeys.get(action);
			if (!keys) continue;
			for (const key of keys) {
				const canonical = canonicalizeKeyId(key);
				if (canonical === undefined) continue;
				let list = this.#actionsByCanonicalKey.get(canonical);
				if (!list) {
					list = [action];
					this.#actionsByCanonicalKey.set(canonical, list);
				} else if (!list.includes(action)) {
					list.push(action);
				}
				this.#markPrintableAsciiBound(canonical);
			}
		}

		for (const [keyId, handler] of this.#customKeyHandlers) {
			const canonical = canonicalizeKeyId(keyId);
			if (canonical === undefined) continue;
			let list = this.#customHandlersByCanonicalKey.get(canonical);
			if (!list) {
				list = [handler];
				this.#customHandlersByCanonicalKey.set(canonical, list);
			} else {
				list.push(handler);
			}
			this.#markPrintableAsciiBound(canonical);
		}
	}

	#dispatchAction(action: ConfigurableEditorAction): boolean {
		switch (action) {
			case "app.clipboard.pasteImage":
				if (this.onPasteImage) {
					void this.onPasteImage();
					return true;
				}
				return false;
			case "app.editor.external":
				if (this.onExternalEditor) {
					this.onExternalEditor();
					return true;
				}
				return false;
			case "app.model.selectTemporary":
				if (this.onSelectModelTemporary) {
					this.onSelectModelTemporary();
					return true;
				}
				return false;
			case "app.suspend":
				if (this.onSuspend) {
					this.onSuspend();
					return true;
				}
				return false;
			case "app.thinking.toggle":
				if (this.onToggleThinking) {
					this.onToggleThinking();
					return true;
				}
				return false;
			case "app.model.select":
				if (this.onSelectModel) {
					this.onSelectModel();
					return true;
				}
				return false;
			case "app.history.search":
				if (this.onHistorySearch) {
					this.onHistorySearch();
					return true;
				}
				return false;
			case "app.tools.expand":
				if (this.onExpandTools) {
					this.onExpandTools();
					return true;
				}
				return false;
			case "app.commandPalette.open":
				if (this.onOpenCommandPalette) {
					this.onOpenCommandPalette();
					return true;
				}
				return false;
			case "app.model.cycleBackward":
				if (this.onCycleModelBackward) {
					this.onCycleModelBackward();
					return true;
				}
				return false;
			case "app.model.cycleForward":
				if (this.onCycleModelForward) {
					this.onCycleModelForward();
					return true;
				}
				return false;
			case "app.thinking.cycle":
				if (this.onCycleThinkingLevel) {
					this.onCycleThinkingLevel();
					return true;
				}
				return false;
			case "app.interrupt":
				// Priority consumers (e.g. the btw panel) win over transient onEscape handlers.
				if (this.onInterruptPriority?.()) {
					return true;
				}
				if (this.onEscape) {
					this.onEscape();
					return true;
				}
				return false;
			case "app.clear":
				if (this.onClear) {
					this.onClear();
					return true;
				}
				return false;
			case "app.exit":
				// Always consume the shortcut so it never reaches the parent handler;
				// firing onExit is the controller's chance to snapshot the current text
				// as a draft before shutting down.
				this.onExit?.();
				return true;
			case "app.message.dequeue":
				if (this.onDequeue) {
					this.onDequeue();
					return true;
				}
				return false;
			case "app.message.queue":
				if (this.onQueue) {
					this.onQueue();
					return true;
				}
				return false;
			case "app.clipboard.copyPrompt":
				if (this.onCopyPrompt) {
					this.onCopyPrompt();
					return true;
				}
				return false;
			default:
				return false;
		}
	}

	#dispatchIndexedActions(primary: string | undefined, secondary: string | undefined): boolean {
		const primaryActions = primary !== undefined ? this.#actionsByCanonicalKey.get(primary) : undefined;
		const secondaryActions =
			secondary !== undefined && secondary !== primary ? this.#actionsByCanonicalKey.get(secondary) : undefined;
		if (!primaryActions && !secondaryActions) return false;
		if (!secondaryActions) {
			for (const action of primaryActions!) {
				if (this.#dispatchAction(action)) return true;
			}
			return false;
		}
		if (!primaryActions) {
			for (const action of secondaryActions) {
				if (this.#dispatchAction(action)) return true;
			}
			return false;
		}
		for (const action of ACTION_DISPATCH_ORDER) {
			if (primaryActions.includes(action) || secondaryActions.includes(action)) {
				if (this.#dispatchAction(action)) return true;
			}
		}
		return false;
	}

	#dispatchIndexedCustomHandlers(data: string, primary: string | undefined, secondary: string | undefined): boolean {
		const primaryHandlers = primary !== undefined ? this.#customHandlersByCanonicalKey.get(primary) : undefined;
		const secondaryHandlers =
			secondary !== undefined && secondary !== primary
				? this.#customHandlersByCanonicalKey.get(secondary)
				: undefined;
		if (!primaryHandlers && !secondaryHandlers) return false;
		if (!secondaryHandlers) {
			for (const handler of primaryHandlers!) {
				if (handler() !== false) return true;
			}
			return false;
		}
		if (!primaryHandlers) {
			for (const handler of secondaryHandlers) {
				if (handler() !== false) return true;
			}
			return false;
		}
		for (const [keyId, handler] of this.#customKeyHandlers) {
			if (matchesKey(data, keyId)) {
				if (handler() !== false) return true;
			}
		}
		return false;
	}

	#matchesAction(data: string, action: ConfigurableEditorAction): boolean {
		const keys = this.#actionKeys.get(action);
		if (!keys) return false;
		for (const key of keys) {
			if (matchesKey(data, key)) return true;
		}
		return false;
	}

	/**
	 * Register a custom key handler. Extensions use this for shortcuts.
	 */
	setCustomKeyHandler(key: KeyId, handler: () => boolean | undefined): void {
		this.#customKeyHandlers.set(key, handler);
		this.#keyIndexesDirty = true;
	}

	/**
	 * Remove a custom key handler.
	 */
	removeCustomKeyHandler(key: KeyId): void {
		this.#customKeyHandlers.delete(key);
		this.#keyIndexesDirty = true;
	}

	/**
	 * Clear all custom key handlers.
	 */
	clearCustomKeyHandlers(): void {
		this.#customKeyHandlers.clear();
		this.#keyIndexesDirty = true;
	}

	#clearPasteDecisionTimeout(): void {
		if (this.#pasteDecisionTimeout) {
			clearTimeout(this.#pasteDecisionTimeout);
			this.#pasteDecisionTimeout = undefined;
		}
	}

	#resetPendingPasteState(abortReason?: Error): string[] {
		this.#clearPasteDecisionTimeout();
		if (abortReason) this.#pendingPasteDecision?.controller.abort(abortReason);
		this.#pasteDecisionPending = false;
		this.#pasteDecisionToken += 1;
		this.#pendingPasteDecision = undefined;
		const queuedInput = this.#pendingPasteInput;
		this.#pendingPasteInput = [];
		this.#pendingPasteInputBytes = 0;
		return queuedInput;
	}

	#pendingPasteEventCount(): number {
		return this.#pendingPasteInput.length + (this.#pendingPasteDecision?.remaining ? 1 : 0);
	}

	#restoreCancelledPaste(reason: PastePendingClearReason, overflowInput?: string): void {
		const decision = this.#pendingPasteDecision;
		const queuedInput = this.#resetPendingPasteState(new Error(`Paste handling cancelled: ${reason}`));
		if (decision) {
			super.handleInput(`\x1b[200~${decision.pasteContent}\x1b[201~`);
			this.#drainPendingPasteInput(decision.remaining, queuedInput);
			if (overflowInput !== undefined) this.handleInput(overflowInput);
		}
		this.onPastePendingInputCleared?.(
			reason,
			queuedInput.length + (decision?.remaining ? 1 : 0) + (overflowInput === undefined ? 0 : 1),
		);
	}

	#startPasteDecisionTimeout(token: number): void {
		if (token !== this.#pasteDecisionToken) return;
		this.#clearPasteDecisionTimeout();
		this.#pasteDecisionTimeout = setTimeout(() => {
			if (token !== this.#pasteDecisionToken) return;
			this.#restoreCancelledPaste("timeout");
		}, PASTE_DECISION_TIMEOUT_MS);
		this.#pasteDecisionTimeout.unref?.();
	}

	dispose(): void {
		this.#resetPendingPasteState(new Error("Editor disposed during paste handling"));
		this.#pasteHandler = new BracketedPasteHandler();
		super.dispose();
	}

	#drainPendingPasteInput(initialInput: string | undefined, queuedInput: readonly string[]): void {
		if (initialInput && initialInput.length > 0) {
			this.handleInput(initialInput);
		}
		for (const input of queuedInput) {
			this.handleInput(input);
		}
	}

	#handleBracketedPaste(pasteContent: string, remaining: string): void {
		const remainingBytes = Buffer.byteLength(remaining);
		if (remainingBytes > PENDING_PASTE_INPUT_MAX_BYTES) {
			super.handleInput(`\x1b[200~${pasteContent}\x1b[201~`);
			if (remaining.length > 0) this.handleInput(remaining);
			this.onPastePendingInputCleared?.("queue-limit", 1);
			return;
		}
		const token = this.#pasteDecisionToken + 1;
		const controller = new AbortController();
		this.#pasteDecisionToken = token;
		this.#pasteDecisionPending = true;
		this.#pendingPasteDecision = { controller, pasteContent, remaining };
		this.#pendingPasteInputBytes = remainingBytes;
		let commitUsed = false;
		let pendingChoices = 0;

		const applyPasteResult = (handled: boolean | undefined) => {
			if (token !== this.#pasteDecisionToken) return;
			const queuedInput = this.#resetPendingPasteState();
			if (!handled) {
				super.handleInput(`\x1b[200~${pasteContent}\x1b[201~`);
			}
			this.#drainPendingPasteInput(remaining, queuedInput);
			if (!handled && pasteResult instanceof Promise) this.onAsyncPasteRestored?.();
		};

		let pasteResult: boolean | Promise<boolean> | undefined;
		try {
			pasteResult = this.onPasteText?.(pasteContent, {
				signal: controller.signal,
				commit: commit => {
					if (
						commitUsed ||
						token !== this.#pasteDecisionToken ||
						!this.#pasteDecisionPending ||
						controller.signal.aborted
					) {
						return false;
					}
					commitUsed = true;
					return commit();
				},
				waitForChoice: async choose => {
					controller.signal.throwIfAborted();
					if (token !== this.#pasteDecisionToken) throw new Error("Paste already completed");
					pendingChoices++;
					this.#clearPasteDecisionTimeout();
					try {
						return await choose();
					} finally {
						pendingChoices--;
						if (pendingChoices === 0) this.#startPasteDecisionTimeout(token);
					}
				},
			});
		} catch {
			applyPasteResult(false);
			return;
		}

		if (pasteResult instanceof Promise) {
			if (pendingChoices === 0) this.#startPasteDecisionTimeout(token);
			void pasteResult.then(applyPasteResult, () => applyPasteResult(false));
		} else {
			applyPasteResult(pasteResult);
		}
	}

	handleInput(data: string): void {
		if (this.#pasteDecisionPending) {
			const inputBytes = Buffer.byteLength(data);
			if (
				this.#pendingPasteEventCount() >= PENDING_PASTE_INPUT_MAX ||
				this.#pendingPasteInputBytes + inputBytes > PENDING_PASTE_INPUT_MAX_BYTES
			) {
				this.#restoreCancelledPaste("queue-limit", data);
				return;
			}
			this.#pendingPasteInput.push(data);
			this.#pendingPasteInputBytes += inputBytes;
			return;
		}

		// The global listener passes idle clear through. Other shortcuts yield to popup cancellation.
		if (!this.#pasteHandler.hasPendingFrame && autocompleteOwnsCancellation(this, data)) {
			if (this.onClear && this.#matchesAction(data, "app.clear")) this.onClear();
			else super.handleInput(data);
			return;
		}

		// O(1) fast path for single-byte printable ASCII characters when not buffering
		// a bracketed paste: skips Kitty parsing, paste framing, pageUp/pageDown, and
		// all sequential action/custom-handler scans when no binding claims the key.
		if (data.length === 1 && !this.#pasteHandler.hasPendingFrame) {
			const code = data.charCodeAt(0);
			if (code >= 0x20 && code <= 0x7e) {
				this.onViewportFollowLive?.();
				this.#ensureKeyIndexes();
				if (this.#printableAsciiBound[code] !== 0) {
					const canonical =
						code === 0x20 ? "space" : code >= 0x41 && code <= 0x5a ? SHIFTED_ASCII_LETTERS[code - 0x41]! : data;
					const actions = this.#actionsByCanonicalKey.get(canonical);
					if (actions) {
						for (const action of actions) {
							if (this.#dispatchAction(action)) return;
						}
					}
					if (code === 0x3f && this.getText().length === 0 && this.onShowHotkeys) {
						this.onShowHotkeys();
						return;
					}
					const handlers = this.#customHandlersByCanonicalKey.get(canonical);
					if (handlers) {
						for (const handler of handlers) {
							if (handler() !== false) return;
						}
					}
				} else if (code === 0x3f && this.getText().length === 0 && this.onShowHotkeys) {
					this.onShowHotkeys();
					return;
				}
				super.handleInput(data);
				return;
			}
		}

		const parsed = parseKittySequence(data);
		if (parsed && (parsed.modifier & 64) !== 0 && this.onCapsLock) {
			// Caps Lock is modifier bit 64
			this.onCapsLock();
			return;
		}

		if (this.onPasteText) {
			const paste =
				data === "\x1b" && !this.#pasteHandler.hasPendingFrame
					? ({ handled: false } as const)
					: this.#pasteHandler.process(data);
			if (paste.handled) {
				if (paste.leading.length > 0) this.handleInput(paste.leading);
				if (paste.pasteContent !== undefined) {
					this.onViewportFollowLive?.();
					this.#handleBracketedPaste(paste.pasteContent, paste.remaining);
				}
				return;
			}
		}
		if (!this.isShowingAutocomplete()) {
			if (matchesKey(data, "pageUp") && this.onViewportPageScroll) {
				this.onViewportPageScroll(-1);
				return;
			}
			if (matchesKey(data, "pageDown") && this.onViewportPageScroll) {
				this.onViewportPageScroll(1);
				return;
			}
		}

		if (!matchesKey(data, "pageUp") && !matchesKey(data, "pageDown")) {
			this.onViewportFollowLive?.();
		}

		this.#ensureKeyIndexes();
		const resolved = data === "\x08" ? undefined : resolveKeyMatchCandidates(data);
		if (resolved !== undefined && !resolved.useFallback) {
			if (this.#dispatchIndexedActions(resolved.primary, resolved.secondary)) {
				return;
			}
			if (data === "?" && this.getText().length === 0 && this.onShowHotkeys) {
				this.onShowHotkeys();
				return;
			}
			if (this.#dispatchIndexedCustomHandlers(data, resolved.primary, resolved.secondary)) {
				return;
			}
		} else {
			for (const action of ACTION_DISPATCH_ORDER) {
				if (this.#matchesAction(data, action) && this.#dispatchAction(action)) {
					return;
				}
			}
			// Intercept ? when editor is empty to show hotkeys
			if (data === "?" && this.getText().length === 0 && this.onShowHotkeys) {
				this.onShowHotkeys();
				return;
			}
			// Check custom key handlers (extensions)
			for (const [keyId, handler] of this.#customKeyHandlers) {
				if (matchesKey(data, keyId)) {
					if (handler() !== false) return;
				}
			}
		}

		if (this.onUnforwardedOptionChord) {
			const optionKey = macosOptionChordForComposedText(data);
			if (optionKey && (this.hasActionKey(optionKey) || this.#customKeyHandlers.has(optionKey))) {
				this.onUnforwardedOptionChord(optionKey, data);
			}
		}

		// Pass to parent for normal handling.
		super.handleInput(data);
	}
}
