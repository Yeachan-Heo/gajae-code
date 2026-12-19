import { describe, expect, spyOn, test, vi } from "bun:test";
import { ThinkingLevel } from "@gajae-code/agent-core";
import { type Model, THINKING_EFFORTS } from "@gajae-code/ai";
import { logger } from "@gajae-code/utils";
import { CliParseError } from "@gajae-code/utils/cli";
import { parseArgs } from "../src/cli/args";
import { ROOT_THINKING_LEVELS } from "../src/cli/root-flags";
import { activateModelProfile } from "../src/config/model-profile-activation";
import { readDurableModelProfileOwnership } from "../src/config/model-profile-ownership";
import type { ModelProfileDefinition } from "../src/config/model-profiles";
import { Settings } from "../src/config/settings";
import {
	applyStartupModelProfiles,
	applyStartupModelProfilesForRoot,
	applyStartupModelProfilesOrExit,
	isStartupModelProfileCredentialRecoveryEligible,
} from "../src/main";
import { parseCliCredentialSelector } from "../src/runtime-credential-selector";
import type { AgentSession, PreparedProfileModelSelection } from "../src/session/agent-session";
import { toReasoningEffort } from "../src/thinking";

const model = (provider: string, id: string): Model =>
	({ provider, id, name: id, api: "openai-responses", contextWindow: 1000, maxTokens: 1000 }) as Model;

function fakeRegistry(
	profiles: ModelProfileDefinition[],
	options: {
		profilesAfterCatalogRefresh?: ModelProfileDefinition[];
		profileCatalogRefreshError?: Error;
		modelsAfterRefresh?: Model[];
		excludeModelsFromProfileActivationUntilRefresh?: boolean;
	} = {},
) {
	let activeProfiles = profiles;
	let activeModels = [model("profile-provider", "default"), model("cli-provider", "explicit")];
	let modelsRefreshed = false;
	const registry = {
		refreshCalls: [] as string[],
		refreshCredentialSessions: [] as Array<string | undefined>,
		profileCatalogRefreshCalls: [] as string[],
		refreshOrder: [] as string[],
		refreshInBackgroundCalls: [] as string[],
		refreshInBackgroundCredentialSessions: [] as Array<string | undefined>,
		getModelProfile: (name: string) => new Map(activeProfiles.map(profile => [profile.name, profile])).get(name),
		getModelProfiles: () => new Map(activeProfiles.map(profile => [profile.name, profile])),
		getAvailableModelProfileNames: () => activeProfiles.map(profile => profile.name).sort(),
		getError: () => undefined,
		getApiKeyForProvider: async () => "key",
		getAll: () => activeModels,
		getAvailable: () =>
			options.excludeModelsFromProfileActivationUntilRefresh && !modelsRefreshed ? [] : activeModels,
		async refresh(strategy = "online-if-uncached", credentialSessionId?: string) {
			registry.refreshCalls.push(strategy);
			registry.refreshCredentialSessions.push(credentialSessionId);
			registry.refreshOrder.push("models");
			modelsRefreshed = true;
			activeModels = options.modelsAfterRefresh ?? activeModels;
		},
		async refreshModelPresetProfilesFromRegistry() {
			registry.profileCatalogRefreshCalls.push("refreshModelPresetProfilesFromRegistry");
			registry.refreshOrder.push("profiles");
			if (options.profileCatalogRefreshError) throw options.profileCatalogRefreshError;
			activeProfiles = options.profilesAfterCatalogRefresh ?? activeProfiles;
		},
		refreshInBackground(strategy = "online-if-uncached", credentialSessionId?: string) {
			registry.refreshInBackgroundCalls.push(strategy);
			registry.refreshInBackgroundCredentialSessions.push(credentialSessionId);
		},
	};
	return registry;
}

function fakeSession(initial: Model | null = model("initial-provider", "initial")) {
	let mutationTail = Promise.resolve();
	let activeModelProfile: string | undefined;
	let activatedModelProfile: string | undefined;
	const session = {
		model: initial ?? undefined,
		thinkingLevel: undefined as ThinkingLevel | undefined,
		unavailableModelProfile: undefined as string | undefined,
		userModelSelectionRevision: 0,
		sessionId: "session-1",
		credentialSessionId: "credential-session-1",
		disposed: false,
		get sessionLifecycle() {
			return Object.freeze({ generation: 0, transitioning: false, disposed: this.disposed });
		},
		committedModelSelections: [] as PreparedProfileModelSelection[],
		modelSelectionCalls: [] as Array<{
			kind: "profile" | "temporary";
			model: Model;
			thinkingLevel?: ThinkingLevel;
		}>,
		async prepareModelSelectionForProfileActivation(
			next: Model,
			thinkingLevel?: ThinkingLevel,
			signal?: AbortSignal,
		): Promise<PreparedProfileModelSelection> {
			signal?.throwIfAborted();
			return {
				sessionId: session.sessionId,
				model: next,
				thinkingLevel,
				committedThinkingLevel: thinkingLevel,
				previousModel: session.model,
				previousThinkingLevel: session.thinkingLevel,
				previousThinkingLevelMutationRevision: 0,
				previousEditMode: "replace",
				signal,
			};
		},
		commitPreparedProfileModelSelection(selection: PreparedProfileModelSelection): void {
			selection.signal?.throwIfAborted();
			if (
				session.sessionId !== selection.sessionId ||
				session.model !== selection.previousModel ||
				session.thinkingLevel !== selection.previousThinkingLevel
			)
				throw new Error("Session changed while publishing profile");
			session.model = selection.model;
			session.thinkingLevel = selection.committedThinkingLevel;
			session.committedModelSelections.push(selection);
			session.modelSelectionCalls.push({
				kind: "profile",
				model: selection.model,
				thinkingLevel: selection.committedThinkingLevel,
			});
		},
		setActiveModelProfile(name: string | undefined, activatedByThisProcess = false) {
			activeModelProfile = name;
			activatedModelProfile = activatedByThisProcess ? name : undefined;
		},
		getActiveModelProfile() {
			return activeModelProfile;
		},
		getActivatedModelProfile() {
			return activatedModelProfile === activeModelProfile ? activeModelProfile : undefined;
		},
		setModelTemporaryCalls: [] as Array<{
			model: Model;
			thinkingLevel?: ThinkingLevel;
			options?: { persistAsSessionDefault?: boolean; cause?: string };
		}>,
		configuredModelChains: [] as Array<{ role: string; entries: readonly string[] }>,
		seedDefaultFallbackResolutionCalls: [] as Array<{
			activeIndex: number;
			skips: Array<{ selector: string; reason: string }>;
		}>,
		async setModelTemporary(
			next: Model,
			thinkingLevel?: ThinkingLevel,
			options?: {
				persistAsSessionDefault?: boolean;
				cause?: string;
				shouldMutate?: () => boolean;
				onMutationStarted?: () => void;
			},
		) {
			if (options?.shouldMutate && !options.shouldMutate()) return;
			options?.onMutationStarted?.();
			if (options?.cause === "user-selection") session.userModelSelectionRevision++;
			session.setModelTemporaryCalls.push({ model: next, thinkingLevel, options });
			session.modelSelectionCalls.push({ kind: "temporary", model: next, thinkingLevel });
			session.model = next;
			session.thinkingLevel = thinkingLevel;
		},
		getUserModelSelectionRevision: () => session.userModelSelectionRevision,
		markUserModelSelection() {
			session.userModelSelectionRevision++;
		},
		async withSdkControlMutation<T>(body: () => Promise<T>): Promise<T> {
			const previous = mutationTail;
			const next = Promise.withResolvers<void>();
			mutationTail = next.promise;
			await previous;
			try {
				return await body();
			} finally {
				next.resolve();
			}
		},
		getConfiguredModelChain: () => undefined,
		hasRecoveredDefaultFallbackChain: () => false,
		setUnavailableModelProfile(name: string | undefined) {
			session.unavailableModelProfile = name;
		},
		getUnavailableModelProfile: () => session.unavailableModelProfile,
		setConfiguredModelChain(role: string, entries: readonly string[]) {
			session.configuredModelChains.push({ role, entries });
		},
		seedDefaultFallbackResolution(activeIndex: number, skips: Array<{ selector: string; reason: string }>) {
			session.seedDefaultFallbackResolutionCalls.push({ activeIndex, skips });
		},
		async dispose() {
			session.disposed = true;
		},
	};
	return session as unknown as AgentSession & {
		setModelTemporaryCalls: typeof session.setModelTemporaryCalls;
		committedModelSelections: typeof session.committedModelSelections;
		modelSelectionCalls: typeof session.modelSelectionCalls;
		configuredModelChains: typeof session.configuredModelChains;
		seedDefaultFallbackResolutionCalls: typeof session.seedDefaultFallbackResolutionCalls;
		markUserModelSelection: typeof session.markUserModelSelection;
		withSdkControlMutation: typeof session.withSdkControlMutation;
	};
}
describe("CLI model profile args", () => {
	test("parses --mpreset with separate value", () => {
		const parsed = parseArgs(["--mpreset", "codex-medium"]);
		expect(parsed.mpreset).toBe("codex-medium");
		expect(parsed.default).toBeUndefined();
	});

	test("parses --mpreset=value", () => {
		const parsed = parseArgs(["--mpreset=codex-pro"]);
		expect(parsed.mpreset).toBe("codex-pro");
	});

	test("parses --default with --mpreset", () => {
		const parsed = parseArgs(["--mpreset", "opencodego", "--default"]);
		expect(parsed.mpreset).toBe("opencodego");
		expect(parsed.default).toBe(true);
	});

	test("rejects --default without --mpreset", () => {
		expect(() => parseArgs(["--default"])).toThrow("--default requires --mpreset <name>");
	});
});

