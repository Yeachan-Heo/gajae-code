import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as glmZcode from "@gajae-code/ai/utils/oauth/glm-zcode";
import type { OAuthController, OAuthCredentials } from "@gajae-code/ai/utils/oauth/types";
import * as sdk from "@gajae-code/coding-agent/sdk";
import { getAgentDir, hookFetch, setAgentDir } from "@gajae-code/utils";
import { DesktopHost } from "../src/host";
import type {
	DesktopAccountRemoveResult,
	DesktopAuthAccount,
	DesktopAuthProvider,
	DesktopAuthState,
	DesktopCredentialSaveResult,
	DesktopFrame,
	DesktopImportCandidate,
	DesktopImportResult,
	DesktopProviderEndpoint,
	DesktopProviderPreset,
	DesktopProviderSetupResult,
	DesktopRequest,
	DesktopSnapshot,
} from "../src/protocol";

const createEmbeddedSession = sdk.createEmbeddedAgentSession;
const executeAuthorization = sdk.AuthorizationControls.prototype.execute;
const deviceEndpoint = "https://api.kilo.ai/api/device-auth/codes";
const json = (value: unknown) => Response.json(value);

async function observe<T>(read: () => Promise<T>, predicate: (value: T) => boolean): Promise<T> {
	for (let attempt = 0; attempt < 200; attempt++) {
		const value = await read();
		if (predicate(value)) return value;
		await Bun.sleep(5);
	}
	throw new Error("Authorization did not reach the expected state");
}

function promptId(state: DesktopAuthState): string {
	if (!state.prompt) throw new Error("Expected authorization prompt");
	return state.prompt.id;
}

