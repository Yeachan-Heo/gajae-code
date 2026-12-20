/**
 * The model-facing intent field injected into tool schemas.
 *
 * This is a plain argument of each call, never a tool name. It lives in the
 * shared AI layer so provider-side healing and the agent loop agree on the
 * exact field name instead of keeping separate literals in sync.
 */
import { $flag } from "@gajae-code/utils";
import { resolveLocalRef } from "./schema/json-schema-validator";
import { isZodSchema, zodToWireSchema } from "./schema/wire";

export const INTENT_FIELD = "intent";
/** Pre-rename tracing field still present in persisted base-version sessions. */
export const LEGACY_INTENT_FIELD = "_i";

/** True when the operator deliberately disabled intent tracing. */
export function isIntentFieldDisabled(): boolean {
	return $flag("PI_NO_INTENT");
}

/** Whether a JSON Schema node, its local $ref, or one of its supported union branches declares `field`. */
export function schemaDeclaresIntentField(schema: unknown, field: string = INTENT_FIELD): boolean {
	if (!schema || typeof schema !== "object" || Array.isArray(schema)) return false;
	const root = schema;
	const seen = new Set<object>();
	const visit = (node: unknown, depth: number): boolean => {
		if (!node || typeof node !== "object" || Array.isArray(node) || depth > 64) return false;
		if (seen.has(node)) return false;
		seen.add(node);
		const record = node as Record<string, unknown>;
		const properties = record.properties;
		if (
			properties &&
			typeof properties === "object" &&
			!Array.isArray(properties) &&
			Object.hasOwn(properties, field)
		) {
			return true;
		}
		// A branch may require a domain field without repeating a property schema
		// (for example an open object with `required: ["intent"]`). Treat that as
		// tool ownership too, so dispatch never strips the argument before validation.
		const required = record.required;
		if (Array.isArray(required) && required.includes(field)) return true;
		const ref = record.$ref;
		if (typeof ref === "string") {
			const resolved = resolveLocalRef(root, ref);
			if (resolved !== undefined && visit(resolved, depth + 1)) return true;
		}
		for (const key of ["anyOf", "oneOf", "allOf"] as const) {
			const branches = record[key];
			if (Array.isArray(branches) && branches.some(branch => visit(branch, depth + 1))) return true;
		}
		return false;
	};
	return visit(schema, 0);
}

/** Whether tool parameters (wire JSON Schema or Zod) declare their own `field` argument. */
export function toolParametersOwnIntentField(parameters: unknown, field: string = INTENT_FIELD): boolean {
	const schema = isZodSchema(parameters) ? zodToWireSchema(parameters) : parameters;
	return schemaDeclaresIntentField(schema, field);
}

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