describe("CLI credential selector args", () => {
	test("parses --credential with provider-qualified email selector", () => {
		const parsed = parseArgs(["--credential", "openai-codex/email:me@example.com"]);
		expect(parsed.credential).toBe("openai-codex/email:me@example.com");

		const selector = parseCliCredentialSelector(parsed.credential ?? "");
		expect(selector.provider).toBe("openai-codex");
		expect(selector.selector).toEqual({ kind: "email", value: "me@example.com" });
	});

	test("rejects --credential without selector", () => {
		expect(() => parseArgs(["--credential"])).toThrow(CliParseError);
		expect(() => parseArgs(["--credential"])).toThrow("--credential requires <selector>");
		expect(() => parseArgs(["--credential", "--model", "opus"])).toThrow(CliParseError);
		expect(() => parseArgs(["--credential", "--model", "opus"])).toThrow("--credential requires <selector>");
	});

	test("parses bare email credential selector as email shorthand", () => {
		const selector = parseCliCredentialSelector("me@example.com");
		expect(selector.selector).toEqual({ kind: "email", value: "me@example.com" });
	});

	test("rejects malformed credential selector", () => {
		expect(() => parseCliCredentialSelector("openai-codex/nope")).toThrow("Invalid --credential selector");
	});

	test("parses an organization credential selector with a display name", () => {
		const selector = parseCliCredentialSelector("anthropic/org:Acme Team");
		expect(selector.provider).toBe("anthropic");
		expect(selector.selector).toEqual({ kind: "org", value: "Acme Team" });
	});

	test("parses --prefer-credential for new and resumed sessions", () => {
		expect(parseArgs(["--prefer-credential", "id:15"]).preferCredential).toBe("id:15");
		const resumed = parseArgs(["--resume", "--prefer-credential", "anthropic/id:15"]);
		expect(resumed.resume).toBe(true);
		expect(resumed.preferCredential).toBe("anthropic/id:15");
	});

	test("rejects missing or conflicting preferred credential selectors", () => {
		expect(() => parseArgs(["--prefer-credential"])).toThrow("--prefer-credential requires <selector>");
		expect(() => parseArgs(["--credential", "id:15", "--prefer-credential", "id:14"])).toThrow(
			"--credential and --prefer-credential cannot be used together",
		);
		expect(() => parseArgs(["--api-key", "test-key", "--prefer-credential", "id:14"])).toThrow(
			"--api-key and --prefer-credential cannot be used together",
		);
	});
});

describe("MCP config CLI args", () => {
	test("parses absolute config paths in both supported syntaxes", () => {
		expect(parseArgs(["--mcp-config", "/tmp/gjc-mcp.json"]).mcpConfig).toBe("/tmp/gjc-mcp.json");
		expect(parseArgs(["--mcp-config=/tmp/gjc-mcp.json"]).mcpConfig).toBe("/tmp/gjc-mcp.json");
	});

	test("rejects missing or non-absolute config paths", () => {
		for (const args of [
			["--mcp-config"],
			["--mcp-config", "relative/mcp.json"],
			["--mcp-config="],
			["--mcp-config=relative/mcp.json"],
		]) {
			expect(() => parseArgs(args)).toThrow(CliParseError);
			expect(() => parseArgs(args)).toThrow("--mcp-config requires <absolute-path>");
		}
	});
	test("rejects repeated config paths in every supported syntax", () => {
		for (const argv of [
			["--mcp-config", "/tmp/gjc-mcp.json", "--mcp-config", "/tmp/gjc-mcp.json"],
			["--mcp-config", "/tmp/gjc-mcp.json", "--mcp-config", "/tmp/other-mcp.json"],
			["--mcp-config", "/tmp/gjc-mcp.json", "--mcp-config=/tmp/other-mcp.json"],
			["--mcp-config=/tmp/gjc-mcp.json", "--mcp-config", "/tmp/other-mcp.json"],
		]) {
			let thrown: unknown;
			try {
				parseArgs(argv);
			} catch (error) {
				thrown = error;
			}

			expect(thrown).toBeInstanceOf(CliParseError);
			expect(thrown).toHaveProperty("message", "--mcp-config can only be specified once");
		}
	});

	test("defers ACP config validation to the ACP startup owner", () => {
		expect(parseArgs(["--mcp-config", "/tmp/gjc-mcp.json", "--mode", "acp"]).mcpConfig).toBe("/tmp/gjc-mcp.json");
		for (const args of [
			["--mcp-config", "/tmp/gjc-mcp.json", "--export", "/tmp/session.jsonl"],
			["--mcp-config", "/tmp/gjc-mcp.json", "--list-models"],
		]) {
			expect(() => parseArgs(args)).toThrow(CliParseError);
		}
	});
});

test("explicit CLI --model/--thinking are reapplied after --mpreset activation", async () => {
	const session = fakeSession(model("cli-provider", "explicit"));
	const settings = Settings.isolated();

	await applyStartupModelProfiles({
		session,
		settings,
		modelRegistry: fakeRegistry([
			{
				name: "profile-a",
				requiredProviders: ["profile-provider"],
				modelMapping: { default: "profile-provider/default:high" },
				source: "user",
			},
		]) as never,
		parsedArgs: { mpreset: "profile-a", model: "cli-provider/explicit", thinking: ThinkingLevel.Low },
		startupModel: model("cli-provider", "explicit"),
		startupThinkingLevel: ThinkingLevel.Low,
	});

	expect(
		session.modelSelectionCalls.map(call => `${call.model.provider}/${call.model.id}:${call.thinkingLevel}`),
	).toEqual(["profile-provider/default:high", "cli-provider/explicit:low"]);
	expect(session.model?.provider).toBe("cli-provider");
	expect(session.model?.id).toBe("explicit");
	expect(session.thinkingLevel).toBe(ThinkingLevel.Low);
});
test("deferred explicit CLI --model is reapplied after --mpreset activation", async () => {
	const explicitModel = model("cli-provider", "explicit");
	const session = fakeSession(explicitModel);
	const settings = Settings.isolated();

	await applyStartupModelProfiles({
		session,
		settings,
		modelRegistry: fakeRegistry([
			{
				name: "codex-medium",
				requiredProviders: ["profile-provider"],
				modelMapping: { default: "profile-provider/default:high" },
				source: "user",
			},
		]) as never,
		parsedArgs: { mpreset: "codex-medium", model: "cli-provider/explicit" },
		startupModel: undefined,
		startupThinkingLevel: undefined,
	});

	expect(
		session.modelSelectionCalls.map(call => `${call.model.provider}/${call.model.id}:${call.thinkingLevel}`),
	).toEqual(["profile-provider/default:high", "cli-provider/explicit:undefined"]);
	expect(session.setModelTemporaryCalls.at(-1)?.model).toBe(explicitModel);
	expect(session.model).toBe(explicitModel);
});

test("startup profile activation failure disposes the session before exit", async () => {
	const session = fakeSession();
	let disposed = false;
	session.dispose = async () => {
		await Promise.resolve();
		disposed = true;
	};
	const exitSpy = vi.spyOn(process, "exit").mockImplementation((code?: string | number | null | undefined): never => {
		if (!disposed) throw new Error("process exited before session cleanup");
		throw new Error(`exit ${code}`);
	});
	const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	try {
		await expect(
			applyStartupModelProfilesOrExit({
				session,
				settings: Settings.isolated(),
				modelRegistry: fakeRegistry([]) as never,
				parsedArgs: { mpreset: "missing-profile" },
			}),
		).rejects.toThrow("exit 1");
		expect(exitSpy).toHaveBeenCalledWith(1);
	} finally {
		stderrSpy.mockRestore();
		exitSpy.mockRestore();
	}
});

test("explicit CLI --model rebases the resumed session default chain", async () => {
	const explicitModel = model("cli-provider", "explicit");
	const session = fakeSession(model("profile-provider", "persisted"));

	await applyStartupModelProfiles({
		session,
		settings: Settings.isolated(),
		modelRegistry: fakeRegistry([]) as never,
		parsedArgs: { model: "cli-provider/explicit" },
		startupModel: explicitModel,
		startupThinkingLevel: undefined,
	});

	expect(session.model).toBe(explicitModel);
	expect(session.setModelTemporaryCalls).toEqual([
		expect.objectContaining({
			model: explicitModel,
			options: { persistAsSessionDefault: true, cause: "startup-override" },
		}),
	]);
	expect(session.configuredModelChains).toEqual([{ role: "default", entries: ["cli-provider/explicit"] }]);
	expect(session.seedDefaultFallbackResolutionCalls).toEqual([{ activeIndex: 0, skips: [] }]);
});

test("startup model profiles apply the default profile before --mpreset", async () => {
	const settings = Settings.isolated({ "modelProfile.default": "default-profile" });
	const session = fakeSession();
	const registry = fakeRegistry([
		{
			name: "default-profile",
			requiredProviders: ["profile-provider"],
			modelMapping: { default: "profile-provider/default:medium" },
			source: "user",
		},
		{
			name: "session-profile",
			requiredProviders: ["cli-provider"],
			modelMapping: { default: "cli-provider/explicit:high" },
			source: "user",
		},
	]) as never;

	await applyStartupModelProfiles({
		session,
		settings,
		modelRegistry: registry,
		parsedArgs: { mpreset: "session-profile" },
		startupModel: undefined,
		startupThinkingLevel: undefined,
	});

	expect(
		session.modelSelectionCalls.map(call => `${call.model.provider}/${call.model.id}:${call.thinkingLevel}`),
	).toEqual(["profile-provider/default:medium", "cli-provider/explicit:high"]);
});

