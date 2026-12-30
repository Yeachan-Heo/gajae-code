import * as z from "zod/v4";
import { type ModelProfileDefinition, resolveProfileBindings } from "./model-profiles";
import type { ModelSelectorValue } from "./model-selector-value";

export const SESSION_MODEL_PROFILE_STATE_ENTRY = "session_model_profile_state";

const Selector = z.union([z.string().regex(/\S/), z.array(z.string().regex(/\S/)).min(1)]);
const OverrideSelector = z.union([z.string().regex(/\S/), z.array(z.string().regex(/\S/))]);
const RoleMap = z.record(z.string().min(1), Selector);
const Snapshot = z.object({ defaultSelector: Selector.optional(), modelRoles: RoleMap, agentModelOverrides: RoleMap });
const OverrideMap = z.record(z.string().min(1), OverrideSelector.nullable());
const StateSchema = z.object({
	version: z.literal(1),
	preset: z.string().regex(/\S/).nullable(),
	sessionScoped: z.boolean().optional(),
	presetRoles: Snapshot.optional(),
	roleOverrides: z.object({ modelRoles: OverrideMap, agentModelOverrides: OverrideMap }),
});

type RoleSelectors = Record<string, ModelSelectorValue>;
type RoleOverrides = Record<string, ModelSelectorValue | null>;
export interface SessionModelProfileRoleSnapshot {
	defaultSelector?: ModelSelectorValue;
	modelRoles: RoleSelectors;
	agentModelOverrides: RoleSelectors;
}
export interface SessionModelProfileState {
	version: 1;
	preset: string | null;
	sessionScoped?: boolean;
	presetRoles?: SessionModelProfileRoleSnapshot;
	roleOverrides: { modelRoles: RoleOverrides; agentModelOverrides: RoleOverrides };
}

export function snapshotModelProfileRoles(
	definition: Pick<ModelProfileDefinition, "modelMapping">,
): SessionModelProfileRoleSnapshot {
	const bindings = resolveProfileBindings({ ...definition, name: "", requiredProviders: [], source: "user" });
	return {
		...(bindings.defaultSelector !== undefined && { defaultSelector: structuredClone(bindings.defaultSelector) }),
		modelRoles: structuredClone(bindings.modelRoles),
		agentModelOverrides: structuredClone(bindings.agentModelOverrides) as Record<string, ModelSelectorValue>,
	};
}

export function validateSessionModelProfileState(value: unknown): SessionModelProfileState | undefined {
	const parsed = StateSchema.safeParse(value);
	return parsed.success ? parsed.data : undefined;
}
