import { describe, expect, it } from "bun:test";
import {
	INTENT_FIELD,
	LEGACY_INTENT_FIELD,
	schemaDeclaresIntentField,
	supportsIntentField,
	toolParametersOwnIntentField,
} from "../src/utils/intent-field";

describe("intent field policy", () => {
	it("uses a plain non-underscore argument name", () => {
		expect(INTENT_FIELD).toBe("intent");
	});

	it("suppresses the intent field for DeepSeek providers and model families", () => {
		expect(supportsIntentField({ provider: "deepseek", id: "deepseek-chat" })).toBe(false);
		expect(supportsIntentField({ provider: "DEEPSEEK", id: "deepseek-v4.1-flash" })).toBe(false);
		expect(supportsIntentField({ provider: "venice", id: "deepseek-v3.2" })).toBe(false);
		expect(supportsIntentField({ provider: "openrouter", id: "deepseek/deepseek-r1" })).toBe(false);
	});

	it("keeps the intent field for other models and unknown model data", () => {
		expect(supportsIntentField({ provider: "openai", id: "gpt-5", name: "GPT-5" })).toBe(true);
		expect(supportsIntentField({ provider: "anthropic", id: "claude-sonnet-4" })).toBe(true);
		expect(supportsIntentField(undefined)).toBe(true);
	});

	it("detects intent arguments declared in supported union branches", () => {
		const schema = {
			anyOf: [
				{ type: "object", properties: { intent: { type: "string" } }, required: ["intent"] },
				{ type: "object", properties: { path: { type: "string" } } },
			],
		};
		expect(schemaDeclaresIntentField(schema)).toBe(true);
		expect(toolParametersOwnIntentField(schema)).toBe(true);
		expect(toolParametersOwnIntentField(schema, LEGACY_INTENT_FIELD)).toBe(false);
	});

	it("resolves local $ref definitions in supported union branches", () => {
		const schema = {
			$defs: {
				Screenshot: {
					type: "object",
					properties: { action: { const: "screenshot" }, intent: { type: "string" } },
					required: ["action", "intent"],
				},
				Click: {
					type: "object",
					properties: { action: { const: "click" } },
					required: ["action"],
				},
			},
			anyOf: [{ $ref: "#/$defs/Screenshot" }, { $ref: "#/$defs/Click" }],
		};
		expect(schemaDeclaresIntentField(schema)).toBe(true);
		expect(toolParametersOwnIntentField(schema)).toBe(true);
		expect(toolParametersOwnIntentField(schema, LEGACY_INTENT_FIELD)).toBe(false);
		expect(
			schemaDeclaresIntentField({
				definitions: { Plain: { type: "object", properties: { path: { type: "string" } } } },
				anyOf: [{ $ref: "#/definitions/Plain" }],
			}),
		).toBe(false);
	});

	it("detects intent required only by a union branch", () => {
		const schema = {
			anyOf: [
				{ type: "object", required: ["action", "intent"] },
				{ type: "object", properties: { action: { type: "string" } }, required: ["action"] },
			],
		};
		expect(schemaDeclaresIntentField(schema)).toBe(true);
		expect(toolParametersOwnIntentField(schema)).toBe(true);
		expect(toolParametersOwnIntentField(schema, LEGACY_INTENT_FIELD)).toBe(false);
	});
});
