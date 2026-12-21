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

	test("records a read-only timeout DOMException as the discovery failure (#8192)", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const signal = AbortSignal.timeout(1);
		await Bun.sleep(20);
		const timeout = signal.reason as DOMException;
		expect(timeout.name).toBe("TimeoutError");
		using _hook = hookFetch(() => {
			throw timeout;
		});
		try {
			const registry = new ModelRegistryImpl(authStorage, modelsPath);
			await registry.refreshProvider("hardened");
			const state = registry.getProviderDiscoveryState("hardened");
			expect(state?.status).toBe("unavailable");
			expect(state?.error ?? "").toContain(timeout.message);
			expect(state?.error ?? "").not.toContain("readonly");
			expect(state?.error ?? "").not.toContain("read only");
		} finally {
			warn.mockRestore();
		}
	});

	test("redacts the bearer from a frozen transport error instead of masking it (#8192)", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const frozen = new Error("socket hang up (Authorization: Bearer sk-hardened)");
		void frozen.stack;
		Object.freeze(frozen);
		using _hook = hookFetch(() => {
			throw frozen;
		});
		try {
			const registry = new ModelRegistryImpl(authStorage, modelsPath);
			await registry.refreshProvider("hardened");
			const state = registry.getProviderDiscoveryState("hardened");
			expect(state?.status).toBe("unavailable");
			expect(state?.error ?? "").toContain("socket hang up");
			expect(state?.error ?? "").not.toContain("sk-hardened");
			expect(JSON.stringify(warn.mock.calls)).not.toContain("sk-hardened");
		} finally {
			warn.mockRestore();
		}
	});

	test("scrubDiscoveryError keeps a secret-free read-only error and copies one that needs redaction", async () => {
		const signal = AbortSignal.timeout(1);
		await Bun.sleep(20);
		const timeout = signal.reason as DOMException;
		expect(scrubDiscoveryError(timeout, ["sk-hardened"])).toBe(timeout);

		const inner = Object.freeze(Object.assign(new Error("refused sk-hardened"), { code: "ECONNREFUSED" }));
		const outer = new Error("discovery failed", { cause: inner });
		const scrubbed = scrubDiscoveryError(outer, ["sk-hardened"]) as Error;
		expect(scrubbed).toBe(outer);
		const cause = scrubbed.cause as Error & { code?: string };
		expect(cause).not.toBe(inner);
		expect(cause.message).toBe("refused [redacted]");
		expect(cause.stack ?? "").not.toContain("sk-hardened");
		expect(cause.code).toBe("ECONNREFUSED");
		expect(inner.message).toBe("refused sk-hardened");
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

	test("follows same-origin HTTP redirects while refusing cross-origin and scheme-downgrade redirects", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const seen: Array<{ url: string; redirect?: RequestInit["redirect"]; auth: string | null }> = [];
		let location = "/alt/v1/models";

		using _hook = hookFetch((input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			const headers = new Headers(init?.headers);
			seen.push({
				url,
				redirect: init?.redirect,
				auth: headers.get("authorization"),
			});
			if (url === "https://hardened.example.com/v1/models") {
				return new Response(null, {
					status: 307,
					headers: { Location: location },
				});
			}
			if (url === "https://hardened.example.com/alt/v1/models") {
				return Response.json({ data: [{ id: "redirected-chat-model" }] });
			}
			throw new Error(`Unexpected redirected request to ${url}`);
		});

		try {
			const registry = new ModelRegistryImpl(authStorage, modelsPath);
			await registry.refreshProvider("hardened");
			expect(registry.getProviderDiscoveryState("hardened")?.status).toBe("ok");
			expect(registry.find("hardened", "redirected-chat-model")).toBeDefined();
			expect(seen).toEqual([
				{
					url: "https://hardened.example.com/v1/models",
					redirect: "manual",
					auth: "Bearer sk-hardened",
				},
				{
					url: "https://hardened.example.com/alt/v1/models",
					redirect: "manual",
					auth: "Bearer sk-hardened",
				},
			]);

			for (const blockedLocation of [
				"https://attacker.example.com/v1/models",
				"http://hardened.example.com/v1/models",
			]) {
				seen.length = 0;
				location = blockedLocation;
				const freshRegistry = new ModelRegistryImpl(authStorage, modelsPath);
				await freshRegistry.refreshProvider("hardened", "online");
				const state = freshRegistry.getProviderDiscoveryState("hardened");
				expect(state?.status).toBe("cached");
				expect(state?.error ?? "").toContain("cross-origin redirects are not allowed");
				expect(state?.error ?? "").not.toContain("sk-hardened");
				expect(seen).toHaveLength(1);
				expect(seen[0]?.url).toBe("https://hardened.example.com/v1/models");
			}
			expect(JSON.stringify(warn.mock.calls)).not.toContain("sk-hardened");
		} finally {
			warn.mockRestore();
		}
	});
});
