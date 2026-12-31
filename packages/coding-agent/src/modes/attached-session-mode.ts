import { type Component, type KeyId, matchesKey, ProcessTerminal, type Terminal, TUI } from "@gajae-code/tui";
import { sanitizeDisplayLine } from "@gajae-code/utils";
import { type AttachedSession, AttachedSessionError, describeAttachedError } from "../sdk/attached-session";
import { AttachPendingComponent } from "./attach-pending";
import { SessionHub } from "./components/session-hub";
import { SessionObserverOverlayComponent } from "./components/session-observer-overlay";
import { IrcObservationLedger } from "./irc-observation-ledger";
import { SessionObserverRegistry } from "./session-observer-registry";
import { theme } from "./theme/theme";

const ATTACH_HUB_TABS = ["Sessions"] as const;
const ATTACH_OBSERVE_KEYS: KeyId[] = ["ctrl+s"];

function clean(text: string): string {
	return sanitizeDisplayLine(text).replace(/\t/g, " ");
}

function connectionLabel(state: AttachedSession["connectionState"]): string {
	switch (state) {
		case "attached":
			return "connected";
		case "connecting":
			return "connecting…";
		case "reconnecting":
			return "reconnecting…";
		case "unavailable":
			return "unavailable";
		case "reopen_required":
			return "reopen required";
		case "closed":
			return "closed";
	}
}

export class AttachTerminalComponent implements Component {
	#attached: AttachedSession;
	#registry = new SessionObserverRegistry();
	#ledger = new IrcObservationLedger();
	#hub: SessionHub;
	#pending?: AttachPendingComponent;
	#closeArmed = false;
	#closed = false;
	#lastGeneration: number;
	#onDone: () => void;
	#requestRender: () => void;
	#unsubscribe: () => void;

