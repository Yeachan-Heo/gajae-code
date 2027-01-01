import { dlopen, FFIType } from "bun:ffi";
import type { Process as NativeProcess } from "@gajae-code/natives";

/**
 * A process that belonged to a shell when one of its commands completed normally.
 *
 * Detaching into a new session (`setsid()`) is how a command daemonizes on purpose
 * (for example `git gc --auto` with `gc.autoDetach`). Once the command has completed
 * normally, the shell no longer owns the sessions these processes are in, or move
 * into later, and shell cleanup must not kill their members. `incarnation` pins the
 * process so a reused pid is never mistaken for it.
 */
export type ReleasedProcess = { pid: number; incarnation: string };

export type ReleaseProbe = {
	/** `getsid(2)`: the session id of `pid`, or a value `<= 0` when it cannot be read. */
	sessionIdOf(pid: number): number;
	/** The current incarnation of `pid`, or `undefined` when it is gone or unreadable. */
	incarnationOf(pid: number): string | undefined;
};

/**
 * The pids among `candidates` that cleanup must spare: those whose session is not
 * the shell's and currently has a released process, still the pinned incarnation,
 * as a member.
 *
 * A session id is only trusted while a released process is alive in it. While any
 * member is alive the kernel does not reuse that id, and a session can only gain
 * members by inheritance from its existing members, so such a session can only have
 * been created by a process of a completed run. A session whose released members
 * have all exited is no longer distinguishable from a later session on a reused id,
 * so its remaining members fail closed and are killed.
 *
 * Every candidate's session is read before the released processes are checked, so a
 * released process found in that session afterwards proves the session the
 * candidate was read in. A candidate is spared only while its pid still names the
 * candidate's incarnation.
 */
export function selectReleasedPids(
	candidates: Iterable<ReleasedProcess>,
	released: Iterable<ReleasedProcess>,
	shellSessionId: number,
	probe: ReleaseProbe,
): Set<number> {
	const detached: Array<{ candidate: ReleasedProcess; sessionId: number }> = [];
	for (const candidate of candidates) {
		const sessionId = probe.sessionIdOf(candidate.pid);
		if (sessionId > 0 && sessionId !== shellSessionId) detached.push({ candidate, sessionId });
	}
	const spared = new Set<number>();
	if (detached.length === 0) return spared;
	const releasedSessions = new Set<number>();
	for (const member of released) {
		const sessionId = probe.sessionIdOf(member.pid);
		if (sessionId <= 0 || sessionId === shellSessionId) continue;
		// getsid read a bare pid; it only names this released process while the incarnation still matches.
		if (probe.incarnationOf(member.pid) === member.incarnation) releasedSessions.add(sessionId);
	}
	for (const { candidate, sessionId } of detached) {
		if (releasedSessions.has(sessionId) && probe.incarnationOf(candidate.pid) === candidate.incarnation)
			spared.add(candidate.pid);
	}
	return spared;
}

/** Process operations {@link signalOwnedProcessAlone} needs, injectable for tests. */
export type SignalOwnedProcessDeps = {
	/** Current kernel incarnation of a pid, or undefined when it is gone or unreadable. */
	incarnationOf: (pid: number) => string | undefined;
	/** Raw signal by pid; throws when delivery fails. */
	killPid: (pid: number, signal: NodeJS.Signals) => void;
};

/**
 * SIGKILL one owned process without touching its descendants, and only while `pid`
 * still names the incarnation that was recorded as owned.
 *
 * Guardian cleanup and the supervisor's Linux subreaper reap use this instead of
 * `killTree` whenever something is spared (a released session, the darwin SDK
 * broker): `killTree` walks ppid descendants and would reach a spared process below
 * an owned one. Darwin has no atomic
 * "signal iff start time matches" primitive, so `signalRoot` fails closed there
 * today; it is tried first so this picks up an identity-bound signal if the platform
 * ever gains one. The fallback re-reads the incarnation right before a raw `kill(2)`.
 * That is the same check-then-kill race the native `killTree` accepts per node on
 * darwin (slightly wider here because of the JS and napi hop), and narrower than
 * `killTree`'s unchecked process-group signal, which this path replaces. The
 * `signalRoot` rule against raw-pid fallback covers broker retirement, where failing
 * closed just spares the broker; here and in session.close (`signalVerifiedSession`)
 * failing closed would leak an owned process.
 * Returns whether a signal was delivered.
 */
export function signalOwnedProcessAlone(
	owned: Pick<NativeProcess, "pid" | "incarnation" | "signalRoot">,
	deps: SignalOwnedProcessDeps,
): boolean {
	try {
		if (owned.signalRoot(9)) return true;
	} catch {}
	if (deps.incarnationOf(owned.pid) !== owned.incarnation) return false;
	try {
		deps.killPid(owned.pid, "SIGKILL");
		return true;
	} catch {
		return false;
	}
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
