import { expect, test } from "bun:test";
import { findSessionOwnershipError, isTranscriptBusy, SessionOwnershipError } from "../src/sdk";
import { ManagedCommittedMutationError } from "../src/session/internal/managed-session-storage";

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
