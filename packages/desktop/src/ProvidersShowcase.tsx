import type {
	DesktopAuthAccount,
	DesktopAuthProvider,
	DesktopAuthState,
	DesktopImportCandidate,
	DesktopModel,
	DesktopProviderPreset,
} from "@gajae-code/desktop-host/protocol";
import { useState } from "react";
import { Button, Composer, Modal } from "./components";
import { type MessageKey, t } from "./i18n/showcase";
import { providerErrorText } from "./ProviderMethods";
import { ProviderOnboardingNotice } from "./ProviderOnboardingNotice";
import { type ProviderKeyState, ProvidersPanel, ProvidersSummary } from "./ProvidersPanel";
import {
	type CustomProviderDraft,
	normalizeApiKeyDraft,
	type ProviderAccountsState,
	type ProviderCustomState,
	type ProviderEndpointState,
	type ProviderImportState,
	type ProviderPresetsState,
	type ProviderTool,
	projectProviders,
	visibleFlow,
} from "./provider-status";

// Every id below is a design fixture; nothing here reaches the host, the SDK or a provider.
const fixtureProvider = (
	id: string,
	name: MessageKey | null,
	overrides: Partial<DesktopAuthProvider> = {},
): DesktopAuthProvider => ({
	id,
	name: name ? t(name) : id,
	configured: false,
	stored: false,
	credentialKinds: [],
	canSignIn: true,
	canStoreKey: true,
	...overrides,
});

const keyMethod = { required: true, validates: true, envVars: ["DESIGN_EXAMPLE_API_KEY"] };

function fixtureProviders(): DesktopAuthProvider[] {
	return [
		fixtureProvider("design-ready", "providers.showcaseNameReady", {
			category: "api-key",
			configured: true,
			stored: true,
			credentialKinds: ["api_key"],
			canSignIn: false,
			methods: { apiKey: keyMethod },
		}),
		fixtureProvider("design-subscription", "providers.showcaseNameSubscription", {
			category: "subscription",
			configured: true,
			stored: true,
			credentialKinds: ["oauth"],
			methods: { signIn: { kind: "browser" }, apiKey: { ...keyMethod, validates: false, replacesSignIn: true } },
		}),
		fixtureProvider("design-local-gateway", "providers.showcaseNameGateway", {
			category: "gateway",
			configured: true,
		}),
		fixtureProvider("design-configured-outside", "providers.showcaseNameOutside", {
			category: "cloud",
			configured: true,
		}),
		fixtureProvider("design-korean-gateway", "providers.showcaseNameKorean", { category: "gateway" }),
		fixtureProvider("design-key-only", null, { category: "api-key", canSignIn: false }),
		fixtureProvider("design-browser-sign-in", "providers.showcaseNameBrowser", {
			category: "subscription",
			canStoreKey: false,
		}),
		fixtureProvider("design-code-fallback", "providers.showcaseNameFallback", {
			category: "subscription",
			canStoreKey: false,
			methods: { signIn: { kind: "browser", manualCodeFallback: true } },
		}),
		fixtureProvider("design-device", "providers.showcaseNameDevice", {
			category: "subscription",
			canStoreKey: false,
			methods: { signIn: { kind: "device" } },
		}),
		fixtureProvider("design-key-page", "providers.showcaseNameKeyPage", {
			category: "api-key",
			methods: { signIn: { kind: "key-page" }, apiKey: { ...keyMethod, replacesSignIn: true } },
		}),
		fixtureProvider("design-cloud-gateway", "providers.showcaseNameEndpoint", {
			category: "gateway",
			canSignIn: false,
			methods: {
				apiKey: { ...keyMethod, validates: false },
				endpoint: {
					fields: [
						{ id: "accountId", label: t("providers.showcaseFieldAccount"), required: true, kind: "text" },
						{
							id: "baseUrl",
							label: t("providers.showcaseFieldAddress"),
							required: false,
							kind: "url",
							placeholder: "https://gateway.example.invalid/v1",
							envVar: "DESIGN_EXAMPLE_BASE_URL",
						},
					],
				},
			},
		}),
		fixtureProvider("design-local-server", "providers.showcaseNameLocal", {
			category: "local",
			methods: {
				keyless: true,
				signIn: { kind: "key-page" },
				apiKey: { required: false, validates: false, envVars: ["DESIGN_EXAMPLE_LOCAL_KEY"] },
				endpoint: {
					fields: [
						{
							id: "baseUrl",
							label: t("providers.showcaseFieldAddress"),
							required: false,
							kind: "url",
							placeholder: "http://127.0.0.1:11434",
						},
					],
				},
			},
		}),
		fixtureProvider("design-local-missing", "providers.showcaseNameLocalMissing", {
			category: "local",
			canSignIn: false,
			canStoreKey: false,
			methods: { keyless: true },
		}),
		// A stopped server with an address field: where a saved address that didn't answer shows.
		fixtureProvider("design-local-unreachable", "providers.showcaseNameLocalUnreachable", {
			category: "local",
			canSignIn: false,
			canStoreKey: false,
			methods: {
				keyless: true,
				endpoint: {
					fields: [
						{
							id: "baseUrl",
							label: t("providers.showcaseFieldAddress"),
							required: false,
							kind: "url",
							placeholder: "http://127.0.0.1:8080",
						},
					],
				},
			},
		}),
		fixtureProvider("design-cloud-profile", "providers.showcaseNameCloudProfile", {
			category: "cloud",
			canSignIn: false,
			canStoreKey: false,
			methods: { external: { hint: t("providers.showcaseExternalHint") } },
		}),
		fixtureProvider("design-search", "providers.showcaseNameSearch", {
			category: "search-tool",
			canSignIn: false,
		}),
		fixtureProvider(
			"design-provider-with-a-deliberately-long-identifier-for-wrapping-checks",
			"providers.showcaseNameLong",
			{ category: "api-key" },
		),
		...Array.from({ length: 18 }, (_, index) => ({
			...fixtureProvider(`design-example-${String(index + 1).padStart(2, "0")}`, null, {
				category: index % 2 ? ("api-key" as const) : ("gateway" as const),
			}),
			name: t("providers.showcaseNameNumbered", { index: String(index + 1).padStart(2, "0") }),
		})),
	];
}

