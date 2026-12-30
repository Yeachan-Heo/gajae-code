import type { Terminal, TerminalAppearance } from "@gajae-code/tui/terminal";
import type { Terminal as XtermTerminalType } from "@xterm/headless";
import xterm from "@xterm/headless";

// Extract Terminal class from the module
const XtermTerminal = xterm.Terminal;

/**
 * Virtual terminal for testing using xterm.js for accurate terminal emulation
 */
export class VirtualTerminal implements Terminal {
	// @xterm/headless defaults to reflowCursorLine: false. Windows mode disables
	// reflow and history pull on resize, matching a clipping host.
	readonly resizeReflow: Terminal["resizeReflow"];
	readonly reflowCursorLine: boolean;
	private xterm: XtermTerminalType;
	private inputHandler?: (data: string) => void;
	private resizeHandler?: () => void;
	#writeLog: string[] = [];
	#preserveShrinkRows: boolean;
	private _columns: number;
	private _rows: number;

	#isProcessTerminal = false;
	#alternateScreenActive = false;

	constructor(
		columns = 80,
		rows = 24,
		options: {
			isProcessTerminal?: boolean;
			reflowCursorLine?: boolean;
			windowsMode?: boolean;
			preserveShrinkRows?: boolean;
		} = {},
	) {
		const { isProcessTerminal, preserveShrinkRows, ...xtermOptions } = options;
		this.#isProcessTerminal = isProcessTerminal === true;
		this.#preserveShrinkRows = preserveShrinkRows === true;
		this.resizeReflow = options.windowsMode === true ? "clip" : "except-cursor";
		this.reflowCursorLine = options.reflowCursorLine === true;
		this._columns = columns;
		this._rows = rows;

		// Create xterm instance with specified dimensions
		this.xterm = new XtermTerminal({
			...xtermOptions,
			cols: columns,
			rows: rows,
			// Disable all interactive features for testing
			disableStdin: true,
			allowProposedApi: true,
			...(options.reflowCursorLine !== undefined ? { reflowCursorLine: options.reflowCursorLine } : {}),
			...(options.windowsMode !== undefined ? { windowsMode: options.windowsMode } : {}),
		});
	}

	start(onInput: (data: string) => void, onResize: () => void): void {
		this.inputHandler = onInput;
		this.resizeHandler = onResize;
		// Enable bracketed paste mode for consistency with ProcessTerminal
		this.#write("\x1b[?2004h");
	}

	async drainInput(_maxMs?: number, _idleMs?: number): Promise<void> {
		// No-op for virtual terminal - no stdin to drain
	}

	stop(): void {
		if (this.#alternateScreenActive) {
			this.#alternateScreenActive = false;
			this.#write("\x1b[?1049l");
		}
		// Disable bracketed paste mode
		this.#write("\x1b[?2004l");
		this.inputHandler = undefined;
		this.resizeHandler = undefined;
	}

	get alternateScreenActive(): boolean {
		return this.#alternateScreenActive;
	}

	setAlternateScreen(enabled: boolean, options?: { emit?: boolean }): void {
		if (this.#alternateScreenActive === enabled) return;
		this.#alternateScreenActive = enabled;
		if (options?.emit !== false) this.#write(enabled ? "\x1b[?1049h" : "\x1b[?1049l");
	}

	/** Cursor position in the active buffer (0-based), for pane offset assertions. */
	getCursorPosition(): { row: number; col: number } {
		const buffer = this.xterm.buffer.active;
		return { row: buffer.cursorY + buffer.viewportY, col: buffer.cursorX };
	}

	#write(data: string): void {
		this.#writeLog.push(data);
		this.xterm.write(data);
	}

	write(data: string): void {
		this.#write(data);
	}

