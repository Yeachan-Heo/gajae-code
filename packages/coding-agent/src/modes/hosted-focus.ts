import type { AgentEvent } from "@gajae-code/agent-core";
import type { HostedFocusTarget, SubsessionService, SubsessionTurn } from "../sdk/subsession-service";
import type { SessionMessageEntry } from "../session/session-manager";
import { type ObservableSession, projectLiveEvent } from "./session-observer-registry";

export type FocusService = Pick<
	SubsessionService,
	"subscribeFocus" | "assertFocus" | "read" | "result" | "steer" | "prompt"
>;

type PendingRequest = {
	text: string;
	key: string;
	expectedTurn?: SubsessionTurn | null;
	turn?: SubsessionTurn;
};

// Keep an uncertain request's identity across closing and reopening the overlay.
const unconfirmed = new WeakMap<FocusService, Map<string, PendingRequest>>();

function promptKey(handle: string): string {
	return JSON.stringify(["prompt", handle]);
}

function steerKey(handle: string): string {
	return JSON.stringify(["steer", handle]);
}

export function pendingSteerFor(
	service: FocusService,
	handle: string,
): { text: string; turn: SubsessionTurn } | undefined {
	const request = unconfirmed.get(service)?.get(steerKey(handle));
	return request?.turn ? { text: request.text, turn: request.turn } : undefined;
}

export function abandonPendingSteerFor(service: FocusService, handle: string): boolean {
	return unconfirmed.get(service)?.delete(steerKey(handle)) ?? false;
}

const DEFINITE_REJECTION_CODES = new Set([
	"invalid_input",
	"unknown_operation",
	"not_found",
	"endpoint_credential_forbidden",
	"not_owned",
	"idempotency_conflict",
	"capacity",
	"closed",
	"aborted",
	"busy",
	"turn_not_active",
	"prompt_rejected",
	"model_not_selected",
]);
const UNCONFIRMED_CODES = new Set([
	"client_ref_conflict",
	"uncertain",
	"uncertain_after_send",
	"connection_closed",
	"timeout",
]);

function requestWasNotSent(error: Error): boolean {
	if (!("details" in error)) return false;
	const details = (error as { details?: unknown }).details;
	return (
		typeof details === "object" &&
		details !== null &&
		"requestSent" in details &&
		(details as { requestSent?: unknown }).requestSent === false
	);
}

/** Only a definite pre-effect rejection may release the retry identity. */
function isDefiniteRejection(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	if ("phase" in error) {
		const phase = (error as { phase?: unknown }).phase;
		if (phase === "pre_send") return true;
		if (phase === "ambiguous") return false;
	}
	if (error.name === "SdkPreparedDispatchError") return true;
	if ("code" in error && typeof (error as { code?: unknown }).code === "string") {
		const code = (error as { code: string }).code;
		if (DEFINITE_REJECTION_CODES.has(code)) return true;
		if (code === "timeout" && requestWasNotSent(error)) return true;
	}
	return false;
}
function isUnconfirmedDelivery(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	if (error.message.startsWith("Delivery unconfirmed")) return true;
	if ("phase" in error && (error as { phase?: unknown }).phase === "ambiguous") return true;
	return (
		"code" in error &&
		typeof (error as { code?: unknown }).code === "string" &&
		UNCONFIRMED_CODES.has((error as { code: string }).code)
	);
}