const fixtureModels: DesktopModel[] = [
	...["alpha", "beta", "gamma"].map(id => ["design-ready", id]),
	["design-configured-outside", "delta"],
	["design-local-server", "local-epsilon"],
].map(([provider, id]) => ({
	id: `${provider}/${id}`,
	name: `Design ${id}`,
	provider: provider!,
	contextWindow: 128000,
	reasoning: false,
	thinking: { options: [] },
}));

const flowId = "DESIGN-ONLY-flow";
const flow = (provider: string, status: DesktopAuthState["status"], extra: Partial<DesktopAuthState> = {}) => ({
	id: flowId,
	provider,
	status,
	...extra,
});

interface FixtureState {
	label: MessageKey;
	group: "list" | "detail" | "flow" | "setup";
	selected?: string;
	/** What the selected fixture provider reports in this state, over its listed values. */
	patch?: Partial<DesktopAuthProvider>;
	tool?: ProviderTool;
	query?: string;
	loaded?: boolean;
	loadError?: boolean;
	disconnected?: boolean;
	busy?: boolean;
	flow?: DesktopAuthState;
	keyState?: ProviderKeyState;
	accounts?: ProviderAccountsState;
	endpoint?: ProviderEndpointState;
	importState?: ProviderImportState;
	presets?: ProviderPresetsState;
	customState?: ProviderCustomState;
	customDraft?: CustomProviderDraft;
}

const fixtureAccounts: DesktopAuthAccount[] = [
	{
		id: "DESIGN-ONLY-account-1",
		kind: "oauth",
		label: "design.person@example.invalid",
		active: true,
		removable: true,
	},
	{ id: "DESIGN-ONLY-account-2", kind: "oauth", label: "Design Example Team", active: false, removable: true },
];

const fixtureCandidates: DesktopImportCandidate[] = [
	{
		id: "DESIGN-ONLY-import-1",
		provider: "design-subscription",
		origin: "claude-code-keychain",
		label: t("providers.showcaseImportLabelOne"),
		kind: "oauth",
	},
	{
		id: "DESIGN-ONLY-import-2",
		provider: "design-browser-sign-in",
		origin: "codex-file",
		label: t("providers.showcaseImportLabelTwo"),
		kind: "oauth",
	},
	{
		id: "DESIGN-ONLY-import-3",
		provider: "design-key-page",
		origin: "kiro-cli-social",
		label: t("providers.showcaseImportLabelThree"),
		kind: "oauth",
		expired: true,
	},
];

