import type {
	DesktopAuthAccount,
	DesktopAuthErrorCode,
	DesktopAuthProvider,
	DesktopAuthState,
	DesktopCatalogStatus,
	DesktopCustomProviderInput,
	DesktopImportCandidate,
	DesktopImportResult,
	DesktopModel,
	DesktopProviderAuthMethods,
	DesktopProviderCategory,
	DesktopProviderEndpoint,
	DesktopProviderPreset,
	DesktopProviderSetupResult,
	DesktopSession,
} from "@gajae-code/desktop-host/protocol";

/**
 * What a provider row says. `connecting` and `failed` describe the Host's single authorization
 * flow and win over the provider's own state; the rest come from `auth.providers` and the
 * snapshot's available models, in that order of strength: ready > configured > external > none.
 */
export type ProviderStatus = "connecting" | "failed" | "ready" | "configured" | "external" | "none";

export interface ProviderRow {
	id: string;
	/** The catalog's display name, or the id verbatim. */
	name: string;
	/** Absent when the Host does not group providers; such rows are listed under All providers. */
	category?: DesktopProviderCategory;
	/** How the provider is set up: the Host's methods, or derived from `canSignIn`/`canStoreKey`. */
	methods: DesktopProviderAuthMethods;
	status: ProviderStatus;
	/** This provider's models in the snapshot's available list. */
	models: number;
	/** Effective authentication or at least one available model: the Connected group. */
	connected: boolean;
	configured: boolean;
	/** Current credential presence in the shared store, never a flow outcome. */
	stored: boolean;
	credentialKinds: DesktopAuthProvider["credentialKinds"];
	canSignIn: boolean;
	canStoreKey: boolean;
	/** The provider's own page for a key or its setup, when the system browser may open it. */
	docsUrl?: string;
	/** Nothing to set up: listed only so what is stored for it can be removed. */
	removalOnly?: true;
}

export interface ProviderGroups {
	connected: ProviderRow[];
	available: ProviderRow[];
}

/** A list-level step that is not one provider: importing sign-ins, or adding a provider. */
export type ProviderTool = "import" | "custom";

/** The open provider's stored accounts as the dialog last read them. Errors arrive worded. */
export interface ProviderAccountsState {
	provider: string;
	status: "loading" | "ready" | "error";
	accounts: DesktopAuthAccount[];
	/** The account whose removal is in flight. */
	removing?: string;
	/** The last removal this dialog made. */
	removed?: { label: string };
	error?: string;
	/** The Host cannot do this at all yet: no retry is offered. */
	unavailable?: boolean;
}

/** The open provider's endpoint values: read when the detail opens, then saved from its form. */
export interface ProviderEndpointState {
	provider: string;
	status: "loading" | "ready" | "error" | "saving" | "saved";
	endpoint?: DesktopProviderEndpoint;
	catalogRefreshed?: boolean;
	/** The last save is still overridden by the environment. */
	shadowedBy?: "env";
	/** Why the saved provider's models could not be listed; the save stands. */
	catalogStatus?: DesktopCatalogStatus;
	/**
	 * Values a save refused because the provider has a key for its current address; they wait here for
	 * the user to confirm the change (`keepStoredKey`) or cancel.
	 */
	rebind?: Record<string, string>;
	/**
	 * The last save was such a confirmed change. A saved key bound to the old address stays bound to it,
	 * so the provider may need its key saved again; dropped by the next save of a key or of the address.
	 */
	rebound?: true;
	error?: string;
	/** The Host cannot read or save endpoints yet: the form stays visible but cannot be sent. */
	unavailable?: boolean;
}

/** Import from other tools. Discovery runs only when the user asks for it. */
export interface ProviderImportState {
	status: "idle" | "discovering" | "found" | "applying" | "applied" | "error";
	candidates: DesktopImportCandidate[];
	results?: DesktopImportResult["results"];
	error?: string;
	unavailable?: boolean;
}

export interface ProviderPresetsState {
	status: "loading" | "ready" | "error";
	presets: DesktopProviderPreset[];
	error?: string;
	unavailable?: boolean;
}

