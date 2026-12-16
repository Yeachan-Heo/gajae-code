import { describe, expect, test } from "bun:test";
import type { DesktopAuthProvider, DesktopAuthState, DesktopModel } from "@gajae-code/desktop-host/protocol";
import {
	type ConversationCatalog,
	customProviderDraft,
	customProviderId,
	filterProviders,
	flowOutcome,
	groupByCategory,
	isExactCustomProviderId,
	nameProviders,
	normalizeApiKeyDraft,
	onThisComputer,
	type ProviderGroups,
	projectProviders,
	providerMethods,
	safeAuthorizationUrl,
	searchProviders,
	settledCatalogAnswer,
	shouldShowProviderOnboarding,
	urlSuffix,
	validEndpointUrl,
	visibleFlow,
} from "../src/provider-status";

function provider(id: string, overrides: Partial<DesktopAuthProvider> = {}): DesktopAuthProvider {
	return {
		id,
		name: id,
		configured: false,
		stored: false,
		credentialKinds: [],
		canSignIn: true,
		canStoreKey: true,
		...overrides,
	};
}

function model(provider: string, id: string): DesktopModel {
	return {
		id: `${provider}/${id}`,
		name: id,
		provider,
		contextWindow: 8192,
		reasoning: false,
		thinking: { options: [] },
	};
}

const flow = (overrides: Partial<DesktopAuthState> = {}): DesktopAuthState => ({
	id: "00000000-0000-4000-8000-000000000001",
	provider: "beta",
	status: "authorizing",
	...overrides,
});

const statuses = (groups: ProviderGroups) =>
	Object.fromEntries([...groups.connected, ...groups.available].map(row => [row.id, row.status]));
const order = (groups: ProviderGroups) => ({
	connected: groups.connected.map(row => row.id),
	available: groups.available.map(row => row.id),
});

