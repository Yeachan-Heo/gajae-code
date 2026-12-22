import type { HostedSessionSummary } from "../sdk/subsession-service";
import type { ObservableSession } from "./session-observer-registry";

export type HubSessionKind = "Task" | "GJC";
export type HubSessionState =
	| "Running"
	| "Waiting"
	| "Finished"
	| "Error"
	| "Paused"
	| "Closed"
	| "Cancelled"
	| "Offline"
	| "Unavailable";

const SUMMARY_ORDER: readonly HubSessionState[] = [
	"Running",
	"Waiting",
	"Finished",
	"Error",
	"Paused",
	"Closed",
	"Cancelled",
	"Offline",
	"Unavailable",
];

export function taskHubState(status: ObservableSession["status"]): HubSessionState {
	switch (status) {
		case "active":
			return "Running";
		case "paused":
			return "Paused";
		case "completed":
			return "Finished";
		case "failed":
			return "Error";
		case "aborted":
			return "Cancelled";
	}
}

export function hostedHubState(hostState: HostedSessionSummary["hostState"], running = false): HubSessionState {
	switch (hostState) {
		case "open":
			return running ? "Running" : "Waiting";
		case "closing":
			return "Waiting";
		case "closed":
			return "Closed";
		case "offline":
			return "Offline";
		case "uncertain":
		case "unavailable":
			return "Unavailable";
	}
}

export function summarizeHubStates(states: readonly HubSessionState[]): string {
	const counts = new Map<HubSessionState, number>();
	for (const state of states) counts.set(state, (counts.get(state) ?? 0) + 1);
	const parts = SUMMARY_ORDER.filter(state => (counts.get(state) ?? 0) > 0).map(
		state => `${state} ${counts.get(state)}`,
	);
	return parts.length > 0 ? parts.join(" · ") : "No child sessions";
}

export function hubAttentionCount(states: readonly HubSessionState[]): number {
	let count = 0;
	for (const state of states) if (state === "Error" || state === "Unavailable") count++;
	return count;
}

export function isTerminalHubState(state: HubSessionState): boolean {
	return state === "Finished" || state === "Error" || state === "Closed" || state === "Cancelled";
}
