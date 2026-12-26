import { afterEach, describe, expect, it, vi } from "bun:test";
import { postmortem } from "@gajae-code/utils";
import { getEmbeddedAvailableModels, registerEmbeddedProcessCleanup, validateEmbeddedConfigPatch } from "../src/sdk";
import type { CreateAgentSessionResult } from "../src/sdk/session";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("getEmbeddedAvailableModels", () => {
	it("filters session-pin-blocked providers while keeping runtime and literal overrides and other sessions", () => {
		type Session = CreateAgentSessionResult["session"];
		const models = [
			{ provider: "anthropic", id: "claude" },
			{ provider: "openai", id: "gpt" },
			{ provider: "google", id: "gemini" },
			{ provider: "mistral", id: "mistral-large" },
		];
		const credentialSessionId = "session-1";
		const owner = {};
		const unavailable = new Map<string, Set<string | undefined>>([
			["anthropic", new Set([credentialSessionId])],
			["openai", new Set([credentialSessionId])],
			["google", new Set(["another-session"])],
			["mistral", new Set([credentialSessionId])],
		]);
		const runtimeApiKeyProviders = new Set(["openai"]);
		const literalApiKeyProviders = new Set(["mistral"]);
		let receivedOwner: object | undefined;
		const session = {
			credentialSessionId,
			modelRegistry: {
				authStorage: {
					hasRuntimeApiKey: (provider: string) => runtimeApiKeyProviders.has(provider),
					hasLiteralConfigApiKey: (provider: string, received?: object) => {
						receivedOwner = received;
						return literalApiKeyProviders.has(provider);
					},
					hasSessionCredentialUnavailable: (provider: string, scopeId?: string) =>
						unavailable.get(provider)?.has(scopeId) ?? false,
				},
				getAuthStorageOwner: () => owner,
			},
			getAvailableModels: () => models,
		} as unknown as Session;

		const result = getEmbeddedAvailableModels(session);

		expect(result.map(model => model.id)).toEqual(["gpt", "gemini", "mistral-large"]);
		expect(result).not.toBe(models);
		expect(models.map(model => model.provider)).toEqual(["anthropic", "openai", "google", "mistral"]);
		expect(receivedOwner).toBe(owner);
	});
});

describe("validateEmbeddedConfigPatch", () => {
	it("accepts a valid patch without mutating it", () => {
		const patch = { "ui.language": "ko" };

		expect(validateEmbeddedConfigPatch(patch)).toEqual([]);
		expect(patch).toEqual({ "ui.language": "ko" });
	});

	it("reports protected, invalid, and unknown paths", () => {
		const patch = {
			"modelProfile.default": "anthropic/claude",
			"session.ownership": {},
			"ui.language": "fr",
			"not.a.setting": true,
		};
		const original = structuredClone(patch);

		expect(validateEmbeddedConfigPatch(patch)).toEqual([
			{
				path: "modelProfile.default",
				detail: "Model-profile defaults must be changed through profile selection, not config.patch.",
			},
			{
				path: "session.ownership",
				detail:
					"Session ownership settings need operator consent: use gjc config set or the config file, not config.patch.",
			},
			{ path: "ui.language", detail: "Expected enum." },
			{ path: "not.a.setting", detail: "Setting is not recognized by this version." },
		]);
		expect(patch).toEqual(original);
	});
});

describe("registerEmbeddedProcessCleanup", () => {
	it("registers with the shared postmortem handler and returns its canceller", () => {
		const registered = new Map<string, (reason: postmortem.Reason) => void | Promise<void>>();
		const register = vi.spyOn(postmortem, "register").mockImplementation((id, callback) => {
			registered.set(id, callback);
			return () => {
				registered.delete(id);
			};
		});
		const cleanup = vi.fn((): void => {});

		const unregister = registerEmbeddedProcessCleanup("sdk:embedded-test", cleanup);

		expect(register).toHaveBeenCalledTimes(1);
		registered.get("sdk:embedded-test")?.(postmortem.Reason.MANUAL);
		expect(cleanup).toHaveBeenCalledTimes(1);

		unregister();
		expect(registered.has("sdk:embedded-test")).toBe(false);
	});

	it("cancels a late registration already queued by the process handler", async () => {
		const cleanup = vi.fn(async () => {});
		const unregisterQueued = vi.fn(() => {});
		vi.spyOn(postmortem, "register").mockImplementation((_id, callback) => {
			queueMicrotask(() => void callback(postmortem.Reason.MANUAL));
			return unregisterQueued;
		});
		const cancel = registerEmbeddedProcessCleanup("sdk:late", cleanup);
		cancel();
		cancel();
		await Promise.resolve();
		expect(unregisterQueued).toHaveBeenCalledTimes(1);
		expect(cleanup).not.toHaveBeenCalled();
	});
});