describe("provider status projection", () => {
	const providers = [
		provider("none"),
		provider("ready", { configured: true, stored: true, credentialKinds: ["api_key"] }),
		provider("configured", { configured: true, stored: true, credentialKinds: ["oauth"] }),
		provider("external", { configured: true, stored: false }),
		// Models without effective auth (a keyless local endpoint) are still ready.
		provider("local"),
	];
	const models = [model("ready", "one"), model("ready", "two"), model("local", "only"), model("unlisted", "x")];

	test("derives ready, configured, external and none from auth state and model counts", () => {
		const groups = projectProviders(providers, models, null, new Set());
		expect(statuses(groups)).toEqual({
			none: "none",
			ready: "ready",
			configured: "configured",
			external: "external",
			local: "ready",
		});
		const counts = Object.fromEntries([...groups.connected, ...groups.available].map(row => [row.id, row.models]));
		expect(counts).toEqual({ none: 0, ready: 2, configured: 0, external: 0, local: 1 });
	});

	test("an active flow shows as connecting whoever started it; a failure only for an owned flow", () => {
		for (const status of ["authorizing", "waiting"] as const)
			expect(
				statuses(projectProviders(providers, models, flow({ provider: "ready", status }), new Set())).ready,
			).toBe("connecting");
		const failed = flow({ provider: "none", status: "error", error: "Authorization failed" });
		expect(statuses(projectProviders(providers, models, failed, new Set())).none).toBe("none");
		expect(statuses(projectProviders(providers, models, failed, new Set([failed.id]))).none).toBe("failed");
		// Saved credentials whose catalog refresh failed are not a failure of the provider row.
		const saved = { ...failed, provider: "configured", catalogRefreshed: false as const };
		expect(statuses(projectProviders(providers, models, saved, new Set([saved.id]))).configured).toBe("configured");
		// Cancelled and completed flows never override the provider's own state.
		for (const status of ["cancelled", "complete"] as const)
			expect(
				statuses(projectProviders(providers, models, flow({ provider: "none", status }), new Set([flow().id])))
					.none,
			).toBe("none");
	});

	test("groups connected providers first and sorts each group by display name", () => {
		const groups = projectProviders(
			[
				provider("z-id", { name: "Alpha" }),
				provider("b-id", { name: "beta" }),
				provider("a-id", { name: "Gamma", configured: true, stored: true }),
				provider("c-id", { name: "Delta" }),
			],
			[model("c-id", "m")],
			null,
			new Set(),
		);
		expect(order(groups)).toEqual({ connected: ["c-id", "a-id"], available: ["z-id", "b-id"] });
		expect(groups.connected.every(row => row.connected)).toBe(true);
	});

	test("searches names and ids case-insensitively, including Korean names", () => {
		const groups = projectProviders(
			[
				provider("design-korean-gateway", { name: "한국 게이트웨이" }),
				provider("openai", { configured: true, stored: true }),
				provider("minimax-code", { name: "MiniMax Coding Plan (International)" }),
			],
			[],
			null,
			new Set(),
		);
		expect(order(filterProviders(groups, "게이트"))).toEqual({ connected: [], available: ["design-korean-gateway"] });
		expect(order(filterProviders(groups, "  MINIMAX "))).toEqual({ connected: [], available: ["minimax-code"] });
		expect(order(filterProviders(groups, "OpenAI"))).toEqual({ connected: ["openai"], available: [] });
		expect(order(filterProviders(groups, "korean-gate"))).toEqual({
			connected: [],
			available: ["design-korean-gateway"],
		});
		expect(filterProviders(groups, "   ")).toBe(groups);
		expect(order(filterProviders(groups, "nothing-matches"))).toEqual({ connected: [], available: [] });
	});

	test("a loose query finds a typo or abbreviation inside one word, best match first", () => {
		const groups = projectProviders(
			[
				provider("amazon-bedrock", { name: "Amazon Bedrock", category: "cloud" }),
				provider("openai", { name: "OpenAI API", category: "api-key" }),
				provider("ollama", { name: "Ollama", category: "local" }),
				provider("bedrock-gateway", { name: "Bedrock Gateway", category: "gateway" }),
			],
			[],
			null,
			new Set(),
		);
		expect(searchProviders(groups, "bedrok").map(row => row.id)).toEqual(["amazon-bedrock", "bedrock-gateway"]);
		// A word that starts with the term beats a term found only inside a word.
		expect(searchProviders(groups, "bedrock").map(row => row.id)).toEqual(["amazon-bedrock", "bedrock-gateway"]);
		expect(searchProviders(groups, "oai").map(row => row.id)).toEqual(["openai"]);
		// Every term must match, and a category id is searchable.
		expect(searchProviders(groups, "local oll").map(row => row.id)).toEqual(["ollama"]);
		// A loose match stays inside one word: a term with a separator must appear as written.
		expect(searchProviders(groups, "no-such-provider")).toEqual([]);
		expect(searchProviders(groups, "b")).toHaveLength(2);
	});

	test("groups the rest by category in list order, uncategorized rows last", () => {
		const groups = projectProviders(
			[
				provider("search", { category: "search-tool" }),
				provider("legacy"),
				provider("sub", { category: "subscription" }),
				provider("local", { category: "local" }),
			],
			[],
			null,
			new Set(),
		);
		expect(groupByCategory(groups.available).map(group => [group.category, group.rows.map(row => row.id)])).toEqual([
			["subscription", ["sub"]],
			["local", ["local"]],
			["search-tool", ["search"]],
			[undefined, ["legacy"]],
		]);
	});

	test("reads methods from the Host, or from what an older Host admits", () => {
		expect(providerMethods(provider("both"))).toEqual({
			signIn: { kind: "browser" },
			apiKey: { required: true, validates: false, envVars: [], replacesSignIn: true },
		});
		expect(providerMethods(provider("key", { canSignIn: false })).signIn).toBeUndefined();
		const keyless = { keyless: true as const };
		const row = projectProviders([provider("local", { methods: keyless })], [], null, new Set()).available[0]!;
		expect(row).toMatchObject({ methods: keyless, canSignIn: false, canStoreKey: false });
		// A method the Host would refuse is not offered, whatever the catalog describes.
		const apiKey = { required: true, validates: false, envVars: [] };
		const described = { signIn: { kind: "browser" as const }, apiKey };
		expect(
			providerMethods(provider("refused", { methods: described, canSignIn: false, canStoreKey: false })),
		).toEqual({});
		// A local server keeps its sign-in: the detail offers it as Connect, with no key needed.
		const local = {
			keyless: true as const,
			signIn: { kind: "key-page" as const },
			apiKey: { ...apiKey, required: false },
		};
		expect(providerMethods(provider("ollama", { methods: local }))).toEqual(local);
	});

	test("derives a custom provider id and accepts only http(s) endpoint addresses", () => {
		expect(customProviderId("  My Company Gateway!  ")).toBe("my-company-gateway");
		expect(customProviderId("Café LLM")).toBe("cafe-llm");
		expect(customProviderId("한국어")).toBe("");
		// An id the SDK accepts is kept exactly: these name three distinct providers.
		for (const exact of ["team.dev", "team_dev", "team-dev", "qa2", "a".repeat(64)]) {
			expect(isExactCustomProviderId(exact)).toBe(true);
			expect(customProviderId(exact)).toBe(exact);
		}
		expect(customProviderId("  team.dev  ")).toBe("team.dev");
		// Anything else (capitals, spaces, a leading separator, too long) gets the suggested slug.
		for (const [typed, id] of [
			["Team.Dev", "team-dev"],
			["team dev", "team-dev"],
			["_team", "team"],
			[".team.dev", "team-dev"],
			["a".repeat(65), "a".repeat(64)],
		] as const) {
			expect(isExactCustomProviderId(typed)).toBe(false);
			expect(customProviderId(typed)).toBe(id);
		}
		for (const ok of ["https://llm.example.com/v1", "http://127.0.0.1:11434"])
			expect(validEndpointUrl(ok)).toBe(true);
		for (const bad of ["llm.example.com", "ftp://x.example", "https://user:pw@x.example", ""])
			expect(validEndpointUrl(bad)).toBe(false);
		// The SDK refuses a query or a fragment in an endpoint, so the form names them before sending.
		expect(urlSuffix("https://llm.example.com/v1?tenant=a")).toBe("query");
		expect(urlSuffix("https://llm.example.com/v1?")).toBe("query");
		expect(urlSuffix("https://llm.example.com/v1#models")).toBe("fragment");
		expect(urlSuffix("https://llm.example.com/v1#")).toBe("fragment");
		expect(urlSuffix("https://llm.example.com/v1")).toBeUndefined();
	});

	test("keeps a submitted custom provider as a draft without its key", () => {
		const draft = customProviderDraft(
			{
				id: "qa-local",
				compatibility: "openai",
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:9000/v1",
				apiKey: "sk-never-kept-0123456789",
				models: ["alpha", "beta"],
				replace: true,
			},
			"QA Local",
		);
		expect(draft).toEqual({
			name: "QA Local",
			baseUrl: "http://127.0.0.1:9000/v1",
			compatibility: "openai",
			api: "openai-completions",
			models: "alpha, beta",
			discover: false,
			replace: true,
		});
		expect(JSON.stringify(draft)).not.toContain("sk-never-kept");
		// An Anthropic-compatible server cannot be asked for models; the checkbox keeps its default.
		expect(
			customProviderDraft(
				{ id: "a", compatibility: "anthropic", baseUrl: "https://a.example/v1", apiKey: "k", models: ["m"] },
				"A",
			).discover,
		).toBe(true);
	});

	test("names an id-only provider by what the user typed, never over a catalog name", () => {
		const typed = new Map([
			["qa-local", "QA Local"],
			["anthropic", "Typed over a catalog name"],
		]);
		const named = nameProviders([provider("qa-local"), provider("anthropic", { name: "Anthropic" })], typed);
		expect(named.map(item => item.name)).toEqual(["QA Local", "Anthropic"]);
	});

	test("treats localhost names and loopback addresses as this computer", () => {
		for (const host of ["localhost", "LOCALHOST.", "ollama.localhost", "127.0.0.1", "127.1.2.3", "[::1]"])
			expect(onThisComputer(host)).toBe(true);
		for (const host of ["localhost.example.com", "128.0.0.1", "192.168.1.10", "127.0.0.256", "[::2]", "example"])
			expect(onThisComputer(host)).toBe(false);
		// IPv4-mapped loopback, as the URL parser writes it; any other mapped address is remote.
		for (const url of ["http://[::ffff:127.0.0.1]:8080", "http://[::ffff:127.9.8.7]", "http://[0:0:0:0:0:0:0:1]"])
			expect(onThisComputer(new URL(url).hostname)).toBe(true);
		for (const url of [
			"http://[::ffff:10.0.0.1]",
			"http://[::ffff:128.0.0.1]",
			"http://[::127.0.0.1]",
			"http://[1::1]",
		])
			expect(onThisComputer(new URL(url).hostname)).toBe(false);
	});

	test("normalizes API key drafts with the SDK's storage rule", () => {
		expect(normalizeApiKeyDraft("  sk-live-key \n")).toEqual({ ok: true, key: "sk-live-key" });
		expect(normalizeApiKeyDraft("")).toEqual({ ok: false, reason: "empty" });
		expect(normalizeApiKeyDraft(" \t\n")).toEqual({ ok: false, reason: "empty" });
		expect(normalizeApiKeyDraft("!op read secret")).toEqual({ ok: false, reason: "command" });
		expect(normalizeApiKeyDraft("  !op read secret")).toEqual({ ok: false, reason: "command" });
		expect(normalizeApiKeyDraft("sk-!-inside")).toEqual({ ok: true, key: "sk-!-inside" });
	});

	test("shows an active flow to anyone, and a finished one only to its owner", () => {
		const active = flow({ status: "waiting" });
		expect(visibleFlow(active, new Set())).toBe(active);
		const done = flow({ status: "complete" });
		expect(visibleFlow(done, new Set())).toBeNull();
		expect(visibleFlow(done, new Set([done.id]))).toBe(done);
		expect(visibleFlow(null, new Set([done.id]))).toBeNull();
	});

	test("classifies a flow for the flow card", () => {
		expect(flowOutcome(flow({ status: "authorizing" }))).toBe("active");
		expect(flowOutcome(flow({ status: "waiting" }))).toBe("active");
		expect(flowOutcome(flow({ status: "complete" }))).toBe("connected");
		expect(flowOutcome(flow({ status: "cancelled" }))).toBe("cancelled");
		expect(flowOutcome(flow({ status: "error", error: "Authorization failed" }))).toBe("failed");
		expect(flowOutcome(flow({ status: "error", error: "saved", catalogRefreshed: false }))).toBe(
			"saved-refresh-failed",
		);
	});

	test("opens only HTTPS authorization URLs without embedded credentials", () => {
		expect(safeAuthorizationUrl("https://example.invalid/authorize?state=x")).toBe(
			"https://example.invalid/authorize?state=x",
		);
		for (const unsafe of [
			undefined,
			"",
			"http://example.invalid/authorize",
			"https://user:pass@example.invalid/",
			"file:///tmp/x",
			"not a url",
		])
			expect(safeAuthorizationUrl(unsafe)).toBeUndefined();
	});
});

