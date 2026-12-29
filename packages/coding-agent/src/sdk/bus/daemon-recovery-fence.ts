/**
 * Durable cross-process fence for daemon startup across retirement and binary
 * replacement.
 *
 * The notification recovery intent is written before pre-update retirement
 * stops daemons and is only consumed after the installed runtime completes
 * full recovery. Normal daemon startup (including a concurrent ensure or
 * reload from a still-running session host) must not publish a new owner while
 * that intent is pending, or an opt-out-blind generation could be serving
 * during the replacement. Full recovery's own restart stage is the sole
 * authorized starter: it runs with an internal process-environment grant, and
 * each spawned daemon clears that grant before its descendants can inherit it.
 */
import * as fs from "node:fs/promises";
import { daemonPaths } from "./daemon-paths";

/** Internal process-tree grant for the full-recovery restart stage only. */
export const DAEMON_RECOVERY_RESTART_ENV = "GJC_INTERNAL_DAEMON_RECOVERY_RESTART";

export function isDaemonRecoveryRestartAuthorized(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[DAEMON_RECOVERY_RESTART_ENV] === "1";
}

export async function hasPendingDaemonRetirement(agentDir: string): Promise<boolean> {
	try {
		await fs.access(daemonPaths(agentDir).recoveryIntent);
		return true;
	} catch {
		return false;
	}
}

export async function isDaemonStartupFenced(agentDir: string): Promise<boolean> {
	if (isDaemonRecoveryRestartAuthorized()) return false;
	return await hasPendingDaemonRetirement(agentDir);
}

export async function withDaemonRecoveryRestartAuthorization<T>(operation: () => Promise<T>): Promise<T> {
	const previous = process.env[DAEMON_RECOVERY_RESTART_ENV];
	process.env[DAEMON_RECOVERY_RESTART_ENV] = "1";
	try {
		return await operation();
	} finally {
		if (previous === undefined) delete process.env[DAEMON_RECOVERY_RESTART_ENV];
		else process.env[DAEMON_RECOVERY_RESTART_ENV] = previous;
	}
}
