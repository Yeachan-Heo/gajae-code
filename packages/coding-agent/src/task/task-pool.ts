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
 * Session-tree task pool with one permit budget per nesting level.
 *
 * Tasks launched by a session at depth `d` acquire from level `d`'s budget, so at most
 * `task.maxConcurrency` tasks run per level and the whole tree is bounded by
 * `task.maxConcurrency × (recursion depth + 1)`. A parent holding a level-`d` permit
 * while awaiting its children never blocks them: children only wait on level `d + 1`,
 * whose holders can only wait on deeper levels, and the deepest level cannot spawn.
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
	 * Wait for a permit at the launching session's nesting depth.
	 * Rejects with the signal's reason when aborted before a permit is granted.
	 */
	async acquire(taskDepth: number, signal?: AbortSignal): Promise<TaskPoolSlot> {
		this.#syncLimit();
		const depth = Math.max(0, taskDepth);
		await this.#level(depth).acquire(signal);
		return { depth };
	}

	release(slot: TaskPoolSlot): void {
		this.#syncLimit();
		this.#levels.get(slot.depth)?.release();
	}
}
