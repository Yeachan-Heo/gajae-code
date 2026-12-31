import { SessionManager } from "../session/session-manager";
import { type SessionOwnerSurface, sessionOwnerSurface } from "../session/session-ownership";
import { stagedPublicationOutcomeOf } from "../session/session-storage";

/** Resume candidates for a project and an explicit embedding directory, without claiming either. */
export async function listEmbeddedProjectSessions(input: { cwd: string; agentDir: string; directory: string }) {
	if (!input.directory) throw new Error("An explicit session directory is required");
	if (!input.agentDir) throw new Error("An explicit agent directory is required");
	const [managed, local] = await Promise.all([
		SessionManager.listManagedForResumePickerReadOnly(input.cwd, input.agentDir),
		SessionManager.listForResumePickerReadOnly(input.cwd, input.directory),
	]);
	return { managed, local };
}

/** A destination may exist. Reconcile its inventory before considering a retry. */
export class EmbeddedForkOutcomeUnknownError extends Error {
	constructor(cause: unknown) {
		super("Could not create captured session fork: check the destination before retrying", { cause });
		this.name = "EmbeddedForkOutcomeUnknownError";
	}
}

/** Capture all branches without taking ownership of the source. The caller owns the returned manager. */
export async function forkEmbeddedSession(
	input: {
		file: string;
		cwd: string;
		expectedSourceSessionId?: string;
		owner?: { readonly surface: SessionOwnerSurface };
		beforePublish?: (sessionId: string) => Promise<void>;
	} & ({ directory: string; managed?: false } | { agentDir: string; managed: true }),
): Promise<SessionManager> {
	const managed = input.managed === true;
	if (managed ? !input.agentDir : !input.directory) throw new Error("An explicit fork destination is required");
	if (input.expectedSourceSessionId !== undefined && input.expectedSourceSessionId.length === 0)
		throw new Error("Expected source session id must not be empty");
	const capture = SessionManager.captureTranscriptStrict(input.file);
	if (capture.kind !== "captured") throw new Error("Could not capture source transcript for fork");
	let publicationStarted = false;
	try {
		if (
			input.expectedSourceSessionId !== undefined &&
			input.expectedSourceSessionId !== capture.snapshot.identity.sessionId
		)
			throw new Error("Could not create captured session fork: source session id mismatch before publication", {
				cause: { kind: "error", reason: "identity-mismatch" },
			});
		const destination = managed ? SessionManager.managedDestination(input.cwd, input.agentDir) : input.directory;
		const copied = await SessionManager.forkFromCaptured(
			capture.snapshot,
			input.cwd,
			destination,
			undefined,
			undefined,
			undefined,
			{ surface: input.owner?.surface ?? sessionOwnerSurface() },
			() => {
				publicationStarted = true;
			},
			input.beforePublish,
		).catch((error: unknown) => {
			if (!publicationStarted)
				throw new Error("Could not create captured session fork: destination setup failed before publication", {
					cause: error,
				});
			if (stagedPublicationOutcomeOf(error) === "not_published")
				throw new Error("Could not create captured session fork: destination was not published", {
					cause: error,
				});
			throw new EmbeddedForkOutcomeUnknownError(error);
		});
		if (copied.kind === "forked") return copied.manager;
		// Returned failures before publication (schema, size, or source identity
		// revalidation) leave no destination transcript and are safe to retry.
		if (!publicationStarted)
			throw new Error("Could not create captured session fork: source rejected before publication", {
				cause: copied,
			});
		throw new EmbeddedForkOutcomeUnknownError(copied);
	} finally {
		capture.snapshot.close();
	}
}
