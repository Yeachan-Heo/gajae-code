import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type ApiKeyCredential,
	AuthStorage,
	ORIGIN_QUARANTINE_CACHE_PREFIX,
	SqliteAuthCredentialStore,
} from "@gajae-code/ai/auth-storage";
import { writeModelCache } from "@gajae-code/ai/model-cache";
import { hookFetch, logger } from "@gajae-code/utils";
import { runListModelsCommand } from "../src/cli/list-models";
import { ModelRegistry } from "../src/config/model-registry";
import { createRowScopedAuthCredentialStore } from "../src/session/row-scoped-credential-store";

const PROVIDER = "private-gateway";
const BASE_URL = "https://gateway.example.test/v1";
const ORIGIN = "https://gateway.example.test";

let dir: string;
let authStorage: AuthStorage;
let registries: ModelRegistry[];

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-withheld-credential-"));
	authStorage = await AuthStorage.create(path.join(dir, "agent.db"));
	registries = [];
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const registry of registries) registry.dispose();
	authStorage.close();
	await fs.rm(dir, { recursive: true, force: true });
});

const key = (origin?: string): ApiKeyCredential => ({
	type: "api_key",
	key: `stored-${origin ?? "legacy"}`,
	...(origin === undefined ? {} : { origin }),
});

async function createRegistry(
	source: Record<string, string> = { credential: "store" },
	catalog: Record<string, unknown> = { models: [{ id: "demo-model" }] },
	{ baseUrl = BASE_URL, provider = PROVIDER }: { baseUrl?: string; provider?: string } = {},
): Promise<ModelRegistry> {
	const modelsPath = path.join(dir, "models.json");
	const config = { baseUrl, api: "openai-responses", ...source, ...catalog };
	await Bun.write(modelsPath, JSON.stringify({ providers: { [provider]: config } }));
	const registry = new ModelRegistry(authStorage, modelsPath, undefined, { automaticRefresh: false });
	registries.push(registry);
	expect(registry.getError()).toBeUndefined();
	return registry;
}

async function listModelsOutput(modelRegistry: ModelRegistry): Promise<{ stdout: string; stderr: string }> {
	let stdout = "";
	let stderr = "";
	const out = vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
		stdout += String(chunk);
		return true;
	});
	const err = vi.spyOn(process.stderr, "write").mockImplementation(chunk => {
		stderr += String(chunk);
		return true;
	});
	try {
		await runListModelsCommand({
			modelRegistry,
			cwd: dir,
			disableExtensionDiscovery: true,
			searchPattern: PROVIDER,
		});
	} finally {
		out.mockRestore();
		err.mockRestore();
	}
	return { stdout, stderr };
}

test("--list-models explains a provider hidden by a key saved before endpoint tracking", async () => {
	await authStorage.set(PROVIDER, key());
	const warn = vi.spyOn(logger, "warn");
	const requests: string[] = [];
	using _hook = hookFetch(input => {
		requests.push(input instanceof Request ? input.url : String(input));
		return Response.json({ object: "list", data: [{ id: "demo-model", object: "model" }] });
	});
	const registry = await createRegistry({ credential: "store" }, { discovery: { type: "openai-models-list" } });
	await registry.refreshProvider(PROVIDER, "online");
	expect(requests).toEqual([]);

	const { stdout, stderr } = await listModelsOutput(registry);
	expect(stdout).not.toContain("demo-model");
	expect(stdout).not.toContain("is not being used");
	expect(stderr).toContain(`The saved API key for provider "${PROVIDER}" is not being used`);
	expect(stderr).toContain("apiKeyEnv");
	expect(stderr).not.toContain("stored-legacy");
	expect(warn.mock.calls.filter(([message]) => String(message).startsWith("stored API key not used"))).toEqual([
		[expect.any(String), { provider: PROVIDER }],
	]);
});

test("a key saved for another endpoint is reported", async () => {
	await authStorage.set(PROVIDER, key("https://old.example.test"));
	expect((await createRegistry()).getWithheldStoreCredentialProviders()).toEqual([PROVIDER]);
});

