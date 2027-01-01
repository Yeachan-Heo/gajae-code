/**
 * Per-transcript presence index for rendered IRC observation blocks.
 *
 * Tool-card suppression is decided from the matching observation block, never
 * from comparing message text. A fresh presence object belongs to one
 * transcript surface; resetting it clears every rendered observation.
 */
export class IrcObservationPresence {
	#present = new Map<string, { toolCallId?: string }>();
	#toolCalls = new Map<string, number>();
	#listeners = new Set<() => void>();

	isObservationPresent(observationId: string): boolean {
		return this.#present.has(observationId);
	}

	hasToolCallObservation(toolCallId: string): boolean {
		return (this.#toolCalls.get(toolCallId) ?? 0) > 0;
	}

	markPresent(observationId: string, toolCallId?: string): void {
		if (!observationId) return;
		const existing = this.#present.get(observationId);
		if (existing) {
			if (!existing.toolCallId && toolCallId) {
				existing.toolCallId = toolCallId;
				this.#incrementToolCall(toolCallId);
				this.#notify();
			}
			return;
		}
		this.#present.set(observationId, {
			...(toolCallId ? { toolCallId } : {}),
		});
		if (toolCallId) this.#incrementToolCall(toolCallId);
		this.#notify();
	}

	markAbsent(observationId: string): void {
		const existing = this.#present.get(observationId);
		if (!existing) return;
		this.#present.delete(observationId);
		if (existing.toolCallId) this.#decrementToolCall(existing.toolCallId);
		this.#notify();
	}

	reset(): void {
		if (this.#present.size === 0 && this.#toolCalls.size === 0) return;
		this.#present.clear();
		this.#toolCalls.clear();
		this.#notify();
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	#incrementToolCall(toolCallId: string): void {
		this.#toolCalls.set(toolCallId, (this.#toolCalls.get(toolCallId) ?? 0) + 1);
	}

	#decrementToolCall(toolCallId: string): void {
		const count = (this.#toolCalls.get(toolCallId) ?? 0) - 1;
		if (count > 0) this.#toolCalls.set(toolCallId, count);
		else this.#toolCalls.delete(toolCallId);
	}

	#notify(): void {
		for (const listener of [...this.#listeners]) listener();
	}
}
