import { MODEL_UNAVAILABLE_CODE, markLocalModelRefusal } from "@gajae-code/utils";
import type { Api, AssistantMessage, FetchImpl, ProviderDispatch, StreamOptions } from "../types";

export type ProviderDispatchCallback = NonNullable<StreamOptions["onProviderDispatch"]>;

const dispatchRefusalErrors = new WeakSet<object>();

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
	if (typeof error !== "object" || error === null) return false;
	if (dispatchRefusalErrors.has(error)) return true;
	try {
		return (error as { errorKind?: unknown }).errorKind === "local_dispatch_refusal";
	} catch {
		return false;
	}
}

export function isLocalDispatchRefusalMessage(message: unknown): boolean {
	if (typeof message !== "object" || message === null) return false;
	try {
		return (message as { errorKind?: unknown }).errorKind === "local_dispatch_refusal";
	} catch {
		return false;
	}
}

export function markLocalDispatchRefusal(output: AssistantMessage, error: unknown): void {
	if (!isLocalDispatchRefusalError(error)) return;
	output.errorKind = "local_dispatch_refusal";
	const code = safeLocalErrorCode(error);
	if (code !== undefined) output.errorCode = code;
	if (code === MODEL_UNAVAILABLE_CODE) markLocalModelRefusal(output);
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
	dispatchRefusalErrors.add(error);
	return error;
}

/**
 * Invokes the neutral per-send dispatch hook. Any thrown or rejected error is
 * normalized to an Error and marked so provider adapters can surface it as a
 * terminal local dispatch refusal instead of classifying it as provider
 * transport evidence.
 */
export async function invokeProviderDispatch(
	onProviderDispatch: ProviderDispatchCallback | undefined,
	dispatch: ProviderDispatch,
): Promise<void> {
	if (!onProviderDispatch) return;
	try {
		await onProviderDispatch(dispatch);
	} catch (thrown) {
		const error = thrown instanceof Error ? thrown : new Error(String(thrown));
		dispatchRefusalErrors.add(error);
		throw error;
	}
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
				await invokeProviderDispatch(onProviderDispatch, {
					api,
					url: request ? request.url : String(input),
					method: (init?.method ?? request?.method ?? "GET").toUpperCase(),
					headers,
					body: detachedBody(init?.body),
				});
			} catch (thrown) {
				const error = thrown instanceof Error ? thrown : new Error(String(thrown));
				onReject?.(error);
				throw error;
			}
			return baseFetch(input, init);
		},
		baseFetch.preconnect ? { preconnect: baseFetch.preconnect } : {},
	);
}
