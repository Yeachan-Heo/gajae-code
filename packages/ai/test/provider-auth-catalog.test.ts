import { afterEach, describe, expect, it } from "bun:test";
import { getBundledProviders } from "../src/models";
import {
	getProviderAuthDescriptor,
	listProviderAuthDescriptors,
	ProviderApiKeyCheckError,
	type ProviderApiKeyCheckFailure,
	validateProviderApiKey,
} from "../src/provider-auth-catalog";
import { PROVIDER_DESCRIPTORS } from "../src/provider-models/descriptors";
import { listEnvApiKeyNames } from "../src/stream";
import { KNOWN_PROVIDERS } from "../src/types";
import { getOAuthProviders, registerOAuthProvider, unregisterOAuthProviders } from "../src/utils/oauth";
import { loginBizRouter } from "../src/utils/oauth/bizrouter";
import { loginGitHubCopilot } from "../src/utils/oauth/github-copilot";
import { loginNvidia } from "../src/utils/oauth/nvidia";
import type { OAuthPrompt } from "../src/utils/oauth/types";

const catalogIds = new Set(listProviderAuthDescriptors().map(descriptor => descriptor.id));

describe("provider auth catalog", () => {
	afterEach(() => unregisterOAuthProviders("catalog-test"));

	it("describes every OAuth, bundled, descriptor and known provider id", () => {
		const universe = new Set<string>([
			...getOAuthProviders().map(provider => provider.id),
			...getBundledProviders(),
			...PROVIDER_DESCRIPTORS.map(descriptor => descriptor.providerId),
			...KNOWN_PROVIDERS,
			// Implicitly discovered local server without a KNOWN_PROVIDERS entry.
			"llama.cpp",
		]);
		expect([...universe].filter(id => !catalogIds.has(id))).toEqual([]);
	});

	it("gives no stored-key method to providers whose stored key is never used or has the wrong shape", () => {
		for (const id of ["openai-codex", "openai-codex-device", "amazon-bedrock", "opencodex", "perplexity"]) {
			expect(getProviderAuthDescriptor(id).methods.apiKey).toBeUndefined();
		}
		expect(getProviderAuthDescriptor("amazon-bedrock").methods.external?.hint).toContain("AWS_REGION");
		expect(getProviderAuthDescriptor("agy").methods.external?.hint).toContain("agy login");
		expect(getProviderAuthDescriptor("agy").methods.external?.hint).toContain("agy login --no-browser");
		expect(getProviderAuthDescriptor("openai-codex-device").desktopHidden).toBe(true);
	});

	it("offers Google AI Ultra browser sign-in in the desktop app using the built-in approved client", () => {
		const ultra = getProviderAuthDescriptor("google-ai-ultra");
		expect(ultra.methods.signIn?.kind).toBe("browser");
		expect(ultra.desktopHidden).toBeUndefined();
	});

	it("marks a stored key as replacing sign-ins only where sign-in stores OAuth accounts", () => {
		for (const id of [
			"anthropic",
			"xai",
			"github-copilot",
			"gitlab-duo",
			"kiro",
			"kimi-code",
			"cursor",
			"glm-zcode",
		]) {
			expect(getProviderAuthDescriptor(id).methods.apiKey?.replacesSignIn).toBe(true);
		}
		for (const id of ["deepseek", "openrouter", "ollama", "openai", "opencode-go"]) {
			expect(getProviderAuthDescriptor(id).methods.apiKey?.replacesSignIn).toBeUndefined();
		}
	});

	it("keeps sign-in, key and keyless methods internally consistent", () => {
		for (const descriptor of listProviderAuthDescriptors()) {
			const { methods } = descriptor;
			expect(
				methods.signIn !== undefined ||
					methods.apiKey !== undefined ||
					methods.external !== undefined ||
					methods.keyless === true,
			).toBe(true);
			if (methods.keyless) {
				expect(descriptor.category).toBe("local");
				expect(methods.apiKey?.required).toBe(false);
				expect(methods.endpoint?.fields.some(field => field.id === "baseUrl")).toBe(true);
			}
			if (methods.signIn?.manualCodeFallback) expect(methods.signIn.kind).toBe("browser");
			if (methods.signIn?.manualCodeOnly) {
				expect(methods.signIn.kind).toBe("browser");
				expect(methods.signIn.manualCodeFallback).toBeUndefined();
			}
			if (methods.apiKey) expect(methods.apiKey.envVars).toEqual([...listEnvApiKeyNames(descriptor.id)]);
		}
		expect(
			listProviderAuthDescriptors()
				.filter(descriptor => descriptor.methods.keyless)
				.map(descriptor => descriptor.id),
		).toEqual(["llama.cpp", "lm-studio", "ollama", "omlx", "rapid-mlx"]);
	});

	// glm-zcode redirects to zcode://, so its pasted code is the only path, not a fallback.
	it("describes a sign-in that finishes only with a pasted code", () => {
		expect(getProviderAuthDescriptor("glm-zcode").methods.signIn).toEqual({ kind: "browser", manualCodeOnly: true });
		expect(
			listProviderAuthDescriptors()
				.filter(descriptor => descriptor.methods.signIn?.manualCodeOnly)
				.map(descriptor => descriptor.id),
		).toEqual(["glm-zcode"]);
	});

	it("derives key environment variables from the runtime env-key map", () => {
		expect(getProviderAuthDescriptor("github-copilot").methods.apiKey?.envVars).toEqual([
			"COPILOT_GITHUB_TOKEN",
			"GH_TOKEN",
			"GITHUB_TOKEN",
		]);
		expect(getProviderAuthDescriptor("openai").methods.apiKey?.envVars).toEqual(["OPENAI_API_KEY"]);
		expect(getProviderAuthDescriptor("google-vertex").methods.apiKey).toMatchObject({
			required: false,
			envVars: ["GOOGLE_CLOUD_API_KEY"],
		});
	});

	it("categorizes search tools and gateways", () => {
		for (const id of ["kagi", "tavily", "parallel", "perplexity"])
			expect(getProviderAuthDescriptor(id).category).toBe("search-tool");
		expect(
			getProviderAuthDescriptor("cloudflare-ai-gateway").methods.endpoint?.fields.map(field => field.id),
		).toEqual(["accountId", "gatewayId"]);
	});

	it("falls back to a key method for unknown ids and a sign-in for extension OAuth providers", () => {
		expect(getProviderAuthDescriptor("custom-endpoint")).toEqual({
			id: "custom-endpoint",
			displayName: "custom-endpoint",
			category: "api-key",
			methods: { apiKey: { required: true, validates: false, envVars: [] } },
		});
		registerOAuthProvider({
			id: "catalog-ext",
			name: "Catalog Extension",
			sourceId: "catalog-test",
			login: async () => "key",
		});
		const extension = getProviderAuthDescriptor("catalog-ext");
		expect(extension.displayName).toBe("Catalog Extension");
		expect(extension.methods.signIn?.kind).toBe("browser");
		expect(extension.methods.apiKey?.replacesSignIn).toBe(true);
	});

	it("returns copies callers cannot use to change the catalog", () => {
		const first = getProviderAuthDescriptor("openai");
		first.methods.apiKey = undefined;
		expect(getProviderAuthDescriptor("openai").methods.apiKey).toBeDefined();
	});

	it("labels built-in prompts with the kind of answer they take", async () => {
		const prompts: OAuthPrompt[] = [];
		const capture = async (prompt: OAuthPrompt): Promise<string> => {
			prompts.push(prompt);
			throw new Error("stop after the first prompt");
		};
		await expect(loginNvidia({ onPrompt: capture })).rejects.toThrow("stop");
		await expect(loginGitHubCopilot({ onAuth: () => {}, onPrompt: capture })).rejects.toThrow("stop");
		await expect(loginBizRouter({ onPrompt: capture })).rejects.toThrow("stop");
		expect(prompts.map(prompt => [prompt.kind, prompt.allowEmpty === true])).toEqual([
			["secret", false],
			["url", true],
			["secret", false],
		]);
	});

	it("validates a stored key against the same models endpoint the login flow uses", async () => {
		expect(getProviderAuthDescriptor("deepseek").methods.apiKey?.validates).toBe(true);
		const requests: { url: string; authorization: string | null }[] = [];
		const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
			requests.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
			return Response.json({ data: [{ id: "deepseek-chat" }] });
		}) as typeof globalThis.fetch;
		await validateProviderApiKey("deepseek", "sk-valid", { fetch: fetchImpl });
		expect(requests).toEqual([{ url: "https://api.deepseek.com/v1/models", authorization: "Bearer sk-valid" }]);
		await expect(validateProviderApiKey("openai", "sk-x", { fetch: fetchImpl })).rejects.toThrow("no API key check");
	});

	it.each([
		["NUL", "\0"],
		["CR", "\r"],
		["LF", "\n"],
		["tab", "\t"],
		["DEL", "\x7f"],
		["C1 control", "\x85"],
		["non-ByteString", "한"],
		["unpaired surrogate", "\ud800"],
	])("rejects a locally invalid %s key without reporting network failure", async (_label, character) => {
		let requests = 0;
		const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
			// Match fetch's local header conversion before any simulated request is sent.
			new Headers(init?.headers);
			requests++;
			return Response.json({ data: [{ id: "fixture-model" }] });
		}) as typeof globalThis.fetch;
		const error = await validateProviderApiKey("deepseek", `fixture-${character}-key`, { fetch: fetchImpl }).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		expect(requests).toBe(0);
		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(ProviderApiKeyCheckError);
		expect((error as Error).message).toBe("API key contains unsupported header characters");
	});

	it("reports a failed key check as a typed reason and status without the provider's response text", async () => {
		type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
		const failures: [string, FetchLike, ProviderApiKeyCheckFailure, number | undefined][] = [
			["401", async () => new Response("bad key secret-body", { status: 401 }), "rejected", 401],
			["403", async () => new Response("secret-body", { status: 403 }), "rejected", 403],
			["429", async () => new Response("slow down secret-body", { status: 429 }), "bad-response", 429],
			["503", async () => new Response("secret-body", { status: 503 }), "bad-response", 503],
			["html", async () => new Response("<html>secret-body</html>", { status: 200 }), "bad-response", 200],
			[
				"refused",
				async () => {
					throw new Error("connect ECONNREFUSED secret-body");
				},
				"unreachable",
				undefined,
			],
			[
				"fetch TypeError",
				async () => {
					throw new TypeError("fetch failed secret-body");
				},
				"unreachable",
				undefined,
			],
			[
				"hang",
				async (_input: string | URL | Request, init?: RequestInit) => {
					const { promise, reject } = Promise.withResolvers<Response>();
					init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
					return promise;
				},
				"timeout",
				undefined,
			],
		];
		for (const [label, fetchImpl, reason, status] of failures) {
			const error = await validateProviderApiKey("deepseek", "sk-secret-key", {
				fetch: fetchImpl as typeof globalThis.fetch,
				timeoutMs: 20,
			}).then(
				() => undefined,
				(caught: unknown) => caught,
			);
			expect(error, label).toBeInstanceOf(ProviderApiKeyCheckError);
			expect(error, label).toMatchObject({ reason, status });
			expect(String((error as Error).message), label).not.toContain("secret");
		}
		const controller = new AbortController();
		controller.abort(new Error("caller stopped"));
		await expect(
			validateProviderApiKey("deepseek", "sk-x", {
				fetch: failures[0]?.[1] as typeof globalThis.fetch,
				signal: controller.signal,
			}),
		).rejects.toThrow("caller stopped");
	});

	it("preserves the caller's abort reason after a request starts", async () => {
		const controller = new AbortController();
		const reason = new Error("caller stopped in flight");
		const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
			const { promise, reject } = Promise.withResolvers<Response>();
			init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
			controller.abort(reason);
			return promise;
		}) as typeof globalThis.fetch;
		await expect(
			validateProviderApiKey("deepseek", "fixture-key", { fetch: fetchImpl, signal: controller.signal }),
		).rejects.toBe(reason);
	});

	it("keeps the deadline active while reading a successful response body", async () => {
		const fetchImpl: typeof globalThis.fetch = Object.assign(
			async () => new Response(new ReadableStream(), { status: 200 }),
			{ preconnect: globalThis.fetch.preconnect },
		);
		await expect(
			validateProviderApiKey("deepseek", "fixture-key", { fetch: fetchImpl, timeoutMs: 20 }),
		).rejects.toMatchObject({ reason: "timeout", status: 200 });
	});
});
