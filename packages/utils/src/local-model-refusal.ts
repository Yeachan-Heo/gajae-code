/** Control-protocol code for a request refused because its model's provider configuration changed. */
export const MODEL_UNAVAILABLE_CODE = "model_unavailable";

/** Identity-marked local model refusals; a provider-supplied code string is never evidence. */
const localModelRefusals = new WeakSet<object>();

/** Records `message` or `failure` as the session's own `model_unavailable` refusal evidence. */
export function markLocalModelRefusal(message: object): void {
	localModelRefusals.add(message);
}

/** Whether `message` or `failure` is refusal evidence the session itself synthesized. */
export function isLocalModelRefusal(message: unknown): boolean {
	return typeof message === "object" && message !== null && localModelRefusals.has(message);
}
