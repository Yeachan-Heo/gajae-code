import { dlopen, FFIType, ptr } from "bun:ffi";
import * as fs from "node:fs";
import type { reassertRawTty as reassertRawTtyFn } from "@gajae-code/natives";
import { $env, $flag, $pickenv } from "@gajae-code/utils";
import { setKittyProtocolActive } from "./keys";
import { StdinBuffer } from "./stdin-buffer";
import {
	detectTerminalId,
	isPaseoEmbedder,
	isUnderPsmux,
	isUnderTerminalMultiplexer,
	isUnderTmux,
} from "./terminal-capabilities";
import { flushTerminalOutput, terminalWriterIsDead, writeTerminalOutput } from "./terminal-writer";

type NativeReassertRawTty = typeof reassertRawTtyFn;
let nativeReassertRawTty: NativeReassertRawTty | undefined;

function reassertRawTty(fd: number): boolean {
	nativeReassertRawTty ??= (require("@gajae-code/natives") as { reassertRawTty: NativeReassertRawTty }).reassertRawTty;
	return nativeReassertRawTty(fd);
}

/**
 * Replace the native termios re-assert so tests can model the kernel tty mode
 * without touching the real controlling terminal. Pass `undefined` to restore.
 */
export function __setReassertRawTtyForTests(impl: NativeReassertRawTty | undefined): void {
	nativeReassertRawTty = impl;
}

const TERMINAL_PROGRESS_KEEPALIVE_MS = 1000;
const TERMINAL_PROGRESS_ACTIVE_SEQUENCE = "\x1b]9;4;3\x07";
const TERMINAL_PROGRESS_CLEAR_SEQUENCE = "\x1b]9;4;0;\x07";

/**
 * Capability-probe reply shapes that only this layer solicits (OSC 11 background
 * color, the Mode 2031 appearance DSR, the DSR status report, and the Kitty keyboard-flags report).
 * These are terminal-to-host replies and are NEVER legitimate user input, so a
 * reply that arrives outside its pending-query window is dropped defensively.
 *
 * DA1 is deliberately absent: `Tui` issues its own DA1 request for the sixel
 * probe and consumes that reply downstream.
 */
