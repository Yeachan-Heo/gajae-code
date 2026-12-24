import { AsyncLocalStorage } from "node:async_hooks";

/**
 * In-process per-transcript barrier between identity-bound managed deletion and managed
 * opens/persistence.
 *
 * Same-process session ownership claims are shared, and the open transaction lease is a
 * different lock from deletion's stable-operation lock, so neither serializes a same-process
 * open with a verified delete. A deletion marks the transcript before its final live-owner
 * check and keeps that mark through exact unlink; opens starting while the mark is held are
 * refused, and a deletion waits for opens already in progress before checking live owners.
 * While it waits, an in-flight open may finish its own adoption persistence. Once those opens
 * drain, managed persistence refuses while the deletion owns the transcript so a hydrated
 * manager cannot rewrite a deleted transcript.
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

interface OpenContextEntry {
	active: boolean;
}

const states = new Map<string, BarrierState>();
const openContext = new AsyncLocalStorage<Map<string, OpenContextEntry>>();

function normalizeBarrierKey(key: string): string {
	// Lowercase alone distinguishes final sigma from sigma; uppercase alone misses
	// capital sharp S. Overlap only the synchronization keys, never file authority.
	// Some volumes ignore format characters even after a directory entry disappears.
	return key
		.replace(/\p{Default_Ignorable_Code_Point}/gu, "")
		.normalize("NFC")
		.toLowerCase()
		.toUpperCase()
		.normalize("NFC");
}

function registerOpen(key: string, nested: boolean): () => void {
	if (!nested && states.get(key)?.deleting) throw new ManagedSessionDeletionInProgressError();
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

/**
 * Refuse a persistence write once a verified deletion has drained in-flight opens and owns
 * the transcript through exact unlink. Opens still in progress may finish their own writes;
 * the deletion then observes their live owner before mutating anything.
 */
export function assertNoManagedSessionDeletionInProgress(key: string): void {
	const state = states.get(normalizeBarrierKey(key));
	if (state?.deleting && state.activeOpens === 0) throw new ManagedSessionDeletionInProgressError();
}

/** Register an open from before the transcript is read through manager construction or failure. */
export function enterManagedSessionOpenBarrier(key: string): () => void {
	const normalized = normalizeBarrierKey(key);
	const nested = openContext.getStore()?.get(normalized)?.active === true;
	return registerOpen(normalized, nested);
}

export async function withManagedSessionOpenBarrier<T>(key: string, run: () => T | Promise<T>): Promise<T> {
	const normalized = normalizeBarrierKey(key);
	const parentStore = openContext.getStore();
	const nested = parentStore?.get(normalized)?.active === true;
	const release = registerOpen(normalized, nested);
	const store = new Map(parentStore ?? []);
	let ownedEntry: OpenContextEntry | undefined;
	if (!nested) {
		ownedEntry = { active: true };
		store.set(normalized, ownedEntry);
	}
	try {
		return await openContext.run(store, run);
	} finally {
		if (ownedEntry) ownedEntry.active = false;
		release();
	}
}

/** Acquire the exclusive deletion barrier, waiting for earlier opens to finish before returning. */
export async function acquireManagedSessionDeleteBarrier(key: string): Promise<() => void> {
	const normalized = normalizeBarrierKey(key);
	for (;;) {
		const state = stateFor(normalized);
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
			cleanupState(normalized, state);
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
