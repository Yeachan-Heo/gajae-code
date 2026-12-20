import { Container, type KeyId, type MouseEvent, matchesKey, truncateToWidth } from "@gajae-code/tui";
import type { IrcObservationLedger } from "../irc-observation-ledger";
import { theme } from "../theme/theme";
import { getIrcHistorySemanticProjection } from "./irc-history";
import { type JobsOverlayCallbacks, JobsOverlayComponent, type JobsOverlayController } from "./jobs-overlay";
import { buildJobsListItems } from "./jobs-overlay-model";
import type { SessionObserverOverlayComponent } from "./session-observer-overlay";

const tabs = ["Sessions", "Jobs", "IRC"] as const;
export type HubTab = (typeof tabs)[number];

/** One focus owner. Inactive tabs retain their components, never their keyboard routes. */
export class SessionHub extends Container {
	#tab: HubTab = "Sessions";
	#jobs?: JobsOverlayComponent;
	#ircTop?: number;
	#ircEnd = 0;
	#ircHeight = 1;
	#help = false;
	#missing = false;
	#unsubscribeJobs?: () => void;
	constructor(
		readonly sessions: SessionObserverOverlayComponent,
		readonly ledger: IrcObservationLedger,
		readonly observer: JobsOverlayController | undefined,
		readonly observeKeys: KeyId[],
		readonly callbacks: JobsOverlayCallbacks,
		initial: HubTab = "Sessions",
		id?: string,
	) {
		super();
		this.#activate(initial);
		if (id) this.#missing = !(initial === "Sessions" ? sessions.focusChild(id) : this.#jobs?.focusJob(id));
		this.#unsubscribeJobs = observer?.onChange?.(() => {
			this.#jobs?.refresh();
			this.callbacks.requestRender();
		});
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
			else this.#jobs = new JobsOverlayComponent(this.observer, this.callbacks);
		}
	}
	override invalidate() {
		this.sessions.invalidate();
		this.#jobs?.invalidate();
	}
	override handleMouse(event: MouseEvent): void {
		if (event.kind !== "click" || this.#tab !== "Sessions" || this.sessions.onRoster) return;
		const headerRows = 1 + (this.#missing ? 1 : 0) + (this.#help ? 1 : 0);
		const localY = (event.localY ?? event.y) - headerRows;
		if (localY < 1) return;
		this.sessions.handleMouse({ ...event, localY });
	}
	handleInput(data: string) {
		this.#missing = false;
		const key = this.observeKeys.some(binding => matchesKey(data, binding)) ? "\x1b" : data;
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
		if (direction) {
			this.#activate(tabs[(tabs.indexOf(this.#tab) + direction + tabs.length) % tabs.length]);
			return;
		}
		if (this.#tab === "Sessions") this.sessions.handleInput(key);
		else if (this.#tab === "Jobs" && this.#jobs) {
			if (matchesKey(key, "escape")) this.#jobs.back();
			else this.#jobs.handleInput(key);
		} else if (matchesKey(key, "escape")) this.callbacks.close();
		else if (this.#tab === "IRC") {
			const current = this.#ircTop ?? this.#ircEnd;
			if (key === "g") this.#ircTop = 0;
			else if (key === "G") this.#ircTop = undefined;
			else if (key === "k" || matchesKey(key, "up")) this.#ircTop = Math.max(0, current - 1);
			else if (key === "j" || matchesKey(key, "down")) this.#ircTop = Math.min(this.#ircEnd, current + 1);
			else if (matchesKey(key, "pageUp")) this.#ircTop = Math.max(0, current - this.#ircHeight);
			else if (matchesKey(key, "pageDown")) this.#ircTop = Math.min(this.#ircEnd, current + this.#ircHeight);
		}
	}
	#history(width: number) {
		const { lines } = getIrcHistorySemanticProjection(this.ledger, width);
		if (!lines.length) return ["No IRC observations  Esc:main"];
		this.#ircHeight = Math.max(1, (process.stdout.rows || 40) - 2);
		this.#ircEnd = Math.max(0, lines.length - this.#ircHeight);
		const top = Math.min(this.#ircTop ?? this.#ircEnd, this.#ircEnd);
		const visible = lines.slice(top, top + this.#ircHeight).map(line => {
			if (line.kind === "body" && line.observationId) this.ledger.markPresented(line.observationId);
			return truncateToWidth(line.kind === "header" ? theme.fg("accent", line.text) : line.text, width);
		});
		return [
			...visible,
			truncateToWidth(
				`${top + 1}-${top + visible.length}/${lines.length}  j/k:scroll  g:first  G:follow  Esc:main`,
				width,
			),
		];
	}
	override render(width: number) {
		const body =
			this.#tab === "Sessions"
				? this.sessions.render(width)
				: this.#tab === "Jobs"
					? (this.#jobs?.render(width) ?? ["Jobs unavailable"])
					: this.#history(width);
		const snapshot = this.observer?.getSnapshot();
		const counts = [
			this.sessions.childCount,
			snapshot ? `${buildJobsListItems(snapshot).length}${snapshot.failedUnacknowledged ? " !" : ""}` : "—",
			`${this.ledger.unreadCount} unread`,
		];
		const header = tabs
			.map((name, i) => {
				const label = `${name} ${counts[i]}`;
				return this.#tab === name ? theme.fg("accent", `[${label}]`) : label;
			})
			.join("  ");
		const local = this.#tab === "Sessions" ? this.sessions.composing : this.#tab === "Jobs" && this.#jobs?.confirming;
		const hints = local ? "" : "  ?:help  Tab/Shift+Tab:switch";
		const help =
			this.#tab === "Sessions"
				? this.sessions.onRoster
					? "j/k:select  Enter:focus  Esc:main"
					: "[/]:cycle  s:roster  G:follow  Esc:roster"
				: this.#tab === "Jobs"
					? "j/k:select  Enter:choose  Esc:back"
					: "j/k:scroll  g:first  G:follow  Esc:main";
		const footer =
			this.#tab !== "Jobs"
				? ""
				: !this.#jobs
					? "Esc:main"
					: this.#jobs.confirming
						? "y:confirm  n/Esc:cancel"
						: this.#jobs.inDetail
							? "j/k:select  Enter:choose  Esc:list"
							: "j/k:select  Enter:detail  Esc:main";
		return [
			truncateToWidth(`${header}${hints}`, width),
			...(this.#missing ? [truncateToWidth("Target unavailable or ambiguous; select a row.", width)] : []),
			...(this.#help ? [truncateToWidth(`Left/Right:tabs  ${help}`, width)] : []),
			...body.map(row => truncateToWidth(row, width)),
			...(footer ? [truncateToWidth(footer, width)] : []),
		];
	}
}