test("interactive continuation activates --mpreset from cached models without blocking on online refresh", async () => {
	const session = fakeSession();
	const registry = fakeRegistry([
		{
			name: "cached-profile",
			requiredProviders: ["profile-provider"],
			modelMapping: { default: "profile-provider/default:high" },
			source: "user",
		},
	]);

	await applyStartupModelProfilesForRoot({
		session,
		settings: Settings.isolated(),
		modelRegistry: registry as never,
		parsedArgs: { mpreset: "cached-profile" },
		startupModel: undefined,
		startupThinkingLevel: undefined,
		isInteractive: true,
		hasInteractiveTerminal: true,
		initialMessage: undefined,
		initialMessages: [],
		resumeAction: "continue-tail",
	});

	expect(registry.refreshCalls).toEqual([]);
	expect(registry.refreshInBackgroundCalls).toEqual(["online-if-uncached"]);
	expect(registry.refreshInBackgroundCredentialSessions).toEqual(["credential-session-1"]);
	expect(session.model?.provider).toBe("profile-provider");
	expect(session.model?.id).toBe("default");
});
test("interactive continuation applies cached default and --mpreset profiles before background refresh", async () => {
	const session = fakeSession();
	const registry = fakeRegistry([
		{
			name: "default-profile",
			requiredProviders: ["profile-provider"],
			modelMapping: { default: "profile-provider/default:medium" },
			source: "user",
		},
		{
			name: "cached-profile",
			requiredProviders: ["profile-provider"],
			modelMapping: { default: "profile-provider/default:high" },
			source: "user",
		},
	]);

	await applyStartupModelProfilesForRoot({
		session,
		settings: Settings.isolated({ "modelProfile.default": "default-profile" }),
		modelRegistry: registry as never,
		parsedArgs: { mpreset: "cached-profile" },
		startupModel: undefined,
		startupThinkingLevel: undefined,
		isInteractive: true,
		hasInteractiveTerminal: true,
		initialMessage: undefined,
		initialMessages: [],
		resumeAction: "continue-tail",
	});

	expect(registry.refreshCalls).toEqual([]);
	expect(registry.refreshInBackgroundCalls).toEqual(["online-if-uncached"]);
	expect(
		session.modelSelectionCalls.map(call => `${call.model.provider}/${call.model.id}:${call.thinkingLevel}`),
	).toEqual(["profile-provider/default:medium", "profile-provider/default:high"]);
});

test("lifecycle startup applies a cached default profile without blocking on online refresh", async () => {
	const session = fakeSession();
	const registry = fakeRegistry([
		{
			name: "default-profile",
			requiredProviders: ["profile-provider"],
			modelMapping: { default: "profile-provider/default:medium" },
			source: "user",
		},
	]);

	await applyStartupModelProfiles({
		session,
		settings: Settings.isolated({ "modelProfile.default": "default-profile" }),
		modelRegistry: registry as never,
		parsedArgs: { default: false },
		preferCachedModels: true,
		preferCachedDefaultProfile: true,
	});

	expect(registry.refreshCalls).toEqual([]);
	expect(registry.refreshInBackgroundCalls).toEqual(["online-if-uncached"]);
	expect(session.model?.provider).toBe("profile-provider");
	expect(session.model?.id).toBe("default");
});

test("lifecycle startup refreshes online when cached default profile resolution fails", async () => {
	const session = fakeSession();
	const registry = fakeRegistry(
		[
			{
				name: "refreshed-profile",
				requiredProviders: ["refreshed-provider"],
				modelMapping: { default: "refreshed-provider/new:high" },
				source: "user",
			},
		],
		{ modelsAfterRefresh: [model("refreshed-provider", "new")] },
	);

	await applyStartupModelProfiles({
		session,
		settings: Settings.isolated({ "modelProfile.default": "refreshed-profile" }),
		modelRegistry: registry as never,
		parsedArgs: { default: false },
		preferCachedModels: true,
		preferCachedDefaultProfile: true,
	});

	expect(registry.refreshCalls).toEqual(["online-if-uncached"]);
	expect(registry.refreshCredentialSessions).toEqual(["credential-session-1"]);
	expect(registry.refreshInBackgroundCalls).toEqual([]);
	expect(session.model?.provider).toBe("refreshed-provider");
	expect(session.model?.id).toBe("new");
});

test("lifecycle startup without configured profiles leaves the existing model untouched", async () => {
	const initialModel = model("existing-provider", "existing");
	const session = fakeSession(initialModel);
	const registry = fakeRegistry([]);

	await applyStartupModelProfiles({
		session,
		settings: Settings.isolated(),
		modelRegistry: registry as never,
		parsedArgs: { default: false },
		preferCachedModels: true,
		preferCachedDefaultProfile: true,
	});

	expect(registry.refreshCalls).toEqual([]);
	expect(registry.refreshInBackgroundCalls).toEqual([]);
	expect(session.setModelTemporaryCalls).toEqual([]);
	expect(session.model).toBe(initialModel);
});

test("lifecycle startup refreshes when fresh provider evidence excludes the cached default model", async () => {
	const session = fakeSession();
	const registry = fakeRegistry(
		[
			{
				name: "default-profile",
				requiredProviders: ["refreshed-provider"],
				modelMapping: { default: "refreshed-provider/new:high" },
				source: "user",
			},
		],
		{
			modelsAfterRefresh: [model("refreshed-provider", "new")],
			excludeModelsFromProfileActivationUntilRefresh: true,
		},
	);

	await applyStartupModelProfiles({
		session,
		settings: Settings.isolated({ "modelProfile.default": "default-profile" }),
		modelRegistry: registry as never,
		parsedArgs: { default: false },
		preferCachedModels: true,
		preferCachedDefaultProfile: true,
	});

	expect(registry.refreshCalls).toEqual(["online-if-uncached"]);
	expect(registry.profileCatalogRefreshCalls).toEqual([]);
	expect(registry.refreshInBackgroundCalls).toEqual([]);
	expect(
		session.modelSelectionCalls.map(call => `${call.model.provider}/${call.model.id}:${call.thinkingLevel}`),
	).toEqual(["refreshed-provider/new:high"]);
	expect(session.model?.provider).toBe("refreshed-provider");
	expect(session.model?.id).toBe("new");
});

for (const mode of ["interactive", "--model", "--mpreset"]) {
	test(`${mode} startup recovers from a disabled-only persisted default`, async () => {
		const session = fakeSession();
		const registry = fakeRegistry([
			{
				name: "blocked",
				requiredProviders: [],
				modelMapping: { default: "profile-provider/default" },
				source: "user",
			},
			{ name: "healthy", requiredProviders: [], modelMapping: { default: "cli-provider/explicit" }, source: "user" },
		]);
		registry.getAvailable = () => registry.getAll().filter(candidate => candidate.provider === "cli-provider");
		const exit = spyOn(process, "exit").mockImplementation((() => true) as never);
		try {
			const { recoverableErrors } = await applyStartupModelProfilesForRoot({
				session,
				settings: Settings.isolated({ "modelProfile.default": "blocked", disabledProviders: ["profile-provider"] }),
				modelRegistry: registry as never,
				parsedArgs: {
					model: mode === "--model" ? "cli-provider/explicit" : undefined,
					mpreset: mode === "--mpreset" ? "healthy" : undefined,
				},
				startupModel: mode === "--model" ? model("cli-provider", "explicit") : undefined,
				startupThinkingLevel: undefined,
				isInteractive: mode === "interactive",
				hasInteractiveTerminal: mode === "interactive",
				initialMessage: undefined,
				initialMessages: [],
				resumeAction: "open-idle",
			});
			expect(exit).not.toHaveBeenCalled();
			expect(session.sessionLifecycle.disposed).toBe(false);
			if (mode === "interactive")
				expect(recoverableErrors).toEqual([expect.stringMatching(/disabled.*profile-provider/)]);
			else expect(session.model).toMatchObject({ provider: "cli-provider", id: "explicit" });
		} finally {
			exit.mockRestore();
		}
	});
}

test("interactive default-only startup uses its cached profile before background refresh", async () => {
	const session = fakeSession();
	const registry = fakeRegistry([
		{
			name: "default-profile",
			requiredProviders: ["profile-provider"],
			modelMapping: { default: "profile-provider/default:medium" },
			source: "user",
		},
	]);

	await applyStartupModelProfilesForRoot({
		session,
		settings: Settings.isolated({ "modelProfile.default": "default-profile" }),
		modelRegistry: registry as never,
		parsedArgs: { default: false },
		startupModel: undefined,
		startupThinkingLevel: undefined,
		isInteractive: true,
		hasInteractiveTerminal: true,
		initialMessage: undefined,
		initialMessages: [],
		resumeAction: "open-idle",
	});

	expect(registry.refreshCalls).toEqual([]);
	expect(registry.refreshInBackgroundCalls).toEqual(["online-if-uncached"]);
});

test("interactive continuation refreshes online only when cached --mpreset resolution fails", async () => {
	const session = fakeSession();
	const registry = fakeRegistry(
		[
			{
				name: "refreshed-profile",
				requiredProviders: ["refreshed-provider"],
				modelMapping: { default: "refreshed-provider/new:high" },
				source: "user",
			},
		],
		{ modelsAfterRefresh: [model("refreshed-provider", "new")] },
	);

	await applyStartupModelProfilesForRoot({
		session,
		settings: Settings.isolated(),
		modelRegistry: registry as never,
		parsedArgs: { mpreset: "refreshed-profile" },
		startupModel: undefined,
		startupThinkingLevel: undefined,
		isInteractive: true,
		hasInteractiveTerminal: true,
		initialMessage: undefined,
		initialMessages: [],
		resumeAction: "continue-tail",
	});

	expect(registry.refreshCalls).toEqual(["online-if-uncached"]);
	expect(registry.refreshInBackgroundCalls).toEqual([]);
	expect(session.model?.provider).toBe("refreshed-provider");
	expect(session.model?.id).toBe("new");
});

test("persisted default thinking overrides startup default profile effort", async () => {
	const settings = Settings.isolated({
		"modelProfile.default": "default-profile",
		defaultThinkingLevel: ThinkingLevel.XHigh,
	});
	const session = fakeSession();
	const registry = fakeRegistry([
		{
			name: "default-profile",
			requiredProviders: ["profile-provider"],
			modelMapping: { default: "profile-provider/default:medium" },
			source: "user",
		},
	]) as never;

	await applyStartupModelProfiles({
		session,
		settings,
		modelRegistry: registry,
		parsedArgs: {},
		startupModel: undefined,
		startupThinkingLevel: undefined,
	});

	expect(
		session.modelSelectionCalls.map(call => `${call.model.provider}/${call.model.id}:${call.thinkingLevel}`),
	).toEqual(["profile-provider/default:xhigh"]);
});

