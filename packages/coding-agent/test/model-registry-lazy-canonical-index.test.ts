import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as modelEquivalence from "../src/config/model-equivalence";
import { ModelRegistry } from "../src/config/model-registry";
import { AuthStorage } from "../src/session/auth-storage";

describe("ModelRegistry lazy canonical index", () => {
	const tempDirs: string[] = [];
	const registries: ModelRegistry[] = [];

	afterEach(async () => {
		while (registries.length > 0) {
			await registries.pop()!.dispose();
		}
		while (tempDirs.length > 0) {
			fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
		}
	});

	function createCustomModelConfig(id: string) {
		return {
			id,
			name: id,
			reasoning: false,
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 16_384,
		};
	}

	async function createRegistry(modelsYaml?: string): Promise<{
		dir: string;
		modelsPath: string;
		registry: ModelRegistry;
	}> {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mr-lazy-canonical-"));
		tempDirs.push(dir);
		const modelsPath = path.join(dir, "models.yml");
		if (modelsYaml !== undefined) {
			fs.writeFileSync(modelsPath, modelsYaml);
		}
		const auth = await AuthStorage.create(path.join(dir, "auth.db"));
		const registry = new ModelRegistry(auth, modelsPath, undefined, { automaticRefresh: false });
		registries.push(registry);
		return { dir, modelsPath, registry };
	}

	test("defers buildCanonicalModelIndex until first canonical lookup and caches across queries", async () => {
		const spy = spyOn(modelEquivalence, "buildCanonicalModelIndex");
		try {
			const { registry } = await createRegistry();

			// Construction and non-canonical lookups must not eagerly build the canonical index.
			expect(spy).toHaveBeenCalledTimes(0);
			expect(registry.getAll().length).toBeGreaterThan(0);
			const openaiModel = registry.find("openai", "gpt-5");
			expect(openaiModel).toBeDefined();
			expect(registry.getAvailable()).toBeArray();
			expect(spy).toHaveBeenCalledTimes(0);

			// Catalog mutations before any canonical lookup must also stay lazy.
			registry.registerProvider("lazy-custom", {
				baseUrl: "https://example.invalid/v1",
				api: "openai-completions",
				apiKey: "sk-lazy-test",
				models: [createCustomModelConfig("vendor/lazy-alpha")],
			});
			await registry.refreshStatic();
			expect(spy).toHaveBeenCalledTimes(0);

			// First canonical query materializes the index exactly once.
			const customModel = registry.find("lazy-custom", "vendor/lazy-alpha");
			expect(customModel).toBeDefined();
			expect(registry.getCanonicalId(customModel!)).toBeDefined();
			expect(spy).toHaveBeenCalledTimes(1);

			// Subsequent canonical queries reuse the cached index without rebuilding.
			expect(registry.getCanonicalModels().length).toBeGreaterThan(0);
			expect(registry.getCanonicalModelSelections().length).toBeGreaterThan(0);
			expect(registry.getCanonicalVariants("gpt-5").length).toBeGreaterThan(0);
			expect(registry.resolveCanonicalModel("gpt-5")).toBeDefined();
			expect(registry.lookupAliasExists("lazy-alpha")).toBe(true);
			expect(registry.resolveModelByLookupAlias("lazy-alpha")?.id).toBe("vendor/lazy-alpha");
			expect(registry.seedCanonicalVariant("session-1", customModel!)).toBe(true);
			expect(registry.restoreSessionCanonicalVariant("session-2", "lazy-custom/vendor/lazy-alpha")).toBe(true);
			expect(spy).toHaveBeenCalledTimes(1);
		} finally {
			spy.mockRestore();
		}
	});

	test("invalidates cached canonical index on provider registration, removal, and config refresh", async () => {
		const spy = spyOn(modelEquivalence, "buildCanonicalModelIndex");
		try {
			const { modelsPath, registry } = await createRegistry();

			// Materialize initial canonical index.
			const baseModel = registry.find("openai", "gpt-5")!;
			expect(registry.getCanonicalId(baseModel)).toBe("gpt-5");
			expect(spy).toHaveBeenCalledTimes(1);

			// Registering a runtime provider invalidates without eagerly rebuilding.
			registry.registerProvider(
				"runtime-ext",
				{
					baseUrl: "https://example.invalid/v1",
					api: "openai-completions",
					apiKey: "sk-ext",
					models: [createCustomModelConfig("org/ext-model-a")],
				},
				"ext-source-1",
			);
			expect(spy).toHaveBeenCalledTimes(1);

			// Next canonical query rebuilds and sees the newly registered model + alias.
			const extModel = registry.find("runtime-ext", "org/ext-model-a")!;
			expect(registry.getCanonicalId(extModel)).toBeDefined();
			expect(registry.lookupAliasExists("ext-model-a")).toBe(true);
			expect(spy).toHaveBeenCalledTimes(2);

			// Clearing extension registrations invalidates lazily; next query reflects removal.
			registry.clearSourceRegistrations("ext-source-1");
			expect(spy).toHaveBeenCalledTimes(2);
			expect(registry.getCanonicalId(extModel)).toBeUndefined();
			expect(registry.lookupAliasExists("ext-model-a")).toBe(false);
			expect(spy).toHaveBeenCalledTimes(3);

			// Updating models.yml with custom equivalence invalidates lazily and applies on next lookup.
			fs.writeFileSync(
				modelsPath,
				[
					"providers:",
					"  custom-a:",
					"    baseUrl: https://example.invalid/a",
					"    api: openai-completions",
					"    apiKey: sk-a",
					"    models:",
					"      - id: my-shared-a",
					"  custom-b:",
					"    baseUrl: https://example.invalid/b",
					"    api: openai-completions",
					"    apiKey: sk-b",
					"    models:",
					"      - id: my-shared-b",
					"equivalence:",
					"  overrides:",
					"    custom-a/my-shared-a: my-canonical-shared",
					"    custom-b/my-shared-b: my-canonical-shared",
					"",
				].join("\n"),
			);
			await registry.refreshStatic();
			expect(spy).toHaveBeenCalledTimes(3);

			const modelA = registry.find("custom-a", "my-shared-a")!;
			const modelB = registry.find("custom-b", "my-shared-b")!;
			expect(registry.getCanonicalId(modelA)).toBe("my-canonical-shared");
			expect(registry.getCanonicalId(modelB)).toBe("my-canonical-shared");
			expect(registry.getCanonicalVariants("my-canonical-shared").map(v => v.selector)).toEqual([
				"custom-a/my-shared-a",
				"custom-b/my-shared-b",
			]);
			expect(spy).toHaveBeenCalledTimes(4);
		} finally {
			spy.mockRestore();
		}
	});

	test("exposes fresh canonical index to onCatalogChanged listeners", async () => {
		const { registry } = await createRegistry();

		// Prime canonical index before registering a new provider.
		expect(registry.lookupAliasExists("listener-target")).toBe(false);

		let seenInsideListener = false;
		const unsubscribe = registry.onCatalogChanged(() => {
			seenInsideListener = registry.lookupAliasExists("listener-target");
		});
		try {
			registry.registerProvider("listener-provider", {
				baseUrl: "https://example.invalid/v1",
				api: "openai-completions",
				apiKey: "sk-listener",
				models: [createCustomModelConfig("ns/listener-target")],
			});
			expect(seenInsideListener).toBe(true);
		} finally {
			unsubscribe();
		}
	});

	test("preserves lazy and materialized canonical state across staged reload commit and rollback", async () => {
		const spy = spyOn(modelEquivalence, "buildCanonicalModelIndex");
		try {
			const { modelsPath, registry } = await createRegistry(
				[
					"providers:",
					"  staged-provider:",
					"    baseUrl: https://example.invalid/v1",
					"    api: openai-completions",
					"    apiKey: sk-v1",
					"    models:",
					"      - id: ns/staged-v1",
					"",
				].join("\n"),
			);

			// Prime canonical index on v1.
			expect(registry.lookupAliasExists("staged-v1")).toBe(true);
			expect(registry.lookupAliasExists("staged-v2")).toBe(false);
			expect(spy).toHaveBeenCalledTimes(1);

			// Staging and committing a new models.yml snapshot must not eagerly rebuild.
			const nextYaml = [
				"providers:",
				"  staged-provider:",
				"    baseUrl: https://example.invalid/v1",
				"    api: openai-completions",
				"    apiKey: sk-v2",
				"    models:",
				"      - id: ns/staged-v2",
				"",
			].join("\n");
			const candidate = await registry.stageModelsConfigReload({
				path: modelsPath,
				text: nextYaml,
				identity: "v2",
			});
			expect(candidate.valid).toBe(true);
			expect(spy).toHaveBeenCalledTimes(1);

			candidate.commit();
			expect(spy).toHaveBeenCalledTimes(1);

			// First lookup after commit builds v2 index.
			expect(registry.lookupAliasExists("staged-v2")).toBe(true);
			expect(registry.lookupAliasExists("staged-v1")).toBe(false);
			expect(spy).toHaveBeenCalledTimes(2);

			// Rollback restores the pre-commit v1 canonical index cleanly without extra rebuild.
			candidate.rollback();
			expect(registry.lookupAliasExists("staged-v1")).toBe(true);
			expect(registry.lookupAliasExists("staged-v2")).toBe(false);
			expect(spy).toHaveBeenCalledTimes(2);
		} finally {
			spy.mockRestore();
		}
	});

	test("keeps pre-suspend canonical snapshot coherent while async discovery is suspended", async () => {
		const previousFetch = globalThis.fetch;
		let fetchCount = 0;
		const secondFetchStarted = Promise.withResolvers<void>();
		const releaseSecondFetch = Promise.withResolvers<Response>();

		globalThis.fetch = (async () => {
			fetchCount += 1;
			if (fetchCount === 1) {
				return new Response(JSON.stringify({ data: [{ id: "vendor/suspended-alias-alpha" }] }), { status: 200 });
			}
			secondFetchStarted.resolve();
			return releaseSecondFetch.promise;
		}) as unknown as typeof fetch;

		const spy = spyOn(modelEquivalence, "buildCanonicalModelIndex");
		try {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mr-lazy-suspend-"));
			tempDirs.push(dir);
			const modelsPath = path.join(dir, "models.yml");
			fs.writeFileSync(
				modelsPath,
				["providers:", "  commandcode-goat:", "    baseUrl: https://api.commandcode.ai/provider", ""].join("\n"),
			);
			const auth = await AuthStorage.create(path.join(dir, "auth.db"));
			const origin = "https://api.commandcode.ai";
			await auth.set("commandcode-goat", { type: "api_key", key: "cmd-key-1", origin });
			const registry = new ModelRegistry(auth, modelsPath, undefined, { automaticRefresh: false });
			registries.push(registry);

			// Discover initial alias-bearing model while leaving canonical index cold.
			await registry.refreshProvider("commandcode-goat", "online");
			expect(registry.find("commandcode-goat", "vendor/suspended-alias-alpha")).toBeDefined();
			expect(spy).toHaveBeenCalledTimes(0);

			// Rotate credential so the next online refresh triggers context-change removal
			// inside a suspended rebuild window before the replacement fetch resolves.
			await auth.set("commandcode-goat", { type: "api_key", key: "cmd-key-2", origin });
			const refreshPromise = registry.refreshProvider("commandcode-goat", "online");
			await secondFetchStarted.promise;

			// Interim catalog has already removed the previous discovered model, but a
			// concurrent canonical lookup on a cold index must still observe the complete
			// pre-suspend snapshot rather than a transient false-negative.
			expect(registry.find("commandcode-goat", "vendor/suspended-alias-alpha")).toBeUndefined();
			expect(registry.lookupAliasExists("suspended-alias-alpha")).toBe(true);
			expect(spy).toHaveBeenCalledTimes(1);

			// Once discovery publishes the replacement model and resumes rebuilds,
			// the next lookup rebuilds against the newly published catalog.
			releaseSecondFetch.resolve(
				new Response(JSON.stringify({ data: [{ id: "vendor/suspended-alias-beta" }] }), { status: 200 }),
			);
			await refreshPromise;

			expect(registry.lookupAliasExists("suspended-alias-alpha")).toBe(false);
			expect(registry.lookupAliasExists("suspended-alias-beta")).toBe(true);
			expect(spy).toHaveBeenCalledTimes(2);
		} finally {
			releaseSecondFetch.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 }));
			spy.mockRestore();
			globalThis.fetch = previousFetch;
		}
	});
});
