export const MODEL_UNAVAILABLE_CODE = "model_unavailable";

const locallyRefusedMessages = new WeakSet<object>();

export function markLocalModelRefusal(message: object): void {
	locallyRefusedMessages.add(message);
}

export function isLocalModelRefusal(message: unknown): boolean {
	return typeof message === "object" && message !== null && locallyRefusedMessages.has(message);
}
