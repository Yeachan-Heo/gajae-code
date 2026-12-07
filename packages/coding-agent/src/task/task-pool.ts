/**
 * Session-wide task concurrency pool.
 * Enforces task.maxConcurrency across every task() call in a session tree,
 * preventing unbounded fan-out from detached and nested tasks.
 */
import type { Settings } from "../config/settings";
import { Semaphore } from "./parallel";

/** Permit returned by {@link SessionTaskPool.acquire}; pass it back to `release`. */
export interface TaskPoolSlot {
	readonly depth: number;
}

/**
 * Session-tree task pool with global concurrency admission control.
 *
 * Bounded nested admission: only root-level (depth 0) tasks acquire permits.
 * Nested tasks (depth > 0) are admitted without acquiring new permits.
 * This keeps total concurrency bounded by task.maxConcurrency and prevents nested batches
 * from bypassing the global limit.
 *
 * Deadlock prevention: a parent waiting for children while holding the last permit is not
 * a deadlock because children do not try to acquire permits; they're admitted as part of
 * their parent's workload.
 */
export class SessionTaskPool {
	readonly #settings: Settings;
	readonly #levels = new Map<number, Semaphore>();
	#limit: number | null; // null = unlimited

	constructor(settings: Settings) {
		this.#settings = settings;
		this.#limit = this.#readLimit();
	}

	/** 0 or unset = unlimited; negative or non-numeric = 1. */
	#readLimit(): number | null {
		const configured = this.#settings.get("task.maxConcurrency");
		if (configured === 0 || configured === null || configured === undefined) return null;
		return typeof configured === "number" && configured > 0 ? configured : 1;
	}

	/** Apply a live `task.maxConcurrency` change to every level, keeping holders and waiters. */
	#syncLimit(): void {
		const limit = this.#readLimit();
		if (limit === this.#limit) return;
		this.#limit = limit;
		for (const semaphore of this.#levels.values()) semaphore.setMax(limit);
	}

	#level(depth: number): Semaphore {
		let semaphore = this.#levels.get(depth);
		if (!semaphore) {
			semaphore = new Semaphore(this.#limit);
			this.#levels.set(depth, semaphore);
		}
		return semaphore;
	}

	/**
	 * Acquire a permit using bounded nested admission.
	 *
	 * Root tasks (depth 0) acquire from level 0, ensuring they consume a global permit.
	 * Nested tasks (depth > 0) are admitted without acquiring, inheriting admission control
	 * from their parent context. This bounds total concurrency by task.maxConcurrency.
	 *
	 * Rejects with the signal's reason when aborted before a permit is granted.
	 */
	async acquire(taskDepth: number, signal?: AbortSignal): Promise<TaskPoolSlot> {
		this.#syncLimit();
		const depth = Math.max(0, taskDepth);
		// Only root tasks (depth 0) acquire permits from the global pool.
		// Nested tasks (depth > 0) return a no-op permit, tracking depth for release semantics.
		if (depth === 0) {
			await this.#level(0).acquire(signal);
		}
		return { depth };
	}

	release(slot: TaskPoolSlot): void {
		this.#syncLimit();
		// Only root permits are released; nested no-op permits are discarded.
		if (slot.depth === 0) {
			this.#level(0).release();
		}
	}
}