test("noninteractive startup keeps the exit-on-missing-credential contract", async () => {
	const session = fakeSession();
	const settings = Settings.isolated({ "modelProfile.default": "codex-medium" });
	const registry = {
		...fakeRegistry([
			{
				name: "codex-medium",
				requiredProviders: ["openai-codex"],
				modelMapping: { default: "openai-codex/default:high" },
				source: "user",
			},
		]),
		getApiKeyForProvider: async () => undefined,
	} as never;

	const exit = new Error("exit 1");
	const exitSpy = spyOn(process, "exit").mockImplementation((() => {
		throw exit;
	}) as never);
	const stderr: string[] = [];
	const stderrSpy = spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
		stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
		return true;
	}) as never);
	try {
		await expect(
			applyStartupModelProfilesOrExit({
				session,
				settings,
				modelRegistry: registry,
				parsedArgs: {},
				startupModel: undefined,
				startupThinkingLevel: undefined,
			}),
		).rejects.toBe(exit);
		expect(exitSpy).toHaveBeenCalledWith(1);
		expect(stderr.join("")).toContain('Model profile "codex-medium" requires credentials for: openai-codex');
	} finally {
		stderrSpy.mockRestore();
		exitSpy.mockRestore();
	}
});
test("noninteractive explicit --mpreset tolerates a failing persisted default profile", async () => {
	const session = fakeSession();
	const settings = Settings.isolated({ "modelProfile.default": "broken-default" });
	const registry = {
		...fakeRegistry([
			{
				name: "broken-default",
				requiredProviders: ["openai-codex"],
				modelMapping: { default: "openai-codex/default:high" },
				source: "user",
			},
			{
				name: "healthy-preset",
				requiredProviders: ["profile-provider"],
				modelMapping: { default: "profile-provider/default" },
				source: "user",
			},
		]),
		getApiKeyForProvider: async (provider: string) => (provider === "openai-codex" ? undefined : "key"),
	} as never;

	const exitSpy = spyOn(process, "exit").mockImplementation((() => true) as never);
	const stderr: string[] = [];
	const stderrSpy = spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
		stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
		return true;
	}) as never);
	try {
		await applyStartupModelProfilesOrExit({
			session,
			settings,
			modelRegistry: registry,
			parsedArgs: { mpreset: "healthy-preset" },
			startupModel: undefined,
			startupThinkingLevel: undefined,
		});

		expect(exitSpy).not.toHaveBeenCalled();
		const joined = stderr.join("");
		expect(joined).toContain("Warning:");
		expect(joined).toContain('Model profile "broken-default" requires credentials for: openai-codex');
		expect(session.model?.provider).toBe("profile-provider");
		expect(session.model?.id).toBe("default");
	} finally {
		stderrSpy.mockRestore();
		exitSpy.mockRestore();
	}
});

test("noninteractive explicit --model tolerates a failing persisted default profile", async () => {
	const session = fakeSession();
	const settings = Settings.isolated({ "modelProfile.default": "broken-default" });
	const registry = {
		...fakeRegistry([
			{
				name: "broken-default",
				requiredProviders: ["openai-codex"],
				modelMapping: { default: "openai-codex/default:high" },
				source: "user",
			},
		]),
		getApiKeyForProvider: async (provider: string) => (provider === "openai-codex" ? undefined : "key"),
	} as never;

	const exitSpy = spyOn(process, "exit").mockImplementation((() => true) as never);
	const stderr: string[] = [];
	const stderrSpy = spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
		stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
		return true;
	}) as never);
	try {
		await applyStartupModelProfilesOrExit({
			session,
			settings,
			modelRegistry: registry,
			parsedArgs: { model: "cli-provider/explicit" },
			startupModel: model("cli-provider", "explicit"),
			startupThinkingLevel: undefined,
		});

		expect(exitSpy).not.toHaveBeenCalled();
		expect(stderr.join("")).toContain("Warning:");
		expect(session.model?.provider).toBe("cli-provider");
		expect(session.model?.id).toBe("explicit");
	} finally {
		stderrSpy.mockRestore();
		exitSpy.mockRestore();
	}
});

test("credential recovery does not mask unrelated model-profile activation errors", async () => {
	const session = fakeSession();
	const settings = Settings.isolated({ "modelProfile.default": "missing-profile" });
	const exit = new Error("exit 1");
	const exitSpy = spyOn(process, "exit").mockImplementation((() => {
		throw exit;
	}) as never);
	const stderrSpy = spyOn(process.stderr, "write").mockImplementation((() => true) as never);
	try {
		await expect(
			applyStartupModelProfilesOrExit({
				session,
				settings,
				modelRegistry: fakeRegistry([]) as never,
				parsedArgs: {},
				startupModel: undefined,
				startupThinkingLevel: undefined,
			}),
		).rejects.toBe(exit);
		expect(exitSpy).toHaveBeenCalledWith(1);
	} finally {
		stderrSpy.mockRestore();
		exitSpy.mockRestore();
	}
});

describe("startup model-profile credential recovery eligibility", () => {
	test.each([
		["ordinary input-free interactive startup", true, true, undefined, [], undefined, true],
		["redirected stdin or stdout", true, false, undefined, [], undefined, false],
		["print or text startup", false, true, undefined, [], undefined, false],
		["explicit startup prompt", true, true, "hello", [], undefined, false],
		["slash or positional startup message", true, true, undefined, ["/login"], undefined, false],
		["image-only startup", true, true, "", [], undefined, false],
		["automatic resume continuation", true, true, undefined, [], "continue-tail", false],
		["idle resume picker selection", true, true, undefined, [], "open-idle", true],
	] as const)("%s", (_name, isInteractive, hasInteractiveTerminal, initialMessage, initialMessages, resumeAction, expected) => {
		expect(
			isStartupModelProfileCredentialRecoveryEligible({
				isInteractive,
				hasInteractiveTerminal,
				initialMessage,
				initialMessages,
				resumeAction,
			}),
		).toBe(expected);
	});
});

test("interactive resume keeps a session open when its default profile requires an unavailable pin", async () => {
	const profile: ModelProfileDefinition = {
		name: "pinned-default",
		requiredProviders: ["profile-provider"],
		modelMapping: { default: "profile-provider/default" },
		source: "user",
	};
	const session = fakeSession(null);
	const settings = Settings.isolated({ "modelProfile.default": profile.name });
	const getApiKeyForProvider = vi.fn(async () => "another-account-key");
	const registry = {
		...fakeRegistry([profile]),
		getApiKeyForProvider,
		authStorage: {
			hasRuntimeApiKey: () => false,
			hasLiteralConfigApiKey: () => false,
			hasSessionCredentialUnavailable: (provider: string, scope: string) =>
				provider === "profile-provider" && scope === session.credentialSessionId,
		},
	};
	const result = await applyStartupModelProfilesForRoot({
		session,
		settings,
		modelRegistry: registry as never,
		parsedArgs: { resume: "saved-session" },
		isInteractive: true,
		hasInteractiveTerminal: true,
		initialMessage: undefined,
		initialMessages: [],
		resumeAction: undefined,
	});
	expect(result.recoverableErrors).toHaveLength(1);
	expect(result.recoverableErrors[0]).toContain("profile-provider");
	expect(getApiKeyForProvider).not.toHaveBeenCalled();
	expect(session.model).toBeUndefined();
	expect(settings.get("modelProfile.default")).toBe(profile.name);
});

test("interactive startup logs a default profile skipped for missing credentials", async () => {
	const profile: ModelProfileDefinition = {
		name: "logged-pinned-default",
		requiredProviders: ["profile-provider"],
		modelMapping: { default: "profile-provider/default" },
		source: "user",
	};
	const session = fakeSession(null);
	const settings = Settings.isolated({ "modelProfile.default": profile.name });
	const registry = {
		...fakeRegistry([profile]),
		getApiKeyForProvider: vi.fn(async () => "another-account-key"),
		authStorage: {
			hasRuntimeApiKey: () => false,
			hasLiteralConfigApiKey: () => false,
			hasSessionCredentialUnavailable: (provider: string, scope: string) =>
				provider === "profile-provider" && scope === session.credentialSessionId,
		},
	};
	const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
	try {
		const result = await applyStartupModelProfilesForRoot({
			session,
			settings,
			modelRegistry: registry as never,
			parsedArgs: { resume: "saved-session" },
			isInteractive: true,
			hasInteractiveTerminal: true,
			initialMessage: undefined,
			initialMessages: [],
			resumeAction: undefined,
		});
		expect(result.recoverableErrors).toHaveLength(1);
		expect(warnSpy).toHaveBeenCalledWith(
			"Startup model profile not applied: missing provider credentials",
			expect.objectContaining({
				profile: profile.name,
				errorClass: "ModelProfileCredentialError",
				providers: ["profile-provider"],
			}),
		);
	} finally {
		warnSpy.mockRestore();
	}
});

test("input-free interactive startup logs a stale persisted default", async () => {
	const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
	const session = fakeSession(null);
	try {
		const result = await applyStartupModelProfilesForRoot({
			session,
			settings: Settings.isolated({ "modelProfile.default": "deleted-profile" }),
			modelRegistry: fakeRegistry([]) as never,
			parsedArgs: {},
			isInteractive: true,
			hasInteractiveTerminal: true,
			initialMessage: undefined,
			initialMessages: [],
			resumeAction: undefined,
		});
		expect(result.recoverableErrors).toHaveLength(1);
		expect(warnSpy).toHaveBeenCalledWith(
			"Startup model profile not applied: unknown profile",
			expect.objectContaining({ profile: "deleted-profile", errorClass: "UnknownModelProfileError" }),
		);
		expect(session.getUnavailableModelProfile()).toBe("deleted-profile");
	} finally {
		warnSpy.mockRestore();
	}
});

