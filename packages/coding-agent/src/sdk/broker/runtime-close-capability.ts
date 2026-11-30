import { randomBytes } from "node:crypto";

/**
 * Process-local marker that lets the Broker close one session of a process that
 * owns it in place, through that session's endpoint.
 *
 * A Broker-launched host proves Broker routing with its `GJC_LIFECYCLE_REQUEST_ID`,
 * and the Broker closes it by closing the process. A process that serves several
 * sessions to an in-process owner (an application embedding the SDK, such as the
 * desktop app) must never be signalled for one of them: its owner answers the
 * close itself and lets go of that session only. Such a process opts in
 * (`enableOwnerRoutedSessionClose`), then publishes this marker in its own
 * `host_registered` index rows, and its endpoint gate accepts it. Like the abort
 * marker, it never leaves the index or the runtime.
 */
let mintedCapability: string | undefined;
let ownerRouted = false;

/** True when this process is a Broker-launched lifecycle host. */
function hasLifecycleRequest(): boolean {
	const lifecycleRequestId = process.env.GJC_LIFECYCLE_REQUEST_ID;
	return typeof lifecycleRequestId === "string" && lifecycleRequestId.length > 0;
}

/**
 * Called by an owner that answers a Broker close of its sessions in place. A
 * lifecycle host never opts in: the Broker closes it by its lifecycle request.
 */
export function enableOwnerRoutedSessionClose(): void {
	if (!hasLifecycleRequest()) ownerRouted = true;
}

/** The marker this process publishes in its own endpoint registrations, minted on first use. */
export function publishableRuntimeCloseCapability(): string | undefined {
	if (!ownerRouted || hasLifecycleRequest()) return undefined;
	mintedCapability ??= randomBytes(32).toString("base64url");
	return mintedCapability;
}

/** The marker this process has already published, if any; the close gate accepts only that. */
export function publishedRuntimeCloseCapability(): string | undefined {
	return ownerRouted && !hasLifecycleRequest() ? mintedCapability : undefined;
}
