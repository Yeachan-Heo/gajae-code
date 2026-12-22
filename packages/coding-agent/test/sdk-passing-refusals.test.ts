import { expect, test } from "bun:test";
import { findSessionOwnershipError, isTranscriptBusy, SessionOwnershipError } from "../src/sdk";
import {
	ManagedCommittedMutationError,
	ManagedReplaceError,
	RefusedReplacementCleanupPendingError,
} from "../src/session/internal/managed-session-storage";
import { SessionStorageExactReplacementBusyError } from "../src/session/session-storage";

test("isTranscriptBusy finds a busy refusal itself or purely re-raised, never behind a failure of its own", () => {
	const busy = new Error("transcript_busy");
	expect(isTranscriptBusy(busy)).toBe(true);
	expect(isTranscriptBusy(new Error("managed_replace_failed:destination_busy"))).toBe(true);
	// A wrapper that only re-raises it (as a failed append's persistence error does) is the refusal.
	expect(isTranscriptBusy(new Error("transcript_busy", { cause: busy }))).toBe(true);
	expect(isTranscriptBusy(reraisedDeep(busy, 5))).toBe(true);
	// A wrapper with its own failure is that failure: undoing the write lost the session's order.
	expect(isTranscriptBusy(new Error("Session append rollback lost resident ordering.", { cause: busy }))).toBe(false);
	// A tool-output prune whose rollback also failed: the live context no longer matches the transcript.
	expect(isTranscriptBusy(new AggregateError([busy, new Error("rollback failed")]))).toBe(false);
	// A write that may have landed is not a refusal to retry.
	expect(isTranscriptBusy(new ManagedCommittedMutationError("append", busy))).toBe(false);
	expect(isTranscriptBusy(new Error("managed_append_identity_mismatch"))).toBe(false);
	// A busy message does not turn an aggregate or an uncertain write it wraps into a refusal.
	expect(isTranscriptBusy(new Error("transcript_busy", { cause: new AggregateError([busy]) }))).toBe(false);
	expect(
		isTranscriptBusy(
			new Error("transcript_busy", {
				cause: new AggregateError([busy, new Error("rollback failed")], "transcript_busy"),
			}),
		),
	).toBe(false);
	expect(
		isTranscriptBusy(new Error("transcript_busy", { cause: new ManagedCommittedMutationError("append", busy) })),
	).toBe(false);
	expect(
		isTranscriptBusy(
			new Error("managed_replace_failed:destination_busy", {
				cause: new ManagedCommittedMutationError("replace", busy),
			}),
		),
	).toBe(false);
});

test("isTranscriptBusy reuses the session manager's busy types without widening them", () => {
	expect(isTranscriptBusy(new SessionStorageExactReplacementBusyError("/tmp/session.jsonl"))).toBe(true);
	expect(
		isTranscriptBusy(new ManagedReplaceError({ ok: false, code: "destination_busy" }, "receipt", "replacement")),
	).toBe(true);
	expect(
		isTranscriptBusy(new ManagedReplaceError({ ok: false, code: "sharing_violation" }, "receipt", "replacement")),
	).toBe(true);
	// A sharing violation with a retained path, or a receipt-cleanup failure, may have published.
	expect(
		isTranscriptBusy(
			new ManagedReplaceError(
				{ ok: false, code: "sharing_violation", detachedPath: "/tmp/detached" },
				"receipt",
				"replacement",
			),
		),
	).toBe(false);
	expect(
		isTranscriptBusy(new ManagedReplaceError({ ok: false, code: "destination_busy" }, "receipt", "receipt_cleanup")),
	).toBe(false);
	// Receipt cleanup can fail after the replacement was already published, so retrying with the old
	// expected identity is unsafe.
	expect(isTranscriptBusy(new Error("managed_replace_receipt_cleanup_pending:io_error"))).toBe(false);
	// Only the typed refusal for an unpublished staging copy is retryable, including through pure re-raises.
	expect(isTranscriptBusy(new RefusedReplacementCleanupPendingError())).toBe(true);
	expect(isTranscriptBusy(reraisedDeep(new RefusedReplacementCleanupPendingError(), 3))).toBe(true);
	expect(isTranscriptBusy(new Error("wrapper", { cause: new RefusedReplacementCleanupPendingError() }))).toBe(false);
	expect(isTranscriptBusy(new Error("managed_replace_identity_mismatch"))).toBe(false);
});

test("findSessionOwnershipError finds a failed ownership check itself or purely re-raised", () => {
	const failed = new SessionOwnershipError("owners_directory_unsafe");
	expect(findSessionOwnershipError(failed)).toBe(failed);
	expect(findSessionOwnershipError(reraisedDeep(failed, 5))).toBe(failed);
	expect(findSessionOwnershipError(new Error("owners_directory_unsafe", { cause: failed }))).toBe(failed);
	expect(findSessionOwnershipError(new Error("Prompt failed"))).toBeUndefined();
	// Behind a failure of its own, or beside another failure, it is not the whole story.
	expect(findSessionOwnershipError(new Error("rollback failed", { cause: failed }))).toBeUndefined();
	expect(
		findSessionOwnershipError(new AggregateError([new Error("prune failed"), failed], "prune and rollback failed")),
	).toBeUndefined();
	expect(findSessionOwnershipError(new ManagedCommittedMutationError("append", failed))).toBeUndefined();
	expect(findSessionOwnershipError(new Error("prompt failed", { cause: uncertain() }))).toBeUndefined();
	// A failed cleanup beside it, even when the aggregate re-uses the refusal's message and cause.
	expect(
		findSessionOwnershipError(
			new AggregateError([failed, new Error("cleanup failed")], failed.message, { cause: failed }),
		),
	).toBeUndefined();
});

/** A write whose outcome is uncertain: the store found the transcript changed after writing. */
function uncertain(): ManagedCommittedMutationError {
	return new ManagedCommittedMutationError("append", new Error("identity_changed_after_write"));
}

/** `error` re-raised `depth` times, each wrapper keeping its message and naming the next as its `cause`. */
function reraisedDeep(error: Error, depth: number): Error {
	let outer = error;
	for (let level = 0; level < depth; level++) outer = new Error(error.message, { cause: outer });
	return outer;
}