test("interactive startup reloads auth and retries a credential-blocked default profile once", async () => {
	const profile: ModelProfileDefinition = {
		name: "late-auth-profile",
		requiredProviders: ["profile-provider"],
		modelMapping: { default: "profile-provider/default" },
		source: "user",
	};
	const provisionalModel = model("fallback-provider", "provisional");
	const session = fakeSession(provisionalModel);
	const events: string[] = [];
	let credentialAvailable = false;
	const base = fakeRegistry([profile]);
	const authStorage = {
		reload: vi.fn(async () => {
			events.push("auth");
			credentialAvailable = true;
		}),
		hasRuntimeApiKey: () => credentialAvailable,
		hasLiteralConfigApiKey: () => false,
		hasSessionCredentialUnavailable: () => false,
	};
	const registry = {
		...base,
		authStorage,
		getApiKeyForProvider: async () => (credentialAvailable ? "fresh-key" : undefined),
		async refresh(strategy?: string, credentialSessionId?: string) {
			events.push("models");
			await base.refresh(strategy, credentialSessionId);
		},
		async refreshModelPresetProfilesFromRegistry() {
			events.push("profiles");
			await base.refreshModelPresetProfilesFromRegistry();
		},
	};

	const result = await applyStartupModelProfilesForRoot({
		session,
		settings: Settings.isolated({ "modelProfile.default": profile.name }),
		modelRegistry: registry as never,
		parsedArgs: {},
		isInteractive: true,
		hasInteractiveTerminal: true,
		initialMessage: undefined,
		initialMessages: [],
		resumeAction: undefined,
	});

	expect(events).toEqual(["auth", "profiles", "models"]);
	expect(authStorage.reload).toHaveBeenCalledTimes(1);
	expect(result.recoverableErrors).toEqual([]);
	expect(session.model).toMatchObject({ provider: "profile-provider", id: "default" });
	expect(session.getUnavailableModelProfile()).toBeUndefined();
	expect(base.refreshInBackgroundCalls).toEqual([]);
});

test("interactive startup keeps the provisional model and marks a default profile unavailable after one failed retry", async () => {
	const profile: ModelProfileDefinition = {
		name: "unavailable-default",
		requiredProviders: ["profile-provider"],
		modelMapping: { default: "profile-provider/default" },
		source: "user",
	};
	const provisionalModel = model("fallback-provider", "provisional");
	const session = fakeSession(provisionalModel);
	const base = fakeRegistry([profile]);
	const authStorage = {
		reload: vi.fn(async () => {}),
		hasRuntimeApiKey: () => false,
		hasLiteralConfigApiKey: () => false,
		hasSessionCredentialUnavailable: () => false,
	};
	const registry = {
		...base,
		authStorage,
		getApiKeyForProvider: async () => undefined,
	};

	const result = await applyStartupModelProfilesForRoot({
		session,
		settings: Settings.isolated({ "modelProfile.default": profile.name }),
		modelRegistry: registry as never,
		parsedArgs: {},
		isInteractive: true,
		hasInteractiveTerminal: true,
		initialMessage: undefined,
		initialMessages: [],
		resumeAction: undefined,
	});

	expect(authStorage.reload).toHaveBeenCalledTimes(1);
	expect(base.profileCatalogRefreshCalls).toEqual(["refreshModelPresetProfilesFromRegistry"]);
	expect(base.refreshCalls).toEqual(["online-if-uncached"]);
	expect(result.recoverableErrors).toHaveLength(1);
	expect(result.recoverableErrors[0]).toContain("profile-provider");
	expect(session.model).toBe(provisionalModel);
	expect(session.getUnavailableModelProfile()).toBe(profile.name);
	expect(base.refreshInBackgroundCalls).toEqual([]);
});

test("interactive startup does not retry a profile after a user selects a model during recovery", async () => {
	const profile: ModelProfileDefinition = {
		name: "deferred-profile",
		requiredProviders: ["profile-provider"],
		modelMapping: { default: "profile-provider/default" },
		source: "user",
	};
	const session = fakeSession(model("fallback-provider", "provisional"));
	const selectedModel = model("user-provider", "selected");
	const base = fakeRegistry([profile]);
	let credentialAvailable = false;
	const authStorage = {
		reload: vi.fn(async () => {
			credentialAvailable = true;
			await session.setModelTemporary(selectedModel, undefined, { cause: "user-selection" });
		}),
		hasRuntimeApiKey: () => credentialAvailable,
		hasLiteralConfigApiKey: () => false,
		hasSessionCredentialUnavailable: () => false,
	};
	const registry = {
		...base,
		authStorage,
		getApiKeyForProvider: async () => (credentialAvailable ? "fresh-key" : undefined),
	};

	const result = await applyStartupModelProfilesForRoot({
		session,
		settings: Settings.isolated(),
		modelRegistry: registry as never,
		parsedArgs: { mpreset: profile.name },
		isInteractive: true,
		hasInteractiveTerminal: true,
		initialMessage: undefined,
		initialMessages: [],
		resumeAction: undefined,
	});

	expect(authStorage.reload).toHaveBeenCalledTimes(1);
	expect(result.recoverableErrors).toHaveLength(1);
	expect(session.model).toBe(selectedModel);
	expect(session.setModelTemporaryCalls.map(call => call.model)).toEqual([selectedModel]);
});

test("interactive startup cancels profile activation when selection changes during profile preparation", async () => {
	const profile: ModelProfileDefinition = {
		name: "prepared-profile",
		requiredProviders: ["profile-provider"],
		modelMapping: { default: "profile-provider/default" },
		source: "user",
	};
	const session = fakeSession(model("fallback-provider", "provisional"));
	const selectedModel = model("user-provider", "selected");
	const base = fakeRegistry([profile]);
	let credentialAvailable = false;
	let selectedDuringPreparation = false;
	const authStorage = {
		reload: vi.fn(async () => {
			credentialAvailable = true;
		}),
		hasRuntimeApiKey: () => credentialAvailable,
		hasLiteralConfigApiKey: () => false,
		hasSessionCredentialUnavailable: () => false,
	};
	const registry = {
		...base,
		authStorage,
		getApiKeyForProvider: async () => {
			if (!credentialAvailable) return undefined;
			if (!selectedDuringPreparation) {
				selectedDuringPreparation = true;
				await session.setModelTemporary(selectedModel, undefined, { cause: "user-selection" });
			}
			return "fresh-key";
		},
	};

	const result = await applyStartupModelProfilesForRoot({
		session,
		settings: Settings.isolated(),
		modelRegistry: registry as never,
		parsedArgs: { mpreset: profile.name },
		isInteractive: true,
		hasInteractiveTerminal: true,
		initialMessage: undefined,
		initialMessages: [],
		resumeAction: undefined,
	});

	expect(authStorage.reload).toHaveBeenCalledTimes(1);
	expect(selectedDuringPreparation).toBe(true);
	expect(result.recoverableErrors).toEqual([]);
	expect(session.model).toBe(selectedModel);
	expect(session.setModelTemporaryCalls.map(call => call.model)).toEqual([selectedModel]);
});

test("interactive startup cancels recovered runtime bindings after a newer selection", async () => {
	const profile: ModelProfileDefinition = {
		name: "recovered-runtime-profile",
		requiredProviders: ["profile-provider"],
		modelMapping: { default: "profile-provider/default" },
		source: "user",
	};
	const session = fakeSession(model("fallback-provider", "provisional"));
	Object.assign(session, { hasRecoveredDefaultFallbackChain: () => true });
	const selectedModel = model("user-provider", "selected");
	const base = fakeRegistry([profile]);
	let credentialAvailable = false;
	let retryProbeStarted = false;
	const preparationStarted = Promise.withResolvers<void>();
	const retryCredential = Promise.withResolvers<string | undefined>();
	const authStorage = {
		reload: vi.fn(async () => {
			credentialAvailable = true;
		}),
		hasRuntimeApiKey: () => credentialAvailable,
		hasLiteralConfigApiKey: () => false,
		hasSessionCredentialUnavailable: () => false,
	};
	const registry = {
		...base,
		authStorage,
		getApiKeyForProvider: async () => {
			if (!credentialAvailable) return undefined;
			if (!retryProbeStarted) {
				retryProbeStarted = true;
				preparationStarted.resolve();
				return retryCredential.promise;
			}
			return "fresh-key";
		},
	};
	const settings = Settings.isolated({
		"modelProfile.default": profile.name,
		modelRoles: { executor: "provider-c/previous-executor" },
	});
	const startup = applyStartupModelProfilesForRoot({
		session,
		settings,
		modelRegistry: registry as never,
		parsedArgs: {},
		isInteractive: true,
		hasInteractiveTerminal: true,
		initialMessage: undefined,
		initialMessages: [],
		resumeAction: undefined,
	});

	await preparationStarted.promise;
	session.markUserModelSelection();
	Object.assign(session, { model: selectedModel });
	retryCredential.resolve("fresh-key");
	await startup;

	expect(authStorage.reload).toHaveBeenCalledTimes(1);
	expect(session.model).toBe(selectedModel);
	expect(settings.getOverride("modelRoles")).toBeUndefined();
	expect(settings.getOverride("task.agentModelOverrides")).toBeUndefined();
});

test("interactive retry skips later profile preparation after a newer selection", async () => {
	const defaultProfile: ModelProfileDefinition = {
		name: "retry-default-profile",
		requiredProviders: ["default-provider"],
		modelMapping: { default: "default-provider/default" },
		source: "user",
	};
	const explicitProfile: ModelProfileDefinition = {
		name: "retry-explicit-profile",
		requiredProviders: ["explicit-provider"],
		modelMapping: { default: "explicit-provider/default" },
		source: "user",
	};
	const session = fakeSession(model("fallback-provider", "provisional"));
	const selectedModel = model("user-provider", "selected");
	const models = [model("default-provider", "default"), model("explicit-provider", "default")];
	const base = fakeRegistry([defaultProfile, explicitProfile]);
	base.getAll = () => models;
	base.getAvailable = () => models;
	let credentialAvailable = false;
	let retryProbeStarted = false;
	let explicitProviderRequests = 0;
	const preparationStarted = Promise.withResolvers<void>();
	const retryCredential = Promise.withResolvers<string | undefined>();
	const authStorage = {
		reload: vi.fn(async () => {
			credentialAvailable = true;
		}),
		hasRuntimeApiKey: () => credentialAvailable,
		hasLiteralConfigApiKey: () => false,
		hasSessionCredentialUnavailable: () => false,
	};
	const registry = {
		...base,
		authStorage,
		getApiKeyForProvider: async (provider: string) => {
			if (provider === "explicit-provider") explicitProviderRequests += 1;
			if (!credentialAvailable) return undefined;
			if (provider === "default-provider" && !retryProbeStarted) {
				retryProbeStarted = true;
				preparationStarted.resolve();
				return retryCredential.promise;
			}
			return "fresh-key";
		},
	};
	const startup = applyStartupModelProfilesForRoot({
		session,
		settings: Settings.isolated({ "modelProfile.default": defaultProfile.name }),
		modelRegistry: registry as never,
		parsedArgs: { mpreset: explicitProfile.name },
		isInteractive: true,
		hasInteractiveTerminal: true,
		initialMessage: undefined,
		initialMessages: [],
		resumeAction: undefined,
	});

	await preparationStarted.promise;
	session.markUserModelSelection();
	Object.assign(session, { model: selectedModel });
	retryCredential.resolve("fresh-key");
	await startup;

	expect(authStorage.reload).toHaveBeenCalledTimes(1);
	expect(explicitProviderRequests).toBe(1);
	expect(session.model).toBe(selectedModel);
});

