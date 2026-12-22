/** Session-tree concurrency budgets shared across task() calls at each nesting level. */
import type { Settings } from "../config/settings";
import { Semaphore } from "./parallel";

/** Permit returned by {@link SessionTaskPool.acquire}; pass it back to `release`. */
export interface TaskPoolSlot {
	readonly depth: number;
}

/**
 * Each nesting level has its own task.maxConcurrency budget. Children never wait
 * on permits held by their ancestors, while concurrent nested batches at the same
 * depth share a bound. This is not a single global cap across all depths.
 */
export class SessionTaskPool {
	readonly #settings: Settings;
	readonly #levels = new Map<number, Semaphore>();
	#limit: number | null;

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

	/** Apply a live limit change to every level, keeping holders and waiters. */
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

	/** Rejects with the signal's reason when aborted before a permit is granted. */
	async acquire(taskDepth: number, signal?: AbortSignal): Promise<TaskPoolSlot> {
		this.#syncLimit();
		// Don't allocate and retain a level for work that cannot be admitted.
		if (signal?.aborted) throw signal.reason ?? new Error("Aborted");
		const depth = Math.max(0, taskDepth);
		await this.#level(depth).acquire(signal);
		return { depth };
	}

	release(slot: TaskPoolSlot): void {
		this.#syncLimit();
		this.#levels.get(slot.depth)?.release();
	}
}
