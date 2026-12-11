import type { AsyncJob } from "./job-manager";

/** Session-lifetime dependencies. References retain outcomes beyond job-row eviction. */
export class AwaitedJobs {
	readonly #jobs = new Map<string, AsyncJob>();
	#launchPending = false;
	#deliveryToken: symbol | undefined;
	#generation = 0;

	get holding(): boolean {
		return this.#jobs.size > 0;
	}

	hasJobId(id: string): boolean {
		for (const job of this.#jobs.values()) if (job.id === id) return true;
		return false;
	}

	get ready(): boolean {
		if (!this.holding) return false;
		for (const job of this.#jobs.values()) {
			if (job.status !== "completed" && job.status !== "failed" && job.status !== "cancelled") return false;
		}
		return true;
	}

	enroll(job: AsyncJob): void {
		const subagentId = job.metadata?.subagent?.id;
		if (subagentId) {
			for (const [generation, previous] of this.#jobs) {
				if (previous.metadata?.subagent?.id === subagentId) this.#jobs.delete(generation);
			}
		}
		this.#jobs.set(job.generation, job);
		this.#launchPending = true;
	}

	consumeLaunchPause(): boolean {
		const pending = this.#launchPending;
		this.#launchPending = false;
		return pending && this.holding;
	}

	settleQueuedSubagent(id: string, status: "completed" | "failed" | "cancelled"): void {
		for (const job of this.#jobs.values()) {
			if (job.metadata?.subagent?.id === id && job.status === "paused") job.status = status;
		}
	}

	async deliver(accept: (jobs: readonly AsyncJob[], isCurrent: () => boolean) => Promise<void>): Promise<boolean> {
		if (!this.ready || this.#deliveryToken) return false;
		const token = Symbol("awaited-delivery");
		const generation = this.#generation;
		this.#deliveryToken = token;
		const jobs = [...this.#jobs.values()];
		try {
			await accept(jobs, () => this.#generation === generation);
			if (this.#generation !== generation) return false;
			for (const job of jobs) this.#jobs.delete(job.generation);
			return true;
		} finally {
			if (this.#deliveryToken === token) this.#deliveryToken = undefined;
		}
	}

	clear(): void {
		this.#generation++;
		this.#deliveryToken = undefined;
		this.#jobs.clear();
		this.#launchPending = false;
	}
}
