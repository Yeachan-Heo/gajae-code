import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type ApiKeyCredential,
	AuthStorage,
	LEGACY_ORIGIN_MIGRATION_CACHE_KEY,
	ORIGIN_QUARANTINE_CACHE_PREFIX,
} from "@gajae-code/ai/auth-storage";
import { hookFetch, logger } from "@gajae-code/utils";
import { runListModelsCommand } from "../src/cli/list-models";
import { ModelRegistry } from "../src/config/model-registry";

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
	baseUrl = BASE_URL,
): Promise<ModelRegistry> {
	const modelsPath = path.join(dir, "models.json");
	const provider = { baseUrl, api: "openai-responses", ...source, ...catalog };
	await Bun.write(modelsPath, JSON.stringify({ providers: { [PROVIDER]: provider } }));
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

/** Leave the stores as an older version would: a key without an origin and no migration record. */
async function simulateOlderVersion(options: {
	catalogFrom?: string;
	quarantined?: boolean;
	catalogFetchedWhileQuarantined?: boolean;
}): Promise<void> {
	if (options.catalogFrom) {
		await authStorage.set(PROVIDER, key(new URL(options.catalogFrom).origin));
		const older = await createRegistry({ credential: "store" }, DISCOVERY, options.catalogFrom);
		await older.refreshProvider(PROVIDER, "online");
		expect(older.getAvailable().some(model => model.provider === PROVIDER)).toBe(true);
		if (!options.catalogFetchedWhileQuarantined) {
			using db = new Database(path.join(dir, "models.db"));
			db.run("UPDATE model_cache SET withdrawal_evidence_version = NULL");
		}
	}
	await authStorage.set(PROVIDER, key());
	authStorage.setCache(LEGACY_ORIGIN_MIGRATION_CACHE_KEY, "", 0);
	authStorage.setCache(
		`${ORIGIN_QUARANTINE_CACHE_PREFIX}${PROVIDER}`,
		options.quarantined ? "1" : "",
		options.quarantined ? FAR_FUTURE_SEC : 0,
	);
}

for (const [name, state] of [
	["a first upgrade", {}],
	["a first upgrade with a saved catalog", { catalogFrom: BASE_URL }],
	["an install already quarantined by an update", { catalogFrom: BASE_URL, quarantined: true }],
] as const) {
	test(`the provider keeps its models after ${name}`, async () => {
		const requests: string[] = [];
		using _hook = serveCatalog(requests);
		await simulateOlderVersion(state);
		requests.length = 0;
		const registry = await createRegistry({ credential: "store" }, DISCOVERY);
		await registry.refreshProvider(PROVIDER, "online");
		expect(requests).toEqual([`${ORIGIN} Bearer stored-legacy`]);
		expect(registry.getAvailable().some(model => model.provider === PROVIDER)).toBe(true);
		expect(registry.getWithheldStoreCredentialProviders()).toEqual([]);
	});
}

for (const [name, state] of [
	["the saved catalog came from another endpoint", { catalogFrom: "https://old.example.test/v1" }],
	["a quarantine exists and no catalog was saved", { quarantined: true }],
	[
		"another key fetched the catalog during the quarantine",
		{ catalogFrom: BASE_URL, quarantined: true, catalogFetchedWhileQuarantined: true },
	],
] as const) {
	test(`the key is not sent and the provider is reported when ${name}`, async () => {
		const requests: string[] = [];
		using _hook = serveCatalog(requests);
		await simulateOlderVersion(state);
		requests.length = 0;
		const registry = await createRegistry({ credential: "store" }, DISCOVERY);
		await registry.refreshProvider(PROVIDER, "online");
		expect(requests).toEqual([]);
		expect(registry.getWithheldStoreCredentialProviders()).toEqual([PROVIDER]);
	});
}

test("an endpoint configured after the first load does not receive an older key", async () => {
	await simulateOlderVersion({});
	registries.push(
		new ModelRegistry(authStorage, path.join(dir, "models.json"), undefined, { automaticRefresh: false }),
	);
	const registry = await createRegistry();
	expect(registry.getWithheldStoreCredentialProviders()).toEqual([PROVIDER]);
});

test("an upgrade that starts with an invalid config still migrates when the config is fixed in the session", async () => {
	await simulateOlderVersion({});
	const modelsPath = path.join(dir, "models.json");
	await Bun.write(modelsPath, "{ invalid");
	const registry = new ModelRegistry(authStorage, modelsPath, undefined, { automaticRefresh: false });
	registries.push(registry);
	expect(registry.getError()).toBeDefined();
	const provider = { baseUrl: BASE_URL, api: "openai-responses", credential: "store", models: [{ id: "demo-model" }] };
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

test("a provider that another credential still authenticates is not reported", async () => {
	await authStorage.set(PROVIDER, key());
	const registry = await createRegistry();
	authStorage.setRuntimeApiKey(PROVIDER, "runtime-key");
	expect(registry.getWithheldStoreCredentialProviders()).toEqual([]);
});
