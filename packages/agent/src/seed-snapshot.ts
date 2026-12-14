import type { Message } from "@gajae-code/ai";
import { carryThinkingPrefixInvalidated } from "@gajae-code/ai/core";

// Only detached JSON trees created here qualify. Object.freeze on a caller's
// root is insufficient: nested content, accessors and toJSON can still change.
const digests = new WeakMap<Message, { sync: number | bigint; telemetry: bigint }>();

function freezeTree(value: unknown): void {
	if (!value || typeof value !== "object") return;
	for (const child of Object.values(value)) freezeTree(child);
	Object.freeze(value);
}

export function seedDigest(message: Message) {
	return digests.get(message);
}

export function snapshotSeedMessage(message: Message): Message {
	if (digests.has(message)) return message;
	const json = JSON.stringify(message);
	const snapshot: Message = JSON.parse(json);
	freezeTree(snapshot);
	carryThinkingPrefixInvalidated(message, snapshot);
	digests.set(snapshot, { sync: Bun.hash(json), telemetry: Bun.hash.xxHash64(json) });
	return snapshot;
}
