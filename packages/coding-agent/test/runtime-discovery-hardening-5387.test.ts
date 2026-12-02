import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type Api, readModelCache } from "@gajae-code/ai/core";
import {
	ModelRegistry as ModelRegistryImpl,
	scrubDiscoveryError,
} from "@gajae-code/coding-agent/config/model-registry";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { hookFetch, logger, Snowflake } from "@gajae-code/utils";

/**
 * Runtime hardening for the OpenAI `/v1/models` discovery path that a
 * discovery-only custom-provider add hands off to (issue #5387 review).
 * The setup probe is bounded and sanitized; these tests pin the same
 * guarantees on the runtime path: bounded bodies, safe-ID admission,
 * credential-safe errors, and no cache publication on failure.
 */
describe("runtime models-list discovery hardening", () => {
	let tempDir: string;
	let modelsPath: string;
	let authStorage: AuthStorage;

	beforeEach(async () => {
		tempDir = path.join(os.tmpdir(), `gjc-runtime-discovery-${Snowflake.next()}`);
		await fs.mkdir(tempDir, { recursive: true });
		modelsPath = path.join(tempDir, "models.yml");
		authStorage = await AuthStorage.create(path.join(tempDir, "auth.db"));
		await Bun.write(
			modelsPath,
			[
				"providers:",
				"  hardened:",
				"    baseUrl: https://hardened.example.com/v1",
				"    apiKey: sk-hardened",
				"    auth: apiKey",
				"    api: openai-completions",
				"    models: []",
			].join("\n"),
		);
	});

	afterEach(async () => {
		authStorage.close();
		if (tempDir) {
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	function cacheDbPath(): string {
		return path.join(tempDir, "models.db");
	}

	test("does not probe a configured endpoint during registry construction or offline startup refresh", async () => {
		let providerRequests = 0;
		using _hook = hookFetch(input => {
			if (String(input).includes("hardened.example.com")) providerRequests += 1;
			return new Response(JSON.stringify({ data: [{ id: "startup-model" }] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		});
		const registry = new ModelRegistryImpl(authStorage, modelsPath);
		await Bun.sleep(0);
		expect(providerRequests).toBe(0);
		await registry.refresh("offline");
		expect(providerRequests).toBe(0);
	});

	test("rejects a declared oversized body without buffering it", async () => {
		using _hook = hookFetch(
			() =>
				new Response("x".repeat(16), {
					status: 200,
					headers: { "Content-Type": "application/json", "Content-Length": "2000000" },
				}),
		);
		const registry = new ModelRegistryImpl(authStorage, modelsPath);
		await registry.refreshProvider("hardened");
		const state = registry.getProviderDiscoveryState("hardened");
		expect(state?.status).toBe("unavailable");
		expect(registry.getAll().filter(model => model.provider === "hardened")).toEqual([]);
		// Only a failed-fetch tombstone may be recorded: no models, and
		// non-authoritative so it can never serve a catalog.
		const cached = readModelCache<Api>("hardened", 24 * 60 * 60 * 1000, Date.now, cacheDbPath());
		expect(cached?.models).toEqual([]);
		expect(cached?.authoritative).toBe(false);
	});

	test("rejects a streamed body that overflows the size limit", async () => {
		const big = "y".repeat(2_000_000);
		using _hook = hookFetch(
			() =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(new TextEncoder().encode(big));
							controller.close();
						},
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
		);
		const registry = new ModelRegistryImpl(authStorage, modelsPath);
		await registry.refreshProvider("hardened");
		expect(registry.getProviderDiscoveryState("hardened")?.status).toBe("unavailable");
		expect(registry.getAll().filter(model => model.provider === "hardened")).toEqual([]);
	});

	test("drops unsafe wire IDs from the live catalog", async () => {
		using _hook = hookFetch(
			() =>
				new Response(
					JSON.stringify({
						data: [
							{ id: "good-model" },
							{ id: "bad\nnewline" },
							{ id: "badansi" },
							{ id: "x".repeat(300) },
							{ id: "  " },
							{ id: 42 },
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
		);
		const registry = new ModelRegistryImpl(authStorage, modelsPath);
		await registry.refreshProvider("hardened");
		expect(
			registry
				.getAll()
				.filter(model => model.provider === "hardened")
				.map(model => model.id),
		).toEqual(["good-model"]);
	});

	test("falls back to the safe ID when the wire name is unsafe", async () => {
		using _hook = hookFetch(
			() =>
				new Response(
					JSON.stringify({
						data: [{ id: "good-model", name: "evil\nname" }, { id: "plain-model" }],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
		);
		const registry = new ModelRegistryImpl(authStorage, modelsPath);
		await registry.refreshProvider("hardened");
		const models = registry.getAll().filter(model => model.provider === "hardened");
		expect(models.map(model => `${model.id}/${model.name}`).sort()).toEqual([
			"good-model/good-model",
			"plain-model/plain-model",
		]);
	});

	test("redacts the bearer from transport failure state", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		using _hook = hookFetch(() => {
			const error = new Error("socket hang up (Authorization: Bearer sk-hardened)");
			void error.stack;
			throw error;
		});
		try {
			const registry = new ModelRegistryImpl(authStorage, modelsPath);
			await registry.refreshProvider("hardened");
			const state = registry.getProviderDiscoveryState("hardened");
			expect(state?.status).toBe("unavailable");
			expect(state?.error ?? "").not.toContain("sk-hardened");
			expect(JSON.stringify(warn.mock.calls)).not.toContain("sk-hardened");
		} finally {
			warn.mockRestore();
		}
	});

	test("scrubDiscoveryError redacts resolved secrets and preserves Error identity", () => {
		const original = new Error("boom Bearer sk-hardened end");
		void original.stack;
		const scrubbed = scrubDiscoveryError(original, ["sk-hardened", undefined]) as Error;
		expect(scrubbed).toBe(original);
		expect(scrubbed.message).toBe("boom Bearer [redacted] end");
		expect(scrubbed.stack ?? "").not.toContain("sk-hardened");
		expect(scrubDiscoveryError("plain sk-hardened text", ["sk-hardened"])).toBe("plain [redacted] text");
	});

	test("scrubDiscoveryError handles read-only errors (e.g. AbortSignal.timeout DOMException) without throwing", async () => {
		// Create a real AbortSignal.timeout error which has read-only message
		const signal = AbortSignal.timeout(1);
		await Bun.sleep(20);
		if (!signal.aborted || signal.reason.name !== "TimeoutError") throw new Error("Timeout setup failed");
		const original = signal.reason as Error;

		// Direct read-only error should not throw
		const scrubbedDirect = scrubDiscoveryError(original, []) as Error;
		expect(scrubbedDirect.name).toBe("TimeoutError");
		expect(scrubbedDirect.message).toContain("timed out");
		// Should preserve the error so it can be classified by error.name
		expect(scrubbedDirect instanceof Error).toBe(true);

		// Nested read-only error should also not throw
		const nested = new Error("outer discovery failure", { cause: original });
		const scrubbedNested = scrubDiscoveryError(nested, []) as Error;
		expect(scrubbedNested.message).toBe("outer discovery failure");
		expect(scrubbedNested.cause).toBeDefined();
		const cause = scrubbedNested.cause as Error;
		expect(cause.name).toBe("TimeoutError");
		expect(cause.message).toContain("timed out");

		// Test with a frozen Error object
		const frozenError = Object.freeze(new Error("frozen error"));
		const scrubbedFrozen = scrubDiscoveryError(frozenError, ["secret"]) as Error;
		expect(scrubbedFrozen.message).toBe("frozen error");
		expect(scrubbedFrozen instanceof Error).toBe(true);
	});

	test("treats malformed and non-JSON bodies as unavailable without publishing cache", async () => {
		for (const body of ["not json at all", JSON.stringify({ unexpected: "shape" })]) {
			using _hook = hookFetch(
				() => new Response(body, { status: 200, headers: { "Content-Type": "application/json" } }),
			);
			const registry = new ModelRegistryImpl(authStorage, modelsPath);
			await registry.refreshProvider("hardened");
			expect(registry.getProviderDiscoveryState("hardened")?.status).toBe("unavailable");
			expect(registry.getAll().filter(model => model.provider === "hardened")).toEqual([]);
		}
		const cached = readModelCache<Api>("hardened", 24 * 60 * 60 * 1000, Date.now, cacheDbPath());
		expect(cached?.models).toEqual([]);
		expect(cached?.authoritative).toBe(false);
	});

	test("treats an empty live catalog as an actionable unavailable result", async () => {
		using _hook = hookFetch(
			() =>
				new Response(JSON.stringify({ data: [] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
		);
		const registry = new ModelRegistryImpl(authStorage, modelsPath);
		await registry.refreshProvider("hardened");
		const state = registry.getProviderDiscoveryState("hardened");
		expect(state?.status).toBe("unavailable");
		expect(state?.error ?? "").toContain("returned no models");
		expect(registry.getAll().filter(model => model.provider === "hardened")).toEqual([]);
		const cached = readModelCache<Api>("hardened", 24 * 60 * 60 * 1000, Date.now, cacheDbPath());
		expect(cached?.models).toEqual([]);
		expect(cached?.authoritative).toBe(false);
	});

	test("surfaces generic HTTP failures as unavailable with a redacted endpoint", async () => {
		using _hook = hookFetch(() => new Response("oops", { status: 500 }));
		const registry = new ModelRegistryImpl(authStorage, modelsPath);
		await registry.refreshProvider("hardened");
		const state = registry.getProviderDiscoveryState("hardened");
		expect(state?.status).toBe("unavailable");
		expect(state?.error ?? "").toContain("https://hardened.example.com/v1/models");
		expect(state?.error ?? "").not.toContain("sk-hardened");
	});

	test("rejects credentials on HTTP 401 without leaking the key", async () => {
		using _hook = hookFetch(() => new Response("denied", { status: 401 }));
		const registry = new ModelRegistryImpl(authStorage, modelsPath);
		await registry.refreshProvider("hardened");
		const state = registry.getProviderDiscoveryState("hardened");
		expect(state?.status).toBe("unavailable");
		expect(state?.error ?? "").toContain("credential was rejected");
		expect(state?.error ?? "").not.toContain("sk-hardened");
	});
});
