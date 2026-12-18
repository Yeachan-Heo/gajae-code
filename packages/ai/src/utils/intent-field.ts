/**
 * The model-facing intent field injected into tool schemas.
 *
 * This is a plain argument of each call, never a tool name. It lives in the
 * shared AI layer so provider-side healing and the agent loop agree on the
 * exact field name instead of keeping separate literals in sync.
 */
export const INTENT_FIELD = "intent";

/** Minimal model identity needed to decide whether the intent field is safe. */
export interface IntentFieldModel {
	readonly provider?: string;
	readonly id?: string;
	readonly name?: string;
}

/**
 * DeepSeek models repeatedly emit the intent parameter as a standalone tool
 * call (`Tool <intent> not found`) instead of an argument of the real call.
 * Do not offer the field to them at all; structural omission prevents the
 * mistake where post-hoc repair only heals it.
 */
export function supportsIntentField(model: IntentFieldModel | null | undefined): boolean {
	if (!model) return true;
	const provider = model.provider?.trim().toLowerCase() ?? "";
	const identity = `${model.id ?? ""} ${model.name ?? ""}`.toLowerCase();
	return provider !== "deepseek" && !provider.includes("deepseek") && !identity.includes("deepseek");
}
