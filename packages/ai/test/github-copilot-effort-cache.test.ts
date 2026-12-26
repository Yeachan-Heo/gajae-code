import { expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { readModelCache, writeModelCache } from "../src/model-cache";
import { resolveProviderModels } from "../src/model-manager";
import { Effort, getSupportedEfforts } from "../src/model-thinking";
import { getBundledModels } from "../src/models";
import { githubCopilotModelManagerOptions } from "../src/provider-models/openai-compat";
import type { Api, Model } from "../src/types";

test("Copilot retains sparse live efforts over bundled defaults after a cache round trip", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "copilot-effort-"));
	const id = "gpt-6-astra";
	const discovery = vi.spyOn(globalThis, "fetch").mockResolvedValue(
		Response.json({
			data: [
				{
					id,
					supported_endpoints: ["/responses"],
					capabilities: { supports: { reasoning_effort: ["low", "high"] } },
				},
			],
		}),
	);
	try {
		const options = {
			...githubCopilotModelManagerOptions({ apiKey: "fixture" }),
			staticModels: getBundledModels("github-copilot"),
			cacheDynamicModelProvenance: "copilot-test-account",
			cacheDbPath: path.join(dir, "models.db"),
		};
		for (const strategy of ["online", "offline", "online-if-uncached"] as const) {
			const result = await resolveProviderModels(options, strategy);
			expect(result.dynamicModelIds).toEqual([id]);
			expect(result.fetched).toBe(strategy === "online");
			const model = result.models.find(candidate => candidate.id === id);
			if (!model) throw new Error(`Missing ${id} after ${strategy}`);
			expect(model.api).toBe("openai-responses");
			expect(getSupportedEfforts(model)).toEqual([Effort.Low, Effort.High]);
		}
		expect(discovery).toHaveBeenCalledTimes(1);
	} finally {
		discovery.mockRestore();
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("a failed Copilot refresh keeps the verified inventory without extending its lifetime", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "copilot-refresh-"));
	const cacheDbPath = path.join(dir, "models.db");
	const base = getBundledModels("github-copilot").find(row => row.id === "gpt-6-luna");
	if (!base) throw new Error("Missing bundled Luna");
	// The advertised route deliberately differs from the bundled Responses API.
	const model: Model<Api> = { ...base, api: "openai-completions", advertisedCapabilities: true };
	let now = 1000;
	const options = {
		providerId: "github-copilot",
		cacheDbPath,
		cacheDynamicModelProvenance: "account-a",
		copilotSubscriptionAuth: true,
		cacheTtlMs: 1000,
		now: () => now,
		fetchDynamicModels: async () => null,
	};
	try {
		await resolveProviderModels({ ...options, fetchDynamicModels: async () => [model] }, "online");
		now = 1500;
		const failed = await resolveProviderModels(options, "online");
		expect(failed.fetched).toBe(false);
		expect(failed.stale).toBe(true);
		expect(failed.dynamicModelIds).toEqual([model.id]);
		const offline = await resolveProviderModels(options, "offline");
		expect(offline.models.find(row => row.id === model.id)?.api).toBe(model.api);
		expect(readModelCache(options.providerId, options.cacheTtlMs, options.now, cacheDbPath)).toMatchObject({
			authoritative: true,
			updatedAt: 1000,
			dynamicModelIds: [model.id],
		});
		const other = await resolveProviderModels({ ...options, cacheDynamicModelProvenance: "account-b" }, "online");
		expect(other.dynamicModelIds).toBeUndefined();
		expect(other.models.find(row => row.id === model.id)?.api).toBe(base.api);
		now = 2001;
		expect((await resolveProviderModels(options, "offline")).dynamicModelIds).toBeUndefined();
		expect((await resolveProviderModels(options, "online")).dynamicModelIds).toBeUndefined();
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("Copilot offline discovery rejects stale, unbound, foreign and incomplete subscription snapshots", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "copilot-offline-"));
	const cacheDbPath = path.join(dir, "models.db");
	const now = Date.now();
	const [base] = getBundledModels("github-copilot");
	const accountOnly = { ...base, id: "account-only" };
	const options = {
		providerId: "github-copilot",
		cacheDbPath,
		copilotSubscriptionAuth: true,
		cacheTtlMs: 1000,
		now: () => now,
	};
	try {
		for (const [age, authoritative, provenance, ids] of [
			[1001, true, "current", [accountOnly.id]],
			[0, false, "current", [accountOnly.id]],
			[0, true, "other", [accountOnly.id]],
			[0, true, undefined, [accountOnly.id]],
			[0, true, "current", ["missing"]],
		] as const) {
			writeModelCache("github-copilot", now - age, [accountOnly], authoritative, "", cacheDbPath, ids, provenance);
			const result = await resolveProviderModels({ ...options, cacheDynamicModelProvenance: "current" }, "offline");
			expect(result.dynamicModelIds).toBeUndefined();
			expect(result.models.some(model => model.id === accountOnly.id)).toBe(false);
			expect(result.models.some(model => model.id === base.id)).toBe(true);
		}
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("Copilot offline discovery serves an expired same-credential API-key cache", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "copilot-api-key-offline-"));
	const cacheDbPath = path.join(dir, "models.db");
	const now = Date.now();
	const [base] = getBundledModels("github-copilot");
	const accountOnly = { ...base, id: "api-key-only" };
	const options = {
		providerId: "github-copilot",
		cacheDbPath,
		cacheDynamicModelProvenance: "current",
		cacheTtlMs: 1000,
		now: () => now,
	};
	try {
		writeModelCache("github-copilot", now - 1001, [accountOnly], true, "", cacheDbPath, [accountOnly.id], "current");
		const expired = await resolveProviderModels(options, "offline");
		expect(expired.cacheFresh).toBe(false);
		expect(expired.dynamicModelIds).toEqual([accountOnly.id]);
		expect(expired.models.some(model => model.id === accountOnly.id)).toBe(true);
		expect(expired.models.some(model => model.id === base.id)).toBe(true);

		for (const [provenance, ids] of [
			["other", [accountOnly.id]],
			[undefined, [accountOnly.id]],
			["current", ["missing"]],
		] as const) {
			writeModelCache("github-copilot", now, [accountOnly], true, "", cacheDbPath, ids, provenance);
			const result = await resolveProviderModels(options, "offline");
			expect(result.dynamicModelIds).toBeUndefined();
			expect(result.models.some(model => model.id === accountOnly.id)).toBe(false);
			expect(result.models.some(model => model.id === base.id)).toBe(true);
		}
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("Copilot stale pre-capability cache rows keep static transport, compat, and efforts", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "copilot-stale-cache-"));
	const now = Date.now();
	const dbPath = path.join(dir, "models.db");
	const staticModels = getBundledModels("github-copilot");
	const bundled = staticModels.find(model => model.id === "gpt-6-astra");
	if (!bundled) throw new Error("Missing bundled github-copilot/gpt-6-astra");
	const stale = {
		...bundled,
		api: "openai-completions",
		compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false },
		thinking: undefined,
		advertisedCapabilities: undefined,
	} as unknown as Model<Api>;
	try {
		writeModelCache("github-copilot", now, [stale], true, "", dbPath, ["gpt-6-astra"], "copilot-test-account");
		const options = {
			...githubCopilotModelManagerOptions({ apiKey: "fixture" }),
			staticModels,
			cacheDynamicModelProvenance: "copilot-test-account",
			cacheDbPath: dbPath,
			now: () => now,
		};
		const result = await resolveProviderModels(options, "online-if-uncached");
		expect(result.fetched).toBe(false);
		const model = result.models.find(candidate => candidate.id === "gpt-6-astra");
		if (!model) throw new Error("Missing gpt-6-astra after stale cache resolution");
		expect(model.api).toBe("openai-responses");
		expect(model.compat).toMatchObject({ supportsReasoningEffort: true });
		expect(getSupportedEfforts(model)).toEqual([Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max]);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});
