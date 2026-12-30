export class Cell {
	constructor(
		public ch: string,
		public w = 1,
		public pad = false,
	) {}
	copy(): Cell {
		return new Cell(this.ch, this.w, this.pad);
	}
}

export class Line {
	cells: Cell[] = [];
	wrapped = false;
	dead = false;
	constructor(cells?: Cell[], wrapped = false, dead = false) {
		if (cells) this.cells = cells;
		this.wrapped = wrapped;
		this.dead = dead;
	}
	get cellused(): number {
		return this.cells.length;
	}
	copy(): Line {
		return new Line(
			this.cells.map(c => c.copy()),
			this.wrapped,
			this.dead,
		);
	}
	text(): string {
		let s = "";
		for (const c of this.cells) if (!c.pad) s += c.ch;
		return s.replace(/ +$/u, "");
	}
	width(): number {
		let n = 0;
		for (const c of this.cells) n += c.w;
		return n;
	}
	extended(): boolean {
		return this.cells.some(c => c.w !== 1 || c.pad);
	}
}

function charWidth(ch: string): number {
	// enough for tmux test content
	const cp = ch.codePointAt(0)!;
	if (
		cp >= 0x1100 &&
		(cp <= 0x115f ||
			cp === 0x2329 ||
			cp === 0x232a ||
			(cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
			(cp >= 0xac00 && cp <= 0xd7a3) ||
			(cp >= 0xf900 && cp <= 0xfaff) ||
			(cp >= 0xfe10 && cp <= 0xfe19) ||
			(cp >= 0xfe30 && cp <= 0xfe6f) ||
			(cp >= 0xff00 && cp <= 0xff60) ||
			(cp >= 0xffe0 && cp <= 0xffe6) ||
			(cp >= 0x1f300 && cp <= 0x1f64f) ||
			(cp >= 0x1f900 && cp <= 0x1f9ff) ||
			(cp >= 0x20000 && cp <= 0x3fffd))
	)
		return 2;
	return 1;
}

const UINT_MAX = 0xffffffff;

export class TmuxGrid {
	sx: number;
	sy: number;
	hsize = 0;
	hscrolled = 0;
	hlimit: number;
	lines: Line[] = [];
	cx = 0;
	cy = 0; // screen cursor; cx may == sx (pending wrap)
	rupper = 0;
	rlower: number;
	// parser state
	private savedCx = 0;
	private savedCy = 0;
	private hasSaved = false;
	private state: "normal" | "esc" | "csi" | "osc" | "osc_esc" | "dcs" | "dcs_esc" = "normal";
	private csi = "";
	private osc = "";
	constructor(sx: number, sy: number, hlimit = 5000) {
		this.sx = sx;
		this.sy = sy;
		this.hlimit = hlimit;
		this.rlower = sy - 1;
		this.lines = Array.from({ length: sy }, () => new Line());
	}
	clone(): TmuxGrid {
		const copy = new TmuxGrid(this.sx, this.sy, this.hlimit);
		copy.hsize = this.hsize;
		copy.hscrolled = this.hscrolled;
		copy.lines = this.lines.map(line => line.copy());
		copy.cx = this.cx;
		copy.cy = this.cy;
		copy.rupper = this.rupper;
		copy.rlower = this.rlower;
		copy.savedCx = this.savedCx;
		copy.savedCy = this.savedCy;
		copy.hasSaved = this.hasSaved;
		copy.state = this.state;
		copy.csi = this.csi;
		copy.osc = this.osc;
		return copy;
	}
	total(): number {
		return this.hsize + this.sy;
	}
	getViewportRow(y: number): Line {
		return this.lines[this.hsize + y]!;
	}
	getViewportText(): string[] {
		return Array.from({ length: this.sy }, (_, y) => this.getViewportRow(y).text());
	}
	getHistoryText(): string[] {
		return this.lines.slice(0, this.hsize).map(l => l.text());
	}
	getAllText(): string[] {
		return this.lines.slice(0, this.hsize + this.sy).map(l => l.text());
	}
	getHistorySize(): number {
		return this.hsize;
	}
	private ensureLine(index: number): Line {
		while (this.lines.length <= index) this.lines.push(new Line());
		return this.lines[index]!;
	}
	private emptyLine(index: number): void {
		this.ensureLine(index);
		this.lines[index] = new Line();
	}
	scrollHistory(): void {
		// append blank bottom; hsize/hscrolled++; existing linedata unchanged
		this.lines.push(new Line());
		this.hscrolled++;
		this.hsize++;
		// viewport now starts one later; cursor y stays same screen row? screen_write_linefeed leaves cy same bottom
	}
	clearLines(start: number, count: number): void {
		if (count <= 0) return;
		if (start > 0 && this.lines[start - 1]) this.lines[start - 1]!.wrapped = false;
		for (let i = start; i < start + count; i++) {
			this.ensureLine(i);
			this.lines[i] = new Line();
		}
	}
	viewClear(px: number, py: number, nx: number, ny: number): void {
		const x0 = Math.max(0, Math.min(this.sx, px));
		const y0 = Math.max(0, Math.min(this.sy, py));
		const x1 = Math.max(0, Math.min(this.sx, px + nx));
		const y1 = Math.max(0, Math.min(this.sy, py + ny));
		if (x0 === 0 && x1 === this.sx) {
			this.clearLines(this.hsize + y0, y1 - y0);
			return;
		}
		for (let y = y0; y < y1; y++) {
			const line = this.getViewportRow(y);
			for (let x = x0; x < x1; x++) {
				while (line.cells.length <= x) line.cells.push(new Cell(" ", 1));
				line.cells[x] = new Cell(" ", 1);
			}
		}
	}
	clearHistoryFromView(px = 0): void {
		// grid_view_clear_history: find last used screen line, scroll each into history, reset hscrolled
		let last = 0;
		for (let y = 0; y < this.sy; y++) {
			const gl = this.getViewportRow(y);
			if (gl.cells.length !== 0) last = y + 1;
		}
		if (last === 0) {
			this.viewClear(0, 0, this.sx, this.sy);
			return;
		}
		for (let y = 0; y < last; y++) {
			this.scrollHistory();
		}
		if (last < this.sy) this.viewClear(0, 0, this.sx, this.sy - last);
		this.hscrolled = 0;
	}
	moveCursor(px: number | null, py: number | null): void {
		if (px !== null) this.cx = Math.max(0, Math.min(this.sx - 1, px));
		if (py !== null) this.cy = Math.max(0, Math.min(this.sy - 1, py));
	}
	linefeed(wrapped: boolean): void {
		const ln = this.getViewportRow(this.cy);
		if (wrapped) ln.wrapped = true;
		if (this.cy === this.rlower) {
			this.scrollHistory();
			this.cy = this.rlower;
		} else if (this.cy < this.sy - 1) {
			this.cy++;
		}
	}
	setCell(x: number, y: number, cell: Cell): void {
		const line = this.getViewportRow(y);
		while (line.cells.length < x) line.cells.push(new Cell(" ", 1));
		line.cells[x] = cell;
	}
	putChar(ch: string): void {
		const w = charWidth(ch);
		if (w === 0) return;
		if (w > 1 && (w > this.sx || (this.cx !== this.sx && this.cx > this.sx - w))) return;
		if (this.cx > this.sx - w) {
			this.linefeed(true);
			this.cx = 0;
		}
		// overwrite handling matching screen_write_overwrite
		const line = this.getViewportRow(this.cy);
		const existing = this.cx < line.cells.length ? line.cells[this.cx] : undefined;
		if (existing && existing.pad) {
			let xx = this.cx;
			while (xx > 0 && line.cells[xx]?.pad) {
				line.cells[xx] = new Cell(" ", 1);
				xx--;
			}
			if (line.cells[xx]) line.cells[xx] = new Cell(" ", 1);
		}
		if (w !== 1 || (existing && (existing.w !== 1 || existing.pad))) {
			let xx = this.cx + w;
			while (xx < this.sx && line.cells[xx]?.pad) {
				line.cells[xx] = new Cell(" ", 1);
				xx++;
			}
		}
		this.setCell(this.cx, this.cy, new Cell(ch, w, false));
		if (w === 2) {
			this.setCell(this.cx + 1, this.cy, new Cell("!", 0, true));
		}
		// MODE_WRAP on: last column flag is 0
		if (this.cx <= this.sx - w) this.cx = this.cx + w;
		else this.cx = this.sx;
	}
	// erase functions
	eraseLine(mode: number): void {
		if (mode === 0) this.viewClear(this.cx >= this.sx ? this.sx - 1 : this.cx, this.cy, this.sx, 1);
		else if (mode === 1) this.viewClear(0, this.cy, Math.min(this.sx, this.cx + 1), 1);
		else this.viewClear(0, this.cy, this.sx, 1);
	}
	eraseDisplay(mode: number): void {
		if (mode === 2 || mode === 3) {
			this.clearHistoryFromView();
			if (mode === 3) {
				// CSI 3J clears history; forbidden by TUI but emulate
				this.lines = Array.from({ length: this.sy }, () => new Line());
				this.hsize = 0;
				this.hscrolled = 0;
			}
			return;
		}
		if (mode === 0) {
			if (this.cx === 0 && this.cy === 0) {
				this.clearHistoryFromView();
				return;
			}
			this.viewClear(this.cx >= this.sx ? this.sx - 1 : this.cx, this.cy, this.sx, 1);
			if (this.cy + 1 < this.sy) this.viewClear(0, this.cy + 1, this.sx, this.sy - this.cy - 1);
		} else if (mode === 1) {
			if (this.cy > 0) this.viewClear(0, 0, this.sx, this.cy);
			this.viewClear(0, this.cy, Math.min(this.sx, this.cx + 1), 1);
		}
	}
	// move/insert/delete lines (screen view region full)
	insertLines(ny: number): void {
		ny = Math.max(1, ny);
		if (this.cy + ny > this.sy) ny = this.sy - this.cy;
		if (ny <= 0) return;
		const h = this.hsize;
		const lines = this.lines;
		// move lines cy..sy-ny down ny; clear cy..cy+ny
		for (let i = h + this.sy - 1; i >= h + this.cy + ny; i--) lines[i] = lines[i - ny]!.copy();
		if (h + this.cy > 0) lines[h + this.cy - 1]!.wrapped = false;
		for (let i = h + this.cy; i < h + this.cy + ny; i++) lines[i] = new Line();
	}
	deleteLines(ny: number): void {
		ny = Math.max(1, ny);
		if (this.cy + ny > this.sy) ny = this.sy - this.cy;
		if (ny <= 0) return;
		const h = this.hsize;
		const lines = this.lines;
		// move lines below up ny, clear bottom ny
		for (let i = h + this.cy; i < h + this.sy - ny; i++) lines[i] = lines[i + ny]!.copy();
		if (h + this.cy > 0) lines[h + this.cy - 1]!.wrapped = false;
		for (let i = h + this.sy - ny; i < h + this.sy; i++) lines[i] = new Line();
	}
	eraseChars(nx: number): void {
		if (nx < 1) nx = 1;
		const x0 = this.cx >= this.sx ? this.sx - 1 : this.cx;
		this.viewClear(x0, this.cy, Math.min(nx, this.sx - x0), 1);
	}
	cursorPosition(row: number, col: number): void {
		this.moveCursor(col - 1, row - 1);
	}
	// Resize exact port
	resize(sx: number, sy: number): void {
		const oldw = this.sx,
			oldh = this.sy;
		const cx0 = this.cx,
			cyScreen = this.cy;
		let cyAbs = this.hsize + cyScreen;
		let reflow = false;
		if (sx !== oldw) {
			this.sx = sx;
			reflow = true;
		}
		if (sy !== oldh) {
			if (sy < oldh) {
				let needed = oldh - sy;
				const available = oldh - 1 - cyScreen;
				if (available > 0) {
					const del = Math.min(available, needed);
					// delete bottom del screen lines
					this.viewDeleteBottom(oldh - del, del);
				}
				const deleted = available > 0 ? Math.min(available, oldh - sy) : 0;
				needed -= deleted;
				if (needed > 0) {
					this.hscrolled += needed;
					this.hsize += needed;
				}
				this.adjustLines(this.hsize + sy);
			} else {
				// grow
				let needed = sy - oldh;
				const available = this.hscrolled;
				let avail = 0;
				if (available > 0) {
					avail = Math.min(available, needed);
					this.hscrolled -= avail;
					this.hsize -= avail;
				}
				needed -= avail;
				// existing lines length should be old total; append needed blanks
				// new visible total = hsize+sy
				const currentLen = this.lines.length;
				const oldTotal = oldh + (this.hsize + avail); // old total
				// ensure lines old complete
				if (this.lines.length > oldTotal) this.lines.length = oldTotal;
				for (let i = 0; i < needed; i++) this.lines.push(new Line());
				// In C total used = hsize+sy = oldTotal+needed
			}
			this.sy = sy;
			this.rlower = sy - 1;
		}
		if (reflow) {
			const [wx, wy] = this.gridWrapPosition(cx0, cyAbs);
			this.gridReflow(sx);
			const [nx, ny] = this.gridUnwrapPosition(wx, wy);
			cx0 !== undefined;
			this.cx = nx;
			cyAbs = ny;
		}
		if (cyAbs >= this.hsize) {
			this.cy = cyAbs - this.hsize;
		} else {
			this.cx = 0;
			this.cy = 0;
		}
		// clamp cursor x/y to screen (tmux sets s->cx, s->cy; sx maybe allowed? cy valid)
		if (this.cy >= this.sy) this.cy = this.sy - 1;
	}
	private viewDeleteBottom(pyScreen: number, ny: number): void {
		if (ny <= 0) return;
		const start = this.hsize + pyScreen;
		for (let i = start; i < start + ny; i++) {
			if (i < this.lines.length) this.lines[i] = new Line();
		}
		if (start > 0 && this.lines[start - 1]) this.lines[start - 1]!.wrapped = false;
	}
	private adjustLines(n: number): void {
		while (this.lines.length < n) this.lines.push(new Line());
		if (this.lines.length > n) this.lines.length = n;
	}
	private gridWrapPosition(px: number, py: number): [number, number] {
		let ax = 0,
			ay = 0;
		for (let yy = 0; yy < py; yy++) {
			const ln = this.lines[yy]!;
			if (ln.wrapped) ax += ln.cellused;
			else {
				ax = 0;
				ay++;
			}
		}
		const ln = this.lines[py]!;
		if (px >= ln.cellused) ax = UINT_MAX;
		else ax += px;
		return [ax, ay];
	}
	private gridUnwrapPosition(wx: number, wy: number): [number, number] {
		const total = this.hsize + this.sy;
		let yy = 0,
			ay = 0;
		while (yy < total - 1) {
			if (ay === wy) break;
			if (!this.lines[yy]!.wrapped) ay++;
			yy++;
		}
		if (wx === UINT_MAX) {
			while (yy < this.lines.length && this.lines[yy]!.wrapped) yy++;
			wx = this.lines[Math.min(yy, this.lines.length - 1)]?.cellused ?? 0;
		} else {
			while (yy < this.lines.length && this.lines[yy]!.wrapped) {
				if (wx < this.lines[yy]!.cellused) break;
				wx -= this.lines[yy]!.cellused;
				yy++;
			}
		}
		return [wx, yy];
	}
	private gridReflow(sx: number): void {
		const syNew = this.sy;
		const target: Line[] = [];
		const add = (n: number): number => {
			const first = target.length;
			for (let i = 0; i < n; i++) target.push(new Line());
			return first;
		};
		const n = this.hsize + this.sy;
		for (let yy = 0; yy < n; yy++) {
			const gl = this.lines[yy]!;
			if (gl.dead) continue;
			let width = 0,
				at = 0;
			if (!gl.extended()) {
				width = gl.cellused;
				at = width > sx ? sx : width;
			} else {
				at = 0;
				for (let i = 0; i < gl.cells.length; i++) {
					const c = gl.cells[i]!;
					if (at === 0 && width + c.w > sx) at = i;
					width += c.w;
				}
			}
			if (width === sx) {
				target.push(gl.copy());
				gl.dead = true;
				continue;
			}
			if (width > sx) {
				this.reflowSplit(target, yy, sx, at);
				continue;
			}
			if (gl.wrapped) {
				this.reflowJoin(target, yy, sx, width, false, n);
				continue;
			}
			target.push(gl.copy());
			gl.dead = true;
		}
		// pad to new height
		if (target.length < syNew) add(syNew - target.length);
		this.hsize = target.length - syNew;
		if (this.hscrolled > this.hsize) this.hscrolled = this.hsize;
		this.lines = target.slice(0, target.length);
	}
	private reflowSplit(target: Line[], yy: number, sx: number, at: number): void {
		const gl = this.lines[yy]!;
		const used = gl.cellused;
		const flagsWrapped = gl.wrapped;
		const ext = gl.extended();
		let lines: number;
		if (!ext) {
			lines = gl.cellused > 0 ? 1 + Math.floor((gl.cellused - 1) / sx) : 0;
		} else {
			lines = 2;
			let width = 0;
			for (let i = at; i < used; i++) {
				const c = gl.cells[i]!;
				if (width + c.w > sx) {
					lines++;
					width = 0;
				}
				width += c.w;
			}
		}
		const oldTargetLen = target.length;
		const line0 = oldTargetLen + 1;
		let line = line0;
		const first = oldTargetLen;
		for (let i = 0; i < lines; i++) target.push(new Line());
		let width = 0,
			xx = 0;
		for (let i = at; i < used; i++) {
			const gc = gl.cells[i]!;
			if (width + gc.w > sx) {
				target[line]!.wrapped = true;
				line++;
				width = 0;
				xx = 0;
			}
			width += gc.w;
			const tln = target[line]!;
			while (tln.cells.length <= xx) tln.cells.push(new Cell(" ", 1));
			tln.cells[xx] = gc.copy();
			xx++;
		}
		if (flagsWrapped) target[line]!.wrapped = true;
		gl.cells = gl.cells.slice(0, at);
		gl.wrapped = true;
		target[first] = gl.copy();
		gl.dead = true;
		if (yy <= this.hscrolled) this.hscrolled += lines - 1;
		if (width < sx && flagsWrapped) {
			this.reflowJoin(target, yy, sx, width, true, this.hsize + this.sy);
		}
	}
	private reflowJoin(
		target: Line[],
		yy: number,
		sx: number,
		width: number,
		already: boolean,
		sourceCount: number,
	): void {
		let to: number;
		let gl: Line;
		if (!already) {
			to = target.length;
			const src = this.lines[yy]!;
			target.push(src.copy());
			gl = target[to]!;
			src.dead = true;
		} else {
			to = target.length - 1;
			gl = target[to]!;
		}
		let at = gl.cells.length;
		let fromln: Line | null = null;
		let want = 0;
		let lines = 0;
		let wrapped = true;
		while (true) {
			if (yy + 1 + lines === sourceCount) break;
			const lineIdx = yy + 1 + lines;
			const nl = this.lines[lineIdx]!;
			if (!nl.wrapped) wrapped = false;
			if (nl.cellused === 0) {
				if (!wrapped) break;
				lines++;
				continue;
			}
			const firstCell = nl.cells[0]!;
			if (width + firstCell.w > sx) break;
			width += firstCell.w;
			while (gl.cells.length <= at) gl.cells.push(new Cell(" ", 1));
			gl.cells[at] = firstCell.copy();
			at++;
			fromln = nl;
			want = 1;
			while (want < fromln.cellused) {
				const gc = fromln.cells[want]!;
				if (width + gc.w > sx) break;
				width += gc.w;
				while (gl.cells.length <= at) gl.cells.push(new Cell(" ", 1));
				gl.cells[at] = gc.copy();
				at++;
				want++;
			}
			lines++;
			if (!wrapped || want !== fromln.cellused || width === sx) break;
		}
		if (lines === 0) return;
		const sourceLn = fromln!;
		const left = sourceLn.cellused - want;
		if (left !== 0) {
			const src = this.lines[yy + lines]!;
			src.cells = src.cells.slice(want, want + left);
			sourceLn.cells = sourceLn.cells.slice(0, left);
			lines--;
		} else if (!wrapped) {
			gl.wrapped = false;
		}
		for (let i = yy + 1; i < yy + 1 + lines; i++) this.lines[i]!.dead = true;
		if (this.hscrolled > to + lines) this.hscrolled -= lines;
		else if (this.hscrolled > to) this.hscrolled = to;
	}
	// ---------- ANSI stream parsing ----------
	write(data: string): void {
		for (const ch of data) this.feed(ch);
	}
	private feed(ch: string): void {
		const code = ch.codePointAt(0)!;
		switch (this.state) {
			case "normal":
				if (code === 0x1b) {
					this.state = "esc";
					return;
				}
				if (ch === "\r") {
					this.cx = 0;
					return;
				}
				if (ch === "\n") {
					this.linefeed(false);
					return;
				} // tmux input gets CRLF; raw output \n?
				if (ch === "\b") {
					// backspace
					if (this.cx === 0) {
						/* wrap? */
					} else this.cx--;
					return;
				}
				if (ch === "\t") {
					// tab: move to next 8 stop (fills spaces via cells? tmux screen_write_tab writes spaces)
					const next = Math.min(this.sx - 1, (Math.floor(this.cx / 8) + 1) * 8);
					while (this.cx < next) this.putChar(" ");
					return;
				}
				if (code < 0x20) return;
				this.putChar(ch);
				return;
			case "esc":
				if (ch === "[") {
					this.state = "csi";
					this.csi = "";
					return;
				}
				if (ch === "]") {
					this.state = "osc";
					this.osc = "";
					return;
				}
				if (ch === "P") {
					this.state = "dcs";
					return;
				}
				if (ch === "D") {
					// IND
					if (this.cy === this.rlower) {
						this.scrollHistory();
						this.cy = this.rlower;
					} else if (this.cy < this.sy - 1) this.cy++;
					this.state = "normal";
					return;
				}
				if (ch === "M") {
					// reverse index
					if (this.cy === 0 && this.rlower === this.sy - 1) {
						// scroll down: insert blank top? grid_view_scroll_region_down uses grid_move_lines, no history
						const h = this.hsize;
						for (let i = h + this.sy - 1; i > h; i--) this.lines[i] = this.lines[i - 1]!.copy();
						this.lines[h] = new Line();
					} else if (this.cy > 0) this.cy--;
					this.state = "normal";
					return;
				}
				if (ch === "7") {
					this.savedCx = this.cx;
					this.savedCy = this.cy;
					this.hasSaved = true;
					this.state = "normal";
					return;
				}
				if (ch === "8") {
					if (this.hasSaved) {
						this.cx = this.savedCx;
						this.cy = this.savedCy;
					}
					this.state = "normal";
					return;
				}
				if (ch === "c") {
					// RIS reset
					this.hsize = 0;
					this.hscrolled = 0;
					this.cx = 0;
					this.cy = 0;
					this.lines = Array.from({ length: this.sy }, () => new Line());
					this.sx = this.sx;
					this.state = "normal";
					return;
				}
				if (ch === "(" || ch === ")" || ch === "*" || ch === "+" || ch === "=" || ch === ">" || ch === "#") {
					// consume next char as part of sequence
					this.state = "normal";
					return; // not exact (should consume next); tolerate
				}
				this.state = "normal";
				return;
			case "csi": {
				if (code >= 0x40 && code <= 0x7e) {
					this.executeCsi(ch, this.csi);
					this.state = "normal";
					this.csi = "";
				} else {
					this.csi += ch;
				}
				return;
			}
			case "osc":
				if (code === 0x07) {
					this.state = "normal";
					return;
				}
				if (code === 0x1b) {
					this.state = "osc_esc";
					return;
				}
				return;
			case "osc_esc":
				if (ch === "\\") this.state = "normal";
				else this.state = "osc";
				return;
			case "dcs":
				if (code === 0x1b) this.state = "dcs_esc";
				return;
			case "dcs_esc":
				if (ch === "\\") this.state = "normal";
				else this.state = "dcs";
				return;
		}
	}
	private executeCsi(final: string, body: string): void {
		if (body.startsWith("?")) {
			// private modes/sequences: ignore (DECTCEM, sync, sixel query etc)
			return;
		}
		if (body.startsWith(">")) return;
		if (body.startsWith("!")) return;
		const paramsStr = body.replace(/^[0-9;]*/, "");
		if (paramsStr.length) return; // intermediates we ignore
		const nums = body.length === 0 ? [] : body.split(";").map(s => (s === "" ? 0 : Number(s)));
		const p = (i: number, def: number) => {
			const v = nums[i];
			return v === undefined || v === 0 ? def : v;
		};
		switch (final) {
			case "A":
				this.up(p(0, 1));
				break;
			case "B":
				this.down(p(0, 1));
				break;
			case "C":
				this.right(p(0, 1));
				break;
			case "D":
				this.left(p(0, 1));
				break;
			case "E":
				this.down(p(0, 1));
				this.cx = 0;
				break;
			case "F":
				this.up(p(0, 1));
				this.cx = 0;
				break;
			case "G":
				this.moveCursor(p(0, 1) - 1, null);
				break;
			case "d":
				this.moveCursor(null, p(0, 1) - 1);
				break;
			case "H":
			case "f":
				this.moveCursor(p(1, 1) - 1, p(0, 1) - 1);
				break;
			case "J":
				this.eraseDisplay(p(0, 0));
				break;
			case "K":
				this.eraseLine(p(0, 0));
				break;
			case "X":
				this.eraseChars(p(0, 1));
				break;
			case "L":
				this.insertLines(p(0, 1));
				break;
			case "M":
				this.deleteLines(p(0, 1));
				break;
			case "S": {
				const n = p(0, 1);
				for (let i = 0; i < n; i++) {
					this.scrollHistory();
				}
				this.cy = this.cy;
				break;
			}
			case "T": {
				const n = p(0, 1);
				for (let i = 0; i < n; i++) {
					const h = this.hsize;
					for (let j = h + this.sy - 1; j > h; j--) this.lines[j] = this.lines[j - 1]!.copy();
					this.lines[h] = new Line();
				}
				break;
			}
			case "r": {
				const top = p(0, 1) - 1,
					bot = p(1, this.sy) - 1;
				if (top >= 0 && bot < this.sy && top < bot) {
					this.rupper = top;
					this.rlower = bot;
					this.cx = 0;
					this.cy = 0;
				}
				break;
			}
			case "s":
				this.savedCx = this.cx;
				this.savedCy = this.cy;
				this.hasSaved = true;
				break;
			case "u":
				if (this.hasSaved) {
					this.cx = this.savedCx;
					this.cy = this.savedCy;
				}
				break;
			// SGR m, DA c, DSR n, window t, cursor shape q, modes etc ignored
			default:
				break;
		}
	}
	private up(ny: number): void {
		ny = Math.max(1, ny);
		if (this.cy < this.rupper) ny = Math.min(ny, this.cy);
		else ny = Math.min(ny, this.cy - this.rupper);
		this.cy -= ny;
		if (this.cx === this.sx) this.cx--;
	}
	private down(ny: number): void {
		ny = Math.max(1, ny);
		if (this.cy > this.rlower) ny = Math.min(ny, this.sy - 1 - this.cy);
		else ny = Math.min(ny, this.rlower - this.cy);
		this.cy += ny;
		if (this.cx === this.sx) this.cx--;
		else if (ny === 0) return;
	}
	private right(nx: number): void {
		nx = Math.max(1, nx);
		if (nx > this.sx - 1 - this.cx) nx = this.sx - 1 - this.cx;
		if (nx <= 0) return;
		this.cx += nx;
	}
	private left(nx: number): void {
		nx = Math.max(1, nx);
		if (nx > this.cx) nx = this.cx;
		if (nx <= 0) return;
		this.cx -= nx;
	}
}
