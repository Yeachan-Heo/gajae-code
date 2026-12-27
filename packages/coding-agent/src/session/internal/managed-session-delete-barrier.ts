import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as path from "node:path";
import { windowsTranscriptShortName } from "./managed-session-short-name";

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
	readonly folded: string;
	shortName?: string;
	deletingPath?: string;
	activeOpens: number;
	waiters: Array<() => void>;
}

interface OpenContextEntry {
	active: boolean;
}

const states = new Map<string, BarrierState>();
const openContext = new AsyncLocalStorage<Map<string, OpenContextEntry>>();

function foldSpelling(key: string): string {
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

/** Folding is only a candidate lookup. Distinct live entries must remain independent. */
function distinctEntries(left: string, right: string): boolean {
	try {
		const a = fs.lstatSync(left, { bigint: true, throwIfNoEntry: false });
		const b = fs.lstatSync(right, { bigint: true, throwIfNoEntry: false });
		if (a && b && (!a.isFile() || !b.isFile() || (a.dev === b.dev && a.ino === b.ino))) return false;
		// After unlink, a surviving case-sensitive sibling still resolves while the
		// deleted spelling does not. Recheck the first lookup to avoid treating a
		// replacement or unlink between probes as proof of distinct spellings.
		if (!(a ?? b)?.isFile()) return false;
		const again = fs.lstatSync(left, { bigint: true, throwIfNoEntry: false });
		return a ? a.dev === again?.dev && a.ino === again?.ino : again === undefined;
	} catch {
		// A failed probe cannot prove that two folded spellings are independent.
		return false;
	}
}

function normalizeBarrierKey(key: string, shortName?: string): string {
	if (states.size === 0) return key;
	const folded = foldSpelling(key);
	// Check every captured short name before any lexical or missing-file
	// heuristic. An unrelated earlier open must never mask an active deletion.
	if (process.platform === "win32") {
		for (const [active, state] of states) {
			if (state.shortName === folded || state.deletingPath === key) return active;
		}
	}
	if (states.has(key)) return key;
	let openMatch: string | undefined;
	for (const [active, state] of states) {
		if (state.folded === shortName) return active;
		const target = state.deletingPath ?? active;
		if (
			(state.folded === folded || (target !== active && foldSpelling(target) === folded)) &&
			!distinctEntries(target, key)
		) {
			if (state.deletingPath !== undefined) return active;
			openMatch = active;
			continue;
		}
		// An unavailable Win32 short-name lookup must not allow an already removed
		// alias to be recreated. A managed .jsonl name is never itself an 8.3 leaf.
		if (
			process.platform === "win32" &&
			!state.shortName &&
			!shortName &&
			foldSpelling(path.dirname(active)) === foldSpelling(path.dirname(key))
		) {
			const short = /^[^.]{1,8}(?:\.[^.]{1,3})?$/u;
			if (short.test(path.basename(key)) || short.test(path.basename(active))) {
				// Once the target is unlinked, a distinct live sibling must remain
				// usable. A missing candidate could still be the deleted alias.
				const uncertain = !distinctEntries(target, key) || !fs.existsSync(key);
				if (state.deletingPath !== undefined) {
					if (uncertain) return active;
				} else if (uncertain || !fs.existsSync(active)) {
					openMatch ??= active;
				}
			}
		}
	}
	return openMatch ?? key;
}

function registerOpen(key: string, nested: boolean): () => void {
	if (!nested && states.get(key)?.deletingPath !== undefined) throw new ManagedSessionDeletionInProgressError();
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
		state = { folded: foldSpelling(key), activeOpens: 0, waiters: [] };
		states.set(key, state);
	}
	return state;
}

function wakeWaiters(state: BarrierState): void {
	const waiters = state.waiters.splice(0);
	for (const wake of waiters) wake();
}

function cleanupState(key: string, state: BarrierState): void {
	if (state.deletingPath === undefined && state.activeOpens === 0 && state.waiters.length === 0) states.delete(key);
}

async function waitForBarrierChange(state: BarrierState): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	state.waiters.push(resolve);
	await promise;
}

