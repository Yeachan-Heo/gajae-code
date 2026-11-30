import { randomBytes } from "node:crypto";

/**
 * Process-local marker that lets the Broker close one session of a process that
 * owns it in place, through that session's endpoint.
 *
 * A Broker-launched host proves Broker routing with its `GJC_LIFECYCLE_REQUEST_ID`,
 * and the Broker closes it by closing the process. A process that serves several
 * sessions to an in-process owner (an application embedding the SDK, such as the
 * desktop app) must never be signalled for one of them: its owner answers the
 * close itself and lets go of that session only. Each session whose owner does so
 * is registered here (`registerOwnerRoutedSession`); only those sessions' own
 * `host_registered` index rows publish the marker, and the endpoint gate accepts
 * it. Like the abort marker, it never leaves the index or the runtime.
 */
let mintedCapability: string | undefined;
/** The sessions whose owner answers a Broker close in place, by their current session id. */
const ownerRoutedSessions = new Set<() => string>();

/** True when this process is a Broker-launched lifecycle host. */
function hasLifecycleRequest(): boolean {
	const lifecycleRequestId = process.env.GJC_LIFECYCLE_REQUEST_ID;
	return typeof lifecycleRequestId === "string" && lifecycleRequestId.length > 0;
}

/**
 * Registers a session whose owner answers a Broker close of it in place; `sessionId` reads the
 * session's current id (it follows a switch). Returns the unregistration. A lifecycle host never
 * registers: the Broker closes it by its lifecycle request.
 */
export function registerOwnerRoutedSession(sessionId: () => string): () => void {
	if (hasLifecycleRequest()) return () => {};
	ownerRoutedSessions.add(sessionId);
	return () => {
		ownerRoutedSessions.delete(sessionId);
	};
}

/** Whether the session with this id answers a Broker close in place (its owner registered it). */
export function isOwnerRoutedSession(sessionId: string): boolean {
	if (hasLifecycleRequest()) return false;
	for (const current of ownerRoutedSessions) if (current() === sessionId) return true;
	return false;
}

/** The marker a registered session publishes in its own endpoint registration, minted on first use. */
export function publishableRuntimeCloseCapability(sessionId: string): string | undefined {
	if (!isOwnerRoutedSession(sessionId)) return undefined;
	mintedCapability ??= randomBytes(32).toString("base64url");
	return mintedCapability;
}

/** The marker this process has already published, if any; the close gate accepts only that. */
export function publishedRuntimeCloseCapability(): string | undefined {
	return hasLifecycleRequest() ? undefined : mintedCapability;
}
