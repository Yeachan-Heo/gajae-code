import {
	type Component,
	Container,
	fuzzyFilter,
	fuzzyMatches,
	Input,
	matchesKey,
	padding,
	replaceTabs,
	Spacer,
	Text,
	truncateToWidth,
	visibleWidth,
} from "@gajae-code/tui";
import { formatBytes, sanitizeDisplayLine, sanitizeText } from "@gajae-code/utils";
import { theme } from "../../modes/theme/theme";
import { matchesAppInterrupt } from "../../modes/utils/keybinding-matchers";
import type { ResumeSessionIdentity } from "../../sdk/session-readonly/storage";
import type { SessionHandoverOutcome, SessionHandoverWaitOptions } from "../../session/session-handover";
import { prioritizeStarredSessions, type ResumeTailInspection, type SessionInfo } from "../../session/session-manager";
import {
	type SessionHeldError,
	type SessionOwnerClaim,
	sessionOwnerHolderMarker,
} from "../../session/session-ownership";
import { shortenPath } from "../../tools/render-utils";
import { DynamicBorder } from "./dynamic-border";
import { HookSelectorComponent } from "./hook-selector";
import { createHeldSessionWarning, SESSION_HOST_WAITING_MESSAGE } from "./session-held-warning";

export interface SelectedSession {
	kind: "selected";
	path: string;
	identity: ResumeSessionIdentity;
	action: "continue-tail" | "open-idle";
	/** Continue here's claim of the session: the caller releases it once its open has claimed. */
	admission?: SessionOwnerClaim;
}

export interface CancelledSessionSelection {
	kind: "cancelled";
}

/** Fork chosen from the held-session warning: the session stays with its holder, a copy opens idle. */
export interface ForkHeldSessionSelection {
	kind: "fork";
	path: string;
	error: SessionHeldError;
}

export type SessionSelectionResult = SelectedSession | CancelledSessionSelection | ForkHeldSessionSelection;
/** A session another process holds, as checked when it is chosen. */
export interface HeldSession {
	readonly error: SessionHeldError;
	/**
	 * Continue here (design §13 L1), only when the holder is a broker-launched host: close it and
	 * claim the session for the caller, which releases the claim once its open has claimed.
	 */
	readonly handOver?: () => Promise<SessionHandoverOutcome>;
}
/**
 * Whether another process holds a session, checked when it is chosen (enforce only). `wait` lets the
 * picker show the wait for a launched host and stop it when the check is abandoned.
 */
export type HeldSessionCheck = (
	session: SessionInfo,
	wait?: SessionHandoverWaitOptions,
) => Promise<HeldSession | undefined>;
export type SessionInspector = (sessionPath: string) => Promise<ResumeTailInspection>;

/** One picker row. Keep each newline as its own space, then drop terminal controls. */
function sessionRowText(value: string): string {
	return sanitizeText(value).replace(/\n/g, " ");
}

/** Marks a model-generated recap row so it reads as generated text, not the user's message. */
const SESSION_RECAP_LABEL = "[AI recap]";

