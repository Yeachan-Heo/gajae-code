import type { Message } from "@gajae-code/ai";
import { carryThinkingPrefixInvalidated } from "@gajae-code/ai/providers/transform-messages";

// Only detached JSON trees created here qualify. Object.freeze on a caller's
// root is insufficient: nested content, accessors and toJSON can still change.
const digests = new WeakMap<Message, { sync: number | bigint; telemetry: bigint; plainText: boolean }>();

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
	const keys = Object.keys(snapshot);
	const plainText =
		snapshot.role === "user" &&
		typeof snapshot.content === "string" &&
		typeof snapshot.timestamp === "number" &&
		keys.length === 3 &&
		keys[0] === "role" &&
		keys[1] === "content" &&
		keys[2] === "timestamp";
	digests.set(snapshot, { sync: Bun.hash(json), telemetry: Bun.hash.xxHash64(json), plainText });
	return snapshot;
}