function fixturePresets(): DesktopProviderPreset[] {
	return [
		{
			id: "design-preset-gateway",
			name: t("providers.showcasePresetGateway"),
			description: t("providers.showcasePresetGatewayDescription"),
			compatibility: "openai",
			baseUrl: "https://gateway.example.invalid/v1",
			requiresBaseUrl: false,
			needsKey: true,
			keyStored: false,
			provider: "design-preset-gateway",
			configured: false,
			configuredBaseUrl: null,
		},
		{
			id: "design-preset-proxy",
			name: t("providers.showcasePresetProxy"),
			description: t("providers.showcasePresetProxyDescription"),
			compatibility: "openai",
			baseUrl: null,
			requiresBaseUrl: true,
			needsKey: true,
			keyStored: false,
			provider: "design-preset-proxy",
			configured: false,
			configuredBaseUrl: null,
		},
		{
			id: "design-preset-local",
			name: t("providers.showcasePresetLocal"),
			description: t("providers.showcasePresetLocalDescription"),
			compatibility: "anthropic",
			baseUrl: "http://127.0.0.1:8080",
			requiresBaseUrl: false,
			needsKey: false,
			keyStored: false,
			provider: "design-preset-local",
			configured: true,
			configuredBaseUrl: null,
		},
		{
			id: "design-preset-saved-key",
			name: t("providers.showcasePresetSavedKey"),
			description: t("providers.showcasePresetSavedKeyDescription"),
			compatibility: "openai",
			baseUrl: "https://saved-key.example.invalid/v1",
			requiresBaseUrl: false,
			needsKey: false,
			keyStored: true,
			provider: "design-preset-saved-key",
			configured: true,
			configuredBaseUrl: null,
		},
	];
}

