import {
	Container,
	DEFAULT_WHEEL_LINES,
	type KeyId,
	type MouseEvent,
	matchesKey,
	type PaneRect,
	type TuiShellHit,
	type TuiShellView,
	truncateToWidth,
	visibleWidth,
} from "@gajae-code/tui";
import type { IrcObservationLedger } from "../irc-observation-ledger";
import { theme } from "../theme/theme";
import { DynamicBorder } from "./dynamic-border";
import { getIrcHistorySemanticProjection } from "./irc-history";
import { type JobsOverlayCallbacks, JobsOverlayComponent, type JobsOverlayController } from "./jobs-overlay";
import { buildJobsListItems, isJobFailure } from "./jobs-overlay-model";
import type { SessionObserverOverlayComponent } from "./session-observer-overlay";

const tabs = ["Sessions", "Jobs", "IRC"] as const;
export type HubTab = (typeof tabs)[number];
export type HubFocus = "sidebar" | "main" | "child" | "content";
export const HUB_SPLIT_MIN_WIDTH = 100;

function padToWidth(line: string, width: number): string {
	const clipped = truncateToWidth(line, width);
	return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

function fitLeftRight(left: string, right: string, width: number): string {
	const rightWidth = right ? visibleWidth(right) : 0;
	if (right && width > rightWidth + 8) {
		const clipped = truncateToWidth(left, width - rightWidth - 2);
		const gap = Math.max(2, width - visibleWidth(clipped) - rightWidth);
		return `${clipped}${" ".repeat(gap)}${right}`;
	}
	return truncateToWidth(left, width);
}

function clean(text: string): string {
	return text.replace(/[\r\n\t]/g, " ");
}

interface ShellLayoutMetrics {
	narrow: boolean;
	bodyTop: number;
	bodyHeight: number;
	sidebarWidth: number;
	rightX: number;
	rightWidth: number;
}

/** One focus owner. Inactive tabs retain their components, never their keyboard routes. */
export class SessionHub extends Container {
	#tab: HubTab = "Sessions";
	#jobs?: JobsOverlayComponent;
	#ircTop?: number;
	#ircEnd = 0;
	#ircHeight = 1;
	#help = false;
	#missing = false;
	#pendingTarget?: { tab: HubTab; id: string };
	#mainAttention = false;
	#unsubscribeJobs?: () => void;
	#bodyTop = 0;
	#bodyHeight = 0;
	#renderWidth = 0;
	#shellLayout?: ShellLayoutMetrics;
	readonly #parentLabel: string;
	readonly #formatKey: (key: KeyId) => string;
	readonly #tabs: readonly HubTab[];
	readonly #title: string;
	readonly #banner?: () => readonly string[];
	readonly #compactBanner?: (width: number) => string;
	constructor(
		readonly sessions: SessionObserverOverlayComponent,
		readonly ledger: IrcObservationLedger,
		readonly observer: JobsOverlayController | undefined,
		readonly observeKeys: KeyId[],
		readonly callbacks: JobsOverlayCallbacks,
		initial: HubTab = "Sessions",
		id?: string,
		options: {
			parentLabel?: string;
			formatKey?: (key: KeyId) => string;
			tabs?: readonly HubTab[];
			title?: string;
			banner?: () => readonly string[];
			compactBanner?: (width: number) => string;
		} = {},
	) {
		super();
		this.#parentLabel = options.parentLabel ?? "Main";
		this.#formatKey = options.formatKey ?? (key => key);
		this.#tabs = options.tabs && options.tabs.length > 0 ? options.tabs : tabs;
		this.#title =
			options.title ??
			`Agent Hub · Main${this.#parentLabel && this.#parentLabel !== "Main" ? ` ${clean(this.#parentLabel)}` : ""}`;
		this.#banner = options.banner;
		this.#compactBanner = options.compactBanner;
		const initialTab = this.#tabs.includes(initial) ? initial : this.#tabs[0]!;
		sessions.setKeepOpenOnMain(true, () => this.callbacks.requestRender());
		this.#activate(initialTab);
		if (initialTab === "Sessions" && sessions.startsOnRoster) sessions.showRoster();
		if (id) {
			const focused = initialTab === "Sessions" ? sessions.focusChild(id) : (this.#jobs?.focusJob(id) ?? false);
			if (!focused) {
				this.#pendingTarget = { tab: initialTab, id };
				this.#missing = true;
			}
		}
		this.#unsubscribeJobs = observer?.onChange?.(() => {
			this.#jobs?.refresh();
			this.retryInitialTarget();
			this.callbacks.requestRender();
		});
	}
	retryInitialTarget(): void {
		const pending = this.#pendingTarget;
		if (!pending || pending.tab === "IRC") return;
		const focused =
			pending.tab === "Sessions"
				? this.sessions.focusChild(pending.id)
				: (this.#jobs?.focusJob(pending.id) ?? false);
		if (!focused) return;
		this.#pendingTarget = undefined;
		this.#missing = false;
		this.callbacks.requestRender();
	}
	#clearPendingTarget(): void {
		this.#pendingTarget = undefined;
		this.#missing = false;
	}
	override dispose(): void {
		this.#unsubscribeJobs?.();
		this.#unsubscribeJobs = undefined;
		this.#jobs?.dispose();
		this.sessions.dispose();
		super.dispose();
	}
	#activate(tab: HubTab) {
		this.#tab = tab;
		if (tab === "Jobs" && this.observer) {
			if (this.#jobs) this.#jobs.resume();
			else
				this.#jobs = new JobsOverlayComponent(this.observer, this.callbacks, {
					embedded: true,
					includeSessionBacked: false,
				});
		}
	}
	/** Which region currently owns keyboard input. */
	#effectiveFocus(): HubFocus {
		if (this.#tab !== "Sessions") return "content";
		if (this.sessions.onRoster) return "sidebar";
		return this.sessions.selectedKey === "main" ? "main" : "child";
	}
	get focus(): HubFocus {
		return this.#effectiveFocus();
	}
	get currentTab(): HubTab {
		return this.#tab;
	}
	get mainLive(): boolean {
		return this.#tab === "Sessions" && this.sessions.rosterSelectionKey === "main";
	}
	setMainAttention(active: boolean): void {
		if (this.#mainAttention === active) return;
		this.#mainAttention = active;
		this.callbacks.requestRender();
	}
	switchTab(tab: HubTab): void {
		this.#activate(tab);
		if (tab === "Sessions") this.sessions.showRoster();
		this.callbacks.requestRender();
	}
	/** Open a specific tab and optional target while the shell is already active. */
	open(tab: HubTab, id?: string): void {
		this.#clearPendingTarget();
		this.#activate(tab);
		if (tab === "Sessions") this.sessions.showRoster();
		if (id) {
			const focused = tab === "Sessions" ? this.sessions.focusChild(id) : (this.#jobs?.focusJob(id) ?? false);
			if (!focused) {
				this.#pendingTarget = { tab, id };
				this.#missing = true;
			}
		}
		this.callbacks.requestRender();
	}
	enterSidebar(): void {
		if (this.#tab !== "Sessions") this.#activate("Sessions");
		this.sessions.showRoster();
		this.callbacks.requestRender();
	}
	focusMain(): void {
		if (this.#tab !== "Sessions") this.#activate("Sessions");
		this.sessions.focusSession("main");
		this.callbacks.requestRender();
	}
	override invalidate() {
		this.sessions.invalidate();
		this.#jobs?.invalidate();
	}
	handleMouse(event: MouseEvent): void {
		if (this.#pendingTarget) this.#clearPendingTarget();
		if (event.kind === "wheel") {
			this.#handleWheel(event);
			return;
		}
		if (event.kind !== "click" || this.#tab !== "Sessions" || this.sessions.onRoster) return;
		if (this.#renderWidth >= HUB_SPLIT_MIN_WIDTH) {
			const localX = event.localX ?? event.x;
			if (localX < this.#rosterWidth() + 4) return;
		}
		const localY = (event.localY ?? event.y) - this.#bodyTop;
		if (localY < 1) return;
		this.sessions.handleMouse({ ...event, localY });
	}
	handleWheel(event: MouseEvent): void {
		this.#handleWheel(event);
	}
	#rosterWidth(width = this.#renderWidth): number {
		return Math.min(34, Math.max(26, Math.floor(width * 0.27)));
	}
	#handleWheel(event: MouseEvent): void {
		const direction = event.direction ?? 0;
		if (direction === 0) return;
		const localY = (event.localY ?? event.y) - this.#bodyTop;
		if (localY < 1 || localY > this.#bodyHeight) return;
		if (this.#tab === "Sessions") {
			if (this.#renderWidth >= HUB_SPLIT_MIN_WIDTH) {
				const localX = event.localX ?? event.x;
				if (localX < this.#rosterWidth() + 4) return;
			} else if (this.sessions.onRoster) return;
			this.sessions.scrollByLines(direction * DEFAULT_WHEEL_LINES);
			return;
		}
		if (this.#tab === "Jobs") {
			this.#jobs?.scrollBy(direction * DEFAULT_WHEEL_LINES);
			return;
		}
		const delta = direction * DEFAULT_WHEEL_LINES;
		const current = this.#ircTop ?? this.#ircEnd;
		this.#ircTop = Math.max(0, Math.min(this.#ircEnd, current + delta));
	}
	/** Shell host mouse routing by pane rectangle. */
	handleShellMouse(event: MouseEvent, hit: TuiShellHit): boolean {
		const layout = this.#shellLayout;
		if (!layout) return false;
		if (hit.region === "main") {
			if (event.kind === "click" && this.focus !== "main") {
				if (this.#tab !== "Sessions") this.#activate("Sessions");
				this.sessions.focusSession("main");
				this.callbacks.requestRender();
			}
			// Main wheel/drag/click stays with the pane-aware TUI pipeline.
			return false;
		}
		if (event.kind === "wheel") {
			this.#handleWheel(event);
			this.callbacks.requestRender();
			return true;
		}
		if (this.#tab === "Sessions" && layout.rightWidth > 0) {
			const inRight =
				event.x >= layout.rightX + 1 &&
				event.x <= layout.rightX + layout.rightWidth &&
				event.y >= layout.bodyTop + 1 &&
				event.y <= layout.bodyTop + layout.bodyHeight;
			if (inRight && event.kind === "click") {
				if (this.sessions.onRoster) this.sessions.focusSelected();
				const key = this.sessions.selectedKey;
				if (key === "main") {
					this.sessions.focusSession("main");
				}
				this.sessions.handleMouse({
					...event,
					localX: event.x - layout.rightX,
					localY: event.y - layout.bodyTop,
				});
				this.callbacks.requestRender();
				return true;
			}
		}
		return true;
	}
	#isEscapeKey(key: KeyId): boolean {
		const lower = key.toLowerCase();
		return lower === "esc" || lower === "escape";
	}
	#observeKeyLabel(key: KeyId): string {
		return this.#isEscapeKey(key) ? "Esc" : clean(this.#formatKey(key));
	}
	#hubKeyLabel(): string {
		if (!this.observeKeys.length) return "Esc";
		const shortcuts = this.observeKeys.filter(key => !this.#isEscapeKey(key)).map(key => clean(this.#formatKey(key)));
		return ["Esc", ...shortcuts].join("/");
	}
	#closeHint(): string {
		const labels = [...new Set(this.observeKeys.map(key => this.#observeKeyLabel(key)))];
		return labels.length ? `${labels.join("/")}:close` : "";
	}
	#backHint(destination: string): string {
		const escapeCloses = this.observeKeys.some(key => this.#isEscapeKey(key));
		const parts: string[] = [];
		if (!escapeCloses) parts.push(`Esc:${destination}`);
		const close = this.#closeHint();
		if (close) parts.push(close);
		return parts.join("  ");
	}
	#jobsData() {
		const snapshot = this.observer?.getSnapshot();
		if (!snapshot) return { count: 0, attention: 0, summary: "Jobs unavailable", running: 0, failed: 0 };
		const items = buildJobsListItems(snapshot, { includeSessionBacked: false });
		const failedKeys = new Set<string>();
		for (const job of [...(snapshot.jobs ?? []), ...(snapshot.foldedJobs ?? [])]) {
			if (job.kind === "task" && !isJobFailure(job)) continue;
			if (isJobFailure(job)) failedKeys.add(`${job.id}\u0000${job.generation}`);
		}
		const runningKeys = new Set<string>();
		const jobIdentity = (job: { id: string; generation?: string }) => `${job.id}\u0000${job.generation ?? ""}`;
		for (const monitor of snapshot.monitors) {
			if (monitor.status === "running" && !monitor.backgrounded) runningKeys.add(jobIdentity(monitor));
		}
		for (const job of snapshot.jobs ?? []) {
			if (job.kind !== "task" && job.status === "running") runningKeys.add(jobIdentity(job));
		}
		const running = runningKeys.size + (snapshot.crons ?? []).filter(cron => cron.firing === true).length;
		const failed = failedKeys.size;
		const attention = snapshot.failedUnacknowledged || failed > 0 ? Math.max(1, failed) : 0;
		const summary =
			items.length === 0
				? "No non-session jobs"
				: `Running ${running} · Failed ${failed} · Monitors ${snapshot.activeMonitorCount} · Cron ${snapshot.activeCronCount}`;
		return { count: items.length, attention, summary, running, failed };
	}
	/** Returns true when the shell consumed the key; false routes it to Main's focused component. */
	handleInput(data: string): boolean {
		this.#clearPendingTarget();
		const observeKey = this.observeKeys.some(binding => matchesKey(data, binding));
		if (this.#tab === "Sessions" && this.sessions.composing) {
			this.sessions.handleInput(observeKey ? "\x1b" : data);
			return true;
		}
		if (this.#tab === "Jobs" && this.#jobs?.confirming) {
			this.#jobs.handleInput(observeKey ? "\x1b" : data);
			return true;
		}
		const focus = this.#effectiveFocus();
		if (focus === "main") {
			if (observeKey) {
				this.sessions.showRoster();
				return true;
			}
			return false;
		}
		if (data === "?") {
			this.#help = !this.#help;
			return true;
		}
		this.#help = false;
		if (observeKey) {
			this.callbacks.close();
			return true;
		}
		const direction =
			matchesKey(data, "tab") || matchesKey(data, "right")
				? 1
				: matchesKey(data, "shift+tab") || matchesKey(data, "left")
					? -1
					: 0;
		if (direction && this.#tabs.length > 1) {
			const next = this.#tabs[(this.#tabs.indexOf(this.#tab) + direction + this.#tabs.length) % this.#tabs.length]!;
			this.#activate(next);
			return true;
		}
		if (this.#tab === "Sessions") {
			if (focus === "sidebar") {
				if (matchesKey(data, "escape")) {
					this.sessions.focusSession("main");
					return true;
				}
				this.sessions.handleInput(data);
				return true;
			}
			if (matchesKey(data, "escape")) {
				this.sessions.showRoster();
				return true;
			}
			this.sessions.handleInput(data);
			if (this.sessions.onRoster) {
				// Viewer-local roster escape keeps focus on the roster.
				return true;
			}
			return true;
		}
		if (this.#tab === "Jobs") {
			if (matchesKey(data, "escape")) {
				if (this.#jobs?.confirming) {
					this.#jobs.handleInput("\x1b");
				} else if (this.#jobs?.inDetail) {
					this.#jobs.back();
				} else {
					this.#activate("Sessions");
					this.sessions.focusSession("main");
				}
				return true;
			}
			if (!this.#jobs) return true;
			this.#jobs.handleInput(data);
			return true;
		}
		if (matchesKey(data, "escape")) {
			this.#activate("Sessions");
			this.sessions.focusSession("main");
			return true;
		}
		const current = this.#ircTop ?? this.#ircEnd;
		if (data === "g") this.#ircTop = 0;
		else if (data === "G") this.#ircTop = undefined;
		else if (data === "k" || matchesKey(data, "up")) this.#ircTop = Math.max(0, current - 1);
		else if (data === "j" || matchesKey(data, "down")) this.#ircTop = Math.min(this.#ircEnd, current + 1);
		else if (matchesKey(data, "pageUp")) this.#ircTop = Math.max(0, current - this.#ircHeight);
		else if (matchesKey(data, "pageDown")) this.#ircTop = Math.min(this.#ircEnd, current + this.#ircHeight);
		return true;
	}
	#renderIrc(width: number, height: number): string[] {
		const { lines } = getIrcHistorySemanticProjection(this.ledger, width);
		if (!lines.length) return [truncateToWidth(theme.fg("dim", "No IRC observations yet"), width)];
		this.#ircHeight = Math.max(1, height);
		this.#ircEnd = Math.max(0, lines.length - this.#ircHeight);
		const top = Math.min(this.#ircTop ?? this.#ircEnd, this.#ircEnd);
		const visible = lines.slice(top, top + this.#ircHeight).map(line => {
			if (line.kind === "body" && line.observationId) this.ledger.markPresented(line.observationId);
			const text = clean(line.text);
			if (line.kind === "header") return truncateToWidth(theme.fg("accent", text), width);
			if (line.kind === "elision") return truncateToWidth(theme.fg("warning", text), width);
			return truncateToWidth(text, width);
		});
		return visible;
	}
	#renderJobs(width: number, height: number): string[] {
		if (!this.observer)
			return [truncateToWidth(theme.fg("dim", "Jobs observer unavailable in this session."), width)];
		if (!this.#jobs) return [truncateToWidth(theme.fg("dim", "Jobs unavailable"), width)];
		this.#jobs.setViewportHeight(height);
		const lines = this.#jobs.render(width);
		return Array.from({ length: height }, (_, index) => truncateToWidth(lines[index] ?? "", width));
	}
	#hint(width: number): string {
		const multiTab = this.#tabs.length > 1;
		const tabHint = multiTab ? "  Tab:tabs" : "";
		if (this.#tab === "Sessions") {
			const focus = this.#effectiveFocus();
			const formatSessionHint = (text: string): string => {
				if (this.sessions.composing) {
					return text.replace("Esc:", `${this.#hubKeyLabel()}:`);
				}
				if (this.sessions.onRoster) {
					return text.replace("Esc:main", this.#backHint("main"));
				}
				if (focus === "main") {
					// Only observe shortcuts are handled by the Hub while Main owns input.
					const labels = this.observeKeys.map(key => this.#observeKeyLabel(key));
					return labels.length ? `${labels.join("/")}:roster` : "";
				}
				return text.replace("Esc:roster", this.#backHint("roster"));
			};
			const sessionHint = formatSessionHint(this.sessions.hubHint(width));
			const helpHint = this.#tabs.length === 1 && width < 52 ? "" : "  ?:help";
			if (this.sessions.composing) return this.#help ? formatSessionHint(this.sessions.hubHelp()) : sessionHint;
			return this.#help
				? `${formatSessionHint(this.sessions.hubHelp())}${tabHint}  ?:close`
				: `${sessionHint}${tabHint}${helpHint}`;
		}
		if (this.#tab === "Jobs") {
			const back = this.#backHint("main");
			if (!this.#jobs) return `${back}${tabHint}  ?:help`;
			if (this.#jobs.confirming) return "y:confirm  n/Esc:cancel";
			if (this.#jobs.inDetail)
				return this.#help
					? "Tab/Shift+Tab:tabs  j/k:select  Enter:choose  Esc:list  ?:close"
					: `j/k:select  Enter:choose  Esc:list${tabHint}  ?:help`;
			return this.#help
				? "Tab/Shift+Tab:tabs  j/k:select  Enter:detail  Esc:main  ?:close"
				: `j/k:select  Enter:detail  ${this.#backHint("main")}${tabHint}  ?:help`;
		}
		return this.#help
			? "Tab/Shift+Tab:tabs  j/k:scroll  PgUp/PgDn:page  g:first  G:follow  Esc:main  ?:close"
			: `j/k:scroll  g:first  G:follow  ${this.#backHint("main")}${tabHint}  ?:help`;
	}
	#compactLeaveHint(width: number): string {
		if (this.#tab === "Sessions") {
			if (this.sessions.composing) return this.#hint(width);
			if (this.sessions.onRoster) return this.#backHint("main");
			const focus = this.#effectiveFocus();
			if (focus === "main") {
				const labels = [...new Set(this.observeKeys.map(key => this.#observeKeyLabel(key)))];
				return labels.length ? `${labels.join("/")}:roster/close` : this.#closeHint();
			}
			return this.#backHint("roster");
		}
		if (this.#tab === "Jobs" && this.#jobs?.confirming) return "y:confirm  n/Esc:cancel";
		return this.#backHint("main");
	}
	#headerLines(width: number, rightOverride?: string): string[] {
		const sessions = this.sessions.hubSummary();
		const jobs = this.#jobsData();
		const title = this.#title;
		const hiddenMainAttention = this.#mainAttention && !this.mainLive;
		const attention = hiddenMainAttention ? ` ${theme.fg("warning", "! Main needs input")}` : "";
		const multiTab = this.#tabs.length > 1;
		const rightHint =
			this.sessions.composing || this.#jobs?.confirming
				? ""
				: (rightOverride ?? `${multiTab ? "Tab:tabs  " : ""}?:help`);
		const tabEntries: { name: HubTab; label: string }[] = [
			{
				name: "Sessions",
				label: `Sessions ${sessions.states.length}${sessions.attention > 0 ? ` !${sessions.attention}` : ""}`,
			},
			{ name: "Jobs", label: `Jobs ${jobs.count}${jobs.attention > 0 ? ` !${jobs.attention}` : ""}` },
			{ name: "IRC", label: `IRC ${this.ledger.unreadCount} unread` },
		];
		const tabsLine = tabEntries
			.filter(tab => this.#tabs.includes(tab.name))
			.map(tab => {
				if (tab.name === this.#tab) return theme.bg("selectedBg", theme.bold(theme.fg("text", `[${tab.label}]`)));
				return theme.fg("muted", tab.label);
			})
			.join("  ");
		const summary =
			this.#tab === "Sessions"
				? sessions.summary
				: this.#tab === "Jobs"
					? jobs.summary
					: `${this.ledger.unreadCount} unread · ${this.ledger.getHistoryRecords().length} retained`;
		const banner = (this.#banner?.() ?? []).map(
			line => ` ${truncateToWidth(clean(line), Math.max(1, width - 1))}`,
		);
		return [
			fitLeftRight(` ${theme.bold(clean(title))}${attention}`, rightHint ? `${rightHint} ` : "", width),
			` ${truncateToWidth(tabsLine, Math.max(1, width - 1))}`,
			` ${truncateToWidth(theme.fg("muted", clean(summary)), Math.max(1, width - 1))}`,
			...banner,
		];
	}
	#mainPlaceholder(width: number, height: number): string[] {
		const lines = Array.from({ length: height }, () => "");
		if (height > 0) {
			lines[0] = truncateToWidth(
				theme.fg("dim", "Live Main pane · Main session is running underneath; Esc restores the editor."),
				width,
			);
		}
		return lines;
	}
	#renderLayout(width: number, height: number, standalone: boolean): { lines: string[]; mainPane: PaneRect | null } {
		// Below this height the full border/title/summary frame leaves too few
		// rows for the live transcript once Main's pinned status/editor are shown.
		// Drop borders first, then shrink the header and controls as space runs out.
		const bordered = height >= 16;
		const bannerLines = (this.#banner?.() ?? []).length;
		const headerCount = bordered ? 3 : height >= 3 ? 1 : 0;
		const hintVisible = bordered || height >= 11;
		const bodyHeight = bordered
			? Math.max(1, height - 7 - bannerLines)
			: Math.max(1, height - headerCount - (hintVisible ? 1 : 0));
		const bodyTop = (bordered ? 2 : 0) + headerCount + (bordered ? bannerLines : 0);
		const narrow = width < HUB_SPLIT_MIN_WIDTH;
		const focus = this.#effectiveFocus();
		let mainPane: PaneRect | null = null;
		let body: string[] = [];
		let sidebarWidth = 0;
		let rightX = 0;
		let rightWidth = width;
		if (this.#tab === "Sessions") {
			if (narrow) {
				if (focus === "sidebar") {
					body = this.sessions.renderHubRoster(width, bodyHeight, { focused: true });
				} else {
					const key = this.sessions.rosterSelectionKey;
					if (key === "main" || key === undefined) {
						mainPane = { x: 0, y: bodyTop, width, height: bodyHeight };
						body = standalone ? this.#mainPlaceholder(width, bodyHeight) : Array(bodyHeight).fill("");
					} else {
						body = this.sessions.renderHubDetail(width, bodyHeight, { parentLabel: this.#parentLabel });
					}
				}
			} else {
				sidebarWidth = this.#rosterWidth(width);
				rightX = sidebarWidth + 3;
				rightWidth = Math.max(1, width - rightX);
				const roster = this.sessions.renderHubRoster(sidebarWidth, bodyHeight, { focused: focus === "sidebar" });
				let right: string[];
				if (focus === "sidebar") {
					const key = this.sessions.rosterSelectionKey;
					if (key === "main" || key === undefined) {
						mainPane = { x: rightX, y: bodyTop, width: rightWidth, height: bodyHeight };
						right = standalone ? this.#mainPlaceholder(rightWidth, bodyHeight) : Array(bodyHeight).fill("");
					} else {
						right = this.sessions.renderHubDetail(rightWidth, bodyHeight, {
							previewKey: key,
							parentLabel: this.#parentLabel,
						});
					}
				} else {
					const key = this.sessions.selectedKey ?? this.sessions.rosterSelectionKey;
					if (key === "main" || key === undefined) {
						mainPane = { x: rightX, y: bodyTop, width: rightWidth, height: bodyHeight };
						right = standalone ? this.#mainPlaceholder(rightWidth, bodyHeight) : Array(bodyHeight).fill("");
					} else {
						right = this.sessions.renderHubDetail(rightWidth, bodyHeight, { parentLabel: this.#parentLabel });
					}
				}
				const separator = theme.fg("border", ` ${theme.boxSharp.vertical} `);
				body = Array.from({ length: bodyHeight }, (_, index) => {
					const left = padToWidth(roster[index] ?? "", sidebarWidth);
					const rightLine = truncateToWidth(right[index] ?? "", rightWidth);
					return truncateToWidth(`${left}${separator}${rightLine}`, width);
				});
			}
		} else if (narrow) {
			body = this.#tab === "Jobs" ? this.#renderJobs(width, bodyHeight) : this.#renderIrc(width, bodyHeight);
		} else {
			sidebarWidth = this.#rosterWidth(width);
			rightX = sidebarWidth + 3;
			rightWidth = Math.max(1, width - rightX);
			const roster = this.sessions.renderHubRoster(sidebarWidth, bodyHeight, { focused: false });
			const right =
				this.#tab === "Jobs"
					? this.#renderJobs(rightWidth, bodyHeight)
					: this.#renderIrc(rightWidth, bodyHeight).map(line => truncateToWidth(line, rightWidth));
			const separator = theme.fg("border", ` ${theme.boxSharp.vertical} `);
			body = Array.from({ length: bodyHeight }, (_, index) => {
				const left = padToWidth(roster[index] ?? "", sidebarWidth);
				const rightLine = truncateToWidth(right[index] ?? "", rightWidth);
				return truncateToWidth(`${left}${separator}${rightLine}`, width);
			});
		}
		if (this.#missing) {
			body = [
				truncateToWidth(theme.fg("warning", "Target unavailable or ambiguous; select a row."), width),
				...body.slice(0, Math.max(0, bodyHeight - 1)),
			];
		}
		body = Array.from({ length: bodyHeight }, (_, index) => truncateToWidth(body[index] ?? "", width));
		let header: string[];
		let hint: string | undefined;
		if (bordered) {
			header = this.#headerLines(width);
			hint = truncateToWidth(theme.fg("dim", ` ${this.#hint(width)}`), width);
		} else {
			if (headerCount > 0) {
				if (hintVisible) header = [this.#headerLines(width)[0] ?? ""];
				else {
					const compactBanner =
						height >= 4 ? this.#compactBanner?.(Math.max(1, width - 1)) : undefined;
					if (compactBanner) {
						header = [truncateToWidth(` ${clean(compactBanner)}`, width)];
					} else {
						const leave = this.#compactLeaveHint(width);
						header = [
							visibleWidth(leave) + 8 < width
								? (this.#headerLines(width, leave)[0] ?? "")
								: truncateToWidth(theme.fg("dim", ` ${leave}`), width),
						];
					}
				}
			} else header = [];
			hint = hintVisible ? truncateToWidth(theme.fg("dim", ` ${this.#hint(width)}`), width) : undefined;
		}
		const lines = [
			...(bordered ? new DynamicBorder().render(width) : []),
			...header,
			...(bordered ? new DynamicBorder().render(width) : []),
			...body,
			...(hint ? [hint] : []),
			...(bordered ? new DynamicBorder().render(width) : []),
		];
		this.#renderWidth = width;
		this.#bodyTop = bodyTop;
		this.#bodyHeight = bodyHeight;
		this.#shellLayout = {
			narrow,
			bodyTop,
			bodyHeight,
			sidebarWidth,
			rightX,
			rightWidth,
		};
		return { lines: lines.slice(0, height).map(line => truncateToWidth(line, width)), mainPane };
	}
	/** Present the shell on the alternate screen. Main pane is filled by the live TUI host. */
	shellView(width: number, height: number): TuiShellView {
		const { lines, mainPane } = this.#renderLayout(width, height, false);
		return { lines, mainPane };
	}
	override render(width: number): string[] {
		const height = Math.max(1, process.stdout.rows || 40);
		return this.#renderLayout(width, height, true).lines;
	}
}
