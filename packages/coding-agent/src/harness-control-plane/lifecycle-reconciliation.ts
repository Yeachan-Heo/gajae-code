import { type Observation, SESSION_SCHEMA_VERSION, type SessionState } from "./types";

export const OWNER_STARTUP_BLOCKER = "owner-died-before-first-prompt";
export const DISPATCH_UNKNOWN_BLOCKER = "dispatch-outcome-unknown";
export const DISPATCH_TARGET_BLOCKER = "dispatch-target-mismatch";
export const PROMPT_FAILED_BLOCKER = "prompt-failed";

export interface CompletedTerminalEvent {
	cursor: number;
	createdAt: string;
	kind: string;
}

export function isOwnerLivenessBlocker(blocker: string): boolean {
	return blocker === "detached-owner-not-live" || blocker.startsWith("owner-vanished:");
}

export function hasOwnerNeverStartedProof(state: SessionState): boolean {
	return (
		state.ownerNeverStarted === true &&
		(state.lifecycle === "started" || state.lifecycle === "observing") &&
		state.pendingDispatch === undefined &&
		!state.promptDispatchPending &&
		!state.promptStartPending &&
		state.promptCommandId == null &&
		state.promptDigest === undefined &&
		state.completionEventId === undefined &&
		!state.blockers.includes(DISPATCH_UNKNOWN_BLOCKER) &&
		!state.blockers.includes(DISPATCH_TARGET_BLOCKER) &&
		!state.blockers.includes(PROMPT_FAILED_BLOCKER)
	);
}

export function isLegacyAmbiguousDispatchState(state: SessionState): boolean {
	if (hasOwnerNeverStartedProof(state)) return false;
	if (state.schemaVersion >= SESSION_SCHEMA_VERSION) return false;
	if (state.pendingDispatch) return false;
	if (
		state.lifecycle !== "started" &&
		state.lifecycle !== "observing" &&
		state.lifecycle !== "submitted" &&
		state.lifecycle !== "blocked"
	)
		return false;
	if (state.lifecycle === "blocked" && state.blockers.some(blocker => !isOwnerLivenessBlocker(blocker))) return false;
	return (
		!state.blockers.includes(DISPATCH_UNKNOWN_BLOCKER) &&
		!state.blockers.includes(DISPATCH_TARGET_BLOCKER) &&
		!state.blockers.includes(PROMPT_FAILED_BLOCKER)
	);
}

/** Preserves the fence when owner-vanished recovery makes a legacy state submit-ready. */
export function applyLegacyAmbiguousDispatchFence(state: SessionState): boolean {
	if (!isLegacyAmbiguousDispatchState(state)) return false;
	state.schemaVersion = SESSION_SCHEMA_VERSION;
	if (state.lifecycle !== "completed" && state.lifecycle !== "retired") state.lifecycle = "blocked";
	state.blockers = [
		...new Set([
			...state.blockers.filter(
				blocker => blocker !== DISPATCH_UNKNOWN_BLOCKER && blocker !== DISPATCH_TARGET_BLOCKER,
			),
			DISPATCH_UNKNOWN_BLOCKER,
		]),
	];
	return true;
}

export function needsVanishedOwnerBlock(
	state: SessionState,
	observation: Observation,
	completedTerminal: CompletedTerminalEvent | null,
	ownerLossEstablished = true,
): boolean {
	if (!ownerLossEstablished) return false;
	if (observation.ownerLive || state.lifecycle !== "observing") return false;
	if (completedTerminal || observation.observedSignals.includes("completed")) return false;
	return observation.observedSignals.some(
		signal => signal === "prompt-accepted" || signal === "tool-call" || signal === "streaming",
	);
}

export async function reconcileOwnerLifecycle(input: {
	state: SessionState;
	observation: Observation;
	completedTerminal: CompletedTerminalEvent | null;
	startupBlocked: boolean;
	/** False when lease evidence still shows a live owner, so vanished-owner loss is not established. */
	ownerLossEstablished?: boolean;
	persist: (state: SessionState) => Promise<void>;
	nowIso: () => string;
}): Promise<SessionState> {
	const { state, observation, completedTerminal } = input;
	const ownerLossEstablished = input.ownerLossEstablished ?? true;
	if (
		completedTerminal &&
		!observation.ownerLive &&
		ownerLossEstablished &&
		observation.gitDelta === "clean" &&
		state.lifecycle !== "completed" &&
		state.lifecycle !== "retired"
	) {
		state.lifecycle = "completed";
		state.blockers = state.blockers.filter(blocker => !isOwnerLivenessBlocker(blocker));
		state.updatedAt = input.nowIso();
		await input.persist(state);
	}
	if (needsVanishedOwnerBlock(state, observation, completedTerminal, ownerLossEstablished)) {
		const blocker = `owner-vanished:${observation.gitDelta}`;
		state.lifecycle = "blocked";
		state.blockers = state.blockers.includes(blocker) ? state.blockers : [...state.blockers, blocker];
		state.updatedAt = input.nowIso();
		await input.persist(state);
	}
	if (input.startupBlocked && state.lifecycle !== "completed" && state.lifecycle !== "retired") {
		state.lifecycle = "blocked";
		state.blockers = state.blockers.includes(OWNER_STARTUP_BLOCKER)
			? state.blockers
			: [...state.blockers, OWNER_STARTUP_BLOCKER];
		state.updatedAt = input.nowIso();
		await input.persist(state);
	}
	return state;
}