/** One selected attachment. Subscribe before reading; never install a retired snapshot. */
export class HostedFocus {
	readonly live: Pick<ObservableSession, "liveMessage" | "liveTools"> = {};
	messages: SessionMessageEntry[] = [];
	status = "Loading transcript…";
	running = false;
	loaded = false;
	turnState: "Running" | "Waiting" | "Finished" | "Error" | "Unavailable" = "Waiting";
	get idle(): boolean {
		return this.loaded && !this.running && this.turnState !== "Unavailable" && this.turnState !== "Waiting";
	}
	#off?: () => void;
	#disposed = false;
	#reading = false;
	#dirty = false;
	#continuation?: { cursor: string; partial: boolean };
	get active(): boolean {
		return !this.#disposed;
	}
	get hasContinuation(): boolean {
		return this.#continuation !== undefined;
	}
	pendingPrompt() {
		return unconfirmed.get(this.service)?.get(promptKey(this.target.handle));
	}
	async prompt(text: string, expectedTurn?: SubsessionTurn | null) {
		const { service, target } = this;
		const pending = unconfirmed.get(service) ?? new Map<string, PendingRequest>();
		unconfirmed.set(service, pending);
		if (pending.has(steerKey(target.handle)))
			throw new Error("Delivery unconfirmed; retry the original draft first.");
		const run = promptKey(target.handle);
		const prior = pending.get(run);
		if (prior && prior.text !== text) throw new Error("Delivery unconfirmed; retry the original draft first.");
		if (prior && expectedTurn !== undefined && prior.expectedTurn !== expectedTurn)
			throw new Error("Delivery unconfirmed; retry the original draft first.");
		const request: PendingRequest = prior ?? {
			text,
			key: crypto.randomUUID(),
			...(expectedTurn === undefined ? {} : { expectedTurn }),
		};
		pending.set(run, request);
		const timeout = Promise.withResolvers<never>();
		const timer = setTimeout(() => timeout.reject(new Error("Delivery unconfirmed; retry the same draft.")), 10000);
		try {
			const turn = await Promise.race([
				service.prompt(target.handle, text, request.key, request.expectedTurn),
				timeout.promise,
			]);
			pending.delete(run);
			return turn;
		} catch (error) {
			if (isDefiniteRejection(error)) {
				pending.delete(run);
				throw error;
			}
			if (isUnconfirmedDelivery(error)) {
				if (error instanceof Error && error.message.startsWith("Delivery unconfirmed")) throw error;
				throw new Error("Delivery unconfirmed; retry the same draft.");
			}
			throw error;
		} finally {
			clearTimeout(timer);
		}
	}
	pendingSteer(): { text: string; turn: SubsessionTurn } | undefined {
		return pendingSteerFor(this.service, this.target.handle);
	}
	pendingSteerDraft(): string | undefined {
		return this.pendingSteer()?.text;
	}
	abandonPendingSteer(): boolean {
		const pending = unconfirmed.get(this.service);
		return pending?.delete(steerKey(this.target.handle)) ?? false;
	}
	async steer(text: string) {
		const { service, target } = this;
		const pending = unconfirmed.get(service) ?? new Map<string, PendingRequest>();
		unconfirmed.set(service, pending);
		if (pending.has(promptKey(target.handle)))
			throw new Error("Delivery unconfirmed; retry the original draft first.");
		const run = steerKey(target.handle);
		const prior = pending.get(run);
		if (prior && prior.text !== text) throw new Error("Delivery unconfirmed; retry the original draft first.");
		const request: PendingRequest = prior ?? { text, key: crypto.randomUUID(), turn: target.turn };
		pending.set(run, request);
		const timeout = Promise.withResolvers<never>();
		const timer = setTimeout(() => timeout.reject(new Error("Delivery unconfirmed; retry the same draft.")), 10000);
		try {
			const expectedTurn = request.turn ?? target.turn;
			const status = await Promise.race([
				service.steer(target.handle, expectedTurn, text, request.key),
				timeout.promise,
			]);
			pending.delete(run);
			return status;
		} catch (error) {
			if (isDefiniteRejection(error)) {
				pending.delete(run);
				throw error;
			}
			if (isUnconfirmedDelivery(error)) {
				if (error instanceof Error && error.message.startsWith("Delivery unconfirmed")) throw error;
				throw new Error("Delivery unconfirmed; retry the same draft.");
			}
			throw error;
		} finally {
			clearTimeout(timer);
		}
	}
	constructor(
		readonly service: FocusService,
		readonly target: HostedFocusTarget,
		readonly changed: (output: boolean) => void,
	) {}
	start() {
		try {
			this.#off = this.service.subscribeFocus(this.target, event => this.#event(event));
			void this.#reload();
		} catch {
			this.#lost();
		}
	}
	dispose() {
		this.#disposed = true;
		this.#off?.();
		this.#off = undefined;
	}
	#lost() {
		this.dispose();
		this.running = false;
		this.loaded = false;
		this.turnState = "Unavailable";
		this.status = "Child attachment or run unavailable";
		this.changed(false);
	}
	#event(event?: AgentEvent) {
		if (this.#disposed) return;
		try {
			this.service.assertFocus(this.target);
			if (event && projectLiveEvent(this.live, event)) this.changed(true);
		} catch {
			this.#lost();
			return;
		}
		if (
			!event ||
			event.type === "agent_start" ||
			event.type === "message_end" ||
			event.type === "tool_execution_end" ||
			event.type === "agent_end"
		)
			void this.#reload();
	}
	async #reload() {
		if (this.#reading) {
			this.#dirty = true;
			return;
		}
		this.#reading = true;
		const { handle, turn } = this.target;
		try {
			const messages: SessionMessageEntry[] = this.#continuation ? [...this.messages] : [];
			let cursor = this.#continuation?.cursor;
			let partial = this.#continuation?.partial ?? false;
			for (let pageIndex = 0; pageIndex < 32; pageIndex++) {
				const page = await this.service.read(handle, { cursor, limit: 100 });
				if (this.#disposed) return;
				this.service.assertFocus(this.target);
				for (const entry of page.entries) {
					const row = JSON.parse(entry.text);
					partial ||= row.preview === true;
					if (typeof row.body !== "string") {
						partial = true;
						continue;
					}
					messages.push({
						type: "message",
						id: entry.id,
						parentId: null,
						timestamp: row.ts ?? "",
						message: {
							...row,
							content: Array.isArray(row.content) ? row.content : [{ type: "text", text: row.body }],
						},
					});
				}
				cursor = page.cursor;
				partial ||= page.retentionGap || (!cursor && page.truncated);
				if (!cursor) break;
			}
			const result = await this.service.result(handle, turn);
			if (this.#disposed) return;
			this.service.assertFocus(this.target);
			this.loaded = true;
			this.running = result.status === "in_flight" || result.status === "accepted" || result.status === "admitted";
			this.turnState = this.running
				? "Running"
				: result.status === "terminal_ok"
					? "Finished"
					: result.status === "failed"
						? "Error"
						: result.status === "unknown"
							? "Unavailable"
							: "Waiting";
			this.status = `${this.turnState}${this.turnState === "Finished" ? " · prompt available" : ""}${partial || cursor ? " · partial transcript" : ""}`;
			const output = this.messages.at(-1)?.id !== messages.at(-1)?.id;
			this.messages = messages;
			this.#continuation = cursor ? { cursor, partial } : undefined;
			this.changed(output);
			if (cursor) this.#dirty = true;
		} catch {
			if (!this.#disposed) this.#lost();
		} finally {
			this.#reading = false;
			if (this.#dirty && !this.#disposed) {
				this.#dirty = false;
				void this.#reload();
			}
		}
	}
}
