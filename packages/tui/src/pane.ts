/** 0-based terminal cell rectangle used by pane-aware rendering. */
export interface PaneRect {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

export interface PaneViewportSnapshot {
	readonly following: boolean;
	readonly top: number;
	readonly maxTop: number;
	readonly total: number;
	readonly capacity: number;
}

/**
 * Scroll state for one pane. Content lines are measured in rows at the pane's
 * current width; switching panes keeps an independent instance so each agent
 * retains its own scroll position while its full retained history stays
 * reachable in the component tree.
 */
export class PaneViewport {
	#following = true;
	#top = 0;
	#maxTop = 0;
	#total = 0;
	#capacity = 0;

	get following(): boolean {
		return this.#following;
	}

	get top(): number {
		return this.#following ? this.#maxTop : this.#top;
	}

	setContent(total: number, capacity: number): void {
		this.#total = Math.max(0, Math.trunc(total));
		this.#capacity = Math.max(0, Math.trunc(capacity));
		this.#maxTop = Math.max(0, this.#total - this.#capacity);
		if (this.#following) {
			this.#top = this.#maxTop;
		} else {
			this.#top = Math.max(0, Math.min(this.#top, this.#maxTop));
		}
	}

	/** Scroll by rows. Negative moves toward older history; positive follows toward live. */
	scrollBy(deltaRows: number): boolean {
		if (!Number.isFinite(deltaRows)) return false;
		const delta = Math.trunc(deltaRows);
		if (delta === 0) return false;
		const current = this.top;
		const target = Math.max(0, Math.min(this.#maxTop, current + delta));
		if (target === current) {
			if (this.#following && delta > 0) return false;
			this.#top = target;
			if (target < this.#maxTop) this.#following = false;
			return false;
		}
		this.#top = target;
		this.#following = target === this.#maxTop && delta > 0;
		return true;
	}

	scrollPages(direction: -1 | 1): boolean {
		const step = Math.max(1, this.#capacity - 1);
		return this.scrollBy(direction * step);
	}

	/** Return to the live tail when manual ownership was holding an older page. */
	followLive(): boolean {
		if (this.#following && this.top === this.#maxTop) return false;
		this.#following = true;
		this.#top = this.#maxTop;
		return true;
	}

	reset(): void {
		this.#following = true;
		this.#top = 0;
		this.#maxTop = 0;
		this.#total = 0;
		this.#capacity = 0;
	}

	snapshot(): PaneViewportSnapshot {
		return {
			following: this.#following,
			top: this.top,
			maxTop: this.#maxTop,
			total: this.#total,
			capacity: this.#capacity,
		};
	}
}
