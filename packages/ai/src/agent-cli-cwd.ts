/** Why an agent CLI may not start in `cwd`, or `undefined` when it may. */
export type AgentCliCwdGuard = (cwd: string) => string | undefined;

let guard: AgentCliCwdGuard | undefined;

/** Set the host's check for the directory an agent CLI (Devin, Antigravity) starts in. */
export function setAgentCliCwdGuard(next: AgentCliCwdGuard): void {
	guard = next;
}

/** Throw when the host does not allow an agent CLI to start in `cwd`. */
export function assertAgentCliCwd(cwd: string): void {
	const refusal = guard?.(cwd);
	if (refusal) throw new Error(refusal);
}

let credentialCwd: (() => string) | undefined;

/** Set the host's choice of directory for configured credential helpers. */
export function setCredentialHelperCwd(next: () => string): void {
	credentialCwd = next;
}

/**
 * Where a configured credential helper (AWS `credential_process`, a Google executable
 * source) starts. It may load code or configuration from its working directory.
 */
export function credentialHelperCwd(): string {
	return credentialCwd?.() ?? process.cwd();
}