function fixtureStates(): FixtureState[] {
	const signInUrl = "https://sign-in.example.invalid/oauth/authorize?client_id=design-only&state=fixture";
	const korean = "design-korean-gateway";
	return [
		{ label: "providers.showcaseStateLoading", group: "list", loaded: false },
		{ label: "providers.showcaseStateLoadError", group: "list", loaded: false, loadError: true },
		{ label: "providers.showcaseStateDisconnected", group: "list", disconnected: true },
		{
			label: "providers.showcaseStatePopulated",
			group: "list",
			flow: flow("design-browser-sign-in", "authorizing"),
		},
		{ label: "providers.showcaseStateNoMatch", group: "list", query: "no-such-provider" },
		{ label: "providers.showcaseStateKoreanSearch", group: "list", query: "게이트웨이" },
		{ label: "providers.showcaseStateBoth", group: "detail", selected: korean },
		{ label: "providers.showcaseStateKeyOnly", group: "detail", selected: "design-key-only" },
		{
			label: "providers.showcaseStateSetupLink",
			group: "detail",
			selected: "design-key-only",
			patch: { docsUrl: "https://console.design-example.invalid/settings/keys" },
		},
		{
			label: "providers.showcaseStateExternalSetupLink",
			group: "detail",
			selected: "design-cloud-profile",
			patch: { docsUrl: "https://docs.design-example.invalid/cli" },
		},
		{
			label: "providers.showcaseStateConnected",
			group: "detail",
			selected: "design-ready",
			accounts: {
				provider: "design-ready",
				status: "ready",
				accounts: [
					{ id: "DESIGN-ONLY-key", kind: "api_key", label: "API key …9f3a", active: true, removable: true },
				],
			},
		},
		{ label: "providers.showcaseStateExternal", group: "detail", selected: "design-local-gateway" },
		{ label: "providers.showcaseStateExternalModels", group: "detail", selected: "design-configured-outside" },
		// A key saved for another address: in the store, listed under Accounts, not in effect here.
		{
			label: "providers.showcaseStateStoredUnused",
			group: "detail",
			selected: "design-cloud-gateway",
			patch: { stored: true, credentialKinds: ["api_key"] },
			accounts: {
				provider: "design-cloud-gateway",
				status: "ready",
				accounts: [
					{ id: "DESIGN-ONLY-key", kind: "api_key", label: "API key …9f3a", active: true, removable: true },
				],
			},
		},
		// A provider gjc no longer signs in to, listed only so its saved account can be removed.
		{
			label: "providers.showcaseStateRemovalOnly",
			group: "detail",
			selected: "design-browser-sign-in",
			patch: {
				methods: {},
				stored: true,
				credentialKinds: ["oauth"],
				canSignIn: false,
				canStoreKey: false,
				removalOnly: true,
			},
			accounts: {
				provider: "design-browser-sign-in",
				status: "ready",
				accounts: [
					{ id: "DESIGN-ONLY-retired", kind: "oauth", label: "design@example.com", active: true, removable: true },
				],
			},
		},
		{
			label: "providers.showcaseStatePasteOnlyHint",
			group: "detail",
			selected: "design-browser-sign-in",
			patch: { methods: { signIn: { kind: "browser", manualCodeOnly: true } } },
		},
		// A local server set up to send no key while its stored key is in effect for the address.
		{
			label: "providers.showcaseStateKeylessWithKey",
			group: "detail",
			selected: "design-local-server",
			patch: { configured: true, stored: true, credentialKinds: ["api_key"] },
			endpoint: {
				provider: "design-local-server",
				status: "ready",
				endpoint: {
					provider: "design-local-server",
					values: { baseUrl: "http://127.0.0.1:11434" },
					source: { baseUrl: "models.yml" },
					keyless: true,
				},
			},
		},
		{ label: "providers.showcaseStateStarting", group: "flow", selected: korean, flow: flow(korean, "authorizing") },
		{
			label: "providers.showcaseStateBrowser",
			group: "flow",
			selected: korean,
			flow: flow(korean, "authorizing", { url: signInUrl }),
		},
		{
			label: "providers.showcaseStateCode",
			group: "flow",
			selected: korean,
			flow: flow(korean, "waiting", {
				url: "https://sign-in.example.invalid/device",
				verificationCode: "WDJB-MJHT",
				instructions: "Verification code: WDJB-MJHT",
			}),
		},
		{
			label: "providers.showcaseStateInsecure",
			group: "flow",
			selected: korean,
			flow: flow(korean, "authorizing", { url: "http://sign-in.example.invalid/authorize" }),
		},
		{
			label: "providers.showcaseStatePrompt",
			group: "flow",
			selected: korean,
			flow: flow(korean, "waiting", {
				url: signInUrl,
				prompt: { id: "DESIGN-ONLY-prompt", message: t("providers.showcasePromptMessage") },
			}),
		},
		{
			label: "providers.showcaseStatePromptEmpty",
			group: "flow",
			selected: korean,
			flow: flow(korean, "waiting", {
				prompt: {
					id: "DESIGN-ONLY-prompt-empty",
					message: t("providers.showcasePromptEmptyMessage"),
					allowEmpty: true,
				},
			}),
		},
		{
			label: "providers.showcaseStateWarning",
			group: "flow",
			selected: korean,
			flow: flow(korean, "waiting", {
				warning: { id: "DESIGN-ONLY-warning", message: t("providers.showcaseWarningMessage") },
			}),
		},
		{
			label: "providers.showcaseStateFlowConnected",
			group: "flow",
			selected: "design-ready",
			flow: flow("design-ready", "complete"),
		},
		{
			label: "providers.showcaseStateFlowConnectedZero",
			group: "flow",
			selected: "design-subscription",
			flow: flow("design-subscription", "complete"),
		},
		{
			label: "providers.showcaseStateSavedRefresh",
			group: "flow",
			selected: "design-subscription",
			flow: flow("design-subscription", "error", {
				error: t("providers.showcaseSavedRefreshError"),
				catalogRefreshed: false,
			}),
		},
		{
			label: "providers.showcaseStateFailed",
			group: "flow",
			selected: korean,
			flow: flow(korean, "error", { error: t("providers.showcaseFlowError") }),
		},
		{ label: "providers.showcaseStateCancelled", group: "flow", selected: korean, flow: flow(korean, "cancelled") },
		{
			label: "providers.showcaseStateOtherFlow",
			group: "flow",
			selected: korean,
			flow: flow("design-browser-sign-in", "authorizing", { url: signInUrl }),
		},
		{
			label: "providers.showcaseStateKeySaving",
			group: "flow",
			selected: "design-key-only",
			busy: true,
			keyState: { provider: "design-key-only", status: "saving" },
		},
		{
			label: "providers.showcaseStateKeyError",
			group: "flow",
			selected: "design-key-only",
			keyState: { provider: "design-key-only", status: "error", error: t("providers.showcaseKeyError") },
		},
		{
			label: "providers.showcaseStateKeyCommand",
			group: "flow",
			selected: "design-key-only",
			keyState: { provider: "design-key-only", status: "invalid", reason: "command" },
		},
		{
			label: "providers.showcaseStateKeySaved",
			group: "flow",
			selected: "design-ready",
			keyState: { provider: "design-ready", status: "saved", catalogRefreshed: true },
		},
		{ label: "providers.showcaseStateFuzzySearch", group: "list", query: "dsign locl" },
		{
			label: "providers.showcaseStateAccounts",
			group: "detail",
			selected: "design-subscription",
			accounts: { provider: "design-subscription", status: "ready", accounts: fixtureAccounts },
		},
		{
			label: "providers.showcaseStateAccountsUnavailable",
			group: "detail",
			selected: "design-subscription",
			accounts: {
				provider: "design-subscription",
				status: "error",
				accounts: [],
				error: providerErrorText("unavailable", ""),
				unavailable: true,
			},
		},
		{
			label: "providers.showcaseStateAccountsBroker",
			group: "detail",
			selected: "design-subscription",
			accounts: {
				provider: "design-subscription",
				status: "ready",
				accounts: fixtureAccounts.map(account => ({ ...account, removable: false })),
			},
		},
		{ label: "providers.showcaseStateDevice", group: "detail", selected: "design-device" },
		{ label: "providers.showcaseStateKeyPage", group: "detail", selected: "design-key-page" },
		{ label: "providers.showcaseStateFallbackHint", group: "detail", selected: "design-code-fallback" },
		{
			label: "providers.showcaseStateEndpoint",
			group: "detail",
			selected: "design-cloud-gateway",
			endpoint: {
				provider: "design-cloud-gateway",
				status: "ready",
				endpoint: {
					provider: "design-cloud-gateway",
					values: { accountId: "", baseUrl: "https://gateway.example.invalid/v1" },
					source: { accountId: "default", baseUrl: "env" },
				},
			},
		},
		{ label: "providers.showcaseStateLocalDetected", group: "detail", selected: "design-local-server" },
		{ label: "providers.showcaseStateLocalMissing", group: "detail", selected: "design-local-missing" },
		{ label: "providers.showcaseStateExternalProfile", group: "detail", selected: "design-cloud-profile" },
		{
			label: "providers.showcaseStateCodeFallback",
			group: "flow",
			selected: "design-code-fallback",
			flow: flow("design-code-fallback", "waiting", {
				url: signInUrl,
				prompt: {
					id: "DESIGN-ONLY-prompt-fallback",
					message: t("providers.showcaseFallbackMessage"),
					kind: "code",
					fallback: true,
				},
			}),
		},
		{
			label: "providers.showcaseStateCodePrompt",
			group: "flow",
			selected: korean,
			flow: flow(korean, "waiting", {
				prompt: {
					id: "DESIGN-ONLY-prompt-code",
					message: t("providers.showcaseCodeMessage"),
					placeholder: "123456",
					kind: "code",
				},
			}),
		},
		{
			label: "providers.showcaseStateProgress",
			group: "flow",
			selected: "design-device",
			flow: flow("design-device", "waiting", {
				url: "https://sign-in.example.invalid/device",
				verificationCode: "WDJB-MJHT",
				progress: t("providers.showcaseProgressMessage"),
			}),
		},
		{
			label: "providers.showcaseStateFailedCode",
			group: "flow",
			selected: korean,
			flow: flow(korean, "error", { error: t("providers.showcaseFlowError"), errorCode: "network" }),
		},
		{
			label: "providers.showcaseStateKeyRejected",
			group: "flow",
			selected: "design-ready",
			keyState: {
				provider: "design-ready",
				status: "error",
				error: providerErrorText("invalid_key", t("providers.showcaseNameReady")),
				code: "invalid_key",
			},
		},
		{
			label: "providers.showcaseStateEndpointSaved",
			group: "flow",
			selected: "design-local-server",
			endpoint: { provider: "design-local-server", status: "saved", catalogRefreshed: true },
		},
		{
			label: "providers.showcaseStateEndpointShadowed",
			group: "flow",
			selected: "design-cloud-gateway",
			endpoint: { provider: "design-cloud-gateway", status: "saved", catalogRefreshed: true, shadowedBy: "env" },
		},
		{
			label: "providers.showcaseStateEndpointUnreachable",
			group: "flow",
			selected: "design-local-unreachable",
			endpoint: {
				provider: "design-local-unreachable",
				status: "saved",
				catalogRefreshed: false,
				catalogStatus: "unreachable",
			},
		},
		{
			label: "providers.showcaseStateKeyNeedsAddress",
			group: "flow",
			selected: "design-cloud-gateway",
			keyState: {
				provider: "design-cloud-gateway",
				status: "error",
				error: providerErrorText("credential_origin_required", t("providers.showcaseNameEndpoint")),
				code: "credential_origin_required",
			},
		},
		{
			label: "providers.showcaseStateEndpointKeyRequired",
			group: "flow",
			selected: "design-cloud-gateway",
			endpoint: {
				provider: "design-cloud-gateway",
				status: "saved",
				catalogRefreshed: false,
				catalogStatus: "key_required",
			},
		},
		// A confirmed change while another credential is still in effect at the new address.
		{
			label: "providers.showcaseStateEndpointRebound",
			group: "flow",
			selected: "design-cloud-gateway",
			patch: { configured: true, stored: true, credentialKinds: ["api_key"] },
			endpoint: { provider: "design-cloud-gateway", status: "saved", catalogRefreshed: true, rebound: true },
		},
		{
			label: "providers.showcaseStateEndpointRebind",
			group: "flow",
			selected: "design-cloud-gateway",
			endpoint: {
				provider: "design-cloud-gateway",
				status: "ready",
				// The form shows what the user typed, which is what the question is about.
				endpoint: {
					provider: "design-cloud-gateway",
					values: { accountId: "design-account", baseUrl: "https://other-gateway.example.invalid/v1" },
					source: { accountId: "models.yml", baseUrl: "models.yml" },
				},
				rebind: { accountId: "design-account", baseUrl: "https://other-gateway.example.invalid/v1" },
			},
		},
		{ label: "providers.showcaseStateImportStart", group: "setup", tool: "import" },
		{
			label: "providers.showcaseStateImportFound",
			group: "setup",
			tool: "import",
			importState: { status: "found", candidates: fixtureCandidates },
		},
		{
			label: "providers.showcaseStateImportNone",
			group: "setup",
			tool: "import",
			importState: { status: "found", candidates: [] },
		},
		{
			label: "providers.showcaseStateImportApplied",
			group: "setup",
			tool: "import",
			importState: {
				status: "applied",
				candidates: fixtureCandidates,
				results: [
					{ id: "DESIGN-ONLY-import-1", provider: "design-subscription", outcome: "imported" },
					{ id: "DESIGN-ONLY-import-2", provider: "design-browser-sign-in", outcome: "skipped-existing" },
					{ id: "DESIGN-ONLY-import-3", provider: "design-key-page", outcome: "invalid" },
					{ id: "DESIGN-ONLY-import-4", provider: "design-device", outcome: "unsupported" },
				],
			},
		},
		{
			label: "providers.showcaseStateImportUnavailable",
			group: "setup",
			tool: "import",
			importState: {
				status: "error",
				candidates: [],
				error: providerErrorText("unavailable", ""),
				unavailable: true,
			},
		},
		{
			label: "providers.showcaseStateCustom",
			group: "setup",
			tool: "custom",
			presets: { status: "ready", presets: fixturePresets() },
		},
		{
			label: "providers.showcaseStateCustomAdded",
			group: "setup",
			tool: "custom",
			presets: { status: "ready", presets: fixturePresets() },
			customState: {
				status: "saved",
				source: "custom",
				provider: "design-ready",
				name: t("providers.showcaseNameReady"),
				catalogRefreshed: true,
			},
		},
		{
			label: "providers.showcaseStateCustomUnlisted",
			group: "setup",
			tool: "custom",
			presets: { status: "ready", presets: fixturePresets() },
			customState: {
				status: "saved",
				source: "custom",
				provider: "design-local-gateway",
				name: t("providers.showcaseNameGateway"),
				catalogRefreshed: false,
				catalogStatus: "unreachable",
			},
		},
		{
			label: "providers.showcaseStateCustomUnverified",
			group: "setup",
			tool: "custom",
			presets: { status: "ready", presets: fixturePresets() },
			customState: {
				status: "saved",
				source: "design-preset-local",
				provider: "design-preset-local",
				name: t("providers.showcasePresetLocal"),
				catalogRefreshed: true,
				credential: "unverified",
			},
		},
		{
			label: "providers.showcaseStateCustomRebind",
			group: "setup",
			tool: "custom",
			presets: { status: "ready", presets: fixturePresets() },
			customState: {
				status: "error",
				source: "custom",
				provider: "design-ready",
				name: t("providers.showcaseNameReady"),
				code: "credential_rebind_required",
				rebind: true,
			},
		},
		{
			label: "providers.showcaseStateCustomSignedIn",
			group: "setup",
			tool: "custom",
			presets: { status: "ready", presets: fixturePresets() },
			customState: {
				status: "error",
				source: "design-subscription",
				provider: "design-subscription",
				name: t("providers.showcaseNameSubscription"),
				error: providerErrorText("signed_in_accounts", t("providers.showcaseNameSubscription")),
				code: "signed_in_accounts",
			},
		},
		{
			label: "providers.showcaseStateCustomDraft",
			group: "setup",
			tool: "custom",
			presets: { status: "ready", presets: fixturePresets() },
			customDraft: {
				name: t("providers.showcaseNameGateway"),
				baseUrl: "https://other-gateway.example.invalid/v1",
				compatibility: "openai",
				api: "openai-completions",
				models: "design-alpha, design-beta",
				discover: false,
				replace: true,
			},
		},
		{
			label: "providers.showcaseStateCustomUnavailable",
			group: "setup",
			tool: "custom",
			presets: { status: "error", presets: [], error: providerErrorText("unavailable", ""), unavailable: true },
		},
	];
}

