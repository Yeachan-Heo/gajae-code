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
 * Session-tree task pool with global + per-depth permits for concurrency control.
 *
 * Tasks acquire from two semaphores: a global semaphore (shared across all depths)
 * and a per-depth semaphore. This design enforces a global concurrency limit while
 * allowing children to proceed without blocking on parents' permits.
 *
 * Global semaphore: Enforces the session-wide concurrency limit (task.maxConcurrency).
 * Per-depth semaphores: Prevent starvation and deadlock. A parent holding its depth permit
 * doesn't prevent children at the next depth from acquiring theirs.
 *
 * Example with limit 1:
 * - Parent (depth 0) acquires: global(1), depth0(1)
 * - Child (depth 1) can acquire: global(0), depth1(1) ← limited only by global, not by parent
 * - Both complete: total active never exceeds 1
 */
export class SessionTaskPool {
	readonly #settings: Settings;
	readonly #global: Semaphore;
	readonly #levels = new Map<number, Semaphore>();
	#limit: number | null; // null = unlimited

	constructor(settings: Settings) {
		this.#settings = settings;
		this.#limit = this.#readLimit();
		this.#global = new Semaphore(this.#limit);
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
		this.#global.setMax(limit);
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
	 * Acquire a permit at the launching session's nesting depth.
	 * Depth 0 acquires from both global and per-depth semaphores (enforces global limit for top-level).
	 * Depth > 0 acquires only from per-depth semaphore (can exceed global if parent holds permit).
	 * Rejects with the signal's reason when aborted before a permit is granted.
	 */
	async acquire(taskDepth: number, signal?: AbortSignal): Promise<TaskPoolSlot> {
		this.#syncLimit();
		const depth = Math.max(0, taskDepth);

		// Depth 0: enforce global concurrency limit for top-level tasks
		if (depth === 0) {
			await this.#global.acquire(signal);
			try {
				await this.#level(depth).acquire(signal);
			} catch (error) {
				this.#global.release();
				throw error;
			}
		} else {
			// Depth > 0: nested tasks acquire only from per-depth semaphore
			// This allows nested tasks to proceed when their parent holds the global permit
			await this.#level(depth).acquire(signal);
		}
		return { depth };
	}

	release(slot: TaskPoolSlot): void {
		this.#syncLimit();
		// Depth 0 releases both global and per-depth permits
		if (slot.depth === 0) {
			this.#global.release();
		}
		// All depths release their per-depth permit
		this.#levels.get(slot.depth)?.release();
	}
}
