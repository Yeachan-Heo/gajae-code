import { expect } from "bun:test";
import acpProtocolSchema from "@agentclientprotocol/sdk/schema/v1/schema.unstable.json" with { type: "json" };
import type * as z from "zod/v4";
import { fromJSONSchema } from "zod/v4";
import type * as zCore from "zod/v4/core";

/**
 * Zod cannot convert `not`, which the protocol schema uses for its catch-all
 * "other" union branches (custom or future variants). Dropping those branches
 * keeps the check strict: gjc must only emit variants the protocol defines.
 */
function withoutFutureVariants(node: unknown): unknown {
	if (Array.isArray(node)) return node.map(withoutFutureVariants);
	if (typeof node !== "object" || node === null) return node;
	const entries = Object.entries(node).map(([key, value]) => {
		if ((key !== "anyOf" && key !== "oneOf") || !Array.isArray(value)) return [key, withoutFutureVariants(value)];
		return [key, value.filter(branch => !(branch?.title === "other" && "not" in branch)).map(withoutFutureVariants)];
	});
	return Object.fromEntries(entries);
}

const acpDefinitions = withoutFutureVariants(acpProtocolSchema.$defs);

/** Zod validator for one named definition of the published ACP v1 JSON schema. */
export function acpDefinitionSchema(name: keyof typeof acpProtocolSchema.$defs): z.ZodType {
	return fromJSONSchema({
		$schema: acpProtocolSchema.$schema,
		$ref: `#/$defs/${name}`,
		$defs: acpDefinitions,
	} as unknown as zCore.JSONSchema.JSONSchema);
}

function formatIssues(error: z.ZodError): string {
	return error.issues.map(issue => `${issue.path.join(".") || "<root>"}: ${issue.message}`).join("\n");
}

export function expectAcpStructure(schema: z.ZodType, value: unknown): void {
	const result = schema.safeParse(value);
	expect(result.success, result.success ? undefined : formatIssues(result.error)).toBe(true);
}

export function expectAcpStructureRejects(schema: z.ZodType, value: unknown): void {
	const result = schema.safeParse(value);
	expect(result.success).toBe(false);
}