export const PROBE_REPLY_PATTERNS: ReadonlyArray<{ name: string; issuedProbe: string; pattern: RegExp }> = [
	{
		name: "osc11-background",
		issuedProbe: "\x1b]11;?\x07",
		pattern: /^\x1b\]11;rgba?:[0-9a-fA-F]{1,4}\/[0-9a-fA-F]{1,4}\/[0-9a-fA-F]{1,4}(?:\x07|\x1b\\)$/,
	},
	{ name: "mode2031-dsr", issuedProbe: "\x1b[?2031h", pattern: /^\x1b\[\?997;[12]n$/ },
	{ name: "dsr-status", issuedProbe: "\x1b[5n", pattern: /^\x1b\[\d+n$/ },
	{ name: "kitty-flags", issuedProbe: "\x1b[?u", pattern: /^\x1b\[\?\d+u$/ },
];

/** True when `sequence` is one of the probe replies above. */
export function isUnsolicitedProbeReply(sequence: string): boolean {
	for (const entry of PROBE_REPLY_PATTERNS) {
		if (entry.pattern.test(sequence)) return true;
	}
	return false;
}

/**
 * True for a cursor position report (`CSI row;col R`) on row 2 or below.
 *
 * GJC never sends `CSI 6n`, so such a reply was solicited by an outer PTY proxy and leaked
 * through it (ghost-complete forwards replies it cannot match to its own query). Typed into
 * the editor it snaps a scrolled-up viewport back to live output. Row 1 stays input because
 * `CSI 1;<modifier> R` is the legacy encoding of modified F3.
 */
function isForeignCursorPositionReport(sequence: string): boolean {
	return /^\x1b\[(?:[2-9]|[1-9]\d+);\d+R$/.test(sequence);
}

/**
 * Whether GJC may reprogram the keyboard with enhanced input protocols
 * (the Kitty keyboard protocol and the xterm modifyOtherKeys fallback).
 *
 * Enabled by default. Set `GJC_TUI_KEYBOARD_PROTOCOL=0` to leave the keyboard in
 * its default mode. Some terminals — notably Android Termius — break IME
 * composition (e.g. Korean/Hangul syllable composition) while these enhanced
 * modes are active, committing every intermediate composing jamo/syllable
 * instead of only the final character. Disabling the protocol restores normal
 * IME behavior, matching how other TUIs that leave the keyboard untouched render
 * Korean correctly.
 */
export function keyboardEnhancementEnabled(): boolean {
	return $flag("GJC_TUI_KEYBOARD_PROTOCOL", true);
}

function isAppleTerminal(): boolean {
	return $env.TERM_PROGRAM === "Apple_Terminal";
}

/**
 * Minimal terminal interface for TUI
 */

// Track active terminal for emergency cleanup on crash
let activeTerminal: ProcessTerminal | null = null;
// Track if a terminal was ever started (for emergency restore logic)
let terminalEverStarted = false;

const STD_INPUT_HANDLE = -10;
const ENABLE_VIRTUAL_TERMINAL_INPUT = 0x0200;
/**
 * Emergency terminal restore - call this from signal/crash handlers
 * Resets terminal state without requiring access to the ProcessTerminal instance
 */
export function emergencyTerminalRestore(): void {
	try {
		const terminal = activeTerminal;
		if (terminal) {
			terminal.stop();
			terminal.showCursor();
		} else if (terminalEverStarted) {
			// Blind restore only if we know a terminal was started but lost track of it
			// This avoids writing escape sequences for non-TUI commands (grep, commit, etc.)
			writeTerminalOutput(
				"\x1b[?2004l" + // Disable bracketed paste
					"\x1b[?1000l" + // Disable normal mouse reporting
					"\x1b[?1002l" + // Disable button-event mouse reporting
					"\x1b[?1006l" + // Disable SGR extended mouse reporting
					"\x1b[?1007l" + // Disable alternate-scroll wheel-to-cursor translation
					"\x1b[?2031l" + // Disable Mode 2031 appearance notifications
					"\x1b[?1049l" + // Leave the alternate screen buffer if a shell was active
					"\x1b[<u" + // Pop kitty keyboard protocol
					"\x1b[>4;0m" + // Disable modifyOtherKeys fallback
					"\x1b[?25h", // Show cursor
			);
			if (process.stdin.setRawMode) {
				process.stdin.setRawMode(false);
			}
		}
	} catch {
		// Terminal may already be dead during crash cleanup - ignore errors
	}
}
/** Terminal-reported appearance (dark/light mode). */
export type TerminalAppearance = "dark" | "light";
export interface HostResizeState {
	columns: number;
	rows: number;
	historySize: number;
	cursorColumns: number;
	cursorRows: number;
	/** Physical history rows from the tail of tmux history, in screen order. */
	historyLines: string[];
}

export interface Terminal {
	// Start the terminal with input and resize handlers
	start(onInput: (data: string) => void, onResize: () => void): void;

	// Stop the terminal and restore state
	stop(): void;
	// Enable or disable opt-in SGR mouse reporting. Implementations that do not
	// own a real terminal may ignore this.
	setMouseEnabled?(enabled: boolean): void;

	/** Enter or leave the terminal's alternate screen buffer. */
	setAlternateScreen?(enabled: boolean, options?: { emit?: boolean }): void;
	/** True while the alternate screen buffer owns the display. */
	readonly alternateScreenActive?: boolean;

	/**
	 * Drain stdin before exiting to prevent Kitty key release events from
	 * leaking to the parent shell over slow SSH connections.
	 * @param maxMs - Maximum time to drain (default: 1000ms)
	 * @param idleMs - Exit early if no input arrives within this time (default: 50ms)
	 */
	drainInput(maxMs?: number, idleMs?: number): Promise<void>;

	/**
	 * Wait for pending stdin to go quiet without changing terminal protocols or
	 * the active input handler. Capability probes use this non-destructive drain;
	 * shutdown paths must continue using drainInput().
	 * @param maxMs - Maximum time to wait (default: 1000ms)
	 * @param idleMs - Exit early if no input arrives within this time (default: 50ms)
	 */
	drainPendingInput?(maxMs?: number, idleMs?: number): Promise<void>;

	// Write output to terminal
	write(data: string): void;

	// Whether terminal output is still writable
	get available(): boolean;

	// True for the real process stdin/stdout terminal (not virtual test terminals).
	readonly isProcessTerminal?: boolean;

	// A missing profile does not mean cells were clipped. Only adapters
	// that know their backend discards the right edge should specify clip.
	readonly resizeReflow?: "all" | "except-cursor" | "clip";
	/** Host wraps the cursor line during resize reflow; bottom cursor pulls history. */
	readonly reflowCursorLine?: boolean;
	/** Host restores recent scrollback rows into the viewport whenever height grows. */
	readonly resizePullsHistory?: boolean;
	/** Host leaves rows archived on shrink in native history when height grows without pulling them. */
	readonly resizeRetainsHistory?: boolean;
	// Vertical retention is independent of wrapping. Unspecified hosts track the cursor.
	readonly resizeAnchor?: "top" | "bottom";

	// Get terminal dimensions
	get columns(): number;
	get rows(): number;

	// Whether Kitty keyboard protocol is active
	get kittyProtocolActive(): boolean;

	// Cursor positioning (relative to current position)
	moveBy(lines: number): void; // Move cursor up (negative) or down (positive) by N lines

	// Cursor visibility
	hideCursor(): void; // Hide the cursor
	showCursor(): void; // Show the cursor

	// Clear operations
	clearLine(): void; // Clear current line
	clearFromCursor(): void; // Clear from cursor to end of screen
	clearScreen(): void; // Clear entire screen and move cursor to (0,0)

	// Title operations
	setTitle(title: string): void; // Set terminal window title

	// Progress indicator (OSC 9;4)
	setProgress(active: boolean): void;

	/**
	 * Register a callback for terminal appearance (dark/light) changes.
	 * Detection uses OSC 11 background color query with Mode 2031 as a change trigger.
	 * Fires when the detected appearance changes, including the initial detection.
	 */
	onAppearanceChange(callback: (appearance: TerminalAppearance) => void): void;

	/** The last detected terminal appearance, or undefined if not yet known. */
	get appearance(): TerminalAppearance | undefined;

	// Enable or disable the periodic OSC 11 re-query. The startup query and Mode 2031
	// notifications are unaffected. Implementations without a poll may ignore this.
	setAppearancePolling?(enabled: boolean): void;
	/**
	 * Write a cursor position request after all pending output and wait for the
	 * terminal's reply. Used to order an authoritative pane query after earlier
	 * frame output without losing input responsiveness.
	 */
	drainOutput?(signal?: AbortSignal): Promise<boolean>;
}

interface TerminalSizeStream {
	columns?: number;
	rows?: number;
	getWindowSize?: () => [number, number] | number[];
}

function positiveDimension(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	const dimension = Math.trunc(value);
	return dimension > 0 ? dimension : undefined;
}

export function resolveTerminalColumns(
	stream: TerminalSizeStream = process.stdout,
	envColumns: string | undefined = Bun.env.COLUMNS,
): number {
	try {
		const windowSize = stream.getWindowSize?.();
		const liveColumns = positiveDimension(windowSize?.[0]);
		if (liveColumns !== undefined) return liveColumns;
	} catch {
		// Fall back below when the stream cannot report a live TTY size.
	}
	return positiveDimension(stream.columns) ?? positiveDimension(Number(envColumns)) ?? 80;
}

export function resolveTerminalRows(
	stream: TerminalSizeStream = process.stdout,
	envRows: string | undefined = Bun.env.LINES,
): number {
	try {
		const windowSize = stream.getWindowSize?.();
		const liveRows = positiveDimension(windowSize?.[1]);
		if (liveRows !== undefined) return liveRows;
	} catch {
		// Fall back below when the stream cannot report a live TTY size.
	}
	return positiveDimension(stream.rows) ?? positiveDimension(Number(envRows)) ?? 24;
}

function isWindowsSubsystemForLinux(): boolean {
	return process.platform === "linux" && (!!$env.WSL_DISTRO_NAME || !!$env.WSL_INTEROP);
}
const STDOUT_ERROR_HANDLER_GRACE_MS = 250;
const stdoutErrorSubscribers = new Set<(err: Error) => void>();
export function __stdoutErrorSubscriberCountForTests(): number {
	return stdoutErrorSubscribers.size;
}
export function __stdoutErrorDispatcherInstalledForTests(): boolean {
	return process.stdout.listeners("error").includes(dispatchStdoutError);
}
const dispatchStdoutError = (err: Error): void => {
	for (const subscriber of stdoutErrorSubscribers) subscriber(err);
};

function subscribeToStdoutErrors(subscriber: (err: Error) => void): void {
	if (stdoutErrorSubscribers.size === 0) process.stdout.on("error", dispatchStdoutError);
	stdoutErrorSubscribers.add(subscriber);
}

function unsubscribeFromStdoutErrors(subscriber: (err: Error) => void): void {
	stdoutErrorSubscribers.delete(subscriber);
	if (stdoutErrorSubscribers.size === 0) process.stdout.removeListener("error", dispatchStdoutError);
}

const STDIN_ERROR_HANDLER_GRACE_MS = 250;
const stdinErrorSubscribers = new Set<(err: Error) => void>();
export function __stdinErrorSubscriberCountForTests(): number {
	return stdinErrorSubscribers.size;
}
export function __stdinErrorDispatcherInstalledForTests(): boolean {
	return process.stdin.listeners("error").includes(dispatchStdinError);
}
/**
 * A vanished controlling terminal fails the in-flight stdin read with EIO.
 * That is the only stdin error this module owns; every other failure
 * (EBADF, EPIPE, an unexpected platform error) keeps its default
 * EventEmitter propagation so it stays observable instead of being
 * downgraded to a silently retired terminal.
 */
function isTerminalDetachStdinError(err: Error): boolean {
	return (err as NodeJS.ErrnoException).code === "EIO";
}
const dispatchStdinError = (err: Error): void => {
	if (!isTerminalDetachStdinError(err)) {
		// Our listener must not be the reason a non-EIO error stops propagating.
		// When no other "error" listener exists, EventEmitter would have thrown;
		// rethrowing from inside emit() reproduces that exact contract.
		const hasOtherListener = process.stdin.listeners("error").some(listener => listener !== dispatchStdinError);
		if (!hasOtherListener) throw err;
		return;
	}
	for (const subscriber of stdinErrorSubscribers) subscriber(err);
};

function subscribeToStdinErrors(subscriber: (err: Error) => void): void {
	if (stdinErrorSubscribers.size === 0) process.stdin.on("error", dispatchStdinError);
	stdinErrorSubscribers.add(subscriber);
}

function unsubscribeFromStdinErrors(subscriber: (err: Error) => void): void {
	stdinErrorSubscribers.delete(subscriber);
	if (stdinErrorSubscribers.size === 0) process.stdin.removeListener("error", dispatchStdinError);
}
type Osc11QuerySource = "startup" | "poll" | "mode2031";
type Osc11QueuedSource = Exclude<Osc11QuerySource, "startup">;

function isDirectHerdr(): boolean {
	return $env.TERM_PROGRAM === "herdr" && !isUnderTerminalMultiplexer();
}

function detectResizeReflow(): Terminal["resizeReflow"] {
	// A multiplexer owns the pane's history and can reflow independently
	// of the outer host. Never inherit its cursor-line exception.
	if (isUnderTmux()) return "all";
	if (isUnderTerminalMultiplexer()) return undefined;
	if (isAppleTerminal() || $env.TERM_PROGRAM === "herdr") return "all";
	const id = detectTerminalId();
	if (isPaseoEmbedder() || id === "vscode") return "except-cursor";
	if (id === "base" || id === "trueColor") return undefined;
	return "all";
}

/**
 * Real terminal using process.stdin/stdout
 */
export class ProcessTerminal implements Terminal {
	readonly resizeReflow: Terminal["resizeReflow"] = detectResizeReflow();
	readonly resizePullsHistory: Terminal["resizePullsHistory"] = isUnderTmux();
	readonly resizeRetainsHistory: Terminal["resizeRetainsHistory"] = isDirectHerdr();
	readonly reflowCursorLine: Terminal["reflowCursorLine"] = isDirectHerdr();
	readonly resizeAnchor: Terminal["resizeAnchor"] = isUnderPsmux() ? "top" : isDirectHerdr() ? "bottom" : undefined;
	#wasRaw = false;
	#inputHandler?: (data: string) => void;
	#resizeHandler?: () => void;
	#kittyProtocolActive = false;
	#modifyOtherKeysActive = false;
	#modifyOtherKeysTimeout?: Timer;
	#stdinBuffer?: StdinBuffer;
	#pendingOutputDrain?: {
		resolve: (ok: boolean) => void;
		timer: Timer;
		signal?: AbortSignal;
		onAbort?: () => void;
		buffer: string;
	};
	#lateOutputDrains = 0;
	#lateOutputDrainBuffer = "";
	#lateOutputDrainTimer?: Timer;
	#stdinDataHandler?: (data: string | Buffer) => void;
	#dead = false;
	#writeLogPath = $pickenv("GJC_TUI_WRITE_LOG", "PI_TUI_WRITE_LOG") || "";
	#detachLogPath = $env.PI_TUI_TERMINAL_DETACH_LOG || "";
	#windowsVTInputRestore?: () => void;
	#stdoutErrorHandler?: (err: Error) => void;
	#stdoutErrorHandlerCleanupTimer?: Timer;
	#stdinErrorHandler?: (err: Error) => void;
	#stdinErrorHandlerCleanupTimer?: Timer;
	#appearanceCallbacks: Array<(appearance: TerminalAppearance) => void> = [];
	#appearance: TerminalAppearance | undefined;
	#osc11Pending = false;
	#osc11QueuedSource?: Osc11QueuedSource;
	#osc11ResponseBuffer = "";
	#privateCsiResponseBuffer = "";
	#pendingDa1Sentinels = 0;
	#osc11PollTimer?: Timer;
	// The OSC 11 poll runs only while the app wants appearance updates. Mode 2031,
	// proven OSC 11 silence, WSL, or GJC_TUI_DISABLE_OSC11_POLL retire it for the
	// rest of a start() cycle.
	#osc11PollWanted = true;
	#osc11PollRetired = false;
	// Bounds the OSC 11 / DA1 pending-query window so a dropped or mangled reply
	// (multiplexer, TERM=dumb host) cannot latch #osc11Pending forever and freeze
	// stdin.
	#osc11QueryWatchdog?: Timer;
	#mode2031DebounceTimer?: Timer;
	#progressTimer?: Timer;
	#mouseEnabled = false;
	#alternateScreenActive = false;
	#started: boolean | undefined; // undefined before the first start; false after stop().

	get isProcessTerminal(): boolean {
		return true;
	}

	get kittyProtocolActive(): boolean {
		return this.#kittyProtocolActive;
	}

	get appearance(): TerminalAppearance | undefined {
		return this.#appearance;
	}

	onAppearanceChange(callback: (appearance: TerminalAppearance) => void): void {
		this.#appearanceCallbacks.push(callback);
	}

	setAppearancePolling(enabled: boolean): void {
		this.#osc11PollWanted = enabled;
		if (enabled) this.#startOsc11Poll();
		else this.#stopOsc11Poll();
	}

	setMouseEnabled(enabled: boolean): void {
		this.#mouseEnabled = enabled;
		if (this.#started)
			this.#safeWrite(
				this.#mouseEnabled
					? "\x1b[?1000l\x1b[?1002h\x1b[?1006h\x1b[?1007l"
					: "\x1b[?1000l\x1b[?1002l\x1b[?1006l\x1b[?1007l",
			);
	}

	get alternateScreenActive(): boolean {
		return this.#alternateScreenActive;
	}

	setAlternateScreen(enabled: boolean, options?: { emit?: boolean }): void {
		if (this.#alternateScreenActive === enabled) return;
		this.#alternateScreenActive = enabled;
		if (this.#started && options?.emit !== false) this.#safeWrite(enabled ? "\x1b[?1049h" : "\x1b[?1049l");
	}

	start(onInput: (data: string) => void, onResize: () => void): void {
		this.#inputHandler = onInput;
		this.#resizeHandler = onResize;
		const restarting = this.#started === false;
		this.#started = true;

		// Register for emergency cleanup
		activeTerminal = this;
		terminalEverStarted = true;

		// Save previous state and enable raw mode
		this.#wasRaw = process.stdin.isRaw || false;
		if (process.stdin.setRawMode) {
			process.stdin.setRawMode(true);
		}
		// Do NOT setEncoding("utf8"): raw stdin chunks may split a multi-byte
		// UTF-8 character across reads, and Bun's raw-TTY string decoding does
		// not reliably reassemble them (issue #454 — Korean paste mojibake).
		// StdinBuffer is the single decoding boundary and decodes Buffers via a
		// persistent StringDecoder, so we forward raw Buffers untouched.
		process.stdin.resume();

		// Enable bracketed paste mode - terminal will wrap pastes in \x1b[200~ ... \x1b[201~
		this.#safeWrite("\x1b[?2004h");
		// Button-event reporting preserves wheel input while also letting the TUI implement drag selection.
		// Alternate-scroll must stay disabled: otherwise Windows Terminal/tmux can translate wheel notches
		// into cursor Up/Down input, which the focused composer interprets as prompt history.
		// Clear both tracking variants first so stale modes from another application cannot leak across startup.
		this.#safeWrite(
			this.#mouseEnabled
				? "\x1b[?1000l\x1b[?1002h\x1b[?1006h\x1b[?1007l"
				: "\x1b[?1000l\x1b[?1002l\x1b[?1006l\x1b[?1007l",
		);

		// On Windows Bun's getWindowSize() still returns the pre-suspend
		// dimensions until the queued console resize event runs. Refresh the
		// TTY cache before attaching our listener or painting the first frame.
		if (
			restarting &&
			process.platform === "win32" &&
			process.stdout.isTTY &&
			"_refreshSize" in process.stdout &&
			typeof process.stdout._refreshSize === "function"
		) {
			process.stdout._refreshSize();
		}
		process.stdout.on("resize", this.#resizeHandler);
		if (this.#stdoutErrorHandlerCleanupTimer) {
			clearTimeout(this.#stdoutErrorHandlerCleanupTimer);
			this.#stdoutErrorHandlerCleanupTimer = undefined;
		}
		if (!this.#stdoutErrorHandler) {
			this.#stdoutErrorHandler = (err: Error) => {
				this.#markUnavailable(err, "stdout-error");
			};
			subscribeToStdoutErrors(this.#stdoutErrorHandler);
		}
		// stdin carries the same hazard as stdout: when the controlling PTY
		// disappears (tmux pane killed, SSH dropped, terminal closed) the next
		// read fails with EIO. `process.stdin` is an EventEmitter, so an
		// unobserved "error" event is rethrown as an uncaught exception that
		// kills the whole agent process instead of just retiring the terminal.
		if (this.#stdinErrorHandlerCleanupTimer) {
			clearTimeout(this.#stdinErrorHandlerCleanupTimer);
			this.#stdinErrorHandlerCleanupTimer = undefined;
		}
		if (!this.#stdinErrorHandler) {
			this.#stdinErrorHandler = (err: Error) => {
				this.#markUnavailable(err, "stdin-error");
			};
			subscribeToStdinErrors(this.#stdinErrorHandler);
		}

		// Refresh terminal dimensions - they may be stale after suspend/resume
		// (SIGWINCH is lost while process is stopped). Unix only.
		if (process.platform !== "win32") {
			process.kill(process.pid, "SIGWINCH");
		}

		// On Windows, enable ENABLE_VIRTUAL_TERMINAL_INPUT so the console sends
		// VT escape sequences (e.g. \x1b[Z for Shift+Tab) instead of raw console
		// events that lose modifier information. Must run after setRawMode(true)
		// since that resets console mode flags.
		this.#enableWindowsVTInput();
		// Query and enable Kitty keyboard protocol
		// The query handler intercepts input temporarily, then installs the user's handler
		// See: https://sw.kovidgoyal.net/kitty/keyboard-protocol/
		this.#queryAndEnableKittyProtocol();

		// Query terminal background color via OSC 11 for dark/light detection.
		// Uses DA1 (Primary Device Attributes) as a sentinel: terminals process
		// sequences in order, so if DA1 arrives before OSC 11 response,
		// the terminal does not support OSC 11. This avoids indefinite hangs.
		// Technique used by Neovim, bat, fish, and terminal-colorsaurus.
		this.#queryBackgroundColor("startup");

		// Subscribe to Mode 2031 appearance change notifications.
		// When the terminal reports a change, we re-query OSC 11 to get the
		// actual background color (following Neovim convention) with 100ms debounce.
		this.#safeWrite("\x1b[?2031h");
		this.#stdinBuffer?.noteProbeIssued();

		// Start periodic OSC 11 re-query for terminals without Mode 2031
		// (Warp, Alacritty, WezTerm, iTerm2). Self-disables once Mode 2031 fires.
		// Windows Terminal under WSL has been observed to close the hosting tab
		// after repeated OSC 11/DA1 probes. Keep the initial/event-driven probes,
		// but avoid background polling there.
		this.#osc11PollRetired = isWindowsSubsystemForLinux() || $flag("GJC_TUI_DISABLE_OSC11_POLL");
		this.#startOsc11Poll();
	}

	/**
	 * On Windows, add ENABLE_VIRTUAL_TERMINAL_INPUT to the stdin console mode
	 * so modified keys (for example Shift+Tab) arrive as VT escape sequences.
	 */
	#enableWindowsVTInput(): void {
		if (process.platform !== "win32") return;
		this.#restoreWindowsVTInput();
		try {
			const kernel32 = dlopen("kernel32.dll", {
				GetStdHandle: { args: [FFIType.i32], returns: FFIType.ptr },
				GetConsoleMode: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.bool },
				SetConsoleMode: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.bool },
			});
			const handle = kernel32.symbols.GetStdHandle(STD_INPUT_HANDLE);
			const mode = new Uint32Array(1);
			const modePtr = ptr(mode);
			if (!modePtr || !kernel32.symbols.GetConsoleMode(handle, modePtr)) {
				kernel32.close();
				return;
			}
			const originalMode = mode[0]!;
			const vtMode = originalMode | ENABLE_VIRTUAL_TERMINAL_INPUT;
			if (vtMode !== originalMode && !kernel32.symbols.SetConsoleMode(handle, vtMode)) {
				kernel32.close();
				return;
			}
			this.#windowsVTInputRestore = () => {
				try {
					kernel32.symbols.SetConsoleMode(handle, originalMode);
				} finally {
					kernel32.close();
				}
			};
		} catch {
			// bun:ffi unavailable or console API unsupported; keep startup non-fatal.
		}
	}

	#restoreWindowsVTInput(): void {
		if (process.platform !== "win32") return;
		const restore = this.#windowsVTInputRestore;
		this.#windowsVTInputRestore = undefined;
		if (!restore) return;
		try {
			restore();
		} catch {
			// Ignore restore errors during terminal teardown.
		}
	}

	/**
	 * Set up StdinBuffer to split batched input into individual sequences.
	 * This ensures components receive single events, making matchesKey/isKeyRelease work correctly.
	 *
	 * Also watches for Kitty protocol response and enables it when detected.
	 * This is done here (after stdinBuffer parsing) rather than on raw stdin
	 * to handle the case where the response arrives split across multiple events.
	 */
	#finishOutputDrain(ok: boolean): void {
		const pending = this.#pendingOutputDrain;
		if (!pending) return;
		this.#pendingOutputDrain = undefined;
		clearTimeout(pending.timer);
		if (pending.signal && pending.onAbort) pending.signal.removeEventListener("abort", pending.onAbort);
		if (!ok) {
			// A timed-out or aborted drain may still receive its DSR status
			// reply later. Swallow that late reply instead of feeding it to the editor.
			this.#lateOutputDrains++;
			if (this.#lateOutputDrainTimer) clearTimeout(this.#lateOutputDrainTimer);
			this.#lateOutputDrainTimer = setTimeout(() => {
				this.#lateOutputDrainTimer = undefined;
				this.#lateOutputDrains = 0;
				this.#lateOutputDrainBuffer = "";
			}, 1000);
			this.#lateOutputDrainTimer.unref?.();
		}
		pending.resolve(ok);
	}

	drainOutput(signal?: AbortSignal): Promise<boolean> {
		if (!this.#started || this.#dead || this.#pendingOutputDrain) return Promise.resolve(false);
		if (signal?.aborted) return Promise.resolve(false);
		const { promise, resolve } = Promise.withResolvers<boolean>();
		const pending = {
			resolve,
			timer: setTimeout(() => this.#finishOutputDrain(false), 150),
			signal,
			onAbort: () => this.#finishOutputDrain(false),
			buffer: "",
		};
		this.#pendingOutputDrain = pending;
		if (signal) signal.addEventListener("abort", pending.onAbort, { once: true });
		this.#safeWrite("\x1b[5n");
		return promise;
	}

	#consumeLateOutputDrain(): void {
		this.#lateOutputDrainBuffer = "";
		if (this.#lateOutputDrains > 0) this.#lateOutputDrains--;
		if (this.#lateOutputDrains === 0 && this.#lateOutputDrainTimer) {
			clearTimeout(this.#lateOutputDrainTimer);
			this.#lateOutputDrainTimer = undefined;
		}
	}

	#setupStdinBuffer(): void {
		this.#stdinBuffer = new StdinBuffer({ timeout: 10 });

		// Kitty protocol response pattern: \x1b[?<flags>u
		const kittyResponsePattern = /^\x1b\[\?(\d+)u$/;

		// Mode 2031 DSR response: \x1b[?997;{1=dark,2=light}n
		const appearanceDsrPattern = /^\x1b\[\?997;([12])n$/;

		// OSC 11 response: \x1b]11;rgb:RR/GG/BB or rgba:RR/GG/BB, terminated by BEL or ST.
		const osc11ResponsePattern =
			/^\x1b\]11;rgba?:([0-9a-fA-F]{1,4})\/([0-9a-fA-F]{1,4})\/([0-9a-fA-F]{1,4})(?:\x07|\x1b\\)$/;

		// DA1 (Primary Device Attributes) response: \x1b[?...c
		const da1ResponsePattern = /^\x1b\[\?[\d;]*c$/;

		// Terminal status report: \x1b[statusn (the reply to DSR CSI 5n).
		// Unlike a cursor position report this shape cannot collide with a key.
		const statusReportPattern = /^\x1b\[\d+n$/;
		const statusPrefixPattern = /^\x1b\[[\d;]*$/u;
		const statusBufferPattern = /^\x1b\[[\d;]*n?$/u;

		// Private CSI partial: \x1b[?<digits/semicolons>... — incomplete probe response
		// that the StdinBuffer flushed before the terminator arrived (split across
		// stdin reads). Used to reassemble DA1, kitty, and Mode 2031 replies.
		const privateCsiPartialPattern = /^\x1b\[\?[\d;]*$/;

		// Forward individual sequences to the input handler
		this.#stdinBuffer.on("data", (sequence: string) => {
			const pendingDrain = this.#pendingOutputDrain;
			if (pendingDrain) {
				if (statusReportPattern.test(sequence)) {
					this.#finishOutputDrain(true);
					return;
				}
				if (pendingDrain.buffer || statusPrefixPattern.test(sequence)) {
					pendingDrain.buffer += sequence;
					if (!statusBufferPattern.test(pendingDrain.buffer) || pendingDrain.buffer.length > 32) {
						pendingDrain.buffer = "";
					} else if (statusReportPattern.test(pendingDrain.buffer)) {
						this.#finishOutputDrain(true);
						return;
					} else if (statusPrefixPattern.test(pendingDrain.buffer)) {
						return;
					}
				}
			} else if (this.#lateOutputDrains > 0) {
				if (statusReportPattern.test(sequence)) {
					this.#consumeLateOutputDrain();
					return;
				}
				if (this.#lateOutputDrainBuffer || statusPrefixPattern.test(sequence)) {
					this.#lateOutputDrainBuffer += sequence;
					if (statusReportPattern.test(this.#lateOutputDrainBuffer)) {
						this.#consumeLateOutputDrain();
						return;
					}
					if (statusPrefixPattern.test(this.#lateOutputDrainBuffer) && this.#lateOutputDrainBuffer.length <= 32) {
						return;
					}
					this.#lateOutputDrainBuffer = "";
				}
			}
			// Reassemble split private CSI responses (DA1, kitty keyboard, Mode 2031).
			// When the terminal writes the response slowly enough that the StdinBuffer's
			// flush timeout elapses mid-sequence, the prefix `\x1b[?<digits>` arrives as
			// one event and the tail `;...<terminator>` arrives as individual character
			// events that would otherwise leak into the prompt as keystrokes. See #1238.
			// Reassembly is keyed on the reply's shape, not on `#pendingDa1Sentinels`:
			// replies the terminal still owed after a counter reset (stop()/start()
			// around a foreground command) otherwise leaked into the editor one
			// character at a time. No keystroke can produce this prefix.
			if (this.#privateCsiResponseBuffer || privateCsiPartialPattern.test(sequence)) {
				if (this.#privateCsiResponseBuffer && sequence.startsWith("\x1b")) {
					// New escape arrived mid-reassembly — abandon partial and re-process the new sequence.
					this.#privateCsiResponseBuffer = "";
				} else {
					this.#privateCsiResponseBuffer += sequence;
					// Cap accumulator to defend against runaway partials if the terminator never arrives.
					if (this.#privateCsiResponseBuffer.length > 256) {
						this.#privateCsiResponseBuffer = "";
						return;
					}
					const lastChar = this.#privateCsiResponseBuffer.at(-1)!;
					const lastCode = lastChar.charCodeAt(0);
					if (lastCode >= 0x40 && lastCode <= 0x7e) {
						// Terminator byte arrived. Fall through to the pattern checks with the
						// reassembled sequence so the existing DA1/kitty/Mode 2031 handlers run.
						sequence = this.#privateCsiResponseBuffer;
						this.#privateCsiResponseBuffer = "";
					} else if (!privateCsiPartialPattern.test(this.#privateCsiResponseBuffer)) {
						// Diverged from a valid private CSI prefix (unexpected byte). Drop the
						// probe noise we ate; do not forward to the input handler.
						this.#privateCsiResponseBuffer = "";
						return;
					} else {
						// Still accumulating.
						return;
					}
				}
			}

			// Check for Kitty protocol response (only if not already enabled)
			if (!this.#kittyProtocolActive) {
				const match = sequence.match(kittyResponsePattern);
				if (match) {
					if (this.#modifyOtherKeysTimeout) {
						clearTimeout(this.#modifyOtherKeysTimeout);
						this.#modifyOtherKeysTimeout = undefined;
					}
					this.#kittyProtocolActive = true;
					setKittyProtocolActive(true);

					// Enable Kitty keyboard protocol (push flags)
					// Flag 1 = disambiguate escape codes
					// Flag 2 = report event types (press/repeat/release)
					// Flag 4 = report alternate keys
					this.#safeWrite("\x1b[>7u");
					return; // Don't forward protocol response to TUI
				}
			}

			// DA1 response: swallow our sentinel reply regardless of whether OSC 11
			// already succeeded. Other terminal probes should never see these replies.
			if (da1ResponsePattern.test(sequence) && this.#pendingDa1Sentinels > 0) {
				this.#pendingDa1Sentinels--;
				const negativeEvidence = this.#osc11Pending;
				const queuedSource = this.#osc11QueuedSource;
				this.#osc11QueuedSource = undefined;
				if (negativeEvidence) {
					// DA1 arrived before OSC 11: this cycle proved OSC 11 unsupported.
					// Stop futile polling, but retain one stronger Mode 2031 push request.
					this.#osc11Pending = false;
					this.#osc11ResponseBuffer = "";
					this.#clearOsc11QueryWatchdog();
					this.#retireOsc11Poll();
					if (queuedSource === "mode2031" && !this.#dead) {
						this.#startOsc11Query();
					}
				} else if (queuedSource && !this.#dead) {
					// A positive OSC reply arrived first. The delayed sentinel only
					// closes that successful cycle, so preserve its single follow-up.
					this.#startOsc11Query();
				}
				return;
			}

			// OSC 11 replies can be split if the stdin buffer flushes a partial sequence.
			// Accumulate fragments until the BEL/ST terminator arrives, then parse once.
			// If a new escape sequence arrives (not the ST terminator), abort buffering
			// and forward it as normal input so user keystrokes are never swallowed.
			if (this.#osc11ResponseBuffer || sequence.startsWith("\x1b]11;")) {
				if (this.#osc11ResponseBuffer && sequence.startsWith("\x1b") && sequence !== "\x1b\\") {
					// New escape sequence arrived mid-buffer — not an OSC 11 continuation.
					this.#osc11ResponseBuffer = "";
					// Fall through to normal input handling below.
				} else {
					this.#osc11ResponseBuffer += sequence;
					const osc11Match = this.#osc11ResponseBuffer.match(osc11ResponsePattern);
					if (osc11Match) {
						const [, rHex, gHex, bHex] = osc11Match;
						this.#osc11ResponseBuffer = "";
						if (!this.#osc11Pending) return;
						this.#osc11Pending = false;
						this.#clearOsc11QueryWatchdog();
						this.#handleOsc11Response(rHex!, gHex!, bHex!);
						return;
					}
					// Bound the reassembly buffer. A real reply is <= ~25 bytes; if the
					// terminator is dropped or mangled (multiplexer, TERM=dumb) an unbounded
					// buffer swallows every following keystroke and freezes input. Past the
					// cap, abandon reassembly and let the sequence fall through as input.
					if (this.#osc11ResponseBuffer.length > 64) {
						this.#osc11Pending = false;
						this.#osc11ResponseBuffer = "";
						this.#clearOsc11QueryWatchdog();
					} else {
						return;
					}
				}
			}

			// Mode 2031 change notification: re-query OSC 11 with 100ms debounce
			// (Neovim convention — coalesces rapid notifications during transitions)
			const appearanceMatch = sequence.match(appearanceDsrPattern);
			if (appearanceMatch) {
				this.#retireOsc11Poll();
				if (this.#mode2031DebounceTimer) clearTimeout(this.#mode2031DebounceTimer);
				this.#mode2031DebounceTimer = setTimeout(() => {
					this.#mode2031DebounceTimer = undefined;
					this.#queryBackgroundColor("mode2031");
				}, 100);
				return;
			}
			// Defensive backstop. A capability-probe reply reaching this point arrived
			// outside its pending-query window, so none of the handlers above consumed
			// it. These shapes are never user input, and paste content never reaches
			// this handler, so dropping is always safe.
			if (isUnsolicitedProbeReply(sequence) || isForeignCursorPositionReport(sequence)) {
				return;
			}
			if (this.#inputHandler) {
				this.#inputHandler(sequence);
			}
		});

		// Re-wrap paste content with bracketed paste markers for existing editor handling
		this.#stdinBuffer.on("paste", (content: string) => {
			if (this.#inputHandler) {
				this.#inputHandler(`\x1b[200~${content}\x1b[201~`);
			}
		});

		// Handler that pipes stdin data through the buffer
		this.#stdinDataHandler = (data: string | Buffer) => {
			this.#stdinBuffer!.process(data);
		};
	}

	/**
	 * Send OSC 11 background color query followed by DA1 sentinel.
	 * DA1 avoids indefinite hangs: if DA1 response arrives before OSC 11,
	 * the terminal does not support OSC 11.
	 */
	#queryBackgroundColor(source: Osc11QuerySource): void {
		if (this.#dead) return;
		// Queue if an OSC 11 query is in flight or its DA1 sentinel has not yet
		// been consumed. Mode 2031 push evidence outranks a periodic poll.
		if (this.#osc11Pending || this.#pendingDa1Sentinels > 0) {
			if (source === "mode2031" || (source === "poll" && this.#osc11QueuedSource === undefined)) {
				this.#osc11QueuedSource = source;
			}
			return;
		}
		this.#startOsc11Query();
	}

	/**
	 * Re-assert raw mode before writing a capability probe.
	 *
	 * `start()` enables raw mode once and never re-checks it. A foreground child
	 * that inherits the real tty (ssh, sudo, a pager, anything that dies before
	 * restoring termios) can leave it in cooked mode while the OSC 11 poll keeps
	 * firing every 2s. The kernel then echoes the terminal's replies to the
	 * screen and line-buffers them, so they never reach the stdin parser at all -
	 * the probe-reply reassembly in #handleSequence cannot help - and each tick
	 * appends another `\x1b]11;rgb:...\x07\x1b[?62;22;52c` pair to the display
	 * while keystrokes stall in the line buffer.
	 */
	#ensureRawModeForProbe(): boolean {
		if (!this.#started || this.#dead) return false;
		if (!process.stdin.isTTY) return true;
		if (typeof process.stdin.setRawMode !== "function") return false;
		try {
			if (process.platform === "win32") {
				// `isRaw` and setRawMode() both trust the runtime's last requested mode,
				// so a repeated setRawMode(true) is a no-op. Console mode changes apply
				// immediately, so cycling forces a real apply without a drain wait.
				process.stdin.setRawMode(false);
				process.stdin.setRawMode(true);
				// setRawMode() resets console input flags. Restore VT input so
				// modified keys keep arriving as escape sequences after self-healing.
				this.#enableWindowsVTInput();
			} else if (process.stdin.isRaw) {
				// The runtime believes the tty is raw, so setRawMode(true) would be a
				// no-op even after a child changed termios directly. Do not cycle
				// through setRawMode(false): on Unix each call is tcsetattr(TCSADRAIN),
				// which waits for queued output in cooked+ECHO mode. A terminal that
				// stopped reading (screen lock, display sleep) and then resumes answers
				// queued probes inside that wait, and the kernel echoes the replies over
				// the composer (#7373). Re-apply raw mode from the live termios with
				// TCSANOW instead; this is a no-op when the tty is already raw.
				reassertRawTty(process.stdin.fd);
			} else {
				// The runtime does not consider the tty raw, so this is a real apply.
				process.stdin.setRawMode(true);
			}
			return true;
		} catch {
			// Do not write a probe into a tty whose input mode is unknown. A later
			// poll can retry if the terminal becomes usable again.
			return false;
		}
	}

	#startOsc11Query(): void {
		if (!this.#ensureRawModeForProbe()) return;
		this.#osc11Pending = true;
		this.#osc11ResponseBuffer = "";
		this.#pendingDa1Sentinels++;
		this.#safeWrite("\x1b]11;?\x07"); // OSC 11 query (BEL terminated)
		this.#safeWrite("\x1b[c"); // DA1 sentinel
		this.#stdinBuffer?.noteProbeIssued();
		this.#armOsc11QueryWatchdog();
	}

	/**
	 * OSC 11 pending-query watchdog. If neither the OSC 11 reply nor its DA1
	 * sentinel comes back (dropped by a multiplexer or a TERM=dumb host),
	 * #osc11Pending / #pendingDa1Sentinels latch forever: #queryBackgroundColor
	 * stops re-querying and the reassembly branch swallows keystrokes.
	 * Force-resolve the cycle after a bounded wait so the state machine self-heals.
	 */
	#armOsc11QueryWatchdog(): void {
		this.#clearOsc11QueryWatchdog();
		this.#osc11QueryWatchdog = setTimeout(() => {
			this.#osc11QueryWatchdog = undefined;
			if (this.#dead) return;
			if (!this.#osc11Pending && this.#pendingDa1Sentinels === 0) return;
			const queuedSource = this.#osc11QueuedSource;
			this.#osc11QueuedSource = undefined;
			this.#osc11Pending = false;
			this.#osc11ResponseBuffer = "";
			this.#pendingDa1Sentinels = 0;
			if (queuedSource && !this.#dead) {
				this.#startOsc11Query();
			}
		}, 1000);
		this.#osc11QueryWatchdog.unref?.();
	}

	#clearOsc11QueryWatchdog(): void {
		if (this.#osc11QueryWatchdog) {
			clearTimeout(this.#osc11QueryWatchdog);
			this.#osc11QueryWatchdog = undefined;
		}
	}
	/**
	 * Parse an OSC 11 background color response and compute BT.601 luminance.
	 * Handles 1-, 2-, 3-, and 4-digit XParseColor hex components.
	 */
	#handleOsc11Response(rHex: string, gHex: string, bHex: string): void {
		const normalize = (hex: string): number => {
			const value = parseInt(hex, 16);
			if (Number.isNaN(value)) return 0;
			const max = 16 ** hex.length - 1;
			return max > 0 ? value / max : 0;
		};
		const luminance = 0.299 * normalize(rHex) + 0.587 * normalize(gHex) + 0.114 * normalize(bHex);
		const mode: TerminalAppearance = luminance < 0.5 ? "dark" : "light";
		if (mode === this.#appearance) return;
		this.#appearance = mode;
		for (const cb of this.#appearanceCallbacks) {
			try {
				cb(mode);
			} catch {
				/* ignore callback errors */
			}
		}
	}

	/**
	 * Start periodic OSC 11 re-queries for terminals without Mode 2031 (Warp, Alacritty, WezTerm).
	 * Self-disables once Mode 2031 fires (push-based is better than polling).
	 */
	#startOsc11Poll(): void {
		this.#stopOsc11Poll();
		if (!this.#started || this.#dead || !this.#osc11PollWanted || this.#osc11PollRetired) return;
		this.#osc11PollTimer = setInterval(() => {
			if (this.#dead) {
				this.#stopOsc11Poll();
				return;
			}
			this.#queryBackgroundColor("poll");
		}, 2_000);
		this.#osc11PollTimer.unref();
	}

	#stopOsc11Poll(): void {
		if (this.#osc11PollTimer) {
			clearInterval(this.#osc11PollTimer);
			this.#osc11PollTimer = undefined;
		}
	}

	#retireOsc11Poll(): void {
		this.#osc11PollRetired = true;
		this.#stopOsc11Poll();
	}

	/**
	 * Query terminal for Kitty keyboard protocol support and enable if available.
	 *
	 * Sends CSI ? u to query current flags. If terminal responds with CSI ? <flags> u,
	 * it supports the protocol and we enable it with CSI > 1 u.
	 *
	 * The response is detected in setupStdinBuffer's data handler, which properly
	 * handles the case where the response arrives split across multiple stdin events.
	 */
	#queryAndEnableKittyProtocol(): void {
		this.#setupStdinBuffer();
		process.stdin.on("data", this.#stdinDataHandler!);
		// Leave the keyboard in its default mode when enhanced input protocols are
		// disabled. Android Termius (and similar terminals) break IME/Hangul
		// composition when the Kitty keyboard protocol or modifyOtherKeys is active,
		// committing every intermediate composing jamo/syllable. Skipping the query
		// and the modifyOtherKeys fallback restores normal IME composition.
		if (!keyboardEnhancementEnabled()) {
			return;
		}
		this.#safeWrite("\x1b[?u");
		this.#stdinBuffer?.noteProbeIssued();
		// Windows Terminal and Apple Terminal do not implement the Kitty keyboard
		// protocol, so the query above never activates it there. They do honor the
		// modifyOtherKeys fallback below — but that mode breaks CJK/Hangul IME
		// composition: Alt+Enter (and other chords) bypass the IME commit, so the
		// syllable still being composed is never delivered to the app and the
		// action fires on empty text (e.g. queue-message no-ops unless the user
		// types a trailing space to force a commit first). Skip the fallback on
		// these terminals; legacy encodings still deliver Alt+Enter (ESC CR) and
		// the newline chords, and IME composition works again. Opt back in with
		// GJC_TUI_KEYBOARD_PROTOCOL=0 disabling all enhancement, or force-enable
		// elsewhere if a Kitty-capable terminal appears.
		if (process.platform === "win32" || isAppleTerminal()) {
			return;
		}
		this.#modifyOtherKeysTimeout = setTimeout(() => {
			this.#modifyOtherKeysTimeout = undefined;
			if (this.#kittyProtocolActive || this.#modifyOtherKeysActive) {
				return;
			}
			this.#safeWrite("\x1b[>4;2m");
			this.#modifyOtherKeysActive = true;
		}, 150);
	}

	async drainPendingInput(maxMs = 1000, idleMs = 50): Promise<void> {
		let lastDataTime = Date.now();
		const onData = () => {
			lastDataTime = Date.now();
		};

		process.stdin.on("data", onData);
		const endTime = Date.now() + maxMs;

		try {
			while (true) {
				const now = Date.now();
				const timeLeft = endTime - now;
				if (timeLeft <= 0) break;
				if (now - lastDataTime >= idleMs) break;
				const { promise, resolve } = Promise.withResolvers<void>();
				setTimeout(resolve, Math.min(idleMs, timeLeft));
				await promise;
			}
		} finally {
			process.stdin.removeListener("data", onData);
		}
	}

	async drainInput(maxMs = 1000, idleMs = 50): Promise<void> {
		if (this.#kittyProtocolActive) {
			// Disable Kitty keyboard protocol first so any late key releases
			// do not generate new Kitty escape sequences.
			this.#safeWrite("\x1b[<u");
			this.#kittyProtocolActive = false;
			setKittyProtocolActive(false);
		}
		if (this.#modifyOtherKeysTimeout) {
			clearTimeout(this.#modifyOtherKeysTimeout);
			this.#modifyOtherKeysTimeout = undefined;
		}
		if (this.#modifyOtherKeysActive) {
			this.#safeWrite("\x1b[>4;0m");
			this.#modifyOtherKeysActive = false;
		}

		const previousHandler = this.#inputHandler;
		this.#inputHandler = undefined;

		let lastDataTime = Date.now();
		const onData = () => {
			lastDataTime = Date.now();
		};

		process.stdin.on("data", onData);
		const endTime = Date.now() + maxMs;

		try {
			while (true) {
				const now = Date.now();
				const timeLeft = endTime - now;
				if (timeLeft <= 0) break;
				if (now - lastDataTime >= idleMs) break;
				await new Promise(resolve => setTimeout(resolve, Math.min(idleMs, timeLeft)));
			}
		} finally {
			process.stdin.removeListener("data", onData);
			this.#inputHandler = previousHandler;
		}
	}

	stop(): void {
		// Unregister from emergency cleanup
		if (activeTerminal === this) {
			activeTerminal = null;
		}

		if (this.#clearProgressTimer()) {
			this.#safeWrite(TERMINAL_PROGRESS_CLEAR_SEQUENCE);
		}

		// Leave the alternate screen before restoring terminal modes so the normal
		// buffer (and its native scrollback) is visible again at exit.
		if (this.#alternateScreenActive) {
			this.#alternateScreenActive = false;
			this.#safeWrite("\x1b[?1049l");
		}

		// Disable bracketed paste mode
		this.#started = false;
		this.#mouseEnabled = false;
		this.#safeWrite("\x1b[?2004l");
		this.#safeWrite("\x1b[?1000l");
		this.#safeWrite("\x1b[?1002l");
		this.#safeWrite("\x1b[?1006l");
		this.#safeWrite("\x1b[?1007l");

		// Disable Mode 2031 appearance change notifications
		this.#safeWrite("\x1b[?2031l");
		this.#stopOsc11Poll();
		if (this.#mode2031DebounceTimer) {
			clearTimeout(this.#mode2031DebounceTimer);
			this.#mode2031DebounceTimer = undefined;
		}
		this.#appearanceCallbacks = [];
		this.#osc11Pending = false;
		this.#osc11QueuedSource = undefined;
		this.#osc11ResponseBuffer = "";
		this.#privateCsiResponseBuffer = "";
		this.#pendingDa1Sentinels = 0;
		this.#finishOutputDrain(false);

		// Disable Kitty keyboard protocol if not already done by drainInput()
		if (this.#kittyProtocolActive) {
			this.#safeWrite("\x1b[<u");
			this.#kittyProtocolActive = false;
			setKittyProtocolActive(false);
		}
		if (this.#modifyOtherKeysTimeout) {
			clearTimeout(this.#modifyOtherKeysTimeout);
			this.#modifyOtherKeysTimeout = undefined;
		}
		if (this.#modifyOtherKeysActive) {
			this.#safeWrite("\x1b[>4;0m");
			this.#modifyOtherKeysActive = false;
		}

		this.#restoreWindowsVTInput();
		// Clean up StdinBuffer
		if (this.#stdinBuffer) {
			this.#stdinBuffer.destroy();
			this.#stdinBuffer = undefined;
		}

		// Remove event handlers
		if (this.#stdinDataHandler) {
			process.stdin.removeListener("data", this.#stdinDataHandler);
			this.#stdinDataHandler = undefined;
		}
		this.#inputHandler = undefined;
		this.#appearance = undefined;
		if (this.#resizeHandler) {
			process.stdout.removeListener("resize", this.#resizeHandler);
			this.#resizeHandler = undefined;
		}
		this.#scheduleStdoutErrorHandlerCleanup();
		this.#scheduleStdinErrorHandlerCleanup();

		// Pause stdin to prevent any buffered input (e.g., Ctrl+D) from being
		// re-interpreted after raw mode is disabled. This fixes a race condition
		// where Ctrl+D could close the parent shell over SSH.
		process.stdin.pause();

		// Restore raw mode state
		if (process.stdin.setRawMode) {
			process.stdin.setRawMode(this.#wasRaw);
		}
		flushTerminalOutput();
	}

	#scheduleStdoutErrorHandlerCleanup(): void {
		if (!this.#stdoutErrorHandler) return;
		if (this.#stdoutErrorHandlerCleanupTimer) clearTimeout(this.#stdoutErrorHandlerCleanupTimer);
		// Terminal restore writes above can fail asynchronously after stop() returns
		// when an SSH/Windows Terminal PTY disappears. Keep the stdout error listener
		// armed briefly so late EIO/EPIPE events mark the terminal unavailable instead
		// of surfacing as uncaught exceptions that kill the tmux pane.
		this.#stdoutErrorHandlerCleanupTimer = setTimeout(() => {
			if (this.#stdoutErrorHandler) {
				unsubscribeFromStdoutErrors(this.#stdoutErrorHandler);
				this.#stdoutErrorHandler = undefined;
			}
			this.#stdoutErrorHandlerCleanupTimer = undefined;
		}, STDOUT_ERROR_HANDLER_GRACE_MS);
		this.#stdoutErrorHandlerCleanupTimer.unref?.();
	}

	#scheduleStdinErrorHandlerCleanup(): void {
		if (!this.#stdinErrorHandler) return;
		if (this.#stdinErrorHandlerCleanupTimer) clearTimeout(this.#stdinErrorHandlerCleanupTimer);
		// stdin.pause() below does not cancel a read already in flight, so a PTY
		// that vanishes during teardown still delivers EIO after stop() returns.
		// Keep the listener armed for the same grace window as stdout.
		this.#stdinErrorHandlerCleanupTimer = setTimeout(() => {
			if (this.#stdinErrorHandler) {
				unsubscribeFromStdinErrors(this.#stdinErrorHandler);
				this.#stdinErrorHandler = undefined;
			}
			this.#stdinErrorHandlerCleanupTimer = undefined;
		}, STDIN_ERROR_HANDLER_GRACE_MS);
		this.#stdinErrorHandlerCleanupTimer.unref?.();
	}

	write(data: string): void {
		this.#safeWrite(data);
	}

	#safeWrite(data: string): void {
		if (this.#dead) return;
		if (this.#writeLogPath) {
			try {
				fs.appendFileSync(this.#writeLogPath, data, { encoding: "utf8" });
			} catch {
				// Ignore logging errors
			}
		}
		// Skip control sequences when stdout isn't a TTY (piped output, tests, log
		// files). They serve no purpose there and would surface as visible noise.
		if (!process.stdout.isTTY) return;
		if (
			!process.stdout.writable ||
			process.stdout.destroyed ||
			process.stdout.closed ||
			process.stdout.writableEnded
		) {
			this.#markUnavailable(undefined, "stdout-closed");
			return;
		}
		try {
			writeTerminalOutput(data);
			if (terminalWriterIsDead()) this.#markUnavailable(undefined, "writer-dead");
		} catch (err) {
			this.#markUnavailable(err, "write");
		}
	}

	#markUnavailable(err: unknown, operation: string): void {
		if (this.#dead) return;
		this.#dead = true;
		this.#clearProgressTimer();
		this.#stopOsc11Poll();
		if (this.#mode2031DebounceTimer) {
			clearTimeout(this.#mode2031DebounceTimer);
			this.#mode2031DebounceTimer = undefined;
		}
		if (this.#modifyOtherKeysTimeout) {
			clearTimeout(this.#modifyOtherKeysTimeout);
			this.#modifyOtherKeysTimeout = undefined;
		}
		this.#appendDetachDebugEvent(operation, err);
	}

	#appendDetachDebugEvent(operation: string, err: unknown): void {
		if (!this.#detachLogPath) return;
		const error = err instanceof Error ? err : undefined;
		const code =
			typeof (err as { code?: unknown } | undefined)?.code === "string" ? (err as { code: string }).code : undefined;
		const line = JSON.stringify({
			at: new Date().toISOString(),
			operation,
			code,
			name: error?.name,
			message: error?.message,
		});
		try {
			fs.appendFileSync(this.#detachLogPath, `${line}\n`, { encoding: "utf8" });
		} catch {
			// Ignore debug logging errors; the terminal is already unavailable.
		}
	}

	get available(): boolean {
		if (terminalWriterIsDead()) this.#markUnavailable(undefined, "writer-dead");
		return !this.#dead;
	}

	get columns(): number {
		return resolveTerminalColumns();
	}

	get rows(): number {
		return resolveTerminalRows();
	}

	moveBy(lines: number): void {
		if (lines > 0) {
			// Move down
			this.#safeWrite(`\x1b[${lines}B`);
		} else if (lines < 0) {
			// Move up
			this.#safeWrite(`\x1b[${-lines}A`);
		}
		// lines === 0: no movement
	}

	hideCursor(): void {
		this.#safeWrite("\x1b[?25l");
	}

	showCursor(): void {
		this.#safeWrite("\x1b[?25h");
	}

	clearLine(): void {
		this.#safeWrite("\x1b[K");
	}

	clearFromCursor(): void {
		this.#safeWrite("\x1b[J");
	}

	clearScreen(): void {
		this.#safeWrite("\x1b[H\x1b[0J"); // Move to home (1,1) and clear from cursor to end
	}

	setTitle(title: string): void {
		// OSC 0;title BEL - set terminal window title
		this.#safeWrite(`\x1b]0;${title}\x07`);
	}

	setProgress(active: boolean): void {
		if (active) {
			this.#safeWrite(TERMINAL_PROGRESS_ACTIVE_SEQUENCE);
			if (!this.#progressTimer) {
				this.#progressTimer = setInterval(() => {
					this.#safeWrite(TERMINAL_PROGRESS_ACTIVE_SEQUENCE);
				}, TERMINAL_PROGRESS_KEEPALIVE_MS);
				this.#progressTimer.unref?.();
			}
		} else {
			this.#clearProgressTimer();
			this.#safeWrite(TERMINAL_PROGRESS_CLEAR_SEQUENCE);
		}
	}

	#clearProgressTimer(): boolean {
		if (!this.#progressTimer) return false;
		clearInterval(this.#progressTimer);
		this.#progressTimer = undefined;
		return true;
	}
}
