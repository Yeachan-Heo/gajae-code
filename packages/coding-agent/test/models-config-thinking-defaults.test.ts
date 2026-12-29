import { describe, expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020";
import modelsSchema from "../../../schemas/models.schema.json" with { type: "json" };
import { ModelsConfigSchema } from "../src/config/models-config-schema";

const validate = new Ajv2020({ strict: false }).compile(modelsSchema);

describe("models.yml thinking defaults", () => {
	for (const [label, fields, valid] of [
		["unsupported Off default", { defaultOff: true, supportsOff: false }, false],
		["conflicting defaults", { defaultOff: true, defaultLevel: "low" }, false],
		["explicit Off support", { defaultOff: true, supportsOff: true }, true],
		["unspecified Off support", { defaultOff: true }, true],
		["omitted defaultOff with effort default", { defaultLevel: "low", supportsOff: false }, true],
		["omitted defaultOff with no optional fields", {}, true],
		["explicit false", { defaultOff: false, defaultLevel: "low", supportsOff: false }, true],
	] as const) {
		const thinking = { mode: "effort", minLevel: "low", maxLevel: "high", ...fields };
		for (const [kind, definition] of [
			["model", { models: [{ id: "sample", thinking }] }],
			["override", { modelOverrides: { sample: { thinking } } }],
		] as const) {
			test(`${kind}: ${label}`, () => {
				const config = { providers: { custom: { api: "openai-completions", ...definition } } };
				expect(ModelsConfigSchema.safeParse(config).success).toBe(valid);
				expect(validate(config)).toBe(valid);
			});
		}
	}
});
