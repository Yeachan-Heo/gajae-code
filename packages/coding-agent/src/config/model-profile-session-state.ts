import * as z from "zod/v4";
import { type ModelProfileDefinition, resolveProfileBindings } from "./model-profiles";
export const SESSION_MODEL_PROFILE_STATE_ENTRY = "session_model_profile_state";
const Selector = z.union([z.string().regex(/\S/), z.array(z.string().regex(/\S/)).min(1).readonly()]);
const OverrideSelector = z.union([z.string().regex(/\S/), z.array(z.string().regex(/\S/)).readonly()]);
const RoleMap = z.record(z.string().min(1), Selector);
const Snapshot = z.object({ defaultSelector: Selector.optional(), modelRoles: RoleMap, agentModelOverrides: RoleMap });
const OverrideMap = z.record(z.string().min(1), OverrideSelector.nullable());
const StateSchema = z.object({
	version: z.literal(1),
	preset: z.string().min(1).nullable(),
	sessionScoped: z.boolean().optional(),
	presetRoles: Snapshot.optional(),
	roleOverrides: z.object({ modelRoles: OverrideMap, agentModelOverrides: OverrideMap }),
});
export type SessionModelProfileState = z.infer<typeof StateSchema>;
export type ModelProfileSessionStatePatch =
	| { kind: "record"; profileName: string; sessionScoped: boolean }
	| { kind: "restore"; state: SessionModelProfileState | null };
export function snapshotModelProfileRoles(definition: Pick<ModelProfileDefinition, "modelMapping">) {
	const bindings = resolveProfileBindings({ ...definition, name: "", requiredProviders: [], source: "user" });
	return {
		...(bindings.defaultSelector !== undefined && { defaultSelector: structuredClone(bindings.defaultSelector) }),
		modelRoles: structuredClone(bindings.modelRoles),
		agentModelOverrides: structuredClone(bindings.agentModelOverrides),
	};
}
function canonicalValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(entry => canonicalValue(entry));
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		return Object.fromEntries(
			Object.keys(record)
				.sort()
				.flatMap(key => (record[key] === undefined ? [] : [[key, canonicalValue(record[key])]])),
		);
	}
	return value;
}
export function canonicalizeSessionModelProfileState(state: SessionModelProfileState | undefined): string {
	return JSON.stringify(canonicalValue(state) ?? null);
}
export const validateSessionModelProfileState = (value: unknown) => StateSchema.safeParse(value).data;