test("serializes replacement profile preparation after canceled durable preflight", async () => {
	const startupProfile: ModelProfileDefinition = {
		name: "stale-startup-profile",
		requiredProviders: ["startup-provider"],
		modelMapping: { default: "startup-provider/default", executor: "startup-provider/executor" },
		source: "user",
	};
	const replacementProfile: ModelProfileDefinition = {
		name: "replacement-profile",
		requiredProviders: ["replacement-provider"],
		modelMapping: { default: "replacement-provider/default" },
		source: "user",
	};
	const session = fakeSession(model("fallback-provider", "provisional"));
	const models = [
		model("startup-provider", "default"),
		model("startup-provider", "executor"),
		model("replacement-provider", "default"),
	];
	const registry = fakeRegistry([startupProfile, replacementProfile]);
	registry.getAll = () => models;
	registry.getAvailable = () => models;
	const settings = Settings.isolated();
	const ownershipBefore = readDurableModelProfileOwnership(settings);
	const preflightStarted = Promise.withResolvers<void>();
	const allowPreflight = Promise.withResolvers<void>();
	const commit = settings.commitAtomicBatchWithCurrent.bind(settings);
	let preflightCount = 0;
	const commitSpy = vi.spyOn(settings, "commitAtomicBatchWithCurrent").mockImplementation(async build => {
		if (++preflightCount === 1) {
			preflightStarted.resolve();
			await allowPreflight.promise;
		}
		return commit(build);
	});
	let startup: Promise<unknown> | undefined;
	let replacement: Promise<void> | undefined;
	try {
		startup = applyStartupModelProfilesForRoot({
			session,
			settings,
			modelRegistry: registry as never,
			parsedArgs: { mpreset: startupProfile.name, default: true },
			isInteractive: true,
			hasInteractiveTerminal: true,
			initialMessage: undefined,
			initialMessages: [],
			resumeAction: undefined,
		});
		void startup.catch(() => undefined);

		await preflightStarted.promise;
		session.markUserModelSelection();
		let replacementStarted = false;
		replacement = session.withSdkControlMutation(async () => {
			replacementStarted = true;
			expect(readDurableModelProfileOwnership(settings)).toEqual(ownershipBefore);
			expect(settings.get("modelProfile.default")).toBeUndefined();
			expect(settings.getOverride("modelRoles")).toBeUndefined();
			expect(settings.getOverride("task.agentModelOverrides")).toBeUndefined();
			await activateModelProfile({
				session,
				modelRegistry: registry as never,
				settings,
				profileName: replacementProfile.name,
			});
		});
		void replacement.catch(() => undefined);
		await Promise.resolve();
		expect(replacementStarted).toBe(false);

		allowPreflight.resolve();
		await startup;
		await replacement;

		expect(replacementStarted).toBe(true);
		expect(session.model).toMatchObject({ provider: "replacement-provider", id: "default" });
		expect(settings.get("modelProfile.default")).toBeUndefined();
		expect(settings.getOverride("modelRoles")?.executor).toBeUndefined();
		expect(settings.getOverride("task.agentModelOverrides")?.executor).toBeUndefined();
		expect(readDurableModelProfileOwnership(settings)).toEqual(ownershipBefore);
		expect(preflightCount).toBe(1);
	} finally {
		allowPreflight.resolve();
		await Promise.allSettled([startup, replacement]);
		commitSpy.mockRestore();
	}
});

test("interactive startup refreshes and applies an unknown default profile when it appears in the catalog", async () => {
	const profile: ModelProfileDefinition = {
		name: "newly-cataloged-profile",
		requiredProviders: ["profile-provider"],
		modelMapping: { default: "profile-provider/default" },
		source: "user",
	};
	const session = fakeSession(model("fallback-provider", "provisional"));
	const events: string[] = [];
	const base = fakeRegistry([], { profilesAfterCatalogRefresh: [profile] });
	const authStorage = {
		reload: vi.fn(async () => {
			events.push("auth");
		}),
		hasRuntimeApiKey: () => false,
		hasLiteralConfigApiKey: () => false,
		hasSessionCredentialUnavailable: () => false,
	};
	const registry = {
		...base,
		authStorage,
		async refresh(strategy?: string, credentialSessionId?: string) {
			events.push("models");
			await base.refresh(strategy, credentialSessionId);
		},
		async refreshModelPresetProfilesFromRegistry() {
			events.push("profiles");
			await base.refreshModelPresetProfilesFromRegistry();
		},
	};

	const result = await applyStartupModelProfilesForRoot({
		session,
		settings: Settings.isolated({ "modelProfile.default": profile.name }),
		modelRegistry: registry as never,
		parsedArgs: {},
		isInteractive: true,
		hasInteractiveTerminal: true,
		initialMessage: undefined,
		initialMessages: [],
		resumeAction: undefined,
	});

	expect(events).toEqual(["auth", "profiles", "models"]);
	expect(result.recoverableErrors).toEqual([]);
	expect(session.model).toMatchObject({ provider: "profile-provider", id: "default" });
	expect(session.getUnavailableModelProfile()).toBeUndefined();
	expect(base.refreshInBackgroundCalls).toEqual([]);
});

test("interactive resume honors a runtime API key over an unavailable pin for the default profile", async () => {
	const profile: ModelProfileDefinition = {
		name: "pinned-default-runtime-key",
		requiredProviders: ["profile-provider"],
		modelMapping: { default: "profile-provider/default" },
		source: "user",
	};
	const session = fakeSession(null);
	const settings = Settings.isolated({ "modelProfile.default": profile.name });
	const getApiKeyForProvider = vi.fn(async () => "runtime-key");
	const registry = {
		...fakeRegistry([profile]),
		getApiKeyForProvider,
		authStorage: {
			hasRuntimeApiKey: (provider: string) => provider === "profile-provider",
			hasLiteralConfigApiKey: () => false,
			hasSessionCredentialUnavailable: (provider: string, scope: string) =>
				provider === "profile-provider" && scope === session.credentialSessionId,
		},
	};
	const result = await applyStartupModelProfilesForRoot({
		session,
		settings,
		modelRegistry: registry as never,
		parsedArgs: { resume: "saved-session" },
		isInteractive: true,
		hasInteractiveTerminal: true,
		initialMessage: undefined,
		initialMessages: [],
		resumeAction: undefined,
	});
	expect(result.recoverableErrors).toEqual([]);
	expect(getApiKeyForProvider).toHaveBeenCalled();
	expect(session.model?.provider).toBe("profile-provider");
});

test("input-free interactive startup reports a stale persisted default without changing it", async () => {
	const session = fakeSession(null);
	const settings = Settings.isolated({ "modelProfile.default": "deleted-profile" });
	const registry = fakeRegistry([]);

	const result = await applyStartupModelProfilesForRoot({
		session,
		settings,
		modelRegistry: registry as never,
		parsedArgs: {},
		isInteractive: true,
		hasInteractiveTerminal: true,
		initialMessage: undefined,
		initialMessages: [],
		resumeAction: undefined,
	});

	expect(result.recoverableErrors).toHaveLength(1);
	expect(result.recoverableErrors[0]).toContain("modelProfile.default is stale");
	expect(result.recoverableErrors[0]).toContain('unknown model profile "deleted-profile"');
	expect(result.recoverableErrors[0]).toContain("gjc config reset modelProfile.default");
	expect(result.recoverableErrors[0]).toContain(".gjc/config.yml");
	expect(result.recoverableErrors[0]).toContain(".gjc/settings.json");
	expect(settings.get("modelProfile.default")).toBe("deleted-profile");
	expect(session.setModelTemporaryCalls).toEqual([]);
	expect(session.model).toBeUndefined();
	expect(registry.refreshCalls).toEqual(["online-if-uncached"]);
	expect(registry.profileCatalogRefreshCalls).toEqual(["refreshModelPresetProfilesFromRegistry"]);
});

test("input-free interactive startup recovers when the online profile catalog is unavailable", async () => {
	const session = fakeSession(null);
	const settings = Settings.isolated({ "modelProfile.default": "deleted-profile" });
	const registry = fakeRegistry([], { profileCatalogRefreshError: new Error("offline") });

	const result = await applyStartupModelProfilesForRoot({
		session,
		settings,
		modelRegistry: registry as never,
		parsedArgs: {},
		isInteractive: true,
		hasInteractiveTerminal: true,
		initialMessage: undefined,
		initialMessages: [],
		resumeAction: undefined,
	});

	expect(result.recoverableErrors).toHaveLength(1);
	expect(result.recoverableErrors[0]).toContain("online profile catalog could not be refreshed");
	expect(settings.get("modelProfile.default")).toBe("deleted-profile");
	expect(session.model).toBeUndefined();
	expect(registry.profileCatalogRefreshCalls).toEqual(["refreshModelPresetProfilesFromRegistry"]);
});

test("bare resume picker can recover a stale default when opening an idle session", async () => {
	const session = fakeSession(null);
	const registry = fakeRegistry([]);
	const result = await applyStartupModelProfilesForRoot({
		session,
		settings: Settings.isolated({ "modelProfile.default": "deleted-profile" }),
		modelRegistry: registry as never,
		parsedArgs: { resume: true },
		isInteractive: true,
		hasInteractiveTerminal: true,
		initialMessage: undefined,
		initialMessages: [],
		resumeAction: "open-idle",
	});

	expect(result.recoverableErrors).toHaveLength(1);
	expect(result.recoverableErrors[0]).toContain("modelProfile.default is stale");
	expect(registry.profileCatalogRefreshCalls).toEqual(["refreshModelPresetProfilesFromRegistry"]);
});