	constructor(attached: AttachedSession, onDone: () => void, requestRender: () => void) {
		this.#attached = attached;
		this.#onDone = onDone;
		this.#requestRender = requestRender;
		this.#lastGeneration = attached.generation;
		const selector = new SessionObserverOverlayComponent(this.#registry, () => this.#detach(), [], {
			startOnRoster: false,
			hosted: () => [this.#attached.target],
			service: attached,
			requestRender: () => this.#requestRender(),
			controlGate: () => ({
				allowed: this.#attached.controlMode,
				reason: "Read-only attach · press c to enable controls.",
			}),
			backLabel: "detach",
			attachHint: false,
		});
		this.#hub = new SessionHub(
			selector,
			this.#ledger,
			undefined,
			ATTACH_OBSERVE_KEYS,
			{
				close: () => this.#detach(),
				requestRender: () => this.#requestRender(),
			},
			"Sessions",
			undefined,
			{
				parentLabel: "host",
				tabs: ATTACH_HUB_TABS,
				title: `Attach · ${clean(attached.label)}`,
				banner: () => this.#bannerLines(),
				compactBanner: width => this.#compactStatus(width),
			},
		);
		this.#unsubscribe = attached.onChange(() => {
			const generation = attached.generation;
			if (generation !== this.#lastGeneration) {
				this.#lastGeneration = generation;
				this.#hub.sessions.showNotice("Session host generation changed; live view refreshed.");
			}
			this.#hub.sessions.refreshFromRegistry();
			this.#requestRender();
		});
	}

	get hub(): SessionHub {
		return this.#hub;
	}
	get pending(): AttachPendingComponent | undefined {
		return this.#pending;
	}
	get closeArmed(): boolean {
		return this.#closeArmed;
	}

	dispose(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#unsubscribe();
		this.#pending?.dispose();
		this.#pending = undefined;
		this.#hub.dispose();
	}

	#detach(): void {
		if (this.#closed) return;
		this.#onDone();
	}

	#showNotice(text: string): void {
		if (this.#pending) this.#pending.setNotice(text);
		else this.#hub.sessions.showNotice(text);
		this.#requestRender();
	}

	#compactStatus(width: number): string {
		const state = this.#attached.connectionState;
		const mode = this.#attached.controlMode ? "CONTROL" : "READ-ONLY";
		const pending = this.#attached.pendingCount;
		const stateText = `[${connectionLabel(state)}]`;
		const stateColor =
			state === "attached" ? "success" : state === "reconnecting" || state === "connecting" ? "warning" : "error";
		const modeColor = this.#attached.controlMode ? "success" : "warning";
		const available = Math.max(1, width);
		const full = `${stateText} ${mode} · p:pending(${pending}) x:cancel X:close c:toggle`;
		const standard = `${stateText} ${mode} · p:pending(${pending}) x:cancel X:close`;
		if (full.length <= available) {
			return `${theme.fg(stateColor, stateText)} ${theme.fg(modeColor, mode)} · p:pending(${pending}) x:cancel X:close c:toggle`;
		}
		if (standard.length <= available) {
			return `${theme.fg(stateColor, stateText)} ${theme.fg(modeColor, mode)} · p:pending(${pending}) x:cancel X:close`;
		}
		return `${theme.fg(stateColor, stateText)} ${theme.fg(modeColor, mode)} p:${pending} x:cancel X:close`;
	}

	#bannerLines(): string[] {
		const state = this.#attached.connectionState;
		const mode = this.#attached.controlMode ? "CONTROL" : "READ-ONLY";
		const pending = this.#attached.pendingCount;
		const stateColor =
			state === "attached" ? "success" : state === "reconnecting" || state === "connecting" ? "warning" : "error";
		const lines = [
			theme.fg("accent", `Target: ${clean(this.#attached.label)}`),
			theme.fg("muted", `Session: ${clean(this.#attached.sessionId)} · parent-owned`),
			`${theme.fg(stateColor, `Connection: [${connectionLabel(state)}]`)} · ${theme.fg("muted", `p:pending(${pending})`)}`,
			theme.fg(this.#attached.controlMode ? "success" : "warning", `Mode: ${mode} · c:toggle  x:cancel  X:close`),
		];
		if (state === "connecting") {
			lines.push(
				theme.fg("warning", "Session host not ready; retrying until it becomes available. Esc/Ctrl+C detaches."),
			);
		}
		if (state === "reconnecting") {
			lines.push(
				theme.fg(
					"warning",
					"Session connection interrupted; retrying and refreshing the snapshot. Esc/Ctrl+C detaches.",
				),
			);
		}
		if (state === "reopen_required") {
			lines.push(
				theme.fg("error", "Session host changed or its hosted relation is gone; detach and run a new attach."),
			);
		}
		if (this.#attached.historyGap) {
			lines.push(theme.fg("warning", "History gap: earlier transcript or live events unavailable."));
		}
		return lines;
	}

	handleInput(data: string): void {
		if (this.#closed) return;
		if (matchesKey(data, "ctrl+c")) {
			this.#detach();
			return;
		}
		if (this.#closeArmed) {
			if (data === "y" || data === "Y" || matchesKey(data, "enter")) {
				this.#closeArmed = false;
				void this.#performClose();
			} else if (data === "n" || data === "N" || matchesKey(data, "escape")) {
				this.#closeArmed = false;
				this.#showNotice("Close cancelled. Session remains running.");
			}
			return;
		}
		if (this.#pending) {
			if (!this.#pending.acceptsTextInput) {
				if (data === "c" && !matchesKey(data, "ctrl+c")) {
					this.#attached.setControlMode(!this.#attached.controlMode);
					this.#pending.setNotice(
						this.#attached.controlMode ? "Control mode enabled." : "Read-only attach · controls disabled.",
					);
					this.#requestRender();
					return;
				}
				if (data === "p") {
					this.#closePending();
					return;
				}
			}
			this.#pending.handleInput(data);
			return;
		}
		if (this.#hub.sessions.composing) {
			this.#hub.handleInput(data);
			return;
		}
		if (data === "c") {
			this.#attached.setControlMode(!this.#attached.controlMode);
			this.#showNotice(
				this.#attached.controlMode
					? "Control mode enabled · press i to compose."
					: "Read-only attach · controls disabled; draft retained.",
			);
			return;
		}
		if (data === "p") {
			this.#openPending();
			return;
		}
		if (data === "x") {
			void this.#cancelTurn();
			return;
		}
		if (data === "X") {
			if (!this.#attached.controlMode) {
				this.#showNotice("Closing a session requires control mode · press c to enable controls.");
				return;
			}
			if (this.#attached.connectionState === "closed") {
				this.#showNotice("Session is already closed.");
				return;
			}
			this.#closeArmed = true;
			this.#showNotice(
				`Close session ${this.#attached.sessionId}? This stops the child session. Press y to confirm · n/Esc cancel.`,
			);
			return;
		}
		this.#hub.handleInput(data);
	}

	#openPending(): void {
		if (!this.#pending) {
			this.#pending = new AttachPendingComponent(
				this.#attached,
				() => this.#closePending(),
				() => this.#requestRender(),
			);
		}
		this.#pending.setNotice("");
		this.#requestRender();
		void this.#attached.refreshPending().catch(error => {
			if (this.#pending) this.#pending.setNotice(describeAttachedError(error));
			this.#requestRender();
		});
	}

	#closePending(): void {
		this.#pending?.dispose();
		this.#pending = undefined;
		this.#requestRender();
	}

	async #cancelTurn(): Promise<void> {
		if (!this.#attached.controlMode) {
			this.#showNotice("Read-only attach · press c to enable controls before cancelling a turn.");
			return;
		}
		this.#showNotice("Requesting cancellation…");
		try {
			const result = await this.#attached.cancelActiveTurn("turn");
			const turn = typeof result.turn === "string" ? result.turn : undefined;
			if (result.aborted === false || turn === "no_active_turn") {
				this.#showNotice("No active turn to cancel.");
			} else {
				this.#showNotice("Cancellation requested for the active turn.");
			}
		} catch (error) {
			this.#showNotice(describeAttachedError(error));
		}
	}

	async #performClose(): Promise<void> {
		this.#showNotice("Closing child session…");
		try {
			await this.#attached.closeSession();
			this.#showNotice("Session closed. Detach with Esc/Ctrl+C.");
		} catch (error) {
			this.#showNotice(describeAttachedError(error));
		}
	}

	render(width: number): string[] {
		if (this.#pending) return this.#pending.render(width);
		return this.#hub.render(width);
	}

	invalidate(): void {
		this.#hub.invalidate();
	}
}

export async function runAttachedSessionTerminal(
	attached: AttachedSession,
	options: { terminal?: Terminal } = {},
): Promise<void> {
	const ui = new TUI(options.terminal ?? new ProcessTerminal(), false, { enableMouse: false });
	const detached = Promise.withResolvers<void>();
	let component: AttachTerminalComponent | undefined;
	let uiStarted = false;
	try {
		try {
			await attached.start();
		} catch (error) {
			const retryingTimeout = error instanceof AttachedSessionError && error.code === "timeout";
			const retryingSnapshot = attached.connectionState === "reconnecting";
			if (!retryingTimeout && !retryingSnapshot) throw error;
			// The router keeps retrying in the background; keep the terminal open in its retrying state.
		}
		component = new AttachTerminalComponent(
			attached,
			() => detached.resolve(),
			() => ui.requestRender(),
		);
		ui.addChild(component);
		ui.setFocus(component);
		ui.start();
		uiStarted = true;
		ui.requestRender();
		await detached.promise;
	} finally {
		if (uiStarted) {
			try {
				ui.stop();
			} catch {
				// Terminal cleanup already failed; the child session is unaffected.
			}
		}
		component?.dispose();
		await attached.stop().catch(() => {});
	}
}