const groupLabels: Record<FixtureState["group"], MessageKey> = {
	list: "providers.showcaseGroupList",
	detail: "providers.showcaseGroupDetail",
	flow: "providers.showcaseGroupFlow",
	setup: "providers.showcaseGroupSetup",
};

/** One panel instance with its own step, query and key state, reset whenever the fixture changes. */
function FixturePanel({ state, onLocal, onDone }: { state: FixtureState; onLocal(): void; onDone(): void }) {
	const [selected, setSelected] = useState<string | null>(state.selected ?? null);
	const [tool, setTool] = useState<ProviderTool | null>(state.tool ?? null);
	const [query, setQuery] = useState(state.query ?? "");
	const [keyState, setKeyState] = useState<ProviderKeyState | null>(state.keyState ?? null);
	const owned = new Set([flowId]);
	const shown = visibleFlow(state.flow ?? null, owned);
	return (
		<ProvidersPanel
			groups={projectProviders(
				state.loaded === false
					? []
					: fixtureProviders().map(provider =>
							state.patch && provider.id === state.selected ? { ...provider, ...state.patch } : provider,
						),
				fixtureModels,
				shown,
				owned,
			)}
			totalModels={fixtureModels.length}
			loaded={state.loaded !== false}
			loadError={state.loadError ? t("providers.loadFailed") : undefined}
			disconnected={!!state.disconnected}
			busy={!!state.busy}
			query={query}
			onQueryChange={setQuery}
			selected={selected}
			onSelect={setSelected}
			flow={shown}
			keyState={keyState}
			onRetryLoad={onLocal}
			onSignIn={onLocal}
			onAnswer={onLocal}
			onCancel={onLocal}
			onSaveKey={(provider, draft) => {
				const result = normalizeApiKeyDraft(draft);
				setKeyState(result.ok ? null : { provider, status: "invalid", reason: result.reason });
				onLocal();
			}}
			onOpenUrl={onLocal}
			onDone={onDone}
			tool={tool}
			onTool={setTool}
			accounts={state.accounts ?? null}
			onRetryAccounts={onLocal}
			onRemoveAccount={onLocal}
			endpoint={state.endpoint ?? null}
			onRetryEndpoint={onLocal}
			onSaveEndpoint={onLocal}
			onCancelEndpointRebind={onLocal}
			onOpenProvider={onLocal}
			importState={state.importState ?? null}
			onDiscoverImports={onLocal}
			onApplyImports={onLocal}
			presets={state.presets ?? { status: "ready", presets: fixturePresets() }}
			onRetryPresets={onLocal}
			customState={state.customState ?? null}
			customDraft={state.customDraft ?? null}
			onAddPreset={onLocal}
			onAddCustom={onLocal}
			onChooseModel={onLocal}
		/>
	);
}

