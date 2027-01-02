/**
 * Minimal TUI implementation with differential rendering
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import {
	$flag,
	$pickflag,
	getDebugLogPath,
	logger,
	onDefaultTabWidthChange,
	redactCrashSecrets,
} from "@gajae-code/utils";
import { getKeybindings } from "./keybindings";
import { isKeyRelease, matchesKey } from "./keys";
import { renderMetrics } from "./metrics";
import { type PaneRect, PaneViewport } from "./pane";
import type { HostResizeState, Terminal } from "./terminal";
import {
	encodeKittyPlacement,
	encodeKittyPlacementDelete,
	extractKittyPlacementRecords,
	extractKittyPlacementReferences,
	ImageProtocol,
	isImageProtocolForced,
	isUnderTerminalMultiplexer,
	isUnderTmux,
	type KittyPlacementGeometry,
	type KittyPlacementReference,
	restoreKittyImagesAfterClear,
	SIXEL_FALLBACK_PLACEHOLDER,
	setCellDimensions,
	setTerminalImageProtocol,
	TERMINAL,
} from "./terminal-capabilities";
import {
	type CopyRowAnnotation,
	Ellipsis,
	emittedLineWidths,
	extractCopyRowAnnotation,
	extractSegments,
	isPrintableAscii,
	normalizeTerminalOutput,
	retainCopyAnnotations,
	sliceByColumn,
	sliceWithWidth,
	splitCopyAnnotations,
	stripCopyApcs,
	truncateLinesToWidth,
	truncateToWidth,
	visibleWidth,
	visibleWidths,
} from "./utils";
export type CellRect = Readonly<{ column: number; row: number; width: number; height: number }>;
export type RasterLeaseToken = Readonly<{ ownerId: string; generation: number; rect: CellRect }>;
export type RasterLeaseInvalidatedNotification = Readonly<{
	type: "raster-lease-invalidated";
	queueId: number;
	token: RasterLeaseToken;
	cause:
		| "intersecting-generic-output"
		| "full-redraw"
		| "resize"
		| "terminal-loss"
		| "capability-loss"
		| "mode-off"
		| "dispose"
		| "explicit"
		| "manual-viewport";
	eraseAck: TerminalOutputAck;
}>;
export type RasterLeaseRequest = Readonly<{
	ownerId: string;
	rect: CellRect;
	erase: Readonly<{ type: "raster-erase"; bytes: Uint8Array }>;
	onInvalidated?: (notice: RasterLeaseInvalidatedNotification) => void;
}>;
export type TerminalOutputOperation =
	| Readonly<{ type: "generic-render"; rect: CellRect; bytes: Uint8Array }>
	| Readonly<{ type: "generic-full-redraw"; rect: CellRect; bytes: Uint8Array }>
	| Readonly<{
			type: "raster-multipart-batch";
			records: readonly Uint8Array[];
			prefix?: Uint8Array;
			afterPrefix?: () => Promise<boolean>;
			/** Synchronous freshness gate evaluated immediately before terminal output. */
			shouldWrite?: () => boolean;
			replayPrefix?: Uint8Array;
			suffix?: Uint8Array;
			abortSuffix?: Uint8Array;
			restoreCursorVisibility?: boolean;
	  }>
	| Readonly<{ type: "raster-erase"; bytes: Uint8Array }>
	| Readonly<{ type: "raster-probe"; bytes: Uint8Array }>
	| Readonly<{
			type: "queued-output";
			bytes: Uint8Array;
			shouldWrite?: () => boolean;
			/** Runs synchronously at the terminal write boundary after a successful write. */
			onWritten?: () => void;
	  }>;
export type TerminalOutputAck = Readonly<{
	queueId: number;
	operation: TerminalOutputOperation["type"];
	status: "written" | "stale-token" | "revoked" | "failed";
	token?: RasterLeaseToken;
}>;
export type LifecycleCleanupAck = Readonly<{ attempted: number; written: number; stillPending: number }>;
export type RasterLeaseAcquireResult =
	| Readonly<{ status: "acquired"; token: RasterLeaseToken }>
	| Readonly<{
			status: "rejected";
			reason: "invalid-geometry" | "terminal-unavailable" | "owner-conflict" | "manual-viewport";
	  }>;

const SEGMENT_RESET = "\x1b[0m";
/**
 * Per-line terminator written at the end of every non-image line. Closes both
 * SGR state and any in-flight OSC 8 hyperlink so styles/links cannot bleed
 * across lines in scrollback. Applied by {@link TUI.#applyLineResets} before
 * diffing so the latest frame mirrors emitted bytes.
 */
const LINE_TERMINATOR = "\x1b[0m\x1b]8;;\x07";
const MOUSE_SELECTION_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const TERMINAL_TOKEN = /\x1b(?:\[[0-?]*[ -/]*[@-~]|[\]_P^X][\s\S]*?(?:\x07|\x1b\\)|[\s\S])?|[^\x1b]+/gu;

/**
 * Last OSC 8 control in effect at `column`, including ones emitted right before
 * that cell. `extractSegments` drops non-SGR controls on its split boundary, so
 * the splice re-emits this to keep a link open (or closed) across it.
 */
function hyperlinkAt(line: string, column: number): string {
	if (!line.includes("\x1b]8;")) return "";
	let hyperlink = "";
	let cell = 0;
	for (const [token] of line.matchAll(TERMINAL_TOKEN)) {
		if (token.startsWith("\x1b]8;")) {
			hyperlink = token;
			continue;
		}
		const width = visibleWidth(token);
		if (width > 0 && cell + width > column) break;
		cell += width;
	}
	return hyperlink;
}
/** Discrete mouse-wheel notch size in terminal rows (xterm/less-style). */
export const DEFAULT_WHEEL_LINES = 3;
/** Row step cadence while a held drag rests on the transcript edge. */
const MOUSE_AUTO_SCROLL_INTERVAL_MS = 50;
/**
 * Repeat clicks on the same cell within this window escalate char -> word -> line
 * selection. SGR mouse reports carry no click counter, so the escalation is timed
 * here the way a terminal emulator would time its own native selection.
 */
export const DEFAULT_MULTI_CLICK_INTERVAL_MS = 400;
/** Graphemes that bound a double-click word selection. Mirrors the xterm.js `wordSeparator` default. */
const WORD_SEPARATORS = new Set([" ", "\t", "(", ")", "[", "]", "{", "}", "'", '"', "`", ","]);
/** CSI 6 terminal-cell dimensions beyond this cannot produce a safe pet raster. */
const MAX_CELL_DIMENSION_PX = 512;

/** DA1 (`CSI ? … c`) and XTSMGRAPHICS (`CSI ? … S`) replies to the sixel probe. */
const DEVICE_REPORT_PATTERN = /^\x1b\[\?[\d;]*[cS]$/u;

function stripTerminalControls(text: string): string {
	return Bun.stripANSI(text)
		.replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/gu, "")
		.replace(/\x1b[P_^X][\s\S]*?\x1b\\/gu, "")
		.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|[@-_])/gu, "")
		.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/gu, "");
}
const CSI_PARAMETER = (value: number): boolean => value >= 0x30 && value <= 0x3f;
const CSI_INTERMEDIATE = (value: number): boolean => value >= 0x20 && value <= 0x2f;
const CSI_FINAL = (value: number): boolean => value >= 0x40 && value <= 0x7e;

function csiEnd(bytes: string, start: number): number | undefined {
	for (let index = start; index < bytes.length; index += 1) {
		const value = bytes.charCodeAt(index);
		if (CSI_FINAL(value)) return index;
		if (!CSI_PARAMETER(value) && !CSI_INTERMEDIATE(value)) return undefined;
	}
	return undefined;
}

/**
 * Remove component-owned erase controls and incomplete CSI fragments before
 * persistent bytes enter a shared render transaction. Erase controls cannot
 * repair native scrollback; dropping only the control preserves surrounding text
 * and keeps later frames renderable.
 */
function stripTerminalEraseControls(bytes: string): string {
	let nextEsc = bytes.indexOf("\x1b");
	let nextCsi8 = bytes.indexOf("\x9b");
	if (nextEsc === -1 && nextCsi8 === -1) return bytes;

	let sanitized = "";
	let spanStart = 0;
	const length = bytes.length;
	while (nextEsc !== -1 || nextCsi8 !== -1) {
		const isEightBitCsi = nextCsi8 !== -1 && (nextEsc === -1 || nextCsi8 < nextEsc);
		const index = isEightBitCsi ? nextCsi8 : nextEsc;
		let resumeAt: number;
		if (!isEightBitCsi && index === length - 1) {
			sanitized += bytes.slice(spanStart, index);
			spanStart = length;
			break;
		}
		if (!isEightBitCsi && bytes.charCodeAt(index + 1) !== 0x5b) {
			resumeAt = index + 1;
		} else {
			const start = isEightBitCsi ? index + 1 : index + 2;
			const end = csiEnd(bytes, start);
			if (end === undefined) {
				// Drop the CSI introducer and its complete parameter/intermediate prefix.
				// If an invalid delimiter follows, revisit it as ordinary text.
				let next = start;
				while (next < length) {
					const nextValue = bytes.charCodeAt(next);
					if (!CSI_PARAMETER(nextValue) && !CSI_INTERMEDIATE(nextValue)) break;
					next += 1;
				}
				sanitized += bytes.slice(spanStart, index);
				spanStart = next;
				resumeAt = next;
			} else {
				const final = bytes.charCodeAt(end);
				if (final === 0x4a || final === 0x4b) {
					sanitized += bytes.slice(spanStart, index);
					spanStart = end + 1;
				}
				resumeAt = end + 1;
			}
		}
		if (nextEsc !== -1 && nextEsc < resumeAt) nextEsc = bytes.indexOf("\x1b", resumeAt);
		if (nextCsi8 !== -1 && nextCsi8 < resumeAt) nextCsi8 = bytes.indexOf("\x9b", resumeAt);
	}
	return spanStart === 0 ? bytes : sanitized + bytes.slice(spanStart);
}

/** @internal Exposed for differential unit tests and benchmarks. */
export const __stripTerminalEraseControlsForTest = stripTerminalEraseControls;
type InputListenerResult = { consume?: boolean; data?: string } | undefined;
type InputListener = (data: string) => InputListenerResult;
/** Observes non-clear input held by host-history paging before it is replayed. */
type QueuedInputListener = (data: string) => void;
type PostRenderEmission = {
	payload: string;
	onWritten?: () => void;
};

/**
 * Component interface - all components must implement this
 */
export type MouseEvent = {
	kind: "wheel" | "click" | "drag" | "release";
	direction?: -1 | 1;
	button?: 0;
	/** Terminal cell coordinates, one-based. */
	x: number;
	y: number;
	/** Focused-overlay cell coordinates, one-based when dispatched to an overlay. */
	localX?: number;
	localY?: number;
};

type OverlayMouseBounds = {
	row: number;
	col: number;
	width: number;
	height: number;
	termWidth: number;
	termHeight: number;
};

export type MouseSelectionPoint = {
	line: number;
	column: number;
};

/** One full-screen shell frame rendered while the alternate screen is active. */
export interface TuiShellView {
	/** Full-screen base lines. The main pane rectangle is overlaid by the live TUI tree when present. */
	lines: readonly string[];
	/** Region where the live component tree is painted, or null to hide it. */
	mainPane: PaneRect | null;
	/** Optional cursor for shell-owned content, in 0-based terminal cells. */
	cursor?: { row: number; col: number } | null;
}

/** Mouse target resolved against the current shell layout. Coordinates are 1-based terminal cells. */
export interface TuiShellHit {
	region: "main" | "chrome";
	mainPane: PaneRect | null;
	/** 0-based coordinates inside the main pane when region is "main". */
	localX: number;
	localY: number;
	x: number;
	y: number;
}

/** Host interface used by the coding-agent shell while the TUI owns the alternate screen. */
export interface TuiShellHost {
	view(width: number, height: number): TuiShellView;
	/** Return true when the key was consumed; false routes it to the TUI focused component. */
	handleInput(data: string): boolean;
	/** Whether shell chrome currently owns ordinary input and must outrank Main's focused UI. */
	ownsInput?(): boolean;
	/** Return true when the mouse event was consumed. */
	handleMouse?(event: MouseEvent, hit: TuiShellHit): boolean;
	onResize?(width: number, height: number): void;
}
/** Granularity a manual selection extends by: single click, double click, triple click. */
type MouseSelectionMode = "char" | "word" | "line";

const SGR_MOUSE_EVENT_PATTERN = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/;
const CELL_SIZE_RESPONSE_PATTERN = /^\x1b\[6;(\d+);(\d+)t$/;

/** Parse xterm SGR mouse reports for wheel, left-click, drag, and release events. */
export function parseSgrMouseEvent(data: string): MouseEvent | undefined {
	if (data.length < 9 || data.charCodeAt(0) !== 0x1b || data.charCodeAt(1) !== 0x5b || data.charCodeAt(2) !== 0x3c) {
		return undefined;
	}
	const match = SGR_MOUSE_EVENT_PATTERN.exec(data);
	if (!match) return undefined;
	const button = Number(match[1]);
	const x = Number(match[2]);
	const y = Number(match[3]);
	const terminator = match[4];
	if (![button, x, y].every(Number.isSafeInteger) || x < 1 || y < 1) return undefined;

	const baseButton = button & 3;
	if (button & 64) {
		if (terminator !== "M") return undefined;
		if (baseButton === 0) return { kind: "wheel", direction: -1, x, y };
		if (baseButton === 1) return { kind: "wheel", direction: 1, x, y };
		return undefined;
	}
	if (baseButton !== 0) return undefined;
	if (terminator === "m") return { kind: "release", button: 0, x, y };
	if (button & 32) return { kind: "drag", button: 0, x, y };
	return { kind: "click", button: 0, x, y };
}

export interface Component {
	/**
	 * Render the component to lines for the given viewport width
	 * @param width - Current viewport width
	 * @returns Array of strings, each representing a line
	 */
	render(width: number): string[];

	/**
	 * Whether this component's rendered rows are settled and may be committed to
	 * native terminal scrollback. Unsettled components (for example a running tool
	 * card) stay in the live viewport until their final height is known. Defaults
	 * to settled when omitted.
	 */
	isTranscriptSettled?(): boolean;

	/**
	 * Whether this component is showing temporary bottom chrome that must stay
	 * viewport-only and restore cleanly when it closes (for example an autocomplete
	 * popup or a transient dialog).
	 */
	isTemporaryBottomChromeActive?(): boolean;
	/** Keep this unsettled component in transcript order instead of moving it to the live tail. */
	retainsTranscriptPosition?(): boolean;

	/** Opt into moving the original preview after intervening settled output. */
	moveToTranscriptTail?(): void;
	/** Component-owned substitute rows when a live preview would obscure durable history. */
	renderTranscriptStatus?(width: number, rendered: readonly string[]): string | readonly string[];
	/** True when settling this live component can remove its preview rows entirely. */
	previewMayDisappear?(): boolean;

	/**
	 * Optional handler for keyboard input when component has focus
	 */
	handleInput?(data: string): void;

	/** Optional handler for terminal mouse events when component has focus. */
	handleMouse?(event: MouseEvent): void;

	/** Optional handler for mouse-wheel events when this focused overlay owns the cell. */
	handleWheel?(event: MouseEvent): void;

	/**
	 * If true, component receives key release events (Kitty protocol).
	 * Default is false - release events are filtered out.
	 */
	wantsKeyRelease?: boolean;
	/**
	 * Optional monotonic revision for renderer-level subtree reuse. Components that
	 * expose this MUST advance it whenever render output can change without a
	 * width change. Unversioned components are always rendered normally.
	 */
	getRenderRevision?(): bigint;

	/**
	 * Invalidate any cached rendering state.
	 * Called when theme changes or when component needs to re-render from scratch.
	 */
	invalidate(): void;

	/**
	 * Optional cleanup hook. Called once when the component is permanently
	 * removed from the tree via removeChild/clear/dispose. Implementations MUST
	 * be idempotent. Components meant to be re-added should be detached, not
	 * removed/cleared.
	 */
	dispose?(): void;
}

/**
 * Interface for components that can receive focus and display a hardware cursor.
 * When focused, the component should emit CURSOR_MARKER at the cursor position
 * in its render output. TUI will find this marker and position the hardware
 * cursor there for proper IME candidate window positioning.
 */
export interface Focusable {
	/** Set by TUI when focus changes. Component should emit CURSOR_MARKER when true. */
	focused: boolean;
}

/** Type guard to check if a component implements Focusable */
export function isFocusable(component: Component | null): component is Component & Focusable {
	return component !== null && "focused" in component;
}

/**
 * Cursor position marker - APC (Application Program Command) sequence.
 * This is a zero-width escape sequence that terminals ignore.
 * Components emit this at the cursor position when focused.
 * TUI finds and strips this marker, then positions the hardware cursor there.
 */
export const CURSOR_MARKER = "\x1b_pi:c\x07";

export { visibleWidth };

/** Durable source identifier for a semantically anchored viewport row. */
export type ViewportAnchorId = string;
/** Immutable renderer-owned details of the most recently rendered viewport. */
export interface TuiViewportObservation {
	transcriptCapacity: number;
	pinBoundary: { row: number; pinned: boolean };
	manualHistory: boolean;
	newOutputNoticeVisible: boolean;
	outputRevision: string | null;
	focused: boolean;
	cursor: { row: number; col: number; visible: boolean } | null;
	selection: { start: MouseSelectionPoint; end: MouseSelectionPoint } | null;
	semanticAnchor: (ViewportAnchorRow & { frameRow: number }) | null;
}

export interface ViewportAnchorRow {
	id: ViewportAnchorId;
	graphemeStart: number;
	graphemeEnd: number;
	cellStart: number;
	cellEnd: number;
}

export interface ViewportAnchorRender {
	lines: string[];
	anchors: Array<ViewportAnchorRow | null>;
	/** Keep the transcript tail against the pinned composer, even after the preview settles. */
	alignTail?: boolean;
	/** Live suffix and its compact replacement. A bottom-aligned side pane
	 * may need to recompose some preceding rows without changing their left lane. */
	preview?: {
		start: number;
		compact: string[];
		rewind?: number;
		paddingDelta?: number;
		/** False when any component uses its full, transient rows instead of a stable summary. */
		backed?: boolean;
		/** True when settlement may remove the preview rows entirely. */
		mayDisappear?: boolean;
	};
	/** Rows above a bottom-aligned transcript when the adjacent pane is taller. */
	lanePadding?: number;
	/** Available even if the final tool settles in the same frame as a pane toggle. */
	laneWidth?: number;
}

export interface ViewportAnchorProvider extends Component {
	renderWithViewportAnchors(width: number): ViewportAnchorRender;
}

export interface ViewportAnchorSource {
	id: ViewportAnchorId;
}

/** Identity and monotonic revision of the logical output producer. */
export type ViewportOutputSource = {
	identity: string;
	revision: bigint;
};
export interface ViewportAnchorSourceRenderer extends Component {
	renderWithViewportAnchorSource(width: number, source: ViewportAnchorSource): ViewportAnchorRender;
}

export function isViewportAnchorProvider(component: Component): component is ViewportAnchorProvider {
	if (!("renderWithViewportAnchors" in component) || typeof component.renderWithViewportAnchors !== "function") {
		return false;
	}
	return !(
		component instanceof Container &&
		component.renderWithViewportAnchors === Container.prototype.renderWithViewportAnchors &&
		component.render !== Container.prototype.render
	);
}

export function isViewportAnchorSourceRenderer(component: Component): component is ViewportAnchorSourceRenderer {
	return (
		"renderWithViewportAnchorSource" in component && typeof component.renderWithViewportAnchorSource === "function"
	);
}

export function renderComponentWithViewportAnchors(component: Component, width: number): ViewportAnchorRender {
	if (isViewportAnchorProvider(component)) {
		const rendered = component.renderWithViewportAnchors(width);
		if (rendered.anchors.length !== rendered.lines.length) {
			throw new Error(
				`Viewport anchor provider returned ${rendered.anchors.length} anchors for ${rendered.lines.length} lines`,
			);
		}
		return rendered;
	}
	const lines = component.render(width);
	const result: ViewportAnchorRender = { lines, anchors: lines.map(() => null) };
	// A leaf that owns a preview lifecycle stays attached after settlement.
	// Containers only forwarding child state derive alignment from their tail.
	if (component.isTranscriptSettled && component.isTranscriptSettled !== Container.prototype.isTranscriptSettled) {
		result.alignTail = true;
	}
	if (component.isTranscriptSettled?.() === false) {
		const status = component.renderTranscriptStatus?.(width, lines);
		result.preview = {
			start: 0,
			compact: status === undefined ? [] : typeof status === "string" ? [status] : status.slice(),
			backed: status !== undefined,
			...(component.previewMayDisappear?.() === true ? { mayDisappear: true } : {}),
		};
	}
	return result;
}

export function renderComponentWithViewportAnchorSource(
	component: Component,
	width: number,
	source: ViewportAnchorSource,
): ViewportAnchorRender {
	if (!isViewportAnchorSourceRenderer(component)) {
		throw new TypeError("Viewport anchor sources require renderer-owned row metadata");
	}
	const rendered = component.renderWithViewportAnchorSource(width, source);
	if (rendered.anchors.length !== rendered.lines.length) {
		throw new Error(
			`Viewport anchor source renderer returned ${rendered.anchors.length} anchors for ${rendered.lines.length} lines`,
		);
	}
	return rendered;
}

/**
 * Anchor position for overlays
 */
export type OverlayAnchor =
	| "center"
	| "top-left"
	| "top-right"
	| "bottom-left"
	| "bottom-right"
	| "top-center"
	| "bottom-center"
	| "left-center"
	| "right-center";

/**
 * Margin configuration for overlays
 */
export interface OverlayMargin {
	top?: number;
	right?: number;
	bottom?: number;
	left?: number;
}

/** Value that can be absolute (number) or percentage (string like "50%") */
export type SizeValue = number | `${number}%`;

/** Parse a SizeValue into absolute value given a reference size */
function parseSizeValue(value: SizeValue | undefined, referenceSize: number): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	// Parse percentage string like "50%"
	const match = value.match(/^(\d+(?:\.\d+)?)%$/);
	if (match) {
		const percent = Number.parseFloat(match[1]);
		if (!Number.isFinite(percent)) return undefined;
		const parsed = Math.floor((referenceSize * percent) / 100);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
}

function finiteNumber(value: number | undefined, fallback: number): number {
	return value !== undefined && Number.isFinite(value) ? value : fallback;
}

function finiteNonNegative(value: number | undefined, fallback = 0): number {
	return Math.max(0, finiteNumber(value, fallback));
}

const DISABLED_ENV_VALUES = new Set(["0", "false", "off", "no"]);

function envIsEnabled(value: string | undefined): boolean {
	const normalized = value?.trim().toLowerCase();
	return normalized !== undefined && normalized.length > 0 && !DISABLED_ENV_VALUES.has(normalized);
}
function isWindowsTerminalSession(env: Record<string, string | undefined> = Bun.env): boolean {
	return envIsEnabled(env.WT_SESSION) || env.TERM_PROGRAM === "Windows_Terminal";
}

/**
 * Detect terminal multiplexers where scrollback clearing and height-change
 * redraws are hostile. Delegates to the shared capability predicate so the
 * renderer and graphics-protocol selection agree on what counts as a
 * multiplexed host.
 */
function isMultiplexerSession(env: Record<string, string | undefined> = Bun.env): boolean {
	return isUnderTerminalMultiplexer(env as NodeJS.ProcessEnv);
}

/**
 * Startup sixel capability probe policy (pure; exported for tests):
 * - Never probe when PI_FORCE_IMAGE_PROTOCOL is set — an explicit
 *   configuration (including "off") is authoritative.
 * - Never probe inside a terminal multiplexer: tmux advertises DA1 ";4"
 *   whenever it was compiled with sixel support, regardless of whether the
 *   attached client terminal can render sixel, so a positive reply is not
 *   end-to-end evidence. Graphics under a multiplexer are strictly opt-in
 *   via PI_FORCE_IMAGE_PROTOCOL=sixel.
 * - Probe Windows Terminal (>=1.22 renders sixel but exposes no env marker).
 */
export function shouldProbeSixelCapability(
	env: NodeJS.ProcessEnv = Bun.env,
	platform: NodeJS.Platform = process.platform,
): boolean {
	if (isImageProtocolForced()) return false;
	if (isUnderTerminalMultiplexer(env)) return false;
	return platform === "win32" && Boolean(env.WT_SESSION?.trim());
}

function isViewportSensitiveHost(
	env: Record<string, string | undefined>,
	platform: NodeJS.Platform,
	includeNativeWindows: boolean,
	includeProcessTerminal: boolean,
): boolean {
	const underMultiplexer = isMultiplexerSession(env);
	if (underMultiplexer) {
		// Preserve the documented opt-in for the legacy clear/replay path. This
		// must take precedence over the process-terminal capability because tmux
		// and screen sessions commonly expose a real process terminal as well.
		return !envIsEnabled(env.PI_TUI_LEGACY_MULTIPLEXER_FULL_RENDER);
	}
	return isWindowsTerminalSession(env) || includeProcessTerminal || (includeNativeWindows && platform === "win32");
}
/**
 * True when repainting only the live viewport is safer than clearing/replaying
 * the full transcript. Real process terminals are viewport-sensitive because
 * their native scrollback position is not observable by the renderer. Native
 * Windows console hosts are also recognized from platform identity when that
 * process-terminal capability is unavailable.
 */
export function shouldUseViewportRepaintForHost(
	env: Record<string, string | undefined> = Bun.env,
	platform: NodeJS.Platform = process.platform,
	options: { includeNativeWindows?: boolean; includeProcessTerminal?: boolean } = {},
): boolean {
	const includeNativeWindows = options.includeNativeWindows ?? true;
	const includeProcessTerminal = options.includeProcessTerminal ?? false;
	return isViewportSensitiveHost(env, platform, includeNativeWindows, includeProcessTerminal);
}

/**
 * Viewport-repaint host gate resolved against a terminal's reported capability.
 *
 * `includeNativeWindows` exists so a Windows console host that cannot report
 * `isProcessTerminal` is still recognized from platform identity. It is a
 * fallback, so it must not outrank a terminal that has answered: a terminal
 * reporting `false` is not a native console host, and letting win32 override it
 * gives every non-process terminal on Windows — embedders, pipes, and the
 * render regression suite — viewport-repaint semantics. Those hosts then never
 * replay durable history, so contracted rows survive as duplicates.
 */
export function shouldUseViewportRepaintForTerminal(
	isProcessTerminal: boolean | undefined,
	env: Record<string, string | undefined> = Bun.env,
	platform: NodeJS.Platform = process.platform,
): boolean {
	return shouldUseViewportRepaintForHost(env, platform, {
		includeNativeWindows: isProcessTerminal !== false,
		includeProcessTerminal: isProcessTerminal === true,
	});
}

/**
 * Options for overlay positioning and sizing.
 * Values can be absolute numbers or percentage strings (e.g., "50%").
 */
export interface OverlayOptions {
	// === Sizing ===
	/** Width in columns, or percentage of terminal width (e.g., "50%") */
	width?: SizeValue;
	/** Minimum width in columns */
	minWidth?: number;
	/** Maximum height in rows, or percentage of terminal height (e.g., "50%") */
	maxHeight?: SizeValue;

	// === Positioning - anchor-based ===
	/** Anchor point for positioning (default: 'center') */
	anchor?: OverlayAnchor;
	/** Horizontal offset from anchor position (positive = right) */
	offsetX?: number;
	/** Vertical offset from anchor position (positive = down) */
	offsetY?: number;

	// === Positioning - percentage or absolute ===
	/** Row position: absolute number, or percentage (e.g., "25%" = 25% from top) */
	row?: SizeValue;
	/** Column position: absolute number, or percentage (e.g., "50%" = centered horizontally) */
	col?: SizeValue;

	// === Margin from terminal edges ===
	/** Margin from terminal edges. Number applies to all sides. */
	margin?: OverlayMargin | number;

	// === Visibility ===
	/**
	 * Control overlay visibility based on terminal dimensions.
	 * If provided, overlay is only rendered when this returns true.
	 * Called each render cycle with current terminal dimensions.
	 */
	visible?: (termWidth: number, termHeight: number) => boolean;
}

/**
 * Handle returned by showOverlay for controlling the overlay
 */
export interface OverlayHandle {
	/** Permanently remove the overlay (cannot be shown again) */
	hide(): void;
	/** Temporarily hide or show the overlay */
	setHidden(hidden: boolean): void;
	/** Check if overlay is temporarily hidden */
	isHidden(): boolean;
}

/**
 * Monotonic version bumped whenever any Container mutates its child list.
 * Invalidates cross-tree membership caches (e.g. TUI.#focusedInAnchorCache)
 * in O(1) time without ancestor pointers.
 */
let globalContainerTreeVersion = 0;

const trackContainerTreeMutation = (): void => {
	globalContainerTreeVersion += 1;
};

class TrackedChildren extends Array<Component> {
	readonly #notify: () => void;

	static get [Symbol.species](): ArrayConstructor {
		return Array;
	}

	constructor(notify: () => void, items: readonly Component[] = []) {
		super();
		this.#notify = notify;
		for (const item of items) Array.prototype.push.call(this, item);
	}

	override push(...items: Component[]): number {
		if (items.length === 0) return this.length;
		const length = super.push(...items);
		this.#notify();
		return length;
	}

	override pop(): Component | undefined {
		if (this.length === 0) return undefined;
		const value = super.pop();
		this.#notify();
		return value;
	}

	override shift(): Component | undefined {
		if (this.length === 0) return undefined;
		const value = super.shift();
		this.#notify();
		return value;
	}

	override unshift(...items: Component[]): number {
		if (items.length === 0) return this.length;
		const length = super.unshift(...items);
		this.#notify();
		return length;
	}

	override splice(start: number, deleteCount?: number, ...items: Component[]): Component[] {
		const before = this.length;
		const removed = deleteCount === undefined ? super.splice(start) : super.splice(start, deleteCount, ...items);
		if (removed.length > 0 || items.length > 0 || this.length !== before) this.#notify();
		return removed;
	}

	override sort(compareFn?: (a: Component, b: Component) => number): this {
		super.sort(compareFn);
		if (this.length > 1) this.#notify();
		return this;
	}

	override reverse(): this {
		super.reverse();
		if (this.length > 1) this.#notify();
		return this;
	}

	override fill(value: Component, start?: number, end?: number): this {
		super.fill(value, start, end);
		if (this.length > 0) this.#notify();
		return this;
	}

	override copyWithin(target: number, start: number, end?: number): this {
		super.copyWithin(target, start, end);
		if (this.length > 0) this.#notify();
		return this;
	}
}

/**
 * Container - a component that contains other components
 */
export class Container implements ViewportAnchorProvider {
	#disposed = false;
	#viewportAnchorSources = new Map<Component, ViewportAnchorSource>();
	#renderRevision = 0n;
	#children: Component[] = new TrackedChildren(() => this.#markChildrenMutation());

	get children(): Component[] {
		return this.#children;
	}

	set children(value: Component[]) {
		this.#children = new TrackedChildren(() => this.#markChildrenMutation(), value);
		this.#markChildrenMutation();
	}

	#markChildrenMutation(): void {
		trackContainerTreeMutation();
		this.#advanceRenderRevision();
	}

	#advanceRenderRevision(): void {
		this.#renderRevision += 1n;
	}

	getRenderRevision(): bigint {
		return this.#renderRevision;
	}

	addChild(component: Component): void {
		this.children.push(component);
		globalContainerTreeVersion += 1;
		this.#advanceRenderRevision();
	}

	removeChild(component: Component): void {
		const index = this.children.indexOf(component);
		if (index !== -1) {
			this.children.splice(index, 1);
			this.#viewportAnchorSources.delete(component);
			component.dispose?.();
			globalContainerTreeVersion += 1;
			this.#advanceRenderRevision();
		}
	}

	/** Remove a child without disposing it (for detach-then-readd reuse). */
	detachChild(component: Component): void {
		const index = this.children.indexOf(component);
		if (index !== -1) {
			this.children.splice(index, 1);
			this.#viewportAnchorSources.delete(component);
			globalContainerTreeVersion += 1;
			this.#advanceRenderRevision();
		}
	}

	/**
	 * Non-disposing parentage query: is `component` still a live direct child?
	 *
	 * Callers that park a component here and later move it elsewhere must ask
	 * this instead of consulting their own bookkeeping — `clear()`/`dispose()`
	 * tear children down without notifying anyone. Disposal is terminal: a
	 * disposed child, or a child of a disposed container, is never live.
	 */
	hasLiveChild(component: Component): boolean {
		if (this.#disposed) return false;
		if (component instanceof Container && component.#disposed) return false;
		return this.children.includes(component);
	}

	clear(): void {
		for (const child of this.children) child.dispose?.();
		this.children = [];
		this.#viewportAnchorSources.clear();
		globalContainerTreeVersion += 1;
		this.#advanceRenderRevision();
	}

	/** Remove all children without disposing them (for detach-then-readd reuse). */
	detachAll(): void {
		this.children = [];
		this.#viewportAnchorSources.clear();
		globalContainerTreeVersion += 1;
		this.#advanceRenderRevision();
	}

	/** Replace direct children without disposing reusable components. */
	replaceChildren(children: Component[]): void {
		this.children = children;
		this.#viewportAnchorSources.clear();
		globalContainerTreeVersion += 1;
		this.#advanceRenderRevision();
	}

	/** Propagate unsettled transcript state from nested children. */
	isTranscriptSettled(): boolean {
		for (const child of this.children) {
			if (child.isTranscriptSettled?.() === false) return false;
		}
		return true;
	}

	/** Registers a direct child as eligible for semantic viewport anchoring. */
	setViewportAnchorSource(component: Component, source: ViewportAnchorSource | null): void {
		if (source !== null && !isViewportAnchorSourceRenderer(component)) {
			throw new TypeError("Viewport anchor sources require renderer-owned row metadata");
		}
		if (source === null) this.#viewportAnchorSources.delete(component);
		else this.#viewportAnchorSources.set(component, source);
		this.#advanceRenderRevision();
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		for (const child of this.children) child.dispose?.();
		this.#viewportAnchorSources.clear();
		this.#advanceRenderRevision();
	}

	invalidate(): void {
		for (const child of this.children) child.invalidate?.();
		this.#advanceRenderRevision();
	}

	render(width: number): string[] {
		return this.renderWithViewportAnchors(width).lines;
	}

	renderWithViewportAnchors(width: number): ViewportAnchorRender {
		width = Math.max(1, width);
		let preview: ViewportAnchorRender["preview"];
		let alignTail = false;
		const prepared = this.prepareTranscriptTail(width, null);
		const lines: string[] = [];
		const anchors: Array<ViewportAnchorRow | null> = [];
		for (const child of this.children) {
			const source = this.#viewportAnchorSources.get(child);
			const rendered =
				prepared?.get(child) ??
				(source === undefined
					? safeRenderComponentWithViewportAnchors(child, width, "container-child")
					: safeRenderComponentWithViewportAnchorSource(child, width, source, "container-anchor-child"));
			if (rendered.lines.length) alignTail = rendered.alignTail === true;
			if (rendered.preview) {
				const previousPreview = preview;
				const childPreviewRows =
					rendered.preview.compact.length > 0
						? rendered.preview.compact
						: rendered.lines.slice(rendered.preview.start);
				preview = {
					start: previousPreview?.start ?? lines.length + rendered.preview.start,
					compact: previousPreview ? previousPreview.compact.concat(childPreviewRows) : childPreviewRows,
					rewind: previousPreview?.rewind ?? rendered.preview.rewind,
					paddingDelta: previousPreview?.paddingDelta ?? rendered.preview.paddingDelta,
					backed: previousPreview?.backed !== false && rendered.preview.backed !== false,
					...(previousPreview?.mayDisappear === true || rendered.preview.mayDisappear === true
						? { mayDisappear: true }
						: {}),
				};
			} else if (preview && rendered.lines.length > 0) {
				preview = undefined;
			}
			for (let index = 0; index < rendered.lines.length; index++) {
				lines.push(rendered.lines[index]);
				anchors.push(rendered.anchors[index] ?? null);
			}
		}
		const result: ViewportAnchorRender = { lines, anchors };
		if (preview) result.preview = preview;
		if (alignTail) result.alignTail = true;
		return result;
	}

	/** Keep live cards after durable siblings without leaving a marker in history.
	 * Retain the same instances, anchor registrations and relative call order. */
	prepareTranscriptTail(width: number, pinned: Component | null): Map<Component, ViewportAnchorRender> | undefined {
		const boundary = pinned === null ? -1 : this.children.indexOf(pinned);
		const end = boundary < 0 ? this.children.length : boundary;
		for (let index = 0; index < end; index++) {
			if (this.children[index]?.retainsTranscriptPosition?.()) return;
		}
		let first = 0;
		while (first < end - 1) {
			const child = this.children[first];
			if (child.moveToTranscriptTail && child.isTranscriptSettled?.() === false) break;
			first++;
		}
		if (first >= end - 1) return;
		let prepared: Map<Component, ViewportAnchorRender> | undefined;
		// Probe from the tail. Empty placeholders do not count as intervening output.
		for (let last = end - 1; last > first; last--) {
			const sibling = this.children[last];
			if (sibling.isTranscriptSettled?.() === false) continue;
			const source = this.#viewportAnchorSources.get(sibling);
			const rendered =
				source === undefined
					? safeRenderComponentWithViewportAnchors(sibling, width, "transcript-sibling")
					: safeRenderComponentWithViewportAnchorSource(sibling, width, source, "container-anchor-child");
			prepared ??= new Map();
			prepared.set(sibling, rendered);
			if (!rendered.lines.length) continue;
			const live: Component[] = [];
			const settled: Component[] = [];
			for (let index = first; index <= last; index++) {
				const child = this.children[index];
				if (child.moveToTranscriptTail && child.isTranscriptSettled?.() === false) live.push(child);
				else settled.push(child);
			}
			// Do not run component code while the child list is partially reordered.
			let write = first;
			for (const child of settled) this.children[write++] = child;
			for (const child of live) this.children[write++] = child;
			globalContainerTreeVersion += 1;
			this.#advanceRenderRevision();
			for (const child of live) {
				try {
					child.moveToTranscriptTail?.();
				} catch (err) {
					const lines = renderFailure(child, "transcript-tail", err);
					// The error belongs to a live child, not to retained history.
					prepared.set(child, {
						lines,
						anchors: lines.map(() => null),
						preview: { start: 0, compact: lines, backed: false },
						alignTail: true,
					});
				}
			}
			break;
		}
		return prepared;
	}
}

const MAX_REPORTED_RENDER_ERRORS = 200;
const renderErrorPrefix = "[render error: ";
const reportedRenderErrors = new Set<string>();

/**
 * Render a component's lines without letting a thrown error escape the frame.
 *
 * The TUI render loop ({@link TUI.#doRender}) runs inside a `nextTick`/`setTimeout`
 * with no try/catch, and the process installs a fail-fast `uncaughtException`
 * handler that exits. So a single component whose `render()` throws (e.g. a tool
 * renderer fed an optional/undefined field) used to take down the whole app —
 * fatal on whatever happened to trigger the frame (a keystroke, resize, or a
 * command such as `/background`). Isolate the failure: log it once, emit a
 * visible fallback line, and keep rendering the rest of the tree.
 */
function renderFailure(component: Component, where: string, err: unknown): string[] {
	const name = component?.constructor?.name ?? "Component";
	const key = `${where}:${name}:${err instanceof Error ? err.message : String(err)}`;
	if (!reportedRenderErrors.has(key)) {
		if (reportedRenderErrors.size >= MAX_REPORTED_RENDER_ERRORS) reportedRenderErrors.clear();
		reportedRenderErrors.add(key);
		logger.error("Component render failed; emitting fallback line", {
			where,
			component: name,
			error: err instanceof Error ? err.message : String(err),
			stack: err instanceof Error ? err.stack : undefined,
		});
	}
	return [`${renderErrorPrefix}${name}]`];
}

let viewportAnchorRenderFailureCount = 0;

function safeRenderComponent(component: Component, width: number, where: string): string[] {
	try {
		return component.render(width).map(stripTerminalEraseControls);
	} catch (err) {
		return renderFailure(component, where, err);
	}
}

function renderFailureResult(component: Component, where: string, err: unknown): ViewportAnchorRender {
	const lines = renderFailure(component, where, err);
	const result: ViewportAnchorRender = { lines, anchors: lines.map(() => null) };
	try {
		const settlementHook = component.isTranscriptSettled;
		if (settlementHook && settlementHook !== Container.prototype.isTranscriptSettled) {
			result.alignTail = true;
		}
		if (settlementHook?.call(component) === false) {
			// A failed live tail is a transient diagnostic until the component recovers.
			result.preview = { start: 0, compact: lines, backed: false };
		}
	} catch {
		return { lines, anchors: lines.map(() => null) };
	}
	return result;
}

function safeRenderComponentWithViewportAnchors(
	component: Component,
	width: number,
	where: string,
): ViewportAnchorRender {
	try {
		return renderComponentWithViewportAnchors(component, width);
	} catch (err) {
		viewportAnchorRenderFailureCount += 1;
		return renderFailureResult(component, where, err);
	}
}

function safeRenderComponentWithViewportAnchorSource(
	component: Component,
	width: number,
	source: ViewportAnchorSource,
	where: string,
): ViewportAnchorRender {
	try {
		return renderComponentWithViewportAnchorSource(component, width, source);
	} catch (err) {
		viewportAnchorRenderFailureCount += 1;
		return renderFailureResult(component, where, err);
	}
}

const EMPTY_NUMBER_SET: ReadonlySet<number> = new Set();

// Count UTF-16 payloads independently even when strings share storage. A single
// oversized row should bypass caching rather than displace a working viewport.
const LINE_CACHE_ENTRY_BYTES = 256 * 1024;
const MIN_LINE_CACHE_ENTRIES = 256;

type GenerationalCacheOptions<V> = {
	maxSize: number;
	maxEntrySize: number;
	sizeCalculation: (value: V, key: string) => number;
	dispose?: (value: V, key: string) => void;
};

/**
 * Zero-overhead 2-generation bounded Map cache (`current` / `previous`).
 * Steady-state hits execute a single `Map.prototype.get()` with no options
 * object, linked-list bookkeeping, or diagnostics channel overhead.
 * Both generation halves stay `<= floor(maxSize / 2)` bytes so total retained
 * bytes never exceed `maxSize`.
 */
class BoundedGenerationalCache<V> {
	readonly maxSize: number;
	readonly #halfMaxSize: number;
	readonly #maxEntrySize: number;
	readonly #sizeCalculation: (value: V, key: string) => number;
	readonly #dispose?: (value: V, key: string) => void;
	#current = new Map<string, V>();
	#previous = new Map<string, V>();
	#currentBytes = 0;
	#previousBytes = 0;
	#halfEntryCap = MIN_LINE_CACHE_ENTRIES >>> 1;

	constructor(options: GenerationalCacheOptions<V>) {
		this.maxSize = options.maxSize;
		this.#halfMaxSize = Math.max(1, Math.floor(options.maxSize / 2));
		this.#maxEntrySize = options.maxEntrySize;
		this.#sizeCalculation = options.sizeCalculation;
		this.#dispose = options.dispose;
	}

	get size(): number {
		return this.#current.size + this.#previous.size;
	}

	get calculatedSize(): number {
		return this.#currentBytes + this.#previousBytes;
	}

	has(key: string): boolean {
		return this.#current.has(key) || this.#previous.has(key);
	}

	get(key: string): V | undefined {
		const hit = this.#current.get(key);
		if (hit !== undefined) return hit;
		const prevHit = this.#previous.get(key);
		if (prevHit === undefined) return undefined;
		const entryBytes = this.#sizeCalculation(prevHit, key);
		this.#previous.delete(key);
		this.#previousBytes -= entryBytes;
		if (
			(this.#currentBytes + entryBytes > this.#halfMaxSize || this.#current.size >= this.#halfEntryCap) &&
			this.#current.size > 0
		) {
			this.#rotate();
		}
		this.#current.set(key, prevHit);
		this.#currentBytes += entryBytes;
		return prevHit;
	}

	/** Ensure `key` is live in the current generation without rewriting on a current-gen hit. */
	ensure(key: string, value: V): void {
		if (this.#current.has(key)) return;
		this.set(key, value);
	}

	set(key: string, value: V): void {
		const entryBytes = this.#sizeCalculation(value, key);
		if (entryBytes > this.#maxEntrySize) {
			this.delete(key);
			return;
		}
		const existingCurrent = this.#current.get(key);
		if (existingCurrent !== undefined) {
			const oldBytes = this.#sizeCalculation(existingCurrent, key);
			if (this.#currentBytes - oldBytes + entryBytes > this.#halfMaxSize && this.#current.size > 1) {
				this.#current.delete(key);
				this.#currentBytes -= oldBytes;
				this.#rotate();
				this.#current.set(key, value);
				this.#currentBytes += entryBytes;
			} else {
				this.#current.set(key, value);
				this.#currentBytes += entryBytes - oldBytes;
			}
			if (existingCurrent !== value) {
				this.#dispose?.(existingCurrent, key);
			}
			return;
		}
		const existingPrev = this.#previous.get(key);
		if (existingPrev !== undefined) {
			this.#previous.delete(key);
			this.#previousBytes -= this.#sizeCalculation(existingPrev, key);
		}
		if (
			(this.#currentBytes + entryBytes > this.#halfMaxSize || this.#current.size >= this.#halfEntryCap) &&
			this.#current.size > 0
		) {
			this.#rotate();
		}
		this.#current.set(key, value);
		this.#currentBytes += entryBytes;
		if (existingPrev !== undefined && existingPrev !== value) {
			this.#dispose?.(existingPrev, key);
		}
	}

	delete(key: string): boolean {
		const existingCurrent = this.#current.get(key);
		if (existingCurrent !== undefined) {
			this.#current.delete(key);
			this.#currentBytes -= this.#sizeCalculation(existingCurrent, key);
			this.#dispose?.(existingCurrent, key);
			return true;
		}
		const existingPrev = this.#previous.get(key);
		if (existingPrev !== undefined) {
			this.#previous.delete(key);
			this.#previousBytes -= this.#sizeCalculation(existingPrev, key);
			this.#dispose?.(existingPrev, key);
			return true;
		}
		return false;
	}

	clear(): void {
		if (this.#dispose && (this.#previous.size > 0 || this.#current.size > 0)) {
			const evictedPrev = this.#previous;
			const evictedCurr = this.#current;
			this.#current = new Map();
			this.#previous = new Map();
			this.#currentBytes = 0;
			this.#previousBytes = 0;
			for (const [k, v] of evictedPrev) this.#dispose(v, k);
			for (const [k, v] of evictedCurr) this.#dispose(v, k);
			return;
		}
		this.#current.clear();
		this.#previous.clear();
		this.#currentBytes = 0;
		this.#previousBytes = 0;
	}

	ensureMinEntryLimit(minEntries: number): void {
		const half = Math.max(1, Math.floor(minEntries / 2));
		if (half > this.#halfEntryCap) this.#halfEntryCap = half;
	}

	trimTo(maxEntries: number): void {
		this.#halfEntryCap = Math.max(1, Math.floor(maxEntries / 2));
		let excess = this.#current.size + this.#previous.size - maxEntries;
		if (excess <= 0) return;
		if (this.#previous.size > 0) {
			if (this.#previous.size <= excess) {
				excess -= this.#previous.size;
				const evicted = this.#previous;
				this.#previous = new Map();
				this.#previousBytes = 0;
				if (this.#dispose) {
					for (const [k, v] of evicted) this.#dispose(v, k);
				}
			} else {
				for (const [k, v] of this.#previous) {
					this.#previous.delete(k);
					this.#previousBytes -= this.#sizeCalculation(v, k);
					this.#dispose?.(v, k);
					if (--excess <= 0) return;
				}
			}
		}
		if (excess > 0) {
			for (const [k, v] of this.#current) {
				this.#current.delete(k);
				this.#currentBytes -= this.#sizeCalculation(v, k);
				this.#dispose?.(v, k);
				if (--excess <= 0) return;
			}
		}
	}

	#rotate(): void {
		const evicted = this.#previous;
		this.#previous = this.#current;
		this.#previousBytes = this.#currentBytes;
		this.#current = new Map();
		this.#currentBytes = 0;
		if (this.#dispose && evicted.size > 0) {
			for (const [k, v] of evicted) this.#dispose(v, k);
		}
	}
}

/** @internal Exposed for unit tests. */
export const __BoundedGenerationalCacheForTest = BoundedGenerationalCache;

type RawAnchorProvenance = {
	raw: string[];
	anchorStart: number;
	anchorLines: string[];
	anchorCleanEnd: number;
};

type LineNormalizationCacheEntry = {
	normalized: string;
	terminated: string;
	width: number | undefined;
	ascii?: boolean;
};

type ViewportAnchorFrame = {
	startRow: number;
	anchors: Array<ViewportAnchorRow | null>;
};

type ManualViewportAnchor = {
	id: ViewportAnchorId;
	graphemeIndex: number;
	cellOffset: number;
	desiredScreenRow: number;
};

type TuiRenderCounterSnapshot = {
	debugRedrawEnvReads: number;
	debugRedrawAppendWrites: number;
	differentialGuardVisibleWidthCalls: number;
	widthReflowScanRows: number;
	widthReflowVisibleWidthCalls: number;
	kittyPlacementScanRows: number;
	kittyPlacementReferenceRows: number;
	eraseControlScanRows: number;
	/** Rows copied into the frame while the render scope is layout-only. */
	layoutAssemblyRows: number;
	/** Off-screen prefix comparisons performed by a layout-only frame. */
	layoutOffscreenPrefixCompares: number;
	/**
	 * Stable prefix rows copied into a fresh layout frame. Zero when the spare prefix is reused.
	 * The fresh slice also copies the viewport window, which is rewritten immediately.
	 */
	layoutPrefixLineCopies: number;
};
type RenderCommitWaiter = {
	resolve: (committed: boolean) => void;
	timer: NodeJS.Timeout;
};

type KittyPlacementOwner = "transcript" | "suffix" | "overlay";

type KittyPlacementSpan = KittyPlacementReference & {
	row: number;
	owner: KittyPlacementOwner;
	geometry?: KittyPlacementGeometry;
	/** Placement was last emitted at a manual viewport position rather than scrolled in scrollback. */
	manualPainted?: boolean;
};

type KittyPlacementRegion = {
	top: number;
	bottom: number;
};

type KittyPlacementDeletePlan = {
	deletedKeys: Set<string>;
	/** Placement spans still represented in the terminal after a delete plus cropped repaint. */
	retainedPlacements: Map<string, KittyPlacementSpan>;
	output: string;
};

function reflowBoundaryText(line: string): string {
	return Bun.stripANSI(line).replace(/\s+/g, "");
}

function reflowContentText(line: string): string {
	return reflowBoundaryText(line).replace(/[\u2500-\u257F]+/g, "");
}

const HOST_RESIZE_QUERY_TIMEOUT_MS = 150;
const HOST_RESIZE_PROBE_WINDOW_MS = 500;
const HOST_RESIZE_GEOMETRY_PROBE_SLOW_MS = 40;
const HOST_RESIZE_GEOMETRY_PROBE_BACKOFF_MS = 2000;

interface HostHistoryFrameMap {
	frontier: number;
	prefix?: string;
	uncertain?: boolean;
}

interface HostHistoryFrameContext {
	previousLines?: string[];
	previousFrontier?: number;
	historySize?: number;
	height?: number;
	fallbackFrontier?: number;
}

/**
 * Map the authoritative tail of host history back onto the rendered frame.
 * Physical rows captured from tmux may wrap differently at the old width and
 * the final history row may be a fragment of a row still split into the
 * viewport, so matching runs over content with padding and box edges removed.
 * A repeated match is accepted only near the position expected from the
 * previous frame and tmux's history size; anything uncertain keeps the earlier
 * frontier logic instead of falling back to zero.
 */
function mapHostHistoryToFrame(
	newLines: string[],
	historyLines: string[],
	leading: number,
	transcriptLineCount: number,
	context?: HostHistoryFrameContext,
): HostHistoryFrameMap {
	const normalize = (line: string): string => reflowContentText(line);
	const limit = Math.max(0, transcriptLineCount - leading);
	if (context?.historySize === 0 && historyLines.length === 0) return { frontier: 0 };
	const emptyHistoryFallback = (): HostHistoryFrameMap => {
		const earlier = context?.fallbackFrontier ?? context?.previousFrontier;
		if (earlier !== undefined) {
			return { frontier: Math.max(0, Math.min(limit, earlier)), uncertain: true };
		}
		return { frontier: limit, uncertain: true };
	};
	const entries: Array<{ rawIndex: number; text: string; start: number; end: number }> = [];
	let stream = "";
	for (let rawIndex = 0; rawIndex < newLines.length; rawIndex++) {
		const text = normalize(newLines[rawIndex] ?? "");
		if (text.length === 0) continue;
		const start = stream.length;
		stream += text;
		entries.push({ rawIndex, text, start, end: stream.length });
	}
	if (entries.length === 0) return emptyHistoryFallback();
	const historyRows: string[] = [];
	for (const line of historyLines) {
		const text = normalize(line);
		if (text.length > 0) historyRows.push(text);
	}
	if (historyRows.length === 0) return emptyHistoryFallback();
	const historyStream = historyRows.join("");
	if (historyStream.length === 0) return emptyHistoryFallback();

	const resultAt = (pos: number): HostHistoryFrameMap => {
		const clamped = Math.max(0, Math.min(stream.length, pos));
		let rawStart = newLines.length;
		let prefix: string | undefined;
		for (const entry of entries) {
			if (clamped <= entry.start) {
				rawStart = entry.rawIndex;
				prefix = undefined;
				break;
			}
			if (clamped < entry.end) {
				rawStart = entry.rawIndex;
				prefix = entry.text.slice(0, clamped - entry.start);
				break;
			}
		}
		const frontier = Math.max(0, Math.min(limit, rawStart - leading));
		return prefix ? { frontier, prefix } : { frontier };
	};
	const unmatched = (): HostHistoryFrameMap => {
		// Matching rows are not proof of a contiguous frontier. A width reflow can
		// preserve an early prefix and diverge later, so keep the uncertain fallback
		// instead of treating a partial row match as committed history.
		return emptyHistoryFallback();
	};

	let expectedEnd = Number.NaN;
	let expectedFrontier = Number.NaN;
	const historySize = context?.historySize;
	const paneHeight = context?.height ?? 0;
	if (historySize !== undefined && historySize > 0 && paneHeight > 0) {
		let contentLength = stream.length;
		if (context?.previousLines) {
			let previousLength = 0;
			for (const line of context.previousLines) previousLength += normalize(line).length;
			if (previousLength > 0) contentLength = previousLength;
		}
		expectedEnd = (contentLength * historySize) / (historySize + paneHeight);
		expectedFrontier = (newLines.length * historySize) / (historySize + paneHeight) - leading;
	} else if (context?.previousFrontier !== undefined) {
		expectedFrontier = context.previousFrontier;
	}
	const tolerance = Math.max(32, stream.length * 0.35);
	const nearExpected = (pos: number): boolean =>
		!Number.isFinite(expectedEnd) || Math.abs(pos - expectedEnd) <= tolerance;
	const rowTolerance = Math.max(2, Math.max(1, newLines.length) * 0.35);
	const nearExpectedRow = (frontier: number): boolean =>
		!Number.isFinite(expectedFrontier) || Math.abs(frontier - expectedFrontier) <= rowTolerance;
	const sameResult = (left: HostHistoryFrameMap, right: HostHistoryFrameMap): boolean =>
		left.frontier === right.frontier && (left.prefix ?? "") === (right.prefix ?? "");
	const selectByExpectation = (positions: number[]): { pos: number; result: HostHistoryFrameMap } | undefined => {
		if (positions.length === 0) return undefined;
		let best: Array<{ pos: number; result: HostHistoryFrameMap }> = [];
		let bestDistance = Number.POSITIVE_INFINITY;
		for (const pos of positions) {
			const result = resultAt(pos);
			const distance = Number.isFinite(expectedFrontier)
				? Math.abs(result.frontier - expectedFrontier)
				: Number.isFinite(expectedEnd)
					? Math.abs(pos - expectedEnd)
					: 0;
			if (distance < bestDistance - 0.0001) {
				bestDistance = distance;
				best = [{ pos, result }];
			} else if (Math.abs(distance - bestDistance) <= 0.0001) {
				if (!best.some(candidate => sameResult(candidate.result, result))) best.push({ pos, result });
			}
		}
		return best.length === 1 ? best[0] : undefined;
	};
	const hasExpectation = Number.isFinite(expectedEnd) || Number.isFinite(expectedFrontier);

	const exactMatches: Array<{ start: number; end: number }> = [];
	let exactSearchTruncated = false;
	let searchFrom = 0;
	while (true) {
		const found = stream.indexOf(historyStream, searchFrom);
		if (found < 0) break;
		if (exactMatches.length >= 512) {
			exactSearchTruncated = true;
			break;
		}
		exactMatches.push({ start: found, end: found + historyStream.length });
		searchFrom = found + 1;
	}
	if (exactSearchTruncated) return unmatched();
	if (exactMatches.length > 0) {
		if (exactMatches.length === 1) return resultAt(exactMatches[0]!.end);
		const selected = selectByExpectation(exactMatches.map(match => match.end));
		if (!selected) {
			if (!hasExpectation && historyLines.length < 256) return resultAt(exactMatches[0]!.end);
			return unmatched();
		}
		if (!hasExpectation && historyLines.length >= 256) return unmatched();
		if (Number.isFinite(expectedFrontier)) {
			if (!nearExpectedRow(selected.result.frontier)) return unmatched();
		} else if (Number.isFinite(expectedEnd) && !nearExpected(selected.pos)) {
			return unmatched();
		}
		return selected.result;
	}

	const lastHistoryRow = historyRows[historyRows.length - 1]!;
	let lowSuffix = 1;
	let highSuffix = historyStream.length;
	let suffixLength = 0;
	while (lowSuffix <= highSuffix) {
		const middle = Math.floor((lowSuffix + highSuffix) / 2);
		if (stream.indexOf(historyStream.slice(-middle)) >= 0) {
			suffixLength = middle;
			lowSuffix = middle + 1;
		} else {
			highSuffix = middle - 1;
		}
	}
	if (suffixLength >= Math.max(3, Math.min(16, lastHistoryRow.length))) {
		const suffix = historyStream.slice(-suffixLength);
		const suffixEnds: number[] = [];
		let suffixSearchTruncated = false;
		let searchFrom = 0;
		while (true) {
			const found = stream.indexOf(suffix, searchFrom);
			if (found < 0) break;
			if (suffixEnds.length >= 512) {
				suffixSearchTruncated = true;
				break;
			}
			suffixEnds.push(found + suffixLength);
			searchFrom = found + 1;
		}
		if (suffixSearchTruncated) return unmatched();
		const bestEnd = suffixEnds[0];
		let selected = bestEnd === undefined ? undefined : selectByExpectation(suffixEnds);
		if (!selected && bestEnd !== undefined && !hasExpectation && historyLines.length < 256) {
			selected = { pos: bestEnd, result: resultAt(bestEnd) };
		}
		if (selected !== undefined) {
			const uniqueStrong = suffixEnds.length === 1 && suffixLength >= 16;
			const coveredSuffix = suffixLength >= historyStream.length * 0.5;
			const allowed = Number.isFinite(expectedFrontier)
				? nearExpectedRow(selected.result.frontier)
				: Number.isFinite(expectedEnd)
					? nearExpected(selected.pos)
					: historyLines.length < 256;
			if ((uniqueStrong || coveredSuffix) && allowed) return selected.result;
		}
	}

	const longestHistoryRow = historyRows.reduce((longest, row) => Math.max(longest, row.length), 0);
	const resyncWindow = Math.max(64, longestHistoryRow * 2);
	const anchorRows: string[] = [];
	for (const row of historyRows) {
		if (row.length < 3) continue;
		if (stream.indexOf(row) >= 0) {
			anchorRows.push(row);
			if (anchorRows.length >= 2) break;
		}
	}
	let bestPos = -1;
	let bestMatched = 0;
	let bestEnded = false;
	let occurrences = 0;
	const consider = (pos: number, matched: number, ended: boolean): void => {
		if (bestPos < 0 || matched > bestMatched) {
			bestPos = pos;
			bestMatched = matched;
			bestEnded = ended;
			return;
		}
		if (matched !== bestMatched) return;
		if (ended && !bestEnded) {
			bestPos = pos;
			bestEnded = true;
			return;
		}
		if (!ended && bestEnded) return;
		if (Number.isFinite(expectedFrontier)) {
			const bestDistance = Math.abs(resultAt(bestPos).frontier - expectedFrontier);
			const distance = Math.abs(resultAt(pos).frontier - expectedFrontier);
			if (distance < bestDistance - 0.0001 || (Math.abs(distance - bestDistance) <= 0.0001 && pos > bestPos)) {
				bestPos = pos;
			}
			return;
		}
		if (Number.isFinite(expectedEnd)) {
			const bestDistance = Math.abs(bestPos - expectedEnd);
			const distance = Math.abs(pos - expectedEnd);
			if (distance < bestDistance - 0.0001 || (Math.abs(distance - bestDistance) <= 0.0001 && pos > bestPos)) {
				bestPos = pos;
			}
			return;
		}
		if (pos > bestPos) bestPos = pos;
	};
	let lastSignificantIndex = -1;
	for (let index = 0; index < historyRows.length; index++) {
		if (historyRows[index]!.length >= 3) lastSignificantIndex = index;
	}
	let anchorSearchTruncated = false;
	for (const anchor of anchorRows) {
		let from = 0;
		while (true) {
			const found = stream.indexOf(anchor, from);
			if (found < 0) break;
			if (occurrences >= 512) {
				anchorSearchTruncated = true;
				break;
			}
			from = found + 1;
			occurrences++;
			let pos = found + anchor.length;
			let matched = anchor.length;
			let started = false;
			let lastMatchedIndex = -1;
			for (let historyIndex = 0; historyIndex < historyRows.length; historyIndex++) {
				const row = historyRows[historyIndex]!;
				if (!started) {
					if (row === anchor) {
						started = true;
						lastMatchedIndex = historyIndex;
					}
					continue;
				}
				if (stream.startsWith(row, pos)) {
					pos += row.length;
					matched += row.length;
					lastMatchedIndex = historyIndex;
					continue;
				}
				if (row.length < 3) continue;
				const windowLimit = Math.min(stream.length, pos + resyncWindow + row.length);
				let occurrence = stream.indexOf(row, pos + 1);
				while (occurrence >= 0 && occurrence <= windowLimit) {
					const after = occurrence + row.length;
					const next = historyRows[historyIndex + 1];
					const nextMatches =
						next === undefined ||
						next.length < 3 ||
						stream.startsWith(next, after) ||
						stream.indexOf(next, after) >= 0;
					if (nextMatches) {
						pos = after;
						matched += row.length;
						lastMatchedIndex = historyIndex;
						break;
					}
					occurrence = stream.indexOf(row, occurrence + 1);
				}
			}
			consider(pos, matched, lastSignificantIndex < 0 || lastMatchedIndex >= lastSignificantIndex);
		}
		if (anchorSearchTruncated) break;
	}
	if (anchorSearchTruncated) return unmatched();
	if (bestPos < 0 || bestMatched < 3) return unmatched();
	const wholeHistory = historyLines.length < 256;
	const strongCoverage = bestMatched >= historyStream.length * 0.5;
	const completeTail = wholeHistory && bestEnded;
	if (!strongCoverage && !completeTail) return unmatched();
	if (Number.isFinite(expectedFrontier)) {
		if (!completeTail && !nearExpectedRow(resultAt(bestPos).frontier)) return unmatched();
	} else if (Number.isFinite(expectedEnd) && !completeTail && !nearExpected(bestPos)) {
		return unmatched();
	}
	return resultAt(bestPos);
}

export const __clipUncommittedLaneRowForTest = clipUncommittedLaneRow;

export const __mapHostHistoryToFrameForTest = mapHostHistoryToFrame;

type LaneHistory = { rows: string[]; top: number; width: number; offset: number };
type AnchoredHandoffState = {
	frameLines: string[];
	frontier: number;
	manualViewportTop: number | undefined;
	height: number;
	pulledPrefixTokens: number | undefined;
	suffixLineCount: number;
};

// Ignore box edges that repeat on every wrapped row and the variable-length
// horizontal fill of a card header. Keep text inside a card in reading order.
function laneText(line: string, width: number): string {
	// The IRC split replaces a Sixel row with text. Compare both forms as
	// the same admitted content without slicing the graphics payload.
	if (TERMINAL.imageProtocol === ImageProtocol.Sixel && TERMINAL.isImageLine(line)) {
		return reflowBoundaryText(SIXEL_FALLBACK_PLACEHOLDER);
	}
	return reflowBoundaryText(sliceByColumn(line, 0, width, false))
		.replace(/^│(.*)│$/u, "$1")
		.replace(/^([┌├└])─+(.*?)─*([┐┤┘])$/u, "$1$2$3");
}

// Match mapped prefixes against the same whitespace-free, box-free content
// representation that mapHostHistoryToFrame uses.
function laneContentText(line: string, width: number): string {
	return laneText(line, width).replace(/[\u2500-\u257F]+/g, "");
}

// Normalize any stored lane prefix, including raw prefixes produced from a
// physical split or handoff, to that same box-free content representation.
function lanePrefixText(prefix: string): string {
	return prefix.replace(/[\u2500-\u257F]+/g, "").replace(/[ \t]+/g, "");
}

// Preserve physical blank rows in both exact and interrupted matches.
// laneContentText removes whitespace, so this cannot collide with a wrapped fragment.
function boundaryText(line: string, width: number): string {
	return laneContentText(line, width) || "\n";
}

function clipUncommittedLaneRow(line: string, width: number, laneWidth: number, prefix: string): string {
	const contentPrefix = lanePrefixText(prefix);
	if (!laneContentText(line, laneWidth).startsWith(contentPrefix)) return line;
	const plain = Bun.stripANSI(sliceByColumn(line, 0, laneWidth, false));
	let end = 0;
	let remaining = contentPrefix.length;
	while (remaining && end < plain.length) {
		const char = plain[end++];
		if (!/\s/.test(char) && !/[\u2500-\u257F]/.test(char)) remaining--;
	}
	// A raw prefix from a physical column split can end on box drawing; consume
	// those trailing edges too instead of leaving an already-archived glyph.
	let trailingBoxes = prefix.match(/[\u2500-\u257F]+$/u)?.[0].length ?? 0;
	while (trailingBoxes > 0 && end < plain.length) {
		const char = plain[end]!;
		if (/[\u2500-\u257F]/.test(char)) {
			end++;
			trailingBoxes--;
		} else if (/\s/.test(char)) {
			end++;
		} else {
			break;
		}
	}
	return sliceByColumn(line, visibleWidth(plain.slice(0, end)), width, false);
}

// A fold can interrupt the prefix but leave the conversation across the
// admission boundary intact. Use text on both sides, excluding the old preview.
function matchLaneBoundary(
	previous: LaneHistory,
	current: LaneHistory,
	row: number,
	fragment: string,
	previewStart: number,
): { row: number; prefix?: string } {
	if (previewStart <= previous.top || previous.top <= previous.offset) return { row };
	const visible = previous.rows
		.slice(previous.top, previewStart)
		.map(line => boundaryText(line, previous.width))
		.join("")
		.slice(fragment.length);
	if (!visible) return { row };
	const remaining = current.rows.slice(row, current.top).map(line => boundaryText(line, current.width));
	const body = remaining.join("");
	let admitted = fragment;
	// Extend through repeated rows until the match is unambiguous.
	for (let i = previous.top - 1; i >= previous.offset; i--) {
		const part = boundaryText(previous.rows[i], previous.width);
		admitted = part + admitted;
		const anchor = admitted + visible;
		const start = body.indexOf(anchor);
		if (start < 0) break;
		if (body.indexOf(anchor, start + 1) >= 0) continue;
		let boundary = start + admitted.length;
		for (const text of remaining) {
			if (boundary < text.length) return { row, prefix: text.slice(0, boundary) };
			boundary -= text.length;
			row++;
			if (!boundary) break;
		}
		break;
	}
	return { row };
}

function mapLaneHistory(
	previous: LaneHistory,
	current: LaneHistory,
	fragment = "",
	previousPreviewStart = previous.top,
): { row: number; prefix?: string; complete: boolean } {
	const fragmentText = lanePrefixText(fragment);
	const committed =
		previous.rows
			.slice(previous.offset, previous.top)
			.map(line => boundaryText(line, previous.width))
			.join("") + fragmentText;
	let matched = 0;
	let row = current.offset;
	while (row < current.top && matched < committed.length) {
		const text = boundaryText(current.rows[row], current.width);
		if (!committed.startsWith(text, matched)) {
			const rest = committed.slice(matched);
			if (text.startsWith(rest)) return { row, prefix: rest, complete: true };
			return { ...matchLaneBoundary(previous, current, row, fragmentText, previousPreviewStart), complete: false };
		}
		matched += text.length;
		row++;
	}
	return { row, complete: matched === committed.length };
}

function findSafeReflowSuffixStart(previousFrameLines: string[], nextFrameLines: string[]): number {
	const previousVisibleRows = previousFrameLines.map(line => Bun.stripANSI(line).replace(/[ \t]+$/g, ""));
	const nextVisibleRows = nextFrameLines.map(line => Bun.stripANSI(line).replace(/[ \t]+$/g, ""));
	for (let index = 0; index < Math.min(previousVisibleRows.length, nextVisibleRows.length); index++) {
		if (
			reflowBoundaryText(previousFrameLines[index]) === reflowBoundaryText(nextFrameLines[index]) &&
			previousVisibleRows[index] !== nextVisibleRows[index]
		) {
			return -1;
		}
	}
	if (previousFrameLines.length === 0) return 0;

	const previousRows = previousFrameLines.map(reflowBoundaryText);
	let lastContentRow = previousRows.length - 1;
	while (lastContentRow >= 0 && previousRows[lastContentRow].length === 0) lastContentRow -= 1;
	if (lastContentRow < 0) {
		for (let index = 0; index < previousFrameLines.length; index++) {
			if (reflowBoundaryText(nextFrameLines[index] ?? "").length > 0) return 0;
		}
		return previousFrameLines.length;
	}
	const trailingEmptyRows = previousRows.length - lastContentRow - 1;
	const hasMeaningfulWhitespace = previousVisibleRows.slice(0, lastContentRow + 1).some(line => /\s/.test(line));
	const previousMeaningfulText = previousVisibleRows.slice(0, lastContentRow + 1).join("");
	const previousText = previousRows.join("");
	// Wrapping can insert physical rows between characters from the prior frame;
	// compare the non-whitespace content as an ordered subsequence.

	const completionBoundaries: number[] = [];
	let boundary = 0;
	for (const row of previousRows) {
		if (row.length === 0) continue;
		boundary += row.length;
		completionBoundaries.push(boundary);
	}

	let matchedLength = 0;
	let matchStartedAt = -1;
	const completedAt: number[] = [];
	for (let index = 0; index < nextFrameLines.length; index++) {
		const rowText = reflowBoundaryText(nextFrameLines[index]);
		const matchedBeforeRow = matchedLength;
		for (let rowOffset = 0; rowOffset < rowText.length && matchedLength < previousText.length; rowOffset++) {
			if (rowText[rowOffset] === previousText[matchedLength]) {
				if (matchedLength === 0) matchStartedAt = index;
				matchedLength += 1;
			}
		}
		while (
			completedAt.length < completionBoundaries.length &&
			matchedLength >= completionBoundaries[completedAt.length]
		) {
			completedAt.push(index);
		}
		// A row that partially matches an old row but includes extra content is an
		// in-place mutation, not a reflow continuation. Completely unmatched
		// nonempty rows before the old frame is consumed are ambiguous too.
		const matchedInRow = matchedLength - matchedBeforeRow;
		if (
			matchedLength < previousText.length &&
			((matchedInRow > 0 && matchedInRow !== rowText.length) ||
				(matchedInRow === 0 && rowText.length > 0 && matchStartedAt < 0))
		)
			return -1;
		if (matchedLength === previousText.length) {
			if (
				(hasMeaningfulWhitespace || nextVisibleRows.slice(0, index + 1).some(line => /\s/.test(line))) &&
				nextVisibleRows.slice(0, index + 1).join("") !== previousMeaningfulText
			)
				return -1;
			// A match that starts after the prior logical frame is necessarily
			// sourced from the appended suffix. It cannot prove that the old
			// frame reflowed; repaint the frame conservatively instead.
			if (matchStartedAt < 0 || matchStartedAt >= previousFrameLines.length) return -1;
			// Completing the final old row before the current row ends is ambiguous:
			// the row may have been mutated in place and wrapped below it.
			if (completedAt.length === completionBoundaries.length && rowText.length > matchedInRow) return -1;
			let trailingMatched = 0;
			while (
				trailingMatched < trailingEmptyRows &&
				index + 1 + trailingMatched < nextFrameLines.length &&
				reflowBoundaryText(nextFrameLines[index + 1 + trailingMatched]).length === 0
			) {
				trailingMatched += 1;
			}
			if (trailingMatched !== trailingEmptyRows) return -1;

			// If the final old row was completed by a continuation row, the
			// completion index already includes that reflow row. Do not advance
			// past it again: the first appended row may itself be wrapped.
			// A trailing final-row exclusion requires direct evidence that the final
			// row itself wrapped. Earlier completion gaps cannot establish that.
			return Math.min(nextFrameLines.length, index + 1 + trailingMatched);
		}
	}
	return -1;
}
function findStableLogicalAppendBoundary(previousFrameLines: string[], nextFrameLines: string[]): number {
	if (previousFrameLines.length === 0 || nextFrameLines.length <= previousFrameLines.length) return -1;
	for (let index = 0; index < previousFrameLines.length; index++) {
		if (nextFrameLines[index] !== previousFrameLines[index]) return -1;
	}
	return previousFrameLines.length;
}
function hasDistinctPostContractionRows(
	latestFrameLines: string[],
	nextFrameLines: string[],
	durableFrameLines: string[],
	nextRawLines: string[],
	durableRawLines: string[],
): boolean {
	if (nextFrameLines.length <= latestFrameLines.length || nextFrameLines.length > durableFrameLines.length)
		return false;
	for (let index = latestFrameLines.length; index < nextFrameLines.length; index += 1) {
		if (nextRawLines[index] !== durableRawLines[index]) return true;
	}
	return false;
}

interface RenderPreparation {
	callback?: () => void;
	generation: number;
	cancel?: () => void;
}

// Keep the public handle outside the enqueue scope: it must capture only the entry,
// not the TUI or the original callback after the entry has been released.
function createPreparationCancellation(entry: RenderPreparation): () => void {
	return () => entry.cancel?.();
}

function cancelNoPreparation(): void {}

function filesystemErrorCode(error: unknown): string | undefined {
	if (error === null || typeof error !== "object" || !("code" in error)) return undefined;
	return typeof error.code === "string" ? error.code : undefined;
}

// JSON.stringify writes ESC as "\\u001b", and a CSI final is a letter, so a
// following "Bearer" has no word boundary. Split that join, scrub, then restore.
function redactTuiRenderDump(debugData: string): string {
	const separateCsiFinal = (match: string) => `${match}\u0000`;
	const separated = debugData
		.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, separateCsiFinal)
		.replace(/\\u001[bB]\[[0-9;?]*[A-Za-z]/g, separateCsiFinal);
	return redactCrashSecrets(separated)
		.replace(/\u001b\[[0-9;?]*[A-Za-z]\u0000/g, match => match.slice(0, -1))
		.replace(/\\u001[bB]\[[0-9;?]*[A-Za-z]\u0000/g, match => match.slice(0, -1));
}

/**
 * TUI - Main class for managing terminal UI with differential rendering
 */
export class TUI extends Container {
	terminal: Terminal;
	#previousLines: string[] = [];
	// Latest logical frame, including rows shown only by a transient viewport paint.
	#latestRenderedLines: string[] = [];
	#latestRenderedTranscriptLineCount = 0;
	#latestRenderedSuffixLineCount = 0;
	#latestPreviewAdmissionStart: number | undefined;
	#latestPreviewAdmissionSafe = false;
	#latestPreviewSettlementLineCount: number | null = null;
	// Transient live rows between transcript content and the pinned suffix.
	#latestRenderedFrontierSpacerLineCount = 0;
	// Physical offset only. Blank rows above a short tool never enter native history.
	#leadingToolRows = 0;
	#latestBodyStart = 0;
	#latestBodyRows = 0;
	// Tool expansion and editor popups are views of the current output revision.
	// Neither is a new turn whose rows should be appended to native history.
	#inspectionSource: { output: ViewportOutputSource; kind: "tools" | "suffix" } | undefined;
	#paintedOutputSource: ViewportOutputSource | null = null;
	// True when #latestRenderedLines was actually painted, even if its output
	// source has since advanced ahead of the queued frame.
	#latestRenderedFramePainted = false;
	#latestRenderedPlacementOwners = new Map<string, KittyPlacementOwner>();
	#kittyPlacementSpans: KittyPlacementSpan[] = [];
	#latestRaw: string[] = [];
	#latestRawAnchorProvenance: RawAnchorProvenance | undefined;
	// Spare frame for a repeated layout tick. Its off-screen prefix is the prefix of the
	// frame that last took this path, so only the viewport window is rewritten.
	#layoutSpareRaw: string[] | null = null;
	#layoutSpareRendered: string[] | null = null;
	#layoutSpareValid = false;
	static #viewportNormalizeOverscan = 8;
	#durableLineCount = 0;
	#durableRenderedLines: string[] = [];
	#durableRawLines: string[] = [];
	#restartDurableLineCount = 0;
	#restartDurableRenderedLines: string[] = [];
	#restartDurableRawLines: string[] = [];
	#restartDurableWidth = 0;
	#transcriptIdentityReplaced = false;
	#transcriptRebuildPending = false;
	#lineEmitWidthCache = new BoundedGenerationalCache<number>({
		maxSize: 2 * 1024 * 1024,
		maxEntrySize: LINE_CACHE_ENTRY_BYTES,
		sizeCalculation: (_, key) => 8 + key.length * 2,
	});
	#lineNormalizationCache = new BoundedGenerationalCache<LineNormalizationCacheEntry>({
		maxSize: 4 * 1024 * 1024,
		maxEntrySize: LINE_CACHE_ENTRY_BYTES,
		sizeCalculation: (entry, key) => 32 + (key.length + entry.normalized.length + entry.terminated.length) * 2,
		dispose: entry => {
			this.#lineEmitWidthCache.delete(entry.terminated);
		},
	});
	#lineTruncationCache = new BoundedGenerationalCache<string>({
		maxSize: 2 * 1024 * 1024,
		maxEntrySize: LINE_CACHE_ENTRY_BYTES,
		sizeCalculation: (value, key) => 16 + (key.length + value.length) * 2,
	});
	#lineNormalizationCacheLimit = 0;
	#lineTruncationCacheLimit = 0;
	#previousWidth = 0;
	#previousHeight = 0;
	#cursorLeftOnBottom = false;
	#archivedViewportFill = false;
	// Contiguous physical rows painted since terminal handoff, including native history.
	#ownedTerminalRows = 0;
	#focusedComponent: Component | null = null;
	#focusedInAnchorCache: { anchor: Component; focused: Component; treeVersion: number; inside: boolean } | undefined;
	#inputListeners = new Set<InputListener>();
	#queuedInputListeners = new Set<QueuedInputListener>();
	#viewportAnchorRenderCache:
		| {
				component: Component;
				width: number;
				componentRevision: bigint;
				sourceIdentity: string;
				sourceRevision: bigint;
				rendered: ViewportAnchorRender;
				safeLines: string[];
				kittyPlacements: KittyPlacementReference[][];
		  }
		| undefined;
	#childSafeLinesCache = new WeakMap<Component, { raw: string[]; safe: string[] }>();

	/** Global callback for debug key (Shift+Ctrl+D). Called before input is forwarded to focused component. */
	onDebug?: () => void;
	#renderRequested = false;
	#nextRenderGeneration = 0;
	#renderRequestedGeneration = 0;
	#committedRenderGeneration = 0;
	#preparations = new Set<RenderPreparation>();
	#preparationSnapshot: Set<RenderPreparation> | undefined;
	#preparationEpoch = 0;
	#preparationDrainEpoch = -1;
	#preparationDisposed = false;
	#preparationInvalidating = false;
	#preparationLifecycle: { invalidate: () => void; beforeStart: () => void } | undefined;
	// A newer ordinary request may commit while an older nested preparation is still pending.
	// Keep holes in the high-water mark, including for waiters registered after that commit.
	#preparationBlocked = new Set<number>();
	#commitHoles = new Set<number>();
	// Terminal failures are sorted, disjoint inclusive ranges, not per-frame exclusions.
	#failedPreparationRanges: Array<[number, number]> = [];
	// Captured by queued terminal writes; never consult the mutable queue at write settlement.
	#frameCommitExclusions: ReadonlySet<number> = EMPTY_NUMBER_SET;
	#renderCommitWaiters = new Map<number, Set<RenderCommitWaiter>>();
	#lastRenderWriteSucceeded = false;
	/** Generation whose render path is currently capturing terminal output. */
	#renderGenerationInProgress = 0;
	#resizeRenderQueued = false;
	#resizeRenderMutationQueued = false;
	#renderMutationQueued = false;
	#renderScope: "full" | "layout" = "full";
	#renderTimer: NodeJS.Timeout | undefined;
	#widthSettleTimer: NodeJS.Timeout | undefined;
	#widthSettleRepairPending = false;
	#widthSettleRenderQueued = false;
	#tabWidthRepairPending = false;
	#forcedRenderQueued = false;
	#restartViewportRepaintPending = false;
	#handoffHeight = 0;
	/** Anchored pinned conversation state captured across a temporary stop. */
	#anchoredHandoff: AnchoredHandoffState | undefined;
	#manualAnchoredResume: AnchoredHandoffState | undefined;
	#lastObservedWidth = 0;
	#liveResizeSeen = false;
	// An in-place resume preserves the host's soft wraps. A later live
	// widening can pull those rows out of history without another suspend.
	#retainedReflowFrame: string[] | undefined;
	// Preserve the last committed grid before requestRender(true) invalidates diff dimensions.
	#forcedRenderPreviousWidth = 0;
	#forcedRenderPreviousHeight = 0;
	// Trailing debounce for the settled width repair. Instance-local: taken from
	// options.widthSettleMs when provided (deterministic harnesses pass 0 to
	// disable), otherwise from GJC_TUI_WIDTH_SETTLE_MS / PI_TUI_WIDTH_SETTLE_MS,
	// otherwise 1000. Sampled once at construction.
	#widthSettleMs: number = TUI.#readWidthSettleMs();
	static readonly #WIDTH_SETTLE_MS = 1000;

	static #readWidthSettleMs(): number {
		const raw = Bun.env.GJC_TUI_WIDTH_SETTLE_MS ?? Bun.env.PI_TUI_WIDTH_SETTLE_MS;
		if (raw === undefined || raw === "") return TUI.#WIDTH_SETTLE_MS;
		const parsed = Number.parseInt(raw, 10);
		return Number.isFinite(parsed) && parsed >= 0 ? parsed : TUI.#WIDTH_SETTLE_MS;
	}
	#lastRenderAt = 0;
	static readonly #MIN_RENDER_INTERVAL_MS = 16;
	// Input-priority scheduling: an input keystroke must never be starved behind a
	// pending normal (frame-budget) render timer. When set, an input-priority render
	// is queued for the next tick and supersedes any pending normal timer.
	#inputRenderPending = false;

	#cursorRow = 0; // Logical cursor row (end of rendered content)
	#hardwareCursorRow = 0; // Actual terminal cursor row (may differ due to IME positioning)
	#viewportTopRow = 0; // Content row currently mapped to screen row 0
	#scrollbackResumeViewportTop: number | undefined; // Reflowed history below this frontier is already committed
	#nativeScrollbackViewportTop = 0;
	// The resume frontier came from a pinned-suffix contraction, so the rows below it are
	// still the committed transcript rows and must not be admitted a second time.
	#suffixContractionFrontier = false;
	// Explicitly marked temporary bottom chrome (for example a selector replacing
	// the composer). Rows displaced by its growth stay in the logical transcript
	// instead of native history until the chrome closes.
	#temporaryBottomChromeRequested = false;
	#temporaryBottomChromeBaseLineCount: number | undefined;
	#temporaryBottomChromeReset = false;
	#temporaryBottomChromeExtraLines = 0;
	#compactReplayFrontier = false;
	#nativeScrollbackAdmissionPending = false;
	#transcriptIdentityResetPending = false;
	#liveTailActive = false;
	// The latest logical frame may have started a tool while manual history owns the screen.
	#latestHasLiveTail = false;
	#liveTailBaselineViewportTop = 0;
	// First uncommitted row when a shrinking tool exposes native history.
	#liveOverlapEnd = 0;
	// Splits can archive masked (empty) rows before the next body row. Oldest first:
	// each contraction adds its own range until a later growth pulls it back.
	#archivedMasks: Array<{ row: number; prefix?: string; rows: number }> = [];
	#livePreviewStart: number | undefined;
	// Last painted preview frame, independent of the normalization cache.
	#liveAdmissionRows: string[] = [];
	#liveLaneWidth: number | undefined;
	#liveLaneOffset = 0;
	#liveLanePadding = 0;
	#partialLaneRow: { row: number; prefix: string; columnEnd?: number } | undefined;
	#foldedHistory: LaneHistory | undefined;
	#manualViewportTop: number | undefined;
	#manualResumeViewportTop: number | undefined; // Preserved through temporary stop/start while manual history is active.
	#viewportAnchorComponent: Component | null = null;
	#viewportAnchorFrame: ViewportAnchorFrame | null = null;
	#manualViewportAnchor: ManualViewportAnchor | null = null;
	#manualViewportFallbackAnchors: ManualViewportAnchor[] = [];
	#reconcileMissingViewportAnchor = false;
	#manualViewportLeaseSuspendPending = false;
	#lastCursorPosition: { row: number; col: number } | null = null;
	#hasPaintedObservation = false;
	#paintedObservation: {
		viewportTop: number;
		height: number;
		paintManual: boolean;
		transcriptCapacity: number;
		transcriptLineCount: number;
		suffixStart: number;
		noticeRows: number;
		pinned: boolean;
		newOutputNoticeVisible: boolean;
		outputRevision: bigint | null;
		focused: boolean;
		hasCursor: boolean;
		cursorRowRaw: number;
		cursorCol: number;
		hasSelection: boolean;
		selStartLine: number;
		selStartCol: number;
		selEndLine: number;
		selEndCol: number;
		anchorFrame: ViewportAnchorFrame | null;
		committedRows: ReadonlyArray<number | null> | null;
		liveSelectableStart: number;
	} = {
		viewportTop: 0,
		height: 0,
		paintManual: false,
		transcriptCapacity: 0,
		transcriptLineCount: 0,
		suffixStart: 0,
		noticeRows: 0,
		pinned: false,
		newOutputNoticeVisible: false,
		outputRevision: null,
		focused: false,
		hasCursor: false,
		cursorRowRaw: 0,
		cursorCol: 0,
		hasSelection: false,
		selStartLine: 0,
		selStartCol: 0,
		selEndLine: 0,
		selEndCol: 0,
		anchorFrame: null,
		committedRows: null,
		liveSelectableStart: 0,
	};
	#liveCommittedRowsMeta: {
		viewportTop: number;
		height: number;
		selectableStart: number;
		transcriptLineCount: number;
	} | null = null;
	#sixelProbePendingDa = false;
	#sixelProbePendingGraphics = false;
	#sixelProbeBuffer = "";
	#sixelProbeTimeout?: NodeJS.Timeout;
	#sixelProbeUnsubscribe?: () => void;
	#showHardwareCursor = $pickflag("GJC_HARDWARE_CURSOR", "PI_HARDWARE_CURSOR");
	#debugRedraw = TUI.#readDebugRedrawFlag();
	#legacyMultiplexerFullRender = false;
	// macOS: steady-block cursor anchors CJK IME overlays; disable with GJC_TUI_IME_CURSOR=0.
	readonly #useImeBlockCursor = $flag("GJC_TUI_IME_CURSOR", process.platform === "darwin");
	// showHardwareCursor=false but cursor is shown for IME anchoring (macOS).
	#imeCursorActive = false;
	#clearOnShrink = $pickflag("GJC_CLEAR_ON_SHRINK", "PI_CLEAR_ON_SHRINK");
	#synchronizedOutputBegin = "";
	#synchronizedOutputEnd = "";
	#scrollbackFrameOpen = false;

	// Default-on: reuse the previous normalized off-screen prefix and only normalize/diff the
	// visible window, bounding per-frame work on huge transcripts. Output stays byte-identical;
	// set PI_TUI_VIRTUAL_VIEWPORT=0 to restore legacy full-transcript normalization.
	#virtualViewport = $flag("PI_TUI_VIRTUAL_VIEWPORT", true);
	#maxLinesRendered = 0; // Line count from last render, used for viewport calculation
	#fullRedrawCount = 0;
	#stopped = false;
	#terminalUnavailable = false;
	#restartNeedsClear = false; // Set when stop() resets viewport state
	#bottomPinnedComponent: Component | null = null;
	#pendingTerminalCleanup: Array<{ payload: string; onDelivered?: () => void }> = [];
	#mouseSelectionStart: MouseSelectionPoint | null = null;
	#mouseSelectionEnd: MouseSelectionPoint | null = null;
	/** True once a selection is painted and copyable — set by a drag or by a word/line click. */
	#mouseSelectionActive = false;
	#mouseSelectionMode: MouseSelectionMode = "char";
	/** The cell the current selection was opened from; word/line drags pivot around it. */
	#mouseSelectionAnchor: MouseSelectionPoint | null = null;
	#mouseButtonDown = false;
	#mouseGestureDragged = false;
	#mousePressPoint: MouseSelectionPoint | null = null;
	#mousePressAt = 0;
	/** Last screen cell of a held drag; scrolling re-resolves it against the new viewport. */
	#mouseDragPointer: { x: number; y: number } | null = null;
	/** Edge scrolling waits until the drag leaves the press row, so a small drag on an edge row stays put. */
	#mousePressRow = 0;
	#mouseDragLeftPressRow = false;
	#mouseAutoScrollTimer?: NodeJS.Timeout;
	/** Held only while this TUI runs with mouse copying, so other render() consumers stay stock. */
	#releaseCopyAnnotations: (() => void) | undefined;
	#lastClickPoint: MouseSelectionPoint | null = null;
	#lastClickAt = 0;
	#clickCount = 0;
	#multiClickIntervalMs = DEFAULT_MULTI_CLICK_INTERVAL_MS;
	#viewportOutputSource: ViewportOutputSource | null = null;
	#manualOutputNotice = false;
	#manualPageCells: number | undefined;
	#hostHistoryTop: number | undefined;
	#heldTerminalWrites: string[] = [];
	#hostResizeWriteHold = false;
	#hostResizeQueryActive = false;
	#hostResizeGeometryProbeDisabledUntil = 0;
	#hostResizeProbeUntil = 0;
	#hostResizeProbeScope = 0;
	#hostResizeProbeCacheScope = -1;
	#hostResizeProbeCache: { columns: number; rows: number } | undefined;
	#hostGeometryOverride: { columns: number; rows: number } | undefined;
	#stopping = false;
	#hostResizeEpoch = 0;
	#hostResizeHandledEpoch = 0;
	#lastObservedHeight = 0;
	#hostResizeQueryToken = 0;
	#hostResizeController: AbortController | undefined;
	#hostResizeTimeout: Timer | undefined;
	#pendingHostResizeState: HostResizeState | undefined;
	#pendingHostOffset: number | undefined;
	#hostInput: string[] = [];
	#inFlightHostOffset: number | undefined;
	#hostScrollUnavailable = false;
	#hostScrollNeedsReset = false;
	#hostRecoveryTarget: number | undefined;
	#manualTranscriptLineCount = 0;
	#manualSuffixLineCount = 0;
	#manualFrontierSpacerLineCount = 0;
	#committedTranscriptRows: Array<number | null> = [];
	#paintedManualOutputNotice = false;
	#rasterGeneration = 0;
	#rasterQueueId = 0;
	#rasterLeases = new Map<
		string,
		{
			token: RasterLeaseToken;
			erase: Uint8Array;
			callback?: (n: RasterLeaseInvalidatedNotification) => void;
			revoked: boolean;
		}
	>();
	#rasterCleanup = new Map<
		string,
		{
			token: RasterLeaseToken;
			erase: Uint8Array;
			callback?: (n: RasterLeaseInvalidatedNotification) => void;
			queueId: number;
			cause: RasterLeaseInvalidatedNotification["cause"];
			terminalGeneration: number;
		}
	>();
	#rasterIngress: Promise<unknown> = Promise.resolve();
	#rasterPending = 0;
	#pendingDependentGenericBytes: Array<{ bytes: Uint8Array; rect: CellRect; blockedBy: string[] }> = [];
	#terminalGeneration = 0;
	/**
	 * Raster lifecycle epoch. `stop()` increments it before lease cleanup so a
	 * queue body captured under a prior running epoch can never write to the
	 * terminal after restoration; `start()` does not reset it, so work enqueued
	 * in the new lifecycle carries the new epoch.
	 */
	#rasterLifecycle = 0;

	#unsubscribeTabWidthChange?: () => void;
	#shell?: { host: TuiShellHost };
	#shellMainViewport = new PaneViewport();
	#shellMainRect: PaneRect | null = null;
	#shellKittyPlacements: KittyPlacementReference[] = [];
	#shellSelectionStart: { row: number; col: number } | null = null;
	#shellSelectionEnd: { row: number; col: number } | null = null;
	#shellSelectionLines: string[] = [];
	#shellResized = false;
	#shellDirty = false;
	#shellMinHeight = 0;
	#shellExitRenderPending = false;
	#shellLastFrameRows: string[] | null = null;
	#shellLastWidth = 0;
	#shellLastHeight = 0;
	#shellLastCursorKey = "";
	#shellPendingEnterEscape = false;
	#shellResizeSteps: Array<{ width: number; height: number }> = [];
	#shellHiddenCursorRow = 0;
	#shellHiddenCursorColumn = 0;
	#shellRecordedWidth = 0;
	#shellRecordedHeight = 0;
	#shellBaseWidth = 0;
	#shellAltWidthDelta = 0;
	#shellExitStaleWidth = 0;
	#shellExitPrimaryWidth = 0;
	#shellExitCommit:
		| {
				oldLines: string[];
				oldWidth: number;
				oldHeight: number;
				minHeight: number;
				viewportTop: number;
				cursorRow: number;
				cursorColumn: number;
				hiddenCursorRow: number;
				hiddenCursorColumn: number;
				resizeSteps: Array<{ width: number; height: number }>;
		  }
		| undefined;
	static #renderCounters: TuiRenderCounterSnapshot = {
		debugRedrawEnvReads: 0,
		debugRedrawAppendWrites: 0,
		differentialGuardVisibleWidthCalls: 0,
		widthReflowScanRows: 0,
		widthReflowVisibleWidthCalls: 0,
		kittyPlacementScanRows: 0,
		kittyPlacementReferenceRows: 0,
		eraseControlScanRows: 0,
		layoutAssemblyRows: 0,
		layoutOffscreenPrefixCompares: 0,
		layoutPrefixLineCopies: 0,
	};

	static resetRenderCountersForTest(): void {
		TUI.#renderCounters = {
			debugRedrawEnvReads: 0,
			debugRedrawAppendWrites: 0,
			differentialGuardVisibleWidthCalls: 0,
			widthReflowScanRows: 0,
			widthReflowVisibleWidthCalls: 0,
			kittyPlacementScanRows: 0,
			kittyPlacementReferenceRows: 0,
			eraseControlScanRows: 0,
			layoutAssemblyRows: 0,
			layoutOffscreenPrefixCompares: 0,
			layoutPrefixLineCopies: 0,
		};
	}

	static getRenderCountersForTest(): TuiRenderCounterSnapshot {
		return { ...TUI.#renderCounters };
	}

	getRenderedLineForTest(index: number): string | undefined {
		return this.#latestRenderedLines[index];
	}

	getRenderPreparationStateForTest(): { pending: number; holes: number; failedRanges: number } {
		return {
			pending: this.#preparationBlocked.size,
			holes: this.#commitHoles.size,
			failedRanges: this.#failedPreparationRanges.length,
		};
	}

	static #readDebugRedrawFlag(): boolean {
		TUI.#renderCounters.debugRedrawEnvReads += 1;
		return $pickflag("GJC_DEBUG_REDRAW", "PI_DEBUG_REDRAW");
	}

	#appendDebugRedrawLog(message: string): void {
		TUI.#renderCounters.debugRedrawAppendWrites += 1;
		fs.appendFileSync(getDebugLogPath(), message);
	}

	// Sibling of the debug log. Create the parent only when it is missing.
	// The dump file is opened exclusive and no-follow, then written through that fd.
	#writeRenderDebugDump(debugData: string): void {
		const debugDir = path.dirname(getDebugLogPath());
		if (!fs.existsSync(debugDir)) {
			fs.mkdirSync(debugDir, { recursive: true, mode: 0o700 });
			fs.chmodSync(debugDir, 0o700);
		}
		// stat follows a symlink to the real agent directory; a directory we do
		// not own is not a place for a session frame.
		const dirStat = fs.statSync(debugDir);
		const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
		if (!dirStat.isDirectory() || (uid !== undefined && dirStat.uid !== uid)) return;

		const debugPath = path.join(debugDir, `render-${Date.now()}-${Math.random().toString(36).slice(2)}.log`);
		const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
		let fd: number;
		try {
			fd = fs.openSync(debugPath, flags, 0o600);
		} catch (error) {
			const code = filesystemErrorCode(error);
			if (code === "EEXIST" || code === "ELOOP") return;
			throw error;
		}
		try {
			fs.writeFileSync(fd, redactTuiRenderDump(debugData));
			fs.fchmodSync(fd, 0o600);
		} finally {
			fs.closeSync(fd);
		}
	}

	#visibleWidthForDifferentialGuard(line: string): number {
		if (line.length === 0) return 0;
		const cached = this.#lineEmitWidthCache.get(line);
		if (cached !== undefined) return cached;
		TUI.#renderCounters.differentialGuardVisibleWidthCalls += 1;
		return visibleWidth(line);
	}
	#recordDurableLines(lines: string[], rawLines: string[], start: number, end: number): void {
		const retainedLength = Math.max(this.#durableRenderedLines.length, this.#durableLineCount);
		if (this.#durableRenderedLines.length < retainedLength) this.#durableRenderedLines.length = retainedLength;
		if (this.#durableRawLines.length < retainedLength) this.#durableRawLines.length = retainedLength;
		for (let index = start; index <= end && index < lines.length; index += 1) {
			this.#durableRenderedLines[index] = lines[index]!;
			this.#durableRawLines[index] = rawLines[index] ?? lines[index]!;
		}
	}

	// Overlay stack for modal components rendered on top of base content
	overlayStack: {
		component: Component;
		options?: OverlayOptions;
		preFocus: Component | null;
		hidden: boolean;
		mouseBounds?: OverlayMouseBounds;
	}[] = [];

	constructor(
		terminal: Terminal,
		showHardwareCursor?: boolean,
		private readonly options: {
			enableMouse?: boolean;
			/** Return the acknowledged offset, "unsent" before dispatch, or undefined for an uncertain result. */
			scrollHistory?: (offsetFromBottom: number) => Promise<number | "unsent" | undefined>;
			/**
			 * Authoritative pane geometry/history query used under tmux after a
			 * resize. The implementation drains earlier output and asks tmux for
			 * the pane state. Returning undefined or timing out falls back to the
			 * legacy resize reconciliation.
			 */
			queryHostResize?: (options: { signal: AbortSignal }) => Promise<HostResizeState | undefined>;
			/**
			 * Lightweight synchronous tmux pane geometry probe used before frame
			 * writes. tmux applies a window resize to its pane grid before it updates
			 * the child PTY size and emits SIGWINCH, so probing prevents an old-width
			 * frame from landing on the new grid.
			 */
			queryHostResizeGeometry?: () => { columns: number; rows: number } | undefined;
			copySelection?: (text: string) => void | Promise<void>;
			/**
			 * Trailing debounce for the settled width repair, in ms. `0` disables the
			 * settled repair (deterministic harnesses need this — a wall-clock-timed
			 * full replay lands at nondeterministic logical positions). Defaults to
			 * `GJC_TUI_WIDTH_SETTLE_MS` / `PI_TUI_WIDTH_SETTLE_MS`, then 1000.
			 */
			widthSettleMs?: number;
			/**
			 * Window in ms for repeat clicks on one cell to escalate to word/line
			 * selection. Defaults to `DEFAULT_MULTI_CLICK_INTERVAL_MS`; `0` disables
			 * escalation so every click starts a fresh character selection.
			 */
			multiClickIntervalMs?: number;
		} = {},
	) {
		super();
		this.terminal = terminal;
		this.#legacyMultiplexerFullRender =
			isMultiplexerSession(Bun.env) && envIsEnabled(Bun.env.PI_TUI_LEGACY_MULTIPLEXER_FULL_RENDER);
		const synchronizedOutputEnabled = $flag("GJC_TUI_SYNCHRONIZED_OUTPUT", true);
		this.#synchronizedOutputBegin = synchronizedOutputEnabled ? "\x1b[?2026h" : "";
		this.#synchronizedOutputEnd = synchronizedOutputEnabled ? "\x1b[?2026l" : "";
		if (showHardwareCursor !== undefined) {
			this.#showHardwareCursor = showHardwareCursor;
		}
		if (options.widthSettleMs !== undefined && Number.isFinite(options.widthSettleMs) && options.widthSettleMs >= 0) {
			this.#widthSettleMs = options.widthSettleMs;
		}
		if (
			options.multiClickIntervalMs !== undefined &&
			Number.isFinite(options.multiClickIntervalMs) &&
			options.multiClickIntervalMs >= 0
		) {
			this.#multiClickIntervalMs = options.multiClickIntervalMs;
		}
		this.#imeCursorActive = !this.#showHardwareCursor && this.#useImeBlockCursor;
		this.#unsubscribeTabWidthChange = TUI.#subscribeTabWidthChange(new WeakRef(this));
		// A TUI dropped without dispose() is collectable; drop its listener too rather
		// than waiting for a tab-width change that may never come.
		TUI.#tabWidthListenerCleanup.register(this, this.#unsubscribeTabWidthChange, this);
	}

	static readonly #tabWidthListenerCleanup = new FinalizationRegistry<() => void>(unsubscribe => unsubscribe());

	// Subscribe outside the constructor: a listener created there would share the
	// constructor's lexical environment, which also holds `this`, so the module-level
	// listener set would pin every TUI that was never disposed.
	static #subscribeTabWidthChange(weakSelf: WeakRef<TUI>): () => void {
		let unsubscribeTabWidth: (() => void) | undefined;
		unsubscribeTabWidth = onDefaultTabWidthChange(() => {
			const self = weakSelf.deref();
			if (!self) {
				unsubscribeTabWidth?.();
				unsubscribeTabWidth = undefined;
				return;
			}
			self.#onTabWidthChange();
		});
		return unsubscribeTabWidth;
	}

	#onTabWidthChange(): void {
		// Components may already have expanded tabs into their cached rows.
		this.invalidate();
		this.#lineTruncationCache.clear();
		this.#lineNormalizationCache.clear();
		this.#lineEmitWidthCache.clear();
		this.#tabWidthRepairPending = true;
		this.requestRender(true, "tab-width-change");
	}

	override dispose(): void {
		if (this.#preparationDisposed) return;
		this.#preparationDisposed = true;
		this.#clearMouseSelection();
		this.#releaseCopyAnnotations?.();
		this.#releaseCopyAnnotations = undefined;
		this.#renderRequested = false;
		this.#renderRequestedGeneration = 0;
		this.#inputRenderPending = false;
		this.#resizeRenderQueued = false;
		this.#resizeRenderMutationQueued = false;
		this.#renderMutationQueued = false;
		this.#widthSettleRenderQueued = false;
		this.#forcedRenderQueued = false;
		this.#clearSixelProbeState();
		if (this.#renderTimer) {
			clearTimeout(this.#renderTimer);
			this.#renderTimer = undefined;
			if (renderMetrics.enabled) renderMetrics.setTimerGauge("tui.renderTimer", 0);
		}
		if (this.#widthSettleTimer) {
			clearTimeout(this.#widthSettleTimer);
			this.#widthSettleTimer = undefined;
		}
		this.#invalidatePreparations();
		this.#preparationLifecycle = undefined;
		this.#settleRenderCommitWaiters(false);
		this.#unsubscribeTabWidthChange?.();
		this.#unsubscribeTabWidthChange = undefined;
		TUI.#tabWidthListenerCleanup.unregister(this);
		this.#finalizeRasterLeases("terminal-loss");
		super.dispose();
	}
	#finalizeRasterLeases(cause: RasterLeaseInvalidatedNotification["cause"]): void {
		this.#revokeRasterLeases(cause);
		void this.notifyTerminalLifecycle({
			kind: "explicit-cleanup",
			source: "tui",
			terminalGeneration: this.#terminalGeneration,
		});
	}
	#flushRasterLeasesBeforeStop(cause: RasterLeaseInvalidatedNotification["cause"]): void {
		this.#revokeRasterLeases(cause);
		for (const [owner, record] of this.#rasterCleanup) {
			const erase = this.#cursorGuardedRasterSequence(new TextDecoder().decode(record.erase));
			if (!this.#writeTerminal(erase)) return;
			this.#rasterCleanup.delete(owner);
			record.callback?.({
				type: "raster-lease-invalidated",
				queueId: record.queueId,
				token: record.token,
				cause: record.cause,
				eraseAck: { queueId: record.queueId, operation: "raster-erase", status: "written", token: record.token },
			});
		}
		this.flushTerminalCleanup();
	}

	get fullRedraws(): number {
		return this.#fullRedrawCount;
	}

	getShowHardwareCursor(): boolean {
		return this.#showHardwareCursor;
	}

	setShowHardwareCursor(enabled: boolean): void {
		if (this.#showHardwareCursor === enabled) return;
		this.#showHardwareCursor = enabled;
		this.#imeCursorActive = !enabled && this.#useImeBlockCursor;
		if (!enabled) {
			this.#hideCursor();
		}
		this.requestRender();
	}
	getClearOnShrink(): boolean {
		return this.#clearOnShrink;
	}

	/** Viewport rows available to live (unsettled) transcript content above the pinned suffix. */
	getLiveTranscriptRowBudget(): number {
		const suffixRows = Math.max(0, this.#latestRenderedSuffixLineCount);
		return Math.max(1, this.terminal.rows - suffixRows);
	}

	setClearOnShrink(enabled: boolean): void {
		this.#clearOnShrink = enabled;
		if (!enabled) this.#compactReplayFrontier = false;
	}

	/** Overlays rely on padded rows, so contraction replays only without them. */
	#clearOnShrinkReplays(): boolean {
		return this.#clearOnShrink && this.overlayStack.length === 0;
	}

	setFocus(component: Component | null): void {
		// A new prompt or overlay must not take input behind native history.
		if (component !== this.#focusedComponent) {
			this.#hostInput = [];
			if (component) this.#followHostHistory();
		}
		// Clear focused flag on old component
		if (isFocusable(this.#focusedComponent)) {
			this.#focusedComponent.focused = false;
		}

		this.#focusedComponent = component;
		this.#focusedInAnchorCache = undefined;

		// Set focused flag on new component
		if (isFocusable(component)) {
			component.focused = true;
		}
	}
	/** Returns the currently focused component without exposing mutable focus state. */
	getFocusedComponent(): Component | null {
		return this.#focusedComponent;
	}

	/** Returns a defensive snapshot of the latest renderer-owned viewport anchors. */
	getViewportAnchorSnapshot(): { startRow: number; anchors: Array<ViewportAnchorRow | null> } | null {
		if (this.#viewportAnchorFrame === null) return null;
		return {
			startRow: this.#viewportAnchorFrame.startRow,
			anchors: this.#viewportAnchorFrame.anchors.map(anchor => (anchor ? { ...anchor } : null)),
		};
	}

	/** Returns a defensive snapshot of renderer-owned viewport geometry. */
	getViewportObservation(): TuiViewportObservation | null {
		if (!this.#hasPaintedObservation) return null;
		const snap = this.#paintedObservation;
		const anchorFrame = snap.anchorFrame;
		let semanticAnchor: TuiViewportObservation["semanticAnchor"] = null;
		if (anchorFrame !== null) {
			if (snap.committedRows !== null) {
				for (let screenRow = 0; screenRow < snap.committedRows.length; screenRow++) {
					const transcriptRow = snap.committedRows[screenRow];
					if (transcriptRow === null || transcriptRow === undefined) continue;
					const anchor = anchorFrame.anchors[transcriptRow - anchorFrame.startRow];
					if (anchor) {
						semanticAnchor = { ...anchor, frameRow: screenRow };
						break;
					}
				}
			} else {
				for (let screenRow = 0; screenRow < snap.height; screenRow++) {
					const transcriptRow = snap.viewportTop + screenRow;
					if (transcriptRow < snap.liveSelectableStart || transcriptRow >= snap.transcriptLineCount) continue;
					const anchor = anchorFrame.anchors[transcriptRow - anchorFrame.startRow];
					if (anchor) {
						semanticAnchor = { ...anchor, frameRow: screenRow };
						break;
					}
				}
			}
		}
		let cursor: TuiViewportObservation["cursor"] = null;
		if (snap.hasCursor) {
			let cursorRow: number | null;
			if (snap.paintManual && snap.cursorRowRaw >= snap.suffixStart) {
				cursorRow = snap.transcriptCapacity + snap.noticeRows + (snap.cursorRowRaw - snap.suffixStart);
			} else if (snap.paintManual && snap.cursorRowRaw >= snap.transcriptLineCount) {
				cursorRow = null;
			} else if (snap.paintManual) {
				cursorRow = snap.committedRows ? snap.committedRows.indexOf(snap.cursorRowRaw) : -1;
			} else {
				cursorRow = snap.cursorRowRaw - snap.viewportTop;
			}
			const cursorVisible = cursorRow !== null && cursorRow >= 0 && cursorRow < snap.height;
			cursor = {
				row: cursorVisible ? cursorRow! : snap.cursorRowRaw,
				col: snap.cursorCol,
				visible: cursorVisible,
			};
		}
		const selection = snap.hasSelection
			? {
					start: { line: snap.selStartLine - snap.viewportTop, column: snap.selStartCol },
					end: { line: snap.selEndLine - snap.viewportTop, column: snap.selEndCol },
				}
			: null;
		return {
			transcriptCapacity: snap.transcriptCapacity,
			pinBoundary: { row: snap.transcriptCapacity, pinned: snap.pinned },
			manualHistory: snap.paintManual,
			newOutputNoticeVisible: snap.newOutputNoticeVisible,
			outputRevision: snap.outputRevision === null ? null : snap.outputRevision.toString(),
			focused: snap.focused,
			cursor,
			selection,
			semanticAnchor,
		};
	}

	/** Selects a zero-based painted viewport cell range using the same renderer path as mouse dragging. */
	setViewportSelection(start: MouseSelectionPoint, end: MouseSelectionPoint): void {
		if (!this.options.copySelection) return;
		// Non-finite coordinates would survive the clamp below as NaN, latch
		// #mouseSelectionActive, and force a repaint every frame while reporting a
		// NaN selection through getViewportObservation(). Reject them the same way
		// scrollViewportBy does rather than storing an unpaintable selection.
		if (![start.line, start.column, end.line, end.column].every(value => Number.isFinite(value))) return;
		const map = (point: MouseSelectionPoint): MouseSelectionPoint | null => {
			const row = Math.max(0, Math.min(this.terminal.rows - 1, point.line));
			const column = Math.max(0, Math.min(this.terminal.columns - 1, point.column));
			return this.#mouseSelectionPoint({ x: column + 1, y: row + 1, kind: "drag" });
		};
		const mappedStart = map(start);
		const mappedEnd = map(end);
		if (mappedStart === null || mappedEnd === null) {
			this.#clearMouseSelection();
			this.requestRender(false, "selection");
			return;
		}
		this.#mouseSelectionStart = mappedStart;
		this.#mouseSelectionEnd = mappedEnd;
		this.#mouseSelectionAnchor = mappedStart;
		this.#mouseSelectionMode = "char";
		this.#mouseSelectionActive = true;
		this.requestRender(false, "selection");
	}

	override removeChild(component: Component): void {
		this.#invalidateFocusForRemovedTree(component);
		super.removeChild(component);
		this.#childSafeLinesCache.delete(component);
		if (component === this.#viewportAnchorComponent) this.#viewportAnchorRenderCache = undefined;
	}

	override clear(): void {
		for (const child of this.children) this.#invalidateFocusForRemovedTree(child);
		super.clear();
		this.#childSafeLinesCache = new WeakMap();
		this.#viewportAnchorRenderCache = undefined;
	}

	#invalidateFocusForRemovedTree(component: Component): void {
		if (this.#focusedComponent !== null && this.#containsComponent(component, this.#focusedComponent)) {
			this.setFocus(null);
		}
	}

	#containsComponent(root: Component, target: Component): boolean {
		if (root === target) return true;
		return root instanceof Container && root.children.some(child => this.#containsComponent(child, target));
	}

	#isFocusedInViewportAnchor(focused: Component): boolean {
		const anchor = this.#viewportAnchorComponent;
		if (anchor === null) return false;
		if (focused === anchor) return true;
		const cached = this.#focusedInAnchorCache;
		if (
			cached !== undefined &&
			cached.anchor === anchor &&
			cached.focused === focused &&
			cached.treeVersion === globalContainerTreeVersion
		) {
			return cached.inside;
		}
		const inside = this.#containsComponent(anchor, focused);
		this.#focusedInAnchorCache = { anchor, focused, treeVersion: globalContainerTreeVersion, inside };
		return inside;
	}

	#commitLatestRaw(raw: string[], provenance?: Omit<RawAnchorProvenance, "raw">): void {
		this.#latestRaw = raw;
		this.#latestRawAnchorProvenance = provenance
			? {
					raw,
					anchorStart: provenance.anchorStart,
					anchorLines: provenance.anchorLines,
					anchorCleanEnd: Math.min(provenance.anchorCleanEnd, raw.length),
				}
			: undefined;
	}

	setBottomPinnedComponent(component: Component | null): void {
		this.#bottomPinnedComponent = component;
		this.requestRender();
	}

	/**
	 * Mark the bottom suffix as temporary UI chrome that will later contract
	 * (for example a selector replacing the editor). While open, rows displaced
	 * by the chrome stay viewport-only instead of entering native scrollback.
	 */
	setTemporaryBottomChrome(active: boolean): void {
		if (this.#temporaryBottomChromeRequested === active) return;
		this.#temporaryBottomChromeRequested = active;
		this.requestRender();
	}

	#childTemporaryBottomChromeActive(component: Component): boolean {
		if (component.isTemporaryBottomChromeActive?.() === true) return true;
		if (!(component instanceof Container)) return false;
		for (const child of component.children) {
			if (this.#childTemporaryBottomChromeActive(child)) return true;
		}
		return false;
	}

	#temporaryBottomChromeIsRequested(): boolean {
		if (this.#temporaryBottomChromeRequested) return true;
		for (const child of this.children) {
			if (this.#childTemporaryBottomChromeActive(child)) return true;
		}
		return false;
	}

	/** Report the logical output producer revision without coupling TUI to message types. */
	setViewportOutputSource(source: ViewportOutputSource | null): void {
		const previous = this.#viewportOutputSource;
		if (
			(source === null && previous === null) ||
			(source !== null &&
				previous !== null &&
				source.identity === previous.identity &&
				source.revision === previous.revision)
		) {
			renderMetrics.recordStructuralCounter("viewportOutputSourceEqualNoops");
			return;
		}
		const identityReset = source === null || previous === null || previous.identity !== source.identity;
		// Same-identity revisions are a high-water mark. A delayed stale observation
		// must not lower it, because observing that revision again would otherwise
		// look like fresh output while the user owns the manual viewport.
		if (!identityReset && source.revision < previous.revision) return;
		if (!identityReset && source.revision > previous.revision && this.#manualViewportTop !== undefined) {
			this.#manualOutputNotice = true;
		}
		if (identityReset || this.#manualViewportTop === undefined) this.#manualOutputNotice = false;
		this.#viewportOutputSource = source;
		if (identityReset) {
			this.#hostInput = [];
			this.#followHostHistory();
			this.#viewportAnchorRenderCache = undefined;
		}
		this.requestRender();
	}

	/** Register the direct child whose rows are eligible for semantic viewport anchoring. */
	setViewportAnchorComponent(component: Component | null): void {
		if (component !== null && !isViewportAnchorProvider(component)) {
			throw new TypeError("Viewport anchor components must provide renderer-owned row metadata");
		}
		if (this.#viewportAnchorComponent === component) return;
		this.#viewportAnchorComponent = component;
		this.#viewportAnchorRenderCache = undefined;
		this.#viewportAnchorFrame = null;
		this.#focusedInAnchorCache = undefined;
	}
	/** Returns the direct component registered as the semantic viewport anchor source. */
	getViewportAnchorComponent(): Component | null {
		return this.#viewportAnchorComponent;
	}
	#captureManualResumeViewportTop(): void {
		this.#compactReplayFrontier = false;
		if (this.#latestRenderedFrontierSpacerLineCount === 0) return;
		const committedFrontier = this.#scrollbackResumeViewportTop ?? this.#nativeScrollbackViewportTop;
		this.#manualResumeViewportTop = committedFrontier > 0 ? committedFrontier : undefined;
	}

	/** Clear manual viewport ownership and durable history before replacing the transcript identity. */
	resetViewportAnchorIntent(): void {
		if (this.#temporaryBottomChromeBaseLineCount !== undefined) this.#temporaryBottomChromeReset = true;
		this.#hostInput = [];
		this.#followHostHistory();
		this.#manualPageCells = undefined;
		this.#manualViewportTop = undefined;
		this.#manualViewportAnchor = null;
		this.#manualViewportFallbackAnchors = [];
		this.#reconcileMissingViewportAnchor = false;
		this.#viewportAnchorFrame = null;
		this.#scrollbackResumeViewportTop = undefined;
		this.#suffixContractionFrontier = false;
		this.#nativeScrollbackViewportTop = 0;
		this.#compactReplayFrontier = false;
		this.#nativeScrollbackAdmissionPending = false;
		this.#liveTailActive = false;
		this.#latestHasLiveTail = false;
		this.#liveTailBaselineViewportTop = 0;
		this.#liveOverlapEnd = 0;
		this.#archivedViewportFill = false;
		this.#archivedMasks = [];
		this.#livePreviewStart = undefined;
		this.#latestPreviewAdmissionStart = undefined;
		this.#latestPreviewAdmissionSafe = false;
		this.#latestPreviewSettlementLineCount = null;
		this.#liveAdmissionRows = [];
		this.#partialLaneRow = undefined;
		this.#foldedHistory = undefined;
		this.#manualResumeViewportTop = undefined;
		this.#manualAnchoredResume = undefined;
		this.#anchoredHandoff = undefined;
		this.#leadingToolRows = 0;
		this.#latestBodyStart = 0;
		this.#latestBodyRows = 0;
		this.#inspectionSource = undefined;
		this.#paintedOutputSource = null;
		this.#latestRenderedFramePainted = false;
		this.#transcriptIdentityResetPending = true;
		this.#manualOutputNotice = false;
		this.#paintedManualOutputNotice = false;
		this.#committedTranscriptRows = [];
		this.#liveCommittedRowsMeta = null;
		// The old transcript identity is being replaced wholesale, which supersedes
		// any stale old-width artifact a deferred settle repair would have fixed.
		// Cancel both the armed timer and a pending deferred repair so an unrelated
		// later render cannot trigger an out-of-window full clear+replay.
		if (this.#widthSettleTimer) {
			clearTimeout(this.#widthSettleTimer);
			this.#widthSettleTimer = undefined;
		}
		this.#widthSettleRepairPending = false;
		// Replacing the transcript identity starts a new durable history namespace.
		this.#durableLineCount = 0;
		this.#durableRenderedLines.length = 0;
		this.#durableRawLines.length = 0;
		this.#transcriptIdentityReplaced = true;
	}

	/** Allow one semantic-neighbor reconciliation after a definitive same-transcript rebuild. */
	prepareViewportAnchorForTranscriptRebuild(): void {
		this.#transcriptRebuildPending = true;
		this.#manualResumeViewportTop = undefined;
		if (this.#manualViewportAnchor !== null) this.#reconcileMissingViewportAnchor = true;
	}

	#suspendRasterLeasesForManualViewport(resume: () => void): boolean {
		if (this.#manualViewportTop !== undefined) return false;
		if (this.#rasterLeases.size === 0 && this.#rasterCleanup.size === 0) return false;
		if (this.#manualViewportLeaseSuspendPending) return true;

		this.#manualViewportLeaseSuspendPending = true;
		void this.#clearRasterForPaging().then(cleared => {
			this.#manualViewportLeaseSuspendPending = false;
			if (cleared) resume();
		});
		return true;
	}

	async #clearRasterForPaging(): Promise<boolean> {
		const lifecycle = this.#rasterLifecycle;
		this.#revokeRasterLeases("manual-viewport");
		try {
			const result = await this.notifyTerminalLifecycle({
				kind: "explicit-cleanup",
				source: "tui",
				terminalGeneration: this.#terminalGeneration,
			});
			return lifecycle === this.#rasterLifecycle && result.stillPending === 0 && this.#rasterCleanup.size === 0;
		} catch {
			// Keep the failed erase in the lifecycle queue and refuse this page.
			return false;
		}
	}

	/** Reveal a semantic viewport anchor without changing the rendered content width. */
	revealViewportAnchor(id: ViewportAnchorId, alignment: "top" | "center" | "bottom"): boolean {
		const height = this.terminal.rows;
		const width = this.terminal.columns;
		const frame = this.#viewportAnchorFrame;
		const transcriptCapacity = this.#manualTranscriptCapacity(height);
		if (height <= 0 || width <= 0 || transcriptCapacity === 0 || this.#previousLines.length === 0 || frame === null)
			return false;

		let selectedRow = frame.anchors.findIndex(anchor => anchor?.id === id);
		if (alignment === "bottom") {
			for (let row = frame.anchors.length - 1; row >= 0; row--) {
				if (frame.anchors[row]?.id === id) {
					selectedRow = row;
					break;
				}
			}
		}
		const selected = selectedRow < 0 ? null : frame.anchors[selectedRow];
		if (selected === null) return false;

		const desiredScreenRow =
			alignment === "top" ? 0 : alignment === "center" ? Math.floor(transcriptCapacity / 2) : transcriptCapacity - 1;
		const targetViewportTop = Math.max(0, frame.startRow + selectedRow - desiredScreenRow);
		if (
			this.#manualViewportTop === undefined &&
			this.#suspendRasterLeasesForManualViewport(() => this.revealViewportAnchor(id, alignment))
		)
			return true;
		if (this.#manualViewportTop === undefined) this.#captureManualResumeViewportTop();
		this.#manualViewportAnchor = {
			id: selected.id,
			graphemeIndex:
				alignment === "bottom"
					? Math.max(selected.graphemeStart, selected.graphemeEnd - 1)
					: selected.graphemeStart,
			cellOffset: alignment === "bottom" ? Math.max(selected.cellStart, selected.cellEnd - 1) : selected.cellStart,
			desiredScreenRow,
		};
		const firstCandidateRow = Math.max(0, targetViewportTop - frame.startRow);
		const lastCandidateRow = Math.min(frame.anchors.length, targetViewportTop + transcriptCapacity - frame.startRow);
		const fallbacks: ManualViewportAnchor[] = [];
		for (let row = firstCandidateRow; row < lastCandidateRow; row++) {
			const anchor = frame.anchors[row];
			if (anchor === null || row === selectedRow) continue;
			fallbacks.push({
				id: anchor.id,
				graphemeIndex: anchor.graphemeStart,
				cellOffset: anchor.cellStart,
				desiredScreenRow: row + frame.startRow - targetViewportTop,
			});
		}
		fallbacks.sort(
			(a, b) =>
				Math.abs(a.desiredScreenRow - this.#manualViewportAnchor!.desiredScreenRow) -
				Math.abs(b.desiredScreenRow - this.#manualViewportAnchor!.desiredScreenRow),
		);
		this.#manualViewportFallbackAnchors = fallbacks;
		this.#manualViewportTop = this.#viewportTopRow;
		this.#reconcileMissingViewportAnchor = false;
		this.requestRender();
		return true;
	}

	// A native pager owns only the scroll position. Keep rendering the live
	// transcript behind it so a resize can never archive an old page again.
	#moveHostHistory(offset: number): void {
		// Keep the anchor signed: a boundary rebase may shrink the logical
		// frontier below an acknowledged host offset without moving the host.
		this.#hostHistoryTop = offset ? this.#nativeScrollbackViewportTop - offset : undefined;
		this.#pendingHostOffset = offset;
		if (this.#inFlightHostOffset === undefined) void this.#drainHostScroll();
	}

	async #drainHostScroll(): Promise<void> {
		try {
			if (this.#pendingHostOffset && (this.#rasterLeases.size || this.#rasterCleanup.size)) {
				// Reserve the drain before erasure. Wheel input can update the pending
				// offset, and a follow can cancel the page before it reaches the host.
				this.#inFlightHostOffset = this.#pendingHostOffset;
				if (!(await this.#clearRasterForPaging()) || !this.#pendingHostOffset) {
					this.#pendingHostOffset = undefined;
					this.#hostHistoryTop = undefined;
					return;
				}
			}
			// Coalesce rapid wheel events. A return to the bottom must be sent
			// after any outstanding PageUp, never raced against it.
			while (this.#pendingHostOffset !== undefined) {
				const offset = this.#pendingHostOffset;
				this.#pendingHostOffset = undefined;
				this.#inFlightHostOffset = offset;
				let result = await this.#sendHostOffset(offset);
				// A queued delta needs the host's clamp, not the requested offset.
				// Repeat the absolute page once; keep coalescing while it settles.
				if (offset && result === undefined && this.#pendingHostOffset) {
					this.#hostScrollNeedsReset = true;
					result = await this.#sendHostOffset(offset);
				}
				// The requested top is optimistic. Track possible host movement even
				// across coalesced requests; an unsent request cannot undo it.
				if (result !== "unsent") this.#hostScrollNeedsReset = result !== 0;
				const actual = result === "unsent" ? undefined : result;
				if ((result === "unsent" && !this.#hostScrollNeedsReset) || (actual === 0 && offset > 0)) {
					if (result === "unsent") this.#hostScrollUnavailable = true;
					// A live pane with no history cannot page. Keep the full
					// movement unless the user explicitly returned to live.
					const distance = this.#pendingHostOffset ?? offset;
					this.#pendingHostOffset = undefined;
					this.#hostHistoryTop = undefined;
					if (!this.#stopped && distance) this.#scrollLocalViewportBy(-distance);
					continue;
				}
				// Zero is an explicit return to live and always wins.
				if (this.#pendingHostOffset === 0) {
					if (actual === 0) this.#pendingHostOffset = undefined;
					else continue;
				}
				if (this.#pendingHostOffset !== undefined && actual !== undefined) {
					// Preserve a queued wheel delta, not a guessed absolute offset.
					this.#moveHostHistory(Math.max(0, this.#pendingHostOffset + actual - offset));
					continue;
				}
				if (actual !== undefined && (offset !== 0 || actual === 0)) {
					// Rebase at acknowledgment. A preview can move the live screen
					// without adding any rows to the host's scrollback.
					this.#hostHistoryTop = actual ? this.#nativeScrollbackViewportTop - actual : undefined;
					continue;
				}
				// A lost reply does not mean the host did not move. Restore its
				// live viewport before handing the page back to the local pager.
				// A queued absolute target was based on the optimistic request,
				// so replay it locally at that row instead of sending it blind.
				const localTarget = this.#pendingHostOffset ?? offset;
				this.#pendingHostOffset = undefined;
				this.#hostRecoveryTarget = localTarget;
				this.#inFlightHostOffset = 0;
				const resetResult = await this.#sendHostOffset(0);
				this.#hostScrollNeedsReset = resetResult !== 0;
				const queuedTarget = this.#pendingHostOffset;
				this.#pendingHostOffset = undefined;
				this.#hostRecoveryTarget = undefined;
				this.#hostHistoryTop = undefined;
				if (queuedTarget === 0) {
					// A confirmed reset already satisfied the live request; otherwise
					// keep it queued so the drain retries the return to live.
					if (resetResult !== 0) this.#pendingHostOffset = 0;
					continue;
				}
				this.#hostScrollUnavailable = true;
				const target = queuedTarget ?? localTarget;
				if (!this.#stopped && target) this.#scrollLocalViewportBy(-target);
			}
		} finally {
			this.#inFlightHostOffset = undefined;
			this.#hostRecoveryTarget = undefined;
			if (this.#hostScrollNeedsReset) {
				// Replaying into the input gate would retry indefinitely while offline.
				if (this.#stopped) this.#hostInput = [];
			} else {
				const queued = this.#hostInput;
				this.#hostInput = [];
				const owner = this.#focusedComponent;
				for (const data of queued) {
					if (this.#stopped || owner !== this.#focusedComponent) break;
					this.#handleInput(data);
				}
			}
		}
	}

	async #sendHostOffset(offset: number): Promise<number | "unsent" | undefined> {
		try {
			return await this.options.scrollHistory?.(offset);
		} catch {
			return undefined;
		}
	}

	#followHostHistory(): boolean {
		const paged = this.#hostHistoryTop !== undefined;
		if (paged && this.#inFlightHostOffset === 0) {
			// Cancel a newer page without reissuing the outstanding return, but keep
			// a queued live request so a failed reset is retried.
			this.#pendingHostOffset = 0;
			this.#hostHistoryTop = undefined;
		} else if (paged || (this.#hostScrollNeedsReset && this.#inFlightHostOffset === undefined)) {
			this.#moveHostHistory(0);
		}
		return paged || this.#hostScrollNeedsReset;
	}

	scrollViewportBy(
		deltaRows: number,
		options?: {
			/** edge: PageUp/PageDown pin; stable: preserve/center pin for fine wheel motion */
			pin?: "edge" | "stable";
		},
	): boolean {
		if (this.#shell) return this.#scrollShellMainViewportBy(deltaRows);
		this.#hostResizeProbeScope++;
		const height = this.terminal.rows;
		const width = this.terminal.columns;
		if (height <= 0 || width <= 0 || this.#previousLines.length === 0) return false;
		if (!Number.isFinite(deltaRows)) return false;
		const delta = Math.trunc(deltaRows);
		if (delta === 0) return false;
		if (
			this.options.scrollHistory &&
			!this.#hostScrollUnavailable &&
			this.#manualViewportTop === undefined &&
			!this.#mouseButtonDown &&
			this.overlayStack.length === 0 &&
			this.#viewportAnchorComponent &&
			this.#viewportOutputSource &&
			(this.#hostHistoryTop !== undefined ||
				(delta < 0 && this.#nativeScrollbackViewportTop > 0 && this.#viewportTopRow > 0))
		) {
			// Pending navigation is relative to the request, not to any rows
			// streamed in the meantime. After acknowledgment the page stays put.
			const frontier = this.#nativeScrollbackViewportTop;
			const current =
				this.#pendingHostOffset ??
				this.#hostRecoveryTarget ??
				this.#inFlightHostOffset ??
				frontier - (this.#hostHistoryTop ?? frontier);
			const target = current - delta;
			// A boundary rebase can leave the acknowledged host offset above the
			// logical frontier. Keep relative movement outbound there and let the
			// host clamp instead of pulling the page back toward live.
			const upper = current > frontier ? Math.max(current, target) : frontier;
			this.#moveHostHistory(Math.max(0, Math.min(upper, target)));
			return true;
		}
		return this.#scrollLocalViewportBy(delta, options?.pin);
	}

	#scrollLocalViewportBy(delta: number, pin: "edge" | "stable" = "stable"): boolean {
		const height = this.terminal.rows;
		const width = this.terminal.columns;
		// A host reply or raster suspension may outlive the original frame.
		if (height <= 0 || width <= 0 || this.#previousLines.length === 0) return false;
		const previousManualViewportTop = this.#manualViewportTop;
		const previousManualViewportAnchor = this.#manualViewportAnchor;
		const previousManualViewportFallbackAnchors = this.#manualViewportFallbackAnchors;
		const previousReconcileMissingViewportAnchor = this.#reconcileMissingViewportAnchor;
		const previousManualResumeViewportTop = this.#manualResumeViewportTop;

		const direction: -1 | 1 = delta < 0 ? -1 : 1;
		const transcriptCapacity = this.#manualTranscriptCapacity(height);
		const maxViewportTop = Math.max(0, this.#manualTranscriptLineCount - transcriptCapacity);
		let currentViewportTop = Math.max(0, Math.min(maxViewportTop, this.#manualViewportTop ?? this.#viewportTopRow));
		const frame = this.#viewportAnchorFrame;
		if (this.#manualViewportAnchor !== null) {
			if (frame === null) return false;
			const resolvedViewportTop = this.#resolveManualAnchor(frame);
			if (resolvedViewportTop === null) return false;
			currentViewportTop = Math.max(0, Math.min(maxViewportTop, resolvedViewportTop));
		}
		const targetViewportTop = Math.max(0, Math.min(maxViewportTop, currentViewportTop + delta));
		// Downward input at an already-live bottom is a no-op; it must not silently
		// acquire manual ownership and freeze the next semantic output. Manual owners
		// that reach the same boundary transition through the existing live transaction.
		if (direction > 0 && targetViewportTop === maxViewportTop) {
			if (this.#manualViewportTop === undefined && currentViewportTop === maxViewportTop) return true;
			if (this.#manualViewportTop !== undefined) return this.followLiveViewport();
		}
		if (
			this.#manualViewportTop === undefined &&
			this.#suspendRasterLeasesForManualViewport(() => this.#scrollLocalViewportBy(delta, pin))
		)
			return true;
		if (frame !== null) {
			const desiredScreenRow =
				this.#manualViewportAnchor?.desiredScreenRow ??
				(pin === "edge"
					? direction < 0
						? 0
						: Math.max(0, transcriptCapacity - 1)
					: Math.floor(transcriptCapacity / 2));
			const targetRow = targetViewportTop + desiredScreenRow - frame.startRow;
			let selected: { row: number; anchor: ViewportAnchorRow } | undefined;
			const firstCandidateRow = Math.max(0, targetViewportTop - frame.startRow);
			const lastCandidateRow = Math.min(
				frame.anchors.length,
				targetViewportTop + transcriptCapacity - frame.startRow,
			);
			for (let row = firstCandidateRow; row < lastCandidateRow; row++) {
				const anchor = frame.anchors[row];
				if (anchor === null) continue;
				if (
					selected === undefined ||
					Math.abs(row - targetRow) < Math.abs(selected.row - targetRow) ||
					(Math.abs(row - targetRow) === Math.abs(selected.row - targetRow) &&
						(direction < 0 ? row < selected.row : row > selected.row))
				)
					selected = { row, anchor };
			}
			if (selected === undefined) {
				// A page can consist entirely of non-semantic rows such as tool output,
				// transient panels, or pinned chrome. Fall back to numeric viewport
				// ownership so PageUp/PageDown can continue through those rows instead
				// of becoming an intermittent no-op. A later page with an eligible row
				// will establish a fresh semantic anchor.
				this.#manualViewportAnchor = null;
				this.#manualViewportFallbackAnchors = [];
				this.#reconcileMissingViewportAnchor = false;
			} else {
				this.#manualViewportAnchor = {
					id: selected.anchor.id,
					graphemeIndex:
						direction < 0
							? selected.anchor.graphemeStart
							: Math.max(selected.anchor.graphemeStart, selected.anchor.graphemeEnd - 1),
					cellOffset:
						direction < 0
							? selected.anchor.cellStart
							: Math.max(selected.anchor.cellStart, selected.anchor.cellEnd - 1),
					desiredScreenRow: selected.row + frame.startRow - targetViewportTop,
				};
				const fallbacks: ManualViewportAnchor[] = [];
				for (let row = firstCandidateRow; row < lastCandidateRow; row++) {
					const anchor = frame.anchors[row];
					if (anchor === null || row === selected.row) continue;
					fallbacks.push({
						id: anchor.id,
						graphemeIndex:
							direction < 0 ? anchor.graphemeStart : Math.max(anchor.graphemeStart, anchor.graphemeEnd - 1),
						cellOffset: direction < 0 ? anchor.cellStart : Math.max(anchor.cellStart, anchor.cellEnd - 1),
						desiredScreenRow: row + frame.startRow - targetViewportTop,
					});
				}
				fallbacks.sort(
					(a, b) =>
						Math.abs(a.desiredScreenRow - this.#manualViewportAnchor!.desiredScreenRow) -
						Math.abs(b.desiredScreenRow - this.#manualViewportAnchor!.desiredScreenRow),
				);
				this.#manualViewportFallbackAnchors = fallbacks;
			}
		}
		if (previousManualViewportTop === undefined) this.#captureManualResumeViewportTop();
		this.#manualViewportTop = targetViewportTop;
		let contentPainted = false;
		const painted = this.#repaintViewportFromLines(
			this.#previousLines,
			width,
			height,
			targetViewportTop,
			null,
			"manual viewport scroll",
			this.#manualViewportAnchor !== null,
			() => {
				contentPainted = true;
				this.#manualTranscriptLineCount = this.#latestRenderedTranscriptLineCount;
				this.#manualSuffixLineCount = this.#latestRenderedSuffixLineCount;
				this.#manualFrontierSpacerLineCount = this.#latestRenderedFrontierSpacerLineCount;
			},
			false,
			this.#kittyPlacementSpans,
			this.#kittyPlacementSpansForLines(this.#previousLines, this.#latestRenderedPlacementOwners),
			{
				transcriptLineCount: this.#manualTranscriptLineCount,
				suffixLineCount: this.#manualSuffixLineCount,
				frontierSpacerLineCount: this.#manualFrontierSpacerLineCount,
			},
			true,
		);
		if (!contentPainted) {
			this.#manualViewportTop = previousManualViewportTop;
			this.#manualViewportAnchor = previousManualViewportAnchor;
			this.#manualViewportFallbackAnchors = previousManualViewportFallbackAnchors;
			this.#reconcileMissingViewportAnchor = previousReconcileMissingViewportAnchor;
			this.#manualResumeViewportTop = previousManualResumeViewportTop;
		}
		return painted;
	}

	scrollViewportPages(direction: -1 | 1): boolean {
		if (this.#shell) {
			const changed = this.#shellMainViewport.scrollPages(direction);
			if (changed) this.requestRender(false, "shell-scroll");
			return changed;
		}
		const height = this.terminal.rows;
		return this.scrollViewportBy(direction * Math.max(1, this.#manualTranscriptCapacity(height) - 1), {
			pin: "edge",
		});
	}

	followLiveViewport(): boolean {
		if (this.#shell) {
			const changed = this.#shellMainViewport.followLive();
			if (changed) this.requestRender(false, "shell-follow");
			return changed;
		}
		this.#hostResizeProbeScope++;
		if (this.#followHostHistory() && this.#manualViewportTop === undefined) return true;
		try {
			return this.#followLiveViewport();
		} finally {
			this.#finishScrollbackFrame();
		}
	}

	#followLiveViewport(): boolean {
		if (this.#manualViewportTop === undefined) return false;
		const height = this.terminal.rows;
		const width = this.terminal.columns;
		// Manual rendering can drop transient padding from the latest frame; restore the
		// frontier captured when manual history began before rebuilding the live viewport.
		const committedFrontier =
			this.#latestHasLiveTail || this.#leadingToolRows ? undefined : this.#manualResumeViewportTop;
		const paddedLiveLines = this.#padBeforeBottomPinnedComponent(
			this.#latestRenderedLines,
			committedFrontier === undefined ? height : Math.max(height, committedFrontier + height),
			this.#latestRenderedSuffixLineCount,
		);
		const liveLines = paddedLiveLines.lines;
		const liveTranscriptLineCount = this.#latestRenderedTranscriptLineCount;
		const liveSuffixLineCount = this.#latestRenderedSuffixLineCount;
		const liveFrontierSpacerLineCount =
			this.#latestRenderedFrontierSpacerLineCount + paddedLiveLines.insertedBlankRows;
		const liveKittyPlacementSpans = this.#kittyPlacementSpansForLines(liveLines, this.#latestRenderedPlacementOwners);
		let liveCursorPosition = this.#lastCursorPosition;
		if (liveCursorPosition !== null && liveCursorPosition.row >= paddedLiveLines.insertionRow) {
			liveCursorPosition = {
				...liveCursorPosition,
				row: liveCursorPosition.row + paddedLiveLines.insertedBlankRows,
			};
		}
		const liveViewportTop = Math.max(0, liveLines.length - height);
		if (this.#manualAnchoredResume && !this.#latestHasLiveTail) {
			this.#appendManualAnchoredResumeTail(liveLines, width, height);
		} else {
			if (this.#manualAnchoredResume) this.#remapManualAnchoredResumeFrontier(liveLines);
			// Manual paging paints in place. The rows that left the *live* viewport
			// while we were reading have not actually scrolled through the terminal.
			const frontier = this.#nativeScrollbackViewportTop;
			const settledEnd = this.#latestHasLiveTail ? (this.#livePreviewStart ?? frontier) : liveTranscriptLineCount;
			const end = Math.min(liveViewportTop, settledEnd);
			// A clipping host keeps committed rows archived on height growth.
			// Leave any overlap above the transcript rather than duplicating
			// those rows or introducing a gap under the last card.
			if (
				!this.#inspectionSource &&
				!this.#latestHasLiveTail &&
				this.#viewportOutputSource &&
				this.#bottomPinnedComponent &&
				frontier > liveViewportTop &&
				frontier < liveTranscriptLineCount
			) {
				this.#liveOverlapEnd = frontier;
				this.#scrollbackResumeViewportTop = frontier;
			}
			if (
				end > frontier &&
				!this.#inspectionSource &&
				!this.#clearOnShrinkReplays() &&
				this.#bottomPinnedComponent &&
				(!this.#widthSettleRepairPending || (this.#viewportAnchorComponent && this.#viewportOutputSource)) &&
				!this.#tabWidthRepairPending
			) {
				if (!this.#commitSettledRowsToScrollback(liveLines, width, height, frontier, end)) return false;
				if (end >= (this.#scrollbackResumeViewportTop ?? 0)) this.#scrollbackResumeViewportTop = undefined;
			}
		}
		return this.#repaintViewportFromLines(
			liveLines,
			width,
			height,
			liveViewportTop,
			liveCursorPosition,
			"manual viewport follow live",
			false,
			() => {
				this.#manualViewportTop = undefined;
				this.#manualViewportAnchor = null;
				this.#manualViewportFallbackAnchors = [];
				this.#reconcileMissingViewportAnchor = false;
				this.#manualOutputNotice = false;
				this.#committedTranscriptRows = [];
				this.#liveCommittedRowsMeta = null;
				this.#paintedManualOutputNotice = false;
				this.#manualResumeViewportTop = undefined;
				this.#lastCursorPosition = liveCursorPosition;
				this.#previousLines = liveLines;
				this.#manualTranscriptLineCount = liveTranscriptLineCount;
				this.#manualSuffixLineCount = liveSuffixLineCount;
				this.#manualFrontierSpacerLineCount = liveFrontierSpacerLineCount;
				this.#latestRenderedLines = liveLines.slice();
				// A tool can finish while the manual page owns the screen. The
				// repaint just committed its result; do not resume a stale preview
				// if another foreground handoff follows immediately.
				if (this.#liveTailActive && !this.#latestHasLiveTail) {
					this.#liveResizeSeen = true;
					this.#liveTailActive = false;
					this.#foldedHistory = undefined;
				}
				this.#paintedOutputSource = this.#viewportOutputSource;
				this.#latestRenderedFramePainted = true;
				this.#latestRenderedFrontierSpacerLineCount = liveFrontierSpacerLineCount;
				if (
					!this.#inspectionSource &&
					!this.#liveTailActive &&
					!this.#latestHasLiveTail &&
					this.#scrollbackResumeViewportTop === undefined
				) {
					this.#nativeScrollbackViewportTop = liveViewportTop;
				}
				this.#nativeScrollbackAdmissionPending = liveLines.length > this.#durableLineCount;
				// Repairs deferred while the user was reading scrollback run only
				// after the transactional live repaint has committed.
				if (this.#widthSettleRepairPending || this.#tabWidthRepairPending) {
					this.requestRender(
						true,
						this.#tabWidthRepairPending ? "tab-width-change.deferred" : "resize.width-settled.deferred",
					);
				}
			},
			true,
			this.#kittyPlacementSpans,
			liveKittyPlacementSpans,
			{
				transcriptLineCount: liveTranscriptLineCount,
				suffixLineCount: liveSuffixLineCount,
				frontierSpacerLineCount: liveFrontierSpacerLineCount,
			},
		);
	}

	/**
	 * Show an overlay component with configurable positioning and sizing.
	 * Returns a handle to control the overlay's visibility.
	 */
	showOverlay(component: Component, options?: OverlayOptions): OverlayHandle {
		const entry = { component, options, preFocus: this.#focusedComponent, hidden: false, mouseBounds: undefined };

		this.#compactReplayFrontier = false;
		this.overlayStack.push(entry);
		// Only focus if overlay is actually visible
		if (this.#isOverlayVisible(entry)) {
			this.setFocus(component);
		}
		this.#hideCursor();
		this.requestRender();

		// Return handle for controlling this overlay
		return {
			hide: () => {
				const index = this.overlayStack.indexOf(entry);
				if (index !== -1) {
					entry.mouseBounds = undefined;

					this.overlayStack.splice(index, 1);
					// Restore focus if this overlay had focus
					if (this.#focusedComponent === component) {
						const topVisible = this.#getTopmostVisibleOverlay();
						this.setFocus(topVisible?.component ?? entry.preFocus);
					}
					if (this.overlayStack.length === 0) this.#hideCursor();
					this.requestRender();
				}
			},
			setHidden: (hidden: boolean) => {
				if (entry.hidden === hidden) return;
				entry.hidden = hidden;
				entry.mouseBounds = undefined;

				// Update focus when hiding/showing
				if (hidden) {
					// If this overlay had focus, move focus to next visible or preFocus
					if (this.#focusedComponent === component) {
						const topVisible = this.#getTopmostVisibleOverlay();
						this.setFocus(topVisible?.component ?? entry.preFocus);
					}
				} else {
					// Restore focus to this overlay when showing (if it's actually visible)
					if (this.#isOverlayVisible(entry)) {
						this.setFocus(component);
					}
				}
				this.requestRender();
			},
			isHidden: () => entry.hidden,
		};
	}

	/** Hide the topmost overlay and restore previous focus. */
	hideOverlay(): void {
		const overlay = this.overlayStack.pop();
		if (!overlay) return;
		overlay.mouseBounds = undefined;
		// Find topmost visible overlay, or fall back to preFocus
		const topVisible = this.#getTopmostVisibleOverlay();
		this.setFocus(topVisible?.component ?? overlay.preFocus);
		if (this.overlayStack.length === 0) this.#hideCursor();
		this.requestRender();
	}

	/** Check if there are any visible overlays */
	hasOverlay(): boolean {
		return this.overlayStack.some(o => this.#isOverlayVisible(o));
	}

	/** Check if an overlay entry is currently visible */
	#isOverlayVisible(
		entry: (typeof this.overlayStack)[number],
		width = this.terminal.columns,
		height = this.terminal.rows,
	): boolean {
		if (entry.hidden) return false;
		if (entry.options?.visible) {
			return entry.options.visible(width, height);
		}
		return true;
	}

	/** Find the topmost visible overlay, if any */
	#getTopmostVisibleOverlay(): (typeof this.overlayStack)[number] | undefined {
		for (let i = this.overlayStack.length - 1; i >= 0; i--) {
			if (this.#isOverlayVisible(this.overlayStack[i])) {
				return this.overlayStack[i];
			}
		}
		return undefined;
	}

	override invalidate(): void {
		super.invalidate();
		this.#viewportAnchorRenderCache = undefined;
		for (const overlay of this.overlayStack) overlay.component.invalidate?.();
		for (const overlay of this.overlayStack) overlay.mouseBounds = undefined;
	}

	acquireRasterLease(request: RasterLeaseRequest): Promise<RasterLeaseAcquireResult> {
		return this.#enqueueRaster(isCurrentLifecycle => {
			if (!isCurrentLifecycle()) return { status: "rejected", reason: "terminal-unavailable" } as const;
			if (
				!request ||
				typeof request.ownerId !== "string" ||
				!request.rect ||
				typeof request.erase !== "object" ||
				request.erase.type !== "raster-erase" ||
				!(request.erase.bytes instanceof Uint8Array) ||
				(request.onInvalidated !== undefined && typeof request.onInvalidated !== "function")
			)
				return { status: "rejected", reason: "invalid-geometry" };
			if (!this.#validRect(request.rect)) return { status: "rejected", reason: "invalid-geometry" };
			if (!this.terminalAvailable) return { status: "rejected", reason: "terminal-unavailable" };
			// Local paging alone does not confirm that the host returned to live.
			if (this.manualViewportActive || this.#hostScrollNeedsReset)
				return { status: "rejected", reason: "manual-viewport" };
			if (
				this.#rasterLeases.has(request.ownerId) ||
				this.#rasterCleanup.has(request.ownerId) ||
				[...this.#rasterLeases.values()].some(l => this.#intersects(l.token.rect, request.rect)) ||
				[...this.#rasterCleanup.values()].some(l => this.#intersects(l.token.rect, request.rect))
			)
				return { status: "rejected", reason: "owner-conflict" };
			const token = Object.freeze({
				ownerId: request.ownerId,
				generation: ++this.#rasterGeneration,
				rect: Object.freeze({ ...request.rect }),
			});
			this.#rasterLeases.set(request.ownerId, {
				token,
				erase: new Uint8Array(request.erase.bytes),
				callback: request.onInvalidated,
				revoked: false,
			});
			return { status: "acquired", token };
		});
	}
	submitTerminalOutput(
		request: Readonly<{ operation: TerminalOutputOperation; token?: RasterLeaseToken }>,
	): Promise<TerminalOutputAck> {
		return this.#enqueueRaster(async isCurrentLifecycle => {
			const id = ++this.#rasterQueueId;
			const rawOperation0 =
				request && typeof request === "object" ? (request as { operation?: unknown }).operation : undefined;
			const operation0 =
				rawOperation0 &&
				typeof rawOperation0 === "object" &&
				typeof (rawOperation0 as { type?: unknown }).type === "string"
					? (rawOperation0 as { type: string }).type
					: "queued-output";
			if (!isCurrentLifecycle())
				return { queueId: id, operation: operation0 as TerminalOutputOperation["type"], status: "failed" as const };
			const rawOperation =
				request && typeof request === "object" ? (request as { operation?: unknown }).operation : undefined;
			const operation =
				rawOperation &&
				typeof rawOperation === "object" &&
				typeof (rawOperation as { type?: unknown }).type === "string"
					? (rawOperation as { type: string }).type
					: "queued-output";
			const failed = () => ({
				queueId: id,
				operation: operation as TerminalOutputOperation["type"],
				status: "failed" as const,
			});
			if (!rawOperation || typeof rawOperation !== "object") return failed();
			const op = rawOperation as unknown as TerminalOutputOperation;
			if (
				![
					"generic-render",
					"generic-full-redraw",
					"raster-multipart-batch",
					"raster-erase",
					"raster-probe",
					"queued-output",
				].includes(op.type as string)
			)
				return failed();
			if (
				(op.type === "generic-render" || op.type === "generic-full-redraw") &&
				(!this.#validRect(op.rect as CellRect) || !(op.bytes instanceof Uint8Array))
			)
				return failed();
			if (
				op.type === "raster-multipart-batch" &&
				(!Array.isArray(op.records) ||
					!op.records.every((b: unknown) => b instanceof Uint8Array) ||
					(op.prefix !== undefined && !(op.prefix instanceof Uint8Array)) ||
					(op.afterPrefix !== undefined && typeof op.afterPrefix !== "function") ||
					(op.shouldWrite !== undefined && typeof op.shouldWrite !== "function") ||
					(op.replayPrefix !== undefined && !(op.replayPrefix instanceof Uint8Array)) ||
					(op.suffix !== undefined && !(op.suffix instanceof Uint8Array)) ||
					(op.abortSuffix !== undefined && !(op.abortSuffix instanceof Uint8Array)) ||
					(op.restoreCursorVisibility !== undefined && typeof op.restoreCursorVisibility !== "boolean") ||
					((op.replayPrefix !== undefined || op.abortSuffix !== undefined) &&
						(op.prefix === undefined || op.afterPrefix === undefined)))
			)
				return failed();
			if (
				(op.type === "raster-erase" || op.type === "raster-probe" || op.type === "queued-output") &&
				(!(op.bytes instanceof Uint8Array) ||
					(op.type === "queued-output" &&
						((op.shouldWrite !== undefined && typeof op.shouldWrite !== "function") ||
							(op.onWritten !== undefined && typeof op.onWritten !== "function"))))
			)
				return failed();
			if (op.type.startsWith("raster-") && op.type !== "raster-probe") {
				const lease = request?.token && this.#rasterLeases.get(request.token.ownerId);
				if (!lease || lease.revoked || lease.token !== request?.token)
					return { queueId: id, operation: op.type, status: lease?.revoked ? "revoked" : "stale-token" };
			}
			if ((op.type === "raster-multipart-batch" || op.type === "queued-output") && op.shouldWrite !== undefined) {
				let shouldWrite: boolean;
				try {
					shouldWrite = op.shouldWrite();
				} catch {
					return failed();
				}
				if (!shouldWrite) return { queueId: id, operation: op.type, status: "stale-token" };
			}
			if (op.type === "raster-multipart-batch" && op.prefix !== undefined && op.afterPrefix !== undefined) {
				const prefixWritten = this.#guardTerminalOperation(() => this.#emit(new TextDecoder().decode(op.prefix)));
				if (!prefixWritten) return failed();
				const abortBarrier = () => {
					// Abort/cursor-restoration bytes are terminal writes: never emit
					// them once the running epoch ended (e.g. a user predicate that
					// itself stops the terminal before throwing or returning false).
					if (!isCurrentLifecycle()) return;
					const abortSuffix = op.abortSuffix === undefined ? "" : new TextDecoder().decode(op.abortSuffix);
					const cursorVisibility = op.restoreCursorVisibility ? this.#cursorVisibilitySequence() : "";
					if (abortSuffix || cursorVisibility)
						this.#guardTerminalOperation(() => this.#emit(abortSuffix + cursorVisibility));
				};
				const flushed = await (this.terminal as Terminal & { flush?: () => Promise<boolean> }).flush?.();
				// Async boundary: the terminal may have stopped while we awaited.
				if (!isCurrentLifecycle()) return failed();
				if (flushed === false) {
					if (isCurrentLifecycle()) abortBarrier();
					return failed();
				}
				let afterPrefixSucceeded: boolean;
				try {
					afterPrefixSucceeded = await op.afterPrefix();
				} catch {
					if (isCurrentLifecycle()) abortBarrier();
					return failed();
				}
				if (afterPrefixSucceeded !== true) {
					if (isCurrentLifecycle()) abortBarrier();
					return failed();
				}
				// Async boundary: afterPrefix awaited external work; re-check epoch.
				if (!isCurrentLifecycle()) return failed();
				const currentLease = this.#rasterLeases.get(request.token?.ownerId ?? "");
				if (!currentLease || currentLease.revoked || currentLease.token !== request.token) {
					if (isCurrentLifecycle()) abortBarrier();
					return { queueId: id, operation: op.type, status: currentLease?.revoked ? "revoked" : "stale-token" };
				}
				if (op.shouldWrite !== undefined) {
					let shouldWrite: boolean;
					try {
						shouldWrite = op.shouldWrite();
					} catch {
						if (isCurrentLifecycle()) abortBarrier();
						return failed();
					}
					if (!shouldWrite) {
						if (isCurrentLifecycle()) abortBarrier();
						return { queueId: id, operation: op.type, status: "stale-token" };
					}
				}
			}
			// Final pre-write gate: an async body may have resumed after stop().
			if (!isCurrentLifecycle()) return failed();
			const bytes =
				op.type === "raster-multipart-batch"
					? op.records.map((b: Uint8Array) => new TextDecoder().decode(b)).join("")
					: new TextDecoder().decode(op.bytes);
			const finalBytes =
				op.type === "raster-multipart-batch"
					? `${op.afterPrefix === undefined && op.prefix !== undefined ? new TextDecoder().decode(op.prefix) : ""}${op.replayPrefix !== undefined ? new TextDecoder().decode(op.replayPrefix) : ""}${bytes}${op.suffix !== undefined ? new TextDecoder().decode(op.suffix) : ""}${op.restoreCursorVisibility ? this.#cursorVisibilitySequence() : ""}`
					: bytes;
			const dependent = op.type === "generic-render" || op.type === "generic-full-redraw";
			const ok = dependent
				? this.#writeProtectedRenderIngress(finalBytes)
				: this.#guardTerminalOperation(() => this.#emit(finalBytes));
			if (!ok && dependent) {
				const rect = (op as { rect: CellRect }).rect;
				const blockedBy = [...this.#rasterCleanup.entries()]
					.filter(([, record]) => this.#intersects(record.token.rect, rect))
					.map(([owner]) => owner);
				this.#pendingDependentGenericBytes.push({ bytes: new Uint8Array(op.bytes), rect, blockedBy });
			}
			if (ok && op.type === "queued-output") op.onWritten?.();
			return { queueId: id, operation: op.type, status: ok ? "written" : "failed", token: request.token };
		});
	}
	invalidateRasterLease(
		request: Readonly<{ token: RasterLeaseToken; cause: RasterLeaseInvalidatedNotification["cause"] }>,
	): Promise<TerminalOutputAck> {
		return this.#enqueueRaster(isCurrentLifecycle => {
			const id = ++this.#rasterQueueId,
				lease = this.#rasterLeases.get(request.token.ownerId);
			if (!isCurrentLifecycle())
				return { queueId: id, operation: "raster-erase" as const, status: "stale-token" as const };
			if (!lease || lease.token !== request.token)
				return { queueId: id, operation: "raster-erase", status: "stale-token" as const };
			lease.revoked = true;
			this.#rasterLeases.delete(request.token.ownerId);
			const erase = this.#cursorGuardedRasterSequence(new TextDecoder().decode(lease.erase));
			const ok = this.#guardTerminalOperation(() => this.#emit(erase));
			if (!ok)
				this.#rasterCleanup.set(request.token.ownerId, {
					token: lease.token,
					erase: lease.erase,
					callback: lease.callback,
					queueId: id,
					cause: request.cause,
					terminalGeneration: this.#terminalGeneration,
				});
			else
				lease.callback?.({
					type: "raster-lease-invalidated",
					queueId: id,
					token: lease.token,
					cause: request.cause,
					eraseAck: { queueId: id, operation: "raster-erase", status: "written", token: lease.token },
				});
			return {
				queueId: id,
				operation: "raster-erase" as const,
				status: ok ? ("written" as const) : ("failed" as const),
				token: lease.token,
			};
		});
	}
	notifyTerminalLifecycle(event: {
		kind: "availability-restored" | "explicit-cleanup";
		source: "tui" | "interactive-mode" | "transport";
		terminalGeneration: number;
	}): Promise<LifecycleCleanupAck> {
		if (
			!event ||
			(event.kind !== "availability-restored" && event.kind !== "explicit-cleanup") ||
			(event.source !== "tui" && event.source !== "interactive-mode" && event.source !== "transport") ||
			!Number.isSafeInteger(event.terminalGeneration) ||
			event.terminalGeneration < 0
		) {
			return Promise.reject(new TypeError("invalid terminal lifecycle event"));
		}
		return this.#enqueueRaster(isCurrentLifecycle => {
			if (!isCurrentLifecycle()) return { attempted: 0, written: 0, stillPending: 0 };
			if (event.terminalGeneration !== this.#terminalGeneration)
				return { attempted: 0, written: 0, stillPending: 0 };
			this.flushTerminalCleanup(true);
			if (this.#pendingTerminalCleanup.length > 0) {
				return {
					attempted: 0,
					written: 0,
					stillPending: this.#rasterCleanup.size + this.#pendingTerminalCleanup.length,
				};
			}
			let attempted = 0,
				written = 0;
			for (const [owner, r] of this.#rasterCleanup) {
				r.terminalGeneration = this.#terminalGeneration;
				attempted++;
				if (this.#writeLifecycleCleanup(this.#cursorGuardedRasterSequence(new TextDecoder().decode(r.erase)))) {
					written++;
					this.#rasterCleanup.delete(owner);
					const ack: TerminalOutputAck = {
						queueId: r.queueId,
						operation: "raster-erase",
						status: "written",
						token: r.token,
					};
					r.callback?.({
						type: "raster-lease-invalidated",
						queueId: r.queueId,
						token: r.token,
						cause: r.cause,
						eraseAck: ack,
					});
					const index = this.#pendingDependentGenericBytes.findIndex(item => item.blockedBy.includes(owner));
					if (index >= 0) {
						const item = this.#pendingDependentGenericBytes[index];
						const blocked = [...this.#rasterLeases.values(), ...this.#rasterCleanup.values()].some(record =>
							this.#intersects(record.token.rect, item.rect),
						);
						if (!blocked && this.#writeDisjointDependentIngress(new TextDecoder().decode(item.bytes), item.rect))
							this.#pendingDependentGenericBytes.splice(index, 1);
					}
				} else {
					r.terminalGeneration = this.#terminalGeneration;
				}
			}
			if (written > 0) this.requestRender(true);
			return {
				attempted,
				written,
				stillPending: this.#rasterCleanup.size + this.#pendingTerminalCleanup.length,
			};
		});
	}
	#enqueueRaster<T>(fn: (isCurrentLifecycle: () => boolean) => T | Promise<T>): Promise<T> {
		const lifecycle = this.#rasterLifecycle;
		this.#rasterPending++;
		// A queue body captured under a prior running epoch must not write to the
		// terminal after stop() restored it — captured-epoch equality only,
		// evaluated lazily at entry AND after every await inside async bodies.
		// Synchronous stop cleanup writes directly, never through a stale body.
		const isCurrentLifecycle = () => lifecycle === this.#rasterLifecycle;
		const next: Promise<T> = this.#rasterIngress.then(() => fn(isCurrentLifecycle)) as Promise<T>;
		this.#rasterIngress = next.catch(() => undefined);
		void next.then(
			() => {
				this.#rasterPending--;
			},
			() => {
				this.#rasterPending--;
			},
		);
		return next;
	}
	#validRect(r: CellRect): boolean {
		return (
			Object.values(r).every(Number.isSafeInteger) &&
			r.column >= 0 &&
			r.row >= 0 &&
			r.width > 0 &&
			r.height > 0 &&
			r.column + r.width <= this.terminal.columns &&
			r.row + r.height <= this.terminal.rows
		);
	}
	#unleasedRowSegments(row: number, width: number): Array<{ column: number; width: number }> {
		let segments = [{ column: 0, width }];
		for (const lease of this.#rasterLeases.values()) {
			const rect = lease.token.rect;
			if (row < rect.row || row >= rect.row + rect.height) continue;
			const protectedStart = rect.column;
			const protectedEnd = rect.column + rect.width;
			const next: Array<{ column: number; width: number }> = [];
			for (const segment of segments) {
				const segmentEnd = segment.column + segment.width;
				if (protectedEnd <= segment.column || protectedStart >= segmentEnd) {
					next.push(segment);
					continue;
				}
				if (protectedStart > segment.column)
					next.push({ column: segment.column, width: protectedStart - segment.column });
				if (protectedEnd < segmentEnd) next.push({ column: protectedEnd, width: segmentEnd - protectedEnd });
			}
			segments = next;
		}
		return segments;
	}
	#intersects(a: CellRect, b: CellRect): boolean {
		return (
			a.column < b.column + b.width &&
			b.column < a.column + a.width &&
			a.row < b.row + b.height &&
			b.row < a.row + a.height
		);
	}
	#writeRasterPreservingRenderIngress(buffer: string): boolean {
		if (this.#rasterCleanup.size > 0) return this.#writeProtectedRenderIngress(buffer);
		return this.#writeTerminal(buffer);
	}
	#writeDisjointDependentIngress(buffer: string, rect: CellRect): boolean {
		if (
			[...this.#rasterLeases.values(), ...this.#rasterCleanup.values()].some(record =>
				this.#intersects(record.token.rect, rect),
			)
		)
			return false;
		return this.#guardTerminalOperation(() => this.#emit(buffer));
	}
	#writeProtectedRenderIngress(buffer: string): boolean {
		const affected = [...this.#rasterLeases.values()];
		const pending = [...this.#rasterCleanup.values()];
		if (pending.length > 0) return false;
		if (affected.length === 0 && pending.length === 0) return this.#writeTerminal(buffer);
		const queueId = ++this.#rasterQueueId;
		const cleanup = this.#cursorGuardedRasterSequence(
			[
				...pending.map(r => new TextDecoder().decode(r.erase)),
				...affected.map(lease => new TextDecoder().decode(lease.erase)),
			].join(""),
		);
		const ok = this.#guardTerminalOperation(() => this.#emit(cleanup + buffer));
		if (!ok) {
			this.#terminalUnavailable = true;
			this.#previousLines = [];
			this.#renderRequested = true;
			for (const lease of affected) {
				this.#rasterLeases.delete(lease.token.ownerId);
				this.#rasterCleanup.set(lease.token.ownerId, {
					token: lease.token,
					erase: lease.erase,
					callback: lease.callback,
					queueId,
					cause: "intersecting-generic-output",
					terminalGeneration: this.#terminalGeneration,
				});
			}
			return false;
		}
		this.#rasterCleanup.clear();
		for (const lease of affected) {
			this.#rasterLeases.delete(lease.token.ownerId);
		}
		for (const record of pending) {
			const ack: TerminalOutputAck = { queueId, operation: "raster-erase", status: "written", token: record.token };
			record.callback?.({
				type: "raster-lease-invalidated",
				queueId,
				token: record.token,
				cause: record.cause,
				eraseAck: ack,
			});
		}
		for (const lease of affected) {
			const ack: TerminalOutputAck = { queueId, operation: "raster-erase", status: "written", token: lease.token };
			lease.callback?.({
				type: "raster-lease-invalidated",
				queueId,
				token: lease.token,
				cause: "intersecting-generic-output",
				eraseAck: ack,
			});
		}
		return true;
	}
	get shellActive(): boolean {
		return this.#shell !== undefined;
	}

	/** True when the active shell pane, rather than Main, owns ordinary input. */
	get shellPaneOwnsInput(): boolean {
		return this.#shell?.host.ownsInput?.() ?? false;
	}

	get shellMainViewport(): PaneViewport {
		return this.#shellMainViewport;
	}

	/** Enter the application-owned alternate-screen shell. Natural-flow state is frozen until exit. */
	enterShell(host: TuiShellHost): void {
		if (this.#shell) return;
		if (typeof this.terminal.setAlternateScreen !== "function") {
			throw new Error("Terminal does not support the alternate screen buffer");
		}
		this.#shell = { host };
		this.#shellMainViewport.reset();
		this.#shellMainRect = null;
		this.#shellKittyPlacements = [];
		this.#clearShellSelection();
		this.#clearMouseSelection();
		const previousLines = this.#previousLines;
		this.#shellHiddenCursorRow = Math.max(
			0,
			Math.min(Math.max(0, previousLines.length - 1), this.#viewportTopRow + Math.max(1, this.terminal.rows) - 1),
		);
		this.#shellHiddenCursorColumn = Math.max(0, this.terminal.columns - 1);
		const observedWidth = Math.max(1, this.terminal.columns);
		const previousPrimaryWidth =
			this.#shellExitPrimaryWidth > 0 && observedWidth === this.#shellExitStaleWidth
				? this.#shellExitPrimaryWidth
				: observedWidth;
		this.#shellExitStaleWidth = 0;
		this.#shellExitPrimaryWidth = 0;
		this.terminal.setAlternateScreen(true, { emit: false });
		this.#shellPendingEnterEscape = true;
		this.#shellLastFrameRows = null;
		this.#shellLastWidth = 0;
		this.#shellLastHeight = 0;
		this.#shellLastCursorKey = "";
		this.#shellResized = false;
		this.#shellDirty = false;
		this.#shellResizeSteps = [];
		this.#shellRecordedWidth = observedWidth;
		this.#shellRecordedHeight = this.terminal.rows;
		const initialAltWidthDelta = observedWidth - previousPrimaryWidth;
		this.#shellAltWidthDelta =
			this.#usesGhosttyShellResizeModel() && Math.abs(initialAltWidthDelta) === 1 ? initialAltWidthDelta : 0;
		this.#shellBaseWidth = previousPrimaryWidth;
		this.#shellMinHeight = Math.max(1, this.terminal.rows);
		this.#shellExitRenderPending = false;
		this.#renderShellNow();
	}

	#renderShellNow(): void {
		if (!this.#shell || this.#stopped || !this.terminalAvailable) return;
		if (this.#renderGenerationInProgress > 0) {
			this.requestRender(true, "shell-now");
			return;
		}
		if (this.#renderTimer) {
			clearTimeout(this.#renderTimer);
			this.#renderTimer = undefined;
			if (renderMetrics.enabled) renderMetrics.setTimerGauge("tui.renderTimer", 0);
		}
		this.#renderRequested = false;
		this.#inputRenderPending = false;
		this.#lastRenderAt = performance.now();
		this.#lastRenderWriteSucceeded = false;
		try {
			this.#renderShellFrame();
		} finally {
			this.#finishScrollbackFrame();
		}
	}

	/**
	 * Leave the alternate screen, restoring the normal buffer with earlier
	 * scrollback untouched, then resume natural-flow rendering from the frozen
	 * pre-open state so main output produced while open drains once in order.
	 */
	exitShell(options?: { sync?: boolean }): void {
		if (!this.#shell) return;
		const resized = this.#shellResized;
		const dirty = this.#shellDirty;
		this.#shellResized = false;
		this.#shellDirty = false;
		if (resized && dirty && !isUnderTmux()) {
			this.#shellExitCommit = {
				oldLines: this.#previousLines.slice(),
				oldWidth: this.#previousWidth,
				oldHeight: this.#previousHeight,
				minHeight: this.#shellMinHeight || this.#previousHeight,
				viewportTop: this.#viewportTopRow,
				cursorRow: this.#hardwareCursorRow,
				cursorColumn: this.#lastCursorPosition?.col ?? 0,
				hiddenCursorRow: this.#shellHiddenCursorRow,
				hiddenCursorColumn: this.#shellHiddenCursorColumn,
				resizeSteps: this.#shellResizeSteps.slice(),
			};
		}
		if (TERMINAL.imageProtocol === ImageProtocol.Kitty && this.#shellKittyPlacements.length > 0) {
			let deletes = "";
			for (const reference of this.#shellKittyPlacements) deletes += encodeKittyPlacementDelete(reference);
			if (deletes) this.#writeTerminal(deletes);
		}
		this.#shellKittyPlacements = [];
		this.#shell = undefined;
		if (!resized && this.#usesGhosttyShellResizeModel()) {
			// The shell-exit cursor prelude positions the primary cursor explicitly
			// at this tracked row, so host 1049 save/restore state is not trusted.
			this.#hardwareCursorRow = this.#shellHiddenCursorRow;
		}
		this.#shellMainRect = null;
		this.#shellLastFrameRows = null;
		this.#shellLastWidth = 0;
		this.#shellLastHeight = 0;
		this.#shellLastCursorKey = "";
		this.#shellPendingEnterEscape = false;
		this.#shellExitRenderPending = true;
		if (this.#usesGhosttyShellResizeModel()) {
			if (this.#shellAltWidthDelta !== 0) {
				// The primary width is known even while the process size cache still
				// reports the alternate-screen width. Render the exit frame at the
				// primary width directly instead of trusting stale terminal.columns.
				this.#shellExitStaleWidth = Math.max(1, this.#shellRecordedWidth);
				this.#shellExitPrimaryWidth = Math.max(1, this.#shellRecordedWidth - this.#shellAltWidthDelta);
			} else if (Math.abs(this.terminal.columns - this.#shellRecordedWidth) === 1) {
				// The host switched to its alternate-screen width without delivering a
				// resize notification while the shell was open. The recorded width is
				// still the primary width; the current terminal.columns is the stale alt
				// width. Render the exit frame at the recorded primary width.
				this.#shellExitStaleWidth = Math.max(1, this.terminal.columns);
				this.#shellExitPrimaryWidth = Math.max(1, this.#shellRecordedWidth);
			} else {
				this.#shellExitStaleWidth = 0;
				this.#shellExitPrimaryWidth = 0;
			}
		} else {
			this.#shellExitStaleWidth = 0;
			this.#shellExitPrimaryWidth = 0;
		}
		this.#clearShellSelection();
		this.#clearMouseSelection();
		this.terminal.setAlternateScreen?.(false);
		this.resetShellRenderFlags();
		if (resized) {
			this.#resizeRenderQueued = true;
			this.#renderMutationQueued = dirty;
			this.#resizeRenderMutationQueued = dirty;
		}
		if (options?.sync) {
			if (this.#stopped || !this.terminalAvailable) return;
			this.#lastRenderWriteSucceeded = false;
			try {
				this.#doRender();
			} finally {
				this.#finishScrollbackFrame();
			}
			return;
		}
		const queueExitRender = (): void => {
			if (resized) {
				if (dirty) {
					this.requestRender(false, "shell-exit-resize");
					return;
				}
				this.requestResizeRender();
				return;
			}
			this.requestRender(false, "shell-exit");
		};
		queueExitRender();
	}

	resetShellRenderFlags(): void {
		this.#resizeRenderQueued = false;
		this.#resizeRenderMutationQueued = false;
		this.#renderMutationQueued = false;
		this.#widthSettleRenderQueued = false;
		this.#forcedRenderQueued = false;
		this.#renderScope = "full";
	}

	#scrollShellMainViewportBy(deltaRows: number): boolean {
		if (!Number.isFinite(deltaRows)) return false;
		const delta = Math.trunc(deltaRows);
		if (delta === 0) return false;
		this.#clearShellSelection();
		const changed = this.#shellMainViewport.scrollBy(delta);
		if (changed) this.requestRender(false, "shell-scroll");
		return true;
	}

	#normalizeShellRect(rect: PaneRect | null | undefined, width: number, height: number): PaneRect | null {
		if (!rect) return null;
		const x = Math.max(0, Math.trunc(rect.x));
		const y = Math.max(0, Math.trunc(rect.y));
		const w = Math.min(width - x, Math.trunc(rect.width));
		const h = Math.min(height - y, Math.trunc(rect.height));
		if (w <= 0 || h <= 0) return null;
		return { x, y, width: w, height: h };
	}

	#fitShellLine(line: string, width: number): string {
		const safe = visibleWidth(line) > width ? sliceByColumn(line, 0, width, true) : line;
		const visible = visibleWidth(safe);
		return visible < width ? safe + " ".repeat(width - visible) : safe;
	}

	#renderShellChildLines(child: Component, width: number): string[] {
		let lines: string[];
		try {
			lines = renderComponentWithViewportAnchors(child, width).lines;
		} catch (err) {
			viewportAnchorRenderFailureCount += 1;
			lines = renderFailureResult(child, "shell-pane", err).lines;
		}
		return this.#sanitizeChildLines(child, lines);
	}

	#renderShellMainPane(
		width: number,
		height: number,
	): { lines: string[]; cursor: { row: number; col: number } | null } {
		const renderedChildren = new Map<Component, string[]>();
		for (const child of this.children) {
			renderedChildren.set(child, this.#renderShellChildLines(child, width));
		}
		const pinnedIndex =
			this.#bottomPinnedComponent === null ? -1 : this.children.indexOf(this.#bottomPinnedComponent);
		const transcriptParts: Component[] = [];
		const suffixParts: Component[] = [];
		for (let index = 0; index < this.children.length; index++) {
			const child = this.children[index]!;
			if (pinnedIndex >= 0 && index >= pinnedIndex) suffixParts.push(child);
			else transcriptParts.push(child);
		}
		const joinParts = (parts: Component[]): string[] => {
			if (parts.length === 1) return renderedChildren.get(parts[0]!) ?? [];
			const joined: string[] = [];
			for (const part of parts) {
				const lines = renderedChildren.get(part) ?? [];
				for (let i = 0; i < lines.length; i++) joined.push(lines[i]!);
			}
			return joined;
		};
		const transcriptLines = joinParts(transcriptParts);
		const suffixLines = joinParts(suffixParts);
		let rows: string[];
		const reserveTranscriptRow = pinnedIndex >= 0 && transcriptLines.length > 0 && height > 1 ? 1 : 0;
		if (pinnedIndex >= 0 && suffixLines.length >= height && reserveTranscriptRow > 0) {
			// Small Main panes must keep the live transcript addressable: reserve at
			// least one row before constraining the pinned suffix (composer/status).
			const constrained = this.#constrainPinnedSuffix(
				[...transcriptLines, ...suffixLines],
				height,
				renderedChildren,
				height - reserveTranscriptRow,
			);
			const selectedSuffix = constrained.slice(transcriptLines.length);
			const capacity = Math.max(reserveTranscriptRow, height - selectedSuffix.length);
			this.#shellMainViewport.setContent(transcriptLines.length, capacity);
			const top = this.#shellMainViewport.top;
			rows = new Array<string>(height);
			const visibleCount = Math.min(capacity, Math.max(0, transcriptLines.length - top));
			for (let i = 0; i < visibleCount; i++) rows[i] = transcriptLines[top + i] ?? "";
			for (let i = visibleCount; i < capacity; i++) rows[i] = "";
			for (let i = 0; i < selectedSuffix.length && capacity + i < height; i++) {
				rows[capacity + i] = selectedSuffix[i]!;
			}
		} else if (pinnedIndex >= 0 && suffixLines.length > height) {
			this.#shellMainViewport.setContent(transcriptLines.length, 0);
			const constrained = this.#constrainPinnedSuffix(
				[...transcriptLines, ...suffixLines],
				height,
				renderedChildren,
			);
			rows = constrained.slice(0, height);
		} else {
			const capacity = Math.max(0, height - suffixLines.length);
			this.#shellMainViewport.setContent(transcriptLines.length, capacity);
			const top = this.#shellMainViewport.top;
			rows = new Array<string>(height);
			const visibleCount = Math.min(capacity, Math.max(0, transcriptLines.length - top));
			for (let i = 0; i < visibleCount; i++) rows[i] = transcriptLines[top + i] ?? "";
			for (let i = visibleCount; i < capacity; i++) rows[i] = "";
			for (let i = 0; i < suffixLines.length && capacity + i < height; i++) rows[capacity + i] = suffixLines[i]!;
		}
		for (let row = 0; row < height; row++) rows[row] = this.#fitShellLine(rows[row] ?? "", width);
		const placementOwners = new Map<string, KittyPlacementOwner>();
		rows = this.#compositeOverlays(rows, width, height, placementOwners);
		if (rows.length > height) rows.length = height;
		while (rows.length < height) rows.push("");
		let cursor: { row: number; col: number } | null = null;
		for (let row = rows.length - 1; row >= 0; row--) {
			const line = rows[row]!;
			const markerIndex = line.indexOf(CURSOR_MARKER);
			if (markerIndex === -1) continue;
			const beforeMarker = line.slice(0, markerIndex);
			cursor = {
				row,
				col: Math.max(0, Math.min(Math.max(0, width - 1), visibleWidth(beforeMarker))),
			};
			rows[row] = line.slice(0, markerIndex) + line.slice(markerIndex + CURSOR_MARKER.length);
			break;
		}
		this.#shellSelectionLines = rows.map(line => Bun.stripANSI(line).trimEnd());
		return { lines: rows, cursor };
	}

	#renderShellFrame(): void {
		const shell = this.#shell;
		if (!shell) return;
		this.resetShellRenderFlags();
		const width = Math.max(1, this.terminal.columns);
		const height = Math.max(1, this.terminal.rows);
		this.#shellMinHeight = Math.min(this.#shellMinHeight || height, height);
		let view: TuiShellView;
		try {
			view = shell.host.view(width, height);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			view = { lines: [truncateToWidth(`Shell render failed: ${message}`, width)], mainPane: null, cursor: null };
		}
		let cursor: { row: number; col: number } | null = null;
		const baseLines = Array.from({ length: height }, (_, row) => {
			let line = stripTerminalEraseControls(view.lines[row] ?? "");
			const markerIndex = line.indexOf(CURSOR_MARKER);
			if (markerIndex !== -1) {
				const before = line.slice(0, markerIndex);
				cursor = { row, col: visibleWidth(before) };
				line = line.replaceAll(CURSOR_MARKER, "");
			}
			return this.#fitShellLine(line, width);
		});
		if (view.cursor) cursor = { row: view.cursor.row, col: view.cursor.col };
		const rect = this.#normalizeShellRect(view.mainPane, width, height);
		this.#shellMainRect = rect;
		let paneLines: string[] | null = null;
		if (rect) {
			const pane = this.#renderShellMainPane(rect.width, rect.height);
			paneLines = pane.lines;
			if (pane.cursor) cursor = { row: rect.y + pane.cursor.row, col: rect.x + pane.cursor.col };
		}
		const screenRows = new Array<string>(height);
		for (let row = 0; row < height; row++) {
			const base = baseLines[row] ?? "";
			if (rect && paneLines && row >= rect.y && row < rect.y + rect.height) {
				const paneRow = this.#fitShellLine(paneLines[row - rect.y] ?? "", rect.width);
				const segments = extractSegments(
					base,
					rect.x,
					rect.x + rect.width,
					Math.max(0, width - (rect.x + rect.width)),
					true,
				);
				let composed = "";
				if (rect.x > 0) {
					if (segments.before) composed += segments.before;
					composed += SEGMENT_RESET;
					// Wide glyph width disagreements can leave the prefix shorter than
					// rect.x on the host; clear the residual tail so stale cells from
					// the prior frame cannot show through the absolute pane jump.
					composed += "\x1b[K";
					composed += `\x1b[${rect.x + 1}G`;
				}
				composed += paneRow;
				composed += SEGMENT_RESET;
				if (rect.x + rect.width < width) {
					composed += `\x1b[${rect.x + rect.width + 1}G`;
					if (segments.after) composed += segments.after;
				}
				screenRows[row] = `${composed}${SEGMENT_RESET}\x1b]8;;\x07`;
			} else {
				screenRows[row] = `${base}${SEGMENT_RESET}\x1b]8;;\x07`;
			}
		}
		const nextPlacements = new Map<string, KittyPlacementReference>();
		if (TERMINAL.imageProtocol === ImageProtocol.Kitty) {
			const scan = (line: string | undefined) => {
				if (!line) return;
				for (const reference of extractKittyPlacementReferences(line)) {
					nextPlacements.set(this.#kittyPlacementKey(reference), reference);
				}
			};
			for (const line of baseLines) scan(line);
			for (const line of paneLines ?? []) scan(line);
		}
		let deletes = "";
		if (TERMINAL.imageProtocol === ImageProtocol.Kitty) {
			for (const reference of this.#shellKittyPlacements) {
				if (!nextPlacements.has(this.#kittyPlacementKey(reference)))
					deletes += encodeKittyPlacementDelete(reference);
			}
		}
		const installed =
			this.#shellLastFrameRows === null || width !== this.#shellLastWidth || height !== this.#shellLastHeight;
		const previousRows = this.#shellLastFrameRows;
		const out: string[] = [];
		let enterToggle: string | undefined;
		if (this.#shellPendingEnterEscape) {
			if (this.#usesGhosttyShellResizeModel()) {
				// Mode 1049 saves the primary cursor. Pin it to the bottom-right cell
				// before entering the alternate screen so a host that resizes the hidden
				// normal buffer (libghostty/Herdr) keeps its cursor pin on the final
				// reflowed row of the bottom line on narrow widths, then trims and
				// restores the same row frontier on shrink/grow instead of leaving
				// untrimmed trailing blank rows that later overlap newly admitted output.
				enterToggle = `\x1b[${Math.max(1, this.terminal.rows)};${Math.max(1, this.terminal.columns)}H\x1b[?1049h`;
			} else {
				enterToggle = "\x1b[?1049h";
			}
			this.#shellPendingEnterEscape = false;
		}
		const bounceAlternate = installed && previousRows !== null && isUnderTmux();
		if (installed) out.push("\x1b[?25l\x1b[H\x1b[2J");
		if (deletes) out.push(deletes);
		let wroteRows = false;
		for (let row = 0; row < height; row++) {
			if (!installed && previousRows !== null && previousRows[row] === screenRows[row]) continue;
			out.push(`\x1b[${row + 1};1H`, screenRows[row]!);
			wroteRows = true;
		}
		const cursorVisible = cursor !== null && (this.#showHardwareCursor || this.#imeCursorActive);
		const cursorRow = cursorVisible ? Math.max(0, Math.min(height - 1, cursor!.row)) : 0;
		const cursorCol = cursorVisible ? Math.max(0, Math.min(width - 1, cursor!.col)) : 0;
		const cursorKey = cursorVisible ? `${cursorRow}:${cursorCol}` : "hidden";
		if (cursorVisible) {
			if (installed || wroteRows || cursorKey !== this.#shellLastCursorKey) {
				out.push(`\x1b[${cursorRow + 1};${cursorCol + 1}H`);
				out.push(this.#cursorVisibilitySequence());
			}
		} else if (installed || this.#shellLastCursorKey !== "hidden") {
			out.push("\x1b[?25l");
		}
		if (out.length === 0 && !enterToggle) {
			this.#shellLastFrameRows = screenRows;
			this.#shellLastWidth = width;
			this.#shellLastHeight = height;
			this.#shellLastCursorKey = cursorKey;
			this.#shellKittyPlacements = [...nextPlacements.values()];
			this.#lastRenderWriteSucceeded = true;
			return;
		}
		if (this.#synchronizedOutputBegin) out.unshift(this.#synchronizedOutputBegin);
		if (bounceAlternate) out.unshift("\x1b[?1049l\x1b[?1049h");
		if (enterToggle) out.unshift(enterToggle);
		if (this.#synchronizedOutputEnd) out.push(this.#synchronizedOutputEnd);
		const written = this.#writeTerminal(out.join(""));
		this.#lastRenderWriteSucceeded = written;
		if (written) {
			this.#shellLastFrameRows = screenRows;
			this.#shellLastWidth = width;
			this.#shellLastHeight = height;
			this.#shellLastCursorKey = cursorKey;
			this.#shellKittyPlacements = [...nextPlacements.values()];
		}
	}

	#shellMappingText(line: string): string {
		if (TERMINAL.isImageLine(line)) return "\u0001";
		const plain = Bun.stripANSI(line);
		const trimmed = plain.trim();
		if (trimmed.length === 0 || /^[+\-|─━═┌┐└┘├┤┬┴┼╭╮╰╯│\s]+$/u.test(trimmed)) return "";
		const text = plain.replace(/\s+/g, "").replace(/[|─━═┌┐└┘├┤┬┴┼╭╮╰╯│]/gu, "");
		return text;
	}

	#shellCommittedColumn(line: string, tokens: number): number {
		const plain = Bun.stripANSI(line);
		let consumed = 0;
		let end = 0;
		while (end < plain.length && consumed < tokens) {
			const codePoint = plain.codePointAt(end);
			const char = codePoint === undefined ? "" : String.fromCodePoint(codePoint);
			const step = char.length || 1;
			if (char !== "" && !/[\s|─━═┌┐└┘├┤┬┴┼╭╮╰╯│]/u.test(char)) consumed += step;
			end += step;
		}
		return visibleWidth(plain.slice(0, end));
	}

	#shellClippedBelowCursor(pending: {
		oldLines: string[];
		oldHeight: number;
		minHeight: number;
		viewportTop: number;
		cursorRow: number;
	}): number {
		// A height shrink while the shell hides the normal buffer keeps the frozen
		// cursor visible and discards rows below it instead of archiving them.
		if (pending.minHeight >= pending.oldHeight) return 0;
		const bottom = Math.min(pending.oldLines.length - 1, pending.viewportTop + pending.oldHeight - 1);
		return Math.max(0, bottom - pending.cursorRow);
	}

	/**
	 * Direct Herdr panes run libghostty-vt, whose hidden normal-screen resize
	 * semantics differ from the generic viewport model: height shrink archives
	 * top rows (after trimming un-pinned trailing blank rows), while height
	 * growth only pulls history back when the cursor pin sits on the bottom row.
	 * Replay the observed shell resize sequence over the frozen frame so exit
	 * commits only rows the host has not already moved into native scrollback.
	 */
	#ghosttyShellOldScrollbackLines(
		pending: {
			oldLines: string[];
			oldWidth: number;
			oldHeight: number;
			viewportTop: number;
			cursorRow: number;
			cursorColumn: number;
			hiddenCursorRow: number;
			hiddenCursorColumn: number;
			resizeSteps: Array<{ width: number; height: number }>;
		},
		finalWidth: number,
		finalHeight: number,
	): string[] {
		const oldLines = pending.oldLines.map(line => (TERMINAL.isImageLine(line) ? line : this.#unpaddedRow(line)));
		type Unit = { lineIndex: number } | { blank: true };
		let width = Math.max(1, pending.oldWidth);
		let height = Math.max(1, pending.oldHeight);
		const units: Unit[] = oldLines.map((_, index) => ({ lineIndex: index }));
		const cursorLine = Math.max(0, Math.min(oldLines.length - 1, pending.hiddenCursorRow));
		const cursorColumn = Math.max(0, pending.hiddenCursorColumn);
		const chunkCount = (line: string, w: number): number => {
			if (TERMINAL.isImageLine(line)) return 1;
			return Math.max(1, Math.ceil(visibleWidth(line) / Math.max(1, w)));
		};
		const flattened = (w: number): Array<{ lineIndex: number; chunk: number } | null> => {
			const rows: Array<{ lineIndex: number; chunk: number } | null> = [];
			for (const unit of units) {
				if ("blank" in unit) {
					rows.push(null);
					continue;
				}
				const count = chunkCount(oldLines[unit.lineIndex]!, w);
				for (let chunk = 0; chunk < count; chunk++) rows.push({ lineIndex: unit.lineIndex, chunk });
			}
			// Screen rows below the rendered frame when the transcript is shorter
			// than the terminal remain blank active rows.
			while (rows.length < height) rows.push(null);
			return rows;
		};
		const cursorPhysical = (): number => {
			const rows = flattened(width);
			const chunks = chunkCount(oldLines[cursorLine]!, width);
			const cursorChunk = Math.max(0, Math.min(chunks - 1, Math.floor(cursorColumn / Math.max(1, width))));
			let seen = 0;
			for (let index = 0; index < rows.length; index++) {
				const row = rows[index];
				if (row && row.lineIndex === cursorLine) {
					if (seen === cursorChunk) return index;
					seen++;
				}
			}
			return Math.max(0, rows.length - 1);
		};
		const resizeHeight = (nextHeight: number): void => {
			if (nextHeight === height) return;
			if (nextHeight < height) {
				const delta = height - nextHeight;
				const rows = flattened(width);
				const cursorIndex = cursorPhysical();
				let trimmed = 0;
				for (let index = rows.length - 1; index > cursorIndex && trimmed < delta; index--) {
					if (rows[index] !== null) break;
					// Trailing rows inserted by an earlier grow are synthetic blank
					// units. A blank logical line at the tail is trimmed as well.
					const last = units[units.length - 1];
					if (!last) break;
					if ("lineIndex" in last) {
						if (chunkCount(oldLines[last.lineIndex]!, width) !== 1) break;
						if (Bun.stripANSI(oldLines[last.lineIndex]!).trim().length > 0) break;
					}
					units.pop();
					trimmed++;
				}
				height = nextHeight;
				return;
			}
			const delta = nextHeight - height;
			const rows = flattened(width);
			const atBottom = cursorPhysical() >= rows.length - 1;
			height = nextHeight;
			if (!atBottom) {
				for (let index = 0; index < delta; index++) units.push({ blank: true });
			}
			while (flattened(width).length < height) units.push({ blank: true });
		};
		const resizeWidth = (nextWidth: number): void => {
			width = Math.max(1, nextWidth);
		};
		const steps = [...pending.resizeSteps];
		const finalSize = { width: Math.max(1, finalWidth), height: Math.max(1, finalHeight) };
		const lastStep = steps[steps.length - 1];
		if (!lastStep || lastStep.width !== finalSize.width || lastStep.height !== finalSize.height)
			steps.push(finalSize);
		for (const step of steps) {
			const nextWidth = Math.max(1, step.width);
			const nextHeight = Math.max(1, step.height);
			if (nextWidth === width && nextHeight === height) continue;
			if (nextWidth < width) {
				resizeHeight(nextHeight);
				resizeWidth(nextWidth);
			} else if (nextWidth > width) {
				resizeWidth(nextWidth);
				resizeHeight(nextHeight);
			} else {
				resizeHeight(nextHeight);
			}
		}
		const rows = flattened(width);
		const activeStart = Math.max(0, rows.length - height);
		const committed: string[] = [];
		for (let index = 0; index < activeStart; index++) {
			const row = rows[index];
			if (!row) {
				committed.push("");
				continue;
			}
			const line = oldLines[row.lineIndex]!;
			if (TERMINAL.isImageLine(line)) {
				if (row.chunk === 0) committed.push(line);
				continue;
			}
			committed.push(sliceByColumn(line, row.chunk * width, width, false));
		}
		return committed;
	}

	#usesGhosttyShellResizeModel(): boolean {
		return (
			this.terminal.resizeReflow === "all" &&
			this.terminal.reflowCursorLine === true &&
			this.terminal.resizeAnchor === "bottom" &&
			this.terminal.resizePullsHistory !== true
		);
	}

	#shellOldScrollbackLines(
		pending: {
			oldLines: string[];
			oldWidth: number;
			oldHeight: number;
			viewportTop: number;
			cursorRow: number;
		},
		width: number,
		height: number,
	): string[] {
		const oldLines = pending.oldLines.map(line => (TERMINAL.isImageLine(line) ? line : this.#unpaddedRow(line)));
		const oldWidth = Math.max(1, pending.oldWidth);
		if (this.terminal.resizeReflow === "clip") {
			const total = Math.max(oldLines.length, pending.oldHeight);
			return oldLines.slice(0, Math.max(0, total - height));
		}
		// A shrinking host keeps the old cursor row visible and only archives the
		// rows displaced above it. Model that frontier from the frozen old frame
		// so the commit starts after the rows the host actually moved to history.
		if (width >= oldWidth) {
			const displaced = this.#displacedViewportRows(
				oldWidth,
				width,
				pending.oldHeight,
				height,
				pending.cursorRow,
				oldLines,
				pending.viewportTop,
			);
			if (displaced.pulledRows === undefined) {
				const committed = oldLines.slice(0, displaced.row);
				if (displaced.prefix) committed.push(displaced.prefix);
				return committed;
			}
		}
		if (width < oldWidth) {
			const physical: string[] = [];
			let lastRows = 1;
			for (let index = 0; index < oldLines.length; index++) {
				const line = oldLines[index]!;
				if (TERMINAL.isImageLine(line)) {
					physical.push(line);
					lastRows = 1;
					continue;
				}
				const cells = visibleWidth(line);
				const rows = Math.max(1, Math.ceil(cells / width));
				lastRows = rows;
				for (let chunk = 0; chunk < rows; chunk++) {
					physical.push(sliceByColumn(line, chunk * width, width, false));
				}
			}
			// The terminal drops the wrapped continuation of the cursor's final row.
			const total = Math.max(0, physical.length - (lastRows > 1 ? 1 : 0));
			const scrollback = Math.max(0, total - height);
			return physical.slice(0, scrollback);
		}
		const total = Math.max(oldLines.length, pending.oldHeight);
		const scrollback = Math.max(0, total - height);
		return oldLines.slice(0, scrollback);
	}

	#findShellCommittedStart(
		oldPrefix: string[],
		newLines: string[],
	): { row: number; prefix?: string; columnEnd?: number } {
		const target = oldPrefix.map(line => this.#shellMappingText(line)).join("");
		if (target.length === 0) return { row: 0 };
		return this.#mapShellCommittedPrefix(oldPrefix, newLines, target);
	}
	#mapShellCommittedPrefix(
		oldPrefix: string[],
		newLines: string[],
		target: string,
	): { row: number; prefix?: string; columnEnd?: number } {
		const rowTexts = newLines.map(line => this.#shellMappingText(line));
		let matchedPrefix = 0;
		let prefixBoundary: { row: number; prefix?: string; columnEnd?: number } = { row: newLines.length };
		let prefixComplete = false;
		for (let row = 0; row < newLines.length; row++) {
			const line = newLines[row]!;
			const rowText = rowTexts[row]!;
			const remaining = target.slice(matchedPrefix);
			if (remaining.length === 0) {
				prefixBoundary = { row };
				prefixComplete = true;
				break;
			}
			if (rowText.length === 0) continue;
			if (remaining.startsWith(rowText)) {
				matchedPrefix += rowText.length;
				continue;
			}
			if (rowText.startsWith(remaining)) {
				prefixBoundary = {
					row,
					prefix: remaining,
					columnEnd: this.#shellCommittedColumn(line, remaining.length),
				};
				prefixComplete = true;
				break;
			}
			prefixBoundary = { row };
			break;
		}
		if (!prefixComplete && prefixBoundary.row === newLines.length) {
			const consumed = rowTexts.reduce((sum, text) => sum + text.length, 0);
			if (consumed === target.length) prefixBoundary = { row: newLines.length };
		}
		// A completely replaced transcript has no shared leading committed rows;
		// coincidental generic text later in the new frame must not skip its start.
		if (matchedPrefix === 0) return prefixBoundary;
		// The committed prefix can be rewritten above the frontier while the shell is
		// open (a tool card grows or contracts), so an exact prefix match from row zero
		// stops inside the mutated block and would recommit the unchanged rows after it.
		// Align the longest suffix of the old committed text into the new frame instead:
		// the suffix after any mutation still appears contiguously in the new transcript.
		const rowTexts2 = rowTexts;
		const text = rowTexts2.join("");
		if (text.length === 0) return { row: newLines.length };
		const n = target.length;
		const m = text.length;
		const reversedTarget = new Array<number>(n);
		for (let i = 0; i < n; i++) reversedTarget[i] = target.charCodeAt(n - 1 - i);
		const reversedText = new Array<number>(m);
		for (let i = 0; i < m; i++) reversedText[i] = text.charCodeAt(m - 1 - i);
		const combined = new Array<number>(n + 1 + m);
		for (let i = 0; i < n; i++) combined[i] = reversedTarget[i]!;
		combined[n] = -1;
		for (let i = 0; i < m; i++) combined[n + 1 + i] = reversedText[i]!;
		const z = new Array<number>(combined.length).fill(0);
		let left = 0;
		let right = 0;
		for (let i = 1; i < combined.length; i++) {
			if (i < right) z[i] = Math.min(right - i, z[i - left]!);
			while (i + z[i]! < combined.length && combined[z[i]!] === combined[i + z[i]!]) z[i] = z[i]! + 1;
			if (i + z[i]! > right) {
				left = i;
				right = i + z[i]!;
			}
		}
		let bestLength = 0;
		let bestEnd = 0; // consumed characters in `text`
		for (let pos = 0; pos < m; pos++) {
			const length = Math.min(z[n + 1 + pos] ?? 0, n, m - pos);
			const end = m - pos;
			if (length > bestLength || (length === bestLength && length > 0 && end < bestEnd)) {
				bestLength = length;
				bestEnd = end;
			}
		}
		let lastRowLength = 0;
		for (let row = oldPrefix.length - 1; row >= 0; row--) {
			const rowTokens = this.#shellMappingText(oldPrefix[row]!);
			if (rowTokens.length > 0) {
				lastRowLength = rowTokens.length;
				break;
			}
		}
		if (bestLength === 0 || bestLength < lastRowLength) return prefixBoundary;
		let consumed = 0;
		for (let row = 0; row < newLines.length; row++) {
			const rowText = rowTexts2[row]!;
			if (rowText.length === 0) continue;
			const end = consumed + rowText.length;
			if (bestEnd > consumed && bestEnd < end) {
				const matchedInRow = bestEnd - consumed;
				return {
					row,
					prefix: rowText.slice(0, matchedInRow),
					columnEnd: this.#shellCommittedColumn(newLines[row]!, matchedInRow),
				};
			}
			if (bestEnd === end) return { row: row + 1 };
			consumed = end;
		}
		return { row: newLines.length };
	}

	#clearShellSelection(): void {
		this.#shellSelectionStart = null;
		this.#shellSelectionEnd = null;
	}

	#shellCopySelection(): void {
		const start = this.#shellSelectionStart;
		const end = this.#shellSelectionEnd;
		if (!start || !end) return;
		const lines = this.#shellSelectionLines;
		const firstRow = Math.min(start.row, end.row);
		const lastRow = Math.max(start.row, end.row);
		const selected: string[] = [];
		for (let row = firstRow; row <= lastRow; row++) {
			const line = lines[row] ?? "";
			const startCol = row === start.row ? start.col : row === end.row ? end.col : 0;
			const endCol = row === start.row && firstRow === lastRow ? end.col : row === end.row ? end.col : line.length;
			const a = Math.min(startCol, row === firstRow ? endCol : line.length);
			const b = Math.max(startCol, endCol);
			selected.push(line.slice(a, b + 1).replace(/\s+$/u, ""));
		}
		const text = selected.join("\n").replace(/\s+$/u, "");
		if (text) void this.options.copySelection?.(text);
	}

	#handleShellMouse(mouse: MouseEvent): void {
		const shell = this.#shell;
		if (!shell) return;
		const width = this.terminal.columns;
		const height = this.terminal.rows;
		if (mouse.x > width || mouse.y > height) {
			this.#clearShellSelection();
			return;
		}
		const rect = this.#shellMainRect;
		const inMain =
			rect !== null &&
			mouse.x >= rect.x + 1 &&
			mouse.x <= rect.x + rect.width &&
			mouse.y >= rect.y + 1 &&
			mouse.y <= rect.y + rect.height;
		const hit: TuiShellHit = {
			region: inMain ? "main" : "chrome",
			mainPane: rect,
			localX: inMain && rect ? mouse.x - rect.x - 1 : mouse.x - 1,
			localY: inMain && rect ? mouse.y - rect.y - 1 : mouse.y - 1,
			x: mouse.x,
			y: mouse.y,
		};
		if (shell.host.handleMouse?.(mouse, hit)) {
			this.requestRender(false, "shell-mouse");
			return;
		}
		if (!inMain || !rect) {
			this.#clearShellSelection();
			return;
		}
		const localMouse: MouseEvent = { ...mouse, x: mouse.x - rect.x, y: mouse.y - rect.y };
		if (mouse.kind === "wheel") {
			this.#clearShellSelection();
			this.#shellMainViewport.scrollBy((mouse.direction ?? 0) * DEFAULT_WHEEL_LINES);
			this.requestRender(false, "shell-wheel");
			return;
		}
		if (mouse.kind === "click") {
			this.#clearShellSelection();
			const focusedOverlay = this.overlayStack.find(entry => entry.component === this.#focusedComponent);
			if (focusedOverlay) {
				if (!this.#isOverlayVisible(focusedOverlay, rect.width, rect.height)) return;
				const bounds = focusedOverlay.mouseBounds;
				if (
					!bounds ||
					bounds.termWidth !== rect.width ||
					bounds.termHeight !== rect.height ||
					localMouse.x < bounds.col + 1 ||
					localMouse.x > bounds.col + bounds.width ||
					localMouse.y < bounds.row + 1 ||
					localMouse.y > bounds.row + bounds.height
				) {
					return;
				}
				this.#focusedComponent?.handleMouse?.({
					...localMouse,
					localX: localMouse.x - bounds.col,
					localY: localMouse.y - bounds.row,
				});
				this.requestRender(false, "shell-mouse");
				return;
			}
			const point = { row: localMouse.y - 1, col: localMouse.x - 1 };
			this.#shellSelectionStart = point;
			this.#shellSelectionEnd = point;
			this.#mouseButtonDown = true;
			this.#focusedComponent?.handleMouse?.(localMouse);
			this.requestRender(false, "shell-mouse");
			return;
		}
		if (mouse.kind === "drag") {
			if (!this.#shellSelectionStart) return;
			this.#shellSelectionEnd = { row: localMouse.y - 1, col: localMouse.x - 1 };
			this.requestRender(false, "shell-mouse");
			return;
		}
		if (mouse.kind === "release") {
			this.#mouseButtonDown = false;
			if (this.#shellSelectionStart) this.#shellCopySelection();
			return;
		}
	}

	start(): void {
		if (this.#preparationDisposed) return;
		this.#stopped = false;
		this.#terminalUnavailable = false;
		this.#clearMouseSelection();
		this.#resetClickCount();
		// Seed the observed width so a spurious post-start resize event (iTerm2 tab
		// activation, the self-sent SIGWINCH after resume) is not read as a reflow.
		this.#hostGeometryOverride = undefined;
		this.#hostResizeGeometryProbeDisabledUntil = 0;
		this.#hostResizeProbeUntil = 0;
		this.#stopping = false;
		this.#lastObservedWidth = this.terminal.columns;
		this.#lastObservedHeight = this.terminal.rows;
		try {
			this.terminal.setMouseEnabled?.(this.options.enableMouse === true);
			this.terminal.start(
				data => this.#handleInput(data),
				() => {
					this.#liveResizeSeen = true;
					const hadRasterLease = this.#rasterLeases.size > 0;
					this.#revokeRasterLeases("resize");
					// Only a pet raster lease needs refreshed cell metrics on resize; a
					// plain resize keeps the historical byte stream (no cell query).
					if (hadRasterLease) this.#queryCellSize(true);
					this.invalidate();
					if (this.#pendingTerminalCleanup.length > 0 || this.#rasterCleanup.size > 0) {
						// Retained pet/cleanup output must be flushed before the resize
						// repaint so it cannot interleave behind the new frame.
						this.notifyTerminalLifecycle({
							kind: "explicit-cleanup",
							source: "tui",
							terminalGeneration: this.#terminalGeneration,
						}).then(result => {
							if (result.stillPending === 0) this.requestResizeRender();
						});
					} else {
						this.requestResizeRender();
					}
				},
			);
		} catch (error) {
			this.#markTerminalUnavailable();
			throw error;
		}
		// Taken only once the terminal started, so a failed start never leaves annotations on.
		if (this.options.enableMouse === true && this.options.copySelection && !this.#releaseCopyAnnotations)
			this.#releaseCopyAnnotations = retainCopyAnnotations();
		if (this.#pendingTerminalCleanup.length > 0 || this.#rasterCleanup.size > 0) {
			void this.notifyTerminalLifecycle({
				kind: "availability-restored",
				source: "tui",
				terminalGeneration: this.#terminalGeneration,
			});
		}
		this.#hideCursor();
		this.#querySixelSupport();
		this.#queryCellSize();
		if (this.#stopped || !this.terminalAvailable) return;
		const epoch = this.#preparationEpoch;
		if (!this.#callPreparation(this.#preparationLifecycle?.beforeStart, "beforeStart")) {
			this.#invalidatePreparations();
			if (!this.#stopped && this.terminalAvailable && !this.#preparationDisposed) this.requestRender(true);
			return;
		}
		if (epoch !== this.#preparationEpoch || this.#stopped || !this.terminalAvailable) return;
		this.requestRender(true);
	}

	/**
	 * Wait for a specific render request generation to be written successfully.
	 *
	 * Render requests are coalesced, so committing a newer generation also commits
	 * every older generation represented by that frame. A stopped or unavailable
	 * terminal resolves waiters false so UI callers can fail open instead of
	 * holding a session operation behind a dead renderer.
	 */
	waitForRenderCommit(generation: number, timeoutMs = 250): Promise<boolean> {
		if (this.#isFailedPreparation(generation)) return Promise.resolve(false);
		if (generation <= 0 || (generation <= this.#committedRenderGeneration && !this.#commitHoles.has(generation)))
			return Promise.resolve(true);
		if (this.#stopped || !this.terminalAvailable || this.#preparationDisposed) return Promise.resolve(false);
		return new Promise<boolean>(resolve => {
			const waiter: RenderCommitWaiter = {
				resolve,
				timer: setTimeout(
					() => {
						const waiters = this.#renderCommitWaiters.get(generation);
						if (waiters) {
							waiters.delete(waiter);
							if (waiters.size === 0) this.#renderCommitWaiters.delete(generation);
						}
						resolve(false);
					},
					Math.max(0, timeoutMs),
				),
			};
			waiter.timer.unref?.();
			const waiters = this.#renderCommitWaiters.get(generation) ?? new Set();
			waiters.add(waiter);
			this.#renderCommitWaiters.set(generation, waiters);
		});
	}

	#settleRenderCommitWaiters(
		committed: boolean,
		generation = Number.POSITIVE_INFINITY,
		exclusions = this.#frameCommitExclusions,
	): void {
		if (committed) {
			for (const blocked of exclusions) {
				if (
					blocked <= generation &&
					blocked > this.#committedRenderGeneration &&
					!this.#isFailedPreparation(blocked)
				)
					this.#commitHoles.add(blocked);
			}
			for (const hole of this.#commitHoles) {
				if (hole <= generation && !exclusions.has(hole)) this.#commitHoles.delete(hole);
			}
			this.#committedRenderGeneration = Math.max(this.#committedRenderGeneration, generation);
		}
		for (const [waiterGeneration, waiters] of this.#renderCommitWaiters) {
			if (committed && (waiterGeneration > generation || exclusions.has(waiterGeneration))) continue;
			this.#renderCommitWaiters.delete(waiterGeneration);
			for (const waiter of waiters) {
				clearTimeout(waiter.timer);
				waiter.resolve(committed && !this.#isFailedPreparation(waiterGeneration));
			}
		}
	}

	#commitRenderGeneration(generation: number): void {
		if (generation <= 0) return;
		if (this.#lastRenderWriteSucceeded) this.#settleRenderCommitWaiters(true, generation);
		else if (this.#stopped || !this.terminalAvailable) this.#settleRenderCommitWaiters(false, generation);
	}

	get terminalAvailable(): boolean {
		return !this.#terminalUnavailable && this.terminal.available;
	}

	get isRunning(): boolean {
		return !this.#stopped;
	}

	get terminalGeneration(): number {
		return this.#terminalGeneration;
	}
	get manualViewportActive(): boolean {
		return (
			this.#hostHistoryTop !== undefined ||
			this.#inFlightHostOffset !== undefined ||
			this.#hostScrollNeedsReset ||
			this.#manualViewportTop !== undefined ||
			this.#manualViewportLeaseSuspendPending
		);
	}
	#revokeRasterLeases(cause: RasterLeaseInvalidatedNotification["cause"]): void {
		const queueId = ++this.#rasterQueueId;
		for (const lease of this.#rasterLeases.values()) {
			lease.revoked = true;
			this.#rasterCleanup.set(lease.token.ownerId, {
				token: lease.token,
				erase: lease.erase,
				callback: lease.callback,
				queueId,
				cause,
				terminalGeneration: this.#terminalGeneration,
			});
		}
		this.#rasterLeases.clear();
	}
	#markTerminalUnavailable(settleRenderWaiters = true): void {
		if (this.#hostResizeQueryActive || this.#hostResizeWriteHold) {
			this.#hostResizeQueryToken++;
			if (this.#hostResizeTimeout !== undefined) {
				clearTimeout(this.#hostResizeTimeout);
				this.#hostResizeTimeout = undefined;
			}
			this.#hostResizeController?.abort();
			this.#hostResizeController = undefined;
			this.#hostResizeQueryActive = false;
			this.#hostResizeWriteHold = false;
			this.#pendingHostResizeState = undefined;
		}
		const held = this.#heldTerminalWrites.join("");
		this.#heldTerminalWrites = [];
		if (held.length > 0) {
			// Best effort before declaring the terminal dead; keep the queued
			// output observable when the failure was outside this write path.
			try {
				this.terminal.write(held);
			} catch {
				// The terminal is already unavailable; nothing else can receive it.
			}
		}
		this.#invalidatePreparations();
		this.#terminalGeneration++;
		for (const record of this.#rasterCleanup.values()) record.terminalGeneration = this.#terminalGeneration;
		this.#revokeRasterLeases("terminal-loss");
		this.#terminalUnavailable = true;
		this.#stopped = true;
		this.#renderRequested = false;
		if (settleRenderWaiters) this.#settleRenderCommitWaiters(false);
		if (this.#renderTimer) {
			clearTimeout(this.#renderTimer);
			this.#renderTimer = undefined;
			if (renderMetrics.enabled) renderMetrics.setTimerGauge("tui.renderTimer", 0);
		}
		this.#clearSixelProbeState();
	}

	/** The only terminal write sink: copy APCs are in-process metadata and never reach the terminal. */
	#emit(data: string): void {
		const emitted = stripCopyApcs(data);
		if (this.#hostResizeWriteHold) {
			this.#heldTerminalWrites.push(emitted);
			return;
		}
		this.terminal.write(emitted);
	}

	#writeTerminal(data: string, deferRenderFailure = false): boolean {
		return this.#guardTerminalOperation(() => this.#emit(data), !deferRenderFailure);
	}

	#flushHeldTerminalWrites(): void {
		if (this.#heldTerminalWrites.length === 0) return;
		const data = this.#heldTerminalWrites.join("");
		this.#heldTerminalWrites = [];
		this.#guardTerminalOperation(() => this.terminal.write(data), true);
	}

	#cancelHostResizeWait(): void {
		if (!this.#hostResizeQueryActive && !this.#hostResizeWriteHold && this.#heldTerminalWrites.length === 0) return;
		this.#hostResizeQueryToken++;
		if (this.#hostResizeTimeout !== undefined) {
			clearTimeout(this.#hostResizeTimeout);
			this.#hostResizeTimeout = undefined;
		}
		this.#hostResizeController?.abort();
		this.#hostResizeController = undefined;
		this.#hostResizeQueryActive = false;
		this.#hostResizeWriteHold = false;
		this.#pendingHostResizeState = undefined;
		this.#flushHeldTerminalWrites();
	}

	#shouldStartHostResizeQuery(): boolean {
		if (
			this.options.queryHostResize === undefined ||
			this.terminal.resizePullsHistory !== true ||
			this.#hostResizeQueryActive ||
			this.#pendingHostResizeState !== undefined ||
			this.#previousHeight <= 0
		) {
			return false;
		}
		return this.#hostResizeEpoch > this.#hostResizeHandledEpoch;
	}

	#startHostResizeQuery(): void {
		const query = this.options.queryHostResize;
		if (!query) return;
		const deadline = performance.now() + HOST_RESIZE_QUERY_TIMEOUT_MS;
		const token = ++this.#hostResizeQueryToken;
		const controller = new AbortController();
		this.#hostResizeController = controller;
		this.#hostResizeQueryActive = true;
		this.#hostResizeWriteHold = true;
		let settled = false;
		const finish = (state: HostResizeState | undefined) => {
			if (settled || token !== this.#hostResizeQueryToken || this.#stopped || !this.terminalAvailable) return;
			settled = true;
			if (this.#hostResizeTimeout !== undefined) {
				clearTimeout(this.#hostResizeTimeout);
				this.#hostResizeTimeout = undefined;
			}
			this.#hostResizeController = undefined;
			this.#hostResizeQueryActive = false;
			this.#hostResizeWriteHold = false;
			this.#hostResizeHandledEpoch = this.#hostResizeEpoch;
			if (state) {
				this.#lastObservedWidth = state.columns;
				this.#lastObservedHeight = state.rows;
				this.#hostGeometryOverride = { columns: state.columns, rows: state.rows };
				this.#armHostResizeProbeWindow();
			} else {
				this.#hostGeometryOverride = undefined;
				this.#hostResizeGeometryProbeDisabledUntil = performance.now() + HOST_RESIZE_GEOMETRY_PROBE_BACKOFF_MS;
			}
			this.#pendingHostResizeState = state;
			this.#flushHeldTerminalWrites();
			if (!this.terminalAvailable || this.#stopped) return;
			this.#renderRequested = true;
			process.nextTick(() => this.#renderPreparedFrame());
		};
		this.#hostResizeTimeout = setTimeout(() => {
			this.#hostResizeTimeout = undefined;
			if (settled || token !== this.#hostResizeQueryToken) return;
			controller.abort();
			finish(undefined);
		}, HOST_RESIZE_QUERY_TIMEOUT_MS);
		const attempt = async () => {
			let state: HostResizeState | undefined;
			let queriedColumns = Number.NaN;
			let queriedRows = Number.NaN;
			while (!settled && token === this.#hostResizeQueryToken && performance.now() < deadline) {
				const terminalColumns = this.terminal.columns;
				const terminalRows = this.terminal.rows;
				if (state && state.columns === terminalColumns && state.rows === terminalRows) {
					finish(state);
					return;
				}
				if (!state || terminalColumns !== queriedColumns || terminalRows !== queriedRows) {
					queriedColumns = terminalColumns;
					queriedRows = terminalRows;
					try {
						state = await query({ signal: controller.signal });
					} catch {
						state = undefined;
					}
					if (settled || token !== this.#hostResizeQueryToken) return;
					if (
						!state ||
						!Number.isFinite(state.columns) ||
						!Number.isFinite(state.rows) ||
						!Array.isArray(state.historyLines)
					) {
						finish(undefined);
						return;
					}
					const liveColumns = this.terminal.columns;
					const liveRows = this.terminal.rows;
					if (state.columns === liveColumns && state.rows === liveRows) {
						finish(state);
						return;
					}
					if (liveColumns !== queriedColumns || liveRows !== queriedRows) continue;
				}
				// tmux applies a pane-grid resize before updating the child PTY.
				// If the lightweight geometry probe confirms the pane state, the
				// state is authoritative now even while the kernel winsize lags.
				if (state) {
					const probe = this.#probeHostResizeGeometry(true);
					if (probe) {
						if (state.columns === probe.columns && state.rows === probe.rows) {
							finish(state);
							return;
						}
						// The pane moved again while the query was in flight.
						state = undefined;
						continue;
					}
				}
				// Fall back to terminal-dimension validation for hosts without the
				// geometry probe, and retry when a resize burst supersedes the state.
				await Bun.sleep(5);
			}
			finish(undefined);
		};
		void attempt();
	}

	#finishScrollbackFrame(): void {
		if (!this.#scrollbackFrameOpen) return;
		this.#scrollbackFrameOpen = false;
		this.#writeTerminal(this.#synchronizedOutputEnd);
	}

	#frameSynchronizedOutput(payload: string): string {
		if (this.#scrollbackFrameOpen) return payload;
		return `${this.#synchronizedOutputBegin}${payload}${this.#synchronizedOutputEnd}`;
	}

	#hideCursor(): boolean {
		return this.#guardTerminalOperation(() => this.terminal.hideCursor());
	}

	#showCursor(): boolean {
		return this.#guardTerminalOperation(() => this.terminal.showCursor());
	}

	#guardTerminalOperation(operation: () => void, settleRenderWaiters = true): boolean {
		if (!this.terminalAvailable) {
			this.#markTerminalUnavailable(settleRenderWaiters);
			return false;
		}
		try {
			operation();
		} catch {
			this.#markTerminalUnavailable(settleRenderWaiters);
			return false;
		}
		if (!this.terminal.available) {
			this.#markTerminalUnavailable(settleRenderWaiters);
			return false;
		}
		return true;
	}

	#writeLifecycleCleanup(data: string): boolean {
		if (!this.terminal.available) {
			this.#markTerminalUnavailable();
			return false;
		}
		try {
			this.#emit(data);
		} catch {
			this.#markTerminalUnavailable();
			return false;
		}
		if (!this.terminal.available) {
			this.#markTerminalUnavailable();
			return false;
		}
		this.#terminalUnavailable = false;
		return true;
	}

	addInputListener(listener: InputListener): () => void {
		this.#inputListeners.add(listener);
		return () => {
			this.#inputListeners.delete(listener);
		};
	}
	/** Notified when input is queued behind host-history paging instead of dispatched. */
	addQueuedInputListener(listener: QueuedInputListener): () => void {
		this.#queuedInputListeners.add(listener);
		return () => {
			this.#queuedInputListeners.delete(listener);
		};
	}
	drainInput(maxMs: number, quiescenceMs: number): Promise<void> {
		return this.terminal.drainInput(maxMs, quiescenceMs);
	}
	drainPetProbeInput(maxMs: number, quiescenceMs: number): Promise<void> {
		return this.terminal.drainPendingInput?.(maxMs, quiescenceMs) ?? Promise.resolve();
	}

	removeInputListener(listener: InputListener): void {
		this.#inputListeners.delete(listener);
	}

	#querySixelSupport(): void {
		if (TERMINAL.imageProtocol) return;
		if (!this.#isSixelProbeCandidate()) return;
		if (!process.stdin.isTTY || !process.stdout.isTTY) return;

		this.#clearSixelProbeState();
		this.#sixelProbePendingDa = true;
		this.#sixelProbePendingGraphics = true;
		this.#sixelProbeUnsubscribe = this.addInputListener(data => this.#handleSixelProbeInput(data));
		if (!this.#writeTerminal("\x1b[c")) return;
		if (!this.#writeTerminal("\x1b[?2;1;0S")) return;
		this.#sixelProbeTimeout = setTimeout(() => {
			this.#finishSixelProbe(false);
		}, 250);
	}

	#isSixelProbeCandidate(): boolean {
		return shouldProbeSixelCapability();
	}

	#handleSixelProbeInput(data: string): InputListenerResult {
		if (!this.#sixelProbePendingDa && !this.#sixelProbePendingGraphics) {
			return undefined;
		}

		this.#sixelProbeBuffer += data;
		let passthrough = "";
		let probeOutcome: boolean | null = null;

		while (this.#sixelProbeBuffer.length > 0) {
			const daMatch = this.#sixelProbeBuffer.match(/\x1b\[\?([0-9;]+)c/u);
			const graphicsMatch = this.#sixelProbeBuffer.match(/\x1b\[\?2;(\d+);([0-9;]+)S/u);

			if (!daMatch && !graphicsMatch) break;

			const daIndex = daMatch?.index ?? Number.POSITIVE_INFINITY;
			const graphicsIndex = graphicsMatch?.index ?? Number.POSITIVE_INFINITY;
			const useDa = daIndex <= graphicsIndex;
			const match = useDa ? daMatch : graphicsMatch;
			if (!match || match.index === undefined) break;

			passthrough += this.#sixelProbeBuffer.slice(0, match.index);
			this.#sixelProbeBuffer = this.#sixelProbeBuffer.slice(match.index + match[0].length);

			if (useDa && this.#sixelProbePendingDa) {
				this.#sixelProbePendingDa = false;
				const params = (match[1] ?? "")
					.split(";")
					.map(value => Number.parseInt(value, 10))
					.filter(value => Number.isFinite(value));
				// The first DA1 parameter is the device/operating class (e.g. 1,
				// 62, 64), not an extension attribute: `CSI ?4;6c` identifies a
				// VT132, it does not advertise sixel. Only the parameters after
				// the class carry attributes like 4 (sixel graphics).
				const hasSixelAttribute = params.slice(1).includes(4);
				if (hasSixelAttribute) {
					this.#sixelProbePendingGraphics = false;
					probeOutcome = true;
				} else if (!this.#sixelProbePendingGraphics) {
					probeOutcome = false;
				}
			} else if (!useDa && this.#sixelProbePendingGraphics) {
				this.#sixelProbePendingGraphics = false;
				// XTSMGRAPHICS reply is `CSI ? 2 ; Ps ; ... S` where Ps=0 means
				// success and 1/2/3 are errors (tmux answers our unsupported
				// read with `CSI ?2;3;0S`). Only a success reply proves sixel.
				const status = Number.parseInt(match[1] ?? "", 10);
				const supportsSixel = status === 0;
				if (supportsSixel) {
					this.#sixelProbePendingDa = false;
					probeOutcome = true;
				} else if (!this.#sixelProbePendingDa) {
					probeOutcome = false;
				}
			}
		}

		if (this.#sixelProbePendingDa || this.#sixelProbePendingGraphics) {
			const partialStart = this.#getSixelProbePartialStart(this.#sixelProbeBuffer);
			if (partialStart >= 0) {
				passthrough += this.#sixelProbeBuffer.slice(0, partialStart);
				this.#sixelProbeBuffer = this.#sixelProbeBuffer.slice(partialStart);
			} else {
				passthrough += this.#sixelProbeBuffer;
				this.#sixelProbeBuffer = "";
			}
		} else {
			passthrough += this.#sixelProbeBuffer;
			this.#sixelProbeBuffer = "";
		}

		if (probeOutcome !== null) {
			this.#finishSixelProbe(probeOutcome);
		}

		if (passthrough.length === 0) {
			return { consume: true };
		}

		return { data: passthrough };
	}

	#getSixelProbePartialStart(buffer: string): number {
		const lastEsc = buffer.lastIndexOf("\x1b");
		if (lastEsc < 0) return -1;
		const tail = buffer.slice(lastEsc);
		if (/^\x1b\[\?[0-9;]*$/u.test(tail)) {
			return lastEsc;
		}
		return -1;
	}

	#clearSixelProbeState(): void {
		if (this.#sixelProbeTimeout) {
			clearTimeout(this.#sixelProbeTimeout);
			this.#sixelProbeTimeout = undefined;
		}
		if (this.#sixelProbeUnsubscribe) {
			this.#sixelProbeUnsubscribe();
			this.#sixelProbeUnsubscribe = undefined;
		}
		this.#sixelProbePendingDa = false;
		this.#sixelProbePendingGraphics = false;
		this.#sixelProbeBuffer = "";
	}

	#finishSixelProbe(supported: boolean): void {
		this.#clearSixelProbeState();
		if (!supported || TERMINAL.imageProtocol) return;

		setTerminalImageProtocol(ImageProtocol.Sixel);
		this.#queryCellSize();
		this.invalidate();
		this.requestRender(true);
	}
	/** Refresh terminal cell metrics for a verified external image transport. */
	refreshImageCellSize(): void {
		this.#queryCellSize(true);
	}
	#queryCellSize(force = false): void {
		// Cell dimensions are also needed by the explicitly verified iTerm transport,
		// which intentionally does not claim a general TUI image protocol.
		if (!force && !TERMINAL.imageProtocol) {
			return;
		}
		// Query terminal for cell size in pixels: CSI 16 t
		// Response format: CSI 6 ; height ; width t
		this.#writeTerminal("\x1b[16t");
	}

	stop(): void {
		this.#stop(false);
	}

	/** Temporarily releases terminal modes for foreground handoff and preserves viewport state for restart. */
	suspend(): void {
		this.#stop(true);
	}

	#stop(temporary: boolean): void {
		this.#stopping = true;
		this.#cancelHostResizeWait();
		if (this.#shell) this.exitShell({ sync: true });
		else if (this.#shellExitRenderPending && !this.#stopped && this.terminalAvailable) {
			// A non-sync exit queued its render just before quit; flush it so rows
			// produced while the Hub was open are admitted before teardown stops IO.
			this.#lastRenderWriteSucceeded = false;
			try {
				this.#doRender();
			} finally {
				this.#finishScrollbackFrame();
			}
		}
		if (
			!temporary &&
			this.#temporaryBottomChromeBaseLineCount !== undefined &&
			this.#temporaryBottomChromeExtraLines > 0 &&
			this.#latestRenderedLines.length > 0
		) {
			const frame = this.#latestRenderedLines;
			const geometry = this.#probeHostResizeGeometry(true, true) ?? this.#effectiveTerminalGeometry();
			const width = Math.max(1, geometry.columns);
			const height = Math.max(1, geometry.rows);
			if (frame.length > height) {
				const openTop = Math.max(0, frame.length - height);
				const transcriptEnd = Math.min(this.#latestRenderedTranscriptLineCount, frame.length);
				let target = Math.min(openTop, transcriptEnd);
				if (this.#latestHasLiveTail) {
					const livePreviewStart = this.#latestPreviewAdmissionStart;
					if (
						!this.#latestPreviewAdmissionSafe ||
						livePreviewStart === undefined ||
						this.overlayStack.length > 0 ||
						this.#manualViewportTop !== undefined
					) {
						target = this.#nativeScrollbackViewportTop;
					} else {
						const closedTop = Math.max(0, frame.length - this.#temporaryBottomChromeExtraLines - height);
						const settlementSafeTop =
							this.#latestPreviewSettlementLineCount === null
								? closedTop
								: Math.max(0, this.#latestPreviewSettlementLineCount - height);
						target = Math.min(target, livePreviewStart, settlementSafeTop);
					}
				}
				if (
					target > this.#nativeScrollbackViewportTop &&
					this.#commitSettledRowsToScrollback(frame, width, height, this.#nativeScrollbackViewportTop, target)
				) {
					this.#nativeScrollbackViewportTop = target;
				}
				this.#repaintViewportFromLines(
					frame,
					width,
					height,
					openTop,
					null,
					"temporary bottom chrome stop flush",
					false,
					undefined,
					false,
					[],
					[],
					undefined,
					true,
					false,
				);
			}
		}
		this.#hostInput = [];
		const returningLive = this.#pendingHostOffset === 0 || this.#inFlightHostOffset === 0;
		if (returningLive) {
			// Keep a return-to-live intent behind an in-flight reset; the drain
			// drops it when that reset acknowledges zero and retries it on failure.
			this.#pendingHostOffset = 0;
		} else if (this.#hostScrollNeedsReset || this.#hostHistoryTop !== undefined) {
			this.#moveHostHistory(0);
		}
		this.#invalidatePreparations();
		// Invalidate every raster-queue body captured under the running epoch
		// before any teardown: nothing queued before stop may write after
		// restoration. Synchronous stop cleanup below writes directly.
		this.#rasterLifecycle++;
		this.#flushRasterLeasesBeforeStop("terminal-loss");
		const placementCleanup = this.#kittyPlacementDeletePlan(this.#kittyPlacementSpans, [], [], true).output;
		if (placementCleanup.length > 0 && this.#writeTerminal(placementCleanup)) this.#kittyPlacementSpans = [];
		this.#clearSixelProbeState();
		this.#clearMouseSelection();
		this.#resetClickCount();
		this.#releaseCopyAnnotations?.();
		this.#releaseCopyAnnotations = undefined;
		this.#stopped = true;
		this.#settleRenderCommitWaiters(false);
		if (this.#renderTimer) {
			clearTimeout(this.#renderTimer);
			this.#renderTimer = undefined;
			if (renderMetrics.enabled) renderMetrics.setTimerGauge("tui.renderTimer", 0);
		}
		if (this.#widthSettleTimer) {
			clearTimeout(this.#widthSettleTimer);
			this.#widthSettleTimer = undefined;
		}
		// An armed TIMER dies with the session, but a repair already deferred while
		// the user was reading scrollback must survive a temporary stop/start
		// (Ctrl-Z resume, external editor): manual viewport ownership survives
		// restart, so followLiveViewport() still needs the pending repair and saved
		// frontier because teardown drops its transient spacers. Without manual
		// ownership the flags are moot — start() issues a forced full render.
		if (this.#manualViewportTop === undefined) {
			this.#widthSettleRepairPending = false;
			this.#tabWidthRepairPending = false;
			this.#manualResumeViewportTop = undefined;
		}
		const displayedFrameLines = this.#previousLines.length || this.#latestRenderedLines.length;
		const anchoredHandoffLines = this.#previousLines.length ? this.#previousLines : this.#latestRenderedLines;
		// A clipping host, or a screen already repainted in independent rows,
		// has no reliable soft-wrap chain. Use the live resize path for those
		// frames instead of predicting where the host will reflow each row.
		const manual = this.#manualViewportTop !== undefined;
		const frontier = Math.max(this.#nativeScrollbackViewportTop, this.#scrollbackResumeViewportTop ?? 0);
		// A contraction can leave the committed prefix ahead of the painted
		// viewport. Its tail is not a complete physical screen to restore.
		const retainedAnchoredHandoff =
			!manual && !this.#liveResizeSeen && frontier === anchoredHandoffLines.length - Math.max(1, this.terminal.rows);
		const anchoredHandoff =
			temporary &&
			!this.#mayClipOnResize() &&
			(retainedAnchoredHandoff || manual) &&
			this.#viewportAnchorComponent !== null &&
			this.#bottomPinnedComponent !== null &&
			this.#viewportOutputSource !== null &&
			this.overlayStack.length === 0 &&
			!this.#liveTailActive &&
			anchoredHandoffLines.length > 0 &&
			anchoredHandoffLines.length >= Math.max(1, this.terminal.rows);
		const anchoredHandoffState = anchoredHandoff
			? {
					frameLines: anchoredHandoffLines.slice(),
					frontier,
					manualViewportTop: this.#manualViewportTop,
					height: Math.max(1, this.terminal.rows),
					pulledPrefixTokens: undefined,
					suffixLineCount: this.#latestRenderedSuffixLineCount,
				}
			: undefined;
		// A CRLF at the bottom would archive the first visible conversation
		// row without moving its admission boundary. Hand off the pinned row
		// instead; it will be repainted when the foreground command returns.
		const pinnedHandoff =
			temporary &&
			this.#viewportAnchorComponent &&
			this.#bottomPinnedComponent &&
			displayedFrameLines >= this.terminal.rows;
		if (anchoredHandoff) {
			// Keep the committed scrollback untouched. For the anchored frame, retain
			// the owned viewport rows on screen so a host height shrink archives real
			// transcript rows instead of cleared blank rows, and a width reflow can
			// pull committed rows back into view. The manual viewport keeps its cleared
			// handoff because its displayed slice is not the live frame viewport.
			const bottomRow = Math.max(1, this.terminal.rows);
			// Keep the cursor at the bottom on every handoff. A top-parked
			// second page would grow without pulling the next history rows.
			// tmux archives a full display erase, including a temporary page.
			// Erase its rows individually without moving past the bottom margin.
			this.#writeTerminal(
				manual
					? `\x1b[H${"\x1b[2K\x1b[B".repeat(bottomRow - 1)}\x1b[2K`
					: `\x1b[${bottomRow};1H\x1b[${this.terminal.columns}X`,
			);
			this.#hardwareCursorRow = bottomRow - 1;
		} else if (
			displayedFrameLines > 0 &&
			(this.#manualViewportTop !== undefined || this.#liveTailActive || pinnedHandoff)
		) {
			// The manual viewport's logical row is not a physical screen coordinate, and
			// a live tail's unsettled rows must never scroll into native scrollback.
			// Insert a blank bottom handoff row and discard the pinned row rather than
			// emitting a scroll-producing CRLF at the bottom margin. start() redraws the
			// viewport and pinned suffix on resume.
			const bottomRow = Math.max(1, this.terminal.rows);
			const manualPage = pinnedHandoff && this.#manualPageCells !== undefined;
			// During suspension the terminal can independently reflow visible
			// conversation rows into history. Remove only the owned, restorable
			// viewport before handoff, never the native history or shell prefix.
			if (
				(manualPage && this.terminal.resizeReflow === "all") ||
				(temporary &&
					this.#livePreviewStart !== undefined &&
					this.#manualViewportTop === undefined &&
					this.#liveTailBaselineViewportTop > 0 &&
					displayedFrameLines >= bottomRow)
			) {
				this.#writeTerminal("\x1b[H\x1b[0J");
				this.#manualPageCells = undefined;
			}
			// Keep cursor pages joined and park at the top so a height
			// reduction discards the bottom instead of archiving the page.
			// Leave a clean row for a short shell prompt at either position.
			const cursorPage = manualPage || (pinnedHandoff && this.#needsCursorPage());
			// A shorter editor exposes archived rows; a taller one can hide
			// unarchived rows. A host shrink archives the physical top first.
			// Align it with the next uncommitted row before giving up control.
			const start = frontier + this.#leadingToolRows;
			if (
				pinnedHandoff &&
				!manual &&
				!this.#liveTailActive &&
				!this.overlayStack.length &&
				this.#viewportOutputSource &&
				start !== displayedFrameLines - bottomRow &&
				start < this.#latestRenderedTranscriptLineCount &&
				!this.#clearOnShrinkReplays()
			) {
				this.#inspectionSource = undefined;
				// A clipped overlap already excludes every archived row. Keep
				// its physical padding so resize accounts for it exactly once.
				if (!this.#liveOverlapEnd || start !== this.#liveOverlapEnd) {
					const rows = anchoredHandoffLines.slice(start, start + bottomRow - 1);
					if (rows.length) rows[0] = this.#uncommittedRow(rows[0], frontier, this.terminal.columns);
					while (rows.length < bottomRow - 1) rows.push("");
					this.#writeTerminal(this.#frameSynchronizedOutput(this.#appendAnchoredTailRows("", rows, 0)));
					this.#viewportTopRow = start;
					this.#liveResizeSeen = true;
				}
			}
			const erase = `\x1b[${this.terminal.columns}X`;
			this.#writeTerminal(`\x1b[${bottomRow};1H${cursorPage ? `${erase}\x1b[H${erase}` : "\x1b[1L"}`);
			this.#hardwareCursorRow = this.#viewportTopRow + (cursorPage ? 0 : bottomRow - 1);
		} else if (displayedFrameLines > 0) {
			// The latest logical frame can differ from the last painted frame when a
			// semantic viewport retains its previous image.
			const targetRow = displayedFrameLines; // Line after the last content
			const lineDiff = targetRow - this.#hardwareCursorRow;
			if (lineDiff > 0) {
				this.#writeTerminal(`\x1b[${lineDiff}B`);
			} else if (lineDiff < 0) {
				this.#writeTerminal(`\x1b[${-lineDiff}A`);
			}
			this.#writeTerminal("\r\n");
			this.#hardwareCursorRow = targetRow + 1;
		}

		if (this.#useImeBlockCursor) {
			this.#writeTerminal("\x1b[0 q");
		}
		this.#showCursor();
		try {
			this.terminal.stop();
		} catch {
			this.#markTerminalUnavailable();
		}
		// Keep both the physical frame and its history boundary across a
		// foreground resize. A manual page is not a new transcript: follow
		// must still map the last committed prefix at its original width.
		if (
			!anchoredHandoff &&
			pinnedHandoff &&
			this.#viewportOutputSource &&
			(!this.#liveTailActive || this.#manualViewportTop !== undefined) &&
			!this.overlayStack.length &&
			!this.#clearOnShrinkReplays()
		) {
			this.#handoffHeight = this.terminal.rows;
			return;
		}
		// Teardown normally releases the retained rendered transcript. A temporary
		// non-manual restart keeps only the durable baseline until its first render:
		// that render can admit a raw-prefix-proven append without replaying history.
		this.#restartViewportRepaintPending =
			temporary &&
			this.#manualViewportTop === undefined &&
			(this.#previousLines.length > 0 || this.#maxLinesRendered > 0);
		if (this.#restartViewportRepaintPending) {
			this.#handoffHeight = this.terminal.rows;
			this.#restartDurableLineCount = this.#durableLineCount;
			this.#restartDurableRenderedLines = this.#durableRenderedLines.slice();
			// A live preview can have admitted more rows since the last durable
			// frame. Resume must match against what was actually on screen.
			this.#restartDurableRawLines =
				this.#liveTailActive && this.#liveAdmissionRows.length
					? this.#liveAdmissionRows.slice()
					: this.#durableRawLines.slice();
			this.#restartDurableWidth = this.#previousWidth;
		} else {
			this.#handoffHeight = 0;
			this.#restartDurableLineCount = 0;
			this.#restartDurableRenderedLines = [];
			this.#restartDurableRawLines = [];
			this.#restartDurableWidth = 0;
		}
		this.#latestRenderedLines = [];
		this.#latestPreviewAdmissionStart = undefined;
		this.#latestPreviewAdmissionSafe = false;
		this.#latestPreviewSettlementLineCount = null;
		this.#kittyPlacementSpans = [];
		this.#latestRaw = [];
		this.#latestRawAnchorProvenance = undefined;
		this.#liveAdmissionRows = [];
		this.#liveOverlapEnd = 0;
		if (!temporary) {
			this.#temporaryBottomChromeBaseLineCount = undefined;
			this.#temporaryBottomChromeRequested = false;
			this.#temporaryBottomChromeExtraLines = 0;
			this.#temporaryBottomChromeReset = false;
		}
		this.#archivedMasks = [];
		this.#layoutSpareRaw = null;
		this.#layoutSpareRendered = null;
		this.#layoutSpareValid = false;
		this.#durableLineCount = 0;
		// Foreground output may establish a new native frontier while suspended.
		// A compact replay from the previous lifecycle cannot authorize clearing it.
		this.#compactReplayFrontier = false;
		this.#nativeScrollbackAdmissionPending = false;
		this.#durableRenderedLines.length = 0;
		this.#durableRawLines.length = 0;
		this.#previousLines = [];
		this.#transcriptIdentityReplaced = false;
		this.#lineNormalizationCache.clear();
		this.#lineTruncationCache.clear();
		this.#lineEmitWidthCache.clear();
		this.#previousWidth = 0;
		this.#previousHeight = 0;
		this.#cursorLeftOnBottom = false;
		this.#archivedViewportFill = false;
		this.#ownedTerminalRows = 0;
		this.#cursorRow = 0;
		this.#hardwareCursorRow = 0;
		this.#viewportTopRow = 0;
		this.#maxLinesRendered = 0;
		// Mark that the next initial render needs to clear the screen after terminal reset
		this.#restartNeedsClear = true;
		this.#forcedRenderPreviousWidth = 0;
		this.#forcedRenderPreviousHeight = 0;
		this.#transcriptRebuildPending = false;
		this.#latestRenderedFrontierSpacerLineCount = 0;
		this.#leadingToolRows = 0;
		this.#latestBodyStart = 0;
		this.#latestBodyRows = 0;
		this.#inspectionSource = undefined;
		this.#paintedOutputSource = null;
		this.#latestRenderedFramePainted = false;
		this.#manualFrontierSpacerLineCount = 0;
		this.#resizeRenderQueued = false;
		this.#resizeRenderMutationQueued = false;
		this.#renderMutationQueued = false;
		this.#widthSettleRenderQueued = false;
		this.#forcedRenderQueued = false;
		this.#anchoredHandoff = anchoredHandoffState;
		if (!temporary) this.#manualAnchoredResume = undefined;
	}

	/** Host gate for viewport-repaint decisions, resolved against this terminal. */
	#viewportRepaintHost(): boolean {
		return shouldUseViewportRepaintForTerminal(this.terminal.isProcessTerminal);
	}

	/**
	 * Viewport-repaint-aware resize render request.
	 *
	 * A forced repaint resets `#previousWidth`/`#previousHeight` to -1, which makes
	 * `#doRender` treat the frame as a dimension change. Repaints stay anchored to
	 * the live viewport so native scrollback is never replayed or erased.
	 *
	 * Spurious resize events (SIGWINCH with unchanged dimensions — iTerm2 tab
	 * switches and window focus changes, the self-sent SIGWINCH after resume)
	 * must not force either: only force when the grid size actually changed since
	 * the last committed frame.
	 */
	requestResizeRender(): void {
		if (this.#preparationDisposed) return;
		if (this.#shell) {
			const observedWidth = this.terminal.columns;
			const observedHeight = this.terminal.rows;
			const sizeChanged = observedWidth !== this.#shellLastWidth || observedHeight !== this.#shellLastHeight;
			if (sizeChanged) this.#shellResized = true;
			if (observedWidth !== this.#shellRecordedWidth || observedHeight !== this.#shellRecordedHeight) {
				if (this.#shellResizeSteps.length === 0 && this.#shellAltWidthDelta === 0) {
					const delta = observedWidth - this.#shellBaseWidth;
					if (Math.abs(delta) === 1) this.#shellAltWidthDelta = delta;
				}
				this.#shellResizeSteps.push({ width: observedWidth, height: observedHeight });
				this.#shellRecordedWidth = observedWidth;
				this.#shellRecordedHeight = observedHeight;
			}
			this.#shell.host.onResize?.(observedWidth, observedHeight);
			this.invalidate();
			if (sizeChanged) this.#renderShellNow();
			return;
		}
		// Width is tracked against the last OBSERVED terminal width, not against
		// #previousWidth (the last committed frame). Those diverge whenever resize
		// events coalesce inside one frame budget: a 100->90->100 burst would leave
		// #previousWidth at 100 the whole time, so a commit-keyed debounce would
		// never see the second transition and could skip the only repair frame.
		const terminalWidth = this.terminal.columns;
		const terminalHeight = this.terminal.rows;
		if (
			this.#hostGeometryOverride &&
			(terminalWidth !== this.#hostGeometryOverride.columns || terminalHeight !== this.#hostGeometryOverride.rows)
		) {
			this.#hostGeometryOverride = undefined;
		}
		const observedWidth = this.#hostGeometryOverride?.columns ?? terminalWidth;
		const observedHeight = this.#hostGeometryOverride?.rows ?? terminalHeight;
		const widthChanged = observedWidth !== this.#lastObservedWidth;
		const observedHeightChanged = observedHeight !== this.#lastObservedHeight;
		this.#lastObservedWidth = observedWidth;
		this.#lastObservedHeight = observedHeight;
		if (widthChanged || observedHeightChanged) {
			this.#hostResizeEpoch++;
			this.#armHostResizeProbeWindow();
		}
		const heightChanged = this.#previousHeight !== observedHeight;
		if (widthChanged) this.#scheduleWidthSettleRedraw();
		this.requestRender(heightChanged && !this.#viewportRepaintHost(), "resize");
	}

	/**
	 * Width reflow leaves artifacts that the immediate resize frame does not always
	 * repair: lines wrapped at the old column count can survive as stale bands — in
	 * the live viewport and in scrollback history. The immediate frame is unchanged
	 * by this timer — `#doRender` still promotes a real width change to
	 * `fullRender`/`viewportRepaint` on the spot. What this adds is a single
	 * trailing repair #WIDTH_SETTLE_MS after the last observed width change.
	 *
	 * The settled repair is a FULL transcript replay on every host, including
	 * viewport-repaint hosts (tmux/screen/zellij, Windows Terminal, process
	 * terminals) where per-SIGWINCH forced redraws are normally suppressed. That
	 * per-event replay is the storm `resize-replay-storm.test.ts` pins against;
	 * the debounce is what makes the full replay safe here — it happens once per
	 * settled width sequence, so scrollback artifacts are repaired without
	 * replaying the transcript on every resize event.
	 *
	 * Every observed width sequence gets exactly one repair, including one that
	 * ends back at its starting width. Skipping the drag-and-return case would
	 * require proving that a frame committed at the final geometry *after* the
	 * final resize event, which the render pipeline does not guarantee; one extra
	 * repaint is cheaper than a missed repair.
	 *
	 * Height-only changes are unaffected: they reflow nothing and keep their
	 * existing behavior.
	 */
	#scheduleWidthSettleRedraw(): void {
		if (this.#widthSettleMs <= 0) return;
		if (this.#widthSettleTimer) clearTimeout(this.#widthSettleTimer);
		this.#widthSettleTimer = setTimeout(() => {
			this.#widthSettleTimer = undefined;
			if (this.#stopped) return;
			this.#widthSettleRepairPending = true;
			// While the user is reading scrollback (manual viewport), a forced
			// clear+replay would rip them out of history mid-read. Keep the flag
			// armed instead; followLiveViewport() runs the deferred repair the
			// moment they return to live.
			if (this.#manualViewportTop !== undefined) return;
			this.requestRender(true, "resize.width-settled");
		}, this.#widthSettleMs);
		this.#widthSettleTimer.unref?.();
	}

	requestRender(force = false, source = "unknown"): void {
		this.requestRenderWithGeneration(force, source);
	}

	/** Queue one synchronous preparation on the existing frame clock. Cancellation is idempotent. */
	enqueueBeforeRender(callback: () => void): () => void {
		if (this.#preparationDisposed || this.#preparationInvalidating || this.#stopped || !this.terminalAvailable)
			return cancelNoPreparation;
		const entry: RenderPreparation = { callback, generation: this.#nextRenderGeneration + 1 };
		entry.cancel = () => {
			entry.callback = undefined;
			entry.cancel = undefined;
			this.#preparations.delete(entry);
			this.#preparationSnapshot?.delete(entry);
			this.#preparationBlocked.delete(entry.generation);
		};
		this.#preparations.add(entry);
		this.#preparationBlocked.add(entry.generation);
		this.requestRenderWithGeneration(false, "preparation");
		return createPreparationCancellation(entry);
	}

	/** One owner only: replacing or clearing it invalidates all old preparation work. */
	setRenderPreparationLifecycleCallbacks(
		callbacks: { invalidate: () => void; beforeStart: () => void } | undefined,
	): void {
		if (this.#preparationLifecycle === callbacks) return;
		this.#invalidatePreparations();
		this.#preparationLifecycle = this.#preparationDisposed ? undefined : callbacks;
	}

	#callPreparation(callback: (() => void) | undefined, where: string): boolean {
		try {
			callback?.();
			return true;
		} catch (error) {
			logger.error("Render preparation failed", {
				where,
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
			});
			return false;
		}
	}

	#invalidatePreparations(): void {
		this.#preparationEpoch++;
		for (const generation of this.#preparationBlocked) this.#retirePreparation(generation);
		for (const entry of this.#preparations) {
			entry.callback = undefined;
			entry.cancel = undefined;
		}
		for (const entry of this.#preparationSnapshot ?? []) {
			entry.callback = undefined;
			entry.cancel = undefined;
		}
		this.#preparations.clear();
		this.#preparationSnapshot?.clear();
		if (this.#preparationInvalidating) return;
		this.#preparationInvalidating = true;
		try {
			this.#callPreparation(this.#preparationLifecycle?.invalidate, "invalidate");
		} finally {
			this.#preparationInvalidating = false;
		}
	}

	#isFailedPreparation(generation: number): boolean {
		let low = 0;
		let high = this.#failedPreparationRanges.length;
		while (low < high) {
			const middle = (low + high) >>> 1;
			const [start, end] = this.#failedPreparationRanges[middle];
			if (generation < start) high = middle;
			else if (generation > end) low = middle + 1;
			else return true;
		}
		return false;
	}

	#retirePreparation(generation: number): void {
		this.#preparationBlocked.delete(generation);
		this.#commitHoles.delete(generation);
		const ranges = this.#failedPreparationRanges;
		let low = 0;
		let high = ranges.length;
		while (low < high) {
			const middle = (low + high) >>> 1;
			if (ranges[middle][1] < generation - 1) low = middle + 1;
			else high = middle;
		}
		let start = generation;
		let end = generation;
		let next = low;
		while (next < ranges.length && ranges[next][0] <= end + 1) {
			start = Math.min(start, ranges[next][0]);
			end = Math.max(end, ranges[next][1]);
			next++;
		}
		ranges.splice(low, next - low, [start, end]);
		const waiters = this.#renderCommitWaiters.get(generation);
		this.#renderCommitWaiters.delete(generation);
		for (const waiter of waiters ?? []) {
			clearTimeout(waiter.timer);
			waiter.resolve(false);
		}
	}

	/** The only preparation boundary, before generation capture and all renderer reads. */
	#renderPreparedFrame(): void {
		if (this.#stopped || this.#stopping || this.#preparationDisposed) return;
		this.#hostResizeProbeScope++;
		if (!this.terminalAvailable) {
			this.#markTerminalUnavailable();
			return;
		}
		const epoch = this.#preparationEpoch;
		if (this.#preparations.size > 0) {
			const snapshot = this.#preparations;
			this.#preparations = new Set();
			this.#preparationSnapshot = snapshot;
			this.#preparationDrainEpoch = epoch;
			try {
				for (const entry of snapshot) {
					if (epoch !== this.#preparationEpoch || this.#stopped || !this.terminalAvailable) break;
					const callback = entry.callback;
					entry.callback = undefined;
					entry.cancel = undefined;
					if (
						callback &&
						this.#callPreparation(callback, "beforeRender") &&
						epoch === this.#preparationEpoch &&
						!this.#stopped &&
						this.terminalAvailable
					) {
						this.#preparationBlocked.delete(entry.generation);
					} else if (callback) {
						this.#retirePreparation(entry.generation);
					}
				}
			} finally {
				for (const entry of snapshot) {
					entry.callback = undefined;
					entry.cancel = undefined;
				}
				snapshot.clear();
				this.#preparationSnapshot = undefined;
			}
			if (!this.terminalAvailable && !this.#stopped) this.#markTerminalUnavailable();
			if (
				epoch !== this.#preparationEpoch ||
				this.#stopped ||
				!this.terminalAvailable ||
				this.#preparationDisposed
			) {
				if (!this.#stopped && this.terminalAvailable && !this.#preparationDisposed) this.#scheduleRender();
				return;
			}
		}
		if (this.#hostResizeQueryActive) return;
		if (this.#shouldStartHostResizeQuery()) {
			this.#startHostResizeQuery();
			return;
		}
		if (this.#syncObservedHostGeometry()) return;
		const requestedGeneration = this.#renderRequestedGeneration;
		this.#renderRequestedGeneration = 0;
		this.#renderRequested = false;
		this.#lastRenderAt = performance.now();
		this.#lastRenderWriteSucceeded = false;
		this.#frameCommitExclusions =
			this.#preparationBlocked.size > 0 ? new Set(this.#preparationBlocked) : EMPTY_NUMBER_SET;
		const t0 = renderMetrics.now();
		try {
			this.#renderGenerationInProgress = requestedGeneration;
			try {
				this.#doRender();
				if (this.#lastRenderWriteSucceeded && !this.#restartViewportRepaintPending) this.#handoffHeight = 0;
			} finally {
				this.#finishScrollbackFrame();
			}
			this.#commitRenderGeneration(requestedGeneration);
		} finally {
			this.#renderGenerationInProgress = 0;
			this.#frameCommitExclusions = EMPTY_NUMBER_SET;
			if (renderMetrics.enabled) renderMetrics.recordRender(renderMetrics.now() - t0);
			if (this.#preparations.size > 0 && epoch === this.#preparationEpoch) {
				for (const entry of this.#preparations)
					this.#renderRequestedGeneration = Math.max(this.#renderRequestedGeneration, entry.generation);
				this.#renderRequested = true;
				this.#scheduleRender();
			}
		}
	}

	#requestRenderWithScope(force: boolean, source: string, scope: "full" | "layout"): number {
		const generation = ++this.#nextRenderGeneration;
		if (this.#preparationDisposed) return generation;
		this.#renderRequestedGeneration = Math.max(this.#renderRequestedGeneration, generation);
		if (scope === "full") this.#renderScope = "full";
		this.#requestRenderCore(force, source, generation);
		return generation;
	}

	/** Request a frame whose mutation is known to be outside the viewport-anchor subtree. */
	requestLayoutRender(source = "layout"): void {
		if (!this.#renderRequested) this.#renderScope = "layout";
		this.#requestRenderWithScope(false, source, "layout");
	}

	requestRenderWithGeneration(force = false, source = "unknown"): number {
		return this.#requestRenderWithScope(force, source, "full");
	}

	#requestRenderCore(force: boolean, source: string, generation: number): void {
		if (this.#preparationDisposed || this.#stopping) return;
		if (!this.terminalAvailable) {
			this.#markTerminalUnavailable();
			return;
		}
		if (renderMetrics.enabled) renderMetrics.recordRequest(source);
		if (this.#shell) {
			// Shell frames use the normal frame budget and input-priority coalescing.
			if (!source.startsWith("shell-")) this.#shellDirty = true;
			if (source === "shell-input" || source === "input" || source === "editor.input") {
				if (!this.#inputRenderPending) {
					this.#inputRenderPending = true;
					this.#renderRequested = true;
					process.nextTick(() => this.#commitExpeditedRender());
				}
				return;
			}
			if (this.#renderRequested) return;
			this.#renderRequested = true;
			process.nextTick(() => this.#scheduleRender());
			return;
		}
		if (source === "tools.expansion" && this.#viewportOutputSource && this.#viewportAnchorComponent) {
			// A queued append and Ctrl+O can share a frame. Inspect only the
			// revision already painted, never the as-yet unseen append.
			this.#inspectionSource = this.#paintedOutputSource
				? { output: this.#paintedOutputSource, kind: "tools" }
				: undefined;
		}
		const widthSettleRequest = source.startsWith("resize.width-settled");
		const mutationRequest = source !== "resize" && !widthSettleRequest;
		if (source === "resize") {
			this.#resizeRenderQueued = true;
			if (this.#renderRequested && this.#renderMutationQueued) {
				// A resize request coalesced into an already pending mutation means
				// the component changed before that frame settled. Preserve this
				// bit regardless of which request arrived first.
				this.#resizeRenderMutationQueued = true;
			}
		} else if (mutationRequest) {
			if (this.#resizeRenderQueued && this.#renderRequested) {
				// A mutation request coalesced into the pending resize frame means
				// the component changed before that frame settled. Keep this bit
				// separate from the terminal resize itself so a resize-only repaint
				// remains transient.
				this.#resizeRenderMutationQueued = true;
			}
			this.#renderMutationQueued = true;
		}
		if (widthSettleRequest) this.#widthSettleRenderQueued = true;
		if (force) {
			// A forced full redraw supersedes any queued input-priority render.
			this.#inputRenderPending = false;
			if (!widthSettleRequest) {
				if (!this.#forcedRenderQueued) {
					this.#forcedRenderPreviousWidth =
						this.#previousWidth < 0 ? this.#forcedRenderPreviousWidth : this.#previousWidth;
					this.#forcedRenderPreviousHeight =
						this.#previousHeight < 0 ? this.#forcedRenderPreviousHeight : this.#previousHeight;
				}
				this.#forcedRenderQueued = true;
				this.#previousWidth = -1; // -1 triggers widthChanged
				this.#previousHeight = -1; // -1 triggers heightChanged
			}
			this.#lineNormalizationCacheLimit = 0;
			this.#lineTruncationCacheLimit = 0;
			if (this.#latestRenderedLines.length === 0) {
				this.#cursorRow = 0;
				this.#hardwareCursorRow = 0;
				this.#viewportTopRow = 0;
				this.#maxLinesRendered = 0;
			}
			if (this.#preparationSnapshot && this.#preparationDrainEpoch === this.#preparationEpoch) return;
			if (this.#renderTimer) {
				clearTimeout(this.#renderTimer);
				this.#renderTimer = undefined;
				if (renderMetrics.enabled) renderMetrics.setTimerGauge("tui.renderTimer", 0);
			}
			this.#renderRequested = true;
			process.nextTick(() => {
				if (this.#stopped || !this.#renderRequested) {
					this.#settleRenderCommitWaiters(false, generation);
					return;
				}
				this.#renderPreparedFrame();
			});
			return;
		}
		// Preparation mutations join this frame; nested registrations get the next normal frame.
		if (this.#preparationSnapshot && this.#preparationDrainEpoch === this.#preparationEpoch) return;
		// Input-priority path: expedite so the keystroke echoes within the next tick
		// instead of waiting for (or behind) the frame-budget timer. Re-entrant input
		// requests in the same turn coalesce via #inputRenderPending, so at most one
		// expedited render commits per event-loop turn (no repaint storms). This only
		// changes WHEN #doRender runs; the render output path is unchanged.
		if (source === "input" || source === "editor.input") {
			if (!this.#inputRenderPending) {
				this.#inputRenderPending = true;
				this.#renderRequested = true;
				process.nextTick(() => this.#commitExpeditedRender());
			}
			return;
		}
		if (this.#renderRequested) return;
		this.#renderRequested = true;
		process.nextTick(() => this.#scheduleRender());
		return;
	}

	#scheduleRender(): void {
		if (
			this.#preparationDisposed ||
			this.#stopped ||
			this.#stopping ||
			this.#renderTimer ||
			this.#hostResizeQueryActive ||
			!this.#renderRequested
		) {
			return;
		}
		const elapsed = performance.now() - this.#lastRenderAt;
		const delay = Math.max(0, TUI.#MIN_RENDER_INTERVAL_MS - elapsed);
		this.#renderTimer = setTimeout(() => {
			this.#renderTimer = undefined;
			if (renderMetrics.enabled) renderMetrics.setTimerGauge("tui.renderTimer", 0);
			if (this.#stopped || !this.#renderRequested) {
				return;
			}
			this.#renderPreparedFrame();
			if (this.#renderRequested) {
				this.#scheduleRender();
			}
		}, delay);
		if (renderMetrics.enabled) renderMetrics.setTimerGauge("tui.renderTimer", 1);
	}

	// Commit a single input-priority render on the next tick, cancelling any normal
	// frame-budget timer scheduled in the same turn. nextTick always precedes a
	// pending setTimeout, so the keystroke is never starved behind streaming renders.
	#commitExpeditedRender(): void {
		if (!this.#inputRenderPending) return; // cancelled (e.g., by a forced render)
		this.#inputRenderPending = false;
		if (this.#stopped || !this.#renderRequested) {
			return;
		}
		if (this.#renderTimer) {
			clearTimeout(this.#renderTimer);
			this.#renderTimer = undefined;
			if (renderMetrics.enabled) renderMetrics.setTimerGauge("tui.renderTimer", 0);
		}
		this.#renderPreparedFrame();
	}

	#handleInput(data: string): void {
		const hostPaging =
			this.#hostHistoryTop !== undefined || this.#inFlightHostOffset !== undefined || this.#hostScrollNeedsReset;
		// Native history coordinates don't identify live cells, even while a
		// return is pending. Never deliver them now or replay them after typing.
		if (hostPaging && data.startsWith("\x1b[<") && parseSgrMouseEvent(data)?.kind !== "wheel") return;
		// An interrupt cancels a pending submission, not just the visible draft.
		// Dispatch it immediately even if the host has not answered PageUp yet.
		if (hostPaging && !isKeyRelease(data) && matchesKey(data, "ctrl+c")) {
			this.#hostInput = [];
			this.#followHostHistory();
		} else if (
			// Gate input before listeners: a listener may submit the command itself.
			this.#hostInput.length ||
			(hostPaging &&
				!data.startsWith("\x1b[<") &&
				!DEVICE_REPORT_PATTERN.test(data) &&
				!isKeyRelease(data) &&
				!matchesKey(data, "pageUp") &&
				!matchesKey(data, "pageDown"))
		) {
			this.#hostInput.push(data);
			for (const listener of this.#queuedInputListeners) listener(data);
			if (
				this.#hostInput.length === 1 ||
				(this.#hostScrollNeedsReset &&
					this.#inFlightHostOffset === undefined &&
					this.#pendingHostOffset === undefined)
			) {
				this.#followHostHistory();
			}
			return;
		}
		if (this.#inputListeners.size > 0) {
			let current = data;
			for (const listener of this.#inputListeners) {
				const result = listener(current);
				if (result?.consume) {
					return;
				}
				if (result?.data !== undefined) {
					current = result.data;
				}
			}
			if (current.length === 0) {
				return;
			}
			data = current;
		}

		if (this.#shell && data.charCodeAt(0) === 0x1b) {
			const mouse = parseSgrMouseEvent(data);
			if (mouse) {
				this.#handleShellMouse(mouse);
				return;
			}
			if (data.startsWith("\x1b[<")) {
				this.#clearShellSelection();
				return;
			}
		}

		if (data.charCodeAt(0) === 0x1b) {
			let mouse = parseSgrMouseEvent(data);
			if (mouse) {
				// A held selection may leave the window; clamp it to the nearest cell so
				// the drag keeps extending instead of being discarded.
				if (
					this.#mouseButtonDown &&
					(mouse.kind === "drag" || mouse.kind === "release" || mouse.kind === "wheel")
				) {
					mouse = {
						...mouse,
						x: Math.min(mouse.x, this.terminal.columns),
						y: Math.min(mouse.y, this.terminal.rows),
					};
				}
				// Coordinates outside the current terminal cannot name a visible cell.
				if (mouse.x > this.terminal.columns || mouse.y > this.terminal.rows) {
					this.#clearMouseSelection();
					this.#resetClickCount();
					return;
				}
				if (mouse.kind === "wheel" && this.#mouseButtonDown && this.#mouseSelectionAnchor !== null) {
					// Wheel during a held drag scrolls under the pointer and keeps extending.
					this.scrollViewportBy(mouse.direction! * DEFAULT_WHEEL_LINES, { pin: "stable" });
					this.#extendMouseSelectionAt(mouse);
					this.#updateMouseAutoScroll();
				} else if (mouse.kind === "wheel") {
					this.#clearMouseSelection();
					this.#resetClickCount();
					const focusedOverlay = this.overlayStack.find(o => o.component === this.#focusedComponent);
					let wheelHandled = false;
					if (focusedOverlay && this.#isOverlayVisible(focusedOverlay) && this.#focusedComponent?.handleWheel) {
						const bounds = focusedOverlay.mouseBounds;
						if (
							bounds &&
							bounds.termWidth === this.terminal.columns &&
							bounds.termHeight === this.terminal.rows &&
							mouse.x >= bounds.col + 1 &&
							mouse.x <= bounds.col + bounds.width &&
							mouse.y >= bounds.row + 1 &&
							mouse.y <= bounds.row + bounds.height
						) {
							this.#focusedComponent.handleWheel({
								...mouse,
								localX: mouse.x - bounds.col,
								localY: mouse.y - bounds.row,
							});
							wheelHandled = true;
						}
					}
					if (!wheelHandled) {
						this.scrollViewportBy(mouse.direction! * DEFAULT_WHEEL_LINES, { pin: "stable" });
					}
				} else if (mouse.kind === "click") {
					if (hostPaging) return; // A listener may have translated a key into a click.
					const focusedOverlay = this.overlayStack.find(o => o.component === this.#focusedComponent);
					if (focusedOverlay) {
						if (!this.#isOverlayVisible(focusedOverlay)) {
							focusedOverlay.mouseBounds = undefined;
							this.#clearMouseSelection();
							this.#resetClickCount();
							return;
						}
						const bounds = focusedOverlay.mouseBounds;
						if (bounds?.termWidth !== this.terminal.columns || bounds.termHeight !== this.terminal.rows) {
							this.#clearMouseSelection();
							this.#resetClickCount();
							return;
						}

						if (
							!bounds ||
							mouse.x < bounds.col + 1 ||
							mouse.x > bounds.col + bounds.width ||
							mouse.y < bounds.row + 1 ||
							mouse.y > bounds.row + bounds.height
						) {
							this.#clearMouseSelection();
							this.#resetClickCount();
							return;
						}
						this.#clearMouseSelection();
						this.#resetClickCount();
						this.#focusedComponent?.handleMouse?.({
							...mouse,
							localX: mouse.x - bounds.col,
							localY: mouse.y - bounds.row,
						});
					} else {
						this.#beginMouseSelection(mouse);
						this.#focusedComponent?.handleMouse?.(mouse);
					}
				} else if (mouse.kind === "drag") {
					this.#updateMouseSelection(mouse);
				} else {
					this.#finishMouseSelection(mouse);
				}
				this.requestRender(false, "mouse");
				return;
			}
			// SGR-looking reports, including malformed reports, are terminal controls.
			if (data.startsWith("\x1b[<")) {
				this.#clearMouseSelection();
				this.#resetClickCount();
				return;
			}

			// Consume terminal cell size responses without blocking unrelated input.
			if (this.#consumeCellSizeResponse(data)) {
				return;
			}

			// DA1 and XTSMGRAPHICS replies belong to the sixel probe, whose listener runs
			// above. Reaching this point means the probe already finished, timed out, or
			// was cleared by a stop()/start() cycle while the terminal still owed the
			// reply. These are terminal-to-host reports, never user input, so drop them
			// instead of typing them into the focused component.
			if (
				data.length >= 4 &&
				data.charCodeAt(1) === 0x5b &&
				data.charCodeAt(2) === 0x3f &&
				DEVICE_REPORT_PATTERN.test(data)
			) {
				return;
			}
		}
		// Global debug key handler (registry: tui.global.debug, default Shift+Ctrl+D)
		if (this.onDebug && getKeybindings().matches(data, "tui.global.debug")) {
			this.onDebug();
			return;
		}

		if (this.#shell?.host.handleInput(data)) {
			this.requestRender(false, "shell-input");
			return;
		}

		// If focused component is an overlay, verify it's still visible
		// (visibility can change due to terminal resize or visible() callback)
		const focusedOverlay = this.overlayStack.find(o => o.component === this.#focusedComponent);
		if (focusedOverlay && !this.#isOverlayVisible(focusedOverlay)) {
			// Focused overlay is no longer visible, redirect to topmost visible overlay
			const topVisible = this.#getTopmostVisibleOverlay();
			if (topVisible) {
				this.setFocus(topVisible.component);
			} else {
				// No visible overlays, restore to preFocus
				this.setFocus(focusedOverlay.preFocus);
			}
		}

		// Pass input to focused component (including Ctrl+C)
		// The focused component can decide how to handle Ctrl+C
		const focused = this.#focusedComponent;
		if (focused?.handleInput) {
			// Filter out key release events unless component opts in
			if (!focused.wantsKeyRelease && isKeyRelease(data)) {
				return;
			}
			const layoutEligible = this.#viewportAnchorComponent !== null && !this.#isFocusedInViewportAnchor(focused);
			focused.handleInput(data);
			if (layoutEligible) {
				// Preserves "full" scope if handleInput() or an earlier mutation already requested a render.
				this.requestLayoutRender("input");
			} else {
				this.requestRender(false, "input");
			}
		}
	}

	#mouseSelectionPoint(mouse: MouseEvent): MouseSelectionPoint | null {
		this.#ensureLiveSelectionRows();
		const line = this.#committedTranscriptRows[mouse.y - 1];
		return line === null || line === undefined || line < 0 || line >= this.#manualTranscriptLineCount
			? null
			: { line, column: mouse.x - 1 };
	}

	/** Screen rows (zero-based) that currently show transcript lines. */
	#transcriptScreenRows(): { first: number; last: number } | null {
		this.#ensureLiveSelectionRows();
		let first = -1;
		let last = -1;
		for (let row = 0; row < this.#committedTranscriptRows.length; row++) {
			const line = this.#committedTranscriptRows[row];
			if (line === null || line === undefined || line < 0 || line >= this.#manualTranscriptLineCount) continue;
			if (first < 0) first = row;
			last = row;
		}
		return first < 0 ? null : { first, last };
	}

	/**
	 * A held drag over editor/status chrome or past the transcript still names a
	 * transcript cell: the nearest visible row, at the pointer column, extended to
	 * the row edge so a downward drag reaches the end of the last line.
	 */
	#mouseDragPoint(pointer: { x: number; y: number }): MouseSelectionPoint | null {
		const rows = this.#transcriptScreenRows();
		const direct = this.#mouseSelectionPoint({ kind: "drag", x: pointer.x, y: pointer.y });
		if (direct !== null || rows === null) return direct;
		const above = pointer.y - 1 < rows.first;
		const line = this.#committedTranscriptRows[above ? rows.first : rows.last]!;
		return { line, column: above ? 0 : Math.max(0, this.terminal.columns - 1) };
	}

	/** Following live clears the screen-row map until the next paint; rebuild it from the live viewport. */
	#ensureLiveSelectionRows(): void {
		if (this.#manualViewportTop !== undefined || this.#committedTranscriptRows.length > 0) return;
		const meta = this.#liveCommittedRowsMeta;
		if (meta !== null) {
			const rows = new Array<number | null>(meta.height);
			for (let screenRow = 0; screenRow < meta.height; screenRow++) {
				const transcriptRow = meta.viewportTop + screenRow;
				rows[screenRow] =
					transcriptRow >= meta.selectableStart && transcriptRow < meta.transcriptLineCount ? transcriptRow : null;
			}
			this.#committedTranscriptRows = rows;
			return;
		}
		this.#refreshPaintedLiveViewportObservation(this.terminal.rows);
		this.#ensureLiveSelectionRows();
	}

	#extendMouseSelectionAt(pointer: { x: number; y: number }): void {
		const anchor = this.#mouseSelectionAnchor;
		if (this.#mouseSelectionStart === null || anchor === null) return;
		this.#mouseDragPointer = { x: pointer.x, y: pointer.y };
		this.#mouseGestureDragged = true;
		if (pointer.y !== this.#mousePressRow) this.#mouseDragLeftPressRow = true;
		const point = this.#mouseDragPoint(pointer);
		if (point === null) return;
		const forward = point.line > anchor.line || (point.line === anchor.line && point.column >= anchor.column);
		// The anchor span stays whole while the far end grows, so dragging after a
		// double click extends word by word instead of collapsing back to one cell.
		this.#mouseSelectionStart = this.#snapSelectionPoint(anchor, forward ? "start" : "end");
		this.#mouseSelectionEnd = this.#snapSelectionPoint(point, forward ? "end" : "start");
		this.#mouseSelectionActive = true;
	}

	/** Edge direction for a held drag: above the first or at/below the last transcript row. */
	#mouseAutoScrollDirection(pointer: { x: number; y: number }): -1 | 0 | 1 {
		const rows = this.#transcriptScreenRows();
		if (rows === null || !this.#mouseDragLeftPressRow) return 0;
		const row = pointer.y - 1;
		if (row <= rows.first) return -1;
		if (row >= rows.last || row >= this.terminal.rows - 1) return 1;
		return 0;
	}

	#updateMouseAutoScroll(): void {
		const pointer = this.#mouseDragPointer;
		const direction = pointer && this.#mouseButtonDown ? this.#mouseAutoScrollDirection(pointer) : 0;
		if (direction === 0) {
			this.#stopMouseAutoScroll();
			return;
		}
		if (this.#mouseAutoScrollTimer !== undefined) return;
		this.#mouseAutoScrollTimer = setInterval(() => {
			const held = this.#mouseDragPointer;
			const step = held && this.#mouseButtonDown ? this.#mouseAutoScrollDirection(held) : 0;
			const before = this.#transcriptScreenRows();
			const firstLine = before === null ? null : this.#committedTranscriptRows[before.first];
			if (held === null || step === 0 || !this.scrollViewportBy(step, { pin: "stable" })) {
				this.#stopMouseAutoScroll();
				return;
			}
			// A boundary (live bottom, history top) reports success without moving.
			const after = this.#transcriptScreenRows();
			if (after === null || this.#committedTranscriptRows[after.first] === firstLine) {
				this.#stopMouseAutoScroll();
				return;
			}
			this.#extendMouseSelectionAt(held);
			this.requestRender(false, "mouse");
		}, MOUSE_AUTO_SCROLL_INTERVAL_MS);
	}

	#stopMouseAutoScroll(): void {
		if (this.#mouseAutoScrollTimer === undefined) return;
		clearInterval(this.#mouseAutoScrollTimer);
		this.#mouseAutoScrollTimer = undefined;
	}

	/**
	 * Resolve the selection granularity for this press. SGR mouse reports carry no
	 * click counter, so repeats are inferred from the previous press: same cell and
	 * inside the multi-click window escalates char -> word -> line, anything else
	 * restarts at char. A fourth click stays on line rather than cycling back, which
	 * matches how terminal emulators clamp their own native selection.
	 */
	#nextClickMode(point: MouseSelectionPoint, now: number): MouseSelectionMode {
		const repeat =
			this.#multiClickIntervalMs > 0 &&
			this.#lastClickPoint !== null &&
			this.#lastClickPoint.line === point.line &&
			this.#lastClickPoint.column === point.column &&
			now - this.#lastClickAt <= this.#multiClickIntervalMs;
		this.#clickCount = repeat ? Math.min(this.#clickCount + 1, 3) : 1;
		return this.#clickCount === 1 ? "char" : this.#clickCount === 2 ? "word" : "line";
	}

	#resetClickCount(): void {
		this.#clickCount = 0;
		this.#lastClickPoint = null;
		this.#lastClickAt = 0;
		this.#mouseButtonDown = false;
		this.#mouseGestureDragged = false;
		this.#mousePressPoint = null;
		this.#mousePressAt = 0;
	}

	/** Painted transcript rows the selection reads from; manual history keeps its own frame. */
	#selectionSourceLines(): string[] {
		return this.#manualViewportTop === undefined ? this.#latestRenderedLines : this.#previousLines;
	}

	/** Control-stripped text of a painted row, or null when the row holds an image. */
	#plainSelectionLine(line: number): string | null {
		const rendered = this.#selectionSourceLines()[line];
		if (rendered === undefined || TERMINAL.isImageLine(rendered)) return null;
		return stripTerminalControls(rendered);
	}

	/**
	 * Half-open column range `[start, end)` of the word covering `column`. Clicking a
	 * separator selects the run of adjacent separators, so whitespace stays selectable
	 * the way it is in a terminal emulator. Ranges are measured in columns, not string
	 * indexes, so wide graphemes are never split.
	 */
	#wordColumnRange(text: string, column: number): { start: number; end: number } | null {
		const cells: { separator: boolean; start: number; end: number }[] = [];
		let cursor = 0;
		for (const part of MOUSE_SELECTION_SEGMENTER.segment(text)) {
			const next = cursor + Math.max(1, visibleWidth(part.segment));
			cells.push({ separator: WORD_SEPARATORS.has(part.segment), start: cursor, end: next });
			cursor = next;
		}
		const index = cells.findIndex(cell => column >= cell.start && column < cell.end);
		if (index < 0) return null;
		const separator = cells[index]!.separator;
		let first = index;
		let last = index;
		while (first > 0 && cells[first - 1]!.separator === separator) first--;
		while (last + 1 < cells.length && cells[last + 1]!.separator === separator) last++;
		return { start: cells[first]!.start, end: cells[last]!.end };
	}

	/**
	 * Snap a point to the selection granularity. `edge` picks which side of the
	 * resolved span the point becomes, so a backward drag anchors on the far edge.
	 * Columns returned here are inclusive, matching {@link MouseSelectionPoint}.
	 */
	#snapSelectionPoint(point: MouseSelectionPoint, edge: "start" | "end"): MouseSelectionPoint {
		if (this.#mouseSelectionMode === "char") return point;
		const text = this.#plainSelectionLine(point.line);
		if (text === null) return point;
		const width = visibleWidth(text);
		if (this.#mouseSelectionMode === "line") {
			return { line: point.line, column: edge === "start" ? 0 : Math.max(0, width - 1) };
		}
		const range = this.#wordColumnRange(text, point.column);
		if (range === null) return point;
		return { line: point.line, column: edge === "start" ? range.start : Math.max(range.start, range.end - 1) };
	}

	#beginMouseSelection(mouse: MouseEvent): void {
		if (!this.options.copySelection) return;
		const point = this.#mouseSelectionPoint(mouse);
		if (point === null) {
			this.#clearMouseSelection();
			this.#resetClickCount();
			return;
		}
		if (this.#mouseButtonDown) this.#resetClickCount();
		const pressAt = performance.now();
		const mode = this.#nextClickMode(point, pressAt);
		this.#mouseButtonDown = true;
		this.#mouseGestureDragged = false;
		this.#mousePressRow = mouse.y;
		this.#mouseDragLeftPressRow = false;
		this.#mousePressPoint = point;
		this.#mousePressAt = pressAt;
		this.#mouseSelectionMode = mode;
		this.#mouseSelectionAnchor = point;
		this.#mouseSelectionStart = this.#snapSelectionPoint(point, "start");
		this.#mouseSelectionEnd = this.#snapSelectionPoint(point, "end");
		// A word/line click is already a complete selection: paint and copy it without
		// waiting for a drag. A plain click stays collapsed so it never copies.
		this.#mouseSelectionActive = mode !== "char";
	}

	#updateMouseSelection(mouse: MouseEvent): void {
		if (!this.#mouseButtonDown) {
			this.#resetClickCount();
			return;
		}
		this.#extendMouseSelectionAt(mouse);
		this.#updateMouseAutoScroll();
	}

	#finishMouseSelection(mouse: MouseEvent): void {
		if (!this.#mouseButtonDown) {
			this.#resetClickCount();
			return;
		}
		this.#mouseButtonDown = false;
		this.#stopMouseAutoScroll();
		this.#mouseDragPointer = null;
		const dragged = this.#mouseGestureDragged;
		const point = dragged ? this.#mouseDragPoint(mouse) : this.#mouseSelectionPoint(mouse);
		const pressPoint = this.#mousePressPoint;
		const pressAt = this.#mousePressAt;
		const completedClick =
			!this.#mouseGestureDragged &&
			point !== null &&
			pressPoint !== null &&
			point.line === pressPoint.line &&
			point.column === pressPoint.column;
		this.#mousePressPoint = null;
		this.#mousePressAt = 0;
		this.#mouseGestureDragged = false;
		if (completedClick) {
			this.#lastClickPoint = point;
			this.#lastClickAt = pressAt;
		} else {
			this.#resetClickCount();
		}
		if (this.#mouseSelectionStart === null) return;
		if (point !== null && this.#mouseSelectionAnchor !== null) {
			const anchor = this.#mouseSelectionAnchor;
			const forward = point.line > anchor.line || (point.line === anchor.line && point.column >= anchor.column);
			this.#mouseSelectionStart = this.#snapSelectionPoint(anchor, forward ? "start" : "end");
			this.#mouseSelectionEnd = this.#snapSelectionPoint(point, forward ? "end" : "start");
		}
		if (!this.#mouseSelectionActive || !this.options.copySelection) {
			this.#clearMouseSelection();
			return;
		}
		// Source-aware rows return original Markdown, which may carry ESC/C0 bytes from
		// model or tool text; sanitize at the clipboard boundary (\t and \n survive).
		const text = stripTerminalControls(this.#extractMouseSelection());
		if (!text) {
			this.#clearMouseSelection();
			return;
		}
		try {
			const result = this.options.copySelection(text);
			if (result) void result.catch(() => {});
		} catch {
			// Clipboard failures are reported by the host callback and must not break terminal input.
		}
	}

	#clearMouseSelection(): void {
		this.#stopMouseAutoScroll();
		this.#mouseDragPointer = null;
		this.#mouseSelectionStart = null;
		this.#mouseSelectionEnd = null;
		this.#mouseSelectionAnchor = null;
		this.#mouseSelectionMode = "char";
		this.#mouseSelectionActive = false;
	}

	#orderedMouseSelection(): { start: MouseSelectionPoint; end: MouseSelectionPoint } | null {
		const start = this.#mouseSelectionStart;
		const end = this.#mouseSelectionEnd;
		if (start === null || end === null) return null;
		if (start.line < end.line || (start.line === end.line && start.column <= end.column)) return { start, end };
		return { start: end, end: start };
	}

	#mouseSelectionColumns(line: number, text: string): { start: number; end: number } | null {
		const selection = this.#orderedMouseSelection();
		if (selection === null || line < selection.start.line || line > selection.end.line) return null;
		const lineWidth = visibleWidth(text);
		let start = line === selection.start.line ? selection.start.column : 0;
		let end = line === selection.end.line ? selection.end.column + 1 : lineWidth;
		start = Math.max(0, Math.min(lineWidth, start));
		end = Math.max(0, Math.min(lineWidth, end));

		let column = 0;
		for (const part of MOUSE_SELECTION_SEGMENTER.segment(text)) {
			const next = column + Math.max(1, visibleWidth(part.segment));
			if (column < start && start < next) start = column;
			if (column < end && end < next) end = next;
			column = next;
		}
		return { start, end };
	}

	#extractMouseSelection(): string {
		const selection = this.#orderedMouseSelection();
		if (selection === null) return "";
		type SelectedRow = {
			line: number;
			fragment: string;
			sourceId?: string;
			annotation?: CopyRowAnnotation;
			covered?: boolean;
			atContentStart?: boolean;
			/** Selected text per table cell; empty where the selection misses the cell. */
			cells?: string[];
			/** Folded into the row above as the soft-wrapped tail of its cells. */
			merged?: boolean;
		};
		const selected: SelectedRow[] = [];
		const selectionLines = this.#selectionSourceLines();
		for (let lineIndex = selection.start.line; lineIndex <= selection.end.line; lineIndex++) {
			const line = selectionLines[lineIndex];
			if (line === undefined || TERMINAL.isImageLine(line)) {
				selected.push({ line: lineIndex, fragment: "" });
				continue;
			}
			// Read renderer metadata before stripping APC/ANSI controls. The metadata is
			// attached to this physical row, so identical text in another component can
			// never be mistaken for this selection.
			const copy = extractCopyRowAnnotation(line);
			const rendered = copy?.line ?? line;
			const plain = stripTerminalControls(rendered);
			const columns = this.#mouseSelectionColumns(lineIndex, plain);
			if (columns === null || columns.end <= columns.start) {
				selected.push({ line: lineIndex, fragment: "" });
				continue;
			}
			const candidate = copy?.annotation;
			const annotation =
				candidate && copy.originColumn + candidate.contentEnd <= visibleWidth(plain) ? candidate : undefined;
			const localColumns = copy
				? { start: columns.start - copy.originColumn, end: columns.end - copy.originColumn }
				: columns;
			const presentationStart = annotation ? annotation.contentStart + annotation.prefixColumns : localColumns.start;
			const start = annotation ? Math.max(localColumns.start, presentationStart) : localColumns.start;
			const end = annotation ? Math.min(localColumns.end, annotation.contentEnd) : localColumns.end;
			let fragment = end > start ? sliceByColumn(plain, (copy?.originColumn ?? 0) + start, end - start, false) : "";
			// Cell padding is presentation; Markdown cell text never keeps outer spaces.
			const cells = annotation?.ranges?.map(([rangeStart, rangeEnd]) => {
				const overlapStart = Math.max(start, rangeStart);
				const overlapEnd = Math.min(end, rangeEnd);
				return overlapEnd > overlapStart
					? sliceByColumn(plain, (copy?.originColumn ?? 0) + overlapStart, overlapEnd - overlapStart, false).trim()
					: "";
			});
			if (cells) fragment = cells.filter(cell => cell.length > 0).join("\t");
			if (annotation?.fence) fragment = "";
			const covered = annotation
				? localColumns.start <= annotation.contentStart && localColumns.end >= annotation.contentEnd
				: false;
			// A fully covered rendered code row, nested or not, restores its row-local
			// original slice (not the whole logical line), which preserves an original tab.
			if (covered && annotation?.originalCode) fragment = annotation.source;
			selected.push({
				line: lineIndex,
				fragment,
				sourceId: copy?.sourceId,
				annotation,
				covered,
				atContentStart: annotation ? localColumns.start <= presentationStart : true,
				...(cells ? { cells } : {}),
			});
		}
		// Nothing but decoration (quote margins, table borders, fences) was selected.
		if (selected.every(row => row.fragment.length === 0)) return "";

		const groups = new Map<string, { rows: SelectedRow[]; complete: boolean }>();
		for (const row of selected) {
			if (!row.annotation || !row.sourceId) continue;
			const key = `${row.sourceId}:${row.annotation.token}`;
			const group = groups.get(key) ?? { rows: [], complete: false };
			group.rows.push(row);
			groups.set(key, group);
		}
		// A token is complete when every selected row is covered, the selection holds
		// every rendered row of the token in order (so a preview that clipped the token's
		// head or tail cannot restore hidden rows), the last of them carries the
		// whole-token source, and the rows just outside the group belong to something else.
		const rowKey = (lineIndex: number): string | undefined => {
			const line = selectionLines[lineIndex];
			if (line === undefined || TERMINAL.isImageLine(line)) return undefined;
			const copy = extractCopyRowAnnotation(line);
			return copy ? `${copy.sourceId}:${copy.annotation.token}` : undefined;
		};
		for (const [key, group] of groups) {
			const first = group.rows[0]!;
			const last = group.rows[group.rows.length - 1]!;
			group.complete =
				group.rows.every(row => row.covered) &&
				group.rows.every((row, index) => row.annotation?.tokenRow === index) &&
				last.annotation?.tokenRows === group.rows.length &&
				last.annotation.tokenSource !== undefined &&
				last.line - first.line + 1 === group.rows.length &&
				rowKey(first.line - 1) !== key &&
				rowKey(last.line + 1) !== key;
		}

		const allSemanticRowsAreComplete = selected.every(row => {
			if (!row.annotation || !row.sourceId) return row.fragment.length === 0;
			return groups.get(`${row.sourceId}:${row.annotation.token}`)?.complete === true;
		});
		if (allSemanticRowsAreComplete) {
			const completed = [...groups.values()];
			const codeOnly = completed.length === 1 && completed[0]?.rows[0]?.annotation?.kind === "code";
			if (codeOnly) {
				const rows = completed[0]!.rows;
				const raw = rows[rows.length - 1]?.annotation?.tokenSource ?? "";
				// Token raw keeps the block's trailing newline; drop it so the closing fence is the last line.
				const lines = raw.replace(/\n+$/u, "").split("\n");
				if (/^\s*(```|~~~)/u.test(lines[0] ?? "")) {
					lines.shift();
					if (/^\s*(```|~~~)/u.test(lines[lines.length - 1] ?? "")) lines.pop();
				}
				return lines.join("\n");
			}
			let result = "";
			for (const row of selected) {
				// Each complete token contributes once, from its final row.
				if (row.annotation?.tokenSource !== undefined) result += row.annotation.tokenSource;
			}
			return result;
		}
		// A table row that soft-wraps its cells is one source row: fold each wrapped
		// row's cells into the row it continues, rejoined with the removed source gap.
		let head: SelectedRow | undefined;
		let headEnd = -1;
		for (const row of selected) {
			const gaps = row.annotation?.cellGaps;
			const headCells = head?.cells;
			if (
				head &&
				headCells &&
				row.cells &&
				gaps &&
				head.sourceId === row.sourceId &&
				head.annotation?.token === row.annotation?.token &&
				headEnd + 1 === row.line
			) {
				for (const [cell, text] of row.cells.entries()) {
					if (!text) continue;
					headCells[cell] = headCells[cell] ? `${headCells[cell]}${gaps[cell] ?? ""}${text}` : text;
				}
				head.fragment = headCells.filter(cell => cell.length > 0).join("\t");
				row.merged = true;
				headEnd = row.line;
				continue;
			}
			head = row.cells ? row : undefined;
			headEnd = row.line;
		}
		let result = "";
		let previous: SelectedRow | undefined;
		for (const row of selected) {
			const annotation = row.annotation;
			if (row.merged || annotation?.fence || annotation?.ranges?.length === 0) continue;
			if (previous) {
				if (
					annotation?.continuation &&
					previous.annotation?.token === annotation.token &&
					previous.sourceId === row.sourceId
				) {
					result += annotation.joinGap;
				} else {
					result += "\n";
				}
			}
			if (annotation?.quoteDepth && !annotation.continuation && row.atContentStart)
				result += "> ".repeat(annotation.quoteDepth);
			result += row.fragment;
			previous = row;
		}
		return result;
	}

	#applyMouseSelection(lines: string[]): string[] {
		if (!this.#mouseSelectionActive) return lines;
		const selection = this.#orderedMouseSelection();
		if (selection === null) return lines;
		const highlighted = lines;
		for (let lineIndex = selection.start.line; lineIndex <= selection.end.line; lineIndex++) {
			const line = highlighted[lineIndex];
			if (line === undefined || TERMINAL.isImageLine(line)) continue;
			// Detach copy APCs verbatim (no payload decoding on this per-frame path) and
			// put them back around the painted row so a later copy still reads them.
			const {
				line: rendered,
				origin: originMarker,
				originColumn,
				rows: annotationSuffix,
			} = splitCopyAnnotations(line);
			const plain = stripTerminalControls(rendered);
			const width = visibleWidth(plain);
			const columns = this.#mouseSelectionColumns(lineIndex, plain);
			if (columns === null || columns.end <= columns.start) continue;
			const before = columns.start > 0 ? sliceByColumn(rendered, 0, columns.start, false) : "";
			const selected = sliceByColumn(rendered, columns.start, columns.end - columns.start, false).replace(
				/\x1b\[[0-9;]*m/gu,
				control => `${control}\x1b[7m`,
			);
			const after = columns.end < width ? sliceByColumn(rendered, columns.end, width - columns.end, false) : "";
			const painted = `${before}\x1b[7m${selected}\x1b[27m${after}`;
			// Segment extraction keeps later reverse-video controls out of the prefix.
			const { before: head, after: tail } = extractSegments(
				painted,
				originColumn,
				originColumn,
				width - originColumn,
				false,
			);
			highlighted[lineIndex] =
				`${head}${originMarker}${hyperlinkAt(painted, originColumn)}${tail}${annotationSuffix}`;
		}
		return highlighted;
	}

	#consumeCellSizeResponse(data: string): boolean {
		// Response format: ESC [ 6 ; height ; width t
		if (
			data.length < 8 ||
			data.charCodeAt(0) !== 0x1b ||
			data.charCodeAt(1) !== 0x5b ||
			data.charCodeAt(2) !== 0x36 ||
			data.charCodeAt(3) !== 0x3b ||
			data.charCodeAt(data.length - 1) !== 0x74
		) {
			return false;
		}
		const match = CELL_SIZE_RESPONSE_PATTERN.exec(data);
		if (!match) {
			return false;
		}

		const heightPx = parseInt(match[1], 10);
		const widthPx = parseInt(match[2], 10);
		if (
			!Number.isSafeInteger(heightPx) ||
			!Number.isSafeInteger(widthPx) ||
			heightPx <= 0 ||
			widthPx <= 0 ||
			heightPx > MAX_CELL_DIMENSION_PX ||
			widthPx > MAX_CELL_DIMENSION_PX
		) {
			return true;
		}

		setCellDimensions({ widthPx, heightPx });
		// Invalidate all components so images re-render with correct dimensions.
		this.invalidate();
		this.requestRender();
		return true;
	}

	/**
	 * Resolve overlay layout from options.
	 * Returns { width, row, col, maxHeight } for rendering.
	 */
	#resolveOverlayLayout(
		options: OverlayOptions | undefined,
		overlayHeight: number,
		termWidth: number,
		termHeight: number,
	): { width: number; row: number; col: number; maxHeight: number | undefined } {
		const opt = options ?? {};

		// Parse margin (clamp to non-negative)
		const margin =
			typeof opt.margin === "number"
				? { top: opt.margin, right: opt.margin, bottom: opt.margin, left: opt.margin }
				: (opt.margin ?? {});
		const marginTop = Math.min(finiteNonNegative(margin.top), Math.max(0, termHeight - 1));
		const marginRight = Math.min(finiteNonNegative(margin.right), Math.max(0, termWidth - 1));
		const marginBottom = Math.min(finiteNonNegative(margin.bottom), Math.max(0, termHeight - 1 - marginTop));
		const marginLeft = Math.min(finiteNonNegative(margin.left), Math.max(0, termWidth - 1 - marginRight));

		// Available space after margins
		const availWidth = Math.max(1, termWidth - marginLeft - marginRight);
		const availHeight = Math.max(1, termHeight - marginTop - marginBottom);

		// === Resolve width ===
		let width = parseSizeValue(opt.width, termWidth) ?? Math.min(80, availWidth);
		// Apply minWidth
		if (opt.minWidth !== undefined && Number.isFinite(opt.minWidth)) {
			width = Math.max(width, opt.minWidth);
		}
		// Clamp to available space
		width = Math.max(1, Math.min(width, availWidth));

		// === Resolve maxHeight ===
		const parsedMaxHeight = parseSizeValue(opt.maxHeight, termHeight);
		let maxHeight = opt.maxHeight !== undefined && parsedMaxHeight === undefined ? availHeight : parsedMaxHeight;
		// Clamp to available space
		if (maxHeight !== undefined) {
			maxHeight = Math.max(1, Math.min(maxHeight, availHeight));
		}

		// Effective overlay height (may be clamped by maxHeight)
		const effectiveHeight = maxHeight !== undefined ? Math.min(overlayHeight, maxHeight) : overlayHeight;

		// === Resolve position ===
		let row: number;
		let col: number;

		if (opt.row !== undefined) {
			if (typeof opt.row === "string") {
				// Percentage: 0% = top, 100% = bottom (overlay stays within bounds)
				const match = opt.row.match(/^(\d+(?:\.\d+)?)%$/);
				if (match) {
					const maxRow = Math.max(0, availHeight - effectiveHeight);
					const percent = parseFloat(match[1]) / 100;
					row = Number.isFinite(percent)
						? marginTop + Math.floor(maxRow * percent)
						: this.#resolveAnchorRow(opt.anchor ?? "center", effectiveHeight, availHeight, marginTop);
				} else {
					// Invalid format, fall back to center
					row = this.#resolveAnchorRow("center", effectiveHeight, availHeight, marginTop);
				}
			} else if (Number.isFinite(opt.row)) {
				// Absolute row position
				row = opt.row;
			} else {
				row = this.#resolveAnchorRow(opt.anchor ?? "center", effectiveHeight, availHeight, marginTop);
			}
		} else {
			// Anchor-based (default: center)
			const anchor = opt.anchor ?? "center";
			row = this.#resolveAnchorRow(anchor, effectiveHeight, availHeight, marginTop);
		}

		if (opt.col !== undefined) {
			if (typeof opt.col === "string") {
				// Percentage: 0% = left, 100% = right (overlay stays within bounds)
				const match = opt.col.match(/^(\d+(?:\.\d+)?)%$/);
				if (match) {
					const maxCol = Math.max(0, availWidth - width);
					const percent = parseFloat(match[1]) / 100;
					col = Number.isFinite(percent)
						? marginLeft + Math.floor(maxCol * percent)
						: this.#resolveAnchorCol(opt.anchor ?? "center", width, availWidth, marginLeft);
				} else {
					// Invalid format, fall back to center
					col = this.#resolveAnchorCol("center", width, availWidth, marginLeft);
				}
			} else if (Number.isFinite(opt.col)) {
				// Absolute column position
				col = opt.col;
			} else {
				col = this.#resolveAnchorCol(opt.anchor ?? "center", width, availWidth, marginLeft);
			}
		} else {
			// Anchor-based (default: center)
			const anchor = opt.anchor ?? "center";
			col = this.#resolveAnchorCol(anchor, width, availWidth, marginLeft);
		}

		// Apply offsets
		row += finiteNumber(opt.offsetY, 0);
		col += finiteNumber(opt.offsetX, 0);

		// Clamp to terminal bounds (respecting margins)
		row = Math.max(marginTop, Math.min(row, termHeight - marginBottom - effectiveHeight));
		col = Math.max(marginLeft, Math.min(col, termWidth - marginRight - width));

		return { width, row, col, maxHeight };
	}

	#resolveAnchorRow(anchor: OverlayAnchor, height: number, availHeight: number, marginTop: number): number {
		switch (anchor) {
			case "top-left":
			case "top-center":
			case "top-right":
				return marginTop;
			case "bottom-left":
			case "bottom-center":
			case "bottom-right":
				return marginTop + availHeight - height;
			case "left-center":
			case "center":
			case "right-center":
				return marginTop + Math.floor((availHeight - height) / 2);
		}
	}

	#resolveAnchorCol(anchor: OverlayAnchor, width: number, availWidth: number, marginLeft: number): number {
		switch (anchor) {
			case "top-left":
			case "left-center":
			case "bottom-left":
				return marginLeft;
			case "top-right":
			case "right-center":
			case "bottom-right":
				return marginLeft + availWidth - width;
			case "top-center":
			case "center":
			case "bottom-center":
				return marginLeft + Math.floor((availWidth - width) / 2);
		}
	}

	/** Composite all overlays into content lines (in stack order, later = on top). */
	#compositeOverlays(
		lines: string[],
		termWidth: number,
		termHeight: number,
		placementOwners?: Map<string, KittyPlacementOwner>,
	): string[] {
		if (this.overlayStack.length === 0) return lines;
		const result = [...lines];
		for (const entry of this.overlayStack) entry.mouseBounds = undefined;

		// Pre-render all visible overlays and calculate positions
		const rendered: { overlayLines: string[]; row: number; col: number; w: number }[] = [];
		let minLinesNeeded = result.length;

		for (const entry of this.overlayStack) {
			// Skip invisible overlays (hidden or visible() returns false)
			if (!this.#isOverlayVisible(entry, termWidth, termHeight)) continue;

			const { component, options } = entry;

			// Get layout with height=0 first to determine width and maxHeight
			// (width and maxHeight don't depend on overlay height)
			const { width, maxHeight } = this.#resolveOverlayLayout(options, 0, termWidth, termHeight);

			// Render component at calculated width
			let overlayLines = safeRenderComponent(component, width, "overlay");

			// Apply maxHeight if specified
			if (maxHeight !== undefined && overlayLines.length > maxHeight) {
				overlayLines = overlayLines.slice(0, maxHeight);
			}

			// Get final row/col with actual overlay height
			const { row, col } = this.#resolveOverlayLayout(options, overlayLines.length, termWidth, termHeight);

			rendered.push({ overlayLines, row, col, w: width });
			entry.mouseBounds = { row, col, width, height: overlayLines.length, termWidth, termHeight };
			minLinesNeeded = Math.max(minLinesNeeded, row + overlayLines.length);
		}

		// Ensure result is tall enough for overlay placement.
		// NOTE: Do not pad to maxLinesRendered.
		// maxLinesRendered tracks the terminal "working area" (max lines ever rendered) and can be much larger
		// than the current content. Padding to it can cause the renderer to output hundreds/thousands of blank
		// lines, effectively scrolling the terminal when an overlay is shown.
		const workingHeight = Math.max(result.length, minLinesNeeded);
		if (!Number.isFinite(workingHeight)) {
			throw new Error("Overlay layout produced a non-finite working height");
		}

		// Extend result with empty lines if content is too short for overlay placement
		while (result.length < workingHeight) {
			result.push("");
		}

		const viewportStart = Math.max(0, workingHeight - termHeight);

		// Track which lines were modified for final verification
		const modifiedLines = new Set<number>();

		// Composite each overlay
		for (const { overlayLines, row, col, w } of rendered) {
			for (let i = 0; i < overlayLines.length; i++) {
				const idx = viewportStart + row + i;
				if (idx >= 0 && idx < result.length) {
					// Defensive: truncate overlay line to declared width before compositing
					// (components should already respect width, but this ensures it)
					const truncatedOverlayLine =
						visibleWidth(overlayLines[i]) > w ? sliceByColumn(overlayLines[i], 0, w, true) : overlayLines[i];
					if (placementOwners !== undefined) {
						for (const placement of extractKittyPlacementReferences(truncatedOverlayLine)) {
							placementOwners.set(this.#kittyPlacementKey(placement), "overlay");
						}
					}
					result[idx] = this.#compositeLineAt(result[idx], truncatedOverlayLine, col, w, termWidth);
					modifiedLines.add(idx);
				}
			}
		}

		// Final verification: ensure no composited line exceeds terminal width
		// This is a belt-and-suspenders safeguard - compositeLineAt should already
		// guarantee this, but we verify here to prevent crashes from any edge cases
		// Only check lines that were actually modified (optimization)
		for (const idx of modifiedLines) {
			const lineWidth = visibleWidth(result[idx]);
			if (lineWidth > termWidth) {
				result[idx] = sliceByColumn(result[idx], 0, termWidth, true);
			}
		}

		return result;
	}

	/** Splice overlay content into a base line at a specific column. Single-pass optimized. */
	#compositeLineAt(
		baseLine: string,
		overlayLine: string,
		startCol: number,
		overlayWidth: number,
		totalWidth: number,
	): string {
		if (TERMINAL.isImageLine(baseLine)) return baseLine;

		// Single pass through baseLine extracts both before and after segments
		const afterStart = startCol + overlayWidth;
		const base = extractSegments(baseLine, startCol, afterStart, totalWidth - afterStart, true);

		// Extract overlay with width tracking (strict=true to exclude wide chars at boundary)
		const overlay = sliceWithWidth(overlayLine, 0, overlayWidth, true);

		// Pad segments to target widths
		const beforePad = Math.max(0, startCol - base.beforeWidth);
		const overlayPad = Math.max(0, overlayWidth - overlay.width);
		const actualBeforeWidth = Math.max(startCol, base.beforeWidth);
		const actualOverlayWidth = Math.max(overlayWidth, overlay.width);
		const afterTarget = Math.max(0, totalWidth - actualBeforeWidth - actualOverlayWidth);
		const afterPad = Math.max(0, afterTarget - base.afterWidth);

		// Compose result
		const r = SEGMENT_RESET;
		const result =
			base.before +
			" ".repeat(beforePad) +
			r +
			overlay.text +
			" ".repeat(overlayPad) +
			r +
			base.after +
			" ".repeat(afterPad);

		// CRITICAL: Always verify and truncate to terminal width.
		// This is the final safeguard against width overflow which would crash the TUI.
		// Width tracking can drift from actual visible width due to:
		// - Complex ANSI/OSC sequences (hyperlinks, colors)
		// - Wide characters at segment boundaries
		// - Edge cases in segment extraction
		const resultWidth = visibleWidth(result);
		if (resultWidth <= totalWidth) {
			return result;
		}
		// Truncate with strict=true to ensure we don't exceed totalWidth
		return sliceByColumn(result, 0, totalWidth, true);
	}

	/**
	 * Find and extract cursor position from rendered lines.
	 * Searches for CURSOR_MARKER, calculates its position, and strips it from the output.
	 * Only scans the bottom terminal height lines (visible viewport).
	 * @param lines - Rendered lines to search
	 * @param height - Terminal height (visible viewport size)
	 * @returns Cursor position { row, col } or null if no marker found
	 */
	#extractCursorPosition(lines: string[], height: number): { row: number; col: number } | null {
		// Only scan the bottom `height` lines (visible viewport)
		const viewportTop = Math.max(0, lines.length - height);
		for (let row = lines.length - 1; row >= viewportTop; row--) {
			const line = lines[row];
			const markerIndex = line.indexOf(CURSOR_MARKER);
			if (markerIndex !== -1) {
				// Calculate visual column (width of text before marker)
				const beforeMarker = line.slice(0, markerIndex);
				const col = Math.max(0, Math.min(Math.max(0, this.terminal.columns - 1), visibleWidth(beforeMarker)));

				// Strip marker from the line
				lines[row] = line.slice(0, markerIndex) + line.slice(markerIndex + CURSOR_MARKER.length);

				return { row, col };
			}
		}
		return null;
	}

	/**
	 * Append the per-line terminator ({@link LINE_TERMINATOR}) to every
	 * non-image line and normalize for terminal rendering. Mutates the input
	 * array in place so downstream diffing/storage sees exactly the bytes
	 * written to the terminal — without this, the diff cache disagrees with
	 * emitted output and OSC 8 hyperlink state can leak across lines.
	 */
	#normalizeLineForRender(line: string, hasEsc: boolean): LineNormalizationCacheEntry {
		if (!hasEsc && isPrintableAscii(line)) {
			const entry: LineNormalizationCacheEntry = {
				normalized: line,
				terminated: line + SEGMENT_RESET,
				width: line.length,
				ascii: true,
			};
			this.#lineNormalizationCache.set(line, entry);
			return entry;
		}
		const normalized = normalizeTerminalOutput(line);
		const terminated = normalized + (hasEsc && normalized.includes("\x1b]8;") ? LINE_TERMINATOR : SEGMENT_RESET);
		const ascii = !hasEsc && isPrintableAscii(normalized);
		const entry: LineNormalizationCacheEntry = {
			normalized,
			terminated,
			width: ascii ? normalized.length : undefined,
			...(ascii ? { ascii: true } : {}),
		};
		this.#lineNormalizationCache.set(line, entry);
		return entry;
	}

	#trimLineCachesForRender(lineCount: number): void {
		const limit = Math.max(MIN_LINE_CACHE_ENTRIES, lineCount * 2);
		this.#lineNormalizationCacheLimit = limit;
		this.#lineTruncationCacheLimit = limit;
		this.#lineNormalizationCache.trimTo(limit);
		this.#lineTruncationCache.trimTo(limit);
		this.#lineEmitWidthCache.trimTo(limit * 2);
	}

	getLineRenderCacheStats(): {
		normalizationSize: number;
		truncationSize: number;
		normalizationLimit: number;
		truncationLimit: number;
		retainedBytes: number;
		byteLimit: number;
	} {
		return {
			normalizationSize: this.#lineNormalizationCache.size,
			truncationSize: this.#lineTruncationCache.size,
			normalizationLimit: this.#lineNormalizationCacheLimit,
			truncationLimit: this.#lineTruncationCacheLimit,
			retainedBytes:
				this.#lineNormalizationCache.calculatedSize +
				this.#lineTruncationCache.calculatedSize +
				this.#lineEmitWidthCache.calculatedSize,
			byteLimit:
				this.#lineNormalizationCache.maxSize + this.#lineTruncationCache.maxSize + this.#lineEmitWidthCache.maxSize,
		};
	}

	#normalizeLinesForEmit(lines: string[], width: number, start = 0): string[] {
		const minLimit = Math.max(MIN_LINE_CACHE_ENTRIES, lines.length * 2);
		this.#lineNormalizationCache.ensureMinEntryLimit(minLimit);
		this.#lineTruncationCache.ensureMinEntryLimit(minLimit);
		this.#lineEmitWidthCache.ensureMinEntryLimit(minLimit * 2);
		const widthCheckIndexes: number[] = [];
		let unmeasured: Set<LineNormalizationCacheEntry> | undefined;
		const pendingEntries: LineNormalizationCacheEntry[] = [];
		for (let i = start; i < lines.length; i++) {
			const line = lines[i];
			if (line.length === 0) {
				lines[i] = SEGMENT_RESET;
				this.#lineEmitWidthCache.ensure(SEGMENT_RESET, 0);
				continue;
			}
			let entry = this.#lineNormalizationCache.get(line);
			if (entry === undefined) {
				const hasEsc = line.indexOf("\x1b") !== -1;
				if (hasEsc && TERMINAL.isImageLine(line)) continue;
				entry = this.#normalizeLineForRender(line, hasEsc);
			}
			if (entry.width !== undefined && entry.width <= width) {
				this.#lineEmitWidthCache.ensure(entry.terminated, entry.width);
				lines[i] = entry.terminated;
				continue;
			}
			if (entry.ascii) {
				const key = `${width}\0${entry.normalized}`;
				const cached = this.#lineTruncationCache.get(key);
				if (cached !== undefined) {
					const clampedWidth = Math.max(0, width);
					if (this.#lineEmitWidthCache.get(cached) === undefined) {
						this.#lineEmitWidthCache.set(cached, clampedWidth);
					}
					lines[i] = cached;
					continue;
				}
				const clampedWidth = Math.max(0, width);
				const terminated = entry.normalized.slice(0, clampedWidth) + SEGMENT_RESET;
				this.#lineTruncationCache.set(key, terminated);
				this.#lineEmitWidthCache.set(terminated, clampedWidth);
				lines[i] = terminated;
				continue;
			}
			widthCheckIndexes.push(i);
			pendingEntries.push(entry);
			if (entry.width === undefined) {
				unmeasured ??= new Set();
				unmeasured.add(entry);
			}
		}

		if (pendingEntries.length === 0) return lines;
		// Duplicate rows share one cache entry and therefore one batch slot.
		if (unmeasured) {
			const widths = visibleWidths(Array.from(unmeasured, entry => entry.normalized));
			let measuredIndex = 0;
			for (const entry of unmeasured) entry.width = widths[measuredIndex++] ?? 0;
		}
		const truncateIndexes: number[] = [];
		const truncateLines: string[] = [];
		for (let i = 0; i < widthCheckIndexes.length; i++) {
			const lineIndex = widthCheckIndexes[i];
			const entry = pendingEntries[i];
			const { normalized } = entry;
			const measuredWidth = entry.width ?? 0;
			if (measuredWidth <= width) {
				this.#lineEmitWidthCache.ensure(entry.terminated, measuredWidth);
				lines[lineIndex] = entry.terminated;
				continue;
			}

			const key = `${width}\0${normalized}`;
			const cached = this.#lineTruncationCache.get(key);
			if (cached !== undefined) {
				if (this.#lineEmitWidthCache.get(cached) === undefined) {
					this.#lineEmitWidthCache.set(cached, visibleWidth(cached));
				}
				lines[lineIndex] = cached;
				continue;
			}
			truncateIndexes.push(lineIndex);
			truncateLines.push(normalized);
		}

		if (truncateLines.length === 0) return lines;
		const truncated = truncateLinesToWidth(truncateLines, width, Ellipsis.Omit);
		const truncatedWidths = emittedLineWidths(truncated);
		for (let i = 0; i < truncateIndexes.length; i++) {
			const lineIndex = truncateIndexes[i];
			const normalized = truncateLines[i];
			const truncatedLine = truncated[i] ?? "";
			const terminated = truncatedLine + (truncatedLine.includes("\x1b]8;") ? LINE_TERMINATOR : SEGMENT_RESET);
			this.#lineTruncationCache.set(`${width}\0${normalized}`, terminated);
			this.#lineEmitWidthCache.set(terminated, truncatedWidths[i] ?? 0);
			lines[lineIndex] = terminated;
		}

		return lines;
	}

	#applyLineResetsAndTruncate(lines: string[], width: number): string[] {
		this.#normalizeLinesForEmit(lines, width);
		this.#trimLineCachesForRender(lines.length);
		return lines;
	}

	// Only strip unstyled spaces. EL does not preserve attributes such as
	// reverse video on selected text, or the background of a tool card. A
	// trailing reset is common: a card paints its fill and resets the
	// background before the outer box pads its last cell with a plain space.
	// Track the active space-visible attributes instead of rejecting any
	// styled row, or that plain pad survives and wraps into a blank row when
	// the pane narrows by one column.
	#unpaddedRow(line: string): string {
		let visibleEnd = line.length;
		const isStringControl = (code: number) =>
			code === 0x5d || code === 0x5f || code === 0x50 || code === 0x5e || code === 0x58;
		while (visibleEnd > 0) {
			const last = line.charCodeAt(visibleEnd - 1);
			if (last === 0x1b) {
				visibleEnd -= 1;
				continue;
			}
			if (last === 0x07) {
				const start = line.lastIndexOf("\x1b", visibleEnd - 2);
				if (start < 0 || !isStringControl(line.charCodeAt(start + 1))) break;
				visibleEnd = start;
				continue;
			}
			if (last === 0x5c && visibleEnd >= 2 && line.charCodeAt(visibleEnd - 2) === 0x1b) {
				const start = line.lastIndexOf("\x1b", visibleEnd - 3);
				if (start >= 0 && isStringControl(line.charCodeAt(start + 1))) {
					visibleEnd = start;
				} else {
					visibleEnd -= 2;
				}
				continue;
			}
			if (last >= 0x40 && last <= 0x7e) {
				const start = line.lastIndexOf("\x1b[", visibleEnd - 2);
				if (start >= 0) {
					let valid = true;
					for (let index = start + 2; index < visibleEnd - 1; index++) {
						const code = line.charCodeAt(index);
						if (code < 0x20 || code > 0x3f) {
							valid = false;
							break;
						}
					}
					if (valid) {
						visibleEnd = start;
						continue;
					}
				}
			}
			if (visibleEnd >= 2 && line.charCodeAt(visibleEnd - 2) === 0x1b) {
				visibleEnd -= 2;
				continue;
			}
			break;
		}
		if (visibleEnd === 0 || line.charCodeAt(visibleEnd - 1) !== 0x20) return line;
		const trailingSpaces: number[] = [];
		let styledSpaces = 0;
		let background = false;
		let inverse = false;
		let underline = false;
		let overline = false;
		let strike = false;
		let blink = false;
		let link = false;
		let unknown = false;
		const spaceStyled = () => background || inverse || underline || overline || strike || blink || link || unknown;
		let paramStart = 0;
		let paramEnd = 0;
		let paramCursor = 0;
		let paramEmptyConsumed = false;
		const readParam = (): number | undefined => {
			if (paramStart === paramEnd) {
				if (paramEmptyConsumed) return undefined;
				paramEmptyConsumed = true;
				return 0;
			}
			if (paramCursor > paramEnd) return undefined;
			const start = paramCursor;
			let end = start;
			while (end < paramEnd && line.charCodeAt(end) !== 0x3b) end++;
			paramCursor = end < paramEnd ? end + 1 : paramEnd + 1;
			if (start === end) return 0;
			let value = 0;
			for (let index = start; index < end; index++) {
				const digit = line.charCodeAt(index) - 0x30;
				if (digit < 0 || digit > 9) return Number(line.slice(start, end));
				value = value * 10 + digit;
			}
			return value;
		};
		let pendingParam: number | undefined;
		let hasPendingParam = false;
		const takeParam = (): number | undefined => {
			if (hasPendingParam) {
				hasPendingParam = false;
				return pendingParam;
			}
			return readParam();
		};
		for (let index = 0; index < line.length; ) {
			if (line.charCodeAt(index) === 0x1b) {
				let end = index + 1;
				let csi = false;
				if (end < line.length) {
					const next = line.charCodeAt(end);
					if (next === 0x5b) {
						let scan = end + 1;
						while (scan < line.length) {
							const code = line.charCodeAt(scan);
							if (code < 0x30 || code > 0x3f) break;
							scan++;
						}
						while (scan < line.length) {
							const code = line.charCodeAt(scan);
							if (code < 0x20 || code > 0x2f) break;
							scan++;
						}
						if (scan < line.length) {
							const final = line.charCodeAt(scan);
							if (final >= 0x40 && final <= 0x7e) {
								end = scan + 1;
								csi = true;
							}
						}
						if (!csi) end = index + 2;
					} else if (isStringControl(next)) {
						let scan = end + 1;
						let terminated = false;
						while (scan < line.length) {
							const code = line.charCodeAt(scan);
							if (code === 0x07) {
								end = scan + 1;
								terminated = true;
								break;
							}
							if (code === 0x1b && scan + 1 < line.length && line.charCodeAt(scan + 1) === 0x5c) {
								end = scan + 2;
								terminated = true;
								break;
							}
							scan++;
						}
						if (!terminated) end = index + 2;
					} else {
						end = index + 2;
					}
				}
				if (csi && line.charCodeAt(end - 1) === 0x6d) {
					paramStart = index + 2;
					paramEnd = end - 1;
					paramCursor = paramStart;
					paramEmptyConsumed = false;
					pendingParam = undefined;
					hasPendingParam = false;
					for (;;) {
						const code = takeParam();
						if (code === undefined) break;
						if (!Number.isFinite(code)) {
							unknown = true;
							continue;
						}
						if (code === 0) {
							background = false;
							inverse = false;
							underline = false;
							overline = false;
							strike = false;
							blink = false;
							unknown = false;
						} else if (code === 4 || code === 21) underline = true;
						else if (code === 24) underline = false;
						else if (code === 5 || code === 6) blink = true;
						else if (code === 25) blink = false;
						else if (code === 7) inverse = true;
						else if (code === 27) inverse = false;
						else if (code === 9) strike = true;
						else if (code === 29) strike = false;
						else if (code === 49) background = false;
						else if (code === 53) overline = true;
						else if (code === 55) overline = false;
						else if (code === 48) {
							background = true;
							const selector = takeParam();
							if (selector === 5) takeParam();
							else if (selector === 2) {
								takeParam();
								takeParam();
								takeParam();
							} else if (selector !== undefined) {
								pendingParam = selector;
								hasPendingParam = true;
							}
						} else if (code === 38 || code === 58) {
							const selector = takeParam();
							if (selector === 5) takeParam();
							else if (selector === 2) {
								takeParam();
								takeParam();
								takeParam();
							} else if (selector !== undefined) {
								pendingParam = selector;
								hasPendingParam = true;
							}
						} else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
							// Foreground color does not make a space cell visually distinct.
						} else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) background = true;
						else if (
							code === 1 ||
							code === 2 ||
							code === 3 ||
							code === 22 ||
							code === 23 ||
							code === 39 ||
							code === 59
						) {
							// Weight, italic, foreground, and underline-color transitions do
							// not make a space cell visually distinct.
						} else unknown = true;
					}
				} else if (
					end - index >= 4 &&
					line.charCodeAt(index + 1) === 0x5d &&
					line.charCodeAt(index + 2) === 0x38 &&
					line.charCodeAt(index + 3) === 0x3b
				) {
					const rest = line.slice(index + 4, end).replace(/(?:\x07|\x1b\\)$/, "");
					const separator = rest.indexOf(";");
					link = separator >= 0 && rest.slice(separator + 1).length > 0;
				}
				index = end;
				continue;
			}
			const chunkStart = index;
			while (index < line.length && line.charCodeAt(index) !== 0x1b) index++;
			for (let pos = chunkStart; pos < index; pos++) {
				if (line.charCodeAt(pos) === 0x20) {
					trailingSpaces.push(pos);
					if (spaceStyled()) styledSpaces = trailingSpaces.length;
				} else {
					trailingSpaces.length = 0;
					styledSpaces = 0;
				}
			}
		}
		if (styledSpaces === trailingSpaces.length) return line;
		let result = "";
		let last = 0;
		for (let index = styledSpaces; index < trailingSpaces.length; index++) {
			const spaceIndex = trailingSpaces[index]!;
			result += line.slice(last, spaceIndex);
			last = spaceIndex + 1;
		}
		return result + line.slice(last);
	}

	#padLineToWidth(line: string, width: number, measuredWidth?: number): string {
		if (TERMINAL.isImageLine(line)) return line;
		if (this.#viewportAnchorComponent && this.#viewportOutputSource && this.#bottomPinnedComponent) {
			// Literal right padding is rewrapped as content when a pane narrows.
			const row = this.#unpaddedRow(line);
			// Clear the old row including its soft-wrap flag before overwriting
			// it. An erase *after* the text leaves the previous wrap attached,
			// pulling a history row onto the screen on the next width increase.
			return `\x1b[2K${row}`;
		}
		const lineWidth = measuredWidth ?? this.#visibleWidthForDifferentialGuard(line);
		return lineWidth >= width ? line : line + " ".repeat(width - lineWidth);
	}

	#kittyPlacementKey(reference: KittyPlacementReference): string {
		return `${reference.imageId}:${reference.placementId}`;
	}

	#kittyPlacementSpansForLines(
		lines: string[],
		owners: ReadonlyMap<string, KittyPlacementOwner>,
	): KittyPlacementSpan[] {
		// encodeKittyPlacement is only reachable from renderImage's kitty branch, so a
		// line rendered under any other protocol cannot carry a placement and the scan
		// can only return empty. See the commit message for the consumers this covers.
		if (TERMINAL.imageProtocol !== ImageProtocol.Kitty) return [];
		const placements: KittyPlacementSpan[] = [];
		TUI.#renderCounters.kittyPlacementScanRows += lines.length;
		for (let row = 0; row < lines.length; row++) {
			for (const placement of extractKittyPlacementRecords(lines[row])) {
				placements.push({
					...placement,
					row,
					owner: owners.get(this.#kittyPlacementKey(placement)) ?? "transcript",
				});
			}
		}
		return placements;
	}

	#kittyPlacementIntersectsRegion(placement: KittyPlacementSpan, region: KittyPlacementRegion): boolean {
		return placement.row < region.bottom && placement.row + placement.rows > region.top;
	}

	#kittyPlacementDeletePlan(
		previous: KittyPlacementSpan[],
		next: KittyPlacementSpan[],
		overwrittenRegions: KittyPlacementRegion[],
		deleteAll = false,
		overwrittenOwners: KittyPlacementOwner[] = [],
		preservedKeys?: ReadonlySet<string>,
		retainedPlacements?: ReadonlyMap<string, KittyPlacementSpan>,
	): KittyPlacementDeletePlan {
		const deletedKeys = new Set<string>();
		const resultRetained = new Map<string, KittyPlacementSpan>();
		if (TERMINAL.imageProtocol !== ImageProtocol.Kitty)
			return { deletedKeys, retainedPlacements: resultRetained, output: "" };
		const nextByKey = new Map(next.map(placement => [this.#kittyPlacementKey(placement), placement]));
		let output = "";
		for (const placement of previous) {
			const key = this.#kittyPlacementKey(placement);
			if (deletedKeys.has(key)) continue;
			const candidate = nextByKey.get(key);
			const changed =
				candidate === undefined || candidate.row !== placement.row || candidate.rows !== placement.rows;
			if (!changed && preservedKeys?.has(key)) continue;
			const overwritten =
				deleteAll ||
				overwrittenOwners.includes(placement.owner) ||
				overwrittenRegions.some(region => this.#kittyPlacementIntersectsRegion(placement, region));
			if (!changed && !overwritten) continue;
			deletedKeys.add(key);
			const retained = retainedPlacements?.get(key);
			if (retained !== undefined) resultRetained.set(key, retained);
			output += encodeKittyPlacementDelete(placement);
		}
		return { deletedKeys, retainedPlacements: resultRetained, output };
	}

	#kittyCommittedPlacementsAfterPaint(
		previous: KittyPlacementSpan[],
		next: KittyPlacementSpan[],
		deletePlan: KittyPlacementDeletePlan,
		emittedRegions: KittyPlacementRegion[],
		paintManual = false,
	): KittyPlacementSpan[] {
		const committed = new Map<string, KittyPlacementSpan>();
		for (const placement of previous) {
			const key = this.#kittyPlacementKey(placement);
			if (!deletePlan.deletedKeys.has(key)) {
				committed.set(key, placement);
				continue;
			}
			const retained = deletePlan.retainedPlacements.get(key);
			if (retained !== undefined) committed.set(key, retained);
		}
		for (const placement of next) {
			if (!emittedRegions.some(region => placement.row >= region.top && placement.row < region.bottom)) continue;
			committed.set(
				this.#kittyPlacementKey(placement),
				paintManual ? { ...placement, manualPainted: true } : placement,
			);
		}
		return [...committed.values()];
	}

	#kittyViewportTopIncludingPlacementAnchors(viewportTop: number, placements: KittyPlacementSpan[]): number {
		let resolvedTop = viewportTop;
		let changed: boolean;
		do {
			const priorTop = resolvedTop;
			for (const placement of placements) {
				if (placement.row < resolvedTop && placement.row + placement.rows > resolvedTop) {
					resolvedTop = placement.row;
				}
			}
			changed = resolvedTop !== priorTop;
		} while (changed);
		return resolvedTop;
	}

	#pinnedChildLines(component: Component, renderedChildren: Map<Component, string[]>): string[] {
		const lines = renderedChildren.get(component);
		if (lines === undefined) throw new Error("Missing rendered direct child for pinned suffix");
		return lines;
	}

	#constrainedPinnedChildLines(lines: string[], remaining: number): string[] {
		let cursorLine = -1;
		for (let index = 0; index < lines.length; index++) {
			if (lines[index].includes(CURSOR_MARKER)) {
				cursorLine = index;
				break;
			}
		}
		if (cursorLine < 0) return lines.slice(-remaining);
		const start = Math.max(0, Math.min(cursorLine, lines.length - remaining));
		return lines.slice(start, start + remaining);
	}

	#componentContains(root: Component, target: Component | null): boolean {
		if (target === null) return false;
		if (root === target) return true;
		return root instanceof Container && root.children.some(child => this.#componentContains(child, target));
	}

	#constrainPinnedSuffix(
		lines: string[],
		height: number,
		renderedChildren: Map<Component, string[]>,
		maxSuffixRows = height,
	): string[] {
		const component = this.#bottomPinnedComponent;
		if (component === null || height <= 0 || maxSuffixRows <= 0) return lines;
		const pinnedStart = this.children.indexOf(component);
		if (pinnedStart < 0) return lines;

		let suffixRowCount = 0;
		for (let index = pinnedStart; index < this.children.length; index++) {
			suffixRowCount += this.#pinnedChildLines(this.children[index], renderedChildren).length;
		}
		if (suffixRowCount <= maxSuffixRows) return lines;

		renderMetrics.recordStructuralCounter("pinnedSuffixOverflowFrames");
		let focusedChild: Component | null = null;
		for (let index = pinnedStart; index < this.children.length; index++) {
			const child = this.children[index];
			if (this.#componentContains(child, this.#focusedComponent)) {
				focusedChild = child;
				break;
			}
		}
		const selectedRowCounts = new Map<Component, number>();
		let remaining = maxSuffixRows;
		const allocate = (child: Component, maximumRows?: number): void => {
			if (remaining === 0) return;
			const rows = this.#pinnedChildLines(child, renderedChildren);
			const alreadySelected = selectedRowCounts.get(child) ?? 0;
			const count = Math.min(rows.length - alreadySelected, maximumRows ?? rows.length, remaining);
			if (count === 0) return;
			selectedRowCounts.set(child, alreadySelected + count);
			remaining -= count;
		};

		// Reserve the focused cursor row before the status boundary, then let later
		// decorative children compete in reverse order. A deferred allocation lets the
		// focused child retain adjacent rows only after those priorities are satisfied.
		if (focusedChild !== null) allocate(focusedChild, 1);
		if (component !== focusedChild) allocate(component);
		for (let index = this.children.length - 1; index >= pinnedStart; index--) {
			const child = this.children[index];
			if (child !== focusedChild && child !== component) allocate(child);
		}
		if (focusedChild !== null) allocate(focusedChild);

		const transcriptEnd = lines.length - suffixRowCount;
		lines.length = transcriptEnd;
		let selectedRows = 0;
		for (let index = pinnedStart; index < this.children.length; index++) {
			const child = this.children[index];
			const count = selectedRowCounts.get(child);
			if (count === undefined) continue;
			const constrained = this.#constrainedPinnedChildLines(this.#pinnedChildLines(child, renderedChildren), count);
			selectedRows += constrained.length;
			for (const row of constrained) lines.push(row);
		}
		renderMetrics.recordStructuralCounter("pinnedSuffixSelectedRows", selectedRows);
		return lines;
	}

	#padBeforeBottomPinnedComponent(
		lines: string[],
		minimumLineCount: number,
		pinnedLineCount: number,
	): { lines: string[]; insertionRow: number; insertedBlankRows: number } {
		if (pinnedLineCount <= 0 || lines.length >= minimumLineCount) {
			return { lines, insertionRow: lines.length, insertedBlankRows: 0 };
		}

		const insertedBlankRows = minimumLineCount - lines.length;
		const insertionRow = Math.max(0, lines.length - pinnedLineCount);
		const padded = [...lines];
		padded.splice(insertionRow, 0, ...Array.from({ length: insertedBlankRows }, () => ""));
		return { lines: padded, insertionRow, insertedBlankRows };
	}
	#manualTranscriptCapacity(height: number, suffixLineCount = this.#manualSuffixLineCount): number {
		const noticeRows = this.#manualOutputNotice && height > suffixLineCount ? 1 : 0;
		return Math.max(0, height - suffixLineCount - noticeRows);
	}

	#mayClipOnResize(): boolean {
		return this.terminal.resizeReflow === undefined || this.terminal.resizeReflow === "clip";
	}

	#needsCursorPage(): boolean {
		return this.terminal.resizeReflow === undefined && !!this.#viewportOutputSource && !!this.#bottomPinnedComponent;
	}

	#encodeCursorPage(lines: string[], width: number, manualCells?: number): string {
		let page = "";
		let erasePadding = "";
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i];
			const cells = this.#visibleWidthForDifferentialGuard(line);
			const last = i === lines.length - 1;
			// Preserve the logical page's end modulo the current width. If we
			// shorten its final fragment, widening can pull one extra archived
			// row back into the viewport, where the next paint overwrites it.
			const target = !last ? width : manualCells === undefined ? cells : 1 + ((manualCells - 1) % width);
			page += line + " ".repeat(Math.max(0, target - cells));
			if (last && Math.max(target, cells) < width) page += "\x1b[K";
			if (manualCells === undefined && !last && cells < width) {
				// Leave null cells, not selectable padding, without breaking the wrap.
				erasePadding += `\x1b[${i + 1};${cells + 1}H\x1b[${width - cells}X`;
			}
		}
		return erasePadding ? `${page}${erasePadding}\x1b[${lines.length};1H` : page;
	}

	// Reflow precedes the resize callback. Keep the part of the last row
	// already displaced, as the new wrapping may split a single logical row.
	#displacedViewportRows(
		oldWidth: number,
		width: number,
		oldHeight: number,
		height: number,
		oldCursor: number,
		oldLines?: string[],
		oldViewportTop?: number,
	): { row: number; prefix?: string; trailingRows?: number; pulledRows?: number } {
		const lines = oldLines ?? this.#latestRenderedLines;
		const top = oldViewportTop ?? this.#viewportTopRow;
		const physical: { row: number; column: number }[] = [];
		// Above the border the host grows below the cursor, so the added
		// rows do not absorb reflow. Only a bottom cursor can pull history.
		const bottom = oldCursor === top + oldHeight - 1;
		const capacity = this.#handoffHeight || !bottom ? Math.min(oldHeight, height) : height;
		// When the old page was entirely pinned, the only visible body may
		// be a fragment pulled from history. Include those candidate rows
		// in the same physical wrap calculation rather than archiving them again.
		const start =
			capacity > oldHeight &&
			top === this.#manualTranscriptLineCount &&
			!this.#archivedMasks.length &&
			!this.#liveOverlapEnd &&
			!this.#partialLaneRow
				? Math.max(this.#latestBodyStart + this.#leadingToolRows, top - (capacity - oldHeight))
				: top;
		// The whole old viewport can wrap, including the border below an IME cursor.
		const end = Math.min(lines.length, top + oldHeight);
		let lowerRowsWrapped = false;
		for (let row = start; row < end; row++) {
			const rowStart = physical.length;
			physical.push({ row, column: 0 });
			// The pinned bottom row was cleared for the foreground command.
			if (this.#handoffHeight && row === top + this.#handoffHeight - 1) continue;
			if (row < this.#liveOverlapEnd || TERMINAL.isImageLine(lines[row])) continue;
			// A previous split may have already admitted the start of this row.
			// Only the suffix actually painted can wrap on the next split.
			const line = lines[row];
			const visible = this.#uncommittedRow(line, row - this.#leadingToolRows, oldWidth);
			const cells = Bun.stringWidth(this.#unpaddedRow(line));
			let column = visible === line ? 0 : Bun.stringWidth(line) - Bun.stringWidth(visible);
			// A double-width glyph at the right edge starts on the next row.
			while (column + width < cells) {
				const part = sliceWithWidth(line, column, width, true);
				if (!part.width) break;
				column += part.width;
				physical.push({ row, column });
			}
			if (row > oldCursor && physical.length > rowStart + 1) lowerRowsWrapped = true;
		}
		// A host that preserves the cursor line only keeps that exception while
		// no row below the cursor wraps. Once a lower row inserts a physical
		// line, the cursor row wraps too. Match that reflow before choosing the
		// displaced frontier from the bottom or cursor anchor.
		if (this.terminal.resizeReflow !== "all" && !lowerRowsWrapped) {
			for (let index = physical.length - 1; index >= 0; index--) {
				const entry = physical[index]!;
				if (entry.row === oldCursor && entry.column > 0) physical.splice(index, 1);
			}
		}
		// On resume the repaint scrolls any added screen rows back into
		// history. Don't count that extra capacity a second time here.
		// A handoff aligned past the natural top has blank physical rows
		// below the tail. These take space but cannot wrap.
		if (this.#handoffHeight) {
			for (let row = end; row < top + oldHeight; row++) physical.push({ row, column: 0 });
		}
		const pulledRows = Math.min(capacity, this.#ownedTerminalRows) - Math.max(oldHeight, physical.length);
		if (start === top && pulledRows > 0) return { row: top, pulledRows };
		// A shorter page keeps the cursor visible at the new bottom and clips rows
		// that were below it instead of moving them into history. Anchor the
		// displaced frontier to the cursor's physical row so rows still on screen
		// above it are not mistaken for already archived rows.
		let cursorIndex = -1;
		if (!bottom && height < oldHeight) {
			const cursorPos = this.#lastCursorPosition;
			const cursorColumn = cursorPos && cursorPos.row === oldCursor ? cursorPos.col : 0;
			for (let index = 0; index < physical.length; index++) {
				const entry = physical[index]!;
				if (entry.row !== oldCursor) continue;
				if (entry.column <= cursorColumn || cursorIndex < 0) cursorIndex = index;
				if (entry.column > cursorColumn) break;
			}
		}
		const first =
			cursorIndex >= 0 ? Math.max(0, cursorIndex - (height - 1)) : Math.max(0, physical.length - capacity);
		const { row, column } = physical[first] ?? { row: top, column: 0 };
		const prefix = column ? laneText(lines[row], column) : undefined;
		// A background can wrap after the last glyph of a user message. The
		// top of the screen is still attached to that message. Overwriting
		// the continuation makes a later widen pull the message back out of
		// history. Finish just that row, never the following transcript row.
		if (prefix && !Bun.stripANSI(sliceByColumn(lines[row], column, oldWidth, false)).trim()) {
			let past = first + 1;
			while (physical[past]?.row === row) past++;
			return { row, prefix, trailingRows: past - first };
		}
		return { row, prefix };
	}

	#resetAdmissionBoundary(shared: number): void {
		// Rebase a live host page to the new logical frontier without turning its
		// relative position into an absolute return to live.
		const hostOffset =
			this.#hostHistoryTop === undefined
				? undefined
				: Math.max(0, this.#nativeScrollbackViewportTop - this.#hostHistoryTop);
		// This mapping already accounts for the header offset. Do not infer it
		// again from the last editor contraction on the same frame.
		this.#suffixContractionFrontier = false;
		this.#durableLineCount = shared;
		this.#nativeScrollbackViewportTop = shared;
		if (hostOffset !== undefined) this.#hostHistoryTop = shared - hostOffset;
		this.#scrollbackResumeViewportTop = shared;
		this.#liveTailBaselineViewportTop = shared;
		this.#liveOverlapEnd = 0;
		this.#archivedMasks = [];
		this.#partialLaneRow = undefined;
	}

	// A wider pane can merge a committed fragment with text still on screen.
	// Both the live viewport and the next scroll must omit the same prefix.
	#uncommittedRow(line: string, row: number, width: number): string {
		const partial = this.#partialLaneRow;
		if (!partial || partial.row !== row) return line;
		if (partial.columnEnd !== undefined) return sliceByColumn(line, partial.columnEnd, width, false);
		const laneWidth = this.#liveLaneWidth ?? width;
		return clipUncommittedLaneRow(line, width, laneWidth, partial.prefix);
	}

	#beginScrollbackFrame(): boolean {
		if (!this.#scrollbackFrameOpen && this.#synchronizedOutputBegin) {
			if (!this.#writeTerminal(this.#synchronizedOutputBegin)) return false;
			this.#scrollbackFrameOpen = true;
		}
		return true;
	}

	#scrollPhysicalRows(height: number, count: number): boolean {
		return this.#writeTerminal(`\x1b[${Math.max(1, height)};1H${"\r\x1bD".repeat(count)}`);
	}

	/**
	 * Append settled rows below the live baseline to native scrollback without
	 * replaying or erasing existing history. Each chunk paints the rows that are
	 * about to scroll out, then advances the terminal one line per chunk row.
	 */
	#commitSettledRowsToScrollback(
		lines: string[],
		width: number,
		height: number,
		fromTop: number,
		toTop: number,
	): boolean {
		if (this.#staleHostFrameGeometry(width, height)) return false;
		// Keep the scrolling chunks and the final repaint in one synchronized
		// frame. Otherwise a full-height IND batch exposes an empty viewport.
		if (!this.#beginScrollbackFrame()) return false;
		let top = fromTop;
		while (top < toTop) {
			const chunk = Math.min(height, toTop - top);
			const painted = this.#repaintViewportFromLines(
				lines,
				width,
				height,
				top,
				null,
				`commit settled scrollback rows (${fromTop} -> ${toTop})`,
				true,
				undefined,
				true,
				[],
				[],
				undefined,
				true,
			);
			if (!painted) return false;
			if (!this.#scrollPhysicalRows(height, chunk)) return false;
			top += chunk;
			this.#partialLaneRow = undefined;
			// Persist the committed cursor after every successful chunk so a later
			// write or repaint failure retries only the uncommitted suffix.
			this.#liveTailBaselineViewportTop = top;
			this.#nativeScrollbackViewportTop = Math.max(this.#nativeScrollbackViewportTop, top);
		}
		return true;
	}
	#resolveManualAnchor(frame: ViewportAnchorFrame): number | null {
		const anchor = this.#manualViewportAnchor;
		if (anchor === null) return null;
		const row = frame.anchors.findIndex(
			candidate =>
				candidate !== null &&
				candidate.id === anchor.id &&
				candidate.graphemeStart <= anchor.graphemeIndex &&
				anchor.graphemeIndex < candidate.graphemeEnd &&
				candidate.cellStart <= anchor.cellOffset &&
				anchor.cellOffset < candidate.cellEnd,
		);
		return row < 0 ? null : Math.max(0, frame.startRow + row - anchor.desiredScreenRow);
	}

	#resolvePreparedManualAnchor(frame: ViewportAnchorFrame): number | null {
		const previous = this.#manualViewportAnchor;
		for (const fallback of this.#manualViewportFallbackAnchors) {
			this.#manualViewportAnchor = fallback;
			const resolved = this.#resolveManualAnchor(frame);
			if (resolved !== null) return resolved;
		}
		const targetRow = Math.max(
			0,
			Math.min(
				frame.anchors.length - 1,
				(this.#manualViewportTop ?? 0) + (previous?.desiredScreenRow ?? 0) - frame.startRow,
			),
		);
		let selectedRow = -1;
		for (let distance = 0; distance < frame.anchors.length; distance++) {
			for (const row of [targetRow - distance, targetRow + distance]) {
				if (row < 0 || row >= frame.anchors.length || frame.anchors[row] === null) continue;
				selectedRow = row;
				break;
			}
			if (selectedRow >= 0) break;
		}
		const selected = selectedRow >= 0 ? frame.anchors[selectedRow] : null;
		if (selected === null) return null;
		this.#manualViewportAnchor = {
			id: selected.id,
			graphemeIndex: selected.graphemeStart,
			cellOffset: selected.cellStart,
			desiredScreenRow: previous?.desiredScreenRow ?? 0,
		};
		return this.#resolveManualAnchor(frame);
	}

	#appendAnchoredHistoryAdmission(buffer: string, rows: string[], height: number): string {
		// Paint a chunk at the top of the viewport and scroll it into native
		// history with linefeeds at the bottom margin. Only the chunk rows are
		// pushed to scrollback, never the cleared screen rows above the tail.
		for (let index = 0; index < rows.length; index += height) {
			const chunk = rows.slice(index, index + height);
			buffer += "\x1b[1;1H";
			for (let row = 0; row < chunk.length; row++) {
				if (row > 0) buffer += "\r\x1b[1B";
				const line = chunk[row] ?? "";
				if (!TERMINAL.isImageLine(line)) buffer += "\x1b[2K";
				buffer += line;
			}
			buffer += `\x1b[${height};1H`;
			buffer += "\n".repeat(chunk.length);
		}
		return buffer;
	}

	#appendAnchoredTailRows(buffer: string, rows: string[], firstScreenRow: number): string {
		if (rows.length === 0) return buffer;
		buffer += `\x1b[${Math.max(1, firstScreenRow + 1)};1H`;
		for (let index = 0; index < rows.length; index++) {
			if (index > 0) buffer += "\r\x1b[1B";
			const line = rows[index] ?? "";
			if (!TERMINAL.isImageLine(line)) buffer += "\x1b[2K";
			buffer += line;
		}
		return buffer;
	}

	#appendAnchoredInPlaceRows(buffer: string, rows: string[], firstScreenRow: number, width: number): string {
		if (rows.length === 0) return buffer;
		buffer += `\x1b[${Math.max(1, firstScreenRow + 1)};1H`;
		for (let index = 0; index < rows.length; index++) {
			if (index > 0) buffer += "\r\x1b[1B";
			const line = rows[index] ?? "";
			buffer += line;
			if (!TERMINAL.isImageLine(line) && visibleWidth(line) < width) buffer += "\x1b[K";
		}
		return buffer;
	}

	#appendAnchoredStreamedRows(buffer: string, rows: string[]): string {
		for (let index = 0; index < rows.length; index++) {
			if (index > 0) buffer += "\r\n";
			const line = rows[index] ?? "";
			if (!TERMINAL.isImageLine(line)) buffer += "\x1b[2K";
			buffer += line;
		}
		return buffer;
	}

	#anchoredHandoffTokenOffsetForRow(lines: string[], row: number): number {
		let offset = 0;
		const limit = Math.min(Math.max(0, row), lines.length);
		for (let index = 0; index < limit; index++) {
			offset += this.#anchoredHandoffRowText(lines[index] ?? "").length;
		}
		return offset;
	}

	#anchoredHandoffRowForTokenOffset(lines: string[], offset: number): number {
		let remaining = Math.max(0, offset);
		for (let index = 0; index < lines.length; index++) {
			if (remaining <= 0) return index;
			const length = this.#anchoredHandoffRowText(lines[index] ?? "").length;
			if (remaining < length) return index;
			remaining -= length;
		}
		return lines.length;
	}

	#manualAnchoredPulledStart(pending: AnchoredHandoffState, lines: string[], mappingStart: number): number {
		if (pending.pulledPrefixTokens === undefined) return mappingStart;
		return Math.min(mappingStart, this.#anchoredHandoffRowForTokenOffset(lines, pending.pulledPrefixTokens));
	}

	#appendManualAnchoredResumeTail(liveLines: string[], width: number, height: number): void {
		const pending = this.#manualAnchoredResume;
		if (!pending) return;
		const prefixLines = pending.frameLines.slice(0, pending.frontier);
		let mapping = this.#findAnchoredHandoffResumeStart(prefixLines, liveLines);
		if (mapping === null) {
			mapping = this.#recoverAnchoredHandoffTailStart(pending.frameLines.slice(pending.frontier), liveLines);
		}
		this.#manualAnchoredResume = undefined;
		if (mapping === null) return;
		const tail =
			mapping.suffix !== undefined
				? [mapping.suffix, ...liveLines.slice(mapping.start + 1)]
				: liveLines.slice(mapping.start);
		const viewportTop = Math.max(0, liveLines.length - height);
		const tailHeadCount = Math.max(0, viewportTop - mapping.start);
		// A host height growth can pull the tail of the committed prefix into the
		// viewport. Restore only the pulled prefix rows that belong above the live
		// viewport, leaving overlapping live viewport rows for the repaint below.
		const revealStart = this.#manualAnchoredPulledStart(pending, liveLines, mapping.start);
		const restoreEnd = Math.min(mapping.start, viewportTop);
		const prefixRestore = restoreEnd > revealStart ? liveLines.slice(revealStart, restoreEnd) : [];
		// Widening can put the first pulled cell in the middle of a row.
		// Its prefix is still archived at the previous width.
		if (prefixRestore.length && pending.pulledPrefixTokens !== undefined) {
			const skipped = pending.pulledPrefixTokens - this.#anchoredHandoffTokenOffsetForRow(liveLines, revealStart);
			const line = prefixRestore[0];
			const plain = Bun.stripANSI(line);
			const end = this.#anchoredHandoffPlainIndexAt(plain, skipped);
			if (end) prefixRestore[0] = this.#anchoredHandoffStyledSuffix(line, plain, end);
		}
		const admitted = [...prefixRestore, ...tail.slice(0, tailHeadCount)];
		if (admitted.length === 0) {
			this.#scrollbackResumeViewportTop = undefined;
			this.#suffixContractionFrontier = false;
			return;
		}
		let buffer = this.#appendAnchoredHistoryAdmission("", admitted, height);
		buffer += "\x1b[?25l";
		buffer = this.#frameSynchronizedOutput(buffer);
		if (this.#staleHostFrameGeometry(width, height)) {
			this.#manualAnchoredResume = pending;
			return;
		}
		if (this.#writeRenderBufferAndReanchorImeCursor(buffer, null, liveLines.length)) {
			this.#scrollbackResumeViewportTop = undefined;
			this.#suffixContractionFrontier = false;
		}
	}

	#remapManualAnchoredResumeFrontier(liveLines: string[]): void {
		const pending = this.#manualAnchoredResume;
		this.#manualAnchoredResume = undefined;
		if (!pending) return;
		let mapping = this.#findAnchoredHandoffResumeStart(pending.frameLines.slice(0, pending.frontier), liveLines);
		if (mapping === null) {
			mapping = this.#recoverAnchoredHandoffTailStart(pending.frameLines.slice(pending.frontier), liveLines);
		}
		if (mapping === null) return;
		this.#partialLaneRow = mapping.prefix ? { row: mapping.start, prefix: mapping.prefix } : undefined;
		this.#nativeScrollbackViewportTop = this.#manualAnchoredPulledStart(pending, liveLines, mapping.start);
		this.#liveTailBaselineViewportTop = Math.max(this.#liveTailBaselineViewportTop, mapping.start);
	}

	#anchoredHandoffReflowRowCount(lines: string[], width: number): number {
		let count = 0;
		for (const line of lines) {
			if (TERMINAL.isImageLine(line)) {
				count += 1;
				continue;
			}
			count += Math.max(1, Bun.wrapAnsi(line, Math.max(1, width), { hard: true }).split("\n").length);
		}
		return count;
	}

	#retainedHandoffOldFrameRowCount(
		handoff: Pick<AnchoredHandoffState, "frameLines" | "suffixLineCount">,
		newLines: string[],
		width: number,
		nextSuffixLineCount: number,
	): number | null {
		const oldSuffixCount = Math.min(handoff.suffixLineCount, handoff.frameLines.length);
		const oldBody = handoff.frameLines.slice(0, handoff.frameLines.length - oldSuffixCount);
		const oldFooter = handoff.frameLines.slice(handoff.frameLines.length - oldSuffixCount);
		const newBodyLength = Math.max(0, newLines.length - Math.min(nextSuffixLineCount, newLines.length));
		const target = oldBody.map(line => this.#anchoredHandoffRowText(line)).join("");
		let consumed = 0;
		let oldBodyRows = 0;
		while (oldBodyRows < newBodyLength) {
			if (consumed === target.length) break;
			const text = this.#anchoredHandoffRowText(newLines[oldBodyRows] ?? "");
			const remaining = target.length - consumed;
			if (text.length > remaining) return null;
			if (target.slice(consumed, consumed + text.length) !== text) return null;
			consumed += text.length;
			oldBodyRows += 1;
		}
		if (consumed !== target.length) return null;
		return oldBodyRows + this.#anchoredHandoffReflowRowCount(oldFooter, width);
	}

	#anchoredHandoffFrameText(lines: string[]): string {
		let text = "";
		for (const line of lines) text += this.#anchoredHandoffRowText(line);
		return text;
	}

	#anchoredHandoffRowText(line: string): string {
		const text = reflowBoundaryText(line);
		// Preserve physical blank rows as explicit boundaries so a committed blank
		// row before the frontier cannot be mistaken for the start of the tail.
		return text.length > 0 ? text : "\n";
	}

	#anchoredHandoffStyledSuffix(line: string, plain: string, end: number): string {
		const suffixPlain = plain.slice(end).trimEnd();
		const startColumn = visibleWidth(plain.slice(0, end));
		const suffixWidth = visibleWidth(suffixPlain);
		const styled = suffixWidth > 0 ? sliceByColumn(line, startColumn, suffixWidth, false) : "";
		const terminator = line.includes("\x1b]8;") ? LINE_TERMINATOR : SEGMENT_RESET;
		return styled.length > 0 ? styled + terminator : suffixPlain;
	}

	#anchoredHandoffPlainIndexAt(plain: string, skippedTarget: number): number | null {
		let skipped = 0;
		let end = 0;
		while (end < plain.length && skipped < skippedTarget) {
			const codePoint = plain.codePointAt(end);
			const char = codePoint === undefined ? "" : String.fromCodePoint(codePoint);
			const step = char.length || 1;
			if (!/\s/u.test(char)) skipped += step;
			end += step;
		}
		return skipped === skippedTarget ? end : null;
	}

	#findAnchoredHandoffResumeStart(
		prefixLines: string[],
		newLines: string[],
	): { start: number; suffix?: string; prefix?: string; matchedPrefix?: boolean } | null {
		const target = prefixLines.map(line => this.#anchoredHandoffRowText(line)).join("");
		if (target.length === 0) return { start: 0 };
		let consumed = 0;
		for (let index = 0; index < newLines.length; index++) {
			const line = newLines[index] ?? "";
			const text = this.#anchoredHandoffRowText(line);
			const remaining = target.length - consumed;
			if (text.length <= remaining) {
				if (target.slice(consumed, consumed + text.length) !== text) return null;
				consumed += text.length;
				if (consumed === target.length) return { start: index + 1 };
				continue;
			}
			const prefixPart = target.slice(consumed);
			if (!text.startsWith(prefixPart)) return null;
			if (text === "\n") return null;
			const plain = Bun.stripANSI(line).replace(/[ \t]+$/g, "");
			const end = this.#anchoredHandoffPlainIndexAt(plain, prefixPart.length);
			if (end === null) return null;
			return {
				start: index,
				suffix: this.#anchoredHandoffStyledSuffix(line, plain, end),
				prefix: reflowBoundaryText(plain.slice(0, end)),
				matchedPrefix: true,
			};
		}
		return null;
	}

	#recoverAnchoredHandoffTailStart(
		tailLines: string[],
		newLines: string[],
	): { start: number; suffix?: string; prefix?: string } | null {
		// Prefix mapping can fail when a committed row changes or a width-dependent
		// decoration invalidates the match. Locate the captured uncommitted tail in
		// the new frame so the erased viewport rows are still restored.
		const target = tailLines.map(line => this.#anchoredHandoffRowText(line)).join("");
		if (target.length === 0) return null;
		const rowTexts = newLines.map(line => this.#anchoredHandoffRowText(line));
		const rowStarts: number[] = [];
		let stream = "";
		for (const text of rowTexts) {
			rowStarts.push(stream.length);
			stream += text;
		}
		const offset = stream.indexOf(target);
		if (offset < 0) return null;
		let row = rowStarts.length - 1;
		while (row > 0 && (rowStarts[row] ?? 0) > offset) row -= 1;
		const tokenOffset = offset - (rowStarts[row] ?? 0);
		if (tokenOffset === 0) return { start: row };
		const line = newLines[row] ?? "";
		const plain = Bun.stripANSI(line).replace(/[ \t]+$/g, "");
		const end = this.#anchoredHandoffPlainIndexAt(plain, tokenOffset);
		if (end === null) return null;
		return {
			start: row,
			suffix: this.#anchoredHandoffStyledSuffix(line, plain, end),
			prefix: reflowBoundaryText(plain.slice(0, end)),
		};
	}

	#tryCompleteAnchoredHandoffResume(
		newLines: string[],
		rawLines: string[],
		width: number,
		height: number,
		cursorPos: { row: number; col: number } | null,
		nextTranscriptLineCount: number,
		nextSuffixLineCount: number,
		frontierSpacerLineCount: number,
		nextKittyPlacementSpans: KittyPlacementSpan[],
		liveTailPresent: boolean,
	): "done" | "continue" | "fallback" | "skipped" {
		const handoff = this.#anchoredHandoff;
		if (!handoff) return "fallback";
		const prefixLines = handoff.frameLines.slice(0, handoff.frontier);
		if (handoff.manualViewportTop !== undefined) {
			const mapped = this.#findAnchoredHandoffResumeStart(
				handoff.frameLines.slice(0, handoff.manualViewportTop),
				newLines,
			);
			this.#manualViewportTop = mapped === null ? handoff.manualViewportTop : mapped.start;
			// Retain the original committed prefix across repeated manual suspends;
			// a later suspension must not replace it with a frontier that includes
			// rows that were never admitted to native history. A shrink archives
			// cleared page rows. Regrowth pulls those back before any more
			// transcript, so count only growth beyond the tallest handoff.
			const pending = this.#manualAnchoredResume ?? handoff;
			const pulled = Math.max(0, height - pending.height);
			if (pulled > 0) {
				let frontierMapping = this.#findAnchoredHandoffResumeStart(
					pending.frameLines.slice(0, pending.frontier),
					newLines,
				);
				if (frontierMapping === null) {
					frontierMapping = this.#recoverAnchoredHandoffTailStart(
						pending.frameLines.slice(pending.frontier),
						newLines,
					);
				}
				if (frontierMapping !== null) {
					const previousBoundaryRow =
						pending.pulledPrefixTokens === undefined
							? frontierMapping.start
							: this.#anchoredHandoffRowForTokenOffset(newLines, pending.pulledPrefixTokens);
					const boundaryRow = Math.max(0, previousBoundaryRow - pulled);
					pending.pulledPrefixTokens = this.#anchoredHandoffTokenOffsetForRow(newLines, boundaryRow);
				}
			}
			pending.height = Math.max(pending.height, height);
			this.#manualAnchoredResume = pending;
			this.#anchoredHandoff = undefined;
			this.#scrollbackResumeViewportTop = undefined;
			this.#suffixContractionFrontier = false;
			return "continue";
		}
		let mapping = this.#findAnchoredHandoffResumeStart(prefixLines, newLines);
		if (mapping === null) {
			mapping = this.#recoverAnchoredHandoffTailStart(handoff.frameLines.slice(handoff.frontier), newLines);
		}
		if (mapping === null) {
			this.#anchoredHandoff = undefined;
			return "fallback";
		}
		const tail =
			mapping.suffix !== undefined
				? [mapping.suffix, ...newLines.slice(mapping.start + 1)]
				: newLines.slice(mapping.start);
		const viewportTop = Math.max(0, newLines.length - height);
		const heightGrowth = handoff.height > 0 ? Math.max(0, height - handoff.height) : 0;
		const visibleCommitted = Math.max(0, mapping.start - viewportTop);
		const pulledLowerBound = Math.min(heightGrowth, mapping.start);
		const streamGrowth =
			heightGrowth > 0 &&
			mapping.suffix === undefined &&
			(visibleCommitted === 0 || pulledLowerBound >= visibleCommitted);
		const streamedLiveFrontier = Math.min(mapping.start, viewportTop);
		// ECH left the last pinned row empty. Its old text cannot have
		// wrapped into additional physical rows while the host was resizing.
		const erasedWraps = this.#anchoredHandoffReflowRowCount(handoff.frameLines.slice(-1), width) - 1;
		const frameUnchanged =
			erasedWraps === 0 &&
			this.#anchoredHandoffFrameText(handoff.frameLines) === this.#anchoredHandoffFrameText(newLines);
		const oldFrameRowCount =
			this.#retainedHandoffOldFrameRowCount(handoff, newLines, width, nextSuffixLineCount) ??
			this.#anchoredHandoffReflowRowCount(handoff.frameLines, width);
		const oldFooter = handoff.frameLines.slice(
			handoff.frameLines.length - Math.min(handoff.suffixLineCount, handoff.frameLines.length),
		);
		const oldBodyRowCount = oldFrameRowCount - this.#anchoredHandoffReflowRowCount(oldFooter, width);
		const retainedFrontier = Math.max(0, oldFrameRowCount - erasedWraps - height);
		const retainedBodyRowsInViewport = Math.max(0, oldBodyRowCount - retainedFrontier);
		const retainedDelta = frameUnchanged ? 0 : viewportTop - retainedFrontier;
		const retainedReplay =
			!frameUnchanged &&
			!liveTailPresent &&
			mapping.suffix === undefined &&
			retainedDelta >= 0 &&
			retainedDelta <= retainedBodyRowsInViewport;
		const repaintViewport = (out: string): string => {
			const visible = newLines.slice(viewportTop);
			return this.#appendAnchoredTailRows(out, visible, Math.max(0, height - visible.length));
		};
		let buffer = "";
		if (frameUnchanged) {
			// A retained handoff lets host reflow/height changes preserve the complete
			// frame in native history plus viewport, but foreground commands can still
			// overwrite or scroll the retained screen. Repaint the viewport in place so
			// resumed content is restored rather than trusting the physical screen,
			// while leaving host wrap flags intact for the retained reflowed rows.
			const visible = newLines.slice(viewportTop);
			buffer = this.#appendAnchoredInPlaceRows(buffer, visible, Math.max(0, height - visible.length), width);
		} else if (retainedReplay) {
			// Retained resize placed the old frame at the new geometry, but foreground
			// activity may have overwritten or scrolled the physical rows. Explicitly
			// admit the captured rows that moved above the viewport, then repaint the
			// whole viewport in place from the new frame without admitting blank rows.
			const admitted = newLines.slice(retainedFrontier, viewportTop);
			if (admitted.length > 0) {
				buffer = this.#appendAnchoredHistoryAdmission(buffer, admitted, height);
			}
			buffer = repaintViewport(buffer);
		} else if (streamGrowth && handoff.height > 1) {
			// After a host height growth from a bottom-parked cursor, the cursor sits
			// at `handoff.height - 1 + pulledRows`. Move up by the old bottom offset
			// to address the first row after the history pulled into the viewport,
			// then stream the resumed suffix downward. Rows that no longer belong in
			// the viewport are pushed into native history in order, without emitting
			// blank rows when growth exceeds the available native history.
			buffer += `\x1b[${handoff.height - 1}A`;
		}
		if (frameUnchanged || retainedReplay) {
			// Viewport repainted above.
		} else if (streamGrowth) {
			buffer += "\r";
			const rows = liveTailPresent ? newLines.slice(Math.max(mapping.start, viewportTop)) : tail;
			buffer = this.#appendAnchoredStreamedRows(buffer, rows);
		} else if (liveTailPresent) {
			// Unsettled output must stay viewport-only so contraction can remove it.
			// Restore any height-growth exposure first only when the viewport does not
			// overlap the committed prefix, then paint the last viewport rows.
			if (this.#handoffHeight > 0 && height > this.#handoffHeight && viewportTop >= mapping.start) {
				if (this.#handoffHeight > 1) buffer += `\x1b[${this.#handoffHeight - 1}B`;
				buffer += "\n".repeat(height - this.#handoffHeight);
			}
			buffer = this.#appendAnchoredTailRows(buffer, newLines.slice(viewportTop), 0);
		} else if (tail.length > height) {
			// The tail overflows the viewport: admit only its off-screen head to
			// native history, then paint the last viewport rows from the top of the
			// cleared screen so no blank screen rows are scrolled into history.
			// If the pane grew during handoff, first scroll the exposed prior-history
			// rows back out of the viewport so the tail owns the whole screen.
			if (this.#handoffHeight > 0 && height > this.#handoffHeight) {
				if (this.#handoffHeight > 1) buffer += `\x1b[${this.#handoffHeight - 1}B`;
				buffer += "\n".repeat(height - this.#handoffHeight);
			}
			const historyRows = tail.length - height;
			// A retained host resize already archived old-frame rows beyond the
			// mapped frontier (for example, rows exposed by a height shrink). Start
			// admission at that archived frontier so those rows are not duplicated in
			// native history.
			const admissionRows =
				mapping.suffix === undefined
					? newLines.slice(Math.min(viewportTop, Math.max(mapping.start, retainedFrontier)), viewportTop)
					: tail.slice(0, historyRows);
			if (admissionRows.length > 0) {
				buffer = this.#appendAnchoredHistoryAdmission(buffer, admissionRows, height);
			}
			buffer = this.#appendAnchoredTailRows(buffer, tail.slice(historyRows), 0);
		} else {
			// The tail fits in the viewport. Rows above it are either already
			// pulled into the viewport by a host height growth or remain in native
			// history, so restore only the tail without scrolling blank rows into
			// history. If the committed boundary is a visible partial row, repaint
			// that complete row rather than its uncommitted suffix alone.
			const fittedTail =
				mapping.matchedPrefix && mapping.suffix !== undefined && mapping.start >= viewportTop
					? newLines.slice(mapping.start)
					: tail;
			buffer = this.#appendAnchoredTailRows(buffer, fittedTail, height - fittedTail.length);
		}
		const lastRow = Math.max(0, newLines.length - 1);
		const cursorFromRow = viewportTop + height - 1;
		const cursor = this.#cursorControlSequence(cursorPos, newLines.length, cursorFromRow);
		buffer += cursor.seq;
		buffer = this.#frameSynchronizedOutput(buffer);
		if (this.#staleHostFrameGeometry(width, height)) return "skipped";
		const writeSucceeded = this.#writeRenderBufferAndReanchorImeCursor(buffer, cursorPos, newLines.length, () => {
			this.#previousLines = newLines;
			this.#previousWidth = width;
			this.#previousHeight = height;
			this.#manualTranscriptLineCount = nextTranscriptLineCount;
			this.#manualSuffixLineCount = nextSuffixLineCount;
			this.#manualFrontierSpacerLineCount = frontierSpacerLineCount;
			this.#cursorRow = lastRow;
			this.#hardwareCursorRow = cursor.toRow;
			this.#viewportTopRow = Math.max(0, newLines.length - height);
			this.#maxLinesRendered = newLines.length;
			this.#ownedTerminalRows = newLines.length;
			if (liveTailPresent) {
				this.#liveTailActive = true;
				this.#liveAdmissionRows = rawLines.slice();
				const liveFrontier = streamGrowth ? streamedLiveFrontier : Math.max(mapping.start, retainedFrontier);
				this.#liveTailBaselineViewportTop = liveFrontier;
				this.#nativeScrollbackViewportTop = liveFrontier;
			} else {
				this.#nativeScrollbackViewportTop =
					frameUnchanged || retainedReplay || streamGrowth
						? viewportTop
						: Math.max(viewportTop, mapping.start - heightGrowth);
				this.#durableLineCount = newLines.length;
				this.#durableRenderedLines = newLines.slice();
				this.#durableRawLines = rawLines.slice();
			}
			if (this.#virtualViewport) this.#commitLatestRaw(rawLines.slice());
			this.#latestRenderedLines = newLines.slice();
			this.#kittyPlacementSpans = this.#kittyCommittedPlacementsAfterPaint(
				[],
				nextKittyPlacementSpans,
				{ deletedKeys: new Set<string>(), retainedPlacements: new Map(), output: "" },
				[{ top: mapping.start, bottom: newLines.length }],
			);
			this.#restartViewportRepaintPending = false;
			this.#restartNeedsClear = false;
			this.#handoffHeight = 0;
			this.#restartDurableLineCount = 0;
			this.#restartDurableRenderedLines = [];
			this.#restartDurableRawLines = [];
			this.#restartDurableWidth = 0;
			this.#scrollbackResumeViewportTop = undefined;
			this.#suffixContractionFrontier = false;
			this.#nativeScrollbackAdmissionPending = false;
			this.#compactReplayFrontier = false;
			this.#transcriptIdentityReplaced = false;
			this.#liveOverlapEnd = 0;
			this.#partialLaneRow =
				(heightGrowth === 0 || mapping.start < viewportTop) &&
				mapping.suffix !== undefined &&
				mapping.prefix !== undefined
					? { row: mapping.start - this.#leadingToolRows, prefix: mapping.prefix }
					: undefined;
			this.#refreshPaintedLiveViewportObservation(height);
		});
		if (!writeSucceeded) return "skipped";
		this.#anchoredHandoff = undefined;
		// Replaying changed output broke the old soft-wrap chain.
		if (!frameUnchanged) this.#liveResizeSeen = true;
		else if (newLines.length > handoff.frameLines.length) this.#retainedReflowFrame = newLines;
		return "done";
	}

	#repaintViewportFromLines(
		lines: string[],
		width: number,
		height: number,
		viewportTop: number,
		cursorPos: { row: number; col: number } | null,
		reason: string,
		allowPastLiveBottom = false,
		onPainted?: () => void,
		paintLive = false,
		placementsToClear: KittyPlacementSpan[] = this.#kittyPlacementSpans,
		placementsToPaint: KittyPlacementSpan[] = placementsToClear,
		geometry?: { transcriptLineCount: number; suffixLineCount: number; frontierSpacerLineCount?: number },
		avoidScrollback = true,
		parkDiagnosticPage = false,
	): boolean {
		const paintManual = this.#manualViewportTop !== undefined && !paintLive;
		const transcriptLineCount = geometry?.transcriptLineCount ?? this.#manualTranscriptLineCount;
		const suffixLineCount = geometry?.suffixLineCount ?? this.#manualSuffixLineCount;
		const frontierSpacerLineCount =
			geometry?.frontierSpacerLineCount ??
			(paintManual ? this.#manualFrontierSpacerLineCount : this.#latestRenderedFrontierSpacerLineCount);
		const suffixStart = transcriptLineCount + frontierSpacerLineCount;
		if (height <= 0 || width <= 0) return false;
		if (this.#staleHostFrameGeometry(width, height)) return false;
		const maxViewportTop = Math.max(
			0,
			!paintManual
				? lines.length - (allowPastLiveBottom ? 1 : height)
				: allowPastLiveBottom
					? lines.length - 1
					: transcriptLineCount - this.#manualTranscriptCapacity(height, suffixLineCount),
		);
		let nextViewportTop = Math.max(0, Math.min(maxViewportTop, viewportTop));
		if (paintManual)
			nextViewportTop = this.#kittyViewportTopIncludingPlacementAnchors(nextViewportTop, placementsToPaint);
		// A full-width editor border cannot fit in the terminal's final partial
		// fragment. Keep the entire composer together just above that fragment
		// instead of extending the page and archiving another transcript row.
		const partialTail =
			paintManual &&
			this.terminal.resizeReflow === "all" &&
			this.#manualPageCells !== undefined &&
			suffixLineCount > 0 &&
			height > suffixLineCount + 1 &&
			!placementsToPaint.length &&
			this.#rasterLeases.size === 0 &&
			this.#visibleWidthForDifferentialGuard(lines[suffixStart + suffixLineCount - 1] ?? "") >
				1 + ((this.#manualPageCells - 1) % width);
		const transcriptCapacity = paintManual
			? this.#manualTranscriptCapacity(height, suffixLineCount) - Number(partialTail)
			: height;
		const noticeRows = paintManual && this.#manualOutputNotice && height > suffixLineCount ? 1 : 0;
		const emittedRegions: KittyPlacementRegion[] = paintManual
			? [
					{ top: nextViewportTop, bottom: nextViewportTop + transcriptCapacity },
					{ top: suffixStart, bottom: suffixStart + suffixLineCount },
				]
			: [{ top: nextViewportTop, bottom: nextViewportTop + height }];
		// Clip only the overlap in the displayed window, never in the logical
		// history used by manual scrolling or when admitting new settled rows.
		const clipBefore =
			!paintManual && geometry && !this.overlayStack.length && this.#liveOverlapEnd <= transcriptLineCount
				? this.#liveOverlapEnd
				: 0;
		const lineForScreenRow = (screenRow: number): string => {
			if (partialTail && screenRow === height - 1) return "";
			const lineIndex = nextViewportTop + screenRow;
			if (lineIndex < clipBefore) return "";
			if (!paintManual && this.#partialLaneRow && !this.overlayStack.length)
				return this.#uncommittedRow(
					lines[lineIndex] ?? "",
					lineIndex - (geometry ? this.#leadingToolRows : 0),
					width,
				);
			const suffixRow = screenRow - transcriptCapacity - noticeRows;
			return paintManual && screenRow === transcriptCapacity && noticeRows > 0
				? truncateToWidth("New output — type to follow", width, Ellipsis.Omit)
				: paintManual && suffixRow >= 0
					? (lines[suffixStart + suffixRow] ?? "")
					: paintManual && lineIndex >= transcriptLineCount
						? ""
						: (lines[lineIndex] ?? "");
		};
		const visibleLines = Array.from({ length: height }, (_, screenRow) => lineForScreenRow(screenRow));
		const preserveRasterLeases =
			this.#rasterLeases.size > 0 &&
			this.#rasterCleanup.size === 0 &&
			!visibleLines.some(line => TERMINAL.isImageLine(line));
		const previousViewportRegion = { top: this.#viewportTopRow, bottom: this.#viewportTopRow + height };
		const retainedReplacements = new Map<string, KittyPlacementSpan>();
		const preservedKeys = new Set<string>();
		let croppedPlacementsOutput = "";
		// A live viewport repaint can cut through an inline image whose anchor row
		// has already scrolled above the screen. Deleting that placement without a
		// replacement leaves its reserved rows blank in both the viewport and native
		// scrollback. Placements archived in scrollback stay attached to their rows;
		// visible fragments are repainted with a cropped source rectangle.
		if (!paintManual && !preserveRasterLeases) {
			const nextByKey = new Map(placementsToPaint.map(placement => [this.#kittyPlacementKey(placement), placement]));
			for (const placement of placementsToClear) {
				const key = this.#kittyPlacementKey(placement);
				const candidate = nextByKey.get(key);
				if (
					candidate === undefined ||
					!this.#kittyPlacementIntersectsRegion(placement, previousViewportRegion) ||
					candidate.row >= nextViewportTop
				)
					continue;
				const unchanged = candidate.row === placement.row && candidate.rows === placement.rows;
				if (unchanged && placement.row < this.#nativeScrollbackViewportTop && !placement.manualPainted) {
					preservedKeys.add(key);
					continue;
				}
				// A placement repositioned by manual paging no longer sits in native
				// scrollback; repainting live must remove it instead of cropping stale pixels.
				if (placement.manualPainted) continue;
				const cutRows = nextViewportTop - candidate.row;
				const visibleRows = Math.min(candidate.rows - cutRows, height);
				const geometry = candidate.geometry;
				if (visibleRows <= 0 || geometry === undefined) continue;
				const sourceHeight = geometry.sourceHeightPx;
				const sourceY = Math.min(
					sourceHeight - 1,
					Math.max(0, Math.round((sourceHeight * cutRows) / candidate.rows)),
				);
				const sourceBottom = Math.max(
					sourceY + 1,
					Math.min(sourceHeight, Math.round((sourceHeight * (cutRows + visibleRows)) / candidate.rows)),
				);
				croppedPlacementsOutput += encodeKittyPlacement({
					imageId: candidate.imageId,
					placementId: candidate.placementId,
					columns: geometry.columns,
					rows: visibleRows,
					source: { x: 0, y: sourceY, width: geometry.sourceWidthPx, height: sourceBottom - sourceY },
				});
				retainedReplacements.set(key, candidate);
			}
		}
		const deletePlan = this.#kittyPlacementDeletePlan(
			placementsToClear,
			placementsToPaint,
			[previousViewportRegion],
			false,
			paintManual ? ["suffix", "overlay"] : [],
			preservedKeys,
			retainedReplacements,
		);
		let buffer = `${preserveRasterLeases ? "\x1b[?2026h" : ""}${deletePlan.output}${preserveRasterLeases ? "\x1b[?25l" : ""}`;
		// Growth can expose shell rows above the old frame. Before homing, extend
		// from its cursor-relative bottom: LF consumes space below it or scrolls
		// the exposed rows back into history, without guessing which host we have.
		if (this.#handoffHeight > 0 && height > this.#handoffHeight) {
			// The shell controls the cursor during handoff. Move down relative to
			// its position (clamped by the terminal), not the reset TUI cursor.
			if (this.#handoffHeight > 1 && !this.#previousLines.length) buffer += `\x1b[${this.#handoffHeight - 1}B`;
			buffer += "\n".repeat(height - this.#handoffHeight);
		} else if (
			this.#previousHeight > 0 &&
			height > this.#previousHeight &&
			height > this.#ownedTerminalRows &&
			!(this.#temporaryBottomChromeIsRequested() && this.#temporaryBottomChromeBaseLineCount !== undefined)
		) {
			const cursorScreenRow = this.#hardwareCursorRow - this.#viewportTopRow;
			const down = Math.min(this.#previousHeight, this.#ownedTerminalRows) - 1 - cursorScreenRow;
			if (down > 0) buffer += `\x1b[${down}B`;
			buffer += "\n".repeat(height - this.#ownedTerminalRows);
		}
		if (!preserveRasterLeases) buffer += "\x1b[H";
		// A clipping buffer can retain cells past the new margin, beyond EL.
		// Replace the owned physical rows, never the surrounding history.
		if (
			!preserveRasterLeases &&
			this.#viewportAnchorComponent &&
			this.#viewportOutputSource &&
			this.#bottomPinnedComponent &&
			!placementsToPaint.length &&
			this.#mayClipOnResize() &&
			width < (this.#previousWidth < 0 ? this.#forcedRenderPreviousWidth : this.#previousWidth)
		) {
			buffer += `\x1b[${height}M`;
		}
		if (!preserveRasterLeases && croppedPlacementsOutput.length > 0) buffer += croppedPlacementsOutput;
		const committedTranscriptRows: Array<number | null> = [];
		const selectableStart = Math.max(this.#leadingToolRows, clipBefore);
		// An unidentified host may clip rather than reflow. In either case
		// xterm.js leaves the cursor line to us. Never join archived output:
		// the commit path (no geometry) uses independent rows.
		const cursorPage =
			(paintManual || (geometry && this.#needsCursorPage())) &&
			this.#viewportAnchorComponent &&
			this.#viewportOutputSource &&
			this.#bottomPinnedComponent &&
			!preserveRasterLeases &&
			visibleLines.every(
				line => !TERMINAL.isImageLine(line) && this.#visibleWidthForDifferentialGuard(line) <= width,
			);
		const pageCells =
			paintManual && cursorPage
				? (this.#manualPageCells ??
					(height - 1) * width + Math.max(1, this.#visibleWidthForDifferentialGuard(visibleLines[height - 1])))
				: undefined;
		if (cursorPage) buffer += this.#encodeCursorPage(visibleLines, width, pageCells);
		for (let screenRow = 0; screenRow < height; screenRow++) {
			if (preserveRasterLeases) buffer += `\x1b[${screenRow + 1};1H`;
			else if (screenRow > 0 && !cursorPage) buffer += avoidScrollback ? "\r\x1b[1B" : "\r\n";
			const lineIndex = nextViewportTop + screenRow;
			const line = visibleLines[screenRow]!;
			committedTranscriptRows.push(
				screenRow < transcriptCapacity && lineIndex >= selectableStart && lineIndex < transcriptLineCount
					? lineIndex
					: null,
			);
			if (cursorPage) continue;
			const isImage = TERMINAL.isImageLine(line);
			if (!preserveRasterLeases && avoidScrollback && isImage) buffer += "\x1b7\x1b[2K";
			const lineWidth = isImage ? 0 : this.#visibleWidthForDifferentialGuard(line);
			if (!isImage && lineWidth > width) {
				let truncatedLine = truncateToWidth(line, width, Ellipsis.Omit);
				truncatedLine += truncatedLine.includes("\x1b]8;") ? LINE_TERMINATOR : SEGMENT_RESET;
				if (preserveRasterLeases) {
					for (const segment of this.#unleasedRowSegments(screenRow, width)) {
						buffer += `\x1b[${segment.column + 1}G\x1b[${segment.width}X`;
						buffer += `${sliceByColumn(truncatedLine, segment.column, segment.width, true)}${SEGMENT_RESET}`;
					}
				} else {
					buffer += this.#padLineToWidth(truncatedLine, width);
				}
			} else if (preserveRasterLeases) {
				for (const segment of this.#unleasedRowSegments(screenRow, width)) {
					buffer += `\x1b[${segment.column + 1}G\x1b[${segment.width}X`;
					buffer += `${sliceByColumn(line, segment.column, segment.width, true)}${SEGMENT_RESET}`;
				}
			} else {
				buffer += this.#padLineToWidth(line, width, lineWidth);
			}
			if (!preserveRasterLeases && avoidScrollback && isImage) buffer += "\x1b8";
		}
		if (avoidScrollback) buffer += "\r";

		const finalPhysicalRow = nextViewportTop + Math.max(0, height - 1);
		let cursorSeq = "\x1b[?25l";
		let cursorToRow = finalPhysicalRow;
		if (cursorPos && cursorPos.row >= nextViewportTop && cursorPos.row < nextViewportTop + height) {
			const cursor = this.#cursorControlSequence(cursorPos, lines.length, finalPhysicalRow);
			cursorSeq = cursor.seq;
			cursorToRow = cursor.toRow;
		}
		// A bottom-row cursor lets a height growth pull history back into the
		// viewport. Hosts that wrap the cursor line keep it on the bottom edge;
		// hosts that don't park one row up, except after a height cut where a
		// bottom cursor arms the next regrowth pull. Leave IME anchors alone.
		const heightShrank = this.#previousHeight > 0 && height < this.#previousHeight;
		let cursorLeftOnBottom = this.#cursorLeftOnBottom;
		if (parkDiagnosticPage || (cursorPage && paintManual)) {
			cursorSeq = "\x1b[?25l\x1b[H";
			cursorToRow = nextViewportTop;
		} else if (
			!cursorPos &&
			this.#viewportAnchorComponent &&
			this.#viewportOutputSource &&
			this.#bottomPinnedComponent &&
			height > 1 &&
			!(this.#temporaryBottomChromeIsRequested() && this.#temporaryBottomChromeBaseLineCount !== undefined)
		) {
			if (this.terminal.resizeReflow !== undefined && this.terminal.reflowCursorLine !== true) {
				cursorSeq = "\x1b[?25l\x1b[A";
				cursorToRow = finalPhysicalRow - 1;
				cursorLeftOnBottom = false;
			} else if (this.terminal.resizeReflow === undefined) {
				if (heightShrank) cursorLeftOnBottom = true;
				if (cursorLeftOnBottom) {
					cursorSeq = `\x1b[?25l\x1b[${height};1H`;
					cursorToRow = finalPhysicalRow;
				} else {
					cursorSeq = "\x1b[?25l\x1b[H";
					cursorToRow = nextViewportTop;
				}
			} else {
				cursorSeq = `\x1b[?25l\x1b[${height};1H`;
				cursorToRow = finalPhysicalRow;
				cursorLeftOnBottom = true;
			}
		}
		buffer += cursorSeq;
		buffer = this.#frameSynchronizedOutput(buffer);
		if (this.#staleHostFrameGeometry(width, height)) return false;
		let contentWritten = false;
		const writeSucceeded = this.#writeRenderBufferAndReanchorImeCursor(
			buffer,
			cursorPos,
			lines.length,
			() => {
				contentWritten = true;
				// Only the first successful paint owns the growth adjustment,
				// even when admission requires several scrolling chunks.
				this.#handoffHeight = 0;
				this.#ownedTerminalRows = Math.max(this.#ownedTerminalRows, height);
				this.#hardwareCursorRow = cursorToRow;
				this.#cursorLeftOnBottom = cursorLeftOnBottom;
				this.#committedTranscriptRows = committedTranscriptRows;
				this.#liveCommittedRowsMeta = null;
				this.#manualPageCells = pageCells;
				this.#cursorRow = Math.max(0, lines.length - 1);
				this.#maxLinesRendered = lines.length;
				this.#viewportTopRow = nextViewportTop;
				if (paintManual) this.#manualViewportTop = nextViewportTop;
				this.#kittyPlacementSpans = this.#kittyCommittedPlacementsAfterPaint(
					placementsToClear,
					placementsToPaint,
					deletePlan,
					emittedRegions,
					paintManual,
				);
				onPainted?.();
				this.#paintedManualOutputNotice = paintManual && this.#manualOutputNotice;
				this.#recordPaintedViewportObservation(nextViewportTop, height, paintManual);
			},
			preserveRasterLeases,
		);
		if (!writeSucceeded || !contentWritten) return false;

		if (this.#debugRedraw) {
			const msg = `[${new Date().toISOString()}] viewportRepaint: ${reason} (lines=${lines.length}, height=${height}, viewportTop=${nextViewportTop})\n`;
			this.#appendDebugRedrawLog(msg);
		}
		return writeSucceeded;
	}
	#recordPaintedViewportObservation(viewportTop: number, height: number, paintManual: boolean): void {
		const snap = this.#paintedObservation;
		const transcriptCapacity = this.#manualTranscriptCapacity(height);
		const transcriptLineCount = this.#manualTranscriptLineCount;
		const cursor = this.#lastCursorPosition;
		snap.viewportTop = viewportTop;
		snap.height = height;
		snap.paintManual = paintManual;
		snap.transcriptCapacity = transcriptCapacity;
		snap.transcriptLineCount = transcriptLineCount;
		snap.suffixStart = transcriptLineCount + this.#manualFrontierSpacerLineCount;
		snap.noticeRows = this.#manualOutputNotice && height > this.#manualSuffixLineCount ? 1 : 0;
		snap.pinned = this.#bottomPinnedComponent !== null;
		snap.newOutputNoticeVisible = paintManual && this.#paintedManualOutputNotice;
		snap.outputRevision = this.#viewportOutputSource?.revision ?? null;
		snap.focused = this.#focusedComponent !== null;
		if (cursor !== null) {
			snap.hasCursor = true;
			snap.cursorRowRaw = cursor.row;
			snap.cursorCol = cursor.col;
		} else {
			snap.hasCursor = false;
			snap.cursorRowRaw = 0;
			snap.cursorCol = 0;
		}
		if (this.#mouseSelectionActive) {
			const selectedRange = this.#orderedMouseSelection();
			if (selectedRange !== null) {
				snap.hasSelection = true;
				snap.selStartLine = selectedRange.start.line;
				snap.selStartCol = selectedRange.start.column;
				snap.selEndLine = selectedRange.end.line;
				snap.selEndCol = selectedRange.end.column;
			} else {
				snap.hasSelection = false;
			}
		} else {
			snap.hasSelection = false;
		}
		snap.anchorFrame = this.#viewportAnchorFrame;
		if (paintManual) {
			snap.committedRows = this.#committedTranscriptRows;
			snap.liveSelectableStart = 0;
		} else {
			snap.committedRows = null;
			snap.liveSelectableStart = Math.max(this.#leadingToolRows, this.#liveOverlapEnd);
		}
		this.#hasPaintedObservation = true;
	}

	#refreshPaintedLiveViewportObservation(height: number): void {
		this.#paintedOutputSource = this.#viewportOutputSource;
		this.#latestRenderedFramePainted = true;
		const selectableStart = Math.max(this.#leadingToolRows, this.#liveOverlapEnd);
		this.#liveCommittedRowsMeta = {
			viewportTop: this.#viewportTopRow,
			height,
			selectableStart,
			transcriptLineCount: this.#manualTranscriptLineCount,
		};
		if (this.#committedTranscriptRows.length > 0) this.#committedTranscriptRows = [];
		this.#paintedManualOutputNotice = false;
		this.#recordPaintedViewportObservation(this.#viewportTopRow, height, false);
	}

	/**
	 * Reuse the committed off-screen prefix when a layout tick's cached transcript still
	 * matches it by reference. Only the viewport window is copied and normalized.
	 * Returns null when that prefix changed so the caller keeps the full-frame path.
	 */
	#reuseCachedLayoutPrefix(
		width: number,
		height: number,
		beforeLines: string[],
		anchorLines: string[],
		afterLines: string[],
		spareValid: boolean,
	): {
		newLines: string[];
		rawLines: string[];
		diffStart: number;
		cursorPos: { row: number; col: number } | null;
		anchorProvenance: Omit<RawAnchorProvenance, "raw">;
	} | null {
		const total = beforeLines.length + anchorLines.length + afterLines.length;
		if (total === 0 || this.#latestRaw.length !== total || this.#latestRenderedLines.length !== total) return null;
		const winTop = Math.max(0, total - height - TUI.#viewportNormalizeOverscan);
		const prefixLength = beforeLines.length + anchorLines.length;
		const anchorOverrides = new Map<number, string>();
		const rawAt = (index: number): string => {
			if (index < beforeLines.length) return beforeLines[index] ?? "";
			if (index < prefixLength) {
				const anchorIndex = index - beforeLines.length;
				return anchorOverrides.get(anchorIndex) ?? anchorLines[anchorIndex] ?? "";
			}
			return afterLines[index - prefixLength] ?? "";
		};
		const scanStart = Math.max(0, total - height);
		const bottom: string[] = [];
		for (let row = scanStart; row < total; row++) bottom.push(rawAt(row));
		const extracted = this.#extractCursorPosition(bottom, bottom.length);
		for (let index = 0; index < bottom.length; index++) {
			const row = scanStart + index;
			const updated = bottom[index];
			if (updated === undefined || updated === rawAt(row)) continue;
			if (row < beforeLines.length) beforeLines[row] = updated;
			else if (row < prefixLength) anchorOverrides.set(row - beforeLines.length, updated);
			else afterLines[row - prefixLength] = updated;
		}
		const provenance = this.#latestRawAnchorProvenance;
		const anchorProvenanceValid =
			provenance !== undefined &&
			provenance.raw === this.#latestRaw &&
			provenance.anchorLines === anchorLines &&
			provenance.anchorStart === beforeLines.length &&
			provenance.anchorCleanEnd >= Math.min(winTop, prefixLength);
		let stable = winTop <= this.#latestRaw.length;
		let compared = 0;
		if (anchorProvenanceValid) {
			const beforeEnd = Math.min(winTop, beforeLines.length);
			for (let index = 0; stable && index < beforeEnd; index++) {
				compared += 1;
				if (rawAt(index) !== this.#latestRaw[index]) stable = false;
			}
			for (let index = prefixLength; stable && index < winTop; index++) {
				compared += 1;
				if (rawAt(index) !== this.#latestRaw[index]) stable = false;
			}
		} else {
			for (let index = 0; stable && index < winTop; index++) {
				compared += 1;
				if (rawAt(index) !== this.#latestRaw[index]) stable = false;
			}
		}
		if (!stable) return null;
		TUI.#renderCounters.layoutOffscreenPrefixCompares += compared;

		const spareRaw = this.#layoutSpareRaw;
		const spareRendered = this.#layoutSpareRendered;
		let nextRaw: string[];
		let nextRendered: string[];
		if (
			spareValid &&
			spareRaw !== null &&
			spareRendered !== null &&
			spareRaw.length === total &&
			spareRendered.length === total &&
			spareRaw !== this.#latestRaw &&
			spareRendered !== this.#latestRenderedLines &&
			spareRendered !== this.#previousLines
		) {
			nextRaw = spareRaw;
			nextRendered = spareRendered;
		} else {
			nextRaw = this.#latestRaw.slice();
			nextRendered = this.#latestRenderedLines.slice();
			TUI.#renderCounters.layoutPrefixLineCopies += winTop;
		}
		for (let index = winTop; index < total; index++) {
			const rawLine = rawAt(index);
			nextRaw[index] = rawLine;
			nextRendered[index] = rawLine;
		}
		this.#normalizeLinesForEmit(nextRendered, width, winTop);
		this.#trimLineCachesForRender(total);
		this.#layoutSpareRaw = this.#latestRaw;
		this.#layoutSpareRendered = this.#latestRenderedLines;
		this.#layoutSpareValid = true;
		const cursorPos = extracted === null ? null : { row: extracted.row + scanStart, col: extracted.col };
		return {
			newLines: nextRendered,
			rawLines: nextRaw,
			diffStart: winTop,
			cursorPos,
			anchorProvenance: {
				anchorStart: beforeLines.length,
				anchorLines,
				anchorCleanEnd: Math.min(prefixLength, scanStart),
			},
		};
	}

	/**
	 * Memoize `stripTerminalEraseControls` per top-level child by immutable string
	 * reference identity. Snapshotting `raw` ensures an in-place mutation to a
	 * component's returned `string[]` array cannot bypass erase-control stripping,
	 * while containers that rebuild `string[]` every frame still hit O(1) for
	 * every unchanged prefix row.
	 */
	#sanitizeChildLines(child: Component, lines: string[]): string[] {
		const prev = this.#childSafeLinesCache.get(child);
		const count = lines.length;
		if (prev !== undefined && prev.raw.length === count) {
			let allUnchanged = true;
			for (let i = 0; i < count; i += 1) {
				if (lines[i] !== prev.raw[i]) {
					allUnchanged = false;
					break;
				}
			}
			if (allUnchanged) return prev.safe;
		}

		const safe = new Array<string>(count);
		const rawSnapshot = new Array<string>(count);
		if (prev !== undefined) {
			const prevRaw = prev.raw;
			const prevSafe = prev.safe;
			const shared = Math.min(count, prevRaw.length);
			for (let i = 0; i < shared; i += 1) {
				const line = lines[i]!;
				rawSnapshot[i] = line;
				if (line === prevRaw[i]) {
					safe[i] = prevSafe[i]!;
				} else {
					TUI.#renderCounters.eraseControlScanRows += 1;
					safe[i] =
						line.indexOf("\x1b") === -1 && line.indexOf("\x9b") === -1 ? line : stripTerminalEraseControls(line);
				}
			}
			for (let i = shared; i < count; i += 1) {
				const line = lines[i]!;
				rawSnapshot[i] = line;
				TUI.#renderCounters.eraseControlScanRows += 1;
				safe[i] =
					line.indexOf("\x1b") === -1 && line.indexOf("\x9b") === -1 ? line : stripTerminalEraseControls(line);
			}
		} else {
			for (let i = 0; i < count; i += 1) {
				const line = lines[i]!;
				rawSnapshot[i] = line;
				TUI.#renderCounters.eraseControlScanRows += 1;
				safe[i] =
					line.indexOf("\x1b") === -1 && line.indexOf("\x9b") === -1 ? line : stripTerminalEraseControls(line);
			}
		}
		this.#childSafeLinesCache.set(child, { raw: rawSnapshot, safe });
		return safe;
	}

	#findOffscreenTranscriptShift(
		previousLines: string[],
		newLines: string[],
		prevViewportTop: number,
		previousTranscriptLineCount: number,
		nextTranscriptLineCount: number,
	): { offset: number; score: number } | null {
		const oldTranscriptEnd = Math.min(previousTranscriptLineCount, previousLines.length);
		const newTranscriptEnd = Math.min(nextTranscriptLineCount, newLines.length);
		const oldVisibleStart = Math.max(0, prevViewportTop);
		const visibleTranscriptRows = oldTranscriptEnd - oldVisibleStart;
		if (prevViewportTop <= 0 || visibleTranscriptRows <= 1 || newTranscriptEnd <= oldVisibleStart) return null;
		if (previousLines[oldVisibleStart] === newLines[oldVisibleStart]) return null;
		const occurrences = new Map<string, number[]>();
		for (let row = 0; row < newTranscriptEnd; row++) {
			const line = newLines[row]!;
			let positions = occurrences.get(line);
			if (!positions) {
				positions = [];
				occurrences.set(line, positions);
			}
			if (positions.length < 65) positions.push(row);
		}
		let baseScore = 0;
		const scores = new Map<number, number>();
		const minOffset = -oldVisibleStart;
		const maxOffset = newTranscriptEnd - 1 - oldVisibleStart;
		for (let row = oldVisibleStart; row < oldTranscriptEnd; row++) {
			const oldLine = previousLines[row]!;
			if (row < newTranscriptEnd && newLines[row] === oldLine) baseScore += 1;
			const positions = occurrences.get(oldLine);
			if (!positions) continue;
			for (const position of positions) {
				const offset = position - row;
				if (offset === 0 || offset < minOffset || offset > maxOffset) continue;
				scores.set(offset, (scores.get(offset) ?? 0) + 1);
			}
		}
		const threshold = Math.max(2, Math.ceil(visibleTranscriptRows * 0.6));
		let bestOffset = 0;
		let bestScore = baseScore;
		for (const [offset, score] of scores) {
			if (score < threshold || score <= baseScore) continue;
			if (score > bestScore || (score === bestScore && Math.abs(offset) < Math.abs(bestOffset))) {
				bestScore = score;
				bestOffset = offset;
			}
		}
		return bestOffset === 0 ? null : { offset: bestOffset, score: bestScore };
	}

	#doRender(): void {
		if (this.#stopped || !this.terminalAvailable) return;
		if (this.#shell) {
			this.#renderShellFrame();
			return;
		}
		const retainedReflow = this.#retainedReflowFrame === this.#previousLines;
		if (!retainedReflow) this.#retainedReflowFrame = undefined;
		const layoutSpareValid = this.#layoutSpareValid;
		this.#layoutSpareValid = false;
		const transcriptIdentityReplaced = this.#transcriptIdentityReplaced;
		const restartViewportRepaintPending = this.#restartViewportRepaintPending;
		const resizeRenderMutationQueued = this.#resizeRenderMutationQueued;
		const widthSettleRenderQueued = this.#widthSettleRenderQueued;
		const tabWidthRepairPending = this.#tabWidthRepairPending;
		const forcedRenderQueued = this.#forcedRenderQueued;
		const frontierPreviousWidth = this.#previousWidth < 0 ? this.#forcedRenderPreviousWidth : this.#previousWidth;
		const frontierPreviousHeight = this.#previousHeight < 0 ? this.#forcedRenderPreviousHeight : this.#previousHeight;
		const transcriptRebuildPending = this.#transcriptRebuildPending;
		this.#transcriptRebuildPending = false;
		this.#resizeRenderQueued = false;
		this.#resizeRenderMutationQueued = false;
		this.#renderMutationQueued = false;
		this.#widthSettleRenderQueued = false;
		this.#tabWidthRepairPending = tabWidthRepairPending && this.#manualViewportTop !== undefined;
		this.#forcedRenderQueued = false;
		const effectiveGeometry = this.#effectiveTerminalGeometry();
		const observedColumns = effectiveGeometry.columns;
		const height = effectiveGeometry.rows;
		if (
			this.options.queryHostResize !== undefined &&
			(observedColumns !== this.#lastObservedWidth || height !== this.#lastObservedHeight)
		) {
			this.requestResizeRender();
			return;
		}
		const shellExitRender = this.#shellExitRenderPending;
		this.#shellExitRenderPending = false;
		const width =
			this.#shellExitPrimaryWidth > 0 && observedColumns === this.#shellExitStaleWidth
				? this.#shellExitPrimaryWidth
				: observedColumns;
		if (this.#shellExitPrimaryWidth > 0 && observedColumns !== this.#shellExitStaleWidth) {
			this.#shellExitStaleWidth = 0;
			this.#shellExitPrimaryWidth = 0;
		}
		const hostResizeState = this.#pendingHostResizeState;
		this.#pendingHostResizeState = undefined;
		const authoritativeHostResize = hostResizeState !== undefined;
		let viewportTop = Math.max(0, this.#maxLinesRendered - height);
		let prevViewportTop = this.#viewportTopRow;
		let hardwareCursorRow = this.#hardwareCursorRow;
		// A host may restore any cursor after leaving mode 1049. Position it
		// explicitly at the tracked row before relative differential writes so the
		// result does not depend on host save/restore or pending-wrap state.
		const shellExitCursorPrelude =
			shellExitRender && this.#usesGhosttyShellResizeModel()
				? (() => {
						const screenRow = Math.max(0, Math.min(height - 1, hardwareCursorRow - prevViewportTop));
						return { seq: `\x1b[${screenRow + 1};1H`, row: prevViewportTop + screenRow };
					})()
				: null;
		const hostPullsHistory = this.terminal.resizePullsHistory === true;
		const tmuxHostPullsHistory = hostPullsHistory;
		const hostPulledOnHeightGrowth =
			frontierPreviousHeight > 0 &&
			height > frontierPreviousHeight &&
			hardwareCursorRow === prevViewportTop + frontierPreviousHeight - 1 &&
			this.terminal.resizeReflow !== "clip" &&
			this.terminal.resizeAnchor !== "top";
		const heightGrewWithoutHostPull =
			frontierPreviousHeight > 0 &&
			height > frontierPreviousHeight &&
			this.#handoffHeight === 0 &&
			!hostPulledOnHeightGrowth;
		const computeLineDiff = (targetRow: number): number => {
			const currentScreenRow = hardwareCursorRow - prevViewportTop;
			const targetScreenRow = targetRow - viewportTop;
			return targetScreenRow - currentScreenRow;
		};

		const renderTreeStart = renderMetrics.now();
		const renderScope = this.#renderScope;
		this.#renderScope = "full";
		let renderedLines: string[] = [];
		const renderedChildren = new Map<Component, string[]>();
		let anchorFrame: ViewportAnchorFrame | null = null;
		let bodyStart = 0;
		let oldBodyStart = this.#latestBodyStart;
		let previousChildStart = 0;
		const previousLeading = this.#leadingToolRows;
		let reusedAnchor: { start: number; lines: string[] } | null = null;
		const layoutPrefixEligible =
			renderScope === "layout" &&
			this.#virtualViewport &&
			this.#previousWidth === width &&
			this.#previousWidth !== 0 &&
			this.#previousHeight === height &&
			this.overlayStack.length === 0 &&
			!this.#mouseSelectionActive &&
			this.#manualViewportTop === undefined &&
			this.#latestRaw.length > 0 &&
			this.#latestRenderedLines.length === this.#latestRaw.length &&
			// A cached spacer count is not valid after natural rows replace the transient padding.
			this.#latestRenderedFrontierSpacerLineCount === 0 &&
			this.#leadingToolRows === 0 &&
			this.#previousLines === this.#latestRenderedLines;
		let previousKittyPlacementSpans = this.#kittyPlacementSpans;
		const placementOwners = new Map<string, KittyPlacementOwner>();
		const anchorRenderFailureCountBefore = viewportAnchorRenderFailureCount;
		const prepared = this.prepareTranscriptTail(width, this.#bottomPinnedComponent);
		const pinnedChildIndex =
			this.#bottomPinnedComponent === null ? -1 : this.children.indexOf(this.#bottomPinnedComponent);
		const hasStickySuffix = pinnedChildIndex >= 0;
		let unsettledLiveTailStart: number | null = null;
		let preview: ViewportAnchorRender["preview"];
		let previewEnd = 0;
		let previewSettlementLineCount: number | null = null;
		let transcriptPreviewStart: number | undefined;
		let transcriptPreviewBacked = true;
		let alignTail = false;
		let laneOffset = this.#liveLaneOffset - this.#liveLanePadding;
		let lanePadding = 0;
		let laneWidth = width;
		for (let childIndex = 0; childIndex < this.children.length; childIndex++) {
			const child = this.children[childIndex];
			const componentRevision = child.getRenderRevision?.();
			const source = child === this.#viewportAnchorComponent ? this.#viewportOutputSource : null;
			const cached = this.#viewportAnchorRenderCache;
			const preparedChild = prepared?.get(child);
			const reuseCached =
				!preparedChild &&
				renderScope === "layout" &&
				componentRevision !== undefined &&
				source !== null &&
				cached?.component === child &&
				cached.width === width &&
				cached.componentRevision === componentRevision &&
				cached.sourceIdentity === source.identity &&
				cached.sourceRevision === source.revision;
			const rendered = reuseCached
				? cached.rendered
				: (preparedChild ?? safeRenderComponentWithViewportAnchors(child, width, "tui-child"));
			// Without a registered anchor, a retained direct child can still move
			// with its header. Only map that child when it straddles the old
			// frontier and its committed prefix is unchanged. Read before sanitizing,
			// since sanitization replaces the previous child's snapshot.
			if (transcriptRebuildPending && !this.#viewportAnchorComponent && childIndex < pinnedChildIndex) {
				const previous = this.#childSafeLinesCache.get(child)?.raw;
				const boundary = this.#nativeScrollbackViewportTop;
				if (
					previous &&
					previousChildStart < boundary &&
					previousChildStart + previous.length > boundary &&
					previousChildStart !== renderedLines.length &&
					rendered.lines.length >= boundary - previousChildStart
				) {
					const count = boundary - previousChildStart;
					let matched = 0;
					while (matched < count && previous[matched] === rendered.lines[matched]) matched++;
					if (matched === count) {
						oldBodyStart = previousChildStart;
						bodyStart = renderedLines.length;
					}
				}
				previousChildStart += previous?.length ?? 0;
			}
			const safeLines = reuseCached ? cached.safeLines : this.#sanitizeChildLines(child, rendered.lines);
			const kittyPlacements = reuseCached
				? cached.kittyPlacements
				: TERMINAL.imageProtocol === ImageProtocol.Kitty
					? rendered.lines.map(line => {
							TUI.#renderCounters.kittyPlacementReferenceRows++;
							return [...extractKittyPlacementReferences(line)];
						})
					: [];
			if (!reuseCached && componentRevision !== undefined && source !== null) {
				this.#viewportAnchorRenderCache = {
					component: child,
					width,
					componentRevision,
					sourceIdentity: source.identity,
					sourceRevision: source.revision,
					rendered,
					safeLines,
					kittyPlacements,
				};
			}
			renderedChildren.set(child, safeLines);
			const childStart = renderedLines.length;
			if (rendered.laneWidth !== undefined) {
				laneWidth = rendered.laneWidth;
				lanePadding = rendered.lanePadding ?? 0;
				laneOffset = childStart + (reusedAnchor?.lines.length ?? 0) + (rendered.lanePadding ?? 0);
			}
			if (childIndex < pinnedChildIndex && safeLines.length && rendered.alignTail) {
				alignTail = true;
			}
			if (rendered.preview && (!hasStickySuffix || childIndex < pinnedChildIndex)) {
				const offset = childStart + (reusedAnchor?.lines.length ?? 0);
				if (!preview) laneOffset = offset + (rendered.lanePadding ?? 0);
				if (child === this.#viewportAnchorComponent) {
					transcriptPreviewStart = offset + rendered.preview.start;
					transcriptPreviewBacked = rendered.preview.backed !== false;
				}
				previewEnd = offset + safeLines.length;
				const previousPreview = preview;
				const childPreviewRows =
					rendered.preview.compact.length > 0 ? rendered.preview.compact : safeLines.slice(rendered.preview.start);
				preview = {
					start: previousPreview?.start ?? offset + rendered.preview.start,
					compact: previousPreview ? previousPreview.compact.concat(childPreviewRows) : childPreviewRows,
					rewind: previousPreview?.rewind ?? rendered.preview.rewind,
					paddingDelta: previousPreview?.paddingDelta ?? rendered.preview.paddingDelta,
					backed: previousPreview?.backed !== false && rendered.preview.backed !== false,
					...(previousPreview?.mayDisappear === true || rendered.preview.mayDisappear === true
						? { mayDisappear: true }
						: {}),
				};
			} else if (preview && safeLines.length > 0 && (!hasStickySuffix || childIndex < pinnedChildIndex)) {
				preview = undefined;
			}
			if (
				unsettledLiveTailStart === null &&
				child !== this.#bottomPinnedComponent &&
				(!hasStickySuffix || childIndex < pinnedChildIndex) &&
				child.isTranscriptSettled?.() === false
			) {
				unsettledLiveTailStart = childStart;
			}
			if (child === this.#viewportAnchorComponent) bodyStart = childStart;
			if (child === this.#viewportAnchorComponent && rendered.anchors.some(anchor => anchor !== null)) {
				anchorFrame = { startRow: childStart, anchors: rendered.anchors };
			}
			const owner: KittyPlacementOwner = hasStickySuffix && childIndex >= pinnedChildIndex ? "suffix" : "transcript";
			if (layoutPrefixEligible && reuseCached) {
				reusedAnchor = { start: childStart, lines: safeLines };
				if (TERMINAL.imageProtocol === ImageProtocol.Kitty) {
					for (let lineIndex = 0; lineIndex < rendered.lines.length; lineIndex++) {
						const placements = kittyPlacements[lineIndex];
						if (placements !== undefined) {
							for (const placement of placements) {
								placementOwners.set(this.#kittyPlacementKey(placement), owner);
							}
						}
					}
				}
				continue;
			}
			for (let lineIndex = 0; lineIndex < rendered.lines.length; lineIndex++) {
				const placements = kittyPlacements[lineIndex];
				if (placements !== undefined) {
					for (const placement of placements) {
						placementOwners.set(this.#kittyPlacementKey(placement), owner);
					}
				}
				renderedLines.push(safeLines[lineIndex] ?? rendered.lines[lineIndex]!);
				if (renderScope === "layout") TUI.#renderCounters.layoutAssemblyRows += 1;
			}
		}
		const anchorRenderFailed = viewportAnchorRenderFailureCount !== anchorRenderFailureCountBefore;
		const initialRender = this.#previousLines.length === 0 && this.#maxLinesRendered === 0;
		// A failed renderer can precede settled siblings, so even a valid tail
		// preview cannot prove which rows are safe to admit. Retry the whole
		// transcript on recovery, including children with unchanged revisions.
		const failedAdmission = anchorRenderFailed && (initialRender || this.#liveTailActive);
		// Until the first successful paint, none of the displayed siblings
		// may be scrolled into history by a height reduction. Re-trim every
		// failing frame and keep its terminal cursor off the lower margin.
		const diagnosticPage = failedAdmission && (initialRender || this.#liveTailBaselineViewportTop === 0);
		if (failedAdmission) {
			this.#viewportAnchorRenderCache = undefined;
			preview = undefined;
			transcriptPreviewStart = undefined;
			transcriptPreviewBacked = true;
		}
		const liveTailPresent = unsettledLiveTailStart !== null || failedAdmission;
		this.#latestHasLiveTail = liveTailPresent;
		const wasLiveTailActive = this.#liveTailActive;
		const settlingLiveTail = wasLiveTailActive && !liveTailPresent;
		const frameLineCount = renderedLines.length + (reusedAnchor?.lines.length ?? 0);
		let sourceTranscriptLineCount = hasStickySuffix
			? this.children
					.slice(0, pinnedChildIndex)
					.reduce((count, child) => count + this.#pinnedChildLines(child, renderedChildren).length, 0)
			: frameLineCount;
		this.#viewportAnchorFrame = anchorFrame;
		if (renderMetrics.enabled) renderMetrics.recordHelper("renderTree", renderMetrics.now() - renderTreeStart);
		let suffixRowCount = 0;
		if (hasStickySuffix) {
			for (let index = pinnedChildIndex; index < this.children.length; index++) {
				suffixRowCount += this.#pinnedChildLines(this.children[index]!, renderedChildren).length;
			}
		}
		const anchoredBody =
			hasStickySuffix && this.#viewportOutputSource && this.#viewportAnchorComponent && !this.#clearOnShrinkReplays()
				? renderedChildren.get(this.#viewportAnchorComponent)
				: undefined;
		const layoutPrefixBlocked =
			hasStickySuffix && (suffixRowCount > height || (height > 0 && frameLineCount < height));

		// Width/height change detection (used for normalization reuse and repaint decisions).
		const widthChanged = this.#previousWidth !== 0 && this.#previousWidth !== width;
		const widthMetadataChanged = this.#previousWidth > 0 && this.#previousWidth !== width;
		if (widthMetadataChanged) {
			// Emitted widths are viewport-dependent for truncated rows. The no-repair
			// resize path reuses the latest frame during repaint, so discard carried
			// width metadata before any differential guard reads it.
			this.#lineEmitWidthCache.clear();
		}
		const heightChanged = this.#previousHeight !== 0 && this.#previousHeight !== height;
		// A compact pinned frame can leave the cursor on the bottom row. On height
		// growth some hosts pull history back into view and others leave it committed.
		// Rebuild on that resize event rather than guessing the new native frontier.
		const ambiguousHeightGrowth =
			this.#clearOnShrinkReplays() &&
			this.#compactReplayFrontier &&
			hasStickySuffix &&
			frontierPreviousHeight > 0 &&
			height > frontierPreviousHeight &&
			prevViewportTop > 0 &&
			this.#hardwareCursorRow - prevViewportTop === frontierPreviousHeight - 1;
		let coalescedWidthAppend = false;
		const VIEWPORT_NORMALIZE_OVERSCAN = TUI.#viewportNormalizeOverscan;
		let newLines = renderedLines;
		let rawLines = renderedLines;
		let cursorPos: { row: number; col: number } | null = null;
		const visibleHardwareCursor = () => cursorPos !== null && (this.#showHardwareCursor || this.#imeCursorActive);
		let diffStart = 0;
		let usedWindowNormalize = false;
		let stitched = false;
		let frontierSpacerLineCount = 0;
		let earlyHostResize: HostHistoryFrameMap | undefined;
		let retainedFrontierContraction = false;
		let strandedContraction = false;
		let suffixOnlyContraction = false;
		let leading = 0;
		let frameAnchorProvenance: Omit<RawAnchorProvenance, "raw"> | undefined;
		if (
			reusedAnchor !== null &&
			layoutPrefixEligible &&
			!layoutPrefixBlocked &&
			!liveTailPresent &&
			!wasLiveTailActive
		) {
			const reused = this.#reuseCachedLayoutPrefix(
				width,
				height,
				renderedLines.slice(0, reusedAnchor.start),
				reusedAnchor.lines,
				renderedLines.slice(reusedAnchor.start),
				layoutSpareValid,
			);
			if (reused !== null) {
				stitched = true;
				newLines = reused.newLines;
				rawLines = reused.rawLines;
				cursorPos = reused.cursorPos;
				diffStart = reused.diffStart;
				usedWindowNormalize = true;
				frontierSpacerLineCount = this.#latestRenderedFrontierSpacerLineCount;
				frameAnchorProvenance = reused.anchorProvenance;
			}
		}
		// A second split can move the entire archive to a different row count.
		// Compare the old mask and old body before remapping the frontier.
		let bodyEndArchived =
			!transcriptRebuildPending &&
			!transcriptIdentityReplaced &&
			this.#liveOverlapEnd > 0 &&
			this.#liveOverlapEnd === this.#manualTranscriptLineCount;
		if (!stitched) {
			this.#layoutSpareRaw = null;
			this.#layoutSpareRendered = null;
			if (reusedAnchor !== null) {
				if (renderScope === "layout") TUI.#renderCounters.layoutAssemblyRows += reusedAnchor.lines.length;
				const anchorLineCount = reusedAnchor.lines.length;
				const merged = new Array<string>(renderedLines.length + anchorLineCount);
				for (let index = 0; index < reusedAnchor.start; index++) merged[index] = renderedLines[index]!;
				for (let index = 0; index < anchorLineCount; index++) {
					merged[reusedAnchor.start + index] = reusedAnchor.lines[index]!;
				}
				const afterCount = renderedLines.length - reusedAnchor.start;
				for (let index = 0; index < afterCount; index++) {
					merged[reusedAnchor.start + anchorLineCount + index] = renderedLines[reusedAnchor.start + index]!;
				}
				renderedLines = merged;
			}
			newLines = this.#constrainPinnedSuffix(renderedLines, height, renderedChildren);
			// Folding a completed card above a running tool changes the logical
			// coordinates of the frontier, not the terminal's existing history.
			// Keep the expanded frame by reference: reopening the same card must
			// not admit its already recorded rows (or preceding replies) twice.
			if (transcriptRebuildPending) {
				// A rebuilt transcript isn't a fold of the previous live card.
				this.#foldedHistory = undefined;
				this.#liveOverlapEnd = 0;
			}
			// Shrinking below the hardware cursor already displaced rows into
			// history. Count those in the old coordinates before mapping a fold
			// or rebuild; never count leading padding or a transient preview.
			const temporaryBottomChromeOpen =
				this.#temporaryBottomChromeIsRequested() && this.#temporaryBottomChromeBaseLineCount !== undefined;
			const reviewingHistory =
				this.#manualViewportTop !== undefined || this.overlayStack.length > 0 || temporaryBottomChromeOpen;
			if (transcriptRebuildPending || transcriptIdentityReplaced) this.#archivedMasks = [];
			const overlap = Math.max(0, this.#liveOverlapEnd - prevViewportTop);
			const oldBottom = prevViewportTop + frontierPreviousHeight - 1;
			// psmux grows and clips at the bottom without moving history in either direction.
			const fixedTop = this.terminal.resizeAnchor === "top";
			const narrowerReflow =
				anchoredBody &&
				!this.#mayClipOnResize() &&
				width < frontierPreviousWidth &&
				!reviewingHistory &&
				!transcriptRebuildPending;
			// A terminal growing with its cursor at the bottom restores physical
			// history rows first. Reconcile in old coordinates before width mapping.
			if (
				!authoritativeHostResize &&
				anchoredBody &&
				(!reviewingHistory || temporaryBottomChromeOpen) &&
				!initialRender &&
				!this.#handoffHeight &&
				!fixedTop &&
				this.terminal.resizeReflow !== "clip" &&
				frontierPreviousHeight > 0 &&
				height > frontierPreviousHeight
			) {
				const growth = height - frontierPreviousHeight;
				if (hardwareCursorRow === oldBottom && (!narrowerReflow || this.terminal.reflowCursorLine === true)) {
					// The host pulls recent body rows, then any archived blanks,
					// then older text. Only text moves the admission boundary.
					let remaining = growth;
					let frontier = this.#nativeScrollbackViewportTop;
					for (let mask = this.#archivedMasks.at(-1); mask && remaining > 0; mask = this.#archivedMasks.at(-1)) {
						const newer = Math.min(remaining, Math.max(0, frontier - mask.row));
						frontier -= newer;
						remaining -= newer;
						const blanks = Math.min(mask.rows, remaining);
						mask.rows -= blanks;
						remaining -= blanks;
						if (mask.rows) break;
						this.#archivedMasks.pop();
					}
					this.#nativeScrollbackViewportTop = Math.max(0, frontier - remaining);
				} else if (
					(width > frontierPreviousWidth || (narrowerReflow && hardwareCursorRow < oldBottom)) &&
					frontierPreviousHeight < this.#ownedTerminalRows &&
					this.#nativeScrollbackViewportTop > 0 &&
					!retainedReflow &&
					!this.#mayClipOnResize()
				) {
					// A split can pull more history than the masked rows. Move from
					// the old cursor: IND consumes unused space below the old page
					// before scrolling any pulled rows back. Full reflow can also
					// move the cursor up; only masked cells are safe to overshoot.
					// The repaint handles the remaining growth beyond our owned rows.
					const within = Math.min(height, this.#ownedTerminalRows) - frontierPreviousHeight;
					const masked =
						width > frontierPreviousWidth && this.terminal.resizeReflow === "all" ? Math.min(within, overlap) : 0;
					const down = oldBottom - hardwareCursorRow + masked;
					const move = down > 0 ? `\x1b[${down}B` : "";
					if (!this.#beginScrollbackFrame() || !this.#writeTerminal(move + "\r\x1bD".repeat(within))) return;
					// The repaint must not move down from the old IME anchor a
					// second time when extending past the previously owned rows.
					this.#hardwareCursorRow = oldBottom + within;
				}
			}
			// On a height-only cut Herdr keeps the border below the IME cursor,
			// even before the first mask. A narrower pane reflows separately.
			const retainedBottom =
				this.terminal.resizeAnchor === "bottom" &&
				(width === frontierPreviousWidth || (width > frontierPreviousWidth && overlap > 0))
					? oldBottom
					: hardwareCursorRow;
			const maskBoundary = this.#nativeScrollbackViewportTop;
			const maskPrefix = this.#partialLaneRow?.prefix;
			let archivedBlanks = 0;
			if (
				!authoritativeHostResize &&
				!reviewingHistory &&
				(wasLiveTailActive || transcriptRebuildPending || anchoredBody) &&
				(frontierPreviousWidth === width || anchoredBody) &&
				!fixedTop &&
				frontierPreviousHeight > height &&
				retainedBottom >= prevViewportTop + height
			) {
				archivedBlanks = Math.min(overlap, retainedBottom + 1 - height - prevViewportTop);
				const displacedTop = Math.min(
					this.#livePreviewStart ?? this.#manualTranscriptLineCount - previousLeading,
					retainedBottom + 1 - height - previousLeading,
				);
				// A preview filling the screen displaces no settled rows. Its
				// start is not evidence that the hidden body entered history.
				if (displacedTop > prevViewportTop - previousLeading && displacedTop > this.#nativeScrollbackViewportTop) {
					this.#nativeScrollbackViewportTop = displacedTop;
					if (wasLiveTailActive) this.#liveTailBaselineViewportTop = displacedTop;
					this.#partialLaneRow = undefined;
				}
			}
			// Account for host reflow in the OLD coordinates, before either the
			// running-card lane or the settled body maps its admitted prefix.
			if (narrowerReflow && !authoritativeHostResize) {
				const hostPulled =
					height > frontierPreviousHeight &&
					hardwareCursorRow === oldBottom &&
					this.terminal.reflowCursorLine === true;
				const displaced = this.#displacedViewportRows(
					frontierPreviousWidth,
					width,
					frontierPreviousHeight,
					height,
					hardwareCursorRow,
				);
				if (hostPulled && displaced.pulledRows) {
					displaced.row = Math.max(0, displaced.row - displaced.pulledRows);
					displaced.pulledRows = undefined;
				}
				// A pulled physical line may be only one fragment of an archived
				// row. Return it intact instead of subtracting a whole logical row.
				if (
					displaced.pulledRows &&
					!hostPulled &&
					(!this.#beginScrollbackFrame() || !this.#writeTerminal("\r\x1bD".repeat(displaced.pulledRows)))
				)
					return;
				archivedBlanks = Math.max(archivedBlanks, Math.min(overlap, displaced.row - prevViewportTop));
				const limit = this.#livePreviewStart ?? oldBodyStart + this.#latestBodyRows;
				const row = Math.min(limit, displaced.row - previousLeading);
				if (
					row >= oldBodyStart &&
					(displaced.row < prevViewportTop ||
						row > this.#nativeScrollbackViewportTop ||
						(row === this.#nativeScrollbackViewportTop && displaced.prefix))
				) {
					let admitted = row;
					if (row < limit && displaced.trailingRows) {
						if (!this.#beginScrollbackFrame() || !this.#scrollPhysicalRows(height, displaced.trailingRows))
							return;
						admitted++;
					}
					bodyEndArchived = admitted === limit && this.#livePreviewStart === undefined;
					this.#nativeScrollbackViewportTop = admitted;
					if (wasLiveTailActive) this.#liveTailBaselineViewportTop = admitted;
					this.#partialLaneRow =
						admitted === row && row < limit && displaced.prefix ? { row, prefix: displaced.prefix } : undefined;
				}
			}
			if (archivedBlanks > 0 && !this.#mayClipOnResize() && !this.#handoffHeight) {
				const last = this.#archivedMasks.at(-1);
				if (last?.row === maskBoundary && last.prefix === maskPrefix) last.rows += archivedBlanks;
				else this.#archivedMasks.push({ row: maskBoundary, prefix: maskPrefix, rows: archivedBlanks });
			}
			if (
				wasLiveTailActive &&
				!transcriptRebuildPending &&
				this.#livePreviewStart !== undefined &&
				!reviewingHistory
			) {
				const prefix = preview?.start ?? sourceTranscriptLineCount;
				const removed = this.#livePreviewStart - prefix;
				// Changing the IRC lane rewraps the same transcript without a
				// terminal resize. Translate the frontier in both directions;
				// a longer wrapped prefix is not newly appended output.
				const laneChanged = this.#liveLaneWidth !== laneWidth || this.#liveLanePadding !== lanePadding;
				if (laneChanged) {
					// Match only the previously admitted left-lane text. Rows below
					// that boundary can wrap independently, and the IRC column is not
					// part of the conversation. Never skip an entire partially seen row.
					const oldTop = this.#liveTailBaselineViewportTop;
					const partial = this.#partialLaneRow;
					this.#partialLaneRow = undefined;
					const previousOffset = widthChanged ? 0 : this.#liveLaneOffset;
					if (oldTop <= previousOffset && !partial) {
						if (this.#liveLanePadding !== lanePadding) {
							this.#liveTailBaselineViewportTop = laneOffset;
							this.#nativeScrollbackViewportTop = laneOffset;
						}
					} else {
						const previous = restartViewportRepaintPending
							? this.#restartDurableRawLines
							: this.#liveAdmissionRows;
						const admitted = {
							rows: previous,
							offset: previousOffset,
							top: oldTop,
							width: this.#liveLaneWidth ?? width,
						};
						const mapped = mapLaneHistory(
							admitted,
							{ rows: newLines, offset: widthChanged ? 0 : laneOffset, top: prefix, width: laneWidth },
							partial?.prefix,
							this.#livePreviewStart,
						);
						// A fold can coincide with the pane toggle. Retain the expanded
						// evidence even though the current frame cannot represent it.
						if (!mapped.complete && preview) this.#foldedHistory ??= admitted;
						// Reopening may also coincide with a lane change. Prefer the
						// expanded snapshot only when it actually matches the new frame.
						const restored =
							this.#foldedHistory && this.#foldedHistory !== admitted
								? mapLaneHistory(this.#foldedHistory, {
										rows: newLines,
										offset: laneOffset,
										top: prefix,
										width: laneWidth,
									})
								: undefined;
						// Only matching rows are evidence of prior admission. A guessed
						// viewport top could skip a long newly settled result.
						const frontier = restored && restored.row > mapped.row ? restored : mapped;
						const row = frontier.row;
						if (frontier.prefix) this.#partialLaneRow = { row, prefix: frontier.prefix };
						this.#liveTailBaselineViewportTop = row;
						this.#nativeScrollbackViewportTop = row;
					}
				} else if (removed < 0 && !this.#foldedHistory && preview) {
					// Only expansion before the boundary shifts it. A later card can
					// expand independently, so the total height delta is an upper bound.
					const oldTop = this.#liveTailBaselineViewportTop;
					const previous = this.#liveAdmissionRows;
					const sameRow = (row: number, shift: number) =>
						previous[row] === newLines[row + shift] ||
						laneText(previous[row], laneWidth) === laneText(newLines[row + shift], laneWidth);
					if (
						oldTop > laneOffset &&
						previous.length >= this.#livePreviewStart &&
						oldTop <= this.#livePreviewStart
					) {
						let unchanged = oldTop;
						while (unchanged > laneOffset && sameRow(unchanged - 1, 0)) unchanged--;
						if (unchanged > laneOffset) {
							// Compare at most one screen on each side. Prefer the smaller
							// displacement on ties so repeated rows cannot hide unseen text.
							// When the boundary is inside a repeated run, use the start of
							// that run to distinguish otherwise identical neighborhoods.
							let runStart = oldTop - 1;
							while (runStart > laneOffset && previous[runStart - 1] === previous[oldTop - 1]) runStart--;
							const first = Math.max(laneOffset, oldTop - height);
							const last = Math.min(this.#livePreviewStart, oldTop + height);
							let best = 0;
							let shift = 0;
							for (let delta = 1; delta <= -removed; delta++) {
								if (!sameRow(oldTop - 1, delta) || (oldTop < last && !sameRow(oldTop, delta))) continue;
								let end = oldTop;
								while (end < last && sameRow(end, delta)) end++;
								let start = oldTop - 1;
								while (start > first && sameRow(start - 1, delta)) start--;
								const aligned = runStart > laneOffset && sameRow(runStart - 1, delta);
								const score = end - start + (aligned ? 1 : 0);
								if (score > best) {
									best = score;
									shift = delta;
								}
								if (end === last && start === first && (aligned || runStart > first)) break;
							}
							this.#liveTailBaselineViewportTop += shift;
							this.#nativeScrollbackViewportTop = this.#liveTailBaselineViewportTop;
							if (this.#partialLaneRow) this.#partialLaneRow.row += shift;
						}
					}
				} else if (removed > 0 && !this.#foldedHistory) {
					this.#foldedHistory = {
						rows: this.#liveAdmissionRows,
						top: this.#liveTailBaselineViewportTop,
						width: laneWidth,
						offset: laneOffset,
					};
				}
				if (this.#foldedHistory && removed !== 0 && !laneChanged) {
					const { rows, top, width: oldWidth } = this.#foldedHistory;
					let shared = 0;
					if (oldWidth === laneWidth && this.#foldedHistory.offset === laneOffset) {
						while (shared < top && shared < prefix && rows[shared] === newLines[shared]) shared++;
					} else {
						const mapped = mapLaneHistory(this.#foldedHistory, {
							rows: newLines,
							offset: laneOffset,
							top: prefix,
							width: laneWidth,
						});
						shared = mapped.row;
						if (mapped.prefix) this.#partialLaneRow = { row: shared, prefix: mapped.prefix };
					}
					this.#liveTailBaselineViewportTop = Math.max(
						shared,
						this.#liveTailBaselineViewportTop - Math.max(0, removed),
					);
					this.#nativeScrollbackViewportTop = this.#liveTailBaselineViewportTop;
				}
			}
			if (failedAdmission) {
				// Bottom-retaining hosts can archive the top rows even with the cursor
				// parked at home. Keep the last proven visible prefix at the frontier,
				// deferring inserted rows until recovery instead of painting over it.
				const baseline = this.#liveTailBaselineViewportTop;
				let bound = baseline;
				if (this.terminal.resizeAnchor === "bottom" && !diagnosticPage && this.#manualViewportTop === undefined) {
					const limit = Math.min(this.#livePreviewStart ?? baseline, baseline + height - suffixRowCount - 1);
					while (bound < limit && bound < newLines.length && this.#liveAdmissionRows[bound] === newLines[bound])
						bound++;
					const overflow = newLines.length - height - baseline;
					if (overflow > 0 && bound > baseline) {
						// Keep transient diagnostics next to the pinned suffix, away from
						// the top edge a bottom-retaining host archives on shrink.
						const tail = newLines.slice(bound, newLines.length - suffixRowCount);
						const capacity = tail.length - overflow;
						const errors = tail.filter(line => line.startsWith(renderErrorPrefix)).slice(-capacity);
						const visible = tail.slice(overflow).filter(line => !line.startsWith(renderErrorPrefix));
						newLines.splice(bound, tail.length, ...visible.slice(0, capacity - errors.length), ...errors);
						sourceTranscriptLineCount -= overflow;
						anchorFrame = null;
						this.#viewportAnchorFrame = null;
					}
				}
				this.#livePreviewStart = bound;
			} else {
				this.#livePreviewStart = preview?.start ?? transcriptPreviewStart;
			}
			this.#liveLaneWidth = laneWidth;
			this.#liveLaneOffset = laneOffset;
			this.#liveLanePadding = lanePadding;
			// A growing preview must not cover rows that are not yet in terminal
			// history. Reserve a row per running tool, never a screenful
			// of temporary output that would strand spacers on contraction.
			// On the first paint even a move-hook error is a preview. When the
			// footer fills the screen it has no visible rows and no durable ones.
			const initialUnbacked = initialRender && preview?.backed === false;
			if (
				preview &&
				preview.compact.length > 0 &&
				(initialUnbacked || !this.#clearOnShrinkReplays()) &&
				this.#manualViewportTop === undefined &&
				newLines.length > height + this.#nativeScrollbackViewportTop &&
				preview.start < previewEnd &&
				(initialUnbacked || suffixRowCount < height)
			) {
				const start = preview.start - (preview.rewind ?? 0);
				const count = previewEnd - start;
				const rewindRows = Math.min(preview.compact.length, Math.max(0, preview.rewind ?? 0));
				const rewoundRows = preview.compact.slice(0, rewindRows);
				const livePreviewRows = preview.compact.slice(rewindRows);
				const maxPreviewRows = Math.max(0, height - suffixRowCount);
				const compactRows = rewoundRows.concat(
					livePreviewRows.length > maxPreviewRows
						? livePreviewRows.slice(livePreviewRows.length - maxPreviewRows)
						: livePreviewRows,
				);
				// Compact rows are separate from the sanitized child lines and may
				// include recomposed historical output from the adjacent pane.
				TUI.#renderCounters.eraseControlScanRows += compactRows.length;
				const rowsAfterPreview = Math.max(0, newLines.length - previewEnd);
				newLines.splice(start, count, ...compactRows.map(stripTerminalEraseControls));
				if (preview.mayDisappear) previewSettlementLineCount = preview.start + rowsAfterPreview;
				sourceTranscriptLineCount -= count - compactRows.length;
				// Bottom alignment can add padding when the live card shrinks.
				// Keep the admitted prefix in the coordinates of the actual frame.
				const delta = preview.paddingDelta ?? 0;
				if (
					anchorFrame &&
					preview.start >= anchorFrame.startRow &&
					preview.start < anchorFrame.startRow + anchorFrame.anchors.length
				) {
					// The compact status replaces the preview, not an anchored chat row.
					// Retain only the preceding anchors at their painted positions.
					anchorFrame = {
						startRow: anchorFrame.startRow + delta,
						anchors: anchorFrame.anchors.slice(0, preview.start - anchorFrame.startRow),
					};
					this.#viewportAnchorFrame = anchorFrame;
				}
				if (delta) {
					this.#liveLaneOffset += delta;
					this.#liveLanePadding += delta;
					preview.start += delta;
					this.#livePreviewStart = preview.start;
					if (wasLiveTailActive) {
						this.#liveTailBaselineViewportTop += delta;
						this.#nativeScrollbackViewportTop += delta;
						if (this.#partialLaneRow) this.#partialLaneRow.row += delta;
					}
				}
			}
			if (preview?.mayDisappear && previewSettlementLineCount === null && previewEnd > preview.start) {
				previewSettlementLineCount = preview.start + Math.max(0, newLines.length - previewEnd);
			}
			// The first full paint scrolls every offscreen row into native history.
			// Paint just the visible page so settlement starts at row zero.
			let diagnosticSliced = false;
			if (diagnosticPage && newLines.length > height) {
				diagnosticSliced = true;
				const hidden = newLines.length - height;
				newLines = newLines.slice(hidden);
				sourceTranscriptLineCount -= hidden;
				if (anchorFrame) {
					anchorFrame = {
						startRow: Math.max(0, anchorFrame.startRow - hidden),
						anchors: anchorFrame.anchors.slice(Math.max(0, hidden - anchorFrame.startRow)),
					};
					this.#viewportAnchorFrame = anchorFrame;
				}
			}
			// Manual history also caches the next live frame. Apply short-card
			// alignment before recording its cursor, anchors and selection so the
			// first followLiveViewport paint uses the same geometry as the next tick.
			const shortTool =
				newLines.length < height &&
				(alignTail ||
					liveTailPresent ||
					settlingLiveTail ||
					(anchoredBody &&
						(this.#inspectionSource || this.#nativeScrollbackViewportTop > 0 || previousLeading > 0)));
			// Map the authoritative tmux history before padding the live viewport, so
			// spare rows can go below the transcript instead of above its continuation.
			if (
				hostResizeState &&
				anchoredBody &&
				!shortTool &&
				!this.overlayStack.length &&
				this.#manualViewportTop === undefined &&
				!this.#temporaryBottomChromeIsRequested() &&
				this.#temporaryBottomChromeBaseLineCount === undefined
			) {
				earlyHostResize = mapHostHistoryToFrame(
					newLines,
					hostResizeState.historyLines,
					leading,
					sourceTranscriptLineCount,
					{
						previousLines: this.#latestRenderedLines,
						previousFrontier: this.#nativeScrollbackViewportTop,
						historySize: hostResizeState.historySize,
						height,
						fallbackFrontier: this.#nativeScrollbackViewportTop,
					},
				);
			}
			if (hasStickySuffix && height > 0 && (this.#manualViewportTop === undefined || shortTool)) {
				// Rebuilds start at their new transcript frontier. Forced redraws use the
				// captured rendered dimensions rather than their -1 invalidation sentinels.
				// clearOnShrink replays the whole frame on contraction instead; spacer rows
				// would otherwise stay on screen as a blank gap above the pinned component.
				const clearOnShrinkReplays = this.#clearOnShrinkReplays();
				const unpaddedViewportTop = Math.max(0, newLines.length - height);
				// Compare real suffix heights. A previous frame's transient padding isn't an editor resize.
				suffixOnlyContraction =
					wasLiveTailActive &&
					!widthChanged &&
					!heightChanged &&
					!clearOnShrinkReplays &&
					unpaddedViewportTop < prevViewportTop &&
					suffixRowCount < this.#manualSuffixLineCount &&
					sourceTranscriptLineCount >= this.#manualTranscriptLineCount;
				const preserveLiveFrontier =
					!clearOnShrinkReplays &&
					!liveTailPresent &&
					!settlingLiveTail &&
					!ambiguousHeightGrowth &&
					!transcriptIdentityReplaced &&
					!transcriptRebuildPending &&
					frontierPreviousWidth === width &&
					(frontierPreviousHeight === height || this.#viewportRepaintHost());
				// A retained-frontier contraction must stay on the viewport-only path so
				// default (clearOnShrink off) hosts preserve committed scrollback. Keep the
				// frontier padding and let the viewport repaint below fill or clear rows.
				retainedFrontierContraction =
					preserveLiveFrontier &&
					!heightChanged &&
					frontierPreviousHeight === height &&
					prevViewportTop > 0 &&
					newLines.length < this.#latestRenderedLines.length - this.#latestRenderedFrontierSpacerLineCount;
				// A stranded contraction would otherwise repaint the whole live viewport as frontier
				// padding. Drop the frontier padding for it so the transcript tail stays visible;
				// the viewport-only repaint below still preserves native scrollback.
				// Likewise when only the pinned suffix shrank (a closed popup, a cleared draft):
				// the transcript is intact, so show its tail instead of a gap.
				suffixOnlyContraction ||=
					retainedFrontierContraction && sourceTranscriptLineCount >= this.#manualTranscriptLineCount;
				strandedContraction =
					retainedFrontierContraction && (suffixOnlyContraction || sourceTranscriptLineCount <= prevViewportTop);
				// Live output always paints the natural tail. The scrollback frontier
				// limits admission, not the rows available to the painter.
				let minimumLineCount =
					preserveLiveFrontier && !strandedContraction && !alignTail && !anchoredBody
						? prevViewportTop + height
						: height;
				// tmux pulls rows out of history when a pane grows and pushes them in
				// when it shrinks. Keep the live viewport starting at the first row
				// after the committed history; if the frame is shorter than that,
				// pad the spare rows directly above the pinned composer instead of
				// leaving blank rows between history and the continuation.
				if (
					tmuxHostPullsHistory &&
					anchoredBody &&
					!shortTool &&
					this.#manualViewportTop === undefined &&
					!this.#temporaryBottomChromeIsRequested() &&
					this.#temporaryBottomChromeBaseLineCount === undefined
				) {
					const frontier = Math.min(
						sourceTranscriptLineCount,
						earlyHostResize?.frontier ?? this.#nativeScrollbackViewportTop,
					);
					minimumLineCount = Math.max(minimumLineCount, frontier + height);
				}
				if (shortTool) {
					// A short tool belongs next to the composer, not at the top of an empty screen.
					leading = height - newLines.length;
					newLines = [...Array<string>(leading).fill(""), ...newLines];
					sourceTranscriptLineCount += leading;
					if (anchorFrame) {
						anchorFrame = { ...anchorFrame, startRow: anchorFrame.startRow + leading };
						this.#viewportAnchorFrame = anchorFrame;
					}
				}
				const padded = this.#padBeforeBottomPinnedComponent(
					newLines,
					minimumLineCount,
					newLines.length - sourceTranscriptLineCount,
				);
				newLines = padded.lines;
				frontierSpacerLineCount = padded.insertedBlankRows;
			}
			const shift = leading - this.#leadingToolRows;
			if (shift !== 0) {
				// Selection endpoints can share an object with the drag anchor.
				const move = (point: MouseSelectionPoint | null): MouseSelectionPoint | null =>
					point && { line: Math.max(0, point.line + shift), column: point.column };
				this.#mouseSelectionAnchor = move(this.#mouseSelectionAnchor);
				this.#mouseSelectionStart = move(this.#mouseSelectionStart);
				this.#mouseSelectionEnd = move(this.#mouseSelectionEnd);
				this.#mousePressPoint = move(this.#mousePressPoint);
				this.#lastClickPoint = move(this.#lastClickPoint);
				this.#leadingToolRows = leading;
			}
			// Composite overlays into the rendered lines (before differential compare)
			if (this.overlayStack.length > 0) {
				newLines = this.#compositeOverlays(newLines, width, height, placementOwners);
			}
			// Extract cursor position (marker must be found before diff comparison)
			cursorPos = this.#extractCursorPosition(newLines, height);
			if (failedAdmission) cursorPos = null;
			newLines = this.#applyMouseSelection(newLines);
			// Terminate every non-image line so the latest frame mirrors emitted bytes
			// (closes SGR + OSC 8 hyperlink state). Must run after cursor extraction
			// because the marker is embedded mid-line, and before any diff/full render
			// path so cache comparisons stay byte-accurate.
			// Reassigned below, never mutated in place -- a reference is the snapshot.
			rawLines = newLines;
			const cachedAnchor = this.#viewportAnchorRenderCache;
			if (
				this.#viewportAnchorComponent !== null &&
				cachedAnchor !== undefined &&
				renderedChildren.get(this.#viewportAnchorComponent) === cachedAnchor.safeLines &&
				preview === undefined &&
				!diagnosticSliced &&
				leading === 0 &&
				frontierSpacerLineCount === 0 &&
				!(hasStickySuffix && suffixRowCount > height) &&
				this.overlayStack.length === 0 &&
				!this.#mouseSelectionActive
			) {
				frameAnchorProvenance = {
					anchorStart: bodyStart,
					anchorLines: cachedAnchor.safeLines,
					anchorCleanEnd: Math.min(
						bodyStart + cachedAnchor.safeLines.length,
						Math.max(0, rawLines.length - height),
					),
				};
			}
			diffStart = 0;
			usedWindowNormalize = false;
			// Normalize/truncate lines for emission. The virtual viewport is default-on;
			// PI_TUI_VIRTUAL_VIEWPORT=0 opts out. When enabled, reuse the previous frame's
			// normalized prefix when the off-screen raw prefix is unchanged (raw value equality
			// short-circuit for cached components), so only the visible window is
			// re-normalized and the diff starts at the window. Output is byte-identical to the
			// full path (reused entries are deterministic normalizations of identical raw lines).
			if (
				this.#virtualViewport &&
				!widthChanged &&
				this.#latestRaw.length > 0 &&
				this.#latestRenderedLines.length === this.#latestRaw.length
			) {
				const winTop = Math.max(0, rawLines.length - height - VIEWPORT_NORMALIZE_OVERSCAN);
				if (winTop <= this.#latestRenderedLines.length && winTop <= this.#latestRaw.length) {
					let stable = true;
					for (let i = 0; i < winTop; i++) {
						if (renderScope === "layout") TUI.#renderCounters.layoutOffscreenPrefixCompares += 1;
						if (rawLines[i] !== this.#latestRaw[i]) {
							stable = false;
							break;
						}
					}
					if (stable) {
						const windowed = this.#latestRenderedLines.slice(0, winTop);
						for (let i = winTop; i < rawLines.length; i++) {
							windowed.push(rawLines[i]!);
						}
						this.#normalizeLinesForEmit(windowed, width, winTop);
						this.#trimLineCachesForRender(rawLines.length);
						newLines = windowed;
						diffStart = winTop;
						usedWindowNormalize = true;
					}
				}
			}
			if (!usedWindowNormalize) {
				newLines = this.#applyLineResetsAndTruncate(rawLines.slice(), width);
			}
		}
		const nextTranscriptLineCount = sourceTranscriptLineCount;
		const previousTranscriptLineCount = this.#manualTranscriptLineCount;
		// Live-only frontier rows must not consume the manual viewport's pinned-suffix capacity.
		const nextSuffixLineCount = hasStickySuffix
			? Math.max(0, newLines.length - nextTranscriptLineCount - frontierSpacerLineCount)
			: 0;
		const nextFrameGeometry = {
			transcriptLineCount: nextTranscriptLineCount,
			suffixLineCount: nextSuffixLineCount,
			frontierSpacerLineCount,
		};
		this.#lastCursorPosition = cursorPos;
		const total = rawLines.length;
		if (renderMetrics.enabled) {
			renderMetrics.recordLineCount("rendered", total);
			renderMetrics.recordLineCount("normalized", total - diffStart);
			renderMetrics.recordLineCount("measured", total - diffStart);
			if (usedWindowNormalize) renderMetrics.recordLineCount("offscreenScan", diffStart);
		}
		const nextKittyPlacementSpans = this.#kittyPlacementSpansForLines(newLines, placementOwners);
		// Reassigned, never mutated in place -- a reference is the snapshot.
		const previousLogicalFrame = this.#latestRenderedLines;
		const previousTailLineCount = Math.max(
			0,
			previousLogicalFrame.length -
				(oldBodyStart + previousLeading + this.#latestBodyRows) -
				this.#latestRenderedFrontierSpacerLineCount,
		);
		const nextTailLineCount = Math.max(
			0,
			newLines.length - (bodyStart + leading + (anchoredBody?.length ?? 0)) - frontierSpacerLineCount,
		);
		const hasBottomChrome = hasStickySuffix && pinnedChildIndex < this.children.length - 1;
		const paintedSourcePending =
			this.#paintedOutputSource === this.#viewportOutputSource ||
			(this.#latestRenderedFramePainted &&
				this.#paintedOutputSource !== null &&
				this.#viewportOutputSource !== null &&
				this.#paintedOutputSource.identity === this.#viewportOutputSource.identity);
		const chromeBaselineCaptured =
			hasBottomChrome &&
			!initialRender &&
			!transcriptIdentityReplaced &&
			!transcriptRebuildPending &&
			!tabWidthRepairPending &&
			this.overlayStack.length === 0 &&
			this.#manualViewportTop === undefined &&
			anchoredBody !== undefined &&
			this.#viewportOutputSource !== undefined &&
			paintedSourcePending &&
			nextTailLineCount > previousTailLineCount;
		let chromeOverlayActive = false;
		let chromeOverlayExited = false;
		const temporaryChromeRequested = this.#temporaryBottomChromeIsRequested();
		if (temporaryChromeRequested) {
			if (this.#temporaryBottomChromeBaseLineCount === undefined) {
				if (chromeBaselineCaptured) {
					// Capture the pre-growth suffix baseline on the first chrome frame even
					// when live output or resize makes the geometry unstable, so closing the
					// chrome still arms the restoration path.
					this.#temporaryBottomChromeBaseLineCount = previousTailLineCount;
					chromeOverlayActive = true;
				}
			} else if (nextTailLineCount > this.#temporaryBottomChromeBaseLineCount) {
				chromeOverlayActive = true;
			}
		} else if (this.#temporaryBottomChromeBaseLineCount !== undefined) {
			this.#temporaryBottomChromeBaseLineCount = undefined;
			this.#temporaryBottomChromeExtraLines = 0;
			chromeOverlayExited = true;
		}
		if (chromeOverlayActive || chromeOverlayExited) {
			this.#inspectionSource = undefined;
			this.#liveOverlapEnd = 0;
			if (chromeOverlayExited) {
				this.#scrollbackResumeViewportTop = undefined;
				this.#suffixContractionFrontier = false;
			}
		}
		const previousRawFrame = this.#latestRaw;
		const previousRenderedLength = previousLogicalFrame.length;
		this.#latestRenderedLines = newLines;
		this.#latestRenderedFramePainted = false;
		this.#latestRenderedTranscriptLineCount = nextTranscriptLineCount;
		this.#latestRenderedSuffixLineCount = nextSuffixLineCount;
		const latestPreviewStart = preview?.start ?? transcriptPreviewStart;
		const latestPreviewBacked = preview ? preview.backed !== false : transcriptPreviewBacked;
		this.#latestPreviewAdmissionStart = latestPreviewStart;
		this.#latestPreviewAdmissionSafe =
			liveTailPresent &&
			latestPreviewStart !== undefined &&
			(latestPreviewBacked || Math.max(0, newLines.length - height) < latestPreviewStart) &&
			!widthChanged &&
			!heightChanged &&
			!this.overlayStack.length &&
			this.#manualViewportTop === undefined;
		this.#latestPreviewSettlementLineCount = previewSettlementLineCount;
		this.#latestRenderedFrontierSpacerLineCount = frontierSpacerLineCount;
		this.#latestRenderedPlacementOwners = placementOwners;
		if (initialRender && this.#anchoredHandoff) {
			const outcome = this.#tryCompleteAnchoredHandoffResume(
				newLines,
				rawLines,
				width,
				height,
				cursorPos,
				nextTranscriptLineCount,
				nextSuffixLineCount,
				frontierSpacerLineCount,
				nextKittyPlacementSpans,
				liveTailPresent,
			);
			if (outcome === "done") {
				// The next render maps the committed prefix relative to the body,
				// not row zero. Teardown cleared these offsets along with the frame.
				this.#latestBodyRows = anchoredBody?.length ?? 0;
				this.#latestBodyStart = bodyStart;
				return;
			}
			if (outcome === "skipped") return;
		}
		const naturalViewportTop = Math.max(0, newLines.length - height);
		const priorLogicalLineCount = Math.max(this.#previousLines.length, this.#maxLinesRendered);
		if (this.#transcriptIdentityResetPending) {
			this.#transcriptIdentityResetPending = false;
		} else if (
			!chromeOverlayActive &&
			!chromeOverlayExited &&
			newLines.length < priorLogicalLineCount &&
			(naturalViewportTop < prevViewportTop || this.#manualViewportTop !== undefined)
		) {
			this.#scrollbackResumeViewportTop = Math.max(
				this.#scrollbackResumeViewportTop ?? 0,
				this.#nativeScrollbackViewportTop,
			);
			this.#suffixContractionFrontier ||= suffixOnlyContraction;
		}

		// A manual or forced repaint can return before the live-tail path. Reconcile
		// the boundary here, using the real previous width rather than the force sentinel.
		if (hasStickySuffix && !initialRender && frontierPreviousWidth === width && !this.#foldedHistory) {
			const boundary = wasLiveTailActive ? this.#liveTailBaselineViewportTop : this.#nativeScrollbackViewportTop;
			const contentEnd = nextTranscriptLineCount - leading;
			const prefix = preview?.start ?? contentEnd;
			if (
				transcriptRebuildPending ||
				(liveTailPresent &&
					prefix < boundary &&
					(previousTranscriptLineCount <= boundary || contentEnd <= boundary))
			) {
				// Implicit rewinds can precede the first live frame. In that case
				// compare with the last admitted snapshot, not the interim repaint.
				const admitted = wasLiveTailActive ? this.#liveAdmissionRows : this.#durableRawLines;
				const previous = transcriptRebuildPending ? previousLogicalFrame : admitted;
				const current = transcriptRebuildPending ? newLines : rawLines;
				// The frontier counts logical rows. Display padding is frame-specific,
				// and a changing header can move the body independently of padding.
				const previousOffset = oldBodyStart + (transcriptRebuildPending ? previousLeading : 0);
				const limit = Math.min(prefix, bodyStart + Math.max(0, boundary - oldBodyStart));
				let shared = Math.min(bodyStart, limit);
				while (shared < limit && previous[previousOffset + shared - bodyStart] === current[leading + shared])
					shared++;
				// An unanchored child is not necessarily chrome. When it grows
				// before an unchanged, already committed sibling, admit the new
				// prefix rows separately rather than replaying the sibling or
				// silently skipping the insertion.
				if (!this.#viewportAnchorComponent && bodyStart > oldBodyStart && bodyStart <= naturalViewportTop) {
					let start = 0;
					while (start < oldBodyStart && previous[previousLeading + start] === current[start]) start++;
					if (!this.#commitSettledRowsToScrollback(current, width, height, start, bodyStart)) return;
				}
				if (shared !== boundary) this.#resetAdmissionBoundary(shared);
			}
		}
		// In the CLI, the welcome header grows when the activity row or editor
		// shrinks. The overall frame can stay exactly the same size. Keep the
		// boundary relative to the conversation rather than to that header.
		const sameWidth = frontierPreviousWidth === width;
		if (
			!chromeOverlayActive &&
			!chromeOverlayExited &&
			anchoredBody &&
			this.#viewportOutputSource &&
			this.#paintedOutputSource === this.#viewportOutputSource &&
			!initialRender &&
			sameWidth &&
			frontierPreviousHeight === height &&
			nextSuffixLineCount !== this.#manualSuffixLineCount &&
			previousTranscriptLineCount - oldBodyStart - previousLeading === nextTranscriptLineCount - bodyStart - leading
		) {
			if (this.#inspectionSource?.output !== this.#viewportOutputSource) {
				this.#inspectionSource = { output: this.#viewportOutputSource, kind: "suffix" };
			}
		}
		let inspecting =
			this.#inspectionSource !== undefined &&
			this.#inspectionSource.output === this.#viewportOutputSource &&
			!transcriptRebuildPending &&
			!liveTailPresent &&
			!wasLiveTailActive;
		let mappedBody = this.#inspectionSource !== undefined && !inspecting;
		if (!inspecting) this.#inspectionSource = undefined;
		const reflow =
			!sameWidth && frontierPreviousWidth > 0 && (!wasLiveTailActive || this.#manualViewportTop !== undefined);
		if (
			!chromeOverlayActive &&
			!chromeOverlayExited &&
			anchoredBody &&
			!initialRender &&
			!transcriptRebuildPending &&
			!transcriptIdentityReplaced &&
			(sameWidth || reflow) &&
			!this.overlayStack.length &&
			!this.#foldedHistory
		) {
			const frontier = this.#nativeScrollbackViewportTop;
			let count = Math.max(0, frontier - oldBodyStart);
			const oldStart = oldBodyStart + previousLeading;
			const start = bodyStart + leading;
			const fragment = this.#partialLaneRow?.prefix;
			// The frontier and every older blank range share body coordinates.
			// Width reflow maps both below; a header-only move just shifts them.
			if (sameWidth && bodyStart !== oldBodyStart) {
				for (const mask of this.#archivedMasks) {
					if (mask.row >= oldBodyStart) mask.row += bodyStart - oldBodyStart;
				}
			}
			if (reflow && (count || fragment)) {
				const remapBoundary = (row: number, prefix?: string) =>
					mapLaneHistory(
						{
							rows: previousLogicalFrame,
							offset: oldStart,
							top: row + previousLeading,
							width: frontierPreviousWidth,
						},
						{ rows: newLines, offset: start, top: start + anchoredBody.length, width },
						prefix,
						oldStart + this.#latestBodyRows,
					);
				const remap = remapBoundary(oldBodyStart + count, fragment);
				this.#archivedMasks = this.#archivedMasks.filter(mask => {
					if (mask.row < oldBodyStart) return true;
					const moved =
						mask.row === frontier && mask.prefix === fragment ? remap : remapBoundary(mask.row, mask.prefix);
					if (!moved.complete) return false;
					mask.row = moved.row - leading;
					mask.prefix = moved.prefix;
					return true;
				});
				if (remap.complete || remap.row > start) count = remap.row - start;
				this.#partialLaneRow = remap.prefix ? { row: bodyStart + count, prefix: remap.prefix } : undefined;
			} else if (inspecting && count && anchoredBody.length !== this.#latestBodyRows) {
				// A disclosure above the boundary shifts its unchanged visible suffix.
				// Require the whole suffix, not just one possibly repeated row.
				const moved = count + anchoredBody.length - this.#latestBodyRows;
				if (moved < 0 || count >= anchoredBody.length) {
					// Folding through the boundary can remove the entire visible suffix.
					// Keep only the proven common prefix, not the expanded card's height.
					let shared = 0;
					while (
						shared < count &&
						shared < anchoredBody.length &&
						previousLogicalFrame[oldStart + shared] === newLines[start + shared]
					)
						shared++;
					count = shared;
				} else if (moved < anchoredBody.length) {
					const tail = previousLogicalFrame.slice(oldStart + count, oldStart + this.#latestBodyRows);
					if (
						tail.every((row, i) => row === newLines[start + moved + i]) &&
						tail.some((row, i) => row !== newLines[start + count + i])
					)
						count = moved;
				}
			}
			if ((inspecting || reflow || bodyStart !== oldBodyStart) && (frontier > 0 || count > 0)) {
				let mapped = count > 0 ? bodyStart + count : Math.min(frontier, bodyStart);
				if (
					retainedReflow &&
					width > frontierPreviousWidth &&
					!liveTailPresent &&
					this.#manualViewportTop === undefined
				) {
					// Mapping only the old prefix assumes independently painted
					// rows. With preserved wraps the entire old body reflows,
					// including the rows crossing the former viewport boundary.
					const oldRows = this.#retainedHandoffOldFrameRowCount(
						{ frameLines: previousLogicalFrame, suffixLineCount: this.#manualSuffixLineCount },
						newLines,
						width,
						nextSuffixLineCount,
					);
					if (oldRows !== null) {
						mapped = Math.max(0, oldRows - height);
						this.#partialLaneRow = undefined;
					}
				}
				this.#nativeScrollbackViewportTop = mapped;
				if (wasLiveTailActive) this.#liveTailBaselineViewportTop = mapped;
				this.#scrollbackResumeViewportTop = mapped > naturalViewportTop ? mapped : undefined;
				this.#suffixContractionFrontier = false;
				mappedBody = true;
			}
		}
		if (
			hostResizeState &&
			anchoredBody &&
			!chromeOverlayActive &&
			!chromeOverlayExited &&
			!this.overlayStack.length &&
			this.#manualViewportTop === undefined
		) {
			const mapped =
				(earlyHostResize && !earlyHostResize.uncertain ? earlyHostResize : undefined) ??
				mapHostHistoryToFrame(newLines, hostResizeState.historyLines, leading, nextTranscriptLineCount, {
					previousLines: previousLogicalFrame,
					previousFrontier: this.#nativeScrollbackViewportTop,
					historySize: hostResizeState.historySize,
					height,
					fallbackFrontier: this.#nativeScrollbackViewportTop,
				});
			if (mapped.uncertain) {
				mappedBody = true;
			} else {
				this.#nativeScrollbackViewportTop = mapped.frontier;
				this.#archivedMasks = [];
				this.#partialLaneRow = mapped.prefix ? { row: mapped.frontier, prefix: mapped.prefix } : undefined;
				if (wasLiveTailActive) this.#liveTailBaselineViewportTop = mapped.frontier;
				this.#scrollbackResumeViewportTop = mapped.frontier > naturalViewportTop ? mapped.frontier : undefined;
				this.#suffixContractionFrontier = false;
				mappedBody = true;
			}
		}
		// A cursorless layout can temporarily trade header space for a picker.
		// Once the header is exhausted, even an editor without an IME marker
		// (e.g. autocomplete) can displace settled rows on the next split.
		const editorCanReflow =
			this.terminal.resizeReflow === "all" ||
			(this.terminal.resizeReflow === "except-cursor" && (bodyStart === 0 || cursorPos !== null));
		if (
			this.#inspectionSource?.kind === "suffix" &&
			(width < frontierPreviousWidth || (editorCanReflow && naturalViewportTop > this.#nativeScrollbackViewportTop))
		) {
			this.#inspectionSource = undefined;
			inspecting = false;
			mappedBody = true;
		}
		this.#latestBodyRows = anchoredBody?.length ?? 0;
		this.#latestBodyStart = this.#viewportAnchorComponent ? bodyStart : 0;

		if (this.#manualViewportTop !== undefined) {
			const committedManualViewportTop = this.#manualViewportTop;
			const committedManualViewportAnchor = this.#manualViewportAnchor;
			const committedManualViewportFallbackAnchors = this.#manualViewportFallbackAnchors;
			const committedReconcileMissingViewportAnchor = this.#reconcileMissingViewportAnchor;
			const restoreManualIntent = (): void => {
				this.#manualViewportTop = committedManualViewportTop;
				this.#manualViewportAnchor = committedManualViewportAnchor;
				this.#manualViewportFallbackAnchors = committedManualViewportFallbackAnchors;
				this.#reconcileMissingViewportAnchor = committedReconcileMissingViewportAnchor;
			};
			let contentPainted = false;
			let resolvedAnchorTop = anchorFrame === null ? null : this.#resolveManualAnchor(anchorFrame);
			if (
				this.#manualViewportAnchor !== null &&
				resolvedAnchorTop === null &&
				this.#reconcileMissingViewportAnchor
			) {
				resolvedAnchorTop = anchorFrame === null ? null : this.#resolvePreparedManualAnchor(anchorFrame);
				this.#reconcileMissingViewportAnchor = false;
				if (resolvedAnchorTop === null) {
					this.#manualViewportAnchor = null;
					this.#manualViewportFallbackAnchors = [];
				}
			}
			if (this.#manualViewportAnchor !== null && resolvedAnchorTop === null) {
				if (anchorRenderFailed) {
					// Keep semantic intent armed for recovery, but render the diagnostic frame
					// instead of masking a provider failure behind stale transcript content.
					contentPainted = false;
					this.#repaintViewportFromLines(
						newLines,
						width,
						height,
						this.#manualViewportTop,
						null,
						"failed semantic viewport render",
						true,
						() => {
							contentPainted = true;
							this.#previousLines = newLines;
							this.#previousWidth = width;
							this.#previousHeight = height;
							this.#manualTranscriptLineCount = nextTranscriptLineCount;
							this.#manualSuffixLineCount = nextSuffixLineCount;
							this.#manualFrontierSpacerLineCount = frontierSpacerLineCount;
						},
						false,
						previousKittyPlacementSpans,
						nextKittyPlacementSpans,
						nextFrameGeometry,
						true,
					);
					if (contentPainted) {
						this.#latestRenderedLines = newLines;
						if (this.#virtualViewport) this.#commitLatestRaw(rawLines, frameAnchorProvenance);
					} else restoreManualIntent();
					return;
				}
				// A formerly valid semantic target is temporarily absent (provider removal,
				// replacement, eviction, or object deletion). Keep the last resolved frame
				// instead of silently reinterpreting manual intent as a numeric viewport.
				// Keep the committed physical baseline first: #latestRenderedLines may already
				// reflect source changes that are intentionally hidden until the anchor recovers.
				const retainedLines =
					this.#previousLines.length > 0
						? this.#previousLines
						: previousLogicalFrame.length > 0
							? previousLogicalFrame
							: newLines;
				contentPainted = false;
				this.#repaintViewportFromLines(
					retainedLines,
					width,
					height,
					this.#manualViewportTop,
					null,
					"unresolved semantic viewport render",
					true,
					() => {
						contentPainted = true;
						this.#previousWidth = width;
						this.#previousHeight = height;
					},
					false,
					previousKittyPlacementSpans,
				);
				if (!contentPainted) restoreManualIntent();
				return;
			}
			const nextViewportTop = resolvedAnchorTop ?? this.#manualViewportTop;
			if (
				!this.#mouseSelectionActive &&
				this.#previousWidth === width &&
				this.#previousHeight === height &&
				nextViewportTop === this.#manualViewportTop &&
				this.#manualOutputNotice === this.#paintedManualOutputNotice &&
				this.#latestRenderedLines.length === newLines.length &&
				this.#latestRenderedLines.every((line, index) => line === newLines[index]) &&
				newLines.length === this.#previousLines.length &&
				newLines.every((line, index) => line === this.#previousLines[index])
			) {
				this.#manualTranscriptLineCount = nextTranscriptLineCount;
				this.#manualSuffixLineCount = nextSuffixLineCount;
				this.#manualFrontierSpacerLineCount = frontierSpacerLineCount;
				return;
			}
			this.#manualViewportTop = nextViewportTop;
			this.#reconcileMissingViewportAnchor = false;
			contentPainted = false;
			this.#repaintViewportFromLines(
				newLines,
				width,
				height,
				nextViewportTop,
				null,
				"manual viewport render",
				this.#manualViewportAnchor !== null,
				() => {
					contentPainted = true;
					this.#previousLines = newLines;
					this.#previousWidth = width;
					this.#previousHeight = height;
					this.#paintedManualOutputNotice = this.#manualOutputNotice;
					this.#manualTranscriptLineCount = nextTranscriptLineCount;
					this.#manualSuffixLineCount = nextSuffixLineCount;
					this.#manualFrontierSpacerLineCount = frontierSpacerLineCount;
				},
				false,
				previousKittyPlacementSpans,
				nextKittyPlacementSpans,
				nextFrameGeometry,
			);
			if (!contentPainted) restoreManualIntent();
			return;
		}
		// Helper to clear scrollback and viewport and render all new lines
		const shouldPreserveScrollbackOnFullClear = this.#viewportRepaintHost() || this.#legacyMultiplexerFullRender;
		let viewportRepaint: (
			reason: string,
			targetViewportTopOrAllowPastLiveBottom?: number | boolean,
			allowPastLiveBottom?: boolean,
		) => boolean;
		const fullRender = (
			clear: boolean,
			reason = "full render",
			forceScrollbackClear = false,
			compactReplay = false,
		): void => {
			if (
				clear &&
				!forceScrollbackClear &&
				shouldPreserveScrollbackOnFullClear &&
				this.#scrollbackResumeViewportTop !== undefined
			) {
				viewportRepaint(`preserving full replay blocked after scrollback-unsafe contraction: ${reason}`);
				return;
			}
			this.#fullRedrawCount += 1;
			if (renderMetrics.enabled) renderMetrics.recordFullRedraw(reason);
			const deletePlan = this.#kittyPlacementDeletePlan(
				previousKittyPlacementSpans,
				nextKittyPlacementSpans,
				[],
				clear,
			);
			let buffer = deletePlan.output;
			// The CLI bootstrap leaves a prompt on this line. Starting the banner
			// two columns in would wrap it and scroll a second copy into history.
			if (!clear && anchoredBody && newLines.length) buffer += "\r\x1b[K";
			// Skip clearing scrollback (3J) in hosts where clear/replay can snap the
			// native viewport away from the live prompt (tmux/screen, Windows ConPTY) —
			// unless the caller explicitly needs history erased (the settled width
			// repair, where a replay WITHOUT 3J would stack the new transcript on top
			// of the stale-width copy instead of replacing it).
			if (clear)
				buffer +=
					!forceScrollbackClear && shouldPreserveScrollbackOnFullClear ? "\x1b[2J\x1b[H" : "\x1b[2J\x1b[H\x1b[3J";
			if (clear) buffer += restoreKittyImagesAfterClear(nextKittyPlacementSpans);
			let page: string[] | undefined;
			if (anchoredBody && this.#needsCursorPage() && newLines.length >= height && !nextKittyPlacementSpans.length) {
				const visible = newLines.slice(-height);
				if (!visible.some(line => TERMINAL.isImageLine(line))) page = visible;
			}
			const historyEnd = newLines.length - (page?.length ?? 0);
			for (let i = 0; i < historyEnd; i++) {
				if (i > 0) buffer += "\r\n";
				const line = newLines[i]!;
				// Match the repaint path: literal right padding on an otherwise
				// styled row wraps into a blank continuation when the pane narrows.
				buffer += TERMINAL.isImageLine(line) ? line : this.#unpaddedRow(line);
			}
			if (page) {
				if (historyEnd) buffer += "\r\n";
				buffer += this.#encodeCursorPage(page, width);
			}
			const cursorRow = Math.max(0, newLines.length - 1);
			const { seq, toRow } =
				(page || (diagnosticPage && newLines.length === height)) && !cursorPos
					? { seq: "\x1b[?25l\x1b[H", toRow: cursorRow - height + 1 }
					: this.#cursorControlSequence(cursorPos, newLines.length, cursorRow);
			buffer += seq;
			buffer = this.#frameSynchronizedOutput(buffer);
			if (this.#staleHostFrameGeometry(width, height)) return;
			if (
				!this.#writeRenderBufferAndReanchorImeCursor(buffer, cursorPos, newLines.length, () => {
					this.#cursorRow = cursorRow;
					this.#ownedTerminalRows = newLines.length;
					this.#hardwareCursorRow = toRow;
					this.#cursorLeftOnBottom = false;
					this.#compactReplayFrontier = compactReplay;
					this.#maxLinesRendered = clear ? newLines.length : Math.max(this.#maxLinesRendered, newLines.length);
					this.#viewportTopRow = Math.max(0, this.#maxLinesRendered - height);
					this.#nativeScrollbackViewportTop = clear
						? this.#viewportTopRow
						: Math.max(this.#nativeScrollbackViewportTop, this.#viewportTopRow);
					if (clear && (forceScrollbackClear || !shouldPreserveScrollbackOnFullClear)) {
						this.#archivedMasks = [];
						this.#scrollbackResumeViewportTop = undefined;
					}
					this.#previousLines = newLines;
					this.#previousWidth = width;
					this.#previousHeight = height;
					this.#kittyPlacementSpans = this.#kittyCommittedPlacementsAfterPaint(
						previousKittyPlacementSpans,
						nextKittyPlacementSpans,
						deletePlan,
						[{ top: Number.NEGATIVE_INFINITY, bottom: Number.POSITIVE_INFINITY }],
					);
					this.#manualTranscriptLineCount = nextTranscriptLineCount;
					this.#manualSuffixLineCount = nextSuffixLineCount;
					this.#manualFrontierSpacerLineCount = frontierSpacerLineCount;
					this.#refreshPaintedLiveViewportObservation(height);
					this.#durableLineCount = newLines.length;
					this.#durableRenderedLines = newLines.slice();
					this.#durableRawLines = rawLines.slice();
					this.#transcriptIdentityReplaced = false;
					this.#liveOverlapEnd = 0;
					if (liveTailPresent) {
						this.#liveTailActive = true;
						this.#liveAdmissionRows = rawLines;
						const committedFrontier = Math.max(
							this.#nativeScrollbackViewportTop,
							this.#scrollbackResumeViewportTop ?? 0,
						);
						this.#liveTailBaselineViewportTop = Math.max(
							Math.max(0, newLines.length - height),
							committedFrontier,
						);
					}
				})
			)
				return;
			if (this.#virtualViewport) this.#commitLatestRaw(rawLines, frameAnchorProvenance);
		};

		viewportRepaint = (
			reason: string,
			targetViewportTopOrAllowPastLiveBottom: number | boolean = Math.max(0, newLines.length - height),
			allowPastLiveBottom = false,
		): boolean => {
			const targetViewportTop =
				typeof targetViewportTopOrAllowPastLiveBottom === "number"
					? targetViewportTopOrAllowPastLiveBottom
					: Math.max(0, newLines.length - height);
			const paintPastLiveBottom =
				typeof targetViewportTopOrAllowPastLiveBottom === "boolean"
					? targetViewportTopOrAllowPastLiveBottom
					: allowPastLiveBottom;
			return this.#repaintViewportFromLines(
				newLines,
				width,
				height,
				targetViewportTop,
				cursorPos,
				reason,
				paintPastLiveBottom,
				() => {
					this.#previousLines = newLines;
					this.#previousWidth = width;
					this.#previousHeight = height;
					this.#manualTranscriptLineCount = nextTranscriptLineCount;
					this.#manualSuffixLineCount = nextSuffixLineCount;
					this.#manualFrontierSpacerLineCount = frontierSpacerLineCount;
					this.#refreshPaintedLiveViewportObservation(height);
					this.#latestRenderedLines = newLines.slice();
					this.#liveAdmissionRows = liveTailPresent ? rawLines : [];
					if (this.#virtualViewport) this.#commitLatestRaw(rawLines.slice(), frameAnchorProvenance);
				},
				false,
				previousKittyPlacementSpans,
				nextKittyPlacementSpans,
				nextFrameGeometry,
				true,
				failedAdmission,
			);
		};
		let shellExitClipLoss = 0;
		const ghosttyShellResize = this.#usesGhosttyShellResizeModel();
		if (this.#shellExitCommit && !initialRender && !isUnderTmux() && !ghosttyShellResize) {
			shellExitClipLoss = this.#shellClippedBelowCursor(this.#shellExitCommit);
			if (!widthChanged && !heightChanged && shellExitClipLoss > 0) {
				this.#nativeScrollbackViewportTop = Math.max(0, this.#nativeScrollbackViewportTop - shellExitClipLoss);
			}
		}
		// A host that owns normal-buffer reflow on resize anchors rows differently
		// from the virtual reflow model below, so let the regular anchored resize
		// path reconstruct and commit rows on exit there.
		if (this.#shellExitCommit && !initialRender && !isUnderTmux()) {
			const pending = this.#shellExitCommit;
			this.#shellExitCommit = undefined;
			if (ghosttyShellResize || widthChanged || heightChanged) {
				const finalTop = Math.max(0, newLines.length - height);
				// A temporary selector bottom chrome is viewport-only. If the shell
				// closes into its still-open tail, admit only the transcript rows above
				// that chrome and repaint the open viewport, matching the normal
				// temporary-chrome path.
				let commitTop = finalTop;
				let repaintTop = finalTop;
				if (chromeOverlayActive) {
					const extraTail = Math.max(1, nextTailLineCount - this.#temporaryBottomChromeBaseLineCount!);
					this.#temporaryBottomChromeExtraLines = extraTail;
					repaintTop = Math.max(0, newLines.length - height);
					commitTop = Math.max(0, newLines.length - extraTail - height);
					this.#inspectionSource = undefined;
					this.#liveOverlapEnd = 0;
					this.#scrollbackResumeViewportTop = undefined;
					this.#suffixContractionFrontier = false;
				}
				// A real terminal reflows or clips the hidden normal buffer during a
				// shell resize. On height shrink the old viewport rows beyond the new
				// height move into native scrollback; on height growth the host pulls
				// the same count back into the viewport. Map the already-committed
				// old prefix through that displacement so exit commits only rows that
				// are newly admitted at the new width, exactly once.
				const clippedLines =
					shellExitClipLoss > 0 && pending.oldLines.length >= shellExitClipLoss
						? pending.oldLines.slice(0, pending.oldLines.length - shellExitClipLoss)
						: pending.oldLines;
				const oldScrollback = ghosttyShellResize
					? this.#ghosttyShellOldScrollbackLines(pending, width, height)
					: this.#shellOldScrollbackLines({ ...pending, oldLines: clippedLines }, width, height);
				const mapped = this.#findShellCommittedStart(oldScrollback, newLines);
				const startTop = Math.max(0, Math.min(commitTop, mapped.row));
				this.#partialLaneRow =
					mapped.columnEnd !== undefined
						? {
								row: mapped.row,
								prefix: mapped.prefix ?? "",
								columnEnd: mapped.columnEnd,
							}
						: undefined;
				if (commitTop > startTop) {
					if (!this.#commitSettledRowsToScrollback(newLines, width, height, startTop, commitTop)) return;
				}
				if (viewportRepaint("shell exit after resize", repaintTop)) {
					this.#durableLineCount = newLines.length;
					this.#durableRenderedLines = newLines.slice();
					this.#durableRawLines = rawLines.slice();
					this.#nativeScrollbackViewportTop = Math.max(this.#nativeScrollbackViewportTop, commitTop);
				}
				return;
			}
		}
		if (transcriptIdentityReplaced && !initialRender) {
			fullRender(true, "transcript identity replaced", true);
			return;
		}
		if (tabWidthRepairPending && !initialRender) {
			fullRender(true, "tab width changed", true);
			return;
		}
		if (ambiguousHeightGrowth && !initialRender) {
			fullRender(true, "terminal height changed with bottom cursor", true);
			return;
		}
		if (chromeOverlayActive) {
			const extraTail = Math.max(1, nextTailLineCount - this.#temporaryBottomChromeBaseLineCount!);
			this.#temporaryBottomChromeExtraLines = extraTail;
			const openTop = Math.max(0, newLines.length - height);
			const closedTop = Math.max(0, newLines.length - extraTail - height);
			let commitTop = closedTop;
			if (liveTailPresent) {
				const livePreviewStart = preview?.start ?? transcriptPreviewStart;
				const livePreviewBacked = preview ? preview.backed !== false : transcriptPreviewBacked;
				if (
					livePreviewStart !== undefined &&
					(livePreviewBacked || openTop < livePreviewStart) &&
					!widthChanged &&
					!heightChanged &&
					!this.overlayStack.length &&
					this.#manualViewportTop === undefined
				) {
					const settlementSafeTop =
						previewSettlementLineCount === null ? closedTop : Math.max(0, previewSettlementLineCount - height);
					commitTop = Math.min(closedTop, livePreviewStart, settlementSafeTop);
				} else {
					// Defer admission until the live preview boundary is safe to cross.
					commitTop = this.#nativeScrollbackViewportTop;
				}
			}
			this.#inspectionSource = undefined;
			this.#liveOverlapEnd = 0;
			this.#scrollbackResumeViewportTop = undefined;
			this.#suffixContractionFrontier = false;
			if (commitTop > this.#nativeScrollbackViewportTop) {
				if (
					!this.#commitSettledRowsToScrollback(
						newLines,
						width,
						height,
						this.#nativeScrollbackViewportTop,
						commitTop,
					)
				)
					return;
				this.#nativeScrollbackViewportTop = Math.max(this.#nativeScrollbackViewportTop, commitTop);
			}
			viewportRepaint("temporary bottom chrome", openTop);
			return;
		}
		if (
			chromeOverlayExited &&
			this.#temporaryBottomChromeReset &&
			anchoredBody &&
			!liveTailPresent &&
			!wasLiveTailActive &&
			!this.overlayStack.length &&
			this.#nativeScrollbackViewportTop > Math.max(0, newLines.length - height)
		) {
			this.#temporaryBottomChromeReset = false;
			fullRender(true, "temporary bottom chrome closed with retained history", true);
			return;
		}
		if (chromeOverlayExited) this.#temporaryBottomChromeReset = false;
		// A width change may only use the durable append path when the current raw
		// frame proves that the previous raw frame is an unchanged prefix. Otherwise
		// component reflow (including row-count growth) is indistinguishable from an
		// append, so repaint the live viewport without replaying durable history.
		// Resize-only frames must never enter this path: a row-count increase caused
		// solely by reflow is not durable content and must remain a viewport repaint.
		let retainedLength = -1;
		if (widthChanged && !initialRender) {
			// Raw-prefix equality only proves a durable row prefix when every retained
			// raw row fits at both widths. Otherwise find the conservative physical
			// reflow boundary before appending the mutation suffix.
			let rawPrefixProven = false;
			if (this.#virtualViewport && rawLines.length > previousRawFrame.length) {
				const previousWidth = this.#previousWidth;
				if (previousWidth > 0) {
					rawPrefixProven = true;
					const durableWidth = Math.min(previousWidth, width);
					for (let i = 0; i < previousRawFrame.length; i++) {
						if (rawLines[i] !== previousRawFrame[i] || visibleWidth(rawLines[i]) > durableWidth) {
							rawPrefixProven = false;
							break;
						}
					}
					if (rawPrefixProven) retainedLength = previousRawFrame.length;
				}
			}
			if (rawPrefixProven) {
				// Raw rows can expand into a different number of physical rows at
				// the new width (components may also expose width-sensitive rows).
				// Derive the retained boundary from rendered frames so reflow
				// continuations are not committed as durable output.
				retainedLength = findSafeReflowSuffixStart(previousLogicalFrame, newLines);
				if (retainedLength < 0) rawPrefixProven = false;
			}
			if (!rawPrefixProven) {
				// A raw row that exceeded the old/new width may have been truncated in
				// the previous frame. Match the rendered frame so a resize cannot
				// mistake that truncation for a stable durable boundary.
				const previousFrameLines = previousLogicalFrame;
				const hasPresentationMetadata =
					previousRawFrame.some(line => !TERMINAL.isImageLine(line) && Bun.stripANSI(line) !== line) ||
					rawLines.some(line => !TERMINAL.isImageLine(line) && Bun.stripANSI(line) !== line);
				const stableLogicalBoundary = hasPresentationMetadata
					? -1
					: findStableLogicalAppendBoundary(previousFrameLines, rawLines);
				retainedLength =
					stableLogicalBoundary >= 0
						? stableLogicalBoundary
						: hasPresentationMetadata
							? -1
							: findSafeReflowSuffixStart(previousFrameLines, rawLines);
			}
		}
		// Editor rows differ on every keystroke; they do not prove new transcript output while
		// the visible committed rows are unchanged. A header resize moves the committed
		// frontier in either direction along with those rows.
		let committedPrefixIntact = false;
		if (this.#suffixContractionFrontier && this.#scrollbackResumeViewportTop !== undefined && !widthChanged) {
			const frontier = this.#scrollbackResumeViewportTop;
			const previousLines = this.#previousLines;
			const previousTranscriptEnd = Math.min(previousTranscriptLineCount, previousLines.length);
			const committedRowsMatch = (offset: number): boolean => {
				if (nextTranscriptLineCount < frontier + offset) return false;
				for (let row = prevViewportTop; row < frontier; row++)
					if (previousLines[row] !== newLines[row + offset]) return false;
				return true;
			};
			const delta = nextTranscriptLineCount - previousTranscriptLineCount;
			const minOffset = Math.max(-prevViewportTop, Math.min(0, delta));
			for (let offset = minOffset; !committedPrefixIntact && offset <= Math.max(0, delta); offset++) {
				if (previousTranscriptEnd < frontier || !committedRowsMatch(offset)) continue;
				// The viewport can start at the frontier, and the transcript tail can change in
				// the same frame, so require most visible rows to sit at this offset.
				let moved = 0;
				for (let row = prevViewportTop; row < previousTranscriptEnd; row++)
					if (previousLines[row] === newLines[row + offset]) moved += 1;
				if (moved * 2 <= previousTranscriptEnd - prevViewportTop) continue;
				committedPrefixIntact = true;
				this.#scrollbackResumeViewportTop = frontier + offset;
				if (offset !== 0) {
					this.#nativeScrollbackViewportTop = frontier + offset;
					if (wasLiveTailActive) this.#liveTailBaselineViewportTop = frontier + offset;
				}
			}
			committedPrefixIntact ||= prevViewportTop < frontier && committedRowsMatch(0);
		}
		if (!committedPrefixIntact) this.#suffixContractionFrontier = false;
		const distinctPostContractionRows =
			!committedPrefixIntact &&
			hasDistinctPostContractionRows(
				previousLogicalFrame,
				newLines,
				this.#durableRenderedLines,
				rawLines,
				this.#durableRawLines,
			);
		const durableAppend = newLines.length > this.#durableLineCount || distinctPostContractionRows;
		// A stale durable frontier can sit behind a transient reflow frame. Coalesced
		// resize/mutation output is an append only when the desired frame also grew
		// beyond that frame; otherwise CRLF would commit reflow rows a second time.
		const logicalAppend = newLines.length > previousRenderedLength;
		if (widthSettleRenderQueued && this.#widthSettleRepairPending && !initialRender) {
			// The debounced repair is the only permitted full clear/replay after a
			// resize storm. It must run before resize-only admission so old-width
			// wraps are replaced in native scrollback as well as the live viewport.
			// Never replay unsettled rows into native scrollback; defer the repair
			// until the live tail settles.
			if (!liveTailPresent && !wasLiveTailActive) {
				this.#widthSettleRepairPending = false;
				// Anchored conversations remap their prefix on resize. Replaying
				// here would erase the shell history we cannot reconstruct.
				if (!anchoredBody) {
					fullRender(true, "width settled", true);
					return;
				}
				// If the timer caught the first resize frame, its newly mapped
				// body still needs normal admission and overlap masking below.
				if (!reflow) {
					viewportRepaint("width settled with retained history");
					return;
				}
			}
		}
		// Reflow can archive the last body row; a rewind must show the retained tail.
		const overlapEnd = (top: number) => {
			const end = leading + top;
			const fullyArchived = end === nextTranscriptLineCount && (bodyEndArchived || hostPullsHistory);
			return top > naturalViewportTop && (end < nextTranscriptLineCount || fullyArchived) ? end : 0;
		};
		if (inspecting && anchoredBody && !initialRender) {
			this.#liveOverlapEnd = overlapEnd(this.#nativeScrollbackViewportTop);
			viewportRepaint("inspecting transcript");
			return;
		}
		const useViewportRepaintPath = this.#viewportRepaintHost();
		// The header and body can change by opposite amounts, leaving the
		// physical top unchanged even though new body rows have scrolled off.
		// Use the remapped frontier, not a frame-length delta, for this rebuild.
		// With a retained frame the resize path has already mapped the
		// frontier. A durable baseline alone is only valid at its old width.
		const resumeAnchored =
			this.#handoffHeight > 0 &&
			anchoredBody &&
			!liveTailPresent &&
			(!initialRender || this.#restartDurableWidth === width);
		const rebuiltViewport =
			!wasLiveTailActive &&
			(!initialRender || resumeAnchored) &&
			!this.overlayStack.length &&
			((transcriptRebuildPending &&
				sameWidth &&
				(bodyStart !== oldBodyStart || frontierPreviousHeight !== height)) ||
				(anchoredBody &&
					!liveTailPresent &&
					(chromeOverlayExited ||
						resumeAnchored ||
						reflow ||
						this.#needsCursorPage() ||
						frontierPreviousHeight !== height ||
						mappedBody ||
						this.#partialLaneRow ||
						// A resume marker alone isn't a rebuild. Let the contraction repaint
						// distinguish inserted chat rows from a shifted historical suffix.
						(this.#scrollbackResumeViewportTop !== undefined && !strandedContraction) ||
						this.#liveOverlapEnd > 0)));
		if (wasLiveTailActive) {
			const baseline = this.#liveTailBaselineViewportTop;
			const overlap =
				preview?.backed !== false &&
				!committedPrefixIntact &&
				!this.#foldedHistory &&
				naturalViewportTop < baseline &&
				baseline < nextTranscriptLineCount &&
				(prevViewportTop >= baseline || this.#liveOverlapEnd > 0 || lanePadding > 0);
			const mayFillArchived =
				!hostPullsHistory &&
				!this.terminal.resizeRetainsHistory &&
				visibleHardwareCursor() &&
				!initialRender &&
				!restartViewportRepaintPending &&
				this.#handoffHeight === 0 &&
				((heightGrewWithoutHostPull && baseline - naturalViewportTop <= height - frontierPreviousHeight) ||
					(this.#archivedViewportFill && !hostPulledOnHeightGrowth));
			if (mayFillArchived) this.#archivedViewportFill = true;
			this.#liveOverlapEnd = overlap && !mayFillArchived ? baseline : 0;
		} else if (naturalViewportTop >= this.#liveOverlapEnd || liveTailPresent || transcriptRebuildPending) {
			this.#liveOverlapEnd = 0;
		}
		// Only rows before the preview are safe to scroll. Repaint the preview
		// in place so its contraction never strands temporary rows in history.
		if (liveTailPresent && !initialRender) {
			if (!this.#liveTailActive) {
				this.#liveTailActive = true;
				const committedFrontier = Math.max(
					this.#nativeScrollbackViewportTop,
					this.#scrollbackResumeViewportTop ?? 0,
				);
				// The last full frame's height can predate a rewind or a header resize.
				this.#liveTailBaselineViewportTop = committedFrontier;
			}
			const top = Math.max(0, newLines.length - height);
			const livePreviewStart = preview?.start ?? transcriptPreviewStart;
			const livePreviewBacked = preview ? preview.backed !== false : transcriptPreviewBacked;
			if (
				livePreviewStart !== undefined &&
				// If settled rows are still visible above an unsummarized preview,
				// admit the preceding body before a resize can scroll that visible
				// range into history out of order. Never admit the preview itself.
				(livePreviewBacked || top < livePreviewStart) &&
				!widthChanged &&
				!heightChanged &&
				!this.overlayStack.length &&
				this.#manualViewportTop === undefined
			) {
				// Do not commit settled rows that would be needed again if the live
				// preview contracts or disappears: once rows enter native scrollback,
				// the viewport cannot reclaim them without a blank gap or a duplicate.
				const settlementSafeTop =
					previewSettlementLineCount === null ? top : Math.max(0, previewSettlementLineCount - height);
				const end = Math.min(top, livePreviewStart, settlementSafeTop);
				if (
					end > this.#liveTailBaselineViewportTop &&
					!this.#commitSettledRowsToScrollback(newLines, width, height, this.#liveTailBaselineViewportTop, end)
				)
					return;
			}
			this.#nativeScrollbackAdmissionPending = false;
			viewportRepaint("live transcript tail", top);
			return;
		}
		const offscreenTranscriptShift = shellExitRender
			? this.#findOffscreenTranscriptShift(
					this.#previousLines,
					newLines,
					prevViewportTop,
					previousTranscriptLineCount,
					nextTranscriptLineCount,
				)
			: null;
		// Commit only previously unseen settled rows. When the transcript shrinks,
		// retain the admission boundary independently of the displayed tail.
		// This runs before width/height full-render branches so a resize coinciding
		// with settlement never replays unsettled rows through a plain-terminal clear.
		if (
			(settlingLiveTail || rebuiltViewport) &&
			!(this.#clearOnShrinkReplays() && newLines.length < this.#previousLines.length)
		) {
			let baselineTop = rebuiltViewport ? this.#nativeScrollbackViewportTop : this.#liveTailBaselineViewportTop;
			const finalTop = naturalViewportTop;
			if (rebuiltViewport && chromeOverlayExited && sameWidth && bodyStart !== oldBodyStart) {
				// A header changing height while the temporary chrome closes moves the
				// committed frontier without adding or removing transcript rows.
				baselineTop = Math.max(0, Math.min(finalTop, baselineTop + bodyStart - oldBodyStart));
			}
			if (anchoredBody && !chromeOverlayExited) {
				const mayFillArchived =
					!hostPullsHistory &&
					!this.terminal.resizeRetainsHistory &&
					visibleHardwareCursor() &&
					!initialRender &&
					!restartViewportRepaintPending &&
					this.#handoffHeight === 0 &&
					((heightGrewWithoutHostPull && baselineTop - finalTop <= height - frontierPreviousHeight) ||
						(this.#archivedViewportFill && !hostPulledOnHeightGrowth));
				if (mayFillArchived) this.#archivedViewportFill = true;
				this.#liveOverlapEnd = mayFillArchived ? 0 : overlapEnd(baselineTop);
			}
			if (rebuiltViewport && offscreenTranscriptShift && this.#liveOverlapEnd > 0) {
				this.#liveOverlapEnd = Math.max(0, this.#liveOverlapEnd + offscreenTranscriptShift.offset);
			}
			const shiftedTranscriptCommit =
				rebuiltViewport && offscreenTranscriptShift
					? {
							start: Math.max(
								0,
								Math.min(
									this.#nativeScrollbackViewportTop,
									Math.min(previousTranscriptLineCount, this.#previousLines.length),
								) + offscreenTranscriptShift.offset,
							),
							end: Math.min(finalTop, Math.min(nextTranscriptLineCount, newLines.length)),
						}
					: null;
			if (shiftedTranscriptCommit) {
				if (
					shiftedTranscriptCommit.end > shiftedTranscriptCommit.start &&
					!this.#commitSettledRowsToScrollback(
						newLines,
						width,
						height,
						shiftedTranscriptCommit.start,
						shiftedTranscriptCommit.end,
					)
				)
					return;
			} else if (finalTop > baselineTop) {
				if (!this.#commitSettledRowsToScrollback(newLines, width, height, baselineTop, finalTop)) return;
			}
			if (
				viewportRepaint(
					rebuiltViewport ? "rebuilt transcript with changed geometry" : "live transcript tail settled",
					finalTop,
				)
			) {
				this.#liveTailActive = false;
				this.#scrollbackResumeViewportTop = shiftedTranscriptCommit
					? undefined
					: baselineTop > finalTop
						? baselineTop
						: undefined;
				this.#foldedHistory = undefined;
				// A reflowed snapshot is measured at the new width. Keeping
				// its old length would misclassify the next reply as regrowth.
				this.#durableLineCount = reflow ? newLines.length : Math.max(this.#durableLineCount, newLines.length);
				this.#durableRenderedLines = newLines.slice();
				this.#durableRawLines = rawLines.slice();
				this.#nativeScrollbackViewportTop = shiftedTranscriptCommit
					? finalTop
					: Math.max(this.#nativeScrollbackViewportTop, finalTop);
				this.#nativeScrollbackAdmissionPending = false;
				if (restartViewportRepaintPending) {
					this.#restartDurableLineCount = 0;
					this.#restartDurableRenderedLines = [];
					this.#restartDurableRawLines = [];
					this.#restartDurableWidth = 0;
					this.#restartViewportRepaintPending = false;
				}
				if (this.#widthSettleRepairPending) {
					this.requestRender(true, "resize.width-settled.deferred");
				}
			}
			return;
		}
		if (
			widthChanged &&
			!this.#legacyMultiplexerFullRender &&
			!initialRender &&
			(!resizeRenderMutationQueued ||
				!durableAppend ||
				!logicalAppend ||
				retainedLength < 0 ||
				retainedLength >= newLines.length) &&
			useViewportRepaintPath
		) {
			// Resize-only frames, and frames without a proven append suffix, repaint
			// the live viewport without replaying durable history. Only on viewport-
			// repaint hosts (multiplexers, Windows Terminal, process terminals); plain
			// terminals fall through to fullRender so the whole frame is replayed.
			if (forcedRenderQueued) this.#fullRedrawCount += 1;
			viewportRepaint(`terminal width changed (${this.#previousWidth} -> ${width})`, true, true);
			return;
		}
		if (widthChanged && !initialRender && resizeRenderMutationQueued) {
			this.#latestRenderedLines = newLines.slice(0, retainedLength);
			if (this.#virtualViewport) this.#commitLatestRaw(rawLines.slice(0, retainedLength));
			coalescedWidthAppend = true;
		}

		const debugRedraw = this.#debugRedraw;
		const logRedraw = (reason: string): void => {
			if (!debugRedraw) return;
			const msg = `[${new Date().toISOString()}] fullRender: ${reason} (new=${newLines.length}, height=${height})\n`;
			this.#appendDebugRedrawLog(msg);
		};

		if (restartViewportRepaintPending && initialRender) {
			if (liveTailPresent) {
				// A live tail surviving a temporary stop must stay viewport-only:
				// never append unsettled rows into native scrollback on restart.
				if (!this.#liveTailActive) {
					this.#liveTailActive = true;
					const committedFrontier = Math.max(
						this.#nativeScrollbackViewportTop,
						this.#scrollbackResumeViewportTop ?? 0,
					);
					this.#liveTailBaselineViewportTop = Math.max(Math.max(0, newLines.length - height), committedFrontier);
				}
				this.#nativeScrollbackAdmissionPending = false;
				if (viewportRepaint("live transcript tail after temporary stop")) {
					this.#restartDurableLineCount = 0;
					this.#restartDurableRenderedLines = [];
					this.#restartDurableRawLines = [];
					this.#restartDurableWidth = 0;
					this.#restartViewportRepaintPending = false;
				}
				return;
			}
			const restartAppendProven =
				width === this.#restartDurableWidth &&
				rawLines.length >= this.#restartDurableLineCount &&
				rawLines
					.slice(0, this.#restartDurableLineCount)
					.every((line, index) => line === this.#restartDurableRawLines[index]);
			// A pending stranded-contraction resume frontier owns admission from its
			// committed prefix. Writing an append directly would leapfrog that frontier
			// and let the later staging path replay the same rows, so route the suffix
			// through the frontier-aware admission path instead.
			const restartDirectAppendAllowed = this.#scrollbackResumeViewportTop === undefined;
			if (restartAppendProven && restartDirectAppendAllowed && rawLines.length > this.#restartDurableLineCount) {
				const appendBuffer = this.#frameSynchronizedOutput(
					newLines.slice(this.#restartDurableLineCount).join("\r\n"),
				);
				if (!this.#writeTerminal(appendBuffer)) return;
				// The append already reached native scrollback. Advance both the live
				// frontier and the retained restart baseline before the viewport write:
				// a subsequent terminal failure must not re-admit this suffix on restart.
				this.#durableLineCount = newLines.length;
				this.#durableRenderedLines = newLines.slice();
				this.#durableRawLines = rawLines.slice();
				this.#restartDurableLineCount = newLines.length;
				this.#restartDurableRenderedLines = newLines.slice();
				this.#restartDurableRawLines = rawLines.slice();
				this.#restartDurableWidth = width;
			}
			if (viewportRepaint("restart after temporary stop")) {
				if (restartAppendProven && restartDirectAppendAllowed) {
					this.#durableLineCount = newLines.length;
					this.#durableRenderedLines = newLines.slice();
					this.#durableRawLines = rawLines.slice();
				} else {
					this.#durableLineCount = this.#restartDurableLineCount;
					this.#durableRenderedLines = this.#restartDurableRenderedLines.slice();
					this.#durableRawLines = this.#restartDurableRawLines.slice();
				}
				this.#restartDurableLineCount = 0;
				this.#restartDurableRenderedLines = [];
				this.#restartDurableRawLines = [];
				this.#restartDurableWidth = 0;
				this.#handoffHeight = 0;
				this.#restartViewportRepaintPending = false;
			}
			return;
		}
		// First render - just output everything without clearing (assumes clean screen)
		// unless we're restarting after a stop() which leaves stale content
		if (initialRender) {
			logRedraw("first render");
			const shouldClear = this.#restartNeedsClear;
			this.#restartNeedsClear = false;
			fullRender(shouldClear, "first render");
			return;
		}

		// Width changes always need a full re-render because wrapping changes, unless
		// a proven coalesced append is continuing through the durable append path.
		if (widthChanged && !coalescedWidthAppend) {
			// Measure only where the reflow decision is consumed. Viewport-only
			// resize repaints return above; coalesced appends also skip this scan.
			const widthReflowRequired =
				this.#previousWidth > 0 &&
				rawLines.some(line => {
					TUI.#renderCounters.widthReflowScanRows += 1;
					if (TERMINAL.isImageLine(line)) return false;
					TUI.#renderCounters.widthReflowVisibleWidthCalls += 1;
					return visibleWidth(line) > Math.min(this.#previousWidth, width);
				});
			if (!widthReflowRequired) {
				this.#widthSettleRepairPending = false;
				logRedraw(`terminal width changed without reflow (${this.#previousWidth} -> ${width})`);
				if (useViewportRepaintPath) {
					viewportRepaint(`terminal width changed without reflow (${this.#previousWidth} -> ${width})`);
				} else {
					fullRender(true, "terminal width changed without reflow");
				}
				return;
			}
			if (useViewportRepaintPath) {
				logRedraw(`terminal width changed (${this.#previousWidth} -> ${width})`);
				// In viewport-repaint sessions a per-event full replay can either pile
				// the transcript back onto scrollback (tmux/screen) or visibly jump to
				// the transcript top (Windows Terminal). Repaint the viewport only,
				// mirroring the height-change branch and neutralizing fake width
				// changes from requestRender(true).
				viewportRepaint(`terminal width changed (${this.#previousWidth} -> ${width})`);
			} else {
				logRedraw(`terminal width changed (${this.#previousWidth} -> ${width})`);
				fullRender(true, "terminal width changed");
			}
			return;
		}

		// Height changes normally need a full re-render to keep the visible viewport aligned,
		// but Termux changes height when the software keyboard shows or hides.
		// In that environment, a full redraw causes the entire history to replay on every toggle.
		if (heightChanged) {
			if (useViewportRepaintPath) {
				viewportRepaint(`terminal height changed (${this.#previousHeight} -> ${height})`);
				return;
			}
			logRedraw(`terminal height changed (${this.#previousHeight} -> ${height})`);
			fullRender(true, "terminal height changed");
			return;
		}

		// Content shrunk below the previous render and no overlays - re-render to clear empty rows.
		// This is the explicit clearOnShrink opt-in. Erasing native scrollback also removes
		// pre-TUI/shell history the application cannot reconstruct, so it must never run
		// without current consent (configured via setClearOnShrink() or GJC_CLEAR_ON_SHRINK).
		if (this.#clearOnShrinkReplays() && newLines.length < this.#previousLines.length) {
			logRedraw(`clearOnShrink (prev=${this.#previousLines.length}, new=${newLines.length})`);
			this.#liveTailActive = false;
			this.#foldedHistory = undefined;
			fullRender(true, "clearOnShrink", true, true);
			return;
		}

		// Find first and last changed lines
		let firstChanged = -1;
		let lastChanged = -1;
		const maxLines = Math.max(newLines.length, this.#previousLines.length);
		if (renderMetrics.enabled) renderMetrics.recordLineCount("diffed", maxLines - diffStart);
		// When the off-screen prefix was reused (virtual viewport), it is verified
		// unchanged (raw value equality), so the diff can safely start at the window boundary.
		for (let i = diffStart; i < maxLines; i++) {
			const oldLine = i < this.#previousLines.length ? this.#previousLines[i] : "";
			const newLine = i < newLines.length ? newLines[i] : "";

			if (oldLine !== newLine) {
				if (firstChanged === -1) {
					firstChanged = i;
				}
				lastChanged = i;
			}
		}
		// Regrowth entirely within rows already committed before a contraction is
		// a viewport repaint, never a new scrollback append.
		if (
			!initialRender &&
			!coalescedWidthAppend &&
			newLines.length > this.#previousLines.length &&
			newLines.length <= this.#durableLineCount &&
			!committedPrefixIntact &&
			!distinctPostContractionRows
		) {
			viewportRepaint("content regrowth within durable history", true, true);
			return;
		}
		const appendedLines = newLines.length > this.#previousLines.length || durableAppend;
		if (appendedLines) {
			if (
				this.#nativeScrollbackAdmissionPending &&
				this.#durableLineCount <= firstChanged &&
				previousLogicalFrame.length < newLines.length &&
				firstChanged >= previousLogicalFrame.length
			) {
				// Following a manual viewport repaints the live frame in place, so its
				// newest rows are not yet in native scrollback. Advance by a newline
				// before emitting the new frontier; the terminal admits the existing
				// bottom row without replaying its bytes.
				firstChanged = previousLogicalFrame.length;
			} else if (coalescedWidthAppend && retainedLength >= 0) {
				// The terminal reflows the retained prefix during a resize. Emit only
				// the proven durable suffix; replaying the reflowed prefix would append
				// historical rows to native scrollback a second time.
				firstChanged = retainedLength;
			} else if (firstChanged === -1 || (durableAppend && firstChanged === previousLogicalFrame.length)) {
				// A resize repaint updates #latestRenderedLines without committing the
				// reflowed viewport rows to scrollback. Never rewind the suffix start
				// below that repaint boundary: doing so re-emits reflow rows on the
				// following real append. A contraction can still retain a higher
				// durable boundary, hence the maximum.
				firstChanged =
					durableAppend && !coalescedWidthAppend && !distinctPostContractionRows
						? Math.max(this.#durableLineCount, previousLogicalFrame.length)
						: previousLogicalFrame.length;
			}
			lastChanged = newLines.length - 1;
		}
		let appendStart =
			appendedLines &&
			firstChanged > 0 &&
			(firstChanged === this.#previousLines.length ||
				firstChanged === previousLogicalFrame.length ||
				firstChanged === this.#durableLineCount);
		if (firstChanged >= 0) {
			const changedTop = firstChanged;
			let expanded: boolean;
			do {
				const priorTop = firstChanged;
				const priorBottom = lastChanged + 1;
				for (const placement of previousKittyPlacementSpans) {
					const placementBottom = placement.row + placement.rows;
					if (placement.row >= priorBottom || placementBottom <= priorTop) continue;
					firstChanged = Math.min(firstChanged, placement.row);
					lastChanged = Math.max(lastChanged, placementBottom - 1);
				}
				expanded = firstChanged !== priorTop || lastChanged + 1 !== priorBottom;
			} while (expanded);
			if (firstChanged !== changedTop) appendStart = false;
		}

		// No changes - but still need to update hardware cursor position if it moved
		if (firstChanged === -1) {
			this.#viewportTopRow = Math.max(0, this.#maxLinesRendered - height);
			if (this.#writeCursorPosition(cursorPos, newLines.length)) this.#refreshPaintedLiveViewportObservation(height);
			return;
		}
		const nextLiveViewportTop = Math.max(0, newLines.length - height);
		if (
			this.#rasterLeases.size > 0 &&
			this.#rasterCleanup.size === 0 &&
			!newLines.slice(Math.max(0, newLines.length - height)).some(line => TERMINAL.isImageLine(line))
		) {
			viewportRepaint("changed frame with active raster lease");
			return;
		}
		if (newLines.length < this.#previousLines.length && nextLiveViewportTop !== prevViewportTop) {
			// Capture the previous frame before viewportRepaint commits the new frame.
			const contractionPreviousLines = this.#previousLines;
			if (offscreenTranscriptShift) {
				const oldTranscriptEnd = Math.min(previousTranscriptLineCount, contractionPreviousLines.length);
				const newTranscriptEnd = Math.min(nextTranscriptLineCount, newLines.length);
				const commitStart = Math.max(
					0,
					Math.min(this.#nativeScrollbackViewportTop, oldTranscriptEnd) + offscreenTranscriptShift.offset,
				);
				const commitEnd = Math.min(nextLiveViewportTop, newTranscriptEnd);
				if (
					commitEnd > commitStart &&
					!this.#commitSettledRowsToScrollback(newLines, width, height, commitStart, commitEnd)
				)
					return;
			}
			const repainted = viewportRepaint(
				`content contraction changed viewport top (${prevViewportTop} -> ${nextLiveViewportTop})`,
			);
			if (repainted && strandedContraction) {
				// The stranded contraction repaints an already-committed tail into the live
				// viewport. Keep native admission at the pre-contraction committed prefix so
				// later appends repaint this tail in place until new output scrolls past it.
				// The admission boundary is logical. Leading padding belongs only to the painted frame.
				const previousTranscriptEnd = Math.min(previousTranscriptLineCount, contractionPreviousLines.length);
				const nextTranscriptEnd = Math.min(sourceTranscriptLineCount, newLines.length);
				const committedTop = Math.min(nextTranscriptEnd - leading, this.#nativeScrollbackViewportTop);
				let commonTranscriptSuffix = 0;
				while (
					commonTranscriptSuffix < previousTranscriptEnd - previousLeading &&
					commonTranscriptSuffix < nextTranscriptEnd - leading &&
					contractionPreviousLines[previousTranscriptEnd - 1 - commonTranscriptSuffix] ===
						newLines[nextTranscriptEnd - 1 - commonTranscriptSuffix]
				) {
					commonTranscriptSuffix += 1;
				}
				// A mixed insertion can replace already-committed rows above the viewport with
				// genuinely new transcript rows, which later growth must re-admit from the
				// earliest changed row. When the new transcript instead retains a shifted tail
				// of already-committed rows (a historical output collapse), rewinding to the
				// first changed row would re-emit that retained suffix into native scrollback.
				let admissionTop = committedTop;
				if (commonTranscriptSuffix === 0) {
					for (let index = 0; index < committedTop; index += 1) {
						if (contractionPreviousLines[previousLeading + index] !== newLines[leading + index]) {
							admissionTop = index;
							break;
						}
					}
				}
				this.#scrollbackResumeViewportTop = admissionTop;
				this.#nativeScrollbackViewportTop = admissionTop;
				this.#durableLineCount = newLines.length;
				this.#durableRenderedLines = newLines.slice();
				this.#durableRawLines = rawLines.slice();
			}
			return;
		}
		if (distinctPostContractionRows) this.#scrollbackResumeViewportTop = undefined;
		if (
			appendedLines &&
			this.#scrollbackResumeViewportTop !== undefined &&
			nextLiveViewportTop > prevViewportTop &&
			!distinctPostContractionRows
		) {
			const resumeViewportTop = this.#scrollbackResumeViewportTop;
			if (nextLiveViewportTop <= resumeViewportTop) {
				viewportRepaint(
					`content expansion below committed scrollback frontier (${prevViewportTop} -> ${nextLiveViewportTop}, frontier=${resumeViewportTop})`,
				);
				return;
			}

			const previousLines = this.#previousLines;
			const previousWidth = this.#previousWidth;
			const previousHeight = this.#previousHeight;
			if (
				!viewportRepaint(
					`staging committed scrollback frontier before resumed admission (${prevViewportTop} -> ${resumeViewportTop} -> ${nextLiveViewportTop})`,
					resumeViewportTop,
				)
			) {
				return;
			}
			previousKittyPlacementSpans = this.#kittyPlacementSpans;
			this.#previousLines = previousLines;
			this.#previousWidth = previousWidth;
			this.#previousHeight = previousHeight;
			prevViewportTop = resumeViewportTop;
			viewportTop = resumeViewportTop;
			hardwareCursorRow = this.#hardwareCursorRow;
			firstChanged = resumeViewportTop;
			appendStart = false;
			this.#scrollbackResumeViewportTop = undefined;
		}
		// All changes are in deleted lines (nothing to render, just clear)
		if (firstChanged >= newLines.length) {
			if (this.#previousLines.length > newLines.length) {
				const deletePlan = this.#kittyPlacementDeletePlan(previousKittyPlacementSpans, nextKittyPlacementSpans, [
					{ top: firstChanged, bottom: lastChanged + 1 },
				]);
				let buffer = deletePlan.output;
				if (shellExitCursorPrelude) {
					buffer = shellExitCursorPrelude.seq + buffer;
					hardwareCursorRow = shellExitCursorPrelude.row;
				}
				// Move to end of new content (clamp to 0 for empty content)
				const targetRow = Math.max(0, newLines.length - 1);
				const lineDiff = computeLineDiff(targetRow);
				if (lineDiff > 0) buffer += `\x1b[${lineDiff}B`;
				else if (lineDiff < 0) buffer += `\x1b[${-lineDiff}A`;
				buffer += "\r";
				// Clear extra lines without scrolling
				const extraLines = this.#previousLines.length - newLines.length;
				if (extraLines > height) {
					logRedraw(`extraLines > height (${extraLines} > ${height})`);
					viewportRepaint(`extraLines > height (${extraLines} > ${height})`);
					return;
				}
				const clearStartOffset = newLines.length > 0 && extraLines > 0 ? 1 : 0;
				if (clearStartOffset > 0) {
					buffer += `\x1b[${clearStartOffset}B`;
				}
				for (let i = 0; i < extraLines; i++) {
					buffer += `\r${" ".repeat(width)}`;
					if (i < extraLines - 1) buffer += "\x1b[1B";
				}
				const moveUp = extraLines - 1 + clearStartOffset;
				if (moveUp > 0) {
					buffer += `\x1b[${moveUp}A`;
				}
				const { seq, toRow } = this.#cursorControlSequence(cursorPos, newLines.length, targetRow);
				buffer += seq;
				buffer = this.#frameSynchronizedOutput(buffer);
				if (this.#staleHostFrameGeometry(width, height)) return;
				if (
					!this.#writeRenderBufferAndReanchorImeCursor(buffer, cursorPos, newLines.length, () => {
						this.#cursorRow = targetRow;
						this.#hardwareCursorRow = toRow;
						this.#previousLines = newLines;
						this.#previousWidth = width;
						this.#previousHeight = height;
						this.#maxLinesRendered = newLines.length;
						this.#viewportTopRow = Math.max(0, newLines.length - height);
						this.#kittyPlacementSpans = this.#kittyCommittedPlacementsAfterPaint(
							previousKittyPlacementSpans,
							nextKittyPlacementSpans,
							deletePlan,
							[],
						);
						this.#manualTranscriptLineCount = nextTranscriptLineCount;
						this.#manualSuffixLineCount = nextSuffixLineCount;
						this.#manualFrontierSpacerLineCount = frontierSpacerLineCount;
						this.#refreshPaintedLiveViewportObservation(height);
					})
				)
					return;
				this.#latestRenderedLines = newLines;
				if (this.#virtualViewport) this.#commitLatestRaw(rawLines, frameAnchorProvenance);
				this.#transcriptIdentityReplaced = false;
			}
			this.#latestRenderedLines = newLines;
			if (this.#virtualViewport) this.#commitLatestRaw(rawLines, frameAnchorProvenance);
			this.#durableLineCount = Math.max(this.#durableLineCount, newLines.length);
			this.#previousWidth = width;
			this.#previousHeight = height;
			this.#maxLinesRendered = newLines.length;
			this.#viewportTopRow = Math.max(0, newLines.length - height);
			this.#manualTranscriptLineCount = nextTranscriptLineCount;
			this.#manualSuffixLineCount = nextSuffixLineCount;
			this.#manualFrontierSpacerLineCount = frontierSpacerLineCount;
			this.#refreshPaintedLiveViewportObservation(height);
			return;
		}

		// Differential rendering can only touch what was actually visible. If a
		// streaming status/header line changes above a live-following viewport, keep
		// the terminal pinned by diffing from the visible top instead of clearing and
		// replaying the transcript. Historical mutations repaint the viewport so
		// native scrollback is never replayed or repaired.
		// When a historical mutation is accompanied by growth, commit only the
		// changed visible suffix. This advances native scrollback without replaying
		// the mutated off-screen prefix; the latest frame is updated below so each
		// appended row is emitted exactly once.
		if (firstChanged < prevViewportTop && appendedLines) {
			if (offscreenTranscriptShift) {
				const oldTranscriptEnd = Math.min(previousTranscriptLineCount, this.#previousLines.length);
				const newTranscriptEnd = Math.min(nextTranscriptLineCount, newLines.length);
				const oldNative = Math.min(this.#nativeScrollbackViewportTop, oldTranscriptEnd);
				const finalTop = Math.max(0, newLines.length - height);
				const commitStart = Math.max(0, oldNative + offscreenTranscriptShift.offset);
				const commitEnd = Math.min(finalTop, newTranscriptEnd);
				const reason = `offscreen transcript shifted (offset=${offscreenTranscriptShift.offset}, score=${offscreenTranscriptShift.score})`;
				logRedraw(reason);
				if (useViewportRepaintPath || retainedFrontierContraction) {
					if (
						commitEnd > commitStart &&
						!this.#commitSettledRowsToScrollback(newLines, width, height, commitStart, commitEnd)
					)
						return;
					if (!viewportRepaint(reason, finalTop)) return;
					this.#durableLineCount = newLines.length;
					this.#durableRenderedLines = newLines.slice();
					this.#durableRawLines = rawLines.slice();
					this.#nativeScrollbackViewportTop = Math.max(this.#nativeScrollbackViewportTop, finalTop);
					return;
				}
				fullRender(true, reason);
				return;
			}
			// A substitution above the viewport (a streaming status line, say) leaves
			// every later row at its original index, so the visible suffix can still be
			// committed. An insertion *inside* the off-screen prefix instead displaces
			// committed content down across the scrollback frontier: the rows this
			// frame would commit already sit in native scrollback under their old
			// index, so emitting them appends a second copy — a pending tool block
			// stranded above its own completed copy, with the rows between duplicated.
			//
			// Rendered bytes carry no row identity, so no test on them can prove which
			// logical row moved: a substitution changes rows without moving anything,
			// an insertion moves everything without necessarily changing any given row,
			// and a run of repeated rows makes a plain append look exactly like a
			// displacement. Since the two are not always distinguishable, look for the
			// harm rather than the cause, and require both halves of it.
			//
			// First, a displacement moves the whole visible region down by one uniform
			// offset, so the previously visible rows must reappear almost intact
			// `offset` rows lower. Second — and this is what an append behind repeated
			// rows cannot fake — the rows that displacement pulls into the top of the
			// visible region must be exactly the last `offset` rows already committed
			// to native scrollback. That second half is the damage itself: those rows
			// are about to be emitted a second time. Rows merely rewritten in place
			// push nothing back into view, so they still commit their suffix.
			const shift = newLines.length - this.#previousLines.length;
			const visibleRows = this.#previousLines.length - prevViewportTop;
			if (shift > 0 && prevViewportTop > diffStart && visibleRows > 1) {
				for (let offset = 1; offset <= Math.min(shift, prevViewportTop, visibleRows - 1); offset++) {
					let recommittedRows = 0;
					for (let j = 0; j < offset; j++) {
						if (this.#previousLines[prevViewportTop - offset + j] === newLines[prevViewportTop + j]) {
							recommittedRows += 1;
						}
					}
					if (recommittedRows < offset) continue;
					let displacedRows = 0;
					for (let i = prevViewportTop; i < this.#previousLines.length; i++) {
						if (this.#previousLines[i] === newLines[i + offset]) displacedRows += 1;
					}
					if (displacedRows < visibleRows - offset) continue;
					const reason = `offscreen insertion displaced committed rows (${firstChanged} < ${prevViewportTop}, offset=${offset}/${visibleRows})`;
					logRedraw(reason);
					if (useViewportRepaintPath || retainedFrontierContraction) viewportRepaint(reason);
					else fullRender(true, reason);
					return;
				}
			}
			let suffixStart = -1;
			for (let i = Math.max(diffStart, prevViewportTop); i < maxLines; i++) {
				const oldLine = i < this.#previousLines.length ? this.#previousLines[i] : "";
				const newLine = i < newLines.length ? newLines[i] : "";
				if (oldLine !== newLine) {
					suffixStart = i;
					break;
				}
			}
			if (suffixStart >= 0) {
				firstChanged = suffixStart;
				appendStart =
					firstChanged > 0 &&
					(firstChanged === previousLogicalFrame.length || firstChanged === this.#durableLineCount);
			}
		}
		// A transient width-reflow repaint can leave the latest logical frame
		// above the durable boundary: those reflowed rows are visible, but were
		// intentionally not committed to native scrollback. If a later update
		// has the same row count and changes only that off-screen prefix,
		// `durableAppend` is true solely because the boundary is stale. Treat it
		// as a viewport repaint rather than moving through or replaying history.
		if (
			firstChanged < prevViewportTop &&
			newLines.length === previousLogicalFrame.length &&
			this.#latestRenderedLines.length > this.#durableLineCount
		) {
			logRedraw("offscreen mutation after transient reflow");
			viewportRepaint("offscreen mutation after transient reflow");
			return;
		}

		if (firstChanged < prevViewportTop && !durableAppend) {
			if (offscreenTranscriptShift) {
				const oldTranscriptEnd = Math.min(previousTranscriptLineCount, this.#previousLines.length);
				const newTranscriptEnd = Math.min(nextTranscriptLineCount, newLines.length);
				const oldNative = Math.min(this.#nativeScrollbackViewportTop, oldTranscriptEnd);
				const commitStart = Math.max(0, oldNative + offscreenTranscriptShift.offset);
				const commitEnd = Math.min(naturalViewportTop, newTranscriptEnd);
				const reason = `offscreen transcript shifted (offset=${offscreenTranscriptShift.offset}, score=${offscreenTranscriptShift.score})`;
				logRedraw(reason);
				if (this.#liveOverlapEnd > 0) {
					this.#liveOverlapEnd = Math.max(0, this.#liveOverlapEnd + offscreenTranscriptShift.offset);
				}
				if (useViewportRepaintPath || retainedFrontierContraction) {
					if (
						commitEnd > commitStart &&
						!this.#commitSettledRowsToScrollback(newLines, width, height, commitStart, commitEnd)
					)
						return;
					if (!viewportRepaint(reason, naturalViewportTop)) return;
					this.#durableLineCount = newLines.length;
					this.#durableRenderedLines = newLines.slice();
					this.#durableRawLines = rawLines.slice();
					this.#nativeScrollbackViewportTop = naturalViewportTop;
					return;
				}
				fullRender(true, reason);
				return;
			}
			logRedraw(`firstChanged < viewportTop (${firstChanged} < ${prevViewportTop})`);
			if (useViewportRepaintPath || retainedFrontierContraction) {
				viewportRepaint(`firstChanged < viewportTop (${firstChanged} < ${prevViewportTop})`);
			} else {
				fullRender(true, "firstChanged < viewportTop");
			}
			return;
		}
		// Render from first changed line to end
		const renderEnd = Math.min(lastChanged, newLines.length - 1);
		// Build buffer with all updates wrapped in synchronized output
		const deletePlan = this.#kittyPlacementDeletePlan(previousKittyPlacementSpans, nextKittyPlacementSpans, [
			{ top: firstChanged, bottom: lastChanged + 1 },
		]);
		let buffer = deletePlan.output;
		if (shellExitCursorPrelude) {
			buffer = shellExitCursorPrelude.seq + buffer;
			hardwareCursorRow = shellExitCursorPrelude.row;
		}
		const prevViewportBottom = prevViewportTop + height - 1;
		const nativeScrollbackAdmission =
			appendedLines &&
			this.#nativeScrollbackAdmissionPending &&
			this.#durableLineCount <= firstChanged &&
			previousLogicalFrame.length < newLines.length &&
			firstChanged >= previousLogicalFrame.length &&
			appendStart;
		if (nativeScrollbackAdmission) {
			// A live repaint can leave the hardware cursor one row beyond the
			// logical frontier when the bottom row wrapped at terminal width.
			// Let the geometry branch perform the native scroll from that row;
			// moving back first would only advance a blank row.
			appendStart = false;
		}
		const moveTargetRow = coalescedWidthAppend
			? newLines.length - 1
			: nativeScrollbackAdmission
				? firstChanged
				: appendStart
					? firstChanged - 1
					: firstChanged;
		const appendWillScroll = appendStart && moveTargetRow >= prevViewportBottom;
		if (
			(moveTargetRow > prevViewportBottom || appendWillScroll || renderEnd > prevViewportBottom) &&
			this.#rasterLeases.size > 0 &&
			this.#rasterCleanup.size === 0 &&
			!newLines.slice(Math.max(0, newLines.length - height)).some(line => TERMINAL.isImageLine(line))
		) {
			viewportRepaint("streaming append with active raster lease");
			return;
		}
		if (moveTargetRow > prevViewportBottom) {
			if (nativeScrollbackAdmission) {
				// The logical cursor row can be one row ahead of the physical xterm
				// cursor after a live viewport repaint (a full-width row leaves a
				// pending wrap). CUD is bounded by the terminal's scroll margin, so
				// moving by one viewport height reliably reaches the physical bottom
				// without replaying any transcript bytes.
				buffer += `\x1b[${Math.max(1, height)}B`;
			} else {
				const currentScreenRow = Math.max(0, Math.min(height - 1, hardwareCursorRow - prevViewportTop));
				const moveToBottom = height - 1 - currentScreenRow;
				if (moveToBottom > 0) {
					buffer += `\x1b[${moveToBottom}B`;
				}
			}
			const scroll = moveTargetRow - prevViewportBottom;
			// Native admission follows a repaint at the live bottom. Use IND rather
			// than LF so the terminal performs one unambiguous scroll without
			// reinterpreting a pending wrapped row.
			buffer += (nativeScrollbackAdmission ? "\r\x1bD" : "\r\n").repeat(scroll);
			prevViewportTop += scroll;
			viewportTop += scroll;
			hardwareCursorRow = moveTargetRow;
		}

		// Move cursor to first changed line (use hardwareCursorRow for actual position)
		const lineDiff = computeLineDiff(moveTargetRow);
		if (lineDiff > 0) {
			buffer += `\x1b[${lineDiff}B`; // Move down
		} else if (lineDiff < 0) {
			buffer += `\x1b[${-lineDiff}A`; // Move up
		}

		buffer += appendStart ? "\r\n" : "\r"; // Move to column 0

		// Only render changed lines (firstChanged to lastChanged), not all lines to end.
		// This reduces flicker when only a single line changes (e.g., spinner animation).
		const preserveRasterLeases =
			this.#rasterLeases.size > 0 &&
			this.#rasterCleanup.size === 0 &&
			moveTargetRow <= prevViewportBottom &&
			!newLines.slice(firstChanged, renderEnd + 1).some(line => TERMINAL.isImageLine(line));
		for (let i = firstChanged; i <= renderEnd; i++) {
			if (i > firstChanged) buffer += "\r\n";
			if (!preserveRasterLeases) buffer += "\x1b[2K";
			const line = newLines[i];
			let truncatedLine = line;
			const isImage = TERMINAL.isImageLine(line);
			const lineWidth = isImage ? 0 : this.#visibleWidthForDifferentialGuard(line);
			let emittedWidth: number | undefined = lineWidth;
			if (!isImage && lineWidth > width) {
				if (debugRedraw) {
					const debugData = [
						`[TUI Truncate] ${new Date().toISOString()}`,
						`Line ${i} truncated: ${lineWidth} > ${width}`,
						`Content preview: ${line.slice(0, 100)}...`,
						"",
					].join("\n");
					try {
						this.#appendDebugRedrawLog(debugData);
					} catch {
						// Ignore write errors - truncation should still work
					}
				}
				truncatedLine = truncateToWidth(line, width, Ellipsis.Omit);
				// Re-append the terminator: truncateToWidth removes trailing
				// content past the visible-width budget, which may also drop the
				// terminator appended by #applyLineResets. Match the conditional
				// OSC 8 close strategy used there.
				truncatedLine += truncatedLine.includes("\x1b]8;") ? LINE_TERMINATOR : SEGMENT_RESET;
				emittedWidth = undefined;
			}
			// Non-image lines are pre-terminated/normalized by #applyLineResets;
			// truncated lines re-append LINE_TERMINATOR above. While a raster lease
			// occupies this screen row, clear and redraw only the complementary cell
			// spans so ordinary input cannot erase the inline image.
			if (preserveRasterLeases) {
				const screenRow = i - viewportTop;
				for (const segment of this.#unleasedRowSegments(screenRow, width)) {
					buffer += `\x1b[${segment.column + 1}G\x1b[${segment.width}X`;
					buffer += `${sliceByColumn(truncatedLine, segment.column, segment.width, true)}${SEGMENT_RESET}`;
				}
			} else {
				buffer += this.#padLineToWidth(truncatedLine, width, emittedWidth);
			}
		}

		// Track where cursor ended up after rendering
		let finalCursorRow = renderEnd;

		// If we had more lines before, clear them and move cursor back
		if (this.#previousLines.length > newLines.length) {
			// Move to end of new content first if we stopped before it
			if (renderEnd < newLines.length - 1) {
				const moveDown = newLines.length - 1 - renderEnd;
				buffer += `\x1b[${moveDown}B`;
				finalCursorRow = newLines.length - 1;
			}
			const extraLines = this.#previousLines.length - newLines.length;
			for (let i = newLines.length; i < this.#previousLines.length; i++) {
				buffer += `\r\n${" ".repeat(width)}`;
			}
			// Move cursor back to end of new content
			buffer += `\x1b[${extraLines}A`;
		}

		const { seq, toRow } = this.#cursorControlSequence(cursorPos, newLines.length, finalCursorRow);
		buffer += seq;
		buffer = this.#frameSynchronizedOutput(buffer);

		if ($pickflag("GJC_TUI_DEBUG", "PI_TUI_DEBUG")) {
			const debugData = [
				`firstChanged: ${firstChanged}`,
				`viewportTop: ${viewportTop}`,
				`cursorRow: ${this.#cursorRow}`,
				`height: ${height}`,
				`lineDiff: ${lineDiff}`,
				`hardwareCursorRow: ${hardwareCursorRow}`,
				`hardwareCursorRow (post): ${this.#hardwareCursorRow}`,
				`renderEnd: ${renderEnd}`,
				`finalCursorRow: ${finalCursorRow}`,
				`cursorPos: ${JSON.stringify(cursorPos)}`,
				`newLines.length: ${newLines.length}`,
				`latestRenderedLines.length: ${this.#latestRenderedLines.length}`,
				"",
				"=== newLines ===",
				JSON.stringify(newLines, null, 2),
				"",
				"=== latestRenderedLines ===",
				JSON.stringify(this.#latestRenderedLines, null, 2),
				"",
				"=== buffer ===",
				JSON.stringify(buffer),
			].join("\n");
			this.#writeRenderDebugDump(debugData);
		}

		// Write entire buffer at once. Once those bytes are accepted, the painted
		// frame and geometry are authoritative even when the optional IME cursor
		// write subsequently detaches the terminal.
		if (this.#staleHostFrameGeometry(width, height)) return;
		if (
			!this.#writeRenderBufferAndReanchorImeCursor(
				buffer,
				cursorPos,
				newLines.length,
				() => {
					this.#hardwareCursorRow = toRow;
					this.#cursorRow = Math.max(0, newLines.length - 1);
					const scrolled = Math.max(0, newLines.length - Math.max(height, this.#previousLines.length));
					this.#ownedTerminalRows = Math.max(
						Math.min(newLines.length, height),
						this.#ownedTerminalRows + scrolled,
					);
					this.#maxLinesRendered = newLines.length;
					this.#viewportTopRow = Math.max(0, newLines.length - height);
					this.#nativeScrollbackViewportTop = Math.max(this.#nativeScrollbackViewportTop, this.#viewportTopRow);
					this.#previousLines = newLines;
					this.#previousWidth = width;
					this.#previousHeight = height;
					this.#kittyPlacementSpans = this.#kittyCommittedPlacementsAfterPaint(
						previousKittyPlacementSpans,
						nextKittyPlacementSpans,
						deletePlan,
						[{ top: firstChanged, bottom: renderEnd + 1 }],
					);
					this.#manualTranscriptLineCount = nextTranscriptLineCount;
					this.#manualSuffixLineCount = nextSuffixLineCount;
					this.#manualFrontierSpacerLineCount = frontierSpacerLineCount;
					this.#refreshPaintedLiveViewportObservation(height);
				},
				preserveRasterLeases,
			)
		)
			return;
		this.#latestRenderedLines = newLines;
		if (this.#virtualViewport) this.#commitLatestRaw(rawLines, frameAnchorProvenance);
		this.#durableLineCount = Math.max(this.#durableLineCount, newLines.length);
		this.#recordDurableLines(newLines, rawLines, firstChanged, renderEnd);
		this.#nativeScrollbackAdmissionPending = false;
		this.#transcriptIdentityReplaced = false;
	}

	/**
	 * Build cursor control sequences to position the hardware cursor for the IME
	 * candidate window. Returns escape sequences and the resulting cursor row for
	 * the caller to update `#hardwareCursorRow`. The sequences should be appended
	 * into the caller's own synchronized output block to avoid a flicker between
	 * content and cursor frames.
	 */
	#cursorControlSequence(
		cursorPos: { row: number; col: number } | null,
		totalLines: number,
		fromRow: number,
	): { seq: string; toRow: number } {
		if (!cursorPos || totalLines <= 0) {
			const hide = this.#useImeBlockCursor ? "\x1b[0 q\x1b[?25l" : "\x1b[?25l";
			return { seq: hide, toRow: fromRow };
		}

		// Clamp cursor position to valid range
		const targetRow = Math.max(0, Math.min(cursorPos.row, totalLines - 1));
		const targetCol = Math.max(0, cursorPos.col);

		// Move cursor from current position to target
		const rowDelta = targetRow - fromRow;
		let seq = "";
		if (rowDelta > 0) {
			seq += `\x1b[${rowDelta}B`; // Move down
		} else if (rowDelta < 0) {
			seq += `\x1b[${-rowDelta}A`; // Move up
		}
		// Move to absolute column (1-indexed)
		seq += `\x1b[${targetCol + 1}G`;
		if (this.#showHardwareCursor || this.#imeCursorActive) {
			seq += this.#useImeBlockCursor ? "\x1b[2 q\x1b[?25h" : "\x1b[?25h";
		} else {
			seq += "\x1b[?25l";
		}

		return { seq, toRow: targetRow };
	}
	#cursorVisibilitySequence(): string {
		if (this.#showHardwareCursor || this.#imeCursorActive)
			return this.#useImeBlockCursor ? "\x1b[2 q\x1b[?25h" : "\x1b[?25h";
		return this.#useImeBlockCursor ? "\x1b[0 q\x1b[?25l" : "\x1b[?25l";
	}
	#cursorGuardedRasterSequence(payload: string): string {
		return `\x1b[?2026h\x1b7\x1b[?25l${payload}\x1b8${this.#cursorVisibilitySequence()}\x1b[?2026l`;
	}

	/** Retain terminal cleanup until a write succeeds, even after its component is disposed. */
	queueTerminalCleanup(payload: string, onDelivered?: () => void): Promise<void> {
		return this.#enqueueRaster(isCurrentLifecycle => {
			if (isCurrentLifecycle() && this.#writeTerminal(payload)) {
				onDelivered?.();
				return;
			}
			// Stale epoch or failed write: retain the payload for a future start()
			// instead of writing it after terminal restoration.
			this.#pendingTerminalCleanup.push({ payload, onDelivered });
		});
	}

	/** Queue protocol-neutral output behind the same terminal ordering as renders. */
	queueTerminalOutput(
		payload: string,
		options?: { shouldWrite?: () => boolean; onWritten?: () => void },
	): Promise<TerminalOutputAck> {
		return this.submitTerminalOutput({
			operation: {
				type: "queued-output",
				bytes: new TextEncoder().encode(payload),
				...(options?.shouldWrite ? { shouldWrite: options.shouldWrite } : {}),
				...(options?.onWritten ? { onWritten: options.onWritten } : {}),
			},
		});
	}

	/** Retry retained cleanup after recovery or before shutdown. */
	flushTerminalCleanup(restoreTerminalAvailability = false): void {
		while (this.#pendingTerminalCleanup.length > 0) {
			const pending = this.#pendingTerminalCleanup[0];
			const written = restoreTerminalAvailability
				? this.#writeLifecycleCleanup(pending.payload)
				: this.#writeTerminal(pending.payload);
			if (!written) return;
			this.#pendingTerminalCleanup.shift();
			pending.onDelivered?.();
		}
	}

	/**
	 * Register an emitter whose payload is delivered after each shared render
	 * transaction. The emitter is an exempt physical overlay: its bytes are
	 * deliberately kept out of the shared transcript write.
	 */
	setPostRenderEmitter(emitter: (() => string | PostRenderEmission | null) | undefined): void {
		this.#postRenderEmitter = emitter;
	}

	#postRenderEmitter: (() => string | PostRenderEmission | null) | undefined;

	#armHostResizeProbeWindow(): void {
		this.#hostResizeProbeUntil = performance.now() + HOST_RESIZE_PROBE_WINDOW_MS;
	}

	#probeHostResizeGeometry(fresh = false, force = false): { columns: number; rows: number } | undefined {
		const probe = this.options.queryHostResizeGeometry;
		if (!probe || this.options.queryHostResize === undefined) return undefined;
		const now = performance.now();
		if (now < this.#hostResizeGeometryProbeDisabledUntil) return undefined;
		if (!force && (now >= this.#hostResizeProbeUntil || this.#stopping)) return undefined;
		if (!fresh && this.#hostResizeProbeCacheScope === this.#hostResizeProbeScope && this.#hostResizeProbeCache) {
			return this.#hostResizeProbeCache;
		}
		let geometry: { columns: number; rows: number } | undefined;
		try {
			geometry = probe();
		} catch {
			geometry = undefined;
		}
		if (!geometry) {
			this.#hostResizeGeometryProbeDisabledUntil = now + HOST_RESIZE_GEOMETRY_PROBE_BACKOFF_MS;
			return undefined;
		}
		if (performance.now() - now >= HOST_RESIZE_GEOMETRY_PROBE_SLOW_MS) {
			this.#hostResizeGeometryProbeDisabledUntil = performance.now() + HOST_RESIZE_GEOMETRY_PROBE_BACKOFF_MS;
		}
		if (!fresh) {
			this.#hostResizeProbeCacheScope = this.#hostResizeProbeScope;
			this.#hostResizeProbeCache = geometry;
		}
		return geometry;
	}

	#requestHostResizeFromProbe(probe: { columns: number; rows: number }): void {
		this.#armHostResizeProbeWindow();
		if (this.#hostResizeQueryActive) return;
		if (this.#pendingHostResizeState?.columns === probe.columns && this.#pendingHostResizeState.rows === probe.rows)
			return;
		this.#pendingHostResizeState = undefined;
		this.#hostGeometryOverride = undefined;
		this.#hostResizeEpoch++;
		this.#startHostResizeQuery();
	}

	#effectiveTerminalGeometry(): { columns: number; rows: number } {
		const terminalColumns = this.terminal.columns;
		const terminalRows = this.terminal.rows;
		const override = this.#hostGeometryOverride;
		if (override) {
			if (terminalColumns === override.columns && terminalRows === override.rows) {
				this.#hostGeometryOverride = undefined;
			}
			return { columns: override.columns, rows: override.rows };
		}
		return { columns: terminalColumns, rows: terminalRows };
	}

	#syncObservedHostGeometry(): boolean {
		if (this.options.queryHostResize === undefined) return false;
		const dimension = this.#effectiveTerminalGeometry();
		const width = dimension.columns;
		const height = dimension.rows;
		const probe = this.#probeHostResizeGeometry();
		if (probe && (probe.columns !== width || probe.rows !== height)) {
			this.#requestHostResizeFromProbe(probe);
			return true;
		}
		if (width === this.#lastObservedWidth && height === this.#lastObservedHeight) return false;
		this.requestResizeRender();
		return true;
	}

	#staleHostFrameGeometry(width: number, height: number): boolean {
		if (this.options.queryHostResize === undefined || this.#stopping) return false;
		const probe = this.#probeHostResizeGeometry();
		if (probe && (probe.columns !== width || probe.rows !== height)) {
			this.#requestHostResizeFromProbe(probe);
			return true;
		}
		const live = this.#effectiveTerminalGeometry();
		if (live.columns === width && live.rows === height) return false;
		this.requestResizeRender();
		return true;
	}

	#writeRenderBufferAndReanchorImeCursor(
		buffer: string,
		cursorPos: { row: number; col: number } | null,
		totalLines: number,
		onBufferWritten?: () => void,
		preserveRasterLeases = false,
	): boolean {
		const writeIngress = preserveRasterLeases
			? (bytes: string) => this.#writeRasterPreservingRenderIngress(bytes)
			: (bytes: string) => this.#writeProtectedRenderIngress(bytes);
		const renderGeneration = this.#renderGenerationInProgress;
		const commitExclusions = this.#frameCommitExclusions;
		const write = () => {
			if (!writeIngress(buffer)) return false;
			onBufferWritten?.();
			this.#lastRenderWriteSucceeded = true;
			if (renderGeneration > 0) this.#settleRenderCommitWaiters(true, renderGeneration, commitExclusions);
			const emission = this.#postRenderEmitter?.();
			if (emission) {
				const overlay = typeof emission === "string" ? emission : emission.payload;
				const overlayBuffer = this.#frameSynchronizedOutput(`\x1b7${overlay}\x1b8`);
				if (this.#writeTerminal(overlayBuffer, true) && typeof emission !== "string") emission.onWritten?.();
			}
			if (!this.#imeCursorActive) return true;
			const cursorWritten = this.#writeCursorPosition(cursorPos, totalLines, true);
			return cursorWritten;
		};
		if (
			this.#rasterPending === 0 &&
			this.#rasterCleanup.size === 0 &&
			(preserveRasterLeases || this.#rasterLeases.size === 0)
		)
			return write();
		this.#enqueueRaster(isCurrentLifecycle => isCurrentLifecycle() && write());
		return true;
	}

	/**
	 * Write the hardware cursor position to the terminal as a standalone
	 * synchronized output block. Use when there is no surrounding render buffer
	 * to embed the sequences into.
	 */
	#writeCursorPosition(
		cursorPos: { row: number; col: number } | null,
		totalLines: number,
		deferRenderFailure = false,
	): boolean {
		if (!cursorPos || totalLines <= 0) {
			return deferRenderFailure
				? this.#guardTerminalOperation(() => this.terminal.hideCursor(), false)
				: this.#hideCursor();
		}
		const { seq, toRow } = this.#cursorControlSequence(cursorPos, totalLines, this.#hardwareCursorRow);
		// No \x1b[?2026h/l wrapper: synchronized output flushes terminal state and discards macOS IME composition.
		if (!this.#writeTerminal(seq, deferRenderFailure)) {
			return false;
		}
		this.#hardwareCursorRow = toRow;
		return true;
	}
}
