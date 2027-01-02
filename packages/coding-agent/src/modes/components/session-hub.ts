import {
	Container,
	DEFAULT_WHEEL_LINES,
	type KeyId,
	type MouseEvent,
	matchesKey,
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
	#unsubscribeJobs?: () => void;
	#bodyTop = 0;
	#renderWidth = 0;
	#bodyHeight = 0;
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
		this.#activate(initialTab);
		if (id) {
			const focused = initialTab === "Sessions" ? sessions.focusChild(id) : (this.#jobs?.focusJob(id) ?? false);
			if (focused) this.#missing = false;
			else {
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
	#hubKeyLabel(): string {
		if (!this.observeKeys.length) return "Esc";
		const shortcuts = this.observeKeys
			.filter(key => {
				const lower = key.toLowerCase();
				return lower !== "esc" && lower !== "escape";
			})
			.map(key => clean(this.#formatKey(key)));
		return ["Esc", ...shortcuts].join("/");
	}
	#backHint(destination: string): string {
		return `${this.#hubKeyLabel()}:${destination}`;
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
	handleInput(data: string) {
		this.#clearPendingTarget();
		const abandonPendingSteer =
			this.#tab === "Sessions" &&
			this.sessions.hasPendingSteer &&
			(matchesKey(data, "ctrl+x") || (data === "x" && !this.sessions.composing));
		const key = !abandonPendingSteer && this.observeKeys.some(binding => matchesKey(data, binding)) ? "\x1b" : data;
		if (this.#tab === "Sessions" && this.sessions.composing) {
			this.sessions.handleInput(key);
			return;
		}
		if (this.#tab === "Jobs" && this.#jobs?.confirming) {
			this.#jobs.handleInput(key);
			return;
		}
		if (key === "?") {
			this.#help = !this.#help;
			return;
		}
		this.#help = false;
		const direction =
			matchesKey(key, "tab") || matchesKey(key, "right")
				? 1
				: matchesKey(key, "shift+tab") || matchesKey(key, "left")
					? -1
					: 0;
		if (direction && this.#tabs.length > 1) {
			this.#activate(
				this.#tabs[(this.#tabs.indexOf(this.#tab) + direction + this.#tabs.length) % this.#tabs.length]!,
			);
			return;
		}
		if (this.#tab === "Sessions") this.sessions.handleInput(key);
		else if (this.#tab === "Jobs") {
			if (!this.#jobs) {
				if (matchesKey(key, "escape")) this.callbacks.close();
			} else if (matchesKey(key, "escape")) {
				if (this.#jobs.inDetail || this.#jobs.confirming) this.#jobs.back();
				else this.#jobs.handleInput(key);
			} else this.#jobs.handleInput(key);
		} else if (matchesKey(key, "escape")) this.callbacks.close();
		else {
			const current = this.#ircTop ?? this.#ircEnd;
			if (key === "g") this.#ircTop = 0;
			else if (key === "G") this.#ircTop = undefined;
			else if (key === "k" || matchesKey(key, "up")) this.#ircTop = Math.max(0, current - 1);
			else if (key === "j" || matchesKey(key, "down")) this.#ircTop = Math.min(this.#ircEnd, current + 1);
			else if (matchesKey(key, "pageUp")) this.#ircTop = Math.max(0, current - this.#ircHeight);
			else if (matchesKey(key, "pageDown")) this.#ircTop = Math.min(this.#ircEnd, current + this.#ircHeight);
		}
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
	#renderSessions(width: number, height: number): string[] {
		if (width >= HUB_SPLIT_MIN_WIDTH) {
			const rosterWidth = this.#rosterWidth(width);
			const detailWidth = Math.max(10, width - rosterWidth - 3);
			const focused = this.sessions.onRoster;
			const roster = this.sessions.renderHubRoster(rosterWidth, height, { focused });
			const detail = this.sessions.renderHubDetail(detailWidth, height, {
				previewKey: focused ? this.sessions.rosterSelectionKey : undefined,
				parentLabel: this.#parentLabel,
			});
			const separator = theme.fg("border", ` ${theme.boxSharp.vertical} `);
			const lines: string[] = [];
			for (let index = 0; index < height; index++) {
				const left = padToWidth(roster[index] ?? "", rosterWidth);
				const right = truncateToWidth(detail[index] ?? "", detailWidth);
				lines.push(truncateToWidth(`${left}${separator}${right}`, width));
			}
			return lines;
		}
		if (this.sessions.onRoster) return this.sessions.renderHubRoster(width, height, { focused: true });
		return this.sessions.renderHubDetail(width, height, { parentLabel: this.#parentLabel });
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
			const sessionHint = this.sessions.hubHint(width).replace("Esc:", `${this.#hubKeyLabel()}:`);
			const helpHint = this.#tabs.length === 1 && width < 52 ? "" : "  ?:help";
			if (this.sessions.composing) return this.#help ? this.sessions.hubHelp() : sessionHint;
			return this.#help
				? `${this.sessions.hubHelp().replace("Esc:", `${this.#hubKeyLabel()}:`)}${tabHint}  ?:close`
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
	#headerLines(width: number): string[] {
		const sessions = this.sessions.hubSummary();
		const jobs = this.#jobsData();
		const title = this.#title;
		const multiTab = this.#tabs.length > 1;
		const rightHint =
			this.sessions.composing || this.#jobs?.confirming ? "" : `${multiTab ? "Tab:tabs  " : ""}?:help`;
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
		const banner = (this.#banner?.() ?? []).map(line => ` ${truncateToWidth(clean(line), Math.max(1, width - 1))}`);
		return [
			fitLeftRight(` ${theme.bold(clean(title))}`, rightHint ? `${rightHint} ` : "", width),
			` ${truncateToWidth(tabsLine, Math.max(1, width - 1))}`,
			` ${truncateToWidth(theme.fg("muted", clean(summary)), Math.max(1, width - 1))}`,
			...banner,
		];
	}
	override render(width: number) {
		const height = Math.max(1, process.stdout.rows || 40);
		const bordered = height >= 10;
		const bannerLines = (this.#banner?.() ?? []).length;
		const headerRows = bordered ? 0 : height >= 4 ? 1 : 0;
		const hintVisible = bordered || height >= 6;
		const bodyHeight = bordered
			? Math.max(1, height - 7 - bannerLines)
			: Math.max(1, height - headerRows - (hintVisible ? 1 : 0));
		let body: string[];
		if (this.#tab === "Sessions") body = this.#renderSessions(width, bodyHeight);
		else if (this.#tab === "Jobs") body = this.#renderJobs(width, bodyHeight);
		else body = this.#renderIrc(width, bodyHeight).map(line => truncateToWidth(line, width));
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
			const compactBanner = height >= 4 ? this.#compactBanner?.(Math.max(1, width - 1)) : undefined;
			const tabsLine = this.#headerLines(width)[1] ?? "";
			const headerLine = compactBanner ? truncateToWidth(` ${clean(compactBanner)}`, width) : tabsLine;
			header = height >= 4 ? [headerLine] : [];
			hint = height >= 6 ? truncateToWidth(theme.fg("dim", ` ${this.#hint(width)}`), width) : undefined;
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
		this.#bodyTop = (bordered ? 2 : 0) + header.length;
		this.#bodyHeight = bodyHeight;
		return lines.slice(0, height).map(line => truncateToWidth(line, width));
	}
}
