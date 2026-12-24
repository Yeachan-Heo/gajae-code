/**
 * In-process per-transcript barrier between identity-bound managed deletion and managed
 * opens/persistence.
 *
 * Same-process session ownership claims are shared, and the open transaction lease is a
 * different lock from deletion's stable-operation lock, so neither serializes a same-process
 * open with a verified delete. A deletion marks the transcript before its final live-owner
 * check and keeps that mark through exact unlink; opens starting while the mark is held are
 * refused, and a deletion waits for opens already in progress before checking live owners.
 * Managed persistence refuses while the mark is held so a hydrated manager cannot rewrite a
 * deleted transcript.
 */
export class ManagedSessionDeletionInProgressError extends Error {
	readonly code = "session_deleting";

	constructor() {
		super("Managed session deletion is in progress.");
		this.name = "ManagedSessionDeletionInProgressError";
	}
}

interface BarrierState {
	deleting: boolean;
	activeOpens: number;
	waiters: Array<() => void>;
}

const states = new Map<string, BarrierState>();

function stateFor(key: string): BarrierState {
	let state = states.get(key);
	if (!state) {
		state = { deleting: false, activeOpens: 0, waiters: [] };
		states.set(key, state);
	}
	return state;
}

function wakeWaiters(state: BarrierState): void {
	const waiters = state.waiters.splice(0);
	for (const wake of waiters) wake();
}

function cleanupState(key: string, state: BarrierState): void {
	if (!state.deleting && state.activeOpens === 0 && state.waiters.length === 0) states.delete(key);
}

async function waitForBarrierChange(state: BarrierState): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	state.waiters.push(resolve);
	await promise;
}

/** Refuse a managed open or persistence write while a verified deletion owns the barrier. */
export function assertNoManagedSessionDeletionInProgress(key: string): void {
	if (states.get(key)?.deleting) throw new ManagedSessionDeletionInProgressError();
}

/** Register an open from before the transcript is read through manager construction or failure. */
export function enterManagedSessionOpenBarrier(key: string): () => void {
	assertNoManagedSessionDeletionInProgress(key);
	const state = stateFor(key);
	state.activeOpens += 1;
	let released = false;
	return () => {
		if (released) return;
		released = true;
		state.activeOpens -= 1;
		if (state.activeOpens === 0) wakeWaiters(state);
		cleanupState(key, state);
	};
}

export async function withManagedSessionOpenBarrier<T>(key: string, run: () => T | Promise<T>): Promise<T> {
	const release = enterManagedSessionOpenBarrier(key);
	try {
		return await run();
	} finally {
		release();
	}
}

/** Acquire the exclusive deletion barrier, waiting for earlier opens to finish before returning. */
export async function acquireManagedSessionDeleteBarrier(key: string): Promise<() => void> {
	for (;;) {
		const state = stateFor(key);
		if (state.deleting) {
			await waitForBarrierChange(state);
			continue;
		}
		state.deleting = true;
		while (state.activeOpens > 0) await waitForBarrierChange(state);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			state.deleting = false;
			wakeWaiters(state);
			cleanupState(key, state);
		};
	}
}

export async function withManagedSessionDeleteBarrier<T>(key: string, run: () => T | Promise<T>): Promise<T> {
	const release = await acquireManagedSessionDeleteBarrier(key);
	try {
		return await run();
	} finally {
		release();
	}
}
