import { AsyncLocalStorage } from "node:async_hooks";
import type { WorkspaceConfinement } from "./workspace-confine";

/**
 * The confinement of the session whose tool call is running, if any.
 *
 * Kept in a zero-dependency leaf module so internal URL handlers and config
 * helpers can inspect active workspace confinement without pulling in
 * `tools/path-utils` or `internal-urls/router`.
 */
const activeConfinement = new AsyncLocalStorage<WorkspaceConfinement>();

/** Run `fn` with `confinement` as the active boundary for tool/path helpers. */
export function runWithWorkspaceConfine<T>(confinement: WorkspaceConfinement, fn: () => T): T {
	return activeConfinement.run(confinement, fn);
}

/** The active session boundary, or `undefined` for an ordinary session. */
export function getActiveWorkspaceConfinement(): WorkspaceConfinement | undefined {
	return activeConfinement.getStore();
}
