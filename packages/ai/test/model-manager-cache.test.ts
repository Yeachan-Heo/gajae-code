import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readModelCache, writeModelCache } from "../src/model-cache";
import { type DynamicModelFetchResult, resolveProviderModels } from "../src/model-manager";
import { Effort } from "../src/model-thinking";
import { getBundledModel, getBundledModels } from "../src/models";
import {
	opencodeGoModelManagerOptions,
	UNK_CONTEXT_WINDOW,
	UNK_MAX_TOKENS,
} from "../src/provider-models/openai-compat";
import type { Api, Model } from "../src/types";

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const NON_AUTHORITATIVE_RETRY_MS = 5 * 60 * 1000;

function model(provider: string, id: string): Model<Api> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "https://example.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
	};
}

function fingerprint(models: readonly Model<Api>[]): string {
	return Bun.hash(JSON.stringify(models)).toString(36);
}

describe("online-if-uncached model refresh", () => {
	let cacheDir: string;
	let cacheDbPath: string;

	beforeEach(() => {
		cacheDir = mkdtempSync(join(tmpdir(), "model-manager-cache-"));
		cacheDbPath = join(cacheDir, "models.db");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		rmSync(cacheDir, { recursive: true, force: true });
	});

	// #489: the bundled catalog owns the provider's transport and endpoint.
	test("bundled catalog routes qwen3.7-max over anthropic-messages", () => {
		const bundled = getBundledModels("opencode-go");
		const qwen = bundled.find(m => m.id === "qwen3.7-max");
		expect(qwen?.api).toBe("anthropic-messages");
		expect(qwen?.baseUrl).toBe("https://opencode.ai/zen/go");
	});

	// #489: dynamic discovery cannot replace a catalog-owned transport.
	test("dynamic openai-completions discovery does not downgrade qwen3.7-max", async () => {
		// Mimic fetchOpenAICompatibleModels: every discovered id is tagged with a
		// single hardcoded openai-completions transport at the /v1 base.
		const discovered: Model<Api>[] = [
			{
				id: "qwen3.7-max",
				name: "Qwen3.7 Max",
				api: "openai-completions",
				provider: "opencode-go",
				baseUrl: "https://opencode.ai/zen/go/v1",
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 1000000,
				maxTokens: 65536,
			},
		];

		const { models } = await resolveProviderModels<Api>(
			{
				providerId: "opencode-go",
				cacheDbPath,
				fetchDynamicModels: async () => discovered,
			},
			"online",
		);

		const qwen = models.find(m => m.id === "qwen3.7-max");
		expect(qwen).toBeDefined();
		expect(qwen?.api).toBe("anthropic-messages");
		expect(qwen?.baseUrl).toBe("https://opencode.ai/zen/go");
	});

	// #489: even an authoritative fast-path cache must retain the static transport.
	test("fresh authoritative cache with stale transport is repaired before fast-path return", async () => {
		const staticModels: Model<Api>[] = [
			{
				id: "qwen3.7-max",
				name: "Qwen3.7 Max",
				api: "anthropic-messages",
				provider: "opencode-go",
				baseUrl: "https://opencode.ai/zen/go",
				reasoning: true,
				input: ["text"],
				cost: { input: 2.5, output: 7.5, cacheRead: 0.5, cacheWrite: 3.125 },
				contextWindow: 1000000,
				maxTokens: 65536,
			},
		];
		const poisonedCache: Model<Api>[] = [
			{
				...staticModels[0],
				api: "openai-completions",
				baseUrl: "https://opencode.ai/zen/go/v1",
			},
		];
		const now = () => 1_800_000_000_000;
		const staticFingerprint = Bun.hash(JSON.stringify(staticModels)).toString(36);
		writeModelCache("opencode-go", now(), poisonedCache, true, staticFingerprint, cacheDbPath);

		const { models, stale } = await resolveProviderModels<Api>(
			{
				providerId: "opencode-go",
				staticModels,
				cacheDbPath,
				now,
				fetchDynamicModels: async () => {
					throw new Error("fast path should not fetch");
				},
			},
			"online-if-uncached",
		);

		const qwen = models.find(m => m.id === "qwen3.7-max");
		expect(stale).toBe(false);
		expect(qwen?.api).toBe("anthropic-messages");
		expect(qwen?.baseUrl).toBe("https://opencode.ai/zen/go");
		expect(qwen?.contextWindow).toBe(1000000);
	});

	// #489: preserving transport must not discard compatible dynamic metadata.
	test("dynamic discovery still enriches matching-transport models", async () => {
		// A genuinely openai-completions opencode-go model should still pick up
		// dynamic metadata (pricing/limits) without transport regressions.
		// Qwen Plus/Max rows are now Anthropic Messages on the official Go contract,
		// so use a chat-completions row here.
		const discovered: Model<"openai-completions">[] = [
			{
				id: "glm-5.2",
				name: "GLM-5.2",
				api: "openai-completions",
				provider: "opencode-go",
				baseUrl: "https://opencode.ai/zen/go/v1",
				reasoning: true,
				input: ["text"],
				cost: { input: 9, output: 9, cacheRead: 9, cacheWrite: 9 },
				contextWindow: 1000000,
				maxTokens: 131072,
			},
		];

		const { models } = await resolveProviderModels<"openai-completions">(
			{
				providerId: "opencode-go",
				cacheDbPath,
				fetchDynamicModels: async () => discovered,
			},
			"online",
		);

		const glm = models.find(m => m.id === "glm-5.2");
		expect(glm?.api).toBe("openai-completions");
		expect(glm?.baseUrl).toBe("https://opencode.ai/zen/go/v1");
		expect(glm?.cost.input).toBe(9);
	});

	test("preserves Muse 1.3 metadata through ID-only discovery and cache reuse", async () => {
		const id = "muse-spark-1.3-contributor";
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ data: [{ id }] }));
		const options = {
			...opencodeGoModelManagerOptions({ apiKey: "test-key" }),
			staticModels: getBundledModels("opencode-go"),
			cacheDbPath,
		};
		const online = await resolveProviderModels<Api>(options, "online");
		const muse = online.models.find(entry => entry.id === id);
		expect(muse).toMatchObject({
			api: "openai-responses",
			reasoning: true,
			thinking: { mode: "effort", minLevel: Effort.Minimal, maxLevel: Effort.XHigh },
			contextWindow: 1_048_576,
			maxTokens: 131_072,
			cost: { input: 0.1, output: 0.2, cacheRead: 0.002, cacheWrite: 0 },
			input: ["text", "image"],
		});
		expect(muse).toEqual(getBundledModel("opencode-go", id));
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		const cached = await resolveProviderModels<Api>(options, "offline");
		expect(cached.models.find(entry => entry.id === id)).toEqual(muse);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
	});

	test("Go discovery applies reviewed Muse limits while preserving endpoint and uncurated model metadata", async () => {
		const id = "muse-spark-1.3-contributor";
		const baseUrl = "https://go.example.test/v1";
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			Response.json({
				data: [
					{
						id,
						name: "Endpoint Contributor name",
						context_length: 64_000,
						max_completion_tokens: 4_000,
					},
					{
						id: "muse-spark-1.3",
						name: "Endpoint uncurated name",
						context_length: 64_000,
						max_tokens: 4_000,
					},
				],
			}),
		);
		const options = opencodeGoModelManagerOptions({ apiKey: "test-key", baseUrl });
		const discovered = await options.fetchDynamicModels?.();
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(fetchSpy.mock.calls[0]?.[0]).toBe(`${baseUrl}/models`);
		expect(discovered).toHaveLength(2);
		expect(discovered).toContainEqual({
			...getBundledModel("opencode-go", id),
			baseUrl,
		});
		expect(discovered).toContainEqual({
			id: "muse-spark-1.3",
			name: "Endpoint uncurated name",
			api: "openai-completions",
			provider: "opencode-go",
			baseUrl,
			contextWindow: 64_000,
			maxTokens: 4_000,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
	});

	test("refreshes stale Muse 1.3 placeholder cache metadata through ID-only discovery", async () => {
		const providerId = "opencode-go";
		const id = "muse-spark-1.3-contributor";
		const now = 1_700_000_000_000;
		const stale = {
			...model(providerId, id),
			contextWindow: UNK_CONTEXT_WINDOW,
			maxTokens: UNK_MAX_TOKENS,
		};
		writeModelCache(providerId, now - CACHE_TTL_MS - 1, [stale], true, fingerprint([stale]), cacheDbPath);
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ data: [{ id }] }));
		const options = {
			...opencodeGoModelManagerOptions({ apiKey: "test-key" }),
			staticModels: getBundledModels(providerId),
			cacheDbPath,
			now: () => now,
		};
		const result = await resolveProviderModels<Api>(options, "online-if-uncached");
		const muse = result.models.find(entry => entry.id === id);
		expect(muse?.api).toBe("openai-responses");
		expect(muse).toEqual(getBundledModel(providerId, id));
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(readModelCache<Api>(providerId, CACHE_TTL_MS, () => now, cacheDbPath)?.models).toContainEqual(muse);
	});

	test("upgrades a fresh pre-review Muse cache with matching registry-owned provenance", async () => {
		const providerId = "opencode-go";
		const id = "muse-spark-1.3-contributor";
		const now = 1_700_000_000_000;
		const provenance = "registry-owned-credential-endpoint";
		const placeholder = {
			...model(providerId, id),
			contextWindow: UNK_CONTEXT_WINDOW,
			maxTokens: UNK_MAX_TOKENS,
		};
		writeModelCache(providerId, now, [placeholder], true, fingerprint([placeholder]), cacheDbPath, [id], provenance);
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ data: [{ id }] }));
		const result = await resolveProviderModels<Api>(
			{
				...opencodeGoModelManagerOptions({ apiKey: "test-key" }),
				staticModels: getBundledModels(providerId),
				cacheDbPath,
				now: () => now,
				// The CLI registry owns this value and overrides descriptor options.
				cacheDynamicModelProvenance: provenance,
			},
			"online-if-uncached",
		);
		expect(fetchSpy).toHaveBeenCalledTimes(0);
		expect(result.models.find(entry => entry.id === id)).toMatchObject({
			api: "openai-responses",
			contextWindow: 1_048_576,
			maxTokens: 131_072,
			reasoning: true,
			thinking: { mode: "effort", minLevel: Effort.Minimal, maxLevel: Effort.XHigh },
		});
	});

	test.each([
		"offline",
		"online-if-uncached",
		"online",
	] as const)("repairs pre-review Muse limits during %s without changing refresh or error fallback", async strategy => {
		const providerId = "opencode-go";
		const id = "muse-spark-1.3-contributor";
		const now = 1_700_000_000_000;
		const staticModels = [getBundledModel(providerId, id)];
		const placeholder = {
			...model(providerId, id),
			contextWindow: UNK_CONTEXT_WINDOW,
			maxTokens: UNK_MAX_TOKENS,
		};
		const provenance = "same-credential-endpoint";
		writeModelCache(providerId, now, [placeholder], true, fingerprint(staticModels), cacheDbPath, [id], provenance);
		const fetchDynamicModels = vi.fn(async () => null);
		const options = {
			providerId,
			staticModels,
			cacheDbPath,
			now: () => now,
			cacheDynamicModelProvenance: provenance,
			fetchDynamicModels,
		};
		const result = await resolveProviderModels<Api>(options, strategy);
		expect(result.models[0]).toMatchObject(staticModels[0]!);
		expect(fetchDynamicModels).toHaveBeenCalledTimes(strategy === "online" ? 1 : 0);
		const reused = await resolveProviderModels<Api>(options, "offline");
		expect(reused.models[0]).toMatchObject(staticModels[0]!);
	});

	test.each([
		{ contextWindow: 64_000, maxTokens: 4_000 },
		{ contextWindow: 2_000_000, maxTokens: 200_000 },
		{ contextWindow: UNK_CONTEXT_WINDOW, maxTokens: 4_000 },
		{ contextWindow: 64_000, maxTokens: UNK_MAX_TOKENS },
		{ contextWindow: UNK_CONTEXT_WINDOW, maxTokens: UNK_MAX_TOKENS, reasoning: true },
		{
			contextWindow: UNK_CONTEXT_WINDOW,
			maxTokens: UNK_MAX_TOKENS,
			api: "openai-responses" as const,
		},
	])("model-manager merge preserves non-placeholder already-mapped Muse limits %j", async overrides => {
		const providerId = "opencode-go";
		const id = "muse-spark-1.3-contributor";
		const discovered = { ...model(providerId, id), ...overrides };
		const result = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels: [getBundledModel(providerId, id)],
				cacheDbPath,
				fetchDynamicModels: async () => [discovered],
			},
			"online",
		);
		expect(result.models[0]).toMatchObject({
			api: "openai-responses",
			reasoning: true,
			contextWindow: overrides.contextWindow,
			maxTokens: overrides.maxTokens,
		});
	});

	test.each([
		["opencode-go", "muse-spark-1.2-contributor"],
		["opencode-go", "muse-spark-1.4-contributor"],
		["other-provider", "muse-spark-1.3-contributor"],
	])("does not reinterpret placeholders for %s/%s", async (providerId, id) => {
		const reference = {
			...getBundledModel("opencode-go", "muse-spark-1.3-contributor"),
			provider: providerId,
			id,
		};
		const result = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels: [reference],
				cacheDbPath,
				fetchDynamicModels: async () => [
					{
						...model(providerId, id),
						contextWindow: UNK_CONTEXT_WINDOW,
						maxTokens: UNK_MAX_TOKENS,
					},
				],
			},
			"online",
		);
		expect(result.models[0]).toMatchObject({
			contextWindow: UNK_CONTEXT_WINDOW,
			maxTokens: UNK_MAX_TOKENS,
		});
	});

	test("reuses a fresh authoritative cache without discovery", async () => {
		const providerId = "cache-authoritative";
		const staticModels = [model(providerId, "static")];
		const cachedModels = [...staticModels, model(providerId, "cached")];
		let discoveryCalls = 0;
		const now = 1_700_000_000_000;
		const provenance = "credential-a\u0000https://provider-a.example.test";
		writeModelCache(
			providerId,
			now,
			cachedModels,
			true,
			fingerprint(staticModels),
			cacheDbPath,
			["cached"],
			provenance,
		);

		const result = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				cacheDynamicModelProvenance: provenance,
				now: () => now,
				fetchDynamicModels: async () => {
					discoveryCalls += 1;
					return [model(providerId, "network")];
				},
			},
			"online-if-uncached",
		);

		expect(discoveryCalls).toBe(0);
		expect(result.stale).toBe(false);
		expect(result.models.map(entry => entry.id)).toEqual(["static", "cached"]);
	});

	test("refreshes a fresh legacy cache when provenance enables dynamic discovery", async () => {
		const providerId = "cache-legacy-dynamic-catalog";
		const staticModels = [model(providerId, "static")];
		const now = 1_700_000_000_000;
		const provenance = "credential-a\u0000https://provider-a.example.test";
		let discoveryCalls = 0;
		writeModelCache(providerId, now, staticModels, true, fingerprint(staticModels), cacheDbPath);

		const result = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				cacheDynamicModelProvenance: provenance,
				now: () => now,
				fetchDynamicModels: async () => {
					discoveryCalls += 1;
					return [model(providerId, "dynamic")];
				},
			},
			"online-if-uncached",
		);

		expect(discoveryCalls).toBe(1);
		expect(result.fetched).toBe(true);
		expect(result.models.map(entry => entry.id)).toEqual(["static", "dynamic"]);
		expect(readModelCache<Api>(providerId, CACHE_TTL_MS, () => now, cacheDbPath)).toMatchObject({
			authoritative: true,
			dynamicModelIds: ["dynamic"],
			dynamicModelProvenance: provenance,
		});
	});

	test("coalesces concurrent failed refreshes of a legacy provenance cache", async () => {
		const providerId = "cache-concurrent-legacy-dynamic-catalog";
		const staticModels = [model(providerId, "static")];
		const now = 1_700_000_000_000;
		const provenance = "credential-a\u0000https://provider-a.example.test";
		const fetchStarted = Promise.withResolvers<void>();
		const releaseFetch = Promise.withResolvers<void>();
		let discoveryCalls = 0;
		writeModelCache(providerId, now, staticModels, true, fingerprint(staticModels), cacheDbPath);
		const options = {
			providerId,
			staticModels,
			cacheDbPath,
			cacheDynamicModelProvenance: provenance,
			now: () => now,
			fetchDynamicModels: async () => {
				discoveryCalls += 1;
				fetchStarted.resolve();
				await releaseFetch.promise;
				return null;
			},
		};

		const first = resolveProviderModels<Api>(options, "online-if-uncached");
		await fetchStarted.promise;
		const second = resolveProviderModels<Api>(options, "online-if-uncached");
		expect(discoveryCalls).toBe(1);

		releaseFetch.resolve();
		const [firstResult, secondResult] = await Promise.all([first, second]);
		expect(firstResult.stale).toBe(true);
		expect(secondResult.stale).toBe(true);
		expect(readModelCache<Api>(providerId, CACHE_TTL_MS, () => now, cacheDbPath)).toMatchObject({
			authoritative: false,
			dynamicModelIds: [],
			dynamicModelProvenance: provenance,
		});

		await resolveProviderModels<Api>(options, "online-if-uncached");
		expect(discoveryCalls).toBe(1);
	});

	test("coalesces concurrent refreshes when the cache is missing", async () => {
		const providerId = "cache-concurrent-missing-dynamic-catalog";
		const staticModels = [model(providerId, "static")];
		const now = 1_700_000_000_000;
		const provenance = "credential-a\u0000https://provider-a.example.test";
		const fetchStarted = Promise.withResolvers<void>();
		const releaseFetch = Promise.withResolvers<void>();
		let discoveryCalls = 0;
		const options = {
			providerId,
			staticModels,
			cacheDbPath,
			cacheDynamicModelProvenance: provenance,
			now: () => now,
			fetchDynamicModels: async () => {
				discoveryCalls += 1;
				fetchStarted.resolve();
				await releaseFetch.promise;
				return [model(providerId, "dynamic")];
			},
		};

		const first = resolveProviderModels<Api>(options, "online-if-uncached");
		await fetchStarted.promise;
		const second = resolveProviderModels<Api>(options, "online-if-uncached");
		expect(discoveryCalls).toBe(1);

		releaseFetch.resolve();
		const [firstResult, secondResult] = await Promise.all([first, second]);
		expect(firstResult.models.map(entry => entry.id)).toEqual(["static", "dynamic"]);
		expect(secondResult.models.map(entry => entry.id)).toEqual(["static", "dynamic"]);
	});

	test("keeps explicit online refreshes independent of cold-start coalescing", async () => {
		const providerId = "cache-explicit-online-not-coalesced";
		const staticModels = [model(providerId, "static")];
		const now = 1_700_000_000_000;
		const provenance = "credential-a\u0000https://provider-a.example.test";
		const fetches: Array<PromiseWithResolvers<void>["resolve"]> = [];
		let discoveryCalls = 0;
		const options = {
			providerId,
			staticModels,
			cacheDbPath,
			cacheDynamicModelProvenance: provenance,
			now: () => now,
			fetchDynamicModels: async () => {
				const callIndex = discoveryCalls + 1;
				discoveryCalls = callIndex;
				const gate = Promise.withResolvers<void>();
				fetches.push(gate.resolve);
				await gate.promise;
				return [model(providerId, `dynamic-${callIndex}`)];
			},
		};

		const older = resolveProviderModels<Api>(options, "online");
		await Bun.sleep(0);
		const newer = resolveProviderModels<Api>(options, "online");
		await Bun.sleep(0);
		// An explicit refresh owns its fetch: neither call waits on the other.
		expect(discoveryCalls).toBe(2);
		for (const release of fetches) release();
		const [olderResult, newerResult] = await Promise.all([older, newer]);
		expect(olderResult.models.map(entry => entry.id)).toEqual(["static", "dynamic-1"]);
		expect(newerResult.models.map(entry => entry.id)).toEqual(["static", "dynamic-2"]);
	});

	test("sanitizes poisoned cached display names", async () => {
		const providerId = "cache-poisoned-display-name";
		const now = 1_700_000_000_000;
		const poisoned = { ...model(providerId, "cached-id"), name: `\u001b]0;pwned\u0007Cached\n${"x".repeat(300)}` };
		writeModelCache(providerId, now, [poisoned], true, "empty", cacheDbPath);

		const result = await resolveProviderModels<Api>(
			{ providerId, staticModels: [], cacheDbPath, now: () => now },
			"offline",
		);

		expect(result.models[0]?.name).toBe("Cached x".padEnd(200, "x"));
		expect(result.models[0]?.name).toMatch(/^[^\x00-\x1f\x7f]*$/);
	});

	test("retains authoritative dynamic IDs separately from merged static models", async () => {
		const providerId = "cache-authoritative-ids";
		const staticModels = [model(providerId, "static")];
		const now = 1_700_000_000_000;

		const fetched = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				cacheDynamicModelProvenance: "credential-a\u0000https://provider-a.example.test",
				now: () => now,
				fetchDynamicModels: async () => [model(providerId, "dynamic")],
			},
			"online",
		);
		expect(fetched.models.map(entry => entry.id)).toEqual(["static", "dynamic"]);
		expect(fetched.dynamicModelIds).toEqual(["dynamic"]);

		const cached = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				cacheDynamicModelProvenance: "credential-a\u0000https://provider-a.example.test",
				now: () => now,
				fetchDynamicModels: async () => {
					throw new Error("fresh cache must be reused");
				},
			},
			"online-if-uncached",
		);
		expect(cached.models.map(entry => entry.id)).toEqual(["static", "dynamic"]);
		expect(cached.dynamicModelIds).toEqual(["dynamic"]);
	});

	test("retains fresh cached dynamic IDs when static transport drift forces a cache re-merge", async () => {
		const providerId = "cache-authoritative-remerge";
		const now = 1_700_000_000_000;
		const initialStatic = [model(providerId, "static")];
		await resolveProviderModels<Api>(
			{
				providerId,
				staticModels: initialStatic,
				cacheDbPath,
				cacheDynamicModelProvenance: "credential-a\u0000https://provider-a.example.test",
				now: () => now,
				fetchDynamicModels: async () => [model(providerId, "dynamic")],
			},
			"online",
		);

		const changedStatic = [{ ...model(providerId, "static"), baseUrl: "https://changed.example.test/v1" }];
		const cached = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels: changedStatic,
				cacheDbPath,
				cacheDynamicModelProvenance: "credential-a\u0000https://provider-a.example.test",
				now: () => now,
				fetchDynamicModels: async () => {
					throw new Error("fresh cache must be reused");
				},
			},
			"online-if-uncached",
		);

		expect(cached.fetched).toBe(false);
		expect(cached.stale).toBe(false);
		expect(cached.dynamicModelIds).toEqual(["dynamic"]);
	});

	test("does not reuse cached dynamic IDs after an offline credential or endpoint change", async () => {
		const providerId = "cache-provenance-change";
		const staticModels = [model(providerId, "static")];
		const now = 1_700_000_000_000;
		await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				cacheDynamicModelProvenance: "credential-a\u0000https://provider-a.example.test",
				now: () => now,
				fetchDynamicModels: async () => [model(providerId, "dynamic")],
			},
			"online",
		);

		const offline = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				cacheDynamicModelProvenance: "credential-b\u0000https://provider-b.example.test",
				now: () => now,
				fetchDynamicModels: async () => {
					throw new Error("offline refresh must not fetch");
				},
			},
			"offline",
		);

		expect(offline.models.map(entry => entry.id)).toEqual(["static", "dynamic"]);
		expect(offline.dynamicModelIds).toBeUndefined();
	});

	test("withholds matching cached dynamic IDs during offline refresh", async () => {
		const providerId = "cache-offline-provenance";
		const staticModels = [model(providerId, "static")];
		const now = 1_700_000_000_000;
		const provenance = "credential-a\u0000https://provider-a.example.test";
		await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				cacheDynamicModelProvenance: provenance,
				now: () => now,
				fetchDynamicModels: async () => [model(providerId, "dynamic")],
			},
			"online",
		);

		const offline = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				cacheDynamicModelProvenance: provenance,
				now: () => now,
				fetchDynamicModels: async () => {
					throw new Error("offline refresh must not fetch");
				},
			},
			"offline",
		);

		expect(offline.models.map(entry => entry.id)).toEqual(["static", "dynamic"]);
		expect(offline.dynamicModelIds).toBeUndefined();
	});

	test("refreshes missing and stale caches", async () => {
		const now = 1_700_000_000_000;
		for (const [providerId, cachedAt] of [
			["cache-missing", undefined],
			["cache-stale", now - CACHE_TTL_MS - 1],
		] as const) {
			const staticModels = [model(providerId, "static")];
			if (cachedAt !== undefined) {
				writeModelCache(providerId, cachedAt, staticModels, true, fingerprint(staticModels), cacheDbPath);
			}
			let discoveryCalls = 0;

			const result = await resolveProviderModels<Api>(
				{
					providerId,
					staticModels,
					cacheDbPath,
					now: () => now,
					fetchDynamicModels: async () => {
						discoveryCalls += 1;
						return [model(providerId, "network")];
					},
				},
				"online-if-uncached",
			);

			expect(discoveryCalls, providerId).toBe(1);
			expect(result.stale, providerId).toBe(false);
			expect(
				result.models.some(entry => entry.id === "network"),
				providerId,
			).toBe(true);
		}
	});

	test("retries a fresh non-authoritative cache at the five-minute boundary", async () => {
		const providerId = "cache-non-authoritative";
		const staticModels = [model(providerId, "static")];
		const cachedModels = [...staticModels, model(providerId, "cached")];
		const cachedAt = 1_700_000_000_000;
		let now = cachedAt + NON_AUTHORITATIVE_RETRY_MS - 1;
		let discoveryCalls = 0;
		writeModelCache(providerId, cachedAt, cachedModels, false, fingerprint(staticModels), cacheDbPath);
		const options = {
			providerId,
			staticModels,
			cacheDbPath,
			now: () => now,
			fetchDynamicModels: async () => {
				discoveryCalls += 1;
				return [model(providerId, "network")];
			},
		};

		const beforeBoundary = await resolveProviderModels<Api>(options, "online-if-uncached");
		expect(discoveryCalls).toBe(0);
		expect(beforeBoundary.stale).toBe(true);
		expect(beforeBoundary.models.some(entry => entry.id === "cached")).toBe(true);

		now = cachedAt + NON_AUTHORITATIVE_RETRY_MS;
		const atBoundary = await resolveProviderModels<Api>(options, "online-if-uncached");
		expect(discoveryCalls).toBe(1);
		expect(atBoundary.stale).toBe(false);
		expect(atBoundary.models.some(entry => entry.id === "network")).toBe(true);
	});

	test("preserves retry backoff after discovery fails without provenance", async () => {
		const providerId = "cache-failed-discovery-without-provenance";
		const staticModels = [model(providerId, "static")];
		const cachedAt = 1_700_000_000_000;
		let now = cachedAt;
		let discoveryCalls = 0;
		const options = {
			providerId,
			staticModels,
			cacheDbPath,
			now: () => now,
			fetchDynamicModels: async () => {
				discoveryCalls += 1;
				return null;
			},
		};

		await resolveProviderModels<Api>(options, "online-if-uncached");
		expect(discoveryCalls).toBe(1);
		expect(readModelCache<Api>(providerId, CACHE_TTL_MS, () => now, cacheDbPath)?.dynamicModelIds).toBeUndefined();

		now = cachedAt + NON_AUTHORITATIVE_RETRY_MS - 1;
		const beforeBoundary = await resolveProviderModels<Api>(options, "online-if-uncached");
		expect(discoveryCalls).toBe(1);
		expect(beforeBoundary.stale).toBe(true);

		now = cachedAt + NON_AUTHORITATIVE_RETRY_MS;
		await resolveProviderModels<Api>(options, "online-if-uncached");
		expect(discoveryCalls).toBe(2);
	});

	test("falls back safely when discovery throws or returns null", async () => {
		for (const failure of ["throw", "null"] as const) {
			const providerId = `cache-fallback-${failure}`;
			const staticModels = [model(providerId, "static")];
			const result = await resolveProviderModels<Api>(
				{
					providerId,
					staticModels,
					cacheDbPath,
					fetchDynamicModels: async () => {
						if (failure === "throw") throw new Error("discovery failed");
						return null;
					},
				},
				"online-if-uncached",
			);

			expect(result.stale, failure).toBe(true);
			expect(
				result.models.map(entry => entry.id),
				failure,
			).toEqual(["static"]);
		}
	});

	test("does not present stale or failed catalog IDs as live evidence", async () => {
		const providerId = "cache-unproven-ids";
		const staticModels = [model(providerId, "static")];
		const result = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				fetchDynamicModels: async () => null,
			},
			"online",
		);

		expect(result.models.map(entry => entry.id)).toEqual(["static"]);
		expect(result.stale).toBe(true);
		expect(result.dynamicModelIds).toBeUndefined();
	});

	test("does not publish successful dynamic models when the cache guard denies publication", async () => {
		const providerId = "cache-guard-success-denied";
		const now = 1_700_000_000_000;

		await resolveProviderModels<Api>(
			{
				providerId,
				staticModels: [model(providerId, "static")],
				cacheDbPath,
				now: () => now,
				canPublishCache: () => false,
				fetchDynamicModels: async () => [model(providerId, "dynamic")],
			},
			"online",
		);

		expect(readModelCache<Api>(providerId, CACHE_TTL_MS, () => now, cacheDbPath)).toBeNull();
	});

	test("does not consume or overwrite a concurrent cache row from another discovery context after a failed fetch", async () => {
		const providerId = "cache-failed-fetch-cross-context-race";
		const staticModels = [model(providerId, "static")];
		const now = 1_700_000_000_000;
		const provenanceA = "credential-a\u0000https://provider-a.example.test";
		const provenanceB = "credential-b\u0000https://provider-b.example.test";
		const modelsA = [...staticModels, model(providerId, "dynamic-a")];
		const modelsB = [...staticModels, model(providerId, "dynamic-b")];
		writeModelCache(
			providerId,
			now,
			modelsA,
			true,
			fingerprint(staticModels),
			cacheDbPath,
			["dynamic-a"],
			provenanceA,
		);

		const fetchStarted = Promise.withResolvers<void>();
		const fetchResume = Promise.withResolvers<readonly Model<Api>[] | null>();
		const pending = resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				cacheDynamicModelProvenance: provenanceA,
				now: () => now,
				fetchDynamicModels: async () => {
					fetchStarted.resolve();
					return fetchResume.promise;
				},
			},
			"online",
		);

		await fetchStarted.promise;
		writeModelCache(
			providerId,
			now + 1,
			modelsB,
			true,
			fingerprint(staticModels),
			cacheDbPath,
			["dynamic-b"],
			provenanceB,
		);
		fetchResume.resolve(null);

		const result = await pending;
		expect(result.models.map(entry => entry.id)).not.toContain("dynamic-b");
		expect(result.dynamicModelIds ?? []).not.toContain("dynamic-b");

		const cache = readModelCache<Api>(providerId, CACHE_TTL_MS, () => now + 1, cacheDbPath);
		expect(cache).toMatchObject({
			authoritative: true,
			updatedAt: now + 1,
			dynamicModelIds: ["dynamic-b"],
			dynamicModelProvenance: provenanceB,
		});
		expect(cache?.models.map(entry => entry.id)).toEqual(["static", "dynamic-b"]);
	});

	test("does not serve or relabel a legacy row from another discovery User-Agent after a failed fetch", async () => {
		for (const [context, provenance] of [
			["unbound", undefined],
			["bound", "credential-a\u0000https://provider-a.example.test"],
		] as const) {
			const providerId = `cache-failed-fetch-old-user-agent-${context}`;
			const staticModels = [model(providerId, "static")];
			const oldUserAgent = "antigravity-ide";
			const currentUserAgent = "antigravity/cli/1.3.4";
			const now = 1_700_000_000_000;
			const oldCatalog = [...staticModels, model(providerId, "old-dynamic")];
			writeModelCache(
				providerId,
				now,
				oldCatalog,
				true,
				fingerprint(staticModels),
				cacheDbPath,
				undefined,
				undefined,
				oldUserAgent,
			);

			let discoveryCalls = 0;
			const options = {
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now,
				discoveryUserAgent: currentUserAgent,
				...(provenance === undefined ? {} : { cacheDynamicModelProvenance: provenance }),
				fetchDynamicModels: async () => {
					discoveryCalls += 1;
					return null;
				},
			};

			const failedRefresh = await resolveProviderModels<Api>(options, "online");
			expect(
				failedRefresh.models.map(entry => entry.id),
				context,
			).toEqual(["static"]);
			expect(discoveryCalls, context).toBe(1);
			expect(
				readModelCache<Api>(providerId, CACHE_TTL_MS, () => now, cacheDbPath, currentUserAgent),
				context,
			).toBe(null);
			expect(
				readModelCache<Api>(providerId, CACHE_TTL_MS, () => now, cacheDbPath),
				context,
			).toMatchObject({
				authoritative: true,
				discoveryUserAgent: oldUserAgent,
				models: oldCatalog,
			});

			await resolveProviderModels<Api>(options, "online-if-uncached");
			expect(discoveryCalls, `${context} context retries under the new User-Agent`).toBe(2);
			expect(
				readModelCache<Api>(providerId, CACHE_TTL_MS, () => now, cacheDbPath),
				context,
			).toMatchObject({
				discoveryUserAgent: oldUserAgent,
				models: oldCatalog,
			});
		}
	});

	test("inserts a non-authoritative tombstone when a failed fetch has no cache row", async () => {
		for (const staticIds of [[], ["static"]] as const) {
			const providerId = `cache-failed-fetch-missing-row-tombstone-${staticIds.length === 0 ? "empty" : "static"}`;
			const staticModels = staticIds.map(id => model(providerId, id));
			const now = 1_700_000_000_000;

			expect(readModelCache<Api>(providerId, CACHE_TTL_MS, () => now, cacheDbPath)).toBeNull();

			const result = await resolveProviderModels<Api>(
				{
					providerId,
					staticModels,
					cacheDbPath,
					now: () => now,
					fetchDynamicModels: async () => null,
				},
				"online",
			);

			expect(result.models.map(entry => entry.id)).toEqual([...staticIds]);
			expect(result.dynamicModelIds).toBeUndefined();
			expect(readModelCache<Api>(providerId, CACHE_TTL_MS, () => now, cacheDbPath)).toMatchObject({
				authoritative: false,
				updatedAt: now,
				dynamicModelIds: undefined,
				dynamicModelProvenance: undefined,
				models: staticIds.map(id => expect.objectContaining({ id })),
			});
		}
	});

	test("applies non-authoritative retry backoff to a bound failed-fetch tombstone instead of refetching on every visit", async () => {
		const providerId = "cache-tombstone-retry-backoff";
		const staticModels = [model(providerId, "static")];
		const now = 1_700_000_000_000;
		const provenance = "credential-a\u0000https://provider-a.example.test";
		let discoveryCalls = 0;

		// Failed fetch with no prior row: a non-authoritative tombstone lands.
		const failed = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now,
				cacheDynamicModelProvenance: provenance,
				fetchDynamicModels: async () => {
					discoveryCalls += 1;
					return null;
				},
			},
			"online",
		);
		expect(failed.models.map(entry => entry.id)).toEqual(["static"]);
		expect(discoveryCalls).toBe(1);
		expect(readModelCache<Api>(providerId, CACHE_TTL_MS, () => now, cacheDbPath)).toMatchObject({
			authoritative: false,
		});

		// A fresh-but-non-authoritative tombstone must not force a network
		// attempt on the next non-offline visit: the standard retry backoff
		// applies, so online-if-uncached answers from the row without fetching.
		const revisit = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now + 1000,
				cacheDynamicModelProvenance: provenance,
				fetchDynamicModels: async () => {
					discoveryCalls += 1;
					return [model(providerId, "dynamic")];
				},
			},
			"online-if-uncached",
		);
		expect(revisit.fetched).toBe(false);
		expect(discoveryCalls).toBe(1);
		expect(revisit.models.map(entry => entry.id)).toEqual(["static"]);

		// Once the row ages past the retry interval, the fetch resumes.
		const afterBackoff = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now + 1000 + NON_AUTHORITATIVE_RETRY_MS,
				cacheDynamicModelProvenance: provenance,
				fetchDynamicModels: async () => {
					discoveryCalls += 1;
					return [model(providerId, "dynamic")];
				},
			},
			"online-if-uncached",
		);
		expect(afterBackoff.fetched).toBe(true);
		expect(discoveryCalls).toBe(2);
	});

	test("online refresh bypasses a fresh non-authoritative retry backoff", async () => {
		const providerId = "cache-online-bypasses-non-authoritative-backoff";
		const staticModels = [model(providerId, "static")];
		const now = 1_700_000_000_000;
		const provenance = "credential-a\u0000https://provider-a.example.test";
		let discoveryCalls = 0;

		const failed = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now,
				cacheDynamicModelProvenance: provenance,
				fetchDynamicModels: async () => {
					discoveryCalls += 1;
					return null;
				},
			},
			"online",
		);
		expect(failed.models.map(entry => entry.id)).toEqual(["static"]);
		expect(discoveryCalls).toBe(1);

		// The tombstone is fresh and non-authoritative, so online-if-uncached honors
		// retry backoff, but an explicit online refresh still fetches immediately.
		const forced = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now + 1000,
				cacheDynamicModelProvenance: provenance,
				fetchDynamicModels: async () => {
					discoveryCalls += 1;
					return [model(providerId, "dynamic")];
				},
			},
			"online",
		);
		expect(forced.fetched).toBe(true);
		expect(discoveryCalls).toBe(2);
		expect(forced.models.map(entry => entry.id)).toEqual(["static", "dynamic"]);
	});

	test("fails closed when a failed fetch re-reads a same-provenance row with inconsistent or absent dynamic IDs", async () => {
		for (const inconsistentIds of [undefined, ["dynamic-a"]] as const) {
			const providerId = `cache-failed-fetch-inconsistent-ids-${inconsistentIds === undefined ? "absent" : "mismatch"}`;
			const staticModels = [model(providerId, "static")];
			const now = 1_700_000_000_000;
			const provenanceA = "credential-a\u0000https://provider-a.example.test";
			writeModelCache(
				providerId,
				now,
				[...staticModels, model(providerId, "dynamic-a")],
				true,
				fingerprint(staticModels),
				cacheDbPath,
				["dynamic-a"],
				provenanceA,
			);

			const fetchStarted = Promise.withResolvers<void>();
			const fetchResume = Promise.withResolvers<readonly Model<Api>[] | null>();
			const pending = resolveProviderModels<Api>(
				{
					providerId,
					staticModels,
					cacheDbPath,
					cacheDynamicModelProvenance: provenanceA,
					now: () => now,
					fetchDynamicModels: async () => {
						fetchStarted.resolve();
						return fetchResume.promise;
					},
				},
				"online",
			);

			await fetchStarted.promise;
			writeModelCache(
				providerId,
				now + 1,
				[...staticModels, model(providerId, "inconsistent")],
				true,
				fingerprint(staticModels),
				cacheDbPath,
				inconsistentIds,
				provenanceA,
			);
			fetchResume.resolve(null);

			const result = await pending;
			expect(result.models.map(entry => entry.id)).not.toContain("inconsistent");
			expect(result.dynamicModelIds ?? []).not.toContain("inconsistent");

			const cache = readModelCache<Api>(providerId, CACHE_TTL_MS, () => now + 1, cacheDbPath);
			expect(cache).toMatchObject({
				authoritative: true,
				updatedAt: now + 1,
				dynamicModelIds: inconsistentIds,
				dynamicModelProvenance: provenanceA,
			});
			expect(cache?.models.map(entry => entry.id)).toEqual(["static", "inconsistent"]);
		}
	});

	test("falls back to same-context cached models when a later dynamic fetch fails", async () => {
		const providerId = "cache-failed-fetch-same-context";
		const staticModels = [model(providerId, "static")];
		const now = 1_700_000_000_000;
		const provenance = "credential-a\u0000https://provider-a.example.test";
		writeModelCache(
			providerId,
			now,
			[...staticModels, model(providerId, "dynamic-a")],
			true,
			fingerprint(staticModels),
			cacheDbPath,
			["dynamic-a"],
			provenance,
		);

		const result = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				cacheDynamicModelProvenance: provenance,
				now: () => now,
				fetchDynamicModels: async () => null,
			},
			"online",
		);

		expect(result.models.map(entry => entry.id)).toEqual(["static", "dynamic-a"]);
		expect(result.dynamicModelIds).toBeUndefined();
	});

	test.each([
		"refresh",
		"insert",
		"update",
	] as const)("retains Copilot subscription and withdrawal evidence from the %s winner", async race => {
		const providerId = "github-copilot";
		const staticModels = [model(providerId, "static")];
		const now = 1_700_000_000_000;
		const provenance = "account-a";
		const publish = (id: string, authoritative: boolean) =>
			writeModelCache(
				providerId,
				now - 1000,
				[...staticModels, model(providerId, id)],
				authoritative,
				fingerprint(staticModels),
				cacheDbPath,
				[id],
				provenance,
				undefined,
				[`withdrawn-${id}`],
			);
		if (race !== "insert") publish("old", race === "refresh");
		const result = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				cacheDynamicModelProvenance: provenance,
				now: () => now,
				fetchDynamicModelsWithWithdrawals: async () => {
					if (race === "refresh") publish("winner", true);
					return null;
				},
				canPublishCache: () => {
					if (race !== "refresh") publish("winner", true);
					return true;
				},
			},
			"online",
		);
		expect(result.models.map(row => row.id)).toEqual(["static", "winner"]);
		expect(result).toMatchObject({
			dynamicModelIds: ["winner"],
			withheldModelIds: ["withdrawn-winner"],
			fallbackSnapshotRejected: false,
			fetched: false,
			stale: true,
			cacheAuthoritative: true,
			cacheFresh: true,
		});
		expect(readModelCache(providerId, CACHE_TTL_MS, () => now, cacheDbPath)?.updatedAt).toBe(now - 1000);
	});

	test("propagates withdrawals from a fresh authoritative fallback snapshot after an explicit online failure", async () => {
		const providerId = "cache-failed-fetch-withdrawal-fallback";
		const staticModels = [model(providerId, "static")];
		const kept = model(providerId, "kept");
		const now = 1_700_000_000_000;
		const provenance = "credential-a\u0000https://provider-a.example.test";
		const staticFingerprint = fingerprint(staticModels);
		writeModelCache(
			providerId,
			now,
			[...staticModels, kept],
			true,
			staticFingerprint,
			cacheDbPath,
			["kept"],
			provenance,
		);

		const result = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				cacheDynamicModelProvenance: provenance,
				now: () => now,
				fetchDynamicModelsWithWithdrawals: async () => {
					// Another same-context registry publishes a fresh authoritative
					// withdrawal while this explicit refresh is in flight, then the
					// refresh fails and must reuse that verified snapshot.
					writeModelCache(
						providerId,
						now,
						[...staticModels, kept],
						true,
						staticFingerprint,
						cacheDbPath,
						["kept"],
						provenance,
						undefined,
						["withdrawn-a"],
					);
					return null;
				},
			},
			"online",
		);

		expect(result.withheldModelIds).toEqual(["withdrawn-a"]);
		expect(result.models.map(entry => entry.id)).toEqual(["static", "kept"]);
	});

	// Contract change (P2): retained withdrawals are same-provenance evidence,
	// not authority over the admitted model list. A failed refresh demotes the
	// row while keeping its withdrawals, so a later reuse must still surface
	// them instead of letting a warm peer keep offering the withdrawn ID.
	test("returns preserved withdrawals from a non-authoritative cache row without a fetcher", async () => {
		const providerId = "cache-non-authoritative-withheld";
		const staticModels = [model(providerId, "static")];
		const now = 1_700_000_000_000;
		const provenance = "credential-a\u0000https://provider-a.example.test";
		writeModelCache(
			providerId,
			now,
			[...staticModels, model(providerId, "dynamic-a")],
			true,
			fingerprint(staticModels),
			cacheDbPath,
			["dynamic-a"],
			provenance,
			undefined,
			["withdrawn-a"],
		);

		const failed = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now,
				cacheDynamicModelProvenance: provenance,
				fetchDynamicModelsWithWithdrawals: async () => null,
			},
			"online",
		);
		expect(failed.withheldModelIds).toEqual(["withdrawn-a"]);
		expect(readModelCache<Api>(providerId, CACHE_TTL_MS, () => now, cacheDbPath)).toMatchObject({
			authoritative: false,
			withheldModelIds: ["withdrawn-a"],
		});

		const reusedWithoutFetcher = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now + 1000,
				cacheDynamicModelProvenance: provenance,
			},
			"online-if-uncached",
		);
		expect(reusedWithoutFetcher.withheldModelIds).toEqual(["withdrawn-a"]);
		expect(reusedWithoutFetcher.cacheAuthoritative).toBe(false);
		expect(reusedWithoutFetcher.models.map(entry => entry.id)).toEqual(["static", "dynamic-a"]);
	});

	// A legacy cache row predates provenance-bound dynamic IDs. A failed refresh
	// rewrites it with the current provenance and an empty dynamic ID list, but
	// must not launder its old withdrawal column into that new context: the next
	// reuse would otherwise trust withdrawals that were never confirmed for the
	// current provenance. The CAS still compares the legacy row's withheld value.
	test.each(["legacy", "expired"])("does not refresh %s withdrawal evidence after a failed refresh", async kind => {
		const providerId = "cache-legacy-withheld-provenance";
		const staticModels = [model(providerId, "static")];
		const now = 1_700_000_000_000;
		const provenance = "credential-a\u0000https://provider-a.example.test";
		writeModelCache(
			providerId,
			kind === "expired" ? now - CACHE_TTL_MS - 1 : now,
			[...staticModels, model(providerId, "dynamic-a")],
			true,
			fingerprint(staticModels),
			cacheDbPath,
			kind === "expired" ? ["dynamic-a"] : undefined,
			kind === "expired" ? provenance : undefined,
			undefined,
			["withdrawn-legacy"],
		);

		const failed = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now,
				cacheDynamicModelProvenance: provenance,
				fetchDynamicModelsWithWithdrawals: async () => null,
			},
			"online",
		);
		expect(failed.withheldModelIds).toBeUndefined();

		const refreshed = readModelCache<Api>(providerId, CACHE_TTL_MS, () => now, cacheDbPath);
		expect(refreshed).toMatchObject({
			authoritative: false,
			dynamicModelIds: [],
			dynamicModelProvenance: provenance,
		});
		expect(refreshed?.withheldModelIds).toBeUndefined();

		const reused = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now + 1000,
				cacheDynamicModelProvenance: provenance,
			},
			"online-if-uncached",
		);
		expect(reused.withheldModelIds).toBeUndefined();
		expect(reused.models.map(entry => entry.id)).toEqual(kind === "expired" ? ["static", "dynamic-a"] : ["static"]);
	});

	test("refreshes a pre-withdrawal cache row before serving a withdrawal-aware manager", async () => {
		const providerId = "cache-pre-withdrawal-row";
		const staticModels = [model(providerId, "static")];
		const kept = model(providerId, "kept");
		const withdrawn = model(providerId, "withdrawn");
		const now = 1_700_000_000_000;
		const provenance = "credential-a\u0000https://provider-a.example.test";
		const legacyDb = new Database(cacheDbPath, { create: true });
		legacyDb.run(`
			CREATE TABLE model_cache (
				provider_id TEXT PRIMARY KEY,
				version INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				authoritative INTEGER NOT NULL DEFAULT 0,
				static_fingerprint TEXT NOT NULL DEFAULT '',
				dynamic_model_ids TEXT,
				dynamic_model_provenance TEXT,
				discovery_user_agent TEXT,
				models TEXT NOT NULL
			)
		`);
		legacyDb.run(
			`INSERT INTO model_cache (provider_id, version, updated_at, authoritative, static_fingerprint, dynamic_model_ids, dynamic_model_provenance, discovery_user_agent, models)
			 VALUES (?, 6, ?, 1, ?, ?, ?, ?, ?)`,
			[
				providerId,
				now,
				fingerprint(staticModels),
				JSON.stringify([withdrawn.id, kept.id]),
				provenance,
				null,
				JSON.stringify([staticModels[0], withdrawn, kept]),
			],
		);
		legacyDb.close();

		let fetches = 0;
		const result = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now + 1000,
				cacheDynamicModelProvenance: provenance,
				fetchDynamicModelsWithWithdrawals: async () => {
					fetches++;
					return { models: [kept], withheldModelIds: [withdrawn.id] };
				},
			},
			"online-if-uncached",
		);

		expect(fetches).toBe(1);
		expect(result.models.map(entry => entry.id)).toEqual(["static", "kept"]);
		expect(result.withheldModelIds).toEqual([withdrawn.id]);
		const cached = readModelCache<Api>(providerId, CACHE_TTL_MS, () => now + 1000, cacheDbPath);
		expect(cached?.withheldModelIds).toEqual([withdrawn.id]);
		expect(cached?.withdrawalEvidenceVersion).toBe(1);
	});

	test("does not serve a pre-withdrawal cache row offline to a withdrawal-aware manager", async () => {
		const providerId = "cache-pre-withdrawal-offline";
		const staticModels = [model(providerId, "static")];
		const withdrawn = model(providerId, "withdrawn");
		const now = 1_700_000_000_000;
		const provenance = "credential-a\u0000https://provider-a.example.test";
		const legacyDb = new Database(cacheDbPath, { create: true });
		legacyDb.run(`
			CREATE TABLE model_cache (
				provider_id TEXT PRIMARY KEY,
				version INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				authoritative INTEGER NOT NULL DEFAULT 0,
				static_fingerprint TEXT NOT NULL DEFAULT '',
				dynamic_model_ids TEXT,
				dynamic_model_provenance TEXT,
				discovery_user_agent TEXT,
				models TEXT NOT NULL
			)
		`);
		legacyDb.run(
			`INSERT INTO model_cache (provider_id, version, updated_at, authoritative, static_fingerprint, dynamic_model_ids, dynamic_model_provenance, discovery_user_agent, models)
			 VALUES (?, 6, ?, 1, ?, ?, ?, ?, ?)`,
			[
				providerId,
				now,
				fingerprint(staticModels),
				JSON.stringify([withdrawn.id]),
				provenance,
				null,
				JSON.stringify([staticModels[0], withdrawn]),
			],
		);
		legacyDb.close();

		const result = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now + 1000,
				cacheDynamicModelProvenance: provenance,
				fetchDynamicModelsWithWithdrawals: async () => {
					throw new Error("offline should not fetch");
				},
			},
			"offline",
		);

		expect(result.models.map(entry => entry.id)).toEqual(["static"]);
		expect(result.withheldModelIds).toBeUndefined();
	});

	test("transport repair masks withdrawn public rows only until the original expiry", async () => {
		const providerId = "repair-withdrawal";
		const staticModels = [model(providerId, "static")];
		const now = 1_700_000_000_000;
		writeModelCache<Api>(
			providerId,
			now,
			[{ ...staticModels[0]!, api: "anthropic-messages" }, model(providerId, "public")],
			true,
			fingerprint(staticModels),
			cacheDbPath,
			[],
			"account",
			undefined,
			["public"],
		);
		const options = {
			providerId,
			staticModels,
			cacheDbPath,
			cacheDynamicModelProvenance: "account",
			cacheTtlMs: CACHE_TTL_MS,
		};
		const repaired = await resolveProviderModels<Api>({ ...options, now: () => now + 50 }, "offline");
		expect(repaired.models.map(entry => entry.id)).toEqual(["static"]);
		expect(repaired.models[0]?.api).toBe("openai-completions");
		const expired = await resolveProviderModels<Api>({ ...options, now: () => now + CACHE_TTL_MS + 1 }, "offline");
		expect(expired.models.map(entry => entry.id)).toContain("public");
		expect(expired.withheldModelIds).toBeUndefined();
	});

	test("does not promote a non-authoritative cache row during static transport repair", async () => {
		const providerId = "cache-repair-non-authoritative";
		const staticModels: Model<Api>[] = [{ ...model(providerId, "static"), api: "anthropic-messages" }];
		const poisonedCache: Model<Api>[] = [{ ...model(providerId, "static"), api: "openai-completions" }];
		const now = 1_700_000_000_000;
		const provenance = "credential-a\u0000https://provider-a.example.test";
		writeModelCache(
			providerId,
			now,
			poisonedCache,
			false,
			fingerprint(staticModels),
			cacheDbPath,
			["static"],
			provenance,
			undefined,
			["withdrawn-a"],
		);

		const repaired = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now,
				cacheDynamicModelProvenance: provenance,
			},
			"online-if-uncached",
		);

		expect(repaired.cacheAuthoritative).toBe(false);
		// Static transport repair still does not promote the row's authority, but
		// preserves the fresh same-provenance withdrawal evidence it carries.
		expect(repaired.withheldModelIds).toEqual(["withdrawn-a"]);
		expect(repaired.models.find(entry => entry.id === "static")?.api).toBe("anthropic-messages");
		expect(readModelCache<Api>(providerId, CACHE_TTL_MS, () => now, cacheDbPath)).toMatchObject({
			authoritative: false,
			withheldModelIds: ["withdrawn-a"],
		});
	});

	test("does not downgrade an authoritative cache when the failed-fetch guard denies publication", async () => {
		const providerId = "cache-guard-failure-denied";
		const now = 1_700_000_000_000;
		const cachedAt = now - CACHE_TTL_MS - 1;
		const cachedModels = [model(providerId, "cached")];
		writeModelCache(providerId, cachedAt, cachedModels, true, fingerprint([]), cacheDbPath);

		await resolveProviderModels<Api>(
			{
				providerId,
				staticModels: [],
				cacheDbPath,
				now: () => now,
				canPublishCache: () => false,
				fetchDynamicModels: async () => null,
			},
			"online",
		);

		const cache = readModelCache<Api>(providerId, CACHE_TTL_MS * 2, () => now, cacheDbPath);
		expect(cache).toMatchObject({ authoritative: true, updatedAt: cachedAt, models: cachedModels });
	});

	test("publishes dynamic models by default and when the cache guard permits it", async () => {
		const now = 1_700_000_000_000;
		for (const [providerId, canPublishCache] of [
			["cache-guard-default", undefined],
			["cache-guard-allowed", () => true],
		] as const) {
			await resolveProviderModels<Api>(
				{
					providerId,
					staticModels: [],
					cacheDbPath,
					now: () => now,
					canPublishCache,
					fetchDynamicModels: async () => [model(providerId, "dynamic")],
				},
				"online",
			);

			expect(readModelCache<Api>(providerId, CACHE_TTL_MS, () => now, cacheDbPath)).toMatchObject({
				authoritative: true,
				models: [expect.objectContaining({ id: "dynamic" })],
			});
		}
	});

	test("preserves Muse Spark xhigh after dynamic OpenRouter discovery merges", async () => {
		const providerId = "openrouter";
		const muse = {
			...model(providerId, "meta/muse-spark-1.2"),
			name: "Meta: Muse Spark 1.2",
			baseUrl: "https://openrouter.ai/api/v1",
			reasoning: true,
			contextWindow: 1_048_576,
			maxTokens: 131_072,
		};

		const result = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels: [muse],
				cacheDbPath,
				fetchDynamicModels: async () => [{ ...muse, reasoning: false, thinking: undefined }],
			},
			"online",
		);

		expect(result.models).toContainEqual(
			expect.objectContaining({
				id: "meta/muse-spark-1.2",
				thinking: {
					mode: "effort",
					minLevel: Effort.Minimal,
					maxLevel: Effort.XHigh,
				},
			}),
		);
	});

	// #7748: concurrent writer protection with provenance mismatch and models.dev
	test("does not overwrite concurrent cache row when models.dev succeeds with provenance mismatch", async () => {
		const providerId = "cache-provenance-mismatch-concurrent-writer";
		const staticModels = [model(providerId, "static")];
		const now = 1_700_000_000_000;
		const provenanceA = "auth-a\u0000endpoint-a";
		const provenanceB = "auth-b\u0000endpoint-b";
		const modelsA = [...staticModels, model(providerId, "dynamic-a")];
		const modelsB = [...staticModels, model(providerId, "dynamic-b")];

		// Write initial cache with provenanceA
		writeModelCache(
			providerId,
			now,
			modelsA,
			true,
			fingerprint(staticModels),
			cacheDbPath,
			["dynamic-a"],
			provenanceA,
		);

		const fetchStarted = Promise.withResolvers<void>();
		const fetchResume = Promise.withResolvers<readonly Model<Api>[] | null>();

		// Start a request with provenanceB that has models.dev but a pending dynamic fetch
		const pending = resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now,
				cacheDynamicModelProvenance: provenanceB,
				fetchDynamicModels: async () => {
					fetchStarted.resolve();
					return fetchResume.promise;
				},
				modelsDev: {
					fetch: async () => ({}),
					map: () => [model(providerId, "from-dev")],
				},
			},
			"online",
		);

		await fetchStarted.promise;

		// While that request's fetch is pending, another context writes a newer row with provenanceB
		writeModelCache(
			providerId,
			now + 1,
			modelsB,
			true,
			fingerprint(staticModels),
			cacheDbPath,
			["dynamic-b"],
			provenanceB,
		);

		// Fail the dynamic fetch (as if it timed out)
		fetchResume.resolve(null);

		const result = await pending;

		// Result should include models.dev since that succeeded
		expect(result.models.map(m => m.id)).toContain("from-dev");

		// The CAS will fail because the row was changed by concurrent writer (from provenanceA to provenanceB),
		// so cacheModels is cleared. But the cache should still contain the newer row from the concurrent writer.
		const cachedAfter = readModelCache<Api>(providerId, CACHE_TTL_MS, () => now, cacheDbPath);
		expect(cachedAfter).toBeDefined();
		// Row should still be from concurrent writer (provenanceB with dynamic-b)
		expect(cachedAfter?.dynamicModelProvenance).toBe(provenanceB);
		expect(cachedAfter?.models.map(m => m.id)).toContain("dynamic-b");
		// Not overwritten with stale from-dev models
		expect(cachedAfter?.models.map(m => m.id)).not.toContain("from-dev");
	});

	// #7748: provenance mismatch should trigger cache rewrite when models.dev is fetched
	test("updates cache when models.dev fetch succeeds despite provenance mismatch", async () => {
		const providerId = "cache-provenance-mismatch-update";
		const staticModels = [model(providerId, "static")];
		const now = 1_700_000_000_000;
		const provenanceA = "auth-a\u0000endpoint-a";
		const provenanceB = "auth-b\u0000endpoint-b";

		// First, write a cache row with provenanceA and an empty dynamic_model_ids
		const cachedModels = [...staticModels, model(providerId, "old-dynamic")];
		writeModelCache(
			providerId,
			now,
			cachedModels,
			true,
			fingerprint(staticModels),
			cacheDbPath,
			[], // dynamic_model_ids is empty
			provenanceA, // provenance from old context
		);

		// Verify the cache row exists with the old provenance
		const cachedBefore = readModelCache<Api>(providerId, CACHE_TTL_MS, () => now, cacheDbPath);
		expect(cachedBefore).toBeDefined();
		expect(cachedBefore?.dynamicModelProvenance).toBe(provenanceA);
		expect(cachedBefore?.dynamicModelIds).toEqual([]);

		// Now fetch with provenanceB and models.dev results
		const modelsDevResults = [model(providerId, "new-from-dev")];
		const result = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now + 1000,
				// No dynamicFetcher, but with cacheDynamicModelProvenance (like anthropic)
				cacheDynamicModelProvenance: provenanceB,
				// Return models from models.dev
				modelsDev: {
					fetch: async () => ({}),
					map: () => modelsDevResults,
				},
			},
			"online",
		);

		// Verify that the result includes the models from models.dev
		expect(result.models.map(m => m.id)).toContain("new-from-dev");

		// Most importantly: verify the cache was updated with the new provenance
		const cachedAfter = readModelCache<Api>(providerId, CACHE_TTL_MS, () => now + 1000, cacheDbPath);
		expect(cachedAfter).toBeDefined();
		expect(cachedAfter?.dynamicModelProvenance).toBe(provenanceB); // Should be updated to new provenance
		expect(cachedAfter?.models.map(m => m.id)).toContain("new-from-dev"); // Should contain new models
	});

	// #7748: provenance mismatch with both dynamicFetcher and modelsDev
	test("prioritizes dynamicFetcher over models.dev but updates cache with new provenance", async () => {
		const providerId = "cache-provenance-dynamic-and-dev";
		const staticModels = [model(providerId, "static")];
		const now = 1_700_000_000_000;
		const provenanceA = "auth-a\u0000endpoint-a";
		const provenanceB = "auth-b\u0000endpoint-b";

		// First, write a cache row with provenanceA
		const cachedModels = [...staticModels, model(providerId, "old-dynamic")];
		writeModelCache(
			providerId,
			now,
			cachedModels,
			true,
			fingerprint(staticModels),
			cacheDbPath,
			[], // dynamic_model_ids is empty
			provenanceA,
		);

		// Fetch with provenanceB, both models.dev and dynamicFetcher
		const modelsDevResults = [model(providerId, "from-dev")];
		const dynamicResults = [model(providerId, "from-dynamic")];
		const result = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now + 1000,
				cacheDynamicModelProvenance: provenanceB,
				modelsDev: {
					fetch: async () => ({}),
					map: () => modelsDevResults,
				},
				fetchDynamicModels: async () => dynamicResults,
			},
			"online",
		);

		// Should include both models.dev and dynamic models
		expect(result.models.map(m => m.id)).toContain("from-dev");
		expect(result.models.map(m => m.id)).toContain("from-dynamic");

		// Cache should be updated with new provenance
		const cachedAfter = readModelCache<Api>(providerId, CACHE_TTL_MS, () => now + 1000, cacheDbPath);
		expect(cachedAfter).toBeDefined();
		expect(cachedAfter?.dynamicModelProvenance).toBe(provenanceB);
		expect(cachedAfter?.dynamicModelIds).toEqual(["from-dynamic"]); // Dynamic IDs should be recorded
		expect(cachedAfter?.models.map(m => m.id)).toContain("from-dynamic");
		expect(cachedAfter?.models.map(m => m.id)).toContain("from-dev");
	});

	// #7748: authority-only concurrent update with identical models/IDs/provenance
	test("does not overwrite concurrent authoritative flag change with identical content", async () => {
		const providerId = "cache-authority-only-update";
		const staticModels = [model(providerId, "static")];
		const now = 1_700_000_000_000;
		const provenance = "auth\u0000endpoint";
		const modelsWithDynamic = [...staticModels, model(providerId, "dynamic")];

		// Seed: row with identical content but authoritative=false
		writeModelCache(
			providerId,
			now,
			modelsWithDynamic,
			false, // not authoritative
			fingerprint(staticModels),
			cacheDbPath,
			[], // empty IDs
			provenance,
		);

		const fetchStarted = Promise.withResolvers<void>();
		const fetchResume = Promise.withResolvers<readonly Model<Api>[] | null>();

		// Request with matching provenance, gated dynamic fetch
		const pending = resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now,
				cacheDynamicModelProvenance: provenance,
				fetchDynamicModels: async () => {
					fetchStarted.resolve();
					return fetchResume.promise;
				},
				modelsDev: {
					fetch: async () => ({}),
					map: () => [model(providerId, "from-dev")],
				},
			},
			"online",
		);

		await fetchStarted.promise;

		// While pending, concurrent writer updates ONLY authoritative flag (same timestamp, same models, same IDs)
		writeModelCache(
			providerId,
			now, // same timestamp
			modelsWithDynamic, // identical models
			true, // authority changed: false -> true (this is the only change)
			fingerprint(staticModels), // same fingerprint
			cacheDbPath,
			[], // same empty IDs
			provenance, // same provenance
		);

		// Fetch fails
		fetchResume.resolve(null);

		const result = await pending;

		// Should return models.dev
		expect(result.models.map(m => m.id)).toContain("from-dev");

		// Cache should still have concurrent writer's authoritative flag=true (only change)
		const cachedAfter = readModelCache<Api>(providerId, CACHE_TTL_MS, () => now, cacheDbPath);
		expect(cachedAfter).toBeDefined();
		expect(cachedAfter?.authoritative).toBe(true); // From concurrent writer, should be preserved
		expect(cachedAfter?.dynamicModelIds).toEqual([]); // Same as before
		expect(cachedAfter?.models.map(m => m.id)).toContain("dynamic"); // Same as before
	});

	// #7748: metadata-only concurrent update (IDs changed) with same models
	test("does not overwrite concurrent IDs update with identical models and authority", async () => {
		const providerId = "cache-ids-only-update";
		const staticModels = [model(providerId, "static")];
		const now = 1_700_000_000_000;
		const provenance = "auth\u0000endpoint";
		const modelsWithDynamic = [...staticModels, model(providerId, "dynamic")];

		// Seed: row with models but IDs=[]
		writeModelCache(
			providerId,
			now,
			modelsWithDynamic,
			false,
			fingerprint(staticModels),
			cacheDbPath,
			[], // empty IDs
			provenance,
		);

		const fetchStarted = Promise.withResolvers<void>();
		const fetchResume = Promise.withResolvers<readonly Model<Api>[] | null>();

		// Request with matching provenance
		const pending = resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now,
				cacheDynamicModelProvenance: provenance,
				fetchDynamicModels: async () => {
					fetchStarted.resolve();
					return fetchResume.promise;
				},
				modelsDev: {
					fetch: async () => ({}),
					map: () => [model(providerId, "from-dev")],
				},
			},
			"online",
		);

		await fetchStarted.promise;

		// While pending, concurrent writer updates ONLY IDs (same timestamp, same models, same authority)
		writeModelCache(
			providerId,
			now, // same timestamp
			modelsWithDynamic, // same models
			false, // same authority
			fingerprint(staticModels),
			cacheDbPath,
			["dynamic"], // IDs changed: [] -> ["dynamic"]
			provenance, // same provenance
		);

		// Fetch fails
		fetchResume.resolve(null);

		const result = await pending;

		// Should return models.dev
		expect(result.models.map(m => m.id)).toContain("from-dev");

		// Cache should still have concurrent writer's IDs
		const cachedAfter = readModelCache<Api>(providerId, CACHE_TTL_MS, () => now, cacheDbPath);
		expect(cachedAfter).toBeDefined();
		expect(cachedAfter?.dynamicModelIds).toEqual(["dynamic"]); // From concurrent writer
		expect(cachedAfter?.models.map(m => m.id)).toContain("dynamic"); // Same models preserved
	});

	// #7748: cold-start race - concurrent insert while models.dev is pending
	test("does not overwrite concurrent insert when starting from empty cache with models.dev", async () => {
		const providerId = "cache-cold-start-concurrent-insert";
		const staticModels = [model(providerId, "static")];
		const now = 1_700_000_000_000;
		const provenanceA = "auth-a\u0000endpoint-a";
		const provenanceB = "auth-b\u0000endpoint-b";
		const modelsB = [...staticModels, model(providerId, "dynamic-b")];

		// Start with no cache row
		const fetchStarted = Promise.withResolvers<void>();
		const fetchResume = Promise.withResolvers<readonly Model<Api>[] | null>();

		// Request A starts with provenanceA, no initial cache
		const pending = resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now,
				cacheDynamicModelProvenance: provenanceA,
				fetchDynamicModels: async () => {
					fetchStarted.resolve();
					return fetchResume.promise;
				},
				modelsDev: {
					fetch: async () => ({}),
					map: () => [model(providerId, "from-dev-a")],
				},
			},
			"online",
		);

		await fetchStarted.promise;

		// While A's fetch is pending, request B (different context) inserts a row with provenanceB
		writeModelCache(
			providerId,
			now + 1,
			modelsB,
			true,
			fingerprint(staticModels),
			cacheDbPath,
			["dynamic-b"],
			provenanceB,
		);

		// A's dynamic fetch fails
		fetchResume.resolve(null);

		const result = await pending;

		// A should return models.dev since that succeeded
		expect(result.models.map(m => m.id)).toContain("from-dev-a");

		// But cache should still be B's row, not overwritten by A's non-authoritative data
		const cachedAfter = readModelCache<Api>(providerId, CACHE_TTL_MS, () => now, cacheDbPath);
		expect(cachedAfter).toBeDefined();
		expect(cachedAfter?.dynamicModelProvenance).toBe(provenanceB);
		expect(cachedAfter?.models.map(m => m.id)).toContain("dynamic-b");
		// Not overwritten with A's models.dev
		expect(cachedAfter?.models.map(m => m.id)).not.toContain("from-dev-a");
	});

	// #7748: test error handling when models.dev fetch fails with provenance mismatch
	test("preserves static models when models.dev fetch fails despite provenance mismatch", async () => {
		const providerId = "cache-provenance-dev-fetch-fails";
		const staticModels = [model(providerId, "static")];
		const now = 1_700_000_000_000;
		const provenanceA = "auth-a\u0000endpoint-a";
		const provenanceB = "auth-b\u0000endpoint-b";

		// Write a cache row with provenanceA
		const cachedModels = [...staticModels, model(providerId, "old-model")];
		writeModelCache(providerId, now, cachedModels, true, fingerprint(staticModels), cacheDbPath, [], provenanceA);

		// Fetch with provenanceB, but models.dev fails
		const result = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now + 1000,
				cacheDynamicModelProvenance: provenanceB,
				modelsDev: {
					fetch: async () => {
						throw new Error("models.dev fetch failed");
					},
					map: () => [],
				},
			},
			"online",
		);

		// Should at least have static models
		expect(result.models.map(m => m.id)).toContain("static");
		// Old cached model should not be served due to provenance mismatch
		expect(result.models.map(m => m.id)).not.toContain("old-model");
		// With no dynamicFetcher and failed models.dev, we still have static models
		expect(result.models.length).toBeGreaterThanOrEqual(1);
	});

	test("serves a matching stale-fallback provenance row only as stale fallback without rewriting it", async () => {
		const providerId = "venice-stale-fallback";
		const staticModels = [model(providerId, "static")];
		const now = 1_700_000_000_000;
		const currentProvenance = "venice-current";
		const fallbackProvenance = "venice-base";
		const cachedModels = [...staticModels, model(providerId, "dynamic-only")];
		writeModelCache(
			providerId,
			now,
			cachedModels,
			true,
			fingerprint(staticModels),
			cacheDbPath,
			["dynamic-only"],
			fallbackProvenance,
		);

		const result = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now + 1000,
				cacheDynamicModelProvenance: currentProvenance,
				staleFallbackCacheDynamicModelProvenance: fallbackProvenance,
				fetchDynamicModels: async () => null,
			},
			"online-if-uncached",
		);

		expect(result.models.map(entry => entry.id)).toEqual(expect.arrayContaining(["static", "dynamic-only"]));
		expect(result.stale).toBe(true);
		expect(result.fetched).toBe(false);
		expect(result.dynamicModelIds).toBeUndefined();
		expect(result.fallbackSnapshotRejected).toBe(false);
		const cachedAfter = readModelCache<Api>(providerId, CACHE_TTL_MS, () => now + 1000, cacheDbPath);
		expect(cachedAfter?.dynamicModelProvenance).toBe(fallbackProvenance);
		expect(cachedAfter?.dynamicModelIds).toEqual(["dynamic-only"]);
	});

	test("does not serve a stale-fallback row whose prior provenance does not match the current context", async () => {
		const providerId = "venice-foreign-stale-fallback";
		const staticModels = [model(providerId, "static")];
		const now = 1_700_000_000_000;
		const cachedModels = [...staticModels, model(providerId, "dynamic-only")];
		writeModelCache(
			providerId,
			now,
			cachedModels,
			true,
			fingerprint(staticModels),
			cacheDbPath,
			["dynamic-only"],
			"another-context",
		);

		const result = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now + 1000,
				cacheDynamicModelProvenance: "current",
				staleFallbackCacheDynamicModelProvenance: "expected-base",
				fetchDynamicModels: async () => null,
			},
			"online-if-uncached",
		);

		expect(result.models.map(entry => entry.id)).toEqual(["static"]);
		expect(result.stale).toBe(true);
		expect(result.dynamicModelIds).toBeUndefined();
		expect(result.fallbackSnapshotRejected).toBe(true);
	});

	test.each(["same", "foreign", "write error"])("late successful discovery with %s cache context", async mode => {
		const providerId = "late-success";
		const options = {
			providerId,
			cacheDbPath,
			staticModels: [model(providerId, "static")],
			cacheDynamicModelProvenance: "first",
		};
		const result = await resolveProviderModels<Api>(
			{
				...options,
				fetchDynamicModels: async () => {
					if (mode === "write error") {
						using db = new Database(cacheDbPath);
						db.run(
							"CREATE TRIGGER reject_write BEFORE INSERT ON model_cache BEGIN SELECT RAISE(ABORT, 'cache unavailable'); END",
						);
					} else {
						await resolveProviderModels<Api>(
							{
								...options,
								cacheDynamicModelProvenance: mode === "same" ? "first" : "second",
								fetchDynamicModels: async () => [model(providerId, "newer")],
							},
							"online",
						);
					}
					return [model(providerId, "earlier")];
				},
			},
			"online",
		);
		expect(result.models.map(entry => entry.id).sort()).toEqual(
			mode === "write error" ? ["earlier", "static"] : mode === "foreign" ? ["static"] : ["newer", "static"],
		);
		expect(result.stale).toBe(mode !== "write error");
		expect(result.fetched).toBe(mode === "write error");
		expect(result.fallbackSnapshotRejected).toBe(mode === "foreign");
		if (mode === "same") expect(result.dynamicModelIds).toEqual(["newer"]);
	});

	test.each([
		undefined,
		"same-account",
	])("superseded Cursor retains only independent fallback and verified discovery (%s)", async provenance => {
		const providerId = "cursor";
		const options = {
			providerId,
			cacheDbPath,
			staticModels: [model(providerId, "static")],
			cacheDynamicModelProvenance: provenance,
		};
		const result = await resolveProviderModels<Api>(
			{
				...options,
				modelsDev: {
					fetch: async () => ({}),
					map: () => [model(providerId, "public"), model(providerId, "removed")],
				},
				fetchDynamicModels: async () => {
					await resolveProviderModels<Api>(
						{ ...options, fetchDynamicModels: async () => [model(providerId, "other")] },
						"online",
					);
					return [model(providerId, "removed")];
				},
			},
			"online",
		);
		expect(result.models.map(m => m.id).sort()).toEqual(
			provenance ? ["other", "public", "static"] : ["public", "static"],
		);
		expect(result.fallbackSnapshotRejected).toBe(!provenance);
		expect(result.dynamicModelIds).toEqual(provenance ? ["other"] : undefined);
		expect(result.cacheAuthoritative).toBe(!!provenance);
	});

	test.each([
		0, 1,
	])("a competing withdrawal filters public fallback only through its TTL (offset %i)", async offset => {
		const providerId = "withdrawal-clock";
		let clock = Date.now();
		const options = {
			providerId,
			cacheTtlMs: CACHE_TTL_MS,
			cacheDbPath,
			now: () => clock,
			cacheDynamicModelProvenance: "account",
			staticModels: [model(providerId, "static")],
		};
		const result = await resolveProviderModels<Api>(
			{
				...options,
				modelsDev: { fetch: async () => ({}), map: () => [model(providerId, "public")] },
				fetchDynamicModelsWithWithdrawals: async () => {
					await resolveProviderModels<Api>(
						{
							...options,
							fetchDynamicModelsWithWithdrawals: async () => ({
								models: [model(providerId, "kept")],
								withheldModelIds: ["public"],
							}),
						},
						"online",
					);
					clock += CACHE_TTL_MS + offset;
					return { models: [model(providerId, "loser")] };
				},
			},
			"online",
		);
		expect(result.models.map(m => m.id).sort()).toEqual(offset ? ["kept", "public", "static"] : ["kept", "static"]);
		expect(result.withheldModelIds).toEqual(offset ? undefined : ["public"]);
	});

	test("filters a models.dev withdrawal from both competing calls and later reuse through its TTL", async () => {
		const providerId = "withdrawal-models-dev-winner";
		let clock = Date.now();
		const options = {
			providerId,
			cacheTtlMs: CACHE_TTL_MS,
			cacheDbPath,
			now: () => clock,
			cacheDynamicModelProvenance: "account",
			staticModels: [model(providerId, "static")],
			modelsDev: {
				fetch: async () => ({}),
				map: () => [model(providerId, "public"), model(providerId, "retained")],
			},
		};
		let winnerResult: { models: Model<Api>[]; withheldModelIds?: readonly string[] } | undefined;
		const loserResult = await resolveProviderModels<Api>(
			{
				...options,
				fetchDynamicModelsWithWithdrawals: async () => {
					winnerResult = await resolveProviderModels<Api>(
						{
							...options,
							fetchDynamicModelsWithWithdrawals: async () => ({
								models: [model(providerId, "kept")],
								withheldModelIds: ["public"],
							}),
						},
						"online",
					);
					return { models: [model(providerId, "loser")], withheldModelIds: [] };
				},
			},
			"online",
		);
		expect(winnerResult?.models.map(entry => entry.id).sort()).toEqual(["kept", "retained", "static"]);
		expect(winnerResult?.withheldModelIds).toEqual(["public"]);
		expect(loserResult.models.map(entry => entry.id).sort()).toEqual(["kept", "retained", "static"]);
		expect(loserResult.withheldModelIds).toEqual(["public"]);

		const winnerCachedAt = readModelCache<Api>(providerId, CACHE_TTL_MS, options.now, cacheDbPath)?.updatedAt;
		const reused = await resolveProviderModels<Api>(
			{
				...options,
				fetchDynamicModelsWithWithdrawals: async () => {
					throw new Error("fresh cache must be reused");
				},
			},
			"online-if-uncached",
		);
		expect(reused.models.map(entry => entry.id).sort()).toEqual(["kept", "retained", "static"]);
		expect(reused.withheldModelIds).toEqual(["public"]);
		expect(reused.cacheFresh).toBe(true);
		expect(readModelCache<Api>(providerId, CACHE_TTL_MS, options.now, cacheDbPath)?.updatedAt).toBe(winnerCachedAt);

		clock += CACHE_TTL_MS + 1;
		const expired = await resolveProviderModels<Api>(options, "offline");
		expect(expired.models.map(entry => entry.id).sort()).toEqual(["kept", "public", "retained", "static"]);
		expect(expired.withheldModelIds).toBeUndefined();
	});

	test.each([true, false])("revalidates an ambiguous v1 demotion once before backoff (success=%s)", async success => {
		const providerId = "legacy-demotion";
		const now = 1_700_000_000_000;
		const duplicate = model(providerId, "duplicate");
		const publicOnly = model(providerId, "public");
		writeModelCache<Api>(
			providerId,
			now,
			[duplicate, publicOnly],
			false,
			fingerprint([]),
			cacheDbPath,
			[],
			"account",
			undefined,
			[duplicate.id, publicOnly.id],
		);
		let attempts = 0;
		const options = {
			providerId,
			staticModels: [],
			cacheDbPath,
			now: () => now + 1,
			cacheDynamicModelProvenance: "account",
			fetchDynamicModelsWithWithdrawals: async () => {
				attempts++;
				return success ? { models: [duplicate], withheldModelIds: [duplicate.id, publicOnly.id] } : null;
			},
		};
		const offline = await resolveProviderModels<Api>(options, "offline");
		expect(offline.models).toEqual([]);
		expect(attempts).toBe(0);
		for (const strategy of ["online-if-uncached", "online-if-uncached", "offline"] as const) {
			const result = await resolveProviderModels<Api>(options, strategy);
			expect(result.models.map(entry => entry.id)).toEqual(success ? [duplicate.id] : []);
			expect(attempts).toBe(1);
		}
	});

	test("offline transport repair does not restart legacy withdrawal revalidation", async () => {
		const providerId = "legacy-repair";
		const now = 1_700_000_000_000;
		const staticModels = [model(providerId, "static")];
		const common = {
			providerId,
			staticModels,
			cacheDbPath,
			now: () => now + 1,
			cacheDynamicModelProvenance: "account",
		};
		writeModelCache<Api>(
			providerId,
			now,
			[model(providerId, "public")],
			false,
			fingerprint(staticModels),
			cacheDbPath,
			[],
			"account",
			undefined,
			["public"],
		);
		let attempts = 0;
		const options = {
			...common,
			modelsDev: {
				fetch: async () => ({}),
				map: () => [{ ...staticModels[0]!, api: "anthropic-messages" as const }],
			},
			fetchDynamicModelsWithWithdrawals: async () => {
				attempts++;
				return null;
			},
		};
		await resolveProviderModels<Api>(options, "online-if-uncached");
		expect(attempts).toBe(1);
		const cached = () =>
			readModelCache<Api>(providerId, CACHE_TTL_MS, common.now, cacheDbPath)?.models.find(
				entry => entry.id === "static",
			)?.api;
		expect(cached()).toBe("anthropic-messages");
		await resolveProviderModels<Api>(common, "offline");
		expect(cached()).toBe("openai-completions");
		await resolveProviderModels<Api>(options, "online-if-uncached");
		expect(attempts).toBe(1);
	});

	test("preserves static and same-response dynamic duplicates when a winner withdraws ids", async () => {
		const providerId = "withdrawal-preserved-duplicates";
		const now = 1_700_000_000_000;
		const options = {
			providerId,
			cacheTtlMs: CACHE_TTL_MS,
			cacheDbPath,
			now: () => now,
			cacheDynamicModelProvenance: "account",
			staticModels: [model(providerId, "static"), model(providerId, "static-withheld")],
			modelsDev: {
				fetch: async () => ({}),
				map: () => [model(providerId, "public"), model(providerId, "dynamic-duplicate")],
			},
		};
		const loserResult = await resolveProviderModels<Api>(
			{
				...options,
				fetchDynamicModelsWithWithdrawals: async () => {
					await resolveProviderModels<Api>(
						{
							...options,
							fetchDynamicModelsWithWithdrawals: async () => ({
								models: [model(providerId, "kept"), model(providerId, "dynamic-duplicate")],
								withheldModelIds: ["public", "static-withheld", "dynamic-duplicate"],
							}),
						},
						"online",
					);
					return { models: [model(providerId, "loser")], withheldModelIds: [] };
				},
			},
			"online",
		);
		expect(loserResult.models.map(entry => entry.id).sort()).toEqual([
			"dynamic-duplicate",
			"kept",
			"static",
			"static-withheld",
		]);
		expect(loserResult.withheldModelIds).toEqual(["public", "static-withheld", "dynamic-duplicate"]);

		const reused = await resolveProviderModels<Api>(options, "online-if-uncached");
		expect(reused.models.map(entry => entry.id).sort()).toEqual([
			"dynamic-duplicate",
			"kept",
			"static",
			"static-withheld",
		]);
		const failed = { ...options, fetchDynamicModelsWithWithdrawals: async () => null };
		for (const strategy of ["online", "offline", "online-if-uncached"] as const) {
			const fallback = await resolveProviderModels<Api>(failed, strategy);
			expect(fallback.models.map(entry => entry.id).sort()).toEqual([
				"dynamic-duplicate",
				"kept",
				"static",
				"static-withheld",
			]);
			if (strategy !== "online") expect(fallback.cacheAuthoritative).toBe(false);
		}
	});

	test.each([
		"expired",
		"invalid models",
		"invalid ids",
		"id only",
		"foreign provider",
	])("rejects a superseding %s subscription snapshot", async mode => {
		const providerId = "github-copilot";
		let clock = Date.now();
		const options = {
			providerId,
			staticModels: [model(providerId, "static")],
			cacheDbPath,
			now: () => clock,
			cacheDynamicModelProvenance: "account",
		};
		const result = await resolveProviderModels<Api>(
			{
				...options,
				modelsDev: { fetch: async () => ({}), map: () => [model(providerId, "loser-only")] },
				fetchDynamicModels: async () => {
					await resolveProviderModels<Api>(
						{ ...options, fetchDynamicModels: async () => [model(providerId, "subscription")] },
						"online",
					);
					expect(readModelCache<Api>(providerId, CACHE_TTL_MS, options.now, cacheDbPath)?.dynamicModelIds).toEqual(
						["subscription"],
					);
					if (mode === "expired") clock += CACHE_TTL_MS + 1;
					else {
						using db = new Database(cacheDbPath);
						if (mode === "invalid ids") db.run(`UPDATE model_cache SET dynamic_model_ids='{}'`);
						else {
							const row =
								mode === "invalid models"
									? null
									: mode === "id only"
										? { id: "subscription" }
										: model("other", "subscription");
							db.run("UPDATE model_cache SET models=?", [JSON.stringify([row])]);
						}
					}
					return [model(providerId, "older")];
				},
			},
			"online",
		);
		expect(result.models.map(entry => entry.id)).toEqual(["static"]);
		expect(result.dynamicModelIds).toBeUndefined();
		expect(result.fallbackSnapshotRejected).toBe(true);
		expect(result.stale).toBe(true);
	});

	test("does not let an older refresh that finishes last overwrite a newer cache row", async () => {
		const providerId = "cache-refresh-order-older-last";
		const scope = { providerId, cacheDynamicModelProvenance: "account" };
		const now = 1_700_000_000_000;
		const staticModels = [model(providerId, "static")];
		const olderStarted = Promise.withResolvers<void>();
		const olderResume = Promise.withResolvers<readonly Model<Api>[] | null>();
		const newerStarted = Promise.withResolvers<void>();
		const newerResume = Promise.withResolvers<readonly Model<Api>[] | null>();

		const older = resolveProviderModels<Api>(
			{
				...scope,
				staticModels,
				cacheDbPath,
				now: () => now + 1000,
				fetchDynamicModels: async () => {
					olderStarted.resolve();
					return olderResume.promise;
				},
			},
			"online",
		);
		await olderStarted.promise;

		const newer = resolveProviderModels<Api>(
			{
				...scope,
				staticModels,
				cacheDbPath,
				now: () => now + 2000,
				fetchDynamicModels: async () => {
					newerStarted.resolve();
					return newerResume.promise;
				},
			},
			"online",
		);
		await newerStarted.promise;

		// The newer refresh publishes first after withdrawing a model.
		newerResume.resolve([model(providerId, "kept")]);
		const newerResult = await newer;
		expect(newerResult.fetched).toBe(true);
		expect(newerResult.stale).toBe(false);
		expect(newerResult.dynamicModelIds).toEqual(["kept"]);
		expect(
			readModelCache<Api>(providerId, CACHE_TTL_MS, () => now + 2000, cacheDbPath)?.models.map(m => m.id),
		).not.toContain("withdrawn");

		// The older refresh finishes last with the stale catalog.
		olderResume.resolve([model(providerId, "kept"), model(providerId, "withdrawn")]);
		const olderResult = await older;
		expect(olderResult.fetched).toBe(false);
		expect(olderResult.stale).toBe(true);
		expect(olderResult.models.map(m => m.id)).toContain("kept");
		expect(olderResult.models.map(m => m.id)).not.toContain("withdrawn");
		// This reader's clock is behind the winning row; it cannot attest to fresh IDs.
		expect(olderResult.cacheFresh).toBe(false);
		expect(olderResult.dynamicModelIds).toBeUndefined();
		expect(olderResult.fallbackSnapshotRejected).toBe(false);

		const cachedAfter = readModelCache<Api>(providerId, CACHE_TTL_MS, () => now + 2000, cacheDbPath);
		expect(cachedAfter?.models.map(m => m.id)).toContain("kept");
		expect(cachedAfter?.models.map(m => m.id)).not.toContain("withdrawn");
		expect(cachedAfter?.dynamicModelIds).toEqual(["kept"]);

		const offline = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now + 2000,
			},
			"offline",
		);
		expect(offline.models.map(m => m.id)).toContain("kept");
		expect(offline.models.map(m => m.id)).not.toContain("withdrawn");
	});

	test("lets a newer refresh replace an older refresh that finished first", async () => {
		const providerId = "cache-refresh-order-newer-last";
		const scope = { providerId, cacheDynamicModelProvenance: "account" };
		const now = 1_700_000_000_000;
		const staticModels = [model(providerId, "static")];
		const olderStarted = Promise.withResolvers<void>();
		const olderResume = Promise.withResolvers<readonly Model<Api>[] | null>();
		const newerStarted = Promise.withResolvers<void>();
		const newerResume = Promise.withResolvers<readonly Model<Api>[] | null>();

		const older = resolveProviderModels<Api>(
			{
				...scope,
				staticModels,
				cacheDbPath,
				now: () => now + 1000,
				fetchDynamicModels: async () => {
					olderStarted.resolve();
					return olderResume.promise;
				},
			},
			"online",
		);
		await olderStarted.promise;

		const newer = resolveProviderModels<Api>(
			{
				...scope,
				staticModels,
				cacheDbPath,
				now: () => now + 2000,
				fetchDynamicModels: async () => {
					newerStarted.resolve();
					return newerResume.promise;
				},
			},
			"online",
		);
		await newerStarted.promise;

		olderResume.resolve([model(providerId, "older")]);
		const olderResult = await older;
		expect(olderResult.fetched).toBe(true);
		expect(olderResult.stale).toBe(false);
		expect(olderResult.dynamicModelIds).toEqual(["older"]);
		expect(
			readModelCache<Api>(providerId, CACHE_TTL_MS, () => now + 2000, cacheDbPath)?.models.map(m => m.id),
		).toContain("older");

		newerResume.resolve([model(providerId, "newer")]);
		const newerResult = await newer;
		expect(newerResult.fetched).toBe(true);
		expect(newerResult.stale).toBe(false);
		expect(newerResult.dynamicModelIds).toEqual(["newer"]);

		const cachedAfter = readModelCache<Api>(providerId, CACHE_TTL_MS, () => now + 2000, cacheDbPath);
		expect(cachedAfter?.models.map(m => m.id)).toContain("newer");
		expect(cachedAfter?.models.map(m => m.id)).not.toContain("older");
		expect(cachedAfter?.dynamicModelIds).toEqual(["newer"]);
	});

	test("does not let an older successful refresh overwrite a newer failed refresh publication", async () => {
		const providerId = "cache-refresh-order-failed-newer";
		const now = 1_700_000_000_000;
		const staticModels = [model(providerId, "static")];
		const scope = { providerId, cacheDynamicModelProvenance: "account" };
		writeModelCache(
			providerId,
			now,
			[model(providerId, "cached")],
			true,
			fingerprint(staticModels),
			cacheDbPath,
			["cached"],
			scope.cacheDynamicModelProvenance,
		);

		const olderStarted = Promise.withResolvers<void>();
		const olderResume = Promise.withResolvers<readonly Model<Api>[] | null>();
		const older = resolveProviderModels<Api>(
			{
				...scope,
				staticModels,
				cacheDbPath,
				now: () => now + 1000,
				fetchDynamicModels: async () => {
					olderStarted.resolve();
					return olderResume.promise;
				},
			},
			"online",
		);
		await olderStarted.promise;

		// The newer refresh fails and publishes its non-authoritative tombstone first.
		await resolveProviderModels<Api>(
			{
				...scope,
				staticModels,
				cacheDbPath,
				now: () => now + 2000,
				fetchDynamicModels: async () => null,
			},
			"online",
		);
		const afterNewer = readModelCache<Api>(providerId, CACHE_TTL_MS, () => now + 2000, cacheDbPath);
		expect(afterNewer?.authoritative).toBe(false);
		expect(afterNewer?.updatedAt).toBe(now + 2000);

		olderResume.resolve([model(providerId, "older-dynamic")]);
		const olderResult = await older;
		expect(olderResult.fetched).toBe(false);
		expect(olderResult.stale).toBe(true);
		expect(olderResult.models.map(m => m.id)).toContain("cached");
		expect(olderResult.models.map(m => m.id)).not.toContain("older-dynamic");
		expect(olderResult.dynamicModelIds).toBeUndefined();
		expect(olderResult.fallbackSnapshotRejected).toBe(false);

		const afterOlder = readModelCache<Api>(providerId, CACHE_TTL_MS, () => now + 2000, cacheDbPath);
		expect(afterOlder?.authoritative).toBe(false);
		expect(afterOlder?.updatedAt).toBe(now + 2000);
		expect(afterOlder?.models.map(m => m.id)).not.toContain("older-dynamic");
	});

	test("cache repair preserves an in-flight refresh order and its withdrawals", async () => {
		const providerId = "cache-repair-preserves-refresh-order";
		const now = 1_700_000_000_000;
		const staticModels = [model(providerId, "static")];
		const driftedCachedModels: Model<Api>[] = [
			{ ...staticModels[0]!, api: "anthropic-messages" },
			model(providerId, "withdrawn-cached"),
		];
		writeModelCache(providerId, now, driftedCachedModels, true, fingerprint(staticModels), cacheDbPath);

		const refreshStarted = Promise.withResolvers<void>();
		const refreshResume = Promise.withResolvers<DynamicModelFetchResult<Api> | null>();
		const refresh = resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now + 100,
				fetchDynamicModelsWithWithdrawals: async () => {
					refreshStarted.resolve();
					return refreshResume.promise;
				},
			},
			"online",
		);
		await refreshStarted.promise;

		// The repair observes the existing row while the newer refresh is still fetching.
		const repaired = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now + 50,
			},
			"offline",
		);
		expect(repaired.models.find(entry => entry.id === "static")?.api).toBe("openai-completions");
		expect(repaired.models.map(entry => entry.id)).toContain("withdrawn-cached");

		refreshResume.resolve({
			models: [model(providerId, "fresh-dynamic")],
			withheldModelIds: ["withdrawn-cached"],
		});
		const result = await refresh;
		expect(result.fetched).toBe(true);
		expect(result.dynamicModelIds).toEqual(["fresh-dynamic"]);
		expect(result.withheldModelIds).toEqual(["withdrawn-cached"]);

		const cached = readModelCache<Api>(providerId, CACHE_TTL_MS, () => now + 100, cacheDbPath);
		expect(cached?.authoritative).toBe(true);
		expect(cached?.updatedAt).toBe(now + 100);
		expect(cached?.dynamicModelIds).toEqual(["fresh-dynamic"]);
		expect(cached?.withheldModelIds).toEqual(["withdrawn-cached"]);
		expect(cached?.models.map(entry => entry.id)).toContain("fresh-dynamic");
		expect(cached?.models.map(entry => entry.id)).not.toContain("withdrawn-cached");
	});

	test("persists failed-refresh retry backoff over a late v6 cache row", async () => {
		const providerId = "cache-failed-fetch-late-v6";
		const staticModels = [model(providerId, "static")];
		const now = 1_700_000_000_000;
		const legacyModels = [model(providerId, "legacy-v6"), model(providerId, "withdrawn-v7")];

		// Initialize the v7 schema, then let a still-running v6 writer replace the row.
		writeModelCache(
			providerId,
			now - 1000,
			[model(providerId, "fresh-v7")],
			true,
			fingerprint(staticModels),
			cacheDbPath,
		);
		const oldWriter = new Database(cacheDbPath);
		try {
			oldWriter.run(
				`INSERT OR REPLACE INTO model_cache (provider_id, version, updated_at, authoritative, static_fingerprint, dynamic_model_ids, dynamic_model_provenance, discovery_user_agent, models)
				 VALUES (?, 6, ?, 1, ?, ?, ?, ?, ?)`,
				[
					providerId,
					now,
					fingerprint(staticModels),
					JSON.stringify(legacyModels.map(entry => entry.id)),
					"legacy-provenance",
					null,
					JSON.stringify(legacyModels),
				],
			);
		} finally {
			oldWriter.close();
		}
		expect(readModelCache<Api>(providerId, CACHE_TTL_MS, () => now, cacheDbPath)).toBeNull();

		let discoveryCalls = 0;
		const failed = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now,
				fetchDynamicModels: async () => {
					discoveryCalls += 1;
					return null;
				},
			},
			"online",
		);
		expect(discoveryCalls).toBe(1);
		expect(failed.models.map(entry => entry.id)).toEqual(["static"]);

		const persisted = readModelCache<Api>(providerId, CACHE_TTL_MS, () => now, cacheDbPath);
		expect(persisted).toMatchObject({
			authoritative: false,
			updatedAt: now,
			dynamicModelIds: undefined,
			dynamicModelProvenance: undefined,
		});
		expect(persisted?.models.map(entry => entry.id)).toEqual(["static"]);
		expect(persisted?.models.map(entry => entry.id)).not.toContain("legacy-v6");

		const revisit = await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now + 1000,
				fetchDynamicModels: async () => {
					discoveryCalls += 1;
					return [model(providerId, "dynamic")];
				},
			},
			"online-if-uncached",
		);
		expect(revisit.fetched).toBe(false);
		expect(discoveryCalls).toBe(1);
		expect(revisit.models.map(entry => entry.id)).toEqual(["static"]);

		await resolveProviderModels<Api>(
			{
				providerId,
				staticModels,
				cacheDbPath,
				now: () => now + 1000 + NON_AUTHORITATIVE_RETRY_MS,
				fetchDynamicModels: async () => {
					discoveryCalls += 1;
					return [model(providerId, "dynamic")];
				},
			},
			"online-if-uncached",
		);
		expect(discoveryCalls).toBe(2);
	});
});