/**
 * Resolve `target` through the real path of its nearest existing ancestor,
 * re-appending any not-yet-created trailing segments.
 */
function canonicalizeThroughExistingAncestor(target: string): string {
	const resolved = path.resolve(target);
	const tail: string[] = [];
	let current = resolved;
	while (true) {
		try {
			const real = fs.realpathSync(current);
			return tail.length === 0 ? real : path.join(real, ...tail.reverse());
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			const parent = path.dirname(current);
			if (parent === current) return resolved;
			tail.push(path.basename(current));
			current = parent;
		}
	}
}

/**
 * Preserve the leaf spelling for the barrier: it distinguishes live siblings on
 * case-sensitive volumes and retains aliases across unlink. Neither spelling nor
 * synchronization grants deletion authority; that requires the verified identity.
 * Resolve directory aliases but never follow a symlinked transcript leaf.
 */
export function managedSessionDeleteBarrierKey(sessionPath: string): string {
	const resolved = path.resolve(sessionPath);
	return path.join(canonicalizeThroughExistingAncestor(path.dirname(resolved)), path.basename(resolved));
}

export interface ManagedSessionLiveOwner {
	readonly isActive: () => boolean;
	readonly owns: (sessionId: string, transcriptPath: string) => boolean;
}

const liveOwners = new Set<WeakRef<ManagedSessionLiveOwner>>();

export function registerManagedSessionLiveOwner(owner: ManagedSessionLiveOwner): void {
	liveOwners.add(new WeakRef(owner));
}

export function unregisterManagedSessionLiveOwner(owner: ManagedSessionLiveOwner): void {
	for (const reference of liveOwners) {
		const current = reference.deref();
		if (current === undefined || current === owner) liveOwners.delete(reference);
	}
}

export function hasLiveManagedTranscriptOwner(sessionId: string, transcriptPath: string): boolean {
	for (const reference of liveOwners) {
		const owner = reference.deref();
		if (!owner) {
			liveOwners.delete(reference);
			continue;
		}
		if (!owner.isActive()) continue;
		if (owner.owns(sessionId, transcriptPath)) return true;
	}
	return false;
}

/**
 * Refuse a persistence write once a verified deletion has drained in-flight opens and owns
 * the transcript through exact unlink. Opens still in progress may finish their own writes;
 * the deletion then observes their live owner before mutating anything.
 */
export function assertNoManagedSessionDeletionInProgress(key: string): void {
	const state = states.get(normalizeBarrierKey(key));
	if (state?.deletingPath !== undefined && state.activeOpens === 0) throw new ManagedSessionDeletionInProgressError();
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

function reserveDeletion(key: string, deferOnOpen: boolean): { state: BarrierState; release?: () => void } {
	const alternate = process.platform === "win32" ? windowsTranscriptShortName(key) : undefined;
	const shortName = alternate === undefined ? undefined : foldSpelling(alternate);
	const normalized = normalizeBarrierKey(key, shortName);
	const state = stateFor(normalized);
	if (state.deletingPath !== undefined || (deferOnOpen && state.activeOpens > 0)) return { state };
	state.deletingPath = key;
	// The short name cannot be rediscovered after the verified unlink.
	state.shortName = shortName;
	let released = false;
	return {
		state,
		release() {
			if (released) return;
			released = true;
			state.deletingPath = undefined;
			state.shortName = undefined;
			wakeWaiters(state);
			cleanupState(normalized, state);
		},
	};
}

/** Replay can run inside another open; never wait for an open or another deletion. */
export function tryAcquireManagedSessionDeleteBarrier(key: string): (() => void) | undefined {
	return reserveDeletion(key, true).release;
}

/** Acquire the exclusive deletion barrier, waiting for earlier opens to finish before returning. */
export async function acquireManagedSessionDeleteBarrier(key: string): Promise<() => void> {
	for (;;) {
		const { state, release } = reserveDeletion(key, false);
		if (!release) {
			await waitForBarrierChange(state);
			continue;
		}
		while (state.activeOpens > 0) await waitForBarrierChange(state);
		return release;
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
