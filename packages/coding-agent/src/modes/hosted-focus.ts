import type { AgentEvent } from "@gajae-code/agent-core";
import { SdkClientError } from "../sdk/client/client";
import { type HostedFocusTarget, SubsessionError, type SubsessionService } from "../sdk/subsession-service";
import type { SessionMessageEntry } from "../session/session-manager";
import { type ObservableSession, projectLiveEvent } from "./session-observer-registry";

export type FocusService = Pick<SubsessionService, "subscribeFocus" | "assertFocus" | "read" | "result" | "steer">;

// Keep an uncertain request's identity across closing and reopening the overlay.
const unconfirmed = new WeakMap<FocusService, Map<string, { text: string; key: string }>>();

function pendingKey(target: HostedFocusTarget): string {
	return JSON.stringify([target.handle, target.turn.clientRef]);
}

function deliveryUnconfirmed(error: unknown): boolean {
	return (
		(error instanceof Error && "phase" in error && error.phase === "ambiguous") ||
		(error instanceof SdkClientError && error.code === "uncertain_after_send") ||
		(error instanceof SubsessionError && error.code === "uncertain") ||
		(error instanceof Error && error.message.startsWith("Delivery unconfirmed"))
	);
}

/** One selected attachment. Subscribe before reading; never install a retired snapshot. */
export class HostedFocus {
	readonly live: Pick<ObservableSession, "liveMessage" | "liveTools"> = {};
	messages: SessionMessageEntry[] = [];
	status = "Loading transcript…";
	running = false;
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
	pendingSteerDraft(): string | undefined {
		return unconfirmed.get(this.service)?.get(pendingKey(this.target))?.text;
	}
	async steer(text: string) {
		const { service, target } = this;
		const pending = unconfirmed.get(service) ?? new Map<string, { text: string; key: string }>();
		unconfirmed.set(service, pending);
		const run = pendingKey(target);
		const prior = pending.get(run);
		if (prior && prior.text !== text) throw new Error("Delivery unconfirmed; retry the original draft first.");
		const request = prior ?? { text, key: crypto.randomUUID() };
		pending.set(run, request);
		const timeout = Promise.withResolvers<never>();
		const timer = setTimeout(() => timeout.reject(new Error("Delivery unconfirmed; retry the same draft.")), 10000);
		try {
			const status = await Promise.race([
				service.steer(target.handle, target.turn, text, request.key),
				timeout.promise,
			]);
			pending.delete(run);
			return status;
		} catch (error) {
			if (deliveryUnconfirmed(error)) throw new Error("Delivery unconfirmed; retry the same draft.");
			if (error instanceof Error) pending.delete(run);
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
			this.running = result.status === "in_flight";
			this.status = `${this.running ? "Running" : `${result.status} · steer unavailable`}${partial || cursor ? " · partial transcript" : ""}`;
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
