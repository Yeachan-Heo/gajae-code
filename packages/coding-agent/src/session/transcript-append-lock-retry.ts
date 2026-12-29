import { isPathFreeSharingViolationRefusal } from "./passing-refusal";

/**
 * Delay schedule for retrying a canonical message append refused by a path-free Windows
 * sharing violation. The first attempt already waits ~3 s synchronously in the native
 * replacement; each reattempt bounds that native wait to one open attempt and these
 * async waits yield the event loop so a same-process holder can close.
 */
export const TRANSCRIPT_APPEND_LOCK_RETRY_DELAYS_MS = [250, 750, 2_000] as const;

export interface TranscriptAppendLockRetryOptions {
	/** Override the delay schedule; tests use a short or recorded schedule. */
	readonly delaysMs?: readonly number[];
	/** Override the wait itself; defaults to `Bun.sleep`. */
	readonly sleep?: (delayMs: number) => Promise<void>;
}

/**
 * Retry an append attempt after a refusal, but only while `refusal` is a path-free Windows
 * sharing violation and `transcriptUnchanged` still proves the transcript matches the
 * identity captured before the first attempt. A non-matching error, or a transcript
 * changed by another writer, propagates unchanged so nothing can overwrite that writer.
 */
export async function retryTranscriptAppendAfterSharingViolation<T>(
	refusal: unknown,
	attempt: () => T,
	transcriptUnchanged: () => boolean,
	options?: TranscriptAppendLockRetryOptions,
): Promise<T> {
	if (!isPathFreeSharingViolationRefusal(refusal)) throw refusal;
	let lastError = refusal;
	const sleep = options?.sleep ?? ((delayMs: number) => Bun.sleep(delayMs));
	const delaysMs = options?.delaysMs ?? TRANSCRIPT_APPEND_LOCK_RETRY_DELAYS_MS;
	for (const delayMs of delaysMs) {
		if (!transcriptUnchanged()) throw lastError;
		await sleep(delayMs);
		if (!transcriptUnchanged()) throw lastError;
		try {
			return attempt();
		} catch (retryError) {
			if (!isPathFreeSharingViolationRefusal(retryError)) throw retryError;
			lastError = retryError;
		}
	}
	throw lastError;
}
