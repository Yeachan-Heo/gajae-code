import { assertDesktopAttachmentRequestSize } from "@gajae-code/desktop-host/attachment-protocol";
import type { DesktopPreferenceOutcome } from "@gajae-code/desktop-host/preferences-protocol";
import type {
	DesktopAuthErrorCode,
	DesktopConnectionRefusal,
	DesktopFrame,
	DesktopMethod,
	DesktopRequest,
	RemoteStatus,
} from "@gajae-code/desktop-host/protocol";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { t } from "./i18n";

export class DesktopRequestError extends Error {
	constructor(
		readonly requestId: string,
		message: string,
		readonly deliveryDisposition?: "refused" | "failed" | "unknown",
		readonly preferenceOutcome?: DesktopPreferenceOutcome,
		/** The Host refused only because the app does not write the conversation right now. */
		readonly connectionRefusal?: DesktopConnectionRefusal,
		/** A provider request's reason, worded by the renderer. */
		readonly errorCode?: DesktopAuthErrorCode,
	) {
		super(message);
		this.name = "DesktopRequestError";
	}
}

export class DesktopLocalRequestError extends DesktopRequestError {
	constructor(requestId: string, message: string) {
		super(requestId, message, "refused");
		this.name = "DesktopLocalRequestError";
	}
}

export class DesktopRequestCancelledError extends DesktopRequestError {
	constructor(requestId: string) {
		super(requestId, "Request cancelled");
		this.name = "DesktopRequestCancelledError";
	}
}

export interface RequestOptions {
	signal?: AbortSignal;
}

/** Validate the exact envelope sent over the wire before any durable draft handoff. */
export function validateDesktopRequest(method: DesktopMethod, params: Record<string, unknown>, id: string): void {
	if (method !== "prompt") return;
	try {
		assertDesktopAttachmentRequestSize({ id, method, params } satisfies DesktopRequest);
	} catch (error) {
		throw new DesktopLocalRequestError(id, error instanceof Error ? error.message : String(error));
	}
}

interface PendingRequest {
	requestId: string;
	resolve: (value: unknown) => void;
	reject: (reason: Error) => void;
}
const pending = new Map<string, PendingRequest>();
const listeners = new Set<(frame: DesktopFrame) => void>();
let connection: Promise<void> | undefined;

function receive(frame: DesktopFrame): void {
	if (frame.type === "response") {
		const waiter = pending.get(frame.id);
		if (waiter) {
			pending.delete(frame.id);
			if (frame.ok) waiter.resolve(frame.result);
			else
				waiter.reject(
					new DesktopRequestError(
						waiter.requestId,
						frame.error,
						frame.deliveryDisposition,
						frame.preferenceOutcome ? structuredClone(frame.preferenceOutcome) : undefined,
						frame.connectionRefusal,
						frame.errorCode,
					),
				);
		}
	} else if (frame.type === "fatal") {
		for (const waiter of pending.values()) waiter.reject(new Error(frame.error));
		pending.clear();
	}
	for (const listener of listeners) listener(frame);
}

async function connect(): Promise<void> {
	if (!isTauri()) throw new Error(t("support.desktopOnly"));
	if (!connection) {
		connection = listen<DesktopFrame>("engine-frame", event => receive(event.payload))
			.then(() => undefined)
			.catch(error => {
				connection = undefined;
				throw error;
			});
	}
	await connection;
}

export async function subscribe(listener: (frame: DesktopFrame) => void): Promise<() => void> {
	listeners.add(listener);
	try {
		await connect();
	} catch (error) {
		listeners.delete(listener);
		throw error;
	}
	return () => {
		listeners.delete(listener);
	};
}

export async function request<T>(
	method: DesktopMethod,
	params: Record<string, unknown> = {},
	id: string = crypto.randomUUID(),
	options: RequestOptions = {},
): Promise<T> {
	const { signal } = options;
	if (signal?.aborted) throw new DesktopRequestCancelledError(id);
	// A cancelled request may still receive a frame. Never reuse its wire ID or retain abandoned waiters.
	const wireId = signal ? crypto.randomUUID() : id;
	validateDesktopRequest(method, params, wireId);
	await connect();
	if (signal?.aborted) throw new DesktopRequestCancelledError(id);
	if (pending.has(wireId) || [...pending.values()].some(waiter => waiter.requestId === id))
		throw new DesktopLocalRequestError(id, "Request ID already in flight");
	const envelope: DesktopRequest = { id: wireId, method, params };
	const result = Promise.withResolvers<unknown>();
	// Frames can settle before the invoke write acknowledgement returns.
	void result.promise.catch(() => {});
	const waiter: PendingRequest = { requestId: id, resolve: result.resolve, reject: result.reject };
	const abort = () => {
		if (pending.get(wireId) !== waiter) return;
		pending.delete(wireId);
		result.reject(new DesktopRequestCancelledError(id));
	};
	signal?.addEventListener("abort", abort, { once: true });
	pending.set(wireId, waiter);
	void invoke("engine_request", { request: envelope }).catch(error => {
		if (pending.get(wireId) !== waiter) return;
		pending.delete(wireId);
		result.reject(error instanceof Error ? error : new Error(String(error)));
	});
	try {
		return (await result.promise) as T;
	} finally {
		signal?.removeEventListener("abort", abort);
	}
}

export function remoteAction<T>(action: string, params: Record<string, unknown> = {}): Promise<T> {
	return request<T>("remote", { ...params, action });
}

export async function observeRemote(listener: (state: RemoteStatus) => void): Promise<() => void> {
	let received = false;
	const stop = await subscribe(frame => {
		if (frame.type !== "remote-status") return;
		received = true;
		listener(frame.state);
	});
	try {
		const state = await remoteAction<RemoteStatus>("status");
		if (!received) listener(state);
		return stop;
	} catch (error) {
		stop();
		throw error;
	}
}

/** Bind every request and subscription to the link that rendered the controls. */
export function remoteClient(
	target: string,
	generation: string,
): { request: typeof request; subscribe: typeof subscribe } {
	return {
		subscribe: listener =>
			subscribe(frame => {
				if (frame.type === "remote-frame" && frame.target === target && frame.generation === generation)
					listener(frame.frame);
			}),
		request: async <T>(
			method: DesktopMethod,
			params: Record<string, unknown> = {},
			id: string = crypto.randomUUID(),
			options: RequestOptions = {},
		): Promise<T> => {
			validateDesktopRequest(method, params, id);
			const inner: DesktopRequest = { method, params, id };
			const response = await request<Extract<DesktopFrame, { type: "response" }>>(
				"remote",
				{
					action: "request",
					target,
					generation,
					request: inner,
				},
				crypto.randomUUID(),
				options,
			);
			if (response.type !== "response" || response.id !== id)
				throw new DesktopRequestError(id, "Unexpected remote response", "unknown");
			if (!response.ok)
				throw new DesktopRequestError(
					id,
					response.error,
					response.deliveryDisposition,
					response.preferenceOutcome,
					response.connectionRefusal,
					response.errorCode,
				);
			return response.result as T;
		},
	};
}

export async function openExternalUrl(url: string): Promise<void> {
	const parsed = new URL(url);
	if (parsed.protocol !== "https:" || parsed.username || parsed.password)
		throw new Error(t("support.secureExternalUrl"));
	await connect();
	await invoke("open_external_url", { url });
}

export async function selectProject(): Promise<string | null> {
	await connect();
	return invoke<string | null>("select_project");
}
