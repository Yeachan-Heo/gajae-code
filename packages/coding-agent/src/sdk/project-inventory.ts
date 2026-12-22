import { SessionManager } from "../session/session-manager";
import { type SessionOwnerSurface, sessionOwnerSurface } from "../session/session-ownership";

/** Resume candidates for a project and an explicit embedding directory, without claiming either. */
export async function listEmbeddedProjectSessions(input: { cwd: string; agentDir: string; directory: string }) {
	if (!input.directory) throw new Error("An explicit session directory is required");
	const [managed, local] = await Promise.all([
		SessionManager.listManagedForResumePickerReadOnly(input.cwd, input.agentDir),
		SessionManager.listForResumePickerReadOnly(input.cwd, input.directory),
	]);
	return { managed, local };
}

/** Capture all branches without taking ownership of the source. The caller owns the returned manager. */
export async function forkEmbeddedSession(
	input: { file: string; cwd: string; owner?: { readonly surface: SessionOwnerSurface } } & (
		| { directory: string }
		| { agentDir: string; managed: true }
	),
): Promise<SessionManager> {
	const managed = "managed" in input;
	if (managed ? input.managed !== true || !input.agentDir : !input.directory)
		throw new Error("An explicit fork destination is required");
	const capture = SessionManager.captureTranscriptStrict(input.file);
	if (capture.kind !== "captured") throw new Error("Could not capture source transcript for fork");
	try {
		const destination = managed ? SessionManager.managedDestination(input.cwd, input.agentDir) : input.directory;
		const copied = await SessionManager.forkFromCaptured(
			capture.snapshot,
			input.cwd,
			destination,
			undefined,
			undefined,
			undefined,
			{ surface: input.owner?.surface ?? sessionOwnerSurface() },
		);
		if (copied.kind !== "forked") throw new Error("Could not create captured session fork");
		return copied.manager;
	} finally {
		capture.snapshot.close();
	}
}