describe("zero-model onboarding predicate", () => {
	const session = { id: "s", controlGeneration: 3 };
	const catalog = (overrides: Partial<ConversationCatalog> = {}): ConversationCatalog => ({
		sessionId: "s",
		generation: 3,
		models: [],
		loading: false,
		...overrides,
	});
	const none = [] as DesktopModel[];

	test("needs a connected app whose snapshot has no available model", () => {
		expect(shouldShowProviderOnboarding({ connected: true, models: undefined, conversation: null })).toBe(false);
		expect(shouldShowProviderOnboarding({ connected: false, models: none, conversation: null })).toBe(false);
		expect(shouldShowProviderOnboarding({ connected: true, models: [model("p", "m")], conversation: null })).toBe(
			false,
		);
		expect(shouldShowProviderOnboarding({ connected: true, models: none, conversation: null })).toBe(true);
	});

	test("with a conversation open, follows that conversation's settled catalog", () => {
		const show = (answer: "models" | "empty" | "error" | undefined) =>
			shouldShowProviderOnboarding({ connected: true, models: none, conversation: { answer } });
		expect(show("empty")).toBe(true);
		// A runtime-registered provider can serve this conversation even when the snapshot has none.
		expect(show("models")).toBe(false);
		// An error neither shows nor hides it: the snapshot decides.
		expect(show("error")).toBe(true);
		// Unknown until the catalog settles once, so it cannot blink in and out while it loads.
		expect(show(undefined)).toBe(false);
		expect(
			shouldShowProviderOnboarding({
				connected: true,
				models: [model("p", "m")],
				conversation: { answer: "empty" },
			}),
		).toBe(false);
	});

	test("reads a catalog only when it settled for the conversation's current generation", () => {
		expect(settledCatalogAnswer(catalog(), session)).toBe("empty");
		expect(settledCatalogAnswer(catalog({ models: [model("p", "m")] }), session)).toBe("models");
		expect(settledCatalogAnswer(catalog({ error: "Model list refresh failed" }), session)).toBe("error");
		expect(settledCatalogAnswer(catalog({ loading: true }), session)).toBeUndefined();
		expect(settledCatalogAnswer(catalog({ generation: 2, models: [model("p", "m")] }), session)).toBeUndefined();
		expect(settledCatalogAnswer(catalog({ sessionId: "other" }), session)).toBeUndefined();
		expect(settledCatalogAnswer(catalog({ generation: null }), { id: "s", controlGeneration: null })).toBeUndefined();
	});
});
