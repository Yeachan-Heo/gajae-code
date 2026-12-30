/**
 * Write refusals that wrote nothing and stopped nothing, as an embedder sees them: the same session
 * may simply try again. Each is found in the error itself or behind wrappers that only re-raise it
 * ({@link purelyReraises}). A wrapper that reports a failure of
 * its own (a rollback that failed, ordering lost while undoing the write), an aggregate of several
 * failures, or a write whose outcome is uncertain (its own machine code) is not a refusal to retry:
 * the session may no longer match its transcript.
 */
import {
	ManagedCommittedMutationError,
	ManagedReplaceError,
	RefusedReplacementCleanupPendingError,
} from "./internal/managed-session-storage";
import { purelyReraises } from "./operator-error-message";
import { SessionOwnershipError } from "./session-ownership";
import { SessionStorageExactReplacementBusyError } from "./session-storage";

const MAX_CAUSE_DEPTH = 8;

/** Unwrap only pure re-raises. A typed ownership refusal can itself carry an OS error. */
function refusalCause(error: unknown): Error | undefined {
	let current = error;
	for (let depth = 0; depth < MAX_CAUSE_DEPTH && current instanceof Error; depth++) {
		if (current instanceof AggregateError || current instanceof ManagedCommittedMutationError) return undefined;
		if (current instanceof SessionOwnershipError || current instanceof ManagedReplaceError) return current;
		const cause: unknown = current.cause;
		if (!(cause instanceof Error)) return current;
		if (!purelyReraises(current, cause)) return undefined;
		current = cause;
	}
	return undefined;
}

function isPathFreeReplacementSharingViolation(error: ManagedReplaceError): boolean {
	return (
		error.stage === "replacement" &&
		error.code === "sharing_violation" &&
		error.detachedPath === undefined &&
		error.retainedSuccessorPath === undefined &&
		error.retainedPlaceholderPath === undefined &&
		error.retainedUnknownPath === undefined
	);
}

/**
 * The session manager's busy check for one error: the native write gave up waiting for another
 * writer's hold on the transcript, before writing anything: `transcript_busy` from the Linux
 * in-place write, or the exact replacement's `destination_busy` elsewhere. Windows can also deny
 * sharing before the first rename. A detached or retained path means we cannot assume nothing
 * changed. Internal to session code; the SDK exports {@link isTranscriptBusy} instead.
 */
export function isTranscriptBusyRefusal(error: unknown): boolean {
	if (error instanceof SessionStorageExactReplacementBusyError) return true;
	if (error instanceof ManagedReplaceError) {
		// Only a refusal from the replacement itself can prove nothing was published. A receipt
		// cleanup failure happens after the new transcript is durable, so the manager must latch it
		// rather than retry later with its old expected identity.
		if (error.stage !== "replacement") return false;
		if (isPathFreeReplacementSharingViolation(error)) return true;
	}
	return (
		error instanceof Error &&
		(error.message === "transcript_busy" || error.message === "managed_replace_failed:destination_busy")
	);
}

/**
 * The native replacement refused a path-free Windows sharing violation before renaming anything.
 * Unlike {@link isTranscriptBusyRefusal}, this excludes other busy codes so an asynchronous retry
 * only advances a refusal that can be safely re-proven against the transcript's pre-append identity.
 */
export function isPathFreeSharingViolationRefusal(error: unknown): boolean {
	const cause = refusalCause(error);
	return cause instanceof ManagedReplaceError && isPathFreeReplacementSharingViolation(cause);
}

/** The manager can retry an unpublished staging cleanup without reporting lock contention to SDK callers. */
export function isRetryableTranscriptRefusal(error: unknown): boolean {
	return error instanceof RefusedReplacementCleanupPendingError || isTranscriptBusyRefusal(error);
}

/**
 * The native write gave up waiting for another writer's hold on the transcript, before writing
 * anything: `transcript_busy` from the Linux in-place write, or the exact replacement's
 * `destination_busy` elsewhere.
 */
export function isTranscriptBusy(error: unknown): boolean {
	return isTranscriptBusyRefusal(refusalCause(error));
}

/**
 * The `SessionOwnershipError` behind `error` (the owners directory failed a check, so nothing was
 * opened or written). Show its `operatorMessage`.
 */
export function findSessionOwnershipError(error: unknown): SessionOwnershipError | undefined {
	const cause = refusalCause(error);
	return cause instanceof SessionOwnershipError ? cause : undefined;
}