test.each([
	["noninteractive print", false, true, undefined, [], undefined, {}],
	["redirected terminal", true, false, undefined, [], undefined, {}],
	["startup prompt", true, true, "hello", [], undefined, {}],
	["automatic continuation", true, true, undefined, [], "continue-tail", { continue: true }],
	["direct --continue", true, true, undefined, [], undefined, { continue: true }],
	["direct --resume <id>", true, true, undefined, [], undefined, { resume: "session-1" }],
	["--fork", true, true, undefined, [], undefined, { fork: "session-1" }],
] as const)("stale default stays fatal for %s", async (_name, isInteractive, hasInteractiveTerminal, initialMessage, initialMessages, resumeAction, parsedArgs) => {
	const exit = new Error("exit 1");
	const exitSpy = spyOn(process, "exit").mockImplementation((() => {
		throw exit;
	}) as never);
	const stderrSpy = spyOn(process.stderr, "write").mockImplementation((() => true) as never);
	try {
		await expect(
			applyStartupModelProfilesForRoot({
				session: fakeSession(),
				settings: Settings.isolated({ "modelProfile.default": "deleted-profile" }),
				modelRegistry: fakeRegistry([]) as never,
				parsedArgs,
				isInteractive,
				hasInteractiveTerminal,
				initialMessage,
				initialMessages,
				resumeAction,
			}),
		).rejects.toBe(exit);
		expect(exitSpy).toHaveBeenCalledWith(1);
	} finally {
		stderrSpy.mockRestore();
		exitSpy.mockRestore();
	}
});

test("registry errors are not mistaken for a stale default", async () => {
	const exit = new Error("exit 1");
	const exitSpy = spyOn(process, "exit").mockImplementation((() => {
		throw exit;
	}) as never);
	const stderr: string[] = [];
	const stderrSpy = spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
		stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
		return true;
	}) as never);
	try {
		await expect(
			applyStartupModelProfilesForRoot({
				session: fakeSession(),
				settings: Settings.isolated({ "modelProfile.default": "deleted-profile" }),
				modelRegistry: {
					...fakeRegistry([]),
					getError: () => new Error("invalid models.yml"),
					withConsumerLease: async <T>(body: () => T | Promise<T>): Promise<T> => await body(),
				} as never,
				parsedArgs: {},
				isInteractive: true,
				hasInteractiveTerminal: true,
				initialMessage: undefined,
				initialMessages: [],
				resumeAction: undefined,
			}),
		).rejects.toBe(exit);
		expect(exitSpy).toHaveBeenCalledWith(1);
		expect(stderr.join("")).toContain("model profile registry is unavailable");
	} finally {
		stderrSpy.mockRestore();
		exitSpy.mockRestore();
	}
});

test("explicit --mpreset remains invalid even when a stale default is recoverable", async () => {
	const exit = new Error("exit 1");
	const exitSpy = spyOn(process, "exit").mockImplementation((() => {
		throw exit;
	}) as never);
	const stderr: string[] = [];
	const stderrSpy = spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
		stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
		return true;
	}) as never);
	try {
		await expect(
			applyStartupModelProfilesForRoot({
				session: fakeSession(),
				settings: Settings.isolated({ "modelProfile.default": "deleted-profile" }),
				modelRegistry: fakeRegistry([]) as never,
				parsedArgs: { mpreset: "unknown-explicit" },
				isInteractive: true,
				hasInteractiveTerminal: true,
				initialMessage: undefined,
				initialMessages: [],
				resumeAction: undefined,
			}),
		).rejects.toBe(exit);
		expect(exitSpy).toHaveBeenCalledWith(1);
		expect(stderr.join("")).toContain('Unknown model profile "unknown-explicit"');
	} finally {
		stderrSpy.mockRestore();
		exitSpy.mockRestore();
	}
});

test("explicit --mpreset activates a healthy profile despite a stale default", async () => {
	const session = fakeSession();
	const settings = Settings.isolated({ "modelProfile.default": "deleted-profile" });
	const registry = fakeRegistry([
		{
			name: "healthy-profile",
			requiredProviders: ["profile-provider"],
			modelMapping: { default: "profile-provider/default:medium" },
			source: "user",
		},
	]);
	const stderr: string[] = [];
	const stderrSpy = spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
		stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
		return true;
	}) as never);
	try {
		await applyStartupModelProfilesOrExit({
			session,
			settings,
			modelRegistry: registry as never,
			parsedArgs: { mpreset: "healthy-profile" },
		});
		expect(stderr.join("")).toContain("Warning: Configured modelProfile.default is stale");
		expect(session.model?.provider).toBe("profile-provider");
		expect(session.model?.id).toBe("default");
		expect(settings.get("modelProfile.default")).toBe("deleted-profile");
	} finally {
		stderrSpy.mockRestore();
	}
});

test("explicit --model skips a stale default and retains CLI precedence", async () => {
	const session = fakeSession();
	const settings = Settings.isolated({ "modelProfile.default": "deleted-profile" });
	const stderr: string[] = [];
	const stderrSpy = spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
		stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
		return true;
	}) as never);
	try {
		await applyStartupModelProfilesOrExit({
			session,
			settings,
			modelRegistry: fakeRegistry([]) as never,
			parsedArgs: { model: "cli-provider/explicit" },
			startupModel: model("cli-provider", "explicit"),
		});
		expect(stderr.join("")).toContain("Warning: Configured modelProfile.default is stale");
		expect(session.model?.provider).toBe("cli-provider");
		expect(session.model?.id).toBe("explicit");
	} finally {
		stderrSpy.mockRestore();
	}
});

test("cached unknown persisted default is retried after profile-catalog refresh", async () => {
	const session = fakeSession();
	const profile: ModelProfileDefinition = {
		name: "restored-profile",
		requiredProviders: ["profile-provider"],
		modelMapping: { default: "profile-provider/default:medium" },
		source: "user",
	};
	const registry = fakeRegistry([], { profilesAfterCatalogRefresh: [profile] });
	const result = await applyStartupModelProfilesForRoot({
		session,
		settings: Settings.isolated({ "modelProfile.default": "restored-profile" }),
		modelRegistry: registry as never,
		parsedArgs: {},
		isInteractive: true,
		hasInteractiveTerminal: true,
		initialMessage: undefined,
		initialMessages: [],
		resumeAction: undefined,
	});
	// The refreshed persisted default applies rather than being reported as stale.
	expect(result.recoverableErrors).toEqual([]);
	expect(registry.refreshCalls).toEqual(["online-if-uncached"]);
	expect(registry.profileCatalogRefreshCalls).toEqual(["refreshModelPresetProfilesFromRegistry"]);
	expect(registry.refreshOrder).toEqual(["profiles", "models"]);
	expect(session.committedModelSelections).toHaveLength(1);
	expect(session.model?.provider).toBe("profile-provider");
	expect(session.model?.id).toBe("default");
});

test("root startup recovers a missing credential only for an input-free interactive route", async () => {
	const session = fakeSession();
	const settings = Settings.isolated({ "modelProfile.default": "codex-medium" });
	const registry = {
		...fakeRegistry([
			{
				name: "codex-medium",
				requiredProviders: ["openai-codex"],
				modelMapping: { default: "openai-codex/default:high" },
				source: "user",
			},
		]),
		getApiKeyForProvider: async () => undefined,
	} as never;

	const result = await applyStartupModelProfilesForRoot({
		session,
		settings,
		modelRegistry: registry,
		parsedArgs: {},
		startupModel: undefined,
		startupThinkingLevel: undefined,
		isInteractive: true,
		hasInteractiveTerminal: true,
		initialMessage: undefined,
		initialMessages: [],
		resumeAction: undefined,
	});

	expect(result.recoverableErrors).toEqual([
		expect.stringContaining('Model profile "codex-medium" requires credentials for: openai-codex'),
	]);
});

test("root startup recovers when a persisted bare alias loses its last credential", async () => {
	const session = fakeSession();
	const settings = Settings.isolated({ "modelProfile.default": "bare-default" });
	const registry = {
		...fakeRegistry([
			{
				name: "bare-default",
				requiredProviders: [],
				modelMapping: { default: "default" },
				source: "user",
			},
		]),
		getApiKeyForProvider: async () => undefined,
		resolveCanonicalModel: () => undefined,
		getCanonicalVariants: () => [],
		getCanonicalId: () => undefined,
	} as never;

	const result = await applyStartupModelProfilesForRoot({
		session,
		settings,
		modelRegistry: registry,
		parsedArgs: {},
		startupModel: undefined,
		startupThinkingLevel: undefined,
		isInteractive: true,
		hasInteractiveTerminal: true,
		initialMessage: undefined,
		initialMessages: [],
		resumeAction: undefined,
	});

	expect(result.recoverableErrors).toEqual([
		expect.stringContaining('Model profile "bare-default" requires credentials for: profile-provider'),
	]);
});

test.each([
	["redirected terminal", true, false, undefined, [], undefined],
	["print or text", false, true, undefined, [], undefined],
	["explicit prompt", true, true, "hello", [], undefined],
	["positional or slash input", true, true, undefined, ["do work"], undefined],
	["image-only input", true, true, "", [], undefined],
	["automatic resume continuation", true, true, undefined, [], "continue-tail"],
] as const)("root startup keeps %s credential failures fatal", async (_name, isInteractive, hasInteractiveTerminal, initialMessage, initialMessages, resumeAction) => {
	const session = fakeSession();
	const settings = Settings.isolated({ "modelProfile.default": "codex-medium" });
	const registry = {
		...fakeRegistry([
			{
				name: "codex-medium",
				requiredProviders: ["openai-codex"],
				modelMapping: { default: "openai-codex/default:high" },
				source: "user",
			},
		]),
		getApiKeyForProvider: async () => undefined,
	} as never;
	const exit = new Error("exit 1");
	const exitSpy = spyOn(process, "exit").mockImplementation((() => {
		throw exit;
	}) as never);
	const stderrSpy = spyOn(process.stderr, "write").mockImplementation((() => true) as never);
	try {
		await expect(
			applyStartupModelProfilesForRoot({
				session,
				settings,
				modelRegistry: registry,
				parsedArgs: {},
				startupModel: undefined,
				startupThinkingLevel: undefined,
				isInteractive,
				hasInteractiveTerminal,
				initialMessage,
				initialMessages,
				resumeAction,
			}),
		).rejects.toBe(exit);
	} finally {
		stderrSpy.mockRestore();
		exitSpy.mockRestore();
	}
});

