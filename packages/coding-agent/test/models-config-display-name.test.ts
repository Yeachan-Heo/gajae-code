import { describe, expect, test } from "bun:test";
import {
	isValidProviderDisplayName,
	ModelsConfigSchema,
	PROVIDER_DISPLAY_NAME_PATTERN,
} from "@gajae-code/coding-agent/config/models-config-schema";

function emojiDisplayName(codePoints: number): string {
	return "😀".repeat(codePoints);
}

function parseWithDisplayName(displayName: string) {
	return ModelsConfigSchema.safeParse({
		providers: {
			custom: {
				displayName,
				baseUrl: "https://custom.example/v1",
				api: "openai-responses",
			},
		},
	});
}

describe("models config provider displayName bounds", () => {
	test("accepts display names from 1 to 120 visible characters", () => {
		expect(parseWithDisplayName("x").success).toBe(true);
		expect(parseWithDisplayName("Visible Provider").success).toBe(true);
		expect(parseWithDisplayName("x".repeat(120)).success).toBe(true);
		expect(parseWithDisplayName(emojiDisplayName(60)).success).toBe(true);
		expect(parseWithDisplayName(emojiDisplayName(120)).success).toBe(true);
		expect(parseWithDisplayName(`${"x".repeat(119)}😀`).success).toBe(true);
		expect(parseWithDisplayName("~").success).toBe(true);
		expect(parseWithDisplayName("\u00a1").success).toBe(true);
		for (const displayName of ["x", "x".repeat(120), emojiDisplayName(120), `${"x".repeat(119)}😀`]) {
			expect(isValidProviderDisplayName(displayName), JSON.stringify(displayName)).toBe(true);
		}
	});

	test("rejects malformed display names with the provider setup rules", () => {
		for (const displayName of [
			"",
			" padded",
			"padded ",
			"line\nbreak",
			"tab\tbreak",
			"\u007f",
			"\u0080",
			"\u0085",
			"\u009f",
			"a\u0080b",
			"a\u009fb",
			"x".repeat(121),
			`${"x".repeat(120)}😀`,
			emojiDisplayName(121),
		]) {
			expect(parseWithDisplayName(displayName).success, JSON.stringify(displayName)).toBe(false);
			expect(isValidProviderDisplayName(displayName), JSON.stringify(displayName)).toBe(false);
		}
	});

	test("generated JSON schema exposes the bounded displayName field", async () => {
		const schema = (await import("../../../schemas/models.schema.json")) as {
			properties?: { providers?: { additionalProperties?: { properties?: Record<string, unknown> } } };
		};
		expect(schema.properties?.providers?.additionalProperties?.properties?.displayName).toMatchObject({
			type: "string",
			minLength: 1,
			maxLength: 120,
			pattern: PROVIDER_DISPLAY_NAME_PATTERN.source,
		});
	});
});