test("a key saved for the configured endpoint lists its models without a notice", async () => {
	await authStorage.set(PROVIDER, key(ORIGIN));
	const { stdout, stderr } = await listModelsOutput(await createRegistry());
	expect(stdout).toContain("demo-model");
	expect(stderr).toBe("");
});

test("a usable key beside a legacy one is not reported", async () => {
	await authStorage.set(PROVIDER, [key(), key(ORIGIN)]);
	expect((await createRegistry()).getWithheldStoreCredentialProviders()).toEqual([]);
});

test("providers without a stored key, or using another key source, are not reported", async () => {
	expect((await createRegistry()).getWithheldStoreCredentialProviders()).toEqual([]);
	await authStorage.set(PROVIDER, key());
	const registry = await createRegistry({ apiKeyEnv: "GJC_TEST_WITHHELD_KEY" });
	expect(registry.getWithheldStoreCredentialProviders()).toEqual([]);
});

test("saving the key again for the endpoint clears the notice", async () => {
	await authStorage.set(PROVIDER, key());
	const registry = await createRegistry();
	expect(registry.getWithheldStoreCredentialProviders()).toEqual([PROVIDER]);
	await authStorage.set(PROVIDER, key(ORIGIN));
	await registry.refresh("offline");
	expect(registry.getWithheldStoreCredentialProviders()).toEqual([]);
	expect(registry.getAvailable().map(model => model.provider)).toContain(PROVIDER);
});

const DISCOVERY = { discovery: { type: "openai-models-list" } };
const FAR_FUTURE_SEC = Math.floor(Date.now() / 1000) + 3600;

/** Serve a one-model catalog to any endpoint and record which endpoint received which key. */
function serveCatalog(requests: string[]) {
	return hookFetch((input, init) => {
		const request = input instanceof Request ? input : undefined;
		const headers = new Headers(init?.headers ?? request?.headers);
		requests.push(`${new URL(request?.url ?? String(input)).origin} ${headers.get("authorization")}`);
		return Response.json({ object: "list", data: [{ id: "demo-model", object: "model" }] });
	});
}

/**
 * Catalog provenance recorded by running the published releases with the stored key "stored-legacy"
 * against BASE_URL. Do not regenerate it with current code: it stands for data already on disk.
 */
const RELEASE_CATALOGS = {
	"v0.23.4": "b545fbd2ad27ea0714124c85b452fab7cc61023dc41b714e27f2d96ce879c118",
	"v0.24.1": "4ab5ddc083bb9571ede554be05e35b586276b1dcbe5010a740110d0ba2f670b5",
} as const;
/** The same for the built-in `litellm` provider, whose provenance is equal in both releases. */
const RELEASE_LITELLM_CATALOG = "17f53b39e7997343729b3c7c688487b7c694875997a32e04f9b6669e8cca8141";

/** Leave the stores as an older version would: a key without an origin and the catalog it fetched. */
async function simulateOlderVersion({
	provenance,
	provider = PROVIDER,
	storedKey = "stored-legacy",
	fetched = true,
	quarantined = false,
}: {
	provenance?: string;
	provider?: string;
	storedKey?: string;
	fetched?: boolean;
	quarantined?: boolean;
}): Promise<void> {
	await authStorage.set(provider, { type: "api_key", key: storedKey });
	if (provenance) {
		writeModelCache(provider, Date.now(), [], fetched, "empty", path.join(dir, "models.db"), [], provenance);
	}
	if (quarantined) authStorage.setCache(`${ORIGIN_QUARANTINE_CACHE_PREFIX}${provider}`, "1", FAR_FUTURE_SEC);
}