describe("desktop authorization through the public SDK", () => {
	let environment: NodeJS.ProcessEnv;
	let previousAgentDir: string;
	let respond: (url: string, init?: RequestInit) => Response | Promise<Response>;
	let fetchHook: Disposable;
	let authorization: sdk.AuthorizationControls | undefined;
	const owners: sdk.EmbeddedAgentSessionResult[] = [];
	const factoryInputs: sdk.EmbeddedAgentSessionOptions[] = [];
	const authorizationCalls: Array<{ operation: sdk.AuthorizationControlOperation; input: Record<string, unknown> }> =
		[];
	const hosts: DesktopHost[] = [];
	const directories: string[] = [];
	const restores: Array<() => void> = [];
	const releases: Array<() => void> = [];
	/** A test's stand-in SDK answer for one operation; undefined defers to the real controls. */
	let flowOverride:
		| ((operation: sdk.AuthorizationControlOperation) => sdk.AuthorizationControlResult | undefined)
		| undefined;

	beforeEach(() => {
		environment = { ...process.env };
		previousAgentDir = getAgentDir();
		process.env.GJC_DESKTOP_ISOLATED = "1";
		authorization = undefined;
		respond = url => {
			throw new Error(`Unexpected fixture request: ${url}`);
		};
		fetchHook = hookFetch((input, init) => respond(input instanceof Request ? input.url : String(input), init));
		const factory = vi.spyOn(sdk, "createEmbeddedAgentSession").mockImplementation(async options => {
			factoryInputs.push(options);
			const result = await createEmbeddedSession(options);
			owners.push(result);
			// Keep real SDK/session/auth ownership; only model-catalog networking is outside this fixture.
			const refresh = vi.spyOn(result.session.modelRegistry, "refresh").mockResolvedValue(undefined);
			// The SDK refreshes only the provider a flow or key changed.
			const refreshProvider = vi.spyOn(result.session.modelRegistry, "refreshProvider").mockResolvedValue(undefined);
			restores.push(
				() => refresh.mockRestore(),
				() => refreshProvider.mockRestore(),
			);
			return result;
		});
		const execute = vi.spyOn(sdk.AuthorizationControls.prototype, "execute").mockImplementation(function (
			this: sdk.AuthorizationControls,
			operation,
			input,
		) {
			authorization = this;
			authorizationCalls.push({ operation, input: structuredClone(input) });
			const override = flowOverride?.(operation);
			return override
				? Promise.resolve(structuredClone(override))
				: executeAuthorization.call(this, operation, input);
		});
		restores.push(
			() => factory.mockRestore(),
			() => execute.mockRestore(),
		);
	});

	afterEach(async () => {
		const failures: unknown[] = [];
		try {
			while (releases.length) releases.pop()!();
			while (hosts.length) {
				try {
					await hosts.pop()!.close();
				} catch (error) {
					failures.push(error);
				}
			}
			for (const owner of owners.splice(0)) {
				try {
					await owner.session.awaitDisposeCompletion();
				} catch (error) {
					failures.push(error);
				}
			}
			if (!failures.length) {
				while (directories.length) await fs.rm(directories.pop()!, { recursive: true, force: true });
			}
		} finally {
			while (restores.length) restores.pop()!();
			fetchHook[Symbol.dispose]();
			factoryInputs.length = 0;
			authorizationCalls.length = 0;
			flowOverride = undefined;
			for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key];
			Object.assign(process.env, environment);
			setAgentDir(previousAgentDir);
		}
		if (failures.length) throw new AggregateError(failures, "Authorization fixture cleanup failed");
	});

	/** `reuse` starts a Host on an earlier one's data directory, as a restart does. */
	async function launch(reuse?: string) {
		const dataDir = reuse ?? (await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-desktop-sdk-auth-"))));
		if (!reuse) directories.push(dataDir);
		const frames: DesktopFrame[] = [];
		const visibleSessionFactory = vi.fn(async (): Promise<sdk.CreateAgentSessionResult> => {
			throw new Error("Authorization must use its hidden SDK owner, not a conversation factory");
		});
		const host = new DesktopHost({
			dataDir,
			emit: frame => frames.push(frame),
			createSession: visibleSessionFactory,
		});
		hosts.push(host);
		let sequence = 0;
		async function call<T>(method: DesktopRequest["method"], params: Record<string, unknown> = {}): Promise<T> {
			const id = `authorization-${++sequence}`;
			await host.handle({ id, method, params });
			const response = frames.find(frame => frame.type === "response" && frame.id === id);
			if (response?.type !== "response") throw new Error("Missing desktop response");
			if (!response.ok) throw new Error(response.error);
			return response.result as T;
		}
		await call("bootstrap");
		const owner = owners.at(-1);
		if (!owner) throw new Error("Expected actual embedded SDK owner");
		return {
			host,
			owner,
			dataDir,
			frames,
			call,
			visibleSessionFactory,
			state: () => call<DesktopAuthState>("auth.state"),
			controls: () => {
				if (!authorization) throw new Error("Expected public SDK authorization controls");
				return authorization;
			},
		};
	}

	function minimaxValidation() {
		respond = (url, init) => {
			if (url !== "https://api.minimax.io/v1/chat/completions") throw new Error("Unexpected validation endpoint");
			expect(init?.method).toBe("POST");
			return json({});
		};
	}

	test("starts without credentials using an in-memory hidden SDK owner", async () => {
		const h = await launch();
		expect(factoryInputs).toHaveLength(1);
		expect(factoryInputs[0]).toMatchObject({ controlOnly: true, storage: { persist: false } });
		expect(h.owner.session.sessionManager.getSessionFile()).toBeUndefined();
		expect(h.visibleSessionFactory).not.toHaveBeenCalled();
		expect(await h.call("auth.state")).toBeNull();
		const snapshot = await h.call<DesktopSnapshot>("bootstrap");
		expect(snapshot.sessions).toEqual([]);
		const providers = await h.call<DesktopAuthProvider[]>("auth.providers");
		expect(providers.find(provider => provider.id === "minimax-code")).toMatchObject({ configured: false });
		expect(await h.call<string[]>("auth.keyProviders")).toContain("minimax-code");
		expect(h.owner.session.modelRegistry.authStorage.get("minimax-code")).toBeUndefined();
	});

	test("lists every provider the app can enroll with its sign-in and key capabilities", async () => {
		const h = await launch();
		const providers = await h.call<DesktopAuthProvider[]>("auth.providers");
		// A login provider is named from the OAuth catalog and admits both methods.
		const minimax = providers.find(provider => provider.id === "minimax-code");
		expect(minimax).toMatchObject({
			id: "minimax-code",
			name: "MiniMax Coding Plan",
			configured: false,
			stored: false,
			credentialKinds: [],
			canSignIn: true,
			canStoreKey: true,
		});
		// Every row carries its group and methods; a key beside a sign-in says it replaces the sign-in.
		expect(minimax?.category).toBeDefined();
		expect(minimax?.methods?.signIn).toBeDefined();
		expect(minimax?.methods?.apiKey).toBeDefined();
		// The catalog's page for a key or setup crosses where there is one, and only then.
		expect(providers.find(provider => provider.id === "anthropic")?.docsUrl).toBe(
			"https://console.anthropic.com/settings/keys",
		);
		expect(minimax && "docsUrl" in minimax).toBe(false);
		// A sign-in that only finishes by pasting the code says so, for the hint the app shows.
		expect(providers.find(provider => provider.id === "glm-zcode")?.methods?.signIn).toEqual({
			kind: "browser",
			manualCodeOnly: true,
		});
		// A key beside a sign-in that stores accounts says it replaces them.
		expect(providers.find(provider => provider.id === "anthropic")?.methods?.apiKey?.replacesSignIn).toBe(true);
		// A catalog-only provider admits only an API key, under its catalog name.
		const openai = providers.find(provider => provider.id === "openai");
		expect(openai).toMatchObject({ canSignIn: false, canStoreKey: true });
		expect(openai?.name).not.toBe("openai");
		expect(openai?.methods?.signIn).toBeUndefined();
		expect(openai?.methods?.apiKey).toBeDefined();
		expect(providers.every(provider => provider.category && provider.methods)).toBe(true);
		// Providers set up outside the app are listed with guidance, never with a key field.
		const bedrock = providers.find(provider => provider.id === "amazon-bedrock");
		expect(bedrock?.methods?.external?.hint).toBeTruthy();
		// Guidance names the settings folder itself, never the catalog's placeholder.
		expect(JSON.stringify(providers)).not.toContain("<agentDir>");
		expect(bedrock?.methods?.apiKey).toBeUndefined();
		// A local server needs no credential; a headless-only sign-in is not offered at all.
		expect(providers.find(provider => provider.id === "ollama")?.methods?.keyless).toBe(true);
		expect(providers.some(provider => provider.id === "openai-codex-device")).toBe(false);
		// The desktop enrollment policy is independent of the CLI OAuth catalog.
		expect(providers.some(provider => provider.id === "google-ai-ultra")).toBe(false);
		expect(await h.call<string[]>("auth.keyProviders")).not.toContain("google-ai-ultra");
		await expect(h.call("auth.login", { provider: "google-ai-ultra" })).rejects.toThrow("Unknown provider");
		expect(await h.call("auth.state")).toBeNull();
		// Catalog providers with neither a sign-in nor a stored key are still offered: local servers
		// that need no credential (with their address form) and a provider set up outside the app.
		for (const id of ["llama.cpp", "omlx", "rapid-mlx"]) {
			const local = providers.find(provider => provider.id === id);
			expect(local).toMatchObject({ category: "local", canSignIn: false });
			expect(local?.methods?.keyless).toBe(true);
			expect(local?.methods?.endpoint?.fields.map(field => field.id)).toEqual(["baseUrl"]);
		}
		const devin = providers.find(provider => provider.id === "devin");
		expect(devin).toMatchObject({ canSignIn: false, canStoreKey: false });
		expect(devin?.methods?.external?.hint).toContain("devin auth login");
		expect(new Set(providers.map(provider => provider.id)).size).toBe(providers.length);
		// Every API-key provider is still listed, so the list is a superset of the key-only lookup.
		const keyProviders = await h.call<string[]>("auth.keyProviders");
		expect(keyProviders.every(id => providers.some(provider => provider.id === id))).toBe(true);
	});

	test("a key the provider rejects fails with its code, and the key never crosses", async () => {
		const h = await launch();
		const key = "sk-rejected-by-the-provider-0123";
		flowOverride = operation => {
			if (operation === "auth.apiKey.store") throw new sdk.AuthorizationKeyRejectedError("invalid_key");
			return undefined;
		};
		await h.host.handle({ id: "rejected-key", method: "auth.setKey", params: { provider: "minimax-code", key } });
		expect(h.frames.find(frame => frame.type === "response" && frame.id === "rejected-key")).toMatchObject({
			ok: false,
			errorCode: "invalid_key",
		});
		expect(JSON.stringify(h.frames)).not.toContain(key);
	});

	test("passes the prompt's kind, placeholder and fallback, the progress line and the error code", async () => {
		const h = await launch();
		const key = "sk-secret-echoed-in-progress";
		await h.call<DesktopCredentialSaveResult>("auth.setKey", { provider: "minimax-code", key });
		const flowId = crypto.randomUUID();
		const prompt = {
			id: crypto.randomUUID(),
			message: "Paste the authorization code (or full redirect URL)",
			placeholder: "code#state",
			allowEmpty: false,
			kind: "code" as const,
			fallback: true as const,
		};
		let state: sdk.AuthorizationFlowState = {
			id: flowId,
			provider: "anthropic",
			status: "waiting",
			stored: false,
			url: "https://sign-in.example.invalid/authorize",
			prompt,
			progress: `Waiting for ${key}`,
		};
		flowOverride = operation => (["auth.start", "auth.read", "auth.cancel"].includes(operation) ? state : undefined);
		const waiting = await h.call<DesktopAuthState>("auth.login", { provider: "anthropic" });
		expect(waiting.prompt).toEqual(prompt);
		expect(waiting.progress).toStartWith("Waiting for ");
		expect(waiting.progress).not.toContain(key);
		state = {
			id: flowId,
			provider: "anthropic",
			status: "error",
			stored: false,
			error: "Could not reach the provider",
			errorCode: "network",
			progress: "stale",
		};
		flowOverride = operation =>
			operation === "auth.status"
				? {
						provider: "anthropic",
						displayName: "Anthropic",
						category: "subscription",
						methods: { signIn: { kind: "browser" } },
						canEnroll: true,
						canStoreApiKey: true,
						stored: false,
						configured: false,
						credentialKinds: [],
						flow: { flowId, status: "error", providerSettled: true },
					}
				: ["auth.read"].includes(operation)
					? state
					: undefined;
		const failed = await h.state();
		expect(failed).toMatchObject({ status: "error", errorCode: "network" });
		expect(failed.progress).toBeUndefined();
	});

	/** The response frame for one raw request, for failures `call` would only throw. */
	async function respondTo(
		h: { host: DesktopHost; frames: DesktopFrame[] },
		method: DesktopRequest["method"],
		params: Record<string, unknown> = {},
	) {
		const id = `raw-${crypto.randomUUID()}`;
		await h.host.handle({ id, method, params });
		const response = h.frames.find(frame => frame.type === "response" && frame.id === id);
		if (response?.type !== "response") throw new Error("Missing desktop response");
		return response;
	}

	test("lists a provider gjc no longer signs in to only while it has an account, and removes that account", async () => {
		const h = await launch();
		const listed = async () =>
			(await h.call<DesktopAuthProvider[]>("auth.providers")).find(provider => provider.id === "google-antigravity");
		// Nothing stored: the provider offers no method, so there is nothing to show.
		expect(await listed()).toBeUndefined();
		const token = "retired-private-access-token-0123456789";
		const credential: OAuthCredentials = {
			access: token,
			refresh: "retired-private-refresh-token-0123456789",
			expires: Date.now() + 3_600_000,
			email: "retired@example.com",
		};
		await h.owner.session.modelRegistry.authStorage.set("google-antigravity", { type: "oauth", ...credential });
		// Stored: listed with no method and marked as removal only, never as something in effect.
		expect(await listed()).toEqual({
			id: "google-antigravity",
			name: "Google Antigravity",
			category: "subscription",
			methods: {},
			configured: false,
			stored: true,
			credentialKinds: ["oauth"],
			canSignIn: false,
			canStoreKey: false,
			removalOnly: true,
		});
		expect(await h.call<string[]>("auth.keyProviders")).not.toContain("google-antigravity");
		// The SDK still refuses to register it.
		expect(await respondTo(h, "auth.login", { provider: "google-antigravity" })).toMatchObject({ ok: false });
		expect(
			await respondTo(h, "auth.setKey", { provider: "google-antigravity", key: "sk-retired-0123456789" }),
		).toMatchObject({
			ok: false,
		});
		const accounts = await h.call<DesktopAuthAccount[]>("auth.accounts.list", { provider: "google-antigravity" });
		expect(accounts).toMatchObject([{ kind: "oauth", label: "retired@example.com", removable: true }]);
		const removed = await h.call<DesktopAccountRemoveResult>("auth.accounts.remove", {
			provider: "google-antigravity",
			accountId: accounts[0]!.id,
		});
		expect(removed).toMatchObject({ provider: "google-antigravity", removed: true });
		expect(h.owner.session.modelRegistry.authStorage.get("google-antigravity")).toBeUndefined();
		// With nothing left to remove it leaves the list again.
		expect(await listed()).toBeUndefined();
		expect(JSON.stringify(h.frames)).not.toContain(token);
	});

	test("lists a provider's stored accounts by label and removes one through the SDK", async () => {
		const h = await launch();
		const key = "sk-private-account-key-0123456789";
		await h.call<DesktopCredentialSaveResult>("auth.setKey", { provider: "minimax-code", key });
		const accounts = await h.call<DesktopAuthAccount[]>("auth.accounts.list", { provider: "minimax-code" });
		expect(accounts).toHaveLength(1);
		expect(accounts[0]).toMatchObject({ kind: "api_key", active: true, removable: true });
		expect(accounts[0]!.label).not.toContain(key);
		const removed = await h.call<DesktopAccountRemoveResult>("auth.accounts.remove", {
			provider: "minimax-code",
			accountId: accounts[0]!.id,
		});
		expect(removed).toEqual({
			provider: "minimax-code",
			accountId: accounts[0]!.id,
			removed: true,
			catalogRefreshed: true,
		});
		expect(h.owner.session.modelRegistry.authStorage.get("minimax-code")).toBeUndefined();
		expect(await h.call<DesktopAuthAccount[]>("auth.accounts.list", { provider: "minimax-code" })).toEqual([]);
		// The removal reached the published snapshot, as a saved key does.
		expect(h.frames.some(frame => frame.type === "snapshot")).toBe(true);
		expect(JSON.stringify(h.frames)).not.toContain(key);
	});

	test("offers no removal for an account the local store cannot remove, and passes the broker refusal as its code", async () => {
		const h = await launch();
		const auth = h.owner.session.modelRegistry.authStorage;
		await auth.set("minimax-code", { type: "api_key", key: "sk-broker-held-account-0123456789" });
		// A broker store lists the row but has no local removal target for it.
		const targets = vi.spyOn(auth, "listCredentialRemovalTargets").mockReturnValue([]);
		restores.push(() => targets.mockRestore());
		const [account] = await h.call<DesktopAuthAccount[]>("auth.accounts.list", { provider: "minimax-code" });
		expect(account).toMatchObject({ kind: "api_key", removable: false });
		const refused = await respondTo(h, "auth.accounts.remove", { provider: "minimax-code", accountId: account!.id });
		expect(refused).toMatchObject({ ok: false, errorCode: "broker_managed" });
		// A store that fails that read never leaks its text: the account is offered and the SDK decides.
		targets.mockImplementation(() => {
			throw new Error("/private/broker/store.db: locked");
		});
		const listed = await h.call<DesktopAuthAccount[]>("auth.accounts.list", { provider: "minimax-code" });
		expect(listed).toEqual([expect.objectContaining({ id: account!.id, removable: true })]);
		expect(JSON.stringify(h.frames)).not.toContain("/private/broker");
		expect(auth.get("minimax-code")).toEqual({ type: "api_key", key: "sk-broker-held-account-0123456789" });
	});

	test("a key store or import discovery still busy crosses as busy", async () => {
		const h = await launch();
		const busy = () => Object.assign(new Error("Authorization is busy"), { code: "busy" });
		flowOverride = operation => {
			if (operation === "auth.apiKey.store" || operation === "auth.import.discover") throw busy();
			return undefined;
		};
		const key = "sk-waits-on-the-models-lock-0123";
		expect(await respondTo(h, "auth.setKey", { provider: "minimax-code", key })).toMatchObject({
			ok: false,
			errorCode: "busy",
		});
		expect(await respondTo(h, "auth.import.discover")).toMatchObject({ ok: false, errorCode: "busy" });
		expect(JSON.stringify(h.frames)).not.toContain(key);
	});

	test("an endpoint move with a stored key needs keepStoredKey, and the SDK's endpoint refusals keep their codes", async () => {
		delete process.env.LITELLM_BASE_URL;
		delete process.env.VLLM_BASE_URL;
		delete process.env.SGLANG_BASE_URL;
		delete process.env.VLLM_API_KEY;
		delete process.env.SGLANG_API_KEY;
		const h = await launch();
		const auth = h.owner.session.modelRegistry.authStorage;
		await auth.set("litellm", { type: "api_key", key: "sk-litellm-stored-key-0123456789" });
		const values = { baseUrl: "https://litellm.example.invalid/v1" };
		// An origin change requires confirmation even for a legacy key with no address.
		const refused = await respondTo(h, "provider.endpoint.set", { provider: "litellm", values });
		expect(refused).toMatchObject({ ok: false, errorCode: "credential_rebind_required" });
		expect(
			(await h.call<DesktopProviderEndpoint>("provider.endpoint.get", { provider: "litellm" })).source.baseUrl,
		).not.toBe("models.yml");
		const kept = await h.call<DesktopProviderSetupResult>("provider.endpoint.set", {
			provider: "litellm",
			values,
			keepStoredKey: true,
		});
		expect(kept).toMatchObject({ provider: "litellm" });
		expect(await h.call<DesktopProviderEndpoint>("provider.endpoint.get", { provider: "litellm" })).toMatchObject({
			values,
			source: { baseUrl: "models.yml" },
		});
		expect(auth.get("litellm")).toEqual({
			type: "api_key",
			key: "sk-litellm-stored-key-0123456789",
			origin: "http://localhost:4000",
		});
		expect(await auth.peekApiKey("litellm", values)).toBeUndefined();
		// A query in a new address is the SDK's own sentence, without a code.
		const query = await respondTo(h, "provider.endpoint.set", {
			provider: "litellm",
			values: { baseUrl: "https://litellm.example.invalid/v1?tenant=a" },
		});
		expect(query).toMatchObject({ ok: false, error: "Remove the ? part from the address." });
		expect(query.ok === false && query.errorCode).toBeFalsy();
		// A local vLLM address is saved keyless. A remote one without any key is saved needing one,
		// and the key saved next is bound to that address. The registry must read the saved entry
		// to know that address; offline keeps the reload local.
		const registry = h.owner.session.modelRegistry;
		const reload = Object.getPrototypeOf(registry).refresh as typeof registry.refresh;
		const offline = vi
			.spyOn(registry, "refresh")
			.mockImplementation((_mode, ...rest) => reload.call(registry, "offline", ...rest));
		restores.push(() => offline.mockRestore());
		const local = { baseUrl: "http://127.0.0.1:8001/v1" };
		// Nothing listens there in this fixture: a keyless address that lists nothing is unreachable.
		expect(
			await h.call<DesktopProviderSetupResult>("provider.endpoint.set", { provider: "vllm", values: local }),
		).toMatchObject({ catalogRefreshed: false, catalogStatus: "unreachable" });
		expect(await h.call<DesktopProviderEndpoint>("provider.endpoint.get", { provider: "vllm" })).toMatchObject({
			values: local,
			keyless: true,
		});
		// The SDK requests nothing from the remote address until a key resolves for it and calls
		// that unreachable; the app is told a key is what's missing.
		const remote = { baseUrl: "https://vllm.example.invalid/v1" };
		expect(
			await h.call<DesktopProviderSetupResult>("provider.endpoint.set", { provider: "vllm", values: remote }),
		).toMatchObject({ provider: "vllm", catalogRefreshed: false, catalogStatus: "key_required" });
		const saved = await h.call<DesktopProviderEndpoint>("provider.endpoint.get", { provider: "vllm" });
		expect(saved).toMatchObject({ values: remote, source: { baseUrl: "models.yml" } });
		expect(saved.keyless).toBeFalsy();
		const remoteKey = "sk-vllm-remote-key-0123456789";
		await h.call<DesktopCredentialSaveResult>("auth.setKey", { provider: "vllm", key: remoteKey });
		expect(auth.get("vllm")).toEqual({ type: "api_key", key: remoteKey, origin: "https://vllm.example.invalid" });
		const vllm = async () =>
			(await h.call<DesktopAuthProvider[]>("auth.providers")).find(provider => provider.id === "vllm");
		expect(await vllm()).toMatchObject({ stored: true, configured: true });
		// With a key in effect there, a list that still can't be read keeps the SDK's reason.
		expect(
			await h.call<DesktopProviderSetupResult>("provider.endpoint.set", { provider: "vllm", values: remote }),
		).toMatchObject({ provider: "vllm", catalogRefreshed: false, catalogStatus: "unreachable" });
		// A confirmed move leaves that key bound to the old address: still stored, not in effect at
		// the new one, which needs a key again.
		expect(
			await h.call<DesktopProviderSetupResult>("provider.endpoint.set", {
				provider: "vllm",
				values: { baseUrl: "https://vllm-moved.example.invalid/v1" },
				keepStoredKey: true,
			}),
		).toMatchObject({ provider: "vllm", catalogRefreshed: false, catalogStatus: "key_required" });
		expect(await vllm()).toMatchObject({ stored: true, configured: false });
		// Settings that name a key nobody has cannot be saved keyless either: refused with its code.
		const modelsPath = registry.getModelsConfigPath();
		if (!modelsPath) throw new Error("Expected a models.yml path");
		delete process.env.GJC_DESKTOP_TEST_ABSENT_KEY;
		await Bun.write(
			modelsPath,
			"providers:\n  sglang:\n    baseUrl: http://127.0.0.1:30000/v1\n    apiKeyEnv: GJC_DESKTOP_TEST_ABSENT_KEY\n",
		);
		expect(
			await respondTo(h, "provider.endpoint.set", {
				provider: "sglang",
				values: { baseUrl: "https://sglang.example.invalid/v1" },
			}),
		).toMatchObject({
			ok: false,
			errorCode: "credential_required",
			error: "This provider's settings name a key that isn't available. Save the key, or remove it from the provider's settings.",
		});
		// An address saved with a query outside the app is left for models.yml.
		await Bun.write(modelsPath, "providers:\n  lm-studio:\n    baseUrl: http://127.0.0.1:1234/v1?tenant=a\n");
		expect(
			await respondTo(h, "provider.endpoint.set", {
				provider: "lm-studio",
				values: { baseUrl: "http://127.0.0.1:1235/v1" },
			}),
		).toMatchObject({ ok: false, errorCode: "unsupported_endpoint" });
		const frames = JSON.stringify(h.frames);
		expect(frames).not.toContain("sk-litellm-stored-key");
		expect(frames).not.toContain(remoteKey);
	});

	test("an add that would move a stored key is refused until it is confirmed, then succeeds", async () => {
		const h = await launch();
		// The registry must read the new models.yml entry to list the provider; offline keeps it local.
		const registry = h.owner.session.modelRegistry;
		const reload = Object.getPrototypeOf(registry).refresh as typeof registry.refresh;
		const offline = vi
			.spyOn(registry, "refresh")
			.mockImplementation((_mode, ...rest) => reload.call(registry, "offline", ...rest));
		restores.push(() => offline.mockRestore());
		const first = "sk-private-first-origin-0123456789";
		const second = "sk-private-second-origin-0123456789";
		const input = {
			id: "design-gateway",
			compatibility: "openai",
			apiKey: first,
			models: ["design-model"],
		};
		await h.call<DesktopProviderSetupResult>("provider.custom.add", {
			...input,
			baseUrl: "https://gateway.example.invalid/v1",
		});
		const moved = { ...input, apiKey: second, baseUrl: "https://other-gateway.example.invalid/v1", replace: true };
		expect(await respondTo(h, "provider.custom.add", moved)).toMatchObject({
			ok: false,
			errorCode: "credential_rebind_required",
		});
		// Nothing was written: the provider still uses the first key at the first address.
		expect(h.owner.session.modelRegistry.authStorage.get("design-gateway")).toEqual({
			type: "api_key",
			key: first,
			origin: "https://gateway.example.invalid",
		});
		// The way out the app offers: the same add, confirmed.
		expect(
			await h.call<DesktopProviderSetupResult>("provider.custom.add", { ...moved, keepStoredKey: true }),
		).toMatchObject({
			provider: "design-gateway",
			credential: "stored",
		});
		expect(h.owner.session.modelRegistry.authStorage.get("design-gateway")).toEqual({
			type: "api_key",
			key: second,
			origin: "https://other-gateway.example.invalid",
		});
		const frames = JSON.stringify(h.frames);
		expect(frames).not.toContain(first);
		expect(frames).not.toContain(second);
	});

	test("a preset add that would move a stored key to another address passes keepStoredKey through", async () => {
		delete process.env.LITELLM_BASE_URL;
		const h = await launch();
		const registry = h.owner.session.modelRegistry;
		const stored = "sk-private-litellm-stored-0123456789";
		await registry.authStorage.set("litellm", { type: "api_key", key: stored });
		const reload = Object.getPrototypeOf(registry).refresh as typeof registry.refresh;
		const offline = vi
			.spyOn(registry, "refresh")
			.mockImplementation((_mode, ...rest) => reload.call(registry, "offline", ...rest));
		restores.push(() => offline.mockRestore());
		const input = {
			presetId: "litellm",
			apiKey: "sk-private-litellm-pasted-0123456789",
			baseUrl: "https://litellm.example.invalid/v1",
		};
		const litellm = async () =>
			(await h.call<DesktopProviderPreset[]>("provider.presets.list")).find(preset => preset.id === "litellm");
		expect(await litellm()).toMatchObject({ requiresBaseUrl: true, configured: false, configuredBaseUrl: null });
		expect(await respondTo(h, "provider.preset.add", input)).toMatchObject({
			ok: false,
			errorCode: "credential_rebind_required",
		});
		expect(registry.authStorage.get("litellm")).toEqual({ type: "api_key", key: stored });
		expect(
			await h.call<DesktopProviderSetupResult>("provider.preset.add", { ...input, keepStoredKey: true }),
		).toMatchObject({ provider: "litellm", credential: "stored" });
		expect(registry.authStorage.get("litellm")).toEqual({
			type: "api_key",
			key: input.apiKey,
			origin: "https://litellm.example.invalid",
		});
		expect(await h.call<DesktopProviderEndpoint>("provider.endpoint.get", { provider: "litellm" })).toMatchObject({
			values: { baseUrl: "https://litellm.example.invalid/v1" },
			source: { baseUrl: "models.yml" },
		});
		// The saved address comes back with the preset, so replacing it starts from that address.
		expect(await litellm()).toMatchObject({ configured: true, configuredBaseUrl: input.baseUrl });
		const frames = JSON.stringify(h.frames);
		expect(frames).not.toContain("sk-private-litellm-pasted");
		expect(frames).not.toContain(stored);
	});

	test("a confirmed preset move keeps the legacy key at the old address and reports it unavailable", async () => {
		delete process.env.LITELLM_BASE_URL;
		delete process.env.LITELLM_API_KEY;
		const h = await launch();
		const auth = h.owner.session.modelRegistry.authStorage;
		const key = "sk-private-legacy-litellm-0123456789";
		await auth.set("litellm", { type: "api_key", key });
		const input = { presetId: "litellm", baseUrl: "https://new-gateway.example.invalid/v1" };
		expect(await respondTo(h, "provider.preset.add", input)).toMatchObject({
			ok: false,
			errorCode: "credential_rebind_required",
		});
		const added = await h.call<DesktopProviderSetupResult>("provider.preset.add", { ...input, keepStoredKey: true });
		expect(added).toMatchObject({ provider: "litellm", credential: "unavailable" });
		expect(auth.get("litellm")).toEqual({ type: "api_key", key, origin: "http://localhost:4000" });
		expect(await auth.peekApiKey("litellm", { baseUrl: input.baseUrl })).toBeUndefined();
		expect(JSON.stringify(h.frames)).not.toContain(key);
	});

	test("a preset with a saved key is added again without one, and keeps that key", async () => {
		const h = await launch();
		const auth = h.owner.session.modelRegistry.authStorage;
		const preset = (await h.call<DesktopProviderPreset[]>("provider.presets.list")).find(
			item => !item.requiresBaseUrl,
		);
		if (!preset) throw new Error("Expected a ready-made provider with a fixed address");
		expect(preset).toMatchObject({ keyStored: false });
		const key = "sk-private-preset-key-0123456789";
		await auth.set(preset.provider, { type: "api_key", key });
		const listed = (await h.call<DesktopProviderPreset[]>("provider.presets.list")).find(
			item => item.id === preset.id,
		);
		expect(listed).toMatchObject({ keyStored: true, needsKey: false });
		const added = await h.call<DesktopProviderSetupResult>("provider.preset.add", {
			presetId: preset.id,
			...(listed?.configured ? { replace: true } : {}),
		});
		expect(added).toMatchObject({ provider: preset.provider, credential: "stored" });
		expect(auth.get(preset.provider)).toEqual({ type: "api_key", key });
		expect(JSON.stringify(h.frames)).not.toContain(key);
	});

	test("a custom provider keeps the API format chosen for it", async () => {
		const h = await launch();
		await h.call<DesktopProviderSetupResult>("provider.custom.add", {
			id: "design-completions",
			compatibility: "openai",
			api: "openai-completions",
			baseUrl: "https://completions.example.invalid/v1",
			apiKey: "sk-private-completions-key-0123456789",
			models: ["design-model"],
		});
		const modelsPath = h.owner.session.modelRegistry.getModelsConfigPath();
		if (!modelsPath) throw new Error("Expected a models.yml path");
		const written = Bun.YAML.parse(await Bun.file(modelsPath).text()) as {
			providers: Record<string, { api?: string }>;
		};
		expect(written.providers["design-completions"]?.api).toBe("openai-completions");
		// Anthropic-compatible servers speak only Messages.
		expect(
			await respondTo(h, "provider.custom.add", {
				id: "design-anthropic",
				compatibility: "anthropic",
				api: "openai-completions",
				baseUrl: "https://anthropic.example.invalid/v1",
				apiKey: "sk-private-anthropic-key-0123456789",
				models: ["design-model"],
			}),
		).toMatchObject({ ok: false });
	});

	test("a saved provider whose models could not be listed passes the SDK's reason", async () => {
		const h = await launch();
		const registry = h.owner.session.modelRegistry;
		const state = vi
			.spyOn(registry, "getProviderDiscoveryState")
			.mockReturnValue({ provider: "ollama", status: "unavailable", optional: false, stale: false, models: [] });
		restores.push(() => state.mockRestore());
		const saved = await h.call<DesktopProviderSetupResult>("provider.endpoint.set", {
			provider: "ollama",
			values: { baseUrl: "http://127.0.0.1:11500" },
		});
		expect(saved).toMatchObject({ provider: "ollama", catalogRefreshed: false, catalogStatus: "unreachable" });
	});

	test("an explicitly supplied short key is stored and masks matching text, also after a restart", async () => {
		const h = await launch();
		// "Invalid" is a plausible dummy key and also the first word of the Host's input errors.
		await h.call<DesktopProviderSetupResult>("provider.custom.add", {
			id: "design-dummy-key",
			compatibility: "openai",
			baseUrl: "http://127.0.0.1:9/v1",
			apiKey: "Invalid",
			models: ["design-model"],
		});
		expect(h.owner.session.modelRegistry.authStorage.get("design-dummy-key")).toEqual({
			type: "api_key",
			key: "Invalid",
			origin: "http://127.0.0.1:9",
		});
		const unredacted = (response: DesktopFrame) =>
			response.type === "response" && !response.ok ? response.error : "expected a refusal";
		expect(unredacted(await respondTo(h, "auth.accounts.list"))).toBe("[redacted] provider");
		// A restarted Host reads the stored key again at bootstrap and still masks the word.
		await h.host.close();
		hosts.splice(hosts.indexOf(h.host), 1);
		const restarted = await launch(h.dataDir);
		expect(restarted.owner.session.modelRegistry.authStorage.get("design-dummy-key")).toMatchObject({
			key: "Invalid",
		});
		expect(unredacted(await respondTo(restarted, "auth.accounts.list"))).toBe("[redacted] provider");
	});

	test("shutdown joins provider setup before it retires the hidden owner", async () => {
		const h = await launch();
		const realClose = sdk.ProviderSetupControls.prototype.close;
		const held = Promise.withResolvers<void>();
		const close = vi.spyOn(sdk.ProviderSetupControls.prototype, "close").mockImplementation(async function (
			this: sdk.ProviderSetupControls,
		) {
			await held.promise;
			return realClose.call(this);
		});
		restores.push(() => close.mockRestore());
		releases.push(() => held.resolve());
		const dispose = vi.spyOn(h.owner.session, "dispose");
		restores.push(() => dispose.mockRestore());
		let closed = false;
		const closing = h.host.close().then(() => {
			closed = true;
		});
		await observe(
			async () => close.mock.calls.length,
			calls => calls === 1,
		);
		await Bun.sleep(20);
		expect(closed).toBe(false);
		expect(dispose).not.toHaveBeenCalled();
		held.resolve();
		await closing;
		expect(dispose).toHaveBeenCalledTimes(1);
		expect(h.owner.session.isDisposed).toBe(true);
	});

	test("refuses an empty or oversized provider key before it reaches the SDK or the redactor", async () => {
		const h = await launch();
		const custom = {
			id: "design-bounded-key",
			compatibility: "openai",
			baseUrl: "https://bounded.example.invalid/v1",
			models: ["design-model"],
		};
		for (const apiKey of ["", "   ", "k".repeat(16_385), "k".repeat(70_000)]) {
			const refused = await respondTo(h, "provider.custom.add", { ...custom, apiKey });
			expect(refused).toMatchObject({ ok: false, error: "Invalid apiKey" });
		}
		expect(h.owner.session.modelRegistry.authStorage.get("design-bounded-key")).toBeUndefined();
		// Text still passes through unmasked: nothing empty was registered as a secret.
		expect(await respondTo(h, "auth.accounts.list")).toMatchObject({ ok: false, error: "Invalid provider" });
		// A key at the bound is accepted and masked.
		const longest = `sk-${"k".repeat(16_381)}`;
		await h.call<DesktopProviderSetupResult>("provider.custom.add", { ...custom, apiKey: longest });
		expect(JSON.stringify(h.frames)).not.toContain(longest);
	});

	test("saves an Azure resource and says when the environment still overrides it", async () => {
		delete process.env.AZURE_OPENAI_BASE_URL;
		delete process.env.AZURE_OPENAI_RESOURCE_NAME;
		const h = await launch();
		// Before the resource is saved there is no address to bind a key to: refused with its code.
		const early = "sk-azure-early-key-0123456789";
		expect(await respondTo(h, "auth.setKey", { provider: "azure-openai", key: early })).toMatchObject({
			ok: false,
			errorCode: "credential_origin_required",
		});
		expect(h.owner.session.modelRegistry.authStorage.get("azure-openai")).toBeUndefined();
		expect(JSON.stringify(h.frames)).not.toContain(early);
		const saved = await h.call<DesktopProviderSetupResult>("provider.endpoint.set", {
			provider: "azure-openai",
			values: { resourceName: "design-example" },
		});
		expect(saved).toMatchObject({ provider: "azure-openai" });
		expect(saved.shadowedBy).toBeUndefined();
		expect(
			await h.call<DesktopProviderEndpoint>("provider.endpoint.get", { provider: "azure-openai" }),
		).toMatchObject({
			values: { resourceName: "design-example" },
			source: { resourceName: "models.yml" },
		});
		process.env.AZURE_OPENAI_RESOURCE_NAME = "design-environment";
		const shadowed = await h.call<DesktopProviderSetupResult>("provider.endpoint.set", {
			provider: "azure-openai",
			values: { resourceName: "design-example" },
		});
		expect(shadowed.shadowedBy).toBe("env");
	});

	test("reads and saves a local server's address in the shared models.yml", async () => {
		const h = await launch();
		const before = await h.call<DesktopProviderEndpoint>("provider.endpoint.get", { provider: "ollama" });
		expect(before.fields?.map(field => field.id)).toEqual(["baseUrl"]);
		const saved = await h.call<DesktopProviderSetupResult>("provider.endpoint.set", {
			provider: "ollama",
			values: { baseUrl: "http://127.0.0.1:11500" },
		});
		expect(saved.provider).toBe("ollama");
		expect(saved.shadowedBy).toBeUndefined();
		const after = await h.call<DesktopProviderEndpoint>("provider.endpoint.get", { provider: "ollama" });
		expect(after).toMatchObject({ values: { baseUrl: "http://127.0.0.1:11500" }, source: { baseUrl: "models.yml" } });
		// An address on another machine over http is refused with the SDK's own sentence, no code.
		const refused = await respondTo(h, "provider.endpoint.set", {
			provider: "ollama",
			values: { baseUrl: "http://192.0.2.10:11434" },
		});
		expect(refused).toMatchObject({ ok: false });
		expect(refused.ok === false && refused.errorCode).toBeFalsy();
	});

	test("lists presets and adds a custom provider without echoing its key", async () => {
		const h = await launch();
		const presets = await h.call<DesktopProviderPreset[]>("provider.presets.list");
		expect(presets.length).toBeGreaterThan(0);
		expect(presets.every(preset => preset.id && preset.name && typeof preset.requiresBaseUrl === "boolean")).toBe(
			true,
		);
		const key = "sk-private-custom-key-0123456789";
		const added = await h.call<DesktopProviderSetupResult>("provider.custom.add", {
			id: "design-gateway",
			compatibility: "openai",
			baseUrl: "https://gateway.example.invalid/v1",
			apiKey: key,
			models: ["design-model"],
		});
		expect(added).toMatchObject({ provider: "design-gateway", credential: "stored" });
		const again = await respondTo(h, "provider.custom.add", {
			id: "design-gateway",
			compatibility: "openai",
			baseUrl: "https://gateway.example.invalid/v1",
			apiKey: key,
			models: ["design-model"],
		});
		expect(again).toMatchObject({ ok: false, errorCode: "already_exists" });
		expect(JSON.stringify(h.frames)).not.toContain(key);
	});

	test("provider changes wait for an active sign-in, and import passes the SDK's candidates and outcomes", async () => {
		minimaxValidation();
		const h = await launch();
		await h.call<DesktopAuthState>("auth.login", { provider: "minimax-code" });
		await observe(h.state, state => state.status === "waiting");
		expect(
			await respondTo(h, "provider.endpoint.set", { provider: "ollama", values: { baseUrl: "http://127.0.0.1:1" } }),
		).toMatchObject({ ok: false, errorCode: "busy" });
		const flow = await h.state();
		await h.call("auth.cancel", { flowId: flow.id });
		await observe(h.state, state => state.status === "cancelled");
		// Discovery may read the machine's keychain, so the SDK's answer is stood in for here.
		flowOverride = operation =>
			operation === "auth.import.discover"
				? [
						{
							id: "candidate-1",
							provider: "anthropic",
							origin: "claude-code-file",
							label: "Claude (Anthropic) · person@example.invalid",
							kind: "oauth",
							expired: true,
						},
					]
				: operation === "auth.import.apply"
					? {
							results: [
								{ id: "candidate-1", provider: "anthropic", outcome: "skipped-existing" },
								{ id: "candidate-2", provider: "openai-codex", outcome: "unsupported" },
							],
							catalogRefreshed: true,
						}
					: undefined;
		expect(await h.call<DesktopImportCandidate[]>("auth.import.discover")).toEqual([
			{
				id: "candidate-1",
				provider: "anthropic",
				origin: "claude-code-file",
				label: "Claude (Anthropic) · person@example.invalid",
				kind: "oauth",
				expired: true,
			},
		]);
		const applied = await h.call<DesktopImportResult>("auth.import.apply", { ids: ["candidate-1", "candidate-2"] });
		expect(applied.results).toEqual([
			{ id: "candidate-1", provider: "anthropic", outcome: "skipped-existing" },
			{ id: "candidate-2", provider: "openai-codex", outcome: "unsupported" },
		]);
		expect((await respondTo(h, "auth.import.apply", { ids: [] })).ok).toBe(false);
	});

	test("routes exact flow/prompt identities to native login and waits for catalog settlement before completion", async () => {
		minimaxValidation();
		const h = await launch();
		const refresh = Promise.withResolvers<void>();
		releases.push(() => refresh.resolve());
		const refreshSpy = vi.spyOn(h.owner.session.modelRegistry, "refresh").mockImplementation(() => refresh.promise);
		const providerSpy = vi
			.spyOn(h.owner.session.modelRegistry, "refreshProvider")
			.mockImplementation(() => refresh.promise);
		restores.push(
			() => refreshSpy.mockRestore(),
			() => providerSpy.mockRestore(),
		);
		const admitted = await h.call<DesktopAuthState>("auth.login", { provider: "minimax-code" });
		const waiting = await observe(h.state, state => state.status === "waiting");
		expect(waiting.id).toBe(admitted.id);
		expect(waiting.url).toBe("https://platform.minimax.io/subscribe/coding-plan");
		const prompt = promptId(waiting);
		await expect(h.call("auth.login", { provider: "kilo" })).rejects.toThrow();
		for (const params of [
			{ flowId: crypto.randomUUID(), promptId: prompt, value: "sk-wrong-flow" },
			{ flowId: admitted.id, promptId: crypto.randomUUID(), value: "sk-wrong-prompt" },
			{ flowId: admitted.id, promptId: prompt, value: "" },
		]) {
			await expect(h.call("auth.answer", params)).rejects.toThrow();
		}
		const key = "sk-native-minimax-private-answer";
		const answered = await h.call<DesktopAuthState>("auth.answer", {
			flowId: admitted.id,
			promptId: prompt,
			value: key,
		});
		expect(answered).toMatchObject({ id: admitted.id, provider: "minimax-code", status: "authorizing" });
		expect(answered.prompt).toBeUndefined();
		expect(answered.url).toBeUndefined();
		await expect(h.call("auth.answer", { flowId: admitted.id, promptId: prompt, value: key })).rejects.toThrow();
		await observe(
			async () => h.owner.session.modelRegistry.authStorage.get("minimax-code"),
			value => value?.type === "api_key",
		);
		expect((await h.state()).status).toBe("authorizing");
		expect(h.frames.some(frame => frame.type === "auth" && ["complete", "error"].includes(frame.auth.status))).toBe(
			false,
		);
		refresh.resolve();
		const complete = await observe(h.state, state => state.status === "complete");
		expect(authorizationCalls).toContainEqual({ operation: "auth.start", input: { provider: "minimax-code" } });
		expect(authorizationCalls).toContainEqual({ operation: "auth.read", input: { flowId: admitted.id } });
		expect(authorizationCalls).toContainEqual({
			operation: "auth.answer",
			input: { flowId: admitted.id, promptId: prompt, value: key },
		});
		expect(complete).toEqual({ id: admitted.id, provider: "minimax-code", status: "complete" });
		expect(h.owner.session.modelRegistry.authStorage.get("minimax-code")).toEqual({
			type: "api_key",
			key,
			origin: "https://api.minimax.io",
		});
		await expect(h.call("auth.cancel", { flowId: admitted.id })).rejects.toThrow();
		const replacementFrameIndex = h.frames.length;
		const next = await h.call<DesktopAuthState>("auth.login", { provider: "minimax-code" });
		expect(next.id).not.toBe(admitted.id);
		// Wait for an unsolicited update: a retained timer must not read/publish the retired flow.
		await observe(
			async () =>
				h.frames
					.slice(replacementFrameIndex)
					.flatMap(frame => (frame.type === "auth" ? [frame.auth] : []))
					.find(state => state.id === next.id && state.status === "waiting"),
			state => state !== undefined,
		);
		expect(
			h.frames
				.slice(replacementFrameIndex)
				.flatMap(frame => (frame.type === "auth" ? [frame.auth.id] : []))
				.every(id => id === next.id),
		).toBe(true);
		await expect(h.call("auth.cancel", { flowId: admitted.id })).rejects.toThrow();
		expect((await h.state()).id).toBe(next.id);
		await h.call("auth.cancel", { flowId: next.id });
		for (const secret of [key, "sk-wrong-flow", "sk-wrong-prompt"])
			expect(JSON.stringify(h.frames)).not.toContain(secret);
	});

	test("reports saved credentials separately from a failed SDK catalog refresh", async () => {
		minimaxValidation();
		const h = await launch();
		const key = "sk-saved-with-refresh-failure";
		const refresh = vi
			.spyOn(h.owner.session.modelRegistry, "refresh")
			.mockRejectedValue(new Error(`private-owner ${key}`));
		const refreshProvider = vi
			.spyOn(h.owner.session.modelRegistry, "refreshProvider")
			.mockRejectedValue(new Error(`private-owner ${key}`));
		restores.push(
			() => refresh.mockRestore(),
			() => refreshProvider.mockRestore(),
		);
		const flow = await h.call<DesktopAuthState>("auth.login", { provider: "minimax-code" });
		const waiting = await observe(h.state, state => state.status === "waiting");
		await h.call("auth.answer", { flowId: flow.id, promptId: promptId(waiting), value: key });
		const failed = await observe(h.state, state => state.status === "error");
		expect(failed).toMatchObject({
			id: flow.id,
			error: "Credentials were saved, but model catalog refresh failed",
			catalogRefreshed: false,
		});
		expect(h.frames).toContainEqual({ type: "auth", auth: failed });
		expect(failed.url).toBeUndefined();
		expect(failed.prompt).toBeUndefined();
		expect(h.owner.session.modelRegistry.authStorage.get("minimax-code")).toEqual({
			type: "api_key",
			key,
			origin: "https://api.minimax.io",
		});
		expect(JSON.stringify(h.frames)).not.toContain(key);
		expect(JSON.stringify(h.frames)).not.toContain("private-owner");
	});

	test("stores API keys through the SDK and returns refresh outcome without serializing credentials", async () => {
		const h = await launch();
		const key = "sk-direct-sdk-storage-private";
		const saved = await h.call<DesktopCredentialSaveResult>("auth.setKey", { provider: "minimax-code", key });
		expect(saved).toEqual({ provider: "minimax-code", saved: true, catalogRefreshed: true });
		expect(authorizationCalls).toContainEqual({
			operation: "auth.apiKey.store",
			input: { provider: "minimax-code", key },
		});
		expect(h.owner.session.modelRegistry.authStorage.get("minimax-code")).toEqual({
			type: "api_key",
			key,
			origin: "https://api.minimax.io",
		});
		const providers = await h.call<DesktopAuthProvider[]>("auth.providers");
		expect(providers.find(provider => provider.id === "minimax-code")).toMatchObject({
			configured: true,
			stored: true,
			credentialKinds: ["api_key"],
		});
		expect(JSON.stringify(providers)).not.toContain(key);
		const refresh = vi
			.spyOn(h.owner.session.modelRegistry, "refresh")
			.mockRejectedValue(new Error("private-catalog-detail"));
		restores.push(() => refresh.mockRestore());
		const replacement = "sk-replacement-survives-refresh-failure";
		expect(
			await h.call<{ provider: string; saved: boolean; catalogRefreshed: boolean }>("auth.setKey", {
				provider: "minimax-code",
				key: replacement,
			}),
		).toEqual({
			provider: "minimax-code",
			saved: true,
			catalogRefreshed: false,
		});
		expect(h.owner.session.modelRegistry.authStorage.get("minimax-code")).toEqual({
			type: "api_key",
			key: replacement,
			origin: "https://api.minimax.io",
		});
		await expect(h.call("auth.setKey", { provider: "unknown-provider", key })).rejects.toThrow();
		for (const secret of [key, replacement, "private-catalog-detail"])
			expect(JSON.stringify(h.frames)).not.toContain(secret);
	});

	test("a failed or cancelled re-sign-in over stored credentials never reads as a saved credential", async () => {
		respond = (url, init) => {
			if (url !== "https://api.minimax.io/v1/chat/completions") throw new Error("Unexpected validation endpoint");
			expect(init?.method).toBe("POST");
			return new Response("{}", { status: 401 });
		};
		const h = await launch();
		const key = "sk-existing-before-the-flow";
		await h.call<DesktopCredentialSaveResult>("auth.setKey", { provider: "minimax-code", key });
		const cancelledFlow = await h.call<DesktopAuthState>("auth.login", { provider: "minimax-code" });
		await observe(h.state, state => state.status === "waiting");
		// The SDK flow reports stored:true here because the earlier key still exists.
		expect(await h.call<DesktopAuthState>("auth.cancel", { flowId: cancelledFlow.id })).toEqual({
			id: cancelledFlow.id,
			provider: "minimax-code",
			status: "cancelled",
		});
		// The cancelled provider task settles asynchronously; a start before then is refused as busy.
		const failedFlow = await observe(
			() => h.call<DesktopAuthState>("auth.login", { provider: "minimax-code" }).catch(() => undefined),
			state => state !== undefined,
		);
		if (!failedFlow) throw new Error("Expected a second sign-in flow");
		const waiting = await observe(h.state, state => state.id === failedFlow.id && state.status === "waiting");
		await h.call("auth.answer", { flowId: failedFlow.id, promptId: promptId(waiting), value: "sk-rejected-answer" });
		const failed = await observe(h.state, state => state.status === "error");
		// The failure crosses as the SDK's code and its fixed text, never the provider's words.
		expect(failed).toEqual({
			id: failedFlow.id,
			provider: "minimax-code",
			status: "error",
			error: "The provider rejected the API key",
			errorCode: "invalid_key",
		});
		expect(h.owner.session.modelRegistry.authStorage.get("minimax-code")).toEqual({
			type: "api_key",
			key,
			origin: "https://api.minimax.io",
		});
		for (const frame of h.frames)
			if (frame.type === "auth") {
				expect(frame.auth).not.toHaveProperty("stored");
				expect(frame.auth).not.toHaveProperty("catalogRefreshed");
			}
		for (const secret of [key, "sk-rejected-answer"]) expect(JSON.stringify(h.frames)).not.toContain(secret);
	});

	for (const unsafeUrl of [
		"http://example.invalid/authorize",
		"https://user:password@example.invalid/authorize",
		"file:///tmp/private-authorization",
		"https://example.invalid/%0aauthorize",
		"https://example.invalid/authorize?access_token=private-token",
	]) {
		test(`does not expose unsafe native provider URL ${unsafeUrl}`, async () => {
			respond = url => {
				if (url !== deviceEndpoint) throw new Error("Unsafe URL must not reach provider polling");
				return json({ code: "ABCD-EFGH", verificationUrl: unsafeUrl, expiresIn: 60 });
			};
			const h = await launch();
			const flow = await h.call<DesktopAuthState>("auth.login", { provider: "kilo" });
			const failed = await observe(h.state, state => state.status === "error");
			expect(failed).toMatchObject({ id: flow.id, error: "Provider supplied an unsafe authorization URL" });
			expect(failed.url).toBeUndefined();
			expect(h.owner.session.modelRegistry.authStorage.get("kilo")).toBeUndefined();
			expect(JSON.stringify(h.frames)).not.toContain(unsafeUrl);
			expect(JSON.stringify(h.frames)).not.toContain("private-token");
		});
	}

	test("concurrent starts preserve the first admitted flow and its unsolicited polling", async () => {
		const h = await launch();
		const [first, second] = await Promise.allSettled([
			h.call<DesktopAuthState>("auth.login", { provider: "minimax-code" }),
			h.call<DesktopAuthState>("auth.login", { provider: "minimax-code" }),
		]);
		if (first.status !== "fulfilled") throw first.reason;
		expect(second.status).toBe("rejected");
		const flow = first.value;
		await observe(
			async () =>
				h.frames.filter(
					frame => frame.type === "auth" && frame.auth.id === flow.id && frame.auth.status === "waiting",
				).length,
			value => value > 0,
		);
		expect((await h.state()).id).toBe(flow.id);
		expect(authorizationCalls.filter(call => call.operation === "auth.start")).toHaveLength(1);
		await h.call("auth.cancel", { flowId: flow.id });
	});

	// No shipped sign-in asks for a risk confirmation today, but the SDK still hands every login
	// `onConfirmWarning`. A stand-in login asks for one before it opens its consent page.
	const riskNotice = "Risk notice: this sign-in is unofficial and may stop working.";
	const consentUrl = `https://chat.z.ai/api/oauth/authorize?${new URLSearchParams({
		client_id: "fixture-client",
		response_type: "code",
		state: "0".repeat(64),
	}).toString()}`;

	function holdWarnedLogin() {
		let pages = 0;
		const login = vi.spyOn(glmZcode, "loginGlmZcode").mockImplementation(async (controller: OAuthController) => {
			const confirmed = await controller.onConfirmWarning?.({ provider: "glm-zcode", message: riskNotice });
			if (!confirmed) throw new Error("OAuth authorization was declined by user");
			pages += 1;
			controller.onAuth?.({ url: consentUrl });
			const stopped = Promise.withResolvers<OAuthCredentials>();
			controller.signal?.addEventListener("abort", () => stopped.reject(new Error("aborted")), { once: true });
			return stopped.promise;
		});
		restores.push(() => login.mockRestore());
		return () => pages;
	}

	test("shows a provider risk warning before sign-in and declines it without opening the provider page", async () => {
		const pages = holdWarnedLogin();
		const h = await launch();
		const flow = await h.call<DesktopAuthState>("auth.login", { provider: "glm-zcode" });
		const waiting = await observe(h.state, state => state.status === "waiting");
		expect(waiting.warning?.message).toBe(riskNotice);
		expect(waiting.prompt).toBeUndefined();
		expect(waiting.url).toBeUndefined();
		const warningId = waiting.warning?.id;
		if (!warningId) throw new Error("Expected a warning confirmation identity");
		expect(h.frames).toContainEqual({ type: "auth", auth: waiting });
		await expect(
			h.call("auth.answer", { flowId: flow.id, promptId: crypto.randomUUID(), value: "confirm" }),
		).rejects.toThrow();
		expect((await h.state()).warning?.id).toBe(warningId);
		const cancelled = await h.call<DesktopAuthState>("auth.cancel", { flowId: flow.id });
		expect(cancelled).toEqual({ id: flow.id, provider: "glm-zcode", status: "cancelled" });
		expect(pages()).toBe(0);
		expect(h.owner.session.modelRegistry.authStorage.get("glm-zcode")).toBeUndefined();
	});

	test("continues to the provider sign-in page once the risk warning is confirmed", async () => {
		const pages = holdWarnedLogin();
		const h = await launch();
		const flow = await h.call<DesktopAuthState>("auth.login", { provider: "glm-zcode" });
		const waiting = await observe(h.state, state => state.status === "waiting");
		const warningId = waiting.warning?.id;
		if (!warningId) throw new Error("Expected a warning confirmation identity");
		expect(pages()).toBe(0);
		const answered = await h.call<DesktopAuthState>("auth.answer", {
			flowId: flow.id,
			promptId: warningId,
			value: "confirm",
		});
		expect(authorizationCalls).toContainEqual({
			operation: "auth.answer",
			input: { flowId: flow.id, promptId: warningId, value: "confirm" },
		});
		// A confirmed warning must not be offered again.
		expect(answered.warning).toBeUndefined();
		const authorizing = await observe(h.state, state => state.url !== undefined || state.status === "error");
		expect(authorizing).toEqual({
			id: flow.id,
			provider: "glm-zcode",
			status: "authorizing",
			url: new URL(consentUrl).href,
		});
		expect(pages()).toBe(1);
		await expect(h.call("auth.answer", { flowId: flow.id, promptId: warningId, value: "confirm" })).rejects.toThrow();
		expect((await h.call<DesktopAuthState>("auth.cancel", { flowId: flow.id })).status).toBe("cancelled");
	});

	test("projects a provider warning redacted, and only while the flow waits on it without a prompt", async () => {
		const h = await launch();
		const key = "sk-secret-echoed-by-a-provider-warning";
		await h.call<DesktopCredentialSaveResult>("auth.setKey", { provider: "minimax-code", key });
		const flowId = crypto.randomUUID();
		const warning = { id: crypto.randomUUID(), message: `Risk notice: ${key} may be shared` };
		let state: sdk.AuthorizationFlowState = {
			id: flowId,
			provider: "glm-zcode",
			status: "waiting",
			stored: false,
			warning,
		};
		flowOverride = operation =>
			operation === "auth.status"
				? {
						provider: state.provider,
						displayName: "GLM ZCode (unofficial)",
						category: "subscription",
						methods: { signIn: { kind: "browser" } },
						canEnroll: true,
						canStoreApiKey: true,
						stored: false,
						configured: false,
						credentialKinds: [],
						flow: { flowId, status: state.status, providerSettled: true },
					}
				: ["auth.start", "auth.read", "auth.cancel"].includes(operation)
					? state
					: undefined;
		const waiting = await h.call<DesktopAuthState>("auth.login", { provider: "glm-zcode" });
		expect(waiting.warning?.id).toBe(warning.id);
		expect(waiting.warning?.message).toStartWith("Risk notice: ");
		expect(waiting.warning?.message).not.toContain(key);
		state = {
			...state,
			prompt: { id: crypto.randomUUID(), message: "Enter the code", allowEmpty: false, kind: "code" },
		};
		expect((await h.state()).warning).toBeUndefined();
		state = { id: flowId, provider: "glm-zcode", status: "authorizing", stored: false, warning };
		expect(await h.state()).toEqual({ id: flowId, provider: "glm-zcode", status: "authorizing" });
		state = { id: flowId, provider: "glm-zcode", status: "cancelled", stored: false, warning };
		expect(await h.call<DesktopAuthState>("auth.cancel", { flowId })).toEqual({
			id: flowId,
			provider: "glm-zcode",
			status: "cancelled",
		});
		expect(JSON.stringify(h.frames)).not.toContain(key);
	});

	test("cancels a native prompt without accepting stale answers or duplicate cancellation", async () => {
		const h = await launch();
		const flow = await h.call<DesktopAuthState>("auth.login", { provider: "minimax-code" });
		const waiting = await observe(h.state, state => state.status === "waiting");
		const cancelled = await h.call<DesktopAuthState>("auth.cancel", { flowId: flow.id });
		expect(cancelled).toEqual({ id: flow.id, provider: "minimax-code", status: "cancelled" });
		expect(authorizationCalls).toContainEqual({ operation: "auth.cancel", input: { flowId: flow.id } });
		await expect(
			h.call("auth.answer", { flowId: flow.id, promptId: promptId(waiting), value: "private-stale-answer" }),
		).rejects.toThrow();
		await expect(h.call("auth.cancel", { flowId: flow.id })).rejects.toThrow();
		expect(h.owner.session.modelRegistry.authStorage.get("minimax-code")).toBeUndefined();
		expect(JSON.stringify(h.frames)).not.toContain("private-stale-answer");
	});

	test("does not mistake cancellation for provider settlement and joins late storage before owner shutdown", async () => {
		let providerPolled = false;
		const approval = Promise.withResolvers<Response>();
		const token = "private-late-provider-access-token";
		releases.push(() => approval.resolve(json({ status: "approved", token })));
		respond = url => {
			if (url === deviceEndpoint) {
				return json({ code: "ABCD-EFGH", verificationUrl: "https://example.invalid/device", expiresIn: 60 });
			}
			if (url === `${deviceEndpoint}/ABCD-EFGH`) {
				providerPolled = true;
				return approval.promise;
			}
			throw new Error("Unexpected device endpoint");
		};
		const h = await launch();
		const flow = await h.call<DesktopAuthState>("auth.login", { provider: "kilo" });
		await observe(
			async () => providerPolled,
			value => value,
		);
		const display = await h.state();
		// The provider's own instructions pass through; the code also arrives as its own field.
		expect(display.instructions).toContain("ABCD-EFGH");
		expect(display.verificationCode).toBe("ABCD-EFGH");
		expect(display.url).toBe("https://example.invalid/device");
		await expect(h.call("auth.cancel", { flowId: crypto.randomUUID() })).rejects.toThrow();
		expect((await h.state()).id).toBe(flow.id);
		expect((await h.call<DesktopAuthState>("auth.cancel", { flowId: flow.id })).status).toBe("cancelled");
		const status = await h.controls().execute("auth.status", { provider: "kilo" });
		expect(status).toMatchObject({ flow: { flowId: flow.id, status: "cancelled", providerSettled: false } });
		await expect(h.call("auth.login", { provider: "minimax-code" })).rejects.toThrow();
		await expect(h.call("auth.setKey", { provider: "minimax-code", key: "private-contended-key" })).rejects.toThrow();
		expect((await h.state()).status).toBe("cancelled");
		const originalDispose = h.owner.session.dispose.bind(h.owner.session);
		let storedAtDispose: unknown;
		const dispose = vi.spyOn(h.owner.session, "dispose").mockImplementation(async () => {
			storedAtDispose = h.owner.session.modelRegistry.authStorage.get("kilo");
			await originalDispose();
		});
		restores.push(() => dispose.mockRestore());
		const closing = h.call("shutdown");
		await Bun.sleep(0);
		expect(dispose).not.toHaveBeenCalled();
		approval.resolve(json({ status: "approved", token }));
		await closing;
		expect(dispose).toHaveBeenCalledTimes(1);
		expect(storedAtDispose).toMatchObject({ type: "oauth", access: token });
		expect(h.owner.session.isDisposed).toBe(true);
		expect(h.frames.some(frame => frame.type === "auth" && frame.auth.status === "complete")).toBe(false);
		for (const secret of [token, "private-contended-key"]) expect(JSON.stringify(h.frames)).not.toContain(secret);
	});
});
