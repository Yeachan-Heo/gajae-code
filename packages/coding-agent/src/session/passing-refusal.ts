/**
 * Write refusals that wrote nothing and stopped nothing, as an embedder sees them: the same session
 * may simply try again. Each is found in the error itself or behind wrappers that only re-raise it
 * ({@link purelyReraises}), the rule operator text follows too. A wrapper that reports a failure of
 * its own (a rollback that failed, ordering lost while undoing the write), an aggregate of several
 * failures, or a write whose outcome is uncertain (its own machine code) is not a refusal to retry:
 * the session may no longer match its transcript.
 */
import { purelyReraises } from "./operator-error-message";
import { SessionOwnershipError } from "./session-ownership";

const MAX_CAUSE_DEPTH = 8;

/** The error `pick` accepts: `error` itself or the one it purely re-raises; else `undefined`. */
function reraised<T extends Error>(error: unknown, pick: (candidate: Error) => candidate is T): T | undefined {
	let current: unknown = error;
	for (let depth = 0; depth < MAX_CAUSE_DEPTH && current instanceof Error; depth++) {
		// Several failures together (a refusal and a cleanup that also failed) are never just the refusal.
		if (current instanceof AggregateError) return undefined;
		if (pick(current)) return current;
		const cause: unknown = current.cause;
		if (!(cause instanceof Error) || !purelyReraises(current, cause)) return undefined;
		current = cause;
	}
	return undefined;
}

function isBusyRefusal(error: Error): error is Error {
	return error.message === "transcript_busy" || error.message === "managed_replace_failed:destination_busy";
}

/**
 * The native write gave up waiting for another writer's hold on the transcript, before writing
 * anything: `transcript_busy` from the Linux in-place write, or the exact replacement's
 * `destination_busy` elsewhere.
 */
export function isTranscriptBusy(error: unknown): boolean {
	return reraised(error, isBusyRefusal) !== undefined;
}

/**
 * The `SessionOwnershipError` behind `error` (the owners directory failed a check, so nothing was
 * opened or written). Show its `operatorMessage`.
 */
export function findSessionOwnershipError(error: unknown): SessionOwnershipError | undefined {
	return reraised(
		error,
		(candidate): candidate is SessionOwnershipError => candidate instanceof SessionOwnershipError,
	);
}
