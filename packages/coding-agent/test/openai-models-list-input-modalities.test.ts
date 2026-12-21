import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { resetSettingsForTest } from "@gajae-code/coding-agent/config/settings";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { hookFetch, Snowflake } from "@gajae-code/utils";

// Rows shaped like a gateway catalog: none of these IDs has bundled reference
// metadata, so the endpoint is the only source for image support.
const CATALOG = {
	data: [
		{ id: "gateway/vision-top-level", input_modalities: ["text", "image"] },
		{ id: "gateway/vision-capabilities", capabilities: { input_modalities: ["text", "image"] } },
		{
			id: "gateway/vision-architecture",
			architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
			top_provider: { context_length: 1_000_000, max_completion_tokens: 128_000 },
		},
		{ id: "gateway/catalog-output-limit", catalog: { max_output_tokens: 64_000 } },
		{
			id: "gateway/priced-reasoner",
			supports_reasoning: true,
			pricing: { prompt: "0.00000195", completion: "0.0000069", input_cache_read: "0.00000028" },
		},
		{
			id: "gateway/capabilities-reasoner",
			capabilities: { supports_reasoning: true },
			pricing: { prompt: "0.00000024", completion: "0.0000009", input_cache_write: "0.0000003" },
		},
		{
			id: "gateway/explicit-non-reasoner",
			supports_reasoning: false,
			pricing: { prompt: "-1", completion: "0.000001" },
		},
		{
			id: "gateway/pricing-with-unit",
			pricing: { unit: "usd_per_1m_tokens", prompt: "2", completion: "8" },
		},
		{
			id: "gateway/pricing-non-usd",
			pricing: { currency: "EUR", prompt: "0.000001", completion: "0.000002" },
		},
		{
			id: "gateway/pricing-overflow",
			pricing: { prompt: "1e308", completion: "0.000002" },
		},
		{ id: "gateway/text-capabilities", capabilities: { input_modalities: ["text"] } },
		{ id: "gateway/unadvertised" },
		{ id: "gateway/empty-list", capabilities: { input_modalities: [] } },
		{ id: "gateway/malformed", capabilities: { input_modalities: ["text", 7] } },
		// These leaf IDs do have bundled reference metadata with image input.
		{ id: "gpt-4o", capabilities: { input_modalities: ["text"] } },
		{ id: "gpt-4o-mini" },
		{ id: "empty/gpt-4o-mini", capabilities: { input_modalities: [] } },
		{ id: "malformed/gpt-4o-mini", capabilities: { input_modalities: ["text", 7] } },
	],
};

describe("openai-models-list discovery input modalities", () => {
	let tempDir: string;
	let modelsJsonPath: string;
	let authStorage: AuthStorage;
	let previousPresetRegistryDisabled: string | undefined;

	beforeEach(async () => {
		resetSettingsForTest();
		previousPresetRegistryDisabled = Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED;
		Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED = "true";
		tempDir = path.join(os.tmpdir(), `gjc-test-input-modalities-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsJsonPath = path.join(tempDir, "models.json");
		authStorage = await AuthStorage.create(path.join(tempDir, "test-auth.db"));
	});

	afterEach(() => {
		resetSettingsForTest();
		authStorage.close();
		if (previousPresetRegistryDisabled === undefined) {
			delete Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED;
		} else {
			Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED = previousPresetRegistryDisabled;
		}
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	async function discoverModels() {
		fs.writeFileSync(
			modelsJsonPath,
			JSON.stringify({
				providers: {
					"plain-proxy": {
						baseUrl: "https://catalog.test.example/v1",
						apiKey: "test-key",
						api: "openai-completions",
						discovery: { type: "openai-models-list" },
					},
				},
			}),
		);
		using _hook = hookFetch(input => {
			const url = String(input);
			if (url === "https://catalog.test.example/v1/models") {
				return new Response(JSON.stringify(CATALOG), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		});
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		await registry.refresh();
		return Object.fromEntries(
			registry
				.getAll()
				.filter(model => model.provider === "plain-proxy")
				.map(model => [model.id, model]),
		);
	}

	async function discoverInputs(): Promise<Record<string, string[]>> {
		const models = await discoverModels();
		return Object.fromEntries(Object.entries(models).map(([id, model]) => [id, [...model.input]]));
	}

	test("rows that advertise image input are discovered as image-capable", async () => {
		const inputs = await discoverInputs();

		expect(inputs["gateway/vision-top-level"]).toEqual(["text", "image"]);
		expect(inputs["gateway/vision-capabilities"]).toEqual(["text", "image"]);
		expect(inputs["gateway/vision-architecture"]).toEqual(["text", "image"]);
	});

	test("nested architecture and output-limit fields populate discovered models", async () => {
		const models = await discoverModels();
		const nested = models["gateway/vision-architecture"];
		expect(nested?.maxTokens).toBe(128_000);
		expect(nested?.maxTokensSource).toBe("discovered");
		expect(nested?.contextWindow).toBe(1_000_000);
		expect(models["gateway/catalog-output-limit"]?.maxTokens).toBe(64_000);
	});

	test("rows that advertise text only, nothing, or an unusable list stay text-only", async () => {
		const inputs = await discoverInputs();

		expect(inputs["gateway/text-capabilities"]).toEqual(["text"]);
		expect(inputs["gateway/unadvertised"]).toEqual(["text"]);
		expect(inputs["gateway/empty-list"]).toEqual(["text"]);
		expect(inputs["gateway/malformed"]).toEqual(["text"]);
	});

	test("an advertised list wins over reference metadata, which still fills unadvertised rows", async () => {
		const inputs = await discoverInputs();

		expect(inputs["gpt-4o"]).toEqual(["text"]);
		expect(inputs["gpt-4o-mini"]).toEqual(["text", "image"]);
	});

	test("an empty or malformed advertised list is ignored in favour of reference metadata", async () => {
		const inputs = await discoverInputs();

		expect(inputs["empty/gpt-4o-mini"]).toEqual(["text", "image"]);
		expect(inputs["malformed/gpt-4o-mini"]).toEqual(["text", "image"]);
	});

	test("advertised per-token USD pricing and supports_reasoning populate discovered models", async () => {
		const models = await discoverModels();

		expect(models["gateway/priced-reasoner"]?.reasoning).toBe(true);
		expect(
			(models["gateway/priced-reasoner"]?.compat as { supportsReasoningEffort?: boolean } | undefined)
				?.supportsReasoningEffort,
		).toBe(false);
		expect(models["gateway/priced-reasoner"]?.cost).toEqual({
			input: 1.95,
			output: 6.9,
			cacheRead: 0.28,
			cacheWrite: 0,
		});
		expect(models["gateway/capabilities-reasoner"]?.reasoning).toBe(true);
		expect(models["gateway/capabilities-reasoner"]?.cost).toEqual({
			input: 0.24,
			output: 0.9,
			cacheRead: 0,
			cacheWrite: 0.3,
		});
	});

	test("invalid, unit-tagged, non-USD, or overflowing advertised pricing falls back to zero", async () => {
		const models = await discoverModels();
		const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

		expect(models["gateway/explicit-non-reasoner"]?.reasoning).toBe(false);
		expect(models["gateway/explicit-non-reasoner"]?.cost).toEqual(zero);
		expect(models["gateway/pricing-with-unit"]?.cost).toEqual(zero);
		expect(models["gateway/pricing-non-usd"]?.cost).toEqual(zero);
		expect(models["gateway/pricing-overflow"]?.cost).toEqual(zero);
	});
});
