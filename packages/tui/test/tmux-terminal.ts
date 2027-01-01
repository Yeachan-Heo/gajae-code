import type { HostResizeState, Terminal, TerminalAppearance } from "@gajae-code/tui/terminal";
import { TmuxGrid } from "./tmux-grid";

/**
 * Terminal host that follows tmux 3.2a's grid resize, reflow, and history pull
 * rules. Writes are parsed synchronously, so a test resize observes exactly the
 * bytes written before it.
 */
export class TmuxTerminal implements Terminal {
	readonly resizeReflow: Terminal["resizeReflow"] = "all";
	readonly resizePullsHistory: Terminal["resizePullsHistory"] = true;
	readonly reflowCursorLine: Terminal["reflowCursorLine"] = false;
	readonly resizeAnchor: Terminal["resizeAnchor"] = undefined;

	#grid: TmuxGrid;
	#columns: number;
	#rows: number;
	#inputHandler?: (data: string) => void;
	#resizeHandler?: () => void;
	#writeCount = 0;

	constructor(columns: number, rows: number) {
		this.#columns = columns;
		this.#rows = rows;
		this.#grid = new TmuxGrid(columns, rows);
	}

	start(onInput: (data: string) => void, onResize: () => void): void {
		this.#inputHandler = onInput;
		this.#resizeHandler = onResize;
		this.write("\x1b[?2004h");
	}

	stop(): void {
		this.write("\x1b[?2004l");
		this.#inputHandler = undefined;
		this.#resizeHandler = undefined;
	}

	drainInput(_maxMs?: number, _idleMs?: number): Promise<void> {
		return Promise.resolve();
	}

	drainOutput(signal?: AbortSignal): Promise<boolean> {
		return Promise.resolve(!signal?.aborted);
	}

	hostResizeState(historyTailRows = 256): HostResizeState {
		const history = this.#grid.getHistoryText();
		const tail = historyTailRows > 0 ? history.slice(-historyTailRows) : history;
		return {
			columns: this.#grid.sx,
			rows: this.#grid.sy,
			historySize: this.#grid.hsize,
			cursorColumns: Math.min(this.#grid.cx, Math.max(0, this.#grid.sx - 1)),
			cursorRows: this.#grid.cy,
			historyLines: tail,
		};
	}

	write(data: string): void {
		this.#writeCount++;
		this.#grid.write(data);
	}

	get writeCount(): number {
		return this.#writeCount;
	}

	get available(): boolean {
		return true;
	}

	get isProcessTerminal(): boolean {
		return true;
	}

	get columns(): number {
		return this.#columns;
	}

	emitInput(data: string): void {
		this.#inputHandler?.(data);
	}

	get rows(): number {
		return this.#rows;
	}

	get kittyProtocolActive(): boolean {
		return false;
	}

	get appearance(): TerminalAppearance | undefined {
		return undefined;
	}

	onAppearanceChange(_callback: (appearance: TerminalAppearance) => void): void {}

	moveBy(lines: number): void {
		if (lines > 0) this.write(`\x1b[${lines}B`);
		else if (lines < 0) this.write(`\x1b[${-lines}A`);
	}

	hideCursor(): void {
		this.write("\x1b[?25l");
	}

	showCursor(): void {
		this.write("\x1b[?25h");
	}

	clearLine(): void {
		this.write("\x1b[K");
	}

	clearFromCursor(): void {
		this.write("\x1b[J");
	}

	clearScreen(): void {
		this.write("\x1b[H\x1b[0J");
	}

	setTitle(title: string): void {
		this.write(`\x1b]0;${title}\x07`);
	}

	setProgress(active: boolean): void {
		this.write(active ? "\x1b]9;4;3\x07" : "\x1b]9;4;0;\x07");
	}

	async waitForRender(): Promise<void> {
		const tick = Promise.withResolvers<void>();
		process.nextTick(tick.resolve);
		await tick.promise;
		const delay = Promise.withResolvers<void>();
		setTimeout(delay.resolve, 20);
		await delay.promise;
	}

	resize(columns: number, rows: number): void {
		this.resizeGridOnly(columns, rows);
		this.notifyResize(columns, rows);
	}

	/** Resize the host grid while the application still sees the old dimensions. */
	resizeGridOnly(columns: number, rows: number): void {
		this.#grid.resize(columns, rows);
	}

	/** Deliver the pending resize to the application. */
	notifyResize(columns: number, rows: number): void {
		this.#columns = columns;
		this.#rows = rows;
		this.#resizeHandler?.();
	}

	getViewport(): string[] {
		return this.#grid.getViewportText();
	}

	getScrollBuffer(): string[] {
		return this.#grid.getAllText();
	}

	getHistory(): string[] {
		return this.#grid.getHistoryText();
	}

	debugState(): {
		columns: number;
		rows: number;
		history: number;
		hscrolled: number;
		cursorRow: number;
		cursorColumn: number;
	} {
		return {
			columns: this.#grid.sx,
			rows: this.#grid.sy,
			history: this.#grid.hsize,
			hscrolled: this.#grid.hscrolled,
			cursorRow: this.#grid.cy,
			cursorColumn: Math.min(this.#grid.cx, this.#grid.sx - 1),
		};
	}
}
