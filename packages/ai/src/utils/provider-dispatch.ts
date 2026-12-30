import { isLocalModelRefusal, MODEL_UNAVAILABLE_CODE, markLocalModelRefusal } from "@gajae-code/utils";
import type { Api, AssistantMessage, FetchImpl, ProviderDispatch, StreamOptions } from "../types";

export type ProviderDispatchCallback = NonNullable<StreamOptions["onProviderDispatch"]>;

const dispatchRefusalErrors = new WeakSet<object>();
const localDispatchRefusalMessages = new WeakSet<object>();

function detachedBody(body: RequestInit["body"]): string | Uint8Array | undefined {
	if (typeof body === "string") return body;
	if (body instanceof ArrayBuffer) return new Uint8Array(body.slice(0));
	if (ArrayBuffer.isView(body)) return new Uint8Array(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
	return undefined;
}

export function safeLocalErrorCode(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	try {
		const code = (error as { code?: unknown }).code;
		return typeof code === "string" && code.length <= 64 && /^[A-Za-z0-9._-]+$/.test(code) ? code : undefined;
	} catch {
		return undefined;
	}
}

export function localDispatchRefusalMessage(error: unknown): string {
	try {
		if (error instanceof Error && error.message) return error.message;
		if (typeof error === "object" && error !== null) {
			const message = (error as { message?: unknown }).message;
			if (typeof message === "string" && message) return message;
		}
	} catch {
		// Untrusted errors may expose throwing accessors.
	}
	return String(error);
}

export function isLocalDispatchRefusalError(error: unknown): boolean {
	return typeof error === "object" && error !== null && dispatchRefusalErrors.has(error);
}

export function isLocalDispatchRefusalMessage(message: unknown): boolean {
	return typeof message === "object" && message !== null && localDispatchRefusalMessages.has(message);
}

export function markLocalDispatchRefusalError(error: object): void {
	dispatchRefusalErrors.add(error);
}

export function markLocalDispatchRefusal(output: AssistantMessage, error: unknown): void {
	if (!isLocalDispatchRefusalError(error)) return;
	localDispatchRefusalMessages.add(output);
	output.errorKind = "local_dispatch_refusal";
	const code = safeLocalErrorCode(error);
	if (code !== undefined) output.errorCode = code;
	if (code === MODEL_UNAVAILABLE_CODE) markLocalModelRefusal(output);
}

/**
 * Carry locally authenticated dispatch-refusal authority onto a rebuilt message.
 * Unauthenticated provider labels cannot mint authority through this transfer.
 */
export function transferLocalDispatchRefusal(source: unknown, destination: object): boolean {
	if (!isLocalDispatchRefusalMessage(source)) return false;
	localDispatchRefusalMessages.add(destination);
	if (isLocalModelRefusal(source)) markLocalModelRefusal(destination);
	return true;
}

export function localDispatchRefusalErrorFromMessage(message: {
	errorMessage?: string;
	errorCode?: string;
}): Error & { errorKind: "local_dispatch_refusal"; code?: string } {
	const error = new Error(message.errorMessage || "Provider dispatch refused") as Error & {
		errorKind: "local_dispatch_refusal";
		code?: string;
	};
	error.errorKind = "local_dispatch_refusal";
	if (message.errorCode !== undefined) error.code = message.errorCode;
	markLocalDispatchRefusalError(error);
	return error;
}

/** Synchronous final admission check run immediately before transport I/O. */
export type ProviderDispatchFinalizer = () => void;

function markProviderDispatchRefusal(thrown: unknown): Error {
	const error = thrown instanceof Error ? thrown : new Error(String(thrown));
	dispatchRefusalErrors.add(error);
	return error;
}

/**
 * Invokes the neutral per-send dispatch hook and returns its optional final
 * admission check. The finalizer must run synchronously in the same turn as
 * the network handoff so a saved-model commit cannot start after the async
 * check and before the request leaves.
 */
export async function invokeProviderDispatchAdmission(
	onProviderDispatch: ProviderDispatchCallback | undefined,
	dispatch: ProviderDispatch,
): Promise<ProviderDispatchFinalizer | undefined> {
	if (!onProviderDispatch) return undefined;
	try {
		const admission = await onProviderDispatch(dispatch);
		return typeof admission === "function" ? (admission as ProviderDispatchFinalizer) : undefined;
	} catch (thrown) {
		throw markProviderDispatchRefusal(thrown);
	}
}

/** Runs a final dispatch admission check synchronously before transport handoff. */
export function finalizeProviderDispatch(finalizer: ProviderDispatchFinalizer | undefined): void {
	if (!finalizer) return;
	try {
		finalizer();
	} catch (thrown) {
		throw markProviderDispatchRefusal(thrown);
	}
}

/**
 * Invokes the neutral per-send dispatch hook and returns its synchronous final
 * admission check. Direct transports must run the returned finalizer via
 * `finalizeProviderDispatch` immediately before their network handoff. Any
 * thrown or rejected error is normalized and marked as a terminal local
 * dispatch refusal instead of provider transport evidence.
 */
export async function invokeProviderDispatch(
	onProviderDispatch: ProviderDispatchCallback | undefined,
	dispatch: ProviderDispatch,
): Promise<ProviderDispatchFinalizer | undefined> {
	return invokeProviderDispatchAdmission(onProviderDispatch, dispatch);
}

/** Detached descriptor for one ACP `session/prompt` handoff over stdio. */
export function acpProviderDispatch(api: Api, url: string): ProviderDispatch {
	return { api, url, method: "PROMPT", headers: new Headers(), body: undefined };
}

/**
 * Wraps a fetch implementation so `onProviderDispatch` observes every actual
 * network attempt immediately before it reaches `baseFetch`. A rejected hook
 * calls `onReject` (used by SDK-backed providers to abort the request-local
 * signal and suppress SDK retries) and then rethrows the marked refusal.
 */
export function wrapFetchForProviderDispatch(
	baseFetch: FetchImpl,
	api: Api,
	onProviderDispatch: ProviderDispatchCallback,
	onReject?: (error: Error) => void,
): FetchImpl {
	return Object.assign(
		async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const request = input instanceof Request ? input : undefined;
			// Fetch semantics: `init.headers` replaces the Request's headers instead of merging with them.
			const headers = new Headers(init?.headers ?? request?.headers);
			try {
				const finalize = await invokeProviderDispatchAdmission(onProviderDispatch, {
					api,
					url: request ? request.url : String(input),
					method: (init?.method ?? request?.method ?? "GET").toUpperCase(),
					headers,
					body: detachedBody(init?.body),
				});
				// Revalidate synchronously right before fetch: an intervening microtask can
				// queue a saved-model commit after the async admission already resolved.
				finalizeProviderDispatch(finalize);
			} catch (thrown) {
				const error = markProviderDispatchRefusal(thrown);
				onReject?.(error);
				throw error;
			}
			// Following a provider-controlled redirect would replay the admitted body to an
			// unobserved destination; fail redirects while dispatch admission is installed.
			return baseFetch(input, { ...(init ?? {}), redirect: "error" });
		},
		baseFetch.preconnect ? { preconnect: baseFetch.preconnect } : {},
	);
}
