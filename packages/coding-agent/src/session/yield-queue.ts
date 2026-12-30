import type { AgentMessage } from "@gajae-code/agent-core";
import { logger } from "@gajae-code/utils";

export interface YieldDispatcher<P> {
	/** Drop entries already delivered through another path. Called per-entry at flush time. */
	isStale?(entry: P): boolean;
	/**
	 * Optional ownership-origin key: when provided, the flush builds ONE
	 * message per distinct key instead of one message for the whole batch, so
	 * a later scope:"owned" drop of one origin never suppresses entries of
	 * another origin (review thread P2).
	 */
	groupKey?(entry: P): string;
	/**
	 * Whether the entry may be delivered at a step boundary of a running turn
	 * (see {@link YieldQueue.drainStepBoundary}). Entries without this predicate,
	 * or for which it returns false, keep the before-yield and idle paths.
	 */
	deliverAtStepBoundary?(entry: P): boolean;
	/** Produce one batched AgentMessage from non-stale entries. Return null to skip. */
	build(survivors: P[]): AgentMessage | null;
}

export interface YieldQueueOptions {
	/** Retain entries without spending a delivery attempt while dependencies are pending. */
	isHeld?(): boolean;
	/** A held batch may have been acknowledged by another consumer before dispatch. */
	onEmptyFlush?(): void;
	/** Retry only failures before a dependency batch acquired a delivery owner. */
	retainRejectedIdleBatch?(messages: readonly AgentMessage[]): boolean;
	/** A second pre-acceptance refusal hands off the surviving batch for reporting, not retry. */
	onPermanentIdleFailure?(messages: readonly AgentMessage[], error: unknown): Promise<void>;
	onEntriesRetained?(kind: string, entries: readonly unknown[]): void;
	/** Only the queue owner may inspect payloads to identify discardable awaited outcomes. */
	isAwaitedResult?(entry: unknown): boolean;
	onAwaitedResultQueued?(): void;
	isStreaming: () => boolean;
	/** Snapshot ownership before the first origin group can settle. */
	onStreamingGroups?(messages: readonly AgentMessage[]): void;
	injectStreaming(msg: AgentMessage): void | Promise<void>;
	/** A temporary fence returns the undelivered messages to their original dispatchers. */
	injectIdle(messages: AgentMessage[], signal?: AbortSignal): Promise<undefined | "defer">;
	/** Hold delivery admission across draining, message construction and injection. */
	withIdleAdmission?(body: () => Promise<void>, signal?: AbortSignal): Promise<void>;
	scheduleIdleFlush(run: (signal?: AbortSignal) => Promise<void>, onSkip: () => void): void;
	getIdleFlushSignal?(): AbortSignal | undefined;
	/** Release per-entry claims by kind after terminal admission failure or a concurrent clear. */
	onIdleEntriesDropped?(kind: string, entries: readonly unknown[]): void;
}

/**
 * Thrown when idle delivery admission failed in a way the session can never
 * retry (startup readiness rejected or the session was disposed). Retaining
 * entries past that point strands them forever, so the queue drops them.
 */
export class TerminalIdleAdmissionError extends Error {
	readonly admissionError: unknown;

	constructor(admissionError: unknown) {
		super(admissionError instanceof Error ? admissionError.message : String(admissionError), {
			cause: admissionError,
		});
		this.name = "TerminalIdleAdmissionError";
		this.admissionError = admissionError;
	}
}

type YieldFlushMode = "streaming" | "idle";

interface StoredDispatcher {
	isStale?: (entry: unknown) => boolean;
	groupKey?: (entry: unknown) => string;
	deliverAtStepBoundary?: (entry: unknown) => boolean;
	build: (survivors: unknown[]) => AgentMessage | null;
}