function formatRelativeDate(date: Date): string {
	const minutes = Math.floor((Date.now() - date.getTime()) / 60000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
	const days = Math.floor(hours / 24);
	return days === 1 ? "1 day ago" : days < 7 ? `${days} days ago` : date.toLocaleDateString();
}

function directoryLabel(cwd: string): string {
	const sanitized = replaceTabs(sanitizeDisplayLine(cwd)).trim();
	return sanitized ? shortenPath(sanitized) : "(unknown directory)";
}

type PickerLevel = SessionLevel | DirectoryLevel;

interface SessionLevel {
	readonly kind: "sessions";
	/** `current` is the initial current-directory scope; `directory` was pushed from all directories. */
	readonly scope: "current" | "directory";
	readonly cwd?: string;
	readonly input: Input;
	selectedIndex: number;
	filtered: SessionInfo[];
}

interface DirectoryLevel {
	readonly kind: "directories";
	readonly input: Input;
	selectedIndex: number;
	filtered: DirectoryEntry[];
}

interface DirectoryEntry {
	readonly cwd: string;
	readonly sessions: SessionInfo[];
	readonly latest: Date;
}

type SelectorState =
	| { kind: "browsing" }
	| { kind: "loading-scope" }
	| { kind: "starring"; token: number }
	| { kind: "checking"; session: SessionInfo; token: number }
	| { kind: "confirming"; session: SessionInfo; token: number; identity: ResumeSessionIdentity }
	| { kind: "warning"; session: SessionInfo; token: number }
	/** Continue here is closing the holder: input is frozen and it cannot be cancelled. */
	| { kind: "handing-over"; session: SessionInfo; token: number }
	| { kind: "settled" };

class SessionList implements Component {
	readonly #heldMarkers = new Map<string, string>();
	#inputFrozen = false;
	/** At most 64 entries of 65,536 code units: 4 Mi code units plus bounded field snapshots. */
	#sessionSearchTextCache = new Map<SessionInfo, { fields: string[]; text: string }>();
	readonly #levels: PickerLevel[];
	#currentPaths?: Set<string>;
	#allSessionsLoaded = false;
	onSelect?: (session: SessionInfo) => void;
	onCancel?: () => void;
	onExit: () => void = () => {};
	onDeleteRequest?: (session: SessionInfo) => void;
	onToggleStarRequest?: (session: SessionInfo) => void;
	/** Requests the global inventory when the initial current-directory level is popped. */
	onRequestAllSessions?: () => void;

	constructor(private readonly allSessions: SessionInfo[]) {
		const initial = this.#createSessionLevel("current");
		this.#levels = [initial];
		this.#refreshLevel(initial);
	}

	#createSessionLevel(scope: "current" | "directory", cwd?: string): SessionLevel {
		const level: SessionLevel = {
			kind: "sessions",
			scope,
			...(cwd === undefined ? {} : { cwd }),
			input: new Input(),
			selectedIndex: 0,
			filtered: [],
		};
		level.input.onSubmit = () => this.#submitLevel(level);
		return level;
	}

	#createDirectoryLevel(): DirectoryLevel {
		const level: DirectoryLevel = { kind: "directories", input: new Input(), selectedIndex: 0, filtered: [] };
		level.input.onSubmit = () => this.#submitLevel(level);
		return level;
	}

	#currentLevel(): PickerLevel {
		return this.#levels[this.#levels.length - 1]!;
	}

	/** Merge the lazily loaded global inventory and open the all-directories root level. */
	openAllDirectories(additional: SessionInfo[]): void {
		if (!this.#allSessionsLoaded) {
			this.#currentPaths = new Set(this.allSessions.map(session => session.path));
			for (const session of additional) {
				if (!this.#currentPaths.has(session.path)) this.allSessions.push(session);
			}
			this.allSessions.sort((a, b) => b.modified.getTime() - a.modified.getTime());
			this.#allSessionsLoaded = true;
		}
		const level = this.#createDirectoryLevel();
		this.#levels.splice(0, this.#levels.length, level);
		this.#refreshLevel(level);
	}

	setInputFrozen(frozen: boolean): void {
		this.#inputFrozen = frozen;
	}

	/** Mark (or unmark, with `undefined`) a session another process holds, by id: `in terminal`. */
	setHeldMarker(sessionId: string, marker: string | undefined): void {
		if (marker === undefined) this.#heldMarkers.delete(sessionId);
		else this.#heldMarkers.set(sessionId, marker);
	}

	/** Never retain a second unbounded copy of persisted metadata. */
	#buildSessionSearchText(session: SessionInfo): string {
		const cached = this.#sessionSearchTextCache.get(session);
		const fields = [
			session.id,
			session.title ?? "",
			session.cwd ?? "",
			session.firstMessage ?? "",
			session.recap?.text ?? "",
			session.allMessagesText,
			session.path,
		];
		if (cached && fields.every((field, index) => field === cached.fields[index])) return cached.text;
		const searchText = fields.filter(Boolean).join(" ");
		// Keep searching the full inventory when the retention budget is exhausted.
		if (searchText.length <= 65_536 && (cached || this.#sessionSearchTextCache.size < 64)) {
			this.#sessionSearchTextCache.set(session, { fields, text: searchText });
		} else this.#sessionSearchTextCache.delete(session);
		return searchText;
	}

	#sessionCandidates(level: SessionLevel): SessionInfo[] {
		if (level.scope === "current") {
			const current = this.#currentPaths;
			return current ? this.allSessions.filter(session => current.has(session.path)) : this.allSessions;
		}
		return this.allSessions.filter(session => (session.cwd ?? "") === level.cwd);
	}

	#directoryEntries(): DirectoryEntry[] {
		const groups = new Map<string, { cwd: string; sessions: SessionInfo[]; latest: number }>();
		for (const session of this.allSessions) {
			const cwd = session.cwd ?? "";
			let group = groups.get(cwd);
			if (!group) {
				group = { cwd, sessions: [], latest: Number.NEGATIVE_INFINITY };
				groups.set(cwd, group);
			}
			group.sessions.push(session);
			const modified = session.modified.getTime();
			if (modified > group.latest) group.latest = modified;
		}
		return [...groups.values()]
			.sort((a, b) => b.latest - a.latest || a.cwd.localeCompare(b.cwd))
			.map(group => ({
				cwd: group.cwd,
				sessions: group.sessions,
				latest: new Date(group.latest),
			}));
	}

	#clampSelectedIndex(level: PickerLevel): void {
		level.selectedIndex =
			level.filtered.length === 0 ? 0 : Math.max(0, Math.min(level.selectedIndex, level.filtered.length - 1));
	}

	#refreshLevel(level: PickerLevel): void {
		if (level.kind === "directories") {
			const tokens = level.input.getValue().trim().split(/\s+/).filter(Boolean);
			const entries = this.#directoryEntries();
			level.filtered = tokens.length
				? entries.filter(entry => tokens.every(token => fuzzyMatches(token, entry.cwd)))
				: entries;
			this.#clampSelectedIndex(level);
			return;
		}
		const query = level.input.getValue();
		const tokens = query.trim().split(/\s+/).filter(Boolean);
		const scoped = this.#sessionCandidates(level);
		const candidates = tokens.length
			? scoped.filter(session => {
					const text = this.#buildSessionSearchText(session);
					return tokens.every(token => fuzzyMatches(token, text));
				})
			: scoped;
		// Broad queries retain every match in stable priority order, without alignment scoring.
		level.filtered = prioritizeStarredSessions(
			candidates.length > 1000
				? candidates
				: fuzzyFilter(candidates, query, session => this.#buildSessionSearchText(session)),
		);
		this.#clampSelectedIndex(level);
	}

	#refreshAllLevels(): void {
		for (const level of this.#levels) this.#refreshLevel(level);
	}

	removeSession(sessionPath: string): void {
		const index = this.allSessions.findIndex(session => session.path === sessionPath);
		if (index === -1) return;
		const removed = this.allSessions[index];
		this.allSessions.splice(index, 1);
		this.#sessionSearchTextCache.delete(removed);
		this.#refreshAllLevels();
	}

	setSessionStarred(sessionPath: string, starred: boolean): void {
		const session = this.allSessions.find(session => session.path === sessionPath);
		if (!session) return;
		session.starred = starred;
		this.#refreshAllLevels();
		const level = this.#currentLevel();
		if (level.kind === "sessions")
			level.selectedIndex = Math.max(
				0,
				level.filtered.findIndex(candidate => candidate.path === sessionPath),
			);
	}

	invalidate(): void {}

	#scopeLabel(level: PickerLevel): string | undefined {
		if (level.kind === "directories") return "All directories";
		if (level.scope === "directory") return `Directory: ${directoryLabel(level.cwd ?? "")}`;
		if (this.#allSessionsLoaded || this.onRequestAllSessions) return "Current directory";
		return undefined;
	}

	render(width: number): string[] {
		const level = this.#currentLevel();
		const lines = [...level.input.render(width), ""];
		const scope = this.#scopeLabel(level);
		if (scope) lines.push(theme.fg("muted", truncateToWidth(`  ${scope}`, width)));
		return level.kind === "directories"
			? this.#renderDirectories(level, lines, width)
			: this.#renderSessions(level, lines, width);
	}

	#renderDirectories(level: DirectoryLevel, lines: string[], width: number): string[] {
		if (level.filtered.length === 0) {
			lines.push(truncateToWidth(theme.fg("muted", "  No directories found"), width));
			return lines;
		}
		const maxVisible = 5;
		const start = Math.max(
			0,
			Math.min(level.selectedIndex - Math.floor(maxVisible / 2), level.filtered.length - maxVisible),
		);
		const end = Math.min(start + maxVisible, level.filtered.length);
		for (let index = start; index < end; index++) {
			const entry = level.filtered[index];
			const selected = index === level.selectedIndex;
			const cursor = `${theme.nav.cursor} `;
			const cursorWidth = visibleWidth(cursor);
			const prefix = selected ? theme.fg("accent", cursor) : padding(cursorWidth);
			const label = truncateToWidth(directoryLabel(entry.cwd), width - cursorWidth);
			lines.push(prefix + (selected ? theme.bold(label) : label));
			const count = entry.sessions.length;
			lines.push(
				theme.fg(
					"dim",
					truncateToWidth(
						`  ${count} session${count === 1 ? "" : "s"} ${theme.sep.dot} ${formatRelativeDate(entry.latest)}`,
						width,
					),
				),
			);
			lines.push("");
		}
		if (start > 0 || end < level.filtered.length)
			lines.push(theme.fg("muted", `  (${level.selectedIndex + 1}/${level.filtered.length})`));
		lines.push("", theme.fg("muted", truncateToWidth("  [Enter or → to open a directory, Esc to cancel]", width)));
		return lines;
	}

	#renderSessions(level: SessionLevel, lines: string[], width: number): string[] {
		if (level.filtered.length === 0) {
			const empty = level.scope === "current" ? "  No sessions in current folder" : "  No sessions found";
			lines.push(truncateToWidth(theme.fg("muted", empty), width));
			return lines;
		}
		const maxVisible = 5;
		const start = Math.max(
			0,
			Math.min(level.selectedIndex - Math.floor(maxVisible / 2), level.filtered.length - maxVisible),
		);
		const end = Math.min(start + maxVisible, level.filtered.length);
		for (let index = start; index < end; index++) {
			const session = level.filtered[index];
			const selected = index === level.selectedIndex;
			const cursor = `${theme.nav.cursor} `;
			const cursorWidth = visibleWidth(cursor);
			const prefix = selected ? theme.fg("accent", cursor) : padding(cursorWidth);
			const message = sessionRowText(session.firstMessage).trim();
			const star = session.starred ? theme.fg("warning", `${theme.icon.star} `) : "";
			const heldMarker = this.#heldMarkers.get(session.id);
			const held = heldMarker ? theme.fg("warning", `  ${theme.format.bullet} ${heldMarker}`) : "";
			const title = truncateToWidth(
				sessionRowText(session.title ?? message),
				width - cursorWidth - visibleWidth(star) - visibleWidth(held),
			);
			const row = prefix + star + (selected ? theme.bold(title) : title);
			lines.push(held ? truncateToWidth(row + held, width) : row);
			if (session.recap) {
				// A model-written recap replaces the first-message description and is labelled as such,
				// so it is never mistaken for the user's own words.
				const recapText = replaceTabs(sanitizeDisplayLine(session.recap.text)).trim();
				lines.push(
					truncateToWidth(`  ${theme.fg("muted", SESSION_RECAP_LABEL)} ${theme.fg("dim", recapText)}`, width),
				);
			} else if (session.title) {
				lines.push(`  ${theme.fg("dim", truncateToWidth(message, width - cursorWidth))}`);
			}
			lines.push(
				theme.fg(
					"dim",
					truncateToWidth(
						`  ${formatRelativeDate(session.modified)} ${theme.sep.dot} ${formatBytes(session.size)}`,
						width,
					),
				),
			);
			lines.push("");
		}
		if (start > 0 || end < level.filtered.length)
			lines.push(theme.fg("muted", `  (${level.selectedIndex + 1}/${level.filtered.length})`));
		if (this.onToggleStarRequest)
			lines.push(theme.fg("muted", truncateToWidth("  [Ctrl+S to star/unstar selected session]", width)));
		const canPop = level.scope === "directory" || this.#allSessionsLoaded || this.onRequestAllSessions !== undefined;
		const footer = canPop
			? "  [Del to delete selected transcript/artifacts, Enter to select, ← all directories, Esc to cancel]"
			: "  [Del to delete selected transcript/artifacts, Enter to select, Esc to cancel]";
		lines.push("", theme.fg("muted", truncateToWidth(footer, width)));
		return lines;
	}

	#navigateUp(): boolean {
		const level = this.#currentLevel();
		if (level.kind === "directories") return true;
		if (level.scope === "directory") {
			if (this.#levels.length > 1) {
				this.#levels.pop();
				this.#refreshLevel(this.#currentLevel());
			}
			return true;
		}
		if (this.#allSessionsLoaded) {
			const directoryLevel = this.#createDirectoryLevel();
			this.#levels.splice(0, this.#levels.length, directoryLevel);
			this.#refreshLevel(directoryLevel);
			return true;
		}
		// Explicit session directories stay confined: without a loader there is no upward pop.
		this.onRequestAllSessions?.();
		return true;
	}

	#pushSelectedDirectory(level: DirectoryLevel): boolean {
		const entry = level.filtered[level.selectedIndex];
		if (!entry) return false;
		const pushed = this.#createSessionLevel("directory", entry.cwd);
		this.#levels.push(pushed);
		this.#refreshLevel(pushed);
		return true;
	}

	#submitLevel(level: PickerLevel): void {
		if (level.kind === "directories") {
			this.#pushSelectedDirectory(level);
			return;
		}
		const selected = level.filtered[level.selectedIndex];
		if (selected) this.onSelect?.(selected);
	}

	handleInput(keyData: string): void {
		if (matchesAppInterrupt(keyData)) {
			this.onCancel?.();
			return;
		}
		if (matchesKey(keyData, "ctrl+c")) {
			this.onExit();
			return;
		}
		if (this.#inputFrozen) return;
		const level = this.#currentLevel();
		const move = (delta: number): void => {
			if (level.filtered.length === 0) return;
			level.selectedIndex = Math.max(0, Math.min(level.selectedIndex + delta, level.filtered.length - 1));
		};
		const queryEmpty = level.input.getValue().length === 0;
		if (matchesKey(keyData, "left")) {
			if (queryEmpty && this.#navigateUp()) return;
			level.input.handleInput(keyData);
			return;
		}
		if (matchesKey(keyData, "right")) {
			if (level.kind === "directories" && queryEmpty && this.#pushSelectedDirectory(level)) return;
			level.input.handleInput(keyData);
			return;
		}
		if (matchesKey(keyData, "tab")) return;
		if (matchesKey(keyData, "ctrl+s")) {
			if (level.kind !== "sessions") return;
			const selected = level.filtered[level.selectedIndex];
			if (selected) this.onToggleStarRequest?.(selected);
		} else if (matchesKey(keyData, "delete")) {
			if (level.kind !== "sessions") return;
			const selected = level.filtered[level.selectedIndex];
			if (selected) this.onDeleteRequest?.(selected);
		} else if (matchesKey(keyData, "up")) move(-1);
		else if (matchesKey(keyData, "down")) move(1);
		else if (matchesKey(keyData, "pageUp")) move(-5);
		else if (matchesKey(keyData, "pageDown")) move(5);
		else if (matchesKey(keyData, "enter") || matchesKey(keyData, "return") || keyData === "\n") {
			this.#submitLevel(level);
		} else {
			level.input.handleInput(keyData);
			this.#refreshLevel(level);
		}
	}
}

/** A one-shot resume consent selector with host-owned deletion and star persistence. */
export class SessionSelectorComponent extends Container {
	#sessionList: SessionList;
	#confirmationDialog: HookSelectorComponent | null = null;
	#messageContainer = new Container();
	#onRequestRender?: () => void;
	#state: SelectorState = { kind: "browsing" };
	#nextToken = 0;
	#heldCheck: HeldSessionCheck | undefined;
	/** Stops the held check in flight, and its wait for a session host, when the picker moves on. */
	#heldCheckAbort: AbortController | undefined;

	constructor(
		sessions: SessionInfo[],
		private readonly onSelect: (sessionPath: string) => void | Promise<void>,
		private readonly onCancel: () => void,
		private readonly onExit: () => void,
		private readonly onDelete?: (session: SessionInfo) => Promise<boolean>,
		private readonly inspector?: SessionInspector,
		private readonly onSelection?: (selection: SessionSelectionResult) => void,
		private readonly onSetStarred?: (session: SessionInfo, starred: boolean) => Promise<void>,
	) {
		super();
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.bold("Resume Session"), 1, 0));
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));
		this.addChild(this.#messageContainer);
		this.#sessionList = new SessionList([...sessions]);
		this.#sessionList.onSelect = session => {
			if (this.inspector) void this.#inspect(session);
			else this.#dispatchSelect(session.path);
		};
		this.#sessionList.onCancel = () => this.#cancel();
		this.#sessionList.onExit = () => this.#exit();
		this.#sessionList.onDeleteRequest = session => this.#showDeleteConfirmation(session);
		if (this.onSetStarred) this.#sessionList.onToggleStarRequest = session => void this.#toggleStar(session);
		this.addChild(this.#sessionList);
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder());
	}

	setOnRequestRender(callback: () => void): void {
		this.#onRequestRender = callback;
	}

	setAllSessionsLoader(load: () => Promise<SessionInfo[]>): void {
		this.#sessionList.onRequestAllSessions = () => void this.#loadAllSessions(load);
	}

	async #loadAllSessions(load: () => Promise<SessionInfo[]>): Promise<void> {
		this.#state = { kind: "loading-scope" };
		this.#sessionList.setInputFrozen(true);
		this.#clearError();
		this.#messageContainer.addChild(new Text(theme.fg("muted", "Loading all directories…"), 1, 0));
		this.#requestRender();
		try {
			const sessions = await load();
			if (this.#state.kind !== "loading-scope") return;
			this.#clearError();
			this.#sessionList.openAllDirectories(sessions);
		} catch (error) {
			if (this.#state.kind === "loading-scope") this.#showError(sanitizeDisplayLine(String(error)));
		} finally {
			if (this.#state.kind === "loading-scope") {
				this.#state = { kind: "browsing" };
				this.#sessionList.setInputFrozen(false);
				this.#requestRender();
			}
		}
	}

	/**
	 * Under enforce (design §1 row 2): mark the rows other processes hold, and, with `check`, show the
	 * held-session warning when one is chosen instead of resuming it. Cancel returns to the list.
	 */
	setHeldSessions(held: ReadonlyMap<string, SessionHeldError>, check?: HeldSessionCheck): void {
		for (const [sessionId, error] of held)
			this.#sessionList.setHeldMarker(sessionId, sessionOwnerHolderMarker(error.holder));
		this.#heldCheck = check;
	}
	#clearError(): void {
		this.#messageContainer.clear();
	}
	#showError(message: string): void {
		this.#messageContainer.clear();
		this.#messageContainer.addChild(
			new Text(theme.fg("error", `Error: ${replaceTabs(message).slice(0, 200)}`), 1, 0),
		);
		this.#messageContainer.addChild(new Spacer(1));
	}
	#requestRender(): void {
		this.#onRequestRender?.();
	}

	/**
	 * Observe async `onSelect` handlers. Callers (e.g. resume) may return a
	 * Promise; leaving it unobserved turns preparation/switch failures into
	 * process-killing unhandled rejections. Inline recovery keeps the picker
	 * usable when the host has not already closed it.
	 */
	#dispatchSelect(sessionPath: string): void {
		void Promise.resolve(this.onSelect(sessionPath)).catch((error: unknown) => {
			if (this.#state.kind === "settled") {
				// Host already closed the picker (interactive resume path). Surface the
				// message only if we still have a render surface; controller catch is
				// the primary recovery path after `done()`.
				this.#showError(error instanceof Error ? error.message : String(error));
				this.#requestRender();
				return;
			}
			this.#state = { kind: "browsing" };
			this.#sessionList.setInputFrozen(false);
			this.#showError(error instanceof Error ? error.message : String(error));
			this.#requestRender();
		});
	}

	#settle(selection: SessionSelectionResult): void {
		if (this.#state.kind === "settled") return;
		this.#state = { kind: "settled" };
		this.#sessionList.setInputFrozen(true);
		const dialog = this.#confirmationDialog;
		this.#confirmationDialog = null;
		if (dialog) this.removeChild(dialog);
		if (this.onSelection) this.onSelection(selection);
		else if (selection.kind === "selected") this.#dispatchSelect(selection.path);
		else this.onCancel();
	}
	#cancel(): void {
		if (this.#state.kind === "settled" || this.#state.kind === "handing-over") return;
		if (this.#state.kind === "checking") this.#nextToken++;
		this.#heldCheckAbort?.abort();
		this.#settle({ kind: "cancelled" });
	}
	#exit(): void {
		// A handover cannot be interrupted (it is bounded); Ctrl+C is ignored until it settles.
		if (this.#state.kind === "handing-over") return;
		if (this.#state.kind !== "settled") this.#nextToken++;
		this.#heldCheckAbort?.abort();
		this.#state = { kind: "settled" };
		this.#sessionList.setInputFrozen(true);
		this.onExit();
	}
	async #toggleStar(session: SessionInfo): Promise<void> {
		if (!this.onSetStarred || this.#state.kind !== "browsing" || this.#confirmationDialog) return;
		const token = ++this.#nextToken;
		const starred = !session.starred;
		this.#state = { kind: "starring", token };
		this.#sessionList.setInputFrozen(true);
		this.#clearError();
		this.#requestRender();
		try {
			await this.onSetStarred(session, starred);
			if (this.#state.kind !== "starring" || this.#state.token !== token) return;
			this.#sessionList.setSessionStarred(session.path, starred);
		} catch (error) {
			if (this.#state.kind !== "starring" || this.#state.token !== token) return;
			this.#showError(error instanceof Error ? error.message : String(error));
		} finally {
			if (this.#state.kind === "starring" && this.#state.token === token) {
				this.#state = { kind: "browsing" };
				this.#sessionList.setInputFrozen(false);
				this.#requestRender();
			}
		}
	}
	async #inspect(session: SessionInfo): Promise<void> {
		const inspector = this.inspector;
		if (!inspector || this.#state.kind !== "browsing") return;
		const token = ++this.#nextToken;
		this.#state = { kind: "checking", session, token };
		this.#sessionList.setInputFrozen(true);
		this.#clearError();
		this.#requestRender();
		const abort = new AbortController();
		this.#heldCheckAbort = abort;
		const current = () => this.#state.kind === "checking" && this.#state.token === token;
		try {
			// Checked again when chosen: the list's markers are only as fresh as the listing.
			const held = this.#heldCheck
				? await this.#heldCheck(session, {
						signal: abort.signal,
						onWaiting: () => {
							if (!current()) return;
							this.#messageContainer.clear();
							this.#messageContainer.addChild(new Text(theme.fg("muted", SESSION_HOST_WAITING_MESSAGE), 1, 0));
							this.#requestRender();
						},
					})
				: undefined;
			if (!current()) return;
			this.#clearError();
			if (this.#heldCheck)
				this.#sessionList.setHeldMarker(session.id, held && sessionOwnerHolderMarker(held.error.holder));
			if (held) {
				this.#showHeldWarning(session, token, held);
				return;
			}
		} catch (error) {
			this.#failCheck(token, error);
			return;
		} finally {
			if (this.#heldCheckAbort === abort) this.#heldCheckAbort = undefined;
		}
		await this.#inspectChosen(session, token, inspector);
	}
	/** The inspection and resume confirmation of a chosen session nobody else holds. */
	async #inspectChosen(session: SessionInfo, token: number, inspector: SessionInspector): Promise<void> {
		try {
			const inspection = await inspector(session.path);
			if (this.#state.kind !== "checking" || this.#state.token !== token) return;
			if (inspection.kind === "error") {
				this.#state = { kind: "browsing" };
				this.#sessionList.setInputFrozen(false);
				this.#showError(`Unable to inspect session (${inspection.reason}).`);
				this.#requestRender();
				return;
			}
			if (inspection.kind === "terminal") {
				this.#settle({ kind: "selected", path: session.path, identity: inspection.identity, action: "open-idle" });
				return;
			}
			this.#showResumeConfirmation(session, token, inspection.identity);
		} catch (error) {
			this.#failCheck(token, error);
		}
	}
	#failCheck(token: number, error: unknown): void {
		if (this.#state.kind !== "checking" || this.#state.token !== token) return;
		this.#state = { kind: "browsing" };
		this.#sessionList.setInputFrozen(false);
		this.#showError(error instanceof Error ? error.message : String(error));
		this.#requestRender();
	}
	/**
	 * Continue here: the read-only inspection and the resume confirmation come first, so nothing is
	 * closed before the user's final yes; then the handover, which cannot be cancelled.
	 */
	async #continueHere(session: SessionInfo, token: number, held: HeldSession): Promise<void> {
		const inspector = this.inspector;
		if (!held.handOver || !inspector) return;
		this.#state = { kind: "checking", session, token };
		this.#requestRender();
		let inspection: ResumeTailInspection;
		try {
			inspection = await inspector(session.path);
		} catch (error) {
			this.#failCheck(token, error);
			return;
		}
		if (this.#state.kind !== "checking" || this.#state.token !== token) return;
		if (inspection.kind === "error") {
			this.#failCheck(token, `Unable to inspect session (${inspection.reason}).`);
			return;
		}
		if (inspection.kind === "terminal") {
			await this.#handOverAndSettle(session, token, held, inspector, "open-idle");
			return;
		}
		this.#showResumeConfirmation(session, token, inspection.identity, () =>
			this.#handOverAndSettle(session, token, held, inspector, "continue-tail"),
		);
	}
	async #handOverAndSettle(
		session: SessionInfo,
		token: number,
		held: HeldSession,
		inspector: SessionInspector,
		action: SelectedSession["action"],
	): Promise<void> {
		if (!held.handOver) return;
		const dialog = this.#confirmationDialog;
		if (dialog) this.removeChild(dialog);
		this.#confirmationDialog = null;
		this.#state = { kind: "handing-over", session, token };
		this.#sessionList.setInputFrozen(true);
		this.#messageContainer.clear();
		this.#messageContainer.addChild(new Text(theme.fg("muted", "Handing the session over…"), 1, 0));
		this.#requestRender();
		// Still this handover: nothing settled the picker meanwhile.
		const current = () => this.#state.kind === "handing-over" && this.#state.token === token;
		let claim: SessionOwnerClaim | undefined;
		try {
			const outcome = await held.handOver();
			if (outcome.kind === "closed") claim = outcome.claim;
			if (!current()) {
				claim?.release();
				return;
			}
			if (outcome.kind === "refused") {
				this.#clearError();
				this.#showHeldWarning(session, token, held, outcome.message);
				return;
			}
			this.#sessionList.setHeldMarker(session.id, undefined);
			// Read the tail again under the claim: the host may have finished a turn since the first read.
			const inspection = await inspector(session.path);
			if (!current()) {
				claim?.release();
				return;
			}
			if (inspection.kind === "error") throw new Error(`Unable to inspect session (${inspection.reason}).`);
			const settled = { kind: "selected", path: session.path, identity: inspection.identity } as const;
			this.#settle({
				...settled,
				action: inspection.kind === "terminal" ? "open-idle" : action,
				...(claim ? { admission: claim } : {}),
			});
		} catch (error) {
			// Never back to the list while holding the session, and never on a picker that closed.
			claim?.release();
			if (!current()) return;
			this.#state = { kind: "checking", session, token };
			this.#failCheck(token, error);
		}
	}
	#showResumeConfirmation(
		session: SessionInfo,
		token: number,
		identity: ResumeSessionIdentity,
		onYes?: () => Promise<void>,
	): void {
		this.#state = { kind: "confirming", session, token, identity };
		const dialog = new HookSelectorComponent(
			"Resume this session?",
			["Yes", "No"],
			option => {
				if (this.#confirmationDialog !== dialog || this.#state.kind !== "confirming") return;
				if (option === "Yes" && onYes) void onYes();
				else if (option === "Yes")
					this.#settle({ kind: "selected", path: session.path, identity, action: "continue-tail" });
				else this.#settle({ kind: "cancelled" });
			},
			() => this.#settle({ kind: "cancelled" }),
			{ acceleratorMap: { y: "Yes", n: "No" } },
		);
		this.#confirmationDialog = dialog;
		this.addChild(dialog);
		this.#requestRender();
	}
	#showHeldWarning(session: SessionInfo, token: number, held: HeldSession, note?: string): void {
		this.#state = { kind: "warning", session, token };
		const { error } = held;
		const dialog = createHeldSessionWarning(
			error,
			choice => {
				if (this.#confirmationDialog !== dialog || this.#state.kind !== "warning") return;
				switch (choice) {
					case "fork":
						this.#settle({ kind: "fork", path: session.path, error });
						return;
					case "continue":
						this.removeChild(dialog);
						this.#confirmationDialog = null;
						void this.#continueHere(session, token, held);
						return;
					case "cancel":
						this.removeChild(dialog);
						this.#confirmationDialog = null;
						this.#state = { kind: "browsing" };
						this.#sessionList.setInputFrozen(false);
						this.#requestRender();
						return;
					default: {
						const unknown: never = choice;
						throw new Error(`Unknown held-session choice: ${String(unknown)}`);
					}
				}
			},
			{ continueHere: held.handOver !== undefined, note },
		);
		this.#confirmationDialog = dialog;
		this.addChild(dialog);
		this.#requestRender();
	}
	#showDeleteConfirmation(session: SessionInfo): void {
		if (this.#state.kind !== "browsing" || this.#confirmationDialog) return;
		const fromTitle = session.title ? sessionRowText(session.title) : "";
		const displayName = fromTitle || sessionRowText(session.firstMessage).slice(0, 40) || session.id;
		let deleting = false;
		const dialog = new HookSelectorComponent(
			`Delete selected session transcript and artifacts?\n${displayName}\nThis cannot be undone. Other sessions and topic/history metadata are not deleted.`,
			["Yes", "No"],
			async option => {
				if (this.#confirmationDialog !== dialog || deleting) return;
				if (option === "Yes" && this.onDelete) {
					deleting = true;
					this.#clearError();
					try {
						if (await this.onDelete(session)) this.#sessionList.removeSession(session.path);
					} catch (error) {
						this.#showError(error instanceof Error ? error.message : String(error));
					}
				}
				this.removeChild(dialog);
				this.#confirmationDialog = null;
				this.#requestRender();
			},
			() => {
				if (this.#confirmationDialog !== dialog || deleting) return;
				this.removeChild(dialog);
				this.#confirmationDialog = null;
				this.#requestRender();
			},
		);
		this.#confirmationDialog = dialog;
		this.addChild(dialog);
	}
	handleInput(keyData: string): void {
		if (this.#confirmationDialog) this.#confirmationDialog.handleInput(keyData);
		else this.#sessionList.handleInput(keyData);
	}
	getSessionList(): SessionList {
		return this.#sessionList;
	}
}