for (const [release, provenance] of Object.entries(RELEASE_CATALOGS)) {
	for (const quarantined of [false, true]) {
		test(`a provider last used with ${release} keeps its models${quarantined ? " after an update hid it" : ""}`, async () => {
			await simulateOlderVersion({ provenance, quarantined });
			const requests: string[] = [];
			using _hook = serveCatalog(requests);
			const registry = await createRegistry({ credential: "store" }, DISCOVERY);
			await registry.refreshProvider(PROVIDER, "online");
			expect(requests).toEqual([`${ORIGIN} Bearer stored-legacy`]);
			expect(registry.getAvailable().some(model => model.provider === PROVIDER)).toBe(true);
			expect(registry.getWithheldStoreCredentialProviders()).toEqual([]);
		});
	}
}

test("a built-in provider with its own endpoint keeps its key", async () => {
	await simulateOlderVersion({ provider: "litellm", provenance: RELEASE_LITELLM_CATALOG });
	const registry = await createRegistry({ credential: "store" }, { api: undefined }, { provider: "litellm" });
	expect(registry.getWithheldStoreCredentialProviders()).toEqual([]);
	expect(authStorage.get("litellm")?.origin).toBe(ORIGIN);
});

const LAST_USED = { provenance: RELEASE_CATALOGS["v0.24.1"] };
for (const { name, state, baseUrl } of [
	{ name: "no catalog was saved", state: {}, baseUrl: BASE_URL },
	{ name: "the endpoint changed after the last use", state: LAST_USED, baseUrl: "https://moved.example.test/v1" },
	{
		name: "another key fetched the catalog",
		state: { ...LAST_USED, storedKey: "stored-never-used" },
		baseUrl: BASE_URL,
	},
	{ name: "the last fetch failed", state: { ...LAST_USED, fetched: false }, baseUrl: BASE_URL },
]) {
	test(`the key is not sent and the provider is reported when ${name}`, async () => {
		await simulateOlderVersion(state);
		const requests: string[] = [];
		using _hook = serveCatalog(requests);
		const registry = await createRegistry({ credential: "store" }, DISCOVERY, { baseUrl });
		await registry.refreshProvider(PROVIDER, "online");
		expect(requests).toEqual([]);
		expect(registry.getWithheldStoreCredentialProviders()).toEqual([PROVIDER]);
	});
}

test("an upgrade that starts with an invalid config still binds when the config is fixed in the session", async () => {
	await simulateOlderVersion(LAST_USED);
	const modelsPath = path.join(dir, "models.json");
	await Bun.write(modelsPath, "{ invalid");
	const registry = new ModelRegistry(authStorage, modelsPath, undefined, { automaticRefresh: false });
	registries.push(registry);
	expect(registry.getError()).toBeDefined();
	const provider = { baseUrl: BASE_URL, api: "openai-responses", credential: "store", ...DISCOVERY };
	const candidate = await registry.stageModelsConfigReload({
		path: modelsPath,
		text: JSON.stringify({ providers: { [PROVIDER]: provider } }),
		identity: "fixed-config",
	});
	candidate.commit();
	candidate.finalize();
	expect(registry.getWithheldStoreCredentialProviders()).toEqual([]);
	expect(await registry.getApiKeyForProvider(PROVIDER, undefined, BASE_URL)).toBe("stored-legacy");
});

test("a hosted child limited to one row cannot bind the provider's other keys", async () => {
	const store = await SqliteAuthCredentialStore.open(path.join(dir, "child.db"));
	try {
		const [granted] = store.replaceAuthCredentialsForProvider(PROVIDER, [key(), { ...key(), key: "stored-sibling" }]);
		const child = createRowScopedAuthCredentialStore(store, { provider: PROVIDER, credentialRowId: granted!.id });
		expect(() => child.bindUnboundCredentialsToOrigin!(PROVIDER, BASE_URL)).toThrow("outside its granted");
		expect(store.listAuthCredentials(PROVIDER).map(row => row.credential.origin)).toEqual([undefined, undefined]);
	} finally {
		store.close();
	}
});

test("a provider that another credential still authenticates is not reported", async () => {
	await authStorage.set(PROVIDER, key());
	const registry = await createRegistry();
	authStorage.setRuntimeApiKey(PROVIDER, "runtime-key");
	expect(registry.getWithheldStoreCredentialProviders()).toEqual([]);
});
