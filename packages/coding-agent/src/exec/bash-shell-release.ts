import { dlopen, FFIType } from "bun:ffi";
import type { NativeProcessObservation } from "@gajae-code/natives";

/**
 * A POSIX session that a normally completed command created, or may still create,
 * with `setsid()`.
 *
 * Detaching into a new session is how a command daemonizes on purpose (for
 * example `git gc --auto` with `gc.autoDetach`). Once the command has completed
 * normally, the shell no longer owns the sessions its processes detach into and
 * shell cleanup must not kill their members.
 *
 * `id` is the session id, which is the pid of the process that calls `setsid()`.
 * Every process of the completed run is released under its own pid, so a session it
 * starts after the run completed is covered too. `leaderIncarnation` pins that
 * leader: `null` when it had already exited when the session was released.
 */
export type ReleasedSession = { id: number; leaderIncarnation: string | null };

/**
 * Whether `sessionId` still names a released session.
 *
 * The kernel does not reuse a pid while a session with that id has members, so a
 * session whose leader is gone can only be the released one. A present leader must
 * be the exact released incarnation; any other incarnation means the old session
 * died and an unrelated process reused the pid for a new session. An inconclusive
 * leader lookup fails closed, so the session is treated as owned.
 *
 * A process released under its own pid that exits without calling `setsid()` frees
 * that pid. If a later owned process reuses it, starts a session and exits while
 * members remain, that session also reads as released; the leader is gone, so its
 * identity can no longer be told apart.
 */
export function isReleasedSession(
	sessionId: number,
	released: ReadonlyMap<number, ReleasedSession>,
	observeLeader: (pid: number) => Pick<NativeProcessObservation, "status" | "incarnation">,
): boolean {
	const session = released.get(sessionId);
	if (!session) return false;
	const leader = observeLeader(sessionId);
	if (leader.status === "absent") return true;
	return leader.status === "present" && leader.incarnation === session.leaderIncarnation;
}

/** `getsid(2)` reader: the session id of `pid`, or -1 when it cannot be read. */
export type SessionIdReader = { sessionIdOf(pid: number): number; close(): void };

export function openSessionIdReader(): SessionIdReader | undefined {
	const library =
		process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : process.platform === "linux" ? "libc.so.6" : "";
	if (!library) return undefined;
	try {
		const libc = dlopen(library, { getsid: { args: [FFIType.i32], returns: FFIType.i32 } });
		return {
			sessionIdOf: pid => libc.symbols.getsid(pid),
			close: () => libc.close(),
		};
	} catch {
		return undefined;
	}
}