function FixtureProvidersPanel() {
	const states = fixtureStates();
	const [state, setState] = useState<FixtureState>(states[3]!);
	const [notice, setNotice] = useState(() => t("providers.showcaseNoticeSelected", { label: t(states[3]!.label) }));
	const [dialog, setDialog] = useState(false);
	const local = () => setNotice(t("providers.showcaseNoticeLocal"));
	return (
		<>
			<p className="fixture-note muted">{t("providers.showcaseNote")}</p>
			{(["list", "detail", "flow", "setup"] as const).map(group => (
				<div className="actions" role="group" aria-label={t(groupLabels[group])} key={group}>
					<strong>{t(groupLabels[group])}</strong>
					{states
						.filter(item => item.group === group)
						.map(item => (
							<Button
								key={item.label}
								aria-pressed={state.label === item.label}
								onClick={() => {
									setState(item);
									setNotice(t("providers.showcaseNoticeSelected", { label: t(item.label) }));
								}}
							>
								{t(item.label)}
							</Button>
						))}
				</div>
			))}
			<p className="showcase-result" role="status">
				{notice}
			</p>
			<div className="actions">
				<Button onClick={() => setDialog(true)}>{t("providers.showcaseOpenDialog")}</Button>
			</div>
			<h3>{t("providers.showcaseWideHeading")}</h3>
			<div className="providers-showcase-frame">
				<FixturePanel key={`wide:${state.label}`} state={state} onLocal={local} onDone={local} />
			</div>
			<h3>{t("providers.showcaseNarrowHeading")}</h3>
			<div className="providers-showcase-frame" data-narrow="">
				<FixturePanel key={`narrow:${state.label}`} state={state} onLocal={local} onDone={local} />
			</div>
			<h3>{t("providers.showcaseSummaryHeading")}</h3>
			<div className="providers-showcase-frame">
				<ProvidersSummary models={fixtureModels} onManage={local} />
			</div>
			<div className="providers-showcase-frame">
				<ProvidersSummary models={[]} onManage={local} />
			</div>
			{dialog && (
				<Modal title={t("providers.dialogTitle")} className="providers-dialog" onClose={() => setDialog(false)}>
					<FixturePanel
						key={`dialog:${state.label}`}
						state={state}
						onLocal={local}
						onDone={() => {
							setDialog(false);
							local();
						}}
					/>
				</Modal>
			)}
		</>
	);
}

