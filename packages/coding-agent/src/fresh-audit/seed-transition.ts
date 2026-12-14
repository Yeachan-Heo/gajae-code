import type { ResumeSessionIdentity } from "../sdk/session-readonly/storage";
import type { AgentSession } from "../session/agent-session";
import type { SessionManager } from "../session/session-manager";

/** Only hosts started by the SDK factory require its session_switch handshake. */
export const auditSdkHosts = new WeakMap<
	AgentSession,
	{ sessionId: string; sessionFile: string | undefined; isActive: () => boolean }
>();

export function auditHostMatches(session: AgentSession): boolean {
	const host = auditSdkHosts.get(session);
	return (
		!host ||
		(host.sessionId === session.sessionManager.getSessionId() &&
			host.sessionFile === session.sessionFile &&
			host.isActive())
	);
}

/** Module-private to the restart implementation and AgentSession; not a public newSession option. */
export const freshAuditSeedTransition = Symbol("fresh-audit-seed-transition");

/** Internal receipt from the admitted recovery switch, not a public switchSession option. */
export const freshAuditRecoveryTransition = Symbol("fresh-audit-recovery-transition");

/** Internal admission check shared by audit dispatch and durable audit publication. */
export const assertFreshAuditAdmission = Symbol("assert-fresh-audit-admission");

/** A restart detected that the active transcript no longer matches the loaded runtime. */
export const quarantineFreshAuditAdmission = Symbol("quarantine-fresh-audit-admission");

export interface FreshAuditTransitionIdentity {
	manager: SessionManager;
	sessionId: string;
	sessionFile: string | undefined;
	generation: number;
}

export function captureFreshAuditTransitionIdentity(manager: SessionManager): FreshAuditTransitionIdentity {
	return {
		manager,
		sessionId: manager.getSessionId(),
		sessionFile: manager.getSessionFile(),
		generation: manager.getSessionIdentityGeneration(),
	};
}

export function matchesFreshAuditTransitionIdentity(
	manager: SessionManager,
	identity: FreshAuditTransitionIdentity,
): boolean {
	return (
		manager === identity.manager &&
		manager.getSessionId() === identity.sessionId &&
		manager.getSessionFile() === identity.sessionFile &&
		manager.getSessionIdentityGeneration() === identity.generation
	);
}

export type FreshAuditRecoveryOutcome = "sourceCommitted" | "successorRestored";

export interface FreshAuditRecoveryTransition {
	successor: FreshAuditTransitionIdentity;
	sourceTranscript: ResumeSessionIdentity;
	onOutcome: (kind: FreshAuditRecoveryOutcome, identity: FreshAuditTransitionIdentity) => void;
}
