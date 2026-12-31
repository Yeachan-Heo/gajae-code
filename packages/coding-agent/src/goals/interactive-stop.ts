import type { AgentSession } from "../session/agent-session";

// Host-private: neither the factory nor its scoped stop closure is a session property.
type CaptureStop = () => (onValidated?: () => void) => Promise<unknown>;
const bindings = new WeakMap<AgentSession, CaptureStop>();

export function bindInteractiveGoalStop(session: AgentSession, capture: CaptureStop): void {
	bindings.set(session, capture);
}

export async function confirmInteractiveGoalStop(
	getSession: () => AgentSession,
	confirm: () => Promise<boolean>,
	onValidated?: () => void,
) {
	const session = getSession();
	const stop = bindings.get(session)?.();
	if (!stop) throw new Error("Interactive goal stop is unavailable.");
	if (!(await confirm())) return undefined;
	if (getSession() !== session) throw new Error("Goal stop session changed. Confirm again.");
	return stop(onValidated);
}
