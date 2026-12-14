import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { TempDir } from "@gajae-code/utils";
import { generateModels } from "../scripts/generate-models";
import { type Catalog, parseModelSelection, renderSelection } from "../scripts/selected-models";
import models from "../src/models.json" with { type: "json" };
import * as descriptors from "../src/provider-models/descriptors";
import { UNK_MAX_TOKENS } from "../src/provider-models/openai-compat";
import type { Model } from "../src/types";
import { withEnv } from "./helpers";

function row(provider: string, id: string): Model {
	return {
		provider,
		id,
		name: id,
		api: "openai-completions",
		baseUrl: "",
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 4, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 1024,
	};
}

const entry = { name: "Twin", tool_call: true, cost: { input: 0, output: 4 }, limit: { context: 8192, output: 1024 } };
const routerEntry = {
	id: "vendor/new",
	context_length: 8192,
	top_provider: { max_completion_tokens: 1024 },
	supported_parameters: ["tools"],
};
const seed = `${JSON.stringify(
	{
		mistral: { kept: row("mistral", "kept") },
		openai: { z: row("openai", "z"), a: row("openai", "a") },
		groq: { old: row("groq", "old") },
	},
	null,
	2,
).replace('"input": 1,', '"input": 1.0,')}\n`;

afterEach(() => vi.restoreAllMocks());