test("recoverable blocked default still applies healthy --mpreset and explicit CLI override", async () => {
	const explicitModel = model("cli-provider", "explicit");
	const session = fakeSession(explicitModel);
	const settings = Settings.isolated({ "modelProfile.default": "blocked-default" });
	const registry = {
		...fakeRegistry([
			{
				name: "blocked-default",
				requiredProviders: ["blocked-provider"],
				modelMapping: { default: "blocked-provider/default:medium" },
				source: "user",
			},
			{
				name: "healthy-session",
				requiredProviders: ["profile-provider"],
				modelMapping: { default: "profile-provider/default:high" },
				source: "user",
			},
		]),
		getApiKeyForProvider: async (provider: string) => (provider === "blocked-provider" ? undefined : "key"),
	} as never;

	const result = await applyStartupModelProfilesForRoot({
		session,
		settings,
		modelRegistry: registry,
		parsedArgs: { mpreset: "healthy-session", model: "cli-provider/explicit", thinking: ThinkingLevel.Low },
		startupModel: explicitModel,
		startupThinkingLevel: ThinkingLevel.Low,
		isInteractive: true,
		hasInteractiveTerminal: true,
		initialMessage: undefined,
		initialMessages: [],
		resumeAction: undefined,
	});

	expect(result.recoverableErrors).toHaveLength(1);
	expect(
		session.modelSelectionCalls.map(call => `${call.model.provider}/${call.model.id}:${call.thinkingLevel}`),
	).toEqual(["profile-provider/default:high", "cli-provider/explicit:low"]);
});

test("recoverable blocked --mpreset still reapplies explicit CLI override after a healthy default", async () => {
	const explicitModel = model("cli-provider", "explicit");
	const session = fakeSession(explicitModel);
	const settings = Settings.isolated({ "modelProfile.default": "healthy-default" });
	const registry = {
		...fakeRegistry([
			{
				name: "healthy-default",
				requiredProviders: ["profile-provider"],
				modelMapping: { default: "profile-provider/default:medium" },
				source: "user",
			},
			{
				name: "blocked-session",
				requiredProviders: ["blocked-provider"],
				modelMapping: { default: "blocked-provider/default:high" },
				source: "user",
			},
		]),
		getApiKeyForProvider: async (provider: string) => (provider === "blocked-provider" ? undefined : "key"),
	} as never;

	const result = await applyStartupModelProfilesForRoot({
		session,
		settings,
		modelRegistry: registry,
		parsedArgs: { mpreset: "blocked-session", model: "cli-provider/explicit", thinking: ThinkingLevel.XHigh },
		startupModel: explicitModel,
		startupThinkingLevel: ThinkingLevel.XHigh,
		isInteractive: true,
		hasInteractiveTerminal: true,
		initialMessage: undefined,
		initialMessages: [],
		resumeAction: undefined,
	});

	expect(result.recoverableErrors).toHaveLength(1);
	expect(
		session.modelSelectionCalls.map(call => `${call.model.provider}/${call.model.id}:${call.thinkingLevel}`),
	).toEqual(["profile-provider/default:medium", "cli-provider/explicit:xhigh"]);
});

test("retrying a recovered default preserves explicit --mpreset precedence", async () => {
	const settings = Settings.isolated({ "modelProfile.default": "blocked-default" });
	const session = fakeSession();
	let defaultCredentialAvailable = false;
	const base = fakeRegistry(
		[
			{
				name: "blocked-default",
				requiredProviders: ["blocked-provider"],
				modelMapping: { default: "blocked-provider/default" },
				source: "user",
			},
			{
				name: "healthy-session",
				requiredProviders: ["cli-provider"],
				modelMapping: { default: "cli-provider/explicit" },
				source: "user",
			},
		],
		{ modelsAfterRefresh: [model("blocked-provider", "default"), model("cli-provider", "explicit")] },
	);
	const authStorage = {
		reload: vi.fn(async () => {
			defaultCredentialAvailable = true;
		}),
		hasRuntimeApiKey: (provider: string) => provider === "blocked-provider" && defaultCredentialAvailable,
		hasLiteralConfigApiKey: () => false,
		hasSessionCredentialUnavailable: () => false,
	};
	const registry = {
		...base,
		authStorage,
		getApiKeyForProvider: async (provider: string) =>
			provider === "blocked-provider" ? (defaultCredentialAvailable ? "fresh-key" : undefined) : "key",
	};

	const result = await applyStartupModelProfilesForRoot({
		session,
		settings,
		modelRegistry: registry as never,
		parsedArgs: { mpreset: "healthy-session" },
		isInteractive: true,
		hasInteractiveTerminal: true,
		initialMessage: undefined,
		initialMessages: [],
		resumeAction: undefined,
	});

	expect(authStorage.reload).toHaveBeenCalledTimes(1);
	expect(result.recoverableErrors).toEqual([]);
	expect(session.modelSelectionCalls.map(call => `${call.model.provider}/${call.model.id}`)).toEqual([
		"cli-provider/explicit",
		"blocked-provider/default",
		"cli-provider/explicit",
	]);
	expect(session.model).toMatchObject({ provider: "cli-provider", id: "explicit" });
});

test("thinking-only startup uses authoritative override semantics", async () => {
	const settings = Settings.isolated();
	const session = fakeSession();

	await applyStartupModelProfiles({
		session,
		settings,
		modelRegistry: fakeRegistry([]) as never,
		parsedArgs: { thinking: ThinkingLevel.High },
		startupModel: undefined,
		startupThinkingLevel: undefined,
	});

	expect(session.setModelTemporaryCalls).toEqual([
		expect.objectContaining({
			model: session.model,
			thinkingLevel: ThinkingLevel.High,
			options: { cause: "startup-override" },
		}),
	]);
});

test("explicit CLI --thinking off overrides a resumed high default without provider effort", async () => {
	const settings = Settings.isolated({
		"modelProfile.default": "default-profile",
		defaultThinkingLevel: ThinkingLevel.High,
	});
	const session = fakeSession();
	const parsedArgs = parseArgs(["--resume", "session-1", "--thinking", "off"]);
	expect(parsedArgs.resume).toBe("session-1");

	await applyStartupModelProfiles({
		session,
		settings,
		modelRegistry: fakeRegistry([
			{
				name: "default-profile",
				requiredProviders: ["profile-provider"],
				modelMapping: { default: "profile-provider/default:medium" },
				source: "user",
			},
		]) as never,
		parsedArgs,
		startupModel: undefined,
		startupThinkingLevel: undefined,
	});

	expect(
		session.modelSelectionCalls.map(call => `${call.model.provider}/${call.model.id}:${call.thinkingLevel}`),
	).toEqual(["profile-provider/default:high", "profile-provider/default:off"]);
	expect(session.thinkingLevel).toBe(ThinkingLevel.Off);
	expect(toReasoningEffort(ThinkingLevel.Off)).toBeUndefined();
});

describe("CLI --thinking contract", () => {
	test("accepts every root thinking level in separate and equals forms", () => {
		for (const level of ROOT_THINKING_LEVELS) {
			expect(parseArgs(["--thinking", level]).thinking).toBe(level);
			expect(parseArgs([`--thinking=${level}`]).thinking).toBe(level);
		}
	});

	test("accepts off unchanged in JSON non-interactive startup", () => {
		expect(parseArgs(["--mode=json", "--print", "--thinking=off", "prompt"])).toMatchObject({
			mode: "json",
			print: true,
			thinking: ThinkingLevel.Off,
			messages: ["prompt"],
		});
	});

	test("keeps off agent-local instead of expanding the provider effort catalog", () => {
		expect(ROOT_THINKING_LEVELS).toEqual([ThinkingLevel.Off, ...THINKING_EFFORTS]);
		expect(new Set<string>(THINKING_EFFORTS).has(ThinkingLevel.Off)).toBe(false);
		expect(toReasoningEffort(ThinkingLevel.Off)).toBeUndefined();
	});

	test("rejects the retired ultra token instead of silently ignoring it", () => {
		expect(() => parseArgs(["--thinking", "ultra"])).toThrow(CliParseError);
		expect(() => parseArgs(["--thinking", "ultra"])).toThrow(
			/Invalid --thinking level "ultra".*off, minimal, low, medium, high, xhigh, max/,
		);
	});

	test("rejects inherit and unknown tokens with the advertised levels", () => {
		for (const rawThinking of ["inherit", "ludicrous"]) {
			expect(() => parseArgs(["--thinking", rawThinking])).toThrow(CliParseError);
			expect(() => parseArgs(["--thinking", rawThinking])).toThrow(
				`Invalid --thinking level "${rawThinking}". Expected one of: ${ROOT_THINKING_LEVELS.join(", ")}`,
			);
		}
	});

	test("rejects a bare --thinking with no value", () => {
		expect(() => parseArgs(["--thinking"])).toThrow(CliParseError);
		expect(() => parseArgs(["--thinking"])).toThrow(/--thinking requires <level>/);
	});

	test("rejects --thinking when the next token is another flag", () => {
		// Pre-#3200 residual: `i + 1 < args.length` alone treated `-p` as the level.
		expect(() => parseArgs(["--thinking", "-p", "hi"])).toThrow(CliParseError);
		expect(() => parseArgs(["--thinking", "-p", "hi"])).toThrow(/--thinking requires <level>/);
	});

	test("rejects an empty --thinking= value", () => {
		expect(() => parseArgs(["--thinking="])).toThrow(CliParseError);
	});

	test("rejects duplicate thinking flags instead of applying order-dependent precedence", () => {
		for (const args of [
			["--thinking", "off", "--thinking", "off"],
			["--thinking=high", "--thinking=off"],
		]) {
			expect(() => parseArgs(args)).toThrow("--thinking can only be specified once");
		}
	});
});