function formatError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export class YieldQueue {
	readonly #options: YieldQueueOptions;
	readonly #dispatchers = new Map<string, StoredDispatcher>();
	readonly #entries = new Map<string, unknown[]>();
	#idleFlushPendingOwner: { rearmOnSkip: boolean } | undefined;
	#clearGeneration = 0;
	readonly #builtEntries = new WeakMap<AgentMessage, { kind: string; entries: unknown[]; generation: number }>();
	readonly #pendingIdleBatches = new Set<AgentMessage[]>();

	constructor(options: YieldQueueOptions) {
		this.#options = options;
	}

	hasDispatcher(kind: string): boolean {
		return this.#dispatchers.has(kind);
	}

	register<P>(kind: string, dispatcher: YieldDispatcher<P>): () => void {
		const stored: StoredDispatcher = {
			...(dispatcher.isStale ? { isStale: entry => dispatcher.isStale?.(entry as P) ?? false } : {}),
			...(dispatcher.groupKey ? { groupKey: entry => dispatcher.groupKey?.(entry as P) ?? "default" } : {}),
			...(dispatcher.deliverAtStepBoundary
				? { deliverAtStepBoundary: entry => dispatcher.deliverAtStepBoundary?.(entry as P) ?? false }
				: {}),
			build: survivors => dispatcher.build(survivors as P[]),
		};
		this.#dispatchers.set(kind, stored);
		return () => {
			if (this.#dispatchers.get(kind) !== stored) return;
			this.#dispatchers.delete(kind);
			this.#entries.delete(kind);
		};
	}

	enqueue<P>(kind: string, entry: P): void {
		if (!this.#dispatchers.has(kind)) {
			logger.warn("Yield queue entry ignored for unregistered kind", { kind });
			return;
		}
		let entries = this.#entries.get(kind);
		if (!entries) {
			entries = [];
			this.#entries.set(kind, entries);
		}
		entries.push(entry);
		if (kind === "async-result" && this.#options.isAwaitedResult?.(entry)) this.#options.onAwaitedResultQueued?.();
		if (!this.#options.isStreaming()) {
			this.#scheduleIdleFlush();
		}
	}

	has(kind?: string): boolean {
		if (kind !== undefined) return (this.#entries.get(kind)?.length ?? 0) > 0;
		for (const entries of this.#entries.values()) {
			if (entries.length > 0) return true;
		}
		return false;
	}

	hasQueuedAwaitedResult(): boolean {
		const predicate = this.#options.isAwaitedResult;
		return !!predicate && !!this.#entries.get("async-result")?.some(predicate);
	}

	releaseBuiltMessage(message: AgentMessage): void {
		this.#builtEntries.delete(message);
	}

	isBuiltFrom(message: AgentMessage, kind: string): boolean {
		return this.#builtEntries.get(message)?.kind === kind;
	}

	isBuiltFromAwaitedResult(message: AgentMessage): boolean {
		const built = this.#builtEntries.get(message);
		const matches = this.#options.isAwaitedResult;
		return built?.kind === "async-result" && !!matches && built.entries.every(matches);
	}

	/** A run or failure handler now owns the batch, so a purge cannot take it back. */
	acceptIdleBatch(messages: AgentMessage[]): void {
		this.#pendingIdleBatches.delete(messages);
	}

	/** Remove built messages still awaiting idle admission, including their retry input. */
	removePendingIdleMessages(kind: string, matches: (message: AgentMessage) => boolean): number {
		let removed = 0;
		for (const messages of this.#pendingIdleBatches) {
			let kept = 0;
			for (const message of messages) {
				const built = this.#builtEntries.get(message);
				if (built?.kind === kind && built.generation === this.#clearGeneration && matches(message)) {
					this.releaseBuiltMessage(message);
					removed++;
				} else {
					messages[kept++] = message;
				}
			}
			messages.length = kept;
		}
		return removed;
	}

	/** Restore an unaccepted streaming batch with its original stale checks and origin grouping. */
	retainRejectedMessage(message: AgentMessage): boolean {
		const built = this.#builtEntries.get(message);
		this.#builtEntries.delete(message);
		if (!built || built.generation !== this.#clearGeneration) return false;
		this.#entries.set(built.kind, [...built.entries, ...(this.#entries.get(built.kind) ?? [])]);
		this.#options.onEntriesRetained?.(built.kind, built.entries);
		this.rearmIdle();
		return true;
	}

	async flush(mode: YieldFlushMode, signal?: AbortSignal): Promise<void> {
		if (mode === "idle") {
			this.#idleFlushPendingOwner = undefined;
		}
		if (mode === "idle") {
			try {
				const deliverySignal = signal ?? this.#options.getIdleFlushSignal?.();
				if (this.#options.withIdleAdmission) {
					await this.#options.withIdleAdmission(() => this.#flushEntries(mode, deliverySignal), deliverySignal);
				} else {
					await this.#flushEntries(mode, deliverySignal);
				}
			} catch (error) {
				if (error instanceof TerminalIdleAdmissionError) {
					// Readiness itself failed, so no later admission can deliver these
					// entries: drop them instead of retaining work that never drains.
					this.clear((kind, entries) => this.#options.onIdleEntriesDropped?.(kind, entries));
					logger.warn("Yield queue idle delivery dropped after terminal admission failure", {
						error: formatError(error.admissionError),
					});
				} else {
					// Admission failed before draining: retain the original entries for a later owned retry.
					logger.warn("Yield queue idle admission failed", { error: formatError(error) });
				}
			}
			return;
		}
		await this.#flushEntries(mode, signal);
	}

	/**
	 * Drain and build every entry whose dispatcher allows step-boundary delivery,
	 * returning the messages for the running turn to consume directly. Ineligible
	 * entries stay queued in order for the before-yield or idle flush, so each
	 * entry is delivered by exactly one path.
	 */
	drainStepBoundary(): AgentMessage[] {
		if (this.#options.isHeld?.()) return [];
		const messages: AgentMessage[] = [];
		for (const [kind, dispatcher] of this.#dispatchers) {
			const predicate = dispatcher.deliverAtStepBoundary;
			if (!predicate) continue;
			const entries = this.#entries.get(kind);
			if (!entries || entries.length === 0) continue;
			const eligible: unknown[] = [];
			const retained: unknown[] = [];
			for (const entry of entries) {
				let deliverNow: boolean;
				try {
					deliverNow = predicate(entry);
				} catch (error) {
					logger.warn("Yield queue step-boundary check failed", { kind, error: formatError(error) });
					deliverNow = false;
				}
				(deliverNow ? eligible : retained).push(entry);
			}
			if (eligible.length === 0) continue;
			if (retained.length > 0) this.#entries.set(kind, retained);
			else this.#entries.delete(kind);
			messages.push(...(this.#build(kind, dispatcher, eligible) ?? []));
		}
		if (messages.length === 0 && !this.has()) this.#options.onEmptyFlush?.();
		for (const message of messages) this.releaseBuiltMessage(message);
		return messages;
	}

	async #flushEntries(mode: YieldFlushMode, signal?: AbortSignal): Promise<void> {
		if (this.#options.isHeld?.()) return;
		const idleMessages: AgentMessage[] = [];
		const clearGeneration = this.#clearGeneration;
		let messageCount = 0;
		for (const [kind, dispatcher] of this.#dispatchers) {
			const entries = this.#drain(kind);
			if (entries.length === 0) continue;
			const messages = this.#build(kind, dispatcher, entries) ?? [];
			messageCount += messages.length;
			if (mode === "streaming" && messages.length) this.#options.onStreamingGroups?.(messages);
			for (const message of messages) {
				if (mode === "streaming") {
					try {
						const admission = this.#options.injectStreaming(message);
						if (admission) await admission;
					} catch (error) {
						logger.warn("Yield queue streaming dispatch failed", { kind, error: formatError(error) });
					}
				} else {
					idleMessages.push(message);
				}
			}
		}
		if (mode === "idle" && idleMessages.length > 0) {
			this.#pendingIdleBatches.add(idleMessages);
			let deferred = false;
			try {
				for (let attempt = 0; attempt < 2 && idleMessages.length > 0; attempt++) {
					try {
						deferred = (await this.#options.injectIdle(idleMessages, signal)) === "defer";
						break;
					} catch (error) {
						logger.warn(attempt === 0 ? "Yield queue idle dispatch failed" : "Yield queue idle retry refused", {
							error: formatError(error),
						});
						if (this.#clearGeneration !== clearGeneration) {
							this.#restoreIdleMessages(idleMessages, clearGeneration);
							break;
						}
						if (!this.#options.retainRejectedIdleBatch?.(idleMessages)) break;
						// One immediate retry, never a timer loop. An accepted provider failure must not replay.
						if (attempt === 0) continue;
						if (this.#options.onPermanentIdleFailure) {
							// The reporter can append before awaiting persistence. A purge must not
							// reclaim that input or change the batch while the reporter iterates it.
							this.acceptIdleBatch(idleMessages);
							await this.#options.onPermanentIdleFailure(idleMessages, error);
						} else {
							this.#restoreIdleMessages(idleMessages, clearGeneration);
						}
					}
				}
			} finally {
				this.acceptIdleBatch(idleMessages);
			}
			if (deferred) {
				this.#restoreIdleMessages(idleMessages, clearGeneration);
				this.rearmIdle();
			}
			for (const message of idleMessages) this.releaseBuiltMessage(message);
		}
		if (messageCount === 0 && !this.has()) this.#options.onEmptyFlush?.();
	}

	#restoreIdleMessages(messages: readonly AgentMessage[], clearGeneration: number): void {
		const deferred = new Map<string, unknown[]>();
		for (const message of messages) {
			const built = this.#builtEntries.get(message);
			if (!built) continue;
			const entries = deferred.get(built.kind);
			if (entries) entries.push(...built.entries);
			else deferred.set(built.kind, [...built.entries]);
		}
		for (const [kind, entries] of deferred) {
			// Stop may have cleared the queue while the injector returned ownership.
			if (clearGeneration !== this.#clearGeneration) {
				this.#options.onIdleEntriesDropped?.(kind, entries);
				continue;
			}
			this.#entries.set(kind, [...entries, ...(this.#entries.get(kind) ?? [])]);
			this.#options.onEntriesRetained?.(kind, entries);
		}
	}

	clear(onDrop?: (kind: string, entries: readonly unknown[]) => void): void {
		this.#clearGeneration++;
		if (onDrop) {
			for (const [kind, entries] of this.#entries) onDrop(kind, entries);
		}
		this.#entries.clear();
		this.#idleFlushPendingOwner = undefined;
	}

	/** Preserve other entries, their order and any scheduled delivery. */
	discardAwaitedResults(onDrop: (entries: readonly unknown[]) => void): boolean {
		const entries = this.#entries.get("async-result");
		const matches = this.#options.isAwaitedResult;
		if (!matches || !entries?.length) return false;
		const dropped: unknown[] = [];
		const retained: unknown[] = [];
		for (const entry of entries) (matches(entry) ? dropped : retained).push(entry);
		if (!dropped.length) return false;
		if (retained.length) this.#entries.set("async-result", retained);
		else this.#entries.delete("async-result");
		onDrop(dropped);
		return true;
	}

	/** Drop only the queued entries of a single kind, leaving other kinds intact. */
	clearKind(kind: string, onDrop?: (entries: readonly unknown[]) => void): void {
		const entries = this.#entries.get(kind);
		this.#entries.delete(kind);
		if (entries?.length) onDrop?.(entries);
	}

	/** Purge matching entries without draining or disturbing other kinds. */
	removeMatching<P>(kind: string, matches: (entry: P) => boolean): number {
		const entries = this.#entries.get(kind);
		if (!entries?.length) return 0;
		const retained = entries.filter(entry => !matches(entry as P));
		if (retained.length > 0) this.#entries.set(kind, retained);
		else this.#entries.delete(kind);
		return entries.length - retained.length;
	}

	/**
	 * Re-schedule an idle flush if work remains and the session is idle. Used after
	 * a transition (e.g. handoff) releases a delivery fence so entries queued while
	 * fenced are not stranded until an unrelated enqueue or agent yield.
	 */
	rearmIdle(): void {
		if (this.#options.isStreaming() || !this.has()) return;
		if (this.#idleFlushPendingOwner) {
			// A pre-transition reservation may be cancelled but not have observed
			// its cancelled signal yet. Let that reservation either run or rearm.
			this.#idleFlushPendingOwner.rearmOnSkip = true;
			return;
		}
		this.#scheduleIdleFlush();
	}

	#scheduleIdleFlush(): void {
		if (this.#idleFlushPendingOwner) return;
		const owner = { rearmOnSkip: false };
		this.#idleFlushPendingOwner = owner;
		const releaseOwner = () => {
			if (this.#idleFlushPendingOwner !== owner) return false;
			this.#idleFlushPendingOwner = undefined;
			return true;
		};
		try {
			this.#options.scheduleIdleFlush(
				async signal => {
					if (!releaseOwner() || this.#options.isStreaming()) return;
					await this.flush("idle", signal);
				},
				() => {
					if (releaseOwner() && owner.rearmOnSkip) this.rearmIdle();
				},
			);
		} catch (error) {
			releaseOwner();
			logger.warn("Yield queue idle flush scheduling failed", { error: formatError(error) });
		}
	}

	#drain(kind: string): unknown[] {
		const entries = this.#entries.get(kind);
		if (!entries || entries.length === 0) return [];
		this.#entries.delete(kind);
		return entries;
	}

	#build(kind: string, dispatcher: StoredDispatcher, entries: unknown[]): AgentMessage[] | null {
		// Corrected turn semantics (terminal abort): turn-scope abort blocks only
		// deliveries whose origin is a continuation of the aborted turn.
		// Owned-completion deliveries from work deliberately left running are
		// intentionally allowed to resume the agent through the normal
		// followUp/prompt path and receive a fresh turn attempt. A closed
		// terminal record must never make an allowed owned-completion entry
		// stale merely because it is closed; stale filtering below applies only
		// to ordinary manager state (e.g. isDeliverySuppressed) or explicit
		// blocked-continuation/owned-cleanup entries.
		const survivors: unknown[] = [];
		for (const entry of entries) {
			if (dispatcher.isStale) {
				let stale: boolean;
				try {
					stale = dispatcher.isStale(entry);
				} catch (error) {
					logger.warn("Yield queue stale check failed", { kind, error: formatError(error) });
					continue;
				}
				if (stale) continue;
			}
			survivors.push(entry);
		}
		if (survivors.length === 0) return null;
		// Split awaited results even without a dispatcher groupKey, so a drop of one group never
		// suppresses another group's entries. Groups are partitioned into
		// CONTIGUOUS origin runs (preserving the queued FIFO chronology): with
		// entries A1, B1, A2, a map grouping every A together would deliver A2
		// before the earlier B1, changing the observable order of async results
		// (review thread P2).
		const groups: unknown[][] = [];
		let currentGroupKey: string | undefined;
		let currentAwaited = false;
		for (const entry of survivors) {
			const key = dispatcher.groupKey ? dispatcher.groupKey(entry) : "default";
			const awaited = kind === "async-result" && !!this.#options.isAwaitedResult?.(entry);
			const last = groups[groups.length - 1];
			if (last !== undefined && currentGroupKey === key && currentAwaited === awaited) {
				last.push(entry);
			} else {
				groups.push([entry]);
				currentGroupKey = key;
				currentAwaited = awaited;
			}
		}
		const messages: AgentMessage[] = [];
		for (const group of groups.values()) {
			try {
				const message = dispatcher.build(group);
				if (message) {
					this.#builtEntries.set(message, { kind, entries: group, generation: this.#clearGeneration });
					messages.push(message);
				}
			} catch (error) {
				logger.warn("Yield queue build failed", { kind, error: formatError(error) });
			}
		}
		return messages.length > 0 ? messages : null;
	}
}