describe("generate-models --only", () => {
	it("keeps the full path for no arguments and rejects invalid selections", () => {
		expect(parseModelSelection([])).toBeUndefined();
		for (const args of [
			["--only"],
			["--only", "bare"],
			["--only", "openai/"],
			["--only", "/x"],
			["--only", "a[b]/x"],
			["--only", "a/*"],
			["--only", "a/m?"],
			["--only", "a/model id"],
			["--onyl", "a/new"],
		]) {
			expect(() => parseModelSelection(args)).toThrow();
		}
	});

	it("matches bracketed MiniMax IDs literally on both providers", async () => {
		await using dir = await TempDir.create();
		const file = dir.join("models.json");
		await Bun.write(file, "{}");
		const id = "MiniMax-M3[1m]";
		const source = { models: { [id]: entry, "MiniMax-M31": entry, "MiniMax-M3m": entry } };
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ minimax: source, "minimax-cn": source }));

		await generateModels(["--only", `minimax/${id}`, `--only=minimax-cn/${id}`], file);
		const catalog: Catalog = await Bun.file(file).json();
		expect(Object.keys(catalog.minimax)).toEqual([id]);
		expect(Object.keys(catalog["minimax-cn"])).toEqual([id]);
	});

	it("inserts one exact ID, reports price drift and preserves the other bytes through replay", async () => {
		await using dir = await TempDir.create();
		const file = dir.join("models.json");
		await Bun.write(file, seed);
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const snapshot = {
			openai: { models: { "vendor/new": entry, alias: entry } },
			groq: { models: { "vendor/new": entry, old: { ...entry, cost: { input: 2, output: 4 } } } },
		};
		const args = ["--only", "openai/vendor/new", "--only=openai/vendor/new"];
		fetchSpy.mockResolvedValueOnce(Response.json(snapshot));
		await generateModels(args, file);
		const first = await Bun.file(file).text();
		const catalog: Catalog = JSON.parse(first);
		expect(catalog.openai["vendor/new"]).toMatchObject({
			id: "vendor/new",
			provider: "openai",
			cost: { input: 0, output: 4 },
			api: "openai-responses",
		});
		expect(first.replace(/\n {4}"vendor\/new": \{.*?\n {4}\},/s, "")).toBe(seed);
		expect(log.mock.calls.flat().join("\n")).toMatch(/groq\/old.*cost\.input 1 -> 2/);
		await fs.utimes(file, 1, 1);
		fetchSpy.mockResolvedValueOnce(Response.json(snapshot));
		await generateModels([...args, "--only", "groq/old"], file);
		expect(await Bun.file(file).text()).toBe(first);
		expect((await fs.stat(file)).mtimeMs).toBe(1000);
		expect(fetchSpy.mock.calls.map(call => call[0])).toEqual([
			"https://models.dev/api.json",
			"https://models.dev/api.json",
		]);
	});

	it("writes multiple exact keys across new providers without adding sibling aliases", async () => {
		await using dir = await TempDir.create();
		const file = dir.join("models.json");
		await Bun.write(file, "{}\n");
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			Response.json({
				openai: { models: { one: entry, two: entry } },
				"amazon-bedrock": { models: { "anthropic.claude-test": entry } },
			}),
		);
		await generateModels(
			["--only", "openai/one", "--only", "amazon-bedrock/eu.anthropic.claude-test", "--only", "openai/two"],
			file,
		);
		const catalog: Catalog = await Bun.file(file).json();
		expect(Object.keys(catalog)).toEqual(["amazon-bedrock", "openai"]);
		expect(Object.keys(catalog["amazon-bedrock"])).toEqual(["eu.anthropic.claude-test"]);
		expect(Object.keys(catalog.openai)).toEqual(["one", "two"]);
	});

	it("leaves the entire batch untouched on missing, static-only or incomplete inputs", async () => {
		await using dir = await TempDir.create();
		const file = dir.join("models.json");
		await Bun.write(file, seed);
		await fs.utimes(file, 1, 1);
		const snapshot = {
			openai: {
				models: {
					good: entry,
					missing: { ...entry, cost: { output: 4 } },
					partial: { ...entry, limit: { context: 8192 } },
				},
			},
			groq: { models: { partial: entry } },
			"amazon-bedrock": { models: { "eu.anthropic.claude-fable-5-1": entry } },
		};
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
		for (const [key, error] of [
			["openai/z", /fresh source/],
			["openai/missing", /pricing/],
			["openai/partial", /limits.*groq\/partial/],
			["opencode-go/union-alpha", /fresh source/],
			["amazon-bedrock/eu.anthropic.claude-fable-5-1", /excluded by catalog policy/],
		] as const) {
			fetchSpy.mockResolvedValueOnce(Response.json(snapshot));
			await expect(generateModels(["--only", "openai/good", "--only", key], file)).rejects.toThrow(error);
		}
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		fetchSpy.mockResolvedValueOnce(Response.json(snapshot, { status: 503 }));
		await expect(generateModels(["--only", "openai/good"], file)).rejects.toThrow(/fresh source/);
		expect(errors.mock.calls.flat().join("\n")).toContain("HTTP 503");
		expect(await Bun.file(file).text()).toBe(seed);
		expect((await fs.stat(file)).mtimeMs).toBe(1000);
	});

	it("preserves a concurrent edit made during discovery", async () => {
		await using dir = await TempDir.create();
		const file = dir.join("models.json");
		await Bun.write(file, "{}");
		async function changeSeed(): Promise<Response> {
			await Bun.write(file, seed);
			return Response.json({ openai: { models: { new: entry } } });
		}
		vi.spyOn(globalThis, "fetch").mockImplementationOnce(Object.assign(changeSeed, { preconnect: fetch.preconnect }));
		await expect(generateModels(["--only", "openai/new"], file)).rejects.toThrow(/changed during discovery/);
		expect(await Bun.file(file).text()).toBe(seed);
		expect(await Bun.file(`${file}.lock`).exists()).toBe(false);
	});

	it("leaves a concurrent writer's pending catalog intact and allows retry", async () => {
		await using dir = await TempDir.create();
		const file = dir.join("models.json");
		const lock = `${file}.lock`;
		await Bun.write(file, "{}");
		await Bun.write(lock, seed);
		const requests = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
		const snapshot = { openai: { models: { new: entry } } };
		const args = ["--only", "openai/new"];
		requests.mockResolvedValueOnce(Response.json(snapshot));
		await expect(generateModels(args, file)).rejects.toThrow(/Catalog write in progress/);
		expect(await Bun.file(file).text()).toBe("{}");
		expect(await Bun.file(lock).text()).toBe(seed);
		await fs.rename(lock, file);
		requests.mockResolvedValueOnce(Response.json(snapshot));
		await generateModels(args, file);
		expect(Object.keys((await Bun.file(file).json()).openai)).toEqual(["new", "z", "a"]);
		expect(await Bun.file(lock).exists()).toBe(false);
	});

	it("keeps a pending selection safe from a full refresh", async () => {
		await using dir = await TempDir.create();
		const file = dir.join("models.json");
		const lock = `${file}.lock`;
		await Bun.write(file, "{}");
		await Bun.write(lock, seed);
		vi.spyOn(descriptors, "isCatalogDescriptor").mockReturnValue(false);
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({}));
		await expect(generateModels([], file)).rejects.toThrow(/Catalog write in progress/);
		expect(await Bun.file(file).text()).toBe("{}");
		expect(await Bun.file(lock).text()).toBe(seed);
	});

	it("treats Object.prototype names as exact model IDs", async () => {
		await using dir = await TempDir.create();
		const file = dir.join("models.json");
		await Bun.write(file, "{}");
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			Response.json({ openai: { models: { constructor: entry, toString: entry } } }),
		);
		await generateModels(["--only", "openai/constructor", "--only", "openai/toString"], file);
		const catalog: Catalog = await Bun.file(file).json();
		expect(Object.keys(catalog.openai)).toEqual(["constructor", "toString"]);
	});

	it("accepts only the IDs returned by the current endpoint, even after a cached success", async () => {
		await using dir = await TempDir.create();
		const file = dir.join("models.json");
		await Bun.write(file, "{}");
		const requests = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
		const data = [{ ...routerEntry, pricing: { prompt: "0.000002", completion: "0.000003" } }];
		for (const rows of [data, data, []]) {
			requests.mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json({ data: rows }));
		}
		const args = ["--only", "openrouter/vendor/new"];
		await generateModels(args, file);
		const first = await Bun.file(file).text();
		expect(JSON.parse(first).openrouter["vendor/new"].cost.input).toBe(2);
		const bundled = Object.keys(models.openrouter)[0];
		await expect(generateModels(["--only", `openrouter/${bundled}`], file)).rejects.toThrow(/fresh source/);
		await expect(generateModels(args, file)).rejects.toThrow(/fresh source/);
		expect(await Bun.file(file).text()).toBe(first);
	});

	it("requires both OpenRouter rates for the whole selection but accepts explicit zeroes", async () => {
		await using dir = await TempDir.create();
		const file = dir.join("models.json");
		await Bun.write(file, seed);
		await fs.utimes(file, 1, 1);
		const requests = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
		// A filtered row with the same ID must not supply prices for the tool-capable row.
		const filtered = { ...routerEntry, supported_parameters: [], pricing: { prompt: "1", completion: "2" } };
		const generate = (pricing: Record<string, number | string>) => {
			requests.mockResolvedValueOnce(Response.json({ openai: { models: { good: entry } } }));
			requests.mockResolvedValueOnce(Response.json({ data: [{ ...routerEntry, pricing }, filtered] }));
			return generateModels(["--only", "openai/good", "--only", "openrouter/vendor/new"], file);
		};
		await expect(generate({ completion: "0.000003" })).rejects.toThrow(/openrouter\/vendor\/new.*pricing/);
		await expect(generate({ prompt: "0.000002" })).rejects.toThrow(/openrouter\/vendor\/new.*pricing/);
		expect(await Bun.file(file).text()).toBe(seed);
		expect((await fs.stat(file)).mtimeMs).toBe(1000);
		await generate({ prompt: "0", completion: 0 });
		const catalog: Catalog = await Bun.file(file).json();
		expect(catalog.openrouter["vendor/new"].cost).toMatchObject({ input: 0, output: 0 });
		expect(catalog.openai.good.id).toBe("good");
	});

	it("reports only supplied rates for unselected models.dev and endpoint rows", async () => {
		await using dir = await TempDir.create();
		const file = dir.join("models.json");
		const paid = { ...row("groq", "old"), cost: { input: 2, output: 8, cacheRead: 1, cacheWrite: 3 } };
		const original = JSON.stringify({
			groq: { old: paid },
			openrouter: { old: { ...paid, provider: "openrouter" }, "vendor/new": row("openrouter", "vendor/new") },
		});
		await Bun.write(file, original);
		vi.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(
				Response.json({ groq: { models: { old: { ...entry, cost: { output: 0, cache_read: 0 } } } } }),
			)
			.mockResolvedValueOnce(
				Response.json({
					data: [
						{ ...routerEntry, pricing: { prompt: "0", completion: "0" } },
						{ ...routerEntry, id: "old", pricing: { prompt: "0", input_cache_write: "0.000005" } },
					],
				}),
			);
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		await generateModels(["--only", "openrouter/vendor/new"], file);
		const report = (key: string) => log.mock.calls.flat().find(line => String(line).startsWith(`Kept ${key} `));
		const groq = report("groq/old");
		expect(groq).toContain("cost.output 8 -> 0");
		expect(groq).toContain("cost.cacheRead 1 -> 0");
		expect(groq).not.toMatch(/cost\.(input|cacheWrite)/);
		const router = report("openrouter/old");
		expect(router).toContain("cost.input 2 -> 0");
		expect(router).toContain("cost.cacheWrite 3 -> 5");
		expect(router).not.toMatch(/cost\.(output|cacheRead)/);
		expect(await Bun.file(file).text()).toBe(original);
	});

	it("reports explicit free endpoint rates without changing an existing paid row", async () => {
		await using dir = await TempDir.create();
		const file = dir.join("models.json");
		const paid = Object.values(models.openrouter as Record<string, Model>).find(
			model => model.cost.input > 0 && model.cost.output > 0,
		)!;
		const { id } = paid;
		const original = JSON.stringify({ openrouter: { [id]: paid } });
		await Bun.write(file, original);
		const free = { ...routerEntry, id, pricing: { prompt: "0", completion: 0 } };
		vi.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(Response.json({}))
			.mockResolvedValueOnce(Response.json({ data: [free] }));
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		await generateModels(["--only", `openrouter/${id}`], file);
		const report = log.mock.calls.flat().find(line => String(line).includes(`Kept openrouter/${id}`));
		expect(report).toContain(`cost.input ${paid.cost.input} -> 0`);
		expect(report).toContain(`cost.output ${paid.cost.output} -> 0`);
		expect(await Bun.file(file).text()).toBe(original);
	});

	it("rejects two eligible endpoint rows before ID deduplication in either order", async () => {
		await using dir = await TempDir.create();
		const file = dir.join("models.json");
		await Bun.write(file, seed);
		const requests = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
		const a = { ...routerEntry, pricing: { prompt: "0.000002", completion: "0" } };
		const b = { ...routerEntry, pricing: { prompt: "0.000007", completion: "0" } };
		for (const data of [
			[a, b],
			[b, a],
		]) {
			requests.mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json({ data }));
			await expect(generateModels(["--only", "openrouter/vendor/new"], file)).rejects.toThrow(
				/openrouter\/vendor\/new.*found 2/,
			);
			expect(await Bun.file(file).text()).toBe(seed);
		}
	});

	it("requires both BizRouter limits even when the bundled model can fill them", async () => {
		await using dir = await TempDir.create();
		const file = dir.join("models.json");
		await Bun.write(file, seed);
		const requests = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
		const id = Object.keys(models.bizrouter)[0];
		const model = { id, input_price_per_1m_usd: 2, output_price_per_1m_usd: 3 };
		const generate = (limits: Record<string, number>) => {
			requests
				.mockResolvedValueOnce(Response.json({ groq: { models: { [id]: entry } } }))
				.mockResolvedValueOnce(Response.json({ data: [{ ...model, ...limits }] }));
			return generateModels(["--only", `bizrouter/${id}`], file);
		};
		await withEnv({ BIZROUTER_API_KEY: "offline-fixture" }, async () => {
			await expect(generate({})).rejects.toThrow(/limits.*groq\//);
			await expect(generate({ context_length: 8192 })).rejects.toThrow(/limits/);
			await expect(generate({ max_output_tokens: 1024 })).rejects.toThrow(/limits/);
			await expect(generate({ context_length: 8192, max_output_tokens: UNK_MAX_TOKENS })).rejects.toThrow(/limits/);
			expect(await Bun.file(file).text()).toBe(seed);
			await generate({ context_length: 8192, max_output_tokens: 1024 });
			expect((await Bun.file(file).json()).bizrouter[id]).toMatchObject({ contextWindow: 8192, maxTokens: 1024 });
		});
	});

	it("requires a promotion target to be present or explicitly selected", () => {
		const models = {
			alpha: {
				new: { ...row("alpha", "new"), contextPromotionTarget: "alpha/large" },
				large: row("alpha", "large"),
			},
		};
		expect(() => renderSelection(seed, models, new Set(["alpha/new"]))).toThrow(/alpha\/large/);
		const output: Catalog = JSON.parse(renderSelection(seed, models, new Set(["alpha/new", "alpha/large"])));
		expect(output.alpha.new.contextPromotionTarget).toBe("alpha/large");
		expect(output.alpha.large.id).toBe("large");
	});
});