/** The last preset or custom provider this dialog added. */
export interface ProviderCustomState {
	status: "saving" | "saved" | "error";
	/** The preset id, or `custom` for the own-server form. */
	source: string;
	/** The provider id the add wrote, or would have written when it failed. */
	provider?: string;
	name: string;
	catalogRefreshed?: boolean;
	/** Why the added provider's models could not be listed; the add stands. */
	catalogStatus?: DesktopCatalogStatus;
	/** `unavailable` means no usable saved key at this address; `unverified` means the app could not tell. */
	credential?: DesktopProviderSetupResult["credential"];
	error?: string;
	/** The failure's code, when the step offers a way out for it (signed-in accounts to remove first). */
	code?: DesktopAuthErrorCode;
	/** The add was refused because the provider has a key for another address; it waits for an answer. */
	rebind?: boolean;
}

/** The two API formats an OpenAI-compatible server may speak; Responses is the default. */
export type OpenAiApiFormat = "openai-responses" | "openai-completions";

/**
 * What the own-server form held when its last add did not succeed, without the key (which never
 * outlives a submit), so the form can be filled again when the user comes back to it.
 */
export interface CustomProviderDraft {
	name: string;
	baseUrl: string;
	compatibility: "openai" | "anthropic";
	/** The API format chosen for an OpenAI-compatible server. */
	api: OpenAiApiFormat;
	/** The model names as the field shows them, comma-separated. */
	models: string;
	discover: boolean;
	replace: boolean;
}

/** The draft for a submitted custom provider; an Anthropic-compatible one keeps discovery's default. */
export function customProviderDraft(input: DesktopCustomProviderInput, name: string): CustomProviderDraft {
	return {
		name,
		baseUrl: input.baseUrl,
		compatibility: input.compatibility,
		api: input.api === "openai-completions" ? "openai-completions" : "openai-responses",
		models: (input.models ?? []).join(", "),
		discover: input.compatibility === "anthropic" || input.discover === true,
		replace: input.replace === true,
	};
}

/** The provider id grammar the SDK's `provider.custom.add` accepts (`CUSTOM_ID` in provider-setup-controls). */
const CUSTOM_PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** The typed name, without surrounding space, is already an id the SDK accepts, so it is kept exactly. */
export function isExactCustomProviderId(name: string): boolean {
	return CUSTOM_PROVIDER_ID.test(name.trim());
}

/**
 * The provider id the own-server form registers. A name that already is a valid id (`team.dev`,
 * `team_dev`, `team-dev`) is kept exactly, since the SDK treats those as distinct providers; any
 * other name suggests one from its letters and digits joined by single hyphens.
 */
export function customProviderId(name: string): string {
	const typed = name.trim();
	if (CUSTOM_PROVIDER_ID.test(typed)) return typed;
	return name
		.normalize("NFKD")
		.toLowerCase()
		.replace(/[^a-z0-9]+/gu, "-")
		.replace(/^-+|-+$/gu, "")
		.slice(0, 64)
		.replace(/-+$/u, "");
}

/**
 * The part of an address the SDK refuses in an endpoint: a query (`?…`) or a fragment (`#…`), checked
 * in that order on the raw text, so an empty `?` or `#` counts too.
 */
export function urlSuffix(value: string): "query" | "fragment" | undefined {
	if (value.includes("?")) return "query";
	if (value.includes("#")) return "fragment";
	return undefined;
}

/**
 * A host name that addresses this computer, where provider setup accepts plain http: `localhost`
 * and any `*.localhost` name, `127.x.x.x`, `::1` and IPv4-mapped `127.x.x.x` (the SDK's
 * direct-loopback rule). The URL parser's brackets and a trailing root dot are ignored.
 */