function FixtureOnboarding() {
	const [notice, setNotice] = useState(t("providers.showcaseOnboardingInitial"));
	const connect = () => setNotice(t("providers.showcaseNoticeLocal"));
	return (
		<>
			<p className="fixture-note muted">{t("providers.showcaseOnboardingNote")}</p>
			<p className="showcase-result" role="status">
				{notice}
			</p>
			<h3>{t("providers.showcaseOnboardingDock")}</h3>
			<div className="providers-showcase-column">
				<div className="empty">
					<h2>{t("shell.selectConversation")}</h2>
					<Button disabled>{t("shell.chooseProjectFolder")}</Button>
				</div>
				<div className="provider-notice-dock">
					<ProviderOnboardingNotice onConnect={connect} />
				</div>
			</div>
			<h3>{t("providers.showcaseOnboardingComposer")}</h3>
			<div className="composer-area">
				<ProviderOnboardingNotice onConnect={connect} />
				<Composer value="" onChange={() => {}} onSend={connect} onStop={connect} busy={false} disabled />
			</div>
			<h3>{t("providers.showcaseOnboardingNarrow")}</h3>
			<div className="providers-showcase-narrow-notice">
				<ProviderOnboardingNotice onConnect={connect} />
			</div>
		</>
	);
}

/** Showcase index links for the providers dialog and onboarding notice sections. */
export function ProvidersShowcaseNav() {
	return (
		<>
			<a href="#showcase-providers">{t("providers.showcaseNavProviders")}</a>
			<a href="#showcase-provider-onboarding">{t("providers.showcaseNavOnboarding")}</a>
		</>
	);
}

/**
 * Showcase sections for the providers dialog and the onboarding notice. Each one is a
 * `<section id="showcase-…">` with an `<h2>` and a matching index link.
 */
export function ProvidersShowcase() {
	return (
		<>
			<section id="showcase-providers">
				<h2>{t("providers.showcaseHeading")}</h2>
				<FixtureProvidersPanel />
			</section>
			<section id="showcase-provider-onboarding">
				<h2>{t("providers.showcaseOnboardingHeading")}</h2>
				<FixtureOnboarding />
			</section>
		</>
	);
}