	getWriteLog(): string[] {
		return [...this.#writeLog];
	}

	clearWriteLog(): void {
		this.#writeLog = [];
	}

	get columns(): number {
		return this._columns;
	}

	get rows(): number {
		return this._rows;
	}

	get kittyProtocolActive(): boolean {
		// Virtual terminal always reports Kitty protocol as active for testing
		return true;
	}

	get appearance(): TerminalAppearance | undefined {
		return undefined;
	}

	get available(): boolean {
		return true;
	}

	get isProcessTerminal(): boolean {
		return this.#isProcessTerminal;
	}

	onAppearanceChange(_callback: (appearance: TerminalAppearance) => void): void {
		// No-op for virtual terminal
	}

	moveBy(lines: number): void {
		if (lines > 0) {
			// Move down
			this.#write(`\x1b[${lines}B`);
		} else if (lines < 0) {
			// Move up
			this.#write(`\x1b[${-lines}A`);
		}
		// lines === 0: no movement
	}

	hideCursor(): void {
		this.#write("\x1b[?25l");
	}

	showCursor(): void {
		this.#write("\x1b[?25h");
	}

	clearLine(): void {
		this.#write("\x1b[K");
	}

	clearFromCursor(): void {
		this.#write("\x1b[J");
	}

	clearScreen(): void {
		this.#write("\x1b[H\x1b[0J"); // Move to home (1,1) and clear from cursor to end
	}

	setTitle(title: string): void {
		// OSC 0;title BEL - set terminal window title
		this.#write(`\x1b]0;${title}\x07`);
	}

	setProgress(active: boolean): void {
		// OSC 9;4 progress sequence; no-op in tests beyond writing through to xterm.
		this.#write(active ? "\x1b]9;4;3\x07" : "\x1b]9;4;0;\x07");
	}

	/** Wait for TUI's throttled render pipeline to settle (matches the 16ms frame budget). */
	async waitForRender(): Promise<void> {
		await new Promise<void>(resolve => process.nextTick(resolve));
		await new Promise<void>(resolve => setTimeout(resolve, 20));
		await this.flush();
	}

	// Test-specific methods not in Terminal interface

	/**
	 * Simulate keyboard input
	 */
	sendInput(data: string): void {
		if (this.inputHandler) {
			this.inputHandler(data);
		}
	}

	/**
	 * Resize the terminal
	 */
	resize(columns: number, rows: number): void {
		// Herdr shrinks its viewport from the top even when the cursor is not on
		// the bottom row; xterm's default shrink drops the last line in that case.
		if (rows < this._rows && this.#preserveShrinkRows) {
			const core = this.xterm as unknown as { _core?: { _writeBuffer?: { writeSync?: (data: string) => void } } };
			if (core._core?._writeBuffer?.writeSync) {
				core._core._writeBuffer.writeSync(`\x1b[${this._rows};1H`);
			} else {
				this.xterm.write(`\x1b[${this._rows};1H`);
			}
		}
		this._columns = columns;
		this._rows = rows;
		this.xterm.resize(columns, rows);
		if (this.resizeHandler) {
			this.resizeHandler();
		}
	}

	/**
	 * Wait for all pending writes to complete. Viewport and scroll buffer will be updated.
	 */
	async flush(): Promise<void> {
		// Write an empty string to ensure all previous writes are flushed
		return new Promise<void>(resolve => {
			this.xterm.write("", () => resolve());
		});
	}

	/**
	 * Flush and get viewport - convenience method for tests
	 */
	async flushAndGetViewport(): Promise<string[]> {
		await this.flush();
		return this.getViewport();
	}

	/**
	 * Get the visible viewport (what's currently on screen)
	 * Note: You should use getViewportAfterWrite() for testing after writing data
	 */
	getViewport(): string[] {
		const lines: string[] = [];
		const buffer = this.xterm.buffer.active;

		// Get only the visible lines (viewport)
		for (let i = 0; i < this.xterm.rows; i++) {
			const line = buffer.getLine(buffer.viewportY + i);
			if (line) {
				lines.push(line.translateToString(true));
			} else {
				lines.push("");
			}
		}

		return lines;
	}

	/**
	 * Reconstruct the currently visible xterm buffer cells as ANSI. This deliberately
	 * reads cells rather than replaying writes, so differential renders, erases, and
	 * inverse colors are represented by their effective terminal state.
	 */
	getViewportAnsi(): string {
		const buffer = this.xterm.buffer.active;
		const paletteCode = (value: number, background: boolean): string => {
			if (value < 8) return String((background ? 40 : 30) + value);
			if (value < 16) return String((background ? 100 : 90) + value - 8);
			return `${background ? 48 : 38};5;${value}`;
		};
		const rows: string[] = [];
		for (let row = 0; row < this.xterm.rows; row += 1) {
			const line = buffer.getLine(buffer.viewportY + row);
			let current = "";
			let output = "";
			for (let column = 0; column < this.xterm.cols; column += 1) {
				const cell = line?.getCell(column);
				if (cell?.getWidth() === 0) continue;
				const codes: string[] = [];
				if (cell) {
					if (cell.isBold()) codes.push("1");
					if (cell.isDim()) codes.push("2");
					if (cell.isItalic()) codes.push("3");
					if (cell.isUnderline()) codes.push("4");
					if (cell.isBlink()) codes.push("5");
					if (cell.isInverse()) codes.push("7");
					if (cell.isInvisible()) codes.push("8");
					if (cell.isStrikethrough()) codes.push("9");
					if (cell.isOverline()) codes.push("53");
					for (const [background, rgb, palette, value] of [
						[false, cell.isFgRGB(), cell.isFgPalette(), cell.getFgColor()],
						[true, cell.isBgRGB(), cell.isBgPalette(), cell.getBgColor()],
					] as const) {
						if (rgb)
							codes.push(
								`${background ? 48 : 38};2;${(value >> 16) & 255};${(value >> 8) & 255};${value & 255}`,
							);
						else if (palette) codes.push(paletteCode(value, background));
					}
				}
				const next = codes.join(";");
				if (next !== current) {
					output += next ? `\x1b[0m\x1b[${next}m` : "\x1b[0m";
					current = next;
				}
				output += cell?.getChars() || " ";
			}
			rows.push(`${output}${current ? "\x1b[0m" : ""}`);
		}
		return `${rows.join("\n")}\n`;
	}

	/**
	 * Get the entire scroll buffer
	 */
	getScrollBuffer(): string[] {
		const lines: string[] = [];
		const buffer = this.xterm.buffer.active;

		// Get all lines in the buffer (including scrollback)
		for (let i = 0; i < buffer.length; i++) {
			const line = buffer.getLine(i);
			if (line) {
				lines.push(line.translateToString(true));
			} else {
				lines.push("");
			}
		}

		return lines;
	}

	/**
	 * Clear the terminal viewport
	 */
	clear(): void {
		this.xterm.clear();
	}

	/**
	 * Reset the terminal completely
	 */
	reset(): void {
		this.xterm.reset();
	}
}

/**
 * Waits one event-loop turn, then `waitMs` of render ticks, then drains the
 * terminal's write queue so `getViewport()` reflects everything pushed so far.
 */
export async function settle(term: VirtualTerminal, waitMs = 1): Promise<void> {
	await new Promise<void>(resolve => process.nextTick(resolve));
	await Bun.sleep(waitMs);
	await term.flush();
}

/** Waits for the terminal's next render tick instead of advancing wall clock. */
export async function settleRendered(term: VirtualTerminal): Promise<void> {
	await term.waitForRender();
}

/** Viewport lines as the user sees them, with right-padding removed. */
export function visible(term: VirtualTerminal): string[] {
	return term.getViewport().map(line => line.trimEnd());
}
