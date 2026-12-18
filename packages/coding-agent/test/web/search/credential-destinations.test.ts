import { afterEach, beforeEach, expect, test } from "bun:test";
import { type AuthStorage, bindCredentialToOrigin, credentialMatchesOrigin } from "@gajae-code/ai";
import { hookFetch } from "@gajae-code/utils";
import { searchCodex } from "../../../src/web/search/providers/codex";
import { searchKimi } from "../../../src/web/search/providers/kimi";
import { searchPerplexity } from "../../../src/web/search/providers/perplexity";

const saved = new Map<string, string>();
beforeEach(() => {
	for (const name of [
		"GJC_OPENAI_CODE_WEB_SEARCH_MODEL",
		"MOONSHOT_SEARCH_API_KEY",
		"KIMI_SEARCH_API_KEY",
		"MOONSHOT_SEARCH_BASE_URL",
		"KIMI_SEARCH_BASE_URL",
		"PERPLEXITY_COOKIES",
		"PERPLEXITY_API_KEY",
	]) {
		const value = process.env[name];
		if (value !== undefined) saved.set(name, value);
		delete process.env[name];
	}
});
afterEach(() => {
	delete process.env.GJC_OPENAI_CODE_WEB_SEARCH_MODEL;
	for (const [name, value] of saved) process.env[name] = value;
	saved.clear();
});

test.each([
	"https://chatgpt.com/backend-api",
	"https://other.example.test",
])("Codex search checks the response endpoint against OAuth credentials bound to %s", async origin => {
	process.env.GJC_OPENAI_CODE_WEB_SEARCH_MODEL = "fixture-model";
	const credential = bindCredentialToOrigin(
		{ type: "oauth", access: "fixture-token", refresh: "fixture-refresh", expires: Date.now() + 3600000 },
		origin,
	);
	let lookup: string | undefined;
	const authStorage = {
		async getOAuthAccess(provider, _session, options) {
			lookup = options?.baseUrl;
			if (provider !== "openai-codex" || !credentialMatchesOrigin(credential, lookup)) return undefined;
			return { accessToken: credential.access, accountId: "fixture-account" };
		},
	} satisfies Pick<AuthStorage, "getOAuthAccess">;
	const requests: string[] = [];
	using _hook = hookFetch(async input => {
		requests.push(String(input));
		return new Response('data: {"type":"response.output_text.delta","delta":"fixture answer"}\n\n', {
			headers: { "Content-Type": "text/event-stream" },
		});
	});
	const search = searchCodex({ query: "test", systemPrompt: "", authStorage: authStorage as unknown as AuthStorage });
	if (origin === "https://chatgpt.com/backend-api") {
		await search;
		expect(requests).toEqual(["https://chatgpt.com/backend-api/codex/responses"]);
	} else {
		await expect(search).rejects.toThrow("No Codex OAuth credentials found");
		expect(requests).toEqual([]);
	}
	expect(lookup).toBe("https://chatgpt.com/backend-api/codex/responses");
});

test("Kimi uses one destination for both credential lookups and the request", async () => {
	const lookups: [string, string | undefined][] = [];
	const authStorage = {
		async getApiKey(provider, _session, options) {
			lookups.push([provider, options?.baseUrl]);
			return provider === "kimi-code" ? "test-key" : undefined;
		},
	} satisfies Pick<AuthStorage, "getApiKey">;
	let destination: string | undefined;
	using _hook = hookFetch(async input => {
		destination = String(input);
		return Response.json({ search_results: [] });
	});
	await searchKimi({ query: "test", authStorage: authStorage as unknown as AuthStorage });
	expect(destination).toBe("https://api.kimi.com/coding/v1/search");
	expect(lookups).toEqual([
		["moonshot", destination],
		["kimi-code", destination],
	]);
});

test("Perplexity looks up the bearer for the session endpoint, not the API key endpoint", async () => {
	let lookup: string | undefined;
	const authStorage = {
		async getOAuthAccess(_provider: string, _session: string | undefined, options?: { baseUrl?: string }) {
			lookup = options?.baseUrl;
			return { accessToken: "test-token" };
		},
	} as unknown as AuthStorage;
	let destination: string | undefined;
	using _hook = hookFetch(async input => {
		destination = String(input);
		return new Response("", { headers: { "Content-Type": "text/event-stream" } });
	});
	await expect(searchPerplexity({ query: "test", authStorage })).rejects.toMatchObject({ status: 424 });
	expect(destination).toBe("https://www.perplexity.ai/rest/sse/perplexity_ask");
	expect(lookup).toBe(destination);
});