export function onThisComputer(hostname: string): boolean {
	const host = hostname
		.toLowerCase()
		.replace(/^\[|\]$/g, "")
		.replace(/\.$/, "");
	if (host === "localhost" || host.endsWith(".localhost")) return true;
	if (/^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(host)) return true;
	const hextets = ipv6Hextets(host);
	if (!hextets) return false;
	// `::1`, or an IPv4-mapped 127.0.0.0/8 address (`::ffff:127.0.0.1` parses as `::ffff:7f00:1`).
	const zeros = (count: number) => hextets.slice(0, count).every(part => part === 0);
	return (zeros(7) && hextets[7] === 1) || (zeros(5) && hextets[5] === 0xffff && hextets[6]! >> 8 === 0x7f);
}

/** The eight groups of an IPv6 address in the URL parser's hex form (at most one `::`), else undefined. */
function ipv6Hextets(host: string): number[] | undefined {
	const halves = host.split("::");
	if (halves.length > 2) return undefined;
	const side = (text: string): number[] | undefined => {
		if (!text) return [];
		const parts = text.split(":");
		return parts.every(part => /^[0-9a-f]{1,4}$/.test(part))
			? parts.map(part => Number.parseInt(part, 16))
			: undefined;
	};
	const left = side(halves[0]!);
	if (!left) return undefined;
	if (halves.length === 1) return left.length === 8 ? left : undefined;
	const right = side(halves[1]!);
	if (!right || left.length + right.length > 7) return undefined;
	return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

/** An http(s) address without credentials, as an endpoint field or custom provider takes it. */
export function validEndpointUrl(value: string): boolean {
	try {
		const url = new URL(value.trim());
		return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
	} catch {
		return false;
	}
}

/** The flow still runs: it is authorizing or waiting on an answer. */
export function isActiveFlow(flow: DesktopAuthState | null | undefined): boolean {
	return flow?.status === "authorizing" || flow?.status === "waiting";
}

/** Available models per provider id. */
export function modelCounts(models: readonly DesktopModel[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const model of models) counts.set(model.provider, (counts.get(model.provider) ?? 0) + 1);
	return counts;
}

function byName(left: ProviderRow, right: ProviderRow): number {
	return left.name.localeCompare(right.name) || left.id.localeCompare(right.id);
}

/**
 * Project the Host's provider list into grouped, sorted rows.
 *
 * `ownedFlowIds` are the flows whose outcome this mounted dialog may report: a flow it started
 * or resumed and has not dismissed. A terminal flow it does not own is history and changes no
 * row; an active flow is the Host's current state and always shows as connecting.
 */
/**
 * A provider the Host names only by its id (a custom one: models.yml keeps no display name) takes
 * the name the user typed in this dialog. A name from the catalog always wins.
 */
export function nameProviders(
	providers: readonly DesktopAuthProvider[],
	typed: ReadonlyMap<string, string>,
): DesktopAuthProvider[] {
	return providers.map(provider => {
		const name = typed.get(provider.id);
		return name && provider.name === provider.id ? { ...provider, name } : provider;
	});
}

export function projectProviders(
	providers: readonly DesktopAuthProvider[],
	models: readonly DesktopModel[],
	flow: DesktopAuthState | null,
	ownedFlowIds: ReadonlySet<string>,
): ProviderGroups {
	const counts = modelCounts(models);
	const groups: ProviderGroups = { connected: [], available: [] };
	for (const provider of providers) {
		const count = counts.get(provider.id) ?? 0;
		const own = flow?.provider === provider.id ? flow : null;
		const status: ProviderStatus = isActiveFlow(own)
			? "connecting"
			: own?.status === "error" && own.catalogRefreshed !== false && ownedFlowIds.has(own.id)
				? "failed"
				: count > 0
					? "ready"
					: provider.configured
						? provider.stored
							? "configured"
							: "external"
						: "none";
		const methods = providerMethods(provider);
		const docsUrl = safeAuthorizationUrl(provider.docsUrl);
		const row: ProviderRow = {
			id: provider.id,
			name: provider.name,
			...(provider.category ? { category: provider.category } : {}),
			methods,
			status,
			models: count,
			connected: provider.configured || count > 0,
			configured: provider.configured,
			stored: provider.stored,
			credentialKinds: provider.credentialKinds,
			canSignIn: !!methods.signIn,
			canStoreKey: !!methods.apiKey,
			...(docsUrl ? { docsUrl } : {}),
			...(provider.removalOnly ? { removalOnly: true as const } : {}),
		};
		(row.connected ? groups.connected : groups.available).push(row);
	}
	groups.connected.sort(byName);
	groups.available.sort(byName);
	return groups;
}

/**
 * The provider's methods. A Host that describes them is taken at its word; an older one is read
 * from what it admits: sign-in as a browser sign-in, a key as a key paste that, beside a sign-in,
 * replaces it.
 */
export function providerMethods(provider: DesktopAuthProvider): DesktopProviderAuthMethods {
	if (provider.methods) {
		const { signIn, apiKey, ...rest } = provider.methods;
		return {
			...rest,
			// A method the Host would refuse is not offered.
			...(signIn && provider.canSignIn ? { signIn } : {}),
			...(apiKey && provider.canStoreKey ? { apiKey } : {}),
		};
	}
	return {
		...(provider.canSignIn ? { signIn: { kind: "browser" as const } } : {}),
		...(provider.canStoreKey
			? { apiKey: { required: true, validates: false, envVars: [], replacesSignIn: provider.canSignIn } }
			: {}),
	};
}

/** The order of the list's category groups; rows without a category follow them. */
export const PROVIDER_CATEGORIES: readonly DesktopProviderCategory[] = [
	"subscription",
	"api-key",
	"cloud",
	"gateway",
	"local",
	"search-tool",
];

/** Rows grouped by category in list order, then the uncategorized rows (`category: undefined`). */
export function groupByCategory(
	rows: readonly ProviderRow[],
): { category: DesktopProviderCategory | undefined; rows: ProviderRow[] }[] {
	const groups = [...PROVIDER_CATEGORIES, undefined].map(category => ({
		category,
		rows: rows.filter(row =>
			category ? row.category === category : !row.category || !PROVIDER_CATEGORIES.includes(row.category),
		),
	}));
	return groups.filter(group => group.rows.length > 0);
}

/** Whole words of a name or id: split on spaces and punctuation, never inside a CJK run. */
function words(text: string): string[] {
	return text.split(/[\s\p{P}\p{S}]+/u).filter(Boolean);
}

/**
 * How well one search term fits a row; 0 is no match. A word that starts with the term beats a
 * term found inside a word, and both beat a loose match: the term's letters in order inside one
 * word that starts with the same letter (`bedrok`, `oai`), so a typo or abbreviation still finds
 * the provider without every short query matching everything.
 */
function termScore(term: string, haystacks: readonly string[]): number {
	let best = 0;
	for (const haystack of haystacks) {
		if (!haystack.includes(term)) continue;
		best = Math.max(best, words(haystack).some(word => word.startsWith(term)) ? 3 : 2);
	}
	if (best > 0 || term.length < 2 || words(term).length !== 1 || words(term)[0] !== term) return best;
	for (const haystack of haystacks)
		for (const word of words(haystack)) {
			if (word[0] !== term[0] || word.length < term.length) continue;
			let index = 0;
			for (const char of word) if (char === term[index]) index++;
			if (index === term.length) return 1;
		}
	return 0;
}

/**
 * How well a query fits a row: every whitespace-separated term must match the display name, the
 * id or the category id, case-insensitively. 0 means the row is filtered out.
 */
export function providerMatchScore(row: ProviderRow, query: string): number {
	const terms = query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
	if (!terms.length) return 1;
	const haystacks = [row.name.toLocaleLowerCase(), row.id.toLocaleLowerCase(), row.category ?? ""];
	let total = 0;
	for (const term of terms) {
		const score = termScore(term, haystacks);
		if (!score) return 0;
		total += score;
	}
	return total;
}

/** Rows matching the query; a blank query keeps every row. */
export function filterProviders(groups: ProviderGroups, query: string): ProviderGroups {
	if (!query.trim()) return groups;
	const matches = (row: ProviderRow) => providerMatchScore(row, query) > 0;
	return { connected: groups.connected.filter(matches), available: groups.available.filter(matches) };
}

/** Every matching row, best match first; connected rows win a tie, then the display name. */
export function searchProviders(groups: ProviderGroups, query: string): ProviderRow[] {
	return [...groups.connected, ...groups.available]
		.map(row => ({ row, score: providerMatchScore(row, query) }))
		.filter(item => item.score > 0)
		.sort(
			(left, right) =>
				right.score - left.score ||
				Number(right.row.connected) - Number(left.row.connected) ||
				byName(left.row, right.row),
		)
		.map(item => item.row);
}

export type ApiKeyDraft = { ok: true; key: string } | { ok: false; reason: "empty" | "command" };

/**
 * Mirror the SDK's key rule before sending: surrounding whitespace is trimmed, and a key that
 * starts with `!` is a terminal command reference, which the SDK refuses to store.
 */
export function normalizeApiKeyDraft(draft: string): ApiKeyDraft {
	const key = draft.trim();
	if (!key) return { ok: false, reason: "empty" };
	if (key.startsWith("!")) return { ok: false, reason: "command" };
	return { ok: true, key };
}

/** The flow a dialog may show: the active one, or a finished one it owns. */
export function visibleFlow(flow: DesktopAuthState | null, ownedFlowIds: ReadonlySet<string>): DesktopAuthState | null {
	return flow && (isActiveFlow(flow) || ownedFlowIds.has(flow.id)) ? flow : null;
}

export type FlowOutcome = "active" | "connected" | "saved-refresh-failed" | "failed" | "cancelled";

export function flowOutcome(flow: DesktopAuthState): FlowOutcome {
	if (isActiveFlow(flow)) return "active";
	if (flow.status === "complete") return "connected";
	if (flow.status === "cancelled") return "cancelled";
	return flow.catalogRefreshed === false ? "saved-refresh-failed" : "failed";
}

/** The authorization URL when the system browser may open it: HTTPS without credentials. */
export function safeAuthorizationUrl(value: string | undefined): string | undefined {
	if (!value) return undefined;
	try {
		const url = new URL(value);
		return url.protocol === "https:" && !url.username && !url.password ? url.href : undefined;
	} catch {
		return undefined;
	}
}

/** What the open conversation's own model catalog said for its current control generation. */
export type ConversationCatalogAnswer = "models" | "empty" | "error";

export interface ConversationCatalog {
	sessionId: string;
	generation: number | null;
	models: readonly DesktopModel[];
	loading: boolean;
	error?: string;
}

/** The catalog's answer when it has settled for this conversation's current generation. */
export function settledCatalogAnswer(
	catalog: ConversationCatalog,
	session: Pick<DesktopSession, "id" | "controlGeneration">,
): ConversationCatalogAnswer | undefined {
	if (
		session.controlGeneration === null ||
		catalog.sessionId !== session.id ||
		catalog.generation !== session.controlGeneration ||
		catalog.loading
	)
		return undefined;
	if (catalog.error) return "error";
	return catalog.models.length > 0 ? "models" : "empty";
}

export interface ProviderOnboardingInput {
	/** The app's own connected state: a snapshot, no fatal error and recovery ready. */
	connected: boolean;
	/** `snapshot.models`; undefined before the first snapshot. */
	models: readonly DesktopModel[] | undefined;
	/**
	 * Null when no conversation is open. Otherwise that conversation's settled catalog answer, or
	 * the last one it settled on while it reloads; undefined until it has settled once.
	 */
	conversation: { answer: ConversationCatalogAnswer | undefined } | null;
}

/**
 * Whether the zero-model notice shows. It needs a connected app with no available model. With a
 * conversation open it also waits for that conversation's catalog: one with models hides it (a
 * runtime-registered provider), and an unknown answer hides it rather than letting it blink while
 * the catalog loads. A catalog error falls back to the snapshot, so it neither shows nor hides it.
 */
export function shouldShowProviderOnboarding(input: ProviderOnboardingInput): boolean {
	if (!input.connected || !input.models || input.models.length > 0) return false;
	if (input.conversation === null) return true;
	return input.conversation.answer === "empty" || input.conversation.answer === "error";
}
