import { RingBuffer } from "@gajae-code/utils/ring";
import type { AgentMessage } from "./types";

/** Lossless FIFO: grow before either end of the fixed-size ring can overwrite a message. */
export class MessageQueue {
	#ring = new RingBuffer<AgentMessage>(8);

	get length(): number {
		return this.#ring.length;
	}

	#reserve(size: number): void {
		if (size <= this.#ring.capacity) return;
		const larger = new RingBuffer<AgentMessage>(Math.max(size, this.#ring.capacity * 2));
		for (const message of this.#ring) larger.push(message);
		this.#ring = larger;
	}

	push(message: AgentMessage): void {
		this.#reserve(this.length + 1);
		this.#ring.push(message);
	}

	prepend(messages: readonly AgentMessage[]): void {
		this.#reserve(this.length + messages.length);
		for (let i = messages.length - 1; i >= 0; i--) this.#ring.unshift(messages[i]!);
	}

	at(index: number): AgentMessage | undefined {
		return this.#ring.at(index);
	}

	pop(): AgentMessage | undefined {
		return this.#ring.pop();
	}

	take(count: number): AgentMessage[] {
		const taken: AgentMessage[] = [];
		while (taken.length < count && this.length) taken.push(this.#ring.shift()!);
		return taken;
	}

	toArray(): AgentMessage[] {
		return this.#ring.toArray();
	}

	replace(messages: readonly AgentMessage[]): void {
		this.#ring = new RingBuffer<AgentMessage>(Math.max(8, messages.length));
		for (const message of messages) this.#ring.push(message);
	}

	removeAt(index: number): AgentMessage | undefined {
		if (index === 0) return this.#ring.shift();
		if (index === this.length - 1) return this.pop();
		const messages = this.toArray();
		const [removed] = messages.splice(index, 1);
		this.replace(messages);
		return removed;
	}
}
